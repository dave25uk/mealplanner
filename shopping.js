// The shopping list, shared with the wall screen and filled by Alexa too. An online function picks the aisles.
// Changes show straight away and wait in a queue when there is no signal, as there often isn't in a supermarket.

const SHOP_CACHE_KEY = 'shoppingCache';
const SHOP_QUEUE_KEY = 'shoppingQueue';
const VIEW_KEY = 'mealPlannerView';
const SHOP_OTHER = 19;
const SHOP_KEEP_TICKED = 3 * 60 * 60 * 1000;
// The latest thing ticked keeps its place, crossed out, until another is ticked or a minute has gone. After that it is
// only under the Ticked off button.
const SHOP_STAY = 60 * 1000;
// Taps this soon after the list moves were meant for whatever was there before.
const SHOP_SETTLING = 500;

let shopStayTimer = null;
let shopPassed = 0;
let shopPlaces = '';
let shopMoved = -SHOP_SETTLING;
let shopSending = false;
let shopFetchTimer = null;
let shopDrawn = '';
let shopChosen = null;

function shopRead(key, empty) {
    try { return JSON.parse(localStorage.getItem(key)) || empty; }
    catch { return empty; }
}
function shopCache() { return shopRead(SHOP_CACHE_KEY, { aisles: [], items: [] }); }
function setShopCache(c) { localStorage.setItem(SHOP_CACHE_KEY, JSON.stringify(c)); }
function shopQueue() { return shopRead(SHOP_QUEUE_KEY, []); }
function setShopQueue(q) { localStorage.setItem(SHOP_QUEUE_KEY, JSON.stringify(q)); }

/** What the list looks like after a change. */
function shopApply(cache, op) {
    let { aisles, items } = cache;
    if (op.type === 'add') {
        const same = i => i.name.toLowerCase() === op.name.toLowerCase();
        const old = items.find(same);
        items = old
            ? items.map(i => same(i) ? { ...i, done_at: null } : i)
            : [...items, { key: 'new:' + op.name.toLowerCase(), name: op.name, aisle: SHOP_OTHER, done_at: null, fresh: true }];
    } else if (op.type === 'tick') {
        items = items.map(i => i.key === op.key ? { ...i, done_at: op.done_at } : i);
    } else if (op.type === 'move') {
        items = items.map(i => i.key === op.key ? { ...i, aisle: op.aisle } : i);
    } else if (op.type === 'remove') {
        items = items.filter(i => i.key !== op.key);
    } else if (op.type === 'order') {
        aisles = op.ids.map(id => aisles.find(a => a.id === id)).filter(Boolean);
    }
    return { aisles, items };
}

/** The list as last read, with changes that are still waiting to be sent. */
function shopNow() { return shopQueue().reduce(shopApply, shopCache()); }

async function shopSend(op) {
    const check = ({ error }) => { if (error) throw error; };
    const items = _supabase.from('shop_items');
    if (op.type === 'add') check(await _supabase.functions.invoke('shopping', { body: { add: [{ name: op.name }] } }));
    else if (op.type === 'move') check(await _supabase.functions.invoke('shopping', { body: { move: { key: op.key, aisle: op.aisle } } }));
    else if (op.type === 'tick') check(await items.update({ done_at: op.done_at }).eq('key', op.key));
    else if (op.type === 'remove') check(await items.delete().eq('key', op.key));
    else if (op.type === 'order') {
        for (let i = 0; i < op.ids.length; i++) {
            check(await _supabase.from('shop_aisles').update({ position: i + 1 }).eq('id', op.ids[i]));
        }
    }
}

function shopChange(op) {
    setShopQueue([...shopQueue(), op]);
    renderShopping();
    flushShopping();
}

/** Sends what is waiting, in order. Anything that fails stays, to be tried again. */
async function flushShopping() {
    if (shopSending) return;
    shopSending = true;
    let sent = false;
    try {
        while (shopQueue().length) {
            const op = shopQueue()[0];
            try {
                await shopSend(op);
            } catch (e) {
                console.warn('Shopping change waiting', op, e);
                // The answer came back as a plain refusal, so trying again would never work.
                const status = e?.context?.status;
                if (status !== 400 && !(e?.code && /^(2|4)/.test(e.code))) return;
                showToast('One change could not be saved', true);
            }
            setShopCache(shopApply(shopCache(), op));
            setShopQueue(shopQueue().slice(1));
            sent = true;
        }
    } finally {
        shopSending = false;
        showShopStatus();
    }
    if (sent) await fetchShopping();
}

async function fetchShopping() {
    const [aisles, items] = await Promise.all([
        _supabase.from('shop_aisles').select('id, name').order('position').order('id'),
        _supabase.from('shop_items').select('key, name, aisle, done_at')
            .order('done_at', { ascending: false, nullsFirst: true }).order('added_at', { ascending: false }).limit(1000)
    ]);
    if (!aisles.error && !items.error) setShopCache({ aisles: aisles.data, items: items.data });
    renderShopping();
}

function queueShopFetch() {
    clearTimeout(shopFetchTimer);
    shopFetchTimer = setTimeout(fetchShopping, 150);
}

const shopAge = i => Date.now() - Date.parse(i.done_at);
/** The ticked thing still in its place. Those before it have left, and don't come back if this one is put back. */
function shopStaying(items) {
    const at = i => Date.parse(i.done_at);
    const done = items.filter(i => i.done_at).sort((x, y) => at(y) - at(x));
    const last = done[0];
    if (!last || at(last) <= shopPassed || Math.abs(shopAge(last)) >= SHOP_STAY) return null;
    if (done[1]) shopPassed = Math.max(shopPassed, at(done[1]));
    return last;
}
function shopTicked(items) { return items.filter(i => i.done_at && shopAge(i) < SHOP_KEEP_TICKED); }

function showShopStatus() {
    const n = shopQueue().length;
    document.getElementById('shop-status').textContent =
        n && !shopSending ? `${n} change${n === 1 ? '' : 's'} waiting for signal` : '';
}

function renderShopping() {
    showShopStatus();
    const { aisles, items } = shopNow();
    const list = document.getElementById('shop-list');
    const staying = shopStaying(items);
    const groups = aisles.map(a => ({
        name: a.name,
        items: items.filter(i => i.aisle === a.id && (!i.done_at || i === staying))
            .sort((x, y) => x.name.localeCompare(y.name))
    })).filter(g => g.items.length);
    const ticked = shopTicked(items);
    const button = document.getElementById('shop-ticked-btn');
    button.hidden = !ticked.length;
    button.textContent = `Ticked off (${ticked.length})`;
    if (document.getElementById('shop-ticked-modal').style.display === 'block') renderShopTicked(ticked);

    clearTimeout(shopStayTimer);
    if (staying) shopStayTimer = setTimeout(renderShopping, SHOP_STAY - shopAge(staying) + 50);

    const look = JSON.stringify(groups);
    if (look === shopDrawn) return;
    shopDrawn = look;
    const places = JSON.stringify(groups.map(g => g.items.map(i => i.key)));
    if (places !== shopPlaces) shopMoved = performance.now();
    shopPlaces = places;
    list.replaceChildren();
    if (!groups.length) {
        const empty = document.createElement('p');
        empty.className = 'popular-empty';
        empty.textContent = 'Nothing to buy';
        list.appendChild(empty);
    }
    for (const g of groups) {
        const h = document.createElement('h2');
        h.className = 'shop-aisle';
        h.textContent = g.name;
        list.appendChild(h);
        for (const i of g.items) list.appendChild(shopRow(i));
    }
}

function renderShopTicked(ticked) {
    if (!ticked.length) return closeShopModals();
    document.getElementById('shop-ticked-list').replaceChildren(...ticked.map(i => {
        const b = document.createElement('button');
        b.className = 'shop-choice';
        b.textContent = i.name;
        b.setAttribute('aria-label', 'Put back ' + i.name);
        b.addEventListener('click', () => shopChange({ type: 'tick', key: i.key, done_at: null }));
        return b;
    }));
}

function shopRow(item) {
    const row = document.createElement('div');
    row.className = 'shop-row' + (item.done_at ? ' done' : '');
    const tick = document.createElement('button');
    tick.className = 'shop-tick';
    tick.setAttribute('aria-label', (item.done_at ? 'Put back ' : 'Tick off ') + item.name);
    const mark = document.createElement('span');
    mark.className = 'shop-mark';
    mark.textContent = item.done_at ? '✓' : '';
    const name = document.createElement('span');
    name.textContent = item.name;
    tick.append(mark, name);
    row.appendChild(tick);
    if (item.fresh) {
        // Not sent yet, so there is nothing to tick or move.
        tick.disabled = true;
        return row;
    }
    tick.addEventListener('click', () => {
        shopChange({ type: 'tick', key: item.key, done_at: item.done_at ? null : new Date().toISOString() });
    });
    const more = document.createElement('button');
    more.className = 'shop-more';
    more.textContent = '⋮';
    more.setAttribute('aria-label', 'Move or remove ' + item.name);
    more.addEventListener('click', () => openShopItem(item));
    row.appendChild(more);
    return row;
}

function openShopItem(item) {
    shopChosen = item;
    document.getElementById('shop-item-title').textContent = item.name;
    const list = document.getElementById('shop-item-aisles');
    list.replaceChildren(...shopNow().aisles.map(a => {
        const b = document.createElement('button');
        b.className = 'shop-choice' + (a.id === item.aisle ? ' current' : '');
        b.textContent = a.name;
        b.addEventListener('click', () => {
            closeShopModals();
            if (a.id !== item.aisle) shopChange({ type: 'move', key: item.key, aisle: a.id });
        });
        return b;
    }));
    document.getElementById('shop-item-modal').style.display = 'block';
}

function closeShopModals() {
    for (const id of ['shop-item-modal', 'shop-order-modal', 'shop-ticked-modal']) document.getElementById(id).style.display = 'none';
}

function renderShopOrder() {
    // Other always comes last.
    const aisles = shopNow().aisles.filter(a => a.id !== SHOP_OTHER);
    const move = (from, to) => {
        const ids = aisles.map(a => a.id);
        ids.splice(to, 0, ...ids.splice(from, 1));
        // Only the last order matters, so quick taps are sent once.
        setShopQueue(shopQueue().filter((op, n) => op.type !== 'order' || (shopSending && n === 0)));
        shopChange({ type: 'order', ids: [...ids, SHOP_OTHER] });
        renderShopOrder();
    };
    document.getElementById('shop-order-list').replaceChildren(...aisles.map((a, i) => {
        const row = document.createElement('div');
        row.className = 'editor-row';
        const name = document.createElement('span');
        name.textContent = a.name;
        const arrows = document.createElement('div');
        arrows.className = 'shop-arrows';
        for (const [sign, to, word] of [['↑', i - 1, 'up'], ['↓', i + 1, 'down']]) {
            const b = document.createElement('button');
            b.className = 'nav-arrow';
            b.textContent = sign;
            b.disabled = to < 0 || to >= aisles.length;
            b.setAttribute('aria-label', `Move ${a.name} ${word}`);
            b.addEventListener('click', () => move(i, to));
            arrows.appendChild(b);
        }
        row.append(name, arrows);
        return row;
    }));
}

/** Things bought before that match what is being typed. */
function renderShopIdeas() {
    const find = document.getElementById('shop-input').value.trim().toLowerCase();
    const starts = i => i.name.toLowerCase().startsWith(find);
    const found = find.length < 2 ? [] : shopNow().items
        .filter(i => i.done_at && i.name.toLowerCase().includes(find))
        .sort((x, y) => starts(y) - starts(x)).slice(0, 3);
    document.getElementById('shop-ideas').replaceChildren(...found.map(i => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = i.name;
        b.addEventListener('click', () => addShopping(i.name));
        return b;
    }));
}

function addShopping(raw) {
    const input = document.getElementById('shop-input');
    const name = raw.replace(/\s+/g, ' ').trim().slice(0, 80);
    input.value = '';
    renderShopIdeas();
    // Ready for the next thing.
    input.focus();
    if (name) shopChange({ type: 'add', name: name.charAt(0).toUpperCase() + name.slice(1) });
}

function showView(view) {
    const shopping = view === 'shopping';
    document.body.classList.toggle('shopping', shopping);
    document.querySelectorAll('#view-toggle button').forEach(b => {
        b.classList.toggle('active', b.dataset.view === view);
        b.setAttribute('aria-pressed', b.dataset.view === view);
    });
    localStorage.setItem(VIEW_KEY, view);
    if (shopping) {
        renderShopping();
        fetchShopping();
    }
}

function initShopping() {
    document.getElementById('view-toggle').addEventListener('click', e => {
        const b = e.target.closest('button');
        if (b) showView(b.dataset.view);
    });
    document.getElementById('shop-form').addEventListener('submit', e => {
        e.preventDefault();
        addShopping(document.getElementById('shop-input').value);
    });
    document.getElementById('shop-input').addEventListener('input', renderShopIdeas);
    document.getElementById('shop-list').addEventListener('click', e => {
        if (performance.now() - shopMoved < SHOP_SETTLING) e.stopPropagation();
    }, true);
    document.getElementById('shop-remove-btn').addEventListener('click', () => {
        closeShopModals();
        shopChange({ type: 'remove', key: shopChosen.key });
    });
    document.getElementById('shop-ticked-btn').addEventListener('click', () => {
        document.getElementById('shop-ticked-modal').style.display = 'block';
        renderShopping();
    });
    document.getElementById('shop-order-btn').addEventListener('click', () => {
        renderShopOrder();
        document.getElementById('shop-order-modal').style.display = 'block';
    });

    _supabase.channel('shopping_changes')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'shop_items' }, queueShopFetch)
        .subscribe();
    const catchUp = () => { flushShopping(); fetchShopping(); };
    window.addEventListener('online', catchUp);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) catchUp(); });
    setInterval(() => { if (shopQueue().length) flushShopping(); }, 10000);

    showView(localStorage.getItem(VIEW_KEY) === 'shopping' ? 'shopping' : 'dinners');
    flushShopping();
}

initShopping();

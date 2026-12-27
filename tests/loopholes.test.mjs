/**
 * The holes found in the audit of 2026-12-25, each tried again.
 *
 * Every check here once succeeded for the wrong person, or lost or invented
 * money. They are grouped as they were fixed: who may do what, payments and
 * store credit, the till and returns, then retries, ZRA and trials.
 *
 * The payment checks need a stand-in for Lenco. Start the API with
 * LENCO_API_BASE_URL pointing at a free local port and pass the same value
 * here; this file answers on it. Without that they are reported as skipped.
 *
 * Usage:
 *   API_URL=… DATABASE_URL=… JWT_SECRET=… [LENCO_API_BASE_URL=http://127.0.0.1:5098] \
 *   node tests/loopholes.test.mjs
 */
import http from 'node:http';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const ROOT = API.replace(/\/api$/, '');
const SECRET = process.env.JWT_SECRET;
const GATEWAY = /^http:\/\/(127\.0\.0\.1|localhost):(\d{3,5})/.exec(process.env.LENCO_API_BASE_URL || '');
if (!SECRET) { console.error('JWT_SECRET must match the API under test.'); process.exit(1); }

const db = new pg.Client({ connectionString: process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot' });
const q = async (text, params) => (await db.query(text, params)).rows;
const R = Date.now().toString(36);
const id = (x) => `lh-${x}-${R}`;
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
    ok ? pass++ : fail++;
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail === '' ? '' : ` | ${detail}`}`);
};
const group = async (name, fn) => {
    try { await fn(); } catch (e) { check(`${name} ran to the end`, false, e.stack?.split('\n').slice(0, 2).join(' ')); }
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const token = (u, tv = 0) => jwt.sign({ id: u, tv }, SECRET);
const as = (u) => ({ Authorization: `Bearer ${token(u)}` });
const call = async (headers, method, path, body, extra = {}) => {
    const r = await fetch(API + path, {
        method, headers: { 'Content-Type': 'application/json', ...headers, ...extra },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let d; try { d = JSON.parse(text); } catch { d = text; }
    return { s: r.status, d };
};

/* A live-updates connection, over plain HTTP polling. */
const listen = async (auth) => {
    const url = `${ROOT}/socket.io/?EIO=4&transport=polling`;
    const sid = JSON.parse((await (await fetch(url)).text()).slice(1)).sid;
    const at = `${url}&sid=${sid}`;
    const send = (packet) => fetch(at, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: packet });
    const read = async (ms = 1500) => {
        const stop = new AbortController(); const t = setTimeout(() => stop.abort(), ms);
        try { return await (await fetch(at, { signal: stop.signal })).text(); } catch { return ''; } finally { clearTimeout(t); }
    };
    await send(`40${auth ? JSON.stringify(auth) : ''}`); await read();
    return { read, join: async (store) => { await send(`420${JSON.stringify(['join_store', store])}`); return /"ok":true/.test(await read()); } };
};

/* The stand-in for Lenco: it knows only the payments it is told about. */
const paid = new Map();
const lenco = GATEWAY && http.createServer((req, res) => {
    const known = paid.get(decodeURIComponent(req.url.split('/').pop().split('?')[0]));
    const mine = known && String(req.headers.authorization || '').includes(known.key);
    res.setHeader('content-type', 'application/json');
    if (!mine) { res.statusCode = 404; return res.end(JSON.stringify({ status: false, message: 'Collection not found' })); }
    res.end(JSON.stringify({ status: true, data: { status: 'successful', currency: 'ZMW', ...known, key: undefined } }));
});

const A = id('shopA'), B = id('shopB');
const OWNER = id('owner'), HIRED = id('hired'), CASH = id('cashier'), CASH2 = id('cashier2'), SUPER = id('super'), TRIALIST = id('trialist'), TWIN = id('twin');
const P = id('product'), BATCHED = id('batched');
const PASSWORD = 'Pass-word-1';
const people = [];

const seed = async () => {
    const hash = bcrypt.hashSync(PASSWORD, 4);
    const user = async (u, role, store) => {
        people.push(u);
        await q(`INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified) VALUES ($1, $1, $2, $3, $4, $5, TRUE)`,
            [u, `${u}@example.test`.toLowerCase(), hash, role, store]);
    };
    await user(OWNER, 'admin', null);
    for (const s of [A, B]) {
        await q(`INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at, is_verified, owner_id)
                 VALUES ($1, $1, 'active', 'active', 'plan_enterprise', NOW() + INTERVAL '30 days', TRUE, $2)`, [s, OWNER]);
    }
    await q('UPDATE users SET current_store_id = $1 WHERE id = $2', [A, OWNER]);
    await user(HIRED, 'admin', A); await user(CASH, 'staff', A); await user(CASH2, 'staff', A);
    await user(SUPER, 'superadmin', A); await user(TRIALIST, 'admin', null); await user(TWIN, 'admin', null);
    // Settings and the chart of accounts are made on first read, as for a real shop.
    for (const s of [A, B]) {
        await q('UPDATE users SET current_store_id = $1 WHERE id = $2', [s, OWNER]);
        await call(as(OWNER), 'POST', '/stores/switch', { storeId: s });
        await call(as(OWNER), 'GET', '/settings');
        await call(as(OWNER), 'GET', '/accounting/accounts');
    }
    await call(as(OWNER), 'POST', '/stores/switch', { storeId: A });
    await q(`UPDATE store_settings SET tax_rate = 0, override_thresholds = '{"refundAmount":100,"discountPercent":10}',
                    lenco_public_key = 'pub-shop', lenco_secret_key = 'secret-of-shop' WHERE store_id = $1`, [A]);
    for (const [p, stock] of [[P, 500], [BATCHED, 10]]) {
        await q(`INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id, image_urls) VALUES ($1, $1, $1, 100, 60, $2, 'active', $3, '{}')`, [p, stock, A]);
    }
};

const customer = async (name, credit = 0) => {
    const c = id(name);
    await q(`INSERT INTO customers (id, name, phone, created_at, store_credit, account_balance, store_id) VALUES ($1, $1, $2, NOW(), $3, 0, $4)`,
        [c, `0977${Math.floor(100000 + Math.random() * 899999)}`, credit, A]);
    return c;
};
const sale = (qty, extra = {}) => ({
    cart: [{ productId: P, name: 'x', price: 100, quantity: qty }], total: qty * 100, subtotal: qty * 100, tax: 0, discount: 0,
    paymentStatus: 'paid', amountPaid: qty * 100, payments: [{ amount: qty * 100, method: 'Cash' }], ...extra,
});
const stockOf = async (p) => Number((await q('SELECT stock FROM products WHERE id = $1', [p]))[0].stock);
const cash = as(CASH), cash2 = as(CASH2), owner = as(OWNER), hired = as(HIRED);
const mustSell = async (who, body) => {
    const r = await call(who, 'POST', '/sales', body);
    if (r.s !== 201) throw new Error(`sale refused: ${r.s} ${JSON.stringify(r.d)}`);
    return r.d.transactionId;
};

await db.connect();
if (lenco) await new Promise(r => lenco.listen(Number(GATEWAY[2]), '127.0.0.1', r));
await seed();

await group('live updates', async () => {
    const stranger = await listen(); const other = await listen({ token: token(CASH) }); const mine = await listen({ token: token(CASH) });
    check('live updates: a stranger cannot join a shop', !(await stranger.join(A)));
    check('live updates: nor can staff join a shop they are not in', !(await other.join(B)));
    check('live updates: a cashier joins their own shop', await mine.join(A));
    const [heard, , quiet] = await Promise.all([mine.read(4000), mustSell(cash, sale(1, { customerName: 'Private Person', customerPhone: '0977111222' })), stranger.read(1500)]);
    check('live updates: the sale reaches the shop and nobody else', /new_sale/.test(heard) && !/new_sale/.test(quiet));
});

await group('accounts', async () => {
    const list = (await call(hired, 'GET', '/users')).d;
    check('team: the platform account is not listed', Array.isArray(list) && list.length > 0 && !list.some(u => u.id === SUPER));
    const before = await q('SELECT id, email FROM users WHERE id = ANY($1) ORDER BY id', [[SUPER, OWNER]]);
    const a = await call(hired, 'PUT', `/users/${SUPER}`, { email: `x-${R}@example.test` });
    const b = await call(hired, 'PUT', `/users/${OWNER}`, { email: `y-${R}@example.test` });
    const after = await q('SELECT id, email FROM users WHERE id = ANY($1) ORDER BY id', [[SUPER, OWNER]]);
    check('team: a hired admin cannot take over the platform or owner account', a.s === 404 && b.s === 403 && JSON.stringify(before) === JSON.stringify(after), `${a.s} ${b.s}`);
    const made = await call(owner, 'POST', '/users', { name: 'New Cashier', email: `new-${R}@example.test`, password: PASSWORD, role: 'staff' });
    if (made.d?.id) people.push(made.d.id);
    check('team: adding a cashier does not return a password hash', made.s === 201 && !/hash|\$2[aby]\$/i.test(JSON.stringify(made.d)), made.s);
    const s1 = (await call(cash, 'GET', '/settings')).d, s2 = (await call(owner, 'GET', '/settings')).d;
    check('settings: nobody is sent the Lenco secret key, the owner included', !JSON.stringify([s1, s2]).includes('secret-of-shop') && s1.lencoReady === true && s2.lencoSecretKeySet === true);
    const key = async () => (await q('SELECT lenco_secret_key k FROM store_settings WHERE store_id = $1', [A]))[0].k;
    const saved = await call(owner, 'PUT', '/settings', { ...s2, lencoSecretKey: '' });
    check('settings: saving the form without it keeps the saved one, and does not send it back', saved.s === 200 && await key() === 'secret-of-shop' && !JSON.stringify(saved.d).includes('secret-of-shop'), saved.s);
});

await group('cancelling', async () => {
    const s = await mustSell(cash, sale(5));
    const refused = await call(cash, 'PUT', `/sales/${s}/fulfillment`, { status: 'cancelled' });
    check('cancel: a cashier needs a manager, as for a refund', refused.s === 403 && refused.d.requiresOverride === 'refund', refused.s);
    check('cancel: a manager can', (await call(owner, 'PUT', `/sales/${s}/fulfillment`, { status: 'cancelled' })).s === 200);
});

await group('till PIN', async () => {
    const easy = await call(cash, 'PUT', '/auth/till-pin', { pin: '1234' });
    await call(cash, 'PUT', '/auth/till-pin', { pin: '7391' }); await call(cash2, 'PUT', '/auth/till-pin', { pin: '5927' });
    await call(owner, 'PUT', '/auth/till-pin', { pin: '4826' });
    check('PIN: 1234 is refused', easy.s === 400);
    const swap = await call(cash2, 'POST', '/auth/till-switch', { pin: '7391' });
    check('PIN: one cashier hands over to another', swap.s === 200 && swap.d.id === CASH, swap.s);
    const up = await call(cash2, 'POST', '/auth/till-switch', { pin: '4826' });
    check('PIN: an owner’s PIN alone is not enough', up.s === 403 && up.d.code === 'PASSWORD_REQUIRED' && !up.d.token, up.s);
    const full = await call(cash2, 'POST', '/auth/till-switch', { pin: '4826', password: PASSWORD });
    check('PIN: with the password it is', full.s === 200 && full.d.id === OWNER, full.s);
    let tries = 0, blocked = false;
    for (let i = 0; i < 12 && !blocked; i++) {
        const r = await call(cash, 'POST', '/auth/till-switch', { pin: String(6100 + i * 7) });
        if (r.s === 429) blocked = true; else tries++;
        if (!blocked) await call(cash, 'POST', '/auth/till-switch', { pin: '7391' });
    }
    check('PIN: your own PIN does not buy more guesses', blocked && tries <= 5, `${tries} guesses`);
});

await group('payments', async () => {
    const none = await call(cash, 'POST', '/sales', sale(3, { payments: [] }));
    check('payment: a sale is not paid without one', none.s === 400 && none.d.code === 'PAYMENT_MISSING', none.s);
    const some = await call(cash, 'POST', '/sales', sale(3, { payments: [{ amount: 100, method: 'Cash' }] }));
    const minus = await call(cash, 'POST', '/sales', sale(3, { payments: [{ amount: 400, method: 'Cash' }, { amount: -100, method: 'Cash' }] }));
    check('payment: nor with part of one, nor a negative one', some.s === 400 && minus.s === 400, `${some.s} ${minus.s}`);
    check('payment: two that add up are fine', (await call(cash, 'POST', '/sales', sale(3, { payments: [{ amount: 100, method: 'Cash' }, { amount: 200, method: 'MTN' }] }))).s === 201);
    const typed = () => call(cash, 'POST', '/sales', sale(1, { payments: [{ amount: 100, method: 'MTN', reference: 'MP240518.1423.A12345' }] }));
    check('payment: a typed SMS reference is taken as written', (await typed()).s === 201);

    const c = await customer('credit', 100);
    const one = () => call(cash, 'POST', '/sales', sale(1, { customerId: c, storeCreditUsed: 100, total: 0, amountPaid: 0, payments: [] }));
    const rs = await Promise.all([one(), one(), one(), one()]);
    const left = Number((await q('SELECT store_credit FROM customers WHERE id = $1', [c]))[0].store_credit);
    check('store credit: spent once however many tills try', rs.filter(r => r.s === 201).length === 1 && left === 0, `${rs.map(r => r.s)} left ${left}`);
    const late = await call(cash, 'POST', '/sales', sale(1, { customerId: c, storeCreditUsed: 100, total: 0, amountPaid: 0, payments: [], timestamp: new Date(Date.now() - 36e5).toISOString() }));
    const owes = Number((await q('SELECT account_balance FROM customers WHERE id = $1', [c]))[0].account_balance);
    check('store credit: an offline sale it no longer covers becomes a debt, not a lost sale', late.s === 201 && late.d.paymentStatus === 'unpaid' && owes === 100, `${late.s} ${late.d.paymentStatus} owes ${owes}`);
});

if (!lenco) console.log('SKIP | gateway checks: LENCO_API_BASE_URL is not a local address');
else await group('gateway', async () => {
    const ref = `SP-${Date.now()}`;
    const by = (reference, qty = 2) => call(cash, 'POST', '/sales', sale(qty, { payments: [{ amount: qty * 100, method: 'MTN', reference }] }));
    const unknown = await by(ref);
    check('gateway: a payment Lenco never saw is refused', unknown.s === 400 && unknown.d.code === 'PAYMENT_NOT_CONFIRMED', unknown.s);
    paid.set(ref, { amount: '150.00', key: 'secret-of-shop' });
    check('gateway: nor one for too little', (await by(ref)).d.code === 'PAYMENT_TOO_SMALL');
    paid.set(ref, { amount: '200.00', key: 'secret-of-shop' });
    const [x, y] = await Promise.all([by(ref), by(ref)]);
    const z = await by(ref);
    check('gateway: one payment settles one sale', [x.s, y.s].sort().join() === '201,400' && z.d.code === 'PAYMENT_ALREADY_USED', `${x.s} ${y.s} ${z.s}`);
    const debtor = await customer('gwdebtor');
    const inv = await mustSell(cash, sale(2, { customerId: debtor, paymentStatus: 'unpaid', dueDate: new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10), amountPaid: 0, payments: [] }));
    const pay = await call(cash, 'POST', `/sales/${inv}/payments`, { amount: 200, method: 'MTN', reference: ref });
    check('gateway: nor can it pay off a debt afterwards', pay.s === 400 && pay.d.code === 'PAYMENT_ALREADY_USED', pay.s);

    const plan = await call(owner, 'POST', '/subscriptions/pay', { storeId: A, planId: 'plan_enterprise', method: 'card', billingCycle: 'monthly' });
    const ends = async () => +(await q('SELECT subscription_ends_at e FROM stores WHERE id = $1', [A]))[0].e;
    const state = async () => (await q('SELECT status FROM subscription_payments WHERE reference = $1', [plan.d.reference]))[0]?.status;
    const start = await ends();
    const hook = () => call({}, 'POST', '/payments/lenco/webhook', { event: 'collection.successful', data: { reference: plan.d.reference, amount: String(plan.d.amount) } });
    const early = await hook();
    check('plan: a message about a payment is not a payment', (await ends()) === start, `${early.s} ${await state()}`);
    paid.set(plan.d.reference, { amount: '1.00', key: '' });
    await hook();
    check('plan: K1 does not buy a month', (await ends()) === start, await state());
});

await group('till totals', async () => {
    const debtor = await customer('debtor');
    const inv = await mustSell(cash, sale(2, { customerId: debtor, paymentStatus: 'unpaid', dueDate: new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10), amountPaid: 0, payments: [] }));
    const mine = await call(cash, 'POST', '/cash-sessions', { openingFloat: 0 });
    const boss = await call(owner, 'POST', '/cash-sessions', { openingFloat: 500 });
    const expects = async (s) => { const { d } = await call(owner, 'GET', `/cash-sessions/${s.d.id}/report`); return Number(d.expectedCash ?? d.session?.expectedCash ?? d.totals?.expectedCash); };
    await call(cash, 'POST', `/sales/${inv}/payments`, { amount: 200, method: 'Cash' });
    await call(cash, 'POST', '/sales/quick', { items: [{ name: 'q', amount: 50, type: 'sale' }], paymentMethod: 'Cash' });
    check('till: an old debt and a quick sale count where they were taken', (await expects(mine)) === 250, await expects(mine));
    const s = await mustSell(cash, sale(3));
    const b0 = await expects(boss);
    await call(owner, 'PUT', `/sales/${s}/fulfillment`, { status: 'cancelled' });
    check('till: a cancelled cash sale leaves the drawer that paid it back', (await expects(mine)) === 550 && b0 - (await expects(boss)) === 300, `${await expects(mine)} ${await expects(boss)}`);

    const swapped = await mustSell(cash, sale(1));
    await q(`UPDATE store_settings SET override_thresholds = '{"refundAmount":1000,"discountPercent":10}' WHERE store_id = $1`, [A]);
    const ret = await call(cash, 'POST', '/returns', { originalSaleId: swapped, refundMethod: 'Exchange', returnedItems: [{ productId: P, quantity: 1, addToStock: true }] });
    if (ret.s !== 201) throw new Error(`return refused: ${ret.s} ${JSON.stringify(ret.d)}`);
    const swap = (n) => sale(2, { payments: [{ amount: 100, method: 'Exchange credit', reference: swapped }, { amount: 100, method: 'Cash' }], transactionId: id(`swap${n}`) });
    const first = await call(cash, 'POST', '/sales', swap(1));
    const again = await call(cash, 'POST', '/sales', swap(2));
    const applied = async () => Number((await q('SELECT exchange_credit_applied e FROM returns WHERE id = $1', [ret.d.id]))[0].e);
    check('exchange: returned goods pay for one sale', first.s === 201 && again.s === 503 && (await applied()) === 100, `${first.s} ${again.s} ${await applied()}`);
    await call(cash, 'PATCH', `/returns/${ret.d.id}/exchange-credit`, { exchangeCreditApplied: 0 });
    const stranger = await call(cash2, 'PATCH', `/returns/${ret.d.id}/exchange-credit`, { exchangeCreditApplied: 50 });
    check('exchange: a cashier cannot rewrite it later', (await applied()) === 100 && stranger.s === 403, stranger.s);
});

await group('returns', async () => {
    const s1 = await mustSell(cash, sale(1)); const before = await stockOf(P);
    const thrice = await call(owner, 'POST', '/returns', { originalSaleId: s1, refundMethod: 'cash', returnedItems: [1, 2, 3].map(() => ({ productId: P, quantity: 1, addToStock: true })) });
    check('return: one item cannot come back three times', thrice.s === 400 && (await stockOf(P)) === before, thrice.s);
    const two = await mustSell(cash, sale(1, { cart: [{ productId: P, price: 100, quantity: 1 }, { productId: P, price: 100, quantity: 3 }], total: 400, subtotal: 400, amountPaid: 400, payments: [{ amount: 400, method: 'Cash' }] }));
    const part = await call(owner, 'POST', '/returns', { originalSaleId: two, refundMethod: 'cash', returnedItems: [{ productId: P, quantity: 2, addToStock: true }] });
    const lines = await q('SELECT quantity::float q, returned_quantity::float r FROM sale_items WHERE sale_id = $1', [two]);
    check('return: a product on two lines comes back from one count', part.s === 201 && Number(part.d.refundAmount) === 200 && lines.reduce((a, l) => a + l.r, 0) === 2 && lines.every(l => l.r <= l.q), JSON.stringify(lines));

    await q(`INSERT INTO product_batches (id, store_id, product_id, qty_received, qty_remaining, expiry_date) VALUES ($1, $2, $3, 10, 10, CURRENT_DATE + 30)`, [id('batch'), A, BATCHED]);
    const inBatch = async () => Number((await q('SELECT qty_remaining n FROM product_batches WHERE id = $1', [id('batch')]))[0].n);
    const b = await mustSell(cash, sale(4, { cart: [{ productId: BATCHED, price: 100, quantity: 4 }] }));
    const sold = await inBatch();
    await call(owner, 'POST', '/returns', { originalSaleId: b, refundMethod: 'cash', returnedItems: [{ productId: BATCHED, quantity: 1, addToStock: true }] });
    const back = await inBatch();
    await call(owner, 'PUT', `/sales/${b}/fulfillment`, { status: 'cancelled' });
    check('batches: goods go back to the batch they left', sold === 6 && back === 7 && (await inBatch()) === 10, `${sold} ${back} ${await inBatch()}`);
});

await group('dates', async () => {
    const at = (days) => new Date(Date.now() - days * 864e5).toISOString();
    const old = await call(cash, 'POST', '/sales', sale(1, { timestamp: at(400) }));
    const offline = await call(cash, 'POST', '/sales', sale(1, { timestamp: at(3) }));
    const books = await call(owner, 'POST', '/sales', sale(1, { timestamp: at(400) }));
    check('dates: a cashier cannot hide a sale in last year', old.s === 403 && offline.s === 201 && books.s === 201, `${old.s} ${offline.s} ${books.s}`);
});

await group('retries', async () => {
    const send = (who, key) => call(who, 'POST', '/sales', sale(1, { customerPhone: '0977333444' }), { 'X-Idempotency-Key': key });
    const k = id('key'); const first = await send(cash, k); const same = await send(cash, k);
    const anon = await send({}, k); const next = await send(cash2, k);
    check('retry: the same person gets the same answer', first.s === 201 && same.d.transactionId === first.d.transactionId);
    check('retry: a stranger gets nothing', anon.s === 409 && !JSON.stringify(anon.d).includes('977333444'), anon.s);
    check('retry: the next cashier’s till is told it is recorded, not sold twice', next.s === 409 && next.d.code === 'ALREADY_RECORDED', next.s);
    const stuck = id('stuck');
    await q(`INSERT INTO idempotency_keys (key, method, path, created_at) VALUES ($1, 'POST', '/api/sales', NOW() - INTERVAL '6 hours')`, [stuck]);
    const freed = await send(cash, stuck);
    check('retry: a key left by a crash does not block the sale', freed.s === 201, freed.s);
    await q(`UPDATE idempotency_keys SET status_code = NULL, created_at = NOW() - INTERVAL '6 hours' WHERE key = $1`, [stuck]);
    const rerun = await send(cash, stuck);
    check('retry: nor sell twice if it had gone through', rerun.s === 409 && rerun.d.code === 'ALREADY_RECORDED', rerun.s);
});

await group('ZRA', async () => {
    await q(`INSERT INTO zra_config (store_id, tpin, bhf_id, dvc_srl_no, vsdc_url, enabled, initialized_at) VALUES ($1, '1000000000', '000', $1, 'http://127.0.0.1:8080', TRUE, NOW())`, [A]);
    await q(`UPDATE products SET zra_item_class_code = '50181900' WHERE store_id = $1`, [A]);
    const filings = (x) => q('SELECT id, sale_id, kind, status, last_error, payload FROM zra_filings WHERE store_id = $1 AND sale_id LIKE $2 ORDER BY kind', [A, `${x}%`]);
    const until = async (fn) => { for (let i = 0; i < 30; i++) { if (await fn()) return true; await sleep(100); } return false; };
    const quick = await call(cash, 'POST', '/sales/quick', { items: [{ name: 'q', amount: 50, type: 'sale' }], paymentMethod: 'Cash' });
    check('ZRA: a quick sale is filed too', await until(async () => (await filings(quick.d.transactionId)).length === 1));
    const s = await mustSell(cash, sale(2));
    await until(async () => (await filings(s)).length === 1);
    await call(owner, 'PUT', `/sales/${s}/fulfillment`, { status: 'cancelled' });
    const waiting = await until(async () => (await filings(s)).some(f => f.kind === 'cancel' && f.status === 'rejected'));
    check('ZRA: a cancelled sale gets a credit note, held until its invoice is through', waiting, JSON.stringify((await filings(s)).map(f => [f.kind, f.status])));
    const invoice = (await filings(s)).find(f => f.kind === 'sale');
    await q(`UPDATE zra_filings SET status = 'sending' WHERE id = $1`, [invoice.id]);
    const done = await call(cash, 'POST', '/zra/work', { filingId: invoice.id, resultCd: '000', data: { rcptNo: 41, sdcId: 'SDC1', mrcNo: 'M1', intrlData: 'x', rcptSign: 'y', vsdcRcptPbctDate: '20261225120000' } });
    const freed = await until(async () => (await filings(s)).some(f => f.kind === 'cancel' && f.status === 'pending'));
    check('ZRA: and goes by itself once it is', done.d?.status === 'filed' && freed, `${JSON.stringify(done.d)} ${JSON.stringify((await filings(s)).map(f => [f.kind, f.status, f.last_error]))}`);
    const work = await call(cash, 'GET', '/zra/work?limit=10');
    const note = JSON.stringify(work.d).includes(`${s}-CXL`);
    const kinds = JSON.stringify(work.d).match(/"kind":"(\w+)"/g) || [];
    check('ZRA: the till sees it as a refund', note && kinds.includes('"kind":"refund"') && !kinds.includes('"kind":"cancel"'), kinds.join());
});

/* The second look, the same day: ways round the approvals, and records nobody kept. */
const limits = (o) => q('UPDATE store_settings SET override_thresholds = $1 WHERE store_id = $2', [JSON.stringify(o), A]);
const logged = async (action, word) => (await q('SELECT action, details FROM audit_logs')).some(l => l.action === action && String(l.details).includes(word));
const loggedSoon = async (action, word) => { for (let i = 0; i < 20; i++) { if (await logged(action, word)) return true; await sleep(100); } return false; };
const approve = async (action, amount) => {
    await q('UPDATE users SET manager_pin_hash = $1 WHERE id = $2', [bcrypt.hashSync('739164', 4), OWNER]);
    return (await call(cash, 'POST', '/overrides', { action, amount, pin: '739164' })).d.id;
};

await group('store credit by hand', async () => {
    const gift = await call(cash, 'POST', '/customers', { name: id('mate'), phone: '0966123123', storeCredit: 500 });
    const plain = await call(cash, 'POST', '/customers', { name: id('regular'), phone: '0966123124', storeCredit: 0 });
    const boss = await call(owner, 'POST', '/customers', { name: id('moved'), phone: '0966123125', storeCredit: 40 });
    check('credit: a cashier cannot write store credit on a new customer', gift.s === 403 && plain.s === 201 && boss.s === 201, `${gift.s} ${plain.s} ${boss.s}`);
    check('credit: and what a manager gives is written down', await loggedSoon('Customer Created', '40.00 store credit'));
});

await group('approval limits', async () => {
    await limits({ refundAmount: 150, discountPercent: 10, payOutAmount: 50 });
    const s = await mustSell(cash, sale(4));
    const back = (extra = {}) => call(cash, 'POST', '/returns', { originalSaleId: s, refundMethod: 'cash', returnedItems: [{ productId: P, quantity: 1, addToStock: true }], ...extra });
    const one = await back(), two = await back();
    check('refund: a large one cannot be split into small ones', one.s === 201 && two.s === 403 && two.d.requiresOverride === 'refund' && Number(two.d.amount) === 100, `${one.s} ${two.s} ${two.d.amount}`);
    const sneak = await call(cash, 'PUT', `/sales/${s}/fulfillment`, { status: 'cancelled' });
    check('refund: nor finished off as a cancel', sneak.s === 403, sneak.s);
    const allowed = await back({ overrideId: await approve('refund', 100) });
    check('refund: a manager can still allow it', allowed.s === 201, `${allowed.s} ${allowed.d.message}`);

    const { d: acc } = await call(cash, 'GET', '/expenses/accounts');
    const till = acc.paymentAccounts.find(a => /cash/i.test(a.name)), owed = (await q("SELECT id FROM accounts WHERE store_id = $1 AND sub_type = 'accounts_payable' LIMIT 1", [A]))[0];
    const spend = (amount, extra = {}) => call(cash, 'POST', '/expenses', { date: new Date().toISOString().slice(0, 10), description: 'taxi', amount, expenseAccountId: acc.expenseAccounts[0].id, paymentAccountId: till.id, ...extra });
    const big = await spend(900), small = await spend(20), later = await spend(900, { paymentAccountId: owed.id });
    check('expense: money out answers to the pay-out limit', big.s === 403 && big.d.requiresOverride === 'pay_out' && small.s === 201 && later.s === 201, `${big.s} ${small.s} ${later.s}`);
    const ok = await spend(900, { overrideId: await approve('pay_out', 900) });
    check('expense: a manager can allow it', ok.s === 201, `${ok.s} ${ok.d.message}`);

    const sized = id('sized');
    await q(`INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id, image_urls, variants) VALUES ($1, $1, $1, 200, 60, 50, 'active', $2, '{}', '[{"name":"Small","price":20},{"name":"Large","price":200}]')`, [sized, A]);
    const at = (price) => call(cash, 'POST', '/sales', { cart: [{ productId: sized, name: 'Large', price, quantity: 1 }], total: price, subtotal: price, tax: 0, discount: 0, paymentStatus: 'paid', amountPaid: price, payments: [{ amount: price, method: 'Cash' }] });
    const cheap = await at(20), full = await at(200);
    check('sizes: a large cannot go at the small one’s price', cheap.s === 403 && cheap.d.requiresOverride === 'discount' && full.s === 201, `${cheap.s} ${full.s}`);

    const quick = (name, type) => call(cash, 'POST', '/sales/quick', { items: [{ name, amount: 1, type }], paymentMethod: 'Cash' });
    const known = await quick(` ${P.toUpperCase()} `, 'sale'), service = await quick(P, 'service'), odd = await quick(id('odd job'), 'service');
    check('quick sale: not for something the shop stocks', known.s === 400 && known.d.code === 'IN_CATALOGUE' && service.s === 400 && odd.s === 201, `${known.s} ${service.s} ${odd.s}`);
    check('quick sale: what was typed is written down', await loggedSoon('Quick Sale', id('odd job')));
});

await group('new shop', async () => {
    const N = id('newowner'); people.push(N);
    await q(`INSERT INTO users (id, name, email, password_hash, role, is_verified) VALUES ($1, $1, $2, 'x', 'admin', TRUE)`, [N, `${N}@example.test`]);
    const shop = await call(as(N), 'POST', '/stores/register', { name: id('New Shop'), planId: 'plan_basic', address: 'x' });
    const [row] = await q('SELECT override_thresholds t FROM store_settings WHERE store_id = $1', [shop.d.store?.id]);
    check('new shop: starts with limits', row?.t?.discountPercent === 10 && row.t.refundAmount === 200 && row.t.payOutAmount === 200, JSON.stringify(row));
    const none = await call(as(N), 'POST', '/overrides', { action: 'refund', amount: 5, pin: '111222' });
    check('new shop: says so when nobody has an approval PIN', none.d.code === 'NO_MANAGER_PIN', JSON.stringify(none.d));
});

await group('open bills', async () => {
    await limits({ refundAmount: 250 });
    const open = async (n) => (await call(cash, 'POST', '/hospitality/tabs', { label: id(n), items: [{ productId: P, quantity: 6 }] })).d;
    const t = await open('table'); const line = t.items[0].id;
    const to = (quantity, extra = {}, who = cash) => call(who, 'PATCH', `/hospitality/tabs/${t.id}/items/${line}`, { quantity, ...extra });
    const slip = await to(5);
    await q(`UPDATE open_tab_items SET created_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [line]);
    const a = await to(4), b = await to(3), c = await to(2), gone = await call(cash, 'DELETE', `/hospitality/tabs/${t.id}/items/${line}`);
    const now = (await call(cash, 'GET', `/hospitality/tabs/${t.id}`)).d;
    check('bill: served items cannot be taken off a few at a time', slip.s === 200 && a.s === 200 && b.s === 200 && c.s === 403 && c.d.requiresOverride === 'refund' && gone.s === 403 && now.items[0].quantity === 3, `${slip.s} ${a.s} ${b.s} ${c.s} ${gone.s}`);
    check('bill: each one is written down', await loggedSoon('Bill Item Removed', id('table')));
    const ok = await to(2, { overrideId: await approve('refund', 100) });
    check('bill: a manager can allow it', ok.s === 200, ok.s);
    const small = await mustSell(cash, sale(1));
    await call(cash, 'POST', `/hospitality/tabs/${t.id}/claim`);
    const paid1 = await call(cash, 'POST', `/hospitality/tabs/${t.id}/close`, { saleId: small });
    check('bill: one settled for less than was on it is reported', paid1.s === 200 && await loggedSoon('Bill Settled Short', '100.00'), paid1.s);
    const u = await open('other');
    const reuse = await call(cash, 'POST', `/hospitality/tabs/${u.id}/close`, { saleId: small });
    check('bill: one sale cannot pay two', reuse.s === 409 && reuse.d.code === 'SALE_ALREADY_USED', reuse.s);
});

await group('cash with no till open', async () => {
    await limits({});
    const NEW = id('newcashier'); people.push(NEW);
    await q(`INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified) VALUES ($1, $1, $2, 'x', 'staff', $3, TRUE)`, [NEW, `${NEW}@example.test`, A]);
    const me = as(NEW);
    const card = await mustSell(me, sale(1, { payments: [{ amount: 100, method: 'Card' }] }));
    const tillOf = async (s) => (await q('SELECT cash_session_id c FROM sales WHERE transaction_id = $1', [s]))[0].c;
    const [x, y] = await Promise.all([mustSell(me, sale(1)), mustSell(me, sale(2))]);
    const auto = await tillOf(x);
    check('till: cash taken with none open goes to one the server opens', (await tillOf(card)) === null && !!auto && auto === (await tillOf(y)), `${auto} ${await tillOf(y)}`);
    const seen = await call(me, 'GET', '/cash-sessions/current');
    const opened = await call(me, 'POST', '/cash-sessions', { openingFloat: 50 });
    const report = await call(owner, 'GET', `/cash-sessions/${auto}/report`);
    check('till: opening it brings that cash along to be counted', seen.d === null && opened.s === 201 && opened.d.id === auto && Number(opened.d.cashTakenBefore) === 300 && Number(report.d.expectedCash) === 350, `${opened.s} ${opened.d.cashTakenBefore} ${report.d.expectedCash}`);
    const twice = await call(me, 'POST', '/cash-sessions', { openingFloat: 50 });
    const boss = await tillOf(await mustSell(hired, sale(1)));
    check('till: still only one each, and none for a manager', twice.s === 409 && boss === null, `${twice.s} ${boss}`);

    // Offline sales sent after the cashiers changed over.
    const note = (await call(me, 'GET', '/auth/me')).d.soldByToken;
    const sent = await call(cash2, 'POST', '/sales', sale(1, { soldBy: note, timestamp: new Date(Date.now() - 36e5).toISOString() }));
    const forged = await call(cash2, 'POST', '/sales', sale(1, { soldBy: jwt.sign({ soldBy: NEW, store: A }, 'not-the-secret') }));
    const who = async (r) => (await q('SELECT attended_by_id a, cash_session_id c FROM sales WHERE transaction_id = $1', [r.d.transactionId]))[0];
    const [w1, w2] = [await who(sent), await who(forged)];
    check('offline: a sale stays with the cashier who made it', w1.a === NEW && w1.c === auto && !('soldBy' in sent.d), JSON.stringify(w1));
    check('offline: nobody can put one in a colleague’s name', w2.a === CASH2, JSON.stringify(w2));
    const login = await call({ Authorization: `Bearer ${note}` }, 'GET', '/products');
    check('offline: that note cannot be used to sign in', login.s === 401, login.s);
});

await group('ZRA receipt numbers', async () => {
    const owed = async () => {
        const s = await mustSell(cash, sale(1));
        for (let i = 0; i < 30; i++) { const [f] = await q('SELECT id FROM zra_filings WHERE sale_id = $1', [s]); if (f) return f.id; await sleep(100); }
        throw new Error('no filing');
    };
    const [f1, f2, f3] = [await owed(), await owed(), await owed()];
    const report = (filingId, rcptNo) => call(cash, 'POST', '/zra/work', { filingId, resultCd: '000', data: { rcptNo, sdcId: 'SDC1', mrcNo: 'M1', intrlData: 'x', rcptSign: 'y', vsdcRcptPbctDate: '20261225120000' } });
    const row = async (f) => (await q('SELECT status, rcpt_no::int n, last_error e FROM zra_filings WHERE id = $1', [f]))[0];
    const a = await report(f1, 900), dup = await report(f2, 900), low = await report(f3, 899), again = await report(f1, 950);
    const [r1, r2, r3] = [await row(f1), await row(f2), await row(f3)];
    check('ZRA: a number already used does not file a second sale', a.d.status === 'filed' && dup.d.status === 'rejected' && r2.status === 'rejected' && /900/.test(r1.e || ''), JSON.stringify([r1, r2]));
    check('ZRA: one out of order is filed, and marked to be checked', low.d.status === 'filed' && r3.status === 'filed' && /lower/.test(r3.e || ''), JSON.stringify(r3));
    check('ZRA: a filed receipt cannot be rewritten', r1.n === 900, r1.n);
});

await group('trials', async () => {
    // A number of its own each run: a claimed trial is kept for good, so a fixed one passed only once per database.
    const phone = `0977 ${String(Date.now()).slice(-6)}`;
    const open = (who, name) => call(as(who), 'POST', '/stores/register', { name: `${name} ${R}`, planId: 'plan_basic', phone, address: 'x' });
    const [x, y] = await Promise.all([open(TRIALIST, 'Trial One'), open(TRIALIST, 'Trial Two')]);
    const states = [x, y].map(r => r.d?.store?.subscriptionStatus).sort().join();
    check('trial: one per owner, even two sign-ups at once', states === 'past_due,trial', states);
    const twin = await open(TWIN, 'Twin');
    check('trial: nor another for the same phone number', twin.d?.store?.subscriptionStatus === 'past_due', twin.d?.store?.subscriptionStatus);
    const locked = await call(as(TWIN), 'GET', '/products');
    check('trial: that shop is locked until it pays, but can see the plans', locked.s === 402 && (await call(as(TWIN), 'GET', '/subscriptions/plans')).s === 200, locked.s);

    const crowd = Array.from({ length: 8 }, (_, i) => id(`crowd${i}`));
    for (const u of crowd) { people.push(u); await q(`INSERT INTO users (id, name, email, password_hash, role, is_verified) VALUES ($1, $1, $2, 'x', 'admin', TRUE)`, [u, `${u}@example.test`]); }
    const names = Array.from({ length: 80 }, (_, i) => id(`walkin${i}`));
    const rs = await Promise.all([
        ...crowd.map(u => call(as(u), 'POST', '/stores/register', { name: u, planId: 'plan_basic', address: 'x' })),
        ...names.map((n, i) => call(owner, 'POST', '/customers', { name: n, phone: `09550${10000 + i}` })),
    ]);
    const shops = (await q('SELECT COUNT(*)::int n FROM stores WHERE name = ANY($1)', [crowd]))[0].n;
    const kept = (await q('SELECT COUNT(*)::int n FROM customers WHERE name = ANY($1)', [names]))[0].n;
    const okShops = rs.slice(0, 8).filter(r => r.s === 201).length, okPeople = rs.slice(8).filter(r => r.s === 201).length;
    const idle = (await q(`SELECT COUNT(*)::int n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'`))[0].n;
    check('sign-up: a rush loses nothing', okShops === 8 && shops === 8 && okPeople > 0 && kept === okPeople && idle === 0, `shops ${okShops}/${shops} customers ${okPeople}/${kept} stuck ${idle}`);
});

// Leave nothing another suite could trip over.
await q(`UPDATE stores SET status = 'suspended' WHERE id = ANY($1) OR owner_id = ANY($2)`, [[A, B], people]).catch(() => {});
await q('DELETE FROM users WHERE id = $1', [SUPER]).catch(() => {});
await db.end();
lenco?.close();
console.log(`\n${pass}/${pass + fail} checks passed`);
process.exit(fail ? 1 : 0);

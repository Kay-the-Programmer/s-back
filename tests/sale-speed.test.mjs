/**
 * The till's sale path: fast, and still exact.
 *
 * POST /sales is the busiest write in the system. This suite pins both halves
 * of what it must be:
 *
 *   ACCURACY — the cases a faster implementation is most likely to break:
 *     - the same product on two lines (a batched stock UPDATE applies a
 *       joined row only ONCE, so lines must be summed first);
 *     - two tills selling the same products in opposite orders at once
 *       (row locks taken in cart order deadlock; they must be taken in a
 *       fixed order);
 *     - expiry batches consumed first-expiring-first;
 *     - untracked lines (made-to-order) moving no stock and carrying no cost;
 *     - every journal entry balanced, every sale_items row present.
 *
 *   SPEED — median latency of a 6-line sale, with a low-stock line in it (the
 *     alert used to be sent while the sale's transaction held its locks).
 *
 * Run against a live API + DB:
 *   API_URL=http://localhost:5000/api \
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   node tests/sale-speed.test.mjs
 * SPEED_BUDGET_MS (default 400) fails the run if the median is slower.
 */
import pg from 'pg';
import bcrypt from 'bcryptjs';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';
const BUDGET = Number(process.env.SPEED_BUDGET_MS || 400);

const RUN = `speed-${Date.now()}`;
const STORE_ID = `store-${RUN}`;
const USER_ID = `user-${RUN}`;
const EMAIL = `${RUN}@test.local`;
const PASSWORD = 'speedtest-password-1';
const P = (k) => `prod-${k}-${RUN}`;

const results = [];
const check = (name, ok, detail = '') => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}`);
};
const near = (a, b, tol = 0.001) => Math.abs(Number(a) - Number(b)) <= tol;

const req = async (method, path, body, headers = {}) => {
    const r = await fetch(API + path, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
};

const db = new pg.Client({ connectionString: DATABASE_URL });

const PRODUCTS = [
    // key, price, cost, stock, reorder_point, track_stock
    ['a', 10, 6, 100000, null, true],
    ['b', 20, 12, 100000, null, true],
    ['c', 30, 18, 100000, null, true],
    ['d', 40, 24, 100000, null, true],
    ['low', 5, 3, 100000, 1000000, true],   // always "low" → alert path every sale
    ['dish', 50, 20, 0, null, false],       // made to order: no stock, no cost
    ['fefo', 8, 4, 30, null, true],         // sold from expiry batches
];

const seed = async () => {
    const hash = bcrypt.hashSync(PASSWORD, 10);
    await db.query(`INSERT INTO stores (id, name, status, subscription_status) VALUES ($1, $2, 'active', 'active')`, [STORE_ID, `Speed ${RUN}`]);
    await db.query(
        `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
         VALUES ($1, 'Speed Owner', $2, $3, 'admin', $4, true)`, [USER_ID, EMAIL, hash, STORE_ID]);
    await db.query(
        `INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit, is_online_store_enabled)
         VALUES ($1, 'Speed Store', 16, '{"symbol":"K","code":"ZMW","position":"before"}', 5, true, true)`, [STORE_ID]);
    for (const [k, price, cost, stock, rp, track] of PRODUCTS) {
        await db.query(
            `INSERT INTO products (id, name, sku, price, cost_price, stock, reorder_point, track_stock, status, store_id, image_urls, tax_class)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', $9, '{}', 'standard')`,
            [P(k), `Item ${k}`, `SKU-${k}-${RUN}`, price, cost, stock, rp, track, STORE_ID]);
    }
    // Two batches: the one expiring first must be emptied first.
    await db.query(
        `INSERT INTO product_batches (id, store_id, product_id, batch_no, expiry_date, qty_received, qty_remaining)
         VALUES ($1, $3, $4, 'LATE', CURRENT_DATE + 60, 20, 20), ($2, $3, $4, 'SOON', CURRENT_DATE + 5, 10, 10)`,
        [`b-late-${RUN}`, `b-soon-${RUN}`, STORE_ID, P('fefo')]);
};

const cleanup = async () => {
    for (const t of ['journal_entry_lines', 'journal_entries', 'payments', 'sale_items', 'sales', 'cash_sessions',
        'product_batches', 'accounts', 'products', 'audit_logs', 'notifications', 'store_settings']) {
        await db.query(`DELETE FROM ${t} WHERE store_id = $1`, [STORE_ID]).catch(() => {});
    }
    await db.query('DELETE FROM users WHERE id = $1', [USER_ID]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = $1', [STORE_ID]).catch(() => {});
};

const line = (k, quantity) => {
    const p = PRODUCTS.find(x => x[0] === k);
    return { productId: P(k), name: `Item ${k}`, price: p[1], quantity };
};
const sale = (cart) => {
    const subtotal = cart.reduce((s, l) => s + l.price * l.quantity, 0);
    const tax = Math.round(subtotal * 16) / 100;
    const total = Math.round((subtotal + tax) * 100) / 100;
    return { cart, subtotal, discount: 0, tax, total, paymentStatus: 'paid', amountPaid: total, storeCreditUsed: 0,
        payments: [{ amount: total, method: 'Cash' }] };
};
const stockOf = async (k) => Number((await db.query('SELECT stock FROM products WHERE id = $1', [P(k)])).rows[0].stock);

const main = async () => {
    await db.connect();
    await seed();
    const login = await req('POST', '/auth/login', { email: EMAIL, password: PASSWORD });
    if (!login.data?.token) { console.error('FATAL: login failed', login.status, login.data); process.exit(1); }
    const H = { Authorization: `Bearer ${login.data.token}` };

    // ---- 1. a mixed basket: every line recorded, stock exact ----
    const before = { a: await stockOf('a'), b: await stockOf('b') };
    const s1 = await req('POST', '/sales', sale([line('a', 2), line('b', 1), line('dish', 3), line('low', 1)]), H);
    check('mixed basket accepted', s1.status === 201, `status=${s1.status} ${s1.status !== 201 ? JSON.stringify(s1.data).slice(0, 200) : ''}`);
    const items = await db.query('SELECT product_id, quantity, cost_at_sale FROM sale_items WHERE sale_id = $1', [s1.data?.transactionId]);
    check('one sale_items row per cart line', items.rowCount === 4, `rows=${items.rowCount}`);
    check('stock of a fell by 2', near(await stockOf('a'), before.a - 2));
    check('stock of b fell by 1', near(await stockOf('b'), before.b - 1));
    const dishRow = items.rows.find(r => r.product_id === P('dish'));
    check('made-to-order line carries no cost', dishRow && near(dishRow.cost_at_sale, 0));
    check('made-to-order line moves no stock', near(await stockOf('dish'), 0));
    const aRow = items.rows.find(r => r.product_id === P('a'));
    check('tracked line carries catalogue cost', aRow && near(aRow.cost_at_sale, 6));

    // ---- 2. the same product on two lines: both quantities come off ----
    const aBefore = await stockOf('a');
    const s2 = await req('POST', '/sales', sale([line('a', 3), line('b', 1), line('a', 4)]), H);
    check('duplicate-line sale accepted', s2.status === 201, `status=${s2.status}`);
    check('duplicate lines: stock fell by 3 + 4 = 7', near(await stockOf('a'), aBefore - 7), `fell by ${aBefore - await stockOf('a')}`);
    const dupRows = await db.query('SELECT COUNT(*)::int n FROM sale_items WHERE sale_id = $1', [s2.data?.transactionId]);
    check('duplicate lines still recorded as separate lines', dupRows.rows[0].n === 3, `rows=${dupRows.rows[0].n}`);

    // ---- 3. FEFO: the batch expiring first empties first ----
    const s3 = await req('POST', '/sales', sale([line('fefo', 12)]), H);
    check('batch-tracked sale accepted', s3.status === 201, `status=${s3.status}`);
    const batches = await db.query('SELECT batch_no, qty_remaining FROM product_batches WHERE product_id = $1 ORDER BY batch_no', [P('fefo')]);
    const soon = batches.rows.find(r => r.batch_no === 'SOON'), late = batches.rows.find(r => r.batch_no === 'LATE');
    check('FEFO: SOON batch emptied (10 → 0)', soon && near(soon.qty_remaining, 0), `SOON=${soon?.qty_remaining}`);
    check('FEFO: LATE batch gave the other 2 (20 → 18)', late && near(late.qty_remaining, 18), `LATE=${late?.qty_remaining}`);
    check('FEFO product stock fell by 12', near(await stockOf('fefo'), 18));

    // ---- 4. concurrent tills, opposite orders: no deadlock, exact stock ----
    if (!process.env.SKIP_CONC) {
    const cBefore = { a: await stockOf('a'), b: await stockOf('b'), c: await stockOf('c'), d: await stockOf('d') };
    const N = 40;
    const conc = await Promise.all(Array.from({ length: N }, (_, i) => req('POST', '/sales',
        sale(i % 2 ? [line('a', 1), line('b', 1), line('c', 1), line('d', 1)]
                   : [line('d', 1), line('c', 1), line('b', 1), line('a', 1)]), H)));
    const ok = conc.filter(r => r.status === 201).length;
    check(`${N} concurrent opposite-order sales all succeed (no deadlock)`, ok === N,
        `ok=${ok} statuses=${[...new Set(conc.map(r => r.status))].join(',')}`);
    for (const k of ['a', 'b', 'c', 'd']) {
        check(`concurrent: stock of ${k} fell by exactly ${ok}`, near(await stockOf(k), cBefore[k] - ok), `fell by ${cBefore[k] - await stockOf(k)}`);
    }
    }

    // ---- 5. ledger: every entry balanced ----
    const unbalanced = await db.query(
        `SELECT COUNT(*)::int AS n FROM (
            SELECT journal_entry_id FROM journal_entry_lines WHERE store_id = $1
            GROUP BY journal_entry_id
            HAVING ABS(SUM(CASE WHEN type='debit' THEN amount ELSE -amount END)) > 0.01) x`, [STORE_ID]);
    check('every journal entry balanced', unbalanced.rows[0].n === 0, `unbalanced=${unbalanced.rows[0].n}`);
    const saleCount = (await db.query('SELECT COUNT(*)::int n FROM sales WHERE store_id = $1', [STORE_ID])).rows[0].n;
    const jeCount = (await db.query(`SELECT COUNT(DISTINCT source_id)::int n FROM journal_entries WHERE store_id = $1 AND source_type = 'sale'`, [STORE_ID])).rows[0].n;
    check('every sale has its journal entry', saleCount === jeCount, `sales=${saleCount} journals=${jeCount}`);

    // ---- 6. speed: median of sequential 6-line sales (with a low-stock line) ----
    const times = [];
    for (let i = 0; i < 25; i++) {
        const t0 = performance.now();
        const r = await req('POST', '/sales', sale([line('a', 1), line('b', 2), line('c', 1), line('d', 1), line('low', 1), line('dish', 1)]), H);
        times.push(performance.now() - t0);
        if (r.status !== 201) { check('timed sale accepted', false, `status=${r.status}`); break; }
    }
    times.sort((x, y) => x - y);
    const median = times[Math.floor(times.length / 2)], p90 = times[Math.floor(times.length * 0.9)];
    console.log(`TIMING | 6-line sale: median ${median.toFixed(1)} ms, p90 ${p90.toFixed(1)} ms, min ${times[0].toFixed(1)} ms`);
    check(`median sale under ${BUDGET} ms`, median < BUDGET, `median=${median.toFixed(1)}ms`);
};

main()
    .catch(e => { console.error('FATAL', e); results.push({ ok: false }); })
    .finally(async () => {
        await cleanup().catch(() => {});
        await db.end().catch(() => {});
        const passed = results.filter(r => r.ok).length;
        console.log(`\n${passed}/${results.length} checks passed`);
        process.exit(passed === results.length ? 0 : 1);
    });

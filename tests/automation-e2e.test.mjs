/**
 * Store automations end to end through the API (/api/automation/*).
 *
 * Seeds a throwaway store whose products each trip one rule, checks every
 * endpoint, applies reorder points and prices, and removes the store after.
 * KEEP=1 leaves the store in place (to look at it in the browser) and prints
 * its login; remove a kept store later with CLEAN=<run id>.
 *
 * Usage:
 *   API_URL=http://localhost:5000/api \
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   node tests/automation-e2e.test.mjs
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';

const RUN = process.env.CLEAN || `autopilot-${Date.now()}`;
const STORE_ID = `store-${RUN}`;
const USER_ID = `user-${RUN}`;
const EMAIL = `${RUN}@test.local`;
const PASSWORD = 'autopilot-test-password-1';
const P = name => `prod-${name}-${RUN}`;

const results = [];
const check = (name, ok, detail = '') => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}`);
};

const req = async (method, path, body, headers = {}) => {
    const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
};

const db = new pg.Client({ connectionString: DATABASE_URL });

let saleN = 0;
const sell = async (productId, qty, price, cost, daysAgo) => {
    const id = `SALE-${RUN}-${++saleN}`;
    const ts = new Date(Date.now() - daysAgo * 86400000).toISOString();
    const total = qty * price;
    await db.query(
        `INSERT INTO sales (transaction_id, "timestamp", total, subtotal, tax, discount, payment_status, amount_paid, refund_status, store_id)
         VALUES ($1, $2, $3, $3, 0, 0, 'paid', $3, 'none', $4)`, [id, ts, total, STORE_ID]);
    await db.query(
        `INSERT INTO sale_items (sale_id, product_id, quantity, price_at_sale, cost_at_sale, returned_quantity, store_id)
         VALUES ($1, $2, $3, $4, $5, 0, $6)`, [id, productId, qty, price, cost, STORE_ID]);
};

const seed = async () => {
    const hash = bcrypt.hashSync(PASSWORD, 10);
    await db.query(`INSERT INTO stores (id, name, status, subscription_status) VALUES ($1, $2, 'active', 'active')`, [STORE_ID, `Autopilot Test Shop ${RUN}`]);
    await db.query(`INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified) VALUES ($1, 'Autopilot Owner', $2, $3, 'admin', $4, true)`, [USER_ID, EMAIL, hash, STORE_ID]);
    await db.query(
        `INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit, is_online_store_enabled, enabled_modules)
         VALUES ($1, 'Autopilot Test Shop', 0, '{"symbol":"K","code":"ZMW","position":"before"}', 5, false, false, '{}')`, [STORE_ID]);

    const product = (name, price, cost, stock, extra = {}) => db.query(
        `INSERT INTO products (id, name, sku, barcode, price, cost_price, stock, status, store_id, image_urls, created_at, reorder_point)
         VALUES ($1, $2, $1, $3, $4, $5, $6, 'active', $7, '{}', $8, $9)`,
        [P(name), name, extra.barcode || null, price, cost, stock, STORE_ID,
            new Date(Date.now() - (extra.ageDays ?? 120) * 86400000).toISOString(), extra.reorderPoint ?? null]);

    await product('soda', 10, 7.5, 40, { barcode: `600${Date.now() % 1e9}` }); // fast seller, no reorder point
    await product('bread', 12, 8, -3);                                       // negative stock
    await product('sugar', 30, 22, 0);                                       // selling at zero
    await product('oil', 20, 18, 15);                                        // cost rose 15 → 18
    await product('salt', 5, 6, 20);                                         // below cost
    await product('rice', 40, null, 8);                                      // no cost
    await product('dust', 15, 10, 10);                                       // not selling

    for (let d = 1; d <= 30; d++) await sell(P('soda'), 2, 10, 7.5, d);      // 2 a day
    await sell(P('bread'), 1, 12, 8, 2);
    await sell(P('sugar'), 2, 30, 22, 3);
    for (const d of [10, 20, 40]) await sell(P('oil'), 1, 20, 15, d);        // usual margin 25%
};

const cleanup = async () => {
    const { rows } = await db.query(`SELECT table_name FROM information_schema.columns WHERE column_name = 'store_id' AND table_schema = 'public'`);
    for (let pass = 0; pass < 4; pass++) {
        for (const { table_name } of rows) {
            if (table_name === 'stores') continue;
            await db.query(`DELETE FROM "${table_name}" WHERE store_id = $1`, [STORE_ID]).catch(() => {});
        }
    }
    await db.query('DELETE FROM users WHERE id = $1', [USER_ID]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = $1', [STORE_ID]).catch(() => {});
};

const main = async () => {
    await db.connect();
    if (process.env.CLEAN) { await cleanup(); console.log(`Removed ${RUN}`); await db.end(); return; }
    await seed();
    try {
        const login = await req('POST', '/auth/login', { email: EMAIL, password: PASSWORD });
        if (!login.data?.token) throw new Error(`login failed: ${login.status} ${JSON.stringify(login.data)}`);
        const H = { Authorization: `Bearer ${login.data.token}` };

        const noAuth = await req('GET', '/automation/stock-health');
        check('needs a login', noAuth.status === 401, `status ${noAuth.status}`);

        const health = await req('GET', '/automation/stock-health', null, H);
        const kind = name => health.data.items?.filter(i => i.productId === P(name)).map(i => i.kind) || [];
        check('stock health loads', health.status === 200, `status ${health.status}`);
        check('negative stock flagged', kind('bread').includes('negative_stock'));
        check('selling at zero flagged', kind('sugar').includes('selling_at_zero'));
        check('below cost flagged', kind('salt').includes('below_cost'));
        check('missing cost flagged', kind('rice').includes('missing_cost'));
        check('dead stock flagged', kind('dust').includes('dead_stock'));
        check('healthy seller not flagged', kind('soda').length === 0, JSON.stringify(kind('soda')));
        check('high severity first', health.data.items?.[0]?.severity === 'high');

        const reorder = await req('GET', '/automation/reorder-points', null, H);
        const soda = reorder.data.items?.find(i => i.productId === P('soda'));
        check('soda learns 2/day × 10 days = 20', soda?.learned === 20, JSON.stringify(soda));
        const applied = await req('POST', '/automation/reorder-points/apply', { productIds: [P('soda'), 'prod-not-mine'] }, H);
        const rp = (await db.query('SELECT reorder_point FROM products WHERE id = $1', [P('soda')])).rows[0].reorder_point;
        check('apply writes the learned value', applied.status === 200 && Number(rp) === 20, `rp ${rp}`);
        check('apply ignores products not suggested', applied.data.applied?.length === 1);
        const again = await req('GET', '/automation/reorder-points', null, H);
        check('applied item leaves the list', !again.data.items?.some(i => i.productId === P('soda')));
        const empty = await req('POST', '/automation/reorder-points/apply', { productIds: [] }, H);
        check('empty apply refused', empty.status === 400);

        const prices = await req('GET', '/automation/prices', null, H);
        const oil = prices.data.items?.find(i => i.productId === P('oil'));
        check('oil: 25% usual margin on cost 18 → 24', oil?.suggestedPrice === 24 && oil.basedOnHistory, JSON.stringify(oil));
        await req('POST', '/automation/prices/apply', { productIds: [P('oil')] }, H);
        const oilPrice = (await db.query('SELECT price FROM products WHERE id = $1', [P('oil')])).rows[0].price;
        check('price applied', Number(oilPrice) === 24, `price ${oilPrice}`);

        const pfc = await req('GET', '/automation/price-for-cost?cost=10', null, H);
        check('price for cost uses the shop margin', pfc.status === 200 && pfc.data.source === 'store' && pfc.data.price > 10, JSON.stringify(pfc.data));
        const pfcBad = await req('GET', '/automation/price-for-cost?cost=0', null, H);
        check('price for zero cost refused', pfcBad.status === 400);

        const sodaBarcode = (await db.query('SELECT barcode FROM products WHERE id = $1', [P('soda')])).rows[0].barcode;
        const bc = await req('GET', `/automation/barcode/${sodaBarcode}`, null, H);
        check('known barcode found', bc.data.found === true && bc.data.product?.id === P('soda'));
        const bcNew = await req('GET', '/automation/barcode/000111222333?cost=10', null, H);
        check('unknown barcode gets a price', bcNew.data.found === false && bcNew.data.price?.price > 10, JSON.stringify(bcNew.data));

        const sum = await req('GET', `/automation/day-summary?date=${new Date(Date.now() - 86400000).toISOString().slice(0, 10)}`, null, H);
        check('day summary loads', sum.status === 200 && typeof sum.data.message === 'string', sum.data.message);
    } finally {
        if (process.env.KEEP) console.log(`\nKEPT store ${RUN} — login ${EMAIL}. Remove with CLEAN=${RUN}`);
        else await cleanup();
        await db.end();
    }
    const failed = results.filter(r => !r.ok).length;
    console.log(`\n${results.length - failed}/${results.length} passed`);
    if (failed) process.exit(1);
};

main().catch(err => { console.error(err); process.exit(1); });

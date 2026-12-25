/**
 * A crate's price typed as the cost of one bottle, then corrected.
 *
 * Correcting the product alone must not touch past sales (a supplier's price
 * rise is not a mistake). Saying it WAS a mistake must put right the product
 * report, the headline profit, past days, returns and the books, together.
 *
 *   npm run test:past-costs
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';
const RUN = `pastcost-${Date.now()}`;
const SHOP = `store-${RUN}`, OTHER = `other-${RUN}`, USER = `user-${RUN}`, CASHIER = `till-${RUN}`;
const PASSWORD = 'pastcost-password-1';
const db = new pg.Client({ connectionString: DATABASE_URL });
const results = [];
const check = (name, ok, detail = '') => {
    results.push(!!ok);
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${!ok ? ` | ${JSON.stringify(detail)?.slice(0, 400)}` : ''}`);
};
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.011;

let H = {};
const req = async (method, path, body) => {
    const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...H }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
};
const local = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lusaka', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const today = local(new Date());
const past = local(new Date(Date.now() - 5 * 864e5));

const stores = [SHOP, OTHER];
const cleanup = async () => {
    const { rows } = await db.query(`SELECT c.table_name t FROM information_schema.columns c JOIN information_schema.tables x USING (table_schema, table_name)
        WHERE c.column_name = 'store_id' AND c.table_schema = 'public' AND x.table_type = 'BASE TABLE'`);
    await db.query('UPDATE users SET current_store_id = NULL WHERE id = ANY($1)', [[USER, CASHIER]]);
    for (let i = 0; i < 4; i++) for (const { t } of rows) await db.query(`DELETE FROM "${t}" WHERE store_id = ANY($1)`, [stores]).catch(() => {});
    for (const t of ['audit_logs', 'notifications']) await db.query(`DELETE FROM ${t} WHERE user_id = ANY($1)`, [[USER, CASHIER]]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = ANY($1)', [stores]);
    await db.query('DELETE FROM users WHERE id = ANY($1)', [[USER, CASHIER]]);
};

const profit = async (day) => {
    const s = (await req('GET', `/reports/dashboard?startDate=${day}&endDate=${day}`)).data.sales;
    return [s.totalRevenue, s.grossProfit, s.netIncome];
};
const row = async (id, day) => (await req('GET', `/reports/product-sales?startDate=${day}&endDate=${day}`)).data.items.find(i => i.productId === id);
const same = (a, b) => a.every((v, i) => near(v, b[i]));
const one = async (sql, params) => Object.values((await db.query(sql, params)).rows[0] || { v: 0 })[0];
const balance = async (sub) => Number(await one('SELECT balance FROM accounts WHERE store_id = $1 AND sub_type = $2', [SHOP, sub]) || 0);
/** Inventory in the books equals the shelf, every entry balances, stored balances are right. */
const tied = async () => {
    const gl = Number(await one(`SELECT COALESCE(SUM(CASE WHEN l.type='debit' THEN l.amount ELSE -l.amount END), 0) v
        FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id WHERE l.store_id = $1 AND a.sub_type = 'inventory'`, [SHOP]));
    const shelf = Number(await one('SELECT COALESCE(SUM(stock * cost_price), 0) v FROM products WHERE store_id = $1', [SHOP]));
    const bad = (await db.query(`SELECT journal_entry_id FROM journal_entry_lines WHERE store_id = $1 GROUP BY 1
        HAVING ABS(SUM(CASE WHEN type='debit' THEN amount ELSE -amount END)) > 0.01`, [SHOP])).rowCount;
    const stored = (await db.query(`SELECT a.name FROM accounts a WHERE a.store_id = $1 AND ABS(a.balance - COALESCE((
        SELECT SUM(CASE WHEN (l.type='debit') = a.is_debit_normal THEN l.amount ELSE -l.amount END)
          FROM journal_entry_lines l WHERE l.account_id = a.id), 0)) > 0.011`, [SHOP])).rows;
    return { ok: near(gl, shelf) && !bad && !stored.length, gl, shelf, bad, stored };
};

const run = async () => {
    await db.connect();
    const ends = new Date(Date.now() + 30 * 864e5).toISOString();
    for (const id of stores) {
        await db.query(`INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at) VALUES ($1, $1, 'active', 'active', 'plan_enterprise', $2)`, [id, ends]);
        await db.query(`INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit) VALUES ($1, $1, 0, '{"symbol":"K","code":"ZMW","position":"before"}', 5, FALSE)`, [id]);
    }
    await db.query(`INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified) VALUES ($1, 'Owner', $2, $3, 'admin', $4, TRUE)`,
        [USER, `${RUN}@test.local`, await bcrypt.hash(PASSWORD, 10), SHOP]);
    await db.query('UPDATE stores SET owner_id = $1 WHERE id = ANY($2)', [USER, stores]);
    await db.query(`INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id) VALUES ($1, 'Theirs', $1, 10, 5, 5, 'active', $2)`, [`p-${OTHER}`, OTHER]);
    H = { Authorization: `Bearer ${(await req('POST', '/auth/login', { email: `${RUN}@test.local`, password: PASSWORD })).data.token}` };

    const make = async (name, stock) => (await req('POST', '/products', { name, sku: `${name}-${RUN}`, price: 15, cost_price: 200, stock, status: 'active' })).data.id;
    const sell = async (id, qty, day) => {
        const r = await req('POST', '/sales', { cart: [{ productId: id, name: 'Beer', price: 15, quantity: qty }], paymentStatus: 'paid', payments: [{ amount: 15 * qty, method: 'Cash' }] });
        if (day) await req('PATCH', `/sales/${r.data.transactionId}/date`, { timestamp: `${day}T10:00:00+02:00` });
        return r.data.transactionId;
    };

    const beer = await make('Mosi', 100);
    const old = await sell(beer, 10, past);
    await sell(beer, 4);
    const gone = await sell(beer, 3);
    await req('PUT', `/sales/${gone}/fulfillment`, { status: 'cancelled' });
    const back = await req('POST', '/returns', { originalSaleId: old, refundMethod: 'cash', returnedItems: [{ productId: beer, productName: 'Mosi', quantity: 2, reason: 'test', addToStock: true }] });
    check('setup: a return is taken', back.status === 201, back.data);
    check('a crate price typed as a bottle shows a loss', near((await row(beer, past)).profit, 150 - 2000), await row(beer, past));
    check('the books match the shelf to start with', (await tied()).ok, await tied());

    // ── Correct the product ──
    const put = await req('PUT', `/products/${beer}`, { cost_price: 10 });
    check('the cost is corrected', put.status === 200 && near(put.data.costPrice, 10), put.data);
    check('on its own, that leaves past sales as they were', near((await row(beer, past)).profit, -1850));
    const seen = (await req('GET', `/products/${beer}/past-costs`)).data;
    check('it names the sales at the old cost, not the cancelled one',
        seen.groups?.length === 1 && near(seen.groups[0].cost, 200) && seen.groups[0].sales === 2 && near(seen.groups[0].units, 14), seen);

    // ── It was a mistake ──
    const stale = await req('POST', `/products/${beer}/past-costs`, { costs: [200], cost: 9 });
    check('a cost that moved since is refused', stale.status === 400, stale.data);
    const fixed = await req('POST', `/products/${beer}/past-costs`, { costs: [200], cost: 10 });
    check('past sales are fixed', fixed.status === 200 && fixed.data.sales === 2, fixed.data);
    check('the product report shows the true profit', near((await row(beer, past)).profit, 50), await row(beer, past));
    check('the headline on the past day follows', same(await profit(past), [150, 50, 50]), await profit(past));
    // Today: 4 sold (60 - 40), 2 returned (-30 + 20).
    check('today follows too, returns and the cancelled sale included', same(await profit(today), [30, 10, 10]), await profit(today));
    check('the books still match the shelf', (await tied()).ok, await tied());
    check('opening stock is the owner\'s at its true value: 100 x 10', near(await balance('owner_equity'), 1000), await balance('owner_equity'));
    const entries = () => one('SELECT COUNT(*)::int c FROM journal_entries WHERE store_id = $1', [SHOP]);
    const n = await entries();
    const again = await req('POST', `/products/${beer}/past-costs`, { costs: [200], cost: 10 });
    check('doing it twice changes nothing', again.status === 200 && again.data.sales === 0 && n === await entries(), again.data);
    const undo = await req('PUT', `/sales/${old}/fulfillment`, { status: 'cancelled' });
    check('cancelling a fixed sale still leaves the books matched', undo.status === 200 && (await tied()).ok, await tied());

    // ── A shop that corrected before this existed: no product id on the entry ──
    const cola = await make('Cola', 50);
    await sell(cola, 5, past);
    await req('PUT', `/products/${cola}`, { cost_price: 10 });
    await db.query(`UPDATE journal_entries SET source_id = NULL WHERE store_id = $1 AND description LIKE 'Cost price corrected: Cola%'`, [SHOP]);
    const before = await profit(today);
    await req('POST', `/products/${cola}/past-costs`, { costs: [200], cost: 10 });
    const after = await profit(today);
    check('its old write-down stops eating into profit', near(after[2] - before[2], 45 * 190), [before, after]);
    check('no stock revaluation is left over', near(await balance('stock_revaluation'), 0), await balance('stock_revaluation'));
    check('and the books match', (await tied()).ok, await tied());

    // ── Stock taken in by hand sits in GR/IR, not the owner's capital ──
    const water = await make('Water', 0);
    const took = await req('PATCH', `/products/${water}/stock`, { newQuantity: 24, reason: 'Receiving Stock' });
    await sell(water, 4);
    await req('PUT', `/products/${water}`, { cost_price: 10 });
    await req('POST', `/products/${water}/past-costs`, { costs: [200], cost: 10 });
    check('what is owed for received stock comes down to its true value', near(await balance('gr_ir'), 240), [took.data, await balance('gr_ir')]);
    check('books match again', (await tied()).ok, await tied());

    // ── Closed months, other shops, cashiers ──
    const gin = await make('Gin', 20);
    await sell(gin, 1, past);
    await sell(gin, 1);
    await req('PUT', `/products/${gin}`, { cost_price: 10 });
    await db.query('UPDATE store_settings SET books_locked_until = $2 WHERE store_id = $1', [SHOP, past]);
    const closed = (await req('GET', `/products/${gin}/past-costs`)).data;
    check('a closed day is counted apart', closed.closedSales === 1 && closed.groups[0]?.sales === 1, closed);
    const partly = await req('POST', `/products/${gin}/past-costs`, { costs: [200], cost: 10 });
    check('and left as filed', partly.data.sales === 1 && near((await row(gin, past)).profit, -185), partly.data);
    check('another shop\'s product is out of reach', (await req('GET', `/products/p-${OTHER}/past-costs`)).status === 404
        && (await req('POST', `/products/p-${OTHER}/past-costs`, { costs: [1], cost: 5 })).status === 404);
    await db.query(`INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified) VALUES ($1, 'Till', $2, $3, 'staff', $4, TRUE)`,
        [CASHIER, `till-${RUN}@test.local`, await bcrypt.hash(PASSWORD, 10), SHOP]);
    const till = await req('POST', '/auth/login', { email: `till-${RUN}@test.local`, password: PASSWORD });
    H = { Authorization: `Bearer ${till.data.token}` };
    check('a cashier cannot see or change costs', (await req('GET', `/products/${beer}/past-costs`)).status === 403
        && (await req('POST', `/products/${beer}/past-costs`, { costs: [1], cost: 10 })).status === 403);
};

run().catch(e => { results.push(false); console.error(e); }).finally(async () => {
    await cleanup().catch(e => console.error('cleanup', e.message));
    await db.end();
    console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
    process.exit(results.every(Boolean) ? 0 : 1);
});

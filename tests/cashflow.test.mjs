/**
 * Money in and out on the Reports screen: every tender, not only notes.
 *
 * Only the Cash on Hand account was counted, so a shop paid mostly by mobile
 * money was told next to nothing had come in.
 *
 *  - Notes, mobile money and bank all count, in and out.
 *  - A credit sale counts on the day it is paid, not the day it is sold.
 *  - Banking the day's cash is neither money in nor money out.
 *  - A bill paid from two accounts is listed once, for what it came to.
 *
 *   npm run test:cashflow
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';
const RUN = `cashflow-${Date.now()}`;
const SHOP = `store-${RUN}`, USER = `user-${RUN}`, P = `p-${RUN}`, DEBTOR = `debt-${RUN}`;
const PASSWORD = 'cashflow-password-1';
const db = new pg.Client({ connectionString: DATABASE_URL });
const results = [];
const check = (name, ok, detail = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${ok || detail === '' ? '' : ` | ${detail}`}`); };
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;

let H = {};
const req = async (method, path, body) => {
    const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...H }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
};
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lusaka', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

const cleanup = async () => {
    const { rows } = await db.query(`SELECT c.table_name t FROM information_schema.columns c JOIN information_schema.tables x USING (table_schema, table_name)
        WHERE c.column_name = 'store_id' AND c.table_schema = 'public' AND x.table_type = 'BASE TABLE'`);
    await db.query('UPDATE users SET current_store_id = NULL WHERE id = $1', [USER]);
    for (let i = 0; i < 4; i++) for (const { t } of rows) await db.query(`DELETE FROM "${t}" WHERE store_id = $1`, [SHOP]).catch(() => {});
    for (const t of ['audit_logs', 'notifications']) await db.query(`DELETE FROM ${t} WHERE user_id = $1`, [USER]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = $1', [SHOP]);
    await db.query('DELETE FROM users WHERE id = $1', [USER]);
};

const flow = async () => (await req('GET', `/reports/dashboard?startDate=${today}&endDate=${today}`)).data.cashflow;
const says = f => `in ${f?.totalInflow}, out ${f?.totalOutflow}, net ${f?.netCashflow}`;

const run = async () => {
    await db.connect();
    await db.query(`INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at) VALUES ($1, $1, 'active', 'active', 'plan_enterprise', $2)`, [SHOP, new Date(Date.now() + 30 * 864e5).toISOString()]);
    await db.query(`INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit) VALUES ($1, $1, 0, '{"symbol":"K","code":"ZMW","position":"before"}', 5, FALSE)`, [SHOP]);
    await db.query(`INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id, track_stock) VALUES ($1, 'Lager', $1, 50, 30, 100, 'active', $2, TRUE)`, [P, SHOP]);
    await db.query(`INSERT INTO customers (id, name, phone, store_id) VALUES ($1, 'Debtor', '0970000021', $2)`, [DEBTOR, SHOP]);
    await db.query(`INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified) VALUES ($1, 'Owner', $2, $3, 'admin', $4, TRUE)`,
        [USER, `${RUN}@test.local`, await bcrypt.hash(PASSWORD, 10), SHOP]);
    await db.query('UPDATE stores SET owner_id = $1 WHERE id = $2', [USER, SHOP]);
    const login = await req('POST', '/auth/login', { email: `${RUN}@test.local`, password: PASSWORD });
    H = { Authorization: `Bearer ${login.data.token}` };

    const cart = quantity => [{ productId: P, name: 'Lager', price: 50, quantity }];
    const sell = (quantity, method) => req('POST', '/sales', { cart: cart(quantity), paymentStatus: 'paid', payments: [{ amount: 50 * quantity, method }] });

    const sold = [await sell(2, 'CASH'), await sell(6, 'AIRTEL'), await sell(1, 'Zanaco card')];
    check('K100 cash, K300 Airtel and K50 card sales are accepted', sold.every(s => s.status === 201), sold.map(s => s.status).join());
    const a = await flow();
    check('all K450 is money in, whichever way it was paid', near(a.totalInflow, 450) && near(a.totalOutflow, 0), says(a));

    const credit = await req('POST', '/sales', { cart: cart(4), customerId: DEBTOR, paymentStatus: 'unpaid', payments: [], amountPaid: 0, dueDate: new Date(Date.now() + 7 * 864e5).toISOString() });
    const b = await flow();
    check('a K200 credit sale brings in nothing yet', credit.status === 201 && near(b.totalInflow, 450), `${credit.status} ${says(b)}`);
    const paid = await req('POST', `/sales/${credit.data.transactionId}/payments`, { amount: 200, method: 'MTN', date: new Date().toISOString() });
    const c = await flow();
    check('it counts when the customer pays', paid.status < 300 && near(c.totalInflow, 650), `${paid.status} ${says(c)}`);

    const accounts = (await req('GET', '/accounting/accounts')).data;
    const acct = n => accounts.find(x => x.number === n);
    const [cash, momo, bank, other] = ['1010', '1020', '1030', '6090'].map(acct);
    const post = (description, lines) => req('POST', '/accounting/journal-entries', { date: new Date().toISOString(), description, lines: lines.map(([x, type, amount]) => ({ accountId: x.id, accountName: x.name, type, amount })) });
    const banked = await post('Cash banked', [[bank, 'debit', 80], [cash, 'credit', 80]]);
    const d = await flow();
    check("banking K80 of the day's cash is neither in nor out", banked.status < 300 && near(d.totalInflow, 650) && near(d.totalOutflow, 0), `${banked.status} ${JSON.stringify(banked.data).slice(0, 120)} ${says(d)}`);

    const expense = await req('POST', '/expenses', {
        date: today, description: 'Band', amount: 25, category: 'Other',
        expenseAccountId: other.id, expenseAccountName: other.name, paymentAccountId: momo.id, paymentAccountName: momo.name,
    });
    const split = await post('Repairs, paid from two accounts', [[other, 'debit', 60], [cash, 'credit', 20], [momo, 'credit', 40]]);
    const e = await flow();
    check('K25 paid by Airtel and K60 paid from two accounts are K85 out', expense.status === 201 && split.status < 300 && near(e.totalOutflow, 85) && near(e.netCashflow, 565), `${expense.status} ${split.status} ${says(e)}`);
    const listed = (e.outflowBreakdown || []).reduce((t, x) => t + Number(x.amount), 0);
    check('and the list of what it went on adds up to the same K85', near(listed, 85), JSON.stringify(e.outflowBreakdown));
    const days = Object.values(e.cashflowTrend || {});
    check('so does the daily trend', near(days.reduce((t, x) => t + x.inflow, 0), 650) && near(days.reduce((t, x) => t + x.outflow, 0), 85), JSON.stringify(e.cashflowTrend));
};

let crashed = false;
await run().catch(e => { crashed = true; console.error(e); });
await cleanup().catch(e => console.error('cleanup:', e.message));
await db.end();
console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(crashed || results.includes(false) ? 1 : 0);

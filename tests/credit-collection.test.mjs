/**
 * Selling on credit and collecting it: a due date on every credit sale, the
 * till's list of who owes, paying it off, and the morning notice to the shop.
 *
 * Needs a running API on the same database. Sends nothing.
 *
 *   npm run build && node tests/credit-collection.test.mjs
 */
import bcrypt from 'bcryptjs';
import { createRequire } from 'module';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
process.env.DATABASE_URL ||= 'postgresql://postgres:password@localhost:5432/salepilot';
const require = createRequire(import.meta.url);
const { runCollectionNotices } = require('../dist/services/followup-notice.service.js');
const { dueDateFrom } = require('../dist/services/receivables.js');

const RUN = `collect-${Date.now()}`;
const OTHER = `${RUN}-other`;
const PASSWORD = 'collect-password-1';
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
await db.query(`SET TIME ZONE 'Africa/Lusaka'`);

const results = [];
const check = (name, ok, detail = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${ok || detail === '' ? '' : ` | ${JSON.stringify(detail)}`}`); };
const tokens = {};
const req = async (who, method, path, body) => {
    const r = await fetch(API + path, {
        method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens[who]}` }, body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json().catch(() => null) };
};
const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lusaka' }).format(new Date());
const at = (n, time = '10:00') => new Date(Date.parse(`${TODAY}T${time}:00+02:00`) + n * 864e5);
const day = n => at(n).toISOString().slice(0, 10);

let n = 0;
const sell = (customerId, o = {}) => req('staff', 'POST', '/sales', {
    transactionId: `${RUN}-s${++n}`, cart: [{ productId: `${RUN}-p`, name: 'Cement', price: 100, quantity: 1 }],
    subtotal: 100, discount: 0, tax: 0, total: 100, storeCreditUsed: 0, customerId,
    paymentStatus: 'unpaid', amountPaid: 0, payments: [], ...o,
});
const row = async id => (await db.query(`SELECT payment_status AS st, amount_paid::float8 AS paid, to_char(due_date, 'YYYY-MM-DD') AS due FROM sales WHERE transaction_id = $1`, [id])).rows[0];
const last = () => `${RUN}-s${n}`;

const tests = async () => {
    check('a due date is a real day, on or after the sale', dueDateFrom('2027-01-10', '2027-01-10') === '2027-01-10'
        && dueDateFrom('2027-01-09', '2027-01-10') === null && dueDateFrom('2027-02-30', '2027-01-10') === null
        && dueDateFrom('soon', '2027-01-10') === null && dueDateFrom(undefined, '2027-01-10') === null);
    check('a full timestamp counts as the local day', dueDateFrom('2027-01-10T23:00:00Z', '2027-01-10') === '2027-01-11');

    const hash = await bcrypt.hash(PASSWORD, 8);
    for (const s of [RUN, OTHER]) {
        await db.query(`INSERT INTO stores (id, name, status, subscription_status, subscription_plan) VALUES ($1,$1,'active','active','branches')`, [s]);
        await db.query(`INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit) VALUES ($1,$1,0,'{"symbol":"K","position":"before"}',5,TRUE)`, [s]);
    }
    for (const [who, role, store] of [['owner', 'admin', RUN], ['staff', 'staff', RUN], ['stock', 'inventory_manager', RUN], ['other', 'admin', OTHER]]) {
        await db.query(`INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified) VALUES ($1,$2,$3,$4,$5,$6,TRUE)`,
            [`${RUN}-${who}`, who, `${RUN}-${who}@test.local`, hash, role, store]);
        tokens[who] = (await req(who, 'POST', '/auth/login', { email: `${RUN}-${who}@test.local`, password: PASSWORD })).data?.token;
    }
    await db.query(`INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id) VALUES ($1,'Cement',$1,100,60,100,'active',$2)`, [`${RUN}-p`, RUN]);
    for (const [id, name] of [['mary', 'Mary Banda'], ['john', 'John Phiri'], ['paid', 'Pays Cash']]) {
        await db.query(`INSERT INTO customers (id, name, phone, store_id) VALUES ($1,$2,'0970000001',$3)`, [`${RUN}-${id}`, name, RUN]);
    }
    const [mary, john, cash] = ['mary', 'john', 'paid'].map(x => `${RUN}-${x}`);

    // ── A due date on every credit sale ──
    let r = await sell(mary);
    check('a credit sale without a due date is refused', r.status === 400 && r.data.code === 'DUE_DATE_REQUIRED', r);
    check('and nothing was recorded', !(await row(last())));
    r = await sell(mary, { dueDate: day(-1) });
    check('so is one due before it was sold', r.status === 400 && r.data.code === 'DUE_DATE_REQUIRED', r);
    r = await sell(mary, { amountPaid: 40, paymentStatus: 'partially_paid', payments: [{ amount: 40, method: 'Cash' }] });
    check('and a part payment with no date for the rest', r.status === 400 && r.data.code === 'DUE_DATE_REQUIRED', r);
    r = await sell(mary, { dueDate: day(7) });
    const first = last();
    check('with a date it is recorded', r.status === 201 && (await row(first)).due === day(7), r);
    r = await sell(cash, { paymentStatus: 'paid', amountPaid: 100, payments: [{ amount: 100, method: 'Cash' }], dueDate: day(9) });
    check('a sale paid in full needs none and keeps none', r.status === 201 && (await row(last())).due === null, r);
    r = await sell(john, { timestamp: at(-3).toISOString() });
    const late = last();
    check('one arriving late from an offline till is kept, on the usual 30 days', r.status === 201 && (await row(late)).due === day(27), [r, await row(late)]);
    await db.query(`INSERT INTO debt_reminder_settings (store_id, terms_days) VALUES ($1, 10)`, [RUN]);
    await sell(john, { timestamp: at(-3).toISOString() });
    const late2 = last();
    check('or the shop\'s own terms', (await row(late2)).due === day(7), await row(late2));
    r = await req('owner', 'PATCH', `/sales/${first}/date`, { timestamp: at(0, '00:01').toISOString() });
    check('correcting a sale\'s date leaves a later due date alone', (await row(first)).due === day(7), r);

    // ── Who owes ──
    await sell(mary, { dueDate: day(2) });
    const second = last();
    await db.query('UPDATE sales SET due_date = $2 WHERE transaction_id = $1', [second, day(-2)]);
    await sell(mary, { dueDate: day(1) });
    const cancelled = last();
    r = await req('owner', 'PUT', `/sales/${cancelled}/fulfillment`, { status: 'cancelled' });
    check('(a sale was cancelled)', (await db.query('SELECT fulfillment_status AS f FROM sales WHERE transaction_id = $1', [cancelled])).rows[0].f === 'cancelled', r);
    r = await req('staff', 'GET', '/customers/owing');
    const m = r.data?.customers?.[0];
    check('a cashier sees who owes, most overdue first', r.status === 200 && r.data.customers.length === 2 && m.customerId === mary && m.owed === 200 && m.dueOn === day(-2) && r.data.today === TODAY, r);
    check('with each invoice, and not the cancelled one', m.invoices.map(i => i.saleId).join() === [second, first].join(), m.invoices);
    check('somebody who paid is not on it', !r.data.customers.some(c => c.customerId === cash));
    check('stock staff cannot open it', (await req('stock', 'GET', '/customers/owing')).status === 403);
    check('another shop sees nothing of it', (await req('other', 'GET', '/customers/owing')).data?.customers?.length === 0);

    // ── The morning notice ──
    const notices = async () => (await db.query(`SELECT title, message, link FROM notifications WHERE store_id = $1 AND reference_id LIKE 'collect:%' ORDER BY created_at`, [RUN])).rows;
    await runCollectionNotices(at(0, '07:00'));
    check('no notice before 8', (await notices()).length === 0);
    await runCollectionNotices(at(0, '09:00'));
    let list = await notices();
    check('the shop is told who to collect from', list.length === 1 && list[0].title === 'Collect K100.00 from Mary Banda' && /^Was due on /.test(list[0].message) && list[0].link === '/pos/collect', list);
    await runCollectionNotices(at(0, '15:00'));
    check('once a day', (await notices()).length === 1);
    await runCollectionNotices(at(7, '09:00'));
    list = await notices();
    check('and again when more falls due', list.length === 2 && list[1].title === 'Collect K300.00 from 2 customers' && /1 overdue\. Start with Mary Banda/.test(list[1].message), list);
    check('a shop that is owed nothing is not told anything', !(await db.query(`SELECT 1 FROM notifications WHERE store_id = $1 AND reference_id LIKE 'collect:%'`, [OTHER])).rowCount);

    // ── Collecting at the till ──
    await db.query(`INSERT INTO cash_sessions (id, store_id, opened_by, opened_by_id, opened_at) VALUES ($1,$2,'staff',$3,NOW())`, [`${RUN}-till`, RUN, `${RUN}-staff`]);
    r = await req('staff', 'POST', `/customers/${mary}/payments`, { amount: 150, method: 'Cash', saleIds: [first] });
    check('a payment for one invoice cannot be more than that invoice', r.status === 400 && /100\.00/.test(r.data.message), r);
    r = await req('staff', 'POST', `/customers/${mary}/payments`, { amount: 130, method: 'Cash', saleIds: [second, first] });
    check('a cashier takes a part payment, oldest first', r.status === 200 && (await row(second)).st === 'paid' && (await row(first)).paid === 30 && r.data.remainingOwed === 70, r);
    const inTill = (await db.query(`SELECT COALESCE(SUM(amount), 0)::float8 AS n FROM payments WHERE cash_session_id = $1`, [`${RUN}-till`])).rows[0].n;
    check('the cash belongs to the open till', inTill === 130, inTill);
    r = await req('staff', 'POST', `/customers/${mary}/payments`, { amount: 171, method: 'Cash' });
    check('money never lands on the cancelled sale', r.status === 400 && /70\.00/.test(r.data.message), r);
    r = await req('staff', 'POST', `/sales/${cancelled}/payments`, { amount: 10, method: 'Cash' });
    check('not even when paid on its own', r.status === 400 && /cancelled/.test(r.data.message), r);
    r = await req('staff', 'POST', `/customers/${mary}/payments`, { amount: 70, method: 'Cash' });
    check('paying the rest clears them from the list', r.status === 200 && !(await req('staff', 'GET', '/customers/owing')).data.customers.some(c => c.customerId === mary), r);
    const bal = (await db.query('SELECT account_balance::float8 AS b FROM customers WHERE id = $1', [mary])).rows[0].b;
    check('and leaves their balance at nothing', bal === 0, bal);
};

let crashed = false;
await tests().catch(e => { crashed = true; console.error(e); });
const cleanup = async () => {
    const both = [[RUN, OTHER]];
    for (const t of ['debt_reminder_settings', 'notifications', 'sale_cancellations', 'payments', 'journal_entries', 'sales', 'cash_sessions', 'customers', 'products', 'accounts', 'store_settings']) {
        await db.query(`DELETE FROM ${t} WHERE store_id = ANY($1)`, both);
    }
    await db.query('DELETE FROM audit_logs WHERE user_id LIKE $1', [`${RUN}-%`]);
    await db.query('DELETE FROM notifications WHERE user_id LIKE $1', [`${RUN}-%`]);
    await db.query('DELETE FROM users WHERE id LIKE $1', [`${RUN}-%`]);
    await db.query('DELETE FROM stores WHERE id = ANY($1)', both);
};
await cleanup().catch(e => console.error('cleanup:', e.message));
await db.end();
console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(crashed || results.includes(false) ? 1 : 0);

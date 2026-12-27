/**
 * One source for every figure.
 *
 * Each of these used to be worked out in more than one place, and the places
 * disagreed: what a customer owes after bringing unpaid goods back, what a
 * refund is worth on a sale partly paid with store credit, what a customer has
 * spent, what online orders come to, and what a purchase order adds up to.
 *
 *   npm run test:one-source
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';
const RUN = `onesource-${Date.now()}`;
const SHOP = `store-${RUN}`, USER = `user-${RUN}`, CASHIER = `cash-${RUN}`, P = `p-${RUN}`, HAIRCUT = `cut-${RUN}`, REGULAR = `reg-${RUN}`, DEBTOR = `debt-${RUN}`;
const PASSWORD = 'one-source-password-1';
const db = new pg.Client({ connectionString: DATABASE_URL });
const results = [];
const check = (name, ok, detail = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${ok || detail === '' ? '' : ` | ${detail}`}`); };
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;

let H = {}, TILL = {};
const req = async (method, path, body, as = H) => {
    const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...as }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
};
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lusaka', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

const cleanup = async () => {
    const { rows } = await db.query(`SELECT c.table_name t FROM information_schema.columns c JOIN information_schema.tables x USING (table_schema, table_name)
        WHERE c.column_name = 'store_id' AND c.table_schema = 'public' AND x.table_type = 'BASE TABLE'`);
    await db.query('UPDATE users SET current_store_id = NULL WHERE id = ANY($1)', [[USER, CASHIER]]);
    for (let i = 0; i < 4; i++) for (const { t } of rows) await db.query(`DELETE FROM "${t}" WHERE store_id = $1`, [SHOP]).catch(() => {});
    for (const t of ['audit_logs', 'notifications']) await db.query(`DELETE FROM ${t} WHERE user_id = ANY($1)`, [[USER, CASHIER]]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = $1', [SHOP]);
    await db.query('DELETE FROM users WHERE id = ANY($1)', [[USER, CASHIER]]);
};

const metric = async (key, extra = '') => (await req('GET', `/metrics?keys=${key}${extra}`)).data.metrics?.[key]?.value;
const listed = async (id) => {
    const r = await req('GET', '/sales');
    return (Array.isArray(r.data) ? r.data : r.data.items || []).find(s => s.transactionId === id) || {};
};
const owedOn = s => Number(s.total) - Number(s.amountPaid) - Number(s.returnedOnAccount);
const giveBack = (id, refundMethod) => req('POST', '/returns', {
    originalSaleId: id, refundMethod, returnedItems: [{ productId: P, productName: 'Widget', quantity: 1, reason: 'test', addToStock: true }],
});

const run = async () => {
    await db.connect();
    await db.query(`INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at) VALUES ($1, $1, 'active', 'active', 'plan_enterprise', $2)`, [SHOP, new Date(Date.now() + 30 * 864e5).toISOString()]);
    await db.query(`INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit) VALUES ($1, $1, 16, '{"symbol":"K","code":"ZMW","position":"before"}', 5, TRUE)`, [SHOP]);
    await db.query(`INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id, track_stock, tax_class) VALUES
        ($1, 'Widget', $1, 100, 60, 100, 'active', $3, TRUE, 'standard'), ($2, 'Haircut', $2, 50, 20, 9, 'active', $3, FALSE, 'standard')`, [P, HAIRCUT, SHOP]);
    await db.query(`INSERT INTO customers (id, name, phone, store_credit, store_id) VALUES ($1, 'Regular', '0970000011', 100, $3), ($2, 'Debtor', '0970000012', 0, $3)`, [REGULAR, DEBTOR, SHOP]);
    const hash = await bcrypt.hash(PASSWORD, 10);
    for (const [id, role] of [[USER, 'admin'], [CASHIER, 'staff']]) await db.query(
        `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified) VALUES ($1, $1, $2, $3, $4, $5, TRUE)`,
        [id, `${id}@test.local`, hash, role, SHOP]);
    await db.query('UPDATE stores SET owner_id = $1 WHERE id = $2', [USER, SHOP]);
    const login = async id => ({ Authorization: `Bearer ${(await req('POST', '/auth/login', { email: `${id}@test.local`, password: PASSWORD })).data.token}` });
    [H, TILL] = [await login(USER), await login(CASHIER)];
    const cart = [{ productId: P, name: 'Widget', price: 100, quantity: 2 }];

    // ── A refund on a sale partly paid with store credit ──
    const mixed = await req('POST', '/sales', { cart, customerId: REGULAR, storeCreditUsed: 100, paymentStatus: 'paid', payments: [{ amount: 132, method: 'Cash' }] });
    check('a K232 sale takes K100 of store credit and K132 in cash', mixed.status === 201 && near(mixed.data.total, 132), `${mixed.status} ${JSON.stringify(mixed.data).slice(0, 200)}`);
    const first = await giveBack(mixed.data.transactionId, 'cash');
    check('half of it back is K116: K50 to store credit, K66 in cash', near(first.data.refundAmount, 116) && near(first.data.storeCreditRestored, 50), JSON.stringify(first.data).slice(0, 200));
    const figures = await req('GET', '/crm/customer-figures');
    const spent = (figures.data.customers || []).find(c => c.customerId === REGULAR)?.totalSpend;
    check('the customer has spent K100, the half they kept, before tax', near(spent, 100), spent);
    const second = await giveBack(mixed.data.transactionId, 'cash');
    check('the other half is worth the same', near(second.data.refundAmount, 116) && near(second.data.storeCreditRestored, 50), JSON.stringify(second.data).slice(0, 200));
    const credit = await db.query('SELECT store_credit FROM customers WHERE id = $1', [REGULAR]);
    check('and all K100 of their store credit is back', near(credit.rows[0].store_credit, 100), credit.rows[0].store_credit);

    // ── What a customer owes after bringing unpaid goods back ──
    const onCredit = await req('POST', '/sales', { cart, customerId: DEBTOR, paymentStatus: 'unpaid', payments: [], amountPaid: 0, dueDate: new Date(Date.now() + 7 * 864e5).toISOString() }, TILL);
    check('a K232 credit sale is accepted', onCredit.status === 201, `${onCredit.status} ${JSON.stringify(onCredit.data).slice(0, 200)}`);
    const back = await giveBack(onCredit.data.transactionId, 'on_account');
    check('one of its two comes back on account', back.status === 201, `${back.status} ${JSON.stringify(back.data).slice(0, 200)}`);
    const [row, activity, owe, card, asked] = await Promise.all([
        listed(onCredit.data.transactionId),
        req('GET', `/sales/activity?date=${today}`),
        metric('receivables'),
        req('GET', `/reports/scorecard?startDate=${today}&endDate=${today}`, undefined, TILL),
        req('POST', '/agent/ask', { query: 'who owes me money' }),
    ]);
    check('the sales list leaves K116 owed', near(owedOn(row), 116), JSON.stringify([row.total, row.amountPaid, row.returnedOnAccount]));
    const inActivity = JSON.stringify(activity.data).includes('returnedOnAccount');
    check('the activity list sends what came back on account too', inActivity, JSON.stringify(activity.data).slice(0, 200));
    check('the dashboard says customers owe the same K116', near(owe, 116), owe);
    const given = card.data?.metrics?.myCreditGiven?.outstanding;
    check('so does the scorecard of the cashier who sold it', near(given, 116), JSON.stringify(card.data).slice(0, 300));
    check('and so does the assistant', asked.status === 200 && /116/.test(JSON.stringify(asked.data)) && !/232/.test(JSON.stringify(asked.data)), JSON.stringify(asked.data).slice(0, 400));

    // ── Stock worth ──
    const [stock, says] = await Promise.all([metric('stock_value'), req('POST', '/agent/ask', { query: 'what is in stock' })]);
    // 100 widgets, two sold on credit and one of those back: 99 at K60. The haircut is not stock.
    check('stock is worth K5,940, the haircut left out', near(stock, 5940), stock);
    check('the assistant says the same', /5,?940/.test(JSON.stringify(says.data)), JSON.stringify(says.data).slice(0, 400));

    // ── Online orders ──
    const online = await req('POST', '/sales', { cart, paymentStatus: 'paid', payments: [{ amount: 232, method: 'Cash' }] });
    const dropped = await req('POST', '/sales', { cart, paymentStatus: 'paid', payments: [{ amount: 232, method: 'Cash' }] });
    await db.query(`UPDATE sales SET channel = 'online' WHERE transaction_id = ANY($1)`, [[online.data.transactionId, dropped.data.transactionId]]);
    await giveBack(online.data.transactionId, 'cash');
    await req('PUT', `/sales/${dropped.data.transactionId}/fulfillment`, { status: 'cancelled' });
    const orders = (await req('GET', '/metrics?scope=orders')).data.metrics || {};
    check('one online order counts, worth the K100 kept; the cancelled one does not', near(orders.online_orders?.value, 1) && near(orders.online_value?.value, 100) && near(orders.online_average?.value, 100), JSON.stringify(orders));

    // ── A purchase order adds itself up ──
    const po = await req('POST', '/purchase-orders', {
        poNumber: `PO-${RUN}`, supplierName: 'Supplier', status: 'draft',
        items: [{ productId: P, productName: 'Widget', sku: P, quantity: 3, costPrice: 33.335 }],
        shippingCost: 10, tax: 16, subtotal: 1, total: 1,
    });
    check('an order is totalled from its lines, whatever the client sent', near(po.data.subtotal, 100.01) && near(po.data.total, 126.01), `${po.status} ${JSON.stringify(po.data).slice(0, 300)}`);
};

run().catch(e => { console.error(e); results.push(false); }).finally(async () => {
    await cleanup().catch(e => { console.error('cleanup:', e.message); });
    await db.end();
    const failed = results.filter(r => !r).length;
    console.log(`\n${results.length - failed}/${results.length} checks passed`);
    process.exit(failed ? 1 : 0);
});

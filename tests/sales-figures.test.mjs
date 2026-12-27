/**
 * One sales figure, and a name for every difference.
 *
 *  - The dashboard's Net sales, the Product Sales report and the Sales History
 *    summary must end at the same amount: refunds, included tax, delivery and
 *    cancellations are each a line of their own.
 *  - A refund is an entry in Sales History on the day it was given, and the
 *    sale it came from keeps its full amount.
 *  - Discrepancies are counted, never added up, and a cashier sees none of it.
 *
 *   npm run test:sales-figures
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';
const PID = {};
const RUN = `figures-${Date.now()}`;
const SHOP = `store-${RUN}`, INCL = `incl-${RUN}`, USER = `user-${RUN}`, CASHIER = `cashier-${RUN}`;
const PASSWORD = 'figures-password-1';
const db = new pg.Client({ connectionString: DATABASE_URL });
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail !== '' ? ` | ${detail}` : ''}`); };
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
const lastMonth = (() => { const [y, m] = today.split('-').map(Number); const d = new Date(Date.UTC(y, m - 2, 1)); return d.toISOString().slice(0, 7); })();
const lastMonthEnd = (() => { const [y, m] = today.split('-').map(Number); return new Date(Date.UTC(y, m - 1, 0)).toISOString().slice(0, 10); })();

const stores = [SHOP, INCL];
const cleanup = async () => {
    const { rows } = await db.query(`SELECT c.table_name t FROM information_schema.columns c JOIN information_schema.tables x USING (table_schema, table_name)
        WHERE c.column_name = 'store_id' AND c.table_schema = 'public' AND x.table_type = 'BASE TABLE'`);
    await db.query('UPDATE users SET current_store_id = NULL WHERE id = ANY($1)', [[USER, CASHIER]]);
    for (let i = 0; i < 4; i++) for (const { t } of rows) await db.query(`DELETE FROM "${t}" WHERE store_id = ANY($1)`, [stores]).catch(() => {});
    for (const t of ['audit_logs', 'notifications']) await db.query(`DELETE FROM ${t} WHERE user_id = ANY($1)`, [[USER, CASHIER]]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = ANY($1)', [stores]);
    await db.query('DELETE FROM users WHERE id = ANY($1)', [[USER, CASHIER]]);
};


const metrics = async (from, to) => (await req('GET', `/metrics?scope=home&startDate=${from}&endDate=${to}`)).data;
const products = async (from, to, extra = '') => (await req('GET', `/reports/product-sales?startDate=${from}&endDate=${to}&limit=200${extra}`)).data;
const activity = async (from, to, extra = '') => (await req('GET', `/sales/activity?startDate=${from}&endDate=${to}&summary=1${extra}`)).data;
const lines = (m) => Object.fromEntries((m.metrics.breakdown?.items || []).map(i => [i.id, i.value]));
const sum = (list) => list.reduce((t, v) => t + v, 0);

const run = async () => {
    await db.connect();
    const ends = new Date(Date.now() + 30 * 864e5).toISOString();
    for (const [id, inclusive] of [[SHOP, false], [INCL, true]]) {
        await db.query(`INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at) VALUES ($1, $1, 'active', 'active', 'plan_enterprise', $2)`, [id, ends]);
        await db.query(`INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit, prices_include_tax) VALUES ($1, $1, 16, '{"symbol":"K","code":"ZMW","position":"before"}', 5, FALSE, $2)`, [id, inclusive]);
    }
    for (const [id, role] of [[USER, 'admin'], [CASHIER, 'staff']]) {
        await db.query(`INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified) VALUES ($1, $1, $2, $3, $4, $5, TRUE)`,
            [id, `${id}@test.local`, await bcrypt.hash(PASSWORD, 10), role, SHOP]);
    }
    await db.query('UPDATE stores SET owner_id = $1 WHERE id = ANY($2)', [USER, stores]);
    const signIn = async (id) => ({ Authorization: `Bearer ${(await req('POST', '/auth/login', { email: `${id}@test.local`, password: PASSWORD })).data.token}` });
    const cashier = await signIn(CASHIER);
    H = await signIn(USER);

    const sell = async (store, price, qty, extra = {}) => {
        const r = await req('POST', '/sales', {
            cart: [{ productId: PID[store], name: 'Widget', price, quantity: qty }], paymentStatus: 'paid',
            payments: [{ amount: 1000, method: 'Cash' }], ...extra,
        });
        if (r.status !== 201) throw new Error(`sale refused: ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
        return r.data.transactionId;
    };
    const giveBack = async (store, id, qty) => {
        const r = await req('POST', '/returns', { originalSaleId: id, refundMethod: 'cash', returnedItems: [{ productId: PID[store], productName: 'Widget', quantity: qty, reason: 'Faulty', addToStock: true }] });
        if (r.status !== 201) throw new Error(`refund refused: ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
    };
    const cancel = (id) => req('PUT', `/sales/${id}/fulfillment`, { status: 'cancelled' });
    const redate = (id, day) => req('PATCH', `/sales/${id}/date`, { timestamp: `${day}T10:00:00+02:00` });

    // Through the API, so the opening stock is in the books as well.
    const stock = async (store, price) => {
        const r = await req('POST', '/products', { name: 'Widget', sku: `W-${store}`, price, cost_price: 60, stock: 100, status: 'active', tax_class: 'standard' });
        if (r.status !== 201) throw new Error(`product refused: ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
        PID[store] = r.data.id;
    };
    await stock(SHOP, 100);

    // ── A quiet shop ──
    const empty = await metrics(today, today);
    check('refunds and discrepancies are answered even when there are none',
        empty.metrics.refunds?.value === 0 && empty.metrics.discrepancies?.value === 0 && empty.metrics.discrepancies.note === 'All clear', JSON.stringify([empty.metrics.refunds, empty.metrics.discrepancies]));

    // ── Tax on top: discount, refund, expense ──
    const s1 = await sell(SHOP, 100, 3, { discount: 30 });
    await giveBack(SHOP, s1, 1);
    const accounts = (await req('GET', '/accounting/accounts')).data;
    const acct = x => accounts.find(a => a.number === x);
    const exp = await req('POST', '/expenses', {
        date: today, description: 'Bags', amount: 25, category: 'Other',
        expenseAccountId: acct('6090').id, expenseAccountName: acct('6090').name, paymentAccountId: acct('1010').id, paymentAccountName: acct('1010').name,
    });
    check('an expense is recorded', exp.status === 201, exp.status);
    let m = await metrics(today, today);
    const v = (k) => m.metrics[k]?.value;
    check('sales made 270, refunds −90, net sales 180', near(v('sales_made'), 270) && near(v('refunds'), -90) && near(v('revenue'), 180), JSON.stringify([v('sales_made'), v('refunds'), v('revenue')]));
    check('the dashboard gets what customers owe, with a link to them', v('receivables') === 0 && !!m.metrics.receivables.href, JSON.stringify(m.metrics.receivables));
    check('net sales says how it was reached', /270.*sales − .*90.*refunds/.test(m.metrics.revenue.note), m.metrics.revenue.note);
    check('expenses 25, net profit 180 − 120 − 25 = 35', near(v('expenses'), 25) && near(v('net_profit'), 35), JSON.stringify([v('expenses'), v('net_profit')]));

    let p = await products(today, today);
    check('Product Sales: 270 of goods, less 90 returned, 180 net', near(p.totals.revenue, 270) && near(p.totals.returnsValue, 90) && near(p.totals.netRevenue, 180), JSON.stringify(p.totals));
    check('its returned column adds up to the returns line', near(sum(p.items.map(i => i.returnedValue || 0)), 90), JSON.stringify(p.items.map(i => i.returnedValue)));
    const filtered = await products(today, today, '&search=Widget');
    check('a searched report claims no whole-shop net', filtered.totals.netRevenue === undefined);

    let h = await activity(today, today);
    const saleRow = h.items.find(i => i.kind === 'sale'), refundRow = h.items.find(i => i.kind === 'refund');
    check('the sale keeps its full 313.20', near(saleRow?.amount, 313.2), saleRow?.amount);
    check('the refund is its own entry of −104.40, with its item and its sale', near(refundRow?.amount, -104.4) && refundRow.refund.returnedItems[0]?.quantity == 1 && refundRow.sale.transactionId === s1, JSON.stringify(refundRow?.refund));
    check('the summary goes 313.20 − 104.40 − 28.80 tax = 180', near(h.summary.salesMade, 313.2) && near(h.summary.refunds, 104.4) && near(h.summary.tax, 28.8) && near(h.summary.other, 0) && near(h.summary.netSales, 180), JSON.stringify(h.summary));
    const onlyRefunds = await activity(today, today, '&show=refunds');
    check('refunds can be shown alone', onlyRefunds.total === 1 && onlyRefunds.items[0].kind === 'refund', onlyRefunds.total);
    check('searching finds both the sale and its refund', (await activity(today, today, '&search=widg')).total === 2);
    check('searching for something else finds neither', (await activity(today, today, '&search=zzz')).total === 0);
    const oldFeed = (await req('GET', `/sales?startDate=${today}&endDate=${today}`)).data;
    const legacy = (oldFeed.items || oldFeed.sales || oldFeed)[0];
    check('GET /sales still answers the other apps as before (net of refunds)', near(legacy.total, 208.8), legacy.total);
    // What the phone asks for a period it holds only part of.
    const period = async (extra = '') => (await req('GET', `/sales?startDate=${today}&endDate=${today}&limit=1${extra}`)).data;
    const first = await period('&summary=1');
    check('one page can carry what the whole period comes to', first.summary?.count === 1 && near(first.summary.kept, 208.8), JSON.stringify(first.summary));
    check('and only when it is asked for', (await period()).summary === undefined);

    // ── Cancelled the same day: no trace ──
    await cancel(await sell(SHOP, 100, 2));
    m = await metrics(today, today);
    check('a sale cancelled the same day changes nothing', near(v('sales_made'), 270) && near(v('revenue'), 180), JSON.stringify(lines(m)));
    h = await activity(today, today);
    check('it is still listed, marked cancelled, and out of the summary', h.items.some(i => i.cancelled) && near(h.summary.salesMade, 313.2) && near(h.summary.netSales, 180));

    // ── Cancelled later: its own line today ──
    const old = await sell(SHOP, 100, 2);
    await redate(old, `${lastMonth}-10`);
    await giveBack(SHOP, old, 1);
    await cancel(old);
    m = await metrics(today, today);
    let l = lines(m);
    check('last month\'s sale, part refunded then cancelled, takes 200 off today as one line', near(l.cancelled, -200) && near(l.refunds, -90) && near(l.revenue, -20), JSON.stringify(l));
    check('and nothing is unexplained', l.other === undefined && v('discrepancies') === 0, JSON.stringify(m.metrics.discrepancies));

    // ── Delivery ──
    await db.query('UPDATE sales SET delivery_fee = 20, total = total + 20 WHERE transaction_id = $1', [s1]);
    const je = (await db.query(`SELECT id FROM journal_entries WHERE store_id = $1 AND source_id = $2 ORDER BY date LIMIT 1`, [SHOP, s1])).rows[0].id;
    await db.query(`UPDATE journal_entry_lines SET amount = amount + 20 WHERE id = (SELECT l.id FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id WHERE l.journal_entry_id = $1 AND a.type = 'revenue' LIMIT 1)`, [je]);
    await db.query(`UPDATE journal_entry_lines SET amount = amount + 20 WHERE id = (SELECT l.id FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id WHERE l.journal_entry_id = $1 AND a.type = 'asset' AND l.type = 'debit' LIMIT 1)`, [je]);
    m = await metrics(today, today);
    l = lines(m);
    check('a delivery fee is part of sales made', near(l.sales_made, 290) && near(l.revenue, 0) && l.other === undefined, JSON.stringify(l));
    p = await products(today, today);
    check('and a line of its own under the products', near(p.totals.delivery, 20) && near(p.totals.revenue, 270) && near(p.totals.netRevenue, 0), JSON.stringify(p.totals));

    // ── The lines always add up ──
    const addsUp = (x) => near(x.sales_made + x.refunds + (x.cancelled || 0) + (x.other || 0), x.revenue) && near(x.revenue + x.cogs + x.expenses, x.net_profit);
    check('the breakdown adds up line by line', addsUp(l), JSON.stringify(l));
    const t = p.totals;
    check('so does the product report', near(sum(p.items.map(i => i.returnedValue || 0)), t.returnsValue) && near(t.revenue - t.returnsValue + t.delivery + t.cancelled + t.other, t.netRevenue), JSON.stringify(t));

    // ── A till that closes short ──
    const till = await req('POST', '/cash-sessions', { openingFloat: 100 });
    const closed = await req('POST', `/cash-sessions/${till.data.id}/close`, { countedCash: 95, notes: 'test' });
    check('a till closes K5 short', closed.status === 200, `${till.status} ${closed.status} ${JSON.stringify(closed.data).slice(0, 150)}`);
    m = await metrics(today, today);
    const d = m.metrics.discrepancies;
    check('it is one thing to check, naming the 5', d.value === 1 && d.items[0].id === 'till_short' && near(d.items[0].value, 5), JSON.stringify(d));
    check('last month knows nothing of it', !(await metrics(`${lastMonth}-01`, lastMonthEnd)).metrics.discrepancies.items.some(i => i.id === 'till_short'));

    // ── Books and records apart ──
    await db.query(`UPDATE products SET stock = stock + 10 WHERE id = $1`, [PID[SHOP]]);
    const apart = (await metrics(today, today)).metrics.discrepancies;
    check('stock that differs from the books is a second one, as of now', apart.value === 2 && apart.items.some(i => i.id === 'books_inventory' && i.note === 'as of now'), JSON.stringify(apart.items));

    // ── The total of a period, against its sales one by one ──
    const extraSale = await sell(SHOP, 100, 1); await cancel(extraSale); await sell(SHOP, 100, 2);
    const all = (await req('GET', `/sales?startDate=${lastMonth}-01&endDate=${today}&limit=200`)).data.items;
    const live = all.filter(s => s.fulfillmentStatus !== 'cancelled');
    const whole = (await req('GET', `/sales?startDate=${lastMonth}-01&endDate=${today}&limit=1&summary=1`)).data;
    check('the period total is every sale but the cancelled ones, after refunds',
        live.length < all.length && whole.items.length === 1 && whole.total === all.length && whole.summary.count === live.length
        && near(whole.summary.kept, sum(live.map(s => Number(s.total) + Number(s.storeCreditUsed || 0)))), JSON.stringify([whole.summary, all.length, live.length]));

    // ── A cashier ──
    const owner = H; H = cashier;
    const c = await metrics(today, today);
    check('a cashier gets none of the money figures', ['sales_made', 'refunds', 'revenue', 'expenses', 'net_profit', 'breakdown', 'discrepancies', 'receivables'].every(k => !(k in c.metrics)), Object.keys(c.metrics).join());
    const ca = await activity(today, today);
    check('and Sales History without the summary', Array.isArray(ca.items) && ca.items.length > 0 && ca.summary === undefined, Object.keys(ca).join());
    H = owner;

    // ── Prices that include tax ──
    await req('POST', '/stores/switch', { storeId: INCL });
    await stock(INCL, 116);
    const i1 = await sell(INCL, 116, 2);
    p = await products(today, today); m = await metrics(today, today);
    check('with tax in the price, two at 116 are 200 of sales everywhere', near(p.totals.revenue, 200) && near(p.totals.netRevenue, 200) && near(v('revenue'), 200) && near(p.items[0].totalRevenue ?? p.items[0].revenue, 200), JSON.stringify([p.totals, v('revenue')]));
    check('top products agree', near(m.metrics.top_products?.items?.[0]?.value, 200), JSON.stringify(m.metrics.top_products?.items));
    await giveBack(INCL, i1, 1);
    p = await products(today, today); h = await activity(today, today);
    check('returning one leaves 100 on both reports', near(p.totals.netRevenue, 100) && near(p.totals.returnsValue, 100) && near(p.items[0].returnedValue, 100) && near(h.summary.netSales, 100), JSON.stringify([p.totals, h.summary]));
};

run()
    .catch(e => { console.error(e); results.push(false); })
    .finally(async () => {
        await cleanup().catch(e => console.error('cleanup', e.message));
        await db.end();
        const ok = results.filter(Boolean).length;
        console.log(`\n${ok}/${results.length} passed`);
        process.exit(ok === results.length ? 0 : 1);
    });

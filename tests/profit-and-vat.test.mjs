/**
 * One profit figure, and VAT months that stay put.
 *
 *  - Reports, Home, the Books overview and Books → Profit & Loss must show the
 *    same sales, gross profit and net profit, stock losses included.
 *  - So must My Shops, the evening summary, the staff scorecard, the agent and
 *    what the AI chat is told; and a cashier cannot get profit out of the chat.
 *  - Cancelling a sale from an earlier month must not change that month's VAT
 *    or profit: both are taken back in the month of the cancellation.
 *  - A bar's after-midnight sale and its date-only expense land in the same
 *    trading day on every screen.
 *
 *   npm run test:profit
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';
import { financialContext, salesContext } from '../dist/services/ai-context.service.js';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';
const RUN = `profit-${Date.now()}`;
const SHOP = `store-${RUN}`, BAR = `bar-${RUN}`, USER = `user-${RUN}`;
const PASSWORD = 'profit-password-1';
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

const figures = async (from, to) => {
    const [rep, sum, st] = await Promise.all([
        req('GET', `/reports/dashboard?startDate=${from}&endDate=${to}`),
        req('GET', `/accounting/summary?startDate=${from}&endDate=${to}`),
        req('GET', `/accounting/statements?from=${from}&to=${to}`),
    ]);
    const r = rep.data.sales, s = sum.data.period, b = st.data.profitAndLoss;
    return {
        reports: [r.totalRevenue, r.grossProfit, r.netIncome], overview: [s.revenue, s.grossProfit, s.netIncome],
        books: [b.totalRevenue, b.grossProfit, b.netProfit], trend: r.salesTrend, lines: r.expensesBreakdown, sheet: st.data,
    };
};
const same = (a, b) => a.every((v, i) => near(v, b[i]));
const vat = async (from, to) => (await req('GET', `/accounting/tax-report?from=${from}&to=${to}`)).data;

const stores = [SHOP, BAR];
const cleanup = async () => {
    const { rows } = await db.query(`SELECT c.table_name t FROM information_schema.columns c JOIN information_schema.tables x USING (table_schema, table_name)
        WHERE c.column_name = 'store_id' AND c.table_schema = 'public' AND x.table_type = 'BASE TABLE'`);
    await db.query('UPDATE users SET current_store_id = NULL WHERE id = $1', [USER]);
    for (let i = 0; i < 4; i++) for (const { t } of rows) await db.query(`DELETE FROM "${t}" WHERE store_id = ANY($1)`, [stores]).catch(() => {});
    for (const t of ['audit_logs', 'notifications']) await db.query(`DELETE FROM ${t} WHERE user_id = $1`, [USER]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = ANY($1)', [stores]);
    await db.query('DELETE FROM users WHERE id = $1', [USER]);
};

const run = async () => {
    await db.connect();
    const ends = new Date(Date.now() + 30 * 864e5).toISOString();
    for (const [id, mode, hour] of [[SHOP, 'retail', 0], [BAR, 'hospitality', 6]]) {
        await db.query(`INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at) VALUES ($1, $1, 'active', 'active', 'plan_enterprise', $2)`, [id, ends]);
        await db.query(`INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit, business_mode, day_start_hour) VALUES ($1, $1, 16, '{"symbol":"K","code":"ZMW","position":"before"}', 5, FALSE, $2, $3)`, [id, mode, hour]);
        await db.query(`INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id, track_stock, tax_class) VALUES ($1, 'Widget', $1, 100, 60, 100, 'active', $2, TRUE, 'standard')`, [`p-${id}`, id]);
    }
    await db.query(`INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified) VALUES ($1, 'Owner', $2, $3, 'admin', $4, TRUE)`,
        [USER, `${RUN}@test.local`, await bcrypt.hash(PASSWORD, 10), SHOP]);
    await db.query('UPDATE stores SET owner_id = $1 WHERE id = ANY($2)', [USER, stores]);
    const login = await req('POST', '/auth/login', { email: `${RUN}@test.local`, password: PASSWORD });
    H = { Authorization: `Bearer ${login.data.token}` };

    const sell = (store, qty, timestamp) => req('POST', '/sales', {
        cart: [{ productId: `p-${store}`, name: 'Widget', price: 100, quantity: qty }], paymentStatus: 'paid',
        payments: [{ amount: 116 * qty, method: 'Cash' }], ...(timestamp ? { timestamp } : {}),
    });

    // ── One profit figure ──
    const s1 = await sell(SHOP, 2);
    check('a sale is accepted', s1.status === 201, `${s1.status} ${JSON.stringify(s1.data).slice(0, 150)}`);
    const adj = await req('PATCH', `/products/${`p-${SHOP}`}/stock`, { newQuantity: 97, reason: 'Damaged Goods', mode: 'absolute' });
    check('one widget is written off as damaged', adj.status === 200, `${adj.status} ${JSON.stringify(adj.data).slice(0, 150)}`);
    const a = await figures(today, today);
    check('Reports and Books agree: 200 sold, 80 gross, 20 net after the 60 loss',
        same(a.reports, [200, 80, 20]) && same(a.books, a.reports), JSON.stringify([a.reports, a.books]));
    check('the Books overview agrees too', same(a.overview, a.books), JSON.stringify(a.overview));
    check('the stock loss is named in the Reports breakdown', a.lines.some(l => near(l.amount, 60)), JSON.stringify(a.lines));
    check('the daily trend adds up to the headline', near(Object.values(a.trend).reduce((t, d) => t + d.netIncome, 0), 20));
    const home = (await req('GET', '/metrics?keys=revenue,gross_profit,revenue_trend&period=today')).data.metrics;
    check('Home shows the same sales and gross profit', near(home.revenue.value, 200) && near(home.gross_profit.value, 80), JSON.stringify([home.revenue.value, home.gross_profit.value]));
    check('and so does its chart', near(home.revenue_trend.value, 200), home.revenue_trend.value);

    // ── Every other place that quotes sales or profit ──
    const agentSays = async (query, label) => (await req('POST', '/agent/ask', { query })).data?.plan?.metrics?.find(m => m.label === label)?.raw;
    const [mine, evening, months, card, took, result, takings, money, books, value] = await Promise.all([
        req('GET', '/stores/mine/summary?days=1'),
        req('GET', `/automation/day-summary?date=${today}`),
        req('GET', `/accounting/summary?startDate=${today}&endDate=${today}&months=6`),
        req('GET', '/metrics?keys=aov&period=today'),
        agentSays('how much did we take today', 'Net revenue'),
        agentSays('profit and loss', 'Operating result'),
        req('GET', `/accounting/takings?from=${today}&to=${today}`),
        req('GET', `/reports/dashboard?startDate=${today}&endDate=${today}`),
        req('GET', '/accounting/health'),
        req('GET', '/metrics?keys=stock_value'),
    ]);
    const shop = mine.data.stores?.find(s => s.id === SHOP);
    check('My Shops shows the same sales', near(shop?.revenue, 200) && near(shop?.trend?.at(-1)?.revenue, 200), JSON.stringify([shop?.revenue, shop?.trend]));
    check('the evening summary says the same', /Net sales: K200\.00\. Gross profit: K80\.00\./.test(evening.data.message || ''), evening.data.message);
    check('the Books chart ends on this month: 200 sold, 180 of costs',
        months.data.trend?.length === 6 && near(months.data.trend.at(-1).sales, 200) && near(months.data.trend.at(-1).costs, 180), JSON.stringify(months.data.trend?.at(-1)));
    check('the agent quotes the same sales and net profit', near(took, 200) && near(result, 20), JSON.stringify([took, result]));
    check('the average sale is one figure', near(card.data.metrics.aov.value, 200) && near(money.data.sales.avgSaleValue, 200), `${card.data.metrics.aov.value} ${money.data.sales.avgSaleValue}`);
    const cash = takings.data.accounts.reduce((t, x) => t + x.moneyIn, 0);
    check('money in is the 232 taken, in Reports and in Books', near(cash, 232) && near(money.data.cashflow.totalInflow, 232), `${cash} ${money.data.cashflow.totalInflow}`);
    const shelf = books.data.checks.find(c => c.key === 'inventory');
    check('stock value is the figure the books are checked against', near(value.data.metrics.stock_value.value, shelf.records), `${value.data.metrics.stock_value.value} ${shelf.records}`);
    const told = role => Promise.all([financialContext({ storeId: SHOP, role, symbol: 'K' }), salesContext({ storeId: SHOP, role, symbol: 'K' }, 'today')]);
    const [owner, cashier] = [(await told('admin')).join('\n'), (await told('staff')).join('\n')];
    check('the AI chat is told the same figures', /Net Sales: K200\.00/.test(owner) && /Gross Profit: K80\.00/.test(owner) && /Net Profit: K20\.00/.test(owner) && /Today: K200\.00/.test(owner), owner.split('\n').slice(0, 7).join(' '));
    check('and is not told them when a cashier asks', !/K\d/.test(cashier), cashier);

    // ── A filed month stays as filed ──
    const old = await sell(SHOP, 3);
    const moved = await req('PATCH', `/sales/${old.data.transactionId}/date`, { timestamp: `${lastMonth}-10T10:00:00+02:00` });
    check('a sale is dated last month', moved.status === 200, `${moved.status} ${JSON.stringify(moved.data).slice(0, 120)}`);
    const partial = await req('POST', '/returns', { originalSaleId: old.data.transactionId, refundMethod: 'cash', returnedItems: [{ productId: `p-${SHOP}`, productName: 'Widget', quantity: 1, reason: 'test', addToStock: true }] });
    check('one of its three goes back today', partial.status === 201, partial.status);
    const filed = await vat(`${lastMonth}-01`, lastMonthEnd);
    const before = await figures(`${lastMonth}-01`, lastMonthEnd);
    const nowBefore = await vat(`${today.slice(0, 7)}-01`, today);
    check('last month owes 48 VAT', near(filed.netPayable, 48), filed.netPayable);
    const cancel = await req('PUT', `/sales/${old.data.transactionId}/fulfillment`, { status: 'cancelled' });
    check('the sale is then cancelled', cancel.status === 200, `${cancel.status} ${JSON.stringify(cancel.data).slice(0, 120)}`);
    const after = await vat(`${lastMonth}-01`, lastMonthEnd);
    const later = await figures(`${lastMonth}-01`, lastMonthEnd);
    check("cancelling it leaves last month's VAT as filed", near(after.netPayable, 48) && near(after.cancelledTax, 0), after.netPayable);
    check("and last month's profit", same(later.books, before.books) && same(later.reports, later.books), JSON.stringify([before.books, later.reports]));
    const nowAfter = await vat(`${today.slice(0, 7)}-01`, today);
    check('this month takes back only what the return had not: 32', near(nowAfter.cancelledTax, 32) && near(nowBefore.netPayable - nowAfter.netPayable, 32),
        JSON.stringify([nowAfter.cancelledTax, nowBefore.netPayable, nowAfter.netPayable]));
    const gl = Number((await db.query(`SELECT COALESCE(SUM(CASE WHEN l.type = 'credit' THEN l.amount ELSE -l.amount END), 0) n FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id WHERE l.store_id = $1 AND a.sub_type = 'sales_tax_payable'`, [SHOP])).rows[0].n);
    check('both months together equal the tax account in the books', near(after.netPayable + nowAfter.netPayable, gl), `${after.netPayable + nowAfter.netPayable} vs ${gl}`);

    // ── A bar's night ──
    await req('POST', '/stores/switch', { storeId: BAR });
    const night = await sell(BAR, 1);
    await req('PATCH', `/sales/${night.data.transactionId}/date`, { timestamp: `${lastMonth}-16T01:30:00+02:00` });
    const accounts = (await req('GET', '/accounting/accounts')).data;
    const acct = n => accounts.find(x => x.number === n);
    const exp = await req('POST', '/expenses', {
        date: `${lastMonth}-15`, description: 'Band', amount: 25, category: 'Other',
        expenseAccountId: acct('6090').id, expenseAccountName: acct('6090').name, paymentAccountId: acct('1010').id, paymentAccountName: acct('1010').name,
    });
    check('an expense is dated the 15th', exp.status === 201, `${exp.status} ${JSON.stringify(exp.data).slice(0, 150)}`);
    const n15 = await figures(`${lastMonth}-15`, `${lastMonth}-15`);
    check('the 01:30 sale and the 15th\'s expense are both the 15th: 100 sold, 40 gross, 15 net',
        same(n15.reports, [100, 40, 15]) && same(n15.books, n15.reports) && same(n15.overview, n15.books), JSON.stringify([n15.reports, n15.books, n15.overview]));
    const n16 = await figures(`${lastMonth}-16`, `${lastMonth}-16`);
    const n14 = await figures(`${lastMonth}-14`, `${lastMonth}-14`);
    check('and neither neighbour has them', same(n16.books, [0, 0, 0]) && same(n14.books, [0, 0, 0]) && same(n16.reports, [0, 0, 0]) && same(n14.reports, [0, 0, 0]));
    const [t15, t16, j15, j16, m15] = await Promise.all([
        ...['15', '16'].map(d => req('GET', `/accounting/takings?from=${lastMonth}-${d}&to=${lastMonth}-${d}`)),
        ...['15', '16'].map(d => req('GET', `/accounting/journal?from=${lastMonth}-${d}&to=${lastMonth}-${d}`)),
        req('GET', `/reports/dashboard?startDate=${lastMonth}-15&endDate=${lastMonth}-15`),
    ]);
    const till = t => t.data.accounts.find(x => x.subType === 'cash');
    check('the takings and the journal cut the night where the profit does',
        near(till(t15).moneyIn, 116) && near(till(t15).moneyOut, 25) && near(till(t16).moneyIn, 0) && near(till(t16).balance, till(t15).balance)
        && j15.data.total === 2 && j16.data.total === 0, JSON.stringify([till(t15), till(t16), j15.data.total, j16.data.total]));
    check('Reports says the same money moved', near(m15.data.cashflow.totalInflow, 116) && near(m15.data.cashflow.totalOutflow, 25), JSON.stringify(m15.data.cashflow));
    const same0 = await sell(BAR, 4);
    const daily = async () => { const d = local(new Date(Date.now() - 6 * 36e5)); return figures(d, d); };
    const sold = await daily();
    await req('PUT', `/sales/${same0.data.transactionId}/fulfillment`, { status: 'cancelled' });
    const gone = await daily();
    check('a sale cancelled the same night leaves every screen', same(sold.reports, [400, 160, 160]) && same(gone.reports, [0, 0, 0]) && same(gone.books, gone.reports),
        JSON.stringify([sold.reports, gone.reports, gone.books]));
    check('the balance sheet still balances', n15.sheet.balanceSheet.balanced && n15.sheet.trialBalance.balanced);
};

let crashed = false;
await run().catch(e => { crashed = true; console.error(e); });
await cleanup().catch(e => console.error('cleanup:', e.message));
await db.end();
console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(crashed || results.includes(false) ? 1 : 0);

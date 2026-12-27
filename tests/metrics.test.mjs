/**
 * GET /metrics — the one definition of every summary number.
 *
 * Each assertion below pins a disagreement found in the dashboard audit
 * (DASHBOARD_METRICS_AUDIT.md at the repo root) so it cannot come back:
 *
 *   C   low stock used five rules — here a product with NO reorder point under
 *       the SHOP's threshold must count, and an untracked item must not;
 *       Business Manager must give the same count.
 *   A1  refunds are dated by the RETURN: a refund today for an old sale
 *       reduces today's sales, not the old period's.
 *   A2  totals come from SQL over every sale, not a capped client list.
 *   B   gross profit uses cost AT SALE, with an uncosted line counting 0.
 *   D   the comparison window is the same elapsed slice of the last period.
 *   gating: staff never get money metrics; lodge metrics vanish when Rooms is
 *       off; the attention feed is ordered most urgent first.
 *
 * Usage:
 *   API_URL=http://localhost:5000/api \
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   node tests/metrics.test.mjs
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';

const RUN = `mt-${Date.now()}`;
const STORE = `store-${RUN}`;
const STORE2 = `store2-${RUN}`;
const OWNER = `owner-${RUN}`;
const CASHIER = `cash-${RUN}`;
const P_SOLD = `p-sold-${RUN}`;
const P_STORELOW = `p-storelow-${RUN}`;
const P_OUT = `p-out-${RUN}`;
const P_UNTRACKED = `p-untracked-${RUN}`;
const P_DEAD = `p-dead-${RUN}`;
const P_ROOM = `p-room-${RUN}`;
const PASSWORD = 'metrics-password-1';
const LOCAL_TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: process.env.BUSINESS_TZ || 'Africa/Lusaka', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

const results = [];
const check = (name, ok, detail = '') => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}`);
};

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
const STORES = [STORE, STORE2];

const cleanup = async () => {
    for (const t of ['customer_orders', 'open_tab_items', 'open_tabs', 'room_bookings', 'rooms', 'return_items', 'returns', 'product_batches',
        'payments', 'sale_items', 'sales', 'customers', 'supplier_invoices', 'notifications', 'products', 'accounts',
        'journal_entry_lines', 'journal_entries', 'store_settings']) {
        await db.query(`DELETE FROM ${t} WHERE store_id = ANY($1)`, [STORES]).catch(() => {});
    }
    await db.query('UPDATE users SET current_store_id = NULL WHERE id = ANY($1)', [[OWNER, CASHIER]]).catch(() => {});
    await db.query('DELETE FROM users WHERE id = ANY($1)', [[OWNER, CASHIER]]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = ANY($1)', [STORES]).catch(() => {});
};

const sale = async ({ id, store = STORE, at = 'NOW()', subtotal, discount = 0, tax = 0, status = 'fulfilled', customerId = null, lines }) => {
    const total = subtotal - discount + tax;
    await db.query(
        `INSERT INTO sales (transaction_id, "timestamp", total, subtotal, tax, discount, store_credit_used,
                            payment_status, fulfillment_status, channel, amount_paid, refund_status, store_id, customer_id)
         VALUES ($1, ${at}, $2, $3, $4, $5, 0, 'paid', $6, 'pos', $2, 'none', $7, $8)`,
        [id, total, subtotal, tax, discount, status, store, customerId],
    );
    for (const l of lines) {
        await db.query(
            `INSERT INTO sale_items (sale_id, product_id, quantity, price_at_sale, cost_at_sale, store_id)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [id, l.product, l.qty, l.price, l.cost ?? null, store],
        );
    }
    if (status !== 'cancelled') {
        await post(store, at, [['sales_revenue', 'credit', subtotal - discount], ['sales_tax_payable', 'credit', tax], ['cash', 'debit', total]]);
        const cost = lines.reduce((s, l) => s + (l.cost ?? 0) * l.qty, 0);
        if (cost) await post(store, at, [['cogs', 'debit', cost], ['inventory', 'credit', cost]]);
    }
};

/** A journal entry beside a planted record: every figure is read from the books. */
let entries = 0;
const ACCOUNTS = { cash: ['1010', 'asset', true], inventory: ['1200', 'asset', true], sales_tax_payable: ['2200', 'liability', false], sales_revenue: ['4010', 'revenue', false], cogs: ['5010', 'expense', true], inventory_adjustment: ['6020', 'expense', true] };
const post = async (store, at, lines) => {
    const id = `je-${RUN}-${++entries}`;
    await db.query(`INSERT INTO journal_entries (id, date, description, source_type, store_id) VALUES ($1, ${at}, 'planted', 'manual', $2)`, [id, store]);
    for (const [sub, side, amount] of lines.filter(l => l[2] > 0)) {
        const [number, type, debit] = ACCOUNTS[sub];
        await db.query(
            `INSERT INTO accounts (id, name, number, type, sub_type, is_debit_normal, balance, store_id)
             VALUES ($1, $2, $3, $4, $2, $5, 0, $6) ON CONFLICT (store_id, number) DO NOTHING`,
            [`acc-${store}-${number}`, sub, number, type, debit, store]);
        await db.query(
            `INSERT INTO journal_entry_lines (journal_entry_id, account_id, type, amount, account_name, store_id)
             SELECT $1, id, $2, $3, name, store_id FROM accounts WHERE store_id = $4 AND number = $5`,
            [id, side, amount, store, number]);
    }
};

const run = async () => {
    await db.connect();
    await cleanup();

    const endsAt = new Date(Date.now() + 30 * 86400000).toISOString();
    await db.query(
        `INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at, owner_id)
         VALUES ($1, $2, 'active', 'active', 'plan_enterprise', $3, $4),
                ($5, $6, 'active', 'active', 'plan_enterprise', $3, $4)`,
        [STORE, `Metrics Shop ${RUN}`, endsAt, OWNER, STORE2, `Metrics Shop Two ${RUN}`],
    );
    // The shop's own low-stock threshold is 10. Rooms on, bar mode on.
    await db.query(
        `INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, business_mode, lodge_enabled, day_start_hour, enable_store_credit)
         VALUES ($1, 'Metrics Shop', 0, '{"symbol":"K","code":"ZMW","position":"before"}', 10, 'hospitality', TRUE, 0, FALSE),
                ($2, 'Metrics Shop Two', 0, '{"symbol":"K","code":"ZMW","position":"before"}', 5, 'retail', FALSE, 0, FALSE)`,
        [STORE, STORE2],
    );
    const hash = await bcrypt.hash(PASSWORD, 10);
    for (const [id, role] of [[OWNER, 'admin'], [CASHIER, 'staff']]) {
        await db.query(
            `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
             VALUES ($1, $2, $3, $4, $5, $6, TRUE)`,
            [id, id, `${id}@test.local`, hash, role, STORE],
        );
    }

    await db.query(
        `INSERT INTO products (id, name, sku, price, cost_price, stock, status, reorder_point, store_id, track_stock, created_at)
         VALUES ($1, 'Sold Item',     $8,  100, 60, 50, 'active', 5,    $7, TRUE,  NOW() - INTERVAL '200 days'),
                ($2, 'Store-Low',     $9,  40,  25, 8,  'active', NULL, $7, TRUE,  NOW() - INTERVAL '200 days'),
                ($3, 'Empty Shelf',   $10, 40,  25, 0,  'active', 3,    $7, TRUE,  NOW() - INTERVAL '200 days'),
                ($4, 'Chef Special',  $11, 80,  0,  0,  'active', NULL, $7, FALSE, NOW() - INTERVAL '200 days'),
                ($5, 'Dusty Box',     $12, 30,  20, 40, 'active', 2,    $7, TRUE,  NOW() - INTERVAL '200 days'),
                ($6, 'Room night',    $13, 500, 0,  0,  'active', NULL, $7, FALSE, NOW() - INTERVAL '200 days')`,
        [P_SOLD, P_STORELOW, P_OUT, P_UNTRACKED, P_DEAD, P_ROOM, STORE,
            `S1-${RUN}`, `S2-${RUN}`, `S3-${RUN}`, `S4-${RUN}`, `S5-${RUN}`, `S6-${RUN}`],
    );

    // Today: 200 subtotal, 20 discount, 30 tax → 180 revenue. Cost 2 × 60.
    await sale({ id: `T1-${RUN}`, subtotal: 200, discount: 20, tax: 30, lines: [{ product: P_SOLD, qty: 2, price: 100, cost: 60 }] });
    // Today: an uncosted line → 50 revenue, 0 cost (not today's 25).
    await sale({ id: `T2-${RUN}`, subtotal: 50, lines: [{ product: P_STORELOW, qty: 1, price: 50, cost: null }] });
    // Today, cancelled: never counts.
    await sale({ id: `TC-${RUN}`, subtotal: 1000, status: 'cancelled', lines: [{ product: P_SOLD, qty: 10, price: 100, cost: 60 }] });
    // 40 days ago, refunded TODAY by 50.
    await sale({ id: `OLD-${RUN}`, at: "NOW() - INTERVAL '40 days'", subtotal: 300, lines: [{ product: P_SOLD, qty: 3, price: 100, cost: 60 }] });
    await db.query(
        `INSERT INTO returns (id, original_sale_id, "timestamp", refund_amount, tax_amount, subtotal_amount, refund_method, store_id)
         VALUES ($1, $2, NOW(), 50, 0, 50, 'cash', $3)`,
        [`R-${RUN}`, `OLD-${RUN}`, STORE],
    );
    await post(STORE, 'NOW()', [['sales_revenue', 'debit', 50], ['cash', 'credit', 50]]);
    // Store two: one sale so the portfolio has something to sum.
    await db.query(
        `INSERT INTO products (id, name, sku, price, cost_price, stock, status, reorder_point, store_id, track_stock)
         VALUES ($1, 'Other', $2, 10, 5, 100, 'active', 5, $3, TRUE)`,
        [`p-two-${RUN}`, `S7-${RUN}`, STORE2],
    );

    // Rooms: one guest in house unpaid, one arriving today.
    await db.query(
        `INSERT INTO rooms (id, store_id, name, room_type, product_id, rate, status)
         VALUES ($1, $3, 'Room 1', 'Double', $4, 500, 'active'), ($2, $3, 'Room 2', 'Double', $4, 500, 'active')`,
        [`room1-${RUN}`, `room2-${RUN}`, STORE, P_ROOM],
    );
    await db.query(
        `INSERT INTO room_bookings (id, store_id, room_id, product_id, room_name, guest_name, check_in, check_out, rate, status)
         VALUES ($1, $3, $4, $6, 'Room 1', 'In House', $7::date - 1, $7::date + 2, 500, 'checked_in'),
                ($2, $3, $5, $6, 'Room 2', 'Arriving', $7::date, $7::date + 1, 500, 'reserved')`,
        // The SHOP's today, not the database's UTC date — between 22:00 and
        // midnight UTC they differ, which is exactly the bug class this guards.
        [`bk1-${RUN}`, `bk2-${RUN}`, STORE, `room1-${RUN}`, `room2-${RUN}`, P_ROOM, LOCAL_TODAY],
    );

    // Bar: one open bill worth 2 × 25, one QR order waiting.
    await db.query(`INSERT INTO open_tabs (id, store_id, label, status) VALUES ($1, $2, 'Table 4', 'open')`, [`tab-${RUN}`, STORE]);
    await db.query(
        `INSERT INTO open_tab_items (id, tab_id, store_id, product_id, name, price, quantity) VALUES ($1, $2, $3, $4, 'Beer', 25, 2)`,
        [`ti-${RUN}`, `tab-${RUN}`, STORE, P_SOLD],
    );
    await db.query(
        `INSERT INTO customer_orders (id, store_id, table_label, status, subtotal) VALUES ($1, $2, 'Table 7', 'pending', 60)`,
        [`co-${RUN}`, STORE],
    );

    const login = async (id) => (await req('POST', '/auth/login', { email: `${id}@test.local`, password: PASSWORD })).data?.token;
    const ownerToken = await login(OWNER);
    const cashToken = await login(CASHIER);
    if (!ownerToken || !cashToken) { check('owner and cashier can sign in', false); return; }
    const OH = { Authorization: `Bearer ${ownerToken}` };
    const CH = { Authorization: `Bearer ${cashToken}` };

    // ── Home, as the owner ────────────────────────────────────────────────
    const home = await req('GET', '/metrics?scope=home&period=today&attention=1', null, OH);
    check('GET /metrics answers 200 for the owner', home.status === 200, `status=${home.status} ${JSON.stringify(home.data).slice(0, 200)}`);
    const m = home.data?.metrics || {};

    // A1 + A2: 180 + 50 sold today, minus today's 50 refund of an old sale.
    check('A1: sales today = 230 sold − 50 refunded today = 180 (cancelled excluded, ex-tax, after discount)',
        m.revenue?.value === 180, `got ${m.revenue?.value}`);
    check('orders today = 2 (the cancelled sale is not one)', m.orders?.value === 2, `got ${m.orders?.value}`);
    // B: profit = 180 − 120 (only the costed line; uncosted counts 0).
    check('B: gross profit = 180 − 120 — an uncosted line costs 0, not today\'s cost price',
        m.gross_profit?.value === 60, `got ${m.gross_profit?.value}`);
    check('the uncosted line is called out in the note', /no cost recorded/.test(m.gross_profit?.note || ''), m.gross_profit?.note);

    // Matches /reports/dashboard for the same day — Reports and home agree.
    const day = home.data?.period?.startDay;
    const rep = await req('GET', `/reports/dashboard?startDate=${day}&endDate=${day}`, null, OH);
    check('home Sales equals the Reports total for the same day',
        Number(rep.data?.sales?.totalRevenue) === m.revenue?.value, `reports=${rep.data?.sales?.totalRevenue} metrics=${m.revenue?.value}`);
    check('home gross profit equals the Reports gross profit',
        Number(rep.data?.sales?.grossProfit) === m.gross_profit?.value, `reports=${rep.data?.sales?.grossProfit}`);

    // C: the store threshold (10) makes "Store-Low" (8, no reorder point) low;
    // "Empty Shelf" is out (counted there, not twice); the untracked dish never counts.
    check('C: running low = 1 — store threshold applies, out-of-stock and untracked are not "low"',
        m.low_stock?.value === 1, `got ${m.low_stock?.value}`);
    check('C: out of stock = 1', m.out_of_stock?.value === 1, `got ${m.out_of_stock?.value}`);

    // D: the comparison is the same elapsed slice.
    const p = home.data?.period || {};
    const span = Date.parse(p.end) - Date.parse(p.start);
    const prevSpan = Date.parse(p.prevEnd) - Date.parse(p.prevStart);
    check('D: today is compared with the same elapsed part of yesterday',
        Math.abs(span - prevSpan) < 2000 && Date.parse(p.prevStart) === Date.parse(p.start) - 86400000,
        `span=${span} prevSpan=${prevSpan}`);
    const month = await req('GET', '/metrics?keys=revenue&period=month', null, OH);
    const mp = month.data?.period || {};
    check('D: "This month" compares with day 1 of last month, not the days just before',
        new Date(mp.prevStart).getUTCDate() !== new Date(mp.start).getUTCDate() - 1 && mp.comparable === true
        && Date.parse(mp.prevEnd) <= Date.parse(mp.start), `prevStart=${mp.prevStart} start=${mp.start}`);

    // Rooms and bar.
    check('lodge: one guest in house tonight', m.occupied_tonight?.value === 1, `got ${m.occupied_tonight?.value}`);
    check('lodge: one arrival still to check in', m.arrivals_today?.value === 1, `got ${m.arrivals_today?.value}`);
    check('lodge: one unpaid stay', m.unpaid_stays?.value === 1, `got ${m.unpaid_stays?.value}`);
    check('bar: one open bill', m.open_bills?.value === 1, `got ${m.open_bills?.value}`);
    check('bar: one QR order waiting', m.pending_orders?.value === 1, `got ${m.pending_orders?.value}`);

    // The attention feed: present, most urgent first.
    const att = home.data?.attention || [];
    const rank = { danger: 0, warn: 1, info: 2 };
    check('attention feed lists what needs doing', att.length >= 4, `got ${att.map(a => a.key).join(',')}`);
    check('attention feed is ordered most urgent first',
        att.every((a, i) => i === 0 || rank[att[i - 1].severity] <= rank[a.severity]), att.map(a => a.severity).join(','));
    check('the waiting QR order is in the feed as urgent',
        att.some(a => a.key === 'pending_orders' && a.severity === 'danger'));

    // Strips.
    const inv = await req('GET', '/metrics?scope=inventory', null, OH);
    check('inventory strip: dead stock counts the box with no sale in 60 days',
        inv.data?.metrics?.dead_stock?.value === 1, `got ${inv.data?.metrics?.dead_stock?.value}`);
    const bar = await req('GET', '/metrics?scope=bar', null, OH);
    check('bar strip: top seller today is the sold item', /Sold Item/.test(bar.data?.metrics?.top_seller_today?.note || ''), bar.data?.metrics?.top_seller_today?.note);
    check('money in notes is in the shop currency (K50.00, not 50.00)', /^K50\.00 /.test(bar.data?.metrics?.open_bills?.note || ''), bar.data?.metrics?.open_bills?.note);

    // ── Gating ────────────────────────────────────────────────────────────
    const staff = await req('GET', '/metrics?scope=home&attention=1', null, CH);
    const sm = staff.data?.metrics || {};
    check('staff get 200, not 403', staff.status === 200, `status=${staff.status}`);
    check('staff never receive revenue, profit, margin or stock value',
        !sm.revenue && !sm.gross_profit && !sm.margin_pct && !sm.stock_value && !sm.top_products,
        `keys=${Object.keys(sm).join(',')}`);
    check('withheld names the money metrics as a permission refusal',
        (staff.data?.withheld || []).some(w => w.key === 'revenue' && w.reason === 'permission'));
    check('staff DO get the operational numbers (low stock, open bills, arrivals)',
        sm.low_stock?.value === 1 && sm.open_bills?.value === 1 && sm.arrivals_today?.value === 1, `keys=${Object.keys(sm).join(',')}`);

    await db.query('UPDATE store_settings SET lodge_enabled = FALSE, business_mode = $2 WHERE store_id = $1', [STORE, 'retail']);
    const off = await req('GET', '/metrics?scope=home', null, OH);
    check('Rooms switched off: no lodge metrics, named as app-off',
        !off.data?.metrics?.occupied_tonight && (off.data?.withheld || []).some(w => w.key === 'occupied_tonight' && w.reason === 'app'));
    check('bar mode off: no open-bills metric', !off.data?.metrics?.open_bills);
    check('the response says which apps are on', off.data?.apps?.lodge === false && off.data?.apps?.hospitality === false);

    // ── Business Manager uses the same low-stock rule ─────────────────────
    const summary = await req('GET', '/stores/mine/summary?days=7', null, OH);
    const mine = (summary.data?.stores || []).find(s => s.id === STORE);
    check('Business Manager "needs restocking" = running low + out of stock, by the same rule (was COALESCE(reorder_point, 5))',
        mine?.lowStockCount === 2, `status=${summary.status} got ${mine?.lowStockCount}`);
    const todayKey = (summary.data?.stores?.[0]?.trend || []).at(-1)?.date;
    check('Business Manager trend ends on the shop\'s local today', todayKey === day, `trend=${todayKey} metrics=${day}`);

    // Passes on a UTC server either way; run where TZ is ahead of UTC it caught
    // every day drawn under the name of the day before.
    const trend = (await req('GET', '/metrics?keys=revenue_trend&period=week', null, OH)).data?.metrics?.revenue_trend?.series || [];
    const lastSeven = Array.from({ length: 7 }, (_, i) => new Date(Date.parse(`${day}T12:00:00Z`) - (6 - i) * 864e5)
        .toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })).join();
    check('the week chart is the last 7 days, today last, under the right names',
        trend.map(t => t.label).join() === lastSeven && trend.length === 7, trend.map(t => `${t.label} ${t.value}`).join(', '));

    // ── The dashboard's extra insights ────────────────────────────────────
    const EXTRA = 'missing_cost,expiring_stock,stock_adjustments,store_credit,vat_collected';
    const sold = (await req('GET', '/metrics?keys=net_profit,profit_trend&period=week', null, OH)).data?.metrics || {};
    check('the profit chart adds up to the Net profit card',
        sold.profit_trend?.series?.length === 7 && Math.abs(sold.profit_trend.value - sold.net_profit.value) < 0.01,
        `chart=${sold.profit_trend?.value} card=${sold.net_profit?.value}`);

    await db.query('UPDATE products SET cost_price = 0 WHERE id = $1', [P_DEAD]);
    await db.query(
        `INSERT INTO product_batches (id, store_id, product_id, batch_no, expiry_date, qty_received, qty_remaining, unit_cost, source)
         VALUES ($1, $3, $4, 'A', CURRENT_DATE - 2, 5, 5, 60, 'opening'), ($2, $3, $4, 'B', CURRENT_DATE + 10, 5, 5, 60, 'opening')`,
        [`b1-${RUN}`, `b2-${RUN}`, STORE, P_SOLD]);
    await db.query(`INSERT INTO customers (id, name, store_id, store_credit, account_balance) VALUES ($1, 'Credit Holder', $2, 35, 0)`, [`cu-${RUN}`, STORE]);
    await post(STORE, 'NOW()', [['inventory_adjustment', 'debit', 40], ['inventory', 'credit', 40]]);
    const x = (await req('GET', `/metrics?keys=${EXTRA}&period=today`, null, OH)).data?.metrics || {};
    check('no cost price: the one counted product without a cost, not the untracked ones', x.missing_cost?.value === 1, `got ${x.missing_cost?.value}`);
    const listed = (await req('GET', '/inventory/expiring?days=30', null, OH)).data;
    check('expiring counts products, not batches, and names what is already expired',
        x.expiring_stock?.value === 1 && x.expiring_stock.note === '1 already expired' && listed?.expired?.length === 1 && listed?.expiringSoon?.length === 1,
        `${JSON.stringify(x.expiring_stock)} list=${listed?.expired?.length}+${listed?.expiringSoon?.length}`);
    check('stock differences: K40 written off shows as a loss', x.stock_adjustments?.value === -40, `got ${x.stock_adjustments?.value}`);
    check('customer credit is what customers can still spend', x.store_credit?.value === 35, `got ${x.store_credit?.value}`);
    check('VAT collected is the tax on the sales in the period', x.vat_collected?.value === 30, `got ${x.vat_collected?.value}`);
    const hidden = (await req('GET', `/metrics?keys=${EXTRA},profit_trend`, null, CH)).data?.metrics || {};
    check('a cashier gets none of the money ones', Object.keys(hidden).every(k => k === 'expiring_stock'), Object.keys(hidden).join());

    // Bad input is harmless.
    const unknown = await req('GET', '/metrics?keys=revenue,not_a_metric', null, OH);
    check('an unknown key is reported, not a 500',
        unknown.status === 200 && (unknown.data?.withheld || []).some(w => w.key === 'not_a_metric' && w.reason === 'unknown'));
    check('no token, no figures', (await req('GET', '/metrics')).status === 401);

    // E: a reminder is only for low stock that still sells. The empty shelf
    // was never sold and Store-Low sold once, so neither is worth a word.
    const about = (d, key) => (d?.attention || []).find(a => a.key === key);
    check('E: nobody is reminded of low stock that does not sell',
        !about(home.data, 'low_stock') && !about(home.data, 'out_of_stock'), JSON.stringify(home.data?.attention));
    for (const [i, days] of [2, 5].entries()) {
        await sale({ id: `E${i}-${RUN}`, at: `NOW() - INTERVAL '${days} days'`, subtotal: 920, lines: [
            { product: P_STORELOW, qty: 20, price: 40, cost: 25 }, { product: P_OUT, qty: 3, price: 40, cost: 25 }] });
    }
    const wanted = await req('GET', '/metrics?keys=low_stock,out_of_stock,restock&attention=1', null, OH);
    check('E: what sells is in the list, soonest gone first',
        wanted.data?.metrics?.restock?.items?.map(i => i.name).join() === 'Empty Shelf,Store-Low', JSON.stringify(wanted.data?.metrics?.restock));
    check('E: it says how fast it goes and what is left',
        wanted.data?.metrics?.restock?.items?.[1]?.units === 8 && wanted.data?.metrics?.restock?.items?.[1]?.perDay === 1.37);
    check('E: and is reminded of', !!about(wanted.data, 'low_stock') && !!about(wanted.data, 'out_of_stock'));
    // The same sales, in a shop whose first sale was last week: 41 in 9 days.
    await db.query(`UPDATE sales SET "timestamp" = NOW() - INTERVAL '8 days' WHERE transaction_id = $1`, [`OLD-${RUN}`]);
    const young = await req('GET', '/metrics?keys=restock', null, OH);
    check('E: a new shop is paced over the days it has been selling',
        young.data?.metrics?.restock?.items?.[1]?.perDay === 4.56, JSON.stringify(young.data?.metrics?.restock));
    // Sold down to its level: one message. Sold again below it: none.
    const sell = (stock, n) => db.query('UPDATE products SET stock = $2 WHERE id = $1', [P_STORELOW, stock]).then(() =>
        req('POST', '/sales', {
            cart: [{ productId: P_STORELOW, name: 'Store-Low', quantity: n, price: 40, stock }], total: 40 * n, subtotal: 40 * n,
            tax: 0, discount: 0, storeCreditUsed: 0, refundStatus: 'none', paymentStatus: 'paid', amountPaid: 40 * n,
            payments: [{ amount: 40 * n, method: 'Cash' }],
        }, OH));
    const inbox = async () => Number((await db.query(
        `SELECT COUNT(*)::int AS c FROM notifications WHERE store_id = $1 AND title = 'Time to buy more'`, [STORE])).rows[0].c);
    const settle = () => new Promise(r => setTimeout(r, 1200));
    const first = await sell(11, 1); await settle();
    const after = await inbox();
    check('E: running low is told', first.status === 201 && after > 0, `status=${first.status} ${JSON.stringify(first.data).slice(0, 200)} n=${after}`);
    await sell(9, 1); await settle();
    check('E: and not told again on the next sale', await inbox() === after, `n=${await inbox()}`);
};

run()
    .catch(e => { console.error(e); check('suite ran to the end', false, e.message); })
    .finally(async () => {
        // KEEP=1 leaves the fixture shop in place, to look at in the browser.
        if (!process.env.KEEP) await cleanup().catch(() => {});
        else {
            // Put back what the gating checks switched off, so the shop shows every app.
            await db.query("UPDATE store_settings SET lodge_enabled = TRUE, business_mode = 'hospitality' WHERE store_id = $1", [STORE]).catch(() => {});
            console.log(`kept fixture: sign in as ${OWNER}@test.local`);
        }
        await db.end().catch(() => {});
        const failed = results.filter(r => !r.ok).length;
        console.log(`\n${results.length - failed}/${results.length} passed`);
        process.exit(failed ? 1 : 0);
    });

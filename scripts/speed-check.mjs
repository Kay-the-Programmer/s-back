/**
 * Does it stay fast as a shop grows?
 *
 * Fills a THROWAWAY database with a big shop, times the requests people wait
 * for, and fails when one is over its limit. A live server with small shops
 * cannot show any of this: every query is quick on 100 sales.
 *
 *   node scripts/speed-check.mjs            seed if needed, then measure
 *   node scripts/speed-check.mjs --seed     only seed
 *
 * Needs DATABASE_URL and API_URL of a backend running on that database.
 * SPEED_SALES (default 40000) sets the size, SPEED_SLACK (default 1) loosens
 * the limits for a slower machine. It refuses a database with other shops in it.
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const { DATABASE_URL } = process.env;
const API = (process.env.API_URL || '').replace(/\/+$/, '');
const SALES = Number(process.env.SPEED_SALES || 40_000);
const SLACK = Number(process.env.SPEED_SLACK || 1);
const SHOP = 'speed-big', SMALL = 'speed-small', PASSWORD = 'speed-pass-1';
const seedOnly = process.argv.includes('--seed');
if (!DATABASE_URL || (!API && !seedOnly)) { console.error('Set DATABASE_URL and API_URL.'); process.exit(1); }

const db = new pg.Client({ connectionString: DATABASE_URL });

/** Sales over a year with discounts, cancellations and refunds, all posted; plus stock that never was. */
const seedShop = async (s, sales, products, customers) => {
    const hash = bcrypt.hashSync(PASSWORD, 10);
    const q = (text, params = [s]) => db.query(text, params);
    const at = `NOW() - (g::float / ${sales}) * INTERVAL '365 days'`;
    await q(`INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at) VALUES ($1, $1, 'active', 'active', 'plan_enterprise', NOW() + INTERVAL '300 days')`);
    await q(`INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit) VALUES ($1, $1, 16, '{"symbol":"K","code":"ZMW","position":"before"}', 5, FALSE)`);
    for (let i = 0; i < 6; i++) {
        await q(`INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified, created_at, till_pin_hash) VALUES ($1, $1, $1::text || '@speed.local', $2, $3, $4, TRUE, '2025-01-01', $5)`,
            [`${s}-u${i}`, hash, i ? 'staff' : 'admin', s, bcrypt.hashSync(String(7310 + i), 10)]);
    }
    await q(`UPDATE stores SET owner_id = $1::text || '-u0' WHERE id = $1`);
    await q(`INSERT INTO categories (id, name, store_id) SELECT $1::text || '-cat' || g, 'Category ' || g, $1 FROM generate_series(1, 20) g`);
    await q(`INSERT INTO products (id, store_id, name, description, sku, price, cost_price, stock, status, category_id)
             SELECT $1::text || '-p' || g, $1, 'Product ' || lpad(g::text, 5, '0'), 'An ordinary description', 'SKU' || g, 10 + g % 50, 6 + g % 30, (g * 7) % 90, 'active', $1 || '-cat' || (1 + g % 20) FROM generate_series(1, ${products}) g`);
    await q(`INSERT INTO customers (id, name, email, phone, store_id, created_at) SELECT $1::text || '-c' || g, 'Customer ' || g, $1 || g || '@c.local', '097' || g, $1, NOW() - (g % 360) * INTERVAL '1 day' FROM generate_series(1, ${customers}) g`);
    for (const [no, name, type, sub, debit] of [['1010', 'Cash', 'asset', 'cash', true], ['1200', 'Inventory', 'asset', 'inventory', true], ['2200', 'Tax', 'liability', 'sales_tax_payable', false],
        ['4010', 'Sales', 'revenue', 'sales_revenue', false], ['5010', 'Cost of goods', 'expense', 'cogs', true], ['6020', 'Stock adjustment', 'expense', 'inventory_adjustment', true]]) {
        await q(`INSERT INTO accounts (id, name, number, type, sub_type, is_debit_normal, description, balance, store_id) VALUES ($1::text || '-a' || $2::text, $3, $2, $4, $5, $6, '', 0, $1)`, [s, no, name, type, sub, debit]);
    }
    // Fresh statistics between steps: checks planned on empty tables read whole tables per row.
    await db.query('ANALYZE');
    // Basket of 50 to 64, a tenth with 5 off, one in 97 cancelled.
    await q(`INSERT INTO sales (transaction_id, store_id, "timestamp", total, subtotal, tax, discount, amount_paid, payment_status, customer_id, fulfillment_status)
             SELECT $1::text || '-t' || g, $1, ${at}, v.net * 1.16, v.net + v.off, v.net * 0.16, v.off, v.net * 1.16, 'paid', CASE WHEN g % 3 = 0 THEN $1 || '-c' || (1 + g % ${customers}) END, CASE WHEN g % 97 = 0 THEN 'cancelled' ELSE 'fulfilled' END
               FROM generate_series(1, ${sales}) g, LATERAL (SELECT 50 + g % 10 + 3 - CASE WHEN g % 10 = 0 THEN 5 ELSE 0 END AS net, CASE WHEN g % 10 = 0 THEN 5 ELSE 0 END AS off) v`);
    await db.query('ANALYZE');
    await q(`INSERT INTO sale_items (sale_id, store_id, product_id, quantity, price_at_sale, cost_at_sale)
             SELECT $1::text || '-t' || g, $1, $1 || '-p' || (1 + (g * k * 7) % ${products}), k, CASE k WHEN 1 THEN 13 + g % 10 WHEN 2 THEN 12.5 ELSE 5 END, 4 FROM generate_series(1, ${sales}) g, generate_series(1, 3) k`);
    await q(`INSERT INTO payments (id, sale_id, store_id, date, amount, method) SELECT $1::text || '-y' || g, $1 || '-t' || g, $1, ${at}, 60, 'Cash' FROM generate_series(1, ${sales}) g`);
    await q(`INSERT INTO returns (id, original_sale_id, store_id, "timestamp", refund_amount, subtotal_amount, tax_amount, refund_method)
             SELECT $1::text || '-r' || g, $1 || '-t' || g, $1, ${at}, 5.8, 5, 0.8, 'cash' FROM generate_series(50, ${sales}, 50) g`);
    await q(`INSERT INTO journal_entries (id, date, description, source_type, source_id, store_id) SELECT $1::text || '-j' || g, ${at}, 'Sale to Walk-in Customer - ID ' || g, 'sale', $1 || '-t' || g, $1 FROM generate_series(1, ${sales}) g`);
    await db.query('ANALYZE');
    await q(`INSERT INTO journal_entry_lines (journal_entry_id, account_id, type, amount, account_name, store_id)
             SELECT $1::text || '-j' || g, $1 || '-a' || a.no, a.side, a.amount, a.no, $1 FROM generate_series(1, ${sales}) g,
                    LATERAL (SELECT 53 + g % 10 - CASE WHEN g % 10 = 0 THEN 5 ELSE 0 END AS net) v,
                    LATERAL (VALUES ('1010', 'debit', v.net * 1.16), ('4010', 'credit', v.net), ('2200', 'credit', v.net * 0.16), ('5010', 'debit', 24), ('1200', 'credit', 24)) a(no, side, amount)`);
    // Stock corrections: half carry the product's id, half only name it.
    await q(`INSERT INTO journal_entries (id, date, description, source_type, source_id, store_id)
             SELECT $1::text || '-k' || g, NOW() - g * INTERVAL '1 hour', 'Inventory adjustment for Product ' || lpad(g::text, 5, '0') || '. Reason: count.', 'manual', CASE WHEN g % 2 = 0 THEN $1 || '-p' || g END, $1 FROM generate_series(1, ${Math.round(products * 0.6)}) g`);
    await q(`INSERT INTO journal_entry_lines (journal_entry_id, account_id, type, amount, account_name, store_id)
             SELECT $1::text || '-k' || g, $1 || '-a' || a.no, a.side, 3, a.no, $1 FROM generate_series(1, ${Math.round(products * 0.6)}) g, (VALUES ('6020', 'debit'), ('1200', 'credit')) a(no, side)`);
    await q(`INSERT INTO notifications (id, store_id, title, message, type, created_at) SELECT $1::text || '-n' || g, $1, 'Low stock', 'Product ' || g || ' is running low.', 'low_stock', NOW() - g * INTERVAL '2 hours' FROM generate_series(1, ${Math.max(100, sales / 10)}) g`);
    await q(`INSERT INTO audit_logs (id, timestamp, user_id, user_name, action, details, store_id) SELECT $1::text || '-l' || g, NOW() - g * INTERVAL '10 minutes', $1 || '-u0', 'A', 'Sale', 'Sold', $1 FROM generate_series(1, ${sales}) g`);
};

const day = (ago) => new Date(Date.now() - ago * 86400_000).toISOString().slice(0, 10);
const year = `startDate=${day(364)}&endDate=${day(0)}`;

/** What people wait for, and the longest each may take on the big shop, in ms. */
export const REQUESTS = [
    ['Home, today', '/metrics?scope=home&period=today&attention=1', 800],
    ['Home, this year', '/metrics?scope=home&period=year&attention=1', 2500],
    ['Has anything changed?', '/sync/versions', 60],
    ['Notifications', `/notifications/stores/${SHOP}`, 100],
    ['Products', '/products', 500],
    ['Sales, one page', '/sales?limit=50&page=1', 200],
    ['Journal list', '/accounting/journal-entries', 400],
    ['Books check', '/accounting/health', 1200],
    ['Statements, a year', `/accounting/statements?${year}`, 1000],
    ['Reports, a year', `/reports/dashboard?${year}`, 3000],
    ['Product sales, a year', `/reports/product-sales?${year}`, 3500],
    ['Sales history, a year', `/sales/activity?${year}&limit=50`, 500],
    ['Stock health', '/automation/stock-health', 600],
];

const signIn = async (who) => {
    const r = await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `${who}@speed.local`, password: PASSWORD }) });
    if (!r.ok) throw new Error(`Could not sign in as ${who}: ${r.status}`);
    return { Authorization: `Bearer ${(await r.json()).token}`, 'Content-Type': 'application/json' };
};
const timed = async (headers, path, options = {}) => {
    const started = performance.now();
    const r = await fetch(API + path, { headers, ...options });
    await r.arrayBuffer();
    return { ms: performance.now() - started, status: r.status };
};
const median = (list) => [...list].sort((a, b) => a - b)[list.length >> 1];

const run = async () => {
    await db.connect();
    const others = (await db.query(`SELECT COUNT(*)::int AS n FROM stores WHERE id <> ALL($1)`, [[SHOP, SMALL]])).rows[0].n;
    if (others) throw new Error(`This database holds ${others} other shop(s). Use an empty, throwaway one.`);
    if (!(await db.query('SELECT 1 FROM stores WHERE id = $1', [SHOP])).rowCount) {
        const started = Date.now();
        await db.query('SET synchronous_commit = off');
        await seedShop(SMALL, 200, 100, 50);
        await seedShop(SHOP, SALES, 2000, 3000);
        await db.query('VACUUM ANALYZE');
        console.log(`Filled the database with ${SALES} sales in ${Math.round((Date.now() - started) / 1000)} s\n`);
    }
    if (seedOnly) return true;

    const big = await signIn(`${SHOP}-u0`), small = await signIn(`${SMALL}-u0`);
    // A server just started reads its settings and price list first; that is not the shop's size.
    await timed(small, REQUESTS[0][1]);
    let ok = true;
    const report = (name, ms, limit, status = 200) => {
        const good = status === 200 && ms <= limit * SLACK;
        ok &&= good;
        console.log(`${good ? 'ok  ' : 'SLOW'}  ${name.padEnd(34)} ${ms.toFixed(0).padStart(6)} ms   limit ${limit * SLACK}${status === 200 ? '' : `   status ${status}`}`);
    };
    for (const [name, path, limit] of REQUESTS) {
        const tries = [];
        for (let i = 0; i < 3 && !(tries[0]?.ms > 5000); i++) tries.push(await timed(big, path));
        // The first is what somebody waits for; a repeat may be a saved answer.
        report(name, tries[0].ms, limit, tries.find(t => t.status !== 200)?.status);
        if (name.startsWith('Home') && tries.length > 1) console.log(`      asked again                      ${median(tries.slice(1).map(t => t.ms)).toFixed(0).padStart(7)} ms`);
    }

    // One shop's heavy work must not be felt in another.
    let n = 0;
    const sale = () => timed(small, '/sales', { method: 'POST', body: JSON.stringify({
        transactionId: `speed-sale-${Date.now()}-${n++}`, subtotal: 60, discount: 0, tax: 9.6, total: 69.6, amountPaid: 69.6, paymentStatus: 'paid',
        cart: [1, 2, 3].map(i => ({ productId: `${SMALL}-p${i + 9}`, name: 'x', price: 20, quantity: 1 })), payments: [{ amount: 69.6, method: 'Cash' }] }) });
    const sales = async () => {
        const list = [];
        for (let i = 0; i < 9; i++) { const r = await sale(); if (r.status !== 201) throw new Error(`A sale was refused: ${r.status}`); list.push(r.ms); }
        return median(list);
    };
    report('A sale', await sales(), 150);
    let busy = true;
    const heavy = [1, 2, 3].map(async () => { while (busy) await timed(big, `/reports/dashboard?${year}`); });
    await new Promise(r => setTimeout(r, 200));
    report('A sale while 3 reports run', await sales(), 300);
    busy = false;
    await Promise.all(heavy);
    const pin = timed(small, '/auth/till-switch', { method: 'POST', body: JSON.stringify({ pin: '8642' }) });
    await new Promise(r => setTimeout(r, 40));
    report('Another shop during a PIN check', (await timed(big, '/auth/me')).ms, 100);
    await pin;
    return ok;
};

run().then(ok => { console.log(ok ? '\nEverything is within its limit.' : '\nSome requests are over their limit.'); return ok; })
    .catch(e => { console.error(e.message); return false; })
    .then(async ok => { await db.end().catch(() => {}); process.exit(ok ? 0 : 1); });

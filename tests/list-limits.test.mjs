/**
 * Lists that must stay quick as a shop grows.
 *
 *  - GET /sales chooses its page first and then gathers items and payments, so
 *    every page must hold the right sales, whole, with nothing twice or missed.
 *  - Notifications stop at the newest 100, but a broadcast nobody has read yet
 *    is still sent however old it is.
 *  - The lookup indexes of migration 0017 exist.
 *
 *   npm run test:list-limits
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';
const RUN = `limits-${Date.now()}`;
const SHOP = `store-${RUN}`, OTHER = `other-${RUN}`, USER = `user-${RUN}`;
const db = new pg.Client({ connectionString: DATABASE_URL });
const results = [];
const check = (name, ok, detail = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${!ok && detail !== '' ? ` | ${detail}` : ''}`); };

let H = {};
const req = async (method, path, body) => {
    const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...H }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
};
const cleanup = async () => {
    await db.query('UPDATE users SET current_store_id = NULL WHERE id = $1', [USER]);
    const stores = [SHOP, OTHER];
    for (const t of ['return_items', 'returns', 'payments', 'sale_items', 'sales', 'products', 'customers', 'notifications', 'audit_logs', 'store_settings'])
        await db.query(`DELETE FROM ${t} WHERE store_id = ANY($1)`, [stores]);
    await db.query('DELETE FROM system_notifications WHERE id = $1', [`sys-${RUN}`]);
    await db.query('DELETE FROM stores WHERE id = ANY($1)', [stores]);
    await db.query('DELETE FROM users WHERE id = $1', [USER]);
};

const run = async () => {
    await db.connect();
    for (const id of [SHOP, OTHER]) {
        await db.query(`INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at) VALUES ($1, $1, 'active', 'active', 'plan_enterprise', NOW() + INTERVAL '30 days')`, [id]);
        await db.query(`INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit) VALUES ($1, $1, 0, '{"symbol":"K","code":"ZMW","position":"before"}', 5, FALSE)`, [id]);
        await db.query(`INSERT INTO products (id, store_id, name, description, sku, price, cost_price, stock, status) VALUES ($1 || '-pa', $1, 'Apple', '', 'A', 10, 5, 99, 'active'), ($1 || '-pb', $1, 'Bread', '', 'B', 20, 5, 99, 'active')`, [id]);
        await db.query(`INSERT INTO customers (id, name, email, store_id) VALUES ($1 || '-c', 'Mary', $1 || '@c.local', $1)`, [id]);
    }
    await db.query(`INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified, created_at) VALUES ($1, $1, $2, $3, 'admin', $4, TRUE, '2020-01-01')`,
        [USER, `${USER}@test.local`, await bcrypt.hash('limits-pass-1', 4), SHOP]);
    await db.query('UPDATE stores SET owner_id = $1 WHERE id = ANY($2)', [USER, [SHOP, OTHER]]);

    // 25 sales, five to a minute so that ties fall across page edges. Two items
    // and two payments each, which is where a join can multiply rows.
    for (const id of [SHOP, OTHER]) {
        await db.query(`INSERT INTO sales (transaction_id, store_id, "timestamp", total, subtotal, tax, discount, amount_paid, payment_status, customer_id)
            SELECT $1 || '-t' || lpad(g::text, 2, '0'), $1, NOW() - (g / 5) * INTERVAL '1 minute', 30, 30, 0, 0, 30, 'paid', CASE WHEN g <= 3 THEN $1 || '-c' END FROM generate_series(1, 25) g`, [id]);
        await db.query(`INSERT INTO sale_items (sale_id, store_id, product_id, quantity, price_at_sale, cost_at_sale)
            SELECT $1 || '-t' || lpad(g::text, 2, '0'), $1, $1 || p.id, 1, p.price, 5 FROM generate_series(1, 25) g, (VALUES ('-pa', 10), ('-pb', 20)) p(id, price)
             WHERE NOT (p.id = '-pa' AND g = 7)`, [id]);
        await db.query(`INSERT INTO payments (id, sale_id, store_id, date, amount, method)
            SELECT $1 || '-pay' || g || '-' || k, $1 || '-t' || lpad(g::text, 2, '0'), $1, NOW(), 15, 'Cash' FROM generate_series(1, 25) g, generate_series(1, 2) k`, [id]);
        await db.query(`INSERT INTO returns (id, original_sale_id, store_id, "timestamp", refund_amount, refund_method) VALUES ($1 || '-r', $1 || '-t02', $1, NOW(), 10, 'Cash')`, [id]);
    }
    H = { Authorization: `Bearer ${(await req('POST', '/auth/login', { email: `${USER}@test.local`, password: 'limits-pass-1' })).data.token}` };

    const ids = (r) => (r.data.items || r.data).map(s => s.transactionId);
    const expected = (await db.query(`SELECT transaction_id t FROM sales WHERE store_id = $1 ORDER BY "timestamp" DESC, transaction_id`, [SHOP])).rows.map(r => r.t);
    const pages = [];
    for (const page of [1, 2, 3, 4]) pages.push(await req('GET', `/sales?limit=10&page=${page}`));
    check('pages hold 10, 10, 5 and 0', pages.map(p => ids(p).length).join() === '10,10,5,0', pages.map(p => p.status + ':' + p.data.items?.length).join());
    check('every sale once, newest first, across pages', pages.flatMap(ids).join() === expected.join(), pages.flatMap(ids).join());
    check('the total counts all of them', pages.every(p => p.data.total === 25));
    const all = await req('GET', '/sales');
    check('the list without pages is the same sales', ids(all).join() === expected.join());
    const sale = (n) => all.data.find(s => s.transactionId === `${SHOP}-t${n}`);
    check('each sale has its two items and two payments', all.data.filter(s => !s.transactionId.endsWith('07')).every(s => s.cart.length === 2 && s.payments.length === 2));
    check('a refund comes off its own sale only', Number(sale('02').total) === 20 && Number(sale('02').totalRefunded) === 10 && Number(sale('01').total) === 30, JSON.stringify(sale('02')));
    const mary = await req('GET', `/sales?customerId=${SHOP}-c&limit=2&page=2`);
    check('one customer, second page', mary.data.total === 3 && ids(mary).length === 1 && mary.data.items[0].customerName === 'Mary', JSON.stringify(mary.data));
    const apple = await req('GET', '/sales?search=apple&limit=50');
    check('a product search keeps the whole cart', apple.data.total === 24 && apple.data.items.every(s => s.cart.length === 2), apple.data.total);

    // Search. The other shop has the same names, and must never show.
    const found = async (q) => (await req('GET', `/sales?limit=50&search=${encodeURIComponent(q)}`)).data;
    check('search by customer', (await found('mar')).total === 3);
    check('search by receipt number', ids({ data: await found(`${SHOP}-T09`) }).join() === `${SHOP}-t09`);
    check('search by code, each sale once', (await found('B')).total === 25);
    check('search with a period and a customer', (await req('GET', `/sales?limit=50&search=bread&customerId=${SHOP}-c`)).data.total === 3);
    check('search finds nothing from another shop', (await found(OTHER)).total === 0);
    await db.query(`INSERT INTO return_items (return_id, product_id, product_name, quantity, reason, add_to_stock, store_id) VALUES ($1 || '-r', $1 || '-pb', 'Bread', 1, 'Other', FALSE, $1)`, [SHOP]);
    const happened = async (q) => { const d = (await req('GET', `/sales/activity?limit=100&search=${encodeURIComponent(q)}`)).data; return `${d.salesCount}+${d.refundsCount}`; };
    check('history: a product finds its sales and its refund', await happened('bread') === '25+1', await happened('bread'));
    check('history: a product not given back finds no refund', await happened('apple') === '24+0', await happened('apple'));
    check('history: a customer finds sales and refund', await happened('mary') === '3+1', await happened('mary'));
    check('history: a refund by its own number', await happened(`${SHOP}-r`) === '0+1', await happened(`${SHOP}-r`));

    // 130 stock alerts newer than one broadcast that has not been read.
    await db.query(`INSERT INTO system_notifications (id, title, message, type, created_by) VALUES ($1, 'Old news', 'Read me', 'urgent', $2)`, [`sys-${RUN}`, USER]);
    await db.query(`INSERT INTO notifications (id, store_id, title, message, type, reference_id, created_at) VALUES ($1, $2, 'Old news', 'Read me', 'system_priority', $3, NOW() - INTERVAL '9 days')`, [`n-${RUN}-old`, SHOP, `sys-${RUN}`]);
    await db.query(`INSERT INTO notifications (id, store_id, title, message, type, created_at) SELECT $1 || g, $2, 'Low stock', 'x', 'low_stock', NOW() - g * INTERVAL '1 minute' FROM generate_series(1, 130) g`, [`n-${RUN}-`, SHOP]);
    const feed = async () => (await req('GET', `/notifications/stores/${SHOP}`)).data.filter(n => n.storeId === SHOP);
    let list = await feed();
    const alerts = list.filter(n => n.type === 'low_stock').map(n => n.id);
    check('the newest alerts are sent, at most 100', alerts.length <= 100 && alerts.length > 80 && alerts.every((id, i) => id === `n-${RUN}-${i + 1}`), alerts.length);
    check('an unread broadcast is sent however old', list.some(n => n.id === `n-${RUN}-old` && n.priority === 'urgent'));
    await req('PATCH', `/notifications/n-${RUN}-old/read`, {});
    list = await feed();
    check('once read it gives way to newer ones', !list.some(n => n.id === `n-${RUN}-old`));

    const wanted = ['idx_sales_customer_id', 'idx_sale_items_product_id', 'idx_sale_items_sale_id', 'idx_payments_sale_id', 'idx_journal_entry_lines_account_id'];
    const { rows } = await db.query('SELECT indexname FROM pg_indexes WHERE indexname = ANY($1)', [wanted]);
    check('the five lookup indexes exist', rows.length === 5, rows.map(r => r.indexname).join());
};

run()
    .catch(e => { console.error(e); results.push(false); })
    .finally(async () => {
        await cleanup().catch(e => { console.error('cleanup', e.message); results.push(false); });
        await db.end();
        const ok = results.filter(Boolean).length;
        console.log(`\n${ok}/${results.length} passed`);
        process.exit(ok === results.length ? 0 : 1);
    });

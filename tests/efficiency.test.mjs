/**
 * The shortcuts that keep the server light must never change an answer.
 *
 *  - sales.cart_value always equals the sale's lines, however they are written.
 *  - Home's figures are kept between requests, and are right again at once
 *    after any change, including one made straight in the database.
 *  - The ledger, read once, still finds what does not balance.
 *  - A posting moves each account by exactly what its lines say, also when
 *    many land together.
 *  - PINs are checked without stopping the server for everybody else.
 *  - A module switched off stops working on the very next request.
 *
 *   npm run test:efficiency
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';
const RUN = `eff-${Date.now()}`;
const SHOP = `store-${RUN}`, OWNER = `owner-${RUN}`, STAFF = `staff-${RUN}`, SECOND = `second-${RUN}`;
const db = new pg.Client({ connectionString: DATABASE_URL });
const results = [];
const check = (name, ok, detail = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${!ok && detail !== '' ? ` | ${detail}` : ''}`); };
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];

let H = {};
const req = async (method, path, body, headers = H) => {
    const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
};
const signIn = async (id) => ({ Authorization: `Bearer ${(await req('POST', '/auth/login', { email: `${id}@test.local`, password: 'eff-pass-1' }, {})).data.token}` });

const cleanup = async () => {
    await db.query('UPDATE users SET current_store_id = NULL WHERE id = ANY($1)', [[OWNER, STAFF, SECOND]]);
    for (const t of ['journal_entry_lines', 'journal_entries', 'accounts', 'payments', 'sale_items', 'sales', 'expenses', 'rooms', 'products', 'customers', 'notifications', 'audit_logs', 'store_settings'])
        await db.query(`DELETE FROM ${t} WHERE store_id = $1`, [SHOP]);
    await db.query('DELETE FROM stores WHERE id = $1', [SHOP]);
    await db.query('DELETE FROM users WHERE id = ANY($1)', [[OWNER, STAFF, SECOND]]);
};

let n = 0;
const sell = (lines, extra = {}) => {
    const subtotal = lines.reduce((s, [, price, qty]) => s + price * qty, 0);
    const total = subtotal - (extra.discount || 0);
    return req('POST', '/sales', {
        transactionId: `${RUN}-s${++n}`, subtotal, discount: 0, tax: 0, total, amountPaid: total, paymentStatus: 'paid',
        cart: lines.map(([id, price, quantity]) => ({ productId: `${SHOP}-${id}`, name: id, price, quantity })),
        payments: [{ amount: total, method: 'Cash' }], ...extra,
    });
};
const cartValue = async (id) => { const r = await one('SELECT cart_value FROM sales WHERE transaction_id = $1', [id]); return r.cart_value === null ? null : Number(r.cart_value); };
const home = async () => {
    const r = await req('GET', '/metrics?scope=home&period=today&attention=1');
    if (r.status !== 200) throw new Error(`metrics ${r.status}: ${JSON.stringify(r.data)}`);
    return r.data;
};
/** Everything but the clock. */
const figures = (m) => JSON.stringify(m, (k, v) => (['end', 'prevEnd', 'start', 'prevStart'].includes(k) ? undefined : v));

const run = async () => {
    await db.connect();
    await db.query(`INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at) VALUES ($1, $1, 'active', 'active', 'plan_enterprise', NOW() + INTERVAL '30 days')`, [SHOP]);
    await db.query(`INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit) VALUES ($1, $1, 0, '{"symbol":"K","code":"ZMW","position":"before"}', 5, FALSE)`, [SHOP]);
    await db.query(`INSERT INTO products (id, store_id, name, description, sku, price, cost_price, stock, status) VALUES
        ($1 || '-a', $1, 'Apple juice', '', 'A', 10, 5, 500, 'active'), ($1 || '-b', $1, 'Brown bread', '', 'B', 20, 5, 500, 'active'),
        ($1 || '-c', $1, 'Candles', '', 'C', 9, 7, 30, 'active')`, [SHOP]);
    const hash = await bcrypt.hash('eff-pass-1', 4);
    for (const [id, role] of [[OWNER, 'admin'], [STAFF, 'staff'], [SECOND, 'staff']]) {
        await db.query(`INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified, created_at) VALUES ($1, $1, $2, $3, $4, $5, TRUE, '2020-01-01')`,
            [id, `${id}@test.local`, hash, role, SHOP]);
    }
    await db.query('UPDATE stores SET owner_id = $1 WHERE id = $2', [OWNER, SHOP]);
    H = await signIn(OWNER);

    console.log('\nThe basket total');
    const first = await sell([['a', 10, 3], ['b', 20, 1]], { discount: 5 });
    check('a sale is recorded', first.status === 201, JSON.stringify(first.data));
    const S1 = `${RUN}-s1`;
    check('it keeps what its lines add up to, before the discount', await cartValue(S1) === 50, await cartValue(S1));
    await db.query(`UPDATE sale_items SET quantity = 5 WHERE sale_id = $1 AND product_id = $2`, [S1, `${SHOP}-a`]);
    check('a line changed by hand is followed', await cartValue(S1) === 70);
    await db.query(`UPDATE sale_items SET returned_quantity = 1 WHERE sale_id = $1 AND product_id = $2`, [S1, `${SHOP}-a`]);
    check('a return leaves it alone', await cartValue(S1) === 70);
    await db.query(`DELETE FROM sale_items WHERE sale_id = $1 AND product_id = $2`, [S1, `${SHOP}-b`]);
    check('a line removed is followed', await cartValue(S1) === 50);
    await db.query(`UPDATE sale_items SET quantity = 3, returned_quantity = 0 WHERE sale_id = $1`, [S1]);
    await db.query(`INSERT INTO sale_items (sale_id, store_id, product_id, quantity, price_at_sale, cost_at_sale) VALUES ($1, $2, $3, 1, 20, 5)`, [S1, SHOP, `${SHOP}-b`]);
    check('a line added is followed', await cartValue(S1) === 50);
    const day = new Date().toISOString().slice(0, 10);
    const before = new Date(Date.now() - 86400_000).toISOString().slice(0, 10), after = new Date(Date.now() + 86400_000).toISOString().slice(0, 10);
    const sold = (await req('GET', `/reports/product-sales?startDate=${before}&endDate=${after}`)).data;
    const revenue = Object.fromEntries((sold.items || []).map(i => [i.name, i.revenue ?? i.grossRevenue]));
    check('the discount is shared over the lines (27 and 18 of 45)', Math.abs(revenue['Apple juice'] - 27) < 0.005 && Math.abs(revenue['Brown bread'] - 18) < 0.005, JSON.stringify(sold.items));

    console.log('\nHome keeps its answer only while it is right');
    const m1 = await home();
    check('asking twice gives the same figures', figures(await home()) === figures(m1));
    const s2 = await sell([['b', 20, 2]]);
    const m2 = await home();
    check('a sale shows on the next request', s2.status === 201 && figures(m2) !== figures(m1));
    check('and by exactly its amount', JSON.stringify(m2).includes('85') && !JSON.stringify(m1).includes('"value":85'), figures(m2).slice(0, 300));
    await db.query(`UPDATE products SET stock = 0 WHERE id = $1`, [`${SHOP}-c`]);
    const m3 = await home();
    check('stock changed straight in the database shows', figures(m3) !== figures(m2));
    await db.query(`UPDATE products SET stock = 30 WHERE id = $1`, [`${SHOP}-c`]);
    const m4 = await home();
    check('and changed back shows too', figures(m4) !== figures(m3));
    await db.query(`UPDATE store_settings SET low_stock_threshold = 40 WHERE store_id = $1`, [SHOP]);
    check('a setting the figures use shows', figures(await home()) !== figures(m4));
    await db.query(`UPDATE store_settings SET low_stock_threshold = 5 WHERE store_id = $1`, [SHOP]);
    const together = await Promise.all([1, 2, 3, 4, 5].map(home));
    check('five screens asking together get one answer', new Set(together.map(figures)).size === 1);
    const staff = await signIn(STAFF);
    const own = (await req('GET', '/metrics?scope=home&period=today&attention=1', null, staff)).data;
    const secret = (m) => (m.withheld || []).filter(w => w.reason !== 'error').length;
    check('a cashier never gets the answer kept for the owner', secret(own) > secret(m4), JSON.stringify(own.withheld));

    const ROLL = ['sales', 'cash_sessions', 'rooms', 'room_bookings', 'open_tabs', 'open_tab_items', 'customer_orders', 'product_batches', 'returns', 'expenses', 'journal_entry_lines'];
    const counted = await db.query(`SELECT c.relname, COUNT(*)::int AS n FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE t.tgfoid = 'note_shop_change'::regproc AND c.relname = ANY($1) GROUP BY 1`, [ROLL]);
    check('every table behind those figures counts adds, changes and removals', counted.rows.length === ROLL.length && counted.rows.every(r => r.n === 3), JSON.stringify(counted.rows));

    console.log('\nPostings');
    const many = await Promise.all(Array.from({ length: 12 }, (_, i) => sell(i % 2 ? [['a', 10, 1], ['b', 20, 1]] : [['b', 20, 1], ['a', 10, 1]])));
    check('twelve sales at once all go through', many.every(r => r.status === 201), many.map(r => r.status).join());
    const off = await db.query(
        `SELECT a.number, a.balance, SUM(CASE WHEN (l.type = 'debit') = a.is_debit_normal THEN l.amount ELSE -l.amount END) AS should
           FROM accounts a JOIN journal_entry_lines l ON l.account_id = a.id AND l.store_id = a.store_id
          WHERE a.store_id = $1 GROUP BY a.id HAVING a.balance <> SUM(CASE WHEN (l.type = 'debit') = a.is_debit_normal THEN l.amount ELSE -l.amount END)`, [SHOP]);
    check('every account holds exactly what its lines add up to', off.rowCount === 0, JSON.stringify(off.rows));
    const wonky = await db.query(`SELECT journal_entry_id FROM journal_entry_lines WHERE store_id = $1 GROUP BY 1 HAVING SUM(CASE WHEN type = 'debit' THEN amount ELSE -amount END) <> 0`, [SHOP]);
    check('every entry balances', wonky.rowCount === 0);

    console.log('\nThe books check and the journal');
    const health = async () => (await req('GET', '/accounting/health')).data;
    const h1 = await health();
    const flat = JSON.stringify(h1);
    check('stock with no entry behind it is named', flat.includes('Candles'), flat.slice(0, 400));
    const bad = await one(`SELECT id, amount FROM journal_entry_lines WHERE store_id = $1 AND type = 'debit' ORDER BY id LIMIT 1`, [SHOP]);
    await db.query('UPDATE journal_entry_lines SET amount = amount + 1 WHERE id = $1', [bad.id]);
    check('an entry knocked out of balance is noticed at once', JSON.stringify(await health()) !== flat);
    await db.query('UPDATE journal_entry_lines SET amount = $2 WHERE id = $1', [bad.id, bad.amount]);
    check('and the check settles again once it is put right', JSON.stringify(await health()) === flat);
    const acc = await one(`SELECT id, name FROM accounts WHERE store_id = $1 AND sub_type = 'inventory' LIMIT 1`, [SHOP]);
    await db.query(`INSERT INTO journal_entries (id, date, description, source_type, store_id) VALUES ($1, NOW() - INTERVAL '3 days', 'Inventory adjustment for candles. Reason: count.', 'manual', $2)`, [`je-${RUN}`, SHOP]);
    check('an older entry that only names the product counts as its entry', !JSON.stringify(await health()).includes('Candles'));
    const journal = (await req('GET', '/accounting/journal-entries')).data;
    const dates = journal.map(e => Date.parse(e.date));
    check('the journal is newest first', dates.every((d, i) => !i || d <= dates[i - 1]) && journal.length === 15, journal.length);
    check('with every line of every entry, and none for an empty one', journal.at(-1).lines.length === 0 && journal.slice(0, -1).every(e => e.lines.length >= 4 && e.lines.every(l => l.account_id ?? l.accountId)));
    void acc; void day;

    console.log('\nPINs');
    const setPin = (h, pin) => req('PUT', '/auth/till-pin', { pin, currentPassword: 'eff-pass-1', password: 'eff-pass-1' }, h);
    const pinA = await setPin(staff, '4826');
    check('a PIN can be set', pinA.status < 300, JSON.stringify(pinA));
    const taken = await setPin(await signIn(SECOND), '4826');
    check('a PIN somebody else uses is refused', taken.status === 409, JSON.stringify(taken));
    // Twenty staff at full strength is about three seconds of hashing.
    const strong = await bcrypt.hash('9173', 10);
    for (let i = 0; i < 20; i++) await db.query(`INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified, till_pin_hash) VALUES ($1, 'x', $2, $3, 'staff', $4, TRUE, $5)`, [`${STAFF}-x${i}`, `${STAFF}-x${i}@test.local`, hash, SHOP, strong]);
    try {
        let done = false;
        const started = performance.now();
        const wrong = req('POST', '/auth/till-switch', { pin: '5555' }).then(r => { done = true; return { ...r, ms: performance.now() - started }; });
        let slowest = 0, asked = 0;
        while (!done) { const t = performance.now(); await fetch(`${API}/health`); slowest = Math.max(slowest, performance.now() - t); asked++;
            // Not flat out: every suite shares the API's 1500 requests in five minutes.
            await new Promise(r => setTimeout(r, 50)); }
        const w = await wrong;
        check('a wrong PIN is refused', w.status === 401 || w.status === 403, JSON.stringify(w));
        check('and others are served while it is checked', asked > 3 && slowest < w.ms / 2, `${asked} answers, slowest ${slowest.toFixed(0)} of ${w.ms.toFixed(0)} ms`);
    } finally { await db.query('DELETE FROM users WHERE id LIKE $1', [`${STAFF}-x%`]); }
    const right = await req('POST', '/auth/till-switch', { pin: '4826' });
    check('the right PIN finds its person', right.status === 200 && JSON.stringify(right.data).includes(STAFF), JSON.stringify(right).slice(0, 200));

    const flood = await Promise.all(Array.from({ length: 15 }, (_, i) => req('POST', '/auth/till-switch', { pin: String(6200 + i * 7) })));
    const looked = flood.filter(r => r.status === 401).length;
    check('guesses sent all at once are still stopped at five', looked <= 5 && flood.some(r => r.status === 429), `${looked} checked`);

    console.log('\nThe plan is read fresh on every request');
    H = await signIn(OWNER);
    check('the books open on this plan', (await req('GET', '/accounting/health')).status === 200);
    await db.query(`UPDATE stores SET subscription_plan = 'plan_basic' WHERE id = $1`, [SHOP]);
    const shut = (await req('GET', '/accounting/health')).status;
    check('and shut on the very next request on a smaller one', shut === 402 || shut === 403, shut);
};

try { await run(); } catch (e) { check('the run finished', false, e.stack); }
finally { await cleanup().catch(e => console.error('cleanup:', e.message)); await db.end(); }
const failed = results.filter(r => !r).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);

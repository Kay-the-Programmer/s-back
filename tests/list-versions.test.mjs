/**
 * GET /sync/versions and the 304 answers: a device downloads a list again only
 * when it changed, and ALWAYS when it changed.
 *
 * The second half is the one that matters. A version that fails to move leaves
 * a till selling at yesterday's price, so each way a shop's rows can change is
 * pinned here: the API, a sale, raw SQL, a move between shops, a delete, a
 * transaction that commits after a later one, and the folding of the counters.
 *
 *   API_URL=http://localhost:5000/api \
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   node tests/list-versions.test.mjs
 */
import http from 'http';
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';
process.env.DATABASE_URL = DATABASE_URL;
const RUN = `lv-${Date.now()}`;
const [STORE, OTHER] = [`store-${RUN}`, `store2-${RUN}`];
const [OWNER, CASHIER, OUTSIDER] = [`owner-${RUN}`, `cash-${RUN}`, `out-${RUN}`];
const [P1, P2] = [`p1-${RUN}`, `p2-${RUN}`];
const PASSWORD = 'versions-password-1';

const results = [];
const check = (name, ok, detail = '') => {
    results.push(ok);
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}`);
};
const db = new pg.Client({ connectionString: DATABASE_URL });
const db2 = new pg.Client({ connectionString: DATABASE_URL });

// Not fetch: given an If-None-Match it adds `Cache-Control: no-cache`, which asks
// for a full answer. A browser checking its own copy does not.
const call = (method, path, token, body, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request(API + path, {
        method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    }, (res) => {
        let text = '';
        res.on('data', c => { text += c; });
        res.on('end', () => {
            let data; try { data = JSON.parse(text); } catch { data = text; }
            resolve({ status: res.statusCode, data, etag: res.headers.etag });
        });
    });
    r.on('error', reject);
    r.end(body ? JSON.stringify(body) : undefined);
});
const login = async (id) => (await call('POST', '/auth/login', null, { email: `${id}@test.local`, password: PASSWORD })).data.token;
const versions = async (token) => (await call('GET', '/sync/versions', token)).data.versions;
const moved = (a, b) => Object.keys(b).filter(k => a[k] !== b[k]).sort();
const same = (got, want) => JSON.stringify(got) === JSON.stringify([...want].sort());

const cleanup = async () => {
    for (const t of ['journal_entry_lines', 'journal_entries', 'payments', 'sale_items', 'sales', 'stock_adjustments', 'cash_sessions',
        'audit_logs', 'notifications', 'products', 'customers', 'accounts', 'store_settings']) {
        await db.query(`DELETE FROM ${t} WHERE store_id = ANY($1)`, [[STORE, OTHER]]).catch(() => {});
    }
    await db.query('DELETE FROM users WHERE id = ANY($1)', [[OWNER, CASHIER, OUTSIDER]]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = ANY($1)', [[STORE, OTHER]]).catch(() => {});
};

const run = async () => {
    await db.connect(); await db2.connect();
    const ends = new Date(Date.now() + 30 * 86400000).toISOString();
    for (const [s, owner] of [[STORE, OWNER], [OTHER, OUTSIDER]]) {
        await db.query(`INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at, owner_id)
                        VALUES ($1, $1, 'active', 'active', 'plan_enterprise', $2, $3)`, [s, ends, owner]);
        await db.query(`INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit)
                        VALUES ($1, 'Shop', 0, '{"symbol":"K","code":"ZMW","position":"before"}', 5, FALSE)`, [s]);
    }
    const hash = await bcrypt.hash(PASSWORD, 4);
    for (const [id, role, s] of [[OWNER, 'admin', STORE], [CASHIER, 'staff', STORE], [OUTSIDER, 'admin', OTHER]]) {
        await db.query(`INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
                        VALUES ($1, $1, $2, $3, $4, $5, TRUE)`, [id, `${id}@test.local`, hash, role, s]);
    }
    for (const p of [P1, P2]) {
        await db.query(`INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id)
                        VALUES ($1, $1, $1, 10, 6, 100, 'active', $2)`, [p, STORE]);
    }
    const [owner, cashier, outsider] = [await login(OWNER), await login(CASHIER), await login(OUTSIDER)];
    await call('GET', '/accounting/accounts', owner); // creates the standard accounts once

    // --- quiet shop ---
    let v = await versions(owner);
    check('all 16 lists have a version', Object.keys(v).length === 16, String(Object.keys(v).length));
    check('nothing moves in a quiet shop', same(moved(v, await versions(owner)), []));
    for (const path of ['/products', '/sales', '/accounting/accounts', '/accounting/journal-entries', '/settings', '/users', '/expenses']) {
        const first = await call('GET', path, owner);
        const again = await call('GET', path, owner, null, { 'If-None-Match': first.etag });
        check(`${path}: 200, then 304 with no body`, first.status === 200 && again.status === 304 && !again.data, `${first.status}/${again.status}`);
    }
    check('versions need a sign-in', (await call('GET', '/sync/versions')).status === 401);

    // --- who holds the copy ---
    const mine = await call('GET', '/products', owner);
    check('one person’s tag is no use to another', (await call('GET', '/products', cashier, null, { 'If-None-Match': mine.etag })).status === 200);
    check('nor in another shop', (await call('GET', '/products', outsider, null, { 'If-None-Match': mine.etag })).status === 200);
    const refused = await call('GET', '/accounting/accounts', cashier);
    check('a refusal stays a refusal, untagged', refused.status === 403 && !refused.data?.length, String(refused.status));

    // --- each way rows change ---
    const step = async (name, act, want) => {
        const before = await versions(owner);
        await act();
        const got = moved(before, await versions(owner));
        check(name, want.every(w => got.includes(w)), got.join(',') || 'nothing moved');
        return got;
    };
    const elsewhere = await versions(outsider);
    let got = await step('raw SQL price change', () => db.query('UPDATE products SET price = 11 WHERE id = $1', [P1]), ['products', 'sales']);
    check('…and only the lists that show products', same(got, ['products', 'sales']));
    const after = await call('GET', '/products', owner, null, { 'If-None-Match': mine.etag });
    check('the old tag now gets the new price', after.status === 200 && Number(after.data.find(p => p.id === P1).price) === 11);
    got = await step('an update that matches no rows', () => db.query(`UPDATE products SET price = 1 WHERE id = 'nope'`), []);
    check('…moves nothing', same(got, []));

    const sell = (token, id) => call('POST', '/sales', token, {
        transactionId: `SALE-${RUN}-${id}`, cart: [{ productId: P1, name: P1, price: 11, quantity: 1 }, { productId: P2, name: P2, price: 10, quantity: 2 }],
        total: 31, subtotal: 31, tax: 0, discount: 0, paymentStatus: 'paid', amountPaid: 31, payments: [{ amount: 31, method: 'Cash', date: new Date().toISOString() }],
    });
    let sold;
    got = await step('a sale at the till', async () => { sold = await sell(owner, 'a'); }, ['products', 'sales', 'journalEntries', 'accounts']);
    check('…was recorded, and leaves the rest alone', sold.status === 201 && ['settings', 'categories', 'suppliers', 'users', 'expenses', 'purchaseOrders'].every(k => !got.includes(k)), `${sold.status} ${got.join(',')}`);
    await step('settings saved', () => db.query(`UPDATE store_settings SET receipt_message = 'hi' WHERE store_id = $1`, [STORE]), ['settings']);
    await step('plan changed by the superadmin', () => db.query(`UPDATE stores SET subscription_plan = 'plan_basic' WHERE id = $1`, [STORE]), ['settings']);
    await db.query(`UPDATE stores SET subscription_plan = 'plan_enterprise' WHERE id = $1`, [STORE]);
    await step('a customer added', () => db.query(`INSERT INTO customers (id, name, store_id) VALUES ($1, 'Mary', $2)`, [`c-${RUN}`, STORE]), ['customers', 'sales']);
    await step('a customer deleted', () => db.query('DELETE FROM customers WHERE id = $1', [`c-${RUN}`]), ['customers']);
    check('none of it touched the other shop', same(moved(elsewhere, await versions(outsider)), []));

    // --- somebody moving between shops shows in both ---
    const [here, there] = [await versions(owner), await versions(outsider)];
    await db.query('UPDATE users SET current_store_id = $1 WHERE id = $2', [OTHER, CASHIER]);
    check('a move between shops shows in both', moved(here, await versions(owner)).includes('users') && moved(there, await versions(outsider)).includes('users'));

    // --- transactions ---
    v = await versions(owner);
    await db.query('BEGIN'); await db.query('UPDATE products SET stock = 1 WHERE id = $1', [P1]);
    check('nothing shows before commit', same(moved(v, await versions(owner)), []));
    await db.query('ROLLBACK');
    check('nor after a rollback', same(moved(v, await versions(owner)), []));
    await db.query('BEGIN'); await db.query('SAVEPOINT s'); await db.query('UPDATE products SET stock = 1 WHERE id = $1', [P1]);
    await db.query('ROLLBACK TO s'); await db.query('UPDATE products SET stock = 90 WHERE id = $1', [P1]); await db.query('COMMIT');
    check('a change made after a savepoint rollback counts', moved(v, await versions(owner)).includes('products'));

    // A starts first, B commits first. Neither may hide the other, or wait for it.
    await db.query('BEGIN'); await db.query('UPDATE products SET stock = 80 WHERE id = $1', [P1]);
    const t0 = Date.now();
    await db2.query('UPDATE products SET stock = 80 WHERE id = $1', [P2]);
    check('two tills do not wait for each other', Date.now() - t0 < 1000, `${Date.now() - t0} ms`);
    v = await versions(owner);
    await db.query('COMMIT');
    check('a change that commits late is still seen', moved(v, await versions(owner)).includes('products'));

    const many = await Promise.all(Array.from({ length: 12 }, (_, i) => sell(owner, `m${i}`)));
    check('12 sales at once all go through', many.every(r => r.status === 201), many.map(r => r.status).join(','));

    // --- folding the counters ---
    const { compactShopChanges } = (await import('../dist/services/list-versions.service.js'));
    v = await versions(owner);
    const rows = async () => (await db.query('SELECT COUNT(*)::int AS n FROM shop_changes WHERE shop_id = $1', [STORE])).rows[0].n;
    const before = await rows();
    await Promise.all([compactShopChanges(), compactShopChanges(), db2.query('UPDATE categories SET name = name WHERE store_id = $1', [STORE])]);
    check('folding shrinks the counters', (await rows()) < before, `${before} -> ${await rows()}`);
    check('…and moves no version', same(moved(v, await versions(owner)), []));
    await db.query('UPDATE products SET stock = 70 WHERE id = $1', [P1]);
    check('…and the next change still shows', moved(v, await versions(owner)).includes('products'));
};

try { await run(); } catch (e) { console.error(e); results.push(false); }
finally {
    await cleanup();
    await db.query('DELETE FROM shop_changes WHERE shop_id = ANY($1)', [[STORE, OTHER]]).catch(() => {});
    await db.end(); await db2.end();
}
console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(results.every(Boolean) ? 0 : 1);

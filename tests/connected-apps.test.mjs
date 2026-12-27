/**
 * Connected apps (the Stock Importer), end to end against a running backend.
 *
 * What this pins down:
 *  1. Connecting: PKCE is enforced, a code works once, and only for the address
 *     it was asked from.
 *  2. The two kinds of key do not mix: an app's token opens nothing outside
 *     /api/v1, and SalePilot's own session opens nothing inside it.
 *  3. The refresh cookie: hidden from scripts, changes on use, and an old copy
 *     turning up ends the connection.
 *  4. Signing out everywhere, disconnecting or losing the role cuts the app off.
 *  5. A shop that is not yours cannot be read or written.
 *  6. Importing: rows stand alone, a repeat writes nothing, updates touch only
 *     the named fields, clashes are refused, and the books still agree.
 */
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';
const RUN = `capp-${Date.now()}`;
const PASSWORD = 'connected-apps-1';
const ORIGIN = 'http://localhost:3000';
const REDIRECT = `${ORIGIN}/`;
const [SHOP, SHOP2, OTHER, LAPSED] = ['a', 'b', 'other', 'lapsed'].map(s => `store-${RUN}-${s}`);
const [OWNER, CASHIER, RIVAL] = ['owner', 'cashier', 'rival'].map(s => `user-${RUN}-${s}`);

const db = new pg.Client({ connectionString: DATABASE_URL });
let failed = 0, passed = 0;
const check = (name, ok, detail = '') => {
    ok ? passed++ : failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${ok || !detail ? '' : ` | ${detail}`}`);
};

const call = async (method, path, { body, token, cookie, origin = ORIGIN, headers = {} } = {}) => {
    const r = await fetch(API + path, {
        method,
        headers: {
            'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}),
            ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers,
        },
        body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data, headers: r.headers, setCookie: r.headers.getSetCookie() };
};

const seed = async () => {
    const hash = bcrypt.hashSync(PASSWORD, 8);
    for (const [id, owner, status, ends] of [
        [SHOP, OWNER, 'active', null], [SHOP2, OWNER, 'active', null], [OTHER, RIVAL, 'active', null],
        [LAPSED, OWNER, 'active', new Date(Date.now() - 90 * 86400_000)],
    ]) {
        await db.query(`INSERT INTO stores (id, name, status, subscription_status, subscription_ends_at) VALUES ($1,$1,$2,'active',$3)`, [id, status, ends]);
        await db.query(`INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit) VALUES ($1,$1,0,'{"symbol":"K","code":"ZMW","position":"before"}'::jsonb,5,true)`, [id]);
    }
    for (const [id, role, store] of [[OWNER, 'admin', SHOP], [CASHIER, 'staff', SHOP], [RIVAL, 'admin', OTHER]]) {
        await db.query(`INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified) VALUES ($1,$1,$2,$3,$4,$5,true)`, [id, `${id}@test.local`, hash, role, store]);
    }
    await db.query('UPDATE stores SET owner_id = $1 WHERE id = ANY($2)', [OWNER, [SHOP, SHOP2, LAPSED]]);
    await db.query('UPDATE stores SET owner_id = $1 WHERE id = $2', [RIVAL, OTHER]);
};

const cleanup = async () => {
    const shops = [SHOP, SHOP2, OTHER, LAPSED];
    const { rows } = await db.query(`SELECT table_name t FROM information_schema.columns WHERE column_name='store_id' AND table_schema='public'`);
    for (let pass = 0; pass < 3; pass++) for (const { t } of rows) await db.query(`DELETE FROM "${t}" WHERE store_id = ANY($1)`, [shops]).catch(() => {});
    await db.query('UPDATE stores SET owner_id = NULL WHERE id = ANY($1)', [shops]);
    await db.query('DELETE FROM users WHERE id = ANY($1)', [[OWNER, CASHIER, RIVAL]]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = ANY($1)', [shops]).catch(() => {});
};

const login = async (id) => {
    const r = await call('POST', '/auth/login', { body: { email: `${id}@test.local`, password: PASSWORD } });
    if (!r.data?.token) throw new Error(`login failed: ${r.status} ${JSON.stringify(r.data)}`);
    return r.data.token;
};

const ask = (over = {}) => {
    const verifier = crypto.randomBytes(32).toString('base64url');
    return {
        verifier,
        params: {
            response_type: 'code', client_id: 'stock-importer', redirect_uri: REDIRECT, state: crypto.randomBytes(16).toString('hex'),
            scope: 'stores:read products:read products:write', code_challenge_method: 'S256',
            code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), ...over,
        },
    };
};
const approve = async (session, over) => {
    const a = ask(over);
    const r = await call('POST', '/connect/approve', { token: session, body: a.params });
    const code = r.data?.redirectTo ? new URL(r.data.redirectTo).searchParams.get('code') : null;
    return { ...a, r, code };
};
const redeem = (a, over = {}) => call('POST', '/v1/oauth/token', {
    body: { grant_type: 'authorization_code', client_id: 'stock-importer', redirect_uri: REDIRECT, code: a.code, code_verifier: a.verifier, ...over },
});
const cookieOf = (r) => r.setCookie.find(c => c.startsWith('sp_connect='))?.split(';')[0];
const refresh = (cookie, origin = ORIGIN) => call('POST', '/v1/oauth/token', { cookie, origin, body: { grant_type: 'refresh_token', client_id: 'stock-importer' } });
const connect = async (session) => {
    const r = await redeem(await approve(session));
    return { token: r.data.access_token, cookie: cookieOf(r), r };
};
const send = (token, store, importId, rows) => call('POST', `/v1/stores/${store}/products/bulk-import`, { token, body: { importId, rows } });
const product = async (id) => (await db.query('SELECT * FROM products WHERE id = $1', [id])).rows[0];
const count = async (store) => (await db.query('SELECT COUNT(*)::int n FROM products WHERE store_id = $1', [store])).rows[0].n;
/** Stock value on the shelf against the Inventory account. */
const booksGap = async (store) => {
    const shelf = Number((await db.query('SELECT COALESCE(SUM(stock * COALESCE(cost_price,0)),0) v FROM products WHERE store_id = $1', [store])).rows[0].v);
    const ledger = Number((await db.query(
        `SELECT COALESCE(SUM(CASE WHEN l.type = 'debit' THEN l.amount ELSE -l.amount END),0) v FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
          WHERE l.store_id = $1 AND a.sub_type = 'inventory'`, [store])).rows[0].v);
    return Math.round((shelf - ledger) * 100) / 100;
};

const run = async () => {
    await db.connect();
    await seed();
    const [owner, cashier, rival] = [await login(OWNER), await login(CASHIER), await login(RIVAL)];

    // 1. Connecting
    const q = (p) => `/connect/request?${new URLSearchParams(p)}`;
    const shown = await call('GET', q(ask().params), { token: owner });
    check('the consent page can show app, account and shops', shown.status === 200 && shown.data.allowed && shown.data.stores.length === 3 && shown.data.permissions.length === 3, JSON.stringify(shown.data));
    check('it needs a SalePilot session', (await call('GET', q(ask().params))).status === 401);
    for (const [what, over] of [
        ['an unknown app', { client_id: 'nope' }], ['another site', { redirect_uri: 'https://evil.example/' }],
        ['a longer address on a trusted origin', { redirect_uri: `${ORIGIN}/elsewhere` }], ['plain PKCE', { code_challenge_method: 'plain' }],
        ['no challenge', { code_challenge: '' }], ['an unknown scope', { scope: 'products:read platform:manage' }], ['no state', { state: '' }],
    ]) check(`refuses ${what}`, (await approve(owner, over)).r.status === 400);
    check('a cashier cannot connect', (await approve(cashier)).r.status === 403);

    const a1 = await approve(owner);
    check('a wrong verifier is refused', (await redeem(a1, { code_verifier: 'x'.repeat(43) })).status === 400);
    const g1 = await redeem(a1);
    check('the right verifier gets a token', g1.status === 200 && !!g1.data.access_token && g1.data.expires_in === 900, JSON.stringify(g1.data));
    check('the refresh token is not in the reply', !('refresh_token' in g1.data));
    const setCookie = g1.setCookie.find(c => c.startsWith('sp_connect=')) || '';
    check('it is an httpOnly, strict, narrow cookie', /HttpOnly/i.test(setCookie) && /SameSite=Strict/i.test(setCookie) && /Path=\/api\/v1\/oauth/i.test(setCookie), setCookie);
    check('a code works once', (await redeem(a1)).status === 400);
    check('...and using it twice ends what it opened', (await call('GET', '/v1/account', { token: g1.data.access_token })).status === 401);
    const late = await approve(owner);
    await db.query(`UPDATE integration_codes SET expires_at = NOW() - INTERVAL '1 second' WHERE used_at IS NULL AND user_id = $1`, [OWNER]);
    check('a code runs out', (await redeem(late)).status === 400);

    // 2. Two kinds of key
    const c1 = await connect(owner);
    check('the app sees the account', (await call('GET', '/v1/account', { token: c1.token })).data?.id === OWNER);
    for (const path of ['/products', '/auth/me', '/sales', '/users']) {
        check(`the app's token opens nothing at ${path}`, (await call('GET', path, { token: c1.token })).status === 401);
    }
    check('it cannot approve another app', (await approve(c1.token)).r.status === 401);
    check("SalePilot's session opens nothing in /v1", (await call('GET', '/v1/stores', { token: owner })).status === 401);
    const readOnly = await redeem(await approve(owner, { scope: 'stores:read products:read' }));
    check('scopes hold', (await send(readOnly.data.access_token, SHOP, `imp-${RUN}-ro`, [{ rowId: 'row-00001', action: 'create', fields: { name: 'X' } }])).status === 403);

    const pre = await call('OPTIONS', '/v1/stores', { headers: { 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' } });
    check('CORS: a trusted page may call', pre.headers.get('access-control-allow-origin') === ORIGIN);
    const evil = await call('OPTIONS', '/v1/stores', { origin: 'https://evil.example', headers: { 'Access-Control-Request-Method': 'GET' } });
    check('CORS: another site may not', !evil.headers.get('access-control-allow-origin'));

    // 3. Refresh
    check('refresh from another site is refused', (await refresh(c1.cookie, 'https://evil.example')).status === 403);
    check('refresh with no Origin is refused', (await refresh(c1.cookie, null)).status === 403);
    const r1 = await refresh(c1.cookie);
    check('refresh gives a new token and a new cookie', r1.status === 200 && r1.data.access_token !== c1.token && cookieOf(r1) !== c1.cookie);
    check('it works beside a SalePilot session cookie, with no CSRF header', (await refresh(`${cookieOf(r1)}; sp_session=${owner}; sp_csrf=abc`)).status === 200);
    const c2 = await connect(owner);
    const r2 = await refresh(c2.cookie);
    check('a second tab a moment later is fine', (await refresh(c2.cookie)).status === 200);
    await db.query(`UPDATE integration_connections SET refreshed_at = NOW() - INTERVAL '5 minutes' WHERE user_id = $1`, [OWNER]);
    check('an old refresh token later is refused', (await refresh(c2.cookie)).status === 400);
    check('...and ends the connection', (await call('GET', '/v1/account', { token: r2.data.access_token })).status === 401 && (await refresh(cookieOf(r2))).status === 400);

    // 5. Whose shop
    const app = (await connect(owner)).token;
    const stores = (await call('GET', '/v1/stores', { token: app })).data.stores;
    check('lists only your shops', stores.length === 3 && !stores.some(s => s.id === OTHER), JSON.stringify(stores));
    check('says which one is not available', stores.find(s => s.id === LAPSED)?.available === false && stores.find(s => s.id === SHOP)?.available === true);
    const row = (n, fields, more = {}) => ({ rowId: `row-${String(n).padStart(5, '0')}`, action: 'create', fields, ...more });
    check("another owner's shop cannot be read", (await call('GET', `/v1/stores/${OTHER}/products`, { token: app })).status === 404);
    check("...or written", (await send(app, OTHER, `imp-${RUN}-x`, [row(1, { name: 'Intruder' })])).status === 404 && await count(OTHER) === 0);
    check('an unpaid shop is refused', (await send(app, LAPSED, `imp-${RUN}-l`, [row(1, { name: 'X' })])).status === 402);

    // 6. Importing
    const I1 = `imp-${RUN}-1`;
    const first = [
        row(1, { name: 'Rice 5kg', sku: 'R5', barcode: '6009880000013', category: 'Groceries', costPrice: 90, price: 120.5, quantity: 10 }),
        row(2, { name: 'Oil 2L', category: 'groceries', costPrice: 50, quantity: 4, expiryDate: '2027-03-31' }),
        row(3, { name: '  ' }),
        row(4, { name: 'Bad price', price: '12x' }),
        row(5, { name: 'Negative', quantity: -4 }),
        row(6, { name: 'Same code', barcode: '6009880000013' }),
        row(7, { name: 'rice 5KG' }),
        row(8, { name: 'Bad date', expiryDate: '2027-02-30' }),
        row(9, { name: 'Huge', price: 1e12 }),
    ];
    const s1 = await send(app, SHOP, I1, first);
    const by = (r) => Object.fromEntries(r.data.results.map(x => [x.rowId.slice(-1), x]));
    const o1 = by(s1);
    check('good rows are saved and bad ones reported', s1.status === 200 && s1.data.created === 2 && s1.data.failed === 7, JSON.stringify(s1.data));
    check('each refusal says why', o1[3].code === 'NAME_REQUIRED' && o1[4].code === 'INVALID_VALUE' && o1[5].code === 'INVALID_VALUE' && o1[6].code === 'DUPLICATE_BARCODE' && o1[7].code === 'DUPLICATE_NAME' && o1[8].code === 'INVALID_VALUE' && o1[9].code === 'INVALID_VALUE');
    check('a clash names the product', o1[7].conflict?.productId === o1[1].productId);
    const rice = await product(o1[1].productId), oil = await product(o1[2].productId);
    check('values are saved as sent', Number(rice.price) === 120.5 && Number(rice.cost_price) === 90 && Number(rice.stock) === 10 && rice.store_id === SHOP);
    check('one category for both spellings', rice.category_id && rice.category_id === oil.category_id);
    check('no price given is saved as unpriced', Number(oil.price) === 0);
    check('expiry opens a dated batch', (await db.query('SELECT qty_remaining FROM product_batches WHERE product_id = $1', [oil.id])).rows[0]?.qty_remaining == 4);
    check('the books agree with the shelf', await booksGap(SHOP) === 0, String(await booksGap(SHOP)));

    const again = await send(app, SHOP, I1, first);
    check('the same rows again write nothing', again.data.created === 0 && again.data.replayed === 2 && await count(SHOP) === 2 && by(again)[1].productId === rice.id, JSON.stringify(again.data));
    check('...and the books do not move', await booksGap(SHOP) === 0);
    const I2 = `imp-${RUN}-2`;
    const burst = await Promise.all(Array.from({ length: 5 }, () => send(app, SHOP, I2, [row(1, { name: 'Sugar', quantity: 1, costPrice: 20 })])));
    check('five at once add one product', burst.every(b => b.status === 200) && burst.reduce((n, b) => n + b.data.created, 0) === 1);
    const twoDevices = await Promise.all([1, 2].map(n => send(app, SHOP, `imp-${RUN}-dev${n}`, [row(1, { name: 'Salt', sku: 'SALT' })])));
    check('two devices cannot both add it', twoDevices.reduce((n, b) => n + b.data.created, 0) === 1);
    const seen = await call('GET', `/v1/stores/${SHOP}/imports/${I1}`, { token: app });
    check('what was written can be asked for', seen.data.rows?.length === 2);
    check('...but not through another shop', (await call('GET', `/v1/stores/${SHOP2}/imports/${I1}`, { token: app })).data.rows.length === 0);

    const upd = (n, productId, updateFields, fields) => ({ rowId: `row-1000${n}`, action: 'update', productId, updateFields, fields });
    const s3 = await send(app, SHOP, `imp-${RUN}-3`, [
        upd(1, rice.id, ['price', 'quantity'], { name: 'IGNORED', price: 130, quantity: 7, costPrice: 1 }),
        upd(2, oil.id, [], { price: 5 }),
        upd(3, oil.id, ['price'], { price: '' }),
        upd(4, 'prod-nope', ['price'], { price: 5 }),
        upd(5, oil.id, ['expiryDate'], { expiryDate: '2028-01-01' }),
        upd(6, oil.id, ['barcode'], { barcode: '6009880000013' }),
        upd(7, oil.id, ['store_id'], { store_id: OTHER }),
        { rowId: 'row-10008', action: 'create', allowSameName: true, fields: { name: 'Rice 5kg' } },
    ]);
    const o3 = by(s3), rice2 = await product(rice.id);
    check('an update touches only the named fields', o3[1].status === 'updated' && Number(rice2.price) === 130 && Number(rice2.stock) === 7 && rice2.name === 'Rice 5kg' && Number(rice2.cost_price) === 90);
    check('an update must name fields, and have values', o3[2].code === 'NO_FIELDS' && o3[3].code === 'INVALID_VALUE' && o3[7].code === 'NO_FIELDS');
    check('missing product, dated batches and a taken barcode are refused', o3[4].code === 'PRODUCT_NOT_FOUND' && o3[5].code === 'HAS_BATCHES' && o3[6].code === 'DUPLICATE_BARCODE', JSON.stringify(s3.data.results));
    check('same name is allowed when asked for', o3[8].status === 'created');
    await send(app, SHOP, `imp-${RUN}-4`, [upd(1, rice.id, ['costPrice', 'quantity'], { costPrice: 95, quantity: 12 })]);
    check('recount and new cost reach the books', await booksGap(SHOP) === 0, String(await booksGap(SHOP)));

    const foreign = (await send((await connect(rival)).token, OTHER, `imp-${RUN}-r`, [row(1, { name: 'Theirs' })])).data.results[0].productId;
    check("another shop's product cannot be updated through yours", (await send(app, SHOP, `imp-${RUN}-5`, [upd(1, foreign, ['name'], { name: 'Mine' })])).data.results[0].code === 'PRODUCT_NOT_FOUND' && (await product(foreign)).name === 'Theirs');
    check('batch size and row numbers are checked',
        (await send(app, SHOP, I1, Array.from({ length: 201 }, (_, i) => row(i, { name: `n${i}` })))).status === 400
        && (await send(app, SHOP, I1, [row(1, { name: 'a' }), row(1, { name: 'b' })])).status === 400 && (await send(app, SHOP, 'x', [row(1, { name: 'a' })])).status === 400);

    await db.query(`UPDATE store_settings SET books_locked_until = CURRENT_DATE + 1 WHERE store_id = $1`, [SHOP]);
    const before = await count(SHOP);
    const locked = await send(app, SHOP, `imp-${RUN}-6`, [row(1, { name: 'Locked', quantity: 2, costPrice: 10 })]);
    check('closed books: nothing is half-saved', locked.status === 423 && await count(SHOP) === before, `${locked.status} ${JSON.stringify(locked.data)}`);
    await db.query(`UPDATE store_settings SET books_locked_until = NULL WHERE store_id = $1`, [SHOP]);
    check('...and it goes through once they are open', (await send(app, SHOP, `imp-${RUN}-6`, [row(1, { name: 'Locked', quantity: 2, costPrice: 10 })])).data.created === 1);

    const list = (await call('GET', `/v1/stores/${SHOP}/products`, { token: app })).data;
    check('products can be listed', list.products.length === await count(SHOP) && list.next === null && list.products.find(p => p.id === rice.id)?.category === 'Groceries');
    check('imports are in the audit trail', (await db.query(`SELECT 1 FROM audit_logs WHERE store_id = $1 AND action = 'Products Imported'`, [SHOP])).rowCount > 0);
    check('the active shop never changed', (await db.query('SELECT current_store_id FROM users WHERE id = $1', [OWNER])).rows[0].current_store_id === SHOP);
    check('the second shop is reachable without switching', (await send(app, SHOP2, `imp-${RUN}-7`, [row(1, { name: 'Rice 5kg', sku: 'R5' })])).data.created === 1);

    // 4. Cutting it off
    const c3 = await connect(owner);
    await call('POST', '/v1/oauth/revoke', { cookie: c3.cookie, token: c3.token });
    check('disconnecting ends it', (await call('GET', '/v1/account', { token: c3.token })).status === 401 && (await refresh(c3.cookie)).status === 400);
    const c4 = await connect(owner);
    await db.query(`UPDATE users SET role = 'staff' WHERE id = $1`, [OWNER]);
    check('losing the role stops it', (await call('GET', '/v1/stores', { token: c4.token })).status === 403);
    await db.query(`UPDATE users SET role = 'admin' WHERE id = $1`, [OWNER]);
    await call('POST', '/auth/sign-out-everywhere', { token: owner });
    check('signing out everywhere ends it', (await call('GET', '/v1/account', { token: c4.token })).status === 401 && (await refresh(c4.cookie)).status === 400);
};

run().catch(e => { failed++; console.error('Suite crashed:', e); })
    .finally(async () => {
        await cleanup().catch(e => console.error('cleanup:', e.message));
        await db.end();
        console.log(`\n${passed} passed, ${failed} failed`);
        process.exit(failed ? 1 : 0);
    });

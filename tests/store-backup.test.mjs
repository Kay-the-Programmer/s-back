/**
 * Store backups and restore, end to end against a real database.
 *
 * Google Drive itself is not reachable from a test, so this drives the same
 * snapshot + restore engine through the file download/upload routes, which
 * share every line of it with the Drive path except the transport.
 *
 * Usage:
 *   API_URL=http://localhost:5000/api \
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   node tests/store-backup.test.mjs
 */
import bcrypt from 'bcryptjs';
import { gunzipSync, gzipSync } from 'node:zlib';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';

const RUN = `bktest-${Date.now()}`;
const STORE = `store-a-${RUN}`;
const OTHER = `store-b-${RUN}`;
const OWNER = `owner-a-${RUN}`;
const OWNER_B = `owner-b-${RUN}`;
const STAFF = `staff-a-${RUN}`;
const NAME = `Backup Shop ${RUN}`;
const PASSWORD = 'bktest-password-1';

const results = [];
const check = (name, ok, detail = '') => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}`);
};

const call = async (method, path, { body, headers = {}, raw } = {}) => {
    const r = await fetch(API + path, {
        method,
        headers: raw ? { 'Content-Type': 'application/octet-stream', ...headers } : { 'Content-Type': 'application/json', ...headers },
        body: raw ?? (body ? JSON.stringify(body) : undefined),
    });
    const buf = Buffer.from(await r.arrayBuffer());
    let data;
    try { data = JSON.parse(buf.toString('utf8')); } catch { data = buf; }
    return { status: r.status, data, buf };
};

const db = new pg.Client({ connectionString: DATABASE_URL });

const scopedTables = async () => (await db.query(
    `SELECT table_name FROM information_schema.columns WHERE column_name = 'store_id' AND table_schema = 'public'`,
)).rows.map(r => r.table_name);

const fingerprint = async (storeId, skip = []) => {
    const out = {};
    for (const t of await scopedTables()) {
        if (skip.includes(t)) continue;
        const { rows } = await db.query(`SELECT COUNT(*)::int AS n, md5(COALESCE(string_agg((to_jsonb(t) - 'lenco_secret_key')::text, '|' ORDER BY (to_jsonb(t) - 'lenco_secret_key')::text), '')) AS h FROM "${t}" t WHERE store_id = $1`, [storeId]);
        if (rows[0].n) out[t] = `${rows[0].n}:${rows[0].h}`;
    }
    return out;
};
const diff = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => a[k] !== b[k]);

// Tables a restore deliberately leaves alone, or that the act of restoring writes to.
const NOT_RESTORED = ['audit_logs', 'sms_messages', 'store_backup_runs', 'store_drive_connections', 'notifications',
    'ai_usage_logs', 'module_purchases', 'subscription_payments', 'upsell_events', 'app_usage_daily', 'agent_runs',
    'feedback', 'override_authorizations', 'marketplace_matches', 'marketplace_offers', 'product_reviews',
    'whatsapp_config', 'facebook_config', 'zra_config'];

const cleanup = async () => {
    const tables = await scopedTables();
    for (const s of [STORE, OTHER]) for (const t of tables) await db.query(`DELETE FROM "${t}" WHERE store_id = $1`, [s]).catch(() => {});
    await db.query('DELETE FROM users WHERE id = ANY($1::text[])', [[OWNER, OWNER_B, STAFF]]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = ANY($1::text[])', [[STORE, OTHER]]).catch(() => {});
};

const seed = async (storeId, name, ownerId) => {
    await db.query(`INSERT INTO stores (id, name, status, subscription_status, subscription_plan, owner_id) VALUES ($1, $2, 'active', 'active', 'branches', $3)`, [storeId, name, ownerId]);
    await db.query(
        `INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit, lenco_secret_key)
         VALUES ($1, $2, 16, '{"symbol":"K","code":"ZMW","position":"before"}', 5, true, 'sk_live_original')`, [storeId, name]);
    for (const [i, n] of ['Widget', 'Gadget', 'Doohickey'].entries()) {
        await db.query(`INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id, image_urls)
                        VALUES ($1, $2, $3, $4, 5, 40, 'active', $5, '{}')`, [`p${i}-${storeId}`, n, `SKU${i}-${storeId}`, 10 + i, storeId]);
    }
    await db.query(`INSERT INTO customers (id, name, phone, store_id) VALUES ($1, 'Mary Banda', '0977000001', $2)`, [`c-${storeId}`, storeId]);
};

const sell = (H, storeId) => call('POST', '/sales', {
    headers: H,
    body: {
        cart: [{ productId: `p0-${storeId}`, name: 'Widget', price: 10, quantity: 2 }],
        subtotal: 20, discount: 0, tax: 3.2, total: 23.2, paymentStatus: 'paid', amountPaid: 23.2,
        storeCreditUsed: 0, payments: [{ amount: 23.2, method: 'Cash' }],
    },
});

const login = async (email) => {
    const r = await call('POST', '/auth/login', { body: { email, password: PASSWORD } });
    if (!r.data?.token) throw new Error(`login failed for ${email}: ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
    return { Authorization: `Bearer ${r.data.token}` };
};

// Id sequences are shared by every shop. MAX(id) cannot see rows another till
// has inserted but not committed, so a restore that resets a sequence to
// MAX(id) hands those ids out twice, and somebody else's sale fails.
const sequences = async () => new Map((await db.query(
    `SELECT sequencename AS name, COALESCE(last_value, 0)::bigint AS at FROM pg_sequences WHERE schemaname = 'public'`,
)).rows.map(r => [r.name, Number(r.at)]));

const restoreWhileOthersSell = async ({ payload, file, confirmH, HB }) => {
    const restore = () => call('POST', '/backups/restore/upload', { headers: confirmH, raw: file });
    let n = 0;
    const sellOther = () => call('POST', '/sales', {
        headers: HB,
        body: {
            transactionId: `live-${n++}-${RUN}`,
            cart: [{ productId: `p0-${OTHER}`, name: 'Widget', price: 10, quantity: 1 }],
            subtotal: 10, discount: 0, tax: 1.6, total: 11.6, paymentStatus: 'paid', amountPaid: 11.6,
            storeCreditUsed: 0, payments: [{ amount: 11.6, method: 'Cash' }],
        },
    });
    const bad = rs => rs.filter(x => x.status >= 300).map(x => `${x.status} ${JSON.stringify(x.data).slice(0, 120)}`);
    await db.query('UPDATE products SET stock = 100000 WHERE store_id = $1', [OTHER]);

    // One sale held open across the restore: the same collision every time.
    const cols = (await db.query(
        `SELECT string_agg(quote_ident(column_name), ', ') AS c FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'sale_items' AND column_name <> 'id' AND is_generated = 'NEVER'`)).rows[0].c;
    const till = new pg.Client({ connectionString: DATABASE_URL });
    await till.connect();
    try {
        await till.query('BEGIN');
        const held = await till.query(
            `INSERT INTO sale_items (${cols}) SELECT ${cols} FROM (SELECT * FROM sale_items WHERE store_id = $1 LIMIT 1) s, generate_series(1, 25) RETURNING id`, [OTHER]);
        const before = await sequences();
        const r = await restore();
        const after = await sequences();
        const back = [...before].filter(([name, at]) => (after.get(name) ?? 0) < at).map(([name, at]) => `${name} ${at} -> ${after.get(name)}`);
        check('a restore never moves an id sequence backwards', r.status === 200 && held.rowCount === 25 && !back.length, `status=${r.status} ${back.join(', ')}`);
        await till.query('COMMIT');
    } finally {
        await till.end();
    }
    const next = await sellOther();
    check('another shop sells after a restore ran during its open sale', next.status < 300, bad([next]).join());

    // Tills selling for real while a shop is restored over and over.
    let restoring = true;
    const sales = [];
    // Capped: the API allows 1500 requests per 5 minutes, shared with other suites.
    const tills = Array.from({ length: 5 }, async () => { while (restoring && n < 200) sales.push(await sellOther()); });
    const restores = [];
    for (let i = 0; i < 6; i++) restores.push(await restore());
    restoring = false;
    await Promise.all(tills);
    check('every restore succeeds while another shop sells', !bad(restores).length, bad(restores)[0] || `${restores.length} restores`);
    check('every sale made during the restores is taken', sales.length > 0 && !bad(sales).length, bad(sales).length ? `${bad(sales).length}/${sales.length} failed, e.g. ${bad(sales)[0]}` : `${sales.length} sales`);

    // Restored onto a server whose sequence is behind the file's ids, the
    // sequence must still move forward. Set before the import: db_client would
    // otherwise take the address from .env, which may be a real database.
    process.env.DATABASE_URL = DATABASE_URL;
    const { restoreSnapshot } = await import('../dist/services/backup/snapshot.js');
    const appDb = (await import('../dist/db_client.js')).default;
    const seq = (await db.query(`SELECT pg_get_serial_sequence('public.sale_items', 'id') AS s`)).rows[0].s;
    const at = async () => Number((await db.query(`SELECT last_value FROM ${seq}`)).rows[0].last_value);
    const ahead = structuredClone(payload);
    const top = await at() + 5000;
    ahead.tables.sale_items[0].id = top;
    try {
        await restoreSnapshot(STORE, ahead);
        const now = await at();
        check('a sequence behind the restored ids is moved past them', now >= top, `ids up to ${top}, sequence at ${now}`);
    } finally {
        await (appDb.default ?? appDb)._pool.end();
    }
};

const main = async () => {
    await db.connect();
    await cleanup();
    const hash = bcrypt.hashSync(PASSWORD, 10);
    for (const [id, role, store] of [[OWNER, 'admin', STORE], [OWNER_B, 'admin', OTHER], [STAFF, 'staff', STORE]]) {
        await db.query(`INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified) VALUES ($1, $1, $2, $3, $4, $5, true)`,
            [id, `${id}@test.local`, hash, role, store]);
    }
    await seed(STORE, NAME, OWNER);
    await seed(OTHER, `Other ${RUN}`, OWNER_B);

    const H = await login(`${OWNER}@test.local`);
    const HB = await login(`${OWNER_B}@test.local`);
    const HS = await login(`${STAFF}@test.local`);

    const s1 = await sell(H, STORE);
    check('a real sale goes through first (journals, payments, sale items)', s1.status < 300, `status=${s1.status}`);
    await sell(HB, OTHER);

    // ---- status + gating ----
    const st = await call('GET', '/backups', { headers: H });
    check('owner sees backup status', st.status === 200 && st.data.connected === false, `status=${st.status}`);
    const conn = await call('GET', '/backups/google/connect', { headers: H });
    check('connect says plainly when Drive is not configured on the server', conn.status === 503 || (conn.status === 200 && /accounts\.google\.com/.test(conn.data.url)), `status=${conn.status}`);
    const staff = await call('GET', '/backups/download', { headers: HS });
    check('staff cannot download the shop', staff.status === 403, `status=${staff.status}`);

    // ---- backup ----
    const dl = await call('GET', '/backups/download', { headers: H });
    check('owner downloads a backup file', dl.status === 200 && dl.buf.length > 100, `status=${dl.status} bytes=${dl.buf.length}`);
    const outer = JSON.parse(gunzipSync(dl.buf).toString('utf8'));
    const payload = JSON.parse(outer.payload);
    check('backup holds the shop\'s trade', payload.tables.products?.length === 3 && payload.tables.sales?.length >= 1 && payload.tables.journal_entries?.length >= 1,
        `products=${payload.tables.products?.length} sales=${payload.tables.sales?.length} journals=${payload.tables.journal_entries?.length}`);
    check('backup leaves out the Lenco secret', !JSON.stringify(payload.tables.store_settings).includes('sk_live_original'));
    check('backup leaves out credentials and billing tables', !payload.tables.whatsapp_config && !payload.tables.subscription_payments && !payload.tables.store_backup_runs);
    check('backup carries only this shop\'s rows', Object.values(payload.tables).every(rows => rows.every(r => r.store_id === STORE)));

    const before = await fingerprint(STORE, NOT_RESTORED);
    const otherBefore = await fingerprint(OTHER, ['audit_logs']);

    // ---- life goes on after the backup ----
    await db.query(`DELETE FROM products WHERE id = $1`, [`p2-${STORE}`]);
    await db.query(`INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id, image_urls) VALUES ($1, 'New Thing', $2, 99, 1, 1, 'active', $3, '{}')`, [`pnew-${STORE}`, `SKUN-${RUN}`, STORE]);
    await db.query(`UPDATE customers SET name = 'Changed Name' WHERE id = $1`, [`c-${STORE}`]);
    await db.query(`UPDATE store_settings SET lenco_secret_key = 'sk_live_rotated' WHERE store_id = $1`, [STORE]);
    const s2 = await sell(H, STORE);
    check('a second sale after the backup', s2.status < 300, `status=${s2.status}`);
    const changed = await fingerprint(STORE, NOT_RESTORED);
    check('the shop really changed since the backup', diff(before, changed).length > 0, diff(before, changed).join(','));

    // ---- refusals ----
    const noConfirm = await call('POST', '/backups/restore/upload', { headers: H, raw: dl.buf });
    check('restore without typing the shop name is refused', noConfirm.status === 400, `status=${noConfirm.status}`);
    const confirmH = { ...H, 'X-Confirm-Store': encodeURIComponent(NAME.toLowerCase()) };

    const tampered = JSON.parse(JSON.stringify(outer));
    tampered.payload = tampered.payload.replace('"Widget"', '"Free Stuff"');
    const t = await call('POST', '/backups/restore/upload', { headers: confirmH, raw: gzipSync(Buffer.from(JSON.stringify(tampered))) });
    check('a hand-edited backup is refused', t.status === 400 && /changed/.test(t.data.message), `status=${t.status} ${t.data.message}`);

    const junk = await call('POST', '/backups/restore/upload', { headers: confirmH, raw: Buffer.from('not a backup') });
    check('a random file is refused', junk.status === 400, `status=${junk.status}`);

    const dlB = await call('GET', '/backups/download', { headers: HB });
    const cross = await call('POST', '/backups/restore/upload', { headers: confirmH, raw: dlB.buf });
    check('another shop\'s backup cannot be restored here', cross.status === 403, `status=${cross.status} ${cross.data.message}`);
    const asStaff = await call('POST', '/backups/restore/upload', { headers: { ...HS, 'X-Confirm-Store': encodeURIComponent(NAME) }, raw: dl.buf });
    check('staff cannot restore', asStaff.status === 403, `status=${asStaff.status}`);

    const afterRefusals = await fingerprint(STORE, NOT_RESTORED);
    check('nothing changed from the refused attempts', diff(changed, afterRefusals).length === 0, diff(changed, afterRefusals).join(','));

    // ---- restore ----
    const auditBefore = (await db.query(`SELECT COUNT(*)::int n FROM audit_logs WHERE store_id = $1`, [STORE])).rows[0].n;
    const r = await call('POST', '/backups/restore/upload', { headers: confirmH, raw: dl.buf });
    check('restore succeeds', r.status === 200 && r.data.totalRows > 0, `status=${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
    const after = await fingerprint(STORE, NOT_RESTORED);
    check('every restored table is exactly as it was at backup time', diff(before, after).length === 0, diff(before, after).join(','));
    const secret = (await db.query(`SELECT lenco_secret_key FROM store_settings WHERE store_id = $1`, [STORE])).rows[0]?.lenco_secret_key;
    check('restore keeps the current Lenco secret (it was never in the file)', secret === 'sk_live_rotated', String(secret));
    const auditAfter = (await db.query(`SELECT COUNT(*)::int n FROM audit_logs WHERE store_id = $1`, [STORE])).rows[0].n;
    check('the audit trail survives the restore and records it', auditAfter > auditBefore, `${auditBefore} -> ${auditAfter}`);
    check('the neighbouring shop is untouched', diff(otherBefore, await fingerprint(OTHER, ['audit_logs'])).length === 0);

    const s3 = await sell(H, STORE);
    check('the shop can trade straight after a restore (ids and sequences intact)', s3.status < 300, `status=${s3.status} ${JSON.stringify(s3.data).slice(0, 160)}`);

    // ---- undo ----
    const undoWrong = await call('POST', `/backups/restore/${r.data.runId}/undo`, { headers: H, body: { confirm: 'nope' } });
    check('undo also needs the shop name', undoWrong.status === 400, `status=${undoWrong.status}`);
    // Undo returns the shop to how it was right before the restore (s3 aside: it came after).
    const u = await call('POST', `/backups/restore/${r.data.runId}/undo`, { headers: H, body: { confirm: NAME } });
    check('undo restore succeeds', u.status === 200, `status=${u.status} ${JSON.stringify(u.data).slice(0, 200)}`);
    const undone = await fingerprint(STORE, NOT_RESTORED);
    check('undo puts back the changes made after the backup', diff(changed, undone).length === 0, diff(changed, undone).join(','));
    const crossUndo = await call('POST', `/backups/restore/${r.data.runId}/undo`, { headers: HB, body: { confirm: `Other ${RUN}` } });
    check('another owner cannot undo this shop\'s restore', crossUndo.status === 404, `status=${crossUndo.status}`);

    const st2 = await call('GET', '/backups', { headers: H });
    check('restores are listed in the history', (st2.data.runs || []).filter(x => x.kind === 'restore' && x.status === 'ok').length === 2);

    await restoreWhileOthersSell({ payload, file: dl.buf, confirmH, HB });

    await cleanup();
    await db.end();
    const failed = results.filter(x => !x.ok).length;
    console.log(`\n${results.length - failed}/${results.length} passed`);
    process.exit(failed ? 1 : 0);
};

main().catch(async e => {
    console.error(e);
    try { await cleanup(); await db.end(); } catch { /* ignore */ }
    process.exit(1);
});

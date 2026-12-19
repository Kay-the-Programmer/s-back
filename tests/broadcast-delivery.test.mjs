/**
 * Broadcasts, from the Super Admin to the people in each store.
 *
 * Delivery, receipts and access go through the live API. The push part runs the
 * compiled service in this process with Firebase replaced by a recorder, so it
 * can never reach a real phone. NOTE: the API under test does its own push; run
 * it without FIREBASE_SERVICE_ACCOUNT, or against a database with no devices.
 *
 * Self-contained: seeds throwaway stores and people, removes them after.
 *   API_URL=http://localhost:5000/api \
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   npm run test:broadcast
 */
import { createRequire } from 'node:module';
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';
process.env.DATABASE_URL = DATABASE_URL;

const RUN = `bcast${Date.now()}`;
const PW = 'broadcast-pass-1';
const uid = who => `user-${who}-${RUN}`;
const sid = which => `store-${which}-${RUN}`;

const db = new pg.Client({ connectionString: DATABASE_URL });
const results = [];
const check = (name, ok, detail = '') => {
    results.push(!!ok);
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail !== '' ? ' | ' + detail : ''}`);
};
const call = async (method, path, body, token) => {
    const r = await fetch(API + path, {
        method,
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json().catch(() => null) };
};

const addUser = (who, role, store, createdAt = '2020-01-01') => db.query(
    `INSERT INTO users (id, name, email, password_hash, role, is_verified, current_store_id, created_at)
     VALUES ($1,$2,$3,$4,$5,TRUE,$6,$7)`,
    [uid(who), `${who} ${RUN}`, `${who}-${RUN}@test.local`, bcrypt.hashSync(PW, 4), role, store, createdAt]);
const addStore = (which, owner, status = 'active') => db.query(
    `INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at, owner_id)
     VALUES ($1,$2,$3,'active','business',NOW() + INTERVAL '30 days',$4)`,
    [sid(which), `${which} ${RUN}`, status, owner ? uid(owner) : null]);
const token = async who => (await call('POST', '/auth/login', { email: `${who}-${RUN}@test.local`, password: PW })).data?.token;

const sentIds = [];
let failure = null;
await db.connect();
try {
    await addStore('a', 'owner'); await addStore('b', 'owner'); await addStore('c', 'other');
    await addStore('down', 'downer', 'suspended');
    await addUser('root', 'superadmin', null);
    await addUser('owner', 'admin', sid('a'));
    await addUser('cashier', 'staff', sid('a'));
    await addUser('other', 'admin', sid('c'));
    await addUser('downer', 'admin', sid('down'));
    await addUser('shopper', 'customer', null);
    const T = {};
    for (const who of ['root', 'owner', 'cashier', 'other', 'downer']) T[who] = await token(who);
    check('everyone can sign in', Object.values(T).every(Boolean));

    const inbox = async (who, store) => (await call('GET', `/notifications/stores/${sid(store)}`, null, T[who])).data;
    const copy = async (who, store, ref) => (await inbox(who, store))?.find?.(n => n.referenceId === ref);
    const report = async ref => (await call('GET', `/superadmin/notifications/${ref}/status`, null, T.root)).data;
    const line = async (ref, store) => (await report(ref)).statuses.find(s => s.storeId === sid(store));
    const send = async body => {
        const r = await call('POST', '/superadmin/notifications', body, T.root);
        if (r.data?.notification?.id) sentIds.push(r.data.notification.id);
        return r;
    };

    // ── sending ──
    check('a cashier cannot broadcast', (await call('POST', '/superadmin/notifications', { title: 'x', message: 'y' }, T.cashier)).status === 403);
    check('blank text is refused', (await send({ title: '  ', message: 'y' })).status === 400);
    check('an unknown priority is refused', (await send({ title: 'x', message: 'y', type: 'loud' })).status === 400);
    const sent = await send({ title: `Hello ${RUN}`, message: 'Line one\nLine two', type: 'urgent' });
    const ref = sent.data?.notification?.id;
    check('a broadcast is accepted and says how many stores', sent.status === 201 && sent.data.notification.totalStores >= 3, sent.data?.notification?.totalStores);

    // ── arriving ──
    const got = await copy('cashier', 'a', ref);
    check('it reaches the store, unread, as a priority message', got && got.isRead === false && got.type === 'system_priority');
    check('the chosen priority arrives with it', got?.priority === 'urgent', got?.priority);
    const copies = await db.query('SELECT store_id, COUNT(*)::int n FROM notifications WHERE reference_id = $1 GROUP BY 1', [ref]);
    check('one copy per store', copies.rows.every(r => r.n === 1));
    check('a suspended store gets none', !copies.rows.some(r => r.store_id === sid('down')));

    // ── the report ──
    let a = await line(ref, 'a');
    check('the report names the store by id', a?.storeId === sid('a'));
    check('nobody has read it yet', a?.isRead === false && a.readers.length === 0);

    // ── reading is per person ──
    check('the cashier marks it read', (await call('PATCH', `/notifications/${got.id}/read`, {}, T.cashier)).status === 200);
    check('it is read for the cashier', (await copy('cashier', 'a', ref)).isRead === true);
    check('it is still unread for the owner', (await copy('owner', 'a', ref)).isRead === false);
    a = await line(ref, 'a');
    check('the report says who read it and when', a.isRead && !!a.readAt && a.readers.length === 1 && a.readers[0].startsWith('cashier'));
    check('other stores still pending', (await line(ref, 'b')).isRead === false);

    const theirs = await copy('other', 'c', ref);
    check("another shop's copy cannot be marked", (await call('PATCH', `/notifications/${theirs.id}/read`, {}, T.cashier)).status === 404);
    await call('PATCH', `/notifications/${theirs.id}/read`, {}, T.root);
    check('a superadmin looking does not count as the shop reading', (await line(ref, 'c')).isRead === false);

    await call('PATCH', `/notifications/${got.id}/read`, {}, T.owner);
    check('marking twice is harmless', (await call('PATCH', `/notifications/${got.id}/read`, {}, T.owner)).status === 200);
    const b = await line(ref, 'b');
    check('an owner of two shops reads it once for both', b.isRead && b.readers.length === 1 && b.readers[0].startsWith('owner'));
    check('but not for a shop that is not theirs', (await line(ref, 'c')).isRead === false);

    // ── the list ──
    const list = (await call('GET', '/superadmin/notifications', null, T.root)).data;
    const row = list.notifications.find(n => n.id === ref);
    check('the list carries the priority, sender and counts', row?.type === 'urgent' && row.createdByName.startsWith('root')
        && row.totalStores === copies.rowCount && row.readStores === 2, JSON.stringify([row?.totalStores, row?.readStores]));
    check('and how many stores the next one will reach', list.activeStores >= 3);
    check('a report for a broadcast that never was is a 404', (await call('GET', '/superadmin/notifications/nope/status', null, T.root)).status === 404);

    // ── old and new ──
    await db.query('UPDATE notifications SET is_read = TRUE WHERE id = $1', [theirs.id]);
    check('a copy read before receipts existed stays read', (await copy('other', 'c', ref)).isRead === true);
    await addUser('newhire', 'staff', sid('a'), new Date(Date.now() + 60_000).toISOString());
    T.newhire = await token('newhire');
    check('a new hire is not met by old broadcasts', (await copy('newhire', 'a', ref)).isRead === true);

    // ── a locked store can still dismiss what it was told ──
    await call('POST', `/superadmin/stores/${sid('down')}/notifications`, { title: 'Suspended', message: 'Call us' }, T.root);
    const notice = (await inbox('downer', 'down')).filter(n => n.title === 'Suspended');
    check('a message to one store arrives once', notice.length === 1, notice.length);
    check('a suspended store can mark it read', (await call('PATCH', `/notifications/${notice[0].id}/read`, {}, T.downer)).status === 200);
    check('and nothing else opened up', (await call('GET', '/products', null, T.downer)).status === 403);

    // ── push ──
    check('a cashier cannot push to the platform', (await call('POST', '/push/test', { title: 'x', message: 'y' }, T.cashier)).status === 403);
    check('nor to somebody else', (await call('POST', '/push/test', { userId: uid('other') }, T.cashier)).status === 403);

    // ── whose device is it ──
    const tok = `tok-${RUN}-real`;
    const holder = async () => (await db.query('SELECT user_id FROM push_subscriptions WHERE endpoint = $1', [tok])).rows[0]?.user_id;
    check('a device cannot be registered without signing in',
        (await call('POST', '/push/subscribe', { subscription: tok, userId: uid('owner') })).status === 401 && !(await holder()));
    await call('POST', '/push/subscribe', { subscription: tok, userId: uid('owner') }, T.cashier);
    check('naming somebody else registers it to yourself', (await holder()) === uid('cashier'), await holder());
    check('a token is required', (await call('POST', '/push/subscribe', { subscription: {} }, T.cashier)).status === 400);
    await call('POST', '/push/unsubscribe', { endpoint: tok }, T.other);
    check("nobody can switch off another person's device", (await holder()) === uid('cashier'));
    check('nor can a stranger', (await call('POST', '/push/unsubscribe', { endpoint: tok })).status === 401);
    await call('POST', '/push/unsubscribe', { endpoint: tok }, T.cashier);
    check('your own can be switched off', !(await holder()));
    check('a suspended store can still register a phone', (await call('POST', '/push/subscribe', { subscription: tok }, T.downer)).status === 201);
    await db.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [tok]);

    const require = createRequire(import.meta.url);
    const admin = require('firebase-admin');
    const batches = [];
    let breakFirst = true;
    const fake = { sendEachForMulticast: async m => {
        batches.push(m);
        if (breakFirst) { breakFirst = false; throw new Error('FCM is down'); }
        return { successCount: m.tokens.length, failureCount: 0, responses: m.tokens.map(() => ({ success: true })) };
    } };
    Object.defineProperty(admin.default ?? admin, 'messaging', { value: () => fake, configurable: true });
    const { pushService } = require('../dist/services/push.service.js');
    await db.query(
        `INSERT INTO push_subscriptions (id, user_id, endpoint)
         SELECT 'psub-${RUN}-' || g, $1, 'tok-${RUN}-' || g FROM generate_series(1, 1100) g`, [uid('owner')]);
    await db.query(`INSERT INTO push_subscriptions (id, user_id, endpoint) VALUES ($1,$2,$3),($4,$5,$6)`,
        [`psub-${RUN}-s`, uid('shopper'), `tok-${RUN}-shopper`, `psub-${RUN}-d`, uid('downer'), `tok-${RUN}-downer`]);
    const push = await pushService.broadcast({ title: 'Big', body: 'é'.repeat(5000) });
    const tokens = batches.flatMap(b => b.tokens);
    const mine = tokens.filter(t => t.includes(RUN));
    check('over 500 devices go out in batches FCM accepts', batches.length >= 3 && batches.every(b => b.tokens.length <= 500), batches.map(b => b.tokens.length).join('+'));
    check('one failed batch does not stop the rest', push.failed === batches[0].tokens.length && push.sent === tokens.length - push.failed, JSON.stringify(push));
    check('an owner of two shops is pushed once per device', mine.length === 1100 && new Set(mine).size === 1100);
    check('shoppers and suspended stores are not pushed', !mine.some(t => /shopper|downer/.test(t)));
    check('a long message is cut to fit a push', Buffer.byteLength(batches[0].notification.body) < 3500);
    await require('../dist/db_client.js').default._pool.end();
} catch (e) {
    failure = e;
    console.error(e);
} finally {
    const users = ['root', 'owner', 'cashier', 'other', 'downer', 'shopper', 'newhire'].map(uid);
    const stores = ['a', 'b', 'c', 'down'].map(sid);
    await db.query('DELETE FROM push_subscriptions WHERE user_id = ANY($1)', [users]);
    await db.query('DELETE FROM notifications WHERE reference_id = ANY($1) OR store_id = ANY($2) OR user_id = ANY($3)', [sentIds, stores, users]);
    await db.query('DELETE FROM system_notifications WHERE id = ANY($1)', [sentIds]);
    await db.query('DELETE FROM audit_logs WHERE user_id = ANY($1)', [users]);
    await db.query('DELETE FROM users WHERE id = ANY($1)', [users]);
    await db.query('DELETE FROM stores WHERE id = ANY($1)', [stores]);
    await db.end();
}
const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(failure || passed !== results.length ? 1 : 0);

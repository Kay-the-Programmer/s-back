/**
 * A shop must be told when customers' WhatsApp replies are being dropped.
 *
 * Meta signs each reply with the shop's own App Secret. With none saved, or
 * the wrong one, the reply is refused: the customer sees it delivered, the
 * shop sees nothing, and the screen used to say "Connected".
 *
 *   npm run test:whatsapp-inbound
 */
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';
const db = new pg.Client({ connectionString: DATABASE_URL });
const RUN = `wain-${Date.now()}`;
const PHONE_ID = String(Date.now());
const results = [];
const check = (name, ok, detail = '') => {
    results.push(ok);
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ` | ${detail}` : ''}`);
};

let H = {};
const req = async (method, path, body) => {
    const r = await fetch(API + path, {
        method, headers: { 'Content-Type': 'application/json', ...H }, body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
};

/** A delivery from Meta, signed with `secret`. */
const deliver = async (secret) => {
    const body = JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [{ changes: [{ value: { metadata: { phone_number_id: PHONE_ID }, statuses: [] } }] }],
    });
    const signature = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
    const r = await fetch(`${API}/whatsapp/webhook`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': signature }, body,
    });
    return r.status;
};

/** What the shop is told. The server notes a delivery just after answering it. */
const problem = async () => {
    await new Promise(r => setTimeout(r, 200));
    return (await req('GET', '/whatsapp/status')).data.inboundProblem;
};

const run = async () => {
    await db.connect();
    await db.query(
        `INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at)
         VALUES ($1, $1, 'active', 'active', 'plan_enterprise', NOW() + INTERVAL '30 days')`, [RUN]);
    await db.query(
        `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
         VALUES ($1, 'Owner', $2, $3, 'admin', $1, TRUE)`, [RUN, `${RUN}@test.local`, await bcrypt.hash('wa-pass-1', 10)]);
    await db.query('UPDATE stores SET owner_id = $1 WHERE id = $1', [RUN]);
    const login = await req('POST', '/auth/login', { email: `${RUN}@test.local`, password: 'wa-pass-1' });
    H = { Authorization: `Bearer ${login.data.token}` };

    check('a shop with no connection is not nagged', (await problem()) === null);
    const save = await req('PUT', '/whatsapp/config', {
        phone_number_id: PHONE_ID, access_token: 'tok', webhook_verify_token: 'v', is_enabled: true,
    });
    check('connected with no App Secret: warned at once', save.status === 200 && (await problem()) === 'no_secret', String(save.status));

    await req('PUT', '/whatsapp/config', { app_secret: 'wrong-secret' });
    check('a secret just saved is given the benefit of the doubt', (await problem()) === null);
    check('a reply signed with another secret is refused', (await deliver('right-secret')) === 401);
    check('and the shop is told the secret is wrong', (await problem()) === 'wrong_secret');

    await req('PUT', '/whatsapp/config', { app_secret: 'right-secret' });
    check('saving the right one clears the warning', (await problem()) === null);
    check('replies are then accepted', (await deliver('right-secret')) === 200);
    check('with nothing to report', (await problem()) === null);

    // Refused before Meta is asked, so nothing is sent by this check.
    const cold = await req('POST', '/whatsapp/send', { to: '0970000001', message: 'Hello' });
    check('free text to someone who has not written is refused, not failed later', cold.status === 409 && cold.data.code === 'REPLY_WINDOW_CLOSED', String(cold.status));

    // Later on, past the once-a-minute limit on noting deliveries.
    await db.query(`UPDATE whatsapp_config SET inbound_ok_at = inbound_ok_at - INTERVAL '5 minutes' WHERE store_id = $1`, [RUN]);
    await deliver('changed-in-meta');
    check('a secret that stops matching later is reported again', (await problem()) === 'wrong_secret');

    const seen = JSON.stringify((await req('GET', '/whatsapp/status')).data) + JSON.stringify((await req('GET', '/whatsapp/config')).data);
    check('no secret ever leaves the server', !seen.includes('right-secret') && !seen.includes('"tok"'));
};

/** Take the fixture back out, children first. */
const cleanup = async () => {
    await db.query('UPDATE users SET current_store_id = NULL WHERE id = $1', [RUN]);
    for (const table of ['whatsapp_config', 'store_settings', 'accounts']) {
        await db.query(`DELETE FROM ${table} WHERE store_id = $1`, [RUN]);
    }
    await db.query('DELETE FROM audit_logs WHERE user_id = $1', [RUN]);
    await db.query('DELETE FROM stores WHERE id = $1', [RUN]);
    await db.query('DELETE FROM users WHERE id = $1', [RUN]);
};

let crashed = false;
await run().catch(e => { crashed = true; console.error(e); });
await cleanup().catch(e => console.error('cleanup:', e.message));
await db.end();
console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(crashed || results.includes(false) ? 1 : 0);

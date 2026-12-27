/**
 * Fake sign-ups, stolen sign-ins and guessed codes, tried for real.
 *
 * Starts its own server from dist/, because the checks need settings the shared
 * one does not have: low limits, a bot check, and a stand-in for Google. The
 * stand-in accepts any token, which is right: Firebase really does sign tokens
 * for accounts anybody can make with somebody else's address.
 *
 *   DATABASE_URL=... npm run test:account-protection
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import pg from 'pg';

const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';
const PORT = 5097;
const API = `http://127.0.0.1:${PORT}/api`;
const RUN = `prot${Date.now()}`;
const PW = 'protect-pass-1';
const mail = who => `${RUN}-${who}@example.com`;

const results = [];
const check = (name, ok, detail = '') => {
    results.push(ok);
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}`);
};
const call = async (method, path, body, headers = {}) => {
    const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
};
const WEB = { Origin: 'http://localhost' };
const db = new pg.Client({ connectionString: DATABASE_URL });
const one = async (sql, args) => (await db.query(sql, args)).rows[0];
const login = (who, extra) => call('POST', '/auth/login', { email: mail(who), password: PW, ...extra });

// Google's token lookup and Cloudflare's bot check, both.
const stand = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; }).on('end', () => {
        const body = JSON.parse(raw);
        const answer = req.url.includes('accounts:lookup')
            ? { users: [{ email: jwt.decode(body.idToken).email, displayName: 'From Google' }] }
            : { success: body.response === 'a-person' };
        res.setHeader('Content-Type', 'application/json').end(JSON.stringify(answer));
    });
});
const googleToken = (who, provider = 'google.com', verified = true) =>
    jwt.sign({ email: mail(who), email_verified: verified, firebase: { sign_in_provider: provider } }, 'whatever');

const totp = (secret, step = Math.floor(Date.now() / 30000)) => {
    const bits = [...secret].map(c => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
    const key = Buffer.from(bits.match(/.{8}/g).map(b => parseInt(b, 2)));
    const n = Buffer.alloc(8); n.writeBigUInt64BE(BigInt(step));
    const h = crypto.createHmac('sha1', key).update(n).digest();
    return String((h.readUInt32BE(h[19] & 15) & 0x7fffffff) % 1e6).padStart(6, '0');
};

const addUser = async (who, role, { verified = true, store = null } = {}) => {
    await db.query(
        `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [`${RUN}-${who}`, who, mail(who), bcrypt.hashSync(PW, 4), role, store, verified]);
};
const addShop = async (id, owner) => {
    await db.query(`INSERT INTO stores (id, name, status, subscription_status, subscription_ends_at, owner_id) VALUES ($1, $1, 'active', 'active', NOW() + INTERVAL '30 days', $2)`, [id, owner]);
};
const cleanup = async () => {
    await db.query(`UPDATE users SET current_store_id = NULL WHERE id LIKE $1 OR email LIKE $1`, [`${RUN}%`]);
    await db.query(`DELETE FROM trial_claims WHERE email_key LIKE $1`, [`${RUN}%`]);
    await db.query(`DELETE FROM security_events WHERE email LIKE $1`, [`${RUN}%`]);
    await db.query(`DELETE FROM customers WHERE id LIKE $1`, [`${RUN}%`]);
    await db.query(`DELETE FROM users WHERE email LIKE $1`, [`${RUN}%`]).catch(() => {});
    await db.query(`DELETE FROM stores WHERE id LIKE $1`, [`${RUN}%`]).catch(() => {});
};

let server;
const run = async () => {
    await new Promise(r => stand.listen(0, '127.0.0.1', r));
    const fake = `http://127.0.0.1:${stand.address().port}`;
    await db.connect();
    let log = '';
    server = spawn(process.execPath, ['dist/index.js'], {
        env: {
            ...process.env, DATABASE_URL, PORT: String(PORT), DB_SSL: 'false', JWT_SECRET: 'ci-only-secret', NODE_ENV: 'development',
            IDENTITY_TOOLKIT_URL: fake, TURNSTILE_VERIFY_URL: fake, TURNSTILE_SECRET_KEY: 'test',
            SIGNUPS_PER_HOUR_PER_IP: '14', APP_SIGNUPS_PER_HOUR_PER_IP: '3', BREVO_API_KEY: '', SMTP_HOST: '', AUTH_FAILURES_PER_10_MIN: '500',
        },
    });
    server.stdout.on('data', d => { log += d; }); server.stderr.on('data', d => { log += d; });
    for (let i = 0; ; i++) {
        if (await fetch(`${API}/health`).then(r => r.ok, () => false)) break;
        if (i > 90) throw new Error(`server did not start:\n${log.slice(-2000)}`);
        await new Promise(r => setTimeout(r, 500));
    }

    // ── Google sign-in ──────────────────────────────────────────────────────
    await addShop(`${RUN}-shop`, `${RUN}-owner`);
    await addUser('owner', 'admin', { store: `${RUN}-shop` });
    const stolen = await call('POST', '/auth/google', { idToken: googleToken('owner', 'password', false) });
    check('a Firebase password account with the owner’s address does not open the owner’s account', stolen.status === 401 && !stolen.data.token, `status=${stolen.status}`);
    const lied = await call('POST', '/auth/google', { idToken: googleToken('owner', 'password', true) });
    check('nor does one that says its email is confirmed', lied.status === 401, `status=${lied.status}`);
    const google = await call('POST', '/auth/google', { idToken: googleToken('owner') });
    check('the real Google sign-in still works', google.status === 200 && !!google.data.token, `status=${google.status}`);
    check('and leaves a confirmed owner’s password alone', (await login('owner')).status === 200);

    await addUser('squatted', 'staff', { verified: false });
    await call('POST', '/auth/google', { idToken: googleToken('squatted') });
    const squatter = await login('squatted');
    check('a password set by whoever signed up first dies when Google proves the owner', squatter.status === 401, `status=${squatter.status}`);

    // ── Sign-up ─────────────────────────────────────────────────────────────
    const join = (who, extra = {}, headers = WEB) => call('POST', '/auth/register', { name: who, email: mail(who), password: PW, botToken: 'a-person', ...extra }, headers);
    check('a person can sign up', (await join('new')).status === 201);
    check('a browser without the bot check cannot', (await join('bot', { botToken: undefined })).data.code === 'BOT_CHECK_FAILED');
    check('nor with a made-up answer to it', (await join('bot', { botToken: 'x' })).data.code === 'BOT_CHECK_FAILED');
    check('a throwaway address is refused', (await join('bot', { email: `${RUN}@mailinator.com` })).data.code === 'EMAIL_NOT_ACCEPTED');
    check('so is one on a subdomain of a throwaway service', (await join('bot', { email: `${RUN}@x.yopmail.com` })).status === 400);
    check('so is something that is not an address', (await join('bot', { email: 'nonsense' })).status === 400);
    check('filling in the hidden field is refused', (await join('bot', { faxNumber: '1' })).status === 400);
    const apps = [];
    for (let i = 0; i < 4; i++) apps.push((await join(`app${i}`, { botToken: undefined }, {})).status);
    check('the released apps can still sign up, a few an hour', apps.join() === '201,201,201,429', apps.join());
    const web = [];
    for (let i = 0; i < 5; i++) web.push((await join(`web${i}`)).status);
    check('sign-ups that work are counted too', web.at(-1) === 429 && web[0] === 201, web.join());
    check('the retired customer sign-up is closed', (await call('POST', '/auth/register-customer', { name: 'x', email: mail('c'), password: PW })).status === 410);

    // ── Codes ───────────────────────────────────────────────────────────────
    const codeOf = async who => (await one('SELECT verification_token AS t FROM users WHERE email = $1', [mail(who)])).t;
    const verify = (who, emailOtp) => call('POST', '/auth/verify-registration', { email: mail(who), emailOtp });
    const code = await codeOf('new');
    check('a code without its address is not enough', (await call('POST', '/auth/verify-email', { token: code })).status === 410);
    check('an unknown address and a wrong code get the same answer',
        (await verify('nobody', '111111')).data.message === (await verify('app1', '000000')).data.message);
    const wrong = code === '123456' ? '123457' : '123456';
    await Promise.all(Array.from({ length: 5 }, () => verify('new', wrong)));
    check('after five wrong tries the right code no longer works', (await verify('new', code)).status === 400);
    const resend = who => call('POST', '/auth/resend-verification', { email: mail(who) });
    await resend('new');
    check('a second code is not sent within 30 seconds', await codeOf('new') === code);
    await db.query(`UPDATE users SET last_verification_sent_at = NOW() - INTERVAL '1 minute' WHERE email = $1`, [mail('new')]);
    await resend('new');
    const fresh = await codeOf('new');
    await db.query(`UPDATE users SET verification_token_expires = NOW() - INTERVAL '1 second' WHERE email = $1`, [mail('new')]);
    check('a new code comes later, and stops working after ten minutes', fresh !== code && (await verify('new', fresh)).status === 400);
    await db.query(`UPDATE users SET verification_token_expires = NOW() + INTERVAL '1 minute' WHERE email = $1`, [mail('new')]);
    check('in time, it confirms the account', (await verify('new', fresh)).status === 200 && (await login('new')).status === 200);
    await db.query(`UPDATE users SET last_verification_sent_at = NULL, code_emails = 6, code_emails_since = NOW() WHERE email = $1`, [mail('app0')]);
    const before = await codeOf('app0'); await resend('app0');
    check('one address gets at most six emails an hour', await codeOf('app0') === before);
    check('no code is written to the server log', !/Generated new OTP/.test(log));

    // ── Trials ──────────────────────────────────────────────────────────────
    const open = async who => {
        const H = { Authorization: `Bearer ${(await login(who)).data.token}` };
        return call('POST', '/stores/register', { name: `${RUN} ${who}`, businessTypes: ['retail'] }, H);
    };
    await db.query('UPDATE users SET is_verified = TRUE WHERE email = $1', [mail('app1')]);
    await db.query(`INSERT INTO users (id, name, email, password_hash, role, is_verified) VALUES ($1, 'again', $2, $3, 'staff', TRUE)`,
        [`${RUN}-again`, mail('app1').replace('@', '+2@'), bcrypt.hashSync(PW, 4)]);
    const first = await open('app1');
    const H2 = { Authorization: `Bearer ${(await call('POST', '/auth/login', { email: mail('app1').replace('@', '+2@'), password: PW })).data.token}` };
    const second = await call('POST', '/stores/register', { name: `${RUN} again`, businessTypes: ['retail'] }, H2);
    check('the same mailbox spelt another way gets no second free trial',
        first.data.trialUsed === false && second.data.trialUsed === true, `${first.data.trialUsed}/${second.data.trialUsed}`);
    for (const r of [first, second]) await db.query('UPDATE stores SET owner_id = NULL WHERE id = $1', [r.data.store?.id]);

    // ── Shops vouching for themselves ───────────────────────────────────────
    const OWNER = { Authorization: `Bearer ${(await login('owner')).data.token}` };
    const self = await call('POST', '/verification/verify', { storeId: `${RUN}-shop`, status: true }, OWNER);
    check('a shop admin cannot mark a shop verified', self.status === 403 && !(await one('SELECT is_verified v FROM stores WHERE id = $1', [`${RUN}-shop`])).v, `status=${self.status}`);

    // ── Wrong passwords ─────────────────────────────────────────────────────
    await addUser('target', 'staff');
    const tries = [];
    for (let i = 0; i < 11; i++) tries.push((await login('target', { password: 'wrong' })).status);
    check('ten wrong passwords close one account to that connection', tries[9] === 401 && tries[10] === 429, tries.join());
    check('and nobody else’s', (await login('owner')).status === 200);

    // ── Two-step sign-in ────────────────────────────────────────────────────
    check('a shop owner is not offered it, since the apps cannot ask for the code', (await call('GET', '/auth/two-step', undefined, OWNER)).status === 403);
    await addUser('super', 'superadmin');
    const SUPER = { Authorization: `Bearer ${(await login('super')).data.token}` };
    check('setting it up takes the password again', (await call('POST', '/auth/two-step/start', { password: 'no' }, SUPER)).status === 400);
    const setup = (await call('POST', '/auth/two-step/start', { password: PW }, SUPER)).data;
    check('it is not in force until a code comes back', (await login('super')).status === 200);
    const on = await call('POST', '/auth/two-step/confirm', { code: totp(setup.secret) }, SUPER);
    check('the app’s code turns it on, with eight recovery codes', on.status === 200 && on.data.recoveryCodes.length === 8, `status=${on.status}`);
    check('the secret is not stored readable', !JSON.stringify(await one('SELECT * FROM user_two_step WHERE user_id = $1', [`${RUN}-super`])).includes(setup.secret));
    const ask = await login('super');
    check('the password alone no longer signs in', ask.status === 403 && ask.data.code === 'TWO_STEP_REQUIRED' && !ask.data.token);
    const viaGoogle = await call('POST', '/auth/google', { idToken: googleToken('super') });
    check('Google sign-in does not go round it', viaGoogle.data.code === 'TWO_STEP_REQUIRED' && !viaGoogle.data.token);
    check('a code already used is refused', (await login('super', { twoStepCode: totp(setup.secret) })).data.code === 'TWO_STEP_INVALID');
    check('the next code signs in', (await login('super', { twoStepCode: totp(setup.secret, Math.floor(Date.now() / 30000) + 1) })).status === 200);
    const spare = on.data.recoveryCodes[0];
    check('a recovery code works once', (await login('super', { twoStepCode: spare })).status === 200 && (await login('super', { twoStepCode: spare })).status === 403);

    // ── The log ─────────────────────────────────────────────────────────────
    const seen = await call('GET', '/superadmin/security', undefined, SUPER);
    check('the super admin can see what was tried', seen.status === 200 && ['google_rejected', 'signup_blocked', 'login_failed', 'rate_limited'].every(k => seen.data.counts[k]?.day > 0),
        Object.keys(seen.data.counts || {}).join());
    check('a shop owner cannot', (await call('GET', '/superadmin/security', undefined, OWNER)).status === 403);

    // ── What an answer gives away ───────────────────────────────────────────
    const raw = async (path, init = {}) => { const r = await fetch(API + path, init); return { status: r.status, h: r.headers, text: await r.text() }; };
    const JSON_H = { 'Content-Type': 'application/json' };
    await db.query(`INSERT INTO customers (id, name, phone, store_id, member_token_hash) VALUES ($1, 'Buyer', '0970000000', $2, $3)`, [`${RUN}-buyer`, `${RUN}-shop`, `leak-${RUN}`]);
    const buyers = await raw('/customers', { headers: OWNER });
    check('a customer list carries no sign-in secrets', buyers.status === 200 && buyers.text.includes('Buyer') && !buyers.text.includes('leak-'), `status=${buyers.status}`);
    check('a browser keeps no copy of account answers', (await raw('/auth/two-step', { headers: SUPER })).h.get('cache-control') === 'no-store');
    check('and must check again before reusing any other', /private/.test(buyers.h.get('cache-control')) && /no-cache/.test(buyers.h.get('cache-control')), buyers.h.get('cache-control'));
    check('signing out clears what the browser kept', (await raw('/auth/logout', { method: 'POST' })).h.get('clear-site-data') === '"cache"');
    check('no answer can run as a page or be framed', /default-src 'none'/.test(buyers.h.get('content-security-policy')) && buyers.h.get('x-frame-options') === 'DENY' && !buyers.h.get('x-powered-by'));
    const lost = await raw('/nowhere', { headers: OWNER });
    check('an unknown address says only that', lost.status === 404 && lost.text === '{"message":"Not found."}', lost.text.slice(0, 80));
    const broken = await raw('/auth/login', { method: 'POST', headers: JSON_H, body: '{bad' });
    check('a broken request is refused plainly', broken.status === 400 && !/JSON|position|token/i.test(broken.text), broken.text);
    const foreign = await raw('/health', { headers: { Origin: 'https://evil.example' } });
    check('another site is refused, without details', foreign.status === 403 && !foreign.h.get('access-control-allow-origin') && !foreign.text.includes('evil'), foreign.text);
    const { responseGuard } = await import('../dist/middleware/response-guard.middleware.js');
    const said = (status, body) => {
        let out; const res = { statusCode: status, setHeader() {}, json: b => { out = b; } };
        responseGuard({ path: '/x', baseUrl: '/api', method: 'GET' }, res, () => {}); res.json(body); return JSON.stringify(out);
    };
    const quiet = console.error; console.error = () => {};
    const sql = said(500, { message: 'column "till_pin" of relation "users" does not exist', error: 'boom', detail: 'x', stack: 'at y' });
    const refusal = said(400, { message: 'insert violates foreign key constraint "sales_fk"' });
    console.error = quiet;
    check('database errors never reach the browser', !/till_pin|boom|"x"|at y/.test(sql) && !/sales_fk/.test(refusal), sql);
    check('our own refusals are left as written', said(400, { message: 'The price column is missing.', code: 'X' }) === '{"message":"The price column is missing.","code":"X"}');

    await db.query('DELETE FROM store_settings WHERE store_id = $1', [`${RUN}-shop`]);
    const opening = await Promise.all(Array.from({ length: 12 }, () => raw('/settings', { headers: OWNER })));
    check('a new shop opening from many places at once never fails', opening.every(r => r.status === 200), opening.map(r => r.status).join());

    const form = new FormData();
    form.append('document', new Blob([Buffer.from('%PDF-1.4 nrc')], { type: 'application/pdf' }), 'nrc.pdf');
    const doc = await (await fetch(`${API}/verification/upload`, { method: 'POST', headers: OWNER, body: form })).json();
    const site = API.replace('/api', '');
    const stored = (await one('SELECT verification_documents d FROM stores WHERE id = $1', [`${RUN}-shop`])).d[0].url;
    const opened = await fetch(site + doc.url);
    check('an ID document opens through its link', opened.status === 200 && opened.headers.get('content-type') === 'application/pdf' && opened.headers.get('cache-control') === 'no-store', `status=${opened.status}`);
    check('not at a public address', (await fetch(site + stored)).status === 404);
    const u = new URL(site + doc.url); u.searchParams.set('until', String(Number(u.searchParams.get('until')) + 9999));
    check('and the link cannot be made to last longer', (await fetch(u)).status === 404);
    await (await import('node:fs/promises')).unlink(`.${stored}`).catch(() => {});

    // ── Accounts nobody confirmed ───────────────────────────────────────────
    const { removeUnconfirmedAccounts } = (await import('../dist/services/security-log.service.js')).default ?? await import('../dist/services/security-log.service.js');
    await addUser('stale', 'staff', { verified: false });
    await addUser('stale-shop', 'staff', { verified: false, store: `${RUN}-shop` });
    await addUser('stale-new', 'staff', { verified: false });
    await db.query(`UPDATE users SET created_at = NOW() - INTERVAL '8 days' WHERE id IN ($1, $2)`, [`${RUN}-stale`, `${RUN}-stale-shop`]);
    await removeUnconfirmedAccounts();
    const left = (await db.query('SELECT id FROM users WHERE id LIKE $1 ORDER BY id', [`${RUN}-stale%`])).rows.map(r => r.id.replace(`${RUN}-`, ''));
    check('a week-old unconfirmed account is removed; a new one, or one with a shop, is not', left.join() === 'stale-new,stale-shop', left.join());
};

process.env.DATABASE_URL = DATABASE_URL;
process.env.DB_SSL ??= 'false';
let crashed = false;
try { await run(); } catch (e) { crashed = true; console.error(e); }
await cleanup().catch(e => console.error('cleanup:', e.message));
await db.end().catch(() => {});
server?.kill(); stand.close();
const failed = results.filter(ok => !ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed || crashed ? 1 : 0);

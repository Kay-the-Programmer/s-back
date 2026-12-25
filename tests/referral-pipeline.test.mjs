/**
 * Referrals, end to end: code → sign-up → first shop → credit → cheaper bill.
 *
 * Sign-up, shops and the summary go through the live API. Payments run through
 * the compiled service in this process, pointed at a fake Lenco started here,
 * so the suite can never reach the real gateway.
 *
 * Usage:
 *   API_URL=http://localhost:5000/api \
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   npm run test:referrals
 */
import http from 'node:http';
import { createRequire } from 'node:module';
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';

// --- fake Lenco: answers every status check with whatever `gateway` says ---
let gateway = 'pay-offline';
const charges = [];
const lenco = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', async () => {
        if (req.method === 'POST') charges.push(body ? JSON.parse(body) : {});
        // Like Lenco, say how much came in: what was asked for.
        const asked = req.method === 'GET' ? await payment(decodeURIComponent(req.url.split('/').pop())) : null;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ status: true, data: { status: gateway, lencoReference: 'fake', ...(asked ? { amount: String(asked.amount), currency: asked.currency || 'ZMW' } : {}) } }));
    });
});
await new Promise(r => lenco.listen(0, '127.0.0.1', r));
process.env.LENCO_API_BASE_URL = `http://127.0.0.1:${lenco.address().port}`;
process.env.LENCO_SECRET_KEY = 'test';
process.env.DATABASE_URL = DATABASE_URL;
process.env.SMTP_HOST = '';

const require = createRequire(import.meta.url);
const subs = require('../dist/services/subscription.service.js');
const pool = require('../dist/db_client.js').default._pool;

const RUN = `ref${Date.now()}`;
const PASSWORD = 'referral-password-1';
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
const mail = who => `${who}-${RUN}@test.local`;
const idOf = async who => (await db.query('SELECT id FROM users WHERE email = $1', [mail(who)])).rows[0]?.id;
const login = async who => (await call('POST', '/auth/login', { email: mail(who), password: PASSWORD })).data?.token;
const balance = async id => Number((await db.query('SELECT discount_balance b FROM stores WHERE id = $1', [id])).rows[0].b);
const setBalance = (id, v) => db.query('UPDATE stores SET discount_balance = $1 WHERE id = $2', [v, id]);
const payment = async ref => (await db.query('SELECT * FROM subscription_payments WHERE reference = $1', [ref])).rows[0];
const endsAt = async id => (await db.query('SELECT subscription_ends_at e FROM stores WHERE id = $1', [id])).rows[0].e;
const summary = async t => (await call('GET', '/subscriptions/referrals', undefined, t)).data;
const openShop = (who, token, extra = {}) => call('POST', '/stores/register', { name: `${who} shop ${RUN}`, ...extra }, token);

/** Through the real sign-up form, then its OTP. */
const signUp = async (who, referralCode) => {
    const r = await call('POST', '/auth/register', { name: `${who} Banda`, email: mail(who), password: PASSWORD, referralCode });
    const { rows } = await db.query('SELECT verification_token t FROM users WHERE email = $1', [mail(who)]);
    await call('POST', '/auth/verify-registration', { email: mail(who), emailOtp: rows[0].t });
    return { res: r, token: await login(who) };
};
/** As Google sign-in leaves an account: verified, with no code of its own. */
const googleUser = async who => {
    await db.query(
        `INSERT INTO users (id, name, email, password_hash, role, is_verified) VALUES ($1, $2, $3, $4, 'staff', TRUE)`,
        [`user-${RUN}-${who}`, `${who} Phiri`, mail(who), await bcrypt.hash(PASSWORD, 10)]);
    return login(who);
};

const cleanup = async () => {
    const users = (await db.query('SELECT id FROM users WHERE email LIKE $1', [`%-${RUN}@test.local`])).rows.map(r => r.id);
    const stores = (await db.query('SELECT id FROM stores WHERE owner_id = ANY($1)', [users])).rows.map(r => r.id);
    await db.query('UPDATE users SET current_store_id = NULL WHERE id = ANY($1)', [users]);
    const tables = (await db.query(
        `SELECT c.table_name t FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
          WHERE c.column_name = 'store_id' AND c.table_schema = 'public' AND t.table_type = 'BASE TABLE'`)).rows.map(r => r.t);
    for (let pass = 0; pass < 4; pass++) {
        for (const t of tables) await db.query(`DELETE FROM "${t}" WHERE store_id = ANY($1)`, [stores]).catch(() => {});
    }
    for (const t of ['audit_logs', 'notifications']) await db.query(`DELETE FROM ${t} WHERE user_id = ANY($1)`, [users]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = ANY($1)', [stores]);
    await db.query('DELETE FROM users WHERE id = ANY($1)', [users]);
};

const run = async () => {
    await db.connect();

    // ── The code ────────────────────────────────────────────────────────────
    const anna = await googleUser('anna');
    const s0 = await summary(anna);
    check('a Google account gets a code the first time it looks', /^[A-Z0-9]{7}$/.test(s0?.code || ''), s0?.code);
    check('and the same one afterwards', (await summary(anna)).code === s0.code);
    const code = s0.code;
    check('the code check accepts it in any case',
        (await call('GET', `/subscriptions/referrals/check/${code.toLowerCase()}`)).data?.valid === true);
    check('and refuses an invented one', (await call('GET', '/subscriptions/referrals/check/NOPE000')).data?.valid === false);
    check('the summary needs a session', (await call('GET', '/subscriptions/referrals')).status === 401);

    // ── Earning ─────────────────────────────────────────────────────────────
    const ben = await signUp('ben', code);
    check('sign-up reports that the code was applied', ben.res.data?.referralApplied === true, `status=${ben.res.status}`);
    const s1 = await summary(anna);
    check('a verified email alone earns nothing yet', s1.totalEarned === 0 && s1.signedUp === 1 && s1.referrals[0]?.status === 'signed_up');
    check('only a first name is shown', s1.referrals[0]?.name === 'ben', s1.referrals[0]?.name);

    const benShop = await openShop('ben', ben.token);
    check('the referred shop opens', benShop.status === 201, benShop.status);
    const sOpen = await summary(anna);
    check('opening a shop earns nothing: it costs nothing to open one', sOpen.totalEarned === 0 && sOpen.referrals[0]?.status === 'signed_up', JSON.stringify(sOpen));
    const firstPayment = async shopId => {
        const p = await subs.initiatePayment(shopId, 'plan_basic', 'card');
        gateway = 'successful';
        return Promise.all([subs.verifyPayment(p.reference, shopId), subs.verifyPayment(p.reference, shopId)]);
    };
    const benShopId = benShop.data.store.id;
    await setBalance(benShopId, 100000);
    await subs.initiatePayment(benShopId, 'plan_basic', 'card');
    check('a month paid for with credit alone earns nothing', (await summary(anna)).totalEarned === 0);
    await setBalance(benShopId, 0);
    await firstPayment(benShopId);
    const s2 = await summary(anna);
    check('a reward earned before having a shop waits', s2.waiting === 20 && s2.balance === 0, JSON.stringify(s2));
    const annaId = await idOf('anna');
    const note = await db.query('SELECT title FROM notifications WHERE user_id = $1', [annaId]);
    check('the referrer is told', note.rows.some(n => n.title.includes('K20')));

    const annaShop = (await openShop('anna', anna)).data.store.id;
    const s3 = await summary(anna);
    check('and is credited once they open one', s3.balance === 20 && s3.waiting === 0, JSON.stringify(s3));

    const bad = await signUp('carl', 'WRONG99');
    check('a wrong code does not block sign-up, and says so', bad.res.status === 201 && bad.res.data.referralApplied === false);

    const dora = await googleUser('dora');
    const doraShop = (await openShop('dora', dora, { referralCode: code })).data.store.id;
    await firstPayment(doraShop);
    check('a Google sign-up can give the code when opening its shop', (await balance(annaShop)) === 40, await balance(annaShop));

    const benId = await idOf('ben');
    const { referralService } = require('../dist/services/referral.service.js');
    await firstPayment(benShopId);
    await Promise.all([referralService.onPayment(benShopId, 149), referralService.onPayment(benShopId, 149)]);
    check('a referred account pays out once only', (await balance(annaShop)) === 40);
    await referralService.onShopOpened(annaId, code);
    check('nobody refers themselves', (await balance(annaShop)) === 40);

    // A cashier's reward must not land on their employer.
    await db.query(`UPDATE stores SET owner_id = $1 WHERE id = $2`, [annaId, annaShop]);
    const cash = await googleUser('cash');
    await db.query('UPDATE users SET current_store_id = $1 WHERE id = $2', [annaShop, await idOf('cash')]);
    const cashCode = (await summary(cash)).code;
    const ed = await signUp('ed', cashCode);
    await firstPayment((await openShop('ed', ed.token)).data.store.id);
    check("a cashier's reward is not given to the shop they work in",
        (await balance(annaShop)) === 40 && (await summary(cash)).waiting === 20);

    // ── Spending ────────────────────────────────────────────────────────────
    const pay = () => subs.initiatePayment(annaShop, 'plan_basic', 'card');
    const price = (await subs.getEffectivePlan('plan_basic')).price;
    const p1 = await pay();
    check('the credit comes off the charge', p1.amount === price - 40 && p1.appliedDiscount === 40, `${price} → ${p1.amount}`);
    check('and is reserved while the payment is open', (await balance(annaShop)) === 0);
    check('but still shown as theirs to spend', (await summary(anna)).balance === 40);
    const p2 = await pay();
    check('an abandoned checkout does not burn it', p2.appliedDiscount === 40);
    await subs.cancelPayment(p2.reference, annaShop);
    check('cancelling gives it back', (await balance(annaShop)) === 40, await balance(annaShop));
    const p3 = await pay();
    gateway = 'failed';
    const v3 = await subs.verifyPayment(p3.reference, annaShop);
    check('a failed payment gives it back', (await balance(annaShop)) === 40 && v3.status === 'failed');

    const p4 = await pay();
    gateway = 'successful';
    await Promise.all([subs.verifyPayment(p4.reference, annaShop), subs.verifyPayment(p4.reference, annaShop)]);
    const end4 = await endsAt(annaShop);
    check('a paid one spends it', (await balance(annaShop)) === 0 && (await payment(p4.reference)).status === 'completed');
    const v4 = await subs.verifyPayment(p4.reference, annaShop);
    check('verifying again changes nothing', v4.success && v4.status === 'completed' && +end4 === +(await endsAt(annaShop)));
    const started = (await db.query('SELECT created_at c FROM stores WHERE id = $1', [annaShop])).rows[0].c;
    check('two confirmations at once buy one month', (end4 - started) / 864e5 < 14 + 33, `${Math.round((end4 - started) / 864e5)} days`);

    await setBalance(annaShop, 40);
    const p5 = await pay();
    await subs.cancelPayment(p5.reference, annaShop);
    await subs.verifyPayment(p5.reference, annaShop);
    check('a cancelled payment that was paid after all spends it again', (await balance(annaShop)) === 0);

    const both = (await setBalance(annaShop, 20), await Promise.all([pay(), pay()]));
    const held = (await db.query('SELECT COALESCE(SUM(discount_applied),0) s FROM subscription_payments WHERE store_id = $1 AND discount_held', [annaShop])).rows[0].s;
    check('two checkouts at once cannot both hold it', Number(held) === 20 && both.length === 2, held);

    await setBalance(annaShop, price + 5);
    await db.query('UPDATE subscription_payments SET discount_held = FALSE WHERE store_id = $1', [annaShop]);
    const before = await endsAt(annaShop);
    const sent = charges.length;
    const p6 = await subs.initiatePayment(annaShop, 'plan_basic', 'mobile-money', '0970000000');
    check('credit that covers the bill pays it outright',
        p6.status === 'completed' && p6.amount === 0 && charges.length === sent && (await endsAt(annaShop)) > before);
    check('and the change is kept', (await balance(annaShop)) === 5);
    gateway = 'nonsense';
    check('a fully covered payment still verifies', (await subs.verifyPayment(p6.reference, annaShop)).success === true);

    // ── Auto-renewal ────────────────────────────────────────────────────────
    await setBalance(annaShop, 20);
    await db.query(`UPDATE users SET phone = '0970000000' WHERE id = $1`, [annaId]);
    await subs.renewStorePlan({ id: annaShop, subscription_plan: 'plan_basic' });
    const renewal = (await db.query(`SELECT * FROM subscription_payments WHERE store_id = $1 AND reference LIKE 'SP_RENEW%'`, [annaShop])).rows[0];
    check('auto-renewal takes the credit off too', Number(renewal.amount) === price - 20, renewal.amount);
    check('and that is what the phone is asked for', Number(charges.at(-1)?.amount) === price - 20, JSON.stringify(charges.at(-1)));
    const hist = await subs.getSubscriptionHistory(annaShop);
    check('billing history shows the credit used', hist.some(h => h.discountApplied === 20));

    await db.query('DELETE FROM notifications WHERE user_id = $1', [benId]);
    await db.query('DELETE FROM audit_logs WHERE user_id = $1', [benId]);
    await db.query('UPDATE stores SET owner_id = $1 WHERE owner_id = $2', [annaId, benId]);
    const del = await db.query('DELETE FROM users WHERE id = $1', [benId]).then(() => true, e => e.message);
    check('a referred account can still be deleted', del === true, del === true ? '' : del);
};

let crashed = false;
await run().catch(e => { crashed = true; console.error(e); });
await cleanup().catch(e => console.error('cleanup:', e.message));
await db.end();
await pool.end();
lenco.close();
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(crashed || results.includes(false) ? 1 : 0);

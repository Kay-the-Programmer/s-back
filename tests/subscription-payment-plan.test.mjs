/**
 * Recording a payment must put the shop ON the plan it paid for.
 *
 * The billing screen resolves the price by plan id: it reads
 * `stores.subscription_plan`, finds that plan in the catalogue, and shows its
 * price. Recording a payment used to set only `subscription_status` and
 * `subscription_ends_at`, storing the plan on the payment row alone — so a
 * shop whose plan had never been assigned ended up "active" with
 * `subscription_plan = NULL`, and its owner saw an "Active plan" badge beside
 * "You are not on a paid plan yet" and a blank amount.
 *
 * The last check is the one that matters: it asserts the value the client
 * actually reads, through the same join the auth middleware uses, rather than
 * just the column the controller writes.
 *
 * Usage:
 *   API_URL=http://localhost:5000/api \
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   node tests/subscription-payment-plan.test.mjs
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';

const RUN = `subpay-${Date.now()}`;
const STORE = `store-${RUN}`;
const OWNER = `owner-${RUN}`;
const STORE_NAME = `Sub Pay Shop ${RUN}`;
const PASSWORD = 'subpay-password-1';
const SUPER_EMAIL = process.env.SUPERADMIN_EMAIL || 'superadmin@sale-pilot.com';
const SUPER_PASSWORD = process.env.SUPERADMIN_PASSWORD || 'password_super';

const results = [];
const check = (name, ok, detail = '') => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}`);
};

const req = async (method, path, body, headers = {}) => {
    const r = await fetch(API + path, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
};

const db = new pg.Client({ connectionString: DATABASE_URL });

const planOf = async () => {
    const { rows } = await db.query(
        'SELECT subscription_plan, subscription_status FROM stores WHERE id = $1',
        [STORE],
    );
    return rows[0] || {};
};

const cleanup = async () => {
    await db.query('DELETE FROM subscription_payments WHERE store_id = $1', [STORE]).catch(() => {});
    // Recording a payment notifies the shop, and notifications hold a FK to it.
    await db.query('DELETE FROM notifications WHERE store_id = $1', [STORE]).catch(() => {});
    await db.query('DELETE FROM accounts WHERE store_id = $1', [STORE]).catch(() => {});
    await db.query('UPDATE users SET current_store_id = NULL WHERE id = $1', [OWNER]).catch(() => {});
    await db.query('DELETE FROM store_settings WHERE store_id = $1', [STORE]).catch(() => {});
    await db.query('DELETE FROM users WHERE id = $1', [OWNER]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = $1', [STORE]).catch(() => {});
};

const run = async () => {
    await db.connect();
    await cleanup();

    // A shop mid-trial with no plan assigned — the state that produced the bug.
    await db.query(
        `INSERT INTO stores (id, name, status, subscription_status, subscription_plan, owner_id)
         VALUES ($1, $3, 'active', 'trial', NULL, $2)`,
        [STORE, OWNER, STORE_NAME],
    );
    const hash = await bcrypt.hash(PASSWORD, 10);
    await db.query(
        `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
         VALUES ($1, 'Sub Pay Owner', $2, $3, 'admin', $4, TRUE)`,
        [OWNER, `${OWNER}@test.local`, hash, STORE],
    );

    const login = await req('POST', '/auth/login', { email: SUPER_EMAIL, password: SUPER_PASSWORD });
    const superTok = login.data?.token;
    if (!superTok) {
        check('superadmin can sign in', false, `status=${login.status}`);
        return;
    }
    const auth = { Authorization: `Bearer ${superTok}` };

    // 1. A payment that names a plan assigns it.
    const paid = await req('POST', '/superadmin/revenue/payments', {
        storeId: STORE, amount: 399, currency: 'ZMW', periodDays: 30,
        planId: 'plan_pro', reference: `${RUN}-a`,
    }, auth);
    const after = await planOf();
    check('a payment naming a plan puts the shop on it',
        paid.status === 201 && after.subscription_plan === 'plan_pro',
        `status=${paid.status} plan=${after.subscription_plan}`);
    check('and flips the shop to active',
        after.subscription_status === 'active',
        `status=${after.subscription_status}`);

    // 2. A top-up with no plan extends the period without wiping the plan.
    const topUp = await req('POST', '/superadmin/revenue/payments', {
        storeId: STORE, amount: 399, currency: 'ZMW', periodDays: 30,
        reference: `${RUN}-b`,
    }, auth);
    const afterTopUp = await planOf();
    check('a top-up with no plan leaves the existing plan alone',
        topUp.status === 201 && afterTopUp.subscription_plan === 'plan_pro',
        `plan=${afterTopUp.subscription_plan}`);

    // 3. An unknown plan is refused rather than written.
    const bogus = await req('POST', '/superadmin/revenue/payments', {
        storeId: STORE, amount: 10, currency: 'ZMW',
        planId: 'plan_not_real', reference: `${RUN}-c`,
    }, auth);
    const afterBogus = await planOf();
    check('an unknown plan is rejected',
        bogus.status === 400 && afterBogus.subscription_plan === 'plan_pro',
        `status=${bogus.status} plan=${afterBogus.subscription_plan}`);

    // 4. What the billing screen actually reads: the owner's own session.
    const ownerLogin = await req('POST', '/auth/login', {
        email: `${OWNER}@test.local`, password: PASSWORD,
    });
    const ownerTok = ownerLogin.data?.token;
    const me = await req('GET', '/auth/me', undefined, { Authorization: `Bearer ${ownerTok}` });
    check('the owner session reports the paid plan, so billing can price it',
        me.data?.subscriptionPlan === 'plan_pro',
        `subscriptionPlan=${me.data?.subscriptionPlan}`);

    // 5. Billing history must survive a payment recorded by hand. It has no
    //    reference, and the mapper used to build its invoice id with
    //    `row.reference.substring(...)` — one null there threw, the endpoint
    //    answered 500, and the shop's billing panel said "No invoices yet"
    //    while its payments sat in the table.
    const noRef = await req('POST', '/superadmin/revenue/payments', {
        storeId: STORE, amount: 149, currency: 'ZMW', periodDays: 30,
        planId: 'plan_basic',
    }, auth);
    const hist = await req('GET', `/subscriptions/history/${STORE}`, undefined, {
        Authorization: `Bearer ${ownerTok}`,
    });
    check('billing history survives a payment with no reference',
        hist.status === 200 && Array.isArray(hist.data),
        `recorded=${noRef.status} history=${hist.status}`);
    check('and that payment appears in it, with an invoice id',
        Array.isArray(hist.data)
            && hist.data.some(h => Number(h.amount) === 149 && !!h.invoiceId),
        Array.isArray(hist.data) ? `rows=${hist.data.length}` : String(hist.data));

    await cleanup();
    await db.end();

    const failed = results.filter(r => !r.ok).length;
    console.log(`\n${results.length - failed}/${results.length} passed`);
    if (failed) process.exitCode = 1;
};

run().catch(async (err) => {
    console.error(err);
    await cleanup().catch(() => {});
    await db.end().catch(() => {});
    process.exitCode = 1;
});

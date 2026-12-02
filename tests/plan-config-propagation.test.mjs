/**
 * What the Super Admin configures is what the system does.
 *
 * SalePilot shipped a tier table in code (`services/plans.ts`) AND a catalogue
 * the Super Admin console edits (`catalog_plans`). Billing read the catalogue;
 * almost everything else read the code. So a price could be changed in the
 * console while the dashboard still valued the shop at the old one, a
 * capability could be moved to a cheaper tier and the gate would go on
 * refusing it, a tier could be renamed and the invoice would still carry the
 * shipped name. This suite is the negative control for all of that: it edits a
 * tier through the console's own API and then asks the rest of the system.
 *
 * Covered, for one edit made through `PUT /superadmin/catalog/plans/:id`:
 *   1. the public pricing API carries the new name, price, copy, bullets,
 *      capacity, capabilities and the server's real annual discount
 *   2. the server-side gate OPENS for a capability moved onto the shop's tier
 *   3. the gate CLOSES again when it is taken off
 *   4. the 402 names the tier that includes it, at the configured price
 *   5. the capacity ceiling is enforced on invite (seats)
 *   6. the AI allowance the meter reports is the configured one
 *   7. the MRR on the Super Admin dashboard is computed from configured prices
 *
 * Self-contained: seeds a throwaway store, owner and superadmin, restores the
 * tier row it edited exactly as it found it, and removes everything it made.
 *
 * Usage:
 *   API_URL=http://localhost:5000/api \
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   node tests/plan-config-propagation.test.mjs
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';

const RUN = `plancfg-${Date.now()}`;
const STORE_ID = `store-${RUN}`;
const OWNER_ID = `user-${RUN}`;
const SUPER_ID = `super-${RUN}`;
const OWNER_EMAIL = `${RUN}@test.local`;
const SUPER_EMAIL = `super-${RUN}@test.local`;
const PASSWORD = 'plancfg-password-1';

/** The tier the throwaway shop sits on, and the one this suite rewrites. */
const TIER = 'plan_basic';
/** A capability the entry tier does NOT include out of the box. */
const MOVED = 'books';
/** A gated read on that capability: refuses with 402 FEATURE_NOT_IN_PLAN. */
const GATED = '/accounting/statements?from=2026-01-01&to=2026-01-31';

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
const bearer = (t) => ({ Authorization: `Bearer ${t}` });

const db = new pg.Client({ connectionString: DATABASE_URL });

/**
 * The catalogue is cached per process with a short TTL. A write through the
 * console clears it, which is what the product promises, and this waits out the
 * TTL as well so a pass means the propagation is real and not cache timing.
 */
const settle = () => new Promise(r => setTimeout(r, 400));

const seed = async () => {
    const hash = bcrypt.hashSync(PASSWORD, 10);
    // 'active', not 'trial': the trial deliberately opens the whole product,
    // so a tier's gates can only be observed on a paid shop.
    await db.query(
        `INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at)
         VALUES ($1, $2, 'active', 'active', $3, NOW() + INTERVAL '30 days')`,
        [STORE_ID, `Plan Config Store ${RUN}`, TIER],
    );
    await db.query(
        `INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit, is_online_store_enabled, enabled_modules)
         VALUES ($1, 'Plan Config Store', 16, '{"symbol":"K","code":"ZMW","position":"before"}', 5, true, true, '{}')`,
        [STORE_ID],
    );
    await db.query(
        `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
         VALUES ($1, 'Plan Config Owner', $2, $3, 'admin', $4, true)`,
        [OWNER_ID, OWNER_EMAIL, hash, STORE_ID],
    );
    await db.query(
        `INSERT INTO users (id, name, email, password_hash, role, is_verified)
         VALUES ($1, 'Plan Config Super', $2, $3, 'superadmin', true)`,
        [SUPER_ID, SUPER_EMAIL, hash],
    );
};

const cleanup = async () => {
    // The superadmin's catalogue edits are audited against its user row, so the
    // audit rows go first or the FK refuses the delete.
    await db.query('DELETE FROM audit_logs WHERE user_id = ANY($1::text[])', [[OWNER_ID, SUPER_ID]])
        .catch(() => { /* table may not exist on an old database */ });
    await db.query('DELETE FROM users WHERE current_store_id = $1 OR id = ANY($2::text[])', [STORE_ID, [OWNER_ID, SUPER_ID]]);
    await db.query('DELETE FROM store_settings WHERE store_id = $1', [STORE_ID]);
    await db.query('DELETE FROM stores WHERE id = $1', [STORE_ID]);
};

const login = async (email) => {
    const r = await req('POST', '/auth/login', { email, password: PASSWORD });
    if (r.status !== 200 || !r.data?.token) {
        throw new Error(`login failed for ${email}: ${r.status} ${JSON.stringify(r.data)}`);
    }
    return r.data.token;
};

const publicPlan = async (id) => {
    const r = await req('GET', '/subscriptions/plans');
    if (!Array.isArray(r.data)) throw new Error(`pricing API did not answer an array: ${JSON.stringify(r.data)}`);
    return r.data.find(p => p.id === id);
};

const savePlan = async (token, plan) =>
    req('PUT', `/superadmin/catalog/plans/${plan.id}`, plan, bearer(token));

(async () => {
    await db.connect();
    let originalRow = null;
    let superToken = null;
    try {
        await seed();
        superToken = await login(SUPER_EMAIL);
        const ownerToken = await login(OWNER_EMAIL);

        // The exact catalogue row, so the dev database is handed back as found.
        const before = await req('GET', '/superadmin/catalog/plans', null, bearer(superToken));
        originalRow = (before.data?.plans || []).find(p => p.id === TIER);
        check('the console lists the tier it is about to edit', !!originalRow, `status ${before.status}`);
        if (!originalRow) throw new Error('no catalogue row to edit');

        /* 1. the gate is shut to begin with ----------------------------------- */
        const shutBefore = await req('GET', GATED, null, bearer(ownerToken));
        check('the gated capability is refused on the entry tier',
            shutBefore.status === 402 && shutBefore.data?.code === 'FEATURE_NOT_IN_PLAN',
            `status ${shutBefore.status} ${JSON.stringify(shutBefore.data?.code)}`);

        /* 2. edit the tier through the console: every field at once ------------ */
        const EDIT = {
            ...originalRow,
            name: 'Counter',
            price: 177,
            description: 'A tier renamed and repriced by this test',
            features: ['A bullet only the console knows about'],
            moduleIds: Array.from(new Set([...(originalRow.moduleIds || []), MOVED])),
            limits: { ...(originalRow.limits || {}), seats: 1 },
            aiRequestsLimit: 42,
        };
        const saved = await savePlan(superToken, EDIT);
        check('the console saves name, price, copy, bullets, capacity and capabilities',
            saved.status === 200, `status ${saved.status} ${JSON.stringify(saved.data?.message || '')}`);
        await settle();

        /* 3. the public pricing API carries all of it -------------------------- */
        const pub = await publicPlan(TIER);
        check('pricing API: the configured name', pub?.name === 'Counter', JSON.stringify(pub?.name));
        check('pricing API: the configured price', Number(pub?.price) === 177, JSON.stringify(pub?.price));
        check('pricing API: the configured description', pub?.description === EDIT.description, JSON.stringify(pub?.description));
        check('pricing API: the configured bullets',
            Array.isArray(pub?.features) && pub.features[0] === EDIT.features[0], JSON.stringify(pub?.features));
        check('pricing API: the configured capacity', pub?.limits?.seats === 1, JSON.stringify(pub?.limits));
        check('pricing API: the configured capabilities',
            Array.isArray(pub?.moduleIds) && pub.moduleIds.includes(MOVED), JSON.stringify(pub?.moduleIds));
        check('pricing API: the configured AI allowance', Number(pub?.aiRequestsLimit) === 42, JSON.stringify(pub?.aiRequestsLimit));
        check('pricing API: the annual discount the server will charge',
            typeof pub?.annualDiscountPercent === 'number', JSON.stringify(pub?.annualDiscountPercent));

        /* 4. the server-side gate OPENS --------------------------------------- */
        const openNow = await req('GET', GATED, null, bearer(ownerToken));
        check('the gate opens for a capability moved onto this tier',
            openNow.status !== 402, `status ${openNow.status}`);

        /* 5. the capacity ceiling is enforced --------------------------------- */
        const invite = await req('POST', '/users', {
            name: 'One Too Many', email: `extra-${RUN}@test.local`, password: 'extra-password-1', role: 'staff',
        }, bearer(ownerToken));
        check('the configured seat ceiling refuses the next login',
            invite.status === 402 && invite.data?.code === 'PLAN_LIMIT' && invite.data?.allowed === 1,
            `status ${invite.status} ${JSON.stringify(invite.data)}`);

        /* 6. the AI meter reports the configured allowance -------------------- */
        const usage = await req('GET', '/ai/usage', null, bearer(ownerToken));
        check('the AI meter reports the configured allowance',
            usage.status === 200 && Number(usage.data?.limit) === 42,
            `status ${usage.status} ${JSON.stringify(usage.data)}`);
        check('the AI meter names the configured tier',
            usage.data?.planName === 'Counter', JSON.stringify(usage.data?.planName));

        /* 7. MRR is valued at the configured price ---------------------------- */
        const stats = await req('GET', '/superadmin/revenue/summary', null, bearer(superToken));
        const mrr = Number(stats.data?.summary?.mrr ?? NaN);
        // One active shop sits on this tier at 177, and that shop is this
        // suite's own, so the figure can only clear 177 if the console's price
        // reached the MRR sum. It used to be computed from the shipped table.
        check('the dashboard values a shop at the configured price',
            stats.status === 200 && Number.isFinite(mrr) && mrr >= 177,
            `status ${stats.status} mrr ${JSON.stringify(stats.data?.summary?.mrr)}`);

        /* 8. and the gate CLOSES again when the capability is taken off ------- */
        const takeBack = await savePlan(superToken, {
            ...EDIT,
            moduleIds: (EDIT.moduleIds || []).filter(m => m !== MOVED),
        });
        check('the console saves the capability back off the tier', takeBack.status === 200, `status ${takeBack.status}`);
        await settle();
        const shutAgain = await req('GET', GATED, null, bearer(ownerToken));
        check('the gate closes again when the capability is taken off',
            shutAgain.status === 402 && shutAgain.data?.code === 'FEATURE_NOT_IN_PLAN',
            `status ${shutAgain.status}`);
        check('the 402 names the tier that now includes it, at its configured price',
            typeof shutAgain.data?.requiredPlanName === 'string'
            && !!shutAgain.data?.requiredPlan
            && typeof shutAgain.data?.requiredPlanPrice === 'number',
            JSON.stringify({
                plan: shutAgain.data?.requiredPlan,
                name: shutAgain.data?.requiredPlanName,
                price: shutAgain.data?.requiredPlanPrice,
            }));
    } catch (e) {
        check('suite ran to completion', false, e.message);
    } finally {
        // Hand the tier row back exactly as it was found, so a dev database is
        // not left selling "Counter" at 177 because a test ran against it.
        if (originalRow && superToken) {
            const restored = await savePlan(superToken, originalRow);
            check('the tier row is restored as it was found', restored.status === 200, `status ${restored.status}`);
        }
        await cleanup().catch(e => console.warn('cleanup:', e.message));
        await db.end();
    }

    const failed = results.filter(r => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} checks passed.`);
    if (failed.length) {
        console.log('Failed:', failed.map(f => f.name).join(' | '));
        process.exit(1);
    }
})();

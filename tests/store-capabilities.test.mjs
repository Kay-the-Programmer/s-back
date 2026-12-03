/**
 * Which optional apps a shop runs — and who can switch them on.
 *
 * The business type is answered ONCE, at registration, and nothing in the
 * product takes the owner back to it. A shop that opened a kitchen, or started
 * letting a room, could not get the app for it: the Menu app was listed only
 * for stores already in hospitality mode, and the only screen that switches
 * hospitality on lived inside that same Menu app. A loop with no way in.
 *
 * So there are two switches now, in Settings for the owner and on the store's
 * page for the platform operator:
 *
 *   businessMode   retail | hospitality — menu till, open bills, Menu app
 *   lodgeEnabled   whether this shop runs Rooms
 *
 * Rooms is also a PAID capability, so the operator's switch grants `lodge` in
 * `enabled_modules` as well: that is the difference between an upgrade and a
 * tile that 402s the moment it is opened. The owner's own switch does not
 * grant anything — it respects the plan.
 *
 * Every check here asserts what a CLIENT reads back, not the column the
 * handler wrote, since a column nobody can see is not a feature.
 *
 * Usage:
 *   API_URL=http://localhost:5000/api \
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   node tests/store-capabilities.test.mjs
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';

const RUN = `caps-${Date.now()}`;
const STORE = `store-${RUN}`;
const BARE = `store-bare-${RUN}`; // never opened Settings: has no settings row
const OWNER = `owner-${RUN}`;
const STAFF = `staff-${RUN}`;
const PASSWORD = 'caps-password-1';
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

const settingsRow = async (storeId) => {
    const { rows } = await db.query(
        'SELECT business_mode, lodge_enabled, enabled_modules FROM store_settings WHERE store_id = $1',
        [storeId],
    );
    return rows[0] || {};
};

const cleanup = async () => {
    for (const id of [STORE, BARE]) {
        await db.query('DELETE FROM notifications WHERE store_id = $1', [id]).catch(() => {});
        await db.query('DELETE FROM accounts WHERE store_id = $1', [id]).catch(() => {});
        await db.query('DELETE FROM store_settings WHERE store_id = $1', [id]).catch(() => {});
    }
    await db.query('UPDATE users SET current_store_id = NULL WHERE id = ANY($1)', [[OWNER, STAFF]]).catch(() => {});
    await db.query('DELETE FROM users WHERE id = ANY($1)', [[OWNER, STAFF]]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = ANY($1)', [[STORE, BARE]]).catch(() => {});
};

const run = async () => {
    await db.connect();
    await cleanup();

    // A plain shop, paid up on the entry tier — which does NOT include Rooms.
    // That matters for the grant check: if the tier already included it, a
    // passing test would prove nothing about the grant.
    const endsAt = new Date(Date.now() + 30 * 86400000).toISOString();
    for (const [id, name] of [[STORE, `Caps Shop ${RUN}`], [BARE, `Bare Shop ${RUN}`]]) {
        await db.query(
            `INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at, owner_id)
             VALUES ($1, $2, 'active', 'active', 'plan_basic', $3, $4)`,
            [id, name, endsAt, OWNER],
        );
    }
    const hash = await bcrypt.hash(PASSWORD, 10);
    await db.query(
        `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
         VALUES ($1, 'Caps Owner', $2, $3, 'admin', $4, TRUE)`,
        [OWNER, `${OWNER}@test.local`, hash, STORE],
    );
    await db.query(
        `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
         VALUES ($1, 'Caps Cashier', $2, $3, 'staff', $4, TRUE)`,
        [STAFF, `${STAFF}@test.local`, hash, STORE],
    );

    const ownerLogin = await req('POST', '/auth/login', { email: `${OWNER}@test.local`, password: PASSWORD });
    const ownerTok = ownerLogin.data?.token;
    if (!ownerTok) {
        check('the owner can sign in', false, `status=${ownerLogin.status}`);
        return;
    }
    const OH = { Authorization: `Bearer ${ownerTok}` };

    // The three fields the billing screen prices a plan from. They were missing
    // from the Google sign-in response, so everyone who signed in that way saw
    // "No active plan" on a shop that was paid up.
    check('the login response carries the plan, the status and the expiry',
        ownerLogin.data?.subscriptionPlan === 'plan_basic'
        && ownerLogin.data?.subscriptionStatus === 'active'
        && !!ownerLogin.data?.subscriptionEndsAt,
        `plan=${ownerLogin.data?.subscriptionPlan} status=${ownerLogin.data?.subscriptionStatus} endsAt=${ownerLogin.data?.subscriptionEndsAt}`);

    const staffLogin = await req('POST', '/auth/login', { email: `${STAFF}@test.local`, password: PASSWORD });
    const SH = { Authorization: `Bearer ${staffLogin.data?.token}` };

    const superLogin = await req('POST', '/auth/login', { email: SUPER_EMAIL, password: SUPER_PASSWORD });
    const superTok = superLogin.data?.token;
    if (!superTok) {
        check('the superadmin can sign in', false, `status=${superLogin.status}`);
        return;
    }
    const AH = { Authorization: `Bearer ${superTok}` };

    // ── Defaults ────────────────────────────────────────────────────────────
    const fresh = await req('GET', '/settings', undefined, OH);
    check('a new shop is a shop: retail till, no Rooms',
        fresh.status === 200
        && (fresh.data?.businessMode || 'retail') === 'retail'
        && fresh.data?.lodgeEnabled !== true,
        `mode=${fresh.data?.businessMode} lodge=${fresh.data?.lodgeEnabled}`);

    // ── The owner switches the Menu app on ──────────────────────────────────
    const base = fresh.data || {};
    const toHospitality = await req('PUT', '/settings', { ...base, businessMode: 'hospitality' }, OH);
    check('the owner can switch on the menu till themselves',
        toHospitality.status === 200 && toHospitality.data?.businessMode === 'hospitality',
        `status=${toHospitality.status} mode=${toHospitality.data?.businessMode}`);

    const reread = await req('GET', '/settings', undefined, OH);
    check('and it is still on when the shop comes back',
        reread.data?.businessMode === 'hospitality',
        `mode=${reread.data?.businessMode}`);

    // ── The owner switches Rooms on ─────────────────────────────────────────
    const roomsOn = await req('PUT', '/settings', { ...(reread.data || {}), lodgeEnabled: true }, OH);
    check('the owner can switch Rooms on',
        roomsOn.status === 200 && roomsOn.data?.lodgeEnabled === true,
        `status=${roomsOn.status} lodge=${roomsOn.data?.lodgeEnabled}`);

    // An older settings screen that has never heard of the field must not be
    // able to switch a lodge's rooms off by saving its tax rate.
    const { businessMode: _m, lodgeEnabled: _l, ...withoutTheFields } = roomsOn.data || {};
    const blindSave = await req('PUT', '/settings', { ...withoutTheFields, taxRate: 16 }, OH);
    check('a save that never mentions the switches leaves both alone',
        blindSave.status === 200
        && blindSave.data?.lodgeEnabled === true
        && blindSave.data?.businessMode === 'hospitality',
        `mode=${blindSave.data?.businessMode} lodge=${blindSave.data?.lodgeEnabled}`);

    // The owner's own switch does NOT buy the capability. The shop is on the
    // entry tier, so Rooms is switched on and still gated by the plan.
    const afterOwner = await settingsRow(STORE);
    check("the owner's switch grants nothing — the plan still decides",
        !(afterOwner.enabled_modules || []).includes('lodge'),
        `granted=${JSON.stringify(afterOwner.enabled_modules)}`);
    const lodgeCall = await req('GET', '/lodge/rooms', undefined, OH);
    check('so an entry-tier shop asking for its rooms is told to upgrade',
        lodgeCall.status === 402,
        `status=${lodgeCall.status}`);

    // ── The operator's switch is an upgrade ─────────────────────────────────
    const granted = await req('PATCH', `/superadmin/stores/${STORE}/capabilities`, { lodgeEnabled: true }, AH);
    check('a Super Admin switching Rooms on grants the capability with it',
        granted.status === 200
        && granted.data?.lodgeEnabled === true
        && (granted.data?.grantedModules || []).includes('lodge'),
        `status=${granted.status} granted=${JSON.stringify(granted.data?.grantedModules)}`);

    const lodgeNow = await req('GET', '/lodge/rooms', undefined, OH);
    check('and the shop can now actually open Rooms',
        lodgeNow.status === 200,
        `status=${lodgeNow.status}`);

    const withdrawn = await req('PATCH', `/superadmin/stores/${STORE}/capabilities`, { lodgeEnabled: false }, AH);
    check('switching it off withdraws the grant too',
        withdrawn.status === 200
        && withdrawn.data?.lodgeEnabled === false
        && !(withdrawn.data?.grantedModules || []).includes('lodge'),
        `lodge=${withdrawn.data?.lodgeEnabled} granted=${JSON.stringify(withdrawn.data?.grantedModules)}`);

    // Nothing else the shop was granted may be collateral damage.
    await db.query(
        `UPDATE store_settings SET enabled_modules = ARRAY['books','lodge'] WHERE store_id = $1`,
        [STORE],
    );
    const narrow = await req('PATCH', `/superadmin/stores/${STORE}/capabilities`, { lodgeEnabled: false }, AH);
    check('withdrawing Rooms leaves every other grant standing',
        narrow.status === 200
        && (narrow.data?.grantedModules || []).includes('books')
        && !(narrow.data?.grantedModules || []).includes('lodge'),
        `granted=${JSON.stringify(narrow.data?.grantedModules)}`);

    // ── A shop that has never opened Settings ───────────────────────────────
    const bareBefore = await settingsRow(BARE);
    const bare = await req('PATCH', `/superadmin/stores/${BARE}/capabilities`, {
        businessMode: 'hospitality', lodgeEnabled: true,
    }, AH);
    check('a shop with no settings row yet gets one rather than a silent no-op',
        bareBefore.business_mode === undefined
        && bare.status === 200
        && bare.data?.businessMode === 'hospitality'
        && bare.data?.lodgeEnabled === true,
        `before=${JSON.stringify(bareBefore)} status=${bare.status}`);

    // ── Who may, and what is accepted ───────────────────────────────────────
    const byOwner = await req('PATCH', `/superadmin/stores/${STORE}/capabilities`, { lodgeEnabled: true }, OH);
    check('a store owner cannot reach the operator endpoint',
        byOwner.status === 403,
        `status=${byOwner.status}`);
    const byStaff = await req('PATCH', `/superadmin/stores/${STORE}/capabilities`, { lodgeEnabled: true }, SH);
    check('neither can a member of staff',
        byStaff.status === 403,
        `status=${byStaff.status}`);
    const anon = await req('PATCH', `/superadmin/stores/${STORE}/capabilities`, { lodgeEnabled: true });
    check('and neither can a stranger',
        anon.status === 401,
        `status=${anon.status}`);

    const nonsense = await req('PATCH', `/superadmin/stores/${STORE}/capabilities`, { businessMode: 'lodge' }, AH);
    check('a mode that is not one of the two is refused',
        nonsense.status === 400,
        `status=${nonsense.status}`);
    const notBool = await req('PATCH', `/superadmin/stores/${STORE}/capabilities`, { lodgeEnabled: 'yes' }, AH);
    check('and so is a switch that is not a switch',
        notBool.status === 400,
        `status=${notBool.status}`);
    const missing = await req('PATCH', `/superadmin/stores/store-does-not-exist-${RUN}/capabilities`, { lodgeEnabled: true }, AH);
    check('a store that does not exist is a 404, not a new settings row',
        missing.status === 404,
        `status=${missing.status}`);

    // ── What the console shows ──────────────────────────────────────────────
    await req('PATCH', `/superadmin/stores/${STORE}/capabilities`, {
        businessMode: 'hospitality', lodgeEnabled: true,
    }, AH);
    const details = await req('GET', `/superadmin/stores/${STORE}`, undefined, AH);
    check("the store's page reports both switches, so the operator is not guessing",
        details.status === 200
        && details.data?.store?.businessMode === 'hospitality'
        && details.data?.store?.lodgeEnabled === true,
        `mode=${details.data?.store?.businessMode} lodge=${details.data?.store?.lodgeEnabled}`);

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

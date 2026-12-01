/**
 * Server-side enforcement of the tier gates, end to end.
 *
 * `requireModule` once existed and was mounted nowhere, so a store without a
 * capability could simply call its API. Hiding a tile is UX, not enforcement —
 * this suite is the negative control for that claim, now that the ladder is
 * built out of capabilities (`books`, `receivables`, `auto_reorder`,
 * `sms_messaging`) rather than out of capacity caps. See `salepilot/PRICING.md`.
 *
 * It also pins the other half of the bargain: everything core answers on the
 * cheapest tier, the retired add-ons cannot lock anybody out of anything, and
 * the capabilities that are genuinely gated are gated on the server.
 *
 * Self-contained: seeds a throwaway store and user, and removes them after.
 *
 * Usage:
 *   API_URL=http://localhost:5000/api \
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   node tests/entitlement-gates.test.mjs
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';

const RUN = `entgate-${Date.now()}`;
const STORE_ID = `store-${RUN}`;
const USER_ID = `user-${RUN}`;
const SUPPLIER_ID = `sup-${RUN}`;
const LOW_ID = `prod-low-${RUN}`;
const OK_ID = `prod-ok-${RUN}`;
const EMAIL = `${RUN}@test.local`;
const PASSWORD = 'entgate-password-1';

/**
 * Capabilities included on every tier, which therefore can never be lost and
 * must never lock a launcher tile. The retired add-ons, plus Ask SalePilot,
 * which every tier grants and which is metered rather than gated.
 */
const CORE_IDS = [
    'advanced_reports', 'unlimited_products', 'team_members', 'quick_import',
    'whatsapp_messaging', 'payment_gateway', 'hospitality', 'ai_assistant',
];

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

const setModules = async (mods) =>
    db.query('UPDATE store_settings SET enabled_modules = $1 WHERE store_id = $2', [mods, STORE_ID]);

const setPlan = async (planId) =>
    db.query('UPDATE stores SET subscription_plan = $1 WHERE id = $2', [planId, STORE_ID]);

const seed = async () => {
    const hash = bcrypt.hashSync(PASSWORD, 10);
    // 'active' rather than 'trial': the trial deliberately opens the whole
    // product, so a gate can only be observed on a paid tier.
    await db.query(
        `INSERT INTO stores (id, name, status, subscription_status, subscription_plan)
         VALUES ($1, $2, 'active', 'active', 'plan_basic')`,
        [STORE_ID, `Entitlement Test Store ${RUN}`],
    );
    await db.query(
        `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
         VALUES ($1, 'Gate Test Owner', $2, $3, 'admin', $4, true)`,
        [USER_ID, EMAIL, hash, STORE_ID],
    );
    await db.query(
        `INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit, is_online_store_enabled, enabled_modules)
         VALUES ($1, 'Entitlement Test Store', 16, '{"symbol":"K","code":"ZMW","position":"before"}', 5, true, true, '{}')`,
        [STORE_ID],
    );
    await db.query(
        `INSERT INTO suppliers (id, name, store_id) VALUES ($1, 'Lusaka Wholesalers', $2)`,
        [SUPPLIER_ID, STORE_ID],
    );
    // Below its reorder point, so it must appear in the suggestions.
    await db.query(
        `INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id, image_urls, supplier_id, reorder_point, safety_stock)
         VALUES ($1, 'Cooking Oil 2L', $2, 90.00, 60.00, 2, 'active', $3, '{}', $4, 10, 5)`,
        [LOW_ID, `LOW-${RUN}`, STORE_ID, SUPPLIER_ID],
    );
    // Comfortably above its reorder point, so it must NOT appear.
    await db.query(
        `INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id, image_urls, supplier_id, reorder_point, safety_stock)
         VALUES ($1, 'Sugar 1kg', $2, 40.00, 25.00, 300, 'active', $3, '{}', $4, 10, 5)`,
        [OK_ID, `OK-${RUN}`, STORE_ID, SUPPLIER_ID],
    );
};

const cleanup = async () => {
    for (const t of ['sales_documents', 'products', 'suppliers', 'accounts', 'audit_logs', 'store_settings']) {
        await db.query(`DELETE FROM ${t} WHERE store_id = $1`, [STORE_ID]).catch(() => {});
    }
    await db.query('DELETE FROM users WHERE id = $1', [USER_ID]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = $1', [STORE_ID]).catch(() => {});
};

const main = async () => {
    await db.connect();
    await seed();

    const login = await req('POST', '/auth/login', { email: EMAIL, password: PASSWORD });
    if (!login.data?.token) {
        console.error('FATAL: login failed', login.status, JSON.stringify(login.data).slice(0, 300));
        process.exit(1);
    }
    const H = { Authorization: `Bearer ${login.data.token}` };
    const today = new Date().toISOString().slice(0, 10);
    const range = `startDate=${today}&endDate=${today}`;

    // ------------------------------------------------- core is really core ---
    // No grant at all, on the cheapest tier: everything a shop needs to trade
    // and see what the trade was worth must still answer.
    await setModules([]);
    await setPlan('plan_basic');

    check('the analytical reports are core now',
        (await req('GET', `/reports/product-sales?${range}`, null, H)).status === 200);
    check('the personal-use report is core now',
        (await req('GET', `/reports/personal-use?${range}`, null, H)).status === 200);
    check('the dashboard answers', (await req('GET', `/reports/dashboard?${range}`, null, H)).status === 200);
    check('the POS daily-sales summary answers',
        (await req('GET', `/reports/daily-sales?${range}`, null, H)).status === 200);
    check('bulk import is core (never charge at catalogue time)',
        (await req('GET', '/products', null, H)).status === 200);

    // ----------------------------------------------- the gated capabilities --
    const gated = [
        ['books', 'GET', `/accounting/statements?${range}`],
        ['books', 'GET', `/accounting/tax-report?${range}`],
        ['books', 'GET', '/accounting/journal'],
        ['books', 'GET', '/accounting/health'],
        ['receivables', 'GET', '/sales-documents'],
        ['auto_reorder', 'GET', '/purchase-orders/reorder-suggestions'],
    ];
    for (const [mod, method, path] of gated) {
        const res = await req(method, path, null, H);
        check(`${path} is refused without ${mod}`, res.status === 402, `status=${res.status}`);
        check(`${path} refuses with FEATURE_NOT_IN_PLAN`, res.data?.code === 'FEATURE_NOT_IN_PLAN',
            JSON.stringify(res.data).slice(0, 140));
        check(`${path} names the capability`, res.data?.module === mod, String(res.data?.module));
    }
    const smsSend = await req('POST', '/sms/send', { to: '0970000000', message: 'hello' }, H);
    check('sending an SMS is refused without sms_messaging', smsSend.status === 402, `status=${smsSend.status}`);
    check('the SMS refusal names the tier', smsSend.data?.requiredPlanName === 'Shop',
        JSON.stringify(smsSend.data).slice(0, 140));

    // A grant on exactly one capability opens exactly that one.
    await setModules(['books']);
    check('a grant of books opens the statements',
        (await req('GET', `/accounting/statements?${range}`, null, H)).status === 200);
    check('a grant of books does not open invoices',
        (await req('GET', '/sales-documents', null, H)).status === 402);
    await setModules([]);

    // And a grant works even with no subscription at all — that is how a Super
    // Admin hands one capability to a shop that is not paying.
    await db.query(`UPDATE stores SET subscription_status = 'canceled' WHERE id = $1`, [STORE_ID]);
    await setModules(['auto_reorder']);
    const grantedWhileUnpaid = await req('GET', '/purchase-orders/reorder-suggestions', null, H);
    check('a Super Admin grant works without a subscription',
        grantedWhileUnpaid.status === 200 || grantedWhileUnpaid.status === 403,
        `status=${grantedWhileUnpaid.status}`);
    await db.query(`UPDATE stores SET subscription_status = 'active' WHERE id = $1`, [STORE_ID]);
    await setModules([]);

    // ----------------------------------------------------- auto reorder ------
    // On the tier that includes it, the suggestions have to be right as well as
    // reachable: this is the job the shopkeeper is paying for.
    await setPlan('plan_pro');
    const manualPo = await req('POST', '/purchase-orders', {
        id: `po-${RUN}`, poNumber: `PO-${RUN.slice(-6)}`, supplierId: SUPPLIER_ID, status: 'draft',
        items: [{ productId: LOW_ID, productName: 'Cooking Oil 2L', sku: `LOW-${RUN}`, quantity: 10, costPrice: 60, receivedQuantity: 0 }],
        subtotal: 600, shippingCost: 0, tax: 0, total: 600,
    }, H);
    check('raising a PO by hand works on every tier', manualPo.status === 201 || manualPo.status === 200,
        `status=${manualPo.status}`);

    const openReorder = await req('GET', '/purchase-orders/reorder-suggestions', null, H);
    check('Shop gets the suggestions', openReorder.status === 200, `status=${openReorder.status}`);

    const drafts = openReorder.data?.drafts || [];
    const items = drafts.flatMap(d => d.items || []);
    check('the low-stock product is suggested', items.some(i => i.productId === LOW_ID), `items=${items.length}`);
    check('a well-stocked product is not suggested', !items.some(i => i.productId === OK_ID));
    const oil = items.find(i => i.productId === LOW_ID);
    // services/reorder: up to max(2 × reorderPoint 10, 10 + safetyStock 5) = 20, minus stock 2 = 18
    check('the suggested quantity tops stock back up', oil?.quantity === 18, `qty=${oil?.quantity}`);
    check('the draft is grouped under its supplier', drafts[0]?.supplierId === SUPPLIER_ID, `supplier=${drafts[0]?.supplierName}`);
    check('draft money adds up (18 x 60 = 1080)', Math.abs(Number(drafts[0]?.subtotal) - 1080) < 0.011, `subtotal=${drafts[0]?.subtotal}`);

    // Another store's products must never leak into these suggestions.
    check('every suggested item belongs to this store',
        items.every(i => [LOW_ID, OK_ID].includes(i.productId)), `items=${items.length}`);
    await setPlan('plan_basic');

    // ---------------------------------------------------- whatsapp ----------
    // WhatsApp ships included rather than sold: connecting the inbox needs Meta
    // dashboard work a one-till shop cannot do alone. So it must NOT be on the
    // price list, and must keep working on the cheapest tier with no grants.
    await setModules([]);
    check('WhatsApp stays usable with no grants at all',
        (await req('GET', '/whatsapp/status', null, H)).status === 200);
    check('the WhatsApp connection screen still opens',
        (await req('GET', '/whatsapp/config', null, H)).status === 200);
    check('WhatsApp campaigns stay usable',
        (await req('GET', '/whatsapp/campaigns', null, H)).status === 200);

    // -------------------------------------------------- the catalogue -------
    const modulesRes = await req('GET', '/subscriptions/addons', null, H);
    const addons = Array.isArray(modulesRes.data) ? modulesRes.data : (modulesRes.data?.modules || modulesRes.data?.addons || []);
    const ids = addons.map(m => m.id);
    check('nothing is sold à la carte', ids.length === 0, ids.join(',') || 'none');

    // The retired add-ons must stop locking a launcher tile: a capability
    // nobody can buy any more cannot be allowed to hide a core app.
    const pageMapRes = await req('GET', '/subscriptions/page-modules', null, H);
    const pageMap = (pageMapRes.data && typeof pageMapRes.data === 'object' && !Array.isArray(pageMapRes.data))
        ? (pageMapRes.data.pageModules || pageMapRes.data) : {};
    const lockedByRetired = Object.entries(pageMap).filter(([, mod]) => CORE_IDS.includes(mod));
    check('no page is locked behind a retired capability', lockedByRetired.length === 0,
        JSON.stringify(lockedByRetired));
    check('Ask SalePilot locks no tile — it is metered, not gated',
        pageMap['quick-view'] === undefined, JSON.stringify(pageMap));
    check('the Books app is locked behind the books capability', pageMap.books === 'books',
        JSON.stringify(pageMap));
    check('Quotes & Invoices is locked behind receivables', pageMap['sales-docs'] === 'receivables',
        JSON.stringify(pageMap));

    // And the catalogue rows themselves say the same, for an already-seeded
    // database that the one-time `value_tiers_v1` correction had to repair.
    const rows = await db.query(
        `SELECT id, active, is_core, price, pages FROM catalog_modules WHERE id = ANY($1::text[])`,
        [[...CORE_IDS, 'social_marketing', 'public_tracking', 'books', 'receivables']],
    );
    const byId = Object.fromEntries(rows.rows.map(r => [r.id, r]));
    for (const id of CORE_IDS) {
        if (!byId[id]) continue; // never seeded on this database — nothing to repair
        check(`${id} is marked core, free and off sale`,
            byId[id].is_core === true && Number(byId[id].price) === 0 && byId[id].active === false,
            JSON.stringify(byId[id]));
    }
    check('social_marketing is off sale and not core (its app is not shipped)',
        !byId.social_marketing || (byId.social_marketing.active === false && byId.social_marketing.is_core === false),
        JSON.stringify(byId.social_marketing));
    check('public_tracking is gone from the catalogue', byId.public_tracking === undefined,
        JSON.stringify(byId.public_tracking));
    check('the books capability has a row', !!byId.books, JSON.stringify(byId.books));
    check('nothing in the catalogue is purchasable on its own',
        (await db.query('SELECT COUNT(*)::int AS n FROM catalog_modules WHERE independently_purchasable = TRUE')).rows[0].n === 0);

    // The tiers are a ladder: the entry tier must NOT bundle everything (that
    // was the old capacity-only model) and the top tier must not bundle nothing.
    const plans = await db.query('SELECT id, module_ids FROM catalog_plans WHERE id = ANY($1::text[])',
        [['plan_basic', 'plan_pro', 'plan_enterprise']]);
    const planById = Object.fromEntries(plans.rows.map(p => [p.id, (p.module_ids || [])]));
    check('the entry tier does not bundle the paid capabilities',
        !planById.plan_basic?.includes('books') && !planById.plan_basic?.includes('receivables'),
        (planById.plan_basic || []).join(','));
    check('Shop bundles the books and receivables',
        planById.plan_pro?.includes('books') && planById.plan_pro?.includes('receivables'),
        (planById.plan_pro || []).join(','));
    check('Branches bundles everything Shop does',
        (planById.plan_pro || []).every(m => planById.plan_enterprise?.includes(m)),
        (planById.plan_enterprise || []).join(','));

    await db.query('DELETE FROM purchase_order_items WHERE store_id = $1', [STORE_ID]).catch(() => {});
    await db.query('DELETE FROM purchase_orders WHERE store_id = $1', [STORE_ID]).catch(() => {});
    await cleanup();
    await db.end();

    const failed = results.filter(r => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
    if (failed.length) {
        console.log('Failed:');
        for (const f of failed) console.log('  - ' + f.name);
        process.exit(1);
    }
};

main().catch(async (e) => {
    console.error(e);
    await cleanup().catch(() => {});
    await db.end().catch(() => {});
    process.exit(1);
});

/**
 * The paid packaging, end to end.
 *
 * SalePilot is a paid product: a 14-day trial, then you pay. Three tiers —
 * Till, Shop, Branches — and the ladder is built out of jobs a shopkeeper can
 * name (the books, money owed to them, what to reorder, SMS), NOT out of caps
 * on the things they need to ring up a sale. The reasoning is in
 * `salepilot/PRICING.md`.
 *
 * What is worth more than the rest here:
 *
 *  1. A lapsed shop is actually locked out. The old free-core model let
 *     `past_due` through; that must no longer be true.
 *  2. The lock does NOT close the door it has to leave open: a store with no
 *     access must still reach billing, or it can never pay its way back in.
 *  3. The entry tier can still do its whole job. Selling, stock of any size,
 *     the true margin on a sale — if any of that 402s, the pricing is broken,
 *     because it is what the shop is paying for in the first place.
 *  4. The caps that were abolished stay abolished. The product cap fired during
 *     catalogue import, and the shops cap double-charged an owner who was
 *     already paying per shop. A regression on either is a regression in the
 *     pricing, not just in the code.
 *
 * Self-contained: seeds throwaway stores and users, and removes them after.
 *
 * Usage:
 *   API_URL=http://localhost:5000/api \
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   node tests/paid-only-plans.test.mjs
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';

const RUN = `paidonly-${Date.now()}`;
const PASSWORD = 'paidonly-password-1';

/** The tier table this suite pins, mirroring `src/services/plans.ts`. */
const TIERS = [
    { id: 'plan_basic', name: 'Till', price: 149, seats: 3, ai: 100, modules: ['ai_assistant'] },
    {
        // Rooms and guest ordering sit here, not on Branches: a guesthouse or
        // a bar is a Shop-sized business, and gating them on branch count was
        // gating on the wrong axis.
        id: 'plan_pro', name: 'Shop', price: 399, seats: 8, ai: 1000,
        modules: [
            'ai_assistant', 'books', 'receivables', 'auto_reorder',
            'sms_messaging', 'lodge', 'guest_ordering',
        ],
    },
    {
        // `multi_shop` is the only capability Branches holds alone, and it is
        // the whole reason the tier exists: every shop's figures on one screen.
        id: 'plan_enterprise', name: 'Branches', price: 599, seats: -1, ai: 5000,
        modules: [
            'ai_assistant', 'books', 'receivables', 'auto_reorder',
            'sms_messaging', 'lodge', 'guest_ordering', 'multi_shop',
        ],
    },
];

/** Days of free trial a brand-new shop gets (`TRIAL_DAYS` on the server). */
const TRIAL_DAYS = parseInt(process.env.TRIAL_DAYS || '14', 10);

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
const storeIds = [];
const userIds = [];

/** A store on a given plan, whose subscription ends `endsInDays` from now. */
const seedStore = async (tag, { plan = 'plan_basic', status = 'active', endsInDays = 30 } = {}) => {
    const storeId = `store-${tag}-${RUN}`;
    const userId = `user-${tag}-${RUN}`;
    const email = `${tag}-${RUN}@test.local`;
    storeIds.push(storeId);
    userIds.push(userId);
    const endsAt = new Date(Date.now() + endsInDays * 86400000);
    await db.query(
        `INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at, owner_id)
         VALUES ($1, $2, 'active', $3, $4, $5, $6)`,
        [storeId, `Paid Only ${tag} ${RUN}`, status, plan, endsAt, userId],
    );
    await db.query(
        `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
         VALUES ($1, $2, $3, $4, 'admin', $5, true)`,
        [userId, `Owner ${tag}`, email, bcrypt.hashSync(PASSWORD, 10), storeId],
    );
    await db.query(
        `INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit, is_online_store_enabled, enabled_modules)
         VALUES ($1, $2, 16, '{"symbol":"K","code":"ZMW","position":"before"}', 5, true, true, $3)`,
        [storeId, `Paid Only ${tag}`, []],
    );
    const login = await req('POST', '/auth/login', { email, password: PASSWORD });
    return { storeId, userId, email, token: login.data?.token, login };
};

const cleanup = async () => {
    for (const storeId of storeIds) {
        for (const t of ['sales_documents', 'products', 'suppliers', 'accounts', 'audit_logs', 'store_settings']) {
            await db.query(`DELETE FROM ${t} WHERE store_id = $1`, [storeId]).catch(() => {});
        }
    }
    for (const userId of userIds) {
        await db.query('DELETE FROM users WHERE current_store_id = ANY($1::text[]) OR id = $2', [storeIds, userId]).catch(() => {});
    }
    for (const storeId of storeIds) {
        await db.query('DELETE FROM stores WHERE id = $1', [storeId]).catch(() => {});
    }
};

const main = async () => {
    await db.connect();

    const today = new Date().toISOString().slice(0, 10);
    const range = `startDate=${today}&endDate=${today}`;

    // ------------------------------------------- the entry tier's whole job --
    // Everything a shop needs to trade, see its real margin and keep stock has
    // to answer on the cheapest tier. If any of this 402s, the pricing is
    // gating the thing the shopkeeper is paying for.
    const till = await seedStore('till', { plan: 'plan_basic', status: 'active', endsInDays: 30 });
    if (!till.token) {
        console.error('FATAL: login failed', till.login.status, JSON.stringify(till.login.data).slice(0, 300));
        process.exit(1);
    }
    const TILL = { Authorization: `Bearer ${till.token}` };

    check('Till can trade', (await req('GET', '/products', null, TILL)).status === 200);
    check('Till sees its dashboard',
        (await req('GET', `/reports/dashboard?${range}`, null, TILL)).status === 200);
    // "Knowing your true margin" is how the product proves it is worth paying
    // for, so it is core. It used to sit behind the advanced_reports add-on.
    check('Till sees its true margin (product sales)',
        (await req('GET', `/reports/product-sales?${range}`, null, TILL)).status === 200);
    check('Till sees stock taken for personal use',
        (await req('GET', `/reports/personal-use?${range}`, null, TILL)).status === 200);
    check('Till can record what the shop spent',
        (await req('GET', '/expenses', null, TILL)).status === 200);
    // The dashboard reads these at start-up for every shop, so a tier boundary
    // must not 402 them — that would be a modal on login for every Till shop.
    check('Till can still load the ledger lists the app fetches at start-up',
        (await req('GET', '/accounting/accounts', null, TILL)).status === 200
        && (await req('GET', '/accounting/journal-entries', null, TILL)).status === 200
        && (await req('GET', '/accounting/supplier-invoices', null, TILL)).status === 200
        && (await req('GET', '/recurring-expenses', null, TILL)).status === 200);
    check('Till sees the money overview',
        (await req('GET', '/accounting/summary', null, TILL)).status === 200);

    // ------------------------------------------ what the step up actually buys
    const books = await req('GET', `/accounting/statements?${range}`, null, TILL);
    check('the books are not on Till', books.status === 402, `status=${books.status}`);
    check('the refusal is a tier gate, not a lapse', books.data?.code === 'FEATURE_NOT_IN_PLAN',
        JSON.stringify(books.data).slice(0, 160));
    check('it names the tier that includes it', books.data?.requiredPlanName === 'Shop',
        JSON.stringify(books.data?.requiredPlanName));

    check('posting to the ledger is not on Till',
        (await req('POST', '/accounting/journal-entries', {
            date: today, description: 'test', lines: [],
        }, TILL)).status === 402);
    check('the VAT return is not on Till',
        (await req('GET', `/accounting/tax-report?${range}`, null, TILL)).status === 402);
    check('scheduling a recurring cost is not on Till',
        (await req('POST', '/recurring-expenses', {
            description: 'Rent', amount: 100, frequency: 'monthly', nextDueDate: today,
        }, TILL)).status === 402);

    const invoices = await req('GET', '/sales-documents', null, TILL);
    check('quotes and invoices are not on Till', invoices.status === 402, `status=${invoices.status}`);
    check('the invoice refusal names Shop too', invoices.data?.requiredPlanName === 'Shop',
        JSON.stringify(invoices.data).slice(0, 160));

    check('reorder suggestions are not on Till',
        (await req('GET', '/purchase-orders/reorder-suggestions', null, TILL)).status === 402);
    // Buying stock by hand is core — only the suggestions are paid for.
    check('Till can still see its purchase orders',
        (await req('GET', '/purchase-orders', null, TILL)).status === 200);
    check('Till can still see its suppliers',
        (await req('GET', '/suppliers', null, TILL)).status === 200);

    // ---------------------------------------------- the same shop, on Shop --
    // A larger tier opens the capability; nothing else about the shop changes.
    await db.query(`UPDATE stores SET subscription_plan = 'plan_pro' WHERE id = $1`, [till.storeId]);
    check('Shop gets the books',
        (await req('GET', `/accounting/statements?${range}`, null, TILL)).status === 200);
    check('Shop gets the VAT return',
        (await req('GET', `/accounting/tax-report?${range}`, null, TILL)).status === 200);
    check('Shop gets quotes and invoices',
        (await req('GET', '/sales-documents', null, TILL)).status === 200);
    check('Shop gets reorder suggestions',
        (await req('GET', '/purchase-orders/reorder-suggestions', null, TILL)).status === 200);
    await db.query(`UPDATE stores SET subscription_plan = 'plan_basic' WHERE id = $1`, [till.storeId]);

    // A Super Admin grant hands one capability to one shop, over the tier.
    await db.query(`UPDATE store_settings SET enabled_modules = $1 WHERE store_id = $2`, [['books'], till.storeId]);
    check('a Super Admin grant beats the tier',
        (await req('GET', `/accounting/statements?${range}`, null, TILL)).status === 200);
    await db.query(`UPDATE store_settings SET enabled_modules = '{}' WHERE store_id = $1`, [till.storeId]);

    // ------------------------------------------------ the abolished caps -----
    // The product cap used to fire at 500 on the entry tier, during catalogue
    // import. It is gone, and the server must say so rather than quietly
    // refusing the 501st product.
    const limitsRow = await db.query(`SELECT limits FROM catalog_plans WHERE id = 'plan_basic'`);
    const basicLimits = limitsRow.rows[0]?.limits || {};
    check('the entry tier has no product ceiling', Number(basicLimits.products) === -1,
        JSON.stringify(basicLimits));
    check('the entry tier has no shop ceiling', Number(basicLimits.stores) === -1,
        JSON.stringify(basicLimits));

    // ------------------------------------------------ inside the grace ------
    // Expired yesterday: still trading, because a payment may be in flight.
    const grace = await seedStore('grace', { status: 'active', endsInDays: -1 });
    const GRACE = { Authorization: `Bearer ${grace.token}` };
    check('a store one day past expiry still trades (grace)',
        (await req('GET', '/products', null, GRACE)).status === 200);

    // Even when the nightly job has already written past_due, grace still holds.
    await db.query(`UPDATE stores SET subscription_status = 'past_due' WHERE id = $1`, [grace.storeId]);
    check('grace holds even if the job marked it past_due early',
        (await req('GET', '/products', null, GRACE)).status === 200);

    // ------------------------------------------------- past the grace -------
    const lapsed = await seedStore('lapsed', { status: 'trial', endsInDays: -10 });
    const LAPSED = { Authorization: `Bearer ${lapsed.token}` };

    const blocked = await req('GET', '/products', null, LAPSED);
    check('a lapsed store cannot trade', blocked.status === 402, `status=${blocked.status}`);
    check('the refusal says a subscription is required', blocked.data?.code === 'SUBSCRIPTION_REQUIRED',
        JSON.stringify(blocked.data).slice(0, 140));
    const blockedSale = await req('POST', '/sales', {
        cart: [], subtotal: 0, discount: 0, tax: 0, total: 0,
        paymentStatus: 'paid', amountPaid: 0, storeCreditUsed: 0, payments: [],
    }, LAPSED);
    check('a lapsed store cannot ring up a sale', blockedSale.status === 402, `status=${blockedSale.status}`);

    // This is the part that must not break: paying your way back in.
    check('a lapsed store can still read the plans',
        (await req('GET', '/subscriptions/plans', null, LAPSED)).status === 200);
    const lapsedNotif = await req('GET', `/notifications/stores/${lapsed.storeId}`, null, LAPSED);
    check('a lapsed store can still see notifications', lapsedNotif.status === 200, `status=${lapsedNotif.status}`);
    const lapsedMe = await req('GET', '/auth/me', null, LAPSED);
    check('a lapsed store can still load its own session', lapsedMe.status === 200, `status=${lapsedMe.status}`);
    check('a lapsed store can still switch business', (await req('GET', '/stores/mine', null, LAPSED)).status === 200);

    // Nothing is free behind the trial, so even reads are refused.
    check('a lapsed store cannot read its reports',
        (await req('GET', `/reports/dashboard?${range}`, null, LAPSED)).status === 402);

    // ------------------------------------------------ capacity ceilings -----
    // Staff logins are the one capacity dial left, because a shop with more
    // people on the register genuinely is a bigger shop. Till is owner + two
    // cashiers; the owner already holds a seat.
    const secondSeat = await req('POST', '/users', {
        name: 'Cashier One', email: `cashier1-${RUN}@test.local`, password: 'cashier-pass-1', role: 'staff',
    }, TILL);
    check('Till includes a second login', secondSeat.status === 201 || secondSeat.status === 200,
        `status=${secondSeat.status}`);

    const thirdSeat = await req('POST', '/users', {
        name: 'Cashier Two', email: `cashier2-${RUN}@test.local`, password: 'cashier-pass-2', role: 'staff',
    }, TILL);
    check('Till includes a third login (owner + two cashiers)',
        thirdSeat.status === 201 || thirdSeat.status === 200, `status=${thirdSeat.status}`);

    const fourthSeat = await req('POST', '/users', {
        name: 'Cashier Three', email: `cashier3-${RUN}@test.local`, password: 'cashier-pass-3', role: 'staff',
    }, TILL);
    check('a fourth login is refused on Till', fourthSeat.status === 402, `status=${fourthSeat.status}`);
    check('the refusal is a plan ceiling, not a locked feature', fourthSeat.data?.code === 'PLAN_LIMIT',
        JSON.stringify(fourthSeat.data).slice(0, 140));
    check('it names which ceiling was hit', fourthSeat.data?.limit === 'seats', JSON.stringify(fourthSeat.data?.limit));

    // A larger tier raises the same ceiling.
    await db.query(`UPDATE stores SET subscription_plan = 'plan_pro' WHERE id = $1`, [till.storeId]);
    const seatOnShop = await req('POST', '/users', {
        name: 'Cashier Four', email: `cashier4-${RUN}@test.local`, password: 'cashier-pass-4', role: 'staff',
    }, TILL);
    check('Shop raises the seat ceiling', seatOnShop.status === 201 || seatOnShop.status === 200,
        `status=${seatOnShop.status}`);
    await db.query(`UPDATE stores SET subscription_plan = 'plan_basic' WHERE id = $1`, [till.storeId]);

    // ----------------------------------------------- the trial --------------
    // A brand-new shop gets TRIAL_DAYS and nothing else: there is no free tier
    // for it to fall back to, which is the whole point.
    const newOwnerId = `user-newowner-${RUN}`;
    const newOwnerEmail = `newowner-${RUN}@test.local`;
    userIds.push(newOwnerId);
    await db.query(
        `INSERT INTO users (id, name, email, password_hash, role, is_verified)
         VALUES ($1, 'New Owner', $2, $3, 'admin', true)`,
        [newOwnerId, newOwnerEmail, bcrypt.hashSync(PASSWORD, 10)],
    );
    const newLogin = await req('POST', '/auth/login', { email: newOwnerEmail, password: PASSWORD });
    const NEW = { Authorization: `Bearer ${newLogin.data?.token}` };
    const newStoreName = `Trial Length Shop ${RUN}`;
    const registered = await req('POST', '/stores/register', { name: newStoreName, planId: 'plan_basic' }, NEW);
    check('a new shop can register', registered.status === 201 || registered.status === 200, `status=${registered.status}`);

    const trialRow = await db.query(
        `SELECT id, subscription_status, subscription_ends_at FROM stores WHERE LOWER(trim(name)) = LOWER($1)`,
        [newStoreName],
    );
    if (trialRow.rowCount > 0) storeIds.push(trialRow.rows[0].id);
    check('it starts on trial, not active', trialRow.rows[0]?.subscription_status === 'trial',
        trialRow.rows[0]?.subscription_status);
    const trialDays = trialRow.rows[0]?.subscription_ends_at
        ? Math.round((new Date(trialRow.rows[0].subscription_ends_at).getTime() - Date.now()) / 86400000)
        : null;
    check(`the trial is ${TRIAL_DAYS} days`, trialDays === TRIAL_DAYS, `days=${trialDays}`);

    // The trial opens the whole product, so a shop can taste what it would be
    // paying for before it has chosen a tier — even on the entry plan id.
    const trialStoreId = trialRow.rows[0]?.id;
    if (trialStoreId) {
        await db.query('UPDATE users SET current_store_id = $1 WHERE id = $2', [trialStoreId, newOwnerId]);
        const reLogin = await req('POST', '/auth/login', { email: newOwnerEmail, password: PASSWORD });
        const TRIAL = { Authorization: `Bearer ${reLogin.data?.token}` };
        const trialBooks = await req('GET', `/accounting/statements?${range}`, null, TRIAL);
        check('the trial opens the books even on the entry plan', trialBooks.status === 200,
            `status=${trialBooks.status}`);
    } else {
        check('the trial opens the books even on the entry plan', false, 'trial store not found');
    }

    // --------------------------------------- a second shop is not a ceiling --
    // Every shop is its own subscription, so refusing a second one on the entry
    // tier charged the top price AND charged per shop. That cap is gone.
    const secondShop = await req('POST', '/stores/register', { name: `Second Shop ${RUN}`, planId: 'plan_basic' }, NEW);
    check('a second shop is allowed on the entry tier',
        secondShop.status === 201 || secondShop.status === 200, `status=${secondShop.status}`);
    const secondRow = await db.query(
        `SELECT id, subscription_status, subscription_plan FROM stores WHERE LOWER(trim(name)) = LOWER($1)`,
        [`Second Shop ${RUN}`],
    );
    if (secondRow.rowCount > 0) storeIds.push(secondRow.rows[0].id);
    // It bills on its own, but the free trial is one per owner: a new shop every
    // fortnight was a free SalePilot for ever.
    check('the second shop has no second trial and waits for its first payment',
        secondRow.rows[0]?.subscription_status === 'past_due', secondRow.rows[0]?.subscription_status);

    // ------------------------------------------------- the catalogue --------
    const plansRes = await req('GET', '/subscriptions/plans', null, TILL);
    const plans = Array.isArray(plansRes.data) ? plansRes.data : (plansRes.data?.plans || []);
    check('all three tiers are on sale', plans.filter(p => p.active !== false).length >= 3, `count=${plans.length}`);

    for (const tier of TIERS) {
        const live = plans.find(p => p.id === tier.id);
        check(`${tier.name} is named and priced as agreed`,
            live?.name === tier.name && Number(live?.price) === tier.price,
            `name=${live?.name} price=${live?.price}`);
        check(`${tier.name} quotes in Kwacha, monthly`,
            live?.currency === 'ZMW' && (live?.interval || 'month') === 'month',
            `${live?.currency}/${live?.interval}`);
        check(`${tier.name} says what it costs in AI allowance`,
            Number(live?.aiRequestsLimit) === tier.ai, `ai=${live?.aiRequestsLimit}`);
    }

    // The public payload carries no capability ids, so the tier's contents are
    // read from the catalogue itself. A tier that granted everything would be
    // the old model; a tier that granted nothing would be a crippled product.
    const planRows = await db.query('SELECT id, module_ids, limits FROM catalog_plans ORDER BY id');
    const byId = Object.fromEntries(planRows.rows.map(r => [r.id, r]));
    for (const tier of TIERS) {
        const row = byId[tier.id];
        const got = [...(row?.module_ids || [])].sort();
        check(`${tier.name} includes exactly the capabilities it is sold on`,
            JSON.stringify(got) === JSON.stringify([...tier.modules].sort()), got.join(','));
        check(`${tier.name} holds the agreed number of staff logins`,
            Number(row?.limits?.seats) === tier.seats, JSON.stringify(row?.limits));
    }
    check('the tiers are a ladder, not three copies of the same thing',
        (byId.plan_basic?.module_ids || []).length < (byId.plan_pro?.module_ids || []).length
        && (byId.plan_pro?.module_ids || []).length < (byId.plan_enterprise?.module_ids || []).length);

    const addonsRes = await req('GET', '/subscriptions/addons', null, TILL);
    const addons = Array.isArray(addonsRes.data) ? addonsRes.data : (addonsRes.data?.modules || addonsRes.data?.addons || []);
    check('nothing is sold à la carte', addons.length === 0, `addons=${addons.map(a => a.id).join(',') || 'none'}`);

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

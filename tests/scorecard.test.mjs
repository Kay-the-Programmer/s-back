/**
 * What a cashier may see, and who decides.
 *
 * Three bugs and one leak sit behind this suite:
 *
 *  - A cashier had NO reporting surface. The web hid /dash outright; the
 *    Android app offered a Reports tab that answered 403 with a red
 *    "Failed to load". /reports/dashboard is gated on `inventory:manage`,
 *    which staff do not hold, and the repository rethrew the 403.
 *  - /reports/product-sales is gated on `canPerformSales`, so a STAFF TOKEN
 *    could already read per-product cost, profit and margin for any range.
 *    No staff UI asked for it, which is why it went unnoticed.
 *  - `stores.owner_id` existed but reached no client and guarded nothing but
 *    store switching, so a second admin was indistinguishable from the owner.
 *    Production has a shop where an assistant was given an admin account.
 *
 * So the rules asserted here are:
 *   staff get a 200 and a narrow payload, never cost or profit;
 *   the owner chooses which cards each role sees;
 *   the owner cannot switch on a card the role has no permission for;
 *   one cashier's figures never include another's;
 *   an admin who does not own the shop cannot change any of it.
 *
 * Every assertion reads what a CLIENT receives, not the column a handler
 * wrote: a rule enforced only in the database is not enforced.
 *
 * Usage:
 *   API_URL=http://localhost:5000/api \
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   node tests/scorecard.test.mjs
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';

const RUN = `sc-${Date.now()}`;
const STORE = `store-${RUN}`;
const OWNER = `owner-${RUN}`;      // admin AND stores.owner_id
const COADMIN = `coadmin-${RUN}`;  // admin, NOT the owner
const CASH_A = `casha-${RUN}`;
const CASH_B = `cashb-${RUN}`;
const ACC_CASH = `acc-cash-${RUN}`;
const ACC_SALES = `acc-sales-${RUN}`;
const PROD_HOT = `prod-hot-${RUN}`;
const PROD_LOW = `prod-low-${RUN}`;
const PASSWORD = 'scorecard-password-1';

const USERS = [OWNER, COADMIN, CASH_A, CASH_B];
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

/** Does this blob mention money we promised never to disclose? */
const mentionsMoney = (value) => {
    const seen = JSON.stringify(value ?? {});
    return /"(cost|profit|grossProfit|netIncome|grossMargin|netMargin|totalCogs|costPrice|potentialProfit)"/i.test(seen);
};

const cleanup = async () => {
    await db.query('DELETE FROM payments WHERE store_id = $1', [STORE]).catch(() => {});
    await db.query('DELETE FROM sale_items WHERE store_id = $1', [STORE]).catch(() => {});
    await db.query('DELETE FROM returns WHERE store_id = $1', [STORE]).catch(() => {});
    await db.query('DELETE FROM sales WHERE store_id = $1', [STORE]).catch(() => {});
    await db.query('DELETE FROM products WHERE store_id = $1', [STORE]).catch(() => {});
    await db.query('DELETE FROM notifications WHERE store_id = $1', [STORE]).catch(() => {});
    await db.query('DELETE FROM journal_entry_lines WHERE store_id = $1', [STORE]).catch(() => {});
    await db.query('DELETE FROM journal_entries WHERE store_id = $1', [STORE]).catch(() => {});
    await db.query('DELETE FROM accounts WHERE store_id = $1', [STORE]).catch(() => {});
    await db.query('DELETE FROM store_settings WHERE store_id = $1', [STORE]).catch(() => {});
    await db.query('UPDATE users SET current_store_id = NULL WHERE id = ANY($1)', [USERS]).catch(() => {});
    await db.query('DELETE FROM users WHERE id = ANY($1)', [USERS]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = $1', [STORE]).catch(() => {});
};

const seedSale = async ({ id, cashierId, cashierName, subtotal, discount = 0, paid = null, productId, qty, price, cost, method = 'cash' }) => {
    const total = subtotal - discount;
    // The till posts every sale to the books, and the shop's total is read there.
    await db.query(
        `INSERT INTO journal_entries (id, date, description, source_type, source_id, store_id) VALUES ($1, NOW(), 'Sale', 'sale', $2, $3)`,
        [`je-${id}`, id, STORE],
    );
    await db.query(
        `INSERT INTO journal_entry_lines (journal_entry_id, account_id, type, amount, account_name, store_id)
         VALUES ($1, $2, 'debit', $4, 'Cash on Hand', $5), ($1, $3, 'credit', $4, 'Sales Revenue', $5)`,
        [`je-${id}`, ACC_CASH, ACC_SALES, total, STORE],
    );
    const amountPaid = paid === null ? total : paid;
    const status = amountPaid >= total ? 'paid' : (amountPaid > 0 ? 'partially_paid' : 'unpaid');
    await db.query(
        `INSERT INTO sales (transaction_id, "timestamp", total, subtotal, tax, discount, store_credit_used,
                            payment_status, fulfillment_status, channel, amount_paid, refund_status,
                            store_id, attended_by, attended_by_id)
         VALUES ($1, NOW(), $2, $3, 0, $4, 0, $5, 'fulfilled', 'pos', $6, 'none', $7, $8, $9)`,
        [id, total, subtotal, discount, status, amountPaid, STORE, cashierName, cashierId],
    );
    await db.query(
        `INSERT INTO sale_items (sale_id, product_id, quantity, price_at_sale, cost_at_sale, store_id)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, productId, qty, price, cost, STORE],
    );
    if (amountPaid > 0) {
        await db.query(
            `INSERT INTO payments (id, sale_id, date, amount, method, store_id)
             VALUES ($1, $2, NOW(), $3, $4, $5)`,
            [`pay-${id}`, id, amountPaid, method, STORE],
        );
    }
};

const run = async () => {
    await db.connect();
    await cleanup();

    const endsAt = new Date(Date.now() + 30 * 86400000).toISOString();
    await db.query(
        `INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at, owner_id)
         VALUES ($1, $2, 'active', 'active', 'plan_pro', $3, $4)`,
        [STORE, `Scorecard Shop ${RUN}`, endsAt, OWNER],
    );
    const hash = await bcrypt.hash(PASSWORD, 10);
    for (const [id, name, role] of [
        [OWNER, 'Scorecard Owner', 'admin'],
        [COADMIN, 'Second Admin', 'admin'],
        [CASH_A, 'Cashier A', 'staff'],
        [CASH_B, 'Cashier B', 'staff'],
    ]) {
        await db.query(
            `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
             VALUES ($1, $2, $3, $4, $5, $6, TRUE)`,
            [id, name, `${id}@test.local`, hash, role, STORE],
        );
    }

    // Two products: one that sells, one sitting under its reorder point.
    await db.query(
        `INSERT INTO products (id, name, sku, price, cost_price, stock, status, reorder_point, store_id, track_stock)
         VALUES ($1, 'Hot Seller', $2, 100, 60, 50, 'active', 5, $3, TRUE),
                ($4, 'Nearly Out',  $5, 40,  25, 2,  'active', 10, $3, TRUE)`,
        [PROD_HOT, `SKU-HOT-${RUN}`, STORE, PROD_LOW, `SKU-LOW-${RUN}`],
    );

    await db.query(
        `INSERT INTO accounts (id, name, number, type, sub_type, is_debit_normal, balance, store_id)
         VALUES ($1, 'Cash on Hand', '1010', 'asset', 'cash', TRUE, 0, $3),
                ($2, 'Sales Revenue', '4010', 'revenue', 'sales_revenue', FALSE, 0, $3)`,
        [ACC_CASH, ACC_SALES, STORE],
    );

    // Cashier A: 2 sales, 300 revenue, one of them on credit.
    await seedSale({ id: `S-A1-${RUN}`, cashierId: CASH_A, cashierName: 'Cashier A', subtotal: 200, productId: PROD_HOT, qty: 2, price: 100, cost: 60 });
    await seedSale({ id: `S-A2-${RUN}`, cashierId: CASH_A, cashierName: 'Cashier A', subtotal: 100, paid: 40, productId: PROD_HOT, qty: 1, price: 100, cost: 60, method: 'mobile_money' });
    // Cashier B: 1 sale, 500 revenue, discounted by 50.
    await seedSale({ id: `S-B1-${RUN}`, cashierId: CASH_B, cashierName: 'Cashier B', subtotal: 550, discount: 50, productId: PROD_HOT, qty: 5, price: 110, cost: 60 });

    const login = async (id) => {
        const r = await req('POST', '/auth/login', { email: `${id}@test.local`, password: PASSWORD });
        return { token: r.data?.token, body: r.data, status: r.status };
    };
    const owner = await login(OWNER);
    const coadmin = await login(COADMIN);
    const a = await login(CASH_A);
    const b = await login(CASH_B);
    if (!owner.token || !a.token) {
        check('everyone can sign in', false, `owner=${owner.status} cashier=${a.status}`);
        return;
    }
    const OH = { Authorization: `Bearer ${owner.token}` };
    const CH = { Authorization: `Bearer ${coadmin.token}` };
    const AH = { Authorization: `Bearer ${a.token}` };
    const BH = { Authorization: `Bearer ${b.token}` };

    const RANGE = (() => {
        // The shop's own day: UTC is still on yesterday until 2am in Lusaka.
        const d = (t) => new Date(t).toLocaleDateString('en-CA', { timeZone: process.env.BUSINESS_TZ || 'Africa/Lusaka' });
        return `startDate=${d(Date.now() - 86400000)}&endDate=${d(Date.now())}`;
    })();

    // ── Who is the owner ────────────────────────────────────────────────────
    check('the login response tells the owner they own the shop',
        owner.body?.isStoreOwner === true, `got ${owner.body?.isStoreOwner}`);
    check('a second admin is NOT told they own the shop',
        coadmin.body?.isStoreOwner === false, `got ${coadmin.body?.isStoreOwner}`);
    check('a cashier is not the owner either',
        a.body?.isStoreOwner === false, `got ${a.body?.isStoreOwner}`);
    const me = await req('GET', '/auth/me', null, OH);
    check('/auth/me agrees that the owner owns the shop',
        me.data?.isStoreOwner === true, `got ${me.data?.isStoreOwner}`);

    // ── A cashier gets a scorecard at all ───────────────────────────────────
    const sa = await req('GET', `/reports/scorecard?${RANGE}`, null, AH);
    check('a cashier gets 200 from the scorecard, not 403', sa.status === 200, `status=${sa.status}`);
    check('the scorecard says which cards it answered', Array.isArray(sa.data?.cards),
        `cards=${JSON.stringify(sa.data?.cards)}`);
    check('a cashier still gets 403 from the full dashboard',
        (await req('GET', `/reports/dashboard?${RANGE}`, null, AH)).status === 403);

    // ── Their own figures, and only their own ───────────────────────────────
    check("cashier A's sales are their own 300, not the shop's 800",
        sa.data?.metrics?.mySales?.revenue === 300, `got ${sa.data?.metrics?.mySales?.revenue}`);
    const sb = await req('GET', `/reports/scorecard?${RANGE}`, null, BH);
    check("cashier B sees their own 500, so one cashier's figures exclude the other's",
        sb.data?.metrics?.mySales?.revenue === 500, `got ${sb.data?.metrics?.mySales?.revenue}`);
    check('cashier A took 2 transactions and 3 units',
        sa.data?.metrics?.myTransactions?.transactions === 2
        && Number(sa.data?.metrics?.myTransactions?.units) === 3,
        JSON.stringify(sa.data?.metrics?.myTransactions));
    check("cashier A's average basket is 150",
        sa.data?.metrics?.myBasket?.averageBasket === 150,
        `got ${sa.data?.metrics?.myBasket?.averageBasket}`);
    check('the credit card shows the 60 still owed on their unpaid sale',
        sa.data?.metrics?.myCreditGiven?.sales === 1
        && Number(sa.data?.metrics?.myCreditGiven?.outstanding) === 60,
        JSON.stringify(sa.data?.metrics?.myCreditGiven));
    check('the payment mix splits their cash from their mobile money',
        Array.isArray(sa.data?.metrics?.myPaymentMix)
        && sa.data.metrics.myPaymentMix.length === 2
        && sa.data.metrics.myPaymentMix.some(m => m.method === 'mobile_money'),
        JSON.stringify(sa.data?.metrics?.myPaymentMix));
    check('top items are units only, with no revenue attached',
        Array.isArray(sa.data?.metrics?.myTopItems)
        && sa.data.metrics.myTopItems.length === 1
        && Number(sa.data.metrics.myTopItems[0].units) === 3
        && sa.data.metrics.myTopItems[0].revenue === undefined,
        JSON.stringify(sa.data?.metrics?.myTopItems));
    check('the low-stock card counts the product under its reorder point',
        sa.data?.metrics?.lowStock?.count === 1,
        JSON.stringify(sa.data?.metrics?.lowStock));

    // ── Nothing about the shop's money ──────────────────────────────────────
    check('no cost, profit or margin anywhere in a cashier\u2019s scorecard',
        !mentionsMoney(sa.data), JSON.stringify(sa.data?.metrics).slice(0, 200));
    check("the shop's takings are withheld until the owner says otherwise",
        sa.data?.metrics?.storeTakings === undefined && !sa.data?.cards?.includes('store_takings'));

    // ── The margin leak on the pre-existing endpoints ───────────────────────
    const psStaff = await req('GET', `/reports/product-sales?${RANGE}`, null, AH);
    check('product-sales gives a cashier no cost or profit columns',
        psStaff.status === 200 && !mentionsMoney(psStaff.data),
        `status=${psStaff.status} ${JSON.stringify(psStaff.data?.items?.[0] || {})}`);
    check('product-sales ignores sortBy=profit for a cashier',
        (await req('GET', `/reports/product-sales?${RANGE}&sortBy=profit`, null, AH)).status === 200);
    const psOwner = await req('GET', `/reports/product-sales?${RANGE}`, null, OH);
    check('the owner still gets cost and profit on the same report',
        psOwner.status === 200 && mentionsMoney(psOwner.data),
        `status=${psOwner.status}`);

    // ── The owner's per-cashier view ────────────────────────────────────────
    check('a cashier cannot read the per-cashier report',
        (await req('GET', `/reports/by-cashier?${RANGE}`, null, AH)).status === 403);
    const byCashier = await req('GET', `/reports/by-cashier?${RANGE}`, null, OH);
    check('the owner sees both cashiers', byCashier.status === 200
        && byCashier.data?.cashiers?.length === 2, `status=${byCashier.status} rows=${byCashier.data?.cashiers?.length}`);
    const bRow = byCashier.data?.cashiers?.find(c => c.userId === CASH_B);
    check("cashier B's row carries the 50 discount they gave",
        Number(bRow?.discountGiven) === 50 && Number(bRow?.revenue) === 500,
        JSON.stringify(bRow));
    check('the per-cashier report carries no profit either',
        !mentionsMoney(byCashier.data));

    // ── Who may change the switches ─────────────────────────────────────────
    const rrOwner = await req('GET', '/settings/role-reports', null, OH);
    check('the owner can read the switches and is told they may edit them',
        rrOwner.status === 200 && rrOwner.data?.canEdit === true, `status=${rrOwner.status}`);
    const rrCo = await req('GET', '/settings/role-reports', null, CH);
    check('a second admin can see the switches but is told they may not edit',
        rrCo.status === 200 && rrCo.data?.canEdit === false, `canEdit=${rrCo.data?.canEdit}`);
    check('a second admin is refused the write',
        (await req('PUT', '/settings/role-reports', { role: 'staff', cards: { store_takings: true } }, CH)).status === 403);
    // settings:read is a cashier permission (the till needs the currency and
    // receipt header), so gating the READ on it handed them the management
    // surface. The write was never at risk; this guards the read.
    const staffReadCfg = await req('GET', '/settings/role-reports', null, AH);
    check('a cashier cannot even read the role configuration',
        staffReadCfg.status === 403, `status=${staffReadCfg.status}`);

    check('a cashier is refused the write too',
        (await req('PUT', '/settings/role-reports', { role: 'staff', cards: { store_takings: true } }, AH)).status === 403);

    // ── The switches actually move what the cashier sees ────────────────────
    const turnOn = await req('PUT', '/settings/role-reports', { role: 'staff', cards: { store_takings: true } }, OH);
    check('the owner can switch the takings card on', turnOn.status === 200, `status=${turnOn.status}`);
    const after = await req('GET', `/reports/scorecard?${RANGE}`, null, AH);
    check("the cashier now sees the shop's 800 takings",
        Number(after.data?.metrics?.storeTakings?.revenue) === 800,
        JSON.stringify(after.data?.metrics?.storeTakings));
    check('switching takings on still discloses no profit',
        !mentionsMoney(after.data));

    const turnOff = await req('PUT', '/settings/role-reports', { role: 'staff', cards: { my_sales: false } }, OH);
    check('the owner can switch a default-on card off', turnOff.status === 200);
    const afterOff = await req('GET', `/reports/scorecard?${RANGE}`, null, AH);
    check('that card is gone from the cashier\u2019s payload',
        afterOff.data?.metrics?.mySales === undefined
        && !afterOff.data?.cards?.includes('my_sales'),
        JSON.stringify(afterOff.data?.cards));
    check('switching one card off leaves the others alone',
        afterOff.data?.cards?.includes('my_basket'), JSON.stringify(afterOff.data?.cards));

    // The trend card is off by default, so its date arithmetic would otherwise
    // never be exercised. Previous period = the same span immediately before.
    await req('PUT', '/settings/role-reports', { role: 'staff', cards: { my_trend: true } }, OH);
    const trend = await req('GET', `/reports/scorecard?${RANGE}`, null, AH);
    check('the trend card compares this period with the one before it',
        trend.data?.metrics?.myTrend?.revenue === 300
        && typeof trend.data?.metrics?.myTrend?.previousRevenue === 'number'
        && trend.data.metrics.myTrend.previousRevenue === 0,
        JSON.stringify(trend.data?.metrics?.myTrend));
    await req('PUT', '/settings/role-reports', { role: 'staff', cards: { my_trend: false } }, OH);

    // ── The owner cannot grant what the role may not hold ───────────────────
    const bogus = await req('PUT', '/settings/role-reports', { role: 'staff', cards: { not_a_card: true } }, OH);
    check('an unknown card key is refused rather than stored', bogus.status === 400, `status=${bogus.status}`);
    // `low_stock` needs `inventory:read`, which an inventory manager holds and a
    // customer does not — so the role list itself is the guard here.
    const badRole = await req('PUT', '/settings/role-reports', { role: 'customer', cards: { my_sales: true } }, OH);
    check('a role the owner may not configure is refused', badRole.status === 400, `status=${badRole.status}`);
    await db.query(
        `UPDATE store_settings SET role_report_cards = $2::jsonb WHERE store_id = $1`,
        [STORE, JSON.stringify({ staff: { my_sales: true }, admin: { my_sales: true } })],
    );
    const forced = await req('GET', `/reports/scorecard?${RANGE}`, null, AH);
    check('a preference written straight into the database still obeys the permission rule',
        forced.status === 200 && !mentionsMoney(forced.data), `status=${forced.status}`);

    // ── The column stays out of the settings payload ────────────────────────
    const settings = await req('GET', '/settings', null, OH);
    check('GET /settings does not carry the per-role configuration',
        settings.status === 200 && settings.data?.roleReportCards === undefined,
        `keys=${Object.keys(settings.data || {}).filter(k => /role/i.test(k)).join(',') || 'none'}`);

    // ── A plain settings save by a non-owner admin still works ─────────────
    // The regression this guards: had the field lived on PUT /settings behind an
    // ownership check, a second admin saving the tax rate would have been
    // refused and could no longer save settings at all.
    const save = await req('PUT', '/settings', { ...settings.data, taxRate: 16 }, CH);
    check('a second admin can still save ordinary settings', save.status === 200, `status=${save.status}`);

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

/**
 * QR ordering, end to end: a table code, a member, their order, the till, the
 * sale.
 *
 * Runs against a REAL backend + Postgres, because what it has to prove is
 * exactly what a unit test cannot: that the new tables and columns exist, that
 * the SQL is valid, that a stranger with no login can read a menu and send an
 * order, that the order reaches the till, becomes a bill, and is marked SOLD by
 * the ordinary sale that settles it — and that the member ends up in the CRM
 * with the points that sale earned them.
 *
 * It also covers the refusals, which are the part that protects the venue:
 * ordering without joining, reading someone else's order, a price named by the
 * phone, a retired code, a venue with the switch off, and two tills racing for
 * one order.
 *
 * Self-contained: seeds a throwaway store, user and menu, and removes them
 * afterwards, so it can run against any dev database.
 *
 * Usage:
 *   API_URL=http://localhost:5000/api \
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   node tests/qr-ordering.test.mjs
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';

const RUN = `qrtest-${Date.now()}`;
const STORE_ID = `store-${RUN}`;
const OWNER_ID = `user-${RUN}`;
const STAFF_ID = `user-staff-${RUN}`;
const SECTION_ID = `cat-${RUN}`;
const FOOD_SECTION_ID = `cat-food-${RUN}`;
const OFF_SECTION_ID = `cat-off-${RUN}`;
const OFF_PRODUCT_ID = `prod-off-${RUN}`;
const DRINK_ID = `prod-drink-${RUN}`;
const FOOD_ID = `prod-food-${RUN}`;
// For the bar's menu, where the shelf IS the list: a drink that has run out,
// a drink filed under nothing, and a section the owner hid.
const EMPTY_ID = `prod-empty-${RUN}`;
const LOOSE_ID = `prod-loose-${RUN}`;
const HIDDEN_SECTION_ID = `cat-hidden-${RUN}`;
const HIDDEN_PRODUCT_ID = `prod-hidden-${RUN}`;
const EMAIL = `${RUN}@test.local`;
const STAFF_EMAIL = `staff-${RUN}@test.local`;
const PASSWORD = 'qrtest-password-1';
// A regular the till already knows, by a number written the other way round.
// Joining must find THIS record rather than opening a second one.
const REGULAR_ID = `cust-${RUN}`;
const REGULAR_PHONE = '0977123456';
const REGULAR_PHONE_INTL = '+260977123456';

const results = [];
const check = (name, ok, detail = '') => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}`);
};

/**
 * Everything a customer's phone was sent. Anybody can read a reply, so what the
 * page leaves off the screen is still given away: cost, SKU and stock are ours.
 */
const SHOP_ONLY = ['costPrice', 'cost_price', 'sku', 'trackStock', 'taxClass', 'stock'];
const leaks = new Set();
const orderReplies = new Set();
const noteGuestReply = (method, path, data) => {
    const route = `${method} ${path.split('?')[0].split('/').slice(3).map(p => (/^(orders|join|me|claim|cancel|bookings)$/.test(p) ? p : ':id')).join('/')}`;
    const walk = (v) => {
        if (!v || typeof v !== 'object') return;
        if (Array.isArray(v.items) && 'estimatedTotal' in v) orderReplies.add(route);
        for (const [k, inner] of Object.entries(v)) {
            if (!Array.isArray(v) && SHOP_ONLY.includes(k)) leaks.add(`${route} ${k}`);
            walk(inner);
        }
    };
    walk(data);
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
    if (path.startsWith('/order/')) noteGuestReply(method, path, data);
    return { status: r.status, data };
};

const db = new pg.Client({ connectionString: DATABASE_URL });
const near = (a, b, tol = 0.011) => Math.abs(Number(a) - Number(b)) <= tol;
const stockOf = async (id) => {
    const r = await db.query('SELECT stock FROM products WHERE id = $1', [id]);
    return Number(r.rows[0]?.stock ?? NaN);
};

/** Today's month and day, so the birthday reward is exercised rather than mocked. */
const today = new Date();
const BIRTH_MONTH = today.getMonth() + 1;
const BIRTH_DAY = today.getDate();

const seed = async () => {
    const hash = bcrypt.hashSync(PASSWORD, 10);
    await db.query(
        // On the Shop tier, which is where guest ordering starts. A fixture
        // naming no plan has no modules at all, so every gated route refuses
        // it and the test reads as a feature failure rather than a missing
        // subscription.
        `INSERT INTO stores (id, name, status, subscription_status, subscription_plan,
                             subscription_ends_at, business_types)
         VALUES ($1, $2, 'active', 'active', 'plan_pro', NOW() + INTERVAL '30 days',
                 ARRAY['food_beverage'])`,
        [STORE_ID, `QR Test Bar ${RUN}`],
    );
    await db.query(
        `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
         VALUES ($1, 'Venue Owner', $2, $3, 'admin', $4, true)`,
        [OWNER_ID, EMAIL, hash, STORE_ID],
    );
    await db.query(
        `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
         VALUES ($1, 'Waiter', $2, $3, 'staff', $4, true)`,
        [STAFF_ID, STAFF_EMAIL, hash, STORE_ID],
    );
    // Tax off and points on: a wrong figure here is wrong about the order or
    // the loyalty ledger, not about rounding.
    await db.query(
        `INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit, business_mode)
         VALUES ($1, 'QR Test Bar', 0, '{"symbol":"K","code":"ZMW","position":"before"}', 5, false, 'hospitality')`,
        [STORE_ID],
    );
    await db.query(
        `INSERT INTO loyalty_programs (store_id, enabled, earn_spend_per_point)
         VALUES ($1, true, 10)`,
        [STORE_ID],
    );
    // `on_menu` is what puts a section on the customer's phone. A shop's
    // catalogue holds everything it has ever sold, so a section reaches the
    // menu because somebody added it in the Menu app and for no other reason.
    await db.query(
        `INSERT INTO categories (id, name, attributes, store_id, sort_order, on_menu)
         VALUES ($1, 'Drinks', '[]', $2, 10, TRUE)`,
        [SECTION_ID, STORE_ID],
    );
    await db.query(
        `INSERT INTO categories (id, name, attributes, store_id, sort_order, on_menu)
         VALUES ($1, 'Mains', '[]', $2, 20, TRUE)`,
        [FOOD_SECTION_ID, STORE_ID],
    );
    // A stock category the venue never put on its menu, with something filed
    // in it. Neither may reach a customer.
    await db.query(
        `INSERT INTO categories (id, name, attributes, store_id, sort_order)
         VALUES ($1, 'Cleaning', '[]', $2, 30)`,
        [OFF_SECTION_ID, STORE_ID],
    );
    await db.query(
        `INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id, image_urls, tax_class, category_id, track_stock)
         VALUES ($1, 'Jik Bleach 750ml', $2, 22.00, 14.00, 12, 'active', $3, '{}', 'standard', $4, true)`,
        [OFF_PRODUCT_ID, `OFF-${RUN}`, STORE_ID, OFF_SECTION_ID],
    );
    await db.query(
        `INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id, image_urls, tax_class, category_id, track_stock)
         VALUES ($1, 'Mosi Lager 375ml', $2, 25.00, 15.00, 40, 'active', $3, '{}', 'standard', $4, true)`,
        [DRINK_ID, `DRINK-${RUN}`, STORE_ID, SECTION_ID],
    );
    // Made to order: no stock, and the till must sell it anyway.
    await db.query(
        `INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id, image_urls, tax_class, category_id, track_stock)
         VALUES ($1, 'Beef Stew & Nshima', $2, 95.00, 40.00, 0, 'active', $3, '{}', 'standard', $4, false)`,
        [FOOD_ID, `FOOD-${RUN}`, STORE_ID, FOOD_SECTION_ID],
    );
    // A bar's shelf, for the 'stock' menu. None of this is on the menu the
    // owner built, which is the whole point of the setting.
    await db.query(
        `INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id, image_urls, tax_class, category_id, track_stock)
         VALUES ($1, 'Castle Lite 330ml', $2, 20.00, 12.00, 0, 'active', $3, '{}', 'standard', $4, true)`,
        [EMPTY_ID, `EMPTY-${RUN}`, STORE_ID, OFF_SECTION_ID],
    );
    await db.query(
        `INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id, image_urls, tax_class, category_id, track_stock)
         VALUES ($1, 'Savanna Dry 330ml', $2, 30.00, 18.00, 24, 'active', $3, '{}', 'standard', NULL, true)`,
        [LOOSE_ID, `LOOSE-${RUN}`, STORE_ID],
    );
    await db.query(
        `INSERT INTO categories (id, name, attributes, store_id, sort_order, is_hidden)
         VALUES ($1, 'Staff supplies', '[]', $2, 40, TRUE)`,
        [HIDDEN_SECTION_ID, STORE_ID],
    );
    await db.query(
        `INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id, image_urls, tax_class, category_id, track_stock)
         VALUES ($1, 'Till rolls', $2, 15.00, 8.00, 50, 'active', $3, '{}', 'standard', $4, true)`,
        [HIDDEN_PRODUCT_ID, `HID-${RUN}`, STORE_ID, HIDDEN_SECTION_ID],
    );
    await db.query(
        `INSERT INTO customers (id, name, phone, created_at, store_credit, account_balance, store_id)
         VALUES ($1, 'Chanda Mwale', $2, NOW(), 0, 0, $3)`,
        [REGULAR_ID, REGULAR_PHONE, STORE_ID],
    );
};

const cleanup = async () => {
    const tables = [
        'journal_entry_lines', 'journal_entries', 'return_items', 'returns',
        'payments', 'sale_items', 'sales',
        'customer_order_items', 'customer_orders', 'qr_order_codes', 'qr_order_settings',
        'notifications',
        'store_promotions', 'sms_messages',
        'open_tab_items', 'open_tabs',
        'loyalty_points', 'loyalty_redemptions', 'loyalty_programs',
        'cash_movements', 'cash_sessions',
        'accounts', 'products', 'categories', 'customers', 'audit_logs', 'store_settings',
    ];
    for (const t of tables) {
        await db.query(`DELETE FROM ${t} WHERE store_id = $1`, [STORE_ID]).catch(() => {});
    }
    await db.query('DELETE FROM users WHERE id = ANY($1::text[])', [[OWNER_ID, STAFF_ID]]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = $1', [STORE_ID]).catch(() => {});
};

const login = async (email) => {
    const r = await req('POST', '/auth/login', { email, password: PASSWORD });
    if (!r.data?.token) {
        console.error('FATAL: login failed for', email, r.status, JSON.stringify(r.data).slice(0, 300));
        process.exit(1);
    }
    return { Authorization: `Bearer ${r.data.token}` };
};

const main = async () => {
    await db.connect();
    await seed();

    const H = await login(EMAIL);
    const WAITER = await login(STAFF_EMAIL);

    // --------------------------------------------------------- codes ---

    const batch = await req('POST', '/qr-ordering/codes', { labels: ['Table 1', 'Table 2', 'Patio'] }, H);
    check('a venue can print a batch of codes in one call',
        batch.status === 201 && batch.data?.codes?.length === 3,
        `status=${batch.status} n=${batch.data?.codes?.length}`);

    const table1 = batch.data?.codes?.find(c => c.label === 'Table 1');
    check('each code carries the public link it encodes',
        typeof table1?.url === 'string' && table1.url.includes(`/order/${table1.token}`),
        table1?.url);
    check('the token is random, not the row id',
        !!table1?.token && table1.token !== table1.id && table1.token.length >= 8,
        `token=${table1?.token}`);

    const dupe = await req('POST', '/qr-ordering/codes', { label: 'Table 1' }, H);
    check('a second live code with the same name is refused, not duplicated',
        dupe.data?.skipped?.includes('Table 1') && (dupe.data?.codes || []).length === 0,
        `skipped=${JSON.stringify(dupe.data?.skipped)}`);

    const waiterCode = await req('POST', '/qr-ordering/codes', { label: 'Bar' }, WAITER);
    check('a waiter cannot create table codes', waiterCode.status === 403, `status=${waiterCode.status}`);

    const waiterSees = await req('GET', '/qr-ordering/codes', undefined, WAITER);
    check('a waiter can still see and reprint them', waiterSees.status === 200, `status=${waiterSees.status}`);

    // ------------------------------------------------ the switch is off ---

    const beforeOn = await req('GET', `/order/${table1.token}`);
    check('a code shows nothing while table ordering is switched off',
        beforeOn.status === 503 && beforeOn.data?.code === 'QR_ORDERING_OFF',
        `status=${beforeOn.status} code=${beforeOn.data?.code}`);

    const unknown = await req('GET', '/order/not-a-real-token');
    check('an unknown code is a 404, not a hint', unknown.status === 404, `status=${unknown.status}`);

    const saved = await req('PUT', '/qr-ordering/settings', {
        enabled: true,
        birthdayDiscountPercent: 10,
        birthdayWindowDays: 7,
        welcomeMessage: 'Kitchen closes at 22:00',
    }, H);
    check('the owner can switch table ordering on',
        saved.status === 200 && saved.data?.settings?.enabled === true,
        `status=${saved.status}`);

    const capped = await req('PUT', '/qr-ordering/settings', { birthdayDiscountPercent: 95 }, H);
    check('a birthday reward is capped rather than taken literally',
        capped.data?.settings?.birthdayDiscountPercent === 50,
        `pct=${capped.data?.settings?.birthdayDiscountPercent}`);
    await req('PUT', '/qr-ordering/settings', { birthdayDiscountPercent: 10 }, H);

    const waiterSwitch = await req('PUT', '/qr-ordering/settings', { enabled: false }, WAITER);
    check('a waiter cannot switch table ordering off', waiterSwitch.status === 403, `status=${waiterSwitch.status}`);

    // ----------------------------------------------------- the menu ---

    const menu = await req('GET', `/order/${table1.token}`);
    check('a customer with no login can read the menu', menu.status === 200, `status=${menu.status}`);
    check('the menu says which table it is', menu.data?.table?.label === 'Table 1', menu.data?.table?.label);
    check('the venue name and currency come with it',
        !!menu.data?.venue?.name && menu.data?.venue?.currency?.symbol === 'K',
        `${menu.data?.venue?.name} ${menu.data?.venue?.currency?.symbol}`);
    check('the welcome line is shown', menu.data?.welcomeMessage === 'Kitchen closes at 22:00',
        menu.data?.welcomeMessage);

    const drinks = (menu.data?.menu || []).find(s => s.name === 'Drinks');
    check('the menu is the ordinary catalog, by section',
        !!drinks && drinks.items.some(i => i.id === DRINK_ID),
        `sections=${(menu.data?.menu || []).map(s => s.name).join(',')}`);
    const food = (menu.data?.menu || []).flatMap(s => s.items).find(i => i.id === FOOD_ID);
    check('a made-to-order dish with no stock is still available',
        food?.available === true, `available=${food?.available}`);
    const everything = (menu.data?.menu || []).flatMap(sec => sec.items.map(i => i.id));
    check('a stock category nobody put on the menu stays off it',
        !(menu.data?.menu || []).some(sec => sec.name === 'Cleaning') && !everything.includes(OFF_PRODUCT_ID),
        `sections=${(menu.data?.menu || []).map(sec => sec.name).join(',')}`);
    check('nobody is a member until they join', menu.data?.member === null, JSON.stringify(menu.data?.member));

    // ------------------------------------- the bar's menu: the shelf ---
    //
    // A kitchen keeps a deliberate menu. A bar's menu IS the fridge, so the
    // venue can say "everything in stock" and stop keeping a second list.

    const toStock = await req('PUT', '/qr-ordering/settings', { menuSource: 'stock' }, H);
    check('the owner can serve the whole shelf instead of a built menu',
        toStock.status === 200 && toStock.data?.settings?.menuSource === 'stock',
        `status=${toStock.status} source=${toStock.data?.settings?.menuSource}`);

    const nonsense = await req('PUT', '/qr-ordering/settings', { menuSource: 'everything' }, H);
    check('a word the server does not know falls back to the built menu, not the whole catalogue',
        nonsense.data?.settings?.menuSource === 'menu', `source=${nonsense.data?.settings?.menuSource}`);
    await req('PUT', '/qr-ordering/settings', { menuSource: 'stock' }, H);

    const shelf = await req('GET', `/order/${table1.token}`);
    const onShelf = (shelf.data?.menu || []).flatMap(sec => sec.items.map(i => i.id));
    check('stock the venue never put on its menu is now orderable',
        onShelf.includes(OFF_PRODUCT_ID), `items=${onShelf.length}`);
    check('a line that has run out is left off rather than shown greyed',
        !onShelf.includes(EMPTY_ID), `items=${onShelf.length}`);
    check('stock filed under nothing still reaches the customer',
        onShelf.includes(LOOSE_ID)
        && (shelf.data?.menu || []).some(sec => sec.name === 'More'),
        `sections=${(shelf.data?.menu || []).map(sec => sec.name).join(',')}`);
    check('a hidden section stays off the shelf, which is how Cleaning is kept out',
        !onShelf.includes(HIDDEN_PRODUCT_ID)
        && !(shelf.data?.menu || []).some(sec => sec.name === 'Staff supplies'),
        `sections=${(shelf.data?.menu || []).map(sec => sec.name).join(',')}`);
    check('a made-to-order dish with no stock is still on the shelf',
        onShelf.includes(FOOD_ID), `items=${onShelf.length}`);

    // The gate on sending has to be the same list as the gate on showing,
    // or the bar publishes a shelf nobody can order from.
    const shelfOrder = await req('POST', `/order/${table1.token}/orders`, {
        items: [{ productId: OFF_PRODUCT_ID, quantity: 1 }],
    });
    check('what the shelf shows is what a phone may actually send',
        shelfOrder.status === 201
        && (shelfOrder.data?.order?.items || []).some(i => i.productId === OFF_PRODUCT_ID),
        `status=${shelfOrder.status}`);

    const emptyOrder = await req('POST', `/order/${table1.token}/orders`, {
        items: [{ productId: EMPTY_ID, quantity: 1 }],
    });
    check('ordering a drink that has run out names it instead of failing blankly',
        emptyOrder.status === 409 && /Castle Lite/.test(emptyOrder.data?.message || ''),
        `status=${emptyOrder.status} ${emptyOrder.data?.message || ''}`);

    // Back to the deliberate menu for the rest of the run.
    const toMenu = await req('PUT', '/qr-ordering/settings', { menuSource: 'menu' }, H);
    check('a venue can go back to its built menu', toMenu.data?.settings?.menuSource === 'menu',
        `source=${toMenu.data?.settings?.menuSource}`);
    const back = await req('GET', `/order/${table1.token}`);
    check('and the shelf leaves the menu again',
        !(back.data?.menu || []).flatMap(sec => sec.items.map(i => i.id)).includes(OFF_PRODUCT_ID),
        `sections=${(back.data?.menu || []).map(sec => sec.name).join(',')}`);

    // --------------------------------- ordering as a stranger ---
    //
    // Nothing is asked before the order. What proves the order is this
    // phone's afterwards is the ticket the server hands back, and an order id
    // on its own must still read nobody's order.

    const guest = await req('POST', `/order/${table1.token}/orders`, {
        items: [{ productId: DRINK_ID, quantity: 1 }],
    });
    check('a stranger can order without giving any details',
        guest.status === 201 && typeof guest.data?.orderToken === 'string' && guest.data.orderToken.length > 20,
        `status=${guest.status} token=${typeof guest.data?.orderToken}`);
    const guestId = guest.data?.order?.id;
    const TICKET = { 'X-Order-Token': guest.data?.orderToken };

    const peeked = await req('GET', `/order/${table1.token}/orders/${guestId}`);
    check('an order id alone does not open the order', peeked.status === 404, `status=${peeked.status}`);
    const forged = await req('GET', `/order/${table1.token}/orders/${guestId}`, undefined,
        { 'X-Order-Token': 'not-the-right-ticket' });
    check('nor does a made-up ticket', forged.status === 404, `status=${forged.status}`);
    const withTicket = await req('GET', `/order/${table1.token}/orders/${guestId}`, undefined, TICKET);
    check('the phone that sent it can follow it with its ticket',
        withTicket.status === 200 && withTicket.data?.order?.id === guestId, `status=${withTicket.status}`);

    // The venue takes it, and only then is the guest asked who they are.
    await req('POST', `/qr-ordering/orders/${guestId}/accept`, { intoTab: false }, WAITER);

    const claimed = await req('POST', `/order/${table1.token}/orders/${guestId}/claim`, {
        name: 'Walk In Wanga', phone: '0955111222', optIn: false,
    }, TICKET);
    check('the details asked for AFTER the order sign the guest up',
        claimed.status === 200 && typeof claimed.data?.memberToken === 'string' && !!claimed.data?.member?.id,
        `status=${claimed.status} ${claimed.data?.message || ''}`);
    check('and that order earns them points straight away',
        claimed.data?.points === 2, `points=${claimed.data?.points} (K25 at 1 per K10)`);

    const reclaim = await req('POST', `/order/${table1.token}/orders/${guestId}/claim`, {
        name: 'Someone Cheeky', phone: '0955999888',
    }, TICKET);
    check('an order already claimed cannot be claimed again',
        reclaim.status === 409 && reclaim.data?.code === 'ORDER_CLAIMED',
        `status=${reclaim.status} code=${reclaim.data?.code}`);

    // -------------------------------------------------- joining ---

    const joined = await req('POST', `/order/${table1.token}/join`, {
        name: 'Chanda M Mwale',
        // The same person, written the international way.
        phone: REGULAR_PHONE_INTL,
        birthMonth: BIRTH_MONTH,
        birthDay: BIRTH_DAY,
        optIn: true,
    });
    check('joining succeeds and hands back a token',
        joined.status === 200 && typeof joined.data?.memberToken === 'string' && joined.data.memberToken.length > 20,
        `status=${joined.status}`);
    check('a regular the till already knew is recognised, not duplicated',
        joined.data?.member?.id === REGULAR_ID && joined.data?.isNew === false,
        `id=${joined.data?.member?.id} isNew=${joined.data?.isNew}`);

    // Counted by PHONE, not by store: a guest who claimed their order
    // earlier in this run is a customer of this store too, and rightly so.
    const custCount = await db.query(
        `SELECT COUNT(*)::int AS n FROM customers
          WHERE store_id = $1 AND regexp_replace(phone, '\\D', '', 'g') LIKE '%' || $2`,
        [STORE_ID, REGULAR_PHONE.replace(/\D/g, '').slice(-9)],
    );
    check('no second customer record was opened for them',
        custCount.rows[0].n === 1, `customers=${custCount.rows[0].n}`);

    const MEMBER = { 'X-Member-Token': joined.data.memberToken };

    // A phone number is not a secret: typing a regular's shows nothing of theirs.
    const nosy = await req('GET', `/order/${table1.token}/me`, undefined, MEMBER);
    check('a phone that only typed a regular’s number sees none of their points, rewards or orders',
        nosy.status === 200 && nosy.data?.points === null && nosy.data.rewards.length === 0 && nosy.data.orders.length === 0
        && nosy.data.birthdayOffer === null && /^\d{6}$/.test(joined.data?.proofCode || ''),
        JSON.stringify(nosy.data).slice(0, 160));
    const untouched = await db.query('SELECT name, member_token_hash FROM customers WHERE id = $1', [REGULAR_ID]);
    check('nor does it change their record or sign their own phone out',
        untouched.rows[0].name !== 'Chanda M Mwale' && untouched.rows[0].member_token_hash === null, untouched.rows[0].name);
    const again = await req('POST', `/order/${table1.token}/join`, { name: 'Chanda M Mwale', phone: REGULAR_PHONE_INTL }, MEMBER);
    check('scanning again keeps the same code on the screen',
        again.data?.memberToken === joined.data.memberToken && again.data?.proofCode === joined.data.proofCode);
    const PHONE = `/qr-ordering/members/phone/${joined.data.proofCode}`;
    const whose = await req('GET', PHONE, undefined, WAITER);
    check('staff are told whose record the code is for', whose.status === 200 && whose.data?.typedName === 'Chanda M Mwale', `status=${whose.status}`);
    check('a guest cannot confirm themselves', (await req('POST', PHONE, {}, MEMBER)).status === 401);
    check('staff confirm the phone, once',
        (await req('POST', PHONE, {}, WAITER)).status === 200 && (await req('POST', PHONE, {}, WAITER)).status === 404);
    const proven = await req('GET', `/order/${table1.token}/me`, undefined, MEMBER);

    check('the birthday reward is offered on the day',
        proven.data?.birthdayOffer?.discountPercent === 10,
        JSON.stringify(proven.data?.birthdayOffer));

    const stored = await db.query(
        'SELECT birth_month, birth_day, marketing_opt_in, member_since, member_token_hash FROM customers WHERE id = $1',
        [REGULAR_ID],
    );
    check('the birthday and opt-in are stored on the CRM record',
        Number(stored.rows[0].birth_month) === BIRTH_MONTH
        && Number(stored.rows[0].birth_day) === BIRTH_DAY
        && stored.rows[0].marketing_opt_in === true
        && !!stored.rows[0].member_since,
        JSON.stringify(stored.rows[0]).slice(0, 120));
    const kept = await db.query('SELECT token_hash FROM member_sessions WHERE customer_id = $1 AND proven_at IS NOT NULL', [REGULAR_ID]);
    check('the member token is stored hashed, never in the clear',
        kept.rows[0]?.token_hash !== joined.data.memberToken && /^[0-9a-f]{64}$/.test(kept.rows[0]?.token_hash || ''));

    const badName = await req('POST', `/order/${table1.token}/join`, { name: '', phone: '0977000111' });
    check('joining without a name is refused', badName.status === 400, `status=${badName.status}`);
    const badPhone = await req('POST', `/order/${table1.token}/join`, { name: 'Nobody', phone: '12' });
    check('joining without a usable number is refused', badPhone.status === 400, `status=${badPhone.status}`);

    // ------------------------------------------------- sending an order ---

    const sent = await req('POST', `/order/${table1.token}/orders`, {
        items: [
            { productId: DRINK_ID, quantity: 2 },
            { productId: DRINK_ID, quantity: 1 },
            { productId: FOOD_ID, quantity: 1 },
            // A price the phone names is ignored; so is an item that is not ours.
            { productId: DRINK_ID, quantity: 1, price: 0.01 },
            { productId: 'prod-not-ours', quantity: 5 },
            // In the catalog, but in a section nobody put on the menu. The
            // menu a customer sees and the things a customer may order have
            // to be one list, or a phone can ask the kitchen for bleach.
            { productId: OFF_PRODUCT_ID, quantity: 1 },
        ],
        note: 'No ice please',
    }, MEMBER);
    check('the order is accepted', sent.status === 201, `status=${sent.status} ${JSON.stringify(sent.data).slice(0, 160)}`);

    const order = sent.data?.order;
    check('repeat taps on one item merge into a single line',
        order?.items?.length === 2, `lines=${order?.items?.length}`);
    check('something that is not on the menu cannot be ordered by its id',
        !(order?.items || []).some(i => i.productId === OFF_PRODUCT_ID),
        JSON.stringify((order?.items || []).map(i => i.productId)));
    const beerLine = (order?.items || []).find(i => i.productId === DRINK_ID);
    check('the quantities are added up', Number(beerLine?.quantity) === 4, `qty=${beerLine?.quantity}`);
    check('prices are read from the catalog, never from the phone',
        Number(beerLine?.price) === 25, `price=${beerLine?.price}`);
    check('an item that is not in this catalog is dropped',
        !(order?.items || []).some(i => i.productId === 'prod-not-ours'));
    check('the menu total is the venue’s own prices',
        near(order?.menuTotal, 4 * 25 + 95), `menuTotal=${order?.menuTotal}`);
    check('the birthday reward is frozen onto the order',
        Number(order?.offerDiscountPercent) === 10 && near(order?.offerDiscount, 19.5),
        `pct=${order?.offerDiscountPercent} off=${order?.offerDiscount}`);
    check('the estimate is the total less the reward',
        near(order?.estimatedTotal, 175.5), `estimate=${order?.estimatedTotal}`);
    check('an order starts out waiting for the till', order?.status === 'pending', order?.status);

    // ── The floor is told, without being asked ──────────────────────────────
    //
    // A customer who orders from a table has no way of knowing whether anyone
    // saw it. The notification is written for every member of staff signed in
    // at this shop, so it reaches the bell, the toast and any phone that has
    // subscribed — and the till's own alarm has something to sound about.
    // It is fire-and-forget on the server, so give it a breath to land.
    await new Promise(r => setTimeout(r, 400));
    const told = await db.query(
        `SELECT n.title, n.message, n.link, n.user_id, u.role
           FROM notifications n JOIN users u ON u.id = n.user_id
          WHERE n.store_id = $1`,
        [STORE_ID],
    );
    check('placing an order notifies the people at the till',
        told.rowCount >= 1 && told.rows.every(r => r.title.includes('New order')),
        `n=${told.rowCount} ${JSON.stringify(told.rows[0] ?? {}).slice(0, 110)}`);
    check('and the notification says which table, so it can be acted on without opening it',
        told.rows.some(r => r.title.includes('Table 1')),
        JSON.stringify(told.rows.map(r => r.title)));
    check('and what was asked for, by name and quantity',
        told.rows.some(r => /4 × Mosi Lager/.test(r.message) && /Beef Stew/.test(r.message)),
        told.rows.map(r => r.message).join(' | '));
    check('and lands on the queue when it is tapped',
        told.rows.every(r => r.link === '/pos/orders'),
        JSON.stringify([...new Set(told.rows.map(r => r.link))]));
    check('the customer is not notified about their own order',
        told.rows.every(r => ['admin', 'staff', 'inventory_manager'].includes(r.role)),
        JSON.stringify([...new Set(told.rows.map(r => r.role))]));

    const empty = await req('POST', `/order/${table1.token}/orders`, { items: [] }, MEMBER);
    check('an empty order is refused', empty.status === 400, `status=${empty.status}`);

    const otherJoin = await req('POST', `/order/${table1.token}/join`, {
        name: 'Someone Else', phone: '0966555444',
    });
    const OTHER = { 'X-Member-Token': otherJoin.data.memberToken };
    const peek = await req('GET', `/order/${table1.token}/orders/${order.id}`, undefined, OTHER);
    check('one customer cannot read another customer’s order',
        peek.status === 404, `status=${peek.status}`);

    const mine = await req('GET', `/order/${table1.token}/orders/${order.id}`, undefined, MEMBER);
    check('a customer can follow their own order', mine.status === 200 && mine.data?.order?.id === order.id,
        `status=${mine.status}`);

    const self = await req('GET', `/order/${table1.token}/me`, undefined, MEMBER);
    check('the member sees their own points and orders',
        self.status === 200 && self.data?.points === 0 && (self.data?.orders || []).length >= 1,
        `points=${self.data?.points} orders=${(self.data?.orders || []).length}`);

    // ----------------------------------------------------- the till ---

    const queue = await req('GET', '/qr-ordering/orders', undefined, WAITER);
    check('the order reaches the till’s queue',
        queue.status === 200 && (queue.data || []).some(o => o.id === order.id),
        `status=${queue.status} n=${(queue.data || []).length}`);
    const queued = (queue.data || []).find(o => o.id === order.id);
    check('the till is told who is at the table',
        queued?.customerName === 'Chanda M Mwale' && !!queued?.customerPhone,
        `${queued?.customerName} / ${queued?.customerPhone}`);
    check('the till sees the reward the customer was promised',
        typeof queued?.offerLabel === 'string' && queued.offerLabel.includes('10%'),
        queued?.offerLabel);
    check('the till still gets the cost it needs to ring the order up',
        queued?.items?.some(i => i.productId === DRINK_ID && Number(i.costPrice) === 15),
        JSON.stringify(queued?.items?.map(i => i.costPrice)));

    const accepted = await req('POST', `/qr-ordering/orders/${order.id}/accept`, {}, WAITER);
    check('a waiter can take the order onto the table’s bill',
        accepted.status === 200 && !!accepted.data?.tabId && accepted.data?.order?.status === 'accepted',
        `status=${accepted.status} tab=${accepted.data?.tabId}`);
    const tabId = accepted.data.tabId;

    // Taking the order is what earns its points: a member must not have to
    // wait for the bill to be settled to see their balance move.
    const onAccept = await req('GET', `/order/${table1.token}/me`, undefined, MEMBER);
    check('accepting the order pays its points to the member at once',
        onAccept.data?.points === 17, `points=${onAccept.data?.points} (K195 less 10% at 1 per K10)`);

    const raced = await req('POST', `/qr-ordering/orders/${order.id}/accept`, {}, H);
    check('a second till cannot take the same order',
        raced.status === 409 && raced.data?.code === 'ORDER_NOT_PENDING',
        `status=${raced.status} code=${raced.data?.code}`);

    const bill = await req('GET', `/hospitality/tabs/${tabId}`, undefined, WAITER);
    check('the bill is named after the table', bill.data?.label === 'Table 1', bill.data?.label);
    check('the bill carries the order’s lines at the prices the customer saw',
        near(bill.data?.subtotal, 195), `subtotal=${bill.data?.subtotal}`);
    check('the bill knows whose it is', bill.data?.customerId === REGULAR_ID, bill.data?.customerId);
    check('the bill carries the reward for the till to apply',
        Number(bill.data?.offerDiscountPercent) === 10, `pct=${bill.data?.offerDiscountPercent}`);

    // A SECOND round from the same phone must join the same bill rather than
    // splitting the table in half.
    const second = await req('POST', `/order/${table1.token}/orders`, {
        items: [{ productId: DRINK_ID, quantity: 1 }],
    }, MEMBER);
    const secondAccepted = await req('POST', `/qr-ordering/orders/${second.data.order.id}/accept`, {}, WAITER);
    check('a second round joins the bill already open for that table',
        secondAccepted.data?.tabId === tabId, `tab=${secondAccepted.data?.tabId} vs ${tabId}`);
    const billAgain = await req('GET', `/hospitality/tabs/${tabId}`, undefined, WAITER);
    check('the bill grows rather than a second one opening',
        near(billAgain.data?.subtotal, 220), `subtotal=${billAgain.data?.subtotal}`);

    // ------------------------------------------- settling, and the sale ---

    const beerBefore = await stockOf(DRINK_ID);
    const claim = await req('POST', `/hospitality/tabs/${tabId}/claim`, {}, WAITER);
    check('the till claims the bill before taking money', claim.status === 200, `status=${claim.status}`);

    // The sale is the ordinary one: it is the authority on totals, stock, the
    // journal and the points. The reward is applied as the discount the
    // customer was promised.
    const sale = await req('POST', '/sales', {
        timestamp: new Date().toISOString(),
        cart: [
            { productId: DRINK_ID, name: 'Mosi Lager 375ml', sku: `DRINK-${RUN}`, price: 25, quantity: 5, costPrice: 15, taxClass: 'standard', trackStock: true },
            { productId: FOOD_ID, name: 'Beef Stew & Nshima', sku: `FOOD-${RUN}`, price: 95, quantity: 1, costPrice: 40, taxClass: 'standard', trackStock: false },
        ],
        total: 198,
        subtotal: 220,
        tax: 0,
        discount: 22,
        storeCreditUsed: 0,
        customerId: REGULAR_ID,
        amountPaid: 198,
        paymentStatus: 'paid',
        payments: [{ method: 'Cash', amount: 198 }],
        tabLabel: 'Table 1',
    }, WAITER);
    check('the bill settles through the ordinary sale',
        sale.status === 201 && !!sale.data?.transactionId,
        `status=${sale.status} ${JSON.stringify(sale.data).slice(0, 160)}`);
    const saleId = sale.data.transactionId;

    const closed = await req('POST', `/hospitality/tabs/${tabId}/close`, { saleId }, WAITER);
    check('the bill closes against that sale', closed.status === 200 && closed.data?.status === 'closed',
        `status=${closed.status}`);

    const soldRows = await db.query(
        'SELECT id, status, sale_id FROM customer_orders WHERE tab_id = $1 ORDER BY placed_at',
        [tabId],
    );
    check('closing the bill marks EVERY order on it sold, against that sale',
        soldRows.rows.length === 2 && soldRows.rows.every(r => r.status === 'fulfilled' && r.sale_id === saleId),
        soldRows.rows.map(r => `${r.status}/${r.sale_id === saleId}`).join(' '));

    const beerAfter = await stockOf(DRINK_ID);
    check('the counted drinks left stock, and only once',
        near(beerBefore - beerAfter, 5), `before=${beerBefore} after=${beerAfter}`);
    check('the made-to-order dish moved no stock', near(await stockOf(FOOD_ID), 0));

    const points = await db.query(
        'SELECT COALESCE(SUM(points),0)::int AS p FROM loyalty_points WHERE store_id = $1 AND customer_id = $2',
        [STORE_ID, REGULAR_ID],
    );
    check('the member is not paid twice for the same spend once the bill settles',
        points.rows[0].p === 19, `points=${points.rows[0].p} (K198 at 1 per K10)`);

    const afterSale = await req('GET', `/order/${table1.token}/me`, undefined, MEMBER);
    check('the phone is told the order is settled',
        (afterSale.data?.orders || []).every(o => ['fulfilled', 'cancelled', 'rejected'].includes(o.status)),
        (afterSale.data?.orders || []).map(o => o.status).join(','));
    check('and shows the points it earned them', afterSale.data?.points === 19, `points=${afterSale.data?.points}`);

    // ------------------------------- the no-bills path (a phone till) ---

    const direct = await req('POST', `/order/${table1.token}/orders`, {
        items: [{ productId: DRINK_ID, quantity: 1 }],
    }, MEMBER);
    const takenToCart = await req('POST', `/qr-ordering/orders/${direct.data.order.id}/accept`, { intoTab: false }, WAITER);
    check('a till with no bills screen can take an order straight to the cart',
        takenToCart.status === 200 && takenToCart.data?.tabId === null,
        `status=${takenToCart.status} tab=${takenToCart.data?.tabId}`);

    const handedBack = await req('POST', `/qr-ordering/orders/${direct.data.order.id}/release`, {}, WAITER);
    check('an order taken and then abandoned can be handed back to the queue',
        handedBack.status === 200 && handedBack.data?.order?.status === 'pending',
        `status=${handedBack.status}`);

    await req('POST', `/qr-ordering/orders/${direct.data.order.id}/accept`, { intoTab: false }, WAITER);
    const cartSale = await req('POST', '/sales', {
        timestamp: new Date().toISOString(),
        cart: [{ productId: DRINK_ID, name: 'Mosi Lager 375ml', sku: `DRINK-${RUN}`, price: 25, quantity: 1, costPrice: 15, taxClass: 'standard', trackStock: true }],
        total: 25, subtotal: 25, tax: 0, discount: 0, storeCreditUsed: 0,
        customerId: REGULAR_ID, amountPaid: 25, paymentStatus: 'paid',
        payments: [{ method: 'Cash', amount: 25 }],
    }, WAITER);
    const fulfilled = await req('POST', `/qr-ordering/orders/${direct.data.order.id}/fulfill`, {
        saleId: cartSale.data.transactionId,
    }, WAITER);
    check('that till marks the order sold against its sale',
        fulfilled.status === 200 && fulfilled.data?.order?.status === 'fulfilled',
        `status=${fulfilled.status}`);

    const retry = await req('POST', `/qr-ordering/orders/${direct.data.order.id}/fulfill`, {
        saleId: cartSale.data.transactionId,
    }, WAITER);
    check('re-sending that is treated as done, not as an error',
        retry.status === 200, `status=${retry.status}`);

    const madeUp = await req('POST', `/qr-ordering/orders/${direct.data.order.id}/fulfill`, {
        saleId: 'sale-that-does-not-exist',
    }, WAITER);
    check('an order cannot be marked sold against a sale that does not exist',
        madeUp.status === 400 || madeUp.status === 409, `status=${madeUp.status}`);

    // ------------------------------------------- declining and cancelling ---

    const toDecline = await req('POST', `/order/${table1.token}/orders`, {
        items: [{ productId: FOOD_ID, quantity: 1 }],
    }, MEMBER);
    const noReason = await req('POST', `/qr-ordering/orders/${toDecline.data.order.id}/reject`, {}, WAITER);
    check('declining an order without a reason is refused', noReason.status === 400, `status=${noReason.status}`);
    const declined = await req('POST', `/qr-ordering/orders/${toDecline.data.order.id}/reject`, {
        reason: 'Kitchen closed',
    }, WAITER);
    check('a declined order carries the reason the customer reads',
        declined.data?.order?.status === 'rejected' && declined.data?.order?.decidedReason === 'Kitchen closed',
        `${declined.data?.order?.status} / ${declined.data?.order?.decidedReason}`);

    const toCancel = await req('POST', `/order/${table1.token}/orders`, {
        items: [{ productId: DRINK_ID, quantity: 1 }],
    }, MEMBER);
    const cancelled = await req('POST', `/order/${table1.token}/orders/${toCancel.data.order.id}/cancel`, {}, MEMBER);
    check('a customer can pull an order back while it is still waiting',
        cancelled.data?.order?.status === 'cancelled', cancelled.data?.order?.status);

    const toKeep = await req('POST', `/order/${table1.token}/orders`, {
        items: [{ productId: DRINK_ID, quantity: 1 }],
    }, MEMBER);
    await req('POST', `/qr-ordering/orders/${toKeep.data.order.id}/accept`, { intoTab: false }, WAITER);
    const tooLate = await req('POST', `/order/${table1.token}/orders/${toKeep.data.order.id}/cancel`, {}, MEMBER);
    check('once the bar has it, the phone can no longer cancel',
        tooLate.status === 409, `status=${tooLate.status}`);

    // A bill written off takes its orders with it: nobody was served.
    const walkout = await req('POST', `/order/${table1.token}/orders`, {
        items: [{ productId: DRINK_ID, quantity: 2 }],
    }, MEMBER);
    const walkoutTab = await req('POST', `/qr-ordering/orders/${walkout.data.order.id}/accept`, {}, WAITER);
    await req('POST', `/hospitality/tabs/${walkoutTab.data.tabId}/void`, { reason: 'Walked out' }, H);
    const walkoutRow = await db.query('SELECT status FROM customer_orders WHERE id = $1', [walkout.data.order.id]);
    check('writing a bill off cancels the orders that fed it',
        walkoutRow.rows[0].status === 'cancelled', walkoutRow.rows[0].status);

    // ------------------------------------------------------ a retired code ---

    const retire = await req('PATCH', `/qr-ordering/codes/${table1.id}`, { active: false }, H);
    check('a code can be retired', retire.status === 200 && retire.data?.code?.active === false,
        `status=${retire.status}`);
    const afterRetire = await req('GET', `/order/${table1.token}`);
    check('a retired code stops working', afterRetire.status === 404, `status=${afterRetire.status}`);
    const stillThere = await db.query('SELECT COUNT(*)::int AS n FROM customer_orders WHERE code_id = $1', [table1.id]);
    check('the orders placed against it are still in the records',
        stillThere.rows[0].n > 0, `orders=${stillThere.rows[0].n}`);

    const renamed = await req('PATCH', `/qr-ordering/codes/${table1.id}`, { label: 'Table One', active: true }, H);
    check('renaming a code keeps its token, so a printed poster still works',
        renamed.data?.code?.token === table1.token && renamed.data?.code?.label === 'Table One',
        `${renamed.data?.code?.label} / ${renamed.data?.code?.token === table1.token}`);

    // ----------------------------------------------------------- offers ---

    const offer = await req('POST', '/qr-ordering/promotions', {
        title: 'Two-for-one on draught',
        body: 'Thursdays, 17:00–19:00',
    }, H);
    check('a venue can publish an offer', offer.status === 201 && !!offer.data?.promotion?.id,
        `status=${offer.status}`);

    const withOffer = await req('GET', `/order/${table1.token}`, undefined, MEMBER);
    check('members see the offer on the menu they scan into',
        (withOffer.data?.offers || []).some(o => o.title === 'Two-for-one on draught'),
        (withOffer.data?.offers || []).map(o => o.title).join(' | '));

    const promoList = await req('GET', '/qr-ordering/promotions', undefined, H);
    check('the venue is told how many members it can text',
        promoList.data?.optedInMembers >= 1 && promoList.data?.memberCount >= 1,
        `optedIn=${promoList.data?.optedInMembers} members=${promoList.data?.memberCount}`);

    const downed = await req('PATCH', `/qr-ordering/promotions/${offer.data.promotion.id}`, { active: false }, H);
    check('an offer can be taken down', downed.data?.promotion?.active === false);
    const afterDown = await req('GET', `/order/${table1.token}`, undefined, MEMBER);
    check('and stops showing on the menu',
        !(afterDown.data?.offers || []).some(o => o.title === 'Two-for-one on draught'));

    // Texting it out needs SMS, which a dev server usually has no credentials
    // for. Either answer is correct; what must not happen is a 500.
    const texted = await req('POST', `/qr-ordering/promotions/${offer.data.promotion.id}/notify`, {}, H);
    check('texting an offer either sends or says why, but never fails hard',
        [200, 402, 503].includes(texted.status), `status=${texted.status} code=${texted.data?.code}`);

    // ---------------------------------------------------------- members ---

    // Points are whatever the ledger says by now: this member has been through
    // two sales, so the figure is checked against the ledger rather than a
    // number written here, which would only be testing arithmetic.
    const ledger = await db.query(
        'SELECT COALESCE(SUM(points),0)::int AS p FROM loyalty_points WHERE store_id = $1 AND customer_id = $2',
        [STORE_ID, REGULAR_ID],
    );
    const memberList = await req('GET', '/qr-ordering/members', undefined, H);
    const listed = (memberList.data || []).find(m => m.id === REGULAR_ID);
    check('the venue can see who joined, with their points and order count',
        !!listed && listed.points === ledger.rows[0].p && listed.points > 0 && listed.orders >= 1,
        `points=${listed?.points} ledger=${ledger.rows[0].p} orders=${listed?.orders}`);
    check('their birthday is on the record for the venue to see',
        Number(listed?.birthMonth) === BIRTH_MONTH && Number(listed?.birthDay) === BIRTH_DAY,
        `${listed?.birthDay}/${listed?.birthMonth}`);

    // The member IS a CRM customer: the same record the till and the CRM read.
    const crm = await req('GET', '/customers', undefined, H);
    check('members are ordinary customers in the CRM, not a separate list',
        (crm.data || []).some(c => c.id === REGULAR_ID && c.marketingOptIn === true),
        `n=${(crm.data || []).length}`);

    // -------------------------------------------- another shop is untouched ---

    // Nothing above may leak between venues: a token from this bar must not
    // read anything belonging to another store.
    const foreign = await req('GET', `/order/${table1.token}/me`, undefined, { 'X-Member-Token': 'not-a-real-member-token' });
    check('a made-up member token reads nothing',
        foreign.status === 401, `status=${foreign.status}`);

    const everyReply = ['POST orders', 'GET orders/:id', 'POST orders/:id/cancel', 'POST orders/:id/claim', 'GET me'];
    check('every kind of reply that carries an order was looked at',
        everyReply.every(r => orderReplies.has(r)), [...orderReplies].join(', '));
    check('no reply to a customer’s phone carries the shop’s cost, SKU or stock details',
        leaks.size === 0, [...leaks].join(', '));
};

main()
    .catch(e => { console.error('FATAL', e); process.exitCode = 1; })
    .finally(async () => {
        await cleanup();
        await db.end().catch(() => {});
        const failed = results.filter(r => !r.ok);
        console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
        if (failed.length) {
            console.log('Failed:');
            for (const f of failed) console.log(`  - ${f.name}`);
            process.exitCode = 1;
        }
    });

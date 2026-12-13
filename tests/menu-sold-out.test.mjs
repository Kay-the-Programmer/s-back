/**
 * "86 the fish": marking a dish sold out, end to end.
 *
 * Runs against a REAL backend + Postgres, because the whole point is the bits a
 * unit test cannot see: that `products.sold_out` exists, that the product
 * endpoint persists it, that a PARTIAL update which says nothing about it does
 * not quietly put the dish back on sale, and that both the menu a customer
 * reads and the orders a customer may send agree about it.
 *
 * Why the flag exists at all: a made-to-order dish holds no stock, and
 * `track_stock = false` meant "always available" — so once the kitchen ran out
 * of the fish, the only way to stop phones ordering it was to archive the dish
 * off the menu and build it again in the morning.
 *
 * Self-contained: seeds a throwaway venue, menu and member, and removes them
 * afterwards, so it can run against any dev database.
 *
 * Usage:
 *   API_URL=http://localhost:5000/api \
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   node tests/menu-sold-out.test.mjs
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';

const RUN = `soldout-${Date.now()}`;
const STORE_ID = `store-${RUN}`;
const OWNER_ID = `user-${RUN}`;
const SECTION_ID = `cat-${RUN}`;
const FISH_ID = `prod-fish-${RUN}`;
const BEER_ID = `prod-beer-${RUN}`;
const EMAIL = `${RUN}@test.local`;
const PASSWORD = 'soldout-password-1';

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

/** What the column actually holds, not what the API said it holds. */
const soldOutInDb = async (id) => {
    const r = await db.query('SELECT sold_out FROM products WHERE id = $1', [id]);
    return r.rows[0]?.sold_out;
};

/** One item as the customer's phone sees it. */
const onMenu = (menuData, productId) => {
    for (const section of menuData?.menu || []) {
        const hit = (section.items || []).find(i => i.id === productId);
        if (hit) return hit;
    }
    return undefined;
};

const seed = async () => {
    const hash = bcrypt.hashSync(PASSWORD, 10);
    // On a tier that has guest ordering: a fixture naming no plan has no
    // modules, so every gated route refuses it and the test would read as a
    // feature failure rather than a missing subscription.
    await db.query(
        `INSERT INTO stores (id, name, status, subscription_status, subscription_plan,
                             subscription_ends_at, business_types)
         VALUES ($1, $2, 'active', 'active', 'plan_pro', NOW() + INTERVAL '30 days',
                 ARRAY['food_beverage'])`,
        [STORE_ID, `Sold Out Test Kitchen ${RUN}`],
    );
    await db.query(
        `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
         VALUES ($1, 'Venue Owner', $2, $3, 'admin', $4, true)`,
        [OWNER_ID, EMAIL, hash, STORE_ID],
    );
    await db.query(
        `INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold,
                                     enable_store_credit, business_mode)
         VALUES ($1, 'Sold Out Test Kitchen', 0,
                 '{"symbol":"K","code":"ZMW","position":"before"}', 5, false, 'hospitality')`,
        [STORE_ID],
    );
    await db.query(
        `INSERT INTO categories (id, name, attributes, store_id, sort_order, on_menu)
         VALUES ($1, 'Mains', '[]', $2, 10, TRUE)`,
        [SECTION_ID, STORE_ID],
    );
    // The dish this test is about: made to order, so it holds no stock and
    // nothing except the flag can say it has run out.
    await db.query(
        `INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id,
                               image_urls, tax_class, category_id, track_stock)
         VALUES ($1, 'Grilled Bream & Nshima', $2, 120.00, 55.00, 0, 'active', $3,
                 '{}', 'standard', $4, false)`,
        [FISH_ID, `FISH-${RUN}`, STORE_ID, SECTION_ID],
    );
    // A counted item beside it, to prove the flag and the stock rule are two
    // different questions.
    await db.query(
        `INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id,
                               image_urls, tax_class, category_id, track_stock)
         VALUES ($1, 'Mosi Lager 375ml', $2, 25.00, 15.00, 40, 'active', $3,
                 '{}', 'standard', $4, true)`,
        [BEER_ID, `BEER-${RUN}`, STORE_ID, SECTION_ID],
    );
};

const cleanup = async () => {
    const tables = [
        'journal_entry_lines', 'journal_entries', 'sale_items', 'sales',
        'customer_order_items', 'customer_orders', 'qr_order_codes', 'qr_order_settings',
        'notifications', 'store_promotions',
        'open_tab_items', 'open_tabs',
        'loyalty_points', 'loyalty_redemptions', 'loyalty_programs',
        'accounts', 'products', 'categories', 'customers', 'audit_logs', 'store_settings',
    ];
    for (const t of tables) {
        await db.query(`DELETE FROM ${t} WHERE store_id = $1`, [STORE_ID]).catch(() => {});
    }
    await db.query('DELETE FROM users WHERE id = $1', [OWNER_ID]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = $1', [STORE_ID]).catch(() => {});
};

const login = async () => {
    const r = await req('POST', '/auth/login', { email: EMAIL, password: PASSWORD });
    if (!r.data?.token) {
        console.error('FATAL: login failed', r.status, JSON.stringify(r.data).slice(0, 300));
        process.exit(1);
    }
    return { Authorization: `Bearer ${r.data.token}` };
};

const main = async () => {
    await db.connect();
    await seed();

    const H = await login();

    // --------------------------------------------------- the starting point ---

    check('a new dish is not sold out', (await soldOutInDb(FISH_ID)) === false,
        `sold_out=${await soldOutInDb(FISH_ID)}`);

    await req('PUT', '/qr-ordering/settings', { enabled: true }, H);
    const batch = await req('POST', '/qr-ordering/codes', { labels: ['Table 1'] }, H);
    const table = batch.data?.codes?.[0];
    if (!table?.token) {
        console.error('FATAL: no table code', batch.status, JSON.stringify(batch.data).slice(0, 300));
        process.exit(1);
    }

    const before = await req('GET', `/order/${table.token}`);
    check('a made-to-order dish starts out available to order',
        onMenu(before.data, FISH_ID)?.available === true,
        `available=${onMenu(before.data, FISH_ID)?.available}`);

    const joined = await req('POST', `/order/${table.token}/join`, {
        name: 'Hungry Customer', phone: '0977555111', optIn: false,
    });
    const MEMBER = { 'X-Member-Token': joined.data?.memberToken };
    check('the customer can join the table',
        typeof joined.data?.memberToken === 'string', `status=${joined.status}`);

    // -------------------------------------------------- the kitchen runs out ---

    const off = await req('PUT', `/products/${FISH_ID}`, { soldOut: true }, H);
    check('the owner can mark a dish sold out', off.status === 200, `status=${off.status}`);
    check('the flag is stored', (await soldOutInDb(FISH_ID)) === true,
        `sold_out=${await soldOutInDb(FISH_ID)}`);
    check('the product reads back sold out', off.data?.soldOut === true,
        `soldOut=${off.data?.soldOut}`);

    const during = await req('GET', `/order/${table.token}`);
    check('the customer sees it as sold out, not gone',
        onMenu(during.data, FISH_ID) !== undefined
        && onMenu(during.data, FISH_ID)?.available === false,
        `item=${JSON.stringify(onMenu(during.data, FISH_ID)?.available)}`);
    check('the dish keeps its price and its place on the menu',
        Number(onMenu(during.data, FISH_ID)?.price) === 120,
        `price=${onMenu(during.data, FISH_ID)?.price}`);
    check('what was NOT sold out is still available',
        onMenu(during.data, BEER_ID)?.available === true,
        `available=${onMenu(during.data, BEER_ID)?.available}`);

    // ------------------------------------------------------- ordering it ---

    // The real risk: a phone that loaded the menu before the fish ran out, or
    // one that just posts the id. Refusing it has to happen on the server.
    const asked = await req('POST', `/order/${table.token}/orders`, {
        items: [{ productId: FISH_ID, quantity: 1 }],
    }, MEMBER);
    check('an order for a sold-out dish is refused',
        asked.status === 409 && asked.data?.code === 'ITEM_SOLD_OUT',
        `status=${asked.status} code=${asked.data?.code}`);
    check('the refusal names the dish, so the table knows what to change',
        typeof asked.data?.message === 'string' && asked.data.message.includes('Grilled Bream'),
        asked.data?.message);

    // A mixed order is refused whole rather than quietly sent short: a table
    // that asked for fish and a beer must not be handed just the beer.
    const mixed = await req('POST', `/order/${table.token}/orders`, {
        items: [{ productId: BEER_ID, quantity: 2 }, { productId: FISH_ID, quantity: 1 }],
    }, MEMBER);
    check('a mixed order is refused whole, not silently trimmed',
        mixed.status === 409 && (mixed.data?.soldOut || []).length === 1,
        `status=${mixed.status} soldOut=${JSON.stringify(mixed.data?.soldOut)}`);

    const beerOnly = await req('POST', `/order/${table.token}/orders`, {
        items: [{ productId: BEER_ID, quantity: 2 }],
    }, MEMBER);
    check('everything else can still be ordered',
        beerOnly.status === 201, `status=${beerOnly.status}`);

    // ------------------------------------- a partial update leaves it alone ---

    // The dangerous case. The Menu app edits a price on its own, the desktop
    // till syncs a few columns, the picture upload reposts name and price —
    // none of them say anything about tonight's supply, and none of them may
    // put the fish back on sale.
    const priced = await req('PUT', `/products/${FISH_ID}`, { price: 130 }, H);
    check('a price edit does not put a sold-out dish back on sale',
        priced.status === 200 && (await soldOutInDb(FISH_ID)) === true,
        `status=${priced.status} sold_out=${await soldOutInDb(FISH_ID)}`);
    check('the price edit still took', Number(priced.data?.price) === 130,
        `price=${priced.data?.price}`);

    const stillOut = await req('GET', `/order/${table.token}`);
    check('and the customer still cannot order it',
        onMenu(stillOut.data, FISH_ID)?.available === false,
        `available=${onMenu(stillOut.data, FISH_ID)?.available}`);

    // ------------------------------------------------------ back on tomorrow ---

    const back = await req('PUT', `/products/${FISH_ID}`, { soldOut: false }, H);
    check('the dish can be put back on in one call',
        back.status === 200 && (await soldOutInDb(FISH_ID)) === false,
        `status=${back.status} sold_out=${await soldOutInDb(FISH_ID)}`);

    const after = await req('GET', `/order/${table.token}`);
    check('the customer can order it again',
        onMenu(after.data, FISH_ID)?.available === true,
        `available=${onMenu(after.data, FISH_ID)?.available}`);

    const ordered = await req('POST', `/order/${table.token}/orders`, {
        items: [{ productId: FISH_ID, quantity: 1 }],
    }, MEMBER);
    check('and the order goes through', ordered.status === 201, `status=${ordered.status}`);

    // --------------------------------------------------- stock still counts ---

    // Sold out is not a replacement for counting: a tracked item that runs out
    // is still unavailable without anybody touching the flag.
    await db.query('UPDATE products SET stock = 0 WHERE id = $1', [BEER_ID]);
    const dry = await req('GET', `/order/${table.token}`);
    check('a counted item that hits zero is still sold out on its own',
        onMenu(dry.data, BEER_ID)?.available === false,
        `available=${onMenu(dry.data, BEER_ID)?.available}`);
    check('and it was never the flag that did it',
        (await soldOutInDb(BEER_ID)) === false,
        `sold_out=${await soldOutInDb(BEER_ID)}`);

    // ------------------------------------------------------------ refusals ---

    const anon = await req('PUT', `/products/${FISH_ID}`, { soldOut: true });
    check('a stranger cannot mark a dish sold out',
        anon.status === 401 || anon.status === 403, `status=${anon.status}`);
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

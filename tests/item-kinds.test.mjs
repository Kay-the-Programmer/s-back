/**
 * Item kinds (2026-12-18), end to end: stock, made to order, ingredient, room.
 *
 * A venue that is a shop, a kitchen and a lodge sells four different things
 * through one catalogue. Each kind has its own rules (services/itemKind.ts) and
 * its own place in the books:
 *
 *   stock          counted; bought; its cost leaves Inventory when sold.
 *   made_to_order  never counted, never bought; plate cost is an estimate only.
 *   ingredient     counted and bought, never sold; what a count finds missing
 *                  was cooked → 5030 Kitchen Cost (cost of sales).
 *   room           the Rooms app's; sold only against a booking; income is
 *                  always 4020 Room Revenue; no cost.
 *
 * Self-contained: seeds a throwaway store and user, and removes them after.
 *   node tests/item-kinds.test.mjs
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';

const RUN = `kinds-${Date.now()}`;
const STORE_ID = `store-${RUN}`;
const USER_ID = `user-${RUN}`;
const SUPPLIER_ID = `sup-${RUN}`;
const EMAIL = `${RUN}@test.local`;
const PASSWORD = 'kinds-password-1';

const results = [];
const check = (name, ok, detail = '') => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}`);
};
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.006;
const show = (v, n = 160) => JSON.stringify(v ?? null).slice(0, n);
const day = (offset = 0) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

const req = async (method, path, body, headers = {}) => {
    const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
};

const db = new pg.Client({ connectionString: DATABASE_URL });

const seed = async () => {
    const hash = bcrypt.hashSync(PASSWORD, 10);
    // Branches tier: Rooms is included there. No tax, so every figure below is
    // cost and revenue arithmetic and nothing else.
    await db.query(
        `INSERT INTO stores (id, name, status, subscription_status, subscription_plan, business_types)
         VALUES ($1, $2, 'active', 'active', 'plan_enterprise', ARRAY['lodge','restaurant'])`,
        [STORE_ID, `Kinds ${RUN}`],
    );
    await db.query(
        `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
         VALUES ($1, 'Venue Owner', $2, $3, 'admin', $4, true)`,
        [USER_ID, EMAIL, hash, STORE_ID],
    );
    await db.query(
        `INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit, is_online_store_enabled, lodge_enabled, enabled_modules)
         VALUES ($1, 'Venue', 0, '{"symbol":"K","code":"ZMW","position":"before"}', 5, false, false, true, ARRAY['books','lodge'])`,
        [STORE_ID],
    );
    await db.query(`INSERT INTO suppliers (id, name, store_id) VALUES ($1, 'Soweto Market', $2)`, [SUPPLIER_ID, STORE_ID]);
};

const cleanup = async () => {
    const { rows } = await db.query(`SELECT table_name FROM information_schema.columns WHERE column_name = 'store_id' AND table_schema = 'public'`);
    for (let pass = 0; pass < 4; pass++) {
        for (const { table_name } of rows) {
            if (table_name === 'stores') continue;
            await db.query(`DELETE FROM "${table_name}" WHERE store_id = $1`, [STORE_ID]).catch(() => {});
        }
    }
    await db.query('DELETE FROM users WHERE id = $1', [USER_ID]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = $1', [STORE_ID]).catch(() => {});
};

const main = async () => {
    await db.connect();
    await seed();
    try {
        const login = await req('POST', '/auth/login', { email: EMAIL, password: PASSWORD });
        if (!login.data?.token) throw new Error(`login failed: ${login.status} ${show(login.data)}`);
        const H = { Authorization: `Bearer ${login.data.token}` };

        const acct = async (number) => (await db.query(
            'SELECT id, balance, type, sub_type FROM accounts WHERE store_id = $1 AND number = $2', [STORE_ID, number],
        )).rows[0];
        // Net movement on an account across all journal lines (debit positive).
        const moved = async (number) => {
            const a = await acct(number);
            if (!a) return 0;
            const r = await db.query(
                `SELECT COALESCE(SUM(CASE WHEN type = 'debit' THEN amount ELSE -amount END), 0) AS net
                   FROM journal_entry_lines WHERE store_id = $1 AND account_id = $2`,
                [STORE_ID, a.id],
            );
            return Number(r.rows[0].net);
        };
        const row = async (id) => (await db.query('SELECT * FROM products WHERE id = $1', [id])).rows[0];
        const product = (body) => req('POST', '/products', {
            status: 'active', unitOfMeasure: 'unit', imageUrls: [], stock: 0, ...body,
        }, H);
        const sell = (lines, extra = {}) => {
            const total = lines.reduce((a, l) => a + l.price * l.quantity, 0);
            return req('POST', '/sales', {
                cart: lines.map(l => ({ sku: '', stock: 0, returnedQuantity: 0, ...l })),
                subtotal: total, tax: 0, total, discount: 0, refundStatus: 'none',
                paymentStatus: 'paid', amountPaid: total,
                payments: [{ id: String(Date.now()), amount: total, method: 'CASH', date: new Date().toISOString() }],
                ...extra,
            }, H);
        };

        // ── creating each kind ───────────────────────────────────────────
        const beer = await product({ name: 'Mosi 375ml', sku: `B-${RUN}`, price: 30, costPrice: 18, itemKind: 'stock' });
        const stew = await product({ name: 'Beef Stew', sku: `S-${RUN}`, price: 60, costPrice: 25, itemKind: 'made_to_order', stock: 7, reorderPoint: 3 });
        const tea = await product({ name: 'Tea', sku: `T-${RUN}`, price: 10, itemKind: 'made_to_order' });
        const flour = await product({ name: 'Mealie Meal 25kg', sku: `F-${RUN}`, price: 0, costPrice: 200, itemKind: 'ingredient' });
        const legacy = await product({ name: 'Chips (old till)', sku: `L-${RUN}`, price: 25, trackStock: false });
        check('stock, made-to-order and ingredient items can be created',
            beer.status === 201 && stew.status === 201 && flour.status === 201 && tea.status === 201,
            `${beer.status} ${stew.status} ${flour.status} ${tea.status}`);
        check('each comes back carrying its kind',
            beer.data?.itemKind === 'stock' && stew.data?.itemKind === 'made_to_order' && flour.data?.itemKind === 'ingredient',
            `${beer.data?.itemKind} ${stew.data?.itemKind} ${flour.data?.itemKind}`);
        check('track_stock follows the kind (counted kinds only)',
            beer.data?.trackStock === true && stew.data?.trackStock === false && flour.data?.trackStock === true);
        check('a client that only sends trackStock:false gets a made-to-order item',
            legacy.data?.itemKind === 'made_to_order', `kind=${legacy.data?.itemKind}`);
        check('a made-to-order item never starts with stock or a reorder point',
            near(stew.data?.stock, 0) && stew.data?.reorderPoint == null,
            `stock=${stew.data?.stock} reorder=${stew.data?.reorderPoint}`);

        const roomTry = await product({ name: 'Deluxe', sku: `R-${RUN}`, price: 500, itemKind: 'room' });
        check('a room cannot be created as a product', roomTry.status === 400 && roomTry.data?.code === 'ROOM_MANAGED_IN_ROOMS',
            `${roomTry.status} ${show(roomTry.data)}`);
        const nonsense = await product({ name: 'X', sku: `X-${RUN}`, price: 1, itemKind: 'gadget' });
        check('an unknown kind is refused, not guessed', nonsense.status === 400 && nonsense.data?.code === 'UNKNOWN_ITEM_KIND');

        const BEER = beer.data.id, STEW = stew.data.id, TEA = tea.data.id, FLOUR = flour.data.id;

        const kindsList = await req('GET', '/products?kind=ingredient', null, H);
        check('the catalogue can be listed by kind',
            Array.isArray(kindsList.data) && kindsList.data.length === 1 && kindsList.data[0].id === FLOUR,
            `n=${kindsList.data?.length}`);

        // ── purchase orders: stock and ingredients yes, dishes no ───────
        const poBody = (items) => ({
            supplierId: SUPPLIER_ID, supplierName: 'Soweto Market', status: 'ordered',
            items, createdAt: new Date().toISOString(), orderedAt: new Date().toISOString(),
            shippingCost: 0, tax: 0,
        });
        const badPo = await req('POST', '/purchase-orders', poBody([
            { productId: STEW, productName: 'Beef Stew', sku: 'S', quantity: 5, costPrice: 25 },
        ]), H);
        check('a dish cannot go on a purchase order', badPo.status === 409 && badPo.data?.code === 'ITEM_NOT_PURCHASABLE',
            `${badPo.status} ${show(badPo.data)}`);

        const po = await req('POST', '/purchase-orders', poBody([
            { productId: BEER, productName: 'Mosi 375ml', sku: 'B', quantity: 10, costPrice: 18 },
            { productId: FLOUR, productName: 'Mealie Meal', sku: 'F', quantity: 4, costPrice: 200 },
        ]), H);
        check('stock and ingredients can be ordered together', po.status === 201, `${po.status} ${show(po.data)}`);
        const recv = await req('POST', `/purchase-orders/${po.data.id}/receive`, [
            { productId: BEER, quantity: 10 }, { productId: FLOUR, quantity: 4 },
        ], H);
        check('they can be received', recv.status === 200, `${recv.status} ${show(recv.data)}`);
        check('received ingredients are counted as stock',
            near((await row(FLOUR)).stock, 4) && near((await row(BEER)).stock, 10));
        check('Inventory holds beer and flour at cost (180 + 800)', near(await moved('1200'), 980), `inv=${await moved('1200')}`);

        // ── stock adjustments ────────────────────────────────────────────
        const adjDish = await req('PATCH', `/products/${STEW}/stock`, { newQuantity: 5, reason: 'Stock Count', mode: 'absolute' }, H);
        check('a dish cannot be stock-adjusted', adjDish.status === 409 && adjDish.data?.code === 'ITEM_NOT_COUNTED',
            `${adjDish.status} ${show(adjDish.data)}`);
        const adjFlour = await req('PATCH', `/products/${FLOUR}/stock`, { newQuantity: 3, reason: 'Stock Count', mode: 'absolute' }, H);
        check('an ingredient can be counted', adjFlour.status === 200, `${adjFlour.status}`);
        check('a missing bag of flour is Kitchen Cost, not stock loss',
            near(await moved('5030'), 200) && near(await moved('6020'), 0),
            `5030=${await moved('5030')} 6020=${await moved('6020')}`);
        const k = await acct('5030');
        check('Kitchen Cost exists as its own cost-of-sales account', k?.sub_type === 'kitchen_cost' && k?.type === 'expense', show(k));

        // ── selling ──────────────────────────────────────────────────────
        const sellFlour = await sell([{ productId: FLOUR, name: 'Mealie Meal', price: 250, quantity: 1, trackStock: true }]);
        check('an ingredient cannot be sold', sellFlour.status === 409 && sellFlour.data?.code === 'ITEM_NOT_SELLABLE',
            `${sellFlour.status} ${show(sellFlour.data)}`);

        const meal = await sell([
            { productId: BEER, name: 'Mosi', price: 30, quantity: 2, trackStock: true },
            { productId: STEW, name: 'Beef Stew', price: 60, quantity: 3, trackStock: false },
            { productId: TEA, name: 'Tea', price: 10, quantity: 1, trackStock: false },
        ]);
        check('beer, stew and tea sell together', meal.status === 201, `${meal.status} ${show(meal.data)}`);
        const lines = (await db.query('SELECT product_id, cost_at_sale, est_cost_at_sale FROM sale_items WHERE sale_id = $1', [meal.data.transactionId])).rows;
        const line = (id) => lines.find(l => l.product_id === id);
        check('the beer carries its real cost', near(line(BEER)?.cost_at_sale, 18));
        check('the stew posts no cost of sale', near(line(STEW)?.cost_at_sale, 0));
        check('the stew keeps its plate cost as an estimate', near(line(STEW)?.est_cost_at_sale, 25), show(line(STEW)));
        check('tea with no plate cost records "unknown", not zero', line(TEA)?.est_cost_at_sale === null, show(line(TEA)));
        check('only the beer left Inventory (980 - 200 flour - 36 beer)', near(await moved('1200'), 744), `inv=${await moved('1200')}`);

        const report = await req('GET', `/reports/product-sales?startDate=${day(-1)}&endDate=${day(1)}`, null, H);
        const rep = (id) => (report.data?.items || []).find(i => i.productId === id);
        check('the product report marks beer cost as actual', rep(BEER)?.costBasis === 'actual', show(rep(BEER)));
        check('the product report shows the stew margin as an estimate (180 - 75)',
            rep(STEW)?.costBasis === 'estimate' && near(rep(STEW)?.estimatedProfit, 105), show(rep(STEW)));
        check('the product report says tea margin is unknown', rep(TEA)?.costBasis === 'unknown', show(rep(TEA)));

        // ── changing kinds ───────────────────────────────────────────────
        const toDish = await req('PUT', `/products/${BEER}`, { itemKind: 'made_to_order' }, H);
        check('stock with units on hand cannot become made to order', toDish.status === 409 && toDish.data?.code === 'KIND_CHANGE_HAS_STOCK',
            `${toDish.status} ${show(toDish.data)}`);
        const toDishLegacy = await req('PUT', `/products/${BEER}`, { trackStock: false }, H);
        check('nor through the older trackStock switch', toDishLegacy.status === 409);
        const empty = await product({ name: 'Old Biscuits', sku: `O-${RUN}`, price: 5, itemKind: 'stock' });
        const emptyToDish = await req('PUT', `/products/${empty.data.id}`, { itemKind: 'made_to_order' }, H);
        check('an empty stock item can become made to order',
            emptyToDish.status === 200 && emptyToDish.data?.itemKind === 'made_to_order' && emptyToDish.data?.trackStock === false,
            `${emptyToDish.status} ${show(emptyToDish.data)}`);
        const flourOn = await req('PUT', `/products/${FLOUR}`, { trackStock: true, price: 0 }, H);
        check('an ingredient switched "on" by an old client stays an ingredient', flourOn.data?.itemKind === 'ingredient');

        // ── menu sections earn Food & Drink Sales ───────────────────────
        const section = await req('POST', '/categories', { name: 'Mains', onMenu: true }, H);
        await req('PUT', `/products/${STEW}`, { categoryId: section.data.id }, H);
        const before4030 = await moved('4030');
        const stewAgain = await sell([{ productId: STEW, name: 'Beef Stew', price: 60, quantity: 1, trackStock: false }]);
        check('a dish from a menu section sells', stewAgain.status === 201);
        check('its income lands in 4030 Food & Drink Sales', near((await moved('4030')) - before4030, -60), `4030=${await moved('4030')}`);

        // ── rooms ────────────────────────────────────────────────────────
        const room = await req('POST', '/lodge/rooms', { name: '7', roomType: 'Garden Room', rate: 400, costPrice: 50 }, H);
        check('a room is added in the Rooms app', room.status === 201, `${room.status} ${show(room.data)}`);
        const ROOM_P = room.data.productId;
        const rp = await row(ROOM_P);
        check('its product is a room, uncounted, with no cost', rp.item_kind === 'room' && rp.track_stock === false && near(rp.cost_price, 0), show(rp));

        const editRoom = await req('PUT', `/products/${ROOM_P}`, { price: 1 }, H);
        check('a room cannot be repriced from Inventory', editRoom.status === 409 && editRoom.data?.code === 'ROOM_MANAGED_IN_ROOMS');
        const adjRoom = await req('PATCH', `/products/${ROOM_P}/stock`, { newQuantity: 5, reason: 'Stock Count', mode: 'absolute' }, H);
        check('a room cannot be stock-adjusted', adjRoom.status === 409);
        const delRoom = await req('DELETE', `/products/${ROOM_P}`, null, H);
        check('a room cannot be deleted from Inventory', delRoom.status === 409);
        const archRoom = await req('PATCH', `/products/${ROOM_P}/archive`, { targetStatus: 'archived' }, H);
        check('a room cannot be archived from Inventory', archRoom.status === 409, `${archRoom.status}`);
        const poRoom = await req('POST', '/purchase-orders', poBody([{ productId: ROOM_P, productName: 'Garden', sku: 'R', quantity: 1, costPrice: 1 }]), H);
        check('a room cannot be bought on a purchase order', poRoom.status === 409);

        const roomLine = [{ productId: ROOM_P, name: 'Garden Room', price: 400, quantity: 2, trackStock: false }];
        const noBooking = await sell(roomLine);
        check('a room night cannot be rung up without a booking', noBooking.status === 409 && noBooking.data?.code === 'ROOM_NEEDS_BOOKING',
            `${noBooking.status} ${show(noBooking.data)}`);
        const fake = await sell(roomLine, { bookingId: 'bkg-not-real' });
        check('nor against a booking that does not exist', fake.status === 409);

        const booking = await req('POST', '/lodge/bookings', { roomId: room.data.id, guestName: 'Ms Banda', checkIn: day(0), checkOut: day(2) }, H);
        check('a booking can be taken', booking.status === 201, `${booking.status} ${show(booking.data)}`);

        // Rename the Rooms category: room income must not follow the name.
        await db.query(`UPDATE categories SET revenue_account_id = NULL, name = 'Accommodation' WHERE store_id = $1 AND LOWER(name) = 'rooms'`, [STORE_ID]);
        const before4020 = await moved('4020');
        const stay = await sell(roomLine, { bookingId: booking.data.id });
        check('a room night sells against its booking', stay.status === 201, `${stay.status} ${show(stay.data)}`);
        check('its income is Room Revenue even with the category renamed and unmapped',
            near((await moved('4020')) - before4020, -800), `4020=${await moved('4020')}`);
        const checkIn = await req('POST', `/lodge/bookings/${booking.data.id}/check-in`, { saleId: stay.data.transactionId }, H);
        check('the guest is checked in with that sale', checkIn.status === 200, `${checkIn.status}`);
        const again = await sell(roomLine, { bookingId: booking.data.id });
        check('a paid booking cannot be charged a second time', again.status === 409);

        // ── stock take: only counted kinds, kitchen use to 5030 ─────────
        const st = await req('POST', '/stock-takes', null, H);
        const sheet = (st.data?.items || []).map(i => i.productId);
        check('the count sheet holds stock and ingredients only',
            sheet.includes(BEER) && sheet.includes(FLOUR) && !sheet.includes(STEW) && !sheet.includes(ROOM_P),
            `n=${sheet.length}`);
        const k0 = await moved('5030'), l0 = await moved('6020');
        await req('PUT', `/stock-takes/active/items/${FLOUR}`, { count: 1 }, H);   // 3 -> 1: two bags cooked
        await req('PUT', `/stock-takes/active/items/${BEER}`, { count: 7 }, H);    // 8 -> 7: one beer lost
        const fin = await req('POST', '/stock-takes/active/finalize', null, H);
        check('the stock take finalises', fin.status === 200, `${fin.status} ${show(fin.data)}`);
        check('flour used goes to Kitchen Cost (2 × 200)', near((await moved('5030')) - k0, 400), `Δ5030=${(await moved('5030')) - k0}`);
        check('the missing beer goes to stock loss (1 × 18)', near((await moved('6020')) - l0, 18), `Δ6020=${(await moved('6020')) - l0}`);

        // ── the P&L puts Kitchen Cost in cost of sales ──────────────────
        const pl = (await req('GET', `/accounting/statements?from=${day(-1)}&to=${day(1)}&asOf=${day(1)}`, null, H)).data?.profitAndLoss;
        const inCogs = (pl?.cogs || []).some(l => l.number === '5030');
        const inOps = (pl?.operating || []).some(l => l.number === '5030');
        check('Kitchen Cost is reported under cost of sales, not running costs', inCogs && !inOps, show(pl?.cogs, 300));
        const revNums = (pl?.revenue || []).map(l => l.number);
        check('income is split into shop, food & drink and rooms',
            revNums.includes('4010') && revNums.includes('4030') && revNums.includes('4020'), show(revNums));
    } finally {
        await cleanup();
        await db.end();
    }

    const failed = results.filter(r => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
    if (failed.length) {
        console.log('Failed:');
        for (const f of failed) console.log(`  - ${f.name}`);
        process.exit(1);
    }
};

main().catch(async (e) => {
    console.error(e);
    try { await cleanup(); await db.end(); } catch { /* ignore */ }
    process.exit(1);
});

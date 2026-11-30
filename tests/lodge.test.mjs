/**
 * Lodge: rooms, bookings, check-in, check-out and room revenue, end to end.
 *
 * Runs against a REAL backend + Postgres. What it covers is everything a unit
 * test cannot: that the new tables exist and the SQL is valid, that the one
 * invariant holds — a room is never let twice over the same night — that a
 * same-day turnover is still legal, that a stay settles through the ordinary
 * sale path with tax, a journal entry and its own revenue account, that a room
 * night moves no stock, that the figures reconcile with the dashboard, and that
 * a shop on the entry tier is refused with a 402 naming the tier that includes
 * it.
 *
 * Self-contained: seeds three throwaway stores (entry tier, top tier, and one
 * that never opens the app), their users and rooms, and removes them
 * afterwards, so it can run against any dev database.
 *
 * Usage:
 *   API_URL=http://localhost:5000/api \
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   node tests/lodge.test.mjs
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';

const RUN = `lodgetest-${Date.now()}`;
// The lodge: on Branches, which is the tier that includes rooms.
const STORE_ID = `store-${RUN}`;
const OWNER_ID = `user-${RUN}`;
const CLERK_ID = `user-clerk-${RUN}`;
// A shop on the entry tier, to prove the gate refuses it.
const TILL_STORE_ID = `store-till-${RUN}`;
const TILL_OWNER_ID = `user-till-${RUN}`;
// A shop that never touches the feature, to prove it is unaffected.
const PLAIN_STORE_ID = `store-plain-${RUN}`;
const PLAIN_OWNER_ID = `user-plain-${RUN}`;
// A counted product, so a stay settling cannot be confused with stock moving.
const DRINK_ID = `prod-drink-${RUN}`;

const EMAIL = `${RUN}@test.local`;
const CLERK_EMAIL = `clerk-${RUN}@test.local`;
const TILL_EMAIL = `till-${RUN}@test.local`;
const PLAIN_EMAIL = `plain-${RUN}@test.local`;
const PASSWORD = 'lodgetest-password-1';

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
/** Safe one-line detail for a failure message: JSON.stringify(undefined) is undefined, and .slice on that throws INSIDE the reporting, hiding the real failure. */
const show = (v, n = 160) => String(JSON.stringify(v) ?? v).slice(0, n);
const near = (a, b, tol = 0.011) => Math.abs(Number(a) - Number(b)) <= tol;

/** Calendar-day arithmetic, matching the server and the client model. */
const day = (offset = 0) =>
    new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

const seedStore = async (storeId, ownerId, email, name, plan) => {
    const hash = bcrypt.hashSync(PASSWORD, 10);
    await db.query(
        `INSERT INTO stores (id, name, status, subscription_status, subscription_plan, business_types)
         VALUES ($1, $2, 'active', 'active', $3, ARRAY['lodge'])`,
        [storeId, name, plan],
    );
    await db.query(
        `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
         VALUES ($1, 'Lodge Owner', $2, $3, 'admin', $4, true)`,
        [ownerId, email, hash, storeId],
    );
    // Tax at 16% and prices EXCLUSIVE, because a room charge going through the
    // ordinary sale path and arriving at the right tax is the point.
    await db.query(
        `INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit, prices_include_tax)
         VALUES ($1, $2, 16, '{"symbol":"K","code":"ZMW","position":"before"}', 5, false, false)`,
        [storeId, name],
    );
};

const seed = async () => {
    const hash = bcrypt.hashSync(PASSWORD, 10);
    await seedStore(STORE_ID, OWNER_ID, EMAIL, `Lodge Test ${RUN}`, 'plan_enterprise');
    await seedStore(TILL_STORE_ID, TILL_OWNER_ID, TILL_EMAIL, `Till Shop ${RUN}`, 'plan_basic');
    await seedStore(PLAIN_STORE_ID, PLAIN_OWNER_ID, PLAIN_EMAIL, `Plain Shop ${RUN}`, 'plan_enterprise');

    // A front-desk clerk: holds bookings:operate but NOT rooms:manage or
    // bookings:void.
    await db.query(
        `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
         VALUES ($1, 'Front Desk', $2, $3, 'staff', $4, true)`,
        [CLERK_ID, CLERK_EMAIL, hash, STORE_ID],
    );

    // An ordinary counted product in the lodge's bar.
    await db.query(
        `INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id, image_urls, tax_class, track_stock)
         VALUES ($1, 'Mosi Lager 375ml', $2, 25.00, 15.00, 40, 'active', $3, '{}', 'standard', true)`,
        [DRINK_ID, `DRINK-${RUN}`, STORE_ID],
    );
};

const cleanup = async () => {
    const tables = [
        'journal_entry_lines', 'journal_entries', 'return_items', 'returns',
        'payments', 'sale_items', 'sales',
        'room_bookings', 'rooms',
        'open_tab_items', 'open_tabs',
        'cash_movements', 'cash_sessions',
        'accounts', 'products', 'categories', 'audit_logs', 'store_settings',
    ];
    for (const storeId of [STORE_ID, TILL_STORE_ID, PLAIN_STORE_ID]) {
        for (const t of tables) {
            await db.query(`DELETE FROM ${t} WHERE store_id = $1`, [storeId]).catch(() => {});
        }
    }
    await db.query('DELETE FROM users WHERE id = ANY($1::text[])',
        [[OWNER_ID, CLERK_ID, TILL_OWNER_ID, PLAIN_OWNER_ID]]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = ANY($1::text[])',
        [[STORE_ID, TILL_STORE_ID, PLAIN_STORE_ID]]).catch(() => {});
};

const login = async (email) => {
    const r = await req('POST', '/auth/login', { email, password: PASSWORD });
    if (!r.data?.token) {
        console.error('FATAL: login failed for', email, r.status, show(r.data, 300));
        process.exit(1);
    }
    return { Authorization: `Bearer ${r.data.token}` };
};

const stockOf = async (id) => {
    const r = await db.query('SELECT stock FROM products WHERE id = $1', [id]);
    return Number(r.rows[0]?.stock ?? NaN);
};

const main = async () => {
    await db.connect();
    await seed();

    const H = await login(EMAIL);
    const CLERK = await login(CLERK_EMAIL);
    const TILL = await login(TILL_EMAIL);

    // ------------------------------------------------------- the schema ---

    for (const table of ['rooms', 'room_bookings']) {
        const r = await db.query(
            `SELECT 1 FROM information_schema.tables WHERE table_name = $1`, [table],
        );
        check(`the ${table} table exists`, r.rowCount === 1);
    }

    const scoped = await db.query(
        `SELECT table_name FROM information_schema.columns
          WHERE column_name = 'store_id' AND table_name = ANY($1::text[])`,
        [['rooms', 'room_bookings']],
    );
    check('both lodge tables are store-scoped, so erasing a shop finds them',
        scoped.rowCount === 2, `${scoped.rowCount} of 2`);

    // ------------------------------------------------------ rooms set up ---

    const roomA = await req('POST', '/lodge/rooms', {
        name: '101', roomType: 'Standard Room', rate: 450, capacity: 2,
    }, H);
    check('a room can be added', roomA.status === 201 && !!roomA.data?.id,
        `${roomA.status} ${show(roomA.data, 160)}`);

    const roomB = await req('POST', '/lodge/rooms', {
        name: '102', roomType: 'Standard Room', rate: 450,
    }, H);
    check('a second room of the same kind reuses the room-night item',
        roomB.status === 201 && roomB.data?.productId === roomA.data?.productId,
        `${roomA.data?.productId} vs ${roomB.data?.productId}`);

    const exec = await req('POST', '/lodge/rooms', {
        name: 'Chalet A', roomType: 'Executive Chalet', rate: 900, costPrice: 60,
    }, H);
    check('a different kind of room gets its own item',
        exec.status === 201 && exec.data?.productId !== roomA.data?.productId);

    const dupe = await req('POST', '/lodge/rooms', { name: '101', rate: 450 }, H);
    check('two rooms cannot share a number', dupe.status === 409, `status=${dupe.status}`);

    // The whole reason room revenue needs no new arithmetic.
    const nightItem = await db.query(
        'SELECT name, price, track_stock, cost_price, category_id, tax_class FROM products WHERE id = $1',
        [roomA.data.productId],
    );
    check('the room night is an UNCOUNTED product, like a made-to-order dish',
        nightItem.rows[0]?.track_stock === false, `track_stock=${nightItem.rows[0]?.track_stock}`);
    check('the room night is priced at the nightly rate',
        near(nightItem.rows[0]?.price, 450), `price=${nightItem.rows[0]?.price}`);

    const category = await db.query(
        'SELECT name, revenue_account_id FROM categories WHERE id = $1',
        [nightItem.rows[0]?.category_id],
    );
    check('room nights are filed under a Rooms category',
        category.rows[0]?.name === 'Rooms', `category=${category.rows[0]?.name}`);
    // Without this the category breakdown would silently omit room sales, and
    // the P&L would bury room income inside Sales Revenue.
    check('the Rooms category points at its own revenue account',
        !!category.rows[0]?.revenue_account_id);

    const roomAccount = await db.query(
        `SELECT number, type FROM accounts WHERE store_id = $1 AND number = '4020'`, [STORE_ID],
    );
    check('a Room Revenue account exists at 4020',
        roomAccount.rows[0]?.type === 'revenue', show(roomAccount.rows[0]));

    const execCost = await db.query('SELECT cost_price FROM products WHERE id = $1', [exec.data.productId]);
    check('a servicing cost per night is kept, so room margin can be real',
        near(execCost.rows[0]?.cost_price, 60), `cost=${execCost.rows[0]?.cost_price}`);

    // ------------------------------------------------- no double-booking ---

    const first = await req('POST', '/lodge/bookings', {
        roomId: roomA.data.id,
        guestName: 'Jane Mwale',
        guestPhone: '0977000111',
        checkIn: day(0),
        checkOut: day(2),
    }, H);
    check('a room can be booked', first.status === 201 && first.data?.status === 'reserved',
        `${first.status} ${show(first.data)}`);
    check('nights are derived from the dates, check-out exclusive',
        first.data?.nights === 2, `nights=${first.data?.nights}`);

    const overlap = await req('POST', '/lodge/bookings', {
        roomId: roomA.data.id, guestName: 'Someone Else', checkIn: day(1), checkOut: day(3),
    }, H);
    check('an overlapping booking on the same room is refused',
        overlap.status === 409 && overlap.data?.code === 'ROOM_NOT_AVAILABLE',
        `${overlap.status} ${overlap.data?.code}`);

    const swallow = await req('POST', '/lodge/bookings', {
        roomId: roomA.data.id, guestName: 'Someone Else', checkIn: day(-1), checkOut: day(5),
    }, H);
    check('a booking that swallows an existing stay is refused',
        swallow.status === 409, `status=${swallow.status}`);

    // THE off-by-one that matters. A lodge turns rooms around every week, and
    // treating check-out as inclusive loses a sellable night each time.
    const turnover = await req('POST', '/lodge/bookings', {
        roomId: roomA.data.id, guestName: 'Next Guest', checkIn: day(2), checkOut: day(4),
    }, H);
    check('a same-day turnover IS allowed — check-out frees the room',
        turnover.status === 201, `${turnover.status} ${show(turnover.data, 160)}`);

    const otherRoom = await req('POST', '/lodge/bookings', {
        roomId: roomB.data.id, guestName: 'Parallel Guest', checkIn: day(0), checkOut: day(2),
    }, H);
    check('the same dates on a DIFFERENT room are fine', otherRoom.status === 201);

    // Two desks booking the same room at the same instant.
    const [raceA, raceB] = await Promise.all([
        req('POST', '/lodge/bookings', {
            roomId: exec.data.id, guestName: 'Race One', checkIn: day(7), checkOut: day(9),
        }, H),
        req('POST', '/lodge/bookings', {
            roomId: exec.data.id, guestName: 'Race Two', checkIn: day(7), checkOut: day(9),
        }, H),
    ]);
    const wins = [raceA, raceB].filter(r => r.status === 201).length;
    const loses = [raceA, raceB].filter(r => r.status === 409).length;
    check('two bookings fired at once yield exactly one winner',
        wins === 1 && loses === 1, `${wins} created, ${loses} refused`);

    const badDates = await req('POST', '/lodge/bookings', {
        roomId: roomB.data.id, guestName: 'Backwards', checkIn: day(5), checkOut: day(3),
    }, H);
    check('a departure before the arrival is refused', badDates.status === 400, `status=${badDates.status}`);

    const zeroNights = await req('POST', '/lodge/bookings', {
        roomId: roomB.data.id, guestName: 'No Nights', checkIn: day(5), checkOut: day(5),
    }, H);
    check('a stay of no nights is refused', zeroNights.status === 400, `status=${zeroNights.status}`);

    // ------------------------------------------------------ availability ---

    const avail = await req('GET', `/lodge/availability?from=${day(0)}&to=${day(2)}`, undefined, H);
    const availRoomA = (avail.data?.rooms || []).find(r => r.id === roomA.data.id);
    const availExec = (avail.data?.rooms || []).find(r => r.id === exec.data.id);
    check('availability marks a taken room as unavailable and names the clash',
        availRoomA?.available === false && availRoomA?.clashGuestName === 'Jane Mwale',
        show(availRoomA, 160));
    check('availability marks a free room as available', availExec?.available === true);

    const availTurnover = await req('GET', `/lodge/availability?from=${day(2)}&to=${day(4)}`, undefined, H);
    const turnoverRoomA = (availTurnover.data?.rooms || []).find(r => r.id === roomA.data.id);
    check('availability agrees with the booking rule on a turnover day',
        turnoverRoomA?.available === false && turnoverRoomA?.clashGuestName === 'Next Guest',
        show(turnoverRoomA, 160));

    // ---------------------------------------------------------- the desk ---

    const floor = await req('GET', '/lodge/rooms', undefined, H);
    const floorA = (floor.data || []).find(r => r.id === roomA.data.id);
    check('the rooms list carries tonight\'s guest, so the desk needs one call',
        floorA?.currentGuestName === 'Jane Mwale', show(floorA, 160));

    const clerkFloor = await req('GET', '/lodge/rooms', undefined, CLERK);
    check('front-desk staff can see the rooms', clerkFloor.status === 200);

    const clerkAddRoom = await req('POST', '/lodge/rooms', { name: '999', rate: 100 }, CLERK);
    check('front-desk staff cannot set up rooms', clerkAddRoom.status === 403, `status=${clerkAddRoom.status}`);

    const clerkBooks = await req('POST', '/lodge/bookings', {
        roomId: roomB.data.id, guestName: 'Clerk Booking', checkIn: day(20), checkOut: day(21),
    }, CLERK);
    check('front-desk staff CAN take a booking — it is their job', clerkBooks.status === 201,
        `status=${clerkBooks.status}`);

    const clerkCancels = await req('POST', `/lodge/bookings/${clerkBooks.data?.id}/cancel`,
        { reason: 'changed mind' }, CLERK);
    check('front-desk staff cannot write a stay off', clerkCancels.status === 403,
        `status=${clerkCancels.status}`);

    const ownerCancels = await req('POST', `/lodge/bookings/${clerkBooks.data?.id}/cancel`,
        { reason: 'changed mind' }, H);
    check('a manager can cancel a booking',
        ownerCancels.status === 200 && ownerCancels.data?.status === 'cancelled');

    // A cancelled stay stops holding the room.
    const afterCancel = await req('POST', '/lodge/bookings', {
        roomId: roomB.data.id, guestName: 'Took The Slot', checkIn: day(20), checkOut: day(21),
    }, H);
    check('cancelling frees the room for those dates', afterCancel.status === 201,
        `status=${afterCancel.status}`);

    // ----------------------------------------------- check in and settle ---

    const notIn = await req('POST', `/lodge/bookings/${first.data.id}/check-out`,
        { saleId: 'whatever' }, H);
    check('a guest who has not checked in cannot be checked out',
        notIn.status === 400 || notIn.status === 409, `status=${notIn.status}`);

    const checkedIn = await req('POST', `/lodge/bookings/${first.data.id}/check-in`, {}, H);
    check('a guest can be checked in',
        checkedIn.status === 200 && checkedIn.data?.status === 'checked_in',
        `${checkedIn.status} ${checkedIn.data?.status}`);

    const twice = await req('POST', `/lodge/bookings/${first.data.id}/check-in`, {}, H);
    check('checking the same guest in twice is refused',
        twice.status === 409 && twice.data?.code === 'BOOKING_NOT_RESERVED', `status=${twice.status}`);

    const moveArrival = await req('PATCH', `/lodge/bookings/${first.data.id}`, { checkIn: day(1) }, H);
    check('a checked-in guest\'s arrival date cannot be moved',
        moveArrival.status === 409, `status=${moveArrival.status}`);

    // The stay settles through the ORDINARY sale path. Two nights at 450,
    // tax exclusive at 16%: 900 net, 144 tax, 1044 to pay.
    const drinkStockBefore = await stockOf(DRINK_ID);
    const sale = await req('POST', '/sales', {
        cart: [{
            productId: roomA.data.productId,
            name: 'Standard Room — 101',
            sku: '',
            price: 450,
            quantity: 2,
            stock: 0,
            trackStock: false,
            returnedQuantity: 0,
        }],
        subtotal: 900,
        tax: 144,
        total: 1044,
        discount: 0,
        refundStatus: 'none',
        paymentStatus: 'paid',
        amountPaid: 1044,
        customerName: 'Jane Mwale',
        customerPhone: '0977000111',
        tabLabel: 'Room 101 · Jane Mwale',
        payments: [{ id: '1', amount: 1044, method: 'CASH', date: new Date().toISOString() }],
    }, H);
    const saleId = sale.data?.transactionId;
    check('a stay settles as an ordinary sale', sale.status === 201 && !!saleId,
        `${sale.status} ${show(sale.data, 200)}`);
    check('the server arrives at the same tax as the desk quoted',
        near(sale.data?.tax, 144) && near(sale.data?.total, 1044),
        `tax=${sale.data?.tax} total=${sale.data?.total}`);
    check('the sale names the room and the guest, for the receipt',
        sale.data?.tabLabel === 'Room 101 · Jane Mwale', `tabLabel=${sale.data?.tabLabel}`);

    const checkedOut = await req('POST', `/lodge/bookings/${first.data.id}/check-out`, { saleId }, H);
    check('the stay closes against the sale that settled it',
        checkedOut.status === 200 && checkedOut.data?.status === 'checked_out'
        && checkedOut.data?.saleId === saleId,
        `${checkedOut.status} ${show(checkedOut.data, 160)}`);

    // The retry case: the money was taken, the close call was lost in transit.
    const retried = await req('POST', `/lodge/bookings/${first.data.id}/check-out`, { saleId }, H);
    check('closing the same stay against the same sale again is a yes, not an error',
        retried.status === 200, `status=${retried.status}`);

    const otherSale = await req('POST', `/lodge/bookings/${first.data.id}/check-out`,
        { saleId: `${saleId}-not-real` }, H);
    check('a stay cannot be re-closed against a different sale',
        otherSale.status === 400 || otherSale.status === 409, `status=${otherSale.status}`);

    const foreign = await req('POST', `/lodge/bookings/${turnover.data.id}/check-in`, {}, H);
    check('the next guest can be checked in to the same room after a turnover',
        foreign.status === 200, `status=${foreign.status}`);

    const amendCharged = await req('PATCH', `/lodge/bookings/${first.data.id}`, { guestName: 'Renamed' }, H);
    check('a charged stay can no longer be amended',
        amendCharged.status === 409 && amendCharged.data?.code === 'BOOKING_ALREADY_CHARGED',
        `status=${amendCharged.status}`);

    // ------------------------------------------- a room night moves no stock ---

    check('settling a stay moved no stock anywhere',
        near(await stockOf(DRINK_ID), drinkStockBefore),
        `drink stock ${drinkStockBefore} -> ${await stockOf(DRINK_ID)}`);

    const nightStock = await db.query('SELECT stock FROM products WHERE id = $1', [roomA.data.productId]);
    check('the room night itself never went negative',
        near(nightStock.rows[0]?.stock, 0), `stock=${nightStock.rows[0]?.stock}`);

    // ----------------------------------------------------- the ledger ---

    // Joined on source_id rather than matched against the description: the
    // entry's wording is copy and may change, its source never does.
    const lines = await db.query(
        `SELECT a.number, l.type, l.amount
           FROM journal_entry_lines l
           JOIN journal_entries e ON e.id = l.journal_entry_id
           JOIN accounts a ON a.id = l.account_id
          WHERE e.store_id = $1 AND e.source_type = 'sale' AND e.source_id = $2`,
        [STORE_ID, saleId],
    );
    const credit = (number) => lines.rows.find(l => l.number === number && l.type === 'credit');
    const roomRevenueLine = credit('4020');
    check('room income is credited to Room Revenue, not buried in Sales Revenue',
        !!roomRevenueLine && near(roomRevenueLine.amount, 900),
        show(lines.rows, 240));
    const taxLine = credit('2200');
    check('the tax on a room is held for the revenue authority',
        !!taxLine && near(taxLine.amount, 144), show(taxLine));
    // The entry must balance, or the ledger is broken by this feature.
    const debits = lines.rows.filter(l => l.type === 'debit').reduce((a, l) => a + Number(l.amount), 0);
    const credits = lines.rows.filter(l => l.type === 'credit').reduce((a, l) => a + Number(l.amount), 0);
    check('the journal entry for a stay balances', near(debits, credits) && debits > 0,
        `debits=${debits} credits=${credits}`);
    // Cash, because the stay was settled with CASH — the tender regex in
    // accounting.service must route a room's takings like any other sale's.
    const cashLine = lines.rows.find(l => l.number === '1010' && l.type === 'debit');
    check('the takings land in the tender account the payment method implies',
        !!cashLine && near(cashLine.amount, 1044), show(cashLine));

    // ------------------------------------------------------- the figures ---

    const revenue = await req('GET', `/lodge/revenue?startDate=${day(-1)}&endDate=${day(1)}`, undefined, H);
    check('room revenue is reported', revenue.status === 200 && near(revenue.data?.roomRevenue, 900),
        `${revenue.status} roomRevenue=${revenue.data?.roomRevenue}`);
    check('nights charged are reported', near(revenue.data?.nightsCharged, 2),
        `nightsCharged=${revenue.data?.nightsCharged}`);
    check('the average rate is revenue over nights charged',
        near(revenue.data?.adr, 450), `adr=${revenue.data?.adr}`);
    check('every live room counts towards what is sellable',
        revenue.data?.rooms === 3, `rooms=${revenue.data?.rooms}`);
    check('the breakdown names the room and its kind',
        (revenue.data?.byRoom || []).some(r => r.roomName === '101')
        && (revenue.data?.byType || []).some(t => t.roomType === 'Standard Room'),
        show(revenue.data?.byType, 200));

    // The figure an owner compares it against. Room revenue is ex-tax, net of
    // discount, which is the platform's one definition — so the rooms' share
    // must be part of the dashboard's revenue, not a second set of books.
    const dash = await req('GET', `/reports/dashboard?startDate=${day(-1)}&endDate=${day(1)}`, undefined, H);
    const dashRevenue = Number(dash.data?.sales?.totalRevenue);
    check('room revenue agrees with the dashboard for the same period',
        Number.isFinite(dashRevenue) && near(dashRevenue, 900, 0.05),
        `dashboard=${dashRevenue} lodge=${revenue.data?.roomRevenue}`);

    // A cancelled sale never happened, financially — on both screens. Flipped
    // in the database rather than through the API so this tests the revenue
    // query's own filter, which is the shared NOT_CANCELLED fragment.
    const before = await db.query(
        'SELECT fulfillment_status FROM sales WHERE transaction_id = $1 AND store_id = $2',
        [saleId, STORE_ID],
    );
    const originalFulfillment = before.rows[0]?.fulfillment_status ?? 'pending';
    await db.query(
        `UPDATE sales SET fulfillment_status = 'cancelled' WHERE transaction_id = $1 AND store_id = $2`,
        [saleId, STORE_ID],
    );
    const afterCancelRevenue = await req('GET', `/lodge/revenue?startDate=${day(-1)}&endDate=${day(1)}`, undefined, H);
    check('a cancelled sale drops out of room revenue',
        near(afterCancelRevenue.data?.roomRevenue, 0),
        `roomRevenue=${afterCancelRevenue.data?.roomRevenue}`);
    const dashAfter = await req('GET', `/reports/dashboard?startDate=${day(-1)}&endDate=${day(1)}`, undefined, H);
    check('and out of the dashboard too, so the two still agree',
        near(Number(dashAfter.data?.sales?.totalRevenue), 0, 0.05),
        `dashboard=${dashAfter.data?.sales?.totalRevenue}`);
    // Restore it; fulfillment_status is NOT NULL, so put back what was there.
    await db.query(
        `UPDATE sales SET fulfillment_status = $3 WHERE transaction_id = $1 AND store_id = $2`,
        [saleId, STORE_ID, originalFulfillment],
    );

    // --------------------------------------------------------- the gate ---

    const tillRooms = await req('GET', '/lodge/rooms', undefined, TILL);
    check('a shop on the entry tier is refused the rooms API',
        tillRooms.status === 402 && tillRooms.data?.code === 'FEATURE_NOT_IN_PLAN',
        `${tillRooms.status} ${tillRooms.data?.code}`);
    check('the refusal names the tier that includes rooms',
        tillRooms.data?.requiredPlanName === 'Branches',
        `requiredPlanName=${tillRooms.data?.requiredPlanName}`);
    check('the refusal names the capability, so the nudge can read properly',
        tillRooms.data?.module === 'lodge', `module=${tillRooms.data?.module}`);

    const tillBooks = await req('POST', '/lodge/bookings', {
        roomId: 'anything', guestName: 'Nope', checkIn: day(0), checkOut: day(1),
    }, TILL);
    check('the gate holds on writes too, not only reads', tillBooks.status === 402,
        `status=${tillBooks.status}`);

    const anon = await req('GET', '/lodge/rooms');
    check('the rooms API needs a sign-in', anon.status === 401, `status=${anon.status}`);

    // A Super Admin grant is how one shop gets a capability its tier lacks.
    await db.query(
        `UPDATE store_settings SET enabled_modules = ARRAY['lodge'] WHERE store_id = $1`,
        [TILL_STORE_ID],
    );
    const granted = await req('GET', '/lodge/rooms', undefined, TILL);
    check('a Super Admin grant unlocks rooms for one shop', granted.status === 200,
        `status=${granted.status}`);

    // ------------------------------------------ the shop that never cares ---

    const PLAIN = await login(PLAIN_EMAIL);
    const plainSale = await req('POST', '/sales', {
        cart: [],
        subtotal: 0, tax: 0, total: 0, discount: 0,
        refundStatus: 'none', paymentStatus: 'paid', amountPaid: 0,
        payments: [],
    }, PLAIN);
    // An empty cart is refused for its own reasons; what matters is that it is
    // not refused BECAUSE the lodge tables exist.
    check('a shop that never opens Rooms is untouched by it',
        plainSale.status !== 500, `status=${plainSale.status}`);

    const plainRooms = await req('GET', '/lodge/rooms', undefined, PLAIN);
    check('a shop with no rooms gets an empty list, not an error',
        plainRooms.status === 200 && Array.isArray(plainRooms.data) && plainRooms.data.length === 0,
        `${plainRooms.status} ${show(plainRooms.data, 120)}`);

    const plainRevenue = await req('GET', `/lodge/revenue?startDate=${day(-1)}&endDate=${day(1)}`, undefined, PLAIN);
    check('a shop with no rooms reports zeroes rather than NaN',
        plainRevenue.status === 200
        && plainRevenue.data?.roomRevenue === 0
        && plainRevenue.data?.occupancyPct === 0
        && plainRevenue.data?.adr === 0,
        show(plainRevenue.data, 200));

    // ------------------------------------------------- rooms out of service ---

    const busyOut = await req('PATCH', `/lodge/rooms/${roomA.data.id}`, { status: 'out_of_service' }, H);
    check('a room with a live booking on it cannot be retired',
        busyOut.status === 409 && busyOut.data?.code === 'ROOM_HAS_BOOKINGS', `status=${busyOut.status}`);

    // A room of its own: every other room in this run has a stay on it, and
    // refusing to retire THOSE is the previous check.
    const spare = await req('POST', '/lodge/rooms', { name: '201', roomType: 'Standard Room', rate: 450 }, H);
    const freeOut = await req('PATCH', `/lodge/rooms/${spare.data?.id}`, { status: 'out_of_service' }, H);
    check('an unbooked room can be marked out of service', freeOut.status === 200
        && freeOut.data?.status === 'out_of_service', `status=${freeOut.status}`);

    const bookOut = await req('POST', '/lodge/bookings', {
        roomId: spare.data?.id, guestName: 'Nope', checkIn: day(40), checkOut: day(41),
    }, H);
    check('an out-of-service room cannot be booked',
        bookOut.status === 409 && bookOut.data?.code === 'ROOM_OUT_OF_SERVICE', `status=${bookOut.status}`);

    const backIn = await req('PATCH', `/lodge/rooms/${spare.data?.id}`, { status: 'active' }, H);
    check('and it can be put back in service', backIn.status === 200
        && backIn.data?.status === 'active', `status=${backIn.status}`);

    // ------------------------------------------------------ idempotent boot ---

    const constraint = await db.query(
        `SELECT 1 FROM pg_constraint WHERE conname = 'room_bookings_no_overlap'`,
    );
    check('the range-exclusion constraint is the net under the row lock',
        constraint.rowCount === 1,
        constraint.rowCount === 1 ? '' : 'absent — btree_gist may be unavailable; the row lock still guards',
    );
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

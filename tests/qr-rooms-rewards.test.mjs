/**
 * Booking a room from a QR code, and the reward the guest carries away.
 *
 * The loop this covers, end to end, against a real server and a real database:
 *
 *   a lodge prints a code  →  a guest scans it and sees rooms, with pictures
 *   →  joins with name, phone and birthday  →  is handed a reward CODE
 *   →  books a room, which is held against anyone else booking those nights
 *   →  the desk sees it as new and confirms it
 *   →  the guest comes back and the till spends the code, once and only once
 *
 * The three properties worth the test:
 *
 *   - a welcome reward is issued ONCE per member, however many codes they scan;
 *   - a booking from a phone HOLDS the room, so the same nights cannot be sold
 *     twice — this is the one invariant a lodge cannot lose;
 *   - a reward code is single-use, and says why when it is not.
 *
 * Usage:
 *   API_URL=http://localhost:5000/api \
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   node tests/qr-rooms-rewards.test.mjs
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';

const RUN = `qrr-${Date.now()}`;
const STORE = `store-${RUN}`;
const OWNER = `owner-${RUN}`;
const PASSWORD = 'qrrooms-password-1';
const EMAIL = `${OWNER}@test.local`;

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

const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

const cleanup = async () => {
    for (const t of [
        'member_rewards', 'customer_order_items', 'customer_orders', 'qr_order_codes',
        'qr_order_settings', 'store_promotions', 'room_bookings', 'rooms',
        'loyalty_points', 'loyalty_programs', 'sale_items', 'sales', 'payments',
        'products', 'categories', 'customers', 'audit_logs', 'notifications',
        'accounts', 'store_settings',
    ]) {
        await db.query(`DELETE FROM ${t} WHERE store_id = $1`, [STORE]).catch(() => {});
    }
    await db.query('DELETE FROM audit_logs WHERE user_id = $1', [OWNER]).catch(() => {});
    await db.query('UPDATE users SET current_store_id = NULL WHERE id = $1', [OWNER]).catch(() => {});
    await db.query('DELETE FROM users WHERE id = $1', [OWNER]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = $1', [STORE]).catch(() => {});
};

const run = async () => {
    await db.connect();
    await cleanup();

    // A lodge, paid up, with the Rooms capability granted outright so the test
    // is about rooms rather than about which tier includes them.
    await db.query(
        `INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at, owner_id, business_types)
         VALUES ($1, $2, 'active', 'active', 'plan_enterprise', $3, $4, ARRAY['lodge'])`,
        [STORE, `Riverside Lodge ${RUN}`, new Date(Date.now() + 90 * 86400000), OWNER],
    );
    await db.query(
        `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
         VALUES ($1, 'Lodge Owner', $2, $3, 'admin', $4, TRUE)`,
        [OWNER, EMAIL, bcrypt.hashSync(PASSWORD, 10), STORE],
    );
    await db.query(
        `INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit, lodge_enabled, enabled_modules)
         VALUES ($1, $2, 0, '{"symbol":"K","code":"ZMW","position":"before"}', 5, FALSE, TRUE, ARRAY['lodge'])`,
        [STORE, `Riverside Lodge ${RUN}`],
    );

    const login = await req('POST', '/auth/login', { email: EMAIL, password: PASSWORD });
    const token = login.data?.token;
    if (!token) { check('the lodge owner can sign in', false, `status=${login.status}`); return; }
    const H = { Authorization: `Bearer ${token}` };

    // ── The lodge sets its copy and its welcome reward ──────────────────────
    const saved = await req('PUT', '/qr-ordering/settings', {
        enabled: true,
        welcomeMessage: 'Kitchen closes at 22:00',
        roomsWelcomeMessage: 'Rooms are ready from 14:00. Breakfast is included.',
        joinOfferEnabled: true,
        joinOfferPercent: 10,
        joinOfferMessage: 'Thanks for joining — 10% off your next stay with us.',
        joinOfferValidDays: 90,
    }, H);
    check('the lodge can set its own greeting and welcome reward in one save',
        saved.status === 200
        && saved.data?.settings?.roomsWelcomeMessage?.startsWith('Rooms are ready')
        && saved.data?.settings?.joinOfferEnabled === true
        && saved.data?.settings?.joinOfferPercent === 10,
        `status=${saved.status} ${JSON.stringify(saved.data?.settings ?? {}).slice(0, 120)}`);

    // ── Two rooms, one with pictures ────────────────────────────────────────
    const roomA = await req('POST', '/lodge/rooms', {
        name: 'Chalet 1', roomType: 'Chalet', rate: 450, capacity: 2,
        description: 'A view of the river and a veranda of your own.',
        imageUrls: ['/uploads/rooms/chalet-1.jpg', 'javascript:alert(1)', 'https://cdn.example.com/chalet-1b.jpg'],
    }, H);
    const roomB = await req('POST', '/lodge/rooms', {
        name: 'Chalet 2', roomType: 'Chalet', rate: 450, capacity: 2,
    }, H);
    check('a room takes photographs and a line for the guest to read',
        roomA.status === 201
        && Array.isArray(roomA.data?.imageUrls)
        && roomA.data.imageUrls.length === 2
        && roomA.data.description?.startsWith('A view of the river'),
        `status=${roomA.status} images=${JSON.stringify(roomA.data?.imageUrls)}`);
    check('and a javascript: url is not one of them',
        !(roomA.data?.imageUrls || []).some(u => String(u).toLowerCase().startsWith('javascript:')),
        JSON.stringify(roomA.data?.imageUrls));

    // ── A code that opens the rooms, not the menu ───────────────────────────
    const codes = await req('POST', '/qr-ordering/codes', { kind: 'rooms', labels: ['Reception'] }, H);
    const roomsCode = codes.data?.codes?.[0];
    check('the lodge can print a code that opens its rooms',
        codes.status === 201 && roomsCode?.kind === 'rooms' && !!roomsCode?.token,
        `status=${codes.status} kind=${roomsCode?.kind}`);

    const tableCodes = await req('POST', '/qr-ordering/codes', { labels: ['Table 1'] }, H);
    const tableCode = tableCodes.data?.codes?.[0];
    check('and a code with no kind is still a table, as every code printed before was',
        tableCode?.kind === 'table', `kind=${tableCode?.kind}`);

    // ── The scan ────────────────────────────────────────────────────────────
    const scan = await req('GET', `/order/${roomsCode.token}`);
    check('scanning it shows the rooms, not a menu',
        scan.status === 200 && scan.data?.kind === 'rooms' && Array.isArray(scan.data?.rooms) && scan.data.rooms.length === 2,
        `status=${scan.status} kind=${scan.data?.kind} rooms=${scan.data?.rooms?.length}`);
    check('with the pictures the guest is choosing between',
        (scan.data?.rooms || []).find(r => r.name === 'Chalet 1')?.images?.length === 2,
        JSON.stringify((scan.data?.rooms || []).map(r => [r.name, r.images?.length])));
    check('and the greeting written for a guest, not for a diner',
        scan.data?.welcomeMessage?.startsWith('Rooms are ready'),
        scan.data?.welcomeMessage);
    check('the welcome reward is advertised BEFORE the form, because it is the reason to fill it in',
        scan.data?.joinOffer?.percent === 10 && scan.data?.joinOffer?.message?.includes('10% off'),
        JSON.stringify(scan.data?.joinOffer));
    check('tonight and tomorrow by default, so a guest in reception need pick no dates',
        scan.data?.stay?.nights === 1 && scan.data?.stay?.from === day(0),
        JSON.stringify(scan.data?.stay));

    // Rooms scanning has its own switch, and the lodge never touched the one
    // in the Menu app: a lodge with no restaurant must still work.
    const settingsNow = await req('GET', '/qr-ordering/settings', undefined, H);
    check('a lodge does not have to find a table-ordering switch to take bookings',
        settingsNow.data?.settings?.roomsEnabled === true,
        JSON.stringify(settingsNow.data?.settings?.roomsEnabled));

    const roomsOff = await req('PUT', '/qr-ordering/settings', { roomsEnabled: false }, H);
    const whileOff = await req('GET', `/order/${roomsCode.token}`);
    check('turning it off closes the rooms code, in words about rooms',
        roomsOff.data?.settings?.roomsEnabled === false
        && whileOff.status === 503 && whileOff.data?.code === 'QR_ROOMS_OFF',
        `status=${whileOff.status} ${whileOff.data?.code}`);
    await req('PUT', '/qr-ordering/settings', { roomsEnabled: true }, H);

    const menuScan = await req('GET', `/order/${tableCode.token}`);
    check('a table code still shows the menu and no rooms',
        menuScan.status === 200 && menuScan.data?.kind === 'table' && menuScan.data?.rooms === undefined
        && menuScan.data?.welcomeMessage === 'Kitchen closes at 22:00',
        `kind=${menuScan.data?.kind} welcome=${menuScan.data?.welcomeMessage}`);

    // ── A table code is a MENU code, and only that ──────────────────────────
    //
    // A room night is sold through an ordinary product, and creating a room
    // puts that product in a category called Rooms. Left alone it turns up on
    // the table menu: a customer ordering a beer is offered a bed — at no
    // particular dates, against no particular room — and one code appears to
    // open both halves of the business.
    const DRINK = `prod-${RUN}-drink`;
    const DRINK_SECTION = `cat-${RUN}-drink`;
    // A section only reaches a customer's phone once somebody puts it on the
    // menu; the Rooms category the lodge app creates never is.
    await db.query(
        `INSERT INTO categories (id, name, attributes, store_id, sort_order, on_menu)
         VALUES ($1, 'Drinks', '[]', $2, 10, TRUE)`,
        [DRINK_SECTION, STORE],
    );
    await db.query(
        `INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id, image_urls, tax_class, category_id, track_stock)
         VALUES ($1, 'Mosi Lager 375ml', $2, 25.00, 15.00, 40, 'active', $3, '{}', 'standard', $4, true)`,
        [DRINK, `DRINK-${RUN}`, STORE, DRINK_SECTION],
    );
    const roomNight = (await db.query('SELECT DISTINCT product_id FROM rooms WHERE store_id = $1', [STORE]))
        .rows.map(r => r.product_id);

    const menuAgain = await req('GET', `/order/${tableCode.token}`);
    const onMenu = (menuAgain.data?.menu || []).flatMap(sec => sec.items.map(i => i.id));
    check('the table menu carries the drink',
        onMenu.includes(DRINK), JSON.stringify(onMenu));
    check('and not one of the room nights, however they are categorised',
        roomNight.length > 0 && !roomNight.some(id => onMenu.includes(id)),
        `rooms=${JSON.stringify(roomNight)} menu=${JSON.stringify(onMenu)}`);
    check('so no section of the menu is called Rooms',
        !(menuAgain.data?.menu || []).some(sec => /room/i.test(sec.name)),
        JSON.stringify((menuAgain.data?.menu || []).map(sec => sec.name)));

    // ── The two lists of codes never mix ────────────────────────────────────
    const roomsOnly = await req('GET', '/qr-ordering/codes?kind=rooms', undefined, H);
    const tablesOnly = await req('GET', '/qr-ordering/codes?kind=table', undefined, H);
    check('the Rooms app sees its own code and nothing else',
        roomsOnly.status === 200
        && roomsOnly.data.codes.length === 1
        && roomsOnly.data.codes[0].label === 'Reception',
        JSON.stringify((roomsOnly.data?.codes || []).map(c => [c.label, c.kind])));
    check('and the Menu app sees only the table',
        tablesOnly.data?.codes?.length === 1 && tablesOnly.data.codes[0].label === 'Table 1',
        JSON.stringify((tablesOnly.data?.codes || []).map(c => [c.label, c.kind])));

    // ── Joining, and the reward that comes with it ──────────────────────────
    const joined = await req('POST', `/order/${roomsCode.token}/join`, {
        name: 'Chanda Mwale', phone: '0977123456', birthMonth: 12, birthDay: 3, optIn: true,
    });
    const memberToken = joined.data?.memberToken;
    const welcome = joined.data?.welcomeReward;
    const MH = { 'X-Member-Token': memberToken };
    check('joining hands the guest a reward with a code they can bring back',
        joined.status === 201 && !!memberToken
        && !!welcome?.code && welcome.discountPercent === 10 && welcome.status === 'issued',
        `status=${joined.status} code=${welcome?.code} percent=${welcome?.discountPercent}`);
    check('the code is readable down a phone line — no O, no 0, no I, no 1',
        /^WELCOME-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4,6}$/.test(welcome?.code || ''),
        welcome?.code);
    check('it expires, so a 10% promise does not sit open for ever',
        !!welcome?.expiresAt && new Date(welcome.expiresAt).getTime() > Date.now(),
        welcome?.expiresAt);

    // The same person, scanning the restaurant's code later the same evening,
    // with the token their phone is already holding.
    const rejoin = await req('POST', `/order/${tableCode.token}/join`, {
        name: 'Chanda Mwale', phone: '0977123456',
    }, MH);
    check('scanning a second code the same evening does not hand out a second welcome',
        rejoin.data?.welcomeReward?.code === welcome?.code,
        `first=${welcome?.code} again=${rejoin.data?.welcomeReward?.code}`);
    check('and does not sign the phone out of the first one',
        rejoin.data?.memberToken === memberToken,
        `same=${rejoin.data?.memberToken === memberToken}`);

    const inCrm = await db.query(
        `SELECT name, phone, birth_month, birth_day, marketing_opt_in, member_since
           FROM customers WHERE store_id = $1`,
        [STORE],
    );
    check('their details are in the CRM, on an ordinary customer record',
        inCrm.rowCount === 1
        && inCrm.rows[0].name === 'Chanda Mwale'
        && Number(inCrm.rows[0].birth_month) === 12
        && inCrm.rows[0].marketing_opt_in === true
        && !!inCrm.rows[0].member_since,
        JSON.stringify(inCrm.rows[0] ?? {}));

    // A room night is not something a phone can put on a kitchen ticket, even
    // by sending the product id straight at the server.
    const sneaked = await req('POST', `/order/${tableCode.token}/orders`, {
        items: [{ productId: roomNight[0], quantity: 1 }],
    }, MH);
    check('a room night cannot be ordered from the table, id and all',
        sneaked.status === 400, `status=${sneaked.status} ${JSON.stringify(sneaked.data).slice(0, 90)}`);

    // The reward only works if a shop that switches scanning on has one.
    const colDefault = await db.query(
        `SELECT column_default FROM information_schema.columns
          WHERE table_name = 'qr_order_settings' AND column_name = 'join_offer_enabled'`,
    );
    check('a shop that turns scanning on starts WITH a welcome reward, not without one',
        /true/i.test(String(colDefault.rows[0]?.column_default || '')),
        String(colDefault.rows[0]?.column_default));

    // ── Booking, and the room being held ────────────────────────────────────
    const chalet1 = (scan.data?.rooms || []).find(r => r.name === 'Chalet 1');
    const booked = await req('POST', `/order/${roomsCode.token}/bookings`, {
        roomId: chalet1.id, checkIn: day(3), checkOut: day(5), note: 'Late arrival, around 21:00',
    }, MH);
    check('the guest can book the room they picked',
        booked.status === 201
        && booked.data?.booking?.roomName === 'Chalet 1'
        && booked.data.booking.nights === 2
        && booked.data.booking.estimatedTotal === 900
        && booked.data.booking.status === 'awaiting_confirmation',
        `status=${booked.status} ${JSON.stringify(booked.data?.booking ?? {}).slice(0, 140)}`);

    const held = await req('GET', `/order/${roomsCode.token}?from=${day(3)}&to=${day(5)}`);
    check('and the room is then held — nobody else is shown it as free',
        (held.data?.rooms || []).find(r => r.name === 'Chalet 1')?.available === false
        && (held.data?.rooms || []).find(r => r.name === 'Chalet 2')?.available === true,
        JSON.stringify((held.data?.rooms || []).map(r => [r.name, r.available])));

    // A second guest, same nights, same room: the one thing a lodge cannot get
    // wrong.
    const joined2 = await req('POST', `/order/${roomsCode.token}/join`, {
        name: 'Temwa Banda', phone: '0966555444',
    });
    const MH2 = { 'X-Member-Token': joined2.data?.memberToken };
    const clash = await req('POST', `/order/${roomsCode.token}/bookings`, {
        roomId: chalet1.id, checkIn: day(4), checkOut: day(6),
    }, MH2);
    check('a second guest cannot take nights that overlap the first',
        clash.status === 409 && clash.data?.code === 'ROOM_TAKEN',
        `status=${clash.status} ${clash.data?.code}`);

    const nextDoor = await req('POST', `/order/${roomsCode.token}/bookings`, {
        roomId: (scan.data.rooms.find(r => r.name === 'Chalet 2')).id, checkIn: day(4), checkOut: day(6),
    }, MH2);
    check('but the room next door is still theirs to take',
        nextDoor.status === 201, `status=${nextDoor.status} ${nextDoor.data?.message || ''}`);

    const stranger = await req('POST', `/order/${roomsCode.token}/bookings`, {
        roomId: chalet1.id, checkIn: day(20), checkOut: day(21),
    });
    check('somebody who has not joined is asked to, rather than booking anonymously',
        stranger.status === 401 && stranger.data?.code === 'MEMBER_REQUIRED',
        `status=${stranger.status} ${stranger.data?.code}`);

    const wrongCode = await req('POST', `/order/${tableCode.token}/bookings`, {
        roomId: chalet1.id, checkIn: day(20), checkOut: day(21),
    }, MH);
    check('a table code cannot be used to book a room',
        wrongCode.status === 400 && wrongCode.data?.code === 'QR_CODE_NOT_ROOMS',
        `status=${wrongCode.status} ${wrongCode.data?.code}`);

    const backwards = await req('POST', `/order/${roomsCode.token}/bookings`, {
        roomId: chalet1.id, checkIn: day(9), checkOut: day(9),
    }, MH);
    check('leaving on the day you arrive is refused rather than stored as nought nights',
        backwards.status === 400, `status=${backwards.status}`);

    const mine = await req('GET', `/order/${roomsCode.token}/bookings`, undefined, MH);
    check('the guest can see what they asked for, in words they understand',
        mine.status === 200
        && mine.data?.bookings?.length === 1
        && mine.data.bookings[0].status === 'awaiting_confirmation',
        `status=${mine.status} ${JSON.stringify(mine.data?.bookings?.[0] ?? {}).slice(0, 120)}`);

    // ── The desk ────────────────────────────────────────────────────────────
    const deskList = await req('GET', '/lodge/bookings', undefined, H);
    const fromPhone = (Array.isArray(deskList.data) ? deskList.data : deskList.data?.bookings || [])
        .find(b => b.id === booked.data.booking.id);
    check('the desk sees it as a booking that came from a phone and is not confirmed yet',
        !!fromPhone && fromPhone.source === 'qr' && !fromPhone.confirmedAt,
        `source=${fromPhone?.source} confirmedAt=${fromPhone?.confirmedAt}`);

    const confirmed = await req('POST', `/lodge/bookings/${booked.data.booking.id}/confirm`, {}, H);
    check('the desk can confirm it',
        confirmed.status === 200 && !!confirmed.data?.confirmedAt,
        `status=${confirmed.status} confirmedAt=${confirmed.data?.confirmedAt}`);
    const twice = await req('POST', `/lodge/bookings/${booked.data.booking.id}/confirm`, {}, H);
    check('and confirming twice is the same as confirming once',
        twice.status === 200 && twice.data?.confirmedAt === confirmed.data?.confirmedAt,
        `status=${twice.status}`);

    const guestView = await req('GET', `/order/${roomsCode.token}/bookings`, undefined, MH);
    check('which the guest then reads as confirmed',
        guestView.data?.bookings?.[0]?.status === 'confirmed',
        guestView.data?.bookings?.[0]?.status);

    // ── The reward, spent at the till ───────────────────────────────────────
    const typedBadly = await req('GET', `/qr-ordering/rewards/lookup/${welcome.code.toLowerCase().replace('-', ' ')}`, undefined, H);
    check('the till finds the code however the customer reads it out',
        typedBadly.status === 200 && typedBadly.data?.ok === true
        && typedBadly.data?.reward?.discountPercent === 10,
        `ok=${typedBadly.data?.ok} ${typedBadly.data?.reason || ''}`);

    const spent = await req('POST', `/qr-ordering/rewards/${welcome.code}/redeem`, { saleId: 'SALE-TEST-1' }, H);
    check('spending it records which sale spent it',
        spent.status === 200 && spent.data?.reward?.status === 'redeemed'
        && spent.data.reward.redeemedSaleId === 'SALE-TEST-1',
        `status=${spent.status} ${JSON.stringify(spent.data?.reward ?? {}).slice(0, 120)}`);

    const again = await req('POST', `/qr-ordering/rewards/${welcome.code}/redeem`, { saleId: 'SALE-TEST-2' }, H);
    check('and it cannot be spent twice',
        again.status === 409 && again.data?.code === 'REWARD_ALREADY_USED',
        `status=${again.status} ${again.data?.code} ${again.data?.message || ''}`);

    const nonsense = await req('GET', '/qr-ordering/rewards/lookup/WELCOME-ZZZZ', undefined, H);
    check('a code that was never issued says so in words a cashier can repeat',
        nonsense.data?.ok === false && nonsense.data?.code === 'REWARD_NOT_FOUND',
        nonsense.data?.reason);

    // Expiry is read from the clock, not from a nightly job.
    await db.query(
        `UPDATE member_rewards SET expires_at = NOW() - INTERVAL '1 day'
          WHERE store_id = $1 AND kind = 'join' AND status = 'issued'`,
        [STORE],
    );
    const stale = await req('POST', '/qr-ordering/rewards', {
        customerId: inCrm.rows[0] ? (await db.query('SELECT id FROM customers WHERE store_id = $1 LIMIT 1', [STORE])).rows[0].id : '',
        label: 'Sorry about the wait', discountPercent: 15, validDays: 1,
    }, H);
    check('a shop can hand a reward out by hand, for the apology or the regular',
        stale.status === 201 && stale.data?.reward?.discountPercent === 15 && stale.data.reward.kind === 'manual',
        `status=${stale.status} ${JSON.stringify(stale.data?.reward ?? {}).slice(0, 100)}`);
    await db.query(
        `UPDATE member_rewards SET expires_at = NOW() - INTERVAL '1 day' WHERE id = $1`,
        [stale.data.reward.id],
    );
    const expired = await req('GET', `/qr-ordering/rewards/lookup/${stale.data.reward.code}`, undefined, H);
    check('an expired reward reads as expired without waiting for a nightly job',
        expired.data?.ok === false && expired.data?.code === 'REWARD_EXPIRED',
        `${expired.data?.code} ${expired.data?.reason || ''}`);
    const spendExpired = await req('POST', `/qr-ordering/rewards/${stale.data.reward.code}/redeem`, {}, H);
    check('and cannot be spent',
        spendExpired.status === 409, `status=${spendExpired.status}`);

    const list = await req('GET', '/qr-ordering/rewards', undefined, H);
    check('the CRM can see who holds what and what has come back',
        list.status === 200 && list.data?.totals?.redeemed === 1 && list.data.rewards.length >= 2
        && list.data.rewards.every(r => !!r.customerName),
        `status=${list.status} totals=${JSON.stringify(list.data?.totals)}`);

    // ── Switched off means off ──────────────────────────────────────────────
    await req('PUT', '/qr-ordering/settings', { joinOfferEnabled: false }, H);
    const joined3 = await req('POST', `/order/${roomsCode.token}/join`, {
        name: 'Mwila Phiri', phone: '0955222111',
    });
    check('with the welcome offer off, joining hands out no reward',
        joined3.data?.welcomeReward === null || joined3.data?.welcomeReward === undefined,
        JSON.stringify(joined3.data?.welcomeReward));
    const scanOff = await req('GET', `/order/${roomsCode.token}`);
    check('and the scan stops advertising one',
        scanOff.data?.joinOffer === null, JSON.stringify(scanOff.data?.joinOffer));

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

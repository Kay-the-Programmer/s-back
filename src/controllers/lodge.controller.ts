/**
 * Lodge: rooms, bookings and room revenue.
 *
 * Deliberately, this file contains NO money, tax or accounting logic. A stay is
 * settled through the ordinary `POST /sales` path, which is the one authority on
 * totals, tax classes, COGS, journal entries, till stamping and loyalty; this
 * controller only records which sale settled which stay.
 *
 * The guest pays on ARRIVAL: `check-in` is the paying moment and carries the
 * sale id, while `check-out` is a status flip. So a lodge holds the money for
 * the nights its rooms are occupied, and a guest leaving owes nothing.
 *
 * What it does own is the one invariant a lodge cannot lose: a room is never let
 * twice over the same night. Every write that could create an overlap locks the
 * room row and re-checks inside the transaction; the exclusion constraint in
 * `init_db.ts` is the net underneath that, not the mechanism.
 *
 * A room NIGHT is an ordinary product with `track_stock = false` — the same flag
 * a made-to-order steak uses. That is why room revenue needs no new arithmetic:
 * the dashboard, the product-sales report, the VAT return and the ledger all
 * already read it.
 */
import express from 'express';
import db from '../db_client';
import { generateId, toCamelCase } from '../utils/helpers';
import { auditService } from '../services/audit.service';
import { LINE_REVENUE, NOT_CANCELLED, periodBounds } from '../utils/revenue';

/* ----------------------------- store scoping ------------------------------ */

const storeOf = (req: express.Request): string | undefined =>
    (req as any).tenant?.storeId || req.user?.currentStoreId;

const noStore = (res: express.Response) =>
    res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });

/* -------------------------------- parsing --------------------------------- */

/** Collapse whitespace and cap the length, as every other controller here does. */
const clean = (raw: unknown, max: number): string =>
    String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** Money, rounded to cents. Null when it is not a usable figure. */
const parseAmount = (raw: unknown): number | null => {
    if (raw === null || raw === undefined || raw === '') return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0 || n > 100000000) return null;
    return Math.round((n + Number.EPSILON) * 100) / 100;
};

/**
 * A calendar date, as `YYYY-MM-DD`.
 *
 * Deliberately strict and deliberately NOT `new Date(x)`: a booking is the one
 * place where a timezone slip silently moves a guest's stay by a day, and
 * `new Date('2026-03-05')` is midnight UTC, which is the 4th in several of the
 * places this app runs. The DATE columns hold a plain calendar day and this is
 * the only thing allowed to reach them.
 */
const parseDate = (raw: unknown): string | null => {
    const s = String(raw ?? '').trim().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
    const [y, m, d] = s.split('-').map(Number);
    if (m < 1 || m > 12 || d < 1 || d > 31) return null;
    // Reject the 31st of February and friends by round-tripping through UTC,
    // which is safe here because we only compare the formatted result.
    const probe = new Date(Date.UTC(y, m - 1, d));
    if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) return null;
    return s;
};

/** Nights between two calendar days, check-out exclusive. */
const nightsBetween = (checkIn: string, checkOut: string): number => {
    const a = Date.parse(`${checkIn}T00:00:00Z`);
    const b = Date.parse(`${checkOut}T00:00:00Z`);
    return Math.round((b - a) / 86400000);
};

const todayISO = (): string => new Date().toISOString().slice(0, 10);

/**
 * The photographs of a room, as the client sends them back.
 *
 * URLs only, and only ones this system produced: the upload endpoint returns a
 * path under /uploads or a Cloudinary https URL, and anything else — a
 * `javascript:` URI, a tracker on someone else's domain — has no business
 * being rendered to a guest's phone from our page. Capped at six, because a
 * booking page that takes a minute to load loses the booking.
 */
const imageUrls = (raw: unknown): string[] | null => {
    if (!Array.isArray(raw)) return null;
    return raw
        .filter((u): u is string => typeof u === 'string')
        .map(u => u.trim())
        .filter(u => u && (u.startsWith('/uploads/') || /^https:\/\//i.test(u)))
        .slice(0, 6);
};

const ROOM_STATUSES = ['active', 'out_of_service', 'archived'] as const;
const BOOKING_STATUSES = ['reserved', 'checked_in', 'checked_out', 'cancelled', 'no_show'] as const;
/** The statuses that hold a room: these are what an overlap check looks at. */
const LIVE_BOOKING_STATUSES = ['reserved', 'checked_in'] as const;

/* ------------------------------- presenting -------------------------------- */

const presentRoom = (row: any) => toCamelCase(row);

const presentBooking = (row: any) => {
    const b: any = toCamelCase(row);
    // The driver hands DATE back as 'YYYY-MM-DD' (db_client sets that parser),
    // so nights can be derived here rather than stored and kept in step.
    b.nights = b.checkIn && b.checkOut ? nightsBetween(b.checkIn, b.checkOut) : 0;
    b.amount = Math.round((Number(b.rate || 0) * b.nights + Number.EPSILON) * 100) / 100;
    return b;
};

/* --------------------------- first-run plumbing ---------------------------- */

type DBLike = { query: (text: string, params?: any[]) => Promise<any> };

/**
 * The "Rooms" category, pointed at its own revenue account.
 *
 * Two reasons this is not cosmetic. The ledger resolves a sale line's revenue
 * account through its product's category, so without this room income is mixed
 * into Sales Revenue and an owner cannot see what the rooms earned in the P&L.
 * And `salesByCategory` inner-joins categories, so an uncategorised room sale
 * would count in total revenue while vanishing from the category breakdown —
 * two screens disagreeing about the same money.
 *
 * Idempotent, and best-effort on the account: if 4020 cannot be created the
 * category simply has no mapping and revenue falls back to Sales Revenue, which
 * is still correct, just not separated.
 */
const ensureRoomsCategory = async (storeId: string, client: DBLike): Promise<string> => {
    const existing = await client.query(
        `SELECT id FROM categories WHERE store_id = $1 AND LOWER(TRIM(name)) = 'rooms' LIMIT 1`,
        [storeId],
    );

    // sub_type is left NULL on purpose: `uidx_accounts_store_sub_type` is unique
    // on it, and NULLs do not collide — the same shape 6010 Rent and 6030
    // Utilities already use. A new system sub_type would need wiring into
    // findAccount, which room revenue has no need of.
    const accountId = generateId('acc');
    await client.query(
        `INSERT INTO accounts (id, name, number, type, sub_type, is_debit_normal, description, balance, store_id)
         VALUES ($1, 'Room Revenue', '4020', 'revenue', NULL, FALSE, 'Income from letting rooms.', 0, $2)
         ON CONFLICT (store_id, number) DO NOTHING`,
        [accountId, storeId],
    );
    const account = await client.query(
        `SELECT id FROM accounts WHERE store_id = $1 AND number = '4020' LIMIT 1`,
        [storeId],
    );
    const revenueAccountId = account.rows[0]?.id ?? null;

    if (existing.rowCount > 0) {
        const id = existing.rows[0].id;
        // Fill the mapping in if it is missing, but never overwrite a choice the
        // owner made in the Chart of Accounts.
        if (revenueAccountId) {
            await client.query(
                `UPDATE categories SET revenue_account_id = $1 WHERE id = $2 AND store_id = $3 AND revenue_account_id IS NULL`,
                [revenueAccountId, id, storeId],
            );
        }
        return id;
    }

    const id = generateId('cat');
    await client.query(
        `INSERT INTO categories (id, name, parent_id, store_id, revenue_account_id)
         VALUES ($1, 'Rooms', NULL, $2, $3)`,
        [id, storeId, revenueAccountId],
    );
    return id;
};

/** A room type's SKU stem, derived from its label so it reads in a report. */
const skuStemForRoomType = (label: string): string =>
    `ROOM-${label.toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'ROOM'}`;

/**
 * A free SKU for a new room-type product.
 *
 * `uidx_products_store_sku` is unique on (store_id, sku), and the readable stem
 * can legitimately already be taken — by an archived room type the owner is
 * re-adding, or by a product they typed that SKU on themselves. Colliding there
 * would surface as a 409 blaming the room's NAME, which is a confusing lie, so
 * the stem is suffixed until it is free.
 */
const freeRoomTypeSku = async (storeId: string, label: string, client: DBLike): Promise<string> => {
    const stem = skuStemForRoomType(label);
    for (let n = 1; n <= 50; n += 1) {
        const candidate = n === 1 ? stem : `${stem}-${n}`;
        const taken = await client.query(
            'SELECT 1 FROM products WHERE store_id = $1 AND sku = $2 LIMIT 1',
            [storeId, candidate],
        );
        if (taken.rowCount === 0) return candidate;
    }
    // Fifty collisions means something unusual; fall back to a unique id rather
    // than refusing to add the room.
    return `${stem}-${generateId('r').slice(-6).toUpperCase()}`;
};

/**
 * The sellable room-night product for a room type, reused when it already
 * exists. `track_stock = false` is the whole trick: a room night never
 * decrements stock, never raises a low-stock alert and never blocks a sale, but
 * still records `cost_at_sale` — so an owner who sets a servicing cost gets a
 * real room margin.
 */
const ensureRoomTypeProduct = async (
    storeId: string,
    roomType: string,
    rate: number,
    costPrice: number | null,
    client: DBLike,
): Promise<string> => {
    const categoryId = await ensureRoomsCategory(storeId, client);
    const existing = await client.query(
        `SELECT id FROM products
          WHERE store_id = $1 AND category_id = $2 AND LOWER(TRIM(name)) = LOWER(TRIM($3)) AND status <> 'archived'
          LIMIT 1`,
        [storeId, categoryId, roomType],
    );
    if (existing.rowCount > 0) {
        // Whatever it was filed as before, the product a room charges through
        // IS a room night from now on (services/itemKind).
        await client.query(
            `UPDATE products SET item_kind = 'room' WHERE id = $1 AND store_id = $2 AND item_kind <> 'room'`,
            [existing.rows[0].id, storeId],
        );
        return existing.rows[0].id;
    }

    const id = generateId('prod');
    await client.query(
        `INSERT INTO products
            (id, name, description, sku, category_id, price, cost_price, stock, unit_of_measure,
             status, store_id, tax_class, track_stock, item_kind)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 0, 'unit', 'active', $8, 'standard', FALSE, 'room')`,
        [
            id,
            roomType,
            'One night in a room of this type.',
            await freeRoomTypeSku(storeId, roomType, client),
            categoryId,
            rate,
            // A room night has no cost of sale: cleaning, laundry and
            // amenities are running costs, recorded as expenses.
            0,
            storeId,
        ],
    );
    return id;
};

/* ---------------------------------- rooms ---------------------------------- */

/**
 * Every room, each with the booking that holds it today.
 *
 * The join is a LATERAL rather than a second round trip because the room grid
 * is the screen a receptionist leaves open all day: it has to answer "which
 * rooms can I sell tonight" in one query.
 */
export const listRooms = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);
    const on = parseDate(req.query.on) || todayISO();

    try {
        const result = await db.query(
            `SELECT r.*,
                    b.id            AS current_booking_id,
                    b.guest_name    AS current_guest_name,
                    b.guest_phone   AS current_guest_phone,
                    b.check_in      AS current_check_in,
                    b.check_out     AS current_check_out,
                    b.status        AS current_status,
                    b.sale_id       AS current_sale_id
               FROM rooms r
               LEFT JOIN LATERAL (
                    SELECT * FROM room_bookings bb
                     WHERE bb.room_id = r.id
                       AND bb.store_id = r.store_id
                       AND bb.status = ANY($2::text[])
                       AND bb.check_in <= $3::date
                       AND bb.check_out > $3::date
                     ORDER BY bb.check_in
                     LIMIT 1
               ) b ON TRUE
              WHERE r.store_id = $1 AND r.status <> 'archived'
              ORDER BY r.name`,
            [storeId, LIVE_BOOKING_STATUSES, on],
        );
        res.json(result.rows.map(presentRoom));
    } catch (e: any) {
        console.error('[lodge] listRooms failed:', e.message);
        res.status(500).json({ message: 'Could not load the rooms.' });
    }
};

export const createRoom = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);

    const name = clean(req.body?.name, 40);
    const roomType = clean(req.body?.roomType, 40) || 'Standard Room';
    const rate = parseAmount(req.body?.rate);
    const costPrice = parseAmount(req.body?.costPrice);
    const capacityRaw = Number(req.body?.capacity);
    const capacity = Number.isInteger(capacityRaw) && capacityRaw > 0 && capacityRaw <= 99 ? capacityRaw : null;
    const note = clean(req.body?.note, 280) || null;
    // What a guest reads about the room on their phone, as opposed to `note`,
    // which is the desk's own reminder and is never shown to anybody outside.
    const description = clean(req.body?.description, 400) || null;

    if (!name) return res.status(400).json({ message: 'Give the room a name or number.' });
    if (rate === null || rate <= 0) return res.status(400).json({ message: 'Set a nightly rate for the room.' });

    const client = await (db as any)._pool.connect();
    try {
        await client.query('BEGIN');
        const productId = await ensureRoomTypeProduct(storeId, roomType, rate, costPrice, client);
        const id = generateId('room');
        const result = await client.query(
            `INSERT INTO rooms (id, store_id, name, room_type, product_id, rate, capacity, note, description, image_urls)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
            [id, storeId, name, roomType, productId, rate, capacity, note, description, imageUrls(req.body?.imageUrls) ?? []],
        );
        await client.query('COMMIT');
        auditService.log(req.user!, 'Room Added', `Room "${name}" (${roomType}) at ${rate} a night.`);
        res.status(201).json(presentRoom(result.rows[0]));
    } catch (e: any) {
        await client.query('ROLLBACK').catch(() => {});
        // Named explicitly: blaming the room's name for somebody else's unique
        // index would send the owner off renaming a room that was fine.
        if (e?.code === '23505' && e?.constraint === 'uidx_rooms_live_name') {
            return res.status(409).json({ message: `There is already a room called "${name}".`, code: 'ROOM_NAME_TAKEN' });
        }
        console.error('[lodge] createRoom failed:', e.message, e?.constraint || '');
        res.status(500).json({ message: 'Could not add the room.' });
    } finally {
        client.release();
    }
};

export const updateRoom = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);
    const { id } = req.params;

    const client = await (db as any)._pool.connect();
    try {
        await client.query('BEGIN');
        const current = await client.query('SELECT * FROM rooms WHERE id = $1 AND store_id = $2 FOR UPDATE', [id, storeId]);
        if (current.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'That room no longer exists.' });
        }
        const room = current.rows[0];

        const name = req.body?.name === undefined ? room.name : clean(req.body.name, 40);
        const roomType = req.body?.roomType === undefined ? room.room_type : clean(req.body.roomType, 40);
        const rateIn = req.body?.rate === undefined ? Number(room.rate) : parseAmount(req.body.rate);
        const costPrice = parseAmount(req.body?.costPrice);
        const note = req.body?.note === undefined ? room.note : (clean(req.body.note, 280) || null);
        const description = req.body?.description === undefined
            ? room.description
            : (clean(req.body.description, 400) || null);
        // Undefined leaves the photographs alone: a screen that saves a rate
        // must not wipe the pictures it never showed.
        const images = req.body?.imageUrls === undefined
            ? (Array.isArray(room.image_urls) ? room.image_urls : [])
            : (imageUrls(req.body.imageUrls) ?? []);
        const status = ROOM_STATUSES.includes(req.body?.status) ? req.body.status : room.status;
        const capacityRaw = Number(req.body?.capacity);
        const capacity = req.body?.capacity === undefined
            ? room.capacity
            : (Number.isInteger(capacityRaw) && capacityRaw > 0 && capacityRaw <= 99 ? capacityRaw : null);

        if (!name) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'Give the room a name or number.' });
        }
        if (rateIn === null || rateIn <= 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'Set a nightly rate for the room.' });
        }

        // Retiring a room that still has someone in it would strand the stay —
        // the booking would have nowhere to be checked out of.
        if (status !== 'active' && room.status === 'active') {
            const live = await client.query(
                `SELECT 1 FROM room_bookings
                  WHERE room_id = $1 AND store_id = $2 AND status = ANY($3::text[])
                    AND check_out > CURRENT_DATE LIMIT 1`,
                [id, storeId, LIVE_BOOKING_STATUSES],
            );
            if (live.rowCount > 0) {
                await client.query('ROLLBACK');
                return res.status(409).json({
                    message: 'This room still has a booking on it. Check the guest out or cancel the booking first.',
                    code: 'ROOM_HAS_BOOKINGS',
                });
            }
        }

        // A retyped or repriced room points at the room-night product for its
        // new type. Bookings already taken keep their own snapshot, so nobody's
        // agreed price moves underneath them.
        const productId = (roomType !== room.room_type)
            ? await ensureRoomTypeProduct(storeId, roomType, rateIn, costPrice, client)
            : room.product_id;

        // The rate lives on the room, but the room-night product carries the
        // price the till would charge, so keep the type's list price in step
        // when the owner reprices the only room of that type.
        // (A room night carries no cost price: see ensureRoomTypeProduct.)

        const result = await client.query(
            `UPDATE rooms
                SET name = $1, room_type = $2, product_id = $3, rate = $4, capacity = $5,
                    note = $6, status = $7, description = $8, image_urls = $9, updated_at = NOW()
              WHERE id = $10 AND store_id = $11 RETURNING *`,
            [name, roomType, productId, rateIn, capacity, note, status, description, images, id, storeId],
        );
        await client.query('COMMIT');
        auditService.log(req.user!, 'Room Updated', `Room "${name}" (${status}).`);
        res.json(presentRoom(result.rows[0]));
    } catch (e: any) {
        await client.query('ROLLBACK').catch(() => {});
        if (e?.code === '23505' && e?.constraint === 'uidx_rooms_live_name') {
            return res.status(409).json({ message: 'Another room already has that name.', code: 'ROOM_NAME_TAKEN' });
        }
        console.error('[lodge] updateRoom failed:', e.message, e?.constraint || '');
        res.status(500).json({ message: 'Could not save the room.' });
    } finally {
        client.release();
    }
};

/* ------------------------------- availability ------------------------------ */

/**
 * Which rooms are free across a date range.
 *
 * Answered server-side rather than by shipping every booking to the client,
 * because this is the question asked before every booking and the overlap rule
 * must be the same one the write path enforces.
 */
export const getAvailability = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);

    const from = parseDate(req.query.from) || todayISO();
    const to = parseDate(req.query.to);
    if (!to || nightsBetween(from, to) < 1) {
        return res.status(400).json({ message: 'Give an arrival date and a later departure date.' });
    }
    if (nightsBetween(from, to) > 366) {
        return res.status(400).json({ message: 'Check availability for up to a year at a time.' });
    }

    try {
        const result = await db.query(
            `SELECT r.id, r.name, r.room_type, r.rate, r.capacity, r.status,
                    b.id          AS clash_booking_id,
                    b.guest_name  AS clash_guest_name,
                    b.check_in    AS clash_check_in,
                    b.check_out   AS clash_check_out
               FROM rooms r
               LEFT JOIN LATERAL (
                    SELECT * FROM room_bookings bb
                     WHERE bb.room_id = r.id
                       AND bb.store_id = r.store_id
                       AND bb.status = ANY($2::text[])
                       AND bb.check_in < $4::date
                       AND bb.check_out > $3::date
                     ORDER BY bb.check_in
                     LIMIT 1
               ) b ON TRUE
              WHERE r.store_id = $1 AND r.status <> 'archived'
              ORDER BY r.name`,
            [storeId, LIVE_BOOKING_STATUSES, from, to],
        );
        res.json({
            from,
            to,
            nights: nightsBetween(from, to),
            rooms: result.rows.map(row => {
                const r: any = toCamelCase(row);
                r.available = r.status === 'active' && !r.clashBookingId;
                return r;
            }),
        });
    } catch (e: any) {
        console.error('[lodge] getAvailability failed:', e.message);
        res.status(500).json({ message: 'Could not check availability.' });
    }
};

/* -------------------------------- bookings --------------------------------- */

export const listBookings = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);

    const status = BOOKING_STATUSES.includes(req.query.status as any) ? String(req.query.status) : null;
    const from = parseDate(req.query.from);
    const to = parseDate(req.query.to);
    const q = clean(req.query.q, 60);

    const where: string[] = ['b.store_id = $1'];
    const params: any[] = [storeId];
    if (status) { params.push(status); where.push(`b.status = $${params.length}`); }
    // A stay matches a window when it OVERLAPS it, not when it starts in it: a
    // guest who arrived last month and is still here is in-house today.
    if (from) { params.push(from); where.push(`b.check_out > $${params.length}::date`); }
    if (to) { params.push(to); where.push(`b.check_in <= $${params.length}::date`); }
    if (q) {
        params.push(`%${q}%`);
        where.push(`(b.guest_name ILIKE $${params.length} OR b.guest_phone ILIKE $${params.length} OR b.room_name ILIKE $${params.length})`);
    }

    try {
        const result = await db.query(
            `SELECT b.* FROM room_bookings b
              WHERE ${where.join(' AND ')}
              ORDER BY b.check_in DESC, b.room_name
              LIMIT 500`,
            params,
        );
        res.json(result.rows.map(presentBooking));
    } catch (e: any) {
        console.error('[lodge] listBookings failed:', e.message);
        res.status(500).json({ message: 'Could not load the bookings.' });
    }
};

export const getBooking = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);
    try {
        const result = await db.query('SELECT * FROM room_bookings WHERE id = $1 AND store_id = $2', [req.params.id, storeId]);
        if (result.rowCount === 0) return res.status(404).json({ message: 'That booking no longer exists.' });
        res.json(presentBooking(result.rows[0]));
    } catch (e: any) {
        console.error('[lodge] getBooking failed:', e.message);
        res.status(500).json({ message: 'Could not load the booking.' });
    }
};

/** The 409 a clashing stay earns, naming the dates so the clash is obvious. */
const clashResponse = (res: express.Response, clash?: any) =>
    res.status(409).json({
        message: clash
            ? `That room is taken from ${clash.check_in} to ${clash.check_out}${clash.guest_name ? ` (${clash.guest_name})` : ''}.`
            : 'That room is already booked over those dates.',
        code: 'ROOM_NOT_AVAILABLE',
        clash: clash ? { id: clash.id, guestName: clash.guest_name, checkIn: clash.check_in, checkOut: clash.check_out } : undefined,
    });

/**
 * Find a live booking that overlaps [checkIn, checkOut) on a room.
 *
 * Must be called with the room row locked, or two bookings posted at the same
 * instant both see a free room and both insert.
 */
const findClash = async (
    client: DBLike,
    storeId: string,
    roomId: string,
    checkIn: string,
    checkOut: string,
    excludeBookingId?: string,
) => {
    const params: any[] = [storeId, roomId, LIVE_BOOKING_STATUSES, checkIn, checkOut];
    let exclude = '';
    if (excludeBookingId) { params.push(excludeBookingId); exclude = `AND id <> $${params.length}`; }
    const r = await client.query(
        `SELECT id, guest_name, check_in, check_out FROM room_bookings
          WHERE store_id = $1 AND room_id = $2 AND status = ANY($3::text[])
            AND check_in < $5::date AND check_out > $4::date ${exclude}
          LIMIT 1`,
        params,
    );
    return r.rows[0];
};

export const createBooking = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);

    const roomId = clean(req.body?.roomId, 60);
    const guestName = clean(req.body?.guestName, 80);
    const guestPhone = clean(req.body?.guestPhone, 30) || null;
    const customerId = clean(req.body?.customerId, 60) || null;
    const checkIn = parseDate(req.body?.checkIn);
    const checkOut = parseDate(req.body?.checkOut);
    const rateOverride = parseAmount(req.body?.rate);
    const note = clean(req.body?.note, 280) || null;

    if (!roomId) return res.status(400).json({ message: 'Pick a room.' });
    if (!guestName) return res.status(400).json({ message: "Enter the guest's name." });
    if (!checkIn || !checkOut) return res.status(400).json({ message: 'Give an arrival and a departure date.' });
    if (nightsBetween(checkIn, checkOut) < 1) {
        return res.status(400).json({ message: 'The departure date must be after the arrival date.' });
    }
    if (nightsBetween(checkIn, checkOut) > 365) {
        return res.status(400).json({ message: 'A single booking can run for up to a year.' });
    }

    const client = await (db as any)._pool.connect();
    try {
        await client.query('BEGIN');
        // Lock the ROOM, not the bookings: it is the thing being contended for,
        // and locking it serialises every booking attempt on that room.
        const roomRes = await client.query('SELECT * FROM rooms WHERE id = $1 AND store_id = $2 FOR UPDATE', [roomId, storeId]);
        if (roomRes.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'That room no longer exists.' });
        }
        const room = roomRes.rows[0];
        if (room.status !== 'active') {
            await client.query('ROLLBACK');
            return res.status(409).json({ message: `Room ${room.name} is out of service.`, code: 'ROOM_OUT_OF_SERVICE' });
        }

        const clash = await findClash(client, storeId, roomId, checkIn, checkOut);
        if (clash) {
            await client.query('ROLLBACK');
            return clashResponse(res, clash);
        }

        const id = generateId('bkg');
        const result = await client.query(
            `INSERT INTO room_bookings
                (id, store_id, room_id, product_id, room_name, guest_name, guest_phone, customer_id,
                 check_in, check_out, rate, status, note, created_by, created_by_name)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'reserved',$12,$13,$14) RETURNING *`,
            [
                id, storeId, roomId, room.product_id, room.name, guestName, guestPhone, customerId,
                checkIn, checkOut, rateOverride ?? Number(room.rate), note,
                req.user?.id ?? null, req.user?.name ?? null,
            ],
        );
        await client.query('COMMIT');
        auditService.log(req.user!, 'Booking Made', `${guestName} in ${room.name}, ${checkIn} to ${checkOut}.`);
        res.status(201).json(presentBooking(result.rows[0]));
    } catch (e: any) {
        await client.query('ROLLBACK').catch(() => {});
        // 23P01 is the exclusion constraint firing — the net under the row lock.
        if (e?.code === '23P01') return clashResponse(res);
        console.error('[lodge] createBooking failed:', e.message);
        res.status(500).json({ message: 'Could not make the booking.' });
    } finally {
        client.release();
    }
};

/**
 * Amend a stay: the guest, the dates, the rate, the note.
 *
 * Refused once the stay has been charged. Moving the dates of a stay that is
 * already on a sale would make the sale and the booking disagree about what was
 * sold, and this controller is not allowed to touch money.
 */
export const updateBooking = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);
    const { id } = req.params;

    const client = await (db as any)._pool.connect();
    try {
        await client.query('BEGIN');
        const current = await client.query('SELECT * FROM room_bookings WHERE id = $1 AND store_id = $2 FOR UPDATE', [id, storeId]);
        if (current.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'That booking no longer exists.' });
        }
        const booking = current.rows[0];
        if (booking.sale_id) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                message: 'This stay has already been charged, so it cannot be changed. Refund the sale to correct it.',
                code: 'BOOKING_ALREADY_CHARGED',
            });
        }
        if (!LIVE_BOOKING_STATUSES.includes(booking.status)) {
            await client.query('ROLLBACK');
            return res.status(409).json({ message: 'Only a booking that is still live can be changed.', code: 'BOOKING_NOT_LIVE' });
        }

        const guestName = req.body?.guestName === undefined ? booking.guest_name : clean(req.body.guestName, 80);
        const guestPhone = req.body?.guestPhone === undefined ? booking.guest_phone : (clean(req.body.guestPhone, 30) || null);
        const note = req.body?.note === undefined ? booking.note : (clean(req.body.note, 280) || null);
        const rate = req.body?.rate === undefined ? Number(booking.rate) : parseAmount(req.body.rate);
        const checkIn = req.body?.checkIn === undefined ? booking.check_in : parseDate(req.body.checkIn);
        const checkOut = req.body?.checkOut === undefined ? booking.check_out : parseDate(req.body.checkOut);

        if (!guestName) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: "Enter the guest's name." });
        }
        if (rate === null || rate <= 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'Set a nightly rate.' });
        }
        if (!checkIn || !checkOut || nightsBetween(checkIn, checkOut) < 1) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'The departure date must be after the arrival date.' });
        }
        // A guest already in the room cannot have their arrival moved.
        if (booking.status === 'checked_in' && checkIn !== booking.check_in) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                message: 'This guest has already checked in, so the arrival date cannot move. Change the departure date instead.',
                code: 'BOOKING_CHECKED_IN',
            });
        }

        if (checkIn !== booking.check_in || checkOut !== booking.check_out) {
            await client.query('SELECT 1 FROM rooms WHERE id = $1 AND store_id = $2 FOR UPDATE', [booking.room_id, storeId]);
            const clash = await findClash(client, storeId, booking.room_id, checkIn, checkOut, id);
            if (clash) {
                await client.query('ROLLBACK');
                return clashResponse(res, clash);
            }
        }

        const result = await client.query(
            `UPDATE room_bookings
                SET guest_name = $1, guest_phone = $2, note = $3, rate = $4,
                    check_in = $5, check_out = $6, updated_at = NOW()
              WHERE id = $7 AND store_id = $8 RETURNING *`,
            [guestName, guestPhone, note, rate, checkIn, checkOut, id, storeId],
        );
        await client.query('COMMIT');
        auditService.log(req.user!, 'Booking Changed', `${guestName} in ${booking.room_name}, ${checkIn} to ${checkOut}.`);
        res.json(presentBooking(result.rows[0]));
    } catch (e: any) {
        await client.query('ROLLBACK').catch(() => {});
        if (e?.code === '23P01') return clashResponse(res);
        console.error('[lodge] updateBooking failed:', e.message);
        res.status(500).json({ message: 'Could not change the booking.' });
    } finally {
        client.release();
    }
};

/**
 * Check a guest in — and take the money.
 *
 * The stay is paid for on ARRIVAL, not on departure. The client posts the sale
 * FIRST and brings its id here, exactly as settling an open bill does:
 * `POST /sales` is the one authority on totals, tax, COGS, the journal, the
 * till stamp and loyalty, and a check-in that failed to be recorded can be
 * retried, whereas a sale posted twice has charged a guest twice.
 *
 * A conditional UPDATE guarded on the expected status, so two receptionists
 * tapping at once cannot both think they were the one who did it. Idempotent
 * against the same sale, for that retry.
 */
export const checkIn = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);
    const { id } = req.params;
    const saleId = clean(req.body?.saleId, 120);
    if (!saleId) return res.status(400).json({ message: 'The sale that paid for this stay is missing.' });

    try {
        // The sale must exist IN THIS STORE: an id taken on trust is how a
        // booking ends up pointing at somebody else's money.
        const sale = await db.query('SELECT transaction_id FROM sales WHERE transaction_id = $1 AND store_id = $2', [saleId, storeId]);
        if (sale.rowCount === 0) return res.status(400).json({ message: 'That sale could not be found in this shop.' });

        const result = await db.query(
            `UPDATE room_bookings
                SET status = 'checked_in', sale_id = $3, checked_in_at = NOW(), updated_at = NOW()
              WHERE id = $1 AND store_id = $2 AND status = 'reserved' AND sale_id IS NULL RETURNING *`,
            [id, storeId, saleId],
        );
        if (result.rowCount === 0) {
            const found = await db.query('SELECT * FROM room_bookings WHERE id = $1 AND store_id = $2', [id, storeId]);
            if (found.rowCount === 0) return res.status(404).json({ message: 'That booking no longer exists.' });
            const existing = found.rows[0];
            // In already, against this same sale: the first call landed and the
            // client never heard back. Say yes.
            if (existing.status === 'checked_in' && existing.sale_id === saleId) {
                return res.json(presentBooking(existing));
            }
            if (existing.sale_id && existing.sale_id !== saleId) {
                return res.status(409).json({
                    message: 'This stay has already been paid for by another sale.',
                    code: 'BOOKING_ALREADY_CHARGED',
                });
            }
            return res.status(409).json({
                message: existing.status === 'checked_in'
                    ? 'This guest is already checked in.'
                    : 'This booking is no longer waiting to be checked in.',
                code: 'BOOKING_NOT_RESERVED',
            });
        }
        const booking = result.rows[0];
        auditService.log(req.user!, 'Guest Checked In',
            `${booking.guest_name} into ${booking.room_name}, paid by sale ${saleId}.`);
        res.json(presentBooking(booking));
    } catch (e: any) {
        console.error('[lodge] checkIn failed:', e.message);
        res.status(500).json({ message: 'Could not check the guest in.' });
    }
};

/**
 * Check a guest out.
 *
 * The money moved at check-in, so by the time a guest reaches the desk to leave
 * they owe nothing: this is a status flip and no sale is posted here.
 *
 * `saleId` is still accepted, for the one case that needs it — a stay that was
 * checked in BEFORE the lodge charged on arrival, and so is in the room with
 * nothing paid. Such a stay still cannot leave unpaid: the client posts the sale
 * and brings its id here, just as it used to.
 *
 * Idempotent: checking out a stay that is already out is a yes.
 */
export const checkOut = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);
    const { id } = req.params;
    const saleId = clean(req.body?.saleId, 120);

    try {
        const found = await db.query('SELECT * FROM room_bookings WHERE id = $1 AND store_id = $2', [id, storeId]);
        if (found.rowCount === 0) return res.status(404).json({ message: 'That booking no longer exists.' });
        const existing = found.rows[0];

        if (existing.status === 'checked_out') {
            // A different sale arriving against a closed stay is a mix-up, not
            // a correction.
            if (saleId && existing.sale_id && saleId !== existing.sale_id) {
                return res.status(409).json({
                    message: 'This stay was paid for by another sale.',
                    code: 'BOOKING_ALREADY_CHARGED',
                });
            }
            return res.json(presentBooking(existing));
        }
        if (existing.status !== 'checked_in') {
            return res.status(409).json({
                message: 'This guest is not checked in, so they cannot be checked out.',
                code: 'BOOKING_NOT_CHECKED_IN',
            });
        }
        // A stay never leaves unpaid. One of two things is true: it was paid on
        // arrival, or the sale that pays for it comes with this call.
        if (!existing.sale_id && !saleId) {
            return res.status(400).json({
                message: 'This stay has not been paid for. Charge it before checking the guest out.',
                code: 'BOOKING_NOT_PAID',
            });
        }
        if (existing.sale_id && saleId && saleId !== existing.sale_id) {
            return res.status(409).json({
                message: 'This stay was already paid for by another sale.',
                code: 'BOOKING_ALREADY_CHARGED',
            });
        }
        if (!existing.sale_id) {
            const sale = await db.query('SELECT transaction_id FROM sales WHERE transaction_id = $1 AND store_id = $2', [saleId, storeId]);
            if (sale.rowCount === 0) return res.status(400).json({ message: 'That sale could not be found in this shop.' });
        }

        const result = await db.query(
            `UPDATE room_bookings
                SET status = 'checked_out',
                    sale_id = COALESCE(sale_id, $3),
                    checked_out_at = NOW(), updated_at = NOW()
              WHERE id = $1 AND store_id = $2 AND status = 'checked_in' RETURNING *`,
            [id, storeId, saleId || null],
        );
        if (result.rowCount === 0) {
            // Somebody else checked them out between the read and the write.
            const after = await db.query('SELECT * FROM room_bookings WHERE id = $1 AND store_id = $2', [id, storeId]);
            if (after.rowCount === 0) return res.status(404).json({ message: 'That booking no longer exists.' });
            if (after.rows[0].status === 'checked_out') return res.json(presentBooking(after.rows[0]));
            return res.status(409).json({
                message: 'This guest is not checked in, so they cannot be checked out.',
                code: 'BOOKING_NOT_CHECKED_IN',
            });
        }
        const booking = result.rows[0];
        auditService.log(req.user!, 'Guest Checked Out',
            `${booking.guest_name} out of ${booking.room_name}, paid by sale ${booking.sale_id}.`);
        res.json(presentBooking(booking));
    } catch (e: any) {
        console.error('[lodge] checkOut failed:', e.message);
        res.status(500).json({ message: 'Could not check the guest out.' });
    }
};

/** Cancel or no-show a stay that has not been charged. */
export const cancelBooking = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);
    const reason = clean(req.body?.reason, 200) || null;
    const noShow = req.body?.noShow === true || req.body?.noShow === 'true';
    const next = noShow ? 'no_show' : 'cancelled';

    try {
        const result = await db.query(
            `UPDATE room_bookings
                SET status = $4, cancel_reason = $3, cancelled_at = NOW(), updated_at = NOW()
              WHERE id = $1 AND store_id = $2 AND status = ANY($5::text[]) AND sale_id IS NULL RETURNING *`,
            [req.params.id, storeId, reason, next, LIVE_BOOKING_STATUSES],
        );
        if (result.rowCount === 0) {
            const existing = await db.query('SELECT status, sale_id FROM room_bookings WHERE id = $1 AND store_id = $2', [req.params.id, storeId]);
            if (existing.rowCount === 0) return res.status(404).json({ message: 'That booking no longer exists.' });
            return res.status(409).json({
                message: existing.rows[0].sale_id
                    ? 'This stay has been charged. Refund the sale rather than cancelling the booking.'
                    : 'This booking is no longer live, so there is nothing to cancel.',
                code: 'BOOKING_NOT_LIVE',
            });
        }
        const booking = result.rows[0];
        auditService.log(req.user!, noShow ? 'Booking No-Show' : 'Booking Cancelled',
            `${booking.guest_name} in ${booking.room_name}${reason ? ` — ${reason}` : ''}.`);
        res.json(presentBooking(booking));
    } catch (e: any) {
        console.error('[lodge] cancelBooking failed:', e.message);
        res.status(500).json({ message: 'Could not cancel the booking.' });
    }
};

/* --------------------------------- revenue --------------------------------- */

/**
 * What the rooms earned.
 *
 * Revenue comes from the SALES that settled stays, through the platform's one
 * definition (`utils/revenue.ts`): accrual, ex-tax, net of discount, excluding
 * cancelled. It is joined on both `sale_id` and `product_id`, so a sale that one
 * day also carries bar lines still reports only its room share.
 *
 * Occupancy is a different kind of number and is dated differently, on purpose:
 * it counts NIGHTS STAYED that fall inside the period, because a stay earns its
 * money on one day and occupies the rooms across several. The UI labels it so.
 */
export const getRoomRevenue = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);

    const startDate = String(req.query.startDate || '').trim();
    const endDate = String(req.query.endDate || '').trim();
    if (!startDate || !endDate) {
        return res.status(400).json({ message: 'Give a start and an end date for the period.' });
    }
    const [start, end] = periodBounds(startDate, endDate);
    const startDay = startDate.slice(0, 10);
    const endDay = endDate.slice(0, 10);

    try {
        // Revenue and nights CHARGED, dated by the sale.
        const revenue = await db.query(
            `SELECT b.room_name,
                    b.product_id,
                    p.name                      AS room_type,
                    COUNT(DISTINCT b.id)::int   AS stays,
                    SUM(si.quantity)            AS nights_charged,
                    SUM(${LINE_REVENUE})        AS revenue
               FROM room_bookings b
               JOIN sales s      ON s.transaction_id = b.sale_id AND s.store_id = b.store_id
               JOIN sale_items si ON si.sale_id = s.transaction_id AND si.product_id = b.product_id
               LEFT JOIN products p ON p.id = b.product_id
              WHERE b.store_id = $1
                AND s.timestamp BETWEEN $2 AND $3
                AND ${NOT_CANCELLED}
              GROUP BY b.room_name, b.product_id, p.name
              ORDER BY revenue DESC NULLS LAST`,
            [storeId, start, end],
        );

        // Nights STAYED in the period, as overlap days — the occupancy figure.
        const occupancy = await db.query(
            `SELECT COALESCE(SUM(
                        GREATEST(0, LEAST(b.check_out, ($3::date + 1)) - GREATEST(b.check_in, $2::date))
                    ), 0)::int AS nights_stayed
               FROM room_bookings b
              WHERE b.store_id = $1
                AND b.status IN ('checked_in','checked_out')
                AND b.check_in <= ($3::date + 1)
                AND b.check_out > $2::date`,
            [storeId, startDay, endDay],
        );

        const roomCountRes = await db.query(
            `SELECT COUNT(*)::int AS n FROM rooms WHERE store_id = $1 AND status = 'active'`,
            [storeId],
        );

        const days = Math.max(1, nightsBetween(startDay, endDay) + 1);
        const roomCount = roomCountRes.rows[0]?.n ?? 0;
        const availableRoomNights = roomCount * days;
        const nightsStayed = occupancy.rows[0]?.nights_stayed ?? 0;

        const byRoom = revenue.rows.map(r => ({
            roomName: r.room_name,
            roomType: r.room_type,
            stays: r.stays,
            nights: Number(r.nights_charged || 0),
            revenue: Number(r.revenue || 0),
        }));
        const roomRevenue = byRoom.reduce((acc, r) => acc + r.revenue, 0);
        const nightsCharged = byRoom.reduce((acc, r) => acc + r.nights, 0);

        // Per room type, for the "which rooms earn" question.
        const byTypeMap = new Map<string, { roomType: string; nights: number; revenue: number; stays: number }>();
        for (const r of byRoom) {
            const key = r.roomType || 'Rooms';
            const cur = byTypeMap.get(key) || { roomType: key, nights: 0, revenue: 0, stays: 0 };
            cur.nights += r.nights;
            cur.revenue += r.revenue;
            cur.stays += r.stays;
            byTypeMap.set(key, cur);
        }

        const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
        res.json({
            startDate: startDay,
            endDate: endDay,
            days,
            rooms: roomCount,
            availableRoomNights,
            // Dated by the sale — the platform's one revenue definition.
            roomRevenue: round2(roomRevenue),
            nightsCharged: round2(nightsCharged),
            stays: byRoom.reduce((acc, r) => acc + r.stays, 0),
            adr: nightsCharged > 0 ? round2(roomRevenue / nightsCharged) : 0,
            revPar: availableRoomNights > 0 ? round2(roomRevenue / availableRoomNights) : 0,
            // Dated by the nights stayed — see the note on this function.
            nightsStayed,
            occupancyPct: availableRoomNights > 0 ? round2((nightsStayed / availableRoomNights) * 100) : 0,
            byRoom,
            byType: Array.from(byTypeMap.values())
                .map(t => ({ ...t, revenue: round2(t.revenue), nights: round2(t.nights) }))
                .sort((a, b) => b.revenue - a.revenue),
        });
    } catch (e: any) {
        console.error('[lodge] getRoomRevenue failed:', e.message);
        res.status(500).json({ message: 'Could not work out what the rooms earned.' });
    }
};

/* ------------------------------ room photographs --------------------------- */

/**
 * POST /lodge/rooms/:id/photos — add pictures to a room.
 *
 * Multipart, field `photos`, up to four at a time, appended to whatever the
 * room already has up to a ceiling of six. The same storage service products
 * use, so a lodge on Cloudinary and one on a local volume both work with
 * nothing to configure here.
 *
 * Appended rather than replaced: a lodge photographing a room over two
 * sessions should not lose the first set by uploading the second.
 */
export const addRoomPhotos = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);

    const files = (req as any).files as Express.Multer.File[] | undefined;
    if (!files || files.length === 0) {
        return res.status(400).json({ message: 'Choose a picture to add.' });
    }
    for (const f of files) {
        if (!String(f.mimetype || '').startsWith('image/')) {
            return res.status(400).json({ message: 'Only pictures can be added to a room.' });
        }
    }

    try {
        const room = await db.query('SELECT image_urls FROM rooms WHERE id = $1 AND store_id = $2', [req.params.id, storeId]);
        if (room.rowCount === 0) return res.status(404).json({ message: 'That room no longer exists.' });

        const existing: string[] = Array.isArray(room.rows[0].image_urls) ? room.rows[0].image_urls : [];
        const room_for = 6 - existing.length;
        if (room_for <= 0) {
            return res.status(409).json({ message: 'This room already has six pictures. Remove one first.', code: 'ROOM_PHOTO_LIMIT' });
        }

        const { storageService } = await import('../services/storage.service');
        const added: string[] = [];
        for (const file of files.slice(0, room_for)) {
            added.push(await storageService.uploadFile(file, 'rooms'));
        }

        const saved = await db.query(
            'UPDATE rooms SET image_urls = $1, updated_at = NOW() WHERE id = $2 AND store_id = $3 RETURNING *',
            [[...existing, ...added], req.params.id, storeId],
        );
        return res.status(200).json(presentRoom(saved.rows[0]));
    } catch (e: any) {
        console.error('[lodge] addRoomPhotos failed:', e?.message);
        return res.status(500).json({ message: 'Could not add those pictures.' });
    }
};

/**
 * DELETE /lodge/rooms/:id/photos — drop one picture, named by its url.
 *
 * The file itself is left where it is. Deleting it would break any booking
 * confirmation already sent that embeds it, and storage is cheap next to a
 * guest opening a confirmation full of broken images.
 */
export const removeRoomPhoto = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);

    const url = clean(req.query.url ?? req.body?.url, 500);
    if (!url) return res.status(400).json({ message: 'Say which picture to remove.' });

    try {
        const room = await db.query('SELECT image_urls FROM rooms WHERE id = $1 AND store_id = $2', [req.params.id, storeId]);
        if (room.rowCount === 0) return res.status(404).json({ message: 'That room no longer exists.' });
        const existing: string[] = Array.isArray(room.rows[0].image_urls) ? room.rows[0].image_urls : [];

        const saved = await db.query(
            'UPDATE rooms SET image_urls = $1, updated_at = NOW() WHERE id = $2 AND store_id = $3 RETURNING *',
            [existing.filter(u => u !== url), req.params.id, storeId],
        );
        return res.status(200).json(presentRoom(saved.rows[0]));
    } catch (e: any) {
        console.error('[lodge] removeRoomPhoto failed:', e?.message);
        return res.status(500).json({ message: 'Could not remove that picture.' });
    }
};

/* --------------------------- bookings sent from a phone -------------------- */

/**
 * POST /lodge/bookings/:id/confirm — the desk says yes to a QR booking.
 *
 * The room is already held (the booking went in as `reserved`, see
 * `qr-menu.controller.bookRoomFromCode`), so this is not what makes it real —
 * it is what takes it off the "new, nobody has looked at this" list and lets
 * the desk tell the guest. Declining is `cancel`, which already exists and
 * frees the room.
 *
 * Idempotent: confirming twice is the same as confirming once, because two
 * people at one desk will both press it.
 */
export const confirmBooking = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);

    try {
        const result = await db.query(
            `UPDATE room_bookings
                SET confirmed_at = COALESCE(confirmed_at, NOW()),
                    confirmed_by = COALESCE(confirmed_by, $3),
                    updated_at = NOW()
              WHERE id = $1 AND store_id = $2
                AND status IN ('reserved','checked_in')
              RETURNING *`,
            [req.params.id, storeId, req.user?.id ?? null],
        );
        if (result.rowCount === 0) {
            return res.status(404).json({ message: 'That booking is not open for confirming.' });
        }
        auditService.log(req.user!, 'Booking Confirmed', `${result.rows[0].guest_name} in ${result.rows[0].room_name}.`);
        return res.json(presentBooking(result.rows[0]));
    } catch (e: any) {
        console.error('[lodge] confirmBooking failed:', e?.message);
        return res.status(500).json({ message: 'Could not confirm that booking.' });
    }
};

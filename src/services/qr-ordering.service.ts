/**
 * QR ordering: the rules shared by the customer's phone and the venue's till.
 *
 * Everything in this file is used by BOTH sides — the public menu a customer
 * scans into, and the staff screens that manage codes, offers and the order
 * queue. Keeping it in one place is the whole point: the member's phone and the
 * till must agree about who a member is, what offer they have earned and what
 * their order is worth, or the customer is promised one thing and charged
 * another.
 *
 * What is deliberately NOT here: money, stock, tax posting, loyalty awards.
 * An order is a request. The sale that settles it goes through POST /sales,
 * which remains the one authority on totals, tax classes, stock, COGS, the
 * journal, till stamping and points.
 */
import crypto from 'crypto';
import { round2 } from '../utils/money';
import db from '../db_client';
import { generateId } from '../utils/helpers';
import { computeTax, toTaxClass } from './tax';
import { settlePointsForFulfilledOrder, voidPointsForSale } from './loyalty.service';

/** Anything that can run a query: the pool, or a client inside a transaction. */
export interface Queryable {
    query: (text: string, params?: any[]) => Promise<any>;
}

// --- Tokens ------------------------------------------------------------------

/**
 * The code a customer's phone carries in the URL.
 *
 * Random, not the row id: a code anyone can guess is a code anyone can order
 * against from the car park. base64url so it survives a QR code, a text
 * message and a hand-typed link without escaping.
 */
export const newCodeToken = (): string => crypto.randomBytes(9).toString('base64url');

/** The member's long-lived access token. Shown to the phone once; only its hash is stored. */
export const newMemberToken = (): string => crypto.randomBytes(32).toString('base64url');

export const hashMemberToken = (raw: string): string =>
    crypto.createHash('sha256').update(String(raw)).digest('hex');

/**
 * The ticket a GUEST holds for the order they just sent.
 *
 * Ordering no longer needs a name and a number, so there is no member token to
 * say "this order is mine" when the phone asks whether the bar has seen it, or
 * taps Cancel. This is that proof: an HMAC of the order's id under the server's
 * own secret, handed to the phone once when the order is created. It is not
 * stored — there is nothing to look up and nothing to leak — and it cannot be
 * made by anyone who does not hold the secret, so an order id guessed from the
 * car park still reads nobody's order.
 */
const ORDER_TOKEN_SECRET = process.env.JWT_SECRET || 'CHANGE_ME_DEV_ONLY';

export const signOrderToken = (orderId: string): string =>
    crypto.createHmac('sha256', ORDER_TOKEN_SECRET).update(`order:${orderId}`).digest('base64url');

export const verifyOrderToken = (orderId: string, raw: unknown): boolean => {
    const given = String(raw ?? '');
    if (!given) return false;
    const want = signOrderToken(orderId);
    // Same length, compared in constant time: a plain === on a MAC leaks it
    // one byte at a time to anybody patient enough to measure.
    if (given.length !== want.length) return false;
    return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(want));
};

// --- Small shared rules ------------------------------------------------------

export const cleanLabel = (raw: unknown, max = 60): string =>
    String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

const num = (v: unknown, fallback = 0): number => {
    const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
    return Number.isFinite(n) ? n : fallback;
};

/**
 * Is today inside this member's birthday window?
 *
 * Pure, and exported for its own test, because the edge cases are the whole
 * difficulty: a window that straddles New Year (29 December ± 7 days reaches
 * 5 January), and 29 February, which does not exist in three years out of
 * four. Distances are measured both ways round a 365-day circle, so December
 * and January are neighbours rather than eleven months apart.
 */
export const isWithinBirthdayWindow = (
    birthMonth: number | null | undefined,
    birthDay: number | null | undefined,
    now: Date,
    windowDays: number,
): boolean => {
    const month = Number(birthMonth);
    const day = Number(birthDay);
    if (!Number.isFinite(month) || !Number.isFinite(day) || month < 1 || month > 12 || day < 1) return false;
    const window = Math.max(0, Math.floor(Number(windowDays) || 0));

    // Day-of-year on a fixed non-leap calendar, so the answer does not change
    // depending on which year the venue happens to be trading in.
    const CUMULATIVE = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
    const dayOfYear = (m: number, d: number) => CUMULATIVE[m - 1] + Math.min(d, 31);

    // A 29 February birthday is celebrated on the 28th in a common year, which
    // is the convention every loyalty scheme here uses.
    const effectiveDay = month === 2 && day === 29 ? 28 : day;

    const target = dayOfYear(month, effectiveDay);
    const today = dayOfYear(now.getMonth() + 1, now.getDate());
    const raw = Math.abs(target - today);
    return Math.min(raw, 365 - raw) <= window;
};

/**
 * Match a phone number on its last nine digits — the national significant
 * number.
 *
 * The same rule the till and POST /sales already apply: a venue writes a
 * regular's number as 0977123456 one week and +260977123456 the next, and both
 * are the same person. Matching the digits outright would quietly open a second
 * member record for them, with its own points balance.
 */
const PHONE_MATCH_SQL = `
    regexp_replace(COALESCE(phone, ''), '\\D', '', 'g') <> ''
    AND RIGHT(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 9) = RIGHT($2, 9)
`;

export const digitsOf = (raw: unknown): string => String(raw ?? '').replace(/\D/g, '');

// --- Settings ----------------------------------------------------------------

export interface QrOrderSettings {
    enabled: boolean;
    /** Greets a MENU scan. The shop's own words. */
    welcomeMessage: string | null;
    /** Greets a ROOMS scan. Separate, because a guest looking for a bed does
     *  not need to read when the kitchen closes. */
    roomsWelcomeMessage: string | null;
    showPoints: boolean;
    birthdayDiscountPercent: number;
    birthdayWindowDays: number;
    /** The welcome reward: what a first-time scanner gets for joining. */
    /** May guests see and book rooms from a code? Separate from table ordering. */
    roomsEnabled: boolean;
    joinOfferEnabled: boolean;
    joinOfferPercent: number;
    joinOfferMessage: string | null;
    joinOfferValidDays: number;
    /**
     * Where the customer's menu comes from.
     *
     * 'menu': the deliberate list — the sections somebody put on the menu.
     * 'stock': everything on the shelf that is actually in stock, which is
     * what a bar wants, where the fridge IS the menu.
     */
    menuSource: MenuSource;
}

/** @see QrOrderSettings.menuSource */
export type MenuSource = 'menu' | 'stock';

const presentSettings = (row: any): QrOrderSettings => ({
    enabled: row.enabled === true,
    welcomeMessage: row.welcome_message ?? null,
    roomsWelcomeMessage: row.rooms_welcome_message ?? null,
    showPoints: row.show_points !== false,
    birthdayDiscountPercent: num(row.birthday_discount_percent, 0),
    birthdayWindowDays: Math.trunc(num(row.birthday_window_days, 0)),
    roomsEnabled: row.rooms_enabled !== false,
    joinOfferEnabled: row.join_offer_enabled === true,
    joinOfferPercent: num(row.join_offer_percent, 10),
    joinOfferMessage: row.join_offer_message ?? null,
    joinOfferValidDays: Math.trunc(num(row.join_offer_valid_days, 90)) || 90,
    menuSource: row.menu_source === 'stock' ? 'stock' : 'menu',
});

export const DEFAULT_SETTINGS: QrOrderSettings = {
    enabled: false,
    welcomeMessage: null,
    roomsWelcomeMessage: null,
    showPoints: true,
    birthdayDiscountPercent: 10,
    birthdayWindowDays: 7,
    roomsEnabled: true,
    // On by default: a shop that switches scanning on wants the sign-up it is
    // switching it on for, and 10% off a later visit is what buys it. The CRM
    // can turn it off or change the figure in one tap.
    joinOfferEnabled: true,
    joinOfferPercent: 10,
    joinOfferMessage: null,
    joinOfferValidDays: 90,
    // The deliberate list, for every shop that has not said otherwise: a menu
    // that opens with the whole stock list on it is nobody's menu.
    menuSource: 'menu',
};

/**
 * The venue's QR-ordering settings, or the shipped defaults when it has never
 * opened the screen. Read-only: the row is written when the owner saves, so a
 * customer scanning a code never creates store configuration.
 */
export const getSettings = async (storeId: string, client: Queryable = db): Promise<QrOrderSettings> => {
    const res = await client.query('SELECT * FROM qr_order_settings WHERE store_id = $1', [storeId]);
    return res.rowCount === 0 ? { ...DEFAULT_SETTINGS } : presentSettings(res.rows[0]);
};

// --- Codes -------------------------------------------------------------------

/** What a printed code opens: the menu, or the rooms. */
export type CodeKind = 'table' | 'rooms';

export interface ResolvedCode {
    id: string;
    storeId: string;
    label: string;
    token: string;
    active: boolean;
    kind: CodeKind;
}

/** Look a scanned token up. Returns null for unknown AND for retired codes. */
export const resolveCode = async (token: string, client: Queryable = db): Promise<ResolvedCode | null> => {
    const raw = String(token || '').trim();
    if (!raw || raw.length > 64) return null;
    const res = await client.query(
        'SELECT id, store_id, label, token, active, kind FROM qr_order_codes WHERE token = $1',
        [raw],
    );
    if (res.rowCount === 0 || res.rows[0].active !== true) return null;
    const row = res.rows[0];
    return {
        id: row.id,
        storeId: row.store_id,
        label: row.label,
        token: row.token,
        active: true,
        // Anything unrecognised reads as a table: a code printed before rooms
        // existed must keep opening the menu.
        kind: row.kind === 'rooms' ? 'rooms' : 'table',
    };
};

/** Count a scan. Best-effort: a failed counter must never block a customer ordering. */
export const noteScan = async (codeId: string): Promise<void> => {
    try {
        await db.query(
            'UPDATE qr_order_codes SET scan_count = scan_count + 1, last_scanned_at = NOW() WHERE id = $1',
            [codeId],
        );
    } catch { /* a statistic, not a safety property */ }
};

// --- Members -----------------------------------------------------------------

export interface MemberRecord {
    id: string;
    name: string;
    phone: string | null;
    birthMonth: number | null;
    birthDay: number | null;
    marketingOptIn: boolean;
    memberSince: string | null;
    /**
     * False for a phone that only typed this customer's number. It can order
     * as them, which costs them nothing, but sees nothing about them until
     * staff confirm `proofCode`.
     */
    proven: boolean;
    proofCode: string | null;
    /** Hash of an unproven phone's token: which bookings are its own. */
    session: string | null;
}

const presentMember = (row: any): MemberRecord => ({
    id: row.id,
    name: row.name,
    phone: row.phone ?? null,
    birthMonth: row.birth_month === null || row.birth_month === undefined ? null : Number(row.birth_month),
    birthDay: row.birth_day === null || row.birth_day === undefined ? null : Number(row.birth_day),
    marketingOptIn: row.marketing_opt_in === true,
    memberSince: row.member_since ? new Date(row.member_since).toISOString() : null,
    proven: true,
    proofCode: null,
    session: null,
});

/** What an unproven phone may know about the customer: only what it typed. */
const presentGuest = (session: any): MemberRecord => ({
    id: session.customer_id,
    name: session.details.name,
    phone: session.details.phone,
    birthMonth: null, birthDay: null,
    marketingOptIn: session.details.optIn === true,
    memberSince: null,
    proven: false,
    proofCode: session.code,
    session: session.token_hash,
});

/** Resolve a member from the token their phone holds. Scoped to the store, so a token from one venue cannot read another. */
export const memberByToken = async (
    storeId: string,
    rawToken: string,
    client: Queryable = db,
): Promise<MemberRecord | null> => {
    const token = String(rawToken || '').trim();
    if (!token) return null;
    const res = await client.query(
        'SELECT * FROM customers WHERE store_id = $1 AND member_token_hash = $2',
        [storeId, hashMemberToken(token)],
    );
    if (res.rowCount) return presentMember(res.rows[0]);
    const { rows: [session] } = await client.query(
        'SELECT * FROM member_sessions WHERE store_id = $1 AND token_hash = $2', [storeId, hashMemberToken(token)]);
    if (!session) return null;
    if (!session.proven_at) return presentGuest(session);
    const { rows: [customer] } = await client.query('SELECT * FROM customers WHERE id = $1 AND store_id = $2', [session.customer_id, storeId]);
    return customer ? presentMember(customer) : null;
};

/** The phone waiting behind a code a guest is showing to staff. */
export const guestByCode = async (storeId: string, code: string) => {
    const { rows } = await db.query(
    `SELECT s.token_hash, s.details, c.id AS customer_id, c.name, c.phone
       FROM member_sessions s JOIN customers c ON c.id = s.customer_id
      WHERE s.store_id = $1 AND s.code = $2 AND s.proven_at IS NULL
        AND s.created_at > NOW() - INTERVAL '30 days'`,
    [storeId, String(code || '').trim()]);
    // Two phones showing the same digits: vouch for neither rather than guess.
    return rows.length === 1 ? rows[0] : null;
};

/** Staff have seen the person: this phone is theirs, and what it typed is them speaking. */
export const proveGuest = async (storeId: string, code: string): Promise<{ customerId: string; name: string } | null> => {
    const guest = await guestByCode(storeId, code);
    if (!guest) return null;
    const done = await db.query('UPDATE member_sessions SET proven_at = NOW() WHERE token_hash = $1 AND proven_at IS NULL', [guest.token_hash]);
    if (!done.rowCount) return null;
    const d = guest.details;
    const { rows } = await db.query(
        `UPDATE customers SET name = $3, birth_month = COALESCE($4, birth_month), birth_day = COALESCE($5, birth_day),
                marketing_opt_in = COALESCE($6, marketing_opt_in), member_since = COALESCE(member_since, NOW())
          WHERE id = $1 AND store_id = $2 RETURNING name`,
        [guest.customer_id, storeId, d.name, d.birthMonth, d.birthDay, d.optIn]);
    return { customerId: guest.customer_id, name: rows[0].name };
};

export interface JoinInput {
    name: string;
    phone: string;
    birthMonth?: number | null;
    birthDay?: number | null;
    /**
     * Whether they agreed to hear about offers.
     *
     * `undefined` means the form did not ask, which must LEAVE THE ANSWER
     * ALONE — it is not a no. A customer who ticked the box at the table and
     * then scanned the code at reception, where the box is not shown, had
     * their consent quietly withdrawn by the second scan.
     */
    optIn?: boolean;
}

export interface JoinOptions {
    /**
     * The member token this phone is already holding, if any.
     *
     * When it belongs to the very customer being joined, it is KEPT rather
     * than rotated. A lodge with a restaurant prints both kinds of code, and
     * without this, scanning the second one signed the phone out of the first.
     */
    existingToken?: string | null;
}

/**
 * Sign a customer up as a member of this venue, or recognise one who is
 * already in the CRM.
 *
 * Find-or-create on the phone number, which is the one thing a customer will
 * give twice and spell the same way. A regular whose number the till captured
 * last month becomes a member on the record that already holds their history
 * and their points, rather than starting again on a second one.
 *
 * Their own details win over what the shop has: if they type a different
 * spelling of their name or correct their birthday, that is the customer
 * speaking for themselves. A blank is never written over something the venue
 * already knows.
 *
 * A phone number is not a secret, though, so giving one that already belongs to
 * a customer proves nothing by itself. That used to open their points, birthday
 * and reward codes to anybody, change their details, and sign their own phone
 * out. Such a phone is now a guest of that record until staff confirm the code
 * on its screen (`proveGuest`); only what it typed is shown back to it.
 *
 * Returns the raw token ONCE.
 */
export const joinMember = async (
    storeId: string,
    input: JoinInput,
    client: Queryable = db,
    options: JoinOptions = {},
): Promise<{ member: MemberRecord; token: string; isNew: boolean }> => {
    const name = cleanLabel(input.name, 80);
    const phone = cleanLabel(input.phone, 30);
    const digits = digitsOf(phone);
    if (!name) throw Object.assign(new Error('Tell us your name.'), { statusCode: 400 });
    if (digits.length < 7) throw Object.assign(new Error('Enter the phone number you use.'), { statusCode: 400 });

    const month = input.birthMonth == null || input.birthMonth === ('' as any) ? null : Math.trunc(num(input.birthMonth, 0));
    const day = input.birthDay == null || input.birthDay === ('' as any) ? null : Math.trunc(num(input.birthDay, 0));
    const hasBirthday = !!month && !!day && month >= 1 && month <= 12 && day >= 1 && day <= 31;

    const fresh = newMemberToken();
    const existingRaw = String(options.existingToken || '').trim();
    const existingHash = existingRaw ? hashMemberToken(existingRaw) : null;

    const existing = await client.query(
        `SELECT * FROM customers WHERE store_id = $1 AND ${PHONE_MATCH_SQL} ORDER BY created_at LIMIT 1`,
        [storeId, digits],
    );

    if (existing.rowCount > 0) {
        const row = existing.rows[0];
        const { rows: [known] } = existingHash ? await client.query(
            'SELECT * FROM member_sessions WHERE token_hash = $1 AND customer_id = $2 AND store_id = $3', [existingHash, row.id, storeId],
        ) : { rows: [] };
        const itsOwn = !!existingHash && (row.member_token_hash === existingHash || !!known?.proven_at);
        if (!itsOwn) {
            // Scanning a second code keeps the first one's token, and so its code.
            if (known) return { member: presentGuest(known), token: existingRaw, isNew: false };
            const { rows: [session] } = await client.query(
                `INSERT INTO member_sessions (token_hash, store_id, customer_id, code, details)
                 VALUES ($1, $2, $3, $4, $5) RETURNING *`,
                [hashMemberToken(fresh), storeId, row.id, String(crypto.randomInt(100000, 1000000)), JSON.stringify({
                    name, phone, birthMonth: hasBirthday ? month : null, birthDay: hasBirthday ? day : null,
                    optIn: typeof input.optIn === 'boolean' ? input.optIn : null,
                })]);
            return { member: presentGuest(session), token: fresh, isNew: false };
        }

        const updated = await client.query(
            `UPDATE customers
                SET name = $3,
                    phone = COALESCE(NULLIF($4, ''), phone),
                    birth_month = COALESCE($5, birth_month),
                    birth_day = COALESCE($6, birth_day),
                    -- NULL means the form did not ask; only an explicit answer
                    -- moves their consent, in either direction.
                    marketing_opt_in = COALESCE($7, marketing_opt_in),
                    member_since = COALESCE(member_since, NOW())
              WHERE id = $1 AND store_id = $2
              RETURNING *`,
            [
                row.id, storeId, name, phone,
                hasBirthday ? month : null, hasBirthday ? day : null,
                typeof input.optIn === 'boolean' ? input.optIn : null,
            ],
        );
        return { member: presentMember(updated.rows[0]), token: existingRaw, isNew: false };
    }

    const token = fresh;
    const hash = hashMemberToken(fresh);

    const id = generateId('cus');
    const created = await client.query(
        `INSERT INTO customers
            (id, name, phone, created_at, store_credit, account_balance, store_id,
             birth_month, birth_day, marketing_opt_in, member_since, member_token_hash)
         VALUES ($1, $2, $3, NOW(), 0, 0, $4, $5, $6, $7, NOW(), $8)
         RETURNING *`,
        [id, name, phone, storeId, hasBirthday ? month : null, hasBirthday ? day : null, input.optIn === true, hash],
    );
    return { member: presentMember(created.rows[0]), token, isNew: true };
};

// --- Offers ------------------------------------------------------------------

export interface Offer {
    id: string;
    title: string;
    body: string | null;
    discountPercent: number | null;
    /** True for the standing birthday reward, which belongs to this member alone. */
    birthday?: boolean;
}

/** Promotions a customer should see right now: active, and inside their dates. */
export const activePromotions = async (storeId: string, client: Queryable = db): Promise<Offer[]> => {
    const res = await client.query(
        `SELECT id, title, body, discount_percent FROM store_promotions
          WHERE store_id = $1 AND active
            AND (starts_at IS NULL OR starts_at <= NOW())
            AND (ends_at IS NULL OR ends_at >= NOW())
          ORDER BY created_at DESC LIMIT 20`,
        [storeId],
    );
    return res.rows.map((r: any) => ({
        id: r.id,
        title: r.title,
        body: r.body ?? null,
        discountPercent: r.discount_percent === null ? null : num(r.discount_percent),
    }));
};

/**
 * The offer that actually reduces this order's bill.
 *
 * Only the birthday reward does: a promotion is an announcement ("live music
 * Friday", "two-for-one on draught"), and letting every active promotion stack
 * itself onto a self-service order is how a venue gives away its margin by
 * accident. The percentage is frozen onto the order when it is sent, so a
 * figure the owner changes at closing time cannot alter what a customer was
 * promised on their screen.
 */
export const birthdayOffer = (
    member: Pick<MemberRecord, 'birthMonth' | 'birthDay'>,
    settings: QrOrderSettings,
    now: Date = new Date(),
): Offer | null => {
    const pct = num(settings.birthdayDiscountPercent, 0);
    if (pct <= 0) return null;
    if (!isWithinBirthdayWindow(member.birthMonth, member.birthDay, now, settings.birthdayWindowDays)) return null;
    return {
        id: 'birthday',
        title: `Happy birthday — ${pct}% off this order`,
        body: 'Our gift to you. It comes off the bill at the till.',
        discountPercent: pct,
        birthday: true,
    };
};

// --- The menu ----------------------------------------------------------------

export interface MenuItem {
    id: string;
    name: string;
    price: number;
    categoryId: string | null;
    description: string | null;
    imageUrl: string | null;
    /** False only for a counted item that has run out, so the phone can grey it. */
    available: boolean;
}

export interface MenuSection {
    id: string;
    name: string;
    items: MenuItem[];
}

/**
 * The menu as a customer should see it.
 *
 * It is the ordinary catalog, filtered the way a printed menu is: nothing
 * archived, nothing in a hidden section, and a counted item that has run out is
 * shown as sold out rather than quietly disappearing — a regular looking for
 * their usual is better told it is finished than left wondering.
 */
/**
 * A room night is not a menu item.
 *
 * Lodge rooms are sold through ordinary products (`rooms.product_id`), so a
 * venue with both a restaurant and rooms has "Standard Room" sitting in the
 * catalogue like any other line — usually in a category called Rooms, which
 * then appears on the table menu. That is wrong twice over: it offers a bed to
 * somebody ordering a beer, and it would let a phone order a night with no
 * dates and no particular room. Rooms are reached through a ROOMS code, which
 * knows the nights and the room, and nowhere else.
 *
 * Written against the alias `p` on `products`.
 */
// By item kind (services/itemKind): only stock and made-to-order items may
// reach a menu. That keeps out room nights AND ingredients — kitchen stock
// that is cooked, not sold, which a bar's "serve the whole shelf" mode would
// otherwise have offered by the kilo. The kind is kept in step with `rooms`
// by the Rooms app, so this no longer needs to look at that table.
const NOT_A_ROOM_NIGHT = `p.item_kind IN ('stock','made_to_order')`;

/**
 * The menu a customer's phone shows.
 *
 * Two shapes, because two kinds of venue sell in two different ways.
 *
 * `'menu'` — the deliberate list. A kitchen cooks eight things and files
 * paraffin under Household, so a section reaches the menu because somebody
 * added it in the Menu app and for no other reason.
 *
 * `'stock'` — the shelf. A bar's menu IS the fridge: two hundred lines that
 * change by the crate, and keeping a hand-made copy of them in step is work
 * nobody does twice. Everything sellable and actually in stock is offered, and
 * a line that has run out is left OFF rather than greyed — a customer reading
 * a bar list on their phone should be reading what they can have.
 *
 * Either way: never an archived product, never a hidden category (that is how
 * an owner keeps Cleaning off the list in stock mode), and never a room night.
 */
export const buildMenu = async (
    storeId: string,
    client: Queryable = db,
    source: MenuSource = 'menu',
): Promise<MenuSection[]> => {
    const everything = source === 'stock';

    // In 'menu' mode, only the sections the venue PUT on its menu. A shop's
    // catalogue holds everything it has ever sold — Cleaning, Packaging, Gas
    // refills — and none of that belongs on a phone at table four.
    const cats = await client.query(
        `SELECT id, name FROM categories
          WHERE store_id = $1 AND COALESCE(is_hidden, FALSE) = FALSE
            AND ($2 OR on_menu)
          ORDER BY COALESCE(sort_order, 999999), name`,
        [storeId, everything],
    );
    if (cats.rows.length === 0 && !everything) return [];

    /*
     * In stock mode the join is LEFT: a bar that never filed its beers under
     * anything would otherwise have an empty menu and no way of telling why.
     * Those lines gather under one plain heading at the end.
     *
     * The in-stock test is the same one `available` applies below, moved into
     * SQL so a venue with a long catalogue is not sent the half of it that is
     * empty.
     */
    const prods = await client.query(
        `SELECT p.id, p.name, p.price, p.category_id, p.description, p.image_urls, p.stock, p.track_stock,
                p.sold_out
           FROM products p
           ${everything ? 'LEFT JOIN' : 'JOIN'} categories c
                  ON c.id = p.category_id AND c.store_id = p.store_id
          WHERE p.store_id = $1
            AND COALESCE(p.status, 'active') <> 'archived'
            AND COALESCE(c.is_hidden, FALSE) = FALSE
            AND ($2 OR c.on_menu)
            AND (NOT $2 OR (
                    COALESCE(p.sold_out, FALSE) = FALSE
                    AND (p.track_stock = FALSE OR COALESCE(p.stock, 0) > 0)
                ))
            AND ${NOT_A_ROOM_NIGHT}
          ORDER BY p.name`,
        [storeId, everything],
    );

    const items: MenuItem[] = prods.rows.map((p: any) => ({
        id: p.id,
        name: p.name,
        price: num(p.price),
        categoryId: p.category_id ?? null,
        description: p.description ?? null,
        imageUrl: Array.isArray(p.image_urls) && p.image_urls.length ? String(p.image_urls[0]) : null,
        // The kitchen's word comes first: "sold out" is the only way to say a
        // made-to-order dish has run out, since there is no stock to count.
        // Otherwise a counted item runs out when it reaches zero, and an
        // untracked one is always on.
        available: p.sold_out === true ? false : (p.track_stock === false ? true : num(p.stock) > 0),
    }));

    // An empty section is left out rather than printed with nothing under it.
    // In 'menu' mode there is no "More" bucket either: it used to sweep up
    // everything uncategorised, which on a real catalogue meant offering
    // paraffin after the puddings.
    const sections: MenuSection[] = cats.rows.map((c: any) => ({
        id: c.id,
        name: c.name,
        items: items.filter(i => i.categoryId === c.id),
    })).filter((section: MenuSection) => section.items.length > 0);

    if (everything) {
        // Stock mode offers the whole shelf, so stock filed under nothing is
        // still stock a customer can buy. One heading, last.
        const loose = items.filter(i => !i.categoryId);
        if (loose.length > 0) sections.push({ id: 'uncategorised', name: 'More', items: loose });
    }

    return sections;
};

// --- Rooms, as a guest's phone sees them -------------------------------------

/**
 * One room on the public page.
 *
 * Photographs first, because a guest choosing a bed from their phone is
 * choosing between pictures. `available` is for the dates they asked about,
 * and `heldUntil` is deliberately absent: a guest is told yes or no, never
 * whose booking is in the way.
 */
export interface PublicRoom {
    id: string;
    name: string;
    roomType: string;
    description: string | null;
    rate: number;
    capacity: number | null;
    images: string[];
    available: boolean;
}

/** Nights between two ISO dates; check-out is exclusive, as everywhere in lodge. */
export const nightsBetween = (checkIn: string, checkOut: string): number =>
    Math.round((Date.parse(`${checkOut}T00:00:00Z`) - Date.parse(`${checkIn}T00:00:00Z`)) / 86400000);

/** 'YYYY-MM-DD' or null. Rejects the 31st of February by round-tripping. */
export const parseDateOnly = (raw: unknown): string | null => {
    const str = String(raw ?? '').trim().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) return null;
    const [y, m, d] = str.split('-').map(Number);
    const probe = new Date(Date.UTC(y, m - 1, d));
    if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) return null;
    return str;
};

export const todayISO = (): string => new Date().toISOString().slice(0, 10);

export const addDays = (iso: string, days: number): string =>
    new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);

/**
 * The rooms a guest can see and book, for the nights they asked about.
 *
 * The overlap rule is the SAME one `lodge.controller.getAvailability` uses —
 * live statuses only, check-out exclusive — because a guest shown a room the
 * desk knows is taken is a complaint, and two different definitions of "free"
 * is how that happens. A room out of service is listed but not bookable: a
 * lodge with three rooms and one being painted should still look like a lodge
 * with three rooms.
 */
export const buildRooms = async (
    storeId: string,
    from: string,
    to: string,
    client: Queryable = db,
): Promise<PublicRoom[]> => {
    const res = await client.query(
        `SELECT r.id, r.name, r.room_type, r.rate, r.capacity, r.status,
                r.image_urls, r.description,
                b.id AS clash_id
           FROM rooms r
           LEFT JOIN LATERAL (
                SELECT bb.id FROM room_bookings bb
                 WHERE bb.room_id = r.id
                   AND bb.store_id = r.store_id
                   AND bb.status IN ('reserved','checked_in')
                   AND bb.check_in < $4::date
                   AND bb.check_out > $3::date
                 LIMIT 1
           ) b ON TRUE
          WHERE r.store_id = $1 AND r.status <> 'archived'
          ORDER BY (r.status <> $2), r.rate, r.name`,
        [storeId, 'active', from, to],
    );

    return res.rows.map((row: any): PublicRoom => ({
        id: row.id,
        name: row.name,
        roomType: row.room_type,
        description: row.description ?? null,
        rate: num(row.rate),
        capacity: row.capacity === null || row.capacity === undefined ? null : Math.trunc(num(row.capacity)),
        images: Array.isArray(row.image_urls) ? row.image_urls.filter((u: any) => typeof u === 'string' && u) : [],
        available: row.status === 'active' && !row.clash_id,
    }));
};

/**
 * The dates a public rooms page is showing.
 *
 * Tonight through tomorrow when the guest has said nothing, because that is
 * what somebody standing in reception with a phone means. A past arrival is
 * pulled forward to today rather than refused: they mistyped, they did not
 * mean to book last March.
 */
export const roomDateRange = (rawFrom: unknown, rawTo: unknown): { from: string; to: string; nights: number } => {
    const today = todayISO();
    let from = parseDateOnly(rawFrom) || today;
    if (from < today) from = today;
    let to = parseDateOnly(rawTo) || addDays(from, 1);
    if (nightsBetween(from, to) < 1) to = addDays(from, 1);
    // A year is the longest stay the desk itself will take.
    if (nightsBetween(from, to) > 365) to = addDays(from, 365);
    return { from, to, nights: nightsBetween(from, to) };
};

// --- Order lines -------------------------------------------------------------

export interface SnapshotLine {
    productId: string;
    name: string;
    sku: string | null;
    price: number;
    costPrice: number | null;
    quantity: number;
    unitOfMeasure: string | null;
    taxClass: string | null;
    trackStock: boolean;
    note: string | null;
}

/**
 * Which of the things this phone is asking for have just run out.
 *
 * A menu sits on a screen for as long as the table sits at it, so between
 * loading it and tapping Send the kitchen may well have finished the fish. The
 * order resolver drops anything sold out, which on its own would hand the
 * customer a smaller order than they asked for and say nothing — so the order
 * is refused instead, naming the dish, and they get to choose again.
 */
export const soldOutAmong = async (
    storeId: string,
    items: unknown,
    client: Queryable = db,
    source: MenuSource = 'menu',
): Promise<string[]> => {
    const ids = Array.isArray(items)
        ? [...new Set(items.map((i: any) => String(i?.productId || '')).filter(Boolean))]
        : [];
    if (ids.length === 0) return [];
    // In stock mode a line that has run out is as finished as one the kitchen
    // marked sold out, and the customer should be told WHICH drink rather than
    // being sent back to a menu with no explanation.
    const everything = source === 'stock';
    const res = await client.query(
        `SELECT name FROM products
          WHERE id = ANY($1::text[]) AND store_id = $2
            AND (
                COALESCE(sold_out, FALSE) = TRUE
                OR ($3 AND track_stock <> FALSE AND COALESCE(stock, 0) <= 0)
            )
          ORDER BY name`,
        [ids, storeId, everything],
    );
    return res.rows.map((r: any) => String(r.name));
};

/**
 * Turn what a phone asked for into lines the venue can stand behind.
 *
 * Prices, names, costs and tax classes are read off the products HERE, never
 * taken from the request: a client that could name its own prices is a client
 * that can be told to charge zero. Anything not in this store's catalog is
 * dropped rather than invented — there is no price we could honestly charge
 * for it.
 */
export const snapshotLines = async (
    storeId: string,
    raw: unknown,
    client: Queryable = db,
    source: MenuSource = 'menu',
): Promise<SnapshotLine[]> => {
    if (!Array.isArray(raw) || raw.length === 0) return [];

    const wanted = raw
        .map((i: any) => ({
            productId: String(i?.productId ?? ''),
            quantity: num(i?.quantity, 0),
            note: i?.note ? cleanLabel(i.note, 200) : null,
        }))
        .filter(i => i.productId && i.quantity > 0)
        // A phone with a stuck finger must not be able to order 10,000 beers.
        .map(i => ({ ...i, quantity: Math.min(i.quantity, 999) }))
        .slice(0, 60);
    if (wanted.length === 0) return [];

    /*
     * This WHERE clause is the gate, not a tidy-up: the menu a customer is
     * shown and the things a customer may order have to be the same list.
     * Filtering only the display would leave every other product in the shop
     * orderable by id — a phone could ask the kitchen for a bottle of bleach.
     *
     * So it mirrors `buildMenu` exactly, including which source the venue
     * chose. In stock mode the in-stock test is repeated HERE as well as in
     * the display, which is the point: a beer that ran out while the customer
     * was deciding is refused at send, and nobody is promised a drink the
     * fridge has not got.
     */
    const everything = source === 'stock';
    const products = await client.query(
        `SELECT p.id, p.name, p.sku, p.price, p.cost_price, p.unit_of_measure, p.tax_class, p.track_stock
           FROM products p
           ${everything ? 'LEFT JOIN' : 'JOIN'} categories c
                  ON c.id = p.category_id AND c.store_id = p.store_id
          WHERE p.id = ANY($1::text[]) AND p.store_id = $2
            AND COALESCE(p.status, 'active') <> 'archived'
            AND COALESCE(p.sold_out, FALSE) = FALSE
            AND COALESCE(c.is_hidden, FALSE) = FALSE
            AND ($3 OR c.on_menu)
            AND (NOT $3 OR p.track_stock = FALSE OR COALESCE(p.stock, 0) > 0)
            AND ${NOT_A_ROOM_NIGHT}`,
        [wanted.map(w => w.productId), storeId, everything],
    );
    const byId = new Map<string, any>(products.rows.map((p: any) => [p.id, p]));

    // Repeat taps on one item merge into a single line, so a table that asks
    // for four more Mosis reads "4 × Mosi" on the kitchen ticket.
    const merged = new Map<string, SnapshotLine>();
    for (const line of wanted) {
        const product = byId.get(line.productId);
        if (!product) continue;
        const key = `${line.productId}|${line.note ?? ''}`;
        const existing = merged.get(key);
        if (existing) {
            existing.quantity = round2(existing.quantity + line.quantity);
            continue;
        }
        merged.set(key, {
            productId: product.id,
            name: product.name,
            sku: product.sku ?? null,
            price: num(product.price),
            costPrice: product.cost_price === null || product.cost_price === undefined ? null : num(product.cost_price),
            quantity: line.quantity,
            unitOfMeasure: product.unit_of_measure ?? null,
            taxClass: product.tax_class ?? null,
            trackStock: product.track_stock !== false,
            note: line.note,
        });
    }
    return [...merged.values()];
};

export interface OrderQuote {
    /** What the menu says, before anything: the figure the customer added up. */
    menuTotal: number;
    offerDiscount: number;
    /** Tax the till will ADD, which is zero when menu prices already include it. */
    taxToAdd: number;
    /** menuTotal − offerDiscount + taxToAdd. An estimate: the sale is the authority. */
    estimatedTotal: number;
}

/**
 * What this order is likely to cost, in the terms the customer is reading.
 *
 * Computed with the SAME tax engine the sale will use, so the number on the
 * phone matches the number on the receipt instead of being a second opinion.
 * Still called an estimate on screen, and still only an estimate here: the till
 * may add a round, apply store credit or take a manager's discount, and
 * POST /sales recomputes everything from scratch.
 */
export const quoteOrder = (
    lines: SnapshotLine[],
    offerPercent: number | null | undefined,
    config: { taxRatePct: number; pricesIncludeTax: boolean },
): OrderQuote => {
    const menuTotal = round2(lines.reduce((sum, l) => sum + l.price * l.quantity, 0));
    const pct = Math.min(Math.max(num(offerPercent, 0), 0), 100);
    const offerDiscount = round2((menuTotal * pct) / 100);

    const tax = computeTax(
        lines.map(l => ({ price: l.price, quantity: l.quantity, taxClass: toTaxClass(l.taxClass) })),
        offerDiscount,
        { standardRatePct: num(config.taxRatePct, 0), pricesIncludeTax: config.pricesIncludeTax === true },
    );

    const taxToAdd = config.pricesIncludeTax ? 0 : tax.tax;
    return {
        menuTotal,
        offerDiscount,
        taxToAdd: round2(taxToAdd),
        estimatedTotal: round2(menuTotal - offerDiscount + taxToAdd),
    };
};

/**
 * What an order earns points on: the menu lines, less any offer, before tax.
 *
 * Tax is left out deliberately. Points are a share of what the customer spends
 * with the venue, and a shop that switches on VAT should not quietly start
 * paying out 16% more loyalty on the same basket.
 */
export const orderEarnable = (
    order: { offer_discount_percent?: unknown },
    lines: { price: unknown; quantity: unknown }[],
): number => {
    const menuTotal = round2(lines.reduce((sum, l) => sum + num(l.price) * num(l.quantity), 0));
    const pct = Math.min(Math.max(num(order.offer_discount_percent, 0), 0), 100);
    return round2(menuTotal - (menuTotal * pct) / 100);
};

// --- Settling ----------------------------------------------------------------

/**
 * Mark every order that went onto a bill as sold, against the sale that paid
 * for it.
 *
 * Called from the bill's own close, inside its transaction, so "the order is
 * fulfilled" and "the bill is settled" are one fact rather than two that can
 * disagree. Guarded on the statuses it expects, so a replayed close cannot
 * re-stamp an order with a second sale.
 */
export const markOrdersFulfilledForTab = async (
    client: Queryable,
    storeId: string,
    tabId: string,
    saleId: string,
): Promise<number> => {
    const res = await client.query(
        `UPDATE customer_orders
            SET status = 'fulfilled', sale_id = $3, closed_at = NOW(), updated_at = NOW()
          WHERE store_id = $1 AND tab_id = $2 AND status IN ('pending','accepted')
          RETURNING id`,
        [storeId, tabId, saleId],
    );
    // One spend, one award: an order earned its points when it was accepted,
    // so if the sale that settled this bill awarded the same customer points
    // of its own, the order's are taken back.
    for (const row of res.rows) {
        await settlePointsForFulfilledOrder({ storeId, orderId: row.id, saleId }, client)
            .catch(() => { /* the bill is settled; the ledger is tidied, not blocking */ });
    }
    return res.rowCount ?? 0;
};

/** A bill written off takes its orders with it: nobody was served and nobody paid. */
export const markOrdersCancelledForTab = async (
    client: Queryable,
    storeId: string,
    tabId: string,
    reason: string,
): Promise<number> => {
    const res = await client.query(
        `UPDATE customer_orders
            SET status = 'cancelled', decided_reason = $3, closed_at = NOW(), updated_at = NOW()
          WHERE store_id = $1 AND tab_id = $2 AND status IN ('pending','accepted')
          RETURNING id`,
        [storeId, tabId, cleanLabel(reason, 300) || 'Bill written off'],
    );
    // Nobody was served, so the points those orders earned go back too.
    for (const row of res.rows) {
        await voidPointsForSale({ storeId, saleId: row.id }, client).catch(() => { });
    }
    return res.rowCount ?? 0;
};

// --- The venue, as a customer sees it ----------------------------------------

export interface Venue {
    storeId: string;
    name: string;
    tagline: string | null;
    logoUrl: string | null;
    phone: string | null;
    address: string | null;
    currency: { symbol: string; code: string; position: string };
    taxRatePct: number;
    pricesIncludeTax: boolean;
}

const DEFAULT_CURRENCY = { symbol: 'K', code: 'ZMW', position: 'before' };

/**
 * The venue's own details for the member page, plus the tax configuration the
 * quote is computed with. One query, because the customer's first screen should
 * not wait on four.
 */
/**
 * A field a customer might read, or nothing.
 *
 * Blanks and the literal strings "null" and "undefined" count as nothing: a
 * client somewhere once saved a tagline of `String(null)`, and the result was
 * the word "null" sitting under a shop's name on the first screen a stranger
 * ever sees. Cheaper to refuse to print it than to find every writer.
 */
const readable = (value: unknown): string | null => {
    const text = typeof value === 'string' ? value.trim() : value === null || value === undefined ? '' : String(value).trim();
    if (!text || text === 'null' || text === 'undefined') return null;
    return text;
};

export const getVenue = async (storeId: string, client: Queryable = db): Promise<Venue> => {
    const res = await client.query(
        `SELECT ss.name, ss.business_tagline, ss.logo_url, ss.phone, ss.address,
                ss.currency, ss.tax_rate, ss.prices_include_tax, s.name AS store_name
           FROM stores s
           LEFT JOIN store_settings ss ON ss.store_id = s.id
          WHERE s.id = $1`,
        [storeId],
    );
    const row = res.rows[0] || {};
    let currency: any = row.currency;
    if (typeof currency === 'string') { try { currency = JSON.parse(currency); } catch { currency = null; } }
    return {
        storeId,
        name: cleanLabel(row.name || row.store_name || 'Our menu', 80),
        tagline: readable(row.business_tagline),
        logoUrl: readable(row.logo_url),
        phone: readable(row.phone),
        address: readable(row.address),
        currency: {
            symbol: currency?.symbol || DEFAULT_CURRENCY.symbol,
            code: currency?.code || DEFAULT_CURRENCY.code,
            position: currency?.position || DEFAULT_CURRENCY.position,
        },
        taxRatePct: num(row.tax_rate, 0),
        pricesIncludeTax: row.prices_include_tax === true,
    };
};

/**
 * Can this venue take self-service orders at all?
 *
 * A shop a superadmin has suspended, or one that cancelled its subscription,
 * must not keep collecting orders from the street: nobody is at the till to
 * see them. This is the public mirror of the store-status check the signed-in
 * side does in `auth.middleware`.
 */
export const venueCanTakeOrders = async (
    storeId: string,
    client: Queryable = db,
): Promise<{ ok: boolean; reason?: string }> => {
    const res = await client.query('SELECT status, subscription_status FROM stores WHERE id = $1', [storeId]);
    if (res.rowCount === 0) return { ok: false, reason: 'This menu is no longer available.' };
    const row = res.rows[0];
    if (row.status !== 'active') return { ok: false, reason: 'This venue is not taking orders right now.' };
    if (row.subscription_status === 'canceled') return { ok: false, reason: 'This venue is not taking orders right now.' };
    return { ok: true };
};

// --- Presenting an order -----------------------------------------------------

/**
 * One shape for an order, used by the customer's phone and by the till.
 *
 * Shared on purpose: when the member's screen says "2 × Mosi, K60" the queue
 * card beside the beer taps has to say the same thing, and two presenters drift
 * the first time either is touched. `forStaff` is the only difference: the till
 * needs the name to carry the drinks over, and the cost, SKU and stock details
 * to ring the order up. A customer's phone must never be sent those, because
 * anybody can read a reply whether or not the page shows it.
 */
export const presentOrder = (
    row: any,
    items: any[],
    config: { taxRatePct: number; pricesIncludeTax: boolean },
    opts: { forStaff?: boolean } = {},
): Record<string, any> => {
    const lines = (items || []).map((i: any) => ({
        id: i.id,
        productId: i.product_id ?? null,
        name: i.name,
        sku: i.sku ?? null,
        price: num(i.price),
        costPrice: i.cost_price === null || i.cost_price === undefined ? null : num(i.cost_price),
        quantity: num(i.quantity),
        unitOfMeasure: i.unit_of_measure ?? null,
        taxClass: i.tax_class ?? null,
        trackStock: i.track_stock !== false,
        note: i.note ?? null,
    }));

    const quote = quoteOrder(
        lines.map(l => ({ ...l, costPrice: l.costPrice, trackStock: l.trackStock })) as SnapshotLine[],
        row.offer_discount_percent === null || row.offer_discount_percent === undefined
            ? null
            : num(row.offer_discount_percent),
        config,
    );

    return {
        id: row.id,
        storeId: row.store_id,
        codeId: row.code_id ?? null,
        tableLabel: row.table_label,
        status: row.status,
        note: row.note ?? null,
        items: opts.forStaff
            ? lines
            : lines.map(({ id, productId, name, price, quantity, unitOfMeasure, note }) =>
                ({ id, productId, name, price, quantity, unitOfMeasure, note })),
        itemCount: round2(lines.reduce((n, l) => n + l.quantity, 0)),
        ...quote,
        offerLabel: row.offer_label ?? null,
        offerDiscountPercent: row.offer_discount_percent === null || row.offer_discount_percent === undefined
            ? null
            : num(row.offer_discount_percent),
        placedAt: row.placed_at ? new Date(row.placed_at).toISOString() : null,
        acceptedAt: row.accepted_at ? new Date(row.accepted_at).toISOString() : null,
        closedAt: row.closed_at ? new Date(row.closed_at).toISOString() : null,
        tabId: row.tab_id ?? null,
        saleId: row.sale_id ?? null,
        decidedReason: row.decided_reason ?? null,
        ...(opts.forStaff
            ? {
                customerId: row.customer_id ?? null,
                customerName: row.customer_name ?? null,
                customerPhone: row.customer_phone ?? null,
            }
            : {}),
    };
};

/** Load one order with its lines, scoped to the store. Null rather than throwing, so each caller decides what a miss means. */
export const loadOrder = async (client: Queryable, storeId: string, orderId: string) => {
    const head = await client.query('SELECT * FROM customer_orders WHERE id = $1 AND store_id = $2', [orderId, storeId]);
    if (head.rowCount === 0) return null;
    const items = await client.query(
        'SELECT * FROM customer_order_items WHERE order_id = $1 AND store_id = $2 ORDER BY created_at, id',
        [orderId, storeId],
    );
    return { row: head.rows[0], items: items.rows };
};

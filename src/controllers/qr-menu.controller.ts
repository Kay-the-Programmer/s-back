/**
 * The customer's side of a QR code: the menu, membership, and sending an order.
 *
 * PUBLIC. Nothing here is behind a login, because the person holding the phone
 * is a customer at a table, not a user of the system. That makes the trust
 * boundary the whole design:
 *
 *   - the code token in the URL says which venue and which table;
 *   - a member token (header `X-Member-Token`) says who is ordering, and is
 *     checked against THIS venue, so a token from one bar cannot read a
 *     member at another;
 *   - every price, name and total is read from the catalog server-side. The
 *     phone sends product ids and quantities and nothing else that matters.
 *
 * An order here is a REQUEST. It moves no stock, takes no money and posts no
 * journal: a waiter accepts it onto the table's bill, and the ordinary
 * POST /sales that settles the bill is what sells it.
 */
import express from 'express';
import db from '../db_client';
import { generateId } from '../utils/helpers';
import {
    activePromotions, birthdayOffer, buildMenu, buildRooms, cleanLabel, getSettings, getVenue,
    joinMember, loadOrder, memberByToken, nightsBetween, noteScan, parseDateOnly,
    presentOrder, quoteOrder, resolveCode, roomDateRange, signOrderToken, snapshotLines,
    soldOutAmong, todayISO, verifyOrderToken, orderEarnable,
    venueCanTakeOrders,
    MemberRecord, Offer, QrOrderSettings, ResolvedCode, Venue,
} from '../services/qr-ordering.service';
import { issueJoinReward, rewardsForMember, Reward } from '../services/member-rewards.service';
import { pushService } from '../services/push.service';
import { awardPointsForCustomerOrder, pointsBalance } from '../services/loyalty.service';

/** How many orders one member may have waiting at once. A tap-happy phone is not a kitchen queue. */
const MAX_PENDING_PER_MEMBER = 3;

const gone = (res: express.Response, message = 'This code is no longer in use. Ask for a new one.') =>
    res.status(404).json({ message, code: 'QR_CODE_UNKNOWN' });

/**
 * Resolve the code, the venue and its settings, or answer the customer.
 *
 * Returns null when it has already responded, so each handler can bail with a
 * single `if (!ctx) return;`.
 */
const context = async (
    req: express.Request,
    res: express.Response,
): Promise<{ code: ResolvedCode; venue: Venue; settings: QrOrderSettings } | null> => {
    const code = await resolveCode(req.params.token);
    if (!code) { gone(res); return null; }

    const trading = await venueCanTakeOrders(code.storeId);
    if (!trading.ok) {
        res.status(503).json({ message: trading.reason, code: 'VENUE_CLOSED' });
        return null;
    }

    const settings = await getSettings(code.storeId);
    // Each kind has its own switch, and its own way of saying no: a guest
    // standing at a lodge's front desk should not be told the kitchen is shut.
    const live = code.kind === 'rooms' ? settings.roomsEnabled : settings.enabled;
    if (!live) {
        res.status(503).json(code.kind === 'rooms'
            ? {
                message: 'This lodge is not taking bookings from a code just now. Ask at the desk.',
                code: 'QR_ROOMS_OFF',
            }
            : {
                message: 'This venue is not taking orders from the table just now.',
                code: 'QR_ORDERING_OFF',
            });
        return null;
    }

    return { code, venue: await getVenue(code.storeId), settings };
};

/** The member behind `X-Member-Token`, or null. Never an error: a missing token means "not signed up yet". */
const currentMember = async (req: express.Request, storeId: string): Promise<MemberRecord | null> => {
    const raw = req.get('X-Member-Token') || (typeof req.query.member === 'string' ? req.query.member : '');
    if (!raw) return null;
    return memberByToken(storeId, raw);
};

/** Everything a member's screen shows about themselves: points, and the offers they can use. */
const memberView = async (
    member: MemberRecord,
    storeId: string,
    settings: QrOrderSettings,
): Promise<Record<string, any>> => {
    if (!member.proven) {
        // Only what this phone typed, and the code that lets staff vouch for it.
        return {
            member: {
                id: member.id, name: member.name, phone: member.phone, birthMonth: null, birthDay: null,
                marketingOptIn: member.marketingOptIn, memberSince: null,
            },
            points: null, offers: await activePromotions(storeId), birthdayOffer: null, rewards: [],
            proofCode: member.proofCode,
        };
    }
    const offers: Offer[] = [];
    const birthday = birthdayOffer(member, settings);
    if (birthday) offers.push(birthday);
    offers.push(...await activePromotions(storeId));

    return {
        member: {
            id: member.id,
            name: member.name,
            phone: member.phone,
            birthMonth: member.birthMonth,
            birthDay: member.birthDay,
            marketingOptIn: member.marketingOptIn,
            memberSince: member.memberSince,
        },
        points: settings.showPoints ? await pointsBalance(storeId, member.id) : null,
        offers,
        birthdayOffer: birthday,
        // The codes they are holding. An offer is something to read; a reward
        // is something to spend, and the difference is the code — so the phone
        // shows both and never confuses them.
        rewards: await rewardsForMember(storeId, member.id),
    };
};

/**
 * GET /order/:token — the venue, the menu, and what this table is.
 *
 * Deliberately readable WITHOUT membership: a customer who has just scanned a
 * table tent should see the menu, then be asked to join when they want to send
 * an order. Demanding the form before showing anything is how a venue loses the
 * sign-up it wanted.
 */
export const getPublicMenu = async (req: express.Request, res: express.Response) => {
    try {
        const ctx = await context(req, res);
        if (!ctx) return;
        const { code, venue, settings } = ctx;

        noteScan(code.id);

        const rooms = code.kind === 'rooms';
        const stay = rooms ? roomDateRange(req.query.from, req.query.to) : null;

        const [menu, roomList, promotions] = await Promise.all([
            // The venue's own choice: its deliberate menu, or everything on
            // the shelf (what a bar wants). See QrOrderSettings.menuSource.
            rooms ? Promise.resolve([]) : buildMenu(code.storeId, db, settings.menuSource),
            stay ? buildRooms(code.storeId, stay.from, stay.to) : Promise.resolve([]),
            activePromotions(code.storeId),
        ]);

        const member = await currentMember(req, code.storeId);

        return res.status(200).json({
            venue: {
                name: venue.name,
                tagline: venue.tagline,
                logoUrl: venue.logoUrl,
                phone: venue.phone,
                address: venue.address,
                currency: venue.currency,
            },
            // What this code opens. The phone draws a menu or a list of rooms
            // off this one field.
            kind: code.kind,
            table: { label: code.label, token: code.token },
            // The greeting for THIS kind of scan, with the menu's line as the
            // fallback so a lodge that has only written one message still says
            // something.
            welcomeMessage: rooms
                ? (settings.roomsWelcomeMessage || settings.welcomeMessage)
                : settings.welcomeMessage,
            showPoints: settings.showPoints,
            birthdayDiscountPercent: settings.birthdayDiscountPercent,
            // What a first-time scanner is being offered for joining. Shown
            // BEFORE the form, because it is the reason to fill the form in.
            joinOffer: settings.joinOfferEnabled && settings.joinOfferPercent > 0
                ? {
                    percent: settings.joinOfferPercent,
                    message: settings.joinOfferMessage,
                    validDays: settings.joinOfferValidDays,
                }
                : null,
            menu,
            ...(stay ? { stay, rooms: roomList } : {}),
            promotions,
            ...(member ? await memberView(member, code.storeId, settings) : { member: null }),
        });
    } catch (error) {
        console.error('[qr-menu] Error loading public menu:', error);
        return res.status(500).json({ message: 'Could not load the menu. Try again in a moment.' });
    }
};

/**
 * POST /order/:token/join — name, phone, birthday; become a member.
 *
 * The birthday is optional in the data model but asked for on the form, because
 * it is the reason to join: a member with no birthday simply never earns that
 * one offer. Opt-in is a tick box and defaults to off — a customer handing over
 * a number to order a beer has not agreed to be texted.
 */
export const joinFromCode = async (req: express.Request, res: express.Response) => {
    try {
        const ctx = await context(req, res);
        if (!ctx) return;
        const { code, settings } = ctx;

        const { member, token, isNew } = await joinMember(
            code.storeId,
            {
                name: req.body?.name,
                phone: req.body?.phone,
                birthMonth: req.body?.birthMonth,
                birthDay: req.body?.birthDay,
                // Absent means the form did not ask; only a real tick box
                // moves their consent.
                optIn: typeof req.body?.optIn === 'boolean' ? req.body.optIn : undefined,
            },
            undefined,
            // Whatever this phone is already holding, so a second scan does
            // not sign it out of the first.
            { existingToken: req.get('X-Member-Token') || null },
        );

        // The welcome reward, issued here and nowhere else. Once per member,
        // so the regular who scans a second table tonight sees the code they
        // already hold rather than collecting another. A failure to issue must
        // not cost them the sign-up they just completed, so it is caught: they
        // are a member either way, and the shop can issue one by hand.
        let welcome: Reward | null = null;
        try {
            // An unproven phone is given nothing yet: staff confirming it issues this.
            if (member.proven) welcome = await issueJoinReward(code.storeId, member.id, settings);
        } catch (e: any) {
            console.error('[qr-menu] Could not issue the welcome reward:', e?.message);
        }

        return res.status(isNew ? 201 : 200).json({
            memberToken: token,
            isNew,
            // Called out separately from `rewards` so the screen can make a
            // moment of it: this is the thing they just earned.
            welcomeReward: welcome,
            ...await memberView(member, code.storeId, settings),
        });
    } catch (error: any) {
        if (error?.statusCode === 400) return res.status(400).json({ message: error.message });
        console.error('[qr-menu] Error joining:', error);
        return res.status(500).json({ message: 'Could not sign you up. Try again in a moment.' });
    }
};

/** GET /order/:token/me — who the phone is signed in as, their points and offers. */
export const getMemberSelf = async (req: express.Request, res: express.Response) => {
    try {
        const ctx = await context(req, res);
        if (!ctx) return;
        const { code, settings, venue } = ctx;

        const member = await currentMember(req, code.storeId);
        if (!member) {
            return res.status(401).json({ message: 'Sign up again to see your rewards.', code: 'MEMBER_UNKNOWN' });
        }

        // Their recent orders, so the screen can say "on its way" rather than
        // leaving a customer wondering whether the tap registered.
        const orders = await db.query(
            `SELECT * FROM customer_orders
              WHERE store_id = $1 AND customer_id = $2
              ORDER BY placed_at DESC LIMIT 10`,
            [code.storeId, member.proven ? member.id : null],
        );
        const ids = orders.rows.map((o: any) => o.id);
        const items = ids.length
            ? await db.query(
                'SELECT * FROM customer_order_items WHERE store_id = $1 AND order_id = ANY($2::text[]) ORDER BY created_at, id',
                [code.storeId, ids],
            )
            : { rows: [] as any[] };
        const byOrder = new Map<string, any[]>();
        for (const item of items.rows) {
            const list = byOrder.get(item.order_id) || [];
            list.push(item);
            byOrder.set(item.order_id, list);
        }

        return res.status(200).json({
            ...await memberView(member, code.storeId, settings),
            orders: orders.rows.map((o: any) => presentOrder(o, byOrder.get(o.id) || [], venue)),
        });
    } catch (error) {
        console.error('[qr-menu] Error loading member:', error);
        return res.status(500).json({ message: 'Could not load your rewards. Try again in a moment.' });
    }
};

/**
 * POST /order/:token/orders — send the order to the till.
 *
 * Membership is NOT required. A customer at a table wants a drink, not an
 * account, and a form standing between them and the bar is a form that loses
 * the order — the venue would rather serve an anonymous table than not serve
 * it. So an order may be placed by anyone holding the code, and the phone is
 * handed an `orderToken` to prove the order is theirs afterwards.
 *
 * The details are asked for AFTER, once, and may be declined: see `claimOrder`
 * below, which attaches the order to a member and pays out its points.
 */
export const placeOrder = async (req: express.Request, res: express.Response) => {
    const ctx = await context(req, res);
    if (!ctx) return;
    const { code, venue, settings } = ctx;

    try {
        const member = await currentMember(req, code.storeId);

        // A cap on orders left waiting, so one tap-happy phone is not a
        // kitchen queue. Counted per member where there is one, and otherwise
        // per CODE — one table's worth of anonymous orders, which is the
        // closest thing to "this phone" that a guest order has.
        const waiting = member
            ? await db.query(
                `SELECT COUNT(*)::int AS n FROM customer_orders
                  WHERE store_id = $1 AND customer_id = $2 AND status = 'pending'`,
                [code.storeId, member.id],
            )
            : await db.query(
                `SELECT COUNT(*)::int AS n FROM customer_orders
                  WHERE store_id = $1 AND code_id = $2 AND customer_id IS NULL AND status = 'pending'`,
                [code.storeId, code.id],
            );
        if ((waiting.rows[0]?.n || 0) >= MAX_PENDING_PER_MEMBER) {
            return res.status(429).json({
                message: 'You already have orders waiting. The till will have them in a moment.',
                code: 'TOO_MANY_PENDING',
            });
        }

        // Said before the order is built, so a table that has been reading the
        // menu for half an hour is told the fish is finished rather than handed
        // an order with the fish quietly missing from it.
        const finished = await soldOutAmong(code.storeId, req.body?.items, db, settings.menuSource);
        if (finished.length > 0) {
            return res.status(409).json({
                message: finished.length === 1
                    ? `Sorry — ${finished[0]} is finished for tonight. Take it off and send the rest.`
                    : `Sorry — ${finished.join(' and ')} are finished for tonight. Take them off and send the rest.`,
                code: 'ITEM_SOLD_OUT',
                soldOut: finished,
            });
        }

        const lines = await snapshotLines(code.storeId, req.body?.items, db, settings.menuSource);
        if (lines.length === 0) {
            return res.status(400).json({ message: 'Choose something from the menu first.' });
        }

        // The offer is worked out and FROZEN now. A birthday that passes
        // between ordering and paying, or a percentage the owner edits at
        // closing time, must not change what this customer was promised.
        const offer = member?.proven ? birthdayOffer(member, settings) : null;
        const quote = quoteOrder(lines, offer?.discountPercent ?? null, venue);

        const client = await (db as any)._pool.connect();
        try {
            await client.query('BEGIN');
            const orderId = generateId('cord');
            await client.query(
                `INSERT INTO customer_orders
                    (id, store_id, code_id, table_label, customer_id, customer_name, customer_phone,
                     status, note, subtotal, offer_label, offer_discount_percent)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9,$10,$11)`,
                [
                    orderId, code.storeId, code.id, code.label,
                    member?.id ?? null, member?.name ?? null, member?.phone ?? null,
                    req.body?.note ? cleanLabel(req.body.note, 300) : null,
                    quote.menuTotal,
                    offer ? `Birthday ${offer.discountPercent}% off` : null,
                    offer?.discountPercent ?? null,
                ],
            );
            for (const line of lines) {
                await client.query(
                    `INSERT INTO customer_order_items
                        (id, order_id, store_id, product_id, name, sku, price, cost_price, quantity,
                         unit_of_measure, tax_class, track_stock, note)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
                    [
                        generateId('coi'), orderId, code.storeId, line.productId, line.name, line.sku,
                        line.price, line.costPrice, line.quantity, line.unitOfMeasure, line.taxClass,
                        line.trackStock, line.note,
                    ],
                );
            }
            await client.query('COMMIT');

            const loaded = await loadOrder(db, code.storeId, orderId);

            /**
             * Tell the floor, now.
             *
             * An order sitting unseen is the whole failure mode of ordering
             * from a table: the customer believes they have ordered, and the
             * till does not know. So everyone signed in at this shop gets a
             * notification — it lands in the bell, raises a toast wherever
             * they are in the app, and goes out as a push to any phone that
             * has subscribed.
             *
             * Deliberately NOT awaited, and its failure is swallowed: the
             * customer's order is already committed, and a notification that
             * cannot be sent must not turn a placed order into an error. The
             * till also polls, so the queue is right even if this never
             * arrives.
             */
            // What was actually asked for, not how many lines it has: a
            // waiter reading this on a phone should know whether to walk to
            // the kitchen or the fridge without opening anything.
            const pieces = lines.map(l => `${l.quantity} × ${l.name}`);
            const what = pieces.slice(0, 2).join(', ')
                + (pieces.length > 2 ? ` +${pieces.length - 2} more` : '');
            pushService.sendToStore(
                code.storeId,
                {
                    title: `New order · ${code.label}`,
                    body: `${member?.name || code.label} — ${what} · ${venue.currency.symbol}${quote.estimatedTotal.toFixed(2)}`,
                    url: '/pos/orders',
                },
                // Staff and owners. Not suppliers, not customers, not the
                // superadmin looking at this shop from the control plane.
                ['admin', 'staff', 'inventory_manager'],
            ).catch(() => { /* the queue is polled; this is the fast path only */ });

            return res.status(201).json({
                order: presentOrder(loaded!.row, loaded!.items, venue),
                // The phone's proof that this order is its own, for asking
                // after it and for cancelling it. A guest has no member token.
                orderToken: signOrderToken(orderId),
                points: settings.showPoints && member?.proven ? await pointsBalance(code.storeId, member.id) : null,
            });
        } catch (error) {
            await client.query('ROLLBACK').catch(() => { });
            throw error;
        } finally {
            client.release();
        }
    } catch (error) {
        console.error('[qr-menu] Error placing order:', error);
        return res.status(500).json({ message: 'Could not send your order. Try again in a moment.' });
    }
};

/**
 * May the phone asking about this order see it?
 *
 * Either because the order is theirs as a MEMBER, or because they hold the
 * `orderToken` the order was created with. An order id on its own is never
 * enough — it is an identifier, not a password, and one table must not be
 * able to read the next table's order by counting.
 */
const mayTouchOrder = (
    req: express.Request,
    row: { id: string; customer_id: string | null },
    member: MemberRecord | null,
): boolean => {
    if (member?.proven && row.customer_id === member.id) return true;
    const ticket = req.get('X-Order-Token') || (typeof req.query.order === 'string' ? req.query.order : '');
    return verifyOrderToken(row.id, ticket);
};

/** GET /order/:token/orders/:id — has the till taken it yet? Polled by the phone. */
export const getOrderStatus = async (req: express.Request, res: express.Response) => {
    try {
        const code = await resolveCode(req.params.token);
        if (!code) return gone(res);

        const member = await currentMember(req, code.storeId);
        const loaded = await loadOrder(db, code.storeId, req.params.id);
        if (!loaded || !mayTouchOrder(req, loaded.row, member)) {
            return res.status(404).json({ message: 'That order is no longer here.' });
        }

        const venue = await getVenue(code.storeId);
        return res.status(200).json({ order: presentOrder(loaded.row, loaded.items, venue) });
    } catch (error) {
        console.error('[qr-menu] Error loading order:', error);
        return res.status(500).json({ message: 'Could not load that order.' });
    }
};

/**
 * POST /order/:token/orders/:id/cancel — "actually, never mind".
 *
 * Only while still pending. Once a waiter has accepted it the kitchen may have
 * started, so the cancellation is theirs to make, not the phone's.
 */
export const cancelOwnOrder = async (req: express.Request, res: express.Response) => {
    try {
        const code = await resolveCode(req.params.token);
        if (!code) return gone(res);

        const member = await currentMember(req, code.storeId);
        const existing = await loadOrder(db, code.storeId, req.params.id);
        if (!existing || !mayTouchOrder(req, existing.row, member)) {
            return res.status(404).json({ message: 'That order is no longer here.' });
        }

        const updated = await db.query(
            `UPDATE customer_orders
                SET status = 'cancelled', decided_reason = 'Cancelled by the customer',
                    closed_at = NOW(), updated_at = NOW()
              WHERE id = $1 AND store_id = $2 AND status = 'pending'
              RETURNING id`,
            [req.params.id, code.storeId],
        );
        if ((updated.rowCount ?? 0) === 0) {
            return res.status(409).json({
                message: 'Too late to cancel — the bar has it. Speak to your server.',
                code: 'ORDER_NOT_PENDING',
            });
        }

        const loaded = await loadOrder(db, code.storeId, req.params.id);
        const venue = await getVenue(code.storeId);
        return res.status(200).json({ order: presentOrder(loaded!.row, loaded!.items, venue) });
    } catch (error) {
        console.error('[qr-menu] Error cancelling order:', error);
        return res.status(500).json({ message: 'Could not cancel that order.' });
    }
};

/**
 * POST /order/:token/orders/:id/claim — "that was me".
 *
 * The step the venue actually wants, asked at the moment it is worth
 * answering: after the order has gone, when the customer is waiting anyway and
 * has something to gain by saying who they are. It is OPTIONAL — nothing on
 * the phone depends on it, and an order that is never claimed is served just
 * the same.
 *
 * Claiming does three things, in one transaction so they cannot disagree:
 * it creates (or recognises) the member, puts them on the order so the till
 * and the bill know who is at the table, and pays out the order's points.
 */
export const claimOrder = async (req: express.Request, res: express.Response) => {
    const ctx = await context(req, res);
    if (!ctx) return;
    const { code, venue, settings } = ctx;

    try {
        const existing = await loadOrder(db, code.storeId, req.params.id);
        if (!existing) return res.status(404).json({ message: 'That order is no longer here.' });
        if (!verifyOrderToken(existing.row.id, req.get('X-Order-Token') || req.body?.orderToken)) {
            return res.status(403).json({ message: 'That is not your order.', code: 'ORDER_NOT_YOURS' });
        }
        if (existing.row.customer_id) {
            return res.status(409).json({
                message: 'This order already has someone on it.',
                code: 'ORDER_CLAIMED',
            });
        }

        const client = await (db as any)._pool.connect();
        try {
            await client.query('BEGIN');
            const joined = await joinMember(code.storeId, {
                name: req.body?.name,
                phone: req.body?.phone,
                birthMonth: req.body?.birthMonth ?? null,
                birthDay: req.body?.birthDay ?? null,
                optIn: typeof req.body?.optIn === 'boolean' ? req.body.optIn : undefined,
            }, client, { existingToken: req.get('X-Member-Token') || '' });

            await client.query(
                `UPDATE customer_orders
                    SET customer_id = $3, customer_name = $4, customer_phone = $5, updated_at = NOW()
                  WHERE id = $1 AND store_id = $2 AND customer_id IS NULL`,
                [existing.row.id, code.storeId, joined.member.id, joined.member.name, joined.member.phone],
            );

            // A bill the order has already been put on belongs to them too,
            // otherwise the till settles Table 4 against nobody and the points
            // for the rest of the evening go nowhere.
            if (existing.row.tab_id) {
                await client.query(
                    `UPDATE open_tabs SET customer_id = COALESCE(customer_id, $3), updated_at = NOW()
                      WHERE id = $1 AND store_id = $2`,
                    [existing.row.tab_id, code.storeId, joined.member.id],
                );
            }

            // The points for what they have just ordered. Only once the venue
            // has taken it — a pending order earns when it is accepted, by the
            // same ledger call, and the unique index makes that a no-op here.
            if (existing.row.status === 'accepted' || existing.row.status === 'fulfilled') {
                await awardPointsForCustomerOrder({
                    storeId: code.storeId,
                    customerId: joined.member.id,
                    orderId: existing.row.id,
                    total: orderEarnable(existing.row, existing.items),
                }, client).catch(() => { });
            }

            const welcome = joined.isNew
                ? await issueJoinReward(code.storeId, joined.member.id, settings, client).catch(() => null)
                : null;

            await client.query('COMMIT');

            const loaded = await loadOrder(db, code.storeId, existing.row.id);
            return res.status(200).json({
                memberToken: joined.token,
                ...await memberView(joined.member, code.storeId, settings),
                welcomeReward: welcome,
                order: presentOrder(loaded!.row, loaded!.items, venue),
            });
        } catch (error) {
            await client.query('ROLLBACK').catch(() => { });
            throw error;
        } finally {
            client.release();
        }
    } catch (error: any) {
        if (error?.statusCode === 400) return res.status(400).json({ message: error.message });
        console.error('[qr-menu] Error claiming order:', error);
        return res.status(500).json({ message: 'Could not save your details. Try again in a moment.' });
    }
};

/* ------------------------------ rooms, booked from a phone ----------------- */

/**
 * POST /order/:token/bookings — a guest books a room from the code they scanned.
 *
 * The booking goes in as `reserved`, exactly like one made at the desk, and
 * that is the whole point: it is the exclusion constraint on `room_bookings`
 * that stops the same night being sold twice, and a "request" holding nothing
 * would let two guests both be told the room is theirs. The desk's job is to
 * CONFIRM it (or cancel, which frees the room), not to create it.
 *
 * `source = 'qr'` and `confirmed_at IS NULL` are what put it in the desk's
 * "new bookings" list. The guest's details land on their CRM record, because
 * they joined as a member first — there is no second contact book here.
 */
export const bookRoomFromCode = async (req: express.Request, res: express.Response) => {
    const ctx = await context(req, res);
    if (!ctx) return;
    const { code, venue } = ctx;

    if (code.kind !== 'rooms') {
        return res.status(400).json({
            message: 'This code is for the menu, not for rooms.',
            code: 'QR_CODE_NOT_ROOMS',
        });
    }

    const member = await currentMember(req, code.storeId);
    if (!member) {
        return res.status(401).json({
            message: 'Sign up with your name and number to book.',
            code: 'MEMBER_REQUIRED',
        });
    }

    const roomId = cleanLabel(req.body?.roomId, 60);
    const checkIn = parseDateOnly(req.body?.checkIn);
    const checkOut = parseDateOnly(req.body?.checkOut);
    const note = cleanLabel(req.body?.note, 280) || null;

    if (!roomId) return res.status(400).json({ message: 'Pick a room.' });
    if (!checkIn || !checkOut) return res.status(400).json({ message: 'Give an arrival and a departure date.' });
    if (nightsBetween(checkIn, checkOut) < 1) {
        return res.status(400).json({ message: 'The departure date must be after the arrival date.' });
    }
    if (nightsBetween(checkIn, checkOut) > 365) {
        return res.status(400).json({ message: 'A single booking can run for up to a year.' });
    }
    if (checkIn < todayISO()) {
        return res.status(400).json({ message: 'Arrival cannot be in the past.' });
    }

    // One unconfirmed booking at a time. A guest tapping twice on a slow
    // connection should not hold two rooms the desk then has to unpick.
    const waiting = await db.query(
        `SELECT COUNT(*)::int AS n FROM room_bookings
          WHERE store_id = $1 AND customer_id = $2
            AND source = 'qr' AND confirmed_at IS NULL
            AND status IN ('reserved','checked_in')`,
        [code.storeId, member.id],
    );
    if ((waiting.rows[0]?.n || 0) >= 2) {
        return res.status(429).json({
            message: 'You already have a booking waiting to be confirmed. Call us to add another.',
            code: 'BOOKING_PENDING',
        });
    }

    const client = await (db as any)._pool.connect();
    try {
        await client.query('BEGIN');
        // Lock the ROOM: it is the thing being contended for, and locking it
        // serialises every booking attempt on that room — desk and phone alike.
        const roomRes = await client.query(
            'SELECT * FROM rooms WHERE id = $1 AND store_id = $2 FOR UPDATE',
            [roomId, code.storeId],
        );
        if (roomRes.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'That room is no longer listed.' });
        }
        const room = roomRes.rows[0];
        if (room.status !== 'active') {
            await client.query('ROLLBACK');
            return res.status(409).json({ message: `${room.name} is not available.`, code: 'ROOM_OUT_OF_SERVICE' });
        }

        const clash = await client.query(
            `SELECT 1 FROM room_bookings
              WHERE store_id = $1 AND room_id = $2
                AND status IN ('reserved','checked_in')
                AND check_in < $4::date AND check_out > $3::date
              LIMIT 1`,
            [code.storeId, roomId, checkIn, checkOut],
        );
        if ((clash.rowCount ?? 0) > 0) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                message: `${room.name} has just been taken for those nights. Pick another room or other dates.`,
                code: 'ROOM_TAKEN',
            });
        }

        const id = generateId('bkg');
        const created = await client.query(
            `INSERT INTO room_bookings
                (id, store_id, room_id, product_id, room_name, guest_name, guest_phone, customer_id,
                 check_in, check_out, rate, status, note, source, created_by_name, member_session)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'reserved',$12,'qr',$13,$14)
             RETURNING *`,
            [
                id, code.storeId, roomId, room.product_id, room.name,
                member.name, member.phone, member.id,
                checkIn, checkOut, Number(room.rate), note, member.name, member.session,
            ],
        );
        await client.query('COMMIT');

        const row = created.rows[0];
        const nights = nightsBetween(checkIn, checkOut);
        return res.status(201).json({
            booking: {
                id: row.id,
                roomName: row.room_name,
                checkIn,
                checkOut,
                nights,
                rate: Number(row.rate),
                estimatedTotal: Number(row.rate) * nights,
                currency: venue.currency,
                status: 'awaiting_confirmation',
                note: row.note ?? null,
            },
        });
    } catch (e: any) {
        await client.query('ROLLBACK').catch(() => { /* already rolled back */ });
        // 23P01 is the exclusion constraint firing — the net under the row lock.
        if (e?.code === '23P01') {
            return res.status(409).json({
                message: 'That room has just been taken for those nights. Pick another.',
                code: 'ROOM_TAKEN',
            });
        }
        console.error('[qr-menu] Error booking a room:', e?.message);
        return res.status(500).json({ message: 'Could not make the booking. Try again in a moment.' });
    } finally {
        client.release();
    }
};

/**
 * GET /order/:token/bookings — the stays this phone has asked for.
 *
 * Only this member's own, and only the fields a guest needs: which room, which
 * nights, what it comes to, and whether the lodge has confirmed it.
 */
export const listOwnBookings = async (req: express.Request, res: express.Response) => {
    try {
        const code = await resolveCode(req.params.token);
        if (!code) return gone(res);

        const member = await currentMember(req, code.storeId);
        if (!member) return res.status(401).json({ message: 'Sign up again to see your bookings.', code: 'MEMBER_UNKNOWN' });

        const venue = await getVenue(code.storeId);
        const res2 = await db.query(
            `SELECT * FROM room_bookings
              WHERE store_id = $1 AND customer_id = $2 AND ($3::text IS NULL OR member_session = $3)
              ORDER BY check_in DESC LIMIT 10`,
            [code.storeId, member.id, member.session],
        );
        return res.status(200).json({
            bookings: res2.rows.map((row: any) => {
                const checkIn = String(row.check_in).slice(0, 10);
                const checkOut = String(row.check_out).slice(0, 10);
                const nights = nightsBetween(checkIn, checkOut);
                return {
                    id: row.id,
                    roomName: row.room_name,
                    checkIn,
                    checkOut,
                    nights,
                    rate: Number(row.rate),
                    estimatedTotal: Number(row.rate) * nights,
                    currency: venue.currency,
                    // One word the guest understands, rather than the five the
                    // desk uses. A cancelled booking says so; everything else
                    // is either waiting on the lodge or settled.
                    status: row.status === 'cancelled' ? 'cancelled'
                        : row.status === 'checked_out' ? 'finished'
                        : row.confirmed_at ? 'confirmed' : 'awaiting_confirmation',
                    note: row.note ?? null,
                };
            }),
        });
    } catch (error) {
        console.error('[qr-menu] Error loading bookings:', error);
        return res.status(500).json({ message: 'Could not load your bookings.' });
    }
};

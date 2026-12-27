/**
 * The venue's side of QR ordering: the printed codes, the offers, and the queue
 * of orders coming off the tables.
 *
 * Signed-in and store-scoped. The customer's side lives in
 * `qr-menu.controller.ts`; the rules both sides must agree on — who a member
 * is, what offer they earned, what an order is worth — live in
 * `services/qr-ordering.service.ts` and are imported by both.
 *
 * Accepting an order does NOT sell anything. It puts the lines on the table's
 * bill (`open_tabs`), exactly where a waiter's own keying would have put them,
 * and the ordinary POST /sales that settles the bill is what moves stock, takes
 * the money, posts the journal and awards the points. A second money path here
 * would have had to rebuild all of that and would have drifted from it inside a
 * month.
 */
import express from 'express';
import db from '../db_client';
import { appUrl, generateId, toCamelCase } from '../utils/helpers';
import { auditService } from '../services/audit.service';
import { pointsBalances } from '../services/loyalty.service';
import { smsService } from '../services/sms.service';
import { resolveOutboundSms } from '../services/sms-branding';
import { getStoreBranding, logSms } from '../services/sms-outreach.service';
import { ensureModule } from '../middleware/entitlements.middleware';
import { MODULES } from '../services/entitlements.service';
import {
    issueJoinReward, issueReward, listRewards, lookupReward, redeemReward,
} from '../services/member-rewards.service';
import {
    cleanLabel, guestByCode, proveGuest, getSettings, getVenue, loadOrder, newCodeToken, orderEarnable, presentOrder,
    DEFAULT_SETTINGS,
} from '../services/qr-ordering.service';
import {
    awardPointsForCustomerOrder, settlePointsForFulfilledOrder, voidPointsForSale,
} from '../services/loyalty.service';

const storeOf = (req: express.Request): string | undefined =>
    (req as any).tenant?.storeId || req.user?.currentStoreId;

const noStore = (res: express.Response) =>
    res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });

const num = (v: unknown, fallback = 0): number => {
    const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
    return Number.isFinite(n) ? n : fallback;
};

/** The link a code's QR encodes. One definition, so every client prints the same URL. */
export const publicOrderUrl = (token: string): string => `${appUrl()}/order/${token}`;

const presentCode = (row: any) => ({
    id: row.id,
    label: row.label,
    token: row.token,
    // What this code opens: the menu, or the rooms. A code printed before
    // rooms existed has no value stored and reads as a table.
    kind: row.kind === 'rooms' ? 'rooms' : 'table',
    active: row.active === true,
    url: publicOrderUrl(row.token),
    scanCount: Number(row.scan_count) || 0,
    lastScannedAt: row.last_scanned_at ? new Date(row.last_scanned_at).toISOString() : null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
});

// --- Codes -------------------------------------------------------------------

/**
 * GET /qr-ordering/codes — this venue's codes, retired ones included.
 *
 * `?kind=table|rooms` narrows it to one kind, and each screen asks for its own:
 * table codes belong to the Menu app and rooms codes to the Rooms app. Mixing
 * them in one list is how an owner prints the wrong poster — the codes look
 * identical, and only the page behind them differs. Without the parameter it
 * still answers with everything, for anything that wants the whole picture.
 */
export const listCodes = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);
    const only = req.query.kind === 'rooms' ? 'rooms' : req.query.kind === 'table' ? 'table' : null;
    try {
        const rows = await db.query(
            `SELECT * FROM qr_order_codes
              WHERE store_id = $1
                -- A code printed before rooms existed has no kind and is a table.
                AND ($2::text IS NULL OR COALESCE(kind, 'table') = $2)
              ORDER BY active DESC, created_at`,
            [storeId, only],
        );
        return res.status(200).json({
            codes: rows.rows.map(presentCode),
            settings: await getSettings(storeId),
        });
    } catch (error) {
        console.error('[qr-ordering] Error listing codes:', error);
        return res.status(500).json({ message: 'Could not load your table codes.' });
    }
};

/**
 * POST /qr-ordering/codes — print a code for a table.
 *
 * Takes one `label` or a list of them, because a venue setting this up has
 * twelve tables and no interest in doing the same thing twelve times. A label
 * already in use is skipped rather than failing the whole batch: the owner
 * ends up with the codes they were missing instead of an error and nothing.
 */
export const createCodes = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);

    // A batch is all of one kind: a lodge adds "Reception" and a restaurant
    // adds ten tables, and nobody adds a mixture in one go.
    const kind: 'table' | 'rooms' = req.body?.kind === 'rooms' ? 'rooms' : 'table';
    const raw: unknown[] = Array.isArray(req.body?.labels)
        ? req.body.labels
        : [req.body?.label];
    const labels = raw
        .map(l => cleanLabel(l))
        .filter(Boolean)
        .slice(0, 100);
    if (labels.length === 0) {
        return res.status(400).json({
            message: kind === 'rooms'
                ? 'Name the code — "Reception", "Front door", "Our website".'
                : 'Name the table — "Table 4", "Bar", "Patio 2".',
        });
    }

    try {
        const created: any[] = [];
        const skipped: string[] = [];
        for (const label of labels) {
            try {
                const row = await db.query(
                    `INSERT INTO qr_order_codes (id, store_id, label, token, kind, created_by)
                     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
                    [generateId('qrc'), storeId, label, newCodeToken(), kind, req.user?.id || null],
                );
                created.push(presentCode(row.rows[0]));
            } catch (error: any) {
                // The partial unique index on a live label.
                if (error?.code === '23505' || error?.code === '23P01') skipped.push(label);
                else throw error;
            }
        }

        if (created.length > 0) {
            auditService.log(req.user!, 'Table Codes Created', created.map(c => c.label).join(', '))
                .catch(() => { /* audit is best-effort */ });
        }
        return res.status(created.length ? 201 : 409).json({
            codes: created,
            skipped,
            ...(skipped.length && !created.length
                ? { message: `You already have a code for ${skipped.join(', ')}.` }
                : {}),
        });
    } catch (error) {
        console.error('[qr-ordering] Error creating codes:', error);
        return res.status(500).json({ message: 'Could not create that code.' });
    }
};

/**
 * PATCH /qr-ordering/codes/:id — rename, or retire and bring back.
 *
 * Retiring keeps the row: orders already placed against that table still point
 * at something, and a re-print of the same poster is a tap rather than a new
 * sticker. The token never changes, so a code taped to a table keeps working
 * after a rename.
 */
export const updateCode = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);

    const label = req.body?.label === undefined ? undefined : cleanLabel(req.body.label);
    const active = req.body?.active === undefined ? undefined : req.body.active === true;
    if (label === undefined && active === undefined) {
        return res.status(400).json({ message: 'Nothing to change.' });
    }
    if (label !== undefined && !label) {
        return res.status(400).json({ message: 'A table code needs a name.' });
    }

    try {
        const row = await db.query(
            `UPDATE qr_order_codes
                SET label = COALESCE($3, label), active = COALESCE($4, active), updated_at = NOW()
              WHERE id = $1 AND store_id = $2 RETURNING *`,
            [req.params.id, storeId, label ?? null, active === undefined ? null : active],
        );
        if (row.rowCount === 0) return res.status(404).json({ message: 'That code no longer exists.' });
        return res.status(200).json({ code: presentCode(row.rows[0]) });
    } catch (error: any) {
        if (error?.code === '23505' || error?.code === '23P01') {
            return res.status(409).json({ message: 'Another live code already has that name.' });
        }
        console.error('[qr-ordering] Error updating code:', error);
        return res.status(500).json({ message: 'Could not update that code.' });
    }
};

// --- Settings ----------------------------------------------------------------

/** GET /qr-ordering/settings */
export const getQrSettings = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);
    try {
        return res.status(200).json({ settings: await getSettings(storeId) });
    } catch (error) {
        console.error('[qr-ordering] Error loading settings:', error);
        return res.status(500).json({ message: 'Could not load those settings.' });
    }
};

/**
 * PUT /qr-ordering/settings — the switch, and the birthday reward.
 *
 * Only the fields actually sent are written, so a client that knows about one
 * of them cannot blank the rest. The percentage is capped at 50: a birthday
 * gift is a gift, and a stray extra zero should not hand a table the night for
 * nothing.
 */
export const saveQrSettings = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);

    const body = req.body || {};
    const current = await getSettings(storeId).catch(() => ({ ...DEFAULT_SETTINGS }));
    const next = {
        enabled: body.enabled === undefined ? current.enabled : body.enabled === true,
        welcomeMessage: body.welcomeMessage === undefined
            ? current.welcomeMessage
            : (cleanLabel(body.welcomeMessage, 240) || null),
        showPoints: body.showPoints === undefined ? current.showPoints : body.showPoints === true,
        birthdayDiscountPercent: body.birthdayDiscountPercent === undefined
            ? current.birthdayDiscountPercent
            : Math.min(Math.max(num(body.birthdayDiscountPercent, 0), 0), 50),
        birthdayWindowDays: body.birthdayWindowDays === undefined
            ? current.birthdayWindowDays
            : Math.min(Math.max(Math.trunc(num(body.birthdayWindowDays, 0)), 0), 60),
        // Rooms scanning has its own switch: a lodge with no restaurant must
        // not have to find a setting called "take orders from the table".
        roomsEnabled: body.roomsEnabled === undefined ? current.roomsEnabled : body.roomsEnabled === true,
        // The greeting a ROOMS scan gets, separate from the menu's.
        roomsWelcomeMessage: body.roomsWelcomeMessage === undefined
            ? current.roomsWelcomeMessage
            : (cleanLabel(body.roomsWelcomeMessage, 240) || null),
        // The welcome reward. Capped at 50% here as well as in the CHECK: a
        // typed 500 should read as "no" rather than as a free dinner.
        joinOfferEnabled: body.joinOfferEnabled === undefined
            ? current.joinOfferEnabled
            : body.joinOfferEnabled === true,
        joinOfferPercent: body.joinOfferPercent === undefined
            ? current.joinOfferPercent
            : Math.min(Math.max(num(body.joinOfferPercent, 0), 0), 50),
        joinOfferMessage: body.joinOfferMessage === undefined
            ? current.joinOfferMessage
            : (cleanLabel(body.joinOfferMessage, 240) || null),
        joinOfferValidDays: body.joinOfferValidDays === undefined
            ? current.joinOfferValidDays
            : Math.min(Math.max(Math.trunc(num(body.joinOfferValidDays, 90)) || 90, 1), 730),
        // Where the customer's menu comes from. Anything but the two known
        // words reads as the deliberate menu: a typo must not silently publish
        // a venue's whole stock list.
        menuSource: body.menuSource === undefined
            ? current.menuSource
            : (body.menuSource === 'stock' ? 'stock' : 'menu'),
    };

    try {
        await db.query(
            `INSERT INTO qr_order_settings
                (store_id, enabled, welcome_message, show_points, birthday_discount_percent,
                 birthday_window_days, rooms_enabled, rooms_welcome_message, join_offer_enabled,
                 join_offer_percent, join_offer_message, join_offer_valid_days, menu_source,
                 updated_at, updated_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,NOW(),$14)
             ON CONFLICT (store_id) DO UPDATE SET
                enabled = EXCLUDED.enabled,
                welcome_message = EXCLUDED.welcome_message,
                show_points = EXCLUDED.show_points,
                birthday_discount_percent = EXCLUDED.birthday_discount_percent,
                birthday_window_days = EXCLUDED.birthday_window_days,
                rooms_enabled = EXCLUDED.rooms_enabled,
                rooms_welcome_message = EXCLUDED.rooms_welcome_message,
                join_offer_enabled = EXCLUDED.join_offer_enabled,
                join_offer_percent = EXCLUDED.join_offer_percent,
                join_offer_message = EXCLUDED.join_offer_message,
                join_offer_valid_days = EXCLUDED.join_offer_valid_days,
                menu_source = EXCLUDED.menu_source,
                updated_at = NOW(),
                updated_by = EXCLUDED.updated_by`,
            [
                storeId, next.enabled, next.welcomeMessage, next.showPoints,
                next.birthdayDiscountPercent, next.birthdayWindowDays,
                next.roomsEnabled, next.roomsWelcomeMessage, next.joinOfferEnabled,
                next.joinOfferPercent, next.joinOfferMessage, next.joinOfferValidDays,
                next.menuSource,
                req.user?.id || null,
            ],
        );
        auditService.log(
            req.user!,
            'QR Ordering Settings Saved',
            `${next.enabled ? 'On' : 'Off'}, birthday ${next.birthdayDiscountPercent}% within ${next.birthdayWindowDays} day(s)`,
        ).catch(() => { });
        return res.status(200).json({ settings: next });
    } catch (error) {
        console.error('[qr-ordering] Error saving settings:', error);
        return res.status(500).json({ message: 'Could not save those settings.' });
    }
};

// --- The order queue ---------------------------------------------------------

/**
 * GET /qr-ordering/orders?status=live|pending|accepted|all
 *
 * 'live' is pending plus accepted: an order a colleague has already taken still
 * belongs on the screen — greyed, with who took it — rather than vanishing and
 * leaving two waiters wondering.
 */
export const listOrders = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);

    const wanted = String(req.query.status || 'live');
    const filter = wanted === 'all'
        ? null
        : (wanted === 'live' ? ['pending', 'accepted'] : [wanted]);

    try {
        const head = filter
            ? await db.query(
                `SELECT * FROM customer_orders
                  WHERE store_id = $1 AND status = ANY($2::text[])
                  ORDER BY placed_at`,
                [storeId, filter],
            )
            : await db.query(
                'SELECT * FROM customer_orders WHERE store_id = $1 ORDER BY placed_at DESC LIMIT 200',
                [storeId],
            );

        const ids = head.rows.map((o: any) => o.id);
        const items = ids.length
            ? await db.query(
                'SELECT * FROM customer_order_items WHERE store_id = $1 AND order_id = ANY($2::text[]) ORDER BY created_at, id',
                [storeId, ids],
            )
            : { rows: [] as any[] };
        const byOrder = new Map<string, any[]>();
        for (const item of items.rows) {
            const list = byOrder.get(item.order_id) || [];
            list.push(item);
            byOrder.set(item.order_id, list);
        }

        const venue = await getVenue(storeId);
        return res.status(200).json(
            head.rows.map((o: any) => presentOrder(o, byOrder.get(o.id) || [], venue, { forStaff: true })),
        );
    } catch (error) {
        console.error('[qr-ordering] Error listing orders:', error);
        return res.status(500).json({ message: 'Could not load the table orders.' });
    }
};

/**
 * POST /qr-ordering/orders/:id/accept — "we have it."
 *
 * Two shapes, because the tills are not the same machine:
 *
 *   `intoTab` true (the default, and what a restaurant wants) — the lines go
 *   onto the table's open bill, merging with one that is already live, so a
 *   second round from the same phone lands on the same bill rather than
 *   splitting the table in half.
 *
 *   `intoTab` false — the order is simply taken, and the till puts the lines
 *   straight into the cart to ring up now. This is the phone's path, where
 *   there is no bills screen, and the ordinary sale then marks it sold through
 *   `fulfillOrder` below.
 *
 * Either way the status moves pending → accepted with a conditional UPDATE, so
 * two waiters who both tap Accept cannot both serve the table: the second is
 * told who got there first.
 */
export const acceptOrder = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);

    const intoTab = req.body?.intoTab !== false;
    const client = await (db as any)._pool.connect();
    try {
        await client.query('BEGIN');

        const claimed = await client.query(
            `UPDATE customer_orders
                SET status = 'accepted', accepted_at = NOW(), accepted_by = $3, updated_at = NOW()
              WHERE id = $1 AND store_id = $2 AND status = 'pending'
              RETURNING *`,
            [req.params.id, storeId, req.user?.id || null],
        );
        if (claimed.rowCount === 0) {
            await client.query('ROLLBACK');
            const cur = await db.query('SELECT status FROM customer_orders WHERE id = $1 AND store_id = $2', [req.params.id, storeId]);
            if (cur.rowCount === 0) return res.status(404).json({ message: 'That order is no longer here.' });
            return res.status(409).json({
                message: cur.rows[0].status === 'accepted'
                    ? 'Another till has already taken this order.'
                    : 'That order has already been dealt with.',
                code: 'ORDER_NOT_PENDING',
                status: cur.rows[0].status,
            });
        }
        const order = claimed.rows[0];

        const lines = await client.query(
            'SELECT * FROM customer_order_items WHERE order_id = $1 AND store_id = $2 ORDER BY created_at, id',
            [order.id, storeId],
        );

        let tabId: string | null = null;
        if (intoTab) {
            // Locked while we decide, so two orders for Table 4 arriving at
            // once cannot each create their own "Table 4".
            const live = await client.query(
                `SELECT id, status, customer_id FROM open_tabs
                  WHERE store_id = $1 AND LOWER(TRIM(label)) = LOWER(TRIM($2)) AND status IN ('open','settling')
                  LIMIT 1 FOR UPDATE`,
                [storeId, order.table_label],
            );

            if (live.rowCount > 0 && live.rows[0].status === 'settling') {
                await client.query('ROLLBACK');
                return res.status(409).json({
                    message: `${order.table_label} is being paid for right now. Take the order once that is done.`,
                    code: 'TAB_SETTLING',
                });
            }

            if (live.rowCount > 0) {
                tabId = live.rows[0].id;
                await client.query(
                    `UPDATE open_tabs
                        SET customer_id = COALESCE(customer_id, $3),
                            offer_label = COALESCE(offer_label, $4),
                            offer_discount_percent = COALESCE(offer_discount_percent, $5),
                            updated_at = NOW()
                      WHERE id = $1 AND store_id = $2`,
                    [tabId, storeId, order.customer_id, order.offer_label, order.offer_discount_percent],
                );
            } else {
                tabId = generateId('tab');
                await client.query(
                    `INSERT INTO open_tabs
                        (id, store_id, label, status, customer_id, note, opened_by, opened_by_name,
                         offer_label, offer_discount_percent)
                     VALUES ($1,$2,$3,'open',$4,$5,$6,$7,$8,$9)`,
                    [
                        tabId, storeId, order.table_label, order.customer_id,
                        order.note || `Ordered from the table by ${order.customer_name || 'a member'}`,
                        req.user?.id || null, req.user?.name || null,
                        order.offer_label, order.offer_discount_percent,
                    ],
                );
            }

            // Prices come off the ORDER, not the catalog: they were frozen when
            // the customer tapped send, and that is the figure they agreed to.
            for (const line of lines.rows) {
                await client.query(
                    `INSERT INTO open_tab_items
                        (id, tab_id, store_id, product_id, name, sku, price, cost_price, quantity,
                         unit_of_measure, tax_class, track_stock, added_by)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
                    [
                        generateId('tbi'), tabId, storeId, line.product_id, line.name, line.sku,
                        line.price, line.cost_price, line.quantity, line.unit_of_measure,
                        line.tax_class, line.track_stock !== false, req.user?.id || null,
                    ],
                );
            }
            await client.query('UPDATE open_tabs SET updated_at = NOW() WHERE id = $1 AND store_id = $2', [tabId, storeId]);
            await client.query(
                'UPDATE customer_orders SET tab_id = $3, updated_at = NOW() WHERE id = $1 AND store_id = $2',
                [order.id, storeId, tabId],
            );
        }

        /**
         * The points for this order, now that the venue has taken it.
         *
         * Inside the same transaction as the acceptance, so there is no state
         * where a customer has been served and the ledger disagrees. Best
         * effort all the same: a loyalty problem must not cost the floor the
         * order, so it is logged and the acceptance stands.
         */
        try {
            await awardPointsForCustomerOrder({
                storeId,
                customerId: order.customer_id,
                orderId: order.id,
                total: orderEarnable(order, lines.rows),
            }, client);
        } catch (err) {
            console.error('[qr-ordering] Could not award points for order', order.id, err);
        }

        await client.query('COMMIT');

        const loaded = await loadOrder(db, storeId, order.id);
        const venue = await getVenue(storeId);
        auditService.log(
            req.user!,
            'Table Order Accepted',
            `${order.table_label} — ${lines.rowCount} line(s) from ${order.customer_name || 'a member'}`,
        ).catch(() => { });

        return res.status(200).json({
            order: presentOrder(loaded!.row, loaded!.items, venue, { forStaff: true }),
            tabId,
        });
    } catch (error) {
        await client.query('ROLLBACK').catch(() => { });
        console.error('[qr-ordering] Error accepting order:', error);
        return res.status(500).json({ message: 'Could not take that order.' });
    } finally {
        client.release();
    }
};

/**
 * POST /qr-ordering/orders/:id/reject — turn it down, with a reason.
 *
 * The reason is required and shown on the customer's phone: "kitchen closed" or
 * "we are out of that" is an answer, and silence is what makes a table get up
 * and leave.
 */
export const rejectOrder = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);

    const reason = cleanLabel(req.body?.reason, 300);
    if (!reason) return res.status(400).json({ message: 'Tell the customer why — they can see it.' });

    try {
        const updated = await db.query(
            `UPDATE customer_orders
                SET status = 'rejected', decided_reason = $3, closed_at = NOW(),
                    accepted_by = COALESCE(accepted_by, $4), updated_at = NOW()
              WHERE id = $1 AND store_id = $2 AND status IN ('pending','accepted')
              RETURNING *`,
            [req.params.id, storeId, reason, req.user?.id || null],
        );
        if (updated.rowCount === 0) {
            return res.status(409).json({ message: 'That order has already been dealt with.', code: 'ORDER_NOT_LIVE' });
        }
        // An order turned down after it was accepted has already earned its
        // points. Nothing was served, so they go back.
        await voidPointsForSale({ storeId, saleId: req.params.id }).catch(() => { });

        const loaded = await loadOrder(db, storeId, req.params.id);
        const venue = await getVenue(storeId);
        auditService.log(req.user!, 'Table Order Rejected', `${updated.rows[0].table_label}: ${reason}`).catch(() => { });
        return res.status(200).json({ order: presentOrder(loaded!.row, loaded!.items, venue, { forStaff: true }) });
    } catch (error) {
        console.error('[qr-ordering] Error rejecting order:', error);
        return res.status(500).json({ message: 'Could not turn that order down.' });
    }
};

/**
 * POST /qr-ordering/orders/:id/release — hand an accepted order back.
 *
 * For the till that took an order and then could not finish it: a flat
 * battery, the wrong table, a cashier who walked away. Without it the order is
 * stranded in 'accepted' where the customer is told it is coming and nobody is
 * making it. Only for orders NOT on a bill — once the lines are on Table 4 the
 * bill is the thing to deal with.
 */
export const releaseOrder = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);
    try {
        const updated = await db.query(
            `UPDATE customer_orders
                SET status = 'pending', accepted_at = NULL, accepted_by = NULL, updated_at = NOW()
              WHERE id = $1 AND store_id = $2 AND status = 'accepted' AND tab_id IS NULL
              RETURNING *`,
            [req.params.id, storeId],
        );
        if (updated.rowCount === 0) {
            return res.status(409).json({
                message: 'That order is on a bill — settle or write off the bill instead.',
                code: 'ORDER_ON_TAB',
            });
        }
        const loaded = await loadOrder(db, storeId, req.params.id);
        const venue = await getVenue(storeId);
        return res.status(200).json({ order: presentOrder(loaded!.row, loaded!.items, venue, { forStaff: true }) });
    } catch (error) {
        console.error('[qr-ordering] Error releasing order:', error);
        return res.status(500).json({ message: 'Could not hand that order back.' });
    }
};

/**
 * POST /qr-ordering/orders/:id/fulfill — sold, against this sale.
 *
 * The no-bill path's other half: a till that rang the order up straight away
 * says which sale paid for it. `saleId` must name a sale in THIS store —
 * taking the client's word for it would let an order be marked sold against
 * nothing, which is money taken with no record of what took it.
 *
 * Orders that went onto a bill do not come through here: closing the bill
 * stamps them, inside the same transaction, so "the bill is paid" and "the
 * order is sold" are one fact.
 */
export const fulfillOrder = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);

    const saleId = String(req.body?.saleId || '').trim();
    if (!saleId) return res.status(400).json({ message: 'Which sale settled this order?' });

    try {
        const sale = await db.query(
            'SELECT transaction_id FROM sales WHERE transaction_id = $1 AND store_id = $2',
            [saleId, storeId],
        );
        if (sale.rowCount === 0) {
            return res.status(400).json({ message: 'That sale does not exist in this shop.', code: 'SALE_NOT_FOUND' });
        }

        const updated = await db.query(
            `UPDATE customer_orders
                SET status = 'fulfilled', sale_id = $3, closed_at = NOW(), updated_at = NOW()
              WHERE id = $1 AND store_id = $2 AND status IN ('pending','accepted')
              RETURNING *`,
            [req.params.id, storeId, saleId],
        );
        if (updated.rowCount === 0) {
            const cur = await db.query('SELECT status, sale_id FROM customer_orders WHERE id = $1 AND store_id = $2', [req.params.id, storeId]);
            if (cur.rowCount === 0) return res.status(404).json({ message: 'That order is no longer here.' });
            // Already sold against this same sale: a till retrying a call that
            // actually worked. Treat it as done rather than alarming the
            // cashier mid-service.
            if (cur.rows[0].status === 'fulfilled' && cur.rows[0].sale_id === saleId) {
                const loaded = await loadOrder(db, storeId, req.params.id);
                const venue = await getVenue(storeId);
                return res.status(200).json({ order: presentOrder(loaded!.row, loaded!.items, venue, { forStaff: true }) });
            }
            return res.status(409).json({ message: 'That order has already been dealt with.', code: 'ORDER_NOT_LIVE' });
        }

        // The bill is rung up. If the sale awarded this customer points of its
        // own, the order's provisional points come back off: one spend, one
        // award. If it did not, what the order earned is all they get.
        await settlePointsForFulfilledOrder({ storeId, orderId: req.params.id, saleId }).catch(() => { });

        const loaded = await loadOrder(db, storeId, req.params.id);
        const venue = await getVenue(storeId);
        return res.status(200).json({ order: presentOrder(loaded!.row, loaded!.items, venue, { forStaff: true }) });
    } catch (error) {
        console.error('[qr-ordering] Error fulfilling order:', error);
        return res.status(500).json({ message: 'Could not mark that order sold.' });
    }
};

// --- Promotions --------------------------------------------------------------

const presentPromotion = (row: any) => ({
    id: row.id,
    title: row.title,
    body: row.body ?? null,
    discountPercent: row.discount_percent === null || row.discount_percent === undefined ? null : num(row.discount_percent),
    active: row.active === true,
    startsAt: row.starts_at ? new Date(row.starts_at).toISOString() : null,
    endsAt: row.ends_at ? new Date(row.ends_at).toISOString() : null,
    notifiedAt: row.notified_at ? new Date(row.notified_at).toISOString() : null,
    notifiedCount: Number(row.notified_count) || 0,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
});

/** GET /qr-ordering/promotions — plus how many members could be texted about one. */
export const listPromotions = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);
    try {
        const rows = await db.query(
            'SELECT * FROM store_promotions WHERE store_id = $1 ORDER BY created_at DESC LIMIT 100',
            [storeId],
        );
        const reach = await db.query(
            `SELECT COUNT(*)::int AS n FROM customers
              WHERE store_id = $1 AND marketing_opt_in
                AND COALESCE(phone, '') <> ''`,
            [storeId],
        );
        const members = await db.query(
            `SELECT COUNT(*)::int AS n FROM customers WHERE store_id = $1 AND member_since IS NOT NULL`,
            [storeId],
        );
        return res.status(200).json({
            promotions: rows.rows.map(presentPromotion),
            optedInMembers: reach.rows[0]?.n || 0,
            memberCount: members.rows[0]?.n || 0,
        });
    } catch (error) {
        console.error('[qr-ordering] Error listing promotions:', error);
        return res.status(500).json({ message: 'Could not load your offers.' });
    }
};

/** POST /qr-ordering/promotions — a new offer, shown on every member's menu. */
export const createPromotion = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);

    const title = cleanLabel(req.body?.title, 80);
    if (!title) return res.status(400).json({ message: 'Give the offer a name — "Two-for-one on draught".' });

    const pct = req.body?.discountPercent == null || req.body.discountPercent === ''
        ? null
        : Math.min(Math.max(num(req.body.discountPercent, 0), 0), 100);

    try {
        const row = await db.query(
            `INSERT INTO store_promotions (id, store_id, title, body, discount_percent, active, starts_at, ends_at, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
            [
                generateId('promo'), storeId, title,
                req.body?.body ? cleanLabel(req.body.body, 400) : null,
                pct,
                req.body?.active === undefined ? true : req.body.active === true,
                req.body?.startsAt || null, req.body?.endsAt || null,
                req.user?.id || null,
            ],
        );
        auditService.log(req.user!, 'Offer Created', title).catch(() => { });
        return res.status(201).json({ promotion: presentPromotion(row.rows[0]) });
    } catch (error) {
        console.error('[qr-ordering] Error creating promotion:', error);
        return res.status(500).json({ message: 'Could not save that offer.' });
    }
};

/** PATCH /qr-ordering/promotions/:id — edit it, or take it down. */
export const updatePromotion = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);

    const body = req.body || {};
    const title = body.title === undefined ? undefined : cleanLabel(body.title, 80);
    if (title !== undefined && !title) return res.status(400).json({ message: 'An offer needs a name.' });

    try {
        const row = await db.query(
            `UPDATE store_promotions
                SET title = COALESCE($3, title),
                    body = CASE WHEN $4::boolean THEN $5 ELSE body END,
                    discount_percent = CASE WHEN $6::boolean THEN $7 ELSE discount_percent END,
                    active = COALESCE($8, active),
                    starts_at = CASE WHEN $9::boolean THEN $10::timestamptz ELSE starts_at END,
                    ends_at = CASE WHEN $11::boolean THEN $12::timestamptz ELSE ends_at END,
                    updated_at = NOW()
              WHERE id = $1 AND store_id = $2 RETURNING *`,
            [
                req.params.id, storeId,
                title ?? null,
                body.body !== undefined, body.body ? cleanLabel(body.body, 400) : null,
                body.discountPercent !== undefined,
                body.discountPercent == null || body.discountPercent === '' ? null : Math.min(Math.max(num(body.discountPercent, 0), 0), 100),
                body.active === undefined ? null : body.active === true,
                body.startsAt !== undefined, body.startsAt || null,
                body.endsAt !== undefined, body.endsAt || null,
            ],
        );
        if (row.rowCount === 0) return res.status(404).json({ message: 'That offer no longer exists.' });
        return res.status(200).json({ promotion: presentPromotion(row.rows[0]) });
    } catch (error) {
        console.error('[qr-ordering] Error updating promotion:', error);
        return res.status(500).json({ message: 'Could not update that offer.' });
    }
};

/**
 * POST /qr-ordering/promotions/:id/notify — text the members who said yes.
 *
 * Only members with `marketing_opt_in` and a number, because the tick box on
 * the sign-up form is a promise. Each message is logged to `sms_messages`, so
 * it shows up in that customer's outreach history in the CRM exactly like a
 * message a staff member sent by hand — one history per customer, not two.
 *
 * Sending is best-effort per recipient: one bad number must not stop the rest.
 * The offer is still live on every member's menu whether or not this is ever
 * tapped, which is why a venue with SMS switched off loses nothing.
 */
export const notifyPromotion = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);

    // Reaching customers by SMS costs real money per message, so it is gated
    // like every other outbound message — see salepilot/PRICING.md.
    if (!(await ensureModule(req, res, MODULES.SMS_MESSAGING))) return;

    if (!smsService.isConfigured()) {
        return res.status(503).json({
            message: 'SMS is not set up on this server, so the offer could not be texted. It is still showing on every member’s menu.',
            code: 'SMS_NOT_CONFIGURED',
        });
    }

    try {
        const promo = await db.query('SELECT * FROM store_promotions WHERE id = $1 AND store_id = $2', [req.params.id, storeId]);
        if (promo.rowCount === 0) return res.status(404).json({ message: 'That offer no longer exists.' });
        const row = promo.rows[0];

        const recipients = await db.query(
            `SELECT id, name, phone FROM customers
              WHERE store_id = $1 AND marketing_opt_in AND COALESCE(phone, '') <> ''
              LIMIT 500`,
            [storeId],
        );
        if (recipients.rowCount === 0) {
            return res.status(200).json({
                sent: 0,
                message: 'No members have agreed to hear about offers yet. It is still showing on their menu.',
                promotion: presentPromotion(row),
            });
        }

        const branding = await getStoreBranding(storeId);
        const text = [row.title, row.body].filter(Boolean).join(' — ').slice(0, 300);
        const outbound = resolveOutboundSms(branding, text);

        let sent = 0;
        for (const member of recipients.rows) {
            const to = smsService.normalizePhone(member.phone);
            if (!to) continue;
            try {
                const result = await smsService.sendSms(to, outbound.text, outbound.from);
                const status = result.recipients[0]?.status || 'Submitted';
                const ok = /success|sent|submitted/i.test(status);
                if (ok) sent += 1;
                // Logged exactly as a hand-sent message is — same helper, same
                // table — so the customer's outreach history in the CRM is one
                // list rather than two that each know half of it.
                await logSms({
                    storeId, customerId: member.id, recipient: to, message: outbound.text,
                    status: ok ? status : `Failed: ${status}`,
                    providerMessageId: result.recipients[0]?.messageId,
                    cost: result.recipients[0]?.cost,
                    sentBy: req.user?.id, sender: outbound.from || null, prefix: outbound.prefix || null,
                });
            } catch (error: any) {
                console.warn('[qr-ordering] promo SMS failed for one member:', error?.message);
                await logSms({
                    storeId, customerId: member.id, recipient: to, message: outbound.text,
                    status: 'Failed', error: error?.message, sentBy: req.user?.id,
                    sender: outbound.from || null, prefix: outbound.prefix || null,
                });
            }
        }

        const updated = await db.query(
            `UPDATE store_promotions
                SET notified_at = NOW(), notified_count = notified_count + $3, updated_at = NOW()
              WHERE id = $1 AND store_id = $2 RETURNING *`,
            [req.params.id, storeId, sent],
        );
        auditService.log(req.user!, 'Offer Texted To Members', `${row.title} — ${sent} member(s)`).catch(() => { });

        return res.status(200).json({ sent, promotion: presentPromotion(updated.rows[0]) });
    } catch (error) {
        console.error('[qr-ordering] Error notifying members:', error);
        return res.status(500).json({ message: 'Could not text that offer out.' });
    }
};

// --- Members -----------------------------------------------------------------

/**
 * GET /qr-ordering/members — the sign-ups, newest first.
 *
 * A thin read over `customers`: these ARE the CRM's customers, and this view
 * exists only so a venue can see what the codes are bringing in (who joined,
 * when, whose birthday is coming, how many points they hold) without scrolling
 * the whole contact book.
 */
export const listMembers = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);
    try {
        const [rows, balances] = await Promise.all([db.query(
            `SELECT c.id, c.name, c.phone, c.birth_month, c.birth_day, c.marketing_opt_in, c.member_since,
                    COALESCE(o.orders, 0)::int AS orders
               FROM customers c
               LEFT JOIN (SELECT customer_id, COUNT(*) AS orders FROM customer_orders WHERE store_id = $1 GROUP BY customer_id) o
                      ON o.customer_id = c.id
              WHERE c.store_id = $1 AND c.member_since IS NOT NULL
              ORDER BY c.member_since DESC
              LIMIT 500`,
            [storeId],
        ), pointsBalances(storeId)]);
        const points = new Map(balances.map(b => [b.customerId, b.balance]));
        return res.status(200).json(rows.rows.map((r: any) => ({ ...toCamelCase(r), points: points.get(r.id) ?? 0 })));
    } catch (error) {
        console.error('[qr-ordering] Error listing members:', error);
        return res.status(500).json({ message: 'Could not load your members.' });
    }
};

// --- Rewards -----------------------------------------------------------------

/**
 * GET /qr-ordering/rewards — who is holding what, and what has been spent.
 *
 * The CRM's view of the welcome offer: a shop that has just switched it on
 * wants to see codes going out, and a shop wondering whether it works wants to
 * see them coming back.
 */
export const listMemberRewards = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);
    try {
        const rewards = await listRewards(storeId, {
            status: typeof req.query.status === 'string' ? req.query.status : undefined,
            limit: num(req.query.limit, 100),
        });
        // The two numbers a shop actually asks about, counted over the whole
        // table rather than the page above, so the page size cannot change
        // what "issued" means.
        const totals = await db.query(
            `SELECT
                COUNT(*) FILTER (WHERE status = 'issued' AND (expires_at IS NULL OR expires_at > NOW()))::int AS live,
                COUNT(*) FILTER (WHERE status = 'redeemed')::int AS redeemed,
                COUNT(*)::int AS total
               FROM member_rewards WHERE store_id = $1`,
            [storeId],
        );
        return res.status(200).json({ rewards, totals: totals.rows[0] || { live: 0, redeemed: 0, total: 0 } });
    } catch (error) {
        console.error('[qr-ordering] Error listing rewards:', error);
        return res.status(500).json({ message: 'Could not load the rewards.' });
    }
};

/**
 * GET /qr-ordering/rewards/lookup/:code — what the till sees before it applies
 * one.
 *
 * Read-only on purpose: a cashier typing a code to check it must not spend it.
 * Answers 200 with `ok: false` and a sentence to read out rather than an error
 * status, because "that one was used on Tuesday" is an answer, not a fault.
 */
export const lookupMemberReward = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);
    try {
        const found = await lookupReward(storeId, req.params.code);
        return res.status(200).json(found);
    } catch (error) {
        console.error('[qr-ordering] Error looking a reward up:', error);
        return res.status(500).json({ message: 'Could not check that code.' });
    }
};

/**
 * POST /qr-ordering/rewards/:code/redeem — spend it.
 *
 * Called by the till once the sale it belongs to exists, so the row records
 * WHICH sale used it. Its own transaction, with the row locked, so two tills
 * ringing up one code cannot both succeed.
 */
export const redeemMemberReward = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);

    const saleId = typeof req.body?.saleId === 'string' ? req.body.saleId.slice(0, 80) : null;
    const client = await (db as any)._pool.connect();
    try {
        await client.query('BEGIN');
        const spent = await redeemReward(client, storeId, req.params.code, saleId, req.user?.id ?? null);
        if (!spent) {
            await client.query('ROLLBACK');
            // Say WHY, in the words the cashier repeats to the customer.
            const why = await lookupReward(storeId, req.params.code);
            return res.status(409).json({
                message: why.reason || 'That reward cannot be used.',
                code: why.code || 'REWARD_UNUSABLE',
            });
        }
        await client.query('COMMIT');
        auditService.log(req.user!, 'Reward Redeemed', `${spent.code} — ${spent.label}${saleId ? ` on ${saleId}` : ''}`)
            .catch(() => { /* audit is best-effort */ });
        return res.status(200).json({ reward: spent });
    } catch (error) {
        await client.query('ROLLBACK').catch(() => { /* already rolled back */ });
        console.error('[qr-ordering] Error redeeming a reward:', error);
        return res.status(500).json({ message: 'Could not use that code.' });
    } finally {
        client.release();
    }
};

/**
 * POST /qr-ordering/rewards — hand one out by hand.
 *
 * For the apology, the regular, the raffle. Same row, same code, same single
 * use as a welcome reward, so the till needs to know nothing new.
 */
export const grantMemberReward = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);

    const customerId = cleanLabel(req.body?.customerId, 60);
    const label = cleanLabel(req.body?.label, 80);
    const percent = Math.min(Math.max(num(req.body?.discountPercent, 0), 0), 50);
    if (!customerId) return res.status(400).json({ message: 'Pick the customer this is for.' });
    if (!label) return res.status(400).json({ message: 'Say what the reward is.' });
    if (percent <= 0) return res.status(400).json({ message: 'Set a discount above zero.' });

    try {
        const owns = await db.query(
            'SELECT 1 FROM customers WHERE id = $1 AND store_id = $2 LIMIT 1',
            [customerId, storeId],
        );
        if (owns.rowCount === 0) return res.status(404).json({ message: 'That customer is not in this shop.' });

        const reward = await issueReward({
            storeId,
            customerId,
            kind: 'manual',
            label,
            message: cleanLabel(req.body?.message, 240) || null,
            discountPercent: percent,
            validDays: Math.min(Math.max(Math.trunc(num(req.body?.validDays, 90)) || 90, 1), 730),
            source: 'crm',
        });
        auditService.log(req.user!, 'Reward Granted', `${reward.code} — ${label} to ${customerId}`)
            .catch(() => { /* audit is best-effort */ });
        return res.status(201).json({ reward });
    } catch (error) {
        console.error('[qr-ordering] Error granting a reward:', error);
        return res.status(500).json({ message: 'Could not create that reward.' });
    }
};

/** GET /qr-ordering/members/phone/:code: whose record this guest's phone is asking for. */
export const checkMemberPhone = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);
    try {
        const guest = await guestByCode(storeId, req.params.code);
        if (!guest) return res.status(404).json({ message: 'No phone is waiting with that code.' });
        return res.status(200).json({ name: guest.name, phone: guest.phone, typedName: guest.details.name });
    } catch (error) {
        console.error('[qr-ordering] Error checking a member code:', error);
        return res.status(500).json({ message: 'Could not check that code.' });
    }
};

/** POST /qr-ordering/members/phone/:code: staff agree it is them. Their points and rewards appear on the phone. */
export const confirmMemberPhone = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return noStore(res);
    try {
        const done = await proveGuest(storeId, req.params.code);
        if (!done) return res.status(404).json({ message: 'No phone is waiting with that code.' });
        // The welcome reward was held back until now.
        await issueJoinReward(storeId, done.customerId, await getSettings(storeId))
            .catch((e: any) => console.error('[qr-ordering] welcome reward:', e?.message));
        return res.status(200).json({ name: done.name });
    } catch (error) {
        console.error('[qr-ordering] Error confirming a member phone:', error);
        return res.status(500).json({ message: 'Could not confirm that phone.' });
    }
};

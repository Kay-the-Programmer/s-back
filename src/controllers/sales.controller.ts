import { getDayStartHour } from '../utils/dayStart';
import { round2 } from '../utils/money';
import { consumeFefo, recordBatchUse } from '../services/inventory-depth.service';
import crypto from 'crypto';
import express from 'express';
import { queueCancelForZra, queueSaleForZra } from '../services/zra/enqueueSale';
import type { PoolClient } from 'pg';
import db from '../db_client';
import { Sale, Payment } from '../types';
import { generateId, toCamelCase } from '../utils/helpers';
import { kindOf, KIND_ERRORS, sendKindError, KindError } from '../services/itemKind';
import { auditService } from '../services/audit.service';
import { findOpenSessionId, tillFor } from '../services/cash-session.service';
import { sellerFrom } from '../services/sold-by';
import { isCashMethod } from '../services/payment-methods';
import { computeTax, toTaxClass } from '../services/tax';
import { priceLine } from '../services/wholesale-pricing';
import { discountPercentOf, requiresOverride } from '../services/override-rules';
import {
    OverrideError,
    canSelfAuthorize,
    consumeOverride,
    loadThresholds,
} from '../services/override.service';
import { accountingService, sendIfBooksLocked, PostingInputError } from '../services/accounting.service';
import { notifyStoreOwner, sendTemplatedEmail } from '../services/email-template.service';
import { claimGatewayPayments, sendGatewayError, verifyGatewayPayments } from '../services/gateway-payments';
import { applyExchangeCredit, ExchangeCreditError } from '../services/exchange-credit';
import { awardPointsForSale } from '../services/loyalty.service';
import { thresholdFor } from '../services/reorder';
import { justRanLow } from '../services/restock';
import { tellRanLow } from '../services/restock.service';
import SocketService from '../services/socket.service';
import { notCancelledFor, periodBounds } from '../utils/revenue';
import { cancelSaleInTx, CancelRefusedError } from '../services/sale-cancel.service';
import { addDays, dueDateFrom, owedOnSale, REFUNDS_OF_SALE, returnedOnAccount, SALE_AMOUNTS } from '../services/receivables';
import { getSettings as getReminderSettings } from '../services/debt-reminder.service';
import { localDateOf } from '../utils/businessTime';

export const getSales = async (req: express.Request, res: express.Response) => {
    const { startDate, endDate, customerId, paymentStatus } = req.query as { [key: string]: string };
    const pageNum = req.query.page ? parseInt(req.query.page as string, 10) : undefined;
    const limitNum = req.query.limit ? parseInt(req.query.limit as string, 10) : undefined;

    // Enforce tenant context
    const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
    if (!storeId) {
        return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
    }

    let baseQuery = `
        FROM sales s
                 LEFT JOIN (
                     SELECT original_sale_id, ${REFUNDS_OF_SALE}
                     FROM returns 
                     WHERE store_id = $1 
                     GROUP BY original_sale_id
                 ) ret ON s.transaction_id = ret.original_sale_id
                 LEFT JOIN sale_items si ON s.transaction_id = si.sale_id AND si.store_id = s.store_id
                 LEFT JOIN products p ON si.product_id = p.id AND p.store_id = s.store_id
                 LEFT JOIN payments pay ON s.transaction_id = pay.sale_id AND pay.store_id = s.store_id
                 LEFT JOIN customers cust ON cust.id = s.customer_id AND cust.store_id = s.store_id
    `;

    const params: any[] = [];
    const whereClauses: string[] = [];

    // Tenant boundary first
    params.push(storeId);
    whereClauses.push(`s.store_id = $${params.length}`);

    // Same period→bounds conversion the report endpoints use, so a list and a
    // report asked for the same period cover the same instants. Full ISO
    // timestamps are honoured exactly; plain dates keep their old meaning.
    if (startDate || endDate) {
        const [from, to] = periodBounds(startDate || '2000-01-01', endDate || new Date().toISOString(), await getDayStartHour(storeId));
        if (startDate) {
            params.push(from);
            whereClauses.push(`s.timestamp >= $${params.length}`);
        }
        if (endDate) {
            params.push(to);
            whereClauses.push(`s.timestamp <= $${params.length}`);
        }
    }
    if (customerId) {
        params.push(customerId);
        whereClauses.push(`s.customer_id = $${params.length}`);
    }
    if (paymentStatus) {
        params.push(paymentStatus);
        whereClauses.push(`s.payment_status = $${params.length}`);
    }
    // Free-text search across the transaction id, the customer (linked record or
    // the snapshot on the sale) and the PRODUCTS sold. Product/customer matching
    // uses EXISTS rather than the joined aliases so the same clause is valid in
    // the count query, which only selects FROM sales.
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    if (search) {
        params.push(`%${search}%`);
        const term = `$${params.length}`;
        whereClauses.push(`(
            s.transaction_id ILIKE ${term}
            OR s.customer_details->>'name' ILIKE ${term}
            OR EXISTS (
                SELECT 1 FROM customers c2
                WHERE c2.id = s.customer_id AND c2.store_id = s.store_id AND c2.name ILIKE ${term}
            )
            OR EXISTS (
                SELECT 1 FROM sale_items si2
                JOIN products p2 ON p2.id = si2.product_id AND p2.store_id = si2.store_id
                WHERE si2.sale_id = s.transaction_id AND si2.store_id = s.store_id
                  AND (p2.name ILIKE ${term} OR p2.sku ILIKE ${term} OR p2.barcode ILIKE ${term})
            )
        )`);
    }

    const { fulfillmentStatus, channel } = req.query as { [key: string]: string };
    if (fulfillmentStatus) {
        params.push(fulfillmentStatus);
        whereClauses.push(`s.fulfillment_status = $${params.length}`);
    }
    if (channel) {
        params.push(channel);
        whereClauses.push(`s.channel = $${params.length}`);
    }

    if (whereClauses.length > 0) {
        baseQuery += ' WHERE ' + whereClauses.join(' AND ');
    }

    let selectQuery = `
        SELECT s.*,
               -- Who the sale is billed to. A POS sale stores only customer_id
               -- (the customer_details snapshot is written by the online shop),
               -- so without this join every till-made invoice came back with no
               -- name at all and read as "Walk-in" on every client.
               COALESCE(s.customer_details->>'name', cust.name) as "customerName",
               ${SALE_AMOUNTS},
               COALESCE(json_agg(DISTINCT jsonb_build_object('productId', si.product_id, 'name', p.name, 'price', si.price_at_sale, 'quantity', si.quantity, 'stock', p.stock, 'costPrice', si.cost_at_sale, 'returnedQuantity', si.returned_quantity, 'taxClass', si.tax_class, 'soldAs', si.sold_as)) FILTER (WHERE si.id IS NOT NULL), '[]') as cart,
               COALESCE(json_agg(DISTINCT pay.*) FILTER (WHERE pay.id IS NOT NULL), '[]') as payments
        ${baseQuery}
        GROUP BY s.transaction_id, ret.total_refunded, ret.on_account, cust.name
        ORDER BY s.timestamp DESC, s.transaction_id
    `;

    const usePagination = !!limitNum && limitNum! > 0;

    try {
        let total = 0;
        if (usePagination) {
            const countQuery = `SELECT COUNT(*) as count FROM sales s WHERE s.store_id = $1${whereClauses.length > 1 ? ' AND ' + whereClauses.slice(1).join(' AND ') : ''}`;
            const countResult = await db.query(countQuery, params);
            total = parseInt(countResult.rows[0].count, 10) || 0;
            const page = Math.max(1, pageNum || 1);
            const limit = limitNum!;
            const offset = (page - 1) * limit;
            selectQuery += ` LIMIT ${limit} OFFSET ${offset}`;
        } else {
            // Safety ceiling: without it this endpoint returned EVERY sale (with
            // carts and payments) — an unbounded payload that grows forever. The
            // newest 1000 sales cover all UI needs; period totals come from the
            // aggregate endpoints (/reports/dashboard, /accounting/summary).
            selectQuery += ' LIMIT 1000';
        }

        // `?summary=1`: what ALL the matching sales come to, for a device that
        // holds only some of them. Each at what is left after refunds, store
        // credit included; a cancelled sale counts for nothing. The same rule as
        // the phone's `SaleRecord.amountKept`.
        const wantsSummary = usePagination && req.query.summary === '1';
        const [result, sums] = await Promise.all([
            db.query(selectQuery, params),
            wantsSummary ? db.query(`
                SELECT COUNT(*)::int AS count,
                       COALESCE(SUM(s.total + COALESCE(s.store_credit_used, 0) - COALESCE(ret.total_refunded, 0)), 0) AS kept
                  FROM sales s
                  LEFT JOIN (SELECT original_sale_id, ${REFUNDS_OF_SALE} FROM returns WHERE store_id = $1 GROUP BY original_sale_id) ret
                         ON ret.original_sale_id = s.transaction_id
                 WHERE ${whereClauses.join(' AND ')} AND ${notCancelledFor()}`, params) : null,
        ]);
        const rows = toCamelCase(result.rows);

        if (usePagination) {
            res.status(200).json({
                items: rows, total, page: Math.max(1, pageNum || 1), limit: limitNum,
                ...(sums ? { summary: { count: sums.rows[0].count, kept: round2(Number(sums.rows[0].kept)) } } : {}),
            });
        } else {
            res.status(200).json(rows);
        }
    } catch (error) {
        console.error('Error fetching sales:', error);
        res.status(500).json({ message: 'Error fetching sales' });
    }
};

/**
 * Quick "Hustle Mode" sale — records freeform amounts with no catalogue
 * products. Server-side ensures per-store catch-all products exist (category is
 * nullable and price 0 is allowed via direct SQL, unlike the createProduct
 * controller), so it never depends on client product creation.
 */
export const createQuickSale = async (req: express.Request, res: express.Response) => {
    const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
    // Asked before a connection is held, as for any other sale. It was never
    // asked at all here, so quick cash sales were missing from the drawer.
    const cashSessionId = storeId ? await tillFor(storeId, req.user, isCashMethod(req.body?.paymentMethod || 'Cash')) : null;
    const client = await db._pool.connect();
    try {
        if (!storeId) return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });

        const { items, paymentMethod } = req.body as {
            items: { name: string; amount: number; type: 'sale' | 'service'; quantity?: number }[];
            paymentMethod?: string;
        };
        if (!Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ message: 'No items provided' });
        }
        if (items.some(it => !(Number(it?.amount) >= 0) || !((it?.quantity ?? 1) > 0))) {
            return res.status(400).json({ message: 'Each item needs an amount of zero or more and a quantity above zero.' });
        }

        await client.query('BEGIN');

        // Ensure the per-store catch-all products exist (FK target for sale_items).
        const ensureProduct = async (sku: string, name: string): Promise<string> => {
            const found = await client.query('SELECT id FROM products WHERE sku = $1 AND store_id = $2 LIMIT 1', [sku, storeId]);
            if (found.rows[0]) return found.rows[0].id;
            const id = generateId('prod');
            await client.query(
                `INSERT INTO products (id, name, description, sku, price, cost_price, stock, status, store_id, image_urls)
                 VALUES ($1, $2, $3, $4, 0, 0, 0, 'active', $5, '{}')`,
                [id, name, 'Hustle Mode catch-all item', sku, storeId]
            );
            return id;
        };
        // Something the shop stocks is sold from the till, where its price and
        // its stock are known. Typed here instead, it left the shelf uncounted
        // at whatever price was typed. Asked whatever it is called, a sale or a
        // service: the word was the cashier's own.
        const typed = items.map(it => String(it?.name || '').trim().replace(/\s+/g, ' ').toLowerCase()).filter(Boolean);
        const known = await client.query(
            `SELECT name FROM products
              WHERE store_id = $1 AND status <> 'archived' AND sku NOT IN ('HUSTLE-QUICK', 'HUSTLE-SVC')
                AND (LOWER(REGEXP_REPLACE(TRIM(name), '\\s+', ' ', 'g')) = ANY($2::text[])
                     OR LOWER(sku) = ANY($2::text[]) OR LOWER(COALESCE(barcode, '')) = ANY($2::text[]))
              LIMIT 1`,
            [storeId, typed],
        );
        if (known.rows[0]) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                message: `${known.rows[0].name} is in your product list. Sell it from the till, so its price and stock are right.`,
                code: 'IN_CATALOGUE',
            });
        }

        const saleProductId = await ensureProduct('HUSTLE-QUICK', 'Quick Sale');
        const serviceProductId = await ensureProduct('HUSTLE-SVC', 'Quick Service');

        const total = items.reduce((a, it) => a + (Number(it.amount) || 0) * (it.quantity || 1), 0);
        const transactionId = mintedSaleId(req, 'SALE');
        const timestamp = new Date().toISOString();

        await client.query(
            `INSERT INTO sales(transaction_id, "timestamp", customer_id, total, subtotal, tax, discount, store_credit_used, payment_status, amount_paid, due_date, refund_status, store_id, attended_by, attended_by_id, cash_session_id)
             VALUES ($1, $2, NULL, $3, $3, 0, 0, 0, 'paid', $3, NULL, 'none', $4, $5, $6, $7)`,
            [transactionId, timestamp, total, storeId, req.user?.name || null, req.user?.id || null, cashSessionId]
        );

        const cart: any[] = [];
        for (const it of items) {
            const pid = it.type === 'service' ? serviceProductId : saleProductId;
            const qty = it.quantity || 1;
            const price = Number(it.amount) || 0;
            await client.query(
                'INSERT INTO sale_items(sale_id, product_id, quantity, price_at_sale, cost_at_sale, store_id) VALUES ($1, $2, $3, $4, 0, $5)',
                [transactionId, pid, qty, price, storeId]
            );
            cart.push({ productId: pid, name: it.name, sku: it.type === 'service' ? 'HUSTLE-SVC' : 'HUSTLE-QUICK', price, quantity: qty, costPrice: 0 });
        }

        const payId = generateId('pay');
        await client.query(
            'INSERT INTO payments(id, sale_id, date, amount, method, reference, store_id, cash_session_id) VALUES ($1, $2, $3, $4, $5, NULL, $6, $7)',
            [payId, transactionId, timestamp, total, paymentMethod || 'Cash', storeId, cashSessionId]
        );

        // Posted in the same transaction, and a failure fails the sale. This
        // used to be "best effort" behind a savepoint, which recorded a sale
        // — money in the drawer — that the books never heard of.
        await accountingService.recordSale(
            { transactionId, timestamp, total, subtotal: total, tax: 0, discount: 0, paymentStatus: 'paid', amountPaid: total, storeCreditUsed: 0, cart, payments: [{ amount: total, method: paymentMethod || 'Cash' }] } as any,
            client, storeId
        );

        try { await auditService.log(req.user!, 'Quick Sale', `Transaction ID: ${transactionId}, Total: ${Number(total).toFixed(2)} (${items.map(it => `${it.quantity || 1} x ${String(it.name || 'item').slice(0, 60)} at ${Number(it.amount).toFixed(2)}`).join(', ').slice(0, 500)})`, client); } catch { /* non-fatal */ }

        await client.query('COMMIT');
        // A quick sale owes ZRA an invoice like any other.
        void queueSaleForZra(storeId, transactionId);

        res.status(201).json({
            transactionId, timestamp, total, subtotal: total, tax: 0, discount: 0,
            paymentStatus: 'paid', amountPaid: total, refundStatus: 'none', channel: 'pos',
            cart, payments: [{ id: payId, amount: total, method: paymentMethod || 'Cash', date: timestamp }],
        });
    } catch (error: any) {
        try { await client.query('ROLLBACK'); } catch { /* ignore */ }
        if (alreadyRecorded(error)) {
            return res.status(409).json({ message: 'This sale has already been recorded — it was not rung up twice.', code: 'ALREADY_RECORDED' });
        }
        if (sendIfBooksLocked(res, error)) return;
        console.error('Quick sale error:', error);
        res.status(500).json({ message: 'Failed to record quick sale' });
    } finally {
        client.release();
    }
};

/**
 * An id for a sale whose till did not send one.
 *
 * Made from the request's retry key when it has one, so the same request sent
 * twice makes the same id and the database itself refuses the second sale,
 * even if the first reply was never saved.
 */
const mintedSaleId = (req: express.Request, prefix: 'SALE' | 'INV'): string => {
    const key = (req as any).idempotencyKey as string | undefined;
    return key
        ? `${prefix}-${crypto.createHash('sha256').update(`${req.user?.currentStoreId} ${key}`).digest('hex').slice(0, 20)}`
        : generateId(prefix);
};
const alreadyRecorded = (e: any): boolean => e?.code === '23505' && String(e?.constraint || '').startsWith('sales_');

/** Store credit the till counted on has been spent somewhere else meanwhile. */
class CreditSpentError extends Error {}
const CREDIT_SPENT = 'The customer no longer has that much store credit. Check their balance, then take the rest another way.';

/** Newer than this, the customer is still at the counter. */
const LIVE_SALE_MS = 5 * 60 * 1000;

/** How long a cashier's sale may wait for a connection before a manager has to send it. */
const CASHIER_BACKDATE_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * The tax class of every product in a cart, read from the catalogue.
 *
 * Never taken from what the client sent: a till that could declare an item
 * zero-rated could under-declare every sale it makes. A product that has since
 * been deleted falls back to standard-rated.
 */
const taxClassesFor = async (cart: any[], storeId: string): Promise<Map<string, string>> => {
    const ids = Array.from(new Set((cart ?? []).map(i => String(i?.productId)).filter(Boolean)));
    if (!ids.length) return new Map();
    const { rows } = await db.query(
        `SELECT id, tax_class FROM products WHERE store_id = $1 AND id = ANY($2::text[])`,
        [storeId, ids],
    );
    return new Map(rows.map((r: any) => [String(r.id), String(r.tax_class)]));
};

/**
 * How far below the catalogue a cart is priced, in money: for each line, the
 * shortfall between the lowest price the catalogue offers for that item and
 * the price rung up, times the quantity. Zero for a cart at catalogue prices.
 *
 * In a shop that sells wholesale the catalogue offers more than one price: a
 * wholesale price to customers marked as wholesale buyers, quantity breaks and
 * packs to anyone. The customer comes from the database, so a till cannot
 * claim the wholesale price for somebody who does not get it.
 *
 * `carton_price` is deliberately not read: it is what the SUPPLIER charges, and
 * treating it as a selling price let a line go out at cost without approval.
 */
const markdownBelowCatalogue = async (cart: any[], storeId: string, customerId?: string | null): Promise<number> => {
    const ids = Array.from(new Set((cart ?? []).map(i => String(i?.productId)).filter(Boolean)));
    if (!ids.length) return 0;
    const [{ rows }, terms] = await Promise.all([
        db.query(
            'SELECT id, price, wholesale_price, price_tiers, sell_packs FROM products WHERE store_id = $1 AND id = ANY($2::text[])',
            [storeId, ids],
        ),
        db.query(
            `SELECT COALESCE((SELECT wholesale_enabled FROM store_settings WHERE store_id = $1), FALSE) AS enabled,
                    COALESCE((SELECT is_wholesale FROM customers WHERE store_id = $1 AND id = $2), FALSE) AS buyer`,
            [storeId, customerId || null],
        ),
    ]);
    const { enabled, buyer } = terms.rows[0];
    // Breaks and packs depend on how many units are bought altogether.
    const units = new Map<string, number>();
    for (const l of cart) units.set(String(l?.productId), (units.get(String(l?.productId)) || 0) + (Number(l?.quantity) || 0));
    const floor = new Map<string, number>();
    for (const r of rows) {
        const candidates = [Number(r.price)];
        if (enabled) {
            candidates.push(priceLine(r.price, {
                wholesalePrice: r.wholesale_price, priceTiers: r.price_tiers, sellPacks: r.sell_packs,
            }, units.get(String(r.id)), buyer).unitPrice);
        }
        // Prices inside the old `variants` list are not offers: no till sells
        // from it, and nothing on the line says which size was picked, so a
        // large could be rung up at the small one's price. Sizes sold today
        // are products of their own, each with its own price.
        const valid = candidates.filter(n => Number.isFinite(n) && n >= 0);
        if (valid.length) floor.set(String(r.id), Math.min(...valid));
    }
    let shortfall = 0;
    for (const line of cart) {
        const f = floor.get(String(line?.productId));
        if (f === undefined) continue;
        const gap = f - (Number(line?.price) || 0);
        if (gap > 0.0001) shortfall += gap * (Number(line?.quantity) || 0);
    }
    return round2(shortfall);
};

/**
 * What a sale may not contain, by item kind.
 *
 *  - An INGREDIENT is kitchen stock: it is cooked, not sold. Selling one would
 *    take it out of stock as a sale, so its cost would leave Inventory as goods
 *    sold and its usage would vanish from Kitchen Cost.
 *  - A ROOM NIGHT is sold only against a booking. Rung up on its own, the money
 *    came in but no night was held and the room never showed as occupied —
 *    the till and the Rooms calendar disagreeing about the same guest. The
 *    booking must be live, for this room type, and not already paid by some
 *    other sale (a retry of THIS sale is let through).
 */
const saleKindProblem = async (cart: any[], bookingId: unknown, transactionId: string, storeId: string): Promise<KindError | null> => {
    const ids = [...new Set(cart.map(l => String(l?.productId || '')).filter(Boolean))];
    if (!ids.length) return null;
    const rows = (await db.query(
        'SELECT id, name, item_kind, track_stock FROM products WHERE store_id = $1 AND id = ANY($2::text[])',
        [storeId, ids],
    )).rows;
    for (const row of rows) {
        const kind = kindOf(row);
        if (kind === 'ingredient') return KIND_ERRORS.notSellable(row.name);
        if (kind !== 'room') continue;
        if (typeof bookingId !== 'string' || !bookingId.trim()) return KIND_ERRORS.roomNeedsBooking(row.name);
        const booking = (await db.query(
            `SELECT b.product_id, b.status, b.sale_id, r.product_id AS room_product_id
               FROM room_bookings b LEFT JOIN rooms r ON r.id = b.room_id AND r.store_id = b.store_id
              WHERE b.id = $1 AND b.store_id = $2`,
            [bookingId.trim(), storeId],
        )).rows[0];
        const forThisRoom = booking && (booking.product_id === row.id || booking.room_product_id === row.id);
        const live = booking && (booking.status === 'reserved' || booking.status === 'checked_in');
        const unpaid = booking && (!booking.sale_id || booking.sale_id === transactionId);
        if (!forThisRoom || !live || !unpaid) return KIND_ERRORS.roomNeedsBooking(row.name);
    }
    return null;
};

export const createSale = async (req: express.Request, res: express.Response) => {
    // Taken when the transaction opens, not here. Held from the start, each sale
    // sat on one connection while its checks asked the pool for more, so a
    // burst of sales as large as the pool waited on itself until it timed out.
    let client: PoolClient | undefined;
    const { payments, ...saleData } = req.body as Sale;
    // Offline-first clients (desktop app, queued web sales) key their local
    // records — and later returns — by a client-generated transactionId, so a
    // stable client id is honored. The web app's "temp_*" placeholders and
    // anything unsafe fall back to a server-minted id.
    const clientTxId = typeof saleData.transactionId === 'string' ? saleData.transactionId.trim() : '';
    const transactionId = /^(?!temp_)[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/.test(clientTxId)
        ? clientTxId
        : mintedSaleId(req, saleData.paymentStatus === 'unpaid' ? 'INV' : 'SALE');
    // Offline sales sync hours or days after the fact, and a store moving off
    // paper books enters months of history by hand; reports must attribute both
    // to when the sale happened, not when it was typed. Client timestamps are
    // trusted within [-3y, +5min] of server time — the future stays closed so a
    // wrong date can't park revenue in a period that hasn't happened.
    const nowMs = Date.now();
    const clientTsMs = Date.parse(String(saleData.timestamp || ''));
    const BACKDATE_LIMIT_MS = 3 * 365 * 24 * 60 * 60 * 1000;
    const timestamp = Number.isFinite(clientTsMs)
        && clientTsMs <= nowMs + 5 * 60 * 1000
        && clientTsMs >= nowMs - BACKDATE_LIMIT_MS
        ? new Date(clientTsMs).toISOString()
        : new Date().toISOString();

    // Enforce tenant context
    const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
    if (!storeId) {
        return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
    }

    // Already here? Say so before anything else is checked. Its store credit
    // and its payment have been spent, by this very sale, and refusing a retry
    // for that would leave a recorded sale looking lost on the till.
    if ((await db.query('SELECT 1 FROM sales WHERE transaction_id = $1', [transactionId])).rowCount) {
        return res.status(409).json({ message: 'This sale has already been recorded — it was not rung up twice.', transactionId, code: 'ALREADY_RECORDED' });
    }

    // Typing up old paper books is an owner's job. A cashier's sales arrive
    // late only because the till was offline, so theirs may be days old and
    // not years: a sale dated far back drops out of today's figures, which is
    // a way to hide one.
    const ageMs = nowMs - Date.parse(timestamp);
    if (ageMs > CASHIER_BACKDATE_MS && !canSelfAuthorize(req.user?.role)) {
        return res.status(403).json({
            message: 'Only a manager can record a sale from more than 14 days ago. Ask them to sign in and send it.',
            code: 'BACKDATE_NEEDS_MANAGER',
        });
    }

    if (!Array.isArray(saleData.cart) || saleData.cart.length === 0) {
        return res.status(400).json({ message: 'Cart is empty.' });
    }

    // Every line sells something, at a price. A negative quantity put stock
    // back and paid money out with nothing posted — a refund that skipped the
    // returns flow, its checks and its manager override. Goods come back
    // through a return; prices below zero are never right.
    for (const line of saleData.cart) {
        const q = Number(line?.quantity);
        const p = Number(line?.price);
        if (!Number.isFinite(q) || q <= 0) {
            return res.status(400).json({ message: 'Each line needs a quantity above zero. To take goods back, use a return.' });
        }
        if (!Number.isFinite(p) || p < 0) {
            return res.status(400).json({ message: 'A price cannot be negative.' });
        }
    }

    // What was handed over, as real amounts. Zero lines say nothing (a sale
    // covered by store credit sends one) and are dropped.
    const sent = (Array.isArray(payments) ? payments : []).map(p => ({ ...p, amount: round2(Number(p?.amount)) }));
    if (sent.some(p => !Number.isFinite(p.amount) || p.amount < 0)) {
        return res.status(400).json({ message: 'A payment cannot be a negative amount.' });
    }
    if (sent.some(p => String(p.method || '').toLowerCase() === 'store_credit')) {
        return res.status(400).json({ message: 'Take store credit off the total rather than adding it as a payment.' });
    }
    const tenders = sent.filter(p => p.amount > 0);
    const received = round2(tenders.reduce((a, p) => a + p.amount, 0));

    // What each line IS decides whether it may be sold here at all.
    try {
        const kindProblem = await saleKindProblem(saleData.cart, (saleData as any).bookingId, transactionId, storeId);
        if (kindProblem) {
            return sendKindError(res, kindProblem);
        }
    } catch (e) {
        console.error('Error checking sale line kinds:', e);
        return res.status(500).json({ message: 'Could not record the sale. Try again.' });
    }

    // Note: duplicate-request protection (X-Idempotency-Key) is handled globally
    // by the idempotency middleware, which replays the cached response for a
    // retried mutation. Nothing sale-specific is needed here.

    try {
        // --- Authoritative totals: recomputed server-side from the cart. ---
        // The client's arithmetic is only trusted when it is internally consistent;
        // otherwise the server's figures win. This is the single point where money
        // enters the system, so nothing downstream has to re-derive or repair it.
        const cartSubtotal = round2(saleData.cart.reduce((a, i) => a + (Number(i.price) || 0) * (Number(i.quantity) || 0), 0));
        const discount = round2(Math.min(Math.max(Number(saleData.discount) || 0, 0), cartSubtotal));

        // Everything the checks below need is read up front, in parallel —
        // these are independent lookups, and a till waits on the slowest of
        // them rather than on all of them one after another.
        let storeCreditUsed = round2(Math.max(Number(saleData.storeCreditUsed) || 0, 0));
        const creditAsked = storeCreditUsed;
        if (storeCreditUsed > 0 && !saleData.customerId) storeCreditUsed = 0;
        const [custRes, markdown, settingsRes, classes] = await Promise.all([
            storeCreditUsed > 0
                ? db.query('SELECT store_credit FROM customers WHERE id = $1 AND store_id = $2', [saleData.customerId, storeId])
                : Promise.resolve(null),
            markdownBelowCatalogue(saleData.cart, storeId, saleData.customerId),
            db.query('SELECT tax_rate, prices_include_tax FROM store_settings WHERE store_id = $1', [storeId]),
            taxClassesFor(saleData.cart, storeId),
        ]);
        if (custRes) {
            const available = custRes.rowCount ? Math.max(0, Number(custRes.rows[0].store_credit) || 0) : 0;
            storeCreditUsed = round2(Math.min(storeCreditUsed, available));
        }
        // The customer is still standing there: say so. A sale arriving late
        // from an offline till has already happened, so what the credit no
        // longer covers is owed instead (see `paymentStatus` below).
        const creditShort = round2(creditAsked - storeCreditUsed) > 0.005;
        if (creditShort && ageMs < LIVE_SALE_MS) {
            return res.status(400).json({ message: CREDIT_SPENT, code: 'STORE_CREDIT_CHANGED' });
        }

        // A discount past the store's limit is a manager's decision, not the
        // cashier's. Enforced here rather than in the till, because a client
        // that policed its own limits would be policing nothing.
        //
        // Spent before the sale is written. If the sale then fails the code is
        // gone and a manager must be asked again — the safer direction, since
        // the alternative is a code that survives to be tried once more.
        // A line rung up below the catalogue price is a discount by another
        // name, so it counts toward the same limit. The floor is the lowest
        // price the catalogue itself offers for the item (unit, any
        // variant, and the wholesale price, break or pack this quantity and
        // customer earn), so legitimate pricing never looks like a markdown. Only the shortfall below that counts.
        const discountPct = discountPercentOf(round2(discount + markdown), round2(cartSubtotal + markdown));
        if (!canSelfAuthorize(req.user?.role)) {
            const thresholds = await loadThresholds(storeId);
            if (requiresOverride('discount', discountPct, thresholds)) {
                try {
                    const { authorizedBy } = await consumeOverride({
                        overrideId: (saleData as any).overrideId,
                        storeId,
                        action: 'discount',
                        amount: discountPct,
                    });
                    await auditService.log(
                        req.user!,
                        'Discount Override Used',
                        `${discountPct}% discount on ${transactionId}, approved by ${authorizedBy}`,
                    );
                } catch (e) {
                    if (e instanceof OverrideError) {
                        return res.status(403).json({
                            message: e.message,
                            requiresOverride: 'discount',
                            amount: discountPct,
                        });
                    }
                    throw e;
                }
            }
        }

        // Tax is always computed from the catalogue, whether or not the
        // client's own figure is accepted: the per-line classes are needed for
        // the sale items, and the breakdown for the receipt.
        const standardRatePct = settingsRes.rowCount ? Number(settingsRes.rows[0].tax_rate) || 0 : 0;
        const pricesIncludeTax = !!settingsRes.rows[0]?.prices_include_tax;

        // Classes come from the catalogue, never from the cart: a client that
        // could declare its own class could mark a taxable item zero-rated and
        // under-declare every sale it made.
        const computed = computeTax(
            saleData.cart.map((i: any) => ({
                price: Number(i.price) || 0,
                quantity: Number(i.quantity) || 0,
                taxClass: toTaxClass(classes.get(String(i.productId))),
            })),
            discount,
            { standardRatePct, pricesIncludeTax },
        );

        // The server decides the tax. A client figure is kept only when it
        // agrees with what the catalogue says, which is the normal case now
        // that the till runs the same engine.
        //
        // It used to be enough for the client's own arithmetic to be
        // self-consistent. That let an out-of-date till charge 16% on
        // zero-rated goods and have the figure accepted, because 300 + 48 does
        // equal 348 — the sum was right and the tax was wrong. It also left
        // those sales with no tax breakdown, so they could not produce a valid
        // tax invoice either.
        //
        // The cost of this is a sale rung up offline and synced after the store
        // changed its rate: it is now repriced to today's rate rather than
        // keeping the one the customer paid under. Rates change rarely, a
        // mispriced basket does not, and only versioned rates would fix both.
        const clientTax = round2(Math.max(Number(saleData.tax) || 0, 0));
        const claimedTotal = round2(Number(saleData.total) || 0);
        const selfConsistent =
            Math.abs(claimedTotal - round2(cartSubtotal - discount + clientTax - storeCreditUsed)) <= 0.02;
        const trustClient = selfConsistent && Math.abs(clientTax - computed.tax) <= 0.02;

        // With tax-inclusive prices the goods are worth less than the shelf
        // price, so the stored subtotal and discount are the ex-tax figures the
        // engine derived. Revenue stays ex-tax either way, which is what every
        // report downstream assumes.
        const tax = trustClient ? clientTax : computed.tax;
        const netSubtotal = trustClient ? cartSubtotal : computed.subtotal;
        const netDiscount = trustClient ? discount : computed.discount;

        // The breakdown always accounts for the tax charged now, because the
        // charged figure is the computed one whenever the two disagree. Kept as
        // a guard rather than an assumption: a breakdown that does not sum to
        // the tax printed on the receipt is worse than no breakdown at all.
        const taxBreakdown = Math.abs(computed.tax - tax) <= 0.01 ? computed.byClass : null;

        const total = round2(netSubtotal - netDiscount + tax - storeCreditUsed);

        // "Paid" has to be backed by payments that add up to it. The word alone
        // used to be enough, so a sale could be marked paid with no money and
        // no record of how. Where the server corrected the till's tax, the
        // customer paid what they were quoted; that may fall short by the tax
        // and no further.
        let paymentStatus: Sale['paymentStatus'] = saleData.paymentStatus || 'paid';
        const quoted = trustClient ? total : round2(Math.min(total, cartSubtotal - discount - storeCreditUsed));
        let amountPaid: number;
        if (paymentStatus === 'paid' && creditShort && received < total - 0.05) {
            amountPaid = received;
            paymentStatus = received > 0 ? 'partially_paid' : 'unpaid';
        } else {
            amountPaid = paymentStatus === 'paid'
                ? total
                : round2(Math.min(Math.max(Number(saleData.amountPaid) || 0, 0), total));
            if (received < (paymentStatus === 'paid' ? quoted : amountPaid) - 0.05) {
                return res.status(400).json({
                    message: `This sale says ${amountPaid.toFixed(2)} was paid, but the payments on it come to ${received.toFixed(2)}. Choose how it was paid and try again.`,
                    code: 'PAYMENT_MISSING',
                });
            }
        }
        saleData.paymentStatus = paymentStatus;

        // Money left owing must be owed BY someone. A walk-in sale on credit
        // put the balance in Accounts Receivable with no customer behind it,
        // so nobody could ever be asked for it and the receivables ledger no
        // longer added up to the customers' balances. A phone number counts:
        // the sale finds or creates the customer from it below.
        const hasPhone = String(saleData.customerPhone || '').replace(/\D/g, '').length >= 7;
        if (amountPaid < total - 0.005 && !saleData.customerId && !hasPhone) {
            return res.status(400).json({ message: 'Choose the customer this sale is owed by, or take full payment.', code: 'CUSTOMER_REQUIRED' });
        }

        // And owed BY A DAY: without one nobody knows when to ask. The person
        // at the counter is told to choose. A sale arriving late from an
        // offline till has already happened, so it gets the shop's usual terms
        // rather than being lost.
        let dueDate: string | null = null;
        if (amountPaid < total - 0.005) {
            const soldOn = localDateOf(timestamp);
            dueDate = dueDateFrom(saleData.dueDate, soldOn);
            if (!dueDate && ageMs < LIVE_SALE_MS) {
                return res.status(400).json({ message: 'Choose the date the customer will pay by. It cannot be before the sale.', code: 'DUE_DATE_REQUIRED' });
            }
            dueDate ??= addDays(soldOn, (await getReminderSettings(storeId)).termsDays);
        }
        saleData.dueDate = dueDate ?? undefined;

        // Overwrite the client-sent figures with the authoritative ones so every
        // downstream consumer (accounting, customer balance, response) agrees.
        saleData.subtotal = netSubtotal;
        saleData.discount = netDiscount;
        saleData.tax = tax;
        saleData.total = total;
        saleData.storeCreditUsed = storeCreditUsed;
        saleData.amountPaid = amountPaid;
        if (saleData.cashReceived != null) {
            saleData.changeDue = round2(Math.max(0, Number(saleData.cashReceived) - total));
        }

        // Mobile-money confirmations are checked BEFORE the transaction opens.
        // It is a call to Lenco over the internet; made inside the
        // transaction, every row this sale had locked (the products, the
        // customer) stayed locked for as long as Lenco took to answer, and
        // every other till selling those products queued behind it.
        const gatewayUses = await verifyGatewayPayments(storeId, tenders, transactionId);

        // Which till this went through, resolved here rather than sent by the
        // client. An offline web till and the desktop app both post sales that
        // know nothing about cash sessions; stamping server-side means they
        // land in the cashier's open session without either having to change.
        // Asked before the transaction: inside it, the question needed a second
        // connection while holding the first.
        // A sale that waited offline belongs to the cashier who made it, not
        // to whoever was signed in when it went out.
        const seller = await sellerFrom((req.body as any).soldBy, storeId) ?? req.user!;
        const cashSessionId = await tillFor(storeId, seller, tenders.some(t => t.amount > 0 && isCashMethod(t.method)));

        client = await db._pool.connect();
        await client.query('BEGIN');

        // --- Customer phone capture: automatically save numbers collected at
        // the POS (explicit entry or the mobile-money number). If no customer
        // is attached, find-or-create one by phone so repeat buyers accumulate
        // history under a single record.
        const phoneDigits = String(saleData.customerPhone || '').replace(/\D/g, '');
        let resolvedCustomerName: string | undefined = saleData.customerName;
        if (phoneDigits.length >= 7) {
            if (saleData.customerId) {
                // Attach the number to the selected customer if they don't have one yet.
                await client.query(
                    `UPDATE customers SET phone = $1 WHERE id = $2 AND store_id = $3 AND (phone IS NULL OR phone = '')`,
                    [saleData.customerPhone, saleData.customerId, storeId]
                );
            } else {
                // Matched on the last nine digits — the national significant
                // number. A shop writes a regular's number as 0977123456 one
                // week and +260977123456 the next; both are the same person,
                // and matching the digits outright would quietly open a second
                // customer record for them. The tills apply the same rule
                // before they save, so till and server never disagree about
                // whether two numbers belong to one person.
                const existing = await client.query(
                    `SELECT id, name FROM customers
                      WHERE store_id = $2
                        AND regexp_replace(COALESCE(phone, ''), '\\D', '', 'g') <> ''
                        AND RIGHT(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 9) = RIGHT($1, 9)
                      LIMIT 1`,
                    [phoneDigits, storeId]
                );
                if (existing.rowCount) {
                    saleData.customerId = existing.rows[0].id;
                    resolvedCustomerName = existing.rows[0].name;
                } else {
                    const newCustomerId = generateId('cus');
                    const newCustomerName = saleData.customerName?.trim() || `Customer ${saleData.customerPhone}`;
                    await client.query(
                        `INSERT INTO customers (id, name, phone, created_at, store_credit, account_balance, store_id)
                         VALUES ($1, $2, $3, $4, 0, 0, $5)`,
                        [newCustomerId, newCustomerName, saleData.customerPhone, timestamp, storeId]
                    );
                    saleData.customerId = newCustomerId;
                    resolvedCustomerName = newCustomerName;
                }
            }
        }

        // Cashier attribution ("Attended by" on receipts) — stamped from the
        // authenticated user, never trusted from the client payload.
        const attendedBy = seller?.name || null;
        const attendedById = seller?.id || null;

        const saleQuery = `
            INSERT INTO sales(transaction_id, "timestamp", customer_id, total, subtotal, tax, discount, store_credit_used, payment_status, amount_paid, due_date, refund_status, store_id, attended_by, attended_by_id, cash_session_id, tax_breakdown, tab_label)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::jsonb, $18) RETURNING *;
        `;
        const saleResult = await client.query(saleQuery, [
            transactionId, timestamp, saleData.customerId, total, netSubtotal, tax,
            // `netDiscount`, NOT the figure the cashier typed. The two differ
            // whenever shelf prices include tax: a cashier taking "K20 off"
            // takes it off a tax-inclusive price, so only K17.24 of it is
            // revenue given up and K2.76 is tax no longer due. Storing the
            // entered figure beside an ex-tax `subtotal` left the row failing
            // its own definition — `subtotal − discount + tax` no longer came
            // to `total` — and the sale's journal entry would not balance, so
            // a tax-inclusive shop could not record a discounted sale at all.
            // Every other field here is already the authoritative one; this
            // was the one that was not.
            netDiscount, storeCreditUsed, paymentStatus, amountPaid, dueDate, 'none', storeId,
            attendedBy, attendedById, cashSessionId,
            taxBreakdown === null ? null : JSON.stringify(taxBreakdown),
            // Which bill this came off ("Table 4"), frozen onto the sale so the
            // receipt and the sales history still say it once the tab row is
            // gone. Purely descriptive — it buys no trust and moves no money.
            typeof (saleData as any).tabLabel === 'string' && (saleData as any).tabLabel.trim()
                ? (saleData as any).tabLabel.trim().slice(0, 60)
                : null,
        ]);
        const newSale = saleResult.rows[0];

        // ---- Lines, stock and batches: a fixed number of statements per sale,
        // however long the basket. Each line used to cost three or four round
        // trips (insert the line, move the stock, look for batches), and a
        // low-stock alert was sent — over the network — while this
        // transaction held its locks.
        //
        // The products are locked FIRST, all together, in id order. Two tills
        // selling the same items in a different order used to lock them in
        // cart order and deadlock; a fixed order makes that impossible. Costs
        // are read under the same lock, so the cost on the line is the cost at
        // the moment of sale.
        const productIds = [...new Set(saleData.cart.map(i => String(i.productId)))].sort();
        const productsResult = await client.query(
            `SELECT id, name, cost_price, stock, reorder_point, track_stock, item_kind,
                    (SELECT low_stock_threshold FROM store_settings WHERE store_id = $2) AS store_threshold
               FROM products WHERE id = ANY($1::text[]) AND store_id = $2
              ORDER BY id FOR UPDATE`,
            [productIds, storeId],
        );
        const productMap = new Map<string, any>(productsResult.rows.map((p: any) => [p.id, p]));
        const tracks = (id: string) => productMap.get(id)?.track_stock !== false;

        /*
         * A line that holds no stock carries NO cost of sale. Made-to-order
         * food and a room night move no inventory, so crediting Inventory for
         * them drained the balance sheet by the cost of every plate while the
         * stock records stood still. Their real cost arrives as purchases and
         * expenses. Zeroed here (not only in the journal) because
         * `cost_at_sale` is what every report and the return reversal read.
         */
        // A made-to-order line's plate cost, kept as an ESTIMATE beside the
        // line (never posted): what lets a restaurant see its food margin.
        // Absent or zero means "not known", stored as NULL so a report can
        // say so instead of showing a perfect margin.
        const estCost = new Map<any, number | null>();
        for (const item of saleData.cart) {
            const id = String(item.productId);
            const row = productMap.get(id);
            item.costPrice = tracks(id) ? parseFloat(row?.cost_price || 0) : 0;
            const plate = parseFloat(row?.cost_price || 0);
            estCost.set(item, kindOf(row) === 'made_to_order' && plate > 0 ? plate : null);
        }

        // Every line kept as its own row — the receipt and returns work per line.
        await client.query(
            `INSERT INTO sale_items (sale_id, product_id, quantity, price_at_sale, cost_at_sale, store_id, tax_class, est_cost_at_sale, sold_as)
             SELECT $1, v.product_id, v.quantity, v.price, v.cost, $2, v.tax_class, v.est, v.sold_as
               FROM unnest($3::text[], $4::numeric[], $5::numeric[], $6::numeric[], $7::text[], $8::numeric[], $9::text[])
                    AS v(product_id, quantity, price, cost, tax_class, est, sold_as)`,
            [
                transactionId, storeId,
                saleData.cart.map(i => String(i.productId)),
                saleData.cart.map(i => Number(i.quantity)),
                saleData.cart.map(i => Number(i.price)),
                saleData.cart.map(i => Number(i.costPrice) || 0),
                saleData.cart.map(i => toTaxClass(classes.get(String(i.productId)))),
                saleData.cart.map(i => estCost.get(i) ?? null),
                // "3 × Carton (24) + 5": how the customer asked for it, for the receipt.
                saleData.cart.map(i => (typeof i.soldAs === 'string' && i.soldAs.trim().slice(0, 120)) || null),
            ],
        );

        // Stock moves per PRODUCT, not per line: the same item on two lines
        // must come off twice, and an UPDATE … FROM applies one joined row
        // only once — so quantities are summed first. Decremented RELATIVELY
        // (`stock - qty`) so concurrent sales compose instead of overwriting.
        const qtyByProduct = new Map<string, number>();
        for (const item of saleData.cart) {
            const id = String(item.productId);
            if (!tracks(id)) continue;
            qtyByProduct.set(id, (qtyByProduct.get(id) || 0) + Number(item.quantity));
        }
        const stockIds = [...qtyByProduct.keys()].sort();
        const ranLow: { id: string; reorderPoint: number }[] = [];
        if (stockIds.length) {
            const moved = await client.query(
                `UPDATE products p SET stock = p.stock - v.qty
                   FROM unnest($1::text[], $2::numeric[]) AS v(id, qty)
                  WHERE p.id = v.id AND p.store_id = $3
                  RETURNING p.id, p.stock`,
                [stockIds, stockIds.map(id => qtyByProduct.get(id)), storeId],
            );
            for (const row of moved.rows) {
                const product = productMap.get(row.id);
                const newStock = parseFloat(row.stock);
                const reorderPoint = thresholdFor(product?.reorder_point, product?.store_threshold);
                if (product && justRanLow(newStock + qtyByProduct.get(row.id)!, newStock, reorderPoint)) {
                    ranLow.push({ id: row.id, reorderPoint });
                }
            }

            // Expiring lines sell from the batch that expires first (FEFO).
            // One lookup finds which of these products have batches at all;
            // only those pay for the per-batch walk.
            const batched = await client.query(
                `SELECT DISTINCT product_id FROM product_batches
                  WHERE store_id = $1 AND product_id = ANY($2::text[]) AND qty_remaining > 0`,
                [storeId, stockIds],
            );
            for (const id of batched.rows.map((r: any) => String(r.product_id)).sort()) {
                const taken = await consumeFefo(client, storeId, id, qtyByProduct.get(id)!);
                await recordBatchUse(client, storeId, transactionId, id, taken);
            }
        }

        const finalPayments = [] as any[];
        // Checked with Lenco before the transaction opened; spent here.
        await claimGatewayPayments(client, storeId, transactionId, gatewayUses);
        for (const payment of tenders) {
            await applyExchangeCredit(client, storeId, payment);
            const paymentId = generateId('pay');
            const pResult = await client.query(
                'INSERT INTO payments(id, sale_id, date, amount, method, reference, store_id, cash_session_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *',
                [paymentId, transactionId, timestamp, payment.amount, payment.method, payment.reference, storeId, cashSessionId]
            );
            finalPayments.push(pResult.rows[0]);
        }

        if (saleData.customerId) {
            let balanceUpdateQuery = 'UPDATE customers SET ';
            const updates: string[] = [];
            const params: any[] = [];
            if (saleData.storeCreditUsed && saleData.storeCreditUsed > 0) {
                // Taken only if it is still there. Two tills could each read
                // the same balance and both spend it, leaving it below zero.
                const spent = await client.query(
                    `UPDATE customers SET store_credit = store_credit - $1
                      WHERE id = $2 AND store_id = $3 AND store_credit >= $1 - 0.005 RETURNING id`,
                    [saleData.storeCreditUsed, saleData.customerId, storeId],
                );
                if (!spent.rowCount) throw new CreditSpentError(CREDIT_SPENT);
            }
            if (saleData.paymentStatus !== 'paid') {
                const amountPaid = Number(saleData.amountPaid || 0);
                const unpaidAmount = Number(saleData.total) - amountPaid;
                if (unpaidAmount > 0.001) {
                    params.push(unpaidAmount);
                    updates.push(`account_balance = account_balance + $${params.length}`);
                }
            }
            if (updates.length > 0) {
                params.push(saleData.customerId);
                params.push(storeId);
                balanceUpdateQuery += updates.join(', ') + ` WHERE id = $${params.length - 1} AND store_id = $${params.length}`;
                await client.query(balanceUpdateQuery, params);
            }
        }

        await auditService.log(req.user!, 'Sale Created', `Transaction ID: ${transactionId}, Total: ${Number(saleData.total).toFixed(2)}${ageMs > 24 * 60 * 60 * 1000 ? `, dated ${timestamp.slice(0, 10)}` : ''}${seller.id !== req.user?.id ? `, rung up by ${seller.name}` : ''}`, client);
        await accountingService.recordSale(toCamelCase({ ...newSale, cart: saleData.cart }), client, storeId);

        // Loyalty points are earned here, at the rate in force right now, so a
        // later rate change can't re-price what this customer was told they
        // have. Inside the sale's transaction: points and the sale land
        // together or not at all. Backdated sales earn against their own date.
        if (saleData.customerId) {
            await awardPointsForSale({
                storeId,
                customerId: saleData.customerId,
                saleId: transactionId,
                total: Number(newSale.total),
                earnedAt: timestamp,
            }, client);
        }

        await client.query('COMMIT');

        // ZRA Smart Invoice. AFTER the commit, deliberately: the sale is the
        // shop's record of trade and must not roll back because a tax queue
        // misbehaved. A shop with ZRA switched off feels nothing here.
        // The cashier's name comes off the sale row itself (`attended_by`,
        // stamped from the authenticated user above), so the filing says the
        // same thing the receipt does.
        void queueSaleForZra(storeId, transactionId);

        const saleResponse = toCamelCase({
            ...newSale,
            customer_name: resolvedCustomerName || null,
            customer_phone: saleData.customerPhone || null,
            cart: saleData.cart,
            payments: finalPayments
        });

        // Broadcast to store room for real-time updates (in-process, instant).
        try {
            SocketService.getInstance()?.emitToStore(storeId, 'new_sale', saleResponse);
        } catch (socketError) {
            console.error('Failed to broadcast new sale via socket:', socketError);
        }

        // The till gets its answer now. Everything below talks to other
        // services (push, email) and none of it changes the sale, so the
        // cashier no longer waits on it — the next customer is already being
        // served while these go out.
        res.status(201).json(saleResponse);

        const customerId = saleData.customerId;
        const saleTotal = Number(saleData.total);
        setImmediate(() => {
            void (async () => {
                const { pushService } = await import('../services/push.service');

                try {
                    const wanted = await tellRanLow(storeId, ranLow.map(l => l.id), ['admin', 'inventory_manager', 'staff']);
                    for (const item of wanted) {
                        await notifyStoreOwner('LOW_STOCK_ALERT', storeId, {
                            productName: item.name,
                            currentStock: item.stock,
                            reorderPoint: ranLow.find(l => l.id === item.id)!.reorderPoint,
                        });
                    }
                } catch (e) { console.error('Low stock notification failed', e); }

                try {
                    await pushService.sendToStore(storeId, {
                        title: 'New Sale Created! 💰',
                        body: `Transaction ${transactionId} for ${saleTotal.toFixed(2)}`,
                        url: `/sales/history`,
                    }, ['admin', 'staff', 'superadmin']);
                } catch (pushError) {
                    console.error('Failed to send push notification for new sale:', pushError);
                }

                // Order confirmation email to the customer (configurable engine).
                if (customerId) {
                    try {
                        const [customerResult, settingsRes2] = await Promise.all([
                            db.query('SELECT email, name FROM customers WHERE id = $1 AND store_id = $2', [customerId, storeId]),
                            db.query('SELECT name, currency FROM store_settings WHERE store_id = $1', [storeId]),
                        ]);
                        if (customerResult.rowCount && customerResult.rows[0].email) {
                            const customer = customerResult.rows[0];
                            await sendTemplatedEmail('ORDER_CONFIRMATION', customer.email, {
                                storeName: settingsRes2.rows[0]?.name || 'your store',
                                currency: settingsRes2.rows[0]?.currency?.symbol || 'K',
                                userName: customer.name || 'Customer',
                                transactionId,
                                total: saleTotal,
                            });
                        }
                    } catch (emailError) {
                        console.error('Failed to trigger order confirmation email:', emailError);
                    }
                }
            })().catch(e => console.error('Post-sale notifications failed', e));
        });
        return;


    } catch (error: any) {
        await client?.query('ROLLBACK');
        // A client-supplied transactionId that already exists means this sale
        // was already recorded (e.g. a retry whose idempotency cache expired) —
        // signal "already there" rather than a retryable server failure.
        if (alreadyRecorded(error)) {
            return res.status(409).json({ message: 'This sale has already been recorded — it was not rung up twice.', transactionId, code: 'ALREADY_RECORDED' });
        }
        if (sendGatewayError(res, error)) return;
        // Both are worth another try from an offline queue: the balance is read
        // again, and the return an exchange belongs to may be right behind it.
        if (error instanceof CreditSpentError) {
            return res.status(ageMs < LIVE_SALE_MS ? 400 : 503).json({ message: error.message, code: 'STORE_CREDIT_CHANGED' });
        }
        if (error instanceof ExchangeCreditError) {
            return res.status(503).json({ message: error.message, code: 'EXCHANGE_CREDIT_UNMATCHED' });
        }
        if (sendIfBooksLocked(res, error)) return;
        console.error('Error creating sale:', error);
        res.status(500).json({ message: 'Failed to create sale' });
    } finally {
        client?.release();
    }
};

/**
 * Book a payment against one invoice, inside the caller's transaction.
 *
 * The one place that does it — a single invoice payment (recordPayment) and a
 * customer paying several invoices at once (receiveCustomerPayment) post
 * exactly the same rows and journal. `sale` must be a row read FOR UPDATE.
 * Returns the updated sale row.
 */
export const applyInvoicePayment = async (
    client: any,
    storeId: string,
    sale: any,
    payment: { amount: number; date: string; method?: string; reference?: string; cashSessionId?: string | null },
    user: any,
) => {
    // Paying with store credit spends the customer's store credit — the
    // sub-ledger of the Store Credit Payable account the journal debits. It
    // used to move the ledger and leave the customer's credit untouched, so
    // the same credit could be spent again, and with no check that they had
    // any. Refused when they do not have enough.
    if (String(payment.method || '').toLowerCase() === 'store_credit') {
        if (!sale.customer_id) throw new PostingInputError('Store credit belongs to a customer, and this invoice has none.');
        const spent = await client.query(
            `UPDATE customers SET store_credit = store_credit - $1
              WHERE id = $2 AND store_id = $3 AND store_credit >= $1 - 0.005
              RETURNING store_credit`,
            [payment.amount, sale.customer_id, storeId],
        );
        if (!spent.rowCount) throw new PostingInputError('The customer does not have that much store credit.');
        payment = { ...payment, method: 'store_credit' };
    }

    const newAmountPaid = round2(Number(sale.amount_paid) + Number(payment.amount));
    // Settled once nothing is owed, counting goods returned on account. By the
    // original total, an invoice with a return on it could never be finished.
    const returned = await returnedOnAccount(client, storeId, [sale.transaction_id]);
    const newPaymentStatus = owedOnSale({ ...sale, amount_paid: newAmountPaid }, returned) <= 0 ? 'paid' : 'partially_paid';

    await client.query(
        // The till that TOOK the money, which is rarely the one that made the sale.
        'INSERT INTO payments(id, sale_id, date, amount, method, reference, store_id, cash_session_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        [generateId('pay'), sale.transaction_id, payment.date, payment.amount, payment.method, payment.reference, storeId, payment.cashSessionId ?? null]
    );
    const updated = await client.query(
        'UPDATE sales SET amount_paid = $1, payment_status = $2 WHERE transaction_id = $3 AND store_id = $4 RETURNING *',
        [newAmountPaid, newPaymentStatus, sale.transaction_id, storeId]
    );
    if (sale.customer_id) {
        await client.query(
            'UPDATE customers SET account_balance = account_balance - $1 WHERE id = $2 AND store_id = $3',
            [payment.amount, sale.customer_id, storeId]
        );
    }
    await auditService.log(user, 'Payment Recorded', `For Invoice ${sale.transaction_id}, Amount: ${Number(payment.amount).toFixed(2)}`, client);
    await accountingService.recordCustomerPayment(toCamelCase(sale), { ...payment, id: '' } as any, client, storeId);
    return updated.rows[0];
};

/**
 * What a payment on an invoice needs before its transaction opens: the till
 * taking it, and Lenco's word if it was an automatic payment. Null once it has
 * answered the request itself.
 */
const checkInvoicePayment = async (
    req: express.Request, res: express.Response, storeId: string, amount: number, reference: unknown, method: unknown,
) => {
    try {
        const gatewayUses = await verifyGatewayPayments(storeId, [{ amount, reference: reference as string }]);
        return { gatewayUses, cashSessionId: await tillFor(storeId, req.user, isCashMethod(method as string)) };
    } catch (e) {
        if (sendGatewayError(res, e)) return null;
        console.error('Could not check a payment:', e);
        res.status(500).json({ message: 'Failed to record payment' });
        return null;
    }
};

/**
 * A customer pays an amount toward everything they owe; it settles their
 * oldest invoices first (earliest due date, then earliest sale).
 *
 * Before this, a customer with five open invoices paying one lump sum meant
 * five separate "Record payment" rounds with the money split by hand.
 * All-or-nothing: one transaction, every invoice locked while it is applied.
 *
 * `saleIds` limits it to those invoices: what the cashier was shown is what the
 * money settles, even if another sale was added meanwhile.
 */
export const receiveCustomerPayment = async (req: express.Request, res: express.Response) => {
    const { id: customerId } = req.params;
    const amount = round2(Number(req.body?.amount) || 0);
    const date = req.body?.date || new Date().toISOString();
    const method = req.body?.method;
    const reference = req.body?.reference;
    const saleIds = Array.isArray(req.body?.saleIds) && req.body.saleIds.length ? req.body.saleIds.map(String) : null;
    if (!(amount > 0)) return res.status(400).json({ message: 'A payment amount greater than zero is required.' });

    const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
    if (!storeId) return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });

    const checked = await checkInvoicePayment(req, res, storeId, amount, reference, method);
    if (!checked) return;
    const { cashSessionId, gatewayUses } = checked;

    const client = await db._pool.connect();
    try {
        await client.query('BEGIN');
        const cust = await client.query('SELECT id, name FROM customers WHERE id = $1 AND store_id = $2', [customerId, storeId]);
        if (!cust.rowCount) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Customer not found' });
        }
        const open = await client.query(
            `SELECT * FROM sales
              WHERE customer_id = $1 AND store_id = $2 AND payment_status <> 'paid'
                AND total - amount_paid > 0.004
                AND ${notCancelledFor('')}
                AND ($3::text[] IS NULL OR transaction_id = ANY($3))
              ORDER BY due_date NULLS LAST, "timestamp"
              FOR UPDATE`,
            [customerId, storeId, saleIds],
        );
        const returned = await returnedOnAccount(client, storeId, open.rows.map((s: any) => s.transaction_id));
        const owed = round2(open.rows.reduce((a: number, s: any) => a + owedOnSale(s, returned), 0));
        if (owed <= 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: `${cust.rows[0].name} has no unpaid invoices.` });
        }
        if (amount > owed + 0.005) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: `That is more than ${cust.rows[0].name} owes (${owed.toFixed(2)}).` });
        }

        let left = amount;
        const applied: { saleId: string; amount: number; fullyPaid: boolean }[] = [];
        for (const sale of open.rows) {
            if (left <= 0.004) break;
            const due = owedOnSale(sale, returned);
            const take = Math.min(due, round2(left));
            if (take <= 0) continue;
            const updated = await applyInvoicePayment(client, storeId, sale, { amount: take, date, method, reference, cashSessionId }, req.user!);
            applied.push({ saleId: sale.transaction_id, amount: take, fullyPaid: updated.payment_status === 'paid' });
            left = round2(left - take);
        }

        // One payment, however many invoices it settles.
        await claimGatewayPayments(client, storeId, applied[0].saleId, gatewayUses);
        await client.query('COMMIT');
        res.status(200).json({ applied, remainingOwed: round2(owed - amount) });
    } catch (error: any) {
        await client.query('ROLLBACK');
        if (sendGatewayError(res, error)) return;
        console.error('Error receiving customer payment:', error);
        if (sendIfBooksLocked(res, error)) return;
        if (error instanceof PostingInputError) return res.status(400).json({ message: error.message });
        res.status(500).json({ message: 'Failed to record payment', error: error.message });
    } finally {
        client.release();
    }
};

export const recordPayment = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;
    const paymentData: Omit<Payment, 'id'> = req.body;

    // `payments.date` is NOT NULL, and a caller settling an invoice has no
    // reason to send one — the payment is happening now. Without this default
    // the insert failed with a raw constraint violation and the money was never
    // recorded, leaving the customer still owing the full amount.
    if (!paymentData.date) {
        paymentData.date = new Date().toISOString();
    }
    if (!(Number(paymentData.amount) > 0)) {
        return res.status(400).json({ message: 'A payment amount greater than zero is required.' });
    }

    // Enforce tenant context
    const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
    if (!storeId) {
        return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
    }

    const checked = await checkInvoicePayment(req, res, storeId, Number(paymentData.amount), paymentData.reference, paymentData.method);
    if (!checked) return;

    const client = await db._pool.connect();
    try {
        await client.query('BEGIN');

        // Locked, so two payments on the same invoice cannot both pass the
        // remaining-balance check below.
        const saleResult = await client.query('SELECT * FROM sales WHERE transaction_id = $1 AND store_id = $2 FOR UPDATE', [id, storeId]);
        if (saleResult.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Sale not found' });
        }
        const sale = saleResult.rows[0];
        if (sale.fulfillment_status === 'cancelled') {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'This sale was cancelled, so nothing is owed on it.' });
        }

        const remainingCents = Math.round(owedOnSale(sale, await returnedOnAccount(client, storeId, [id])) * 100);
        const paymentCents = Math.round(paymentData.amount * 100);

        // Block payments when invoice is already fully paid
        if (remainingCents <= 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'Invoice is already fully paid. No additional payments are allowed.' });
        }
        // Prevent overpayments beyond the remaining balance (allowing for cent rounding)
        if (paymentCents > remainingCents) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: `Payment exceeds remaining balance. Remaining due is ${(remainingCents / 100).toFixed(2)}.` });
        }

        const updatedSale = await applyInvoicePayment(client, storeId, sale, {
            amount: Number(paymentData.amount),
            date: paymentData.date,
            method: paymentData.method,
            reference: paymentData.reference,
            cashSessionId: checked.cashSessionId,
        }, req.user!);
        await claimGatewayPayments(client, storeId, id, checked.gatewayUses);

        await client.query('COMMIT');
        res.status(200).json(toCamelCase(updatedSale));

    } catch (error: any) {
        await client.query('ROLLBACK');
        if (sendGatewayError(res, error)) return;
        console.error('Error recording payment:', error);
        if (sendIfBooksLocked(res, error)) return;
        if (error instanceof PostingInputError) return res.status(400).json({ message: error.message });
        res.status(500).json({ message: 'Failed to record payment', error: error.message });
    } finally {
        client.release();
    }
};

/**
 * Correct the DATE of an existing sale — nothing else.
 *
 * A store typing up paper books gets the day wrong, or rings a sale on the
 * following morning. Moving the sale means moving everything that reports off
 * it, or the figures disagree: the sale row itself, the payment rows that were
 * stamped when it was rung, and the journal entry behind the books. All three
 * move in one transaction, so a report can never see a half-moved sale.
 *
 * Deliberately narrow: totals, lines, payment method and customer are all left
 * alone. Re-pricing a historical sale is a different (and much riskier) feature.
 */
export const updateSaleDate = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;
    const { timestamp } = req.body as { timestamp?: string };

    const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
    if (!storeId) {
        return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
    }

    // Same window the create path trusts: up to three years back for book
    // catch-up, never the future.
    const nowMs = Date.now();
    const parsedMs = Date.parse(String(timestamp || ''));
    if (!Number.isFinite(parsedMs)) {
        return res.status(400).json({ message: 'A valid date is required.' });
    }
    if (parsedMs > nowMs + 5 * 60 * 1000) {
        return res.status(400).json({ message: 'A sale cannot be dated in the future.' });
    }
    if (parsedMs < nowMs - 3 * 365 * 24 * 60 * 60 * 1000) {
        return res.status(400).json({ message: 'That date is more than three years ago.' });
    }
    const nextTimestamp = new Date(parsedMs).toISOString();

    const client = await db._pool.connect();
    try {
        await client.query('BEGIN');

        const existing = await client.query(
            'SELECT transaction_id, "timestamp" FROM sales WHERE transaction_id = $1 AND store_id = $2 FOR UPDATE',
            [id, storeId],
        );
        if (existing.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Sale not found' });
        }
        const previousTimestamp = new Date(existing.rows[0].timestamp).toISOString();

        // A closed period stays closed in both directions: a sale may not be
        // moved out of one (its figures were finalised with it in) nor into
        // one. This edits the journal's date directly, so it must make the
        // check the posting engine would have made.
        await accountingService.assertOpenPeriod(storeId, previousTimestamp, client);
        await accountingService.assertOpenPeriod(storeId, nextTimestamp, client);

        // Payments FIRST, and matched against the sale's stored timestamp rather
        // than a round-tripped string: a JS Date carries milliseconds, the column
        // can hold microseconds, so comparing to `previousTimestamp` would match
        // nothing for any sale whose time came from the database.
        // Only the payments taken AT the sale move with it — a part-payment
        // collected later has its own date and keeps it.
        await client.query(
            `UPDATE payments SET date = $1
             WHERE sale_id = $2 AND store_id = $3
               AND date = (SELECT "timestamp" FROM sales WHERE transaction_id = $2 AND store_id = $3)`,
            [nextTimestamp, id, storeId],
        );

        // The books follow the sale, otherwise the P&L and cash-flow reports
        // (which read journal_entries.date) would still show the old day.
        // Only the sale's own entry, dated with the sale: a later cancellation
        // (same source id) happened when it happened and stays there.
        await client.query(
            `UPDATE journal_entries SET date = $1
             WHERE store_id = $2 AND source_type = 'sale' AND source_id = $3
               AND date = (SELECT "timestamp" FROM sales WHERE transaction_id = $3 AND store_id = $2)`,
            [nextTimestamp, storeId, id],
        );

        // Points earned BY the sale are dated with it (a backdated sale earns
        // against its own date), so the customer's points history moves too.
        // Points clawed back by a later return keep the return's date.
        await client.query(
            `UPDATE loyalty_points SET earned_at = $1
             WHERE store_id = $2 AND sale_id = $3 AND reason IN ('sale','backfill')
               AND earned_at = (SELECT "timestamp" FROM sales WHERE transaction_id = $3 AND store_id = $2)`,
            [nextTimestamp, storeId, id],
        );

        await client.query(
            // A due date can never be before the sale it belongs to.
            `UPDATE sales SET "timestamp" = $1,
                    due_date = CASE WHEN due_date < DATE($1::timestamptz) THEN DATE($1::timestamptz) ELSE due_date END
              WHERE transaction_id = $2 AND store_id = $3`,
            [nextTimestamp, id, storeId],
        );

        const updated = await client.query(
            'SELECT * FROM sales WHERE transaction_id = $1 AND store_id = $2',
            [id, storeId],
        );

        await client.query('COMMIT');

        await auditService.log(
            req.user!,
            'Sale Date Changed',
            `Sale: ${id} | From: ${previousTimestamp} To: ${nextTimestamp}`,
        );

        return res.status(200).json(toCamelCase(updated.rows[0]));
    } catch (error) {
        await client.query('ROLLBACK');
        if (sendIfBooksLocked(res, error)) return;
        console.error(`Error updating date for sale ${id}:`, error);
        return res.status(500).json({ message: 'Error updating the sale date' });
    } finally {
        client.release();
    }
};

class CancelApprovalError extends Error {
    constructor(message: string, public amount: number) { super(message); }
}

/**
 * Cancelling a sale that was paid for hands the money back, so it answers to
 * the same limit as a refund. It used to be the way round it: a refund the
 * till refused went through at once as a cancel.
 *
 * What counts is what the cancel gives up: money and store credit returned,
 * and a debt written off on goods that already left. An online order nobody has
 * paid for or collected gives up nothing, so staff can still clear those.
 */
const approveCancelRefund = async (client: PoolClient, req: express.Request, storeId: string, id: string) => {
    if (canSelfAuthorize(req.user?.role)) return;
    const sale = (await client.query(
        'SELECT fulfillment_status, refund_status FROM sales WHERE transaction_id = $1 AND store_id = $2 FOR UPDATE',
        [id, storeId],
    )).rows[0];
    // Missing, cancelled or fully returned: cancelSaleInTx explains each.
    if (!sale || sale.fulfillment_status === 'cancelled' || sale.refund_status === 'returned') return;

    const left = await accountingService.saleRemainder(id, storeId, client);
    const goodsLeft = !['pending', 'accepted'].includes(sale.fulfillment_status);
    const amount = round2(left.money + left.storeCredit + (goodsLeft ? left.ar : 0));
    // With what returns on this sale already gave back unapproved, so the last
    // part of a split refund cannot go out as a cancel.
    const before = (await client.query(
        'SELECT COALESCE(SUM(refund_amount), 0) AS n FROM returns WHERE original_sale_id = $1 AND store_id = $2 AND approved_by IS NULL',
        [id, storeId],
    )).rows[0];
    if (amount <= 0 || !requiresOverride('refund', round2(amount + Number(before.n)), await loadThresholds(storeId))) return;
    try {
        const { authorizedBy } = await consumeOverride({
            overrideId: req.body?.overrideId, storeId, action: 'refund', amount,
        });
        await auditService.log(
            req.user!, 'Refund Override Used',
            `Cancelled ${id}, giving back ${amount.toFixed(2)}, approved by ${authorizedBy}`, client,
        );
    } catch (e) {
        if (e instanceof OverrideError) throw new CancelApprovalError(e.message, amount);
        throw e;
    }
};

export const updateFulfillmentStatus = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;
    const { status } = req.body; // pending, fulfilled, shipped, cancelled

    const validStatuses = ['pending', 'accepted', 'fulfilled', 'shipped', 'cancelled'];
    if (!validStatuses.includes(status)) {
        return res.status(400).json({ message: 'That isn’t a status an order can be set to.' });
    }

    // Enforce tenant context
    const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
    if (!storeId) {
        return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
    }

    const client = await db._pool.connect();
    try {
        await client.query('BEGIN');
        let previous: string;
        let row: any;
        if (status === 'cancelled') {
            await approveCancelRefund(client, req, storeId, id);
            // One cancel for every caller: locks the sale, refuses one that is
            // fully returned, and reverses only what its returns left.
            const done = await cancelSaleInTx(client, storeId, id, {
                userId: req.user?.id, cashSessionId: await findOpenSessionId(storeId, req.user?.id),
            });
            previous = done.before.fulfillmentStatus;
            row = done.after;
        } else {
            const cur = await client.query('SELECT fulfillment_status FROM sales WHERE transaction_id = $1 AND store_id = $2 FOR UPDATE', [id, storeId]);
            if (!cur.rowCount) {
                await client.query('ROLLBACK');
                return res.status(404).json({ message: 'Sale not found' });
            }
            previous = cur.rows[0].fulfillment_status;
            if (previous === 'cancelled') {
                await client.query('ROLLBACK');
                return res.status(400).json({ message: 'Order is already cancelled' });
            }
            row = (await client.query(
                'UPDATE sales SET fulfillment_status = $1 WHERE transaction_id = $2 AND store_id = $3 RETURNING *',
                [status, id, storeId]
            )).rows[0];
        }

        await auditService.log(
            req.user!,
            'Update Order Status',
            `Transaction ${id} status changed from ${previous} to ${status}`,
            client
        );

        await client.query('COMMIT');
        if (status === 'cancelled') void queueCancelForZra(storeId, id);
        res.json(toCamelCase(row));
    } catch (error: any) {
        await client.query('ROLLBACK').catch(() => {});
        if (error instanceof CancelApprovalError) {
            return res.status(403).json({ message: error.message, requiresOverride: 'refund', amount: error.amount });
        }
        if (error instanceof CancelRefusedError) return res.status(error.status).json({ message: error.message, code: error.code });
        if (sendIfBooksLocked(res, error)) return;
        console.error('Error updating fulfillment status:', error);
        res.status(500).json({ message: 'Error updating status' });
    } finally {
        client.release();
    }
};

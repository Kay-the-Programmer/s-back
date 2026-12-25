import express from 'express';
import db from '../db_client';
import { Return, Sale, Product, StoreSettings } from '../types';
import { generateId, toCamelCase } from '../utils/helpers';
import { auditService } from '../services/audit.service';
import { accountingService, sendIfBooksLocked } from '../services/accounting.service';
import { tillFor } from '../services/cash-session.service';
import { isCashMethod } from '../services/payment-methods';
import { reversePointsForReturn } from '../services/loyalty.service';
import { allocateReturn, computeRefund } from '../services/refund';
import { restoreBatches } from '../services/inventory-depth.service';
import { queueRefundForZra } from '../services/zra/enqueueSale';

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
import { requiresOverride } from '../services/override-rules';
import {
    OverrideError,
    canSelfAuthorize,
    consumeOverride,
    loadThresholds,
} from '../services/override.service';

export const getReturns = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
        if (!storeId) {
            return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
        }
        const result = await db.query(`
            SELECT r.*, COALESCE(json_agg(ri.*) FILTER (WHERE ri.id IS NOT NULL), '[]') as "returnedItems"
            FROM returns r
                     LEFT JOIN return_items ri ON r.id = ri.return_id
            WHERE r.store_id = $1
            GROUP BY r.id, r.timestamp
            ORDER BY r.timestamp DESC
            LIMIT 500
        `, [storeId]);
        res.status(200).json(toCamelCase(result.rows));
    } catch (error) {
        console.error('Error fetching returns:', error);
        res.status(500).json({ message: 'Error fetching returns' });
    }
};

export const createReturn = async (req: express.Request, res: express.Response) => {
    const returnData: Omit<Return, 'id' | 'timestamp'> = req.body;
    // refundAmount from the client is ignored: the server works it out below.
    const { originalSaleId, returnedItems, refundMethod } = returnData;
    // On an exchange, part of the refund is settled in replacement goods rather
    // than money. Recording how much keeps 'cash paid out' derivable
    // (refund_amount - exchange_credit_applied) instead of guessed.
    const exchangeCreditApplied = Math.max(0, Number((returnData as any).exchangeCreditApplied) || 0);
    const id = generateId('ret');
    const timestamp = new Date().toISOString();

    const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
    if (!storeId) {
        return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
    }
    if (!Array.isArray(returnedItems) || returnedItems.length === 0) {
        return res.status(400).json({ message: 'Choose at least one item to return.' });
    }

    const client = await db._pool.connect();
    try {
        await client.query('BEGIN');

        // The sale row is LOCKED for the rest of this transaction. Every check
        // below — what is left to return, what has been refunded, whether the
        // sale was cancelled — reads under the lock, so two returns of the same
        // goods (two tills, a double tap, a retry) run one after the other and
        // the second sees what the first took. Without it three simultaneous
        // full returns each passed and refunded the sale three times.
        const saleResult = await client.query('SELECT * FROM sales WHERE transaction_id = $1 AND store_id = $2 FOR UPDATE', [originalSaleId, storeId]);
        if (saleResult.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Original sale not found' });
        }
        const originalSale = toCamelCase(saleResult.rows[0]);
        if (originalSale.fulfillmentStatus === 'cancelled') {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'This sale was cancelled — its goods and money were already reversed, so there is nothing to return.' });
        }

        // 0. Validate against the original sale — a return can never exceed what
        // was sold (per line).
        const soldRows = await client.query(
            `SELECT si.id, si.product_id, si.price_at_sale, si.quantity, si.returned_quantity, si.tax_class, p.name
               FROM sale_items si LEFT JOIN products p ON p.id = si.product_id AND p.store_id = si.store_id
              WHERE si.sale_id = $1 AND si.store_id = $2
              ORDER BY si.id`,
            [originalSaleId, storeId],
        );
        const soldLines = soldRows.rows.map((r: any) => ({
            productId: r.product_id,
            price: Number(r.price_at_sale) || 0,
            quantity: Number(r.quantity) || 0,
            returned: Number(r.returned_quantity) || 0,
            taxClass: r.tax_class,
        }));
        const wanted = returnedItems.map((i: any) => ({
            productId: i.productId, quantity: Number(i.quantity) || 0,
            ...(Number.isFinite(Number(i.price)) && i.price != null ? { price: Number(i.price) } : {}),
        }));
        // All of a product's returned lines are counted TOGETHER against all of
        // its sold lines.
        const { taken, short } = allocateReturn(soldLines, wanted);
        for (const item of returnedItems) {
            const si = soldRows.rows.find((r: any) => r.product_id === item.productId);
            if (!si || !(Number(item.quantity) > 0) || short.has(item.productId)) {
                const remainingQty = soldLines.filter((l: any) => l.productId === item.productId)
                    .reduce((a: number, l: any) => a + Math.max(0, l.quantity - l.returned), 0);
                const asked = wanted.filter(w => w.productId === item.productId).reduce((a, w) => a + w.quantity, 0);
                await client.query('ROLLBACK');
                return res.status(400).json({
                    message: `Cannot return ${asked} × ${item.productName || si?.name || item.productId}: only ${remainingQty} eligible for return on this sale.`
                });
            }
            // The receipt line needs a name; a till that omits it gets the
            // product's own rather than a failed return.
            if (!item.productName) item.productName = si.name || item.productId;
        }

        // How much to give back is the server's call, from the sale as it was
        // charged (services/refund). The goods were worth what the customer
        // paid in money AND in store credit, so the refund is worked out on
        // that gross figure — `sales.total` is net of store credit, and using
        // it refunded a store-credit sale short.
        const prior = await client.query(
            `SELECT COALESCE(SUM(refund_amount), 0) AS refunded,
                    COALESCE(SUM(refund_amount) FILTER (WHERE approved_by IS NULL), 0) AS unapproved,
                    COALESCE(SUM(store_credit_restored), 0) AS sc,
                    COALESCE(SUM(refund_amount - store_credit_restored) FILTER (WHERE refund_method NOT IN ('on_account', 'accounts_receivable', 'store_credit') OR refund_method IS NULL), 0) AS money
               FROM returns WHERE original_sale_id = $1 AND store_id = $2`,
            [originalSaleId, storeId],
        );
        const alreadyRefunded = Number(prior.rows[0]?.refunded) || 0;
        const storeCreditUsed = Number(originalSale.storeCreditUsed) || 0;
        const grossTotal = round2(Number(originalSale.total) + storeCreditUsed);
        const rate = await client.query('SELECT tax_rate FROM store_settings WHERE store_id = $1', [storeId]);
        let breakdown = originalSale.taxBreakdown;
        if (typeof breakdown === 'string') { try { breakdown = JSON.parse(breakdown); } catch { breakdown = null; } }
        const refund = computeRefund(
            soldLines,
            wanted,
            {
                subtotal: Number(originalSale.subtotal) || 0,
                total: grossTotal,
                deliveryFee: Number(originalSale.deliveryFee) || 0,
                taxBreakdown: Array.isArray(breakdown) ? breakdown : null,
                alreadyRefunded,
            },
            Number(rate.rows[0]?.tax_rate) || 0,
        );
        const refundAmount = refund.amount;
        const refundTax = refund.tax;
        const refundSubtotal = refund.net;

        const refundable = grossTotal - alreadyRefunded;
        if (!(refundAmount >= 0) || refundAmount > refundable + 0.01) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                message: `Refund of ${refundAmount.toFixed(2)} exceeds the refundable balance of ${Math.max(0, refundable).toFixed(2)} for this sale.`
            });
        }

        // Split the refund. The part of the sale paid with store credit goes
        // back to store credit (in proportion); the rest goes by the method
        // the cashier chose.
        const scLeft = Math.max(0, round2(storeCreditUsed - (Number(prior.rows[0]?.sc) || 0)));
        const storeCreditRestored = Math.min(scLeft, grossTotal > 0 ? round2(refundAmount * storeCreditUsed / grossTotal) : 0);
        const methodPart = round2(refundAmount - storeCreditRestored);

        const isAccountMethod = refundMethod === 'accounts_receivable' || refundMethod === 'on_account';
        if ((isAccountMethod || refundMethod === 'store_credit' || storeCreditRestored > 0) && !originalSale.customerId) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'This refund needs a customer on the original sale.' });
        }
        if (!isAccountMethod && refundMethod !== 'store_credit') {
            // Money can only go back if money came in. On an invoice that was
            // never (or only partly) paid, handing cash over the counter paid
            // the customer for goods they had not paid for; the rest of the
            // refund belongs on their account instead.
            const moneyLeft = Math.max(0, round2(Number(originalSale.amountPaid) - (Number(prior.rows[0]?.money) || 0)));
            if (methodPart > moneyLeft + 0.01) {
                await client.query('ROLLBACK');
                return res.status(400).json({
                    message: `Only ${moneyLeft.toFixed(2)} was paid on this sale, so no more than that can be refunded in money. Credit the customer's account for the rest.`,
                    code: 'REFUND_EXCEEDS_PAID',
                    refundableInMoney: moneyLeft,
                });
            }
        }

        // A large refund is where a till leaks money: goods that never came back,
        // signed off by nobody. Past the store's limit it takes a manager, and the
        // approval names them in the audit log.
        let approvedBy: string | null = canSelfAuthorize(req.user?.role) ? (req.user?.name || req.user?.id || null) : null;
        if (!canSelfAuthorize(req.user?.role)) {
            // Counted with what this sale has already given back unapproved, or
            // one large refund could go out as several small ones.
            const runningTotal = round2((Number(prior.rows[0]?.unapproved) || 0) + refundAmount);
            const thresholds = await loadThresholds(storeId);
            if (requiresOverride('refund', runningTotal, thresholds)) {
                try {
                    const { authorizedBy } = await consumeOverride({
                        overrideId: (returnData as any).overrideId,
                        storeId,
                        action: 'refund',
                        amount: refundAmount,
                    });
                    approvedBy = authorizedBy;
                    await auditService.log(
                        req.user!,
                        'Refund Override Used',
                        `Refund of ${refundAmount.toFixed(2)} on ${originalSaleId}, approved by ${authorizedBy}`,
                    );
                } catch (e) {
                    if (e instanceof OverrideError) {
                        await client.query('ROLLBACK');
                        return res.status(403).json({
                            message: e.message,
                            requiresOverride: 'refund',
                            amount: refundAmount,
                        });
                    }
                    throw e;
                }
            }
        }

        // Attribute the refund to the till it was paid out of, so a cash
        // refund shows up as money that left the drawer rather than as a
        // shortage at closing time.
        const cashSessionId = await tillFor(storeId, req.user, isCashMethod(refundMethod));

        const returnResult = await client.query(
            // `processed_by_id` records WHO took the refund, the way
            // `sales.attended_by_id` records who took the sale.
            'INSERT INTO returns (id, original_sale_id, "timestamp", refund_amount, tax_amount, subtotal_amount, refund_method, exchange_credit_applied, store_id, cash_session_id, processed_by_id, store_credit_restored, approved_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *',
            [id, originalSaleId, timestamp, refundAmount, refundTax, refundSubtotal, refundMethod, Math.min(exchangeCreditApplied, methodPart), storeId, cashSessionId, req.user?.id || null, storeCreditRestored, approvedBy]
        );
        const newReturn = toCamelCase(returnResult.rows[0]);

        // 2. Process each returned item, line by line of the sale it came from
        for (const t of taken) {
            const item = returnedItems[t.item];
            const saleItemId = soldRows.rows[t.line].id;
            await client.query(
                'INSERT INTO return_items (return_id, product_id, product_name, quantity, reason, add_to_stock, store_id, sale_item_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
                // `add_to_stock` is NOT NULL; absent means "do not put it back",
                // the safe reading for goods that may be damaged.
                [id, item.productId, item.productName, t.quantity, item.reason,
                 item.addToStock === true, storeId, saleItemId]
            );

            // `AND track_stock` keeps the restore symmetrical with the sale.
            if (item.addToStock) {
                await client.query(
                    'UPDATE products SET stock = stock + $1 WHERE id = $2 AND store_id = $3 AND track_stock',
                    [t.quantity, item.productId, storeId]
                );
                await restoreBatches(client, storeId, originalSaleId, item.productId, t.quantity);
            }

            await client.query(
                'UPDATE sale_items SET returned_quantity = returned_quantity + $1 WHERE id = $2 AND store_id = $3',
                [t.quantity, saleItemId, storeId]
            );
        }

        // 3. The customer's own records move with the ledger.
        if (originalSale.customerId) {
            const scBack = round2(storeCreditRestored + (refundMethod === 'store_credit' ? methodPart : 0));
            if (scBack > 0) {
                await client.query('UPDATE customers SET store_credit = store_credit + $1 WHERE id = $2 AND store_id = $3', [scBack, originalSale.customerId, storeId]);
            }
            if (isAccountMethod && methodPart > 0) {
                await client.query('UPDATE customers SET account_balance = account_balance - $1 WHERE id = $2 AND store_id = $3', [methodPart, originalSale.customerId, storeId]);
            }
        }

        // 4. Update original sale's refund status
        const totalRefundedSum = round2(alreadyRefunded + refundAmount);
        const newStatus = totalRefundedSum >= grossTotal - 0.01 ? 'returned' : 'partially_returned';
        await client.query(
            "UPDATE sales SET refund_status = $1 WHERE transaction_id = $2 AND store_id = $3",
            [newStatus, originalSaleId, storeId]
        );

        // 5. Accounting and Auditing
        const cartResult = await client.query('SELECT * FROM sale_items WHERE sale_id = $1 AND store_id = $2', [originalSaleId, storeId]);
        const enrichedSale = { ...originalSale, cart: toCamelCase(cartResult.rows) };

        // Take back the loyalty points this refund corresponds to, at the rate
        // the sale earned them at — not today's, which may have changed since.
        if (originalSale.customerId) {
            await reversePointsForReturn({
                storeId,
                saleId: originalSaleId,
                returnId: id,
                refundAmount,
                saleTotal: grossTotal,
                returnedAt: timestamp,
            }, client);
        }

        await accountingService.recordReturn({ ...newReturn, returnedItems }, enrichedSale, client, storeId);
        await auditService.log(req.user!, 'Return Processed', `For Sale ID: ${originalSaleId}, Amount: ${refundAmount.toFixed(2)}`, client);

        await client.query('COMMIT');

        // Answer first; the till shows the confirmed amount from this reply.
        res.status(201).json({ ...newReturn, refundAmount, storeCreditRestored, returnedItems });

        // ZRA Smart Invoice: a refund is a credit note against the original
        // invoice, so it owes ZRA a filing of its own.
        void queueRefundForZra(storeId, id);

        // --- Push Notification for Return (fire-and-forget) ---
        void (async () => {
            try {
                const { pushService } = await import('../services/push.service');
                await pushService.sendToStore(storeId, {
                    title: 'Return Processed 🔙',
                    body: `Return of ${refundAmount.toFixed(2)} for Sale ID ${originalSaleId}.`,
                    url: `/returns`
                });
            } catch (pushErr) {
                console.error('Push failed for return:', pushErr);
            }
        })();

    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error creating return:', error);
        if (sendIfBooksLocked(res, error)) return;
        res.status(500).json({ message: 'Error processing return' });
    } finally {
        client.release();
    }
};
/**
 * Record how much of a refund was settled in replacement goods.
 *
 * The till only learns this once the replacement items have been rung up,
 * which is after the return itself is recorded — recording the return first is
 * deliberate, so goods handed back are never lost if the sale is abandoned.
 * This closes the loop: `refund_amount - exchange_credit_applied` is the cash
 * that actually left the drawer, so an end-of-shift count can be checked.
 *
 * Money is not moved here. The ledger already balances through the return and
 * the replacement sale; this only labels what the refund was settled with.
 *
 * The replacement sale now marks the return itself (services/exchange-credit),
 * so this mostly confirms what is already there. It still counts toward the
 * cash a till should hold, so a cashier may only report their own refund, and
 * only upwards: lowering it later would explain away missing cash.
 */
export const setExchangeCreditApplied = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;
    const applied = Number(req.body?.exchangeCreditApplied);

    const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
    if (!storeId) {
        return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
    }
    if (!Number.isFinite(applied) || applied < 0) {
        return res.status(400).json({ message: 'The exchange credit cannot be a negative amount.' });
    }

    try {
        const manager = canSelfAuthorize(req.user?.role);
        const result = await db.query(
            `UPDATE returns
                SET exchange_credit_applied = LEAST(
                        CASE WHEN $4 THEN $1::numeric ELSE GREATEST($1::numeric, exchange_credit_applied) END,
                        refund_amount - store_credit_restored)
              WHERE id = $2 AND store_id = $3 AND ($4 OR processed_by_id IS NULL OR processed_by_id = $5)
              RETURNING *`,
            [applied, id, storeId, manager, req.user?.id ?? null],
        );
        if (result.rowCount === 0) {
            const there = await db.query('SELECT 1 FROM returns WHERE id = $1 AND store_id = $2', [id, storeId]);
            return there.rowCount
                ? res.status(403).json({ message: 'Only the person who took this return, or a manager, can change it.' })
                : res.status(404).json({ message: 'Return not found' });
        }
        return res.status(200).json(toCamelCase(result.rows[0]));
    } catch (error) {
        console.error(`Error setting exchange credit for return ${id}:`, error);
        return res.status(500).json({ message: 'Error updating the return' });
    }
};

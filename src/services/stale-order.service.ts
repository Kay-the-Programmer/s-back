import db from '../db_client';
import { pushService } from './push.service';
import { cancelSaleInTx, CancelRefusedError } from './sale-cancel.service';

/**
 * Auto-cancel stale unpaid online orders.
 *
 * Online checkout decrements stock at order time (so the shop can't oversell),
 * but orders are pay-on-delivery — an abandoned/no-show order would otherwise
 * hold that stock hostage until the owner noticed and cancelled it by hand.
 * This job cancels `pending` + `unpaid` online orders older than
 * ONLINE_ORDER_EXPIRY_DAYS (default 3), restoring stock and reversing the
 * books exactly like a manual cancel in updateFulfillmentStatus.
 */
const EXPIRY_DAYS = Math.max(1, parseInt(process.env.ONLINE_ORDER_EXPIRY_DAYS || '3', 10) || 3);

const cancelStaleOrder = async (transactionId: string, storeId: string): Promise<boolean> => {
    const client = await (db as any)._pool.connect();
    try {
        await client.query('BEGIN');

        // Re-check inside the transaction — the owner may have fulfilled or
        // cancelled it between the batch scan and now.
        const cur = await client.query(
            'SELECT fulfillment_status, payment_status, customer_id FROM sales WHERE transaction_id = $1 AND store_id = $2 FOR UPDATE',
            [transactionId, storeId],
        );
        if (cur.rowCount === 0 || cur.rows[0].fulfillment_status !== 'pending' || cur.rows[0].payment_status !== 'unpaid') {
            await client.query('ROLLBACK');
            return false;
        }
        // The same cancel as the manual path: restock, customer balance,
        // points and the journal all reversed by what is left of the sale.
        let sale: any;
        try {
            sale = (await cancelSaleInTx(client, storeId, transactionId)).before;
        } catch (e) {
            if (e instanceof CancelRefusedError) { await client.query('ROLLBACK'); return false; }
            throw e;
        }

        await client.query('COMMIT');

        // Best-effort notifications after commit. The buyer notification goes
        // to the linked ACCOUNT (customers.user_id), not the store-scoped
        // customer id, which is not a user.
        try {
            await pushService.sendToStore(storeId, {
                title: 'Online order auto-cancelled',
                body: `Order ${transactionId} was unpaid for ${EXPIRY_DAYS}+ days — cancelled and stock restored.`,
                url: '/pos/history',
            }, ['admin', 'staff', 'superadmin']);
            if (sale.customerId) {
                const userRes = await db.query(
                    `SELECT COALESCE(c.user_id, u.id) AS uid
                     FROM customers c LEFT JOIN users u ON u.id = c.id
                     WHERE c.id = $1 AND c.store_id = $2`,
                    [sale.customerId, storeId]
                );
                const uid = userRes.rows[0]?.uid;
                if (uid) {
                    await pushService.sendToUsers([uid], {
                        title: 'Order cancelled',
                        body: `Your order ${transactionId} was cancelled because it stayed unpaid. You can order again anytime.`,
                        url: '/',
                    }, storeId);
                }
            }
        } catch (notifyErr) {
            console.error('[stale-orders] notification failed:', notifyErr);
        }

        return true;
    } catch (err) {
        await client.query('ROLLBACK').catch(() => { });
        throw err;
    } finally {
        client.release();
    }
};

export const runStaleOrderCleanup = async (): Promise<number> => {
    // Scan cheaply, then cancel each order in its own transaction so one
    // poison row can't wedge the whole batch.
    const stale = await db.query(
        `SELECT transaction_id, store_id FROM sales
         WHERE channel = 'online' AND fulfillment_status = 'pending' AND payment_status = 'unpaid'
           AND "timestamp"::timestamptz < NOW() - make_interval(days => $1)
         ORDER BY "timestamp" ASC
         LIMIT 200`,
        [EXPIRY_DAYS]
    );

    let cancelled = 0;
    for (const row of stale.rows) {
        try {
            if (await cancelStaleOrder(row.transaction_id, row.store_id)) cancelled++;
        } catch (err) {
            console.error(`[stale-orders] failed to cancel ${row.transaction_id}:`, err);
        }
    }
    if (cancelled > 0) {
        console.log(`[stale-orders] Auto-cancelled ${cancelled} unpaid online orders older than ${EXPIRY_DAYS} day(s).`);
    }
    return cancelled;
};

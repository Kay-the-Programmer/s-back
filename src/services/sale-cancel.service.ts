import { round2 } from '../utils/money';
import { toCamelCase } from '../utils/helpers';
import { accountingService } from './accounting.service';
import { voidPointsForSale } from './loyalty.service';
import { restoreBatches } from './inventory-depth.service';

type Q = { query: (text: string, params?: any[]) => Promise<any> };

/** A cancellation that must not go ahead; `status` is the HTTP answer. */
export class CancelRefusedError extends Error {
    constructor(message: string, public status: number, public code: string) { super(message); }
}

/**
 * Cancel a sale, inside the caller's transaction. The ONE cancel: the manual
 * "Cancel order" and the stale-online-order job both come here.
 *
 * The sale row is locked first, so a cancel and a return on the same sale run
 * one after the other. Then only what the returns left standing is reversed —
 * goods still out, revenue and tax still booked, and the settlement still
 * outstanding (owed on account first, then store credit, then money). A sale
 * already fully returned has nothing left to cancel and is refused.
 *
 * Before this, a cancel reversed the WHOLE sale regardless of its returns, and
 * a return could be taken on a cancelled sale: either order put the goods back
 * twice and paid the money out twice.
 *
 * `by` is who cancelled it and the till they had open: money given back leaves
 * THAT drawer, whichever one took it.
 */
export const cancelSaleInTx = async (
    client: Q, storeId: string, transactionId: string, by: { userId?: string; cashSessionId?: string | null } = {},
) => {
    const locked = await client.query('SELECT * FROM sales WHERE transaction_id = $1 AND store_id = $2 FOR UPDATE', [transactionId, storeId]);
    if (!locked.rowCount) throw new CancelRefusedError('Sale not found', 404, 'NOT_FOUND');
    const sale = toCamelCase(locked.rows[0]);
    if (sale.fulfillmentStatus === 'cancelled') {
        throw new CancelRefusedError('Order is already cancelled', 400, 'ALREADY_CANCELLED');
    }
    if (sale.refundStatus === 'returned') {
        throw new CancelRefusedError('Everything on this sale has already been returned and refunded — there is nothing left to cancel.', 409, 'FULLY_RETURNED');
    }

    const undone = await accountingService.voidSale(sale, client, storeId);

    // Goods still with the customer come back on the shelf; what was returned
    // already came back with the return. `AND track_stock` mirrors the sale:
    // an item that never left stock is not put back.
    for (const line of undone.lines) {
        if (!(line.quantity > 0)) continue;
        await client.query(
            'UPDATE products SET stock = stock + $1 WHERE id = $2 AND store_id = $3 AND track_stock',
            [line.quantity, line.productId, storeId],
        );
        await restoreBatches(client, storeId, transactionId, line.productId, line.quantity);
    }

    // The customer's records move by exactly what the ledger reversed.
    if (sale.customerId) {
        if (undone.ar > 0) {
            await client.query('UPDATE customers SET account_balance = account_balance - $1 WHERE id = $2 AND store_id = $3', [undone.ar, sale.customerId, storeId]);
        }
        if (undone.storeCredit > 0) {
            await client.query('UPDATE customers SET store_credit = store_credit + $1 WHERE id = $2 AND store_id = $3', [undone.storeCredit, sale.customerId, storeId]);
        }
    }

    // Goods went back on the shelf, so the points go back too.
    await voidPointsForSale({ storeId, saleId: transactionId }, client);

    await client.query(
        `INSERT INTO sale_cancellations (sale_id, store_id, cash_session_id, money, store_credit, owed, value, tax, lines, cancelled_by_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
            transactionId, storeId, by.cashSessionId ?? null, undone.money, undone.storeCredit, undone.ar,
            round2(undone.money + undone.storeCredit + undone.ar), undone.tax,
            JSON.stringify(undone.lines.filter((l: any) => l.quantity > 0).map((l: any) => ({ saleItemId: l.saleItemId, quantity: l.quantity }))),
            by.userId ?? null,
        ],
    );

    const updated = await client.query(
        `UPDATE sales SET fulfillment_status = 'cancelled', cancelled_at = NOW() WHERE transaction_id = $1 AND store_id = $2 RETURNING *`,
        [transactionId, storeId],
    );
    return { before: sale, after: updated.rows[0], undone };
};

import { round2 } from '../utils/money';
import { toCamelCase } from '../utils/helpers';
import { accountingService } from './accounting.service';
import { owedOnSale, returnedOnAccount } from './receivables';

type Q = { query: (text: string, params?: any[]) => Promise<any> };

/**
 * Credit a sale with money Lenco has CONFIRMED it collected, inside the
 * caller's transaction. Posts it like any other payment on an invoice.
 *
 * The webhook used to raise `sales.amount_paid` and stop there: no journal
 * (the money never reached Mobile Money, the debt never left Accounts
 * Receivable) and the customer still showed as owing it. Now the sale, the
 * customer's balance and the ledger move together.
 *
 * Never credits more than is still owed — a sale already settled at the till
 * (or by an earlier webhook) takes nothing, so a retried or duplicated
 * notification cannot pay a sale twice.
 */
export const creditVerifiedCollection = async (
    client: Q,
    c: { storeId: string; saleId: string; amount: number; reference: string; method?: string },
): Promise<{ credited: number; paymentStatus: string; amountPaid: number; total: number }> => {
    const r = await client.query('SELECT * FROM sales WHERE transaction_id = $1 AND store_id = $2 FOR UPDATE', [c.saleId, c.storeId]);
    if (!r.rowCount) throw new Error(`Sale ${c.saleId} not found`);
    const sale = r.rows[0];
    const returned = await returnedOnAccount(client, c.storeId, [c.saleId]);
    const owed = owedOnSale(sale, returned);
    const credited = Math.max(0, Math.min(round2(Number(c.amount)), owed));
    if (credited <= 0) {
        return { credited: 0, paymentStatus: sale.payment_status, amountPaid: Number(sale.amount_paid), total: Number(sale.total) };
    }
    const amountPaid = round2(Number(sale.amount_paid || 0) + credited);
    const paymentStatus = owedOnSale({ ...sale, amount_paid: amountPaid }, returned) <= 0 ? 'paid' : 'partially_paid';
    await client.query(
        'UPDATE sales SET amount_paid = $1, payment_status = $2 WHERE transaction_id = $3 AND store_id = $4',
        [amountPaid, paymentStatus, c.saleId, c.storeId],
    );
    if (sale.customer_id) {
        await client.query(
            'UPDATE customers SET account_balance = account_balance - $1 WHERE id = $2 AND store_id = $3',
            [credited, sale.customer_id, c.storeId],
        );
    }
    await accountingService.recordCustomerPayment(
        toCamelCase(sale),
        { id: '', amount: credited, date: new Date().toISOString(), method: c.method || 'Lenco mobile money', reference: c.reference } as any,
        client,
        c.storeId,
    );
    return { credited, paymentStatus, amountPaid, total: Number(sale.total) };
};

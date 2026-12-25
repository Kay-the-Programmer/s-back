type Q = { query: (text: string, params?: any[]) => Promise<any> };

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Goods were said to pay for this sale, but no return shows them coming back. */
export class ExchangeCreditError extends Error {}

/**
 * On an exchange the goods handed back pay for part of the new sale, as a
 * tender called "Exchange credit" that names the sale they came from.
 *
 * That tender is money only if there really was a return, and each return can
 * be spent once. So it is matched here, in the sale's own transaction, and the
 * return is marked with how much went on goods rather than out of the drawer.
 * It used to be taken on trust, and the marking was a separate request that
 * any cashier could change afterwards.
 *
 * What is spent is counted from the sales that spent it, not from that mark:
 * a till may send the mark first when the sale itself had to be retried.
 */
export const applyExchangeCredit = async (
    client: Q, storeId: string, t: { method?: string; amount: number; reference?: string },
): Promise<void> => {
    {
        if (!/^exchange credit$/i.test(String(t.method || '').trim())) return;
        const { rows } = await client.query(
            `SELECT id, refund_amount - store_credit_restored AS worth
               FROM returns
              WHERE store_id = $1 AND original_sale_id = $2
                AND COALESCE(refund_method, '') NOT IN ('on_account', 'accounts_receivable', 'store_credit')
              ORDER BY "timestamp" DESC FOR UPDATE`,
            [storeId, t.reference ?? ''],
        );
        const spent = await client.query(
            `SELECT COALESCE(SUM(amount), 0) AS total FROM payments
              WHERE store_id = $1 AND reference = $2 AND LOWER(method) = 'exchange credit'`,
            [storeId, t.reference ?? ''],
        );
        let left = round2(Number(spent.rows[0].total) + t.amount);
        for (const r of rows) {
            const take = round2(Math.min(left, Math.max(0, Number(r.worth))));
            if (take <= 0) continue;
            await client.query('UPDATE returns SET exchange_credit_applied = GREATEST(exchange_credit_applied, $1) WHERE id = $2 AND store_id = $3', [take, r.id, storeId]);
            left = round2(left - take);
        }
        if (left > 0.05) {
            throw new ExchangeCreditError('This exchange counts on goods that have not been returned yet. Record the return first, then try the sale again.');
        }
    }
};

import { isPlainDate, localDateOf } from '../utils/businessTime';

/** A calendar day moved by whole days, on 'YYYY-MM-DD' strings. */
export const addDays = (day: string, days: number): string =>
    new Date(Date.parse(`${day}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);

/**
 * The day a credit sale must be paid by, or null when what was sent is not one:
 * missing, not a real date, or before the goods were sold. Takes a plain date
 * or the full timestamp older tills send.
 */
export const dueDateFrom = (raw: unknown, soldOn: string): string | null => {
    const ms = typeof raw === 'string' && raw ? Date.parse(isPlainDate(raw) ? `${raw}T00:00:00Z` : raw) : NaN;
    if (!Number.isFinite(ms)) return null;
    const day = isPlainDate(raw) ? raw : localDateOf(ms);
    // "2027-02-30" parses in some engines by rolling over: keep only real days.
    if (isPlainDate(raw) && new Date(ms).toISOString().slice(0, 10) !== raw) return null;
    return day >= soldOn ? day : null;
};

/**
 * Goods returned "on account": they came off what the customer owes instead of
 * being paid back. The sale keeps its original total, so whoever works out what
 * is still owed has to take these off as well (as saleRemainder does).
 */
type Q = { query: (text: string, params?: any[]) => Promise<any> };

/**
 * How much was returned on account, by sale. Lock the sales first and ask
 * second: a return holds the same lock, so nothing can slip in between.
 */
export const returnedOnAccount = async (client: Q, storeId: string, saleIds: string[]): Promise<Map<string, number>> => {
    if (!saleIds.length) return new Map();
    const r = await client.query(
        `SELECT original_sale_id AS id, SUM(refund_amount - store_credit_restored) AS amount FROM returns
          WHERE store_id = $1 AND original_sale_id = ANY($2) AND refund_method IN ('on_account', 'accounts_receivable')
          GROUP BY original_sale_id`,
        [storeId, saleIds],
    );
    return new Map(r.rows.map((x: any) => [x.id, Number(x.amount) || 0]));
};

/** What is still owed on a sale row, never below zero. */
export const owedOnSale = (sale: any, returned: Map<string, number>): number =>
    Math.max(0, Math.round((Number(sale.total) - Number(sale.amount_paid) - (returned.get(sale.transaction_id) ?? 0)) * 100) / 100);

import { round2 } from '../utils/money';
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
const ON_ACCOUNT = `refund_method IN ('on_account', 'accounts_receivable')`;

/** What has gone back on a sale, for a sub-select over `returns` joined as `ret`. */
export const REFUNDS_OF_SALE = `SUM(refund_amount) AS total_refunded,
    SUM(refund_amount - store_credit_restored) FILTER (WHERE ${ON_ACCOUNT}) AS on_account`;

/**
 * The amounts of a sale as every list sends them: total and paid with refunds
 * taken off, and what was returned on account beside them. A client works out
 * what is owed as total − paid − returnedOnAccount, so a list that leaves the
 * last one out shows a debt the customer does not have.
 */
export const SALE_AMOUNTS = `s.total AS "originalTotal",
    COALESCE(ret.total_refunded, 0) AS "totalRefunded",
    COALESCE(ret.on_account, 0) AS "returnedOnAccount",
    (s.total - COALESCE(ret.total_refunded, 0)) AS total,
    (s.amount_paid - COALESCE(ret.total_refunded, 0)) AS amount_paid`;

/**
 * What all customers owe together, and how many owe: `owed` and `customers`.
 * Expects the store id at $1. Read by the dashboard, the books check and the
 * assistant.
 */
export const CUSTOMERS_OWE_SQL = `SELECT COALESCE(SUM(account_balance), 0) AS owed,
    COUNT(*) FILTER (WHERE account_balance > 0)::int AS customers FROM customers WHERE store_id = $1`;

/** What a supplier bill still needs. A bill paid twice needs nothing: it does not owe a negative amount. */
export const OWED_ON_BILL = `GREATEST(amount - COALESCE(amount_paid, 0), 0)`;

/** What the shop owes on supplier bills, and how many are open: `owed` and `bills`. Expects the store id at $1. */
export const SUPPLIER_BILLS_OWED_SQL = `SELECT COALESCE(SUM(${OWED_ON_BILL}), 0) AS owed,
    COUNT(*) FILTER (WHERE ${OWED_ON_BILL} > 0)::int AS bills FROM supplier_invoices WHERE store_id = $1`;

type Q = { query: (text: string, params?: any[]) => Promise<any> };

/**
 * How much was returned on account, by sale. Lock the sales first and ask
 * second: a return holds the same lock, so nothing can slip in between.
 */
export const returnedOnAccount = async (client: Q, storeId: string, saleIds: string[]): Promise<Map<string, number>> => {
    if (!saleIds.length) return new Map();
    const r = await client.query(
        `SELECT original_sale_id AS id, SUM(refund_amount - store_credit_restored) AS amount FROM returns
          WHERE store_id = $1 AND original_sale_id = ANY($2) AND ${ON_ACCOUNT}
          GROUP BY original_sale_id`,
        [storeId, saleIds],
    );
    return new Map(r.rows.map((x: any) => [x.id, Number(x.amount) || 0]));
};

/** What is still owed on a sale, as SQL: the same rule as {@link owedOnSale}. */
export const owedOnSaleSql = (sale: string): string =>
    `GREATEST(0, ${sale}.total - ${sale}.amount_paid - COALESCE((
        SELECT SUM(r.refund_amount - r.store_credit_restored) FROM returns r
         WHERE r.store_id = ${sale}.store_id AND r.original_sale_id = ${sale}.transaction_id
           AND r.${ON_ACCOUNT}), 0))`;

/** What is still owed on a sale row, never below zero. */
export const owedOnSale = (sale: any, returned: Map<string, number>): number =>
    Math.max(0, round2(Number(sale.total) - Number(sale.amount_paid) - (returned.get(sale.transaction_id) ?? 0)));

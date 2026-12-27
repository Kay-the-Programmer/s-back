import db from '../db_client';
import { num as n, round2 } from '../utils/money';
import { NOT_CANCELLED, SALE_REVENUE } from '../utils/revenue';
import { loadProfit, ProfitFigures, sqlEntryTime } from './profit.service';

/**
 * How the period's sales become its net sales, line by line.
 *
 *   goods + delivery        what was sold, before tax, after discounts
 *   − refunds               each dated by the day it was given
 *   + cancelled             sales undone on another day than they were rung up
 *   + other                 anything else the books hold as income
 *   = netSales              the ledger's revenue (services/profit)
 *
 * The dashboard, the Product Sales report and Sales History all print these
 * lines, so a difference between two screens has a name instead of being a
 * mystery. The lines ALWAYS add up to netSales: `other` is what is left.
 */
export interface SalesBridge {
    goods: number;
    delivery: number;
    /** goods + delivery */
    salesMade: number;
    /** Sales tax charged, less the tax given back with refunds. */
    tax: number;
    orders: number;
    /** What one sale was worth: goods less refunds, per sale made. */
    averageSale: number;
    /** Refunds before tax, as a positive amount. */
    refunds: number;
    /** What customers were given back, tax included. */
    refundsPaid: number;
    refundCount: number;
    cancelled: number;
    other: number;
    netSales: number;
    /** The part of `other` no manual entry explains: sales and books disagree. */
    unexplained: number;
    profit: ProfitFigures;
}

/** The bridge for [start, end): `end` is exclusive, as in services/profit. */
export const loadSalesBridge = async (
    storeId: string, start: string, end: string, dayStartHour = 0,
): Promise<SalesBridge> => {
    const p = [storeId, start, end];
    const at = sqlEntryTime('je.date', dayStartHour);
    const [salesRes, refundRes, ledgerRes, profit] = await Promise.all([
        db.query(
            `SELECT COALESCE(SUM(${SALE_REVENUE}), 0) AS goods,
                    COALESCE(SUM(s.delivery_fee), 0) AS delivery,
                    COALESCE(SUM(s.tax), 0) AS tax,
                    COUNT(*)::int AS orders
               FROM sales s
              WHERE s.store_id = $1 AND s.timestamp >= $2 AND s.timestamp < $3 AND ${NOT_CANCELLED}`, p),
        // A refund on a sale that was later cancelled is part of undoing that
        // sale, so it is counted with the cancellation, not a second time here.
        db.query(
            `SELECT COALESCE(SUM(r.subtotal_amount), 0) AS net,
                    COALESCE(SUM(r.tax_amount), 0) AS tax,
                    COALESCE(SUM(r.refund_amount), 0) AS paid,
                    COUNT(*)::int AS c
               FROM returns r JOIN sales s ON s.transaction_id = r.original_sale_id AND s.store_id = r.store_id
              WHERE r.store_id = $1 AND r.timestamp >= $2 AND r.timestamp < $3 AND ${NOT_CANCELLED}`, p),
        // Income in the books by where it came from. A sale's entry carries the
        // sale's id and a return's entry the return's id, both as 'sale'.
        db.query(
            `SELECT CASE WHEN je.source_type <> 'sale' THEN 'manual'
                         WHEN COALESCE(s.fulfillment_status, rs.fulfillment_status) = 'cancelled' THEN 'cancelled'
                         ELSE 'sales' END AS kind,
                    COALESCE(SUM(CASE WHEN l.type = 'credit' THEN l.amount ELSE -l.amount END), 0) AS amount
               FROM journal_entries je
               CROSS JOIN LATERAL (
                    SELECT x.account_id, x.type, x.amount FROM journal_entry_lines x
                     WHERE x.store_id = je.store_id AND x.journal_entry_id = je.id OFFSET 0) l
               JOIN accounts a ON a.id = l.account_id AND a.store_id = je.store_id AND a.type = 'revenue'
               LEFT JOIN sales s ON s.transaction_id = je.source_id AND s.store_id = je.store_id
               LEFT JOIN returns r ON r.id = je.source_id AND r.store_id = je.store_id
               LEFT JOIN sales rs ON rs.transaction_id = r.original_sale_id AND rs.store_id = r.store_id
              WHERE je.store_id = $1 AND ${at} >= $2::timestamptz AND ${at} < $3::timestamptz
              GROUP BY 1`, p),
        loadProfit(storeId, start, end, dayStartHour),
    ]);

    const s = salesRes.rows[0] || {};
    const r = refundRes.rows[0] || {};
    const booked = (kind: string) => n(ledgerRes.rows.find((x: any) => x.kind === kind)?.amount);

    const goods = round2(n(s.goods));
    const delivery = round2(n(s.delivery));
    const salesMade = round2(goods + delivery);
    const refunds = round2(n(r.net));
    const cancelled = round2(booked('cancelled'));
    const netSales = profit.revenue;
    const other = round2(netSales - (salesMade - refunds + cancelled));
    const orders = n(s.orders);
    return {
        goods, delivery, salesMade,
        tax: round2(n(s.tax) - n(r.tax)),
        orders,
        // From the sales themselves: other income is not a sale.
        averageSale: orders ? round2((goods - refunds) / orders) : 0,
        refunds,
        refundsPaid: round2(n(r.paid)),
        refundCount: n(r.c),
        cancelled, other, netSales,
        unexplained: round2(other - booked('manual')),
        profit,
    };
};

/**
 * Is `unexplained` a real disagreement? Each sale and refund is rounded to the
 * cent when it is posted, so a busy month may drift by a few without anything
 * being wrong.
 */
export const isRealGap = (b: SalesBridge): boolean =>
    Math.abs(b.unexplained) >= Math.max(1, (b.orders + b.refundCount) * 0.01);

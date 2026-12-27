import { getDayStartHour } from '../utils/dayStart';
/**
 * GET /reports/scorecard — the figures a role is allowed to see.
 * --------------------------------------------------------------------------
 * `/reports/dashboard` is one fat payload: COGS, gross and net margin, net
 * income, the expense breakdown, inventory at cost, store credit owed. It is
 * gated on `inventory:manage` for good reason — handing it to a cashier is
 * handing them the books. The consequence was that a cashier got NOTHING: the
 * web hid the page outright and the Android app offered a Reports tab that
 * answered 403 with a red "Failed to load".
 *
 * So this is a second, narrower surface rather than a widening of the first.
 * The SERVER decides which keys a caller may have — catalogue default,
 * intersected with the role's permissions, intersected with the owner's
 * switches (see auth/reportCards.ts). A client renders the keys it is given and
 * skips the rest, so a card can be withdrawn without an app-store release.
 *
 * Two shapes, one aggregation (ROLE_REPORTS_PLAN.md Part 6, Value 2):
 *   scope=mine          the cashier's own shift, filtered on attended_by_id
 *   groupBy=cashier     the same figures per person, for the owner
 *
 * Every figure uses the shared fragments in utils/revenue.ts, so a cashier's
 * total can never disagree with the owner's for the same window.
 */
import express from 'express';
import db from '../db_client';
import { Role } from '../auth/rbac';
import {
    ReportCardKey,
    resolveCards,
    parseRoleReportCards,
} from '../auth/reportCards';
import { SALE_REVENUE, NOT_CANCELLED, LINE_QUANTITY, periodBounds } from '../utils/revenue';
import { afterInclusive } from '../services/profit.service';
import { owedOnSaleSql } from '../services/receivables';
import { loadSalesBridge } from '../services/sales-bridge.service';
import { thresholdFor } from '../services/reorder';

/** The owner's stored switches for this shop. NULL column = all defaults. */
const loadToggles = async (storeId: string) => {
    const { rows } = await db.query(
        'SELECT role_report_cards FROM store_settings WHERE store_id = $1',
        [storeId],
    );
    return parseRoleReportCards(rows[0]?.role_report_cards);
};

const num = (v: unknown) => Number(v) || 0;

/**
 * Totals for one person's sales.
 *
 * `attended_by_id` is who rang the sale up. It is NULL on rows written before
 * that column existed; a shop with such history simply sees those sales in the
 * shop total and in nobody's personal total, which is the honest answer. (The
 * 2026-12-10 production audit found 23 of 23 sales attributed, so no live shop
 * carries that gap today.)
 */
const salesTotals = async (
    storeId: string,
    userId: string,
    start: string,
    end: string,
) => {
    const { rows } = await db.query(
        `SELECT COALESCE(SUM(${SALE_REVENUE}), 0) AS revenue,
                COUNT(*)                          AS transactions
           FROM sales s
          WHERE s."timestamp" BETWEEN $1 AND $2
            AND s.store_id = $3
            AND s.attended_by_id = $4
            AND ${NOT_CANCELLED}`,
        [start, end, storeId, userId],
    );
    const revenue = num(rows[0]?.revenue);
    const transactions = parseInt(rows[0]?.transactions, 10) || 0;
    return {
        revenue,
        transactions,
        averageBasket: transactions > 0 ? revenue / transactions : 0,
    };
};

export const getScorecard = async (req: express.Request, res: express.Response) => {
    const { startDate, endDate } = req.query as { startDate?: string; endDate?: string };
    if (!startDate || !endDate) {
        return res.status(400).json({ message: 'Choose the dates this report should cover.' });
    }
    const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
    if (!storeId) {
        return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
    }

    const dayStartHour = await getDayStartHour(storeId);
    const [start, end] = periodBounds(startDate, endDate, dayStartHour);
    const role = req.user?.role as Role | undefined;
    const userId = req.user?.id as string;

    try {
        const toggles = await loadToggles(storeId);
        const cards = resolveCards(role, toggles);
        const on = (k: ReportCardKey) => cards.includes(k);
        const metrics: Record<string, unknown> = {};

        // ── The cashier's own shift ──────────────────────────────────────────
        // One query answers three cards, so an enabled card never costs a round
        // trip of its own.
        if (on('my_sales') || on('my_transactions') || on('my_basket')) {
            const totals = await salesTotals(storeId, userId, start, end);
            if (on('my_sales')) metrics.mySales = { revenue: totals.revenue };
            if (on('my_transactions')) {
                const { rows } = await db.query(
                    `SELECT COALESCE(SUM(${LINE_QUANTITY}), 0) AS units
                       FROM sale_items si
                       JOIN sales s ON si.sale_id = s.transaction_id AND s.store_id = $3
                      WHERE s."timestamp" BETWEEN $1 AND $2
                        AND si.store_id = $3
                        AND s.attended_by_id = $4
                        AND ${NOT_CANCELLED}`,
                    [start, end, storeId, userId],
                );
                metrics.myTransactions = {
                    transactions: totals.transactions,
                    units: num(rows[0]?.units),
                };
            }
            if (on('my_basket')) metrics.myBasket = { averageBasket: totals.averageBasket };
        }

        // Units only, deliberately. What a cashier needs is "am I about to run
        // out of what I keep selling", and that is a quantity question.
        if (on('my_top_items')) {
            const { rows } = await db.query(
                `SELECT p.name, SUM(${LINE_QUANTITY}) AS units
                   FROM sale_items si
                   JOIN products p ON si.product_id = p.id AND p.store_id = $3
                   JOIN sales s ON si.sale_id = s.transaction_id AND s.store_id = $3
                  WHERE s."timestamp" BETWEEN $1 AND $2
                    AND si.store_id = $3
                    AND s.attended_by_id = $4
                    AND ${NOT_CANCELLED}
                  GROUP BY p.id, p.name
                 HAVING SUM(${LINE_QUANTITY}) > 0
                  ORDER BY units DESC, p.name ASC
                  LIMIT 5`,
                [start, end, storeId, userId],
            );
            metrics.myTopItems = rows.map((r: any) => ({ name: r.name, units: num(r.units) }));
        }

        if (on('my_payment_mix')) {
            const { rows } = await db.query(
                `SELECT pay.method, COALESCE(SUM(pay.amount), 0) AS amount, COUNT(*) AS count
                   FROM payments pay
                   JOIN sales s ON pay.sale_id = s.transaction_id AND s.store_id = $3
                  WHERE pay.date BETWEEN $1 AND $2
                    AND pay.store_id = $3
                    AND s.attended_by_id = $4
                    AND ${NOT_CANCELLED}
                  GROUP BY pay.method
                  ORDER BY amount DESC`,
                [start, end, storeId, userId],
            );
            metrics.myPaymentMix = rows.map((r: any) => ({
                method: r.method || 'unknown',
                amount: num(r.amount),
                count: parseInt(r.count, 10) || 0,
            }));
        }

        // What they let walk out unpaid. Outstanding, not the sale value: the
        // point of the card is the amount still to collect.
        if (on('my_credit_given')) {
            const { rows } = await db.query(
                `SELECT COUNT(*) AS sales,
                        COALESCE(SUM(${owedOnSaleSql('s')}), 0) AS outstanding
                   FROM sales s
                  WHERE s."timestamp" BETWEEN $1 AND $2
                    AND s.store_id = $3
                    AND s.attended_by_id = $4
                    AND s.payment_status IN ('unpaid', 'partially_paid')
                    AND ${NOT_CANCELLED}`,
                [start, end, storeId, userId],
            );
            metrics.myCreditGiven = {
                sales: parseInt(rows[0]?.sales, 10) || 0,
                outstanding: num(rows[0]?.outstanding),
            };
        }

        // `processed_by_id` is new, so fall back to the till session the refund
        // was part of — that attributes any refund taken at an open drawer,
        // which is how the history can be read at all.
        if (on('my_returns')) {
            const { rows } = await db.query(
                `SELECT COUNT(*) AS returns,
                        COALESCE(SUM(r.refund_amount), 0) AS refunded
                   FROM returns r
                   JOIN sales s ON s.transaction_id = r.original_sale_id AND s.store_id = r.store_id
                   LEFT JOIN cash_sessions cs ON cs.id = r.cash_session_id
                  WHERE r."timestamp" BETWEEN $1 AND $2
                    AND r.store_id = $3 AND ${NOT_CANCELLED}
                    AND (r.processed_by_id = $4
                         OR (r.processed_by_id IS NULL AND cs.opened_by_id = $4))`,
                [start, end, storeId, userId],
            );
            metrics.myReturns = {
                returns: parseInt(rows[0]?.returns, 10) || 0,
                refunded: num(rows[0]?.refunded),
            };
        }

        if (on('my_trend')) {
            const span = new Date(end).getTime() - new Date(start).getTime();
            const prevEnd = new Date(new Date(start).getTime() - 1).toISOString();
            const prevStart = new Date(new Date(start).getTime() - span - 1).toISOString();
            const [current, previous] = await Promise.all([
                salesTotals(storeId, userId, start, end),
                salesTotals(storeId, userId, prevStart, prevEnd),
            ]);
            metrics.myTrend = {
                revenue: current.revenue,
                previousRevenue: previous.revenue,
                transactions: current.transactions,
                previousTransactions: previous.transactions,
            };
        }

        // ── The shop around them ────────────────────────────────────────────
        // Revenue ONLY. No profit, no margin, no cost — not withheld by the
        // client, simply never put in the payload.
        if (on('store_takings')) {
            // The owner's Net sales, so staff and owner never quote two totals.
            const shop = await loadSalesBridge(storeId, start, afterInclusive(end), dayStartHour);
            metrics.storeTakings = { revenue: shop.netSales, transactions: shop.orders };
        }

        // Thresholds follow the ONE reorder rule (services/reorder.ts), so this
        // count cannot disagree with the stock screen's "low" badge.
        if (on('low_stock')) {
            const [{ rows: settingsRows }, { rows: productRows }] = await Promise.all([
                db.query('SELECT low_stock_threshold FROM store_settings WHERE store_id = $1', [storeId]),
                db.query(
                    `SELECT name, stock, reorder_point
                       FROM products
                      WHERE store_id = $1
                        AND status = 'active'
                        AND COALESCE(track_stock, TRUE) = TRUE`,
                    [storeId],
                ),
            ]);
            const storeThreshold = settingsRows[0]?.low_stock_threshold;
            const low = productRows
                .filter((p: any) => num(p.stock) <= thresholdFor(p.reorder_point, storeThreshold))
                .map((p: any) => ({
                    name: p.name,
                    stock: num(p.stock),
                    threshold: thresholdFor(p.reorder_point, storeThreshold),
                }))
                .sort((a: any, b: any) => a.stock - b.stock);
            metrics.lowStock = {
                count: low.length,
                outOfStock: low.filter(p => p.stock <= 0).length,
                items: low.slice(0, 10),
            };
        }

        return res.status(200).json({
            scope: 'mine',
            startDate,
            endDate,
            cards,
            metrics,
        });
    } catch (error) {
        console.error('Error generating scorecard:', error);
        return res.status(500).json({ message: 'Error generating your figures' });
    }
};

/**
 * GET /reports/by-cashier — the owner's half of the same aggregation.
 *
 * The reason an owner can safely move a shop assistant off `admin` and back
 * onto `staff`: they keep the visibility that made the admin account tempting.
 * Gated on `reports:dashboard`, so a cashier can never read it.
 *
 * No profit or margin here either. Not because the caller may not see it — they
 * can, on /reports/dashboard — but because per-person profit invites conclusions
 * the data does not support: a cashier does not choose the margin on what a
 * customer brings to the counter.
 */
export const getByCashier = async (req: express.Request, res: express.Response) => {
    const { startDate, endDate } = req.query as { startDate?: string; endDate?: string };
    if (!startDate || !endDate) {
        return res.status(400).json({ message: 'Choose the dates this report should cover.' });
    }
    const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
    if (!storeId) {
        return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
    }
    const [start, end] = periodBounds(startDate, endDate, await getDayStartHour(storeId));

    try {
        const { rows } = await db.query(
            `SELECT s.attended_by_id                                   AS user_id,
                    COALESCE(MAX(u.name), MAX(s.attended_by), 'Unrecorded') AS name,
                    COALESCE(SUM(${SALE_REVENUE}), 0)                  AS revenue,
                    COUNT(*)                                           AS transactions,
                    COALESCE(SUM(COALESCE(s.discount, 0)), 0)          AS discount_given,
                    COUNT(*) FILTER (WHERE s.payment_status IN ('unpaid','partially_paid')) AS credit_sales
               FROM sales s
               LEFT JOIN users u ON u.id = s.attended_by_id
              WHERE s."timestamp" BETWEEN $1 AND $2
                AND s.store_id = $3
                AND ${NOT_CANCELLED}
              GROUP BY s.attended_by_id
              ORDER BY revenue DESC`,
            [start, end, storeId],
        );

        // Refunds per person, same attribution rule as the cashier's own card.
        // Counted as the shop counts them (services/sales-bridge): what was given
        // back, tax included, leaving out refunds on sales cancelled since.
        const { rows: refundRows } = await db.query(
            `SELECT COALESCE(r.processed_by_id, cs.opened_by_id) AS user_id,
                    COUNT(*)                                     AS returns,
                    COALESCE(SUM(r.refund_amount), 0)            AS refunded
               FROM returns r
               JOIN sales s ON s.transaction_id = r.original_sale_id AND s.store_id = r.store_id
               LEFT JOIN cash_sessions cs ON cs.id = r.cash_session_id
              WHERE r."timestamp" BETWEEN $1 AND $2
                AND r.store_id = $3 AND ${NOT_CANCELLED}
              GROUP BY COALESCE(r.processed_by_id, cs.opened_by_id)`,
            [start, end, storeId],
        );
        const refundsBy = new Map<string | null, { returns: number; refunded: number }>(
            refundRows.map((r: any) => [r.user_id, {
                returns: parseInt(r.returns, 10) || 0,
                refunded: num(r.refunded),
            }]),
        );

        const cashiers = rows.map((r: any) => {
            const revenue = num(r.revenue);
            const transactions = parseInt(r.transactions, 10) || 0;
            const refunds = refundsBy.get(r.user_id) || { returns: 0, refunded: 0 };
            return {
                userId: r.user_id,
                name: r.name,
                revenue,
                transactions,
                averageBasket: transactions > 0 ? revenue / transactions : 0,
                discountGiven: num(r.discount_given),
                creditSales: parseInt(r.credit_sales, 10) || 0,
                returns: refunds.returns,
                refunded: refunds.refunded,
            };
        });

        return res.status(200).json({ startDate, endDate, cashiers });
    } catch (error) {
        console.error('Error generating per-cashier report:', error);
        return res.status(500).json({ message: 'Error generating the per-cashier report' });
    }
};

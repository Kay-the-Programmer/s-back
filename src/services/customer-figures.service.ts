/**
 * What each customer has spent and when, over the shop's whole history.
 *
 * The CRM worked these out in the browser from the sales list, which holds
 * only the newest 1,000 sales. In a busy shop an older regular read as "New"
 * with nothing spent, and never showed up as lapsing.
 */
import db from '../db_client';
import { NOT_CANCELLED, SALE_NET_OF_REFUNDS } from '../utils/revenue';

/** One row per customer with a sale. Expects the store id at $1. */
export const CUSTOMER_FIGURES_SQL = `
    SELECT s.customer_id,
           COUNT(*)::int AS order_count,
           COALESCE(SUM(GREATEST(0, ${SALE_NET_OF_REFUNDS('COALESCE(ret.refunded, 0)')})), 0) AS total_spend,
           MIN(s."timestamp") AS first_purchase,
           MAX(s."timestamp") AS last_purchase
      FROM sales s
      LEFT JOIN (SELECT original_sale_id, SUM(refund_amount) AS refunded
                   FROM returns WHERE store_id = $1 GROUP BY original_sale_id) ret
             ON ret.original_sale_id = s.transaction_id
     WHERE s.store_id = $1 AND s.customer_id IS NOT NULL AND ${NOT_CANCELLED}
     GROUP BY s.customer_id`;

const WEEKS = 5;

export const customerFigures = async (storeId: string) => {
    const [figures, redeemed, weeks] = await Promise.all([
        db.query(CUSTOMER_FIGURES_SQL, [storeId]),
        db.query('SELECT customer_id, SUM(points) AS points FROM loyalty_redemptions WHERE store_id = $1 GROUP BY customer_id', [storeId]),
        db.query(
            `SELECT FLOOR(EXTRACT(EPOCH FROM (NOW() - s."timestamp")) / 604800)::int AS weeks_ago, COUNT(*)::int AS orders
               FROM sales s
              WHERE s.store_id = $1 AND s.customer_id IS NOT NULL AND ${NOT_CANCELLED}
                AND s."timestamp" > NOW() - INTERVAL '${WEEKS * 7} days' AND s."timestamp" <= NOW()
              GROUP BY 1`,
            [storeId],
        ),
    ]);
    const iso = (v: any) => (v ? new Date(v).toISOString() : null);
    const ordersByWeek = Array<number>(WEEKS).fill(0);
    for (const w of weeks.rows) if (w.weeks_ago >= 0 && w.weeks_ago < WEEKS) ordersByWeek[w.weeks_ago] = Number(w.orders);
    return {
        customers: figures.rows.map((r: any) => ({
            customerId: r.customer_id,
            orderCount: Number(r.order_count),
            totalSpend: Math.round(Number(r.total_spend) * 100) / 100,
            firstPurchase: iso(r.first_purchase),
            lastPurchase: iso(r.last_purchase),
        })),
        pointsRedeemed: redeemed.rows.map((r: any) => ({ customerId: r.customer_id, points: Number(r.points) || 0 })),
        /** Orders by known customers, this week first. */
        ordersByWeek,
    };
};

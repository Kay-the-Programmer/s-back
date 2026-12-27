import db from '../db_client';
import { generateId } from '../utils/helpers';
import { NOT_CANCELLED } from '../utils/revenue';

/**
 * Loyalty points as an append-only ledger.
 *
 * Points used to be DERIVED at read time as `floor(lifetime spend / earn rate)`,
 * so changing the earn rate re-priced every customer's existing balance — raise
 * the rate and a balance someone was told they had shrinks, possibly below what
 * they have already redeemed. Here a row is written when the sale happens, at
 * the rate in force AT THAT MOMENT, and nothing recomputes it afterwards. A
 * return writes a negative row against the same sale, reversing at that sale's
 * own historical rate rather than today's.
 */

/** Anything that can run a query: the pool, or a client inside a transaction. */
export interface Queryable {
    query: (text: string, params?: any[]) => Promise<any>;
}

export const DEFAULT_EARN_SPEND_PER_POINT = 10;

export interface PointsBalance { customerId: string; earned: number; redeemed: number; balance: number }

/**
 * Points customers can spend: the ONE place it is worked out. The CRM, the
 * members list, a member's own screen and the redemption itself all read this,
 * so nobody is shown a balance the till will not honour.
 *
 * Earned less redeemed, never below zero. Nothing can be spent while the
 * program is paused, or once the customer has not bought anything for the
 * months the shop set: that lapses the whole account, not single points.
 *
 * One row per customer, or only `customerId`'s.
 */
export const pointsBalances = async (
    storeId: string, customerId: string | null = null, client: Queryable = db,
): Promise<PointsBalance[]> => {
    const { rows } = await client.query(
        `SELECT c.id, GREATEST(0, COALESCE(e.points, 0)) AS earned, COALESCE(r.points, 0) AS redeemed,
                CASE WHEN p.enabled IS FALSE
                       OR (p.expiry_enabled AND l.last_purchase < NOW() - p.expiry_months * INTERVAL '30 days') THEN 0
                     ELSE GREATEST(0, GREATEST(0, COALESCE(e.points, 0)) - COALESCE(r.points, 0)) END AS balance
           FROM customers c
           LEFT JOIN loyalty_programs p ON p.store_id = c.store_id
           LEFT JOIN (SELECT customer_id, SUM(points) AS points FROM loyalty_points
                       WHERE store_id = $1 AND ($2::text IS NULL OR customer_id = $2) GROUP BY customer_id) e ON e.customer_id = c.id
           LEFT JOIN (SELECT customer_id, SUM(points) AS points FROM loyalty_redemptions
                       WHERE store_id = $1 AND ($2::text IS NULL OR customer_id = $2) GROUP BY customer_id) r ON r.customer_id = c.id
           LEFT JOIN (SELECT s.customer_id, MAX(s."timestamp") AS last_purchase FROM sales s
                       WHERE s.store_id = $1 AND ($2::text IS NULL OR s.customer_id = $2) AND ${NOT_CANCELLED}
                       GROUP BY s.customer_id) l ON l.customer_id = c.id
          WHERE c.store_id = $1 AND ($2::text IS NULL OR c.id = $2)`,
        [storeId, customerId],
    );
    return rows.map((r: any) => ({
        customerId: r.id, earned: Number(r.earned) || 0, redeemed: Number(r.redeemed) || 0, balance: Number(r.balance) || 0,
    }));
};

/** Points one customer can spend. See {@link pointsBalances}. */
export const pointsBalance = async (storeId: string, customerId: string, client: Queryable = db): Promise<number> =>
    (await pointsBalances(storeId, customerId, client))[0]?.balance ?? 0;

/**
 * The store's earn rate, or the default when the program has never been
 * configured (which is also what `GET /crm/loyalty/program` reports).
 * Returns 0 when the program is switched off — no points are awarded then.
 */
export const getEarnRate = async (storeId: string, client: Queryable = db): Promise<number> => {
    const result = await client.query(
        'SELECT enabled, earn_spend_per_point FROM loyalty_programs WHERE store_id = $1',
        [storeId],
    );
    if (result.rowCount === 0) return DEFAULT_EARN_SPEND_PER_POINT; // unconfigured = active defaults
    if (!result.rows[0].enabled) return 0;
    const rate = Number(result.rows[0].earn_spend_per_point);
    return Number.isFinite(rate) && rate > 0 ? rate : DEFAULT_EARN_SPEND_PER_POINT;
};

/**
 * Award points for an attributed sale. Best-effort by design: it runs inside
 * the sale's own transaction, and a loyalty problem must never cost the store
 * the sale, so a failure is logged and swallowed by the caller's try/catch
 * policy rather than rolled back into it.
 *
 * Idempotent — a retried sale (same transactionId) hits the unique index on
 * `sale_id` and is ignored.
 */
export const awardPointsForSale = async (
    opts: { storeId: string; customerId?: string | null; saleId: string; total: number; earnedAt?: string },
    client: Queryable = db,
): Promise<number> => {
    if (!opts.customerId || !opts.storeId) return 0;
    const amount = Number(opts.total) || 0;
    if (amount <= 0) return 0;

    const rate = await getEarnRate(opts.storeId, client);
    if (rate <= 0) return 0; // program paused

    const points = Math.floor(amount / rate);
    if (points <= 0) return 0;

    await client.query(
        `INSERT INTO loyalty_points (id, store_id, customer_id, sale_id, reason, points, earn_spend_per_point, basis_amount, earned_at)
         VALUES ($1,$2,$3,$4,'sale',$5,$6,$7,COALESCE($8::timestamptz, NOW()))
         ON CONFLICT DO NOTHING`,
        [generateId('lpt'), opts.storeId, opts.customerId, opts.saleId, points, rate, amount, opts.earnedAt || null],
    );
    return points;
};

/**
 * Award points for an order sent from a table and TAKEN by the venue.
 *
 * Points used to appear only when the bill was finally settled at the till,
 * and only if the cashier happened to ring that sale up against the customer.
 * A member could order all evening and watch their balance sit at zero, which
 * is the one promise the sign-up form makes.
 *
 * So the order itself earns, the moment a waiter accepts it: the venue has
 * agreed to serve it, and `customer_orders.id` goes in the ledger's `sale_id`
 * — the unique index on it makes a second accept, or a retried call, a no-op.
 * `settlePointsForFulfilledOrder` below is the other half: when the bill is
 * rung up and the till DOES award points for the same spend, the provisional
 * row is taken back so nothing is counted twice.
 */
export const awardPointsForCustomerOrder = async (
    opts: { storeId: string; customerId?: string | null; orderId: string; total: number },
    client: Queryable = db,
): Promise<number> => {
    if (!opts.customerId || !opts.storeId) return 0;
    const amount = Number(opts.total) || 0;
    if (amount <= 0) return 0;

    const rate = await getEarnRate(opts.storeId, client);
    if (rate <= 0) return 0;

    const points = Math.floor(amount / rate);
    if (points <= 0) return 0;

    await client.query(
        `INSERT INTO loyalty_points (id, store_id, customer_id, sale_id, reason, points, earn_spend_per_point, basis_amount)
         VALUES ($1,$2,$3,$4,'sale',$5,$6,$7)
         ON CONFLICT DO NOTHING`,
        [generateId('lpt'), opts.storeId, opts.customerId, opts.orderId, points, rate, amount],
    );
    return points;
};

/**
 * The bill has been settled. If the sale that settled it awarded this customer
 * points of its own, take back what the order was given on account — the spend
 * is the same spend, and a customer who ordered from the table must not earn
 * twice for it. If the sale earned nothing (rung up with no customer on it,
 * which is the usual case at a busy till), the order's points stand.
 */
export const settlePointsForFulfilledOrder = async (
    opts: { storeId: string; orderId: string; saleId: string },
    client: Queryable = db,
): Promise<number> => {
    const provisional = await client.query(
        `SELECT customer_id, points, earn_spend_per_point FROM loyalty_points
          WHERE store_id = $1 AND sale_id = $2 AND reason = 'sale'`,
        [opts.storeId, opts.orderId],
    );
    if (provisional.rowCount === 0) return 0;
    const row = provisional.rows[0];
    const given = Number(row.points) || 0;
    if (given <= 0) return 0;

    const fromSale = await client.query(
        `SELECT 1 FROM loyalty_points
          WHERE store_id = $1 AND sale_id = $2 AND customer_id = $3 AND reason IN ('sale','backfill')`,
        [opts.storeId, opts.saleId, row.customer_id],
    );
    if (fromSale.rowCount === 0) return 0;

    const already = await client.query(
        `SELECT COALESCE(SUM(-points), 0) AS back FROM loyalty_points
          WHERE store_id = $1 AND sale_id = $2 AND reason = 'adjustment'`,
        [opts.storeId, opts.orderId],
    );
    const outstanding = given - (Number(already.rows[0].back) || 0);
    if (outstanding <= 0) return 0;

    await client.query(
        `INSERT INTO loyalty_points (id, store_id, customer_id, sale_id, reason, points, earn_spend_per_point, basis_amount)
         VALUES ($1,$2,$3,$4,'adjustment',$5,$6,0)`,
        [generateId('lpt'), opts.storeId, row.customer_id, opts.orderId, -outstanding, row.earn_spend_per_point],
    );
    return outstanding;
};

/**
 * Reverse points when a sale is refunded, in proportion to the refund and at
 * the ORIGINAL sale's rate (read from its own earn row), so a rate change
 * between the sale and the return cannot make a refund claw back more — or
 * less — than was actually given. Capped so repeated partial returns can never
 * reverse more than the sale earned.
 */
export const reversePointsForReturn = async (
    opts: { storeId: string; saleId: string; returnId: string; refundAmount: number; saleTotal: number; returnedAt?: string },
    client: Queryable = db,
): Promise<number> => {
    const refund = Number(opts.refundAmount) || 0;
    const total = Number(opts.saleTotal) || 0;
    if (refund <= 0 || total <= 0) return 0;

    const earned = await client.query(
        `SELECT customer_id, points, earn_spend_per_point FROM loyalty_points
          WHERE sale_id = $1 AND store_id = $2 AND reason IN ('sale','backfill')`,
        [opts.saleId, opts.storeId],
    );
    if (earned.rowCount === 0) return 0;
    const row = earned.rows[0];
    const awarded = Number(row.points) || 0;
    if (awarded <= 0) return 0;

    const alreadyReversed = await client.query(
        `SELECT COALESCE(SUM(-points), 0) AS reversed FROM loyalty_points
          WHERE sale_id = $1 AND store_id = $2 AND reason IN ('return','adjustment')`,
        [opts.saleId, opts.storeId],
    );
    const reversible = Math.max(0, awarded - (Number(alreadyReversed.rows[0].reversed) || 0));
    if (reversible <= 0) return 0;

    const points = Math.min(reversible, Math.round(awarded * (refund / total)));
    if (points <= 0) return 0;

    await client.query(
        `INSERT INTO loyalty_points (id, store_id, customer_id, sale_id, return_id, reason, points, earn_spend_per_point, basis_amount, earned_at)
         VALUES ($1,$2,$3,$4,$5,'return',$6,$7,$8,COALESCE($9::timestamptz, NOW()))
         ON CONFLICT DO NOTHING`,
        [generateId('lpt'), opts.storeId, row.customer_id, opts.saleId, opts.returnId,
            -points, row.earn_spend_per_point, refund, opts.returnedAt || null],
    );
    return points;
};

/**
 * Take back everything a sale is still holding, for a sale that is being
 * cancelled outright (an online order that was never paid for, manually or by
 * the stale-order job). The old derived balance counted cancelled orders as
 * spend, so this also fixes points being earned for goods that went back on
 * the shelf.
 */
export const voidPointsForSale = async (
    opts: { storeId: string; saleId: string },
    client: Queryable = db,
): Promise<number> => {
    const result = await client.query(
        `SELECT customer_id, COALESCE(SUM(points), 0) AS points, MAX(earn_spend_per_point) AS rate
           FROM loyalty_points WHERE sale_id = $1 AND store_id = $2
          GROUP BY customer_id`,
        [opts.saleId, opts.storeId],
    );
    if (result.rowCount === 0) return 0;
    const row = result.rows[0];
    const outstanding = Number(row.points) || 0;
    if (outstanding <= 0) return 0;

    await client.query(
        `INSERT INTO loyalty_points (id, store_id, customer_id, sale_id, reason, points, earn_spend_per_point, basis_amount)
         VALUES ($1,$2,$3,$4,'adjustment',$5,$6,0)`,
        [generateId('lpt'), opts.storeId, row.customer_id, opts.saleId, -outstanding, row.rate],
    );
    return outstanding;
};

import express from 'express';
import db from '../db_client';
import { roleHasPermission, Role } from '../auth/rbac';
import { afterInclusive } from '../services/profit.service';
import { loadSalesBridge } from '../services/sales-bridge.service';
import { getDayStartHour } from '../utils/dayStart';
import { toCamelCase } from '../utils/helpers';
import { periodBounds } from '../utils/revenue';

const n = (v: unknown): number => {
    const x = Number(v);
    return Number.isFinite(x) ? x : 0;
};
const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;

/**
 * GET /sales/activity — Sales History as things that HAPPENED.
 *
 * A refund is an entry of its own, on the day it was given, and the sale it
 * came from keeps its full amount. (GET /sales nets the refund off the sale
 * instead, which hides it and moves it to the day of the sale. Tills and older
 * clients rely on that, so it stays as it is.)
 *
 *   ?startDate&endDate  same bounds as GET /sales
 *   ?show=all|sales|refunds   ?search=   ?page=&limit=
 *   ?summary=1          from sales made to net sales, for the whole period.
 *                       Only for those who may see the shop's money.
 *
 * Each entry: { kind, id, timestamp, amount, cancelled, sale, refund? }.
 * `amount` is what the sale was worth (store credit used included) or, for a
 * refund, what was given back as a negative figure.
 */
export const getSalesActivity = async (req: express.Request, res: express.Response) => {
    const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
    if (!storeId) return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });

    const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    const show = ['sales', 'refunds'].includes(text(req.query.show)) ? text(req.query.show) : 'all';
    const search = text(req.query.search);
    const limit = Math.min(Math.max(parseInt(text(req.query.limit), 10) || 50, 1), 200);
    const page = Math.max(parseInt(text(req.query.page), 10) || 1, 1);

    try {
        const dayStartHour = await getDayStartHour(storeId);
        const [from, to] = periodBounds(
            text(req.query.startDate) || '2000-01-01', text(req.query.endDate) || new Date().toISOString(), dayStartHour,
        );
        const params: unknown[] = [storeId, from, to];
        let match = '';
        let matchRefund = '';
        if (search) {
            params.push(`%${search}%`);
            const who = `s.transaction_id ILIKE $4 OR s.customer_details->>'name' ILIKE $4
                OR EXISTS (SELECT 1 FROM customers c WHERE c.id = s.customer_id AND c.store_id = s.store_id AND c.name ILIKE $4)`;
            match = `AND (${who} OR EXISTS (
                SELECT 1 FROM sale_items i JOIN products p ON p.id = i.product_id AND p.store_id = i.store_id
                 WHERE i.sale_id = s.transaction_id AND i.store_id = s.store_id
                   AND (p.name ILIKE $4 OR p.sku ILIKE $4 OR p.barcode ILIKE $4)))`;
            matchRefund = `AND (${who} OR r.id ILIKE $4 OR EXISTS (
                SELECT 1 FROM return_items i WHERE i.return_id = r.id AND i.store_id = r.store_id AND i.product_name ILIKE $4))`;
        }
        const parts = [
            show !== 'refunds' && `SELECT 'sale' AS kind, s.transaction_id AS id, s.transaction_id AS sale_id, s.timestamp AS at
                FROM sales s WHERE s.store_id = $1 AND s.timestamp >= $2 AND s.timestamp <= $3 ${match}`,
            show !== 'sales' && `SELECT 'refund' AS kind, r.id, r.original_sale_id AS sale_id, r.timestamp AS at
                FROM returns r JOIN sales s ON s.transaction_id = r.original_sale_id AND s.store_id = r.store_id
               WHERE r.store_id = $1 AND r.timestamp >= $2 AND r.timestamp <= $3 ${matchRefund}`,
        ].filter(Boolean).join(' UNION ALL ');

        const wantsSummary = req.query.summary === '1' && roleHasPermission(req.user?.role as Role | undefined, 'reports:dashboard');
        const [counts, list, bridge] = await Promise.all([
            db.query(`SELECT COUNT(*) FILTER (WHERE kind = 'sale')::int AS sales, COUNT(*) FILTER (WHERE kind = 'refund')::int AS refunds FROM (${parts}) x`, params),
            db.query(`SELECT * FROM (${parts}) x ORDER BY at DESC, kind, id LIMIT ${limit} OFFSET ${(page - 1) * limit}`, params),
            wantsSummary ? loadSalesBridge(storeId, from, afterInclusive(to), dayStartHour) : null,
        ]);

        const saleIds = [...new Set(list.rows.map((r: any) => r.sale_id))];
        const refundIds = list.rows.filter((r: any) => r.kind === 'refund').map((r: any) => r.id);
        const [sales, refunds] = await Promise.all([
            // The same shape GET /sales gives, so the details panel, the receipt
            // and the refund form work on either.
            db.query(
                `SELECT s.*, COALESCE(s.customer_details->>'name', cust.name) AS "customerName",
                        s.total AS "originalTotal",
                        COALESCE(ret.refunded, 0) AS "totalRefunded",
                        s.total - COALESCE(ret.refunded, 0) AS total,
                        s.amount_paid - COALESCE(ret.refunded, 0) AS amount_paid,
                        COALESCE(items.cart, '[]') AS cart, COALESCE(pay.payments, '[]') AS payments
                   FROM sales s
                   LEFT JOIN customers cust ON cust.id = s.customer_id AND cust.store_id = s.store_id
                   LEFT JOIN LATERAL (SELECT SUM(refund_amount) AS refunded FROM returns
                        WHERE store_id = s.store_id AND original_sale_id = s.transaction_id) ret ON TRUE
                   LEFT JOIN LATERAL (
                        SELECT json_agg(json_build_object('productId', si.product_id, 'name', p.name, 'price', si.price_at_sale,
                                'quantity', si.quantity, 'stock', p.stock, 'costPrice', si.cost_at_sale,
                                'returnedQuantity', si.returned_quantity, 'taxClass', si.tax_class, 'soldAs', si.sold_as) ORDER BY si.id) AS cart
                          FROM sale_items si LEFT JOIN products p ON p.id = si.product_id AND p.store_id = si.store_id
                         WHERE si.sale_id = s.transaction_id AND si.store_id = s.store_id) items ON TRUE
                   LEFT JOIN LATERAL (SELECT json_agg(x.* ORDER BY x.date) AS payments FROM payments x
                         WHERE x.sale_id = s.transaction_id AND x.store_id = s.store_id) pay ON TRUE
                  WHERE s.store_id = $1 AND s.transaction_id = ANY($2::text[])`, [storeId, saleIds]),
            db.query(
                `SELECT r.*, COALESCE((SELECT json_agg(json_build_object('productId', i.product_id, 'productName', i.product_name,
                                'quantity', i.quantity, 'reason', i.reason, 'addToStock', i.add_to_stock))
                           FROM return_items i WHERE i.return_id = r.id AND i.store_id = r.store_id), '[]') AS "returnedItems"
                   FROM returns r WHERE r.store_id = $1 AND r.id = ANY($2::text[])`, [storeId, refundIds]),
        ]);
        const saleById = new Map<string, any>(toCamelCase(sales.rows).map((s: any) => [s.transactionId, s]));
        const refundById = new Map<string, any>(toCamelCase(refunds.rows).map((r: any) => [r.id, r]));

        const items = list.rows.map((r: any) => {
            const sale = saleById.get(r.sale_id);
            const refund = r.kind === 'refund' ? refundById.get(r.id) : undefined;
            return {
                kind: r.kind, id: r.id, timestamp: r.at,
                amount: refund ? -n(refund.refundAmount) : round2(n(sale?.originalTotal) + n(sale?.storeCreditUsed)),
                cancelled: sale?.fulfillmentStatus === 'cancelled',
                sale, refund,
            };
        });

        const c = counts.rows[0] || {};
        res.json({
            items, page, limit,
            total: n(c.sales) + n(c.refunds), salesCount: n(c.sales), refundsCount: n(c.refunds),
            ...(bridge ? {
                summary: (() => {
                    const salesMade = round2(bridge.salesMade + bridge.tax + (bridge.refundsPaid - bridge.refunds));
                    return {
                        /** Tax included, as the receipts add up. */
                        salesMade,
                        refunds: bridge.refundsPaid,
                        tax: bridge.tax,
                        cancelled: bridge.cancelled,
                        other: round2(bridge.netSales - (salesMade - bridge.refundsPaid - bridge.tax + bridge.cancelled)),
                        netSales: bridge.netSales,
                    };
                })(),
            } : {}),
        });
    } catch (error) {
        console.error('Error fetching sales activity:', error);
        res.status(500).json({ message: 'Could not load the sales history.' });
    }
};

/**
 * What the shop should buy soon: the ONE list behind every stock reminder.
 *
 * "Low" (services/reorder) says how much is on the shelf. It says nothing about
 * whether anybody wants it, so a product nobody had bought for months, that the
 * shop never meant to buy again, was announced every day beside the one that
 * would be missed tonight. Being low is still shown on the stock page, where
 * somebody has gone to look. Only these are worth telling anybody about.
 */
import db from '../db_client';
import { LINE_QUANTITY, LINE_REVENUE, NOT_CANCELLED } from '../utils/revenue';
import { BUSINESS_TZ } from '../utils/businessTime';
import { lowStockSql } from './reorder';
import { needsRestock, RESTOCK_WINDOW_DAYS } from './restock';

export interface RestockItem {
    id: string; name: string; stock: number;
    /** Units sold in a day, on average, while it has been on sale. */
    perDay: number;
    /** Days the shelf lasts at that pace; 0 when it is empty. */
    daysLeft: number;
}

/** Soonest gone first; between two as soon, the one that earns more. */
export const restockList = async (storeId: string, onlyIds?: string[]): Promise<RestockItem[]> => {
    const { rows } = await db.query(
        `WITH low AS (
             SELECT p.id, p.name, p.stock, p.reorder_point, p.created_at
               FROM products p LEFT JOIN store_settings ss ON ss.store_id = p.store_id
              WHERE p.store_id = $1 AND ${lowStockSql('p', 'ss.low_stock_threshold')}
                AND ($2::text[] IS NULL OR p.id = ANY($2::text[]))
         )
         SELECT low.id, low.name, low.stock, low.reorder_point,
                -- Products are often entered weeks before the shop's first sale.
                EXTRACT(EPOCH FROM NOW() - GREATEST(low.created_at, (
                    SELECT MIN(s."timestamp") FROM sales s WHERE s.store_id = $1 AND ${NOT_CANCELLED}
                ))) / 86400 AS age_days,
                COUNT(DISTINCT (s."timestamp" AT TIME ZONE '${BUSINESS_TZ}')::date) FILTER (WHERE ${LINE_QUANTITY} > 0)::int AS sold_days,
                SUM(${LINE_QUANTITY}) AS sold, SUM(${LINE_REVENUE}) AS earned
           FROM low
           JOIN sale_items si ON si.product_id = low.id AND si.store_id = $1
           JOIN sales s ON s.transaction_id = si.sale_id AND s.store_id = si.store_id
          WHERE ${NOT_CANCELLED} AND s."timestamp" >= NOW() - INTERVAL '${RESTOCK_WINDOW_DAYS} days'
          GROUP BY low.id, low.name, low.stock, low.reorder_point, low.created_at`,
        [storeId, onlyIds ?? null],
    );
    return rows
        .map((r: any) => ({ r, need: needsRestock({
            stock: r.stock, ownReorderPoint: r.reorder_point, sold: r.sold, soldDays: r.sold_days, ageDays: r.age_days,
        }) }))
        .filter(x => x.need)
        .sort((a, b) => a.need!.daysLeft - b.need!.daysLeft || Number(b.r.earned) - Number(a.r.earned))
        .map(({ r, need }) => ({ id: String(r.id), name: r.name, stock: Number(r.stock) || 0, ...need! }));
};

/**
 * One message for what a sale or a count has just run low, and only for what
 * still sells. Returns what it told the shop about.
 */
export const tellRanLow = async (storeId: string, ids: string[], roles?: string[]): Promise<RestockItem[]> => {
    if (!ids.length) return [];
    const items = await restockList(storeId, ids);
    if (!items.length) return [];
    const left = (i: RestockItem) => i.stock <= 0 ? `${i.name}: none left` : `${i.name}: ${+i.stock.toFixed(2)} left`;
    const { pushService } = await import('./push.service');
    await pushService.sendToStore(storeId, {
        title: items.length === 1 ? 'Time to buy more' : `${items.length} products to buy`,
        body: `${items.slice(0, 3).map(left).join(', ')}${items.length > 3 ? ` and ${items.length - 3} more` : ''}.`,
        url: '/inventory',
    }, roles);
    return items;
};

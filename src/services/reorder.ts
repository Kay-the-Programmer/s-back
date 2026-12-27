/**
 * The reorder rule — when a product is "low", and how much to buy.
 *
 * Mirrored exactly in the web client (components/purchase-orders/poModel.ts)
 * so the low-stock alert, the Procurement badge and the suggested orders all
 * agree. They used to disagree: the alert fell back to the store's default
 * threshold, but suggestions only counted products with their own reorder
 * point AND a supplier, so most shops were told "low stock" by one screen and
 * "nothing to reorder" by the next.
 */

/** Used when neither the product nor the store sets a threshold. */
export const FALLBACK_THRESHOLD = 5;

/** The product's own reorder point, else the store's low-stock threshold, else 5. */
export const thresholdFor = (reorderPoint: unknown, storeThreshold: unknown): number => {
    const rp = Number(reorderPoint) || 0;
    if (rp > 0) return rp;
    const st = Number(storeThreshold) || 0;
    return st > 0 ? st : FALLBACK_THRESHOLD;
};

export interface ReorderInput {
    stock: unknown;
    reorderPoint: unknown;
    safetyStock?: unknown;
    unitsPerCarton?: unknown;
    unitOfMeasure?: string | null;
}

/** At or below its threshold. */
export const isLow = (p: ReorderInput, storeThreshold: unknown): boolean =>
    (Number(p.stock) || 0) <= thresholdFor(p.reorderPoint, storeThreshold);

/**
 * How much to buy: enough to reach twice the threshold (or threshold plus
 * safety stock, if that is more). Topping up only to the threshold left the
 * product "low" again after its very next sale.
 *
 * Whole units are rounded up to full cartons when the product has a carton
 * size, because that is how suppliers sell them. Weighed goods keep two
 * decimals. Never less than one.
 */
export const reorderQuantity = (p: ReorderInput, storeThreshold: unknown): number => {
    const threshold = thresholdFor(p.reorderPoint, storeThreshold);
    const target = Math.max(threshold * 2, threshold + (Number(p.safetyStock) || 0));
    const need = target - (Number(p.stock) || 0);
    const isKg = p.unitOfMeasure === 'kg';

    if (isKg) return Math.max(0.01, Math.ceil(need * 100) / 100);

    let qty = Math.max(1, Math.ceil(need));
    const carton = Math.floor(Number(p.unitsPerCarton) || 0);
    if (carton > 1) qty = Math.ceil(qty / carton) * carton;
    return qty;
};

/**
 * The same rule as SQL, for counts that run in the database.
 *
 * Every server-side low-stock figure (the metrics layer, Business Manager, the
 * AI context) uses this so it cannot fall back to its own default: the
 * dashboards had drifted to `COALESCE(reorder_point, 5)` (ignores the store
 * threshold, and a reorder point of 0 meant "never low") and to a default of
 * 10. Untracked items — room nights, made-to-order dishes — have no shelf to
 * run low, so they never count.
 *
 * `alias` is the products alias ('' for none); `storeThresholdSql` is a bound
 * parameter or column holding the store's low-stock threshold.
 */
export const lowStockSql = (alias: string, storeThresholdSql: string): string => {
    const p = alias ? `${alias}.` : '';
    return `${p}status = 'active' AND ${p}track_stock IS NOT FALSE AND ${p}stock <= ${thresholdSql(alias, storeThresholdSql)}`;
};

/**
 * What the stock on hand is worth at cost: the ONE rule, and the one the
 * Inventory account keeps to. Only active items that carry stock; a dish or a
 * room night has no shelf, whatever number its stock column holds. Stock below
 * zero counts against the total, as it does in the books.
 */
export const stockValueSql = (alias = ''): string => stockWorthSql(alias, 'cost_price');
/** How many units that is, by the same rule. */
export const stockUnitsSql = (alias = ''): string => {
    const p = alias ? `${alias}.` : '';
    return `COALESCE(SUM(${p}stock) FILTER (WHERE ${p}status = 'active' AND ${p}track_stock IS NOT FALSE), 0)`;
};
/** The same stock at its selling price. */
export const stockRetailSql = (alias = ''): string => stockWorthSql(alias, 'price');

const stockWorthSql = (alias: string, column: 'cost_price' | 'price'): string => {
    const p = alias ? `${alias}.` : '';
    return `COALESCE(SUM(${p}stock * COALESCE(${p}${column}, 0)) FILTER (WHERE ${p}status = 'active' AND ${p}track_stock IS NOT FALSE), 0)`;
};

/** The threshold itself as SQL — the product's point, else the store's, else 5. */
export const thresholdSql = (alias: string, storeThresholdSql: string): string => {
    const p = alias ? `${alias}.` : '';
    return `(CASE WHEN COALESCE(${p}reorder_point, 0) > 0 THEN ${p}reorder_point
                 WHEN COALESCE(${storeThresholdSql}, 0) > 0 THEN ${storeThresholdSql}
                 ELSE ${FALLBACK_THRESHOLD} END)`;
};

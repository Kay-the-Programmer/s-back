/**
 * Store automations — the database side. The rules themselves are in
 * automation.ts; everything here is store-scoped reads plus a few writes the
 * owner approves (reorder points, prices) and one nightly summary.
 */
import { BUSINESS_TZ } from '../utils/businessTime';
import db from '../db_client';
import { generateId } from '../utils/helpers';
import { isLow, thresholdFor } from './reorder';
import {
    VELOCITY_WINDOW_DAYS, leadTimeDays, learnedReorderPoint, reorderPointChanged, storableReorderPoint,
    stockHealthIssues, StockIssue, priceSuggestion, median, marginOf, priceForMargin, DEFAULT_TARGET_MARGIN,
    formatDaySummary,
} from './automation';

/** Net units sold (returns taken off), cancelled sales ignored. */
const SOLD_UNITS_SQL = `
    SELECT si.product_id,
           SUM(si.quantity - COALESCE(si.returned_quantity, 0)) FILTER (WHERE s."timestamp" >= NOW() - INTERVAL '14 days') AS sold14,
           SUM(si.quantity - COALESCE(si.returned_quantity, 0)) FILTER (WHERE s."timestamp" >= NOW() - INTERVAL '30 days') AS sold30,
           SUM(si.quantity - COALESCE(si.returned_quantity, 0)) FILTER (WHERE s."timestamp" >= NOW() - INTERVAL '60 days') AS sold60
    FROM sale_items si
    JOIN sales s ON s.transaction_id = si.sale_id AND s.store_id = si.store_id
    WHERE si.store_id = $1
      AND s.fulfillment_status <> 'cancelled'
      AND s."timestamp" >= NOW() - INTERVAL '60 days'
    GROUP BY si.product_id`;

const soldMap = async (storeId: string) => {
    const { rows } = await db.query(SOLD_UNITS_SQL, [storeId]);
    return new Map(rows.map((r: any) => [r.product_id, {
        sold14: Number(r.sold14) || 0, sold30: Number(r.sold30) || 0, sold60: Number(r.sold60) || 0,
    }]));
};

/** Lead time per supplier from its own completed orders. */
const leadTimes = async (storeId: string) => {
    const { rows } = await db.query(`
        SELECT supplier_id, EXTRACT(EPOCH FROM (received_at - ordered_at)) / 86400 AS days
        FROM purchase_orders
        WHERE store_id = $1 AND supplier_id IS NOT NULL
          AND ordered_at IS NOT NULL AND received_at IS NOT NULL AND received_at > ordered_at
        ORDER BY received_at DESC
        LIMIT 500`, [storeId]);
    const bySupplier = new Map<string, number[]>();
    for (const r of rows) {
        const list = bySupplier.get(r.supplier_id) || [];
        if (list.length < 10) list.push(Number(r.days)); // the last ten orders are what matters
        bySupplier.set(r.supplier_id, list);
    }
    return (supplierId: string | null) => leadTimeDays(supplierId ? bySupplier.get(supplierId) || [] : []);
};

// ── Reorder points ──────────────────────────────────────────────────────────

export interface ReorderPointRow {
    productId: string; name: string; sku: string; unitOfMeasure: string;
    supplierName: string | null; stock: number;
    /** The threshold in force now: the product's own, else the shop's default. */
    current: number; currentIsShopDefault: boolean;
    learned: number; unitsSold30: number; leadTimeDays: number;
}

export const reorderPointSuggestions = async (storeId: string): Promise<ReorderPointRow[]> => {
    const [sold, leadFor, products, settings] = await Promise.all([
        soldMap(storeId),
        leadTimes(storeId),
        db.query(`
            SELECT p.id, p.name, p.sku, p.stock, p.reorder_point, p.unit_of_measure, p.supplier_id, p.created_at,
                   s.name AS supplier_name
            FROM products p
            LEFT JOIN suppliers s ON s.id = p.supplier_id AND s.store_id = p.store_id
            WHERE p.store_id = $1 AND p.status = 'active' AND COALESCE(p.track_stock, TRUE)
            ORDER BY p.name`, [storeId]),
        db.query('SELECT low_stock_threshold FROM store_settings WHERE store_id = $1', [storeId]),
    ]);
    const storeThreshold = settings.rows[0]?.low_stock_threshold;

    const out: ReorderPointRow[] = [];
    for (const p of products.rows) {
        const s = sold.get(p.id);
        if (!s || s.sold30 <= 0) continue;
        // A product added a week ago has a week of history, not thirty days.
        const ageDays = p.created_at ? (Date.now() - new Date(p.created_at).getTime()) / 86400000 : VELOCITY_WINDOW_DAYS;
        const windowDays = Math.min(VELOCITY_WINDOW_DAYS, Math.max(7, Math.ceil(ageDays)));
        const lead = leadFor(p.supplier_id);
        const learned = learnedReorderPoint({ unitsSold: s.sold30, windowDays, leadTimeDays: lead, unitOfMeasure: p.unit_of_measure });
        // Compared with what is in force now, so "none" set on the product
        // still counts the shop default the alerts are already using.
        const current = thresholdFor(p.reorder_point, storeThreshold);
        if (learned == null || !reorderPointChanged(current, learned)) continue;
        out.push({
            productId: p.id, name: p.name, sku: p.sku, unitOfMeasure: p.unit_of_measure,
            supplierName: p.supplier_name || null, stock: Number(p.stock) || 0,
            current, currentIsShopDefault: !(Number(p.reorder_point) > 0),
            learned: storableReorderPoint(learned), unitsSold30: s.sold30, leadTimeDays: lead,
        });
    }
    return out;
};

/** Writes the learned value for the chosen products. Recomputed here, never taken from the client. */
export const applyReorderPoints = async (storeId: string, productIds: string[]) => {
    const wanted = new Set(productIds);
    const rows = (await reorderPointSuggestions(storeId)).filter(r => wanted.has(r.productId));
    for (const r of rows) {
        await db.query('UPDATE products SET reorder_point = $1 WHERE id = $2 AND store_id = $3', [r.learned, r.productId, storeId]);
    }
    return rows;
};

// ── Stock health ────────────────────────────────────────────────────────────

export interface StockHealthRow extends StockIssue {
    productId: string; name: string; sku: string; stock: number; price: number; costPrice: number | null;
}

export const stockHealth = async (storeId: string): Promise<StockHealthRow[]> => {
    const [sold, products] = await Promise.all([
        soldMap(storeId),
        db.query(`
            SELECT id, name, sku, stock, price, cost_price, track_stock, created_at
            FROM products WHERE store_id = $1 AND status = 'active'`, [storeId]),
    ]);
    // Dead stock is measured from the last delivery, not from when the product was created.
    const { rows: lastIn } = await db.query(`
        SELECT poi.product_id, MAX(po.received_at) AS last_received
        FROM purchase_order_items poi JOIN purchase_orders po ON po.id = poi.po_id
        WHERE poi.store_id = $1 AND po.received_at IS NOT NULL
        GROUP BY poi.product_id`, [storeId]);
    const received = new Map(lastIn.map((r: any) => [r.product_id, r.last_received]));

    const out: StockHealthRow[] = [];
    for (const p of products.rows) {
        const s = sold.get(p.id) || { sold14: 0, sold30: 0, sold60: 0 };
        const since = received.get(p.id) || p.created_at;
        const ageDays = since ? (Date.now() - new Date(since).getTime()) / 86400000 : 0;
        for (const issue of stockHealthIssues({
            stock: p.stock, price: p.price, costPrice: p.cost_price, trackStock: p.track_stock,
            soldLast14Days: s.sold14, soldLast60Days: s.sold60, ageDays,
        })) {
            out.push({
                ...issue, productId: p.id, name: p.name, sku: p.sku,
                stock: Number(p.stock) || 0, price: Number(p.price) || 0,
                costPrice: p.cost_price != null ? Number(p.cost_price) : null,
            });
        }
    }
    const rank = { high: 0, medium: 1, low: 2 };
    return out.sort((a, b) => rank[a.severity] - rank[b.severity] || a.name.localeCompare(b.name));
};

// ── Prices ──────────────────────────────────────────────────────────────────

/** Median margin each product earned on sales in the last 90 days, where the cost was known. */
const usualMargins = async (storeId: string) => {
    const { rows } = await db.query(`
        SELECT si.product_id, si.price_at_sale, si.cost_at_sale
        FROM sale_items si JOIN sales s ON s.transaction_id = si.sale_id AND s.store_id = si.store_id
        WHERE si.store_id = $1 AND s.fulfillment_status <> 'cancelled'
          AND s."timestamp" >= NOW() - INTERVAL '90 days'
          AND si.cost_at_sale > 0 AND si.price_at_sale > 0`, [storeId]);
    const per = new Map<string, number[]>();
    for (const r of rows) {
        const m = marginOf(r.price_at_sale, r.cost_at_sale);
        if (m == null) continue;
        const list = per.get(r.product_id) || [];
        list.push(m);
        per.set(r.product_id, list);
    }
    const out = new Map<string, number>();
    per.forEach((list, id) => { const m = median(list); if (m != null && m > 0) out.set(id, m); });
    return out;
};

export interface PriceSuggestionRow {
    productId: string; name: string; sku: string; price: number; costPrice: number;
    currentMargin: number; targetMargin: number; suggestedPrice: number; basedOnHistory: boolean;
}

export const priceSuggestions = async (storeId: string): Promise<PriceSuggestionRow[]> => {
    const [usual, products] = await Promise.all([
        usualMargins(storeId),
        db.query(`SELECT id, name, sku, price, cost_price FROM products
                  WHERE store_id = $1 AND status = 'active' AND cost_price > 0 AND price > 0`, [storeId]),
    ]);
    const out: PriceSuggestionRow[] = [];
    for (const p of products.rows) {
        const history = usual.get(p.id) ?? null;
        const s = priceSuggestion({ price: p.price, costPrice: p.cost_price, usualMargin: history });
        if (!s) continue;
        out.push({
            productId: p.id, name: p.name, sku: p.sku, price: Number(p.price), costPrice: Number(p.cost_price),
            ...s, basedOnHistory: history != null,
        });
    }
    return out.sort((a, b) => (b.targetMargin - b.currentMargin) - (a.targetMargin - a.currentMargin));
};

export const applyPrices = async (storeId: string, productIds: string[]) => {
    const wanted = new Set(productIds);
    const rows = (await priceSuggestions(storeId)).filter(r => wanted.has(r.productId));
    for (const r of rows) {
        await db.query('UPDATE products SET price = $1 WHERE id = $2 AND store_id = $3', [r.suggestedPrice, r.productId, storeId]);
    }
    return rows;
};

/** A starting price for a new product: the category's usual margin, else the shop's, else 25%. */
export const suggestNewPrice = async (storeId: string, cost: number, categoryId?: string | null) => {
    if (!(cost > 0)) return null;
    const { rows } = await db.query(`
        SELECT p.category_id, p.price, p.cost_price FROM products p
        WHERE p.store_id = $1 AND p.status = 'active' AND p.price > 0 AND p.cost_price > 0`, [storeId]);
    const all = rows.map((r: any) => ({ cat: r.category_id, m: marginOf(r.price, r.cost_price) })).filter(r => r.m != null && r.m > 0);
    const inCategory = categoryId ? all.filter(r => r.cat === categoryId) : [];
    const source = inCategory.length >= 3 ? 'category' : all.length >= 3 ? 'store' : 'default';
    const margin = source === 'category' ? median(inCategory.map(r => r.m))!
        : source === 'store' ? median(all.map(r => r.m))! : DEFAULT_TARGET_MARGIN;
    return { price: priceForMargin(cost, margin), margin, source };
};

/** The shop's own product first; otherwise null (the caller may try a public database). */
export const findByBarcode = async (storeId: string, code: string) => {
    const { rows } = await db.query(`
        SELECT id, name, sku, barcode, price, cost_price, stock, category_id, status
        FROM products WHERE store_id = $1 AND (barcode = $2 OR sku = $2)
        ORDER BY (status = 'active') DESC LIMIT 1`, [storeId, code]);
    return rows[0] || null;
};

// ── End-of-day summary ──────────────────────────────────────────────────────

/** Zambia by default; shops run on local time, the server on UTC. */
export const SUMMARY_TZ = BUSINESS_TZ;
export const SUMMARY_HOUR = Number(process.env.AUTOMATION_SUMMARY_HOUR) || 21;

export const daySummary = async (storeId: string, localDate: string) => {
    const [store, sales, items, till] = await Promise.all([
        db.query(`SELECT s.name, ss.currency, ss.low_stock_threshold FROM stores s
                  LEFT JOIN store_settings ss ON ss.store_id = s.id WHERE s.id = $1`, [storeId]),
        db.query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(total - tax), 0) AS revenue FROM sales
                  WHERE store_id = $1 AND fulfillment_status <> 'cancelled'
                    AND ("timestamp" AT TIME ZONE $2)::date = $3::date`, [storeId, SUMMARY_TZ, localDate]),
        db.query(`SELECT p.name, SUM(si.quantity - COALESCE(si.returned_quantity,0)) AS qty,
                         SUM((si.price_at_sale - si.cost_at_sale) * (si.quantity - COALESCE(si.returned_quantity,0)))
                             FILTER (WHERE si.cost_at_sale IS NOT NULL) AS profit
                  FROM sale_items si JOIN sales s ON s.transaction_id = si.sale_id AND s.store_id = si.store_id
                  JOIN products p ON p.id = si.product_id
                  WHERE si.store_id = $1 AND s.fulfillment_status <> 'cancelled'
                    AND (s."timestamp" AT TIME ZONE $2)::date = $3::date
                  GROUP BY p.name ORDER BY qty DESC`, [storeId, SUMMARY_TZ, localDate]),
        db.query(`SELECT SUM(variance) AS v, COUNT(*)::int AS n FROM cash_sessions
                  WHERE store_id = $1 AND status = 'closed'
                    AND (closed_at AT TIME ZONE $2)::date = $3::date`, [storeId, SUMMARY_TZ, localDate]),
    ]);
    const st = store.rows[0] || {};
    const { rows: stockRows } = await db.query(
        `SELECT stock, reorder_point FROM products WHERE store_id = $1 AND status = 'active' AND COALESCE(track_stock, TRUE)`, [storeId]);
    const lowStockCount = stockRows.filter((r: any) => isLow({ stock: r.stock, reorderPoint: r.reorder_point }, st.low_stock_threshold)).length;
    const issues = await stockHealth(storeId);
    const profitVals = items.rows.map((r: any) => r.profit).filter((v: any) => v != null);

    return formatDaySummary({
        storeName: st.name || 'Your shop',
        dateLabel: localDate,
        currency: st.currency?.symbol || 'K',
        salesCount: sales.rows[0].n,
        revenue: Number(sales.rows[0].revenue) || 0,
        profit: profitVals.length ? profitVals.reduce((a: number, v: any) => a + Number(v), 0) : null,
        cashVariance: till.rows[0].n > 0 ? Number(till.rows[0].v) || 0 : null,
        topItems: items.rows.slice(0, 3).map((r: any) => ({ name: r.name, quantity: Number(r.qty) || 0 })),
        lowStockCount,
        issueCount: issues.filter(i => i.severity !== 'low').length,
    });
};

/** Local date and hour in the summary timezone. */
export const localNow = (now = new Date()) => {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: SUMMARY_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
    }).formatToParts(now);
    const get = (t: string) => parts.find(p => p.type === t)?.value || '';
    return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) };
};

/**
 * Hourly job: after SUMMARY_HOUR local time, every store that sold something
 * today gets one in-app notification. reference_id makes it once per store per
 * day, so restarts and repeated runs never double-send.
 */
export const runDaySummaries = async (now = new Date()) => {
    const { date, hour } = localNow(now);
    if (hour < SUMMARY_HOUR) return 0;
    const { rows: stores } = await db.query(`
        SELECT DISTINCT s.store_id FROM sales s
        WHERE ("timestamp" AT TIME ZONE $1)::date = $2::date AND s.store_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.store_id = s.store_id AND n.reference_id = $3)`,
        [SUMMARY_TZ, date, `day-summary:${date}`]);
    let sent = 0;
    for (const { store_id } of stores) {
        try {
            const { title, message } = await daySummary(store_id, date);
            await db.query(
                `INSERT INTO notifications (id, store_id, title, message, type, is_read, link, reference_id, created_at)
                 VALUES ($1, $2, $3, $4, 'info', false, '/reports', $5, NOW())`,
                [generateId('notif'), store_id, title, message, `day-summary:${date}`]);
            sent++;
        } catch (err) {
            console.error(`[day-summary] store ${store_id} failed:`, err);
        }
    }
    return sent;
};

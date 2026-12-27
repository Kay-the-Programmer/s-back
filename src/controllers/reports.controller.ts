import express from 'express';
import { round2 as r2 } from '../utils/money';
import db from '../db_client';
import { toCamelCase } from '../utils/helpers';
import { getDayStartHour } from '../utils/dayStart';
import { sqlTradingDay } from '../utils/businessTime';
import { LINE_REVENUE, LINE_SHARE, LINE_COST, LINE_QUANTITY, NOT_CANCELLED, periodBounds } from '../utils/revenue';
import { roleHasPermission, Role } from '../auth/rbac';
import { afterInclusive, loadProfitTrend } from '../services/profit.service';
import { loadMoneyFlow } from '../services/money-flow.service';
import { stockRetailSql, stockUnitsSql } from '../services/reorder';
import { loadSalesBridge } from '../services/sales-bridge.service';

/**
 * May this caller be shown cost, profit and margin?
 *
 * `reports:dashboard` is the permission that marks someone as entitled to the
 * shop's money — an admin, an inventory manager or the platform operator. A
 * cashier holds `sales:perform`, which is what gates the routes in this file,
 * so WITHOUT this check a staff token could read per-product cost and margin
 * for any date range. Nothing staff-facing asked for it, which is exactly why
 * it went unnoticed: the line was drawn in the UI and not in the API.
 */
const canSeeMoney = (req: express.Request): boolean =>
    roleHasPermission(req.user?.role as Role | undefined, 'reports:dashboard');

/**
 * How sure a product line's cost is, by item kind (services/itemKind):
 *  actual   — a stock item: the cost really left Inventory.
 *  estimate — a dish with a plate cost on every line sold: margin is an estimate.
 *  partial  — a dish sold partly without a plate cost: estimate covers some lines.
 *  unknown  — a dish with no plate cost at all: its margin is NOT 100%, it is unknown.
 *  none     — a room night: no cost of sale exists; income only.
 */
type CostBasis = 'actual' | 'estimate' | 'partial' | 'unknown' | 'none';
const costBasisOf = (r: any): { itemKind: string; costBasis: CostBasis; estimatedCost: number | null; estimatedProfit: number | null } => {
    const kind = r.item_kind || 'stock';
    if (kind === 'room') return { itemKind: kind, costBasis: 'none', estimatedCost: null, estimatedProfit: null };
    if (kind !== 'made_to_order') return { itemKind: kind, costBasis: 'actual', estimatedCost: null, estimatedProfit: null };
    const missing = parseInt(r.lines_without_estimate, 10) || 0;
    const est = r.est_cost === null || r.est_cost === undefined ? null : parseFloat(r.est_cost);
    if (est === null) return { itemKind: kind, costBasis: 'unknown', estimatedCost: null, estimatedProfit: null };
    const revenue = parseFloat(r.revenue) || 0;
    return {
        itemKind: kind,
        costBasis: missing > 0 ? 'partial' : 'estimate',
        estimatedCost: r2(est),
        estimatedProfit: r2(revenue - est),
    };
};

/**
 * GET /reports/dashboard: the shop's figures for a period, as the Windows and
 * Android reports screens show them.
 *
 * Nothing is added up here. Sales, profit and costs come from the ledger
 * (services/sales-bridge, services/profit) and money in and out from
 * services/money-flow, so this can only agree with the web dashboard, Books
 * and the assistant.
 */
export const getDashboardData = async (req: express.Request, res: express.Response) => {
    const { startDate, endDate } = req.query as { startDate: string, endDate: string };
    if (!startDate || !endDate) {
        return res.status(400).json({ message: 'Choose the dates this report should cover.' });
    }

    try {
        const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
        if (!storeId) {
            return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
        }
        // Trading day, not calendar day: a bar's after-midnight sales stay
        // with the night they belong to (see utils/businessTime).
        const dayStartHour = await getDayStartHour(storeId);
        const [periodStart, periodEnd] = periodBounds(startDate, endDate, dayStartHour);
        const endExclusive = afterInclusive(periodEnd);
        const inPeriod = [periodStart, periodEnd, storeId];

        const [bridge, days, money, topProducts, byCategory, stock, customers, recentOrders] = await Promise.all([
            loadSalesBridge(storeId, periodStart, endExclusive, dayStartHour),
            loadProfitTrend(storeId, periodStart, endExclusive, dayStartHour, at => `${sqlTradingDay(at, dayStartHour)}::text`),
            loadMoneyFlow(storeId, periodStart, endExclusive, dayStartHour),
            db.query(
                `SELECT p.name, SUM(${LINE_QUANTITY}) AS quantity, SUM(${LINE_REVENUE}) AS revenue
                   FROM sale_items si
                   JOIN products p ON si.product_id = p.id AND p.store_id = $3
                   JOIN sales s ON si.sale_id = s.transaction_id AND s.store_id = $3
                  WHERE s.timestamp BETWEEN $1 AND $2 AND ${NOT_CANCELLED} AND si.store_id = $3
                  GROUP BY p.name HAVING SUM(${LINE_QUANTITY}) > 0
                  ORDER BY revenue DESC LIMIT 10`, inPeriod),
            db.query(
                `SELECT c.name, SUM(${LINE_REVENUE}) AS revenue
                   FROM sale_items si
                   JOIN products p ON si.product_id = p.id AND p.store_id = $3
                   JOIN categories c ON p.category_id = c.id AND c.store_id = $3
                   JOIN sales s ON si.sale_id = s.transaction_id AND s.store_id = $3
                  WHERE s.timestamp BETWEEN $1 AND $2 AND ${NOT_CANCELLED} AND si.store_id = $3
                  GROUP BY c.name HAVING SUM(${LINE_QUANTITY}) > 0
                  ORDER BY revenue DESC`, inPeriod),
            // Made-to-order dishes and room nights have no stock to count.
            db.query(
                `SELECT COUNT(*)::int AS products,
                        ${stockUnitsSql()} AS units,
                        ${stockRetailSql()} AS retail
                   FROM products WHERE status = 'active' AND store_id = $1`, [storeId]),
            db.query('SELECT COUNT(*)::int AS c FROM customers WHERE store_id = $1', [storeId]),
            db.query(
                `SELECT s.transaction_id, s.timestamp, s.total, s.payment_status, s.channel, c.name AS customer_name
                   FROM sales s LEFT JOIN customers c ON s.customer_id = c.id AND c.store_id = s.store_id
                  WHERE s.store_id = $1 ORDER BY s.timestamp DESC LIMIT 20`, [storeId]),
        ]);

        const { revenue, cogs, grossProfit, operating, operatingLines, netProfit } = bridge.profit;
        const shareOfSales = (v: number) => (revenue > 0 ? (v / revenue) * 100 : 0);
        const salesTrend = Object.fromEntries(days.map(d => {
            const gross = d.revenue - d.cogs;
            return [d.bucket, { revenue: d.revenue, grossProfit: gross, profit: gross, expenses: d.operating, netIncome: gross - d.operating }];
        }));

        res.status(200).json(toCamelCase({
            sales: {
                totalRevenue: revenue,
                grossProfit,
                totalProfit: grossProfit, // the name the installed Windows and Android apps read
                netIncome: netProfit,
                totalOperatingExpenses: operating,
                expensesBreakdown: operatingLines,
                totalCogs: cogs,
                totalTransactions: bridge.orders,
                avgSaleValue: bridge.averageSale,
                grossMargin: shareOfSales(grossProfit),
                netMargin: shareOfSales(netProfit),
                salesTrend,
                topProductsByRevenue: topProducts.rows.map((r: any) => ({ name: r.name, quantity: Number(r.quantity) || 0, revenue: Number(r.revenue) || 0 })),
                salesByCategory: byCategory.rows.map((r: any) => ({ name: r.name, revenue: Number(r.revenue) || 0 })),
                recentOrders: recentOrders.rows.map((r: any) => ({
                    transactionId: r.transaction_id,
                    timestamp: r.timestamp,
                    total: Number(r.total) || 0,
                    paymentStatus: r.payment_status,
                    customerName: r.customer_name,
                    channel: r.channel,
                })),
            },
            inventory: {
                totalRetailValue: Number(stock.rows[0].retail) || 0,
                totalUnits: Number(stock.rows[0].units) || 0,
                totalProducts: stock.rows[0].products,
            },
            customers: { totalCustomers: customers.rows[0].c },
            cashflow: {
                totalInflow: money.moneyIn,
                totalOutflow: money.moneyOut,
                netCashflow: r2(money.moneyIn - money.moneyOut),
            },
        }));
    } catch (error) {
        console.error("Error generating dashboard data:", error);
        res.status(500).json({ message: "Error generating report data" });
    }
};

export const getDailySalesWithProducts = async (req: express.Request, res: express.Response) => {
    const { startDate, endDate } = req.query as { startDate: string, endDate: string };
    if (!startDate || !endDate) {
        return res.status(400).json({ message: 'Choose the dates this report should cover.' });
    }

    try {
        const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
        if (!storeId) {
            return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
        }
        // Trading day, not calendar day: a bar's after-midnight sales stay
        // with the night they belong to (see utils/businessTime).
        const dayStartHour = await getDayStartHour(storeId);
        const [periodStart, adjustedEndDate] = periodBounds(startDate, endDate, dayStartHour);
        const dailyItemsQuery = `
        SELECT
        ${sqlTradingDay('s.timestamp', dayStartHour)}:: text as date,
            p.name as product_name,
            SUM(si.quantity) as quantity,
            SUM(${LINE_REVENUE}) as revenue
            FROM sale_items si
            JOIN products p ON si.product_id = p.id AND p.store_id = $3
            JOIN sales s ON si.sale_id = s.transaction_id AND s.store_id = $3
            WHERE s.timestamp BETWEEN $1 AND $2 AND s.fulfillment_status IS DISTINCT FROM 'cancelled' AND s.store_id = $3 AND si.store_id = $3
            GROUP BY ${sqlTradingDay('s.timestamp', dayStartHour)}, p.name
            HAVING SUM(si.quantity) > 0
            ORDER BY ${sqlTradingDay('s.timestamp', dayStartHour)} ASC, revenue DESC;
        `;
        const result = await db.query(dailyItemsQuery, [periodStart, adjustedEndDate, storeId]);

        const grouped: Record<string, { date: string; totalRevenue: number; totalQuantity: number; items: { name: string; quantity: number; revenue: number }[] }> = {};
        for (const row of result.rows) {
            const dateStr = row.date;
            if (!grouped[dateStr]) {
                grouped[dateStr] = { date: dateStr, totalRevenue: 0, totalQuantity: 0, items: [] };
            }
            const qty = Number(row.quantity) || 0;
            const rev = parseFloat(row.revenue);
            grouped[dateStr].items.push({ name: row.product_name, quantity: qty, revenue: rev });
            grouped[dateStr].totalQuantity += qty;
            grouped[dateStr].totalRevenue += rev;
        }

        // Return as ordered array by date
        const daily = Object.values(grouped).sort((a, b) => a.date.localeCompare(b.date));
        res.status(200).json(toCamelCase({ daily }));
    } catch (error) {
        console.error('Error generating daily sales with products:', error);
        res.status(500).json({ message: 'Error generating daily sales report' });
    }
};

/**
 * Units sold per product over a period.
 *
 * Unlike the LIMIT-10 topProducts arrays on /reports/dashboard this covers the
 * FULL catalogue for the range, sortable and searchable, so an owner can answer
 * "how many of X did we sell this month". Quantities are net of returns and
 * grouped by product id (not name), so two products sharing a name stay
 * distinct — and a renamed product keeps one row.
 */
export const getProductSales = async (req: express.Request, res: express.Response) => {
    const { startDate, endDate, channel } = req.query as { [key: string]: string };
    if (!startDate || !endDate) {
        return res.status(400).json({ message: 'Choose the dates this report should cover.' });
    }
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';

    // Whitelisted so the sort can be interpolated safely.
    const SORTS: { [key: string]: string } = {
        quantity: 'net_quantity',
        revenue: 'revenue',
        name: 'p.name',
        sku: 'p.sku',
        transactions: 'transaction_count',
        profit: 'profit',
    };
    // Sorting by profit is itself a disclosure: the ORDER of the rows reveals
    // the ranking even when the numbers are withheld. A caller who may not see
    // the figure is sorted by quantity instead.
    const requestedSort = String(req.query.sortBy || '');
    const sortKey = (requestedSort === 'profit' && !canSeeMoney(req)) ? 'quantity' : requestedSort;
    const sortBy = SORTS[sortKey] || SORTS.quantity;
    const sortOrder = String(req.query.sortOrder).toLowerCase() === 'asc' ? 'ASC' : 'DESC';

    try {
        const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
        if (!storeId) {
            return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
        }
        // Trading day, not calendar day: a bar's after-midnight sales stay
        // with the night they belong to (see utils/businessTime).
        const dayStartHour = await getDayStartHour(storeId);
        const [periodStart, adjustedEndDate] = periodBounds(startDate, endDate, dayStartHour);

        const params: any[] = [periodStart, adjustedEndDate, storeId];
        let extra = '';
        if (channel) {
            params.push(channel);
            extra += ` AND s.channel = $${params.length}`;
        }
        if (search) {
            params.push(`%${search}%`);
            extra += ` AND (p.name ILIKE $${params.length} OR p.sku ILIKE $${params.length} OR p.barcode ILIKE $${params.length})`;
        }

        // Revenue must be NET OF THE ORDER-LEVEL DISCOUNT, which lives on the
        // sale, not the line. Summing raw line prices reported more than the
        // dashboard and the sales history for any discounted sale (a K400 basket
        // sold for K360 was reported as K400). The discount is apportioned across
        // the sale's lines in proportion to their value, so the products of one
        // sale still add up to `subtotal - discount` — the platform's single
        // revenue definition (accrual, ex-tax, net of discount, no cancelled).
        const lineRevenue = LINE_REVENUE;
        const lineCost = LINE_COST;

        const query = `
            SELECT p.id as product_id,
                   p.name,
                   p.sku,
                   c.name as category_name,
                   SUM(si.quantity) as gross_quantity,
                   SUM(si.quantity) as net_quantity,
                   SUM(${lineRevenue}) as revenue,
                   SUM(${lineCost}) as cost,
                   SUM(${lineRevenue}) - SUM(${lineCost}) as profit,
                   COUNT(DISTINCT s.transaction_id) as transaction_count,
                   p.item_kind,
                   -- A dish's plate cost, as recorded on each line: an
                   -- estimate, never posted. Lines sold with no plate cost
                   -- are counted so the margin can say it is partial.
                   SUM(si.est_cost_at_sale * si.quantity) as est_cost,
                   COUNT(*) FILTER (WHERE si.est_cost_at_sale IS NULL) as lines_without_estimate
            FROM sale_items si
            JOIN products p ON si.product_id = p.id AND p.store_id = $3
            LEFT JOIN categories c ON p.category_id = c.id
            JOIN sales s ON si.sale_id = s.transaction_id AND s.store_id = $3
            WHERE s.timestamp BETWEEN $1 AND $2
              AND s.fulfillment_status IS DISTINCT FROM 'cancelled'
              AND s.store_id = $3 AND si.store_id = $3
              ${extra}
            GROUP BY p.id, p.name, p.sku, c.name, p.item_kind
            HAVING SUM(si.quantity) > 0
            ORDER BY ${sortBy} ${sortOrder}, p.name ASC
        `;

        const result = await db.query(query, params);

        // Returns are counted in the period they HAPPENED, dated by the return —
        // the same rule the dashboard and COGS follow. Reading
        // sale_items.returned_quantity here would have dated them by the sale
        // instead, so a later refund would retroactively change a closed month.
        const returnsResult = await db.query(
            `SELECT ri.product_id,
                    MAX(ri.product_name) as product_name,
                    MAX(p.sku) as sku,
                    MAX(c.name) as category_name,
                    SUM(ri.quantity) as returned_quantity,
                    SUM(ri.quantity * si.price_at_sale * ${LINE_SHARE}) as returned_value
             FROM return_items ri
             JOIN returns r ON ri.return_id = r.id AND r.store_id = $3
             LEFT JOIN products p ON p.id = ri.product_id AND p.store_id = $3
             LEFT JOIN categories c ON p.category_id = c.id
             LEFT JOIN sales s ON s.transaction_id = r.original_sale_id AND s.store_id = $3
             LEFT JOIN sale_items si ON si.sale_id = r.original_sale_id
                  AND si.product_id = ri.product_id AND si.store_id = $3 AND (ri.sale_item_id IS NULL OR ri.sale_item_id = si.id)
             WHERE ${NOT_CANCELLED} AND r.timestamp BETWEEN $1 AND $2 AND ri.store_id = $3
             GROUP BY ri.product_id`,
            [periodStart, adjustedEndDate, storeId],
        );
        const returnsByProduct = new Map<string, any>(
            returnsResult.rows.map((r: any) => [r.product_id, {
                quantity: Number(r.returned_quantity) || 0,
                value: parseFloat(r.returned_value) || 0,
                name: r.product_name,
                sku: r.sku,
                categoryName: r.category_name,
            }]),
        );

        const items = result.rows.map((r: any) => ({
            productId: r.product_id,
            name: r.name,
            sku: r.sku,
            categoryName: r.category_name || 'Uncategorized',
            grossQuantity: Number(r.gross_quantity) || 0,
            /** Units returned IN this period (may relate to an earlier sale). */
            returnedQuantity: returnsByProduct.get(r.product_id)?.quantity || 0,
            returnedValue: returnsByProduct.get(r.product_id)?.value || 0,
            quantity: Number(r.net_quantity) || 0,
            revenue: parseFloat(r.revenue) || 0,
            cost: parseFloat(r.cost) || 0,
            profit: parseFloat(r.profit) || 0,
            transactionCount: parseInt(r.transaction_count, 10) || 0,
            ...costBasisOf(r),
        }));

        // A product returned in this period but not sold in it still belongs on
        // the report — otherwise the returns column silently omits them.
        const sold = new Set(items.map(i => i.productId));
        for (const [productId, r] of returnsByProduct) {
            if (sold.has(productId) || r.quantity <= 0) continue;
            items.push({
                productId,
                name: r.name || 'Unknown product',
                sku: r.sku || null,
                categoryName: r.categoryName || 'Uncategorized',
                grossQuantity: 0,
                returnedQuantity: r.quantity,
                returnedValue: r.value,
                quantity: 0,
                revenue: 0,
                cost: 0,
                profit: 0,
                transactionCount: 0,
                itemKind: 'stock',
                costBasis: 'actual' as CostBasis,
                estimatedCost: null,
                estimatedProfit: null,
            });
        }

        const totals = items.reduce((a, i) => ({
            products: a.products + 1,
            quantity: a.quantity + i.quantity,
            returnedQuantity: a.returnedQuantity + i.returnedQuantity,
            revenue: a.revenue + i.revenue,
            profit: a.profit + i.profit,
        }), { products: 0, quantity: 0, returnedQuantity: 0, revenue: 0, profit: 0 });

        // From the product lines to the dashboard's Net sales, line by line
        // (services/sales-bridge). Only meaningful for the whole shop, so a
        // filtered report leaves it out. The rows above stay gross so they add
        // up; `other` also takes the odd cent of rounding between them.
        let net: Record<string, number> | null = null;
        if (!search && !channel) {
            const b = await loadSalesBridge(storeId, periodStart, afterInclusive(adjustedEndDate), dayStartHour);
            net = {
                returnsValue: b.refunds,
                delivery: b.delivery,
                cancelled: b.cancelled,
                other: r2(b.netSales - (r2(totals.revenue) + b.delivery - b.refunds + b.cancelled)),
                netRevenue: b.netSales,
            };
        }
        const fullTotals = { ...totals, ...(net || {}) };

        // The money columns are REMOVED from the response, not blanked to zero:
        // a zero is a figure a client would render and a reader would believe.
        // An absent key renders as nothing.
        if (!canSeeMoney(req)) {
            const { profit: _p, ...safeTotals } = fullTotals;
            const safeItems = items.map(({ cost: _c, profit: _pr, ...rest }) => rest);
            return res.status(200).json({ items: safeItems, totals: safeTotals, startDate, endDate });
        }

        res.status(200).json({ items, totals: fullTotals, startDate, endDate });
    } catch (error) {
        console.error('Error generating product sales report:', error);
        res.status(500).json({ message: 'Error generating product sales report' });
    }
};

export const getPersonalUseAdjustments = async (req: express.Request, res: express.Response) => {
    const { startDate, endDate } = req.query as { startDate: string, endDate: string };
    if (!startDate || !endDate) {
        return res.status(400).json({ message: 'Choose the dates this report should cover.' });
    }

    try {
        const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
        if (!storeId) {
            return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
        }
        // Trading day, not calendar day: a bar's after-midnight sales stay
        // with the night they belong to (see utils/businessTime).
        const dayStartHour = await getDayStartHour(storeId);
        const [periodStart, adjustedEndDate] = periodBounds(startDate, endDate, dayStartHour);
        const q = `
            SELECT id, "timestamp", user_name, action, details
            FROM audit_logs
            WHERE action = 'Stock Adjusted'
              AND details ILIKE '%Reason: Personal Use%'
              AND store_id = $1
              AND "timestamp" BETWEEN $2 AND $3
            ORDER BY "timestamp" DESC;
        `;
        const result = await db.query(q, [storeId, periodStart, adjustedEndDate]);

        const parseEntry = (row: any) => {
            const details: string = row.details || '';
            // Expected format: Product: "<name>" | From: <old> To: <new> | Reason: Personal Use
            const nameMatch = details.match(/Product:\s*"([^"]+)"/);
            const fromMatch = details.match(/From:\s*(\d+(?:\.\d+)?)/);
            const toMatch = details.match(/To:\s*(\d+(?:\.\d+)?)/);
            const productName = nameMatch ? nameMatch[1] : 'Unknown';
            const fromQty = fromMatch ? parseFloat(fromMatch[1]) : null;
            const toQty = toMatch ? parseFloat(toMatch[1]) : null;
            const change = (fromQty != null && toQty != null) ? (toQty - fromQty) : null;
            return {
                id: row.id,
                timestamp: row.timestamp,
                userName: row.user_name,
                productName,
                fromQty,
                toQty,
                change,
            };
        };

        const items = result.rows.map(parseEntry);
        res.status(200).json(toCamelCase({ items }));
    } catch (error) {
        console.error('Error generating personal use report:', error);
        res.status(500).json({ message: 'Error generating personal use report' });
    }
};

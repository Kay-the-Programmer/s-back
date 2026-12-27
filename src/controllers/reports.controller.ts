import express from 'express';
import db from '../db_client';
import { toCamelCase } from '../utils/helpers';
import { getDayStartHour } from '../utils/dayStart';
import { sqlTradingDay } from '../utils/businessTime';
import { LINE_REVENUE, LINE_SHARE, LINE_COST, LINE_QUANTITY, SALE_REVENUE, NOT_CANCELLED, periodBounds } from '../utils/revenue';
import { roleHasPermission, Role } from '../auth/rbac';
import { afterInclusive, loadProfit, loadProfitTrend, sqlEntryTime } from '../services/profit.service';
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
        estimatedCost: Math.round(est * 100) / 100,
        estimatedProfit: Math.round((revenue - est) * 100) / 100,
    };
};

export const getDashboardData = async (req: express.Request, res: express.Response) => {
    const { startDate, endDate, channel } = req.query as { startDate: string, endDate: string, channel?: string };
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
        // --- Sales Calculations ---
        // The headline profit is the LEDGER's (services/profit), the same figure
        // as Books → Profit & Loss. The sums below serve the per-channel view,
        // which the ledger does not split.
        // Basis: ACCRUAL, matching the general ledger and /accounting/summary —
        // revenue is recognised when the sale occurs (all non-cancelled sales),
        // NET of order-level discounts and excluding sales tax. Cancelled sales
        // are excluded because their GL postings are voided and stock restored.
        const saleFilter = `s.fulfillment_status IS DISTINCT FROM 'cancelled'`;
        // Base params for period queries; the optional channel filter is appended
        // as a bound parameter ($4) — never interpolated (SQL injection).
        const periodParams: any[] = [periodStart, adjustedEndDate, storeId];
        const channelParams = channel ? [...periodParams, channel] : periodParams;
        const channelClause = (alias: string) => channel ? `AND ${alias}.channel = $4 ` : '';

        // 1. Gross Sales & Transactions (Directly from sales table to avoid join duplication)
        const grossSalesQuery = `
            SELECT
                COALESCE(SUM(s.subtotal - COALESCE(s.discount, 0)), 0) AS "grossRevenue",
                COUNT(s.transaction_id) AS "totalTransactions"
            FROM sales s
            WHERE s.timestamp BETWEEN $1 AND $2 AND ${saleFilter} AND s.store_id = $3
            ${channelClause('s')};
        `;
        const grossSalesResult = await db.query(grossSalesQuery, channelParams);

        // 2. COGS — matching principle: sales in the period carry their FULL cost
        // (dated by sale), and returns-to-stock reverse cost in the period the
        // RETURN happened (dated by return). Netting returned_quantity against the
        // sale period rewrote history: a March report changed when an April return
        // arrived, and no cost relief ever showed in April. Mirrors the GL, which
        // reverses COGS only for items restocked (write-offs stay in COGS).
        const cogsQuery = `
            SELECT
                COALESCE(SUM(si.cost_at_sale * si.quantity), 0) AS "totalCogs"
            FROM sale_items si
            JOIN sales s ON si.sale_id = s.transaction_id AND s.store_id = $3
            WHERE s.timestamp BETWEEN $1 AND $2 AND ${saleFilter} AND si.store_id = $3
                ${channelClause('s')};
        `;
        const cogsResult = await db.query(cogsQuery, channelParams);

        const cogsReversalQuery = `
            SELECT
                COALESCE(SUM(si.cost_at_sale * ri.quantity), 0) AS "cogsReversed"
            FROM return_items ri
            JOIN returns r ON ri.return_id = r.id AND r.store_id = $3
            JOIN sales s ON r.original_sale_id = s.transaction_id AND s.store_id = $3
            JOIN sale_items si ON si.sale_id = r.original_sale_id AND si.product_id = ri.product_id AND si.store_id = $3 AND (ri.sale_item_id IS NULL OR ri.sale_item_id = si.id)
            WHERE r.timestamp BETWEEN $1 AND $2 AND ri.add_to_stock = true AND ri.store_id = $3
                ${channelClause('s')};
        `;
        const cogsReversalResult = await db.query(cogsReversalQuery, channelParams);

        // 3. Refunds (From returns table; joined to the original sale so a channel
        // filter applies consistently to refunds too)
        const refundsQuery = `
            SELECT
                COALESCE(SUM(r.subtotal_amount), 0) AS "totalRefunds"
            FROM returns r
            JOIN sales s ON r.original_sale_id = s.transaction_id AND s.store_id = r.store_id
            WHERE r.timestamp BETWEEN $1 AND $2 AND r.store_id = $3
            ${channelClause('s')};
        `;
        const refundsResult = await db.query(refundsQuery, channelParams);

        const grossRevenue = parseFloat(grossSalesResult.rows[0]?.grossRevenue || 0);
        const totalTransactions = parseInt(grossSalesResult.rows[0]?.totalTransactions || 0, 10);
        const cogsReversed = parseFloat(cogsReversalResult.rows[0]?.cogsReversed || 0);
        const totalCogs = parseFloat(cogsResult.rows[0]?.totalCogs || 0) - cogsReversed;
        const totalRefunds = parseFloat(refundsResult.rows[0]?.totalRefunds || 0);

        const netRevenue = grossRevenue - totalRefunds;
        const grossProfit = netRevenue - totalCogs;

        // 4. Operating Expenses
        const expensesQuery = `
            SELECT COALESCE(SUM(amount), 0) AS "totalExpenses"
            FROM expenses
            WHERE date BETWEEN $1 AND $2 AND store_id = $3;
        `;
        const expensesResult = await db.query(expensesQuery, [periodStart, adjustedEndDate, storeId]);
        const totalOperatingExpenses = parseFloat(expensesResult.rows[0]?.totalExpenses || 0);

        // 4b. Expenses Breakdown by Account
        const expenseBreakdownQuery = `
            SELECT expense_account_name as title, SUM(amount) as amount
            FROM expenses
            WHERE date BETWEEN $1 AND $2 AND store_id = $3
            GROUP BY expense_account_name
            ORDER BY amount DESC;
        `;
        const expenseBreakdownResult = await db.query(expenseBreakdownQuery, [periodStart, adjustedEndDate, storeId]);

        const netIncome = grossProfit - totalOperatingExpenses;

        const ledger = channel ? null : await loadProfit(storeId, periodStart, afterInclusive(adjustedEndDate), dayStartHour);
        const salesData = {
            totalRevenue: ledger?.revenue ?? netRevenue,
            grossProfit: ledger?.grossProfit ?? grossProfit,
            totalProfit: ledger?.grossProfit ?? grossProfit, // Legacy support for "Gross Profit" shown as "Total Profit"
            netIncome: ledger?.netProfit ?? netIncome,
            totalOperatingExpenses: ledger?.operating ?? totalOperatingExpenses,
            expensesBreakdown: ledger?.operatingLines ?? expenseBreakdownResult.rows.map(row => ({
                title: row.title,
                amount: parseFloat(row.amount)
            })),
            totalCogs: ledger?.cogs ?? totalCogs,
            totalTransactions: totalTransactions
        };

        // --- Sales Trend ---
        // 1. Daily Gross Sales
        const trendGrossQuery = `
            SELECT
                ${sqlTradingDay('s.timestamp', dayStartHour)}::text as date,
                COALESCE(SUM(s.subtotal - COALESCE(s.discount, 0)), 0) as gross_revenue
            FROM sales s
            WHERE s.timestamp BETWEEN $1 AND $2 AND ${saleFilter} AND s.store_id = $3
            ${channelClause('s')}
            GROUP BY ${sqlTradingDay('s.timestamp', dayStartHour)}
            ORDER BY date ASC;
        `;
        const trendGrossResult = await db.query(trendGrossQuery, channelParams);

        // 2. Daily COGS (full cost by sale date; restock reversals by return date)
        const trendCogsQuery = `
            SELECT
                ${sqlTradingDay('s.timestamp', dayStartHour)}::text as date,
                COALESCE(SUM(si.cost_at_sale * si.quantity), 0) as cogs
            FROM sale_items si
            JOIN sales s ON si.sale_id = s.transaction_id AND s.store_id = $3
            WHERE s.timestamp BETWEEN $1 AND $2 AND ${saleFilter} AND si.store_id = $3
                ${channelClause('s')}
            GROUP BY ${sqlTradingDay('s.timestamp', dayStartHour)}
            ORDER BY date ASC;
        `;
        const trendCogsResult = await db.query(trendCogsQuery, channelParams);

        const trendCogsReversalQuery = `
            SELECT
                ${sqlTradingDay('r.timestamp', dayStartHour)}::text as date,
                COALESCE(SUM(si.cost_at_sale * ri.quantity), 0) as cogs_reversed
            FROM return_items ri
            JOIN returns r ON ri.return_id = r.id AND r.store_id = $3
            JOIN sales s ON r.original_sale_id = s.transaction_id AND s.store_id = $3
            JOIN sale_items si ON si.sale_id = r.original_sale_id AND si.product_id = ri.product_id AND si.store_id = $3 AND (ri.sale_item_id IS NULL OR ri.sale_item_id = si.id)
            WHERE r.timestamp BETWEEN $1 AND $2 AND ri.add_to_stock = true AND ri.store_id = $3
                ${channelClause('s')}
            GROUP BY ${sqlTradingDay('r.timestamp', dayStartHour)}
            ORDER BY date ASC;
        `;
        const trendCogsReversalResult = await db.query(trendCogsReversalQuery, channelParams);

        // 3. Daily Refunds
        const trendRefundsQuery = `
            SELECT
                ${sqlTradingDay('r.timestamp', dayStartHour)}::text as date,
                COALESCE(SUM(r.subtotal_amount), 0) as refunds
            FROM returns r
            JOIN sales s ON r.original_sale_id = s.transaction_id AND s.store_id = r.store_id
            WHERE r.timestamp BETWEEN $1 AND $2 AND r.store_id = $3
            ${channelClause('s')}
            GROUP BY ${sqlTradingDay('r.timestamp', dayStartHour)}
            ORDER BY date ASC;
        `;
        const trendRefundsResult = await db.query(trendRefundsQuery, channelParams);

        // 4. Daily Expenses
        const trendExpensesQuery = `
        SELECT
        DATE(date):: text as date,
            COALESCE(SUM(amount), 0) as expenses
            FROM expenses
            WHERE date BETWEEN $1 AND $2 AND store_id = $3
            GROUP BY DATE(date)
            ORDER BY date ASC;
        `;
        const trendExpensesResult = await db.query(trendExpensesQuery, [periodStart, adjustedEndDate, storeId]);

        // Merge Data
        const trendMap: Record<string, { revenue: number, grossProfit: number, netIncome: number, expenses: number }> = {};

        // Helper to init date entry
        const getOrInit = (date: string) => {
            if (!trendMap[date]) trendMap[date] = { revenue: 0, grossProfit: 0, netIncome: 0, expenses: 0 };
            return trendMap[date];
        };

        // Add Gross Revenue
        trendGrossResult.rows.forEach(row => {
            const entry = getOrInit(row.date);
            entry.revenue += parseFloat(row.gross_revenue);
            entry.grossProfit += parseFloat(row.gross_revenue);
            entry.netIncome += parseFloat(row.gross_revenue);
        });

        // Subtract Refunds from Revenue, Gross Profit, and Net Income
        trendRefundsResult.rows.forEach(row => {
            const entry = getOrInit(row.date);
            const ref = parseFloat(row.refunds);
            entry.revenue -= ref;
            entry.grossProfit -= ref;
            entry.netIncome -= ref;
        });

        // Subtract COGS from Gross Profit and Net Income
        trendCogsResult.rows.forEach(row => {
            const entry = getOrInit(row.date);
            const cogs = parseFloat(row.cogs);
            entry.grossProfit -= cogs;
            entry.netIncome -= cogs;
        });

        // Add back COGS reversed by returns-to-stock on the day of the return
        trendCogsReversalResult.rows.forEach(row => {
            const entry = getOrInit(row.date);
            const reversed = parseFloat(row.cogs_reversed);
            entry.grossProfit += reversed;
            entry.netIncome += reversed;
        });

        // Subtract Expenses from Net Income only
        trendExpensesResult.rows.forEach(row => {
            const entry = getOrInit(row.date);
            const exp = parseFloat(row.expenses);
            entry.expenses += exp;
            entry.netIncome -= exp;
        });

        // Without a channel filter the days come from the ledger too, so they
        // add up to the headline above them.
        if (!channel) {
            for (const k of Object.keys(trendMap)) delete trendMap[k];
            const days = await loadProfitTrend(storeId, periodStart, afterInclusive(adjustedEndDate), dayStartHour,
                at => `${sqlTradingDay(at, dayStartHour)}::text`);
            for (const d of days) {
                trendMap[d.bucket] = {
                    revenue: d.revenue,
                    grossProfit: d.revenue - d.cogs,
                    expenses: d.operating,
                    netIncome: d.revenue - d.cogs - d.operating,
                };
            }
        }

        // For backward compatibility, also include "profit" which maps to grossProfit
        Object.keys(trendMap).forEach(date => {
            (trendMap[date] as any).profit = trendMap[date].grossProfit;
        });

        const salesTrend = trendMap;

        // --- Top Products by Revenue ---
        const topProductsRevenueQuery = `
            SELECT p.name, SUM(si.quantity) as quantity, SUM(${LINE_REVENUE}) as revenue
            FROM sale_items si
                     JOIN products p ON si.product_id = p.id AND p.store_id = $3
                     JOIN sales s ON si.sale_id = s.transaction_id AND s.store_id = $3
            WHERE s.timestamp BETWEEN $1 AND $2 AND ${saleFilter} AND s.store_id = $3 AND si.store_id = $3
                ${channelClause('s')}
            GROUP BY p.name
            HAVING SUM(si.quantity) > 0
            ORDER BY revenue DESC
            LIMIT 10;
        `;
        const topProductsRevenueResult = await db.query(topProductsRevenueQuery, channelParams);

        // --- Top Products by Quantity ---
        const topProductsQuantityQuery = `
            SELECT p.name, SUM(si.quantity) as quantity
            FROM sale_items si
                     JOIN products p ON si.product_id = p.id AND p.store_id = $3
                     JOIN sales s ON si.sale_id = s.transaction_id AND s.store_id = $3
            WHERE s.timestamp BETWEEN $1 AND $2 AND ${saleFilter} AND s.store_id = $3 AND si.store_id = $3
                ${channelClause('s')}
            GROUP BY p.name
            HAVING SUM(si.quantity) > 0
            ORDER BY quantity DESC
            LIMIT 10;
        `;
        const topProductsQuantityResult = await db.query(topProductsQuantityQuery, channelParams);

        // --- Sales by Category ---
        const salesByCategoryQuery = `
            SELECT c.name, SUM(${LINE_REVENUE}) as revenue
            FROM sale_items si
                     JOIN products p ON si.product_id = p.id AND p.store_id = $3
                     JOIN categories c ON p.category_id = c.id AND c.store_id = $3
                     JOIN sales s ON si.sale_id = s.transaction_id AND s.store_id = $3
            WHERE s.timestamp BETWEEN $1 AND $2 AND ${saleFilter} AND s.store_id = $3 AND si.store_id = $3
                ${channelClause('s')}
            GROUP BY c.name
            HAVING SUM(si.quantity) > 0
            ORDER BY revenue DESC;
        `;
        const salesByCategoryResult = await db.query(salesByCategoryQuery, channelParams);

        // --- Cashflow from Journal Entries ---
        // Money in and out by every tender: notes, mobile money and bank together.
        // It counted notes only, so a shop paid by Airtel showed next to no inflow.
        // Accounts receivable is not money: a credit sale counts once it is paid.
        // Each entry counts by what it did to the three together, so banking the
        // day's cash is neither in nor out.
        // An expense saved with a date and no time belongs to that trading day,
        // by the rule profit uses; taken as midnight, a bar's fell on the night before.
        const entryAt = sqlEntryTime('je.date', dayStartHour);
        const cashflowQuery = `
        SELECT
        ${sqlTradingDay('e.at', dayStartHour)}:: text as date,
            SUM(GREATEST(e.net, 0)) as inflow,
            SUM(GREATEST(-e.net, 0)) as outflow
            FROM (SELECT je.id, ${entryAt} as at,
                         SUM(CASE WHEN jel.type = 'debit' THEN jel.amount ELSE -jel.amount END) as net
                    FROM journal_entries je
                             JOIN journal_entry_lines jel ON je.id = jel.journal_entry_id
                             JOIN accounts a ON jel.account_id = a.id
                    WHERE ${entryAt} BETWEEN $1 AND $2
                      AND a.sub_type IN ('cash', 'mobile_money', 'bank')
                      AND je.store_id = $3
                    GROUP BY je.id, je.date) e
            GROUP BY 1
            ORDER BY date ASC;
        `;
        const cashflowResult = await db.query(cashflowQuery, [periodStart, adjustedEndDate, storeId]);

        // New query to see "where is the money going"
        const outflowBreakdownQuery = `
        SELECT
        a_dest.name as category,
            SUM(jel_dest.amount) as amount
            FROM journal_entries je
            JOIN journal_entry_lines jel_dest ON je.id = jel_dest.journal_entry_id
            JOIN accounts a_dest ON jel_dest.account_id = a_dest.id
            WHERE je.store_id = $3
              AND ${entryAt} BETWEEN $1 AND $2
              AND jel_dest.type = 'debit'
              AND COALESCE(a_dest.sub_type, '') NOT IN ('cash', 'mobile_money', 'bank')
              -- Once per entry, however many tenders paid it.
              AND EXISTS (SELECT 1 FROM journal_entry_lines src JOIN accounts a_source ON a_source.id = src.account_id
                           WHERE src.journal_entry_id = je.id AND src.type = 'credit'
                             AND a_source.sub_type IN ('cash', 'mobile_money', 'bank'))
            GROUP BY a_dest.name
            ORDER BY amount DESC;
        `;
        const outflowBreakdownResult = await db.query(outflowBreakdownQuery, [periodStart, adjustedEndDate, storeId]);

        const cashflowTrend = cashflowResult.rows.reduce((acc, row) => {
            acc[row.date] = {
                inflow: parseFloat(row.inflow),
                outflow: parseFloat(row.outflow)
            };
            return acc;
        }, {});

        const outflowBreakdown = outflowBreakdownResult.rows.map(row => ({
            category: row.category,
            amount: parseFloat(row.amount)
        }));

        const totalCashflow = cashflowResult.rows.reduce((acc, row) => {
            acc.totalInflow += parseFloat(row.inflow);
            acc.totalOutflow += parseFloat(row.outflow);
            return acc;
        }, { totalInflow: 0, totalOutflow: 0 });

        // --- Other Aggregations ---
        // (These would also be converted to SQL for production-grade performance)
        // For now, keeping some logic in JS to simplify the transition.

        // --- Inventory Calculations ---
        const invQuery = `
        SELECT
        COALESCE(SUM(price * stock), 0) as "totalRetailValue",
            COALESCE(SUM(cost_price * stock), 0) as "totalCostValue",
            COALESCE(SUM(stock), 0) as "totalUnits",
            COUNT(*) as "totalProducts",
            COUNT(*) FILTER (WHERE cost_price IS NULL OR cost_price = 0) as "productsMissingCost"
            FROM products WHERE status = 'active' AND store_id = $1;
        `;
        const invResult = await db.query(invQuery, [storeId]);
        const invData = invResult.rows[0] || { totalRetailValue: 0, totalCostValue: 0, totalUnits: 0, totalProducts: 0 };

        // --- Customer Calculations ---
        const customerQuery = `
        SELECT
            (SELECT COUNT(*) FROM customers WHERE store_id = $1) as "totalCustomers",
            COALESCE(SUM(account_balance), 0) as "totalStoreCreditOwed"
            FROM customers WHERE store_id = $1
            `;
        const customerResult = await db.query(customerQuery, [storeId]);
        const customerData = customerResult.rows[0] || { totalCustomers: '0', totalStoreCreditOwed: '0' };

        // --- Supplier Calculation ---
        const supplierQuery = `
            SELECT COUNT(*) as "totalSuppliers"
            FROM suppliers WHERE store_id = $1
            `;
        const supplierResult = await db.query(supplierQuery, [storeId]);
        const totalSuppliers = parseInt(supplierResult.rows[0]?.totalSuppliers || 0, 10);

        // --- Active Customers in Period ---
        const activeCustomersQuery = `
            SELECT COUNT(DISTINCT customer_id) as "activeCustomers"
            FROM sales
            WHERE timestamp BETWEEN $1 AND $2 AND customer_id IS NOT NULL AND store_id = $3
            `;
        const activeCustomersResult = await db.query(activeCustomersQuery, [periodStart, adjustedEndDate, storeId]);
        const activeCustomers = activeCustomersResult.rows[0] ? parseInt(activeCustomersResult.rows[0].activeCustomers, 10) : 0;

        // --- New Customers in Period ---
        const newCustomersQuery = `
            SELECT COUNT(*) as "newCustomers"
            FROM customers
            WHERE created_at BETWEEN $1 AND $2 AND store_id = $3
            `;
        const newCustomersResult = await db.query(newCustomersQuery, [periodStart, adjustedEndDate, storeId]);
        const newCustomers = newCustomersResult.rows[0] ? parseInt(newCustomersResult.rows[0].newCustomers, 10) : 0;

        // --- Sales by Channel ---
        // Same basis as totalRevenue (net-of-discount, ex-tax subtotal) so channel
        // shares sum to the headline figure instead of a tax-inclusive total.
        const salesByChannelQuery = `
            SELECT s.channel, SUM(s.subtotal - COALESCE(s.discount, 0)) as revenue, COUNT(*) as count
            FROM sales s
            WHERE s.timestamp BETWEEN $1 AND $2 AND ${saleFilter} AND s.store_id = $3
            GROUP BY s.channel;
        `;
        const salesByChannelResult = await db.query(salesByChannelQuery, [periodStart, adjustedEndDate, storeId]);

        // --- Recent Orders ---

        const recentOrdersQuery = `
            SELECT s.transaction_id, s.timestamp, s.total, s.payment_status, s.channel, c.name as customer_name
            FROM sales s
            LEFT JOIN customers c ON s.customer_id = c.id
            WHERE s.store_id = $1
            ORDER BY s.timestamp DESC
            LIMIT 20;
        `;
        const recentOrdersResult = await db.query(recentOrdersQuery, [storeId]);

        // --- Final Report Object ---
        const report = {
            sales: {
                totalRevenue: salesData.totalRevenue,
                grossProfit: salesData.grossProfit,
                totalProfit: salesData.totalProfit, // Gross Profit for compatibility
                netIncome: salesData.netIncome,
                totalOperatingExpenses: salesData.totalOperatingExpenses,
                expensesBreakdown: salesData.expensesBreakdown,
                totalCogs: salesData.totalCogs,
                totalTransactions: salesData.totalTransactions,
                avgSaleValue: salesData.totalTransactions > 0 ? (salesData.totalRevenue / salesData.totalTransactions) : 0,
                grossMargin: salesData.totalRevenue > 0 ? ((salesData.grossProfit / salesData.totalRevenue) * 100) : 0,
                netMargin: salesData.totalRevenue > 0 ? ((salesData.netIncome / salesData.totalRevenue) * 100) : 0,
                salesTrend: salesTrend,
                salesByChannel: salesByChannelResult.rows.map(row => ({
                    channel: row.channel || 'pos',
                    revenue: parseFloat(row.revenue),
                    count: parseInt(row.count, 10)
                })),
                topProductsByRevenue: topProductsRevenueResult.rows.map(row => ({
                    name: row.name,
                    quantity: parseInt(row.quantity, 10),
                    revenue: parseFloat(row.revenue)
                })),
                topProductsByQuantity: topProductsQuantityResult.rows.map(row => ({
                    name: row.name,
                    quantity: parseInt(row.quantity, 10)
                })),
                salesByCategory: salesByCategoryResult.rows.map(row => ({
                    name: row.name,
                    revenue: parseFloat(row.revenue)
                })),
                recentOrders: recentOrdersResult.rows.map(row => ({
                    transactionId: row.transaction_id,
                    timestamp: row.timestamp,
                    total: parseFloat(row.total),
                    paymentStatus: row.payment_status,
                    customerName: row.customer_name,
                    channel: row.channel
                })),
            },
            inventory: {
                totalRetailValue: parseFloat(invData.totalRetailValue || 0),
                totalCostValue: parseFloat(invData.totalCostValue || 0),
                potentialProfit: (parseFloat(invData.totalRetailValue || 0) - parseFloat(invData.totalCostValue || 0)),
                totalUnits: parseInt(invData.totalUnits || 0, 10),
                totalProducts: parseInt(invData.totalProducts || 0, 10),
                // Stock with no cost contributes 0 to the cost value, so the
                // count is what explains a cost total that reads low.
                productsMissingCost: parseInt(invData.productsMissingCost || 0, 10),
            },
            customers: {
                totalCustomers: parseInt(String(customerData.totalCustomers || 0), 10),
                totalSuppliers: totalSuppliers,
                totalStoreCreditOwed: parseFloat(String(customerData.totalStoreCreditOwed || 0)),
                activeCustomersInPeriod: activeCustomers,
                newCustomersInPeriod: newCustomers,
            },
            cashflow: {
                totalInflow: totalCashflow.totalInflow,
                totalOutflow: totalCashflow.totalOutflow,
                netCashflow: totalCashflow.totalInflow - totalCashflow.totalOutflow,
                cashflowTrend: cashflowTrend,
                outflowBreakdown: outflowBreakdown,
            }
        };

        res.status(200).json(toCamelCase(report));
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
            const qty = parseInt(row.quantity, 10);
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
                quantity: parseInt(r.returned_quantity, 10) || 0,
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
            grossQuantity: parseInt(r.gross_quantity, 10) || 0,
            /** Units returned IN this period (may relate to an earlier sale). */
            returnedQuantity: returnsByProduct.get(r.product_id)?.quantity || 0,
            returnedValue: returnsByProduct.get(r.product_id)?.value || 0,
            quantity: parseInt(r.net_quantity, 10) || 0,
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
            const r2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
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

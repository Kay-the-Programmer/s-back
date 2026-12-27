/**
 * What the AI chat is told about a shop before it answers.
 *
 * Every figure is one from services/metrics (GET /metrics) or the sales bridge
 * behind it, read for the ROLE OF THE PERSON ASKING. So the assistant quotes
 * the number on the dashboard, and someone the dashboard hides profit from
 * cannot get it by asking here instead.
 */
import db from '../db_client';
import { Role, roleHasPermission } from '../auth/rbac';
import { getDayStartHour } from '../utils/dayStart';
import { LINE_QUANTITY, NOT_CANCELLED, SALE_REVENUE } from '../utils/revenue';
import { afterInclusive } from './profit.service';
import { dayEndIso, dayStartIso } from '../utils/businessTime';
import { loadTenders } from './agent/queries';
import { CUSTOMER_FIGURES_SQL } from './customer-figures.service';
import { computeMetrics, MetricValue } from './metrics.service';
import { resolvePeriod, tradingToday } from './metricsPeriod';
import { addDays } from './receivables';
import { lowStockSql, stockUnitsSql, thresholdSql } from './reorder';
import { loadSalesBridge } from './sales-bridge.service';

/** Who is asking, about which shop, and how that shop writes money. */
export interface Asker {
    storeId: string;
    role: Role;
    symbol: string;
}

type Period = { preset: string } | { startDate: string; endDate: string };
type Figures = Record<string, MetricValue | undefined>;

const WITHHELD = "This account may not see the shop's money figures. If asked for them, say so and suggest asking the owner.";
const STORE_THRESHOLD = '(SELECT low_stock_threshold FROM store_settings WHERE store_id = $1)';

const seesMoney = (a: Asker) => roleHasPermission(a.role, 'reports:dashboard');
const money = (a: Asker, v: unknown) => `${a.symbol}${(Number(v) || 0).toFixed(2)}`;
const count = (m?: MetricValue) => (m ? String(m.value) : 'not shown to this account');

const figures = async (a: Asker, period: Period, keys: string[]): Promise<Figures> =>
    (await computeMetrics({ storeId: a.storeId, role: a.role, keys, ...period })).metrics;

/** `days` whole trading days, the last of them `ago` days before today. */
const lastDays = async (storeId: string, days: number, ago = 0) => {
    const last = addDays(tradingToday(await getDayStartHour(storeId)), -ago);
    return { startDate: addDays(last, -(days - 1)), endDate: last };
};

export const salesContext = async (a: Asker, timeframe: 'today' | 'week' | 'month' | 'all'): Promise<string> => {
    if (!seesMoney(a)) return `SALES DATA:\n- ${WITHHELD}`;
    const preset = timeframe === 'today' || timeframe === 'week' ? timeframe : 'month';
    const h = await getDayStartHour(a.storeId);
    const [day, asked] = [resolvePeriod({ preset: 'today' }, h), resolvePeriod({ preset }, h)];
    const keys = ['revenue', 'orders', 'aov'];
    const [today, week, month, lastMonth, sellers, split, tenders] = await Promise.all([
        figures(a, { preset: 'today' }, keys),
        figures(a, { preset: 'week' }, keys),
        figures(a, { preset: 'month' }, keys),
        figures(a, { preset: 'last_month' }, keys),
        figures(a, { preset }, ['top_products']),
        db.query(
            `SELECT COALESCE(SUM(${SALE_REVENUE}) FILTER (WHERE s.channel = 'online'), 0) AS online,
                    COALESCE(SUM(${SALE_REVENUE}) FILTER (WHERE s.channel = 'pos'), 0) AS pos
               FROM sales s WHERE s.store_id = $1 AND s.timestamp >= $2 AND s.timestamp < $3 AND ${NOT_CANCELLED}`,
            [a.storeId, day.start, day.end]),
        loadTenders(a.storeId, new Date(asked.start), new Date(asked.end)),
    ]);
    const line = (name: string, f: Figures) => `- ${name}: ${money(a, f.revenue?.value)} from ${f.orders?.value ?? 0} transactions`;
    return [
        'SALES DATA (net sales: after refunds and discounts, before tax):',
        `${line('Today', today)} (avg: ${money(a, today.aov?.value)})`,
        line('Last 7 days', week),
        line('This Month', month),
        line('Previous Month', lastMonth),
        `- Today by channel, before refunds: Online ${money(a, split.rows[0].online)} | POS ${money(a, split.rows[0].pos)}`,
        `- Top Products (${asked.label}): ${sellers.top_products?.items?.map(p => `${p.name} (${money(a, p.value)}, ${p.units} units)`).join(', ') || 'No sales data'}`,
        `- Payment Methods (${asked.label}): ${tenders.map(t => `${t.method}: ${money(a, t.total)}`).join(', ') || 'No payment data'}`,
    ].join('\n');
};

export const inventoryContext = async (a: Asker): Promise<string> => {
    const [f, stock, low] = await Promise.all([
        figures(a, { preset: 'today' }, ['low_stock', 'out_of_stock', 'stock_value']),
        db.query(
            `SELECT COUNT(*)::int AS products, ${stockUnitsSql()} AS units
               FROM products WHERE store_id = $1 AND status = 'active'`, [a.storeId]),
        db.query(
            `SELECT name, stock, ${thresholdSql('', STORE_THRESHOLD)} AS reorder_at
               FROM products WHERE store_id = $1 AND ${lowStockSql('', STORE_THRESHOLD)}
              ORDER BY stock ASC LIMIT 5`, [a.storeId]),
    ]);
    return [
        'INVENTORY DATA:',
        `- Total Products: ${stock.rows[0].products}`,
        ...(f.stock_value ? [`- Inventory Value at cost: ${money(a, f.stock_value.value)}`] : []),
        `- Total Units: ${Number(stock.rows[0].units).toFixed(0)}`,
        `- Running low: ${count(f.low_stock)} products`,
        `- Out of Stock: ${count(f.out_of_stock)} products`,
        `- Lowest: ${low.rows.map((p: any) => `${p.name} (${Number(p.stock).toFixed(0)} units, reorder at ${Number(p.reorder_at)})`).join(', ') || 'None'}`,
    ].join('\n');
};

export const customerContext = async (a: Asker): Promise<string> => {
    if (!roleHasPermission(a.role, 'customers:read')) return 'CUSTOMER DATA:\n- This account may not see customers.';
    const [f, top] = await Promise.all([
        figures(a, await lastDays(a.storeId, 30), ['customers', 'new_customers', 'store_credit']),
        db.query(
            `SELECT c.name, f.total_spend, f.order_count FROM (${CUSTOMER_FIGURES_SQL}) f
               JOIN customers c ON c.id = f.customer_id AND c.store_id = $1
              ORDER BY f.total_spend DESC LIMIT 5`, [a.storeId]),
    ]);
    return [
        'CUSTOMER DATA:',
        `- Total Customers: ${count(f.customers)}`,
        `- New Customers (30 days): ${count(f.new_customers)}`,
        ...(f.store_credit ? [`- Total Store Credit Outstanding: ${money(a, f.store_credit.value)}`] : []),
        `- Top Customers: ${top.rows.map((c: any) => `${c.name} (${money(a, c.total_spend)}, ${c.order_count} purchases)`).join(', ') || 'No customer data'}`,
    ].join('\n');
};

export const financialContext = async (a: Asker): Promise<string> => {
    if (!seesMoney(a)) return `FINANCIAL DATA:\n- ${WITHHELD}`;
    const f = await figures(a, await lastDays(a.storeId, 30), ['revenue', 'gross_profit', 'margin_pct', 'expenses', 'net_profit', 'receivables']);
    const [sales, gross] = [f.revenue?.value ?? 0, f.gross_profit?.value ?? 0];
    return [
        'FINANCIAL DATA (Last 30 Days):',
        `- Net Sales: ${money(a, sales)}`,
        `- Cost of Goods Sold: ${money(a, sales - gross)}`,
        `- Gross Profit: ${money(a, gross)} (${(f.margin_pct?.value ?? 0).toFixed(1)}% of sales)`,
        `- Running Expenses: ${money(a, f.expenses?.value)}`,
        `- Net Profit: ${money(a, f.net_profit?.value)}`,
        ...(f.receivables ? [`- Customers owe the shop: ${money(a, f.receivables.value)}`] : []),
    ].join('\n');
};

export const ordersContext = async (a: Asker): Promise<string> => {
    if (!roleHasPermission(a.role, 'purchasing:manage')) return 'PURCHASE ORDERS:\n- This account may not see purchase orders.';
    const { rows } = await db.query(
        `SELECT po_number, supplier_name, status, total FROM purchase_orders
          WHERE store_id = $1 AND status IN ('draft', 'ordered', 'partially_received')
          ORDER BY created_at DESC LIMIT 5`, [a.storeId]);
    return `PURCHASE ORDERS:\n- Pending Orders: ${rows.map((po: any) => `PO ${po.po_number} - ${po.supplier_name} (${money(a, po.total)}, ${po.status})`).join(', ') || 'No pending orders'}`;
};

export const returnsContext = async (a: Asker): Promise<string> => {
    const [h, days] = [await getDayStartHour(a.storeId), await lastDays(a.storeId, 30)];
    const [start, end] = [dayStartIso(days.startDate, h), afterInclusive(dayEndIso(days.endDate, h))];
    const [b, top] = await Promise.all([
        loadSalesBridge(a.storeId, start, end, h),
        db.query(
            `SELECT ri.product_name AS name, SUM(ri.quantity) AS units
               FROM return_items ri JOIN returns r ON r.id = ri.return_id AND r.store_id = ri.store_id
              WHERE ri.store_id = $1 AND r.timestamp >= $2 AND r.timestamp < $3
              GROUP BY ri.product_name ORDER BY units DESC LIMIT 3`, [a.storeId, start, end]),
    ]);
    return [
        'RETURNS DATA (Last 30 Days):',
        `- Total Returns: ${b.refundCount}`,
        ...(seesMoney(a) ? [`- Total Refunded: ${money(a, b.refundsPaid)}`] : []),
        `- Most Returned: ${top.rows.map((r: any) => `${r.name} (${Number(r.units).toFixed(0)}x)`).join(', ') || 'No returns'}`,
    ].join('\n');
};

/** Daily averages, where the month is heading, and how far off a goal is. */
export const projectionContext = async (a: Asker, goal?: number): Promise<string> => {
    if (!seesMoney(a)) return `SALES PROJECTIONS & FORECASTS:\n- ${WITHHELD}`;
    const today = tradingToday(await getDayStartHour(a.storeId));
    const [year, month, day] = today.split('-').map(Number);
    const revenue = async (p: Period) => (await figures(a, p, ['revenue'])).revenue?.value ?? 0;
    const [soFar, last7, last30, before] = await Promise.all([
        revenue({ preset: 'month' }),
        revenue(await lastDays(a.storeId, 7)),
        revenue(await lastDays(a.storeId, 30)),
        revenue(await lastDays(a.storeId, 23, 7)),
    ]);
    const daily = soFar / day;
    const usual = before / 23;
    const growth = usual > 0 ? ((last7 / 7 - usual) / usual) * 100 : 0;
    const daysLeft = new Date(Date.UTC(year, month, 0)).getUTCDate() - day;
    const lines = [
        'SALES PROJECTIONS & FORECASTS:',
        `- Month-to-Date: ${money(a, soFar)} (${day} days elapsed)`,
        `- Average Daily Sales: ${money(a, daily)} (this month) | ${money(a, last7 / 7)} (last 7 days) | ${money(a, last30 / 30)} (last 30 days)`,
        `- Last 7 days: ${money(a, last7)} | Last 30 days: ${money(a, last30)}`,
        `- Projected Month-End Sales: ${money(a, soFar + daily * daysLeft)}`,
        `- Growth Rate: ${growth > 0 ? '+' : ''}${growth.toFixed(1)}% (7-day vs previous 23-day average)`,
    ];
    if (goal && daily > 0) {
        const days = Math.ceil(goal / daily);
        lines.push(
            `- Goal: ${a.symbol}${goal.toLocaleString('en-US')}`,
            `- Time to Reach Goal: ${days} days (${Math.ceil(days / 7)} weeks / ${Math.ceil(days / 30)} months)`,
            `- Estimated Date: ${addDays(today, days)}`,
        );
    }
    return lines.join('\n');
};

/** The figures behind strategy advice, and anything unusual in the last week. */
export const strategyContext = async (a: Asker): Promise<{ metrics: string; anomalies: string }> => {
    const h = await getDayStartHour(a.storeId);
    const week = resolvePeriod({ preset: 'week' }, h);
    const today = tradingToday(h);
    const [now, quarter, earlier, thisWeek, kept, seller] = await Promise.all([
        figures(a, await lastDays(a.storeId, 30), ['revenue', 'orders', 'aov', 'low_stock', 'out_of_stock', 'dead_stock', 'lapsing_customers']),
        figures(a, await lastDays(a.storeId, 90), ['revenue']),
        figures(a, await lastDays(a.storeId, 60, 30), ['aov']),
        figures(a, { preset: 'week' }, ['revenue']),
        // Of the customers who bought 3–6 months ago, how many bought since.
        db.query(
            `SELECT COUNT(*)::int AS base, COUNT(*) FILTER (WHERE recent)::int AS returned
               FROM (SELECT s.customer_id, BOOL_OR(s.timestamp >= $3) AS recent, BOOL_OR(s.timestamp < $3) AS earlier
                       FROM sales s
                      WHERE s.store_id = $1 AND s.customer_id IS NOT NULL AND s.timestamp >= $2 AND ${NOT_CANCELLED}
                      GROUP BY s.customer_id) c WHERE earlier`,
            [a.storeId, dayStartIso(addDays(today, -180), h), dayStartIso(addDays(today, -90), h)]),
        // This week's best seller, and how it did the week before.
        db.query(
            `SELECT MAX(p.name) AS name,
                    COALESCE(SUM(${LINE_QUANTITY}) FILTER (WHERE s.timestamp >= $3), 0) AS now,
                    COALESCE(SUM(${LINE_QUANTITY}) FILTER (WHERE s.timestamp < $4), 0) AS before
               FROM sale_items si JOIN sales s ON s.transaction_id = si.sale_id AND s.store_id = si.store_id
               JOIN products p ON p.id = si.product_id
              WHERE s.store_id = $1 AND s.timestamp >= $2 AND ${NOT_CANCELLED}
              GROUP BY si.product_id ORDER BY now DESC LIMIT 1`,
            [a.storeId, week.prevStart, week.start, week.prevEnd]),
    ]);

    const change = (cur: number, base: number) => (base > 0 ? ((cur - base) / base) * 100 : 0);
    const { base, returned } = kept.rows[0];
    const metrics = [
        ...(seesMoney(a) ? [
            `- Net sales, last 30 days: ${money(a, now.revenue?.value)} (${now.orders?.value ?? 0} transactions)`,
            `- Against the 90-day monthly average: ${change(now.revenue?.value ?? 0, (quarter.revenue?.value ?? 0) / 3).toFixed(1)}%`,
            `- Average sale: ${money(a, now.aov?.value)} (${change(now.aov?.value ?? 0, earlier.aov?.value ?? 0).toFixed(1)}% against the 60 days before)`,
        ] : [`- ${WITHHELD}`]),
        `- Inventory Risk: ${count(now.low_stock)} running low, ${count(now.out_of_stock)} out of stock, ${count(now.dead_stock)} not selling`,
        `- Customer Retention: ${base > 0 ? `${((returned / base) * 100).toFixed(1)}%` : 'not enough history'}`,
        `- Lapsing customers: ${count(now.lapsing_customers)}`,
    ].join('\n');

    const anomalies: string[] = [];
    const [cur, prev] = [thisWeek.revenue?.value ?? 0, thisWeek.revenue?.prev ?? 0];
    if (prev > 0 && cur < prev * 0.5) anomalies.push(`CRITICAL: Net sales are down ${(-change(cur, prev)).toFixed(1)}% on the week before.`);
    const best = seller.rows[0];
    if (best && Number(best.before) > 0 && Number(best.now) < Number(best.before) * 0.4) {
        anomalies.push(`WARNING: Your top seller "${best.name}" is down ${(-change(Number(best.now), Number(best.before))).toFixed(1)}% on the week before.`);
    }
    return { metrics, anomalies: anomalies.join('\n') || 'None detected.' };
};

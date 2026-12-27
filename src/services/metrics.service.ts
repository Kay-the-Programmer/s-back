import { moneyFormatter } from '../utils/storeMoney';
import { num as n, round2 } from '../utils/money';
/**
 * THE metrics layer — every summary number any client shows is defined here.
 * --------------------------------------------------------------------------
 * Before this, 13 surfaces computed their own figures and drifted apart (see
 * DASHBOARD_METRICS_AUDIT.md at the repo root): five low-stock rules, three
 * margin formulas, refunds dated by the sale on one screen and by the return
 * on the next, CRM spend including tax and cancelled sales, UTC days in the
 * assistant. Now each figure is one entry in `METRICS`, built on the shared
 * fragments in utils/revenue and services/reorder, and the web, Android and
 * Windows clients only render what `GET /metrics` returns.
 *
 * Gating happens once, here, per metric:
 *   1. permission — the caller's role must hold every permission listed;
 *   2. plan       — `module`, when set, must be on the shop's tier;
 *   3. app switch — lodge metrics need Rooms switched on, bar metrics need
 *                   hospitality mode.
 * A metric that fails a gate is simply absent from the response (named in
 * `withheld`), so a client cannot show a number the role may not see.
 *
 * "Needs attention" is part of the definition, not the UI: a metric may say
 * that its current value asks for an action, and the home screen's attention
 * feed is the list of those.
 */
import db from '../db_client';
import { Permission, Role, roleHasPermission } from '../auth/rbac';
import { isModuleEnabled } from './entitlements.service';
import { MODULES } from './plans';
import { NOT_CANCELLED, LINE_REVENUE, LINE_QUANTITY, SALE_NET_OF_REFUNDS } from '../utils/revenue';
import { lowStockSql, stockRetailSql, stockValueSql } from './reorder';
import { restockList } from './restock.service';
import { CUSTOMERS_OWE_SQL, SUPPLIER_BILLS_OWED_SQL } from './receivables';
import { expiringBatches } from './inventory-depth.service';
import { getDayStartHour } from '../utils/dayStart';
import { ResolvedPeriod, resolvePeriod, tradingToday } from './metricsPeriod';
import { computeBooksHealth, computeVatReport } from '../controllers/books.controller';
import { BUSINESS_TZ } from '../utils/businessTime';
import { DEAD_STOCK_DAYS } from './automation';
import { loadProfitTrend, sqlEntryTime } from './profit.service';
import { isRealGap, loadSalesBridge, SalesBridge } from './sales-bridge.service';
import { shopVersionSql, standingAnswer } from './shop-answers';

export type MetricScope = 'home' | 'sales' | 'inventory' | 'procure' | 'crm' | 'lodge' | 'bar' | 'books' | 'orders';
export type MetricFormat = 'money' | 'count' | 'pct' | 'number';
export type MetricTone = 'neutral' | 'good' | 'warn' | 'danger';

export interface AttentionItem {
    key: string;
    severity: 'info' | 'warn' | 'danger';
    message: string;
    href?: string;
}

export interface MetricValue {
    key: string;
    label: string;
    format: MetricFormat;
    value: number;
    /** Comparison value for the previous window, when the metric is periodic. */
    prev?: number | null;
    /** % change vs prev; null when there is no baseline. */
    deltaPct?: number | null;
    /** Whether "up" is good for this number (false for e.g. refunds). */
    upIsGood?: boolean;
    note?: string;
    tone: MetricTone;
    /** Web route of the filtered list this number stands for. */
    href?: string;
    series?: { label: string; value: number }[];
    items?: { id: string; name: string; value: number; units?: number; perDay?: number; note?: string; href?: string }[];
    attention?: AttentionItem | null;
}

/** The context one request's metrics share — and its memoised queries. */
export interface MetricContext {
    storeId: string;
    role: Role;
    period: ResolvedPeriod;
    dayStartHour: number;
    settings: { lowStockThreshold: number; businessMode: string; lodgeEnabled: boolean };
    /** Whether the shop's plan includes a capability. */
    hasModule: (moduleId: string) => Promise<boolean>;
    /** An amount in the shop's own currency, for notes and attention messages ("K50.00"). */
    money: (v: number) => string;
    memo: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
}

type Computed = Omit<MetricValue, 'key' | 'label' | 'format' | 'tone'> & { tone?: MetricTone };

interface MetricDef {
    key: string;
    label: string;
    format: MetricFormat;
    scopes: MetricScope[];
    requires: Permission[];
    module?: string;
    app?: 'lodge' | 'hospitality';
    compute: (ctx: MetricContext) => Promise<Computed>;
}

/* ---------------------------------------------------------------- helpers */

const q1 = async (sql: string, params: unknown[]) => (await db.query(sql, params)).rows[0] || {};

const deltaPct = (cur: number, prev: number): number | null =>
    prev > 0 ? round2(((cur - prev) / prev) * 100) : null;

const periodic = (ctx: MetricContext, cur: number, prev: number) => ctx.period.comparable
    ? { prev: round2(prev), deltaPct: deltaPct(cur, prev) }
    : { prev: null, deltaPct: null };

/** How long without a purchase before a customer counts as lapsing. ONE rule. */
export const LAPSING_DAYS = 60;
/** How far ahead the expiry warning looks. */
export const EXPIRING_DAYS = 30;

/**
 * Sales, cost of sales and profit come from the ledger (services/profit), the
 * one figure Reports and Books → Profit & Loss also show. How they are reached
 * from the sales themselves is services/sales-bridge.
 */
type SalesTotals = Pick<SalesBridge, 'goods' | 'delivery' | 'salesMade' | 'orders' | 'averageSale' | 'refunds' | 'refundCount' | 'cancelled' | 'other' | 'unexplained'> & {
    revenue: number; cogs: number; grossProfit: number; expenses: number; netProfit: number; realGap: boolean;
};
const salesTotals = (ctx: MetricContext, start: string, end: string): Promise<SalesTotals> =>
    ctx.memo(`sales:${start}:${end}`, async () => {
        const b = await loadSalesBridge(ctx.storeId, start, end, ctx.dayStartHour);
        return {
            ...b,
            revenue: b.netSales,
            cogs: b.profit.cogs,
            grossProfit: b.profit.grossProfit,
            expenses: b.profit.operating,
            netProfit: b.profit.netProfit,
            realGap: isRealGap(b),
        };
    });

/** Items sold with no cost recorded, which make the profit look too good. */
const uncostedLines = (ctx: MetricContext) => ctx.memo('uncosted', async () => n((await q1(
    `SELECT COUNT(*) FILTER (WHERE si.cost_at_sale IS NULL)::int AS c
       FROM sale_items si JOIN sales s ON s.transaction_id = si.sale_id AND s.store_id = si.store_id
      WHERE s.store_id = $1 AND s.timestamp >= $2 AND s.timestamp < $3 AND ${NOT_CANCELLED}`,
    [ctx.storeId, ctx.period.start, ctx.period.end])).c));

const booksHealth = (ctx: MetricContext) =>
    ctx.memo('books-health', () => computeBooksHealth(ctx.storeId, { withCauses: false }));

const NO_SALES: SalesTotals = {
    goods: 0, delivery: 0, salesMade: 0, orders: 0, averageSale: 0, refunds: 0, refundCount: 0, cancelled: 0, other: 0, unexplained: 0,
    revenue: 0, cogs: 0, grossProfit: 0, expenses: 0, netProfit: 0, realGap: false,
};

/** A link to Sales History over the same days the figure was counted. */
const historyHref = (ctx: MetricContext, show?: 'refunds') => {
    const q = new URLSearchParams(ctx.period.preset === 'custom'
        ? { from: ctx.period.startDay, to: ctx.period.endDay }
        : { period: ctx.period.preset });
    if (show) q.set('show', show);
    return `/pos/history?${q.toString()}`;
};
/** How net sales was reached, naming every part, so the note always adds up. */
const netSalesNote = (ctx: MetricContext, c: SalesTotals) => {
    const parts: [number, string][] = [[-c.refunds, 'refunds'], [c.cancelled, 'cancelled'], [c.other, 'other']];
    const some = parts.filter(([v]) => Math.abs(v) >= 0.005);
    if (!some.length) return 'before tax, after discounts';
    return `${ctx.money(c.salesMade)} sales${some.map(([v, what]) => ` ${v < 0 ? '−' : '+'} ${ctx.money(Math.abs(v))} ${what}`).join('')}`;
};
const plural = (c: number, one: string, many = `${one}s`) => `${c.toLocaleString('en')} ${c === 1 ? one : many}`;

const current = (ctx: MetricContext) => salesTotals(ctx, ctx.period.start, ctx.period.end);
const previous = (ctx: MetricContext) => ctx.period.comparable
    ? salesTotals(ctx, ctx.period.prevStart, ctx.period.prevEnd)
    : Promise.resolve(NO_SALES);

const stockCounts = (ctx: MetricContext) => ctx.memo('stock', async () => {
    const r = await q1(
        // "Running low" and "Out of stock" are exclusive — each matches the
        // stock chip of the same name in the inventory list it opens.
        `SELECT COUNT(*) FILTER (WHERE ${lowStockSql('p', '$2')} AND p.stock > 0)::int AS low,
                COUNT(*) FILTER (WHERE ${lowStockSql('p', '$2')} AND p.stock <= 0)::int AS out,
                ${stockValueSql('p')} AS value_cost,
                ${stockRetailSql('p')} AS value_retail,
                COUNT(*) FILTER (WHERE p.status = 'active' AND p.track_stock IS NOT FALSE AND COALESCE(p.cost_price, 0) = 0)::int AS missing_cost
           FROM products p WHERE p.store_id = $1`,
        [ctx.storeId, ctx.settings.lowStockThreshold],
    );
    return { low: n(r.low), out: n(r.out), valueCost: round2(n(r.value_cost)), valueRetail: round2(n(r.value_retail)), missingCost: n(r.missing_cost) };
});

/** Low stock that still sells: what a reminder is about. The counts beside it are of everything low. */
const toRestock = (ctx: MetricContext) => ctx.memo('restock', () => restockList(ctx.storeId));

/** Trend buckets that match the window: hours for a day, days, weeks, months. */
const trendSeries = async (ctx: MetricContext, figure: 'revenue' | 'profit') => {
    const { start, end } = ctx.period;
    const spanDays = (Date.parse(end) - Date.parse(start)) / 86400_000;
    const unit = spanDays <= 1.5 ? 'hour' : spanDays <= 35 ? 'day' : spanDays <= 190 ? 'week' : 'month';
    const tz = BUSINESS_TZ;
    // Bucket in the shop's local time, shifted by the trading-day start. Read
    // from the ledger, so the bars add up to the Sales figure beside them.
    const buckets = await ctx.memo('trend', () => loadProfitTrend(ctx.storeId, start, end, ctx.dayStartHour, at =>
        `date_trunc('${unit}', (${at} AT TIME ZONE '${tz.replace(/'/g, '')}') - INTERVAL '${ctx.dayStartHour} hours') AT TIME ZONE 'UTC'`));
    const worth = (b: (typeof buckets)[number]) => figure === 'profit' ? b.revenue - b.cogs - b.operating : b.revenue;
    const key = (d: Date) => d.toISOString().slice(0, unit === 'hour' ? 13 : 10);
    const byBucket = new Map<string, number>();
    for (const b of buckets) byBucket.set(key(new Date(b.bucket)), (byBucket.get(key(new Date(b.bucket))) || 0) + worth(b));

    // Walk the buckets so empty ones show as zero rather than vanishing.
    const out: { label: string; value: number }[] = [];
    const firstLocal = (await q1(`SELECT date_trunc('${unit}', ($1::timestamptz AT TIME ZONE '${tz.replace(/'/g, '')}') - INTERVAL '${ctx.dayStartHour} hours') AT TIME ZONE 'UTC' AS b,
                                         (($2::timestamptz AT TIME ZONE '${tz.replace(/'/g, '')}') - INTERVAL '${ctx.dayStartHour} hours') AT TIME ZONE 'UTC' AS e`, [start, end]));
    let cur = new Date(firstLocal.b);
    const last = new Date(firstLocal.e);
    const step = (d: Date) => {
        const x = new Date(d);
        if (unit === 'hour') x.setUTCHours(x.getUTCHours() + 1);
        else if (unit === 'day') x.setUTCDate(x.getUTCDate() + 1);
        else if (unit === 'week') x.setUTCDate(x.getUTCDate() + 7);
        else x.setUTCMonth(x.getUTCMonth() + 1);
        return x;
    };
    // The queries hand back the shop's wall clock marked as UTC, so the getUTC*
    // parts are right whatever timezone the server itself runs in.
    const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const label = (d: Date) => unit === 'hour' ? `${String(d.getUTCHours()).padStart(2, '0')}:00`
        : unit === 'month' ? MONTHS[d.getUTCMonth()]
        : spanDays <= 8 ? DAYS[d.getUTCDay()] : `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
    let guard = 0;
    while (cur < last && guard++ < 400) {
        out.push({ label: label(cur), value: round2(byBucket.get(key(cur)) || 0) });
        cur = step(cur);
    }
    // Hours: fold to 3-hour blocks so a day reads at a glance.
    if (unit === 'hour' && out.length > 12) {
        const folded: typeof out = [];
        for (let i = 0; i < out.length; i += 3) {
            folded.push({ label: out[i].label, value: round2(out.slice(i, i + 3).reduce((a, b) => a + b.value, 0)) });
        }
        return folded;
    }
    return out;
};

/** Every online order that was not cancelled, and what they came to (the Orders page). */
const onlineOrders = (ctx: MetricContext) => ctx.memo('online-orders', async () => {
    const r = await q1(
        `SELECT COUNT(*)::int AS orders, COUNT(*) FILTER (WHERE s.fulfillment_status = 'pending')::int AS pending,
                COALESCE(SUM(${SALE_NET_OF_REFUNDS('COALESCE(ret.net, 0)')}), 0) AS value
           FROM sales s
           LEFT JOIN (SELECT original_sale_id, SUM(subtotal_amount) AS net FROM returns WHERE store_id = $1 GROUP BY original_sale_id) ret
                  ON ret.original_sale_id = s.transaction_id
          WHERE s.store_id = $1 AND s.channel = 'online' AND ${NOT_CANCELLED}`,
        [ctx.storeId],
    );
    return { orders: n(r.orders), pending: n(r.pending), value: round2(n(r.value)) };
});

/* --------------------------------------------------------------- catalogue */

const MONEY_READERS: Permission[] = ['reports:dashboard'];

export const METRICS: MetricDef[] = [
    /* ---- money, for the owner's home screen and Reports ---- */
    {
        key: 'sales_made', label: 'Sales made', format: 'money', scopes: ['home', 'sales'], requires: MONEY_READERS,
        async compute(ctx) {
            const [c, p] = await Promise.all([current(ctx), previous(ctx)]);
            return {
                value: c.salesMade, ...periodic(ctx, c.salesMade, p.salesMade), upIsGood: true,
                note: plural(c.orders, 'sale'), href: historyHref(ctx),
            };
        },
    },
    {
        // Always answered, zero included: a refund card that vanished on a
        // quiet day would leave the owner wondering whether it was checked.
        key: 'refunds', label: 'Refunds', format: 'money', scopes: ['home', 'sales'], requires: MONEY_READERS,
        async compute(ctx) {
            const [c, p] = await Promise.all([current(ctx), previous(ctx)]);
            return {
                value: c.refunds ? -c.refunds : 0,
                ...(ctx.period.comparable ? { prev: p.refunds ? -p.refunds : 0, deltaPct: deltaPct(c.refunds, p.refunds) } : { prev: null, deltaPct: null }),
                upIsGood: false,
                note: c.refundCount ? plural(c.refundCount, 'refund') : 'none given', href: historyHref(ctx, 'refunds'),
            };
        },
    },
    {
        key: 'revenue', label: 'Net sales', format: 'money', scopes: ['home', 'sales'], requires: MONEY_READERS,
        async compute(ctx) {
            const [c, p] = await Promise.all([current(ctx), previous(ctx)]);
            return {
                value: c.revenue, ...periodic(ctx, c.revenue, p.revenue), upIsGood: true,
                note: netSalesNote(ctx, c),
                href: historyHref(ctx),
            };
        },
    },
    {
        key: 'orders', label: 'Number of sales', format: 'count', scopes: ['home', 'sales'], requires: MONEY_READERS,
        async compute(ctx) {
            const [c, p] = await Promise.all([current(ctx), previous(ctx)]);
            return { value: c.orders, ...periodic(ctx, c.orders, p.orders), upIsGood: true, href: historyHref(ctx) };
        },
    },
    {
        key: 'aov', label: 'Average sale', format: 'money', scopes: ['home', 'sales'], requires: MONEY_READERS,
        async compute(ctx) {
            const [c, p] = await Promise.all([current(ctx), previous(ctx)]);
            return { value: c.averageSale, ...periodic(ctx, c.averageSale, p.averageSale), upIsGood: true };
        },
    },
    {
        key: 'gross_profit', label: 'Gross profit', format: 'money', scopes: ['home', 'sales'], requires: MONEY_READERS,
        async compute(ctx) {
            const [c, p, uncosted] = await Promise.all([current(ctx), previous(ctx), uncostedLines(ctx)]);
            return {
                value: c.grossProfit, ...periodic(ctx, c.grossProfit, p.grossProfit), upIsGood: true,
                note: uncosted > 0 ? `${plural(uncosted, 'item')} sold with no cost recorded` : 'sales less cost of goods',
            };
        },
    },
    {
        key: 'margin_pct', label: 'Gross margin', format: 'pct', scopes: ['home', 'sales'], requires: MONEY_READERS,
        async compute(ctx) {
            const [c, p] = await Promise.all([current(ctx), previous(ctx)]);
            const pct = (t: { revenue: number; grossProfit: number }) => (t.revenue > 0 ? (t.grossProfit / t.revenue) * 100 : 0);
            const cur = round2(pct(c));
            return {
                value: cur,
                ...(ctx.period.comparable ? { prev: round2(pct(p)), deltaPct: p.revenue > 0 ? round2(cur - pct(p)) : null } : { prev: null, deltaPct: null }),
                upIsGood: true,
                note: 'of sales kept after cost of goods',
            };
        },
    },
    {
        key: 'expenses', label: 'Total expenses', format: 'money', scopes: ['home', 'sales'], requires: MONEY_READERS,
        async compute(ctx) {
            const [c, p] = await Promise.all([current(ctx), previous(ctx)]);
            return { value: c.expenses, ...periodic(ctx, c.expenses, p.expenses), upIsGood: false, note: 'running costs, not stock', href: '/expenses' };
        },
    },
    {
        key: 'net_profit', label: 'Net profit', format: 'money', scopes: ['home', 'sales'], requires: MONEY_READERS,
        async compute(ctx) {
            const [c, p, uncosted] = await Promise.all([current(ctx), previous(ctx), uncostedLines(ctx)]);
            return {
                value: c.netProfit, ...periodic(ctx, c.netProfit, p.netProfit), upIsGood: true,
                tone: c.netProfit < 0 ? 'danger' : 'neutral',
                note: uncosted > 0 ? `${plural(uncosted, 'item')} sold with no cost recorded` : 'after stock cost and expenses',
            };
        },
    },
    {
        // The dashboard's sum, line by line. Every line is signed, so they can
        // be read straight down: the ones before a total add up to it.
        key: 'breakdown', label: 'How the figures add up', format: 'money', scopes: ['home', 'sales'], requires: MONEY_READERS,
        async compute(ctx) {
            const c = await current(ctx);
            const line = (id: string, name: string, value: number, href?: string, note?: string) => ({ id, name, value: value || 0, href, note });
            const some = (v: number) => Math.abs(v) >= 0.005;
            return {
                value: c.netProfit,
                items: [
                    line('sales_made', 'Sales made', c.salesMade, historyHref(ctx), c.delivery > 0 ? `includes ${ctx.money(c.delivery)} delivery` : undefined),
                    line('refunds', 'Refunds', -c.refunds, historyHref(ctx, 'refunds')),
                    ...(some(c.cancelled) ? [line('cancelled', 'Sales cancelled on another day', c.cancelled)] : []),
                    ...(some(c.other) ? [line('other', 'Other income and adjustments', c.other)] : []),
                    line('revenue', 'Net sales', c.revenue, historyHref(ctx)),
                    line('cogs', 'Cost of stock sold', -c.cogs, '/dash/sales'),
                    line('expenses', 'Total expenses', -c.expenses, '/expenses'),
                    line('net_profit', 'Net profit', c.netProfit),
                ],
            };
        },
    },
    {
        /**
         * Things that do not match, as a COUNT. A till short by K40 and stock
         * off by K310 are different kinds of money, and their sum means nothing.
         * Till counts belong to the period; the books checks are as of now.
         */
        key: 'discrepancies', label: 'Discrepancies', format: 'count', scopes: ['home', 'sales'], requires: MONEY_READERS,
        async compute(ctx) {
            const [till, c, seesBooks] = await Promise.all([
                q1(`SELECT COALESCE(-SUM(variance) FILTER (WHERE variance < 0), 0) AS short,
                           COALESCE(SUM(variance) FILTER (WHERE variance > 0), 0) AS over,
                           COUNT(*) FILTER (WHERE variance < 0)::int AS shorts, COUNT(*) FILTER (WHERE variance > 0)::int AS overs,
                           (ARRAY_AGG(json_build_object('who', COALESCE(closed_by, opened_by), 'at', closed_at) ORDER BY closed_at DESC) FILTER (WHERE variance < 0))[1] AS last_short,
                           (ARRAY_AGG(json_build_object('who', COALESCE(closed_by, opened_by), 'at', closed_at) ORDER BY closed_at DESC) FILTER (WHERE variance > 0))[1] AS last_over
                      FROM cash_sessions
                     WHERE store_id = $1 AND status = 'closed' AND closed_at >= $2 AND closed_at < $3`,
                    [ctx.storeId, ctx.period.start, ctx.period.end]),
                current(ctx),
                roleHasPermission(ctx.role, 'accounting:manage') && ctx.hasModule(MODULES.BOOKS),
            ]);
            const items: NonNullable<MetricValue['items']> = [];
            // There is no screen of past closings, so the line says whose it was.
            const closing = (count: number, last: { who: string; at: string } | null) => {
                const said = last ? `${last.who}, ${new Date(last.at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: BUSINESS_TZ })}` : '';
                return count === 1 ? said : `${plural(count, 'closing')}, last by ${said}`;
            };
            if (n(till.shorts)) items.push({ id: 'till_short', name: 'Till short at closing', value: round2(n(till.short)), note: closing(n(till.shorts), till.last_short) });
            if (n(till.overs)) items.push({ id: 'till_over', name: 'Till over at closing', value: round2(n(till.over)), note: closing(n(till.overs), till.last_over) });
            if (c.realGap) items.push({ id: 'sales_books', name: 'Sales differ from your books', value: round2(Math.abs(c.unexplained)), href: seesBooks ? '/books#journal' : undefined });
            if (seesBooks) {
                const h = await booksHealth(ctx);
                for (const x of h.checks.filter((y: any) => !y.ok)) {
                    items.push({ id: `books_${x.key}`, name: `${x.label}: books and records differ`, value: round2(Math.abs(x.difference)), note: 'as of now', href: '/books#overview:health' });
                }
                if (h.unbalancedEntries > 0) items.push({ id: 'books_unbalanced', name: 'Unbalanced book entries', value: 0, units: h.unbalancedEntries, note: plural(h.unbalancedEntries, 'entry', 'entries'), href: '/books#overview:health' });
            }
            return {
                value: items.length, items, tone: items.length ? 'warn' : 'neutral',
                note: items.length ? 'to check' : 'All clear',
            };
        },
    },
    {
        key: 'revenue_trend', label: 'Sales over time', format: 'money', scopes: ['home', 'sales'], requires: MONEY_READERS,
        async compute(ctx) {
            const series = await trendSeries(ctx, 'revenue');
            return { value: round2(series.reduce((a, b) => a + b.value, 0)), series };
        },
    },
    {
        // Adds up to Net profit, as the one above adds up to Net sales.
        key: 'profit_trend', label: 'Profit over time', format: 'money', scopes: ['home'], requires: MONEY_READERS,
        async compute(ctx) {
            const series = await trendSeries(ctx, 'profit');
            return { value: round2(series.reduce((a, b) => a + b.value, 0)), series };
        },
    },
    {
        key: 'top_products', label: 'Best sellers', format: 'money', scopes: ['home', 'sales'], requires: MONEY_READERS,
        async compute(ctx) {
            const r = await db.query(
                `SELECT si.product_id AS id, MAX(p.name) AS name,
                        SUM(${LINE_QUANTITY}) AS units, SUM(${LINE_REVENUE}) AS revenue
                   FROM sale_items si JOIN sales s ON s.transaction_id = si.sale_id AND s.store_id = si.store_id
                   LEFT JOIN products p ON p.id = si.product_id
                  WHERE s.store_id = $1 AND s.timestamp >= $2 AND s.timestamp < $3 AND ${NOT_CANCELLED}
                  GROUP BY si.product_id ORDER BY revenue DESC NULLS LAST LIMIT 5`,
                [ctx.storeId, ctx.period.start, ctx.period.end],
            );
            const items = r.rows.map((x: any) => ({ id: String(x.id ?? x.name), name: x.name || 'Item', value: round2(n(x.revenue)), units: round2(n(x.units)) }));
            return { value: items.length, items, href: '/dash/products' };
        },
    },
    {
        key: 'new_customers', label: 'New customers', format: 'count', scopes: ['home', 'crm'], requires: ['customers:read'],
        async compute(ctx) {
            const p = [ctx.storeId, ctx.period.start, ctx.period.end];
            const cur = await q1(`SELECT COUNT(*)::int AS c FROM customers WHERE store_id = $1 AND created_at >= $2 AND created_at < $3`, p);
            const prev = ctx.period.comparable
                ? await q1(`SELECT COUNT(*)::int AS c FROM customers WHERE store_id = $1 AND created_at >= $2 AND created_at < $3`, [ctx.storeId, ctx.period.prevStart, ctx.period.prevEnd])
                : { c: 0 };
            return { value: n(cur.c), ...periodic(ctx, n(cur.c), n(prev.c)), upIsGood: true, href: '/crm/customers' };
        },
    },

    /* ---- stock ---- */
    {
        key: 'low_stock', label: 'Running low', format: 'count', scopes: ['home', 'inventory', 'procure'], requires: ['inventory:read'],
        async compute(ctx) {
            const s = await stockCounts(ctx);
            const soon = (await toRestock(ctx)).filter(i => i.stock > 0).length;
            return {
                value: s.low, tone: s.low > 0 ? 'warn' : 'good', href: '/inv/items?filter=low',
                note: s.out > 0 ? `plus ${s.out} already out` : 'at or below reorder point',
                attention: soon > 0 ? { key: 'low_stock', severity: 'warn', message: `${plural(soon, 'item')} that sell${soon === 1 ? 's' : ''} will run out soon`, href: '/inv/items?filter=low' } : null,
            };
        },
    },
    {
        key: 'out_of_stock', label: 'Out of stock', format: 'count', scopes: ['home', 'inventory'], requires: ['inventory:read'],
        async compute(ctx) {
            const s = await stockCounts(ctx);
            const gone = (await toRestock(ctx)).filter(i => i.stock <= 0).length;
            return {
                value: s.out, tone: s.out > 0 ? 'danger' : 'good', href: '/inv/items?filter=out',
                attention: gone > 0 ? { key: 'out_of_stock', severity: 'danger', message: `${plural(gone, 'item')} that sell${gone === 1 ? 's' : ''} ${gone === 1 ? 'is' : 'are'} out of stock`, href: '/inv/items?filter=out' } : null,
            };
        },
    },
    {
        // Asked for by name: the list a stock reminder opens.
        key: 'restock', label: 'Buy soon', format: 'count', scopes: [], requires: ['inventory:read'],
        async compute(ctx) {
            const list = await toRestock(ctx);
            return {
                value: list.length, tone: list.length ? 'warn' : 'good', href: '/inv/items?filter=low',
                // value: days left. units: what is on the shelf. perDay: how fast it goes.
                items: list.slice(0, 50).map(i => ({ id: i.id, name: i.name, value: i.daysLeft, units: i.stock, perDay: i.perDay })),
            };
        },
    },
    {
        key: 'dead_stock', label: 'Not selling', format: 'count', scopes: ['inventory'], requires: ['inventory:read'],
        async compute(ctx) {
            const r = await q1(
                `SELECT COUNT(*)::int AS c, ${stockValueSql('p')} AS v
                   FROM products p
                  WHERE p.store_id = $1 AND p.status = 'active' AND p.track_stock IS NOT FALSE AND p.stock > 0
                    AND COALESCE(p.created_at, NOW() - INTERVAL '1 year') < NOW() - ($2 || ' days')::interval
                    AND NOT EXISTS (
                        SELECT 1 FROM sale_items si JOIN sales s ON s.transaction_id = si.sale_id AND s.store_id = si.store_id
                         WHERE si.product_id = p.id AND s.store_id = $1 AND ${NOT_CANCELLED}
                           AND s.timestamp >= NOW() - ($2 || ' days')::interval)`,
                [ctx.storeId, String(DEAD_STOCK_DAYS)],
            );
            const canSeeCost = roleHasPermission(ctx.role, 'reports:dashboard');
            return {
                value: n(r.c), tone: n(r.c) > 0 ? 'warn' : 'neutral', href: '/inv/autopilot',
                note: `no sale in ${DEAD_STOCK_DAYS} days${canSeeCost && n(r.v) > 0 ? ` · ${ctx.money(n(r.v))} at cost` : ''}`,
            };
        },
    },
    {
        key: 'stock_value', label: 'Stock value', format: 'money', scopes: ['home', 'inventory'], requires: MONEY_READERS,
        async compute(ctx) {
            const s = await stockCounts(ctx);
            return {
                value: s.valueCost, href: '/inv/items',
                note: s.missingCost > 0 ? `at cost · ${s.missingCost} item${s.missingCost === 1 ? '' : 's'} have no cost` : 'at cost',
                tone: s.missingCost > 0 ? 'warn' : 'neutral',
                attention: s.missingCost > 0 ? { key: 'stock_value', severity: 'info', message: `${s.missingCost} item${s.missingCost === 1 ? ' has' : 's have'} no cost price, so profit is overstated`, href: '/inv/items' } : null,
            };
        },
    },
    /* Asked for by name when the dashboard's extra insights are opened, so the
       home screen does not pay for them on every refresh. */
    {
        key: 'missing_cost', label: 'No cost price', format: 'count', scopes: [], requires: MONEY_READERS,
        async compute(ctx) {
            const { missingCost } = await stockCounts(ctx);
            return {
                value: missingCost, tone: missingCost > 0 ? 'warn' : 'neutral',
                note: missingCost > 0 ? 'profit looks higher than it is' : 'every product has a cost',
                href: missingCost > 0 ? '/inv/items?fix=no-cost' : '/inv/items',
            };
        },
    },
    {
        key: 'expiring_stock', label: 'Expiring', format: 'count', scopes: [], requires: ['inventory:read'],
        async compute(ctx) {
            const batches = await expiringBatches(ctx.storeId, EXPIRING_DAYS);
            const count = new Set(batches.map(b => b.productId)).size;
            const gone = new Set(batches.filter(b => b.daysLeft < 0).map(b => b.productId)).size;
            return {
                value: count, tone: gone > 0 ? 'danger' : count > 0 ? 'warn' : 'neutral', href: '/inv/expiry',
                note: gone > 0 ? `${gone} already expired` : `within ${EXPIRING_DAYS} days`,
            };
        },
    },
    {
        // What counts, damage and corrections did to the value of the stock.
        key: 'stock_adjustments', label: 'Stock differences', format: 'money', scopes: [], requires: MONEY_READERS,
        async compute(ctx) {
            const at = sqlEntryTime('je.date', ctx.dayStartHour);
            const r = await q1(
                `SELECT COALESCE(SUM(CASE WHEN l.type = 'debit' THEN l.amount ELSE -l.amount END), 0) AS lost
                   FROM journal_entry_lines l
                   JOIN journal_entries je ON je.id = l.journal_entry_id AND je.store_id = l.store_id
                   JOIN accounts a ON a.id = l.account_id AND a.store_id = l.store_id
                  WHERE l.store_id = $1 AND a.sub_type = 'inventory_adjustment'
                    AND ${at} >= $2::timestamptz AND ${at} < $3::timestamptz`,
                [ctx.storeId, ctx.period.start, ctx.period.end],
            );
            const lost = round2(n(r.lost));
            return {
                value: lost ? -lost : 0, tone: lost > 0 ? 'warn' : 'neutral', href: '/inv/stock-takes',
                note: lost > 0 ? 'lost or written off, at cost' : lost < 0 ? 'more found than recorded, at cost' : 'none recorded',
            };
        },
    },

    /* ---- buying ---- */
    {
        key: 'payables', label: 'You owe suppliers', format: 'money', scopes: ['procure', 'books'], requires: ['suppliers:manage'],
        async compute(ctx) {
            const r = await q1(
                SUPPLIER_BILLS_OWED_SQL,
                [ctx.storeId],
            );
            return { value: round2(n(r.owed)), note: `${n(r.bills)} unpaid bill${n(r.bills) === 1 ? '' : 's'}`, href: '/books#ap_management' };
        },
    },
    {
        key: 'overdue_bills', label: 'Overdue bills', format: 'money', scopes: ['home', 'procure', 'books'], requires: ['suppliers:manage'],
        async compute(ctx) {
            const r = await q1(
                `${SUPPLIER_BILLS_OWED_SQL} AND (status = 'overdue' OR due_date < CURRENT_DATE)`,
                [ctx.storeId],
            );
            const c = n(r.bills);
            return {
                value: round2(n(r.owed)), tone: c > 0 ? 'danger' : 'good', note: `${c} bill${c === 1 ? '' : 's'} past due`, href: '/books#ap_management',
                attention: c > 0 ? { key: 'overdue_bills', severity: 'danger', message: `${c} supplier bill${c === 1 ? ' is' : 's are'} overdue`, href: '/books#ap_management' } : null,
            };
        },
    },
    {
        key: 'open_orders', label: 'Orders on the way', format: 'count', scopes: ['procure'], requires: ['purchasing:manage'],
        async compute(ctx) {
            const r = await q1(
                `SELECT COUNT(*)::int AS c, COALESCE(SUM(total), 0) AS v FROM purchase_orders
                  WHERE store_id = $1 AND status IN ('ordered', 'partially_received')`,
                [ctx.storeId],
            );
            return { value: n(r.c), note: `${ctx.money(n(r.v))} ordered`, href: '/procure/orders' };
        },
    },

    /* ---- customers ---- */
    {
        key: 'customers', label: 'Customers', format: 'count', scopes: ['crm'], requires: ['customers:read'],
        async compute(ctx) {
            const r = await q1(`SELECT COUNT(*)::int AS c FROM customers WHERE store_id = $1`, [ctx.storeId]);
            return { value: n(r.c), href: '/crm/customers' };
        },
    },
    {
        key: 'lapsing_customers', label: 'Lapsing customers', format: 'count', scopes: ['home', 'crm'], requires: ['customers:read'],
        async compute(ctx) {
            const r = await q1(
                `SELECT COUNT(*)::int AS c FROM (
                    SELECT s.customer_id FROM sales s
                     WHERE s.store_id = $1 AND s.customer_id IS NOT NULL AND ${NOT_CANCELLED}
                     GROUP BY s.customer_id
                    HAVING MAX(s.timestamp) < NOW() - ($2 || ' days')::interval) x`,
                [ctx.storeId, String(LAPSING_DAYS)],
            );
            const c = n(r.c);
            return {
                value: c, tone: c > 0 ? 'warn' : 'good', note: `no visit in ${LAPSING_DAYS}+ days`, href: '/crm/customers?filter=lapsing',
                attention: c > 0 ? { key: 'lapsing_customers', severity: 'info', message: `${c} regular${c === 1 ? " hasn't" : "s haven't"} been back in ${LAPSING_DAYS} days`, href: '/crm/customers?filter=lapsing' } : null,
            };
        },
    },
    {
        key: 'receivables', label: 'Customers owe you', format: 'money', scopes: ['home', 'crm', 'books'], requires: ['customers:manage'],
        async compute(ctx) {
            const r = await q1(CUSTOMERS_OWE_SQL, [ctx.storeId]);
            return { value: round2(n(r.owed)), note: `${n(r.customers)} customer${n(r.customers) === 1 ? '' : 's'} on account`, href: '/books#ar_management' };
        },
    },
    {
        key: 'store_credit', label: 'Customer credit', format: 'money', scopes: [], requires: ['customers:manage'],
        async compute(ctx) {
            const r = await q1(`SELECT COALESCE(SUM(store_credit), 0) AS v, COUNT(*) FILTER (WHERE store_credit > 0)::int AS c FROM customers WHERE store_id = $1`, [ctx.storeId]);
            return { value: round2(n(r.v)), note: n(r.c) ? `${plural(n(r.c), 'customer')} can spend it` : 'nobody holds credit', href: '/crm/customers' };
        },
    },

    /* ---- rooms ---- */
    {
        key: 'occupied_tonight', label: 'Occupied tonight', format: 'count', scopes: ['home', 'lodge'], requires: ['bookings:operate'],
        module: MODULES.LODGE, app: 'lodge',
        async compute(ctx) {
            const today = tradingToday(ctx.dayStartHour);
            const r = await q1(
                `SELECT (SELECT COUNT(*)::int FROM room_bookings WHERE store_id = $1 AND status = 'checked_in'
                           AND check_in <= $2::date AND check_out > $2::date) AS occ,
                        (SELECT COUNT(*)::int FROM rooms WHERE store_id = $1 AND status = 'active') AS rooms`,
                [ctx.storeId, today],
            );
            return { value: n(r.occ), note: `of ${n(r.rooms)} room${n(r.rooms) === 1 ? '' : 's'}`, href: '/lodge/bookings' };
        },
    },
    {
        key: 'arrivals_today', label: 'Arriving today', format: 'count', scopes: ['home', 'lodge'], requires: ['bookings:operate'],
        module: MODULES.LODGE, app: 'lodge',
        async compute(ctx) {
            const today = tradingToday(ctx.dayStartHour);
            const r = await q1(`SELECT COUNT(*)::int AS c FROM room_bookings WHERE store_id = $1 AND status = 'reserved' AND check_in <= $2::date AND check_out > $2::date`, [ctx.storeId, today]);
            const c = n(r.c);
            return {
                value: c, tone: c > 0 ? 'warn' : 'neutral', href: '/lodge/bookings',
                note: 'still to check in',
                attention: c > 0 ? { key: 'arrivals_today', severity: 'info', message: `${c} guest${c === 1 ? '' : 's'} still to check in today`, href: '/lodge/bookings' } : null,
            };
        },
    },
    {
        key: 'departures_today', label: 'Leaving today', format: 'count', scopes: ['lodge'], requires: ['bookings:operate'],
        module: MODULES.LODGE, app: 'lodge',
        async compute(ctx) {
            const today = tradingToday(ctx.dayStartHour);
            const r = await q1(`SELECT COUNT(*)::int AS c FROM room_bookings WHERE store_id = $1 AND status = 'checked_in' AND check_out <= $2::date`, [ctx.storeId, today]);
            return { value: n(r.c), note: 'still to check out', href: '/lodge/bookings' };
        },
    },
    {
        key: 'unpaid_stays', label: 'Unpaid stays', format: 'count', scopes: ['home', 'lodge'], requires: ['bookings:operate'],
        module: MODULES.LODGE, app: 'lodge',
        async compute(ctx) {
            const r = await q1(`SELECT COUNT(*)::int AS c, COALESCE(SUM(rate * GREATEST(check_out - check_in, 1)), 0) AS v
                                  FROM room_bookings WHERE store_id = $1 AND status = 'checked_in' AND sale_id IS NULL`, [ctx.storeId]);
            const c = n(r.c);
            return {
                value: c, tone: c > 0 ? 'danger' : 'good', href: '/lodge/bookings',
                note: c > 0 ? `${ctx.money(n(r.v))} to collect` : 'every guest has paid',
                attention: c > 0 ? { key: 'unpaid_stays', severity: 'warn', message: `${c} guest${c === 1 ? ' is' : 's are'} staying without having paid`, href: '/lodge/bookings' } : null,
            };
        },
    },
    {
        key: 'occupancy_pct', label: 'Occupancy', format: 'pct', scopes: ['lodge'], requires: MONEY_READERS,
        module: MODULES.LODGE, app: 'lodge',
        async compute(ctx) {
            const { startDay, endDay } = ctx.period;
            const r = await q1(
                `SELECT COALESCE(SUM(GREATEST(0, LEAST(b.check_out, ($3::date + 1)) - GREATEST(b.check_in, $2::date))), 0)::int AS nights,
                        (SELECT COUNT(*)::int FROM rooms WHERE store_id = $1 AND status = 'active') AS rooms
                   FROM room_bookings b
                  WHERE b.store_id = $1 AND b.status IN ('checked_in','checked_out')
                    AND b.check_in <= ($3::date + 1) AND b.check_out > $2::date`,
                [ctx.storeId, startDay, endDay],
            );
            const days = Math.max(1, Math.round((Date.parse(endDay) - Date.parse(startDay)) / 86400_000) + 1);
            const available = n(r.rooms) * days;
            return { value: available > 0 ? round2((n(r.nights) / available) * 100) : 0, note: `${n(r.nights)} of ${available} room-nights`, href: '/lodge/revenue' };
        },
    },

    /* ---- bar / restaurant ---- */
    {
        key: 'open_bills', label: 'Open bills', format: 'count', scopes: ['home', 'bar'], requires: ['tabs:operate'],
        app: 'hospitality',
        async compute(ctx) {
            const r = await q1(
                `SELECT COUNT(DISTINCT t.id)::int AS c, COALESCE(SUM(i.price * i.quantity), 0) AS v
                   FROM open_tabs t LEFT JOIN open_tab_items i ON i.tab_id = t.id
                  WHERE t.store_id = $1 AND t.status IN ('open','settling')`,
                [ctx.storeId],
            );
            return { value: n(r.c), note: `${ctx.money(n(r.v))} still to settle`, href: '/pos/bills' };
        },
    },
    {
        key: 'pending_orders', label: 'New QR orders', format: 'count', scopes: ['home', 'bar'], requires: ['tabs:operate'],
        async compute(ctx) {
            const r = await q1(`SELECT COUNT(*)::int AS c FROM customer_orders WHERE store_id = $1 AND status = 'pending'`, [ctx.storeId]);
            const c = n(r.c);
            return {
                value: c, tone: c > 0 ? 'danger' : 'good', note: c > 0 ? 'waiting to be accepted' : 'nothing waiting', href: '/pos/orders',
                attention: c > 0 ? { key: 'pending_orders', severity: 'danger', message: `${c} QR order${c === 1 ? ' is' : 's are'} waiting to be accepted`, href: '/pos/orders' } : null,
            };
        },
    },
    {
        key: 'online_orders', label: 'Orders', format: 'count', scopes: ['orders'], requires: ['sales:read'],
        compute: async ctx => ({ value: (await onlineOrders(ctx)).orders, note: 'cancelled orders left out' }),
    },
    {
        key: 'online_pending', label: 'Pending', format: 'count', scopes: ['orders'], requires: ['sales:read'],
        compute: async ctx => ({ value: (await onlineOrders(ctx)).pending }),
    },
    {
        key: 'online_value', label: 'Order value', format: 'money', scopes: ['orders'], requires: MONEY_READERS,
        compute: async ctx => ({ value: (await onlineOrders(ctx)).value, note: 'after refunds, without tax or delivery' }),
    },
    {
        key: 'online_average', label: 'Average order', format: 'money', scopes: ['orders'], requires: MONEY_READERS,
        async compute(ctx) {
            const o = await onlineOrders(ctx);
            return { value: o.orders ? round2(o.value / o.orders) : 0 };
        },
    },
    {
        key: 'top_seller_today', label: 'Top seller today', format: 'count', scopes: ['bar'], requires: ['sales:read'],
        app: 'hospitality',
        async compute(ctx) {
            const day = resolvePeriod({ preset: 'today' }, ctx.dayStartHour);
            const r = await q1(
                `SELECT MAX(p.name) AS name, SUM(${LINE_QUANTITY}) AS units
                   FROM sale_items si JOIN sales s ON s.transaction_id = si.sale_id AND s.store_id = si.store_id
                   LEFT JOIN products p ON p.id = si.product_id
                  WHERE s.store_id = $1 AND s.timestamp >= $2 AND s.timestamp < $3 AND ${NOT_CANCELLED}
                  GROUP BY si.product_id ORDER BY units DESC LIMIT 1`,
                [ctx.storeId, day.start, day.end],
            );
            return { value: round2(n(r.units)), note: r.name ? `sold of ${r.name}` : 'nothing sold yet today', href: '/dash/products' };
        },
    },

    /* ---- books ---- */
    {
        key: 'vat_due', label: 'VAT due this month', format: 'money', scopes: ['home', 'books'], requires: ['accounting:manage'],
        module: MODULES.BOOKS,
        async compute(ctx) {
            const today = tradingToday(ctx.dayStartHour);
            const vat = await computeVatReport(ctx.storeId, today.slice(0, 8) + '01', today);
            return { value: vat.netPayable, note: 'output less input, month to date', href: '/books#taxes:this_month' };
        },
    },
    {
        key: 'vat_collected', label: 'VAT collected', format: 'money', scopes: [], requires: ['accounting:manage'],
        module: MODULES.BOOKS,
        async compute(ctx) {
            const vat = await computeVatReport(ctx.storeId, ctx.period.startDay, ctx.period.endDay);
            return { value: round2(vat.outputTax - vat.refundsTax - vat.cancelledTax), note: 'on sales, less refunds', href: '/books#taxes' };
        },
    },
    {
        key: 'books_warnings', label: 'Books to check', format: 'count', scopes: ['home', 'books'], requires: ['accounting:manage'],
        module: MODULES.BOOKS,
        async compute(ctx) {
            const h = await booksHealth(ctx);
            const failing = h.checks.filter((c: any) => !c.ok);
            const c = failing.length + (h.unbalancedEntries > 0 ? 1 : 0);
            // Name what is off and by how much, and open the health card where
            // each flag lists the records behind it ("see why").
            const parts: string[] = failing.map((f: any) => `${f.label} off by ${ctx.money(Math.abs(f.difference))}`)
                .concat(h.unbalancedEntries > 0 ? [`${h.unbalancedEntries} unbalanced entr${h.unbalancedEntries === 1 ? 'y' : 'ies'}`] : []);
            const href = '/books#overview:health';
            return {
                value: c, tone: c > 0 ? 'warn' : 'good', href,
                note: c > 0 ? parts.join(' · ') : 'books agree with records',
                attention: c > 0 ? {
                    key: 'books_warnings', severity: 'warn', href,
                    message: c === 1 ? `Books: ${parts[0]} — see why` : `Books disagree with your records in ${c} places — see why`,
                } : null,
            };
        },
    },
];

/* ----------------------------------------------------------------- runner */

export interface MetricsRequest {
    storeId: string;
    role: Role;
    keys?: string[];
    scope?: MetricScope;
    preset?: unknown;
    startDate?: unknown;
    endDate?: unknown;
    withAttention?: boolean;
    now?: number;
}

export interface MetricsResponse {
    period: ResolvedPeriod;
    metrics: Record<string, MetricValue>;
    attention: AttentionItem[];
    /** Keys asked for but not served: no permission, not on the plan, app off, or failed. */
    withheld: { key: string; reason: 'permission' | 'plan' | 'app' | 'error' | 'unknown' }[];
    /** Which apps are switched on for this shop — so a client can lay out the home screen. */
    apps: { lodge: boolean; hospitality: boolean; books: boolean };
}

const SEVERITY_ORDER = { danger: 0, warn: 1, info: 2 } as const;

export const computeMetrics = async (req: MetricsRequest): Promise<MetricsResponse> => {
    const settingsRow = (await db.query(
        `SELECT ss.low_stock_threshold, ss.business_mode, ss.lodge_enabled, ss.currency, ss.enabled_modules,
                s.subscription_status, s.subscription_plan, s.subscription_ends_at, ${shopVersionSql('s.id')} AS version
           FROM stores s LEFT JOIN store_settings ss ON ss.store_id = s.id WHERE s.id = $1`,
        [req.storeId],
    )).rows[0] || {};
    const dayStartHour = await getDayStartHour(req.storeId);
    const period = resolvePeriod({ preset: req.preset, startDate: req.startDate, endDate: req.endDate }, dayStartHour, req.now);

    const isSuper = req.role === 'superadmin';
    const moduleOn = new Map<string, boolean>();
    const hasModule = async (m: string) => {
        if (isSuper) return true;
        if (!moduleOn.has(m)) moduleOn.set(m, await isModuleEnabled(req.storeId, m, settingsRow));
        return moduleOn.get(m)!;
    };
    const books = await hasModule(MODULES.BOOKS);
    const lodge = await hasModule(MODULES.LODGE);

    // Everything the answer depends on that is not a row in the shop's own
    // tables. `end` moves with the clock for a period still running, so its
    // days stand for it.
    const asked = JSON.stringify([
        req.role, req.scope, req.keys, req.withAttention, period.preset, period.startDay, period.endDay, dayStartHour, books, lodge,
    ]);
    const work = () => workOut(req, settingsRow, dayStartHour, period, hasModule);
    if (req.now !== undefined || settingsRow.version === undefined) return work();
    return standingAnswer(req.storeId, `metrics:${asked}`, settingsRow.version, work,
        answer => !answer.withheld.some(w => w.reason === 'error'));
};

const workOut = async (
    req: MetricsRequest, settingsRow: any, dayStartHour: number, period: ResolvedPeriod,
    hasModule: (moduleId: string) => Promise<boolean>,
): Promise<MetricsResponse> => {
    const cache = new Map<string, Promise<unknown>>();
    const ctx: MetricContext = {
        hasModule,
        storeId: req.storeId,
        role: req.role,
        period,
        dayStartHour,
        settings: {
            lowStockThreshold: n(settingsRow.low_stock_threshold),
            businessMode: settingsRow.business_mode || 'retail',
            lodgeEnabled: !!settingsRow.lodge_enabled,
        },
        money: moneyFormatter(settingsRow.currency),
        memo: <T>(key: string, fn: () => Promise<T>) => {
            if (!cache.has(key)) cache.set(key, fn());
            return cache.get(key) as Promise<T>;
        },
    };

    const apps = {
        lodge: ctx.settings.lodgeEnabled && await hasModule(MODULES.LODGE),
        hospitality: ctx.settings.businessMode === 'hospitality',
        books: await hasModule(MODULES.BOOKS),
    };

    const wanted = req.keys?.length
        ? req.keys
        : METRICS.filter(m => m.scopes.includes(req.scope || 'home')).map(m => m.key);

    const withheld: MetricsResponse['withheld'] = [];
    const runnable: MetricDef[] = [];
    for (const key of wanted) {
        const def = METRICS.find(m => m.key === key);
        if (!def) { withheld.push({ key, reason: 'unknown' }); continue; }
        if (!def.requires.every(p => roleHasPermission(req.role, p))) { withheld.push({ key, reason: 'permission' }); continue; }
        if (def.module && !(await hasModule(def.module))) { withheld.push({ key, reason: 'plan' }); continue; }
        if (def.app === 'lodge' && !apps.lodge) { withheld.push({ key, reason: 'app' }); continue; }
        if (def.app === 'hospitality' && !apps.hospitality) { withheld.push({ key, reason: 'app' }); continue; }
        runnable.push(def);
    }

    const metrics: Record<string, MetricValue> = {};
    await Promise.all(runnable.map(async def => {
        try {
            const v = await def.compute(ctx);
            metrics[def.key] = { key: def.key, label: def.label, format: def.format, tone: 'neutral', ...v } as MetricValue;
        } catch (e: any) {
            console.error(`[metrics] ${def.key} failed:`, e?.message);
            withheld.push({ key: def.key, reason: 'error' });
        }
    }));

    const attention = req.withAttention
        ? Object.values(metrics)
            .map(m => m.attention)
            .filter((a): a is AttentionItem => !!a)
            .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
        : [];

    // Keep the response in the catalogue's order, so every client lays out alike.
    const ordered: Record<string, MetricValue> = {};
    for (const def of METRICS) if (metrics[def.key]) ordered[def.key] = metrics[def.key];

    return { period, metrics: ordered, attention, withheld, apps };
};

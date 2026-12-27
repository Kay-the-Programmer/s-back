/**
 * Store automations — the deterministic rules.
 *
 * No AI, no randomness: every number here comes from a formula on the shop's
 * own history, so the same data always gives the same answer and every rule is
 * tested on its own (tests/automation.test.mjs). The database side lives in
 * automation.service.ts; this file only does arithmetic.
 */

import { round2 } from '../utils/money';

const num = (v: unknown): number => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
};

// ── Reorder points learned from sales ───────────────────────────────────────

/** Used when a supplier has no completed order to measure. */
export const DEFAULT_LEAD_TIME_DAYS = 7;
/** Extra days of cover on top of the lead time, so a slow delivery doesn't empty the shelf. */
export const SAFETY_DAYS = 3;
/** How far back sales are averaged. */
export const VELOCITY_WINDOW_DAYS = 30;

/**
 * Supplier lead time = the median of (received − ordered) over its past orders,
 * in whole days, clamped to 1..60. The median ignores the one order that took
 * three months. No samples → DEFAULT_LEAD_TIME_DAYS.
 */
export const leadTimeDays = (samplesDays: unknown[]): number => {
    const xs = samplesDays.map(num).filter(d => d > 0).sort((a, b) => a - b);
    if (xs.length === 0) return DEFAULT_LEAD_TIME_DAYS;
    const mid = Math.floor(xs.length / 2);
    const median = xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
    return Math.min(60, Math.max(1, Math.ceil(median)));
};

export interface ReorderPointInput {
    unitsSold: unknown;          // net units sold in the window
    windowDays?: unknown;        // days the product was on sale in the window
    leadTimeDays?: unknown;
    unitOfMeasure?: string | null;
}

/**
 * Reorder point = average daily sales × (lead time + safety days).
 * Whole units round up; weighed goods keep two decimals. Returns null when the
 * product hasn't sold, because there is nothing to learn from — the owner's
 * own setting (or the store threshold) stays in charge.
 */
export const learnedReorderPoint = (p: ReorderPointInput): number | null => {
    const sold = num(p.unitsSold);
    const days = Math.max(1, num(p.windowDays) || VELOCITY_WINDOW_DAYS);
    if (sold <= 0) return null;
    const lead = num(p.leadTimeDays) || DEFAULT_LEAD_TIME_DAYS;
    const raw = (sold / days) * (lead + SAFETY_DAYS);
    if (p.unitOfMeasure === 'kg') return Math.max(0.01, Math.ceil(raw * 100) / 100);
    return Math.max(1, Math.ceil(raw));
};

/**
 * Worth suggesting only when it differs from the current setting by at least
 * 20% and at least one unit — so the list isn't churning every day over noise.
 */
export const reorderPointChanged = (current: unknown, learned: number | null): boolean => {
    if (learned == null) return false;
    const cur = num(current);
    if (cur <= 0) return true;
    const diff = Math.abs(learned - cur);
    return diff >= 1 && diff / cur >= 0.2;
};

/** Whole reorder_point column is INT, so weighed goods are stored rounded up. */
export const storableReorderPoint = (learned: number): number => Math.max(1, Math.ceil(learned));

// ── Stock health ────────────────────────────────────────────────────────────

export type StockIssueKind =
    | 'negative_stock'      // counted or recorded wrong — the shelf can't hold −3
    | 'selling_at_zero'     // still selling while the system says none left
    | 'missing_cost'        // profit and stock value are wrong without a cost
    | 'below_cost'          // every sale loses money
    | 'dead_stock';         // money sitting on the shelf, not moving

export interface StockHealthInput {
    stock: unknown;
    price: unknown;
    costPrice: unknown;
    trackStock?: boolean | null;
    soldLast14Days: unknown;
    soldLast60Days: unknown;
    /** Days since the product was created or last received; dead stock needs time to prove itself. */
    ageDays: unknown;
}

export interface StockIssue {
    kind: StockIssueKind;
    severity: 'high' | 'medium' | 'low';
    /** The one-tap fix the client offers. */
    fix: 'count' | 'receive' | 'set_cost' | 'set_price' | 'discount';
}

/** How long in stock without a sale before stock counts as dead. ONE rule, for every screen. */
export const DEAD_STOCK_DAYS = 60;

/** Every problem with one product, most serious first. Untracked items (services, made-to-order) only get price checks. */
export const stockHealthIssues = (p: StockHealthInput): StockIssue[] => {
    const issues: StockIssue[] = [];
    const stock = num(p.stock);
    const price = num(p.price);
    const cost = num(p.costPrice);
    const tracked = p.trackStock !== false;

    if (tracked && stock < 0) issues.push({ kind: 'negative_stock', severity: 'high', fix: 'count' });
    else if (tracked && stock === 0 && num(p.soldLast14Days) > 0) {
        // Stock exactly 0 but the item sold recently: a delivery probably wasn't recorded.
        issues.push({ kind: 'selling_at_zero', severity: 'medium', fix: 'receive' });
    }
    if (cost > 0 && price > 0 && price < cost) issues.push({ kind: 'below_cost', severity: 'high', fix: 'set_price' });
    if (tracked && cost <= 0 && price > 0) issues.push({ kind: 'missing_cost', severity: 'medium', fix: 'set_cost' });
    if (tracked && stock > 0 && num(p.soldLast60Days) <= 0 && num(p.ageDays) >= DEAD_STOCK_DAYS) {
        issues.push({ kind: 'dead_stock', severity: 'low', fix: 'discount' });
    }

    const rank = { high: 0, medium: 1, low: 2 };
    return issues.sort((a, b) => rank[a.severity] - rank[b.severity]);
};

// ── Prices that keep the margin ─────────────────────────────────────────────

/** Shops price in round amounts; K0.50 steps unless the store says otherwise. */
export const DEFAULT_PRICE_STEP = 0.5;
/** Used for a product that has never sold with a known cost. */
export const DEFAULT_TARGET_MARGIN = 0.25;

/** Margin as a fraction of price: (price − cost) / price. Null when it can't be known. */
export const marginOf = (price: unknown, cost: unknown): number | null => {
    const p = num(price);
    const c = num(cost);
    if (p <= 0 || c <= 0) return null;
    return (p - c) / p;
};

/**
 * The price that earns `margin` on `cost`, rounded UP to the price step (so
 * the rounding never eats the margin). Margins outside 0..0.9 are clamped:
 * a 95% target would quote twenty times cost.
 */
export const priceForMargin = (cost: unknown, margin: unknown, step: unknown = DEFAULT_PRICE_STEP): number => {
    const c = num(cost);
    if (c <= 0) return 0;
    const m = Math.min(0.9, Math.max(0, num(margin)));
    const s = num(step) > 0 ? num(step) : DEFAULT_PRICE_STEP;
    const raw = c / (1 - m);
    // Round in cents first so 10.000000001 doesn't become 10.50.
    return Math.ceil(Math.round(raw * 100) / 100 / s) * s;
};

export interface PriceCheckInput {
    price: unknown;
    costPrice: unknown;
    /** The margin this product has usually earned (median over recent sales), if known. */
    usualMargin: number | null;
    step?: unknown;
}

export interface PriceSuggestion {
    currentMargin: number;
    targetMargin: number;
    suggestedPrice: number;
}

/**
 * Suggest a new price when the margin has slipped at least 2 points below
 * what the product usually makes — the sign that the cost went up and the
 * shelf price didn't. Never suggests a lower price.
 */
export const priceSuggestion = (p: PriceCheckInput): PriceSuggestion | null => {
    const current = marginOf(p.price, p.costPrice);
    if (current == null) return null;
    const target = p.usualMargin ?? DEFAULT_TARGET_MARGIN;
    if (target - current < 0.02) return null;
    const suggestedPrice = priceForMargin(p.costPrice, target, p.step);
    if (suggestedPrice <= num(p.price)) return null;
    return { currentMargin: current, targetMargin: target, suggestedPrice };
};

/** Median of a list, or null when empty. */
export const median = (values: unknown[]): number | null => {
    const xs = values.map(Number).filter(Number.isFinite).sort((a, b) => a - b);
    if (!xs.length) return null;
    const mid = Math.floor(xs.length / 2);
    return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
};

// ── End-of-day summary ──────────────────────────────────────────────────────

export interface DaySummaryInput {
    storeName: string;
    dateLabel: string;
    currency: string;
    salesCount: number;
    /** Net sales, as on the dashboard. */
    revenue: number;
    /** Gross profit, as on the dashboard. */
    profit: number;
    cashVariance: number | null;
    topItems: { name: string; quantity: number }[];
    lowStockCount: number;
    issueCount: number;
}

const money = (currency: string, v: number) =>
    `${currency}${(round2(v)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Fixed template: the same input always gives the same message. */
export const formatDaySummary = (d: DaySummaryInput): { title: string; message: string } => {
    const title = `${d.storeName}: ${d.dateLabel} — ${money(d.currency, d.revenue)}`;
    if (d.salesCount === 0) {
        return { title, message: `No sales recorded on ${d.dateLabel}.` };
    }
    const lines = [
        `${d.salesCount} sale${d.salesCount === 1 ? '' : 's'}. Net sales: ${money(d.currency, d.revenue)}.`,
    ];
    lines.push(`Gross profit: ${money(d.currency, d.profit)}.`);
    if (d.cashVariance != null && Math.abs(d.cashVariance) >= 0.01) {
        lines.push(`Till ${d.cashVariance < 0 ? 'short' : 'over'} by ${money(d.currency, Math.abs(d.cashVariance))}.`);
    }
    if (d.topItems.length) {
        lines.push(`Best sellers: ${d.topItems.slice(0, 3).map(t => `${t.name} (${+t.quantity.toFixed(2)})`).join(', ')}.`);
    }
    if (d.lowStockCount > 0) lines.push(`${d.lowStockCount} item${d.lowStockCount === 1 ? '' : 's'} to reorder.`);
    if (d.issueCount > 0) lines.push(`${d.issueCount} stock problem${d.issueCount === 1 ? '' : 's'} to check.`);
    return { title, message: lines.join(' ') };
};

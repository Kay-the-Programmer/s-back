/**
 * The rules — every condition the agent can detect, as pure functions.
 *
 * A rule takes rows (already normalised by ./queries), the store's policy and
 * the instant the run is anchored to, and returns findings. No database, no
 * clock of its own, no randomness, no language model. That is what makes the
 * agent's judgement reproducible and arguable: a shopkeeper who disagrees with
 * "this is dead stock" can be shown the rule and the threshold that said so.
 *
 * Findings are returned in a fixed order — severity, then the figure that makes
 * the rule bite, then the subject's id as a tie-break — so the same data always
 * produces the same list in the same sequence.
 */

import { isLow, reorderQuantity, thresholdFor } from '../reorder';
import type { AgentPolicy } from './policy';
import type { Finding, Severity } from './types';
import { SEVERITY_ORDER } from './types';

/* ------------------------------- helpers -------------------------------- */

export const num = (v: unknown): number => {
    const n = typeof v === 'number' ? v : parseFloat(String(v ?? 0));
    return Number.isFinite(n) ? n : 0;
};

export const round2 = (n: number): number => Math.round((num(n) + Number.EPSILON) * 100) / 100;

/**
 * Whole days between two instants, counted as calendar days in UTC.
 *
 * Measured midnight to midnight rather than by elapsed hours, so "expires on
 * the 30th" is 15 days away all through the 15th instead of 14 after lunch —
 * and so the count is symmetric: a date 15 days ahead reads +15, one 15 days
 * past reads -15. Elapsed-hour arithmetic rounds those two in opposite
 * directions and makes an expiry report drift through the day.
 */
const utcMidnight = (d: Date): number =>
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());

export const daysBetween = (a: Date, b: Date): number =>
    Math.round((utcMidnight(a) - utcMidnight(b)) / 86400000);

/**
 * A product name reduced to what it IS, for duplicate detection.
 *
 * "Coca-Cola 500ml", "coca cola 500 ml" and "COCA  COLA  500ML" are one
 * product entered three times. Case, punctuation and spacing are noise; digits
 * are not, because 500ml and 1L are different products.
 */
export const normalizeName = (s: unknown): string =>
    String(s ?? '')
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[^a-z0-9]+/g, '')
        .trim();

/** Fixed ordering, so two identical runs return identical lists. */
export const sortFindings = (findings: Finding[]): Finding[] =>
    [...findings].sort(
        (a, b) =>
            SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
            num(b.facts._weight) - num(a.facts._weight) ||
            a.key.localeCompare(b.key),
    );

const finding = (f: Omit<Finding, 'facts'> & { facts: Record<string, string | number | null>; weight?: number }): Finding => {
    const { weight, ...rest } = f as any;
    return { ...rest, facts: { ...f.facts, _weight: weight ?? 0 } };
};

/* ------------------------------ inventory -------------------------------- */

export interface ProductRow {
    id: string;
    name: string;
    sku: string;
    barcode: string | null;
    stock: number;
    /** False for a room night or a made-to-order dish: there is nothing to count,
     *  so its stock figure (always 0) says nothing. Absent means counted. */
    trackStock?: boolean;
    reorderPoint: number | null;
    safetyStock: number | null;
    unitsPerCarton: number | null;
    unitOfMeasure: string | null;
    costPrice: number | null;
    price: number | null;
    status: string;
    expiryDate: string | null;
    /** ISO date of the most recent sale of this product, null if never sold. */
    lastSoldAt: string | null;
    supplierId: string | null;
    supplierName: string | null;
}

/** Whether the stock figure means anything for this product. */
export const isCountedProduct = (p: Pick<ProductRow, 'trackStock'>): boolean => p.trackStock !== false;

/**
 * At or below its reorder point.
 *
 * Deliberately delegates to services/reorder, which the purchase-order screen
 * and the client badge already share. A second definition of "low" here is how
 * a shop ends up being told "low stock" by one screen and "nothing to reorder"
 * by the next — which is exactly the bug that rule was written to close.
 */
export const lowStockFindings = (products: ProductRow[], storeThreshold: number, policy: AgentPolicy): Finding[] => {
    void policy;
    const out: Finding[] = [];
    for (const p of products) {
        if (p.status !== 'active' || !isCountedProduct(p)) continue;
        if (!isLow({ stock: p.stock, reorderPoint: p.reorderPoint, safetyStock: p.safetyStock, unitsPerCarton: p.unitsPerCarton, unitOfMeasure: p.unitOfMeasure }, storeThreshold)) continue;
        const threshold = thresholdFor(p.reorderPoint, storeThreshold);
        const suggested = reorderQuantity(
            { stock: p.stock, reorderPoint: p.reorderPoint, safetyStock: p.safetyStock, unitsPerCarton: p.unitsPerCarton, unitOfMeasure: p.unitOfMeasure },
            storeThreshold,
        );
        const out_of_stock = num(p.stock) <= 0;
        out.push(finding({
            key: `low_stock:${p.id}`,
            rule: 'low_stock',
            severity: out_of_stock ? 'critical' : 'warning',
            title: out_of_stock
                ? `${p.name} is out of stock`
                : `${p.name} is down to ${num(p.stock)} (reorder at ${threshold})`,
            facts: { productId: p.id, name: p.name, sku: p.sku, stock: num(p.stock), threshold, suggestedQuantity: suggested },
            suggests: 'inventory.reorder_draft',
            suggestParams: { productId: p.id },
            // Furthest below its threshold first.
            weight: threshold - num(p.stock),
        }));
    }
    return sortFindings(out);
};

/**
 * Approaching, or past, expiry.
 *
 * Past expiry is critical and stays in the list: stock that should have been
 * pulled off the shelf a week ago is the finding, not an omission.
 */
export const expiryFindings = (products: ProductRow[], policy: AgentPolicy, asOf: Date): Finding[] => {
    const out: Finding[] = [];
    for (const p of products) {
        if (p.status !== 'active' || !isCountedProduct(p) || !p.expiryDate) continue;
        if (num(p.stock) <= 0) continue; // nothing on the shelf to lose
        const expiry = new Date(`${String(p.expiryDate).slice(0, 10)}T00:00:00Z`);
        if (Number.isNaN(expiry.getTime())) continue;
        const days = daysBetween(expiry, asOf);
        if (days > policy.expiryWarningDays) continue;
        const value = round2(num(p.stock) * num(p.costPrice));
        out.push(finding({
            key: `expiry:${p.id}`,
            rule: 'expiry',
            severity: days < 0 ? 'critical' : 'warning',
            title: days < 0
                ? `${p.name} expired ${Math.abs(days)} day${Math.abs(days) === 1 ? '' : 's'} ago (${num(p.stock)} on hand)`
                : `${p.name} expires in ${days} day${days === 1 ? '' : 's'} (${num(p.stock)} on hand)`,
            facts: { productId: p.id, name: p.name, sku: p.sku, expiryDate: String(p.expiryDate).slice(0, 10), daysLeft: days, stock: num(p.stock), valueAtRisk: value },
            suggests: 'inventory.adjust_stock',
            suggestParams: { productId: p.id },
            // Soonest (and longest overdue) first.
            weight: -days,
        }));
    }
    return sortFindings(out);
};

/**
 * Stocked, but nothing sold for long enough that the money is stuck in it.
 *
 * A product that has NEVER sold counts from when it was first stocked, not from
 * nothing — otherwise everything added yesterday reads as dead on arrival.
 */
export const deadStockFindings = (
    products: (ProductRow & { firstStockedAt?: string | null })[],
    policy: AgentPolicy,
    asOf: Date,
): Finding[] => {
    const out: Finding[] = [];
    for (const p of products) {
        if (p.status !== 'active' || !isCountedProduct(p)) continue;
        if (num(p.stock) <= 0) continue;
        const since = p.lastSoldAt || p.firstStockedAt || null;
        if (!since) continue;
        const sinceDate = new Date(since);
        if (Number.isNaN(sinceDate.getTime())) continue;
        const days = daysBetween(asOf, sinceDate);
        if (days < policy.deadStockDays) continue;
        const value = round2(num(p.stock) * num(p.costPrice));
        out.push(finding({
            key: `dead_stock:${p.id}`,
            rule: 'dead_stock',
            severity: 'info',
            title: p.lastSoldAt
                ? `${p.name}: no sale in ${days} days, ${num(p.stock)} on hand`
                : `${p.name}: never sold, ${num(p.stock)} on hand`,
            facts: { productId: p.id, name: p.name, sku: p.sku, daysIdle: days, stock: num(p.stock), tiedUpValue: value, lastSoldAt: p.lastSoldAt ? String(p.lastSoldAt).slice(0, 10) : null },
            suggests: 'inventory.flag_discontinued',
            suggestParams: { productId: p.id },
            // Most money stuck on the shelf first.
            weight: value,
        }));
    }
    return sortFindings(out);
};

/**
 * The same product entered twice.
 *
 * Three grounds, each conclusive on its own: the same barcode (a scanner will
 * pick one at random), the same SKU, or the same name once case, spacing and
 * punctuation are stripped. Only active products are compared — an archived
 * duplicate is already dealt with.
 *
 * The database already refuses an exactly repeated barcode or SKU within a
 * store (`uidx_products_store_barcode`, `uidx_products_store_sku`), so those
 * two grounds are here for the collisions those indexes cannot see: a barcode
 * that differs only by stray whitespace, a SKU that differs only by case. Both
 * scan and sell as one product on the shop floor and as two in the books.
 */
export const duplicateProductFindings = (products: ProductRow[]): Finding[] => {
    const out: Finding[] = [];
    const groups: { ground: 'barcode' | 'sku' | 'name'; value: string; ids: ProductRow[] }[] = [];

    const collect = (ground: 'barcode' | 'sku' | 'name', keyOf: (p: ProductRow) => string) => {
        const buckets = new Map<string, ProductRow[]>();
        for (const p of products) {
            if (p.status !== 'active') continue;
            const k = keyOf(p);
            if (!k) continue;
            const list = buckets.get(k);
            if (list) list.push(p); else buckets.set(k, [p]);
        }
        for (const [value, list] of [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
            if (list.length > 1) groups.push({ ground, value, ids: [...list].sort((a, b) => a.id.localeCompare(b.id)) });
        }
    };

    collect('barcode', p => String(p.barcode ?? '').trim());
    collect('sku', p => String(p.sku ?? '').trim().toLowerCase());
    collect('name', p => normalizeName(p.name));

    // A pair caught on two grounds is one duplicate, reported once, on the
    // strongest ground — barcode, then SKU, then name.
    const seen = new Set<string>();
    for (const g of groups) {
        const pairKey = g.ids.map(p => p.id).join('|');
        if (seen.has(pairKey)) continue;
        seen.add(pairKey);
        out.push(finding({
            key: `duplicate_product:${g.ground}:${g.ids[0].id}`,
            rule: 'duplicate_product',
            severity: g.ground === 'name' ? 'info' : 'warning',
            title: `${g.ids.length} products share the same ${g.ground}: ${g.ids.map(p => p.name).join(', ')}`,
            facts: {
                ground: g.ground,
                value: g.value,
                productIds: g.ids.map(p => p.id).join(','),
                combinedStock: round2(g.ids.reduce((s, p) => s + num(p.stock), 0)),
            },
            weight: g.ids.length,
        }));
    }
    return sortFindings(out);
};

/** A product with nothing on the shelf and no sale for a long time. */
export const discontinuedCandidates = (products: ProductRow[], policy: AgentPolicy, asOf: Date): Finding[] => {
    const out: Finding[] = [];
    for (const p of products) {
        // An empty shelf is no evidence against a room or a dish, and this list
        // is what gets archived.
        if (p.status !== 'active' || !isCountedProduct(p)) continue;
        if (num(p.stock) > 0) continue;
        const since = p.lastSoldAt;
        const days = since ? daysBetween(asOf, new Date(since)) : policy.deadStockDays;
        if (since && days < policy.deadStockDays) continue;
        out.push(finding({
            key: `discontinued:${p.id}`,
            rule: 'discontinued',
            severity: 'info',
            title: since
                ? `${p.name}: nothing in stock, last sold ${days} days ago`
                : `${p.name}: nothing in stock and never sold`,
            facts: { productId: p.id, name: p.name, sku: p.sku, daysIdle: days, lastSoldAt: since ? String(since).slice(0, 10) : null },
            suggests: 'inventory.flag_discontinued',
            suggestParams: { productId: p.id },
            weight: days,
        }));
    }
    return sortFindings(out);
};

export interface CountRow {
    productId: string;
    name: string;
    sku: string;
    recorded: number;
    counted: number;
    costPrice: number | null;
    takeId: string;
    countedAt: string;
}

/** Counted against recorded. Any gap at all is a finding: stock is countable. */
export const reconciliationFindings = (counts: CountRow[]): Finding[] => {
    const out: Finding[] = [];
    for (const c of counts) {
        const diff = round2(num(c.counted) - num(c.recorded));
        if (diff === 0) continue;
        const value = round2(Math.abs(diff) * num(c.costPrice));
        out.push(finding({
            key: `stock_variance:${c.takeId}:${c.productId}`,
            rule: 'stock_variance',
            severity: value >= 100 ? 'warning' : 'info',
            title: `${c.name}: counted ${num(c.counted)}, system says ${num(c.recorded)} (${diff > 0 ? '+' : ''}${diff})`,
            facts: { productId: c.productId, name: c.name, sku: c.sku, recorded: num(c.recorded), counted: num(c.counted), difference: diff, valueOfGap: value, countedAt: String(c.countedAt).slice(0, 10) },
            suggests: 'inventory.adjust_stock',
            suggestParams: { productId: c.productId, quantity: diff },
            weight: value,
        }));
    }
    return sortFindings(out);
};

/* -------------------------------- sales ---------------------------------- */

export interface SaleRow {
    transactionId: string;
    timestamp: string;
    customerId: string | null;
    customerName: string | null;
    total: number;
    subtotal: number;
    discount: number;
    amountPaid: number;
    /** Sum of the payments table for this sale. */
    paymentsTotal: number;
    paymentStatus: string;
    fulfillmentStatus: string;
    dueDate: string | null;
    attendedBy: string | null;
    attendedById: string | null;
    channel: string;
}

/**
 * Started and never finished.
 *
 * Two shapes, and they are different problems: money owed on a sale that left
 * the shop, and goods still here on a sale already paid for. Both are reported,
 * labelled, and only once the sale is older than the policy window — a sale
 * rung up two minutes ago is not incomplete, it is in progress.
 */
export const incompleteSaleFindings = (sales: SaleRow[], policy: AgentPolicy, asOf: Date): Finding[] => {
    const out: Finding[] = [];
    const cutoff = asOf.getTime() - policy.staleSaleMinutes * 60000;
    for (const s of sales) {
        const ts = new Date(s.timestamp).getTime();
        if (!Number.isFinite(ts) || ts > cutoff) continue;
        if (s.fulfillmentStatus === 'cancelled') continue;
        const owed = round2(num(s.total) - num(s.amountPaid));
        const unpaid = s.paymentStatus !== 'paid' && owed > 0;
        const unfulfilled = s.fulfillmentStatus === 'pending';
        if (!unpaid && !unfulfilled) continue;
        const ageHours = Math.floor((asOf.getTime() - ts) / 3600000);
        out.push(finding({
            key: `incomplete_sale:${s.transactionId}`,
            rule: 'incomplete_sale',
            severity: unpaid && owed >= 100 ? 'warning' : 'info',
            title: unpaid
                ? `Sale ${s.transactionId}: ${owed} still owed after ${ageHours}h${unfulfilled ? ', not fulfilled' : ''}`
                : `Sale ${s.transactionId}: paid but not fulfilled after ${ageHours}h`,
            facts: { saleId: s.transactionId, owed, total: num(s.total), paid: num(s.amountPaid), paymentStatus: s.paymentStatus, fulfillmentStatus: s.fulfillmentStatus, ageHours, customer: s.customerName },
            weight: owed,
        }));
    }
    return sortFindings(out);
};

/**
 * The same sale submitted twice.
 *
 * Same customer, same total, inside the policy window. The till queues sales
 * offline and retries, and a cashier who taps Pay twice on a slow connection
 * gets two. Sales are compared in timestamp order and each sale is paired with
 * the one before it only, so three rapid identical sales report two
 * duplicates — which is what happened — rather than three.
 */
export const duplicateSaleFindings = (sales: SaleRow[], policy: AgentPolicy): Finding[] => {
    const out: Finding[] = [];
    const ordered = [...sales]
        .filter(s => s.fulfillmentStatus !== 'cancelled')
        .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime() || a.transactionId.localeCompare(b.transactionId));

    for (let i = 1; i < ordered.length; i++) {
        const cur = ordered[i];
        const prev = ordered[i - 1];
        const gap = (new Date(cur.timestamp).getTime() - new Date(prev.timestamp).getTime()) / 1000;
        if (!Number.isFinite(gap) || gap > policy.duplicateSaleWindowSeconds) continue;
        if (round2(num(cur.total)) !== round2(num(prev.total))) continue;
        if ((cur.customerId ?? '') !== (prev.customerId ?? '')) continue;
        out.push(finding({
            key: `duplicate_sale:${prev.transactionId}:${cur.transactionId}`,
            rule: 'duplicate_sale',
            severity: 'warning',
            title: `Sales ${prev.transactionId} and ${cur.transactionId} are both ${round2(num(cur.total))}, ${Math.round(gap)}s apart`,
            facts: { firstSaleId: prev.transactionId, secondSaleId: cur.transactionId, total: round2(num(cur.total)), secondsApart: Math.round(gap), customer: cur.customerName },
            suggests: 'sales.review_sale',
            suggestParams: { saleId: cur.transactionId },
            weight: round2(num(cur.total)),
        }));
    }
    return sortFindings(out);
};

/**
 * What the sale says was paid against what the payments add up to.
 *
 * `sales.amount_paid` is a running total the till maintains; the payments table
 * is the detail. They can only disagree through a failed write, a half-applied
 * refund or an edit, and every one of those is worth a human looking.
 */
export const paymentMismatchFindings = (sales: SaleRow[]): Finding[] => {
    const out: Finding[] = [];
    for (const s of sales) {
        if (s.fulfillmentStatus === 'cancelled') continue;
        const gap = round2(num(s.amountPaid) - num(s.paymentsTotal));
        if (gap === 0) continue;
        out.push(finding({
            key: `payment_mismatch:${s.transactionId}`,
            rule: 'payment_mismatch',
            severity: Math.abs(gap) >= 1 ? 'critical' : 'warning',
            title: `Sale ${s.transactionId}: recorded as ${num(s.amountPaid)} paid, payments total ${num(s.paymentsTotal)}`,
            facts: { saleId: s.transactionId, amountPaid: num(s.amountPaid), paymentsTotal: num(s.paymentsTotal), difference: gap, total: num(s.total) },
            weight: Math.abs(gap),
        }));
    }
    return sortFindings(out);
};

/**
 * A discount big enough to be worth asking about.
 *
 * Measured as a share of the basket, never in money: fifty off a basket of
 * five thousand is a rounding gesture, and fifty off a basket of sixty is the
 * shop giving the goods away. The same reasoning as services/override-rules,
 * which decides when a cashier must fetch a manager.
 */
export const discountOutlierFindings = (sales: SaleRow[], policy: AgentPolicy): Finding[] => {
    const out: Finding[] = [];
    for (const s of sales) {
        if (s.fulfillmentStatus === 'cancelled') continue;
        const discount = num(s.discount);
        if (discount <= 0) continue;
        const subtotal = num(s.subtotal);
        const pct = subtotal > 0 ? round2((discount / subtotal) * 100) : 100;
        if (pct < policy.discountOutlierPercent) continue;
        out.push(finding({
            key: `discount_outlier:${s.transactionId}`,
            rule: 'discount_outlier',
            severity: pct >= policy.discountOutlierPercent * 2 ? 'warning' : 'info',
            title: `Sale ${s.transactionId}: ${pct}% off (${discount} on ${subtotal})${s.attendedBy ? ` by ${s.attendedBy}` : ''}`,
            facts: { saleId: s.transactionId, discount, subtotal, discountPercent: pct, attendedBy: s.attendedBy, attendedById: s.attendedById },
            weight: pct,
        }));
    }
    return sortFindings(out);
};

export interface CancellationRow {
    attendedById: string | null;
    attendedBy: string | null;
    cancelled: number;
    total: number;
    value: number;
}

/**
 * One cashier cancelling repeatedly.
 *
 * Counted per cashier over the policy window, not per sale: a single
 * cancellation is a mis-key, a pattern is a question. The share of their own
 * sales is reported alongside the count, because three out of four hundred and
 * three out of six are not the same fact.
 */
export const cancellationPatternFindings = (rows: CancellationRow[], policy: AgentPolicy): Finding[] => {
    const out: Finding[] = [];
    for (const r of rows) {
        const cancelled = Math.round(num(r.cancelled));
        if (cancelled < policy.cancellationCountThreshold) continue;
        const total = Math.round(num(r.total));
        const share = total > 0 ? round2((cancelled / total) * 100) : 100;
        const who = r.attendedBy || r.attendedById || 'Unattributed';
        out.push(finding({
            key: `cancellation_pattern:${r.attendedById ?? 'unknown'}`,
            rule: 'cancellation_pattern',
            severity: share >= 20 ? 'warning' : 'info',
            title: `${who}: ${cancelled} cancelled sales in ${policy.cancellationWindowDays} days (${share}% of theirs, ${round2(num(r.value))} of value)`,
            facts: { attendedBy: who, attendedById: r.attendedById, cancelled, sales: total, sharePercent: share, cancelledValue: round2(num(r.value)) },
            weight: cancelled,
        }));
    }
    return sortFindings(out);
};

/* ------------------------------- finance --------------------------------- */

export interface SessionRow {
    id: string;
    openedBy: string;
    openedAt: string;
    closedAt: string | null;
    countedCash: number | null;
    expectedCash: number | null;
    variance: number | null;
    status: string;
}

/**
 * A till that did not add up.
 *
 * Only closed sessions are judged — an open drawer has no count yet — and only
 * past the policy tolerance, because coins genuinely go missing and a shop told
 * daily that its honest cashier is one ngwee short stops reading the warnings.
 */
export const cashVarianceFindings = (sessions: SessionRow[], policy: AgentPolicy): Finding[] => {
    const out: Finding[] = [];
    for (const s of sessions) {
        if (s.status !== 'closed' || s.countedCash === null) continue;
        const variance = s.variance !== null ? round2(num(s.variance)) : round2(num(s.countedCash) - num(s.expectedCash));
        if (Math.abs(variance) <= policy.cashVarianceTolerance) continue;
        out.push(finding({
            key: `cash_variance:${s.id}`,
            rule: 'cash_variance',
            severity: Math.abs(variance) >= policy.cashVarianceTolerance * 10 ? 'critical' : 'warning',
            title: `${s.openedBy}'s till closed ${variance < 0 ? 'short' : 'over'} by ${Math.abs(variance)}`,
            facts: { sessionId: s.id, openedBy: s.openedBy, counted: num(s.countedCash), expected: num(s.expectedCash), variance, closedAt: s.closedAt ? String(s.closedAt).slice(0, 10) : null },
            weight: Math.abs(variance),
        }));
    }
    return sortFindings(out);
};

export interface InvoiceRow {
    id: string;
    number: string;
    customerName: string;
    total: number;
    issueDate: string;
    validUntil: string | null;
    status: string;
}

/**
 * An invoice past its date.
 *
 * The invoice's own due date wins wherever it has one. Only where it has none
 * does the policy grace period apply, counted from the issue date — so a shop
 * that writes due dates is judged on them, and one that does not still gets an
 * answer instead of silence.
 */
export const overdueInvoiceFindings = (invoices: InvoiceRow[], policy: AgentPolicy, asOf: Date): Finding[] => {
    const out: Finding[] = [];
    for (const inv of invoices) {
        if (inv.status === 'converted' || inv.status === 'cancelled') continue;
        const due = inv.validUntil
            ? new Date(`${String(inv.validUntil).slice(0, 10)}T00:00:00Z`)
            : new Date(new Date(`${String(inv.issueDate).slice(0, 10)}T00:00:00Z`).getTime() + policy.receivableGraceDays * 86400000);
        if (Number.isNaN(due.getTime())) continue;
        const daysLate = daysBetween(asOf, due);
        if (daysLate <= 0) continue;
        out.push(finding({
            key: `overdue_invoice:${inv.id}`,
            rule: 'overdue_invoice',
            severity: daysLate >= 30 ? 'critical' : 'warning',
            title: `Invoice ${inv.number} to ${inv.customerName}: ${num(inv.total)} overdue by ${daysLate} day${daysLate === 1 ? '' : 's'}`,
            facts: { invoiceId: inv.id, number: inv.number, customer: inv.customerName, total: num(inv.total), daysLate, dueDate: due.toISOString().slice(0, 10), basedOn: inv.validUntil ? 'due date' : `issue date + ${policy.receivableGraceDays} days` },
            weight: num(inv.total),
        }));
    }
    return sortFindings(out);
};

/**
 * Patterns worth a second look, each one a stated rule rather than a hunch.
 *
 * The agent does not accuse anybody. It reports a coincidence it can define:
 *
 *  - a refund against a sale rung up the same day, above the cash tolerance —
 *    the classic way cash is taken out of a drawer and made to balance;
 *  - a sale discounted past the store's own manager threshold with no manager
 *    authorisation recorded against it;
 *  - a till closing short more than once in the window.
 *
 * Each carries the figures that triggered it, so the first thing a shopkeeper
 * sees is the evidence, not a verdict.
 */
export interface SuspiciousInput {
    sameDayRefunds: { saleId: string; refundId: string; amount: number; soldAt: string; refundedAt: string; processedBy: string | null }[];
    unauthorizedDiscounts: { saleId: string; discount: number; subtotal: number; attendedBy: string | null }[];
    repeatShortTills: { openedBy: string; openedById: string | null; times: number; total: number }[];
}

export const suspiciousFindings = (input: SuspiciousInput, policy: AgentPolicy): Finding[] => {
    const out: Finding[] = [];

    for (const r of input.sameDayRefunds) {
        if (num(r.amount) <= policy.cashVarianceTolerance) continue;
        out.push(finding({
            key: `same_day_refund:${r.refundId}`,
            rule: 'same_day_refund',
            severity: 'warning',
            title: `${num(r.amount)} refunded on sale ${r.saleId} the same day it was made${r.processedBy ? ` by ${r.processedBy}` : ''}`,
            facts: { saleId: r.saleId, refundId: r.refundId, amount: num(r.amount), soldAt: String(r.soldAt).slice(0, 10), processedBy: r.processedBy },
            weight: num(r.amount),
        }));
    }

    for (const d of input.unauthorizedDiscounts) {
        const pct = num(d.subtotal) > 0 ? round2((num(d.discount) / num(d.subtotal)) * 100) : 100;
        out.push(finding({
            key: `unauthorized_discount:${d.saleId}`,
            rule: 'unauthorized_discount',
            severity: 'warning',
            title: `Sale ${d.saleId}: ${pct}% off past the store's approval limit with no manager recorded${d.attendedBy ? ` (${d.attendedBy})` : ''}`,
            facts: { saleId: d.saleId, discount: num(d.discount), subtotal: num(d.subtotal), discountPercent: pct, attendedBy: d.attendedBy },
            weight: pct,
        }));
    }

    for (const t of input.repeatShortTills) {
        if (num(t.times) < 2) continue;
        out.push(finding({
            key: `repeat_short_till:${t.openedById ?? t.openedBy}`,
            rule: 'repeat_short_till',
            severity: 'warning',
            title: `${t.openedBy}'s till came up short ${Math.round(num(t.times))} times, ${round2(Math.abs(num(t.total)))} in total`,
            facts: { openedBy: t.openedBy, openedById: t.openedById, times: Math.round(num(t.times)), shortTotal: round2(Math.abs(num(t.total))) },
            weight: Math.abs(num(t.total)),
        }));
    }

    return sortFindings(out);
};

/* ------------------------- deterministic escalation ---------------------- */

/**
 * Whether a stock adjustment is the manager's decision.
 *
 * Value, not quantity: two hundred pens off the count is a stocktake, two
 * laptops off is an incident. At or above the limit, as everywhere else in the
 * app, so a limit someone sets expecting it to bite at exactly that number
 * bites there. A limit of zero catches every adjustment except an empty one.
 */
export const adjustmentNeedsManager = (
    quantity: number,
    costPrice: number | null,
    policy: AgentPolicy,
): boolean => {
    const value = round2(Math.abs(num(quantity)) * num(costPrice));
    if (value <= 0) return false;
    return value >= policy.stockAdjustmentValueLimit;
};

export const severityOf = (findings: Finding[]): Severity => {
    if (findings.some(f => f.severity === 'critical')) return 'critical';
    if (findings.some(f => f.severity === 'warning')) return 'warning';
    return 'info';
};

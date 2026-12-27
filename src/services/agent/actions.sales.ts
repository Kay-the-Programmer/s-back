/**
 * Sales and transaction actions.
 *
 * All but two only look, and the two that do not WRITE NOTHING either: closing
 * a till and opening a sale for review are handed to a human on purpose.
 *
 * Closing a till is the clearer case. The till count is blind by design — the
 * cashier types what they counted before anyone tells them what the drawer
 * should hold, which is the single thing that makes a count worth taking. An
 * agent that answered "close the till" by printing the expected figure would
 * destroy that control while appearing to help, so it hands over to the till
 * screen and deliberately does not state the expected cash.
 */

import { capped, metric, money, planOf, pct, qty, windowBasis, windowFor, windowForDays } from './format';
import * as q from './queries';
import {
    cancellationPatternFindings, discountOutlierFindings, duplicateSaleFindings,
    incompleteSaleFindings, num, paymentMismatchFindings, round2,
} from './rules';
import type { ActionSpec } from './types';

const liveMonitor: ActionSpec = {
    id: 'sales.live_monitor',
    domain: 'sales',
    title: 'Sales right now',
    summary: "Today's sales as they come in, with the running total.",
    effect: 'observe',
    permission: 'sales:read',
    monitor: true,
    params: [{ name: 'period', type: 'period', label: 'Period', default: 'today' }],
    match: {
        phrases: ['sales right now', 'live sales', 'monitor transaction', 'sales feed', 'what is selling now', 'latest sales', 'recent transaction', 'last few sales'],
    },
    plan: async (ctx, params) => {
        const w = windowFor(params, ctx);
        const [sales, { net }] = await Promise.all([
            q.loadSales(ctx.storeId, w.from, w.to), q.loadRevenue(ctx.storeId, w.from, w.to),
        ]);
        const live = sales.filter(s => s.fulfillmentStatus !== 'cancelled');
        const latest = [...live].reverse();
        return planOf('sales.live_monitor', params, {
            headline: live.length
                ? `${live.length} sale${live.length === 1 ? '' : 's'} ${w.label}, ${money(ctx, net)} net`
                : `No sales ${w.label} yet`,
            metrics: [
                metric('Sales', String(live.length), live.length),
                metric('Net sales', money(ctx, net), net),
                metric('Cancelled', String(sales.length - live.length), sales.length - live.length),
            ],
            tables: latest.length ? [capped({
                title: 'Most recent first',
                headers: ['Time', 'Sale', 'Total', 'Paid', 'Status', 'Served by'],
                rows: latest.map(s => [
                    s.timestamp.slice(11, 16),
                    s.transactionId,
                    money(ctx, s.total),
                    money(ctx, s.amountPaid),
                    `${s.paymentStatus}/${s.fulfillmentStatus}`,
                    s.attendedBy ?? '—',
                ]),
            }, ctx.policy.maxRows)] : [],
            basis: [windowBasis(w, ctx.asOf), 'Net sales are after discounts and refunds, without tax or cancelled sales: the Net sales on the dashboard and in Reports.'],
        });
    },
};

const summary: ActionSpec = {
    id: 'sales.summary',
    domain: 'sales',
    title: 'Sales summary',
    summary: 'How many sales, what they averaged, and the best sellers.',
    effect: 'observe',
    permission: 'reports:sales',
    params: [{ name: 'period', type: 'period', label: 'Period', default: 'today' }],
    match: {
        phrases: ['sales summary', 'how many sale', 'transaction count', 'average basket', 'average order value', 'best seller', 'top product', 'what sold'],
        exclude: ['duplicate', 'incomplete', 'cancelled', 'discount'],
    },
    plan: async (ctx, params) => {
        const w = windowFor(params, ctx);
        const [revenue, top] = await Promise.all([
            q.loadRevenue(ctx.storeId, w.from, w.to),
            q.loadTopProducts(ctx.storeId, w.from, w.to, ctx.policy.maxRows),
        ]);
        return planOf('sales.summary', params, {
            headline: revenue.sales
                ? `${revenue.sales} sale${revenue.sales === 1 ? '' : 's'} ${w.label}, ${money(ctx, revenue.net)} net, averaging ${money(ctx, revenue.average)}`
                : `No sales ${w.label}`,
            metrics: [
                metric('Sales', String(revenue.sales), revenue.sales),
                metric('Net', money(ctx, revenue.net), revenue.net),
                metric('Average sale', money(ctx, revenue.average), revenue.average),
                metric('Discounts given', money(ctx, revenue.discounts), revenue.discounts),
            ],
            tables: top.length ? [{
                title: 'Best sellers',
                headers: ['Product', 'SKU', 'Units', 'Revenue', 'Margin'],
                rows: top.map(t => [
                    t.name, t.sku, qty(t.units), money(ctx, t.revenue),
                    t.revenue > 0 ? pct(((t.revenue - t.cost) / t.revenue) * 100) : '—',
                ]),
            }] : [],
            basis: [windowBasis(w, ctx.asOf), 'Net is after discounts and refunds, without tax or cancelled sales: the Net sales on the dashboard and in Reports.'],
        });
    },
};

const incomplete: ActionSpec = {
    id: 'sales.incomplete',
    domain: 'sales',
    title: 'Incomplete sales',
    summary: 'Sales still owing money, or paid for and not yet handed over.',
    effect: 'observe',
    permission: 'sales:read',
    monitor: true,
    params: [],
    match: {
        phrases: ['incomplete sale', 'unpaid sale', 'pending sale', 'not fulfilled', 'outstanding order', 'unfinished transaction', 'still owed on sale', 'sale not finished'],
    },
    plan: async (ctx, params) => {
        const sales = await q.loadOpenSales(ctx.storeId);
        const findings = incompleteSaleFindings(sales, ctx.policy, ctx.asOf);
        const owed = round2(findings.reduce((s, f) => s + Math.max(0, num(f.facts.owed)), 0));
        return planOf('sales.incomplete', params, {
            headline: findings.length
                ? `${findings.length} incomplete sale${findings.length === 1 ? '' : 's'}, ${money(ctx, owed)} still owed`
                : 'Every sale is paid for and handed over',
            metrics: [
                metric('Incomplete', String(findings.length), findings.length),
                metric('Owed', money(ctx, owed), owed),
            ],
            findings,
            tables: findings.length ? [capped({
                title: 'Incomplete sales',
                headers: ['Sale', 'Customer', 'Total', 'Owed', 'State', 'Age (h)'],
                rows: findings.map(f => [
                    String(f.facts.saleId ?? ''),
                    String(f.facts.customer ?? 'walk-in'),
                    money(ctx, f.facts.total),
                    money(ctx, f.facts.owed),
                    `${f.facts.paymentStatus}/${f.facts.fulfillmentStatus}`,
                    String(f.facts.ageHours ?? ''),
                ]),
            }, ctx.policy.maxRows)] : [],
            basis: [
                `A sale counts as incomplete once it is ${ctx.policy.staleSaleMinutes} minutes old — anything newer is still being served.`,
                'Cancelled sales are not incomplete, they are over.',
            ],
        });
    },
};

const duplicates: ActionSpec = {
    id: 'sales.duplicates',
    domain: 'sales',
    title: 'Duplicate transactions',
    summary: 'The same sale rung up twice in quick succession.',
    effect: 'observe',
    permission: 'sales:read',
    monitor: true,
    params: [{ name: 'period', type: 'period', label: 'Period', default: 'today' }],
    match: {
        phrases: ['duplicate sale', 'duplicate transaction', 'double charge', 'charged twice', 'same sale twice', 'rung up twice', 'double submission'],
    },
    plan: async (ctx, params) => {
        const w = windowFor(params, ctx);
        const sales = await q.loadSales(ctx.storeId, w.from, w.to);
        const findings = duplicateSaleFindings(sales, ctx.policy);
        const value = round2(findings.reduce((s, f) => s + num(f.facts.total), 0));
        return planOf('sales.duplicates', params, {
            headline: findings.length
                ? `${findings.length} possible duplicate${findings.length === 1 ? '' : 's'} ${w.label}, ${money(ctx, value)} between them`
                : `No duplicate sales ${w.label}`,
            metrics: [
                metric('Possible duplicates', String(findings.length), findings.length),
                metric('Value', money(ctx, value), value),
            ],
            findings,
            tables: findings.length ? [capped({
                title: 'Possible duplicates',
                headers: ['First', 'Second', 'Total', 'Seconds apart', 'Customer'],
                rows: findings.map(f => [
                    String(f.facts.firstSaleId ?? ''),
                    String(f.facts.secondSaleId ?? ''),
                    money(ctx, f.facts.total),
                    String(f.facts.secondsApart ?? ''),
                    String(f.facts.customer ?? 'walk-in'),
                ]),
            }, ctx.policy.maxRows)] : [],
            basis: [
                windowBasis(w, ctx.asOf),
                `Two sales of the same value to the same customer within ${ctx.policy.duplicateSaleWindowSeconds} seconds.`,
                'Reported, never cancelled: two identical baskets really do happen, and only the shop can tell.',
            ],
        });
    },
};

const reconcile: ActionSpec = {
    id: 'sales.reconcile',
    domain: 'sales',
    title: 'Sales reconciliation',
    summary: 'Whether what each sale says was paid matches the payments recorded against it.',
    effect: 'observe',
    permission: 'sales:read',
    monitor: true,
    params: [{ name: 'period', type: 'period', label: 'Period', default: 'month' }],
    match: {
        phrases: ['reconcile sales', 'sales reconciliation', 'payment mismatch', 'do the payments match', 'payments do not match', 'reconcile transaction'],
    },
    plan: async (ctx, params) => {
        const w = windowFor(params, ctx);
        const sales = await q.loadSales(ctx.storeId, w.from, w.to);
        const findings = paymentMismatchFindings(sales);
        const live = sales.filter(s => s.fulfillmentStatus !== 'cancelled');
        const gap = round2(findings.reduce((s, f) => s + num(f.facts.difference), 0));
        return planOf('sales.reconcile', params, {
            headline: findings.length
                ? `${findings.length} of ${live.length} sales disagree with their payments, ${money(ctx, gap)} net`
                : `All ${live.length} sales ${w.label} agree with their payments`,
            metrics: [
                metric('Sales checked', String(live.length), live.length),
                metric('Disagreeing', String(findings.length), findings.length),
                metric('Net gap', money(ctx, gap), gap),
            ],
            findings,
            tables: findings.length ? [capped({
                title: 'Mismatches',
                headers: ['Sale', 'Sale says paid', 'Payments total', 'Difference'],
                rows: findings.map(f => [
                    String(f.facts.saleId ?? ''),
                    money(ctx, f.facts.amountPaid),
                    money(ctx, f.facts.paymentsTotal),
                    money(ctx, f.facts.difference),
                ]),
            }, ctx.policy.maxRows)] : [],
            basis: [
                windowBasis(w, ctx.asOf),
                'The sale carries a running paid figure; the payments table carries the detail. They can only differ through a failed write, a half-applied refund or an edit.',
            ],
        });
    },
};

const discounts: ActionSpec = {
    id: 'sales.discount_outliers',
    domain: 'sales',
    title: 'Unusual discounts',
    summary: 'Sales discounted past the store threshold, and who served them.',
    effect: 'observe',
    permission: 'reports:sales',
    monitor: true,
    params: [{ name: 'period', type: 'period', label: 'Period', default: 'week' }],
    match: {
        phrases: ['unusual discount', 'big discount', 'too much discount', 'discount outlier', 'who gave a discount', 'discount given', 'heavy discounting'],
        exclude: ['total discount', 'discount total'],
    },
    plan: async (ctx, params) => {
        const w = windowFor(params, ctx);
        const sales = await q.loadSales(ctx.storeId, w.from, w.to);
        const findings = discountOutlierFindings(sales, ctx.policy);
        const given = round2(findings.reduce((s, f) => s + num(f.facts.discount), 0));
        const byStaff = new Map<string, number>();
        for (const f of findings) {
            const who = String(f.facts.attendedBy ?? 'Unattributed');
            byStaff.set(who, (byStaff.get(who) ?? 0) + 1);
        }
        return planOf('sales.discount_outliers', params, {
            headline: findings.length
                ? `${findings.length} sale${findings.length === 1 ? '' : 's'} discounted ${ctx.policy.discountOutlierPercent}% or more, ${money(ctx, given)} given away`
                : `No sale ${w.label} was discounted ${ctx.policy.discountOutlierPercent}% or more`,
            metrics: [
                metric('Outliers', String(findings.length), findings.length),
                metric('Discount given', money(ctx, given), given),
                ...[...byStaff.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3)
                    .map(([who, count]) => metric(who, String(count), count)),
            ],
            findings,
            tables: findings.length ? [capped({
                title: 'Unusual discounts',
                headers: ['Sale', 'Basket', 'Discount', '% off', 'Served by'],
                rows: findings.map(f => [
                    String(f.facts.saleId ?? ''),
                    money(ctx, f.facts.subtotal),
                    money(ctx, f.facts.discount),
                    pct(f.facts.discountPercent),
                    String(f.facts.attendedBy ?? '—'),
                ]),
            }, ctx.policy.maxRows)] : [],
            basis: [
                windowBasis(w, ctx.asOf),
                `Threshold: ${ctx.policy.discountOutlierPercent}% of the basket. Measured as a share, not in money, so a small basket given away is caught and a token discount on a large one is not.`,
            ],
        });
    },
};

const cancellations: ActionSpec = {
    id: 'sales.cancellations',
    domain: 'sales',
    title: 'Repeated cancellations',
    summary: 'Cashiers cancelling sales often enough to be a pattern.',
    effect: 'observe',
    permission: 'reports:sales',
    monitor: true,
    params: [{ name: 'days', type: 'days', label: 'Days', default: null }],
    match: {
        phrases: ['cancelled sale', 'cancellation', 'voided sale', 'who cancels', 'repeated cancellation', 'sales being cancelled', 'void pattern'],
    },
    plan: async (ctx, params) => {
        const days = params.days ? num(params.days) : ctx.policy.cancellationWindowDays;
        const w = windowForDays(days, ctx);
        const rows = await q.loadCancellations(ctx.storeId, w.from, w.to);
        const findings = cancellationPatternFindings(rows, { ...ctx.policy, cancellationWindowDays: days });
        const cancelled = rows.reduce((s, r) => s + num(r.cancelled), 0);
        const value = round2(rows.reduce((s, r) => s + num(r.value), 0));
        return planOf('sales.cancellations', params, {
            headline: findings.length
                ? `${findings.length} cashier${findings.length === 1 ? '' : 's'} past the ${ctx.policy.cancellationCountThreshold}-cancellation threshold in ${days} days`
                : `${Math.round(cancelled)} cancellation${cancelled === 1 ? '' : 's'} in ${days} days — nobody past the threshold`,
            metrics: [
                metric('Cancellations', String(Math.round(cancelled)), cancelled),
                metric('Value cancelled', money(ctx, value), value),
                metric('Cashiers flagged', String(findings.length), findings.length),
            ],
            findings,
            tables: rows.length ? [capped({
                title: 'By cashier',
                headers: ['Cashier', 'Cancelled', 'Sales', 'Share', 'Value'],
                rows: [...rows]
                    .sort((a, b) => num(b.cancelled) - num(a.cancelled) || String(a.attendedById).localeCompare(String(b.attendedById)))
                    .map(r => [
                        r.attendedBy ?? 'Unattributed',
                        qty(r.cancelled),
                        qty(r.total),
                        num(r.total) > 0 ? pct((num(r.cancelled) / num(r.total)) * 100) : '—',
                        money(ctx, r.value),
                    ]),
            }, ctx.policy.maxRows)] : [],
            basis: [
                windowBasis(w, ctx.asOf),
                `Flagged at ${ctx.policy.cancellationCountThreshold} cancellations in the window. The share of their own sales is shown alongside, because three out of four hundred and three out of six are not the same fact.`,
            ],
        });
    },
};

const closeTill: ActionSpec = {
    id: 'sales.close_till',
    domain: 'sales',
    title: 'Close the till',
    summary: 'Hand over to the till screen for a blind count and a Z report.',
    effect: 'handoff',
    permission: 'cash:operate',
    params: [],
    match: {
        phrases: ['close the till', 'cash up', 'z report', 'end of day', 'close the drawer', 'close my session', 'cash up the till'],
    },
    plan: async (ctx, params) => {
        const w = windowForDays(1, ctx);
        const sessions = await q.loadSessions(ctx.storeId, w.from, w.to);
        const open = sessions.filter(s => s.status === 'open');
        return planOf('sales.close_till', params, {
            headline: open.length
                ? `${open.length} till${open.length === 1 ? '' : 's'} open — close it on the till screen`
                : 'No till is open',
            tables: open.length ? [{
                title: 'Open tills',
                headers: ['Opened by', 'Opened at'],
                rows: open.map(s => [s.openedBy, s.openedAt.slice(0, 16).replace('T', ' ')]),
            }] : [],
            handoff: open.length ? { route: '/pos/till', label: 'Close the till', payload: { sessionId: open[0].id } } : null,
            basis: [
                'The agent will not close a till and deliberately does not state the expected cash.',
                'The count is blind on purpose: a cashier who is told what the drawer should hold can make it match, which is the one thing a count exists to prevent.',
            ],
        });
    },
};

const reviewSale: ActionSpec = {
    id: 'sales.review_sale',
    domain: 'sales',
    title: 'Open a sale',
    summary: 'Open one sale in the sales history to look at or act on.',
    effect: 'handoff',
    permission: 'sales:read',
    params: [{ name: 'saleId', type: 'id', required: true, label: 'Sale' }],
    match: {
        phrases: ['open sale', 'show me sale', 'review sale', 'look at transaction', 'find the sale', 'open transaction'],
    },
    plan: async (ctx, params) => {
        const saleId = typeof params.saleId === 'string' ? params.saleId : '';
        return planOf('sales.review_sale', params, {
            headline: saleId ? `Open sale ${saleId}` : 'Say which sale',
            handoff: saleId ? { route: '/pos/history', label: `Open ${saleId}`, payload: { saleId } } : null,
            basis: ['Opening a sale is the start of a refund, a cancellation or a payment — all of which belong to a person, not a sentence.'],
        });
    },
};

export const SALES_ACTIONS: ActionSpec[] = [
    liveMonitor, summary, incomplete, duplicates, reconcile, discounts,
    cancellations, closeTill, reviewSale,
];

/**
 * Inventory actions.
 *
 * Ten of them, and they divide cleanly: seven look, three write. The ones that
 * write produce a plan naming every row they will touch and the before/after of
 * every column, and nothing is written until that exact plan is confirmed.
 *
 * Two deliberate re-uses, because a second definition of either would drift
 * within a month:
 *
 *  - "Low" and "how much to buy" come from services/reorder, which the
 *    purchase-order screen and the client badge already share.
 *  - A stock adjustment posts to the books through
 *    `accountingService.recordStockAdjustment`, the same call the Inventory
 *    screen makes. An adjustment that moved stock without moving the Inventory
 *    account would quietly redden /accounting/health.
 */

import db from '../../db_client';
import { generateId } from '../../utils/helpers';
import { auditService } from '../audit.service';
import { accountingService } from '../accounting.service';
import { poTotalsAtRate } from '../purchase-order-totals';
import { reorderQuantity } from '../reorder';
import { capped, metric, money, planOf, qty, windowBasis, windowForDays } from './format';
import * as q from './queries';
import {
    adjustmentNeedsManager, deadStockFindings, discontinuedCandidates, duplicateProductFindings, isCountedProduct,
    expiryFindings, lowStockFindings, num, reconciliationFindings, round2,
} from './rules';
import type { ActionSpec, AgentContext, AgentPlan, AppliedResult, PlannedChange } from './types';

/** What an order for these lines comes to, as the purchase order screen works it out. */
const totalsOf = (lines: { product: any; quantity: number }[], taxRatePct: number) =>
    poTotalsAtRate(lines.map(l => ({ quantity: l.quantity, costPrice: l.product.costPrice })), taxRatePct);

/** Shared by the three writers: find the one product a sentence named. */
const resolveProduct = async (ctx: AgentContext, params: Record<string, unknown>) => {
    const id = typeof params.productId === 'string' ? params.productId : null;
    if (id) {
        const byId = await q.loadProduct(ctx.storeId, id);
        if (byId) return { product: byId, matches: [byId] };
    }
    const term = typeof params.product === 'string' ? params.product.trim() : '';
    if (!term) return { product: null, matches: [] };
    const matches = await q.findProducts(ctx.storeId, term, 6);
    // One match is the answer. Several is a question, never a guess: adjusting
    // the stock of the wrong "Coke" is a real loss dressed up as a helpful act.
    return { product: matches.length === 1 ? matches[0] : null, matches };
};

const ambiguousProductPlan = (
    actionId: string, params: Record<string, unknown>, term: string,
    matches: { id: string; name: string; sku: string; stock: number }[],
): AgentPlan => planOf(actionId, params, {
    headline: matches.length
        ? `"${term}" matches ${matches.length} products — say which one`
        : `Nothing in the catalogue matches "${term}"`,
    tables: matches.length
        ? [{
            title: 'Did you mean',
            headers: ['Product', 'SKU', 'In stock', 'Id'],
            rows: matches.map(m => [m.name, m.sku, qty(m.stock), m.id]),
            note: 'Re-run with the id of the one you mean.',
        }]
        : [],
    basis: [`Searched name, SKU and barcode for "${term}".`],
});

/* ------------------------------- observers -------------------------------- */

const stockSnapshot: ActionSpec = {
    id: 'inventory.stock_snapshot',
    domain: 'inventory',
    title: 'Stock on hand',
    summary: 'What is in stock, what it is worth, and how much of it is low or out.',
    effect: 'observe',
    permission: 'inventory:read',
    params: [],
    match: {
        phrases: ['stock on hand', 'stock level', 'inventory value', 'stock snapshot', 'inventory summary', 'how much stock', 'what is in stock', 'stock position'],
        terms: ['inventory', 'stock'],
        exclude: ['low stock', 'dead stock', 'expiring', 'duplicate', 'adjust', 'transfer', 'reconcile'],
    },
    plan: async (ctx, params) => {
        const products = await q.loadProducts(ctx.storeId);
        const cfg = await q.loadStoreConfig(ctx.storeId);
        const { value, units } = await q.loadStockWorth(ctx.storeId);
        const active = products.filter(p => p.status === 'active');
        const low = lowStockFindings(active, cfg.lowStockThreshold, ctx.policy);
        const out = active.filter(p => isCountedProduct(p) && num(p.stock) <= 0).length;
        return planOf('inventory.stock_snapshot', params, {
            headline: `${active.length} active products, ${qty(units)} units, worth ${money(ctx, value)} at cost`,
            metrics: [
                metric('Active products', String(active.length), active.length),
                metric('Units on hand', qty(units), units),
                metric('Value at cost', money(ctx, value), value),
                metric('At or below reorder point', String(low.length), low.length),
                metric('Out of stock', String(out), out),
            ],
            basis: [
                'Value is stock × cost price for everything on sale that is counted, so dishes and rooms are left out: the Stock value on the dashboard and in Books.',
                `"Low" is the shared reorder rule: the product's own reorder point, else the store threshold of ${cfg.lowStockThreshold || 'none set'}, else 5.`,
            ],
        });
    },
};

const lowStock: ActionSpec = {
    id: 'inventory.low_stock',
    domain: 'inventory',
    title: 'Low stock',
    summary: 'Products at or below their reorder point, with how much to buy.',
    effect: 'observe',
    permission: 'inventory:read',
    monitor: true,
    params: [],
    match: {
        phrases: ['low stock', 'low on stock', 'running low', 'need to reorder', 'below reorder point', 'out of stock', 'what should i restock', 'need restocking', 'stock running out'],
        terms: ['restock', 'reorder'],
        exclude: ['create purchase order', 'draft purchase order', 'raise an order'],
    },
    plan: async (ctx, params) => {
        const cfg = await q.loadStoreConfig(ctx.storeId);
        const products = await q.loadProducts(ctx.storeId);
        const findings = lowStockFindings(products, cfg.lowStockThreshold, ctx.policy);
        const rows = findings.map(f => [
            String(f.facts.sku ?? ''),
            String(f.facts.name ?? ''),
            qty(f.facts.stock),
            qty(f.facts.threshold),
            qty(f.facts.suggestedQuantity),
        ]);
        const outOfStock = findings.filter(f => num(f.facts.stock) <= 0).length;
        return planOf('inventory.low_stock', params, {
            headline: findings.length
                ? `${findings.length} product${findings.length === 1 ? '' : 's'} at or below the reorder point, ${outOfStock} with nothing left`
                : 'Nothing is at its reorder point',
            metrics: [
                metric('Low', String(findings.length), findings.length),
                metric('Out of stock', String(outOfStock), outOfStock),
            ],
            findings,
            tables: findings.length ? [capped({
                title: 'Low stock',
                headers: ['SKU', 'Product', 'In stock', 'Reorder at', 'Suggested order'],
                rows,
                note: 'Suggested order tops up to twice the reorder point, rounded to whole cartons.',
            }, ctx.policy.maxRows)] : [],
            basis: [`Store low-stock threshold: ${cfg.lowStockThreshold || 'none set, using 5'}.`],
        });
    },
};

const expiring: ActionSpec = {
    id: 'inventory.expiring',
    domain: 'inventory',
    title: 'Expiring stock',
    summary: 'Stock past its expiry date or close to it, and what it is worth.',
    effect: 'observe',
    permission: 'inventory:read',
    monitor: true,
    params: [{ name: 'days', type: 'days', label: 'Days ahead', default: null }],
    match: {
        phrases: ['expiring stock', 'about to expire', 'expiry date', 'expired stock', 'shelf life', 'use by date', 'best before', 'what is expiring'],
        terms: ['expiry', 'expiring', 'expired'],
    },
    plan: async (ctx, params) => {
        const days = params.days ? num(params.days) : ctx.policy.expiryWarningDays;
        const policy = { ...ctx.policy, expiryWarningDays: days };
        const products = await q.loadProducts(ctx.storeId);
        const findings = expiryFindings(products, policy, ctx.asOf);
        const withDates = products.filter(p => p.status === 'active' && p.expiryDate).length;
        const atRisk = round2(findings.reduce((s, f) => s + num(f.facts.valueAtRisk), 0));
        return planOf('inventory.expiring', params, {
            headline: findings.length
                ? `${findings.length} product${findings.length === 1 ? '' : 's'} expiring within ${days} days, ${money(ctx, atRisk)} at risk`
                : withDates === 0
                    ? 'No product has an expiry date recorded yet'
                    : `Nothing expires in the next ${days} days`,
            metrics: [
                metric('Expiring or expired', String(findings.length), findings.length),
                metric('Value at risk', money(ctx, atRisk), atRisk),
                metric('Products with a date', String(withDates), withDates),
            ],
            findings,
            tables: findings.length ? [capped({
                title: 'Expiring stock',
                headers: ['SKU', 'Product', 'Expires', 'Days left', 'In stock', 'Value at cost'],
                rows: findings.map(f => [
                    String(f.facts.sku ?? ''),
                    String(f.facts.name ?? ''),
                    String(f.facts.expiryDate ?? ''),
                    String(f.facts.daysLeft ?? ''),
                    qty(f.facts.stock),
                    money(ctx, f.facts.valueAtRisk),
                ]),
            }, ctx.policy.maxRows)] : [],
            basis: [
                `Warning window: ${days} days (store policy: ${ctx.policy.expiryWarningDays}).`,
                withDates === 0 ? 'No expiry dates are recorded, so this rule has nothing to judge.' : 'Only products with stock on hand are reported.',
            ],
        });
    },
};

const deadStock: ActionSpec = {
    id: 'inventory.dead_stock',
    domain: 'inventory',
    title: 'Dead stock',
    summary: 'Stock that has not sold for long enough that the money is stuck in it.',
    effect: 'observe',
    permission: 'inventory:read',
    monitor: true,
    params: [{ name: 'days', type: 'days', label: 'Days without a sale', default: null }],
    match: {
        phrases: ['dead stock', 'not selling', 'slow moving', 'stock not moving', 'what is not selling', 'gathering dust', 'stuck stock'],
        terms: ['deadstock'],
    },
    plan: async (ctx, params) => {
        const days = params.days ? num(params.days) : ctx.policy.deadStockDays;
        const products = await q.loadProducts(ctx.storeId);
        const findings = deadStockFindings(products, { ...ctx.policy, deadStockDays: days }, ctx.asOf);
        const tied = round2(findings.reduce((s, f) => s + num(f.facts.tiedUpValue), 0));
        return planOf('inventory.dead_stock', params, {
            headline: findings.length
                ? `${findings.length} product${findings.length === 1 ? '' : 's'} with no sale in ${days} days, ${money(ctx, tied)} tied up`
                : `Everything in stock has sold within ${days} days`,
            metrics: [
                metric('Dead lines', String(findings.length), findings.length),
                metric('Money tied up', money(ctx, tied), tied),
            ],
            findings,
            tables: findings.length ? [capped({
                title: 'Dead stock',
                headers: ['SKU', 'Product', 'Last sold', 'Days idle', 'In stock', 'Tied up at cost'],
                rows: findings.map(f => [
                    String(f.facts.sku ?? ''),
                    String(f.facts.name ?? ''),
                    String(f.facts.lastSoldAt ?? 'never'),
                    String(f.facts.daysIdle ?? ''),
                    qty(f.facts.stock),
                    money(ctx, f.facts.tiedUpValue),
                ]),
            }, ctx.policy.maxRows)] : [],
            basis: [
                `Threshold: ${days} days without a sale (store policy: ${ctx.policy.deadStockDays}).`,
                'A product that never sold counts from the day it was added, so new stock is not reported as dead.',
                'Cancelled sales do not count as a sale.',
            ],
        });
    },
};

const duplicates: ActionSpec = {
    id: 'inventory.duplicates',
    domain: 'inventory',
    title: 'Duplicate products',
    summary: 'The same product entered twice, by barcode, SKU or name.',
    effect: 'observe',
    permission: 'inventory:read',
    monitor: true,
    params: [],
    match: {
        phrases: ['duplicate product', 'duplicate item', 'same product twice', 'duplicate barcode', 'duplicate sku', 'entered twice', 'double entry'],
        terms: ['duplicate'],
        exclude: ['duplicate sale', 'duplicate transaction', 'double charge'],
    },
    plan: async (ctx, params) => {
        const products = await q.loadProducts(ctx.storeId);
        const findings = duplicateProductFindings(products);
        return planOf('inventory.duplicates', params, {
            headline: findings.length
                ? `${findings.length} duplicate group${findings.length === 1 ? '' : 's'} in the catalogue`
                : 'No duplicate products',
            metrics: [metric('Duplicate groups', String(findings.length), findings.length)],
            findings,
            tables: findings.length ? [capped({
                title: 'Duplicates',
                headers: ['Matched on', 'Value', 'Products', 'Combined stock'],
                rows: findings.map(f => [
                    String(f.facts.ground ?? ''),
                    String(f.facts.value ?? ''),
                    f.title.replace(/^.*: /, ''),
                    qty(f.facts.combinedStock),
                ]),
            }, ctx.policy.maxRows)] : [],
            basis: [
                'Three grounds: the same barcode, the same SKU, or the same name once case, spacing and punctuation are stripped.',
                'Archived products are not compared. A pair caught on two grounds is reported once, on the stronger.',
            ],
        });
    },
};

const reconcile: ActionSpec = {
    id: 'inventory.reconcile',
    domain: 'inventory',
    title: 'Stock reconciliation',
    summary: 'The last stock take: what was counted against what the system held.',
    effect: 'observe',
    permission: 'inventory:read',
    params: [],
    match: {
        phrases: ['reconcile stock', 'stock reconciliation', 'stocktake variance', 'counted against', 'stock count difference', 'stocktake result', 'shrinkage'],
        requireAll: [],
        terms: ['stocktake', 'reconcile'],
    },
    plan: async (ctx, params) => {
        const counts = await q.loadLatestCounts(ctx.storeId);
        const findings = reconciliationFindings(counts);
        const gapValue = round2(findings.reduce((s, f) => s + num(f.facts.valueOfGap), 0));
        const shortLines = findings.filter(f => num(f.facts.difference) < 0).length;
        return planOf('inventory.reconcile', params, {
            headline: counts.length === 0
                ? 'No stock take has been counted yet'
                : findings.length === 0
                    ? `The last stock take matched on all ${counts.length} lines`
                    : `${findings.length} of ${counts.length} counted lines disagree, ${money(ctx, gapValue)} of stock`,
            metrics: [
                metric('Lines counted', String(counts.length), counts.length),
                metric('Lines disagreeing', String(findings.length), findings.length),
                metric('Short lines', String(shortLines), shortLines),
                metric('Value of the gap', money(ctx, gapValue), gapValue),
            ],
            findings,
            tables: findings.length ? [capped({
                title: 'Counted against recorded',
                headers: ['SKU', 'Product', 'Recorded', 'Counted', 'Difference', 'Value'],
                rows: findings.map(f => [
                    String(f.facts.sku ?? ''),
                    String(f.facts.name ?? ''),
                    qty(f.facts.recorded),
                    qty(f.facts.counted),
                    qty(f.facts.difference),
                    money(ctx, f.facts.valueOfGap),
                ]),
            }, ctx.policy.maxRows)] : [],
            basis: [
                'The most recent stock take, counted lines only.',
                'Any difference at all is reported: stock is countable, so a gap is a fact rather than a tolerance.',
            ],
        });
    },
};

const discontinued: ActionSpec = {
    id: 'inventory.flag_discontinued',
    domain: 'inventory',
    title: 'Archive discontinued products',
    summary: 'Archive products with nothing in stock that have not sold in a long time.',
    effect: 'change',
    permission: 'inventory:manage',
    params: [
        { name: 'product', type: 'text', label: 'Product', default: null },
        { name: 'days', type: 'days', label: 'Days without a sale', default: null },
    ],
    match: {
        phrases: ['discontinue', 'archive product', 'mark unavailable', 'stop selling', 'delist', 'flag discontinued', 'remove from catalogue'],
        terms: ['discontinued'],
    },
    plan: async (ctx, params) => {
        const days = params.days ? num(params.days) : ctx.policy.deadStockDays;
        const policy = { ...ctx.policy, deadStockDays: days };

        if (typeof params.product === 'string' && params.product.trim()) {
            const { product, matches } = await resolveProduct(ctx, params);
            if (!product) return ambiguousProductPlan('inventory.flag_discontinued', params, String(params.product), matches);
            return planOf('inventory.flag_discontinued', params, {
                headline: `Archive ${product.name}`,
                changes: [{
                    entity: 'products', operation: 'archive', id: product.id, subject: product.name,
                    fields: { status: ['active', 'archived'] },
                }],
                basis: ['Archiving hides a product from the till and the catalogue. Its history and its stock figure are kept, and it can be restored.'],
            });
        }

        const products = await q.loadProducts(ctx.storeId);
        const findings = discontinuedCandidates(products, policy, ctx.asOf);
        const byId = new Map(products.map(p => [p.id, p]));
        const changes: PlannedChange[] = findings.map(f => ({
            entity: 'products', operation: 'archive' as const,
            id: String(f.facts.productId), subject: byId.get(String(f.facts.productId))?.name ?? String(f.facts.productId),
            fields: { status: ['active', 'archived'] as [string, string] },
        }));
        return planOf('inventory.flag_discontinued', params, {
            headline: changes.length
                ? `Archive ${changes.length} product${changes.length === 1 ? '' : 's'} with no stock and no sale in ${days} days`
                : 'Nothing qualifies as discontinued',
            findings,
            changes,
            tables: findings.length ? [capped({
                title: 'To be archived',
                headers: ['SKU', 'Product', 'Last sold', 'Days idle'],
                rows: findings.map(f => [String(f.facts.sku ?? ''), String(f.facts.name ?? ''), String(f.facts.lastSoldAt ?? 'never'), String(f.facts.daysIdle ?? '')]),
            }, ctx.policy.maxRows)] : [],
            basis: [
                `Nothing in stock, and no sale for ${days} days or more (store policy: ${ctx.policy.deadStockDays}).`,
                'Archiving keeps the history and the stock figure, and can be undone.',
            ],
        });
    },
    apply: async (ctx, plan) => {
        const ids: string[] = [];
        for (const change of plan.changes) {
            if (change.entity !== 'products' || !change.id) continue;
            const { rowCount } = await db.query(
                `UPDATE products SET status = 'archived' WHERE id = $1 AND store_id = $2 AND status = 'active'`,
                [change.id, ctx.storeId],
            );
            if (rowCount) ids.push(change.id);
        }
        await auditService.log(
            { id: ctx.user.id, name: ctx.user.name, currentStoreId: ctx.storeId } as any,
            'Products Archived (agent)',
            `${ids.length} product(s) archived by the deterministic agent: ${ids.join(', ')}`,
        );
        return { applied: ids.length, ids, headline: `${ids.length} product${ids.length === 1 ? '' : 's'} archived` };
    },
};

/* -------------------------------- writers --------------------------------- */

const adjustStock: ActionSpec = {
    id: 'inventory.adjust_stock',
    domain: 'inventory',
    title: 'Adjust stock',
    summary: 'Correct a stock figure by a quantity, and post the difference to the books.',
    effect: 'change',
    permission: 'inventory:manage',
    params: [
        { name: 'product', type: 'text', required: true, label: 'Product' },
        { name: 'quantity', type: 'quantity', required: true, label: 'Change in units (negative to write off)' },
    ],
    match: {
        phrases: ['adjust stock', 'correct the stock', 'stock adjustment', 'write off stock', 'set stock to', 'fix the stock', 'adjust the count'],
        terms: ['writeoff'],
    },
    plan: async (ctx, params) => {
        const { product, matches } = await resolveProduct(ctx, params);
        if (!product) return ambiguousProductPlan('inventory.adjust_stock', params, String(params.product ?? ''), matches);

        const delta = round2(num(params.quantity));
        const from = round2(num(product.stock));
        const to = round2(Math.max(0, from + delta));
        const value = round2(Math.abs(delta) * num(product.costPrice));
        const needsManager = adjustmentNeedsManager(delta, product.costPrice, ctx.policy);

        return planOf('inventory.adjust_stock', params, {
            headline: `${product.name}: ${qty(from)} → ${qty(to)} (${delta >= 0 ? '+' : ''}${qty(delta)})`,
            metrics: [
                metric('Value of the change', money(ctx, value), value),
                metric('Needs a manager', needsManager ? 'yes' : 'no'),
            ],
            changes: [{
                entity: 'products', operation: 'update', id: product.id, subject: product.name,
                fields: { stock: [from, to] },
            }],
            requiresOverride: needsManager ? { action: 'pay_out', amount: value } : null,
            basis: [
                `Stock cannot go below zero, so a write-off larger than the figure on hand stops at zero.`,
                `An adjustment worth ${money(ctx, ctx.policy.stockAdjustmentValueLimit)} or more needs a manager's PIN; this one is worth ${money(ctx, value)}.`,
                'The difference is posted to the books through the same call the Inventory screen uses.',
            ],
        });
    },
    apply: async (ctx, plan) => {
        const change = plan.changes[0];
        if (!change?.id) return { applied: 0, ids: [], headline: 'Nothing to adjust' };
        const to = num(change.fields.stock?.[1]);
        const from = num(change.fields.stock?.[0]);

        // The stock figure is checked against the plan inside the UPDATE, so a
        // sale that moved it between planning and confirming makes this a
        // no-op rather than silently overwriting the newer figure.
        const { rows } = await db.query(
            `UPDATE products SET stock = $1
              WHERE id = $2 AND store_id = $3 AND stock = $4
              RETURNING *`,
            [to, change.id, ctx.storeId, from],
        );
        if (!rows.length) {
            return {
                applied: 0, ids: [],
                headline: 'The stock figure changed since this was planned — nothing was adjusted. Ask again for a fresh plan.',
            };
        }
        await auditService.log(
            { id: ctx.user.id, name: ctx.user.name, currentStoreId: ctx.storeId } as any,
            'Stock Adjusted (agent)',
            `Product: "${change.subject}" | From: ${from} To: ${to} | Reason: deterministic agent${ctx.overrideId ? ` | Approval: ${ctx.overrideId}` : ''}`,
        );
        await accountingService.recordStockAdjustment(rows[0], from, 'Agent adjustment', undefined, ctx.storeId);
        return {
            applied: 1, ids: [change.id],
            headline: `${change.subject}: stock is now ${qty(to)}`,
        };
    },
};

const reorderDraft: ActionSpec = {
    id: 'inventory.reorder_draft',
    domain: 'inventory',
    title: 'Draft purchase orders',
    summary: 'Raise draft purchase orders for everything at its reorder point, grouped by supplier.',
    effect: 'change',
    permission: 'purchasing:manage',
    params: [{ name: 'product', type: 'text', label: 'Product', default: null }],
    match: {
        phrases: ['create purchase order', 'draft purchase order', 'raise purchase order', 'make purchase order', 'new purchase order', 'generate purchase order', 'order stock', 'buy stock', 'generate reorder', 'reorder for me', 'place an order'],
    },
    plan: async (ctx, params) => {
        const cfg = await q.loadStoreConfig(ctx.storeId);
        const products = await q.loadProducts(ctx.storeId);

        let candidates = products;
        if (typeof params.product === 'string' && params.product.trim()) {
            const { product, matches } = await resolveProduct(ctx, params);
            if (!product) return ambiguousProductPlan('inventory.reorder_draft', params, String(params.product), matches);
            candidates = [product as any];
        } else if (typeof params.productId === 'string') {
            const one = await q.loadProduct(ctx.storeId, params.productId);
            candidates = one ? [one] : [];
        }

        const low = lowStockFindings(candidates, cfg.lowStockThreshold, ctx.policy);
        const byId = new Map(candidates.map(p => [p.id, p]));

        // Grouped by supplier, because a purchase order goes to one supplier.
        // Products with no supplier are grouped together into an unassigned
        // order rather than dropped — a shop raises the order first and decides
        // who it is buying from after.
        const groups = new Map<string, { supplierId: string | null; supplierName: string; lines: { product: any; quantity: number }[] }>();
        for (const f of low) {
            const p = byId.get(String(f.facts.productId));
            if (!p) continue;
            const key = p.supplierId ?? '';
            const group = groups.get(key) ?? {
                supplierId: p.supplierId ?? null,
                supplierName: p.supplierName ?? 'Unassigned supplier',
                lines: [],
            };
            group.lines.push({
                product: p,
                quantity: reorderQuantity(
                    { stock: p.stock, reorderPoint: p.reorderPoint, safetyStock: p.safetyStock, unitsPerCarton: p.unitsPerCarton, unitOfMeasure: p.unitOfMeasure },
                    cfg.lowStockThreshold,
                ),
            });
            groups.set(key, group);
        }

        const ordered = [...groups.values()].sort((a, b) => (a.supplierId ?? '').localeCompare(b.supplierId ?? ''));
        const changes: PlannedChange[] = ordered.map(g => {
            const { subtotal, tax, total: orderTotal } = totalsOf(g.lines, cfg.taxRatePct);
            return {
                entity: 'purchase_orders', operation: 'create' as const,
                subject: `${g.supplierName} — ${g.lines.length} line${g.lines.length === 1 ? '' : 's'}`,
                fields: {
                    status: [null, 'draft'],
                    supplier: [null, g.supplierName],
                    lines: [null, g.lines.length],
                    subtotal: [null, subtotal],
                    tax: [null, tax],
                    total: [null, orderTotal],
                },
            };
        });

        const total = round2(ordered.reduce((s, g) => s + totalsOf(g.lines, cfg.taxRatePct).subtotal, 0));
        return planOf('inventory.reorder_draft', params, {
            headline: changes.length
                ? `${changes.length} draft order${changes.length === 1 ? '' : 's'} for ${low.length} product${low.length === 1 ? '' : 's'}, ${money(ctx, total)} at cost`
                : 'Nothing is at its reorder point, so there is nothing to order',
            metrics: [
                metric('Draft orders', String(changes.length), changes.length),
                metric('Lines', String(low.length), low.length),
                metric('Value at cost', money(ctx, total), total),
            ],
            changes,
            tables: ordered.length ? [capped({
                title: 'What will be ordered',
                // The product's name leads: a shopkeeper checking an order
                // reads "Cooking Oil 2L", not "AD-2". The SKU stays beside it
                // for whoever is typing it into a supplier's form.
                headers: ['Supplier', 'Product', 'SKU', 'In stock', 'Order', 'Cost'],
                rows: ordered.flatMap(g => g.lines.map(l => [
                    g.supplierName, l.product.name, l.product.sku, qty(l.product.stock), qty(l.quantity),
                    money(ctx, round2(l.quantity * num(l.product.costPrice))),
                ])),
            }, ctx.policy.maxRows)] : [],
            basis: [
                'Quantities come from the shared reorder rule: top up to twice the reorder point, rounded to whole cartons.',
                'Orders are created as DRAFTS. Nothing is sent to a supplier, and no bill is raised until the goods are received.',
            ],
        });
    },
    apply: async (ctx, plan) => {
        const cfg = await q.loadStoreConfig(ctx.storeId);
        const products = await q.loadProducts(ctx.storeId);

        // The plan's own grouping is rebuilt from its rows rather than
        // recomputed from live data, so the orders written are the orders that
        // were shown even if a sale has moved a stock figure since.
        const low = lowStockFindings(
            typeof plan.params.productId === 'string'
                ? products.filter(p => p.id === plan.params.productId)
                : products,
            cfg.lowStockThreshold, ctx.policy,
        );
        const byId = new Map(products.map(p => [p.id, p]));
        const groups = new Map<string, { supplierId: string | null; supplierName: string; lines: { product: any; quantity: number }[] }>();
        for (const f of low) {
            const p = byId.get(String(f.facts.productId));
            if (!p) continue;
            const key = p.supplierId ?? '';
            const group = groups.get(key) ?? { supplierId: p.supplierId ?? null, supplierName: p.supplierName ?? 'Unassigned supplier', lines: [] };
            group.lines.push({ product: p, quantity: num(f.facts.suggestedQuantity) });
            groups.set(key, group);
        }

        const client = await (db as any)._pool.connect();
        const ids: string[] = [];
        try {
            await client.query('BEGIN');
            for (const g of [...groups.values()].sort((a, b) => (a.supplierId ?? '').localeCompare(b.supplierId ?? ''))) {
                const id = generateId('po');
                const poNumber = `PO-${Date.now().toString().slice(-6)}-${ids.length + 1}`;
                const { subtotal, tax, total } = totalsOf(g.lines, cfg.taxRatePct);
                await client.query(
                    `INSERT INTO purchase_orders
                        (id, po_number, supplier_id, supplier_name, status, created_at, subtotal, shipping_cost, tax, total, store_id, notes)
                     VALUES ($1, $2, $3, $4, 'draft', $5, $6, 0, $9, $10, $7, $8)`,
                    [id, poNumber, g.supplierId, g.supplierName, ctx.asOf.toISOString(), subtotal, ctx.storeId,
                        `Drafted by the SalePilot agent from the reorder rule.`, tax, total],
                );
                for (const l of g.lines) {
                    await client.query(
                        `INSERT INTO purchase_order_items (po_id, product_id, product_name, sku, quantity, cost_price, received_quantity, store_id)
                         VALUES ($1, $2, $3, $4, $5, $6, 0, $7)`,
                        [id, l.product.id, l.product.name, l.product.sku, l.quantity, num(l.product.costPrice), ctx.storeId],
                    );
                }
                ids.push(id);
            }
            await client.query('COMMIT');
        } catch (e) {
            await client.query('ROLLBACK');
            throw e;
        } finally {
            client.release();
        }

        await auditService.log(
            { id: ctx.user.id, name: ctx.user.name, currentStoreId: ctx.storeId } as any,
            'Purchase Orders Drafted (agent)',
            `${ids.length} draft order(s): ${ids.join(', ')}`,
        );
        return {
            applied: ids.length, ids,
            headline: `${ids.length} draft purchase order${ids.length === 1 ? '' : 's'} created`,
        };
    },
};

const transferStock: ActionSpec = {
    id: 'inventory.transfer_stock',
    domain: 'inventory',
    title: 'Transfer stock to another branch',
    summary: 'Move stock from this shop to another shop you own, in one transaction.',
    effect: 'change',
    permission: 'inventory:manage',
    params: [
        { name: 'product', type: 'text', required: true, label: 'Product' },
        { name: 'quantity', type: 'quantity', required: true, label: 'Units to move' },
        { name: 'toStoreId', type: 'id', required: true, label: 'Destination shop' },
    ],
    match: {
        phrases: ['transfer stock', 'move stock', 'send stock to', 'stock transfer', 'transfer to branch', 'move to the other shop', 'between branch'],
    },
    plan: async (ctx, params) => {
        const siblings = await q.loadSiblingStores(ctx.storeId, ctx.user.id);
        const target = siblings.find(s => s.id === params.toStoreId) ?? null;
        if (!target) {
            return planOf('inventory.transfer_stock', params, {
                headline: siblings.length
                    ? 'Say which shop the stock is going to'
                    : 'You have no other shop to move stock to',
                tables: siblings.length ? [{
                    title: 'Your other shops',
                    headers: ['Shop', 'Id'],
                    rows: siblings.map(s => [s.name, s.id]),
                    note: 'Re-run with the destination id.',
                }] : [],
                basis: ['A transfer is only offered between shops under the same owner, and only to the owner themselves.'],
            });
        }

        const { product, matches } = await resolveProduct(ctx, params);
        if (!product) return ambiguousProductPlan('inventory.transfer_stock', params, String(params.product ?? ''), matches);

        const moving = round2(Math.abs(num(params.quantity)));
        const here = round2(num(product.stock));
        if (moving <= 0 || moving > here) {
            return planOf('inventory.transfer_stock', params, {
                headline: moving <= 0
                    ? 'Say how many units to move'
                    : `${product.name} has only ${qty(here)} in stock, so ${qty(moving)} cannot be moved`,
                basis: ['Stock is never moved out of a shop it does not have — the sending shop would go negative.'],
            });
        }

        const theirs = await q.findSiblingProduct(target.id, product.sku, product.name);
        const changes: PlannedChange[] = [{
            entity: 'products', operation: 'update', id: product.id, subject: `${product.name} (here)`,
            fields: { stock: [here, round2(here - moving)] },
        }];
        if (theirs) {
            changes.push({
                entity: 'products', operation: 'update', id: theirs.id, subject: `${theirs.name} (${target.name})`,
                fields: { stock: [theirs.stock, round2(theirs.stock + moving)] },
            });
        } else {
            changes.push({
                entity: 'products', operation: 'create', subject: `${product.name} (${target.name})`,
                fields: { name: [null, product.name], sku: [null, product.sku], stock: [null, moving], cost_price: [null, num(product.costPrice)] },
            });
        }

        return planOf('inventory.transfer_stock', params, {
            headline: `Move ${qty(moving)} × ${product.name} to ${target.name}`,
            metrics: [
                metric('Leaving here', qty(moving), moving),
                metric('Value at cost', money(ctx, round2(moving * num(product.costPrice))), round2(moving * num(product.costPrice))),
            ],
            changes,
            basis: [
                theirs
                    ? `${target.name} already stocks this as ${theirs.sku}, so its figure goes up.`
                    : `${target.name} does not stock this yet, so the product is created there with the same SKU and cost.`,
                'Both writes happen in one transaction: stock never exists in both shops at once, or in neither.',
            ],
        });
    },
    apply: async (ctx, plan) => {
        const out = plan.changes.find(c => c.subject.endsWith('(here)'));
        const into = plan.changes.find(c => c !== out);
        if (!out?.id || !into) return { applied: 0, ids: [], headline: 'Nothing to transfer' };

        const targetStoreId = String(plan.params.toStoreId);
        const from = num(out.fields.stock?.[0]);
        const to = num(out.fields.stock?.[1]);
        const moving = round2(from - to);

        const client = await (db as any)._pool.connect();
        const ids: string[] = [];
        try {
            await client.query('BEGIN');
            const sent = await client.query(
                `UPDATE products SET stock = stock - $1
                  WHERE id = $2 AND store_id = $3 AND stock >= $1
                  RETURNING id, name, sku, cost_price, price, unit_of_measure, category_id`,
                [moving, out.id, ctx.storeId],
            );
            if (!sent.rowCount) throw new Error('stock moved since the plan was made');
            ids.push(out.id);

            if (into.operation === 'update' && into.id) {
                await client.query(
                    `UPDATE products SET stock = stock + $1 WHERE id = $2 AND store_id = $3`,
                    [moving, into.id, targetStoreId],
                );
                ids.push(into.id);
            } else {
                const row = sent.rows[0];
                const newId = generateId('prod');
                await client.query(
                    `INSERT INTO products (id, name, sku, price, cost_price, stock, unit_of_measure, status, store_id, created_at)
                     VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, 'unit'), 'active', $8, $9)`,
                    [newId, row.name, row.sku, num(row.price), num(row.cost_price), moving, row.unit_of_measure, targetStoreId, ctx.asOf.toISOString()],
                );
                ids.push(newId);
            }
            await client.query('COMMIT');
        } catch (e: any) {
            await client.query('ROLLBACK');
            if (String(e.message).includes('stock moved')) {
                return { applied: 0, ids: [], headline: 'The stock figure changed since this was planned — nothing moved. Ask again for a fresh plan.' };
            }
            throw e;
        } finally {
            client.release();
        }

        await auditService.log(
            { id: ctx.user.id, name: ctx.user.name, currentStoreId: ctx.storeId } as any,
            'Stock Transferred (agent)',
            `${moving} × "${out.subject}" moved to store ${targetStoreId}`,
        );
        return { applied: ids.length, ids, headline: `${qty(moving)} moved to the destination shop` };
    },
};

/** Stock monitoring as a running figure rather than a list. */
const stockMonitor: ActionSpec = {
    id: 'inventory.monitor',
    domain: 'inventory',
    title: 'Inventory watch',
    summary: 'Every inventory rule at once: low, expiring, dead, duplicated.',
    effect: 'observe',
    permission: 'inventory:read',
    params: [],
    match: {
        phrases: ['monitor inventory', 'watch my stock', 'inventory watch', 'check my inventory', 'anything wrong with stock', 'inventory health'],
    },
    plan: async (ctx, params) => {
        const cfg = await q.loadStoreConfig(ctx.storeId);
        const products = await q.loadProducts(ctx.storeId);
        const findings = [
            ...lowStockFindings(products, cfg.lowStockThreshold, ctx.policy),
            ...expiryFindings(products, ctx.policy, ctx.asOf),
            ...deadStockFindings(products, ctx.policy, ctx.asOf),
            ...duplicateProductFindings(products),
        ];
        const w = windowForDays(1, ctx);
        const byRule = new Map<string, number>();
        for (const f of findings) byRule.set(f.rule, (byRule.get(f.rule) ?? 0) + 1);
        return planOf('inventory.monitor', params, {
            headline: findings.length
                ? `${findings.length} inventory finding${findings.length === 1 ? '' : 's'} across ${byRule.size} rule${byRule.size === 1 ? '' : 's'}`
                : 'Nothing to report on the stock',
            metrics: [...byRule.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([rule, count]) => metric(rule.replace(/_/g, ' '), String(count), count)),
            findings,
            basis: [
                windowBasis(w, ctx.asOf),
                `Rules: low stock, expiry (${ctx.policy.expiryWarningDays} days), dead stock (${ctx.policy.deadStockDays} days), duplicates.`,
            ],
        });
    },
};

export const INVENTORY_ACTIONS: ActionSpec[] = [
    stockSnapshot, lowStock, expiring, deadStock, duplicates, reconcile,
    stockMonitor, discontinued, adjustStock, reorderDraft, transferStock,
];

export type { AppliedResult };

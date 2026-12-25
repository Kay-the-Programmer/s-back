import db from '../db_client';
import { sqlTradingDay } from '../utils/businessTime';
import { getDayStartHour } from '../utils/dayStart';
import { accountingService, accountForCategory, booksLockedUntil } from './accounting.service';
import { sqlEntryTime } from './profit.service';
import { kindOf, rulesFor } from './itemKind';

/**
 * Putting right the cost on sales that were rung up with a WRONG cost price.
 *
 * Every sale line keeps the cost of the day it was sold (sale_items.cost_at_sale),
 * so a supplier's price rise never rewrites last month's profit. That is right
 * for a price that changed, and wrong for one that was mistyped: a crate's K200
 * entered as the cost of one bottle leaves every one of those sales at a loss
 * for good, whatever the owner corrects afterwards.
 *
 * Only the owner knows which of the two it was, so this runs when they say so,
 * for the costs they name. What customers paid is never touched.
 */

type Client = { query: (sql: string, params?: any[]) => Promise<any> };

const r2 = (n: number) => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;

export class PastCostError extends Error {
    constructor(public status: number, message: string) { super(message); }
}

export interface PastCostGroup {
    /** The cost recorded on these sales. */
    cost: number;
    units: number;
    sales: number;
    /** What the units sold for, after discounts. */
    revenue: number;
    from: string;
    to: string;
}

/** A product's live sale lines in open periods. `$3` is the books-lock date or null. */
const OPEN_LINES = `
      FROM sale_items si
      JOIN sales s ON s.transaction_id = si.sale_id AND s.store_id = si.store_id
     WHERE si.store_id = $1 AND si.product_id = $2
       AND s.fulfillment_status IS DISTINCT FROM 'cancelled'
       AND ($3::date IS NULL OR (s.timestamp AT TIME ZONE 'UTC')::date > $3::date)`;

export const loadPastCosts = async (productId: string, storeId: string) => {
    const p = (await db.query('SELECT * FROM products WHERE id = $1 AND store_id = $2', [productId, storeId])).rows[0];
    if (!p) throw new PastCostError(404, 'Product not found');
    const currentCost = Number(p.cost_price) || 0;
    const base = {
        productId: p.id as string, name: p.name as string, price: Number(p.price) || 0, currentCost,
        groups: [] as PastCostGroup[],
        /** Sales in a closed period: left as filed. */
        closedSales: 0,
    };
    // A dish's cost is an estimate and a room has none: neither is on the books.
    if (!rulesFor(kindOf(p)).postsCostOfSale || currentCost <= 0) return base;

    const lock = await booksLockedUntil(storeId);
    const rows = (await db.query(
        `SELECT COALESCE(si.cost_at_sale, 0) AS cost, SUM(si.quantity) AS units, COUNT(DISTINCT si.sale_id)::int AS sales,
                SUM(si.price_at_sale * si.quantity * COALESCE(1 - COALESCE(s.discount, 0) / NULLIF(s.subtotal, 0), 1)) AS revenue,
                MIN(s.timestamp) AS first, MAX(s.timestamp) AS last
         ${OPEN_LINES} AND COALESCE(si.cost_at_sale, 0) <> $4::numeric
         GROUP BY 1 ORDER BY SUM(si.quantity) DESC`,
        [storeId, productId, lock, currentCost],
    )).rows;
    base.groups = rows.map((r: any) => ({
        cost: Number(r.cost), units: Number(r.units), sales: r.sales, revenue: r2(r.revenue),
        from: new Date(r.first).toISOString(), to: new Date(r.last).toISOString(),
    }));
    if (lock) {
        base.closedSales = (await db.query(
            `SELECT COUNT(DISTINCT si.sale_id)::int AS c
               FROM sale_items si JOIN sales s ON s.transaction_id = si.sale_id AND s.store_id = si.store_id
              WHERE si.store_id = $1 AND si.product_id = $2 AND s.fulfillment_status IS DISTINCT FROM 'cancelled'
                AND (s.timestamp AT TIME ZONE 'UTC')::date <= $3::date AND COALESCE(si.cost_at_sale, 0) <> $4::numeric`,
            [storeId, productId, lock, currentCost],
        )).rows[0].c;
    }
    return base;
};

/**
 * Where the mistaken value came from, so it can be taken back out of the same
 * place. Stock the owner brought in was booked as their capital; stock taken in
 * by hand as "received" is still waiting for a bill (GR/IR). A purchase order
 * received at the wrong cost made a real supplier bill, which this must not
 * rewrite, so the difference stays visible as a revaluation.
 */
const originOf = async (client: Client, productId: string, storeId: string, costs: number[]) => {
    const po = await client.query(
        `SELECT 1 FROM purchase_order_items
          WHERE store_id = $1 AND product_id = $2 AND COALESCE(received_quantity, 0) > 0
            AND EXISTS (SELECT 1 FROM unnest($3::numeric[]) c WHERE ABS(cost_price - c) <= 0.01 * c) LIMIT 1`,
        [storeId, productId, costs.filter(c => c > 0)],
    );
    if (po.rowCount) return 'stock_revaluation' as const;
    const j = (await client.query(
        `SELECT COALESCE(SUM(l.amount) FILTER (WHERE je.description LIKE '%Reason: Receiving Stock.'), 0) AS received,
                COALESCE(SUM(l.amount) FILTER (WHERE je.description LIKE '%Reason: Initial Stock.'), 0) AS opening
           FROM journal_entries je
           JOIN journal_entry_lines l ON l.journal_entry_id = je.id AND l.store_id = je.store_id AND l.type = 'debit'
          WHERE je.store_id = $1 AND je.source_id = $2`,
        [storeId, productId],
    )).rows[0];
    return Number(j.received) > Number(j.opening) ? 'gr_ir' as const : 'owner_equity' as const;
};

/**
 * Move past sales recorded at `costs` to the product's present cost, in the
 * sales and in the books together. Each correction is dated on the day it
 * corrects, because every profit report reads the ledger by date.
 *
 * Runs inside the caller's transaction. Safe to repeat: corrected lines no
 * longer match, and a revaluation is moved at most once.
 */
export const fixPastCosts = async (
    client: Client, productId: string, storeId: string, rawCosts: number[], expectedCost: number,
) => {
    const p = (await client.query('SELECT * FROM products WHERE id = $1 AND store_id = $2 FOR UPDATE', [productId, storeId])).rows[0];
    if (!p) throw new PastCostError(404, 'Product not found');
    if (!rulesFor(kindOf(p)).postsCostOfSale) throw new PastCostError(400, 'Only items you count in stock carry a cost on their sales.');
    const cost = Number(p.cost_price) || 0;
    if (cost <= 0) throw new PastCostError(400, 'Set the cost price first.');
    if (Math.abs(cost - expectedCost) > 0.005) throw new PastCostError(400, 'The cost price has changed since you opened this. Close it and try again.');
    const costs = rawCosts.filter(c => Math.abs(c - cost) > 0.004);
    if (!costs.length) throw new PastCostError(400, 'Choose which cost was wrong.');

    const lock = await booksLockedUntil(storeId, client as any);
    const h = await getDayStartHour(storeId);
    const day = (col: string) => `${sqlTradingDay(sqlEntryTime(col, h), h)}::text`;

    const lines = (await client.query(
        `SELECT si.id, si.sale_id, si.quantity, COALESCE(si.cost_at_sale, 0) AS cost, s.timestamp, ${day('s.timestamp')} AS day
         ${OPEN_LINES} AND COALESCE(si.cost_at_sale, 0) = ANY($4::numeric[])
         ORDER BY s.timestamp, si.id FOR UPDATE OF si`,
        [storeId, productId, lock, costs],
    )).rows;

    // Change in cost of sales per trading day. A return put back on the shelf
    // took its cost out again on the day it came back, at the same wrong cost.
    const byDay = new Map<string, { at: any; amount: number }>();
    const add = (key: string, at: any, amount: number) => {
        const d = byDay.get(key) || { at, amount: 0 };
        d.amount += amount;
        byDay.set(key, d);
    };
    const wrongCost = new Map<string, number>();
    for (const l of lines) {
        wrongCost.set(l.sale_id, Number(l.cost));
        add(l.day, l.timestamp, (cost - Number(l.cost)) * Number(l.quantity));
    }
    if (lines.length) {
        const returned = (await client.query(
            `SELECT r.original_sale_id AS sale_id, ri.quantity, r.timestamp, ${day('r.timestamp')} AS day
               FROM return_items ri JOIN returns r ON r.id = ri.return_id AND r.store_id = ri.store_id
              WHERE ri.store_id = $1 AND ri.product_id = $2 AND ri.add_to_stock = TRUE AND r.original_sale_id = ANY($3::text[])
              ORDER BY r.timestamp`,
            [storeId, productId, [...wrongCost.keys()]],
        )).rows;
        for (const r of returned) add(r.day, r.timestamp, -(cost - wrongCost.get(r.sale_id)!) * Number(r.quantity));
    }

    await accountingService.ensureCoreAccounts(storeId, client as any);
    const origin = await originOf(client, productId, storeId, costs);
    const revaluation = await accountingService.findAccount('stock_revaluation', storeId, client as any);
    const contra = (await accountingService.findAccount(origin, storeId, client as any)) || revaluation;
    const defaultCogs = await accountingService.findAccount('cogs', storeId, client as any);
    if (!contra || !defaultCogs || !revaluation) throw new Error(`Past costs: the core accounts are not configured for store ${storeId}.`);
    const categories = new Map<string, any>(
        (await client.query('SELECT * FROM categories WHERE store_id = $1', [storeId])).rows.map((c: any) => [c.id, c]));
    const cogs = await accountForCategory(p, categories, new Map(), 'cogs', defaultCogs, storeId, client as any);

    const post = (date: any, description: string, amount: number, debit: any, credit: any, lineId?: string) =>
        accountingService.addJournalEntry({
            date: new Date(date).toISOString(), description,
            source: { type: 'manual', id: productId, ...(lineId ? { lineId } : {}) } as any,
            lines: [
                { accountId: debit.id, accountName: debit.name, type: 'debit', amount },
                { accountId: credit.id, accountName: credit.name, type: 'credit', amount },
            ],
        }, storeId, client as any);

    const note = `Past sales cost fixed: ${p.name} (now ${cost.toFixed(2)} each)`;
    for (const d of byDay.values()) {
        const amount = r2(Math.abs(d.amount));
        if (amount < 0.01) continue;
        if (d.amount > 0) await post(d.at, note, amount, cogs, contra);
        else await post(d.at, note, amount, contra, cogs);
    }

    // Correcting the product already wrote the shelf down, as a running cost of
    // the day it was corrected. The stock was never worth that, so the write-down
    // goes back where the mistake came from instead of eating into profit.
    if (contra.id !== revaluation.id) {
        const namesakes = (await client.query(
            'SELECT COUNT(*)::int AS c FROM products WHERE store_id = $1 AND name = $2', [storeId, p.name])).rows[0].c;
        const prefixes = costs.map(c => `Cost price corrected: ${p.name} (${c.toFixed(2)} -> `);
        const past = (await client.query(
            `SELECT je.id, je.date, l.type, l.amount
               FROM journal_entries je
               JOIN journal_entry_lines l ON l.journal_entry_id = je.id AND l.store_id = je.store_id AND l.account_id = $2
              WHERE je.store_id = $1
                -- Older entries carry no product: trust the name only when it is one product's.
                AND (je.source_id = $3 OR (je.source_id IS NULL AND $4::boolean))
                -- Both ways: the change TO the wrong cost was booked as a gain, and
                -- moving only the later loss would leave costs below zero.
                AND (EXISTS (SELECT 1 FROM unnest($5::text[]) x WHERE LEFT(je.description, LENGTH(x)) = x)
                  OR (LEFT(je.description, LENGTH($7::text)) = $7::text
                      AND EXISTS (SELECT 1 FROM unnest($8::text[]) y WHERE RIGHT(je.description, LENGTH(y)) = y)))
                AND ($6::date IS NULL OR (je.date AT TIME ZONE 'UTC')::date > $6::date)
                AND NOT EXISTS (SELECT 1 FROM journal_entries d WHERE d.store_id = $1 AND d.source_line_id = 'recost:' || je.id)`,
            [storeId, revaluation.id, productId, namesakes === 1, prefixes, lock,
                `Cost price corrected: ${p.name} (`, costs.map(c => ` -> ${c.toFixed(2)})`)],
        )).rows;
        for (const e of past) {
            const text = `Stock value correction moved: ${p.name}`;
            if (e.type === 'debit') await post(e.date, text, Number(e.amount), contra, revaluation, `recost:${e.id}`);
            else await post(e.date, text, Number(e.amount), revaluation, contra, `recost:${e.id}`);
        }
    }

    if (lines.length) {
        await client.query('UPDATE sale_items SET cost_at_sale = $1 WHERE store_id = $2 AND id = ANY($3::int[])',
            [cost, storeId, lines.map((l: any) => l.id)]);
    }
    return {
        name: p.name as string,
        cost,
        sales: wrongCost.size,
        units: r2(lines.reduce((a: number, l: any) => a + Number(l.quantity), 0)),
        profitChange: r2(-[...byDay.values()].reduce((a, d) => a + d.amount, 0)),
    };
};

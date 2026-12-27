import db from '../db_client';
import { cents as r2 } from '../utils/money';
import { OWED_ON_BILL } from './receivables';

type Money = (v: number) => string;

/**
 * WHY a books-health check is off — the actual records behind the flag.
 *
 * The health check compares a control account's balance with the records it
 * should equal. A bare "off by K4,000" tells an owner something is wrong but
 * not where to look, so for every failing check this returns the specific
 * products, customers, supplier bills or journal entries that make up the
 * difference, each with a link that opens that record.
 *
 * Where the books can be split per record (customers, supplier bills) the
 * causes are exact: the per-record book balance against the per-record figure.
 * Stock cannot be split that way — a sale's cost of goods or a delivery's
 * entry covers many products at once — so for stock the causes are the known
 * ways the two drift apart, each one found in the data rather than guessed.
 */

import { localDateOf } from '../utils/businessTime';

export interface HealthCause {
    /** What the record is ("Maize meal 25kg", "Bill INV-104 from Zamsupply"). */
    title: string;
    /** Why it is part of the difference, in plain words. */
    detail: string;
    /** How much of the difference this record accounts for, when known. */
    amount: number | null;
    /** Opens the record: a product, customer, supplier bill or journal entry. */
    href: string;
}

const LIMIT = 20;
/** The shop's own day, which is what the journal filters by. */
const day = (d: unknown) => (d instanceof Date ? localDateOf(d) : String(d || '')).slice(0, 10);

export const productHref = (id: string) => `/inv/items?product=${encodeURIComponent(id)}`;
export const customerHref = (id: string) => `/crm/customers?customer=${encodeURIComponent(id)}`;
export const billHref = (id: string) => `/books#ap_management:bill=${encodeURIComponent(id)}`;
export const entryHref = (id: string, date: unknown) => `/books#journal:entry=${encodeURIComponent(id)}@${day(date)}`;

/** Per-line net on an account sub-type, debit positive. */
const NET = `CASE WHEN l.type = 'debit' THEN l.amount ELSE -l.amount END`;

/**
 * Book balance on a control account per customer, resolving each entry to the
 * customer it belongs to: a sale or payment by its transaction id, a return by
 * its original sale, a store-credit change by the customer id it was posted
 * with. Entries that resolve to nobody are returned separately — those are
 * the hand-posted ones, and are a cause in themselves.
 */
const perCustomer = async (storeId: string, subType: string, creditNormal: boolean, recordColumn: 'account_balance' | 'store_credit') => {
    const sign = creditNormal ? -1 : 1;
    const rows = (await db.query(
        `WITH lines AS (
            SELECT je.id AS entry_id, je.date, je.description, ${NET} AS net,
                   COALESCE(c.id, s.customer_id, rs.customer_id) AS customer_id
              FROM journal_entry_lines l
              JOIN accounts a ON a.id = l.account_id AND a.store_id = l.store_id AND a.sub_type = $2
              JOIN journal_entries je ON je.id = l.journal_entry_id
              LEFT JOIN customers c ON c.id = je.source_id AND c.store_id = je.store_id
              LEFT JOIN sales s ON s.transaction_id = je.source_id AND s.store_id = je.store_id
              LEFT JOIN returns rt ON rt.id = je.source_id AND rt.store_id = je.store_id
              LEFT JOIN sales rs ON rs.transaction_id = rt.original_sale_id AND rs.store_id = je.store_id
             WHERE l.store_id = $1
         )
         SELECT 'customer' AS kind, cu.id, cu.name, ${sign} * COALESCE(b.net, 0) AS books, cu.${recordColumn} AS records
           FROM customers cu
           LEFT JOIN (SELECT customer_id, SUM(net) AS net FROM lines WHERE customer_id IS NOT NULL GROUP BY customer_id) b ON b.customer_id = cu.id
          WHERE cu.store_id = $1 AND ABS(${sign} * COALESCE(b.net, 0) - COALESCE(cu.${recordColumn}, 0)) >= 0.01
         UNION ALL
         SELECT 'customer', b.customer_id, '(deleted customer)', ${sign} * b.net, 0
           FROM (SELECT customer_id, SUM(net) AS net FROM lines WHERE customer_id IS NOT NULL GROUP BY customer_id) b
          WHERE NOT EXISTS (SELECT 1 FROM customers cu WHERE cu.id = b.customer_id AND cu.store_id = $1) AND ABS(b.net) >= 0.01
         ORDER BY 1`,
        [storeId, subType],
    )).rows;
    const loose = (await db.query(
        `SELECT je.id, je.date, je.description, SUM(${NET}) AS net
           FROM journal_entry_lines l
           JOIN accounts a ON a.id = l.account_id AND a.store_id = l.store_id AND a.sub_type = $2
           JOIN journal_entries je ON je.id = l.journal_entry_id
          WHERE l.store_id = $1
            AND NOT EXISTS (SELECT 1 FROM customers c WHERE c.id = je.source_id AND c.store_id = $1)
            AND NOT EXISTS (SELECT 1 FROM sales s WHERE s.transaction_id = je.source_id AND s.store_id = $1 AND s.customer_id IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM returns rt JOIN sales rs ON rs.transaction_id = rt.original_sale_id AND rs.store_id = $1
                             WHERE rt.id = je.source_id AND rt.store_id = $1 AND rs.customer_id IS NOT NULL)
          GROUP BY je.id, je.date, je.description
         HAVING ABS(SUM(${NET})) >= 0.01
          ORDER BY ABS(SUM(${NET})) DESC
          LIMIT ${LIMIT}`,
        [storeId, subType],
    )).rows;
    return { rows, loose: loose.map(e => ({ ...e, net: sign * Number(e.net) })) };
};

const customerCauses = async (storeId: string, subType: string, creditNormal: boolean, recordColumn: 'account_balance' | 'store_credit', noun: string, money: Money) => {
    const { rows, loose } = await perCustomer(storeId, subType, creditNormal, recordColumn);
    const out: HealthCause[] = rows
        .sort((a, b) => Math.abs(b.books - b.records) - Math.abs(a.books - a.records))
        .slice(0, LIMIT)
        .map(r => ({
            title: r.name,
            detail: `${noun}: ${money(r.records)} on the customer, ${money(r.books)} in the books. The balance was changed without an invoice, payment or refund behind it.`,
            amount: r2(Number(r.books) - Number(r.records)),
            href: customerHref(r.id),
        }));
    for (const e of loose) {
        out.push({
            title: e.description || 'Journal entry',
            detail: `Posted to this account on ${day(e.date)} without being tied to a customer, so no customer's balance moved with it.`,
            amount: r2(e.net),
            href: entryHref(e.id, e.date),
        });
    }
    return out;
};

/** Each supplier bill's book balance against what is still unpaid on it. */
const payableCauses = async (storeId: string, money: Money): Promise<HealthCause[]> => {
    const rows = (await db.query(
        `WITH lines AS (
            SELECT -(${NET}) AS net, COALESCE(si.id, sp.id) AS invoice_id
              FROM journal_entry_lines l
              JOIN accounts a ON a.id = l.account_id AND a.store_id = l.store_id AND a.sub_type = 'accounts_payable'
              JOIN journal_entries je ON je.id = l.journal_entry_id
              LEFT JOIN supplier_invoices si ON si.id = je.source_id AND si.store_id = je.store_id
              LEFT JOIN supplier_invoices sp ON si.id IS NULL AND sp.purchase_order_id = je.source_id AND sp.store_id = je.store_id
             WHERE l.store_id = $1
         )
         SELECT si.id, si.invoice_number, si.supplier_name, COALESCE(b.net, 0) AS books, ${OWED_ON_BILL} AS records
           FROM supplier_invoices si
           LEFT JOIN (SELECT invoice_id, SUM(net) AS net FROM lines WHERE invoice_id IS NOT NULL GROUP BY invoice_id) b ON b.invoice_id = si.id
          WHERE si.store_id = $1 AND ABS(COALESCE(b.net, 0) - ${OWED_ON_BILL}) >= 0.01
          ORDER BY ABS(COALESCE(b.net, 0) - ${OWED_ON_BILL}) DESC
          LIMIT ${LIMIT}`,
        [storeId],
    )).rows;
    const out: HealthCause[] = rows.map(r => ({
        title: `Bill ${r.invoice_number || r.id}${r.supplier_name ? ` from ${r.supplier_name}` : ''}`,
        detail: `${money(r.records)} still unpaid on the bill, ${money(r.books)} in the books. `
            + (Number(r.books) === 0
                ? 'The bill was never posted to the books.'
                : 'A payment or change to the bill did not reach the books (older bills may still carry the full order value).'),
        amount: r2(Number(r.books) - Number(r.records)),
        href: billHref(r.id),
    }));
    // A bill paid past its amount (two payments sent together before payments
    // locked the bill). Books and bill agree on it, so the check above passes;
    // it is still money out that nothing was owed for.
    const overpaid = (await db.query(
        `SELECT si.id, si.invoice_number, si.supplier_name, si.amount, p.paid, p.n
           FROM supplier_invoices si
           JOIN (SELECT supplier_invoice_id, SUM(amount) AS paid, COUNT(*)::int AS n
                   FROM supplier_payments WHERE store_id = $1 GROUP BY 1) p ON p.supplier_invoice_id = si.id
          WHERE si.store_id = $1 AND p.paid - si.amount >= 0.01
          ORDER BY p.paid - si.amount DESC LIMIT ${LIMIT}`,
        [storeId],
    )).rows;
    for (const r of overpaid) {
        out.push({
            title: `Bill ${r.invoice_number || r.id}${r.supplier_name ? ` from ${r.supplier_name}` : ''} is overpaid`,
            detail: `${money(r.paid)} paid in ${r.n} payment${r.n === 1 ? '' : 's'} on a ${money(r.amount)} bill. `
                + 'If a payment was recorded twice, void the extra one on the bill. If the money really went out twice, ask the supplier for it back.',
            amount: r2(Number(r.amount) - Number(r.paid)),
            href: billHref(r.id),
        });
    }
    const loose = (await db.query(
        `SELECT je.id, je.date, je.description, -SUM(${NET}) AS net
           FROM journal_entry_lines l
           JOIN accounts a ON a.id = l.account_id AND a.store_id = l.store_id AND a.sub_type = 'accounts_payable'
           JOIN journal_entries je ON je.id = l.journal_entry_id
          WHERE l.store_id = $1
            AND NOT EXISTS (SELECT 1 FROM supplier_invoices si WHERE si.store_id = $1 AND (si.id = je.source_id OR si.purchase_order_id = je.source_id))
            AND NOT EXISTS (SELECT 1 FROM expenses e WHERE e.store_id = $1 AND e.id = je.source_id)
          GROUP BY je.id, je.date, je.description
         HAVING ABS(SUM(${NET})) >= 0.01
          ORDER BY ABS(SUM(${NET})) DESC LIMIT ${LIMIT}`,
        [storeId],
    )).rows;
    for (const e of loose) {
        out.push({
            title: e.description || 'Journal entry',
            detail: `Posted to "you owe suppliers" on ${day(e.date)} without a supplier bill behind it.`,
            amount: r2(e.net),
            href: entryHref(e.id, e.date),
        });
    }
    return out;
};

/**
 * Which of these products no entry in the books names either, dearest first and
 * no more than the list shows.
 *
 * Stock adjustments posted before entries carried the product's id only name it
 * in their description. Comparing every product with every entry took 8 s on
 * 10,000 sales, so sales (which name the customer, never the goods) are left
 * out, and the search stops once the list is full.
 */
const neverPosted = async (storeId: string, products: { id: string; name: string; value: number }[]): Promise<Set<string>> => {
    if (!products.length) return new Set();
    const { rows } = await db.query(
        `WITH said AS MATERIALIZED (
            SELECT DISTINCT lower(description) AS words FROM journal_entries WHERE store_id = $1 AND source_type <> 'sale'
         )
         SELECT p.id FROM unnest($2::text[], $3::text[], $4::numeric[]) AS p(id, name, value)
          WHERE NOT EXISTS (SELECT 1 FROM said WHERE position(lower(p.name) IN said.words) > 0)
          ORDER BY p.value DESC, p.id
          LIMIT ${LIMIT}`,
        [storeId, products.map(p => p.id), products.map(p => p.name), products.map(p => p.value)],
    );
    return new Set(rows.map((r: any) => r.id));
};

/**
 * Stock: the ways the books and the shelf drift apart, each found in the data.
 *   - stock that never went through the books (added before costs were set,
 *     typed in, or imported without opening stock being posted);
 *   - stock on hand with no cost price, so the records count it at nothing;
 *   - negative stock, which the records subtract;
 *   - a cost price changed after the goods were received, so the records
 *     value the shelf at the new cost while the books hold the old one.
 */
const stockCauses = async (storeId: string, fmt: Money): Promise<HealthCause[]> => {
    const out: HealthCause[] = [];
    const rows = (await db.query(
        `SELECT p.id, p.name, p.stock, p.cost_price,
                ROUND((p.stock * COALESCE(p.cost_price, 0))::numeric, 2) AS value,
                EXISTS (SELECT 1 FROM purchase_order_items pi WHERE pi.product_id = p.id AND pi.store_id = $1 AND COALESCE(pi.received_quantity, 0) > 0) AS received,
                p.id IN (SELECT je.source_id FROM journal_entries je WHERE je.store_id = $1 AND je.source_id IS NOT NULL) AS posted,
                (SELECT pi.cost_price FROM purchase_order_items pi JOIN purchase_orders po ON po.id = pi.po_id
                  WHERE pi.product_id = p.id AND pi.store_id = $1 AND COALESCE(pi.received_quantity, 0) > 0
                  ORDER BY po.created_at DESC NULLS LAST LIMIT 1) AS last_cost
           FROM products p
          WHERE p.store_id = $1 AND p.status = 'active' AND p.track_stock IS NOT FALSE AND p.stock <> 0`,
        [storeId],
    )).rows;
    const money = (n: unknown) => fmt(r2(n));
    const unposted = await neverPosted(storeId, rows.filter((p: any) =>
        Number(p.stock) > 0 && Number(p.cost_price) > 0 && !p.received && !p.posted));
    const found: (HealthCause & { weight: number })[] = [];
    for (const p of rows) {
        const stock = Number(p.stock);
        const cost = Number(p.cost_price) || 0;
        if (stock < 0) {
            found.push({ title: p.name, detail: `Stock is ${stock}: more was sold than was ever recorded coming in, so the records subtract ${money(-p.value)}. Count it and correct the stock.`, amount: r2(p.value), href: productHref(p.id), weight: Math.abs(Number(p.value)) });
        } else if (cost <= 0) {
            found.push({ title: p.name, detail: `${stock} on hand with no cost price, so it is valued at nothing. Set its cost.`, amount: null, href: productHref(p.id), weight: 0 });
        } else if (unposted.has(p.id)) {
            found.push({ title: p.name, detail: `${stock} on hand worth ${money(p.value)}, but no delivery or stock adjustment for it ever reached the books (typed in, imported, or added before its cost was set). Post it as opening stock or do a stock take.`, amount: -r2(p.value), href: productHref(p.id), weight: Number(p.value) });
        } else if (p.last_cost != null && Math.abs(Number(p.last_cost) - cost) >= 0.01) {
            const diff = r2((cost - Number(p.last_cost)) * stock);
            found.push({ title: p.name, detail: `Cost price is now ${money(cost)} but it was last received at ${money(p.last_cost)}; the records value the ${stock} on hand at the new cost.`, amount: -diff, href: productHref(p.id), weight: Math.abs(diff) });
        }
    }
    found.sort((a, b) => b.weight - a.weight).slice(0, LIMIT).forEach(({ weight: _w, ...c }) => out.push(c));
    return out;
};

const unbalancedCauses = async (storeId: string, money: Money): Promise<HealthCause[]> =>
    (await db.query(
        `SELECT je.id, je.date, je.description, SUM(${NET}) AS gap
           FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id
          WHERE l.store_id = $1
          GROUP BY je.id, je.date, je.description
         HAVING ABS(SUM(${NET})) > 0.01
          ORDER BY je.date DESC LIMIT ${LIMIT}`,
        [storeId],
    )).rows.map(e => ({
        title: e.description || 'Journal entry',
        detail: `Debits and credits differ by ${money(Math.abs(Number(e.gap)))} (posted ${day(e.date)}).`,
        amount: r2(e.gap),
        href: entryHref(e.id, e.date),
    }));

/** The causes behind one failing check, by its key. */
export const causesFor = (storeId: string, key: string, money: Money): Promise<HealthCause[]> => {
    switch (key) {
        case 'inventory': return stockCauses(storeId, money);
        case 'receivables': return customerCauses(storeId, 'accounts_receivable', false, 'account_balance', 'Owed', money);
        case 'payables': return payableCauses(storeId, money);
        case 'store_credit': return customerCauses(storeId, 'store_credit_payable', true, 'store_credit', 'Store credit', money);
        case 'unbalanced': return unbalancedCauses(storeId, money);
        default: return Promise.resolve([]);
    }
};

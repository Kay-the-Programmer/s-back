/**
 * The agent's reads.
 *
 * Every figure the agent reports comes from here, and every query is scoped to
 * one store by `store_id` in the WHERE clause — not by a filter applied after
 * the fact. Rows are mapped to the camelCase shapes ./rules expects at the
 * boundary, because Postgres hands back snake_case and a rule that reads
 * `row.reorderPoint` off a raw row silently sees `undefined` and judges
 * everything against the fallback threshold. That exact mistake has shipped in
 * this codebase before.
 */

import db from '../../db_client';
import { getDayStartHour } from '../../utils/dayStart';
import { loadSalesBridge } from '../sales-bridge.service';
import { localDateOf } from '../../utils/businessTime';
import { CUSTOMERS_OWE_SQL, owedOnSaleSql } from '../receivables';
import { stockUnitsSql, stockValueSql } from '../reorder';
import { LINE_REVENUE, NOT_CANCELLED } from '../../utils/revenue';
import { parsePolicy, type AgentPolicy } from './policy';
import type {
    CancellationRow, CountRow, InvoiceRow, ProductRow, SaleRow, SessionRow, SuspiciousInput,
} from './rules';
import { num, round2 } from './rules';

/* ------------------------------ store config ----------------------------- */

export interface StoreConfig {
    policy: AgentPolicy;
    lowStockThreshold: number;
    /** The shop's tax rate, for the orders the assistant drafts. */
    taxRatePct: number;
    currency: { symbol: string; code: string };
    /** The store's manager-approval limits, for the unauthorised-discount rule. */
    overrideDiscountPercent: number | null;
}

export const loadStoreConfig = async (storeId: string): Promise<StoreConfig> => {
    const { rows } = await db.query(
        `SELECT agent_policy, low_stock_threshold, tax_rate, currency, override_thresholds
           FROM store_settings WHERE store_id = $1`,
        [storeId],
    );
    const row = rows[0] ?? {};
    const currency = (row.currency && typeof row.currency === 'object' ? row.currency : {}) as any;
    const thresholds = (row.override_thresholds && typeof row.override_thresholds === 'object'
        ? row.override_thresholds : {}) as any;
    const pct = thresholds.discountPercent;
    return {
        policy: parsePolicy(row.agent_policy),
        lowStockThreshold: num(row.low_stock_threshold),
        taxRatePct: num(row.tax_rate),
        currency: { symbol: String(currency.symbol ?? 'K'), code: String(currency.code ?? 'ZMW') },
        overrideDiscountPercent: pct === null || pct === undefined || pct === '' ? null : num(pct),
    };
};

export const savePolicy = async (storeId: string, policy: AgentPolicy): Promise<void> => {
    await db.query(
        `UPDATE store_settings SET agent_policy = $2::jsonb WHERE store_id = $1`,
        [storeId, JSON.stringify(policy)],
    );
};

/* -------------------------------- products ------------------------------- */

const toProduct = (r: any): ProductRow & { firstStockedAt: string | null } => ({
    id: String(r.id),
    name: String(r.name ?? ''),
    sku: String(r.sku ?? ''),
    barcode: r.barcode ?? null,
    stock: num(r.stock),
    trackStock: r.track_stock !== false,
    reorderPoint: r.reorder_point === null || r.reorder_point === undefined ? null : num(r.reorder_point),
    safetyStock: r.safety_stock === null || r.safety_stock === undefined ? null : num(r.safety_stock),
    unitsPerCarton: r.units_per_carton === null || r.units_per_carton === undefined ? null : num(r.units_per_carton),
    unitOfMeasure: r.unit_of_measure ?? null,
    costPrice: r.cost_price === null || r.cost_price === undefined ? null : num(r.cost_price),
    price: r.price === null || r.price === undefined ? null : num(r.price),
    status: String(r.status ?? 'active'),
    expiryDate: r.expiry_date ? new Date(r.expiry_date).toISOString().slice(0, 10) : null,
    lastSoldAt: r.last_sold_at ? new Date(r.last_sold_at).toISOString() : null,
    firstStockedAt: r.created_at ? new Date(r.created_at).toISOString() : null,
    supplierId: r.supplier_id ?? null,
    supplierName: r.supplier_name ?? null,
});

/**
 * Every product in the shop, with the date it last sold.
 *
 * One query with a lateral join rather than a query per product: a shop with
 * four thousand lines is ordinary, and the low-stock sweep runs on a schedule.
 * Cancelled sales are excluded from "last sold" — a sale that was voided never
 * happened, and counting it would hide dead stock behind a mis-key.
 */
export const loadProducts = async (storeId: string): Promise<(ProductRow & { firstStockedAt: string | null })[]> => {
    const { rows } = await db.query(
        `SELECT p.id, p.name, p.sku, p.barcode, p.stock, p.track_stock, p.reorder_point, p.safety_stock,
                p.units_per_carton, p.unit_of_measure, p.cost_price, p.price, p.status,
                p.expiry_date, p.created_at, p.supplier_id, s.name AS supplier_name,
                last_sale.sold_at AS last_sold_at
           FROM products p
           LEFT JOIN suppliers s ON s.id = p.supplier_id AND s.store_id = p.store_id
           LEFT JOIN LATERAL (
                SELECT MAX(sa."timestamp") AS sold_at
                  FROM sale_items si
                  JOIN sales sa ON sa.transaction_id = si.sale_id
                 WHERE si.product_id = p.id
                   AND sa.store_id = $1
                   AND sa.fulfillment_status IS DISTINCT FROM 'cancelled'
           ) last_sale ON TRUE
          WHERE p.store_id = $1
          ORDER BY p.id`,
        [storeId],
    );
    return rows.map(toProduct);
};

export const loadProduct = async (storeId: string, productId: string): Promise<(ProductRow & { firstStockedAt: string | null }) | null> => {
    const { rows } = await db.query(
        `SELECT p.*, s.name AS supplier_name, NULL::timestamptz AS last_sold_at
           FROM products p
           LEFT JOIN suppliers s ON s.id = p.supplier_id AND s.store_id = p.store_id
          WHERE p.id = $1 AND p.store_id = $2`,
        [productId, storeId],
    );
    return rows.length ? toProduct(rows[0]) : null;
};

/**
 * Find products by name, SKU or barcode.
 *
 * Exact matches on SKU and barcode first, then a contains-match on the name,
 * so "coke" finds "Coca-Cola 500ml" but a scanned barcode never loses to a
 * product whose name happens to contain the digits. Ordered by id so an
 * ambiguous search is reported in a stable order.
 */
export const findProducts = async (storeId: string, term: string, limit = 10): Promise<(ProductRow & { firstStockedAt: string | null })[]> => {
    const needle = term.trim();
    const { rows } = await db.query(
        `SELECT p.*, s.name AS supplier_name, NULL::timestamptz AS last_sold_at,
                CASE WHEN LOWER(p.sku) = LOWER($2) OR p.barcode = $2 THEN 0
                     WHEN LOWER(p.name) = LOWER($2) THEN 1
                     ELSE 2 END AS rank
           FROM products p
           LEFT JOIN suppliers s ON s.id = p.supplier_id AND s.store_id = p.store_id
          WHERE p.store_id = $1
            AND (LOWER(p.sku) = LOWER($2) OR p.barcode = $2 OR p.name ILIKE '%' || $2 || '%')
          ORDER BY rank, p.id
          LIMIT $3`,
        [storeId, needle, limit],
    );
    return rows.map(toProduct);
};

/* --------------------------------- sales --------------------------------- */

const toSale = (r: any): SaleRow => ({
    transactionId: String(r.transaction_id),
    timestamp: new Date(r.timestamp).toISOString(),
    customerId: r.customer_id ?? null,
    customerName: r.customer_name ?? null,
    total: num(r.total),
    subtotal: num(r.subtotal),
    discount: num(r.discount),
    amountPaid: num(r.amount_paid),
    owed: num(r.owed),
    paymentsTotal: num(r.payments_total),
    paymentStatus: String(r.payment_status ?? ''),
    fulfillmentStatus: String(r.fulfillment_status ?? ''),
    dueDate: r.due_date ? new Date(r.due_date).toISOString().slice(0, 10) : null,
    attendedBy: r.attended_by ?? null,
    attendedById: r.attended_by_id ?? null,
    channel: String(r.channel ?? 'pos'),
});

/** Sales in a window, with what the payments table actually holds for each. */
export const loadSales = async (storeId: string, from: Date, to: Date): Promise<SaleRow[]> => {
    const { rows } = await db.query(
        `SELECT sa.transaction_id, sa."timestamp", sa.customer_id, c.name AS customer_name,
                sa.total, sa.subtotal, sa.discount, sa.amount_paid, sa.payment_status,
                sa.fulfillment_status, sa.due_date, sa.attended_by, sa.attended_by_id, sa.channel,
                COALESCE(pay.total, 0) AS payments_total, ${owedOnSaleSql('sa')} AS owed
           FROM sales sa
           LEFT JOIN customers c ON c.id = sa.customer_id
           LEFT JOIN LATERAL (
                SELECT SUM(p.amount) AS total FROM payments p WHERE p.sale_id = sa.transaction_id
           ) pay ON TRUE
          WHERE sa.store_id = $1 AND sa."timestamp" >= $2 AND sa."timestamp" < $3
          ORDER BY sa."timestamp", sa.transaction_id`,
        [storeId, from.toISOString(), to.toISOString()],
    );
    return rows.map(toSale);
};

/** Sales still owing money or still to be handed over, whenever they were made. */
export const loadOpenSales = async (storeId: string): Promise<SaleRow[]> => {
    const { rows } = await db.query(
        `SELECT sa.transaction_id, sa."timestamp", sa.customer_id, c.name AS customer_name,
                sa.total, sa.subtotal, sa.discount, sa.amount_paid, sa.payment_status,
                sa.fulfillment_status, sa.due_date, sa.attended_by, sa.attended_by_id, sa.channel,
                COALESCE(pay.total, 0) AS payments_total, ${owedOnSaleSql('sa')} AS owed
           FROM sales sa
           LEFT JOIN customers c ON c.id = sa.customer_id
           LEFT JOIN LATERAL (
                SELECT SUM(p.amount) AS total FROM payments p WHERE p.sale_id = sa.transaction_id
           ) pay ON TRUE
          WHERE sa.store_id = $1
            AND sa.fulfillment_status IS DISTINCT FROM 'cancelled'
            AND (sa.payment_status <> 'paid' OR sa.fulfillment_status = 'pending')
          ORDER BY sa."timestamp", sa.transaction_id`,
        [storeId],
    );
    return rows.map(toSale);
};

/**
 * Sales and profit in a window: the ledger's figures (services/sales-bridge),
 * so the agent cannot disagree with Reports, the dashboard or Books. Gross and
 * discounts are what was rung up; `billed` is what customers were charged,
 * tax and delivery included, and `owed` is what is still to come on those sales.
 */
export const loadRevenue = async (storeId: string, from: Date, to: Date) => {
    const window = [storeId, from.toISOString(), to.toISOString()];
    const [bridge, { rows: [rung] }] = await Promise.all([
        loadSalesBridge(storeId, window[1], window[2], await getDayStartHour(storeId)),
        db.query(
            `SELECT COALESCE(SUM(s.subtotal), 0) AS gross,
                    COALESCE(SUM(s.discount), 0) AS discounts,
                    COALESCE(SUM(s.total), 0) AS billed,
                    COALESCE(SUM(${owedOnSaleSql('s')}), 0) AS owed
               FROM sales s
              WHERE s.store_id = $1 AND s."timestamp" >= $2 AND s."timestamp" < $3 AND ${NOT_CANCELLED}`, window),
    ]);
    return {
        net: bridge.netSales, gross: num(rung.gross), discounts: num(rung.discounts), refunds: bridge.refunds,
        tax: bridge.tax, billed: num(rung.billed), owed: num(rung.owed), sales: bridge.orders, average: bridge.averageSale,
        profit: bridge.profit,
    };
};

/** What was taken, by tender. Cash, card and mobile money reconcile separately. */
export const loadTenders = async (storeId: string, from: Date, to: Date) => {
    const { rows } = await db.query(
        `SELECT p.method, COALESCE(SUM(p.amount), 0) AS total, COUNT(*) AS count
           FROM payments p
           JOIN sales sa ON sa.transaction_id = p.sale_id
          WHERE p.store_id = $1 AND p.date >= $2 AND p.date < $3
            AND sa.fulfillment_status IS DISTINCT FROM 'cancelled'
          GROUP BY p.method
          ORDER BY p.method`,
        [storeId, from.toISOString(), to.toISOString()],
    );
    return rows.map((r: any) => ({ method: String(r.method ?? 'unknown'), total: num(r.total), count: Math.round(num(r.count)) }));
};

/** Top sellers in the window, by net revenue. */
export const loadTopProducts = async (storeId: string, from: Date, to: Date, limit: number) => {
    const { rows } = await db.query(
        `SELECT p.id, p.name, p.sku,
                COALESCE(SUM(si.quantity), 0) AS units,
                COALESCE(SUM(${LINE_REVENUE}), 0) AS revenue,
                COALESCE(SUM(si.quantity * COALESCE(si.cost_at_sale, 0)), 0) AS cost
           FROM sale_items si
           JOIN sales s ON s.transaction_id = si.sale_id
           JOIN products p ON p.id = si.product_id
          WHERE s.store_id = $1 AND s."timestamp" >= $2 AND s."timestamp" < $3
            AND ${NOT_CANCELLED}
          GROUP BY p.id, p.name, p.sku
          ORDER BY revenue DESC, p.id
          LIMIT $4`,
        [storeId, from.toISOString(), to.toISOString(), limit],
    );
    return rows.map((r: any) => ({
        id: String(r.id), name: String(r.name), sku: String(r.sku),
        units: num(r.units), revenue: num(r.revenue), cost: num(r.cost),
    }));
};

/** Cancellations per cashier in the window. */
export const loadCancellations = async (storeId: string, from: Date, to: Date): Promise<CancellationRow[]> => {
    const { rows } = await db.query(
        `SELECT sa.attended_by_id, MAX(sa.attended_by) AS attended_by,
                COUNT(*) FILTER (WHERE sa.fulfillment_status = 'cancelled') AS cancelled,
                COUNT(*) AS total,
                COALESCE(SUM(sa.total) FILTER (WHERE sa.fulfillment_status = 'cancelled'), 0) AS value
           FROM sales sa
          WHERE sa.store_id = $1 AND sa."timestamp" >= $2 AND sa."timestamp" < $3
          GROUP BY sa.attended_by_id
          ORDER BY sa.attended_by_id NULLS LAST`,
        [storeId, from.toISOString(), to.toISOString()],
    );
    return rows.map((r: any) => ({
        attendedById: r.attended_by_id ?? null,
        attendedBy: r.attended_by ?? null,
        cancelled: num(r.cancelled),
        total: num(r.total),
        value: num(r.value),
    }));
};

/* --------------------------------- cash ---------------------------------- */

export const loadSessions = async (storeId: string, from: Date, to: Date): Promise<SessionRow[]> => {
    const { rows } = await db.query(
        `SELECT id, opened_by, opened_at, closed_at, counted_cash, expected_cash, variance, status
           FROM cash_sessions
          WHERE store_id = $1 AND opened_at >= $2 AND opened_at < $3
          ORDER BY opened_at, id`,
        [storeId, from.toISOString(), to.toISOString()],
    );
    return rows.map((r: any) => ({
        id: String(r.id),
        openedBy: String(r.opened_by ?? ''),
        openedAt: new Date(r.opened_at).toISOString(),
        closedAt: r.closed_at ? new Date(r.closed_at).toISOString() : null,
        countedCash: r.counted_cash === null || r.counted_cash === undefined ? null : num(r.counted_cash),
        expectedCash: r.expected_cash === null || r.expected_cash === undefined ? null : num(r.expected_cash),
        variance: r.variance === null || r.variance === undefined ? null : num(r.variance),
        status: String(r.status ?? ''),
    }));
};

/* ------------------------------- receivables ----------------------------- */

export const loadInvoices = async (storeId: string): Promise<InvoiceRow[]> => {
    const { rows } = await db.query(
        `SELECT id, number, customer_name, total, issue_date, valid_until, status
           FROM sales_documents
          WHERE store_id = $1 AND doc_type = 'invoice'
            AND status NOT IN ('converted', 'cancelled', 'draft')
          ORDER BY issue_date, id`,
        [storeId],
    );
    return rows.map((r: any) => ({
        id: String(r.id),
        number: String(r.number ?? ''),
        customerName: String(r.customer_name ?? ''),
        total: num(r.total),
        issueDate: new Date(r.issue_date).toISOString().slice(0, 10),
        validUntil: r.valid_until ? new Date(r.valid_until).toISOString().slice(0, 10) : null,
        status: String(r.status ?? ''),
    }));
};

/**
 * What customers owe.
 *
 * Two sources, deliberately kept apart: the running `account_balance` on the
 * customer record, and the sum still outstanding on their individual sales.
 * They should agree, and where they do not that is itself worth reporting
 * rather than averaging away.
 */
export const loadCustomerBalances = async (storeId: string) => {
    const { rows } = await db.query(
        `SELECT c.id, c.name, c.phone, c.account_balance, c.store_credit, c.credit_limit,
                COALESCE(owing.amount, 0) AS owing_on_sales,
                COALESCE(owing.count, 0) AS open_sales
           FROM customers c
           LEFT JOIN LATERAL (
                SELECT SUM(o.owed) AS amount, COUNT(*) AS count
                  FROM (SELECT ${owedOnSaleSql('s')} AS owed
                          FROM sales s
                         WHERE s.customer_id = c.id AND s.store_id = $1 AND ${NOT_CANCELLED}
                           AND s.total > s.amount_paid) o
                 WHERE o.owed > 0
           ) owing ON TRUE
          WHERE c.store_id = $1
            AND (c.account_balance <> 0 OR COALESCE(owing.amount, 0) <> 0)
          ORDER BY COALESCE(owing.amount, 0) DESC, c.id`,
        [storeId],
    );
    return rows.map((r: any) => ({
        id: String(r.id), name: String(r.name ?? ''), phone: r.phone ?? null,
        accountBalance: num(r.account_balance), storeCredit: num(r.store_credit),
        creditLimit: r.credit_limit === null || r.credit_limit === undefined ? null : num(r.credit_limit),
        owingOnSales: num(r.owing_on_sales), openSales: Math.round(num(r.open_sales)),
    }));
};

/** What customers owe in all, and how many owe: the dashboard's figure and the books check's. */
export const loadCustomersOwe = async (storeId: string) => {
    const { rows: [r] } = await db.query(CUSTOMERS_OWE_SQL, [storeId]);
    return { owed: round2(num(r.owed)), customers: num(r.customers) };
};

/** The stock on hand: units, and what it is worth at cost, by the rule the books keep to. */
export const loadStockWorth = async (storeId: string) => {
    const { rows: [r] } = await db.query(
        `SELECT ${stockUnitsSql()} AS units, ${stockValueSql()} AS value FROM products WHERE store_id = $1`, [storeId]);
    return { units: num(r.units), value: round2(num(r.value)) };
};

/* -------------------------------- expenses ------------------------------- */

export const loadExpenses = async (storeId: string, from: Date, to: Date) => {
    const { rows } = await db.query(
        `SELECT expense_account_name AS account, COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count
           FROM expenses
          WHERE store_id = $1 AND date >= $2::date AND date < $3::date
          GROUP BY expense_account_name
          ORDER BY total DESC, account`,
        [storeId, localDateOf(from), localDateOf(to)],
    );
    return rows.map((r: any) => ({ account: String(r.account ?? ''), total: num(r.total), count: Math.round(num(r.count)) }));
};

/* ------------------------------- stock takes ----------------------------- */

/** The counted lines of the most recent completed stock take. */
export const loadLatestCounts = async (storeId: string): Promise<CountRow[]> => {
    const { rows } = await db.query(
        `SELECT sti.product_id, sti.name, sti.sku, sti.expected, sti.counted,
                p.cost_price, st.id AS take_id, COALESCE(st.end_time, st.start_time) AS counted_at
           FROM stock_take_items sti
           JOIN stock_takes st ON st.id = sti.stock_take_id
           LEFT JOIN products p ON p.id = sti.product_id AND p.store_id = st.store_id
          WHERE st.store_id = $1
            AND sti.counted IS NOT NULL
            AND st.id = (
                SELECT id FROM stock_takes
                 WHERE store_id = $1
                 ORDER BY COALESCE(end_time, start_time) DESC, id DESC
                 LIMIT 1
            )
          ORDER BY sti.product_id`,
        [storeId],
    );
    return rows.map((r: any) => ({
        productId: String(r.product_id),
        name: String(r.name ?? ''),
        sku: String(r.sku ?? ''),
        recorded: num(r.expected),
        counted: num(r.counted),
        costPrice: r.cost_price === null || r.cost_price === undefined ? null : num(r.cost_price),
        takeId: String(r.take_id),
        countedAt: new Date(r.counted_at).toISOString(),
    }));
};

/* ------------------------------- suspicion ------------------------------- */

/**
 * The rows behind the three suspicion rules.
 *
 * `unauthorizedDiscounts` needs a word of explanation. `override_authorizations`
 * records a manager's decision but does not point at the sale it allowed, so
 * "this discount had no approval" cannot be read off a join. What CAN be read
 * is whether any discount authorisation was granted in this store within five
 * minutes of the sale — which is how long one is valid for. A sale past the
 * store's own limit with no authorisation anywhere near it in time is the
 * finding. It is a coincidence, stated as one.
 */
export const loadSuspicious = async (
    storeId: string, from: Date, to: Date, discountLimitPercent: number | null, tolerance: number,
): Promise<SuspiciousInput> => {
    const sameDay = await db.query(
        `SELECT r.id AS refund_id, r.original_sale_id AS sale_id, r.refund_amount AS amount,
                sa."timestamp" AS sold_at, r."timestamp" AS refunded_at,
                u.name AS processed_by
           FROM returns r
           JOIN sales sa ON sa.transaction_id = r.original_sale_id
           LEFT JOIN users u ON u.id = r.processed_by_id
          WHERE r.store_id = $1 AND r."timestamp" >= $2 AND r."timestamp" < $3
            AND DATE(r."timestamp") = DATE(sa."timestamp")
          ORDER BY r.id`,
        [storeId, from.toISOString(), to.toISOString()],
    );

    const discounts = discountLimitPercent === null ? { rows: [] as any[] } : await db.query(
        `SELECT sa.transaction_id AS sale_id, sa.discount, sa.subtotal, sa.attended_by
           FROM sales sa
          WHERE sa.store_id = $1 AND sa."timestamp" >= $2 AND sa."timestamp" < $3
            AND sa.fulfillment_status IS DISTINCT FROM 'cancelled'
            AND sa.discount > 0 AND sa.subtotal > 0
            AND (sa.discount / sa.subtotal) * 100 >= $4
            AND NOT EXISTS (
                SELECT 1 FROM override_authorizations oa
                 WHERE oa.store_id = $1 AND oa.action = 'discount'
                   AND oa.created_at BETWEEN sa."timestamp" - INTERVAL '5 minutes'
                                         AND sa."timestamp" + INTERVAL '5 minutes'
            )
          ORDER BY sa.transaction_id`,
        [storeId, from.toISOString(), to.toISOString(), discountLimitPercent],
    );

    const shortTills = await db.query(
        `SELECT opened_by, opened_by_id, COUNT(*) AS times, COALESCE(SUM(variance), 0) AS total
           FROM cash_sessions
          WHERE store_id = $1 AND status = 'closed' AND opened_at >= $2 AND opened_at < $3
            AND variance IS NOT NULL AND variance < -$4::numeric
          GROUP BY opened_by, opened_by_id
         HAVING COUNT(*) >= 2
          ORDER BY opened_by_id NULLS LAST`,
        [storeId, from.toISOString(), to.toISOString(), tolerance],
    );

    return {
        sameDayRefunds: sameDay.rows.map((r: any) => ({
            saleId: String(r.sale_id), refundId: String(r.refund_id), amount: num(r.amount),
            soldAt: new Date(r.sold_at).toISOString(), refundedAt: new Date(r.refunded_at).toISOString(),
            processedBy: r.processed_by ?? null,
        })),
        unauthorizedDiscounts: discounts.rows.map((r: any) => ({
            saleId: String(r.sale_id), discount: num(r.discount), subtotal: num(r.subtotal),
            attendedBy: r.attended_by ?? null,
        })),
        repeatShortTills: shortTills.rows.map((r: any) => ({
            openedBy: String(r.opened_by ?? ''), openedById: r.opened_by_id ?? null,
            times: num(r.times), total: num(r.total),
        })),
    };
};

/* ------------------------------ other stores ----------------------------- */

/**
 * The other shops this user may move stock to.
 *
 * A "branch" in SalePilot is another store under the same owner, so a transfer
 * is between two store_ids — which is also why it is two writes in one
 * transaction rather than a column update.
 */
export const loadSiblingStores = async (storeId: string, userId: string) => {
    const { rows } = await db.query(
        `SELECT s.id, s.name
           FROM stores s
          WHERE s.id <> $1
            AND s.owner_id = (SELECT owner_id FROM stores WHERE id = $1)
            AND s.owner_id IS NOT NULL
            AND s.owner_id = $2
            AND COALESCE(s.status, 'active') = 'active'
          ORDER BY s.name, s.id`,
        [storeId, userId],
    );
    return rows.map((r: any) => ({ id: String(r.id), name: String(r.name ?? '') }));
};

export const findSiblingProduct = async (targetStoreId: string, sku: string, name: string) => {
    const { rows } = await db.query(
        `SELECT id, name, sku, stock FROM products
          WHERE store_id = $1 AND (LOWER(sku) = LOWER($2) OR LOWER(name) = LOWER($3))
          ORDER BY CASE WHEN LOWER(sku) = LOWER($2) THEN 0 ELSE 1 END, id
          LIMIT 1`,
        [targetStoreId, sku, name],
    );
    return rows.length
        ? { id: String(rows[0].id), name: String(rows[0].name), sku: String(rows[0].sku), stock: num(rows[0].stock) }
        : null;
};

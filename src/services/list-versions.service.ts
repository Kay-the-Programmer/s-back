/**
 * "Has this list changed since I downloaded it?"
 *
 * Every device keeps the shop's lists. Before this the only way to know whether
 * a copy was still good was to download it again, so opening the app, and every
 * save, read the whole shop from the database. Now each list has a version, and
 * a device downloads only the lists whose version moved.
 *
 * Versions come from `shop_changes`, which triggers keep (migration 0015).
 */
import crypto from 'crypto';
import fs from 'fs';
import express from 'express';
import db from '../db_client';
import { BUSINESS_TZ } from '../utils/businessTime';

/**
 * The tables each list is read from. A list that gains a JOIN must gain the
 * table here, and the table a trigger, or devices keep the old answer.
 */
export const LIST_TABLES = {
    settings: ['store_settings', 'stores'],
    products: ['products'],
    categories: ['categories'],
    customers: ['customers'],
    suppliers: ['suppliers'],
    sales: ['sales', 'sale_items', 'payments', 'returns', 'products', 'customers', 'store_settings'],
    returns: ['returns', 'return_items'],
    purchaseOrders: ['purchase_orders', 'purchase_order_items'],
    accounts: ['accounts'],
    journalEntries: ['journal_entries', 'journal_entry_lines'],
    supplierInvoices: ['supplier_invoices', 'supplier_payments'],
    users: ['users', 'stores'],
    auditLogs: ['audit_logs'],
    stockTake: ['stock_takes', 'stock_take_items'],
    expenses: ['expenses'],
    recurringExpenses: ['recurring_expenses'],
} as const;

export type ListName = keyof typeof LIST_TABLES;

/** A new build may send a list in a new shape, so it starts every version afresh. */
const BUILD = String(fs.statSync(__filename).mtimeMs);

/** And so does a new day: whatever goes wrong, no copy outlives the day. */
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TZ }).format(new Date());

const digest = (...parts: string[]) => crypto.createHash('sha1').update(parts.join('\n')).digest('hex').slice(0, 20);

/** The superadmin's user list is every user on the platform, not one shop's. */
const isTracked = (list: ListName, role?: string) => !(list === 'users' && role === 'superadmin');

/** The version of each list, for one shop and role. One small indexed read. */
export const listVersions = async (storeId: string, role = ''): Promise<Partial<Record<ListName, string>>> => {
    const { rows } = await db.query(
        'SELECT table_name, SUM(n)::text AS n FROM shop_changes WHERE shop_id = $1 GROUP BY table_name',
        [storeId],
    );
    const count = new Map<string, string>(rows.map((r: any) => [r.table_name, r.n]));
    const day = today();
    const out: Partial<Record<ListName, string>> = {};
    for (const list of Object.keys(LIST_TABLES) as ListName[]) {
        if (!isTracked(list, role)) continue;
        out[list] = digest(BUILD, day, storeId, role, list, ...LIST_TABLES[list].map(t => count.get(t) ?? '0'));
    }
    return out;
};

/**
 * Answer "not modified" (304) when the caller already holds this exact answer,
 * without running the list's query. Goes after the permission checks.
 *
 * The version is read BEFORE the list. The other way round, a change landing
 * between the two would be labelled as already included.
 */
export const revalidate = (list: ListName): express.RequestHandler => async (req, res, next) => {
    const storeId = req.tenant?.storeId || req.user?.currentStoreId;
    if (!storeId || !isTracked(list, req.user?.role)) return next();
    try {
        const version = (await listVersions(storeId, req.user?.role))[list]!;
        // Per user and address: filters change the answer, and some lists show
        // a person only their own rows.
        res.setHeader('ETag', `W/"${digest(version, req.user!.id, req.originalUrl)}"`);
        res.setHeader('Cache-Control', 'private, no-cache');
        if (req.fresh) return res.status(304).end();
    } catch (err: any) {
        // Only a shortcut: without it the list is simply read.
        console.error('[list-versions] could not read versions:', err?.message);
        return next();
    }
    // An error must not be remembered as the list.
    const json = res.json.bind(res);
    res.json = (body: any) => {
        if (res.statusCode >= 300) {
            res.removeHeader('ETag');
            res.setHeader('Cache-Control', 'no-store');
        }
        return json(body);
    };
    next();
};

/** Fold each shop's rows into one per table, keeping the sum, and drop deleted shops'. */
export const compactShopChanges = async (): Promise<void> => {
    await db.query(`
        WITH folded AS (
            DELETE FROM shop_changes
             WHERE (shop_id, table_name) IN (
                   SELECT shop_id, table_name FROM shop_changes GROUP BY 1, 2 HAVING COUNT(*) > 1)
            RETURNING shop_id, table_name, n
        )
        INSERT INTO shop_changes (shop_id, table_name, n)
        SELECT shop_id, table_name, SUM(n) FROM folded GROUP BY 1, 2
    `);
    await db.query('DELETE FROM shop_changes c WHERE NOT EXISTS (SELECT 1 FROM stores s WHERE s.id = c.shop_id)');
};

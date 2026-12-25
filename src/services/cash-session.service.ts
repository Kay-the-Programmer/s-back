import db from '../db_client';
import { SessionTotals, num } from './cash-math';
import { isCashMethod, isMoneyMethod } from './payment-methods';
import { roleHasPermission, Role } from '../auth/rbac';
import { generateId } from '../utils/helpers';

// The arithmetic lives in ./cash-math, which imports no database. Re-exported
// here so callers have one place to reach for the till.
export { computeExpectedCash, computeVariance } from './cash-math';
export type { SessionTotals } from './cash-math';

/**
 * The till: what a cash drawer should hold, and what it actually holds.
 *
 * A POS that only records sales cannot answer the question an owner asks at the
 * end of the day — "is my cash right?". Answering it needs three things this
 * module provides: a declared opening float, every non-sale movement of money
 * across the drawer, and a closing count checked against what the books expect.
 *
 * The arithmetic is deliberately separated from the queries. It is the part
 * that must be right, and it is the part worth testing without a database.
 */

/**
 * Add up everything that happened at one till.
 *
 * What counts as cash is the ONE rule in services/payment-methods, the same
 * the ledger posts by: "Cash", "CASH" and "cash" are the drawer; a cheque, a
 * card machine or a bank transfer is not. It used to be a method spelled
 * exactly "cash", so the till and Cash on Hand never agreed.
 *
 * A refund's cash is only the part that left the drawer: not the share of it
 * that went back to store credit, and not what was settled in replacement
 * goods on an exchange (`exchange_credit_applied`). An "original method"
 * refund pays back each tender in proportion, so only the cash share counts.
 * Cancelling a paid sale gives its money back the same way, and counts the same.
 *
 * Money belongs to the till that handled it: a payment to the one that took
 * it, a refund or cancellation to the one that paid it out. Never to the till
 * the sale was first rung up on, which may have closed weeks before.
 */
export const loadSessionTotals = async (
    sessionId: string,
    storeId: string,
): Promise<SessionTotals> => {
    const [session, pays, refunds, movements] = await Promise.all([
        db.query(
            'SELECT opening_float FROM cash_sessions WHERE id = $1 AND store_id = $2',
            [sessionId, storeId],
        ),
        db.query(
            `SELECT p.method, COALESCE(SUM(p.amount), 0) AS total
               FROM payments p
              WHERE p.cash_session_id = $1
                AND p.store_id = $2
              GROUP BY p.method`,
            [sessionId, storeId],
        ),
        db.query(
            `SELECT r.refund_method,
                    r.refund_amount - r.store_credit_restored - r.exchange_credit_applied AS out_amount,
                    (SELECT json_agg(json_build_object('method', p.method, 'amount', p.amount))
                       FROM payments p WHERE p.sale_id = r.original_sale_id AND p.store_id = r.store_id) AS pays
               FROM returns r
              WHERE r.cash_session_id = $1
                AND r.store_id = $2
             UNION ALL
             SELECT 'original_method', c.money,
                    (SELECT json_agg(json_build_object('method', p.method, 'amount', p.amount))
                       FROM payments p WHERE p.sale_id = c.sale_id AND p.store_id = c.store_id)
               FROM sale_cancellations c
              WHERE c.cash_session_id = $1
                AND c.store_id = $2
                AND c.money > 0`,
            [sessionId, storeId],
        ),
        db.query(
            `SELECT
                COALESCE(SUM(amount) FILTER (WHERE type = 'pay_in'), 0)  AS pay_ins,
                COALESCE(SUM(amount) FILTER (WHERE type = 'pay_out'), 0) AS pay_outs
               FROM cash_movements
              WHERE session_id = $1 AND store_id = $2`,
            [sessionId, storeId],
        ),
    ]);

    const cashSales = pays.rows
        .filter((r: any) => isCashMethod(r.method))
        .reduce((a: number, r: any) => a + num(r.total), 0);

    let cashRefunds = 0;
    for (const r of refunds.rows) {
        const out = Math.max(0, num(r.out_amount));
        const method = String(r.refund_method || '');
        if (!isMoneyMethod(method)) continue;
        if (method === 'original_method') {
            const ps: any[] = Array.isArray(r.pays) ? r.pays : [];
            const all = ps.reduce((a, p) => a + num(p.amount), 0);
            const cash = ps.filter(p => isCashMethod(p.method)).reduce((a, p) => a + num(p.amount), 0);
            cashRefunds += all > 0 ? out * (cash / all) : out;
        } else if (isCashMethod(method)) {
            cashRefunds += out;
        }
    }

    return {
        openingFloat: num(session.rows[0]?.opening_float),
        cashSales,
        cashRefunds,
        payIns: num(movements.rows[0]?.pay_ins),
        payOuts: num(movements.rows[0]?.pay_outs),
    };
};

/**
 * Takings at this till broken down by how they were paid.
 *
 * The non-cash rows do not affect the drawer, but they are what makes an X or Z
 * report a shift summary rather than just a cash count — an owner reading it
 * wants the day's trade, not only the notes in the tray.
 */
export const loadTenderBreakdown = async (
    sessionId: string,
    storeId: string,
): Promise<Array<{ method: string; amount: number; count: number }>> => {
    const { rows } = await db.query(
        `SELECT p.method,
                COALESCE(SUM(p.amount), 0) AS amount,
                COUNT(*)                   AS count
           FROM payments p
          WHERE p.cash_session_id = $1 AND p.store_id = $2
          GROUP BY p.method
          ORDER BY amount DESC`,
        [sessionId, storeId],
    );
    return rows.map(r => ({
        method: String(r.method),
        amount: num(r.amount),
        count: Number(r.count) || 0,
    }));
};

/** How much trade passed through the till, for the report header. */
export const loadSaleCounts = async (
    sessionId: string,
    storeId: string,
): Promise<{ sales: number; returns: number; grossSales: number; noSaleOpens: number }> => {
    const [sales, returns, noSales] = await Promise.all([
        db.query(
            `SELECT COUNT(*) AS count, COALESCE(SUM(total), 0) AS gross
               FROM sales WHERE cash_session_id = $1 AND store_id = $2`,
            [sessionId, storeId],
        ),
        db.query(
            'SELECT COUNT(*) AS count FROM returns WHERE cash_session_id = $1 AND store_id = $2',
            [sessionId, storeId],
        ),
        // Worth a line on the Z report: a drawer opened repeatedly without a
        // sale is the pattern this whole record exists to make visible.
        db.query(
            `SELECT COUNT(*) AS count FROM cash_movements
               WHERE session_id = $1 AND store_id = $2 AND type = 'no_sale'`,
            [sessionId, storeId],
        ),
    ]);
    return {
        sales: Number(sales.rows[0]?.count) || 0,
        returns: Number(returns.rows[0]?.count) || 0,
        grossSales: num(sales.rows[0]?.gross),
        noSaleOpens: Number(noSales.rows[0]?.count) || 0,
    };
};

/**
 * The till this user currently has open, if any.
 *
 * Used on every sale to stamp the transaction, so it is kept to a single
 * indexed lookup — a sale must not get slower because tills exist.
 */
export const findOpenSessionId = async (
    storeId: string,
    userId: string | undefined,
): Promise<string | null> => {
    if (!userId) return null;
    try {
        const { rows } = await db.query(
            `SELECT id FROM cash_sessions
              WHERE store_id = $1 AND opened_by_id = $2 AND status = 'open'
              LIMIT 1`,
            [storeId, userId],
        );
        return rows[0]?.id ?? null;
    } catch {
        // A till is bookkeeping, not a precondition for trading. If this lookup
        // fails the sale must still go through, unattributed.
        return null;
    }
};

/** A shop that opened a till this recently is one that counts its drawers. */
const USES_TILLS = "INTERVAL '60 days'";

/**
 * The till a transaction belongs to, opening one if a cashier took cash
 * without doing so.
 *
 * Cash taken with no till open used to belong to nobody: it was in the sales
 * and in the drawer, and no count at the end of the day ever asked for it.
 * Refusing the sale is not the answer, as a till that was offline has already
 * given the goods away, so the server opens the till itself with no float.
 * The cashier still sees it as not open; when they open it, that is the till
 * they get, with the cash already taken in it.
 *
 * Only in shops that use tills, and never for a manager, who is not counted.
 */
export const tillFor = async (
    storeId: string,
    user: { id?: string; name?: string; role?: string } | null | undefined,
    tookCash: boolean,
): Promise<string | null> => {
    const open = await findOpenSessionId(storeId, user?.id);
    if (open || !tookCash || !user?.id || roleHasPermission(user.role as Role, 'cash:manage')) return open;
    try {
        await db.query(
            `INSERT INTO cash_sessions (id, store_id, opened_by, opened_by_id, opened_at, opening_float, status, auto_opened)
             SELECT $1, $2, $3, $4, NOW(), 0, 'open', TRUE
              WHERE EXISTS (SELECT 1 FROM cash_sessions
                             WHERE store_id = $2 AND NOT auto_opened AND opened_at > NOW() - ${USES_TILLS})
             ON CONFLICT DO NOTHING`,
            [generateId('TILL'), storeId, user.name || 'Unknown', user.id],
        );
    } catch (e: any) {
        // Bookkeeping never stops a sale.
        console.error('Could not open a till for a cash sale:', e?.message);
    }
    return findOpenSessionId(storeId, user.id);
};

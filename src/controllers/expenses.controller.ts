import { requiresOverride } from '../services/override-rules';
import { canSelfAuthorize, consumeOverride, loadThresholds, OverrideError } from '../services/override.service';
import express from 'express';
import db from '../db_client';
import { Expense } from '../types';
import { generateId, toCamelCase } from '../utils/helpers';
import { auditService } from '../services/audit.service';
import { accountingService, sendIfBooksLocked } from '../services/accounting.service';
import { roleHasPermission, Role } from '../auth/rbac';

/**
 * Expense accounts the system posts to itself: cost of goods sold from sales,
 * and stock write-offs from adjustments. A manual expense charged there would
 * quietly distort the gross margin, so they are not offered and not accepted.
 */
const SYSTEM_EXPENSE_SUB_TYPES = ['cogs', 'inventory_adjustment'];

/**
 * Callers holding `expenses:manage` (admin) see the whole store's expenses.
 * Everyone else who may reach these routes holds only `expenses:record`, and
 * sees exactly the expenses they recorded — enforced here, in the queries, so
 * it can't be bypassed by hitting an endpoint directly.
 */
/**
 * Accounts an expense can be paid from — mirrors the web expense form
 * (components/expenses-app/ExpenseForm.tsx): cash, or on account.
 */
// Ways an expense can be paid: cash, mobile money, bank, or a bill for later.
const PAYMENT_SUB_TYPES = ['cash', 'mobile_money', 'bank', 'accounts_payable'];

/**
 * Check the two accounts an expense posts to. Returns them, or the reason they
 * are refused. The ONE check — creating, editing and scheduling an expense all
 * use it, so editing is no longer a way round what creating refuses (an edit
 * used to accept Dr Revenue / Cr Inventory).
 *
 * Both must belong to this store; the charge must be an expense account the
 * system does not fill in itself; the payment must come from money or go on
 * account to a supplier.
 */
export const checkExpenseAccounts = async (
    q: { query: (t: string, p?: any[]) => Promise<any> },
    storeId: string,
    expenseAccountId: unknown,
    paymentAccountId: unknown,
): Promise<{ ok: true; expenseAccount: any; paymentAccount: any } | { ok: false; message: string }> => {
    if (typeof expenseAccountId !== 'string' || typeof paymentAccountId !== 'string') {
        return { ok: false, message: 'Pick what the expense is for and how it was paid.' };
    }
    const accounts = await q.query(
        `SELECT id, name, type, sub_type FROM accounts WHERE store_id = $1 AND id = ANY($2::text[])`,
        [storeId, [expenseAccountId, paymentAccountId]],
    );
    const byId = new Map<string, any>(accounts.rows.map((r: any) => [r.id, r]));
    const expenseAccount = byId.get(expenseAccountId);
    const paymentAccount = byId.get(paymentAccountId);
    if (!expenseAccount || expenseAccount.type !== 'expense') {
        return { ok: false, message: 'Unknown or invalid expense account.' };
    }
    if (expenseAccount.sub_type && SYSTEM_EXPENSE_SUB_TYPES.includes(expenseAccount.sub_type)) {
        return { ok: false, message: `${expenseAccount.name} is filled in automatically from sales and stock changes. Pick the category this cost belongs to, e.g. Utilities or Shop Supplies.` };
    }
    if (!paymentAccount || !paymentAccount.sub_type || !PAYMENT_SUB_TYPES.includes(paymentAccount.sub_type)) {
        return { ok: false, message: 'Unknown or invalid payment account.' };
    }
    return { ok: true, expenseAccount, paymentAccount };
};

/**
 * Expenses taken on account and not yet paid. The one definition of "still
 * owed", shared by the list and by the books check. Needs `expenses` unaliased.
 */
export const UNPAID_EXPENSE_SQL = `settled_on IS NULL AND payment_account_id IN
    (SELECT a.id FROM accounts a WHERE a.store_id = expenses.store_id AND a.sub_type = 'accounts_payable')`;

const ownExpensesOnly = (req: express.Request): string | null =>
    roleHasPermission(req.user?.role as Role | undefined, 'expenses:manage')
        ? null
        : (req.user?.id ?? 'unknown');

// --- Expenses ---
export const getExpenses = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = (req as any).tenant?.storeId;
        if (!storeId) return res.status(400).json({ message: 'No active store selected.' });

        const { startDate, endDate, category, search, unpaid, limit, offset } = req.query as {
            startDate?: string,
            endDate?: string,
            category?: string,
            search?: string,
            unpaid?: string,
            limit?: string,
            offset?: string
        };

        const restrictTo = ownExpensesOnly(req);

        let query = 'SELECT * FROM expenses WHERE store_id = $1';
        const params: any[] = [storeId];
        let paramIndex = 2;

        if (restrictTo) {
            query += ` AND created_by = $${paramIndex++}`;
            params.push(restrictTo);
        }

        if (startDate) {
            query += ` AND date >= $${paramIndex++}`;
            params.push(startDate);
        }

        if (endDate) {
            query += ` AND date <= $${paramIndex++}`;
            params.push(endDate);
        }

        if (category) {
            query += ` AND category = $${paramIndex++}`;
            params.push(category);
        }

        if (search) {
            query += ` AND (description ILIKE $${paramIndex} OR reference ILIKE $${paramIndex})`;
            params.push(`%${search}%`);
            paramIndex++;
        }

        if (unpaid === 'true') query += ` AND ${UNPAID_EXPENSE_SQL}`;

        query += ' ORDER BY date DESC';

        if (limit) {
            query += ` LIMIT $${paramIndex++}`;
            params.push(parseInt(limit, 10));
        }

        if (offset) {
            query += ` OFFSET $${paramIndex++}`;
            params.push(parseInt(offset, 10));
        }

        const result = await db.query(query, params);

        // Also get total count and total amount for the filtered set
        let totalCount = result.rowCount;
        let totalAmount = 0;

        let countQuery = 'SELECT COUNT(*), COALESCE(SUM(amount), 0) as total_amount FROM expenses WHERE store_id = $1';
        const countParams: any[] = [storeId];
        let countParamIndex = 2;

        if (restrictTo) {
            countQuery += ` AND created_by = $${countParamIndex++}`;
            countParams.push(restrictTo);
        }

        if (startDate) {
            countQuery += ` AND date >= $${countParamIndex++}`;
            countParams.push(startDate);
        }
        if (endDate) {
            countQuery += ` AND date <= $${countParamIndex++}`;
            countParams.push(endDate);
        }
        if (category) {
            countQuery += ` AND category = $${countParamIndex++}`;
            countParams.push(category);
        }
        if (search) {
            countQuery += ` AND (description ILIKE $${countParamIndex} OR reference ILIKE $${countParamIndex})`;
            countParams.push(`%${search}%`);
        }

        if (unpaid === 'true') countQuery += ` AND ${UNPAID_EXPENSE_SQL}`;

        const countResult = await db.query(countQuery, countParams);
        totalCount = parseInt(countResult.rows[0].count, 10);
        totalAmount = parseFloat(countResult.rows[0].total_amount);

        res.status(200).json({
            items: toCamelCase(result.rows),
            totalCount,
            totalAmount
        });
    } catch (error) {
        console.error('Error fetching expenses:', error);
        res.status(500).json({ message: 'Error fetching expenses' });
    }
};

export const getExpenseById = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;
    try {
        const storeId = (req as any).tenant?.storeId;
        if (!storeId) return res.status(400).json({ message: 'No active store selected.' });

        const restrictTo = ownExpensesOnly(req);
        const result = await db.query(
            restrictTo
                ? 'SELECT * FROM expenses WHERE id = $1 AND store_id = $2 AND created_by = $3'
                : 'SELECT * FROM expenses WHERE id = $1 AND store_id = $2',
            restrictTo ? [id, storeId, restrictTo] : [id, storeId]
        );
        if (result.rowCount === 0) {
            // Someone else's expense reads as "not found" — no existence leak.
            return res.status(404).json({ message: 'Expense not found' });
        }
        res.status(200).json(toCamelCase(result.rows[0]));
    } catch (error) {
        console.error('Error fetching expense:', error);
        res.status(500).json({ message: 'Error fetching expense' });
    }
};

/**
 * The accounts a recording form may offer: expense categories to charge, and
 * the asset accounts (cash / bank / mobile money) an expense can be paid from.
 *
 * Exists so recording an expense doesn't require access to the chart of
 * accounts — staff hold `expenses:record`, not `accounting:manage`.
 */
export const getExpenseAccountOptions = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = (req as any).tenant?.storeId;
        if (!storeId) return res.status(400).json({ message: 'No active store selected.' });

        // The everyday categories (Utilities, Salaries, ...) must exist to be picked.
        await accountingService.ensureCoreAccounts(storeId);
        const result = await db.query(
            `SELECT id, name, number, type, sub_type FROM accounts
             WHERE store_id = $1 AND (type = 'expense' OR sub_type = ANY($2::text[]))
             ORDER BY number`,
            [storeId, PAYMENT_SUB_TYPES]
        );
        const rows = toCamelCase(result.rows) as
            { id: string; name: string; number: string; type: string; subType: string | null }[];
        res.status(200).json({
            expenseAccounts: rows.filter(a => a.type === 'expense' && !(a.subType && SYSTEM_EXPENSE_SUB_TYPES.includes(a.subType))),
            // Same set the web expense form offers: pay in cash, or put it on
            // account. Receivables and inventory are assets but not ways to pay.
            paymentAccounts: rows.filter(a => a.subType && PAYMENT_SUB_TYPES.includes(a.subType)),
        });
    } catch (error) {
        console.error('Error fetching expense account options:', error);
        res.status(500).json({ message: 'Error fetching accounts' });
    }
};

export const createExpense = async (req: express.Request, res: express.Response) => {
    const { date, description, amount, expenseAccountId, expenseAccountName, paymentAccountId, paymentAccountName, category, reference } = req.body;
    // The store's own tender name (CASH / AIRTEL / MTN …), recorded alongside
    // the GL account the money is posted against. Optional: older clients and
    // the recurring-expense job don't send it.
    const paymentMethod = typeof req.body?.paymentMethod === 'string' && req.body.paymentMethod.trim()
        ? req.body.paymentMethod.trim()
        : null;

    if (!date || !description || !amount || !expenseAccountId || !paymentAccountId) {
        return res.status(400).json({ message: 'Missing required fields' });
    }

    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
        return res.status(400).json({ message: 'Amount must be a positive number.' });
    }

    const id = generateId('exp');
    const userId = req.user?.id || 'unknown';
    const client = await (db as any)._pool.connect();

    try {
        const storeId = (req as any).tenant?.storeId;
        if (!storeId) return res.status(400).json({ message: 'No active store selected.' });

        // Both accounts must belong to this store and be of the right kind.
        // This route is no longer admin-only, so the posted account ids can't be
        // taken on trust: without this a caller could charge any account in the
        // ledger, or another store's.
        const checked = await checkExpenseAccounts(client, storeId, expenseAccountId, paymentAccountId);
        if (!checked.ok) return res.status(400).json({ message: checked.message });
        const { expenseAccount, paymentAccount } = checked;
        // Names come from the ledger, not the request — a client can't relabel
        // an account by posting a different name alongside the id.
        // Money taken out of the business to pay for something is a pay-out,
        // whichever screen it is typed on: the same limit applies. Owing a
        // supplier takes nothing out, so that needs nobody.
        if (paymentAccount.sub_type !== 'accounts_payable' && !canSelfAuthorize(req.user?.role)
            && requiresOverride('pay_out', numericAmount, await loadThresholds(storeId))) {
            try {
                const { authorizedBy } = await consumeOverride({
                    overrideId: req.body?.overrideId, storeId, action: 'pay_out', amount: numericAmount,
                });
                await auditService.log(req.user!, 'Pay Out Override Used', `Expense of ${numericAmount.toFixed(2)} (${String(description).slice(0, 120)}), approved by ${authorizedBy}`);
            } catch (e) {
                if (!(e instanceof OverrideError)) throw e;
                return res.status(403).json({ message: e.message, requiresOverride: 'pay_out', amount: numericAmount });
            }
        }
        const chargedTo = expenseAccount.name ?? expenseAccountName;
        const paidFrom = paymentAccount.name ?? paymentAccountName;

        await client.query('BEGIN');

        // Insert expense record
        const result = await client.query(
            `INSERT INTO expenses (id, store_id, date, description, amount, expense_account_id, expense_account_name, payment_account_id, payment_account_name, category, reference, created_by, payment_method)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
            [id, storeId, date, description, numericAmount, expenseAccountId, chargedTo, paymentAccountId, paidFrom, category, reference, userId, paymentMethod]
        );

        // Record the expense in the accounting system via journal entry
        await accountingService.recordExpense({
            id,
            date,
            description,
            amount: numericAmount,
            expenseAccountId,
            expenseAccountName: chargedTo,
            paymentAccountId,
            paymentAccountName: paidFrom,
            category,
            reference,
            createdBy: userId,
            createdAt: new Date().toISOString()
        }, client, storeId);

        await client.query('COMMIT');

        auditService.log(req.user!, 'Expense Created', `Expense: ${description} - Amount: ${amount}`);
        res.status(201).json(toCamelCase(result.rows[0]));
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error creating expense:', error);
        if (sendIfBooksLocked(res, error)) return;
        res.status(500).json({ message: 'Error creating expense' });
    } finally {
        client.release();
    }
};

const CLEAR_SETTLEMENT = 'settled_on = NULL, settled_account_id = NULL, settled_account_name = NULL, settled_method = NULL, settled_by = NULL';

/** Does one thing to a locked expense of this store, in a transaction. */
const withLockedExpense = async (
    req: express.Request,
    res: express.Response,
    failure: string,
    work: (client: any, storeId: string, expense: any) => Promise<{ status: number; body: any; log?: [string, string] }>,
) => {
    const storeId = (req as any).tenant?.storeId;
    if (!storeId) return res.status(400).json({ message: 'No active store selected.' });
    const client = await (db as any)._pool.connect();
    try {
        await client.query('BEGIN');
        const found = await client.query(
            `SELECT *, to_char(date, 'YYYY-MM-DD') AS day FROM expenses WHERE id = $1 AND store_id = $2 FOR UPDATE`,
            [req.params.id, storeId],
        );
        const out = found.rowCount === 0
            ? { status: 404, body: { message: 'Expense not found' } }
            : await work(client, storeId, toCamelCase(found.rows[0]));
        await client.query(out.status < 300 ? 'COMMIT' : 'ROLLBACK');
        if (out.status < 300 && 'log' in out && out.log) auditService.log(req.user!, out.log[0], out.log[1]);
        res.status(out.status).json(out.body);
    } catch (error) {
        await client.query('ROLLBACK');
        console.error(failure, error);
        if (sendIfBooksLocked(res, error)) return;
        res.status(500).json({ message: failure });
    } finally {
        client.release();
    }
};

/** POST /expenses/:id/payment { date, paymentAccountId, paymentMethod } — a pay-later expense has now been paid. */
export const payExpense = (req: express.Request, res: express.Response) =>
    withLockedExpense(req, res, 'Could not mark the expense as paid.', async (client, storeId, expense) => {
        const { date, paymentAccountId, paymentMethod } = req.body ?? {};
        const refuse = (status: number, message: string) => ({ status, body: { message } });

        const accounts = (await client.query(
            'SELECT id, name, sub_type FROM accounts WHERE store_id = $1 AND id = ANY($2::text[])',
            [storeId, [expense.paymentAccountId, String(paymentAccountId ?? '')]],
        )).rows;
        if (accounts.find((a: any) => a.id === expense.paymentAccountId)?.sub_type !== 'accounts_payable') {
            return refuse(400, 'This expense was paid when it was recorded.');
        }
        // The row is locked, so a second tap finds the first one's payment here.
        if (expense.settledOn) return refuse(409, 'This expense is already marked as paid.');

        const from = accounts.find((a: any) => a.id === paymentAccountId);
        if (!from || !['cash', 'mobile_money', 'bank'].includes(from.sub_type)) return refuse(400, 'Pick how it was paid.');
        if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) {
            return refuse(400, 'Pick the date it was paid.');
        }
        if (date < expense.day) return refuse(400, 'It cannot be paid before the day it was spent.');
        // A day's grace: the shop's "today" can be ahead of the server's.
        if (Date.parse(date) > Date.now() + 24 * 60 * 60 * 1000) return refuse(400, 'The date it was paid cannot be in the future.');

        const method = typeof paymentMethod === 'string' && paymentMethod.trim() ? paymentMethod.trim() : null;
        const row = (await client.query(
            `UPDATE expenses SET settled_on = $3, settled_account_id = $4, settled_account_name = $5, settled_method = $6, settled_by = $7
              WHERE id = $1 AND store_id = $2 RETURNING *`,
            [expense.id, storeId, date, from.id, from.name, method, req.user?.id ?? 'unknown'],
        )).rows[0];
        // The day as sent: a DATE read back can shift with the timezone.
        await accountingService.recordExpensePayment({ ...(toCamelCase(row) as any), settledOn: date }, client, storeId);
        return { status: 200, body: toCamelCase(row), log: ['Expense Paid', `Expense: ${expense.description} - Amount: ${expense.amount}`] };
    });

/** DELETE /expenses/:id/payment — it was marked as paid by mistake, and is still owed. */
export const unpayExpense = (req: express.Request, res: express.Response) =>
    withLockedExpense(req, res, 'Could not undo the payment.', async (client, storeId, expense) => {
        if (!expense.settledOn) return { status: 409, body: { message: 'This expense is not marked as paid.' } };
        await accountingService.reverseExpensePayment(expense, client, storeId);
        const row = (await client.query(
            `UPDATE expenses SET ${CLEAR_SETTLEMENT} WHERE id = $1 AND store_id = $2 RETURNING *`, [expense.id, storeId],
        )).rows[0];
        return { status: 200, body: toCamelCase(row), log: ['Expense Payment Undone', `Expense: ${expense.description} - Amount: ${expense.amount}`] };
    });

export const updateExpense = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;
    const { date, description, amount, expenseAccountId, expenseAccountName, paymentAccountId, paymentAccountName, category, reference } = req.body;

    const client = await (db as any)._pool.connect();

    try {
        const storeId = (req as any).tenant?.storeId;
        if (!storeId) return res.status(400).json({ message: 'No active store selected.' });

        const numericAmount = Number(amount);
        if (!date || !description || !Number.isFinite(numericAmount) || numericAmount <= 0) {
            return res.status(400).json({ message: 'An expense needs a date, a description and an amount above zero.' });
        }
        const checked = await checkExpenseAccounts(client, storeId, expenseAccountId, paymentAccountId);
        if (!checked.ok) return res.status(400).json({ message: checked.message });

        await client.query('BEGIN');

        // Get old expense to reverse its journal entry
        const oldExpenseResult = await client.query(
            'SELECT * FROM expenses WHERE id = $1 AND store_id = $2 FOR UPDATE',
            [id, storeId]
        );

        if (oldExpenseResult.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Expense not found' });
        }

        const oldExpense = toCamelCase(oldExpenseResult.rows[0]);

        // The tender follows the money. A client that names one sets it, null
        // clears it (on account), and an older client that says nothing keeps
        // it unless the expense now posts to a different account: "paid by
        // MTN" must not survive a move to Bank.
        const sentMethod = req.body.paymentMethod;
        const paymentMethod = sentMethod !== undefined
            ? (typeof sentMethod === 'string' && sentMethod.trim() ? sentMethod.trim() : null)
            : (paymentAccountId === oldExpense.paymentAccountId ? oldExpense.paymentMethod : null);

        // Reverse old journal entry
        await accountingService.reverseExpense(oldExpense, client, storeId);

        // A payment already made against it: kept while the debt it cleared is
        // unchanged, redone for a new amount, and dropped when the expense no
        // longer sits on account.
        const wasSettled = !!oldExpense.settledOn;
        const stillOnAccount = checked.paymentAccount.sub_type === 'accounts_payable';
        const redoPayment = wasSettled && (!stillOnAccount || paymentAccountId !== oldExpense.paymentAccountId
            || Math.abs(Number(oldExpense.amount) - numericAmount) >= 0.005);
        if (redoPayment) await accountingService.reverseExpensePayment(oldExpense, client, storeId);

        // Update expense record
        const result = await client.query(
            `UPDATE expenses 
             SET date = $1, description = $2, amount = $3, expense_account_id = $4, expense_account_name = $5,
                 payment_account_id = $6, payment_account_name = $7, category = $8, reference = $9,
                 payment_method = $12
             WHERE id = $10 AND store_id = $11 RETURNING *`,
            // Names from the ledger, never the request.
            [date, description, numericAmount, expenseAccountId, checked.expenseAccount.name ?? expenseAccountName, paymentAccountId, checked.paymentAccount.name ?? paymentAccountName, category, reference, id, storeId, paymentMethod]
        );

        // Record new journal entry
        await accountingService.recordExpense(toCamelCase(result.rows[0]), client, storeId);
        let saved = result.rows[0];
        if (redoPayment && stillOnAccount) {
            await accountingService.recordExpensePayment(toCamelCase(saved), client, storeId);
        } else if (redoPayment) {
            saved = (await client.query(`UPDATE expenses SET ${CLEAR_SETTLEMENT} WHERE id = $1 AND store_id = $2 RETURNING *`, [id, storeId])).rows[0];
        }

        await client.query('COMMIT');

        auditService.log(req.user!, 'Expense Updated', `Expense ID: ${id} - ${description}`);
        res.status(200).json(toCamelCase(saved));
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error updating expense:', error);
        if (sendIfBooksLocked(res, error)) return;
        res.status(500).json({ message: 'Error updating expense' });
    } finally {
        client.release();
    }
};

export const deleteExpense = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;
    const client = await (db as any)._pool.connect();

    try {
        const storeId = (req as any).tenant?.storeId;
        if (!storeId) return res.status(400).json({ message: 'No active store selected.' });

        await client.query('BEGIN');

        // Get expense to reverse its journal entry
        const expenseResult = await client.query(
            'SELECT * FROM expenses WHERE id = $1 AND store_id = $2 FOR UPDATE',
            [id, storeId]
        );

        if (expenseResult.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Expense not found' });
        }

        const expense = toCamelCase(expenseResult.rows[0]);

        // Reverse journal entry, and the later payment if it had one.
        await accountingService.reverseExpense(expense, client, storeId);
        if (expense.settledOn) await accountingService.reverseExpensePayment(expense, client, storeId);

        // Delete expense
        await client.query('DELETE FROM expenses WHERE id = $1 AND store_id = $2', [id, storeId]);

        await client.query('COMMIT');

        auditService.log(req.user!, 'Expense Deleted', `Expense ID: ${id} - ${expense.description}`);
        res.status(200).json({ message: 'Expense deleted successfully' });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error deleting expense:', error);
        if (sendIfBooksLocked(res, error)) return;
        res.status(500).json({ message: 'Error deleting expense' });
    } finally {
        client.release();
    }
};

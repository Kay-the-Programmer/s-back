import { getDayStartHour } from '../utils/dayStart';
import { dayStartIso, dayEndIso } from '../utils/businessTime';
import express from 'express';
import db from '../db_client';
import { Account, JournalEntry, SupplierInvoice, SupplierPayment, Sale, Customer } from '../types';
import { generateId, toCamelCase } from '../utils/helpers';
import { auditService } from '../services/audit.service';
import { accountingService, sendIfBooksLocked } from '../services/accounting.service';


// --- Chart of Accounts ---
export const getAccounts = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = (req as any).tenant?.storeId;
        if (!storeId) return res.status(400).json({ message: 'No active store selected.' });
        // Make sure the standard chart exists before showing it — otherwise a new
        // store (or one created before an account was added) sees gaps, e.g. no
        // Utilities account for the expense form to post to.
        await accountingService.ensureCoreAccounts(storeId);
        const result = await db.query('SELECT * FROM accounts WHERE store_id = $1 ORDER BY number', [storeId]);
        res.status(200).json(toCamelCase(result.rows));
    } catch (error) {
        res.status(500).json({ message: 'Error fetching accounts' });
    }
};
const ACCOUNT_TYPES = ['asset', 'liability', 'equity', 'revenue', 'expense'];
/** Assets and expenses grow with a debit; everything else with a credit. */
const debitNormalFor = (type: string) => type === 'asset' || type === 'expense';

export const createAccount = async (req: express.Request, res: express.Response) => {
    const { name, number, type, description } = req.body;
    if (!ACCOUNT_TYPES.includes(type)) return res.status(400).json({ message: 'Pick a type: asset, liability, equity, revenue or expense.' });
    const id = generateId('acc');
    const isDebitNormal = debitNormalFor(type);
    try {
        const storeId = (req as any).tenant?.storeId;
        if (!storeId) return res.status(400).json({ message: 'No active store selected.' });
        const result = await db.query(
            'INSERT INTO accounts (id, name, number, type, is_debit_normal, description, balance, store_id) VALUES ($1, $2, $3, $4, $5, $6, 0, $7) RETURNING *',
            [id, name, number, type, isDebitNormal, description, storeId]
        );
        auditService.log(req.user!, 'Account Created', `Account: ${name} (${number})`);
        res.status(201).json(toCamelCase(result.rows[0]));
    } catch (error) {
        if ((error as any)?.code === '23505') return res.status(409).json({ message: 'Another account already uses that number.' });
        res.status(500).json({ message: 'Error creating account' });
    }
};

/**
 * Renaming and re-describing an account is always fine. Two things are not:
 *  - changing the TYPE of an account that already has postings: every figure
 *    in it would silently change side (an expense becoming revenue), and the
 *    account's normal balance with it;
 *  - renumbering a SYSTEM account (one the books post to by itself): the
 *    standard number is how a store's chart is completed, and renumbering
 *    one led to a second account of the same kind being created beside it.
 * Retyping an unused account also sets its normal side, which used to stay as
 * it was — an "expense" that grew with credits.
 */
export const updateAccount = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;
    const { name, number, type, description } = req.body;
    try {
        const storeId = (req as any).tenant?.storeId;
        if (!storeId) return res.status(400).json({ message: 'No active store selected.' });
        const cur = await db.query('SELECT * FROM accounts WHERE id = $1 AND store_id = $2', [id, storeId]);
        if (cur.rowCount === 0) return res.status(404).json({ message: 'Account not found' });
        const acc = cur.rows[0];
        const nextType = type ?? acc.type;
        const nextNumber = number ?? acc.number;
        if (!ACCOUNT_TYPES.includes(nextType)) return res.status(400).json({ message: 'Pick a type: asset, liability, equity, revenue or expense.' });
        if (nextType !== acc.type) {
            const used = await db.query('SELECT 1 FROM journal_entry_lines WHERE account_id = $1 AND store_id = $2 LIMIT 1', [id, storeId]);
            if (used.rowCount) {
                return res.status(400).json({ message: `${acc.name} already has entries, so its type cannot change. Create a new account of the right type and move the balance with a journal.`, code: 'ACCOUNT_TYPE_LOCKED' });
            }
            if (acc.sub_type) return res.status(400).json({ message: `${acc.name} is a system account; its type is fixed.`, code: 'ACCOUNT_TYPE_LOCKED' });
        }
        if (String(nextNumber) !== String(acc.number) && acc.sub_type) {
            return res.status(400).json({ message: `${acc.name} is a system account; its number is fixed. You can still rename it.`, code: 'SYSTEM_ACCOUNT_NUMBER' });
        }
        const result = await db.query(
            'UPDATE accounts SET name=$1, number=$2, type=$3, description=$4, is_debit_normal=$5 WHERE id=$6 AND store_id=$7 RETURNING *',
            // The normal side only follows a change of type: Owner's Drawings is
            // equity that grows with debits, and a rename must not flip it.
            [name ?? acc.name, nextNumber, nextType, description ?? acc.description, nextType !== acc.type ? debitNormalFor(nextType) : acc.is_debit_normal, id, storeId]
        );
        auditService.log(req.user!, 'Account Updated', `Account: ${name} (${number})`);
        res.status(200).json(toCamelCase(result.rows[0]));
    } catch (error) {
        if ((error as any)?.code === '23505') return res.status(409).json({ message: 'Another account already uses that number.' });
        res.status(500).json({ message: 'Error updating account' });
    }
};
export const deleteAccount = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;
    try {
        const storeId = (req as any).tenant?.storeId;
        if (!storeId) return res.status(400).json({ message: 'No active store selected.' });
        const result = await db.query('DELETE FROM accounts WHERE id=$1 AND store_id=$2 RETURNING name, number', [id, storeId]);
        if (result.rowCount === 0) return res.status(404).json({ message: 'Account not found' });
        auditService.log(req.user!, 'Account Deleted', `Account: ${result.rows[0].name} (${result.rows[0].number})`);
        res.status(200).json({ message: 'Account deleted' });
    } catch (error) {
        res.status(500).json({ message: 'Cannot delete account, it may be in use.' });
    }
};

/**
 * Accounts a manual entry must not touch, because each is kept in step with
 * its own records: customer balances (Receivables), supplier bills (Payables),
 * stock on hand (Inventory) and customers' store credit. A manual posting to
 * any of them makes the books disagree with those records with no trace of
 * why. Use the invoice, bill, stock or customer screens instead.
 */
const CONTROL_SUB_TYPES: Record<string, string> = {
    accounts_receivable: 'record a customer payment or refund instead',
    accounts_payable: 'record or edit the supplier bill instead',
    inventory: 'use a stock adjustment or stock take instead',
    store_credit_payable: 'change the customer’s store credit instead',
};

/** Why a manual posting to these accounts is refused, or null when it is fine. */
const refuseManualPosting = async (storeId: string, accountIds: string[]): Promise<string | null> => {
    const ids = [...new Set(accountIds.filter(Boolean))];
    if (ids.length === 0) return 'Pick an account for every line.';
    const { rows } = await db.query('SELECT id, name, sub_type FROM accounts WHERE store_id = $1 AND id = ANY($2::text[])', [storeId, ids]);
    if (rows.length !== ids.length) return 'One of those accounts does not belong to this shop.';
    for (const r of rows) {
        const why = r.sub_type && CONTROL_SUB_TYPES[r.sub_type];
        if (why) return `${r.name} can't be changed by a manual entry — ${why}, so it stays in step with its records.`;
    }
    return null;
};

export const adjustAccountBalance = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;
    const { adjustmentAmount, offsetAccountId, offsetAccountName, description } = req.body;

    if (!adjustmentAmount || !offsetAccountId || !description) {
        return res.status(400).json({ message: 'Missing required fields: adjustmentAmount, offsetAccountId, description' });
    }

    const client = await (db as any)._pool.connect();

    try {
        const storeId = (req as any).tenant?.storeId;
        if (!storeId) return res.status(400).json({ message: 'No active store selected.' });

        // Both sides must be this shop's accounts, and neither a control account.
        const refusal = await refuseManualPosting(storeId, [id, offsetAccountId]);
        if (refusal) return res.status(400).json({ message: refusal }); // finally releases the client

        await client.query('BEGIN');

        // Get the account being adjusted
        const accountResult = await client.query(
            'SELECT * FROM accounts WHERE id = $1 AND store_id = $2',
            [id, storeId]
        );

        if (accountResult.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Account not found' });
        }

        const account = toCamelCase(accountResult.rows[0]);

        // Determine debit/credit based on account normal balance and adjustment direction
        const isIncrease = adjustmentAmount > 0;
        const absAmount = Math.abs(adjustmentAmount);

        let targetAccountType: 'debit' | 'credit';
        let offsetAccountType: 'debit' | 'credit';

        if (isIncrease) {
            // Increase account balance
            targetAccountType = account.isDebitNormal ? 'debit' : 'credit';
            offsetAccountType = account.isDebitNormal ? 'credit' : 'debit';
        } else {
            // Decrease account balance
            targetAccountType = account.isDebitNormal ? 'credit' : 'debit';
            offsetAccountType = account.isDebitNormal ? 'debit' : 'credit';
        }

        // Post through the single journal engine (balance check + account balance
        // updates live in one place instead of a second hand-rolled implementation).
        await accountingService.addJournalEntry({
            date: new Date().toISOString(),
            description,
            source: { type: 'manual' },
            lines: [
                { accountId: id, accountName: account.name, type: targetAccountType, amount: absAmount },
                { accountId: offsetAccountId, accountName: offsetAccountName, type: offsetAccountType, amount: absAmount },
            ],
        }, storeId, client);

        await client.query('COMMIT');

        auditService.log(req.user!, 'Account Balance Adjusted', `Account: ${account.name}, Amount: ${adjustmentAmount}, Reason: ${description}`);
        res.status(200).json({ message: 'Account balance adjusted successfully' });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error adjusting account balance:', error);
        res.status(500).json({ message: 'Error adjusting account balance' });
    } finally {
        client.release();
    }
};

export const getFinancialOverview = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
        if (!storeId) return res.status(400).json({ message: 'No active store selected.' });

        const { startDate, endDate } = req.query as { startDate?: string, endDate?: string };
        const dayStartHour = await getDayStartHour(storeId);
        const adjustedEndDate = endDate ? dayEndIso(endDate, dayStartHour) : new Date().toISOString();
        const start = startDate ? dayStartIso(startDate, dayStartHour) : new Date(0).toISOString(); // Default to beginning of time if no start date

        // 1. Sub-ledger Stats
        const inventoryQuery = `SELECT COALESCE(SUM(cost_price * stock), 0) as "inventoryValue" FROM products WHERE store_id = $1 AND status = 'active'`;
        const arQuery = `SELECT COALESCE(SUM(account_balance), 0) as "accountsReceivable" FROM customers WHERE store_id = $1`;
        const apQuery = `SELECT COALESCE(SUM(amount - amount_paid), 0) as "accountsPayable" FROM supplier_invoices WHERE store_id = $1`;
        const storeCreditQuery = `SELECT COALESCE(SUM(store_credit), 0) as "storeCreditValue" FROM customers WHERE store_id = $1`;

        // 2. GL Balances
        const glBalancesQuery = `
            SELECT 
                type,
                sub_type as "subType",
                COALESCE(SUM(balance), 0) as balance
            FROM accounts 
            WHERE store_id = $1 
            GROUP BY type, sub_type
        `;

        // 3. Profit & Loss (Period-bound) — ACCRUAL basis, matching the general ledger.
        // Revenue/COGS are recognised when the sale occurs (all non-cancelled sales),
        // not only when cash is collected. This keeps the Overview, the Reports tab, and
        // the GL in agreement. Cancelled sales are excluded (their GL postings are voided).
        const revenueQuery = `
            SELECT COALESCE(SUM(subtotal - COALESCE(discount, 0)), 0) as revenue
            FROM sales
            WHERE store_id = $1 AND fulfillment_status IS DISTINCT FROM 'cancelled' AND timestamp BETWEEN $2 AND $3
        `;
        // Matching principle: sales carry full cost in their own period; returns
        // to stock reverse cost in the period of the RETURN (same as the GL and
        // /reports/dashboard). Write-offs (not restocked) stay in COGS.
        const cogsQuery = `
            SELECT COALESCE(SUM(si.cost_at_sale * si.quantity), 0) as cogs
            FROM sale_items si
            JOIN sales s ON si.sale_id = s.transaction_id
            WHERE s.store_id = $1 AND s.fulfillment_status IS DISTINCT FROM 'cancelled' AND s.timestamp BETWEEN $2 AND $3
        `;
        const cogsReversalQuery = `
            SELECT COALESCE(SUM(si.cost_at_sale * ri.quantity), 0) as cogs_reversed
            FROM return_items ri
            JOIN returns r ON ri.return_id = r.id AND r.store_id = $1
            JOIN sale_items si ON si.sale_id = r.original_sale_id AND si.product_id = ri.product_id AND si.store_id = $1
            WHERE r.store_id = $1 AND ri.add_to_stock = true AND r.timestamp BETWEEN $2 AND $3
        `;
        const expensesQuery = `
            SELECT COALESCE(SUM(amount), 0) as expenses 
            FROM expenses 
            WHERE store_id = $1 AND date BETWEEN $2 AND $3
        `;
        const refundsQuery = `
            SELECT COALESCE(SUM(subtotal_amount), 0) as refunds
            FROM returns
            WHERE store_id = $1 AND timestamp BETWEEN $2 AND $3
        `;

        const [
            invResult, arResult, apResult, scResult, glResult, revResult, cogsResult, cogsRevResult, expResult, refResult
        ] = await Promise.all([
            db.query(inventoryQuery, [storeId]),
            db.query(arQuery, [storeId]),
            db.query(apQuery, [storeId]),
            db.query(storeCreditQuery, [storeId]),
            db.query(glBalancesQuery, [storeId]),
            db.query(revenueQuery, [storeId, start, adjustedEndDate]),
            db.query(cogsQuery, [storeId, start, adjustedEndDate]),
            db.query(cogsReversalQuery, [storeId, start, adjustedEndDate]),
            db.query(expensesQuery, [storeId, start, adjustedEndDate]),
            db.query(refundsQuery, [storeId, start, adjustedEndDate])
        ]);

        const inventoryValue = parseFloat(invResult.rows[0].inventoryValue);
        const accountsReceivable = parseFloat(arResult.rows[0].accountsReceivable);
        const accountsPayable = parseFloat(apResult.rows[0].accountsPayable);
        const storeCreditValue = parseFloat(scResult.rows[0].storeCreditValue);

        const glBalances = glResult.rows.map(r => ({ ...r, balance: parseFloat(r.balance) }));
        const cashBalance = glBalances.filter(b => b.subType === 'cash').reduce((sum, b) => sum + b.balance, 0);

        const periodGrossSales = parseFloat(revResult.rows[0].revenue);
        const periodRefunds = parseFloat(refResult.rows[0].refunds);
        const periodNetRevenue = periodGrossSales - periodRefunds;
        const periodCogs = parseFloat(cogsResult.rows[0].cogs) - parseFloat(cogsRevResult.rows[0].cogs_reversed);
        const periodExpenses = parseFloat(expResult.rows[0].expenses);
        const periodNetIncome = (periodNetRevenue - periodCogs) - periodExpenses;

        // Total Assets / Liabilities / Equity from GL.
        const totalAssetsGL = glBalances.filter(b => b.type === 'asset').reduce((sum, b) => sum + b.balance, 0);
        const totalLiabilitiesGL = glBalances.filter(b => b.type === 'liability').reduce((sum, b) => sum + b.balance, 0);
        // Equity = contributed capital/equity accounts + retained earnings. The books are
        // not periodically closed, so retained earnings = accumulated (revenue − expenses).
        // With a balanced ledger this makes Assets = Liabilities + Equity hold exactly.
        const equityAccountsGL = glBalances.filter(b => b.type === 'equity').reduce((sum, b) => sum + b.balance, 0);
        const totalRevenueGL = glBalances.filter(b => b.type === 'revenue').reduce((sum, b) => sum + b.balance, 0);
        const totalExpenseGL = glBalances.filter(b => b.type === 'expense').reduce((sum, b) => sum + b.balance, 0);
        const retainedEarnings = totalRevenueGL - totalExpenseGL;
        const totalEquityGL = equityAccountsGL + retainedEarnings;

        // 4. Diagnostic Data
        const missingCostQuery = `SELECT COUNT(*)::int as count FROM products WHERE store_id = $1 AND status = 'active' AND (cost_price IS NULL OR cost_price = 0)`;
        const missingCostResult = await db.query(missingCostQuery, [storeId]);
        const productsMissingCost = missingCostResult.rows[0].count;

        res.status(200).json({
            summary: {
                inventoryValue,
                accountsReceivable,
                accountsPayable,
                storeCreditValue,
                cashBalance,
                totalAssets: totalAssetsGL,
                totalLiabilities: totalLiabilitiesGL,
                equity: totalEquityGL,
                retainedEarnings
            },
            period: {
                revenue: periodNetRevenue,
                cogs: periodCogs,
                expenses: periodExpenses,
                grossProfit: periodNetRevenue - periodCogs,
                netIncome: periodNetIncome
            },
            checks: {
                arMatch: Math.abs(accountsReceivable - (glBalances.find(b => b.subType === 'accounts_receivable')?.balance || 0)) < 0.01,
                apMatch: Math.abs(accountsPayable - (glBalances.find(b => b.subType === 'accounts_payable')?.balance || 0)) < 0.01,
                inventoryMatch: Math.abs(inventoryValue - (glBalances.find(b => b.subType === 'inventory')?.balance || 0)) < 0.01,
                storeCreditMatch: Math.abs(storeCreditValue - Math.abs(glBalances.find(b => b.subType === 'store_credit_payable')?.balance || 0)) < 0.01,
                hasProductsMissingCost: productsMissingCost > 0,
                productsMissingCostCount: productsMissingCost,
                isTaxRatioSkewed: (periodNetRevenue > 0 && (glBalances.find(b => b.subType === 'sales_tax_payable')?.balance || 0) / periodNetRevenue > 0.4)
            }
        });
    } catch (error) {
        console.error('Error fetching financial overview:', error);
        res.status(500).json({ message: 'Error fetching financial overview' });
    }
};

// --- Journal Entries ---
export const getJournalEntries = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = (req as any).tenant?.storeId;
        if (!storeId) return res.status(400).json({ message: 'No active store selected.' });
        const result = await db.query(`
            SELECT je.*, COALESCE(json_agg(jel.*) FILTER (WHERE jel.id IS NOT NULL), '[]') as lines
            FROM journal_entries je
            LEFT JOIN journal_entry_lines jel ON je.id = jel.journal_entry_id AND jel.store_id = $1
            WHERE je.store_id = $1
            GROUP BY je.id, je.date
            ORDER BY je.date DESC
            LIMIT 1000
        `, [storeId]);
        res.status(200).json(toCamelCase(result.rows));
    } catch (error) {
        res.status(500).json({ message: 'Error fetching journal entries' });
    }
};
export const createManualJournalEntry = async (req: express.Request, res: express.Response) => {
    const entryData: Omit<JournalEntry, 'id'> = req.body;
    const totalDebits = entryData.lines.filter(l => l.type === 'debit').reduce((sum, l) => sum + l.amount, 0);
    const totalCredits = entryData.lines.filter(l => l.type === 'credit').reduce((sum, l) => sum + l.amount, 0);
    if (Math.abs(totalDebits - totalCredits) > 0.01) {
        return res.status(400).json({ message: 'Debits do not equal credits.' });
    }

    const client = await (db as any)._pool.connect();
    try {
        const storeId = (req as any).tenant?.storeId;
        if (!storeId) return res.status(400).json({ message: 'No active store selected.' });

        const refusal = await refuseManualPosting(storeId, (entryData.lines || []).map(l => l.accountId));
        if (refusal) return res.status(400).json({ message: refusal });

        // Route through the single journal engine so the entry is balance-checked
        // AND account balances are updated — inserting lines directly left the
        // ledger and the account balances permanently out of sync.
        await client.query('BEGIN');
        const entryId = await accountingService.addJournalEntry({
            date: entryData.date,
            description: entryData.description,
            source: { type: 'manual' },
            lines: entryData.lines,
        }, storeId, client);
        await client.query('COMMIT');

        auditService.log(req.user!, 'Manual Journal Entry Created', `Description: ${entryData.description}`);
        res.status(201).json(toCamelCase({ id: entryId, ...entryData }));
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error creating manual entry:', error);
        if (sendIfBooksLocked(res, error)) return;
        res.status(500).json({ message: 'Error creating manual entry' });
    } finally {
        client.release();
    }
};

// --- Supplier Invoices ---
export const getSupplierInvoices = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = (req as any).tenant?.storeId;
        if (!storeId) return res.status(400).json({ message: 'No active store selected.' });
        const result = await db.query(`
            SELECT si.*, COALESCE(json_agg(sp.*) FILTER (WHERE sp.id IS NOT NULL), '[]') as payments
            FROM supplier_invoices si
            LEFT JOIN supplier_payments sp ON si.id = sp.supplier_invoice_id AND sp.store_id = $1
            WHERE si.store_id = $1
            GROUP BY si.id, si.invoice_date
            ORDER BY si.invoice_date DESC
        `, [storeId]);
        res.status(200).json(toCamelCase(result.rows));
    } catch (error) {
        res.status(500).json({ message: 'Error fetching supplier invoices' });
    }
};
/**
 * The account a bill with no purchase order is charged to: the one named, or
 * Other Expenses. Must be this store's, and an expense or a non-control asset
 * (equipment bought on credit) — never a clearing, money or control account.
 */
const billDebitAccount = async (q: any, storeId: string, purchaseOrderId: unknown, requested: unknown): Promise<{ id: string | null } | { error: string }> => {
    if (purchaseOrderId) return { id: null };
    await accountingService.ensureCoreAccounts(storeId, q);
    const r = requested
        ? await q.query('SELECT id, name, type, sub_type FROM accounts WHERE id = $1 AND store_id = $2', [requested, storeId])
        : await q.query(`SELECT id, name, type, sub_type FROM accounts WHERE number = '6090' AND store_id = $1`, [storeId]);
    const a = r.rows[0];
    if (!a) return { error: 'Pick the account this bill is for.' };
    const blocked = ['accounts_receivable', 'accounts_payable', 'inventory', 'store_credit_payable', 'gr_ir', 'sales_tax_payable', 'vat_input', 'cash', 'mobile_money', 'bank', 'cogs', 'inventory_adjustment'];
    if (!['expense', 'asset'].includes(a.type) || (a.sub_type && blocked.includes(a.sub_type))) {
        return { error: `${a.name} cannot be charged with a supplier bill. Pick an expense account.` };
    }
    return { id: a.id };
};

export const createSupplierInvoice = async (req: express.Request, res: express.Response) => {
    const { invoiceNumber, supplierId, supplierName, purchaseOrderId, poNumber, invoiceDate, dueDate, amount } = req.body;
    const id = generateId('inv-sup');
    const client = await (db as any)._pool.connect();
    try {
        const storeId = (req as any).tenant?.storeId;
        if (!storeId) return res.status(400).json({ message: 'No active store selected.' });

        await client.query('BEGIN');

        // Prevent a duplicate invoice for the same PO — that would double-count A/P
        // (an invoice is auto-created when a PO is placed). One invoice per PO.
        if (purchaseOrderId) {
            const dup = await client.query('SELECT id FROM supplier_invoices WHERE purchase_order_id = $1 AND store_id = $2', [purchaseOrderId, storeId]);
            if (dup.rowCount && dup.rowCount > 0) {
                await client.query('ROLLBACK');
                return res.status(409).json({ message: 'An invoice already exists for this purchase order.' });
            }
        }

        if (!(Number(amount) > 0)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'A bill needs an amount above zero.' });
        }
        // A bill with no purchase order is not for stock received, so it is
        // charged to an expense, never to GR/IR (which only goods clear).
        const debit = await billDebitAccount(client, storeId, purchaseOrderId, req.body?.debitAccountId);
        if ('error' in debit) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: debit.error });
        }
        const result = await client.query(
            'INSERT INTO supplier_invoices (id, invoice_number, supplier_id, supplier_name, purchase_order_id, po_number, invoice_date, due_date, amount, amount_paid, status, store_id, debit_account_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, \'unpaid\', $10, $11) RETURNING *',
            [id, invoiceNumber, supplierId, supplierName, purchaseOrderId || null, poNumber, invoiceDate, dueDate, amount, storeId, debit.id]
        );
        const invoice = toCamelCase(result.rows[0]);

        await accountingService.recordSupplierInvoice(invoice, client, storeId);

        await client.query('COMMIT');
        auditService.log(req.user!, 'Supplier Invoice Created', `Invoice #: ${invoiceNumber} for ${supplierName}`);
        res.status(201).json(invoice);
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error creating supplier invoice:', error);
        if (sendIfBooksLocked(res, error)) return;
        res.status(500).json({ message: 'Error creating supplier invoice' });
    } finally {
        client.release();
    }
};
export const updateSupplierInvoice = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;
    const { invoiceNumber, supplierId, supplierName, purchaseOrderId, poNumber, invoiceDate, dueDate, amount } = req.body;
    const client = await (db as any)._pool.connect();
    try {
        const storeId = (req as any).tenant?.storeId;
        if (!storeId) return res.status(400).json({ message: 'No active store selected.' });

        await client.query('BEGIN');

        // Get old invoice to reverse its journal entry
        const oldInvoiceRes = await client.query('SELECT * FROM supplier_invoices WHERE id = $1 AND store_id = $2 FOR UPDATE', [id, storeId]);
        if (oldInvoiceRes.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Invoice not found' });
        }
        if (!(Number(amount) > 0)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'A bill needs an amount above zero.' });
        }
        const old = oldInvoiceRes.rows[0];
        // A bill cannot be cut below what has already been paid on it: that
        // would leave money out with nothing owed against it. Void the
        // payment first if it was a mistake.
        const paidCents = await billPaidCents(client, storeId, id);
        if (Math.round(Number(amount) * 100) < paidCents) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                message: `${(paidCents / 100).toFixed(2)} has already been paid on this bill, so it cannot be less than that. Void a payment first if one was recorded by mistake.`,
            });
        }
        const debit = await billDebitAccount(client, storeId, purchaseOrderId, req.body?.debitAccountId || old.debit_account_id);
        if ('error' in debit) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: debit.error });
        }
        // Reversed exactly as it was posted (an old non-PO bill went to GR/IR
        // and is taken back out of it), then posted afresh.
        await accountingService.reverseSupplierInvoice(toCamelCase(old), client, storeId);

        const result = await client.query(
            'UPDATE supplier_invoices SET invoice_number=$1, supplier_id=$2, supplier_name=$3, purchase_order_id=$4, po_number=$5, invoice_date=$6, due_date=$7, amount=$8, posted_goods=NULL, posted_other=NULL, debit_account_id=$11 WHERE id=$9 AND store_id=$10 RETURNING *',
            [invoiceNumber, supplierId, supplierName, purchaseOrderId || null, poNumber, invoiceDate, dueDate, amount, id, storeId, debit.id]
        );
        const updatedInvoice = toCamelCase(result.rows[0]);

        await accountingService.recordSupplierInvoice(updatedInvoice, client, storeId);
        // The amount changed, so "paid" may have become "part paid" or back.
        await refreshBillPaid(client, storeId, id);
        const fresh = await billWithPayments(client, storeId, id);

        await client.query('COMMIT');
        auditService.log(req.user!, 'Supplier Invoice Updated', `Invoice #: ${invoiceNumber}`);
        res.status(200).json(fresh);
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error updating supplier invoice:', error);
        if (sendIfBooksLocked(res, error)) return;
        res.status(500).json({ message: 'Error updating supplier invoice' });
    } finally {
        client.release();
    }
};
/** Cents paid on a bill: the sum of its payment rows (the rows are what the journal was posted from). */
const billPaidCents = async (q: any, storeId: string, billId: string): Promise<number> => {
    const r = await q.query(
        'SELECT COALESCE(SUM(amount), 0) AS paid FROM supplier_payments WHERE supplier_invoice_id = $1 AND store_id = $2',
        [billId, storeId],
    );
    return Math.round(Number(r.rows[0].paid) * 100);
};

const billStatus = (amountCents: number, paidCents: number): SupplierInvoice['status'] =>
    amountCents > 0 && paidCents >= amountCents ? 'paid' : paidCents > 0 ? 'partially_paid' : 'unpaid';

/**
 * Re-derive a bill's amount_paid and status from its payment rows. The one
 * way either column is written after a payment or a void, so the bill can
 * never drift from its rows. The caller holds the bill row FOR UPDATE.
 */
const refreshBillPaid = async (q: any, storeId: string, billId: string) => {
    const paid = await billPaidCents(q, storeId, billId);
    const r = await q.query(
        `UPDATE supplier_invoices
            SET amount_paid = $1,
                status = CASE WHEN amount > 0 AND $1 >= amount - 0.005 THEN 'paid'
                              WHEN $1 > 0.005 THEN 'partially_paid' ELSE 'unpaid' END
          WHERE id = $2 AND store_id = $3 RETURNING *`,
        [paid / 100, billId, storeId],
    );
    return r.rows[0];
};

/** A supplier payment's fields, checked. Returns an error message, or the clean values. */
const cleanSupplierPayment = (body: any): { error: string } | { amountCents: number; method: string; date: string; reference: string | null } => {
    const amount = Number(body?.amount);
    if (!Number.isFinite(amount) || Math.round(amount * 100) <= 0) return { error: 'Enter an amount above zero.' };
    const method = typeof body?.method === 'string' ? body.method.trim() : '';
    if (!method) return { error: 'Pick how the supplier was paid.' };
    if (method.length > 50) return { error: 'That payment method name is too long.' };
    const rawDate = body?.date || new Date().toISOString();
    if (Number.isNaN(new Date(rawDate).getTime())) return { error: 'That payment date is not a valid date.' };
    const reference = body?.reference == null || body.reference === '' ? null : String(body.reference).trim().slice(0, 100);
    return { amountCents: Math.round(amount * 100), method, date: String(rawDate), reference };
};

/** The bill with its payment rows, as the list returns it. */
const billWithPayments = async (q: any, storeId: string, billId: string) => {
    const r = await q.query(
        `SELECT si.*, COALESCE(json_agg(sp.* ORDER BY sp.date, sp.created_at) FILTER (WHERE sp.id IS NOT NULL), '[]') AS payments
           FROM supplier_invoices si
           LEFT JOIN supplier_payments sp ON sp.supplier_invoice_id = si.id AND sp.store_id = $1
          WHERE si.id = $2 AND si.store_id = $1
          GROUP BY si.id`,
        [storeId, billId],
    );
    return r.rows[0] ? toCamelCase(r.rows[0]) : null;
};

/** A unique-index hit on journal_entries.source_line_id: this payment is already booked. */
const isDuplicateBooking = (e: any) => e?.code === '23505' && String(e?.constraint || e?.message || '').includes('source_line');

export const recordSupplierPayment = async (req: express.Request, res: express.Response) => {
    const { id: invoiceId } = req.params;
    const clean = cleanSupplierPayment(req.body);
    if ('error' in clean) return res.status(400).json({ message: clean.error });
    const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
    if (!storeId) return res.status(400).json({ message: 'No active store selected.' });

    const client = await (db as any)._pool.connect();
    try {
        await client.query('BEGIN');

        // FOR UPDATE: a second payment on this bill waits here until the first
        // commits, then sees it. Without the lock two payments sent together
        // both read "nothing paid yet" and both went through.
        const invoiceRes = await client.query('SELECT * FROM supplier_invoices WHERE id = $1 AND store_id = $2 FOR UPDATE', [invoiceId, storeId]);
        if (invoiceRes.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Invoice not found' });
        }
        const invoice = toCamelCase(invoiceRes.rows[0]);

        // In cents, from the payment rows rather than the stored running total.
        const amountCents = Math.round(Number(invoice.amount) * 100);
        const paidCents = await billPaidCents(client, storeId, invoiceId);
        const remainingCents = amountCents - paidCents;

        if (remainingCents <= 0) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                message: remainingCents < 0
                    ? `This bill is already overpaid by ${(-remainingCents / 100).toFixed(2)}. Void the extra payment instead of adding another.`
                    : 'Invoice is already fully paid. No additional payments are allowed.',
            });
        }
        if (clean.amountCents > remainingCents) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: `Payment exceeds remaining balance. Remaining due is ${(remainingCents / 100).toFixed(2)}.` });
        }

        const paymentId = generateId('spay');
        const amount = clean.amountCents / 100;
        await client.query(
            'INSERT INTO supplier_payments (id, supplier_invoice_id, date, amount, method, reference, store_id) VALUES ($1, $2, $3, $4, $5, $6, $7)',
            [paymentId, invoiceId, clean.date, amount, clean.method, clean.reference, storeId]
        );
        await refreshBillPaid(client, storeId, invoiceId);
        await accountingService.recordSupplierPayment(invoice, { id: paymentId, date: clean.date, amount, method: clean.method, reference: clean.reference ?? undefined }, client, storeId);
        const updated = await billWithPayments(client, storeId, invoiceId);

        await client.query('COMMIT');

        auditService.log(req.user!, 'Supplier Payment Recorded', `For Invoice ID: ${invoiceId}, Amount: ${amount.toFixed(2)}`);
        res.status(200).json(updated);
    } catch (error) {
        await client.query('ROLLBACK');
        if (sendIfBooksLocked(res, error)) return;
        if (isDuplicateBooking(error)) return res.status(409).json({ message: 'This payment is already recorded.' });
        console.error('Error recording supplier payment:', error);
        res.status(500).json({ message: 'Error recording supplier payment' });
    } finally {
        client.release();
    }
};

/**
 * POST /accounting/supplier-invoices/:id/payments/:paymentId/void { reason? }
 *
 * Take back a payment recorded by mistake (a duplicate, the wrong bill, the
 * wrong amount). The row goes, the journal is reversed to the same accounts,
 * and the bill's paid and status are re-derived. The audit log keeps who did
 * it and why; the original journal and its reversal both stay in the books.
 */
export const voidSupplierPayment = async (req: express.Request, res: express.Response) => {
    const { id: invoiceId, paymentId } = req.params;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 200) : '';
    const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
    if (!storeId) return res.status(400).json({ message: 'No active store selected.' });

    const client = await (db as any)._pool.connect();
    try {
        await client.query('BEGIN');
        const invoiceRes = await client.query('SELECT * FROM supplier_invoices WHERE id = $1 AND store_id = $2 FOR UPDATE', [invoiceId, storeId]);
        if (invoiceRes.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Invoice not found' });
        }
        const payRes = await client.query(
            'SELECT * FROM supplier_payments WHERE id = $1 AND supplier_invoice_id = $2 AND store_id = $3 FOR UPDATE',
            [paymentId, invoiceId, storeId],
        );
        if (payRes.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'That payment is not on this bill (it may already be voided).' });
        }
        const invoice = toCamelCase(invoiceRes.rows[0]);
        const payment = payRes.rows[0];

        await accountingService.voidSupplierPayment(
            { id: invoice.id, invoiceNumber: invoice.invoiceNumber },
            { id: payment.id, amount: Number(payment.amount), method: payment.method },
            reason, client, storeId,
        );
        await client.query('DELETE FROM supplier_payments WHERE id = $1 AND store_id = $2', [paymentId, storeId]);
        await refreshBillPaid(client, storeId, invoiceId);
        const updated = await billWithPayments(client, storeId, invoiceId);

        await client.query('COMMIT');
        auditService.log(
            req.user!, 'Supplier Payment Voided',
            `Invoice ${invoice.invoiceNumber}: voided ${Number(payment.amount).toFixed(2)} ${payment.method} paid ${String(payment.date).slice(0, 10)}${payment.reference ? ` ref ${payment.reference}` : ''}${reason ? ` — ${reason}` : ''}`,
        );
        res.status(200).json(updated);
    } catch (error) {
        await client.query('ROLLBACK');
        if (sendIfBooksLocked(res, error)) return;
        if (isDuplicateBooking(error)) return res.status(409).json({ message: 'This payment was already voided.' });
        console.error('Error voiding supplier payment:', error);
        res.status(500).json({ message: 'Error voiding supplier payment' });
    } finally {
        client.release();
    }
};
/**
 * POST /accounting/suppliers/:supplierId/payments { amount, method, date?, reference? }
 *
 * One payment to a supplier, spread over their unpaid bills oldest-due first
 * (the way suppliers apply it), so the shop doesn't have to split it by hand.
 * Each bill touched gets its own payment row and journal entry.
 */
export const paySupplier = async (req: express.Request, res: express.Response) => {
    const { supplierId } = req.params;
    const clean = cleanSupplierPayment({ method: 'Cash', ...req.body });
    if ('error' in clean) return res.status(400).json({ message: clean.error });
    const { amountCents: amount, method, date, reference } = clean;

    const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
    if (!storeId) return res.status(400).json({ message: 'No active store selected.' });
    const client = await (db as any)._pool.connect();
    try {
        await client.query('BEGIN');
        const bills = (await client.query(
            `SELECT * FROM supplier_invoices
              WHERE store_id = $1 AND supplier_id = $2 AND amount - COALESCE(amount_paid, 0) > 0.004
              ORDER BY due_date NULLS LAST, invoice_date, id
              FOR UPDATE`,
            [storeId, supplierId],
        )).rows.map(toCamelCase);
        // What each bill has had paid, from its payment rows (read under the lock).
        for (const b of bills) b.paidCents = await billPaidCents(client, storeId, b.id);
        const open = bills.filter((b: any) => Math.round(Number(b.amount) * 100) - b.paidCents > 0);
        bills.length = 0; bills.push(...open);
        const owedCents = bills.reduce((s: number, b: any) => s + Math.round(Number(b.amount) * 100) - b.paidCents, 0);
        if (!bills.length) { await client.query('ROLLBACK'); return res.status(400).json({ message: 'Nothing is owed to this supplier.' }); }
        if (amount > owedCents) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: `That is more than you owe this supplier (${(owedCents / 100).toFixed(2)}).` });
        }

        let left = amount;
        const applied: { invoiceId: string; invoiceNumber: string; amount: number; status: string }[] = [];
        for (const bill of bills) {
            if (left <= 0) break;
            const total = Math.round(Number(bill.amount) * 100);
            const take = Math.min(left, total - bill.paidCents);
            left -= take;
            const status = billStatus(total, bill.paidCents + take);
            const paymentId = generateId('spay');
            await client.query(
                'INSERT INTO supplier_payments (id, supplier_invoice_id, date, amount, method, reference, store_id) VALUES ($1, $2, $3, $4, $5, $6, $7)',
                [paymentId, bill.id, date, take / 100, method, reference, storeId],
            );
            await refreshBillPaid(client, storeId, bill.id);
            await accountingService.recordSupplierPayment(bill, { id: paymentId, date, amount: take / 100, method, reference: reference ?? undefined }, client, storeId);
            applied.push({ invoiceId: bill.id, invoiceNumber: bill.invoiceNumber, amount: take / 100, status });
        }
        await client.query('COMMIT');
        auditService.log(req.user!, 'Supplier Payment Recorded', `Supplier ${supplierId}: ${(amount / 100).toFixed(2)} over ${applied.length} bill(s)`);
        res.json({ paid: amount / 100, applied, remainingOwed: (owedCents - amount) / 100 });
    } catch (error) {
        await client.query('ROLLBACK');
        if (sendIfBooksLocked(res, error)) return;
        console.error('Error paying supplier:', error);
        res.status(500).json({ message: 'Error recording supplier payment' });
    } finally {
        client.release();
    }
};

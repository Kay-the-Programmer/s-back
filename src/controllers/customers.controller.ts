import express from 'express';
import db from '../db_client';
import { Customer } from '../types';
import { generateId, toCamelCase } from '../utils/helpers';
import { auditService } from '../services/audit.service';
import { accountingService, sendIfBooksLocked, PostingInputError } from '../services/accounting.service';

export const getCustomers = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = req.tenant?.storeId || req.user?.currentStoreId;
        if (!storeId) {
            return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
        }
        const result = await db.query('SELECT * FROM customers WHERE store_id = $1 ORDER BY name', [storeId]);
        res.status(200).json(toCamelCase(result.rows));
    } catch (error) {
        console.error('Error fetching customers:', error);
        res.status(500).json({ message: 'Error fetching customers' });
    }
};

export const getCustomerById = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = req.tenant?.storeId || req.user?.currentStoreId;
        if (!storeId) {
            return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
        }
        const result = await db.query('SELECT * FROM customers WHERE id = $1 AND store_id = $2', [req.params.id, storeId]);
        if (result.rowCount === 0) {
            return res.status(404).json({ message: 'Customer not found' });
        }
        res.status(200).json(toCamelCase(result.rows[0]));
    } catch (error) {
        console.error(`Error fetching customer ${req.params.id}:`, error);
        res.status(500).json({ message: 'Error fetching customer' });
    }
};

/**
 * Store credit and account balance are sub-ledgers of the books (Store Credit
 * Payable, Accounts Receivable), so neither is a field a form may simply set.
 * Opening store credit is posted against Owner's Equity (a balance brought over
 * from the old books); a later change by hand is posted as goodwill (Other
 * Expenses). What a customer owes only moves through sales, payments and
 * returns — editing it directly is refused.
 */
export const createCustomer = async (req: express.Request, res: express.Response) => {
    const { name, email, phone, address, notes, storeCredit } = req.body;
    const id = generateId('cust');
    const createdAt = new Date().toISOString();
    const opening = Math.round((Number(storeCredit) || 0) * 100) / 100;
    if (opening < 0) return res.status(400).json({ message: 'Store credit cannot be negative.' });

    const storeId = req.tenant?.storeId || req.user?.currentStoreId;
    if (!storeId) {
        return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
    }
    const client = await (db as any)._pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(
            'INSERT INTO customers (id, name, email, phone, address, notes, created_at, store_credit, account_balance, store_id) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, 0, $8)',
            [id, name, email, phone, address, notes, createdAt, storeId]
        );
        if (opening > 0) {
            await accountingService.recordStoreCreditChange(
                { customerId: id, delta: opening, reason: 'owner_equity', description: `Opening store credit: ${name}`, sourceId: id },
                storeId, client,
            );
        }
        const result = await client.query('SELECT * FROM customers WHERE id = $1 AND store_id = $2', [id, storeId]);
        await client.query('COMMIT');
        const newCustomer = result.rows[0];
        auditService.log(req.user!, 'Customer Created', `Customer: "${newCustomer.name}"`);
        res.status(201).json(toCamelCase(newCustomer));
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        if (sendIfBooksLocked(res, error)) return;
        console.error('Error creating customer:', error);
        res.status(500).json({ message: 'Error creating customer' });
    } finally {
        client.release();
    }
};

export const updateCustomer = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;
    const { name, email, phone, address, notes, storeCredit, accountBalance } = req.body;

    const storeId = req.tenant?.storeId || req.user?.currentStoreId;
    if (!storeId) {
        return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
    }
    const client = await (db as any)._pool.connect();
    try {
        await client.query('BEGIN');
        const cur = await client.query('SELECT * FROM customers WHERE id = $1 AND store_id = $2 FOR UPDATE', [id, storeId]);
        if (cur.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Customer not found' });
        }
        const before = cur.rows[0];
        const sent = (v: unknown) => v !== undefined && v !== null && v !== '';
        if (sent(accountBalance) && Math.abs(Number(accountBalance) - Number(before.account_balance)) > 0.005) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                message: 'What a customer owes changes through their sales, payments and returns, not by editing it. Record a payment, or credit their account with a return.',
                code: 'BALANCE_NOT_EDITABLE',
            });
        }
        if (sent(storeCredit)) {
            const delta = Math.round((Number(storeCredit) - Number(before.store_credit)) * 100) / 100;
            if (!Number.isFinite(delta)) {
                await client.query('ROLLBACK');
                return res.status(400).json({ message: 'Store credit must be a number.' });
            }
            if (Math.abs(delta) >= 0.005) {
                await accountingService.recordStoreCreditChange(
                    { customerId: id, delta, reason: 'goodwill', description: `Store credit ${delta > 0 ? 'given to' : 'taken from'} ${before.name} by hand`, sourceId: id },
                    storeId, client,
                );
            }
        }
        const result = await client.query(
            `UPDATE customers SET name=$1, email=$2, phone=$3, address=$4, notes=$5
             WHERE id=$6 AND store_id = $7 RETURNING *`,
            [name ?? before.name, email ?? before.email, phone ?? before.phone, address ?? before.address, notes ?? before.notes, id, storeId]
        );
        await client.query('COMMIT');
        const updatedCustomer = result.rows[0];
        auditService.log(req.user!, 'Customer Updated', `Customer: "${updatedCustomer.name}"`);
        res.status(200).json(toCamelCase(updatedCustomer));
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        if (sendIfBooksLocked(res, error)) return;
        if (error instanceof PostingInputError) return res.status(400).json({ message: error.message });
        console.error(`Error updating customer ${id}:`, error);
        res.status(500).json({ message: 'Error updating customer' });
    } finally {
        client.release();
    }
};

export const deleteCustomer = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;
    try {
        const storeId = req.tenant?.storeId || req.user?.currentStoreId;
        if (!storeId) {
            return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
        }
        // Prevent deleting customers who have sales history in the current store (tenant-scoped)
        const salesCheck = await db.query('SELECT 1 FROM sales WHERE customer_id = $1 AND store_id = $2 LIMIT 1', [id, storeId]);
        if (salesCheck.rowCount && salesCheck.rowCount > 0) {
            return res.status(400).json({ message: 'Cannot delete customer with sales history.' });
        }

        const result = await db.query('DELETE FROM customers WHERE id = $1 AND store_id = $2 RETURNING name', [id, storeId]);
        if (result.rowCount === 0) {
            return res.status(404).json({ message: 'Customer not found' });
        }

        const deletedCustomer = result.rows[0];
        auditService.log(req.user!, 'Customer Deleted', `Customer: "${deletedCustomer.name}"`);
        res.status(200).json({ message: 'Customer deleted' });
    } catch (error) {
        console.error(`Error deleting customer ${id}:`, error);
        res.status(500).json({ message: 'Error deleting customer' });
    }
};
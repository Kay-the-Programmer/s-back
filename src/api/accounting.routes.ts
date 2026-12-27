import express from 'express';
import { heavyReport } from '../db_client';
import { revalidate } from '../services/list-versions.service';
import {
    getAccounts, createAccount, updateAccount, deleteAccount, adjustAccountBalance,
    getJournalEntries, createManualJournalEntry,
    getSupplierInvoices, createSupplierInvoice, updateSupplierInvoice, recordSupplierPayment, voidSupplierPayment, paySupplier,
    getFinancialOverview
} from '../controllers/accounting.controller';
import { protect, adminOnly } from '../middleware/auth.middleware';
import { requireModule } from '../middleware/entitlements.middleware';
import { MODULES } from '../services/entitlements.service';
import { getStatements, getTaxReport, getJournalPage, getTakings, getBooksHealth, getBooksLock, setBooksLock } from '../controllers/books.controller';

const router = express.Router();
router.use(protect, adminOnly);

/**
 * Keeping the books is a paid capability (`books`, on the Shop tier up) — see
 * `salepilot/PRICING.md`. It is gated here rather than in the launcher because
 * hiding a tile is UX, not enforcement.
 *
 * `/summary` is deliberately left open: it is the money overview the dashboard
 * reads for every shop, and a tier boundary must not empty the home screen.
 * Recording what the shop spent (`/expenses`) is likewise cash hygiene, not
 * accounting, and stays on every tier.
 *
 * The plain list reads below are open too, and only the writes and the ledger
 * reports are gated. The app fetches accounts, journal entries and supplier
 * invoices for every shop at start-up; refusing those would mean a 402 on
 * login for every entry-tier shop, and letting a Till shop look at its seeded
 * chart of accounts costs nothing. What it cannot do is post to the ledger,
 * bill a supplier on account, or run a statement — which is where the value is.
 */
const books = requireModule(MODULES.BOOKS);

// Reports from the whole ledger (books.controller).
router.get('/statements', books, heavyReport, getStatements);
router.get('/tax-report', books, heavyReport, getTaxReport);
router.get('/journal', books, getJournalPage);
router.get('/takings', books, heavyReport, getTakings);
router.get('/health', books, heavyReport, getBooksHealth);
router.get('/lock', books, getBooksLock);
router.put('/lock', books, setBooksLock);

/**
 * @openapi
 * /accounting/summary:
 *   get:
 *     tags: [Accounting]
 *     summary: Get financial overview/summary
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Financial summary
 */
router.get('/summary', heavyReport, getFinancialOverview);

/**
 * @openapi
 * /accounting/accounts:
 *   get:
 *     tags: [Accounting]
 *     summary: Get chart of accounts
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: List of accounts
 *   post:
 *     tags: [Accounting]
 *     summary: Create a new account
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name: { type: string }
 *               number: { type: string }
 *               type: { type: string, enum: [asset, liability, equity, revenue, expense] }
 */
router.route('/accounts')
    .get(revalidate('accounts'), getAccounts)
    .post(books, createAccount);

/**
 * @openapi
 * /accounting/accounts/{id}:
 *   put:
 *     tags: [Accounting]
 *     summary: Update an account
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *   delete:
 *     tags: [Accounting]
 *     summary: Delete an account
 *     security:
 *       - bearerAuth: []
 */
router.route('/accounts/:id')
    .put(books, updateAccount)
    .delete(books, deleteAccount);

/**
 * @openapi
 * /accounting/accounts/{id}/adjust:
 *   post:
 *     tags: [Accounting]
 *     summary: Manually adjust an account balance
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 */
router.post('/accounts/:id/adjust', books, adjustAccountBalance);

/**
 * @openapi
 * /accounting/journal-entries:
 *   get:
 *     tags: [Accounting]
 *     summary: Get all journal entries
 *     security:
 *       - bearerAuth: []
 *   post:
 *     tags: [Accounting]
 *     summary: Create a manual journal entry
 *     security:
 *       - bearerAuth: []
 */
router.route('/journal-entries')
    .get(revalidate('journalEntries'), heavyReport, getJournalEntries)
    .post(books, createManualJournalEntry);

/**
 * @openapi
 * /accounting/supplier-invoices:
 *   get:
 *     tags: [Accounting]
 *     summary: Get all supplier invoices (Accounts Payable)
 *     security:
 *       - bearerAuth: []
 *   post:
 *     tags: [Accounting]
 *     summary: Create a supplier invoice
 *     security:
 *       - bearerAuth: []
 */
router.route('/supplier-invoices')
    .get(revalidate('supplierInvoices'), getSupplierInvoices)
    .post(books, createSupplierInvoice);

/**
 * @openapi
 * /accounting/supplier-invoices/{id}:
 *   put:
 *     tags: [Accounting]
 *     summary: Update a supplier invoice
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 */
router.route('/supplier-invoices/:id')
    .put(books, updateSupplierInvoice);

/**
 * @openapi
 * /accounting/supplier-invoices/{id}/payments:
 *   post:
 *     tags: [Accounting]
 *     summary: Record a payment for a supplier invoice
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 */
router.post('/supplier-invoices/:id/payments', books, recordSupplierPayment);
// Take back a payment recorded by mistake (reverses its journal, re-derives the bill).
router.post('/supplier-invoices/:id/payments/:paymentId/void', books, voidSupplierPayment);
router.post('/suppliers/:supplierId/payments', books, paySupplier);

export default router;
import express from 'express';
import { revalidate } from '../services/list-versions.service';
import { protect, requirePermission } from '../middleware/auth.middleware';
import { requireModule } from '../middleware/entitlements.middleware';
import { MODULES } from '../services/entitlements.service';
import * as recurringExpensesController from '../controllers/recurring-expenses.controller';

const router = express.Router();

// Recurring expenses are financial records — restricted to roles that can
// manage expenses (admin / superadmin).
router.use(protect, requirePermission('expenses:manage'));

/**
 * A standing monthly cost that posts itself is part of keeping the books, so it
 * rides with the `books` capability (Shop tier up — see `salepilot/PRICING.md`).
 * Recording a one-off expense by hand (`/expenses`) is on every tier.
 *
 * Reads stay open: the app lists recurring expenses at start-up for every shop,
 * and a tier boundary must not throw a 402 at a shopkeeper on login.
 */
const books = requireModule(MODULES.BOOKS);

/**
 * @openapi
 * /recurring-expenses:
 *   get:
 *     tags: [Recurring Expenses]
 *     summary: Get all recurring expenses
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: List of recurring expenses
 *   post:
 *     tags: [Recurring Expenses]
 *     summary: Create a new recurring expense
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               description: { type: string }
 *               amount: { type: number }
 *               frequency: { type: string, enum: [daily, weekly, monthly, quarterly, yearly] }
 *               startDate: { type: string, format: date }
 *               expenseAccountId: { type: string }
 *               paymentAccountId: { type: string }
 */
router.get('/', revalidate('recurringExpenses'), recurringExpensesController.getRecurringExpenses);
router.post('/', books, recurringExpensesController.createRecurringExpense);

/**
 * @openapi
 * /recurring-expenses/{id}:
 *   put:
 *     tags: [Recurring Expenses]
 *     summary: Update a recurring expense
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *   delete:
 *     tags: [Recurring Expenses]
 *     summary: Delete a recurring expense
 *     security:
 *       - bearerAuth: []
 */
router.put('/:id', books, recurringExpensesController.updateRecurringExpense);
router.delete('/:id', books, recurringExpensesController.deleteRecurringExpense);

/**
 * @openapi
 * /recurring-expenses/process:
 *   post:
 *     tags: [Recurring Expenses]
 *     summary: Manually trigger processing of due recurring expenses
 *     security:
 *       - bearerAuth: []
 */
router.post('/process', books, recurringExpensesController.processRecurringExpenses);

export default router;

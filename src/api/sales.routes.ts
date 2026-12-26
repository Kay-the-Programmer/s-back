import express from 'express';
import { revalidate } from '../services/list-versions.service';
import { getSales, createSale, createQuickSale, recordPayment, updateFulfillmentStatus, updateSaleDate } from '../controllers/sales.controller';
import { getSalesActivity } from '../controllers/sales-activity.controller';
import { protect, canPerformSales, requirePermission, adminOnly } from '../middleware/auth.middleware';

const router = express.Router();

// Hustle Mode quick sale (freeform amounts, no catalogue products required).
router.post('/quick', protect, canPerformSales, createQuickSale);

// Sales and refunds as separate entries, each on its own day.
router.get('/activity', protect, requirePermission('sales:read'), getSalesActivity);

/**
 * @openapi
 * /sales:
 *   get:
 *     tags: [Sales]
 *     summary: Get all sales transactions
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: List of sales
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/Sale'
 *   post:
 *     tags: [Sales]
 *     summary: Create a new sale
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               cart:
 *                 type: array
 *                 items:
 *                   type: object
 *               customerId: { type: string }
 *               paymentMethod: { type: string }
 */
router.route('/')
    .get(protect, requirePermission('sales:read'), revalidate('sales'), getSales)
    .post(protect, canPerformSales, createSale);

router.route('/:id/payments')
    .post(protect, canPerformSales, recordPayment);

router.route('/:id/fulfillment')
    .put(protect, canPerformSales, updateFulfillmentStatus);

/**
 * @openapi
 * /sales/{id}/date:
 *   patch:
 *     tags: [Sales]
 *     summary: Correct the date of an existing sale (date only)
 *     description: >
 *       Moves the sale, its at-sale payments and its journal entry to the new
 *       date in one transaction, so every report agrees. Admin only — this
 *       rewrites history and is audit-logged.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               timestamp: { type: string, format: date-time }
 *     responses:
 *       200:
 *         description: The updated sale
 */
router.route('/:id/date')
    .patch(protect, adminOnly, updateSaleDate);

export default router;
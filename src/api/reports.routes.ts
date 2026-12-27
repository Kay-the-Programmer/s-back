import express from 'express';
import { getDashboardData, getDailySalesWithProducts, getProductSales, getPersonalUseAdjustments } from '../controllers/reports.controller';
import { protect, canManageInventory, canPerformSales } from '../middleware/auth.middleware';
import { requirePermission, requireAnyPermission } from '../auth/rbac';
import { heavyReport } from '../db_client';
import { getScorecard, getByCashier } from '../controllers/scorecard.controller';
// No entitlement gate here on purpose. Product sales and personal-use
// adjustments used to sit behind the `advanced_reports` add-on; they are how a
// shopkeeper sees their true margin, which is how the product proves it is
// worth paying for at all. Gating that made the trial dishonest, so every
// report in this file is on every tier — see `salepilot/PRICING.md`.

const router = express.Router();

/**
 * Entitlement split for this group. `/dashboard` and `/daily-sales` stay FREE —
 * they feed the core Business Dashboard and the POS day summary, both of which
 * the free tier includes. The analytical reports behind the Reports page are
 * the ADVANCED_REPORTS add-on, so they are gated here as well as in the UI;
 * hiding a button is UX, not enforcement.
 */

/**
 * @openapi
 * /reports/dashboard:
 *   get:
 *     tags: [Reports]
 *     summary: Get dashboard analytics data
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Dashboard data including sales, revenue, and inventory stats
 */
router.get('/dashboard', protect, canManageInventory, heavyReport, getDashboardData);

/**
 * @openapi
 * /reports/daily-sales:
 *   get:
 *     tags: [Reports]
 *     summary: Get daily sales report with product details
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: date
 *         schema:
 *           type: string
 *           format: date
 *     responses:
 *       200:
 *         description: Daily sales data
 */
router.get('/daily-sales', protect, canPerformSales, heavyReport, getDailySalesWithProducts);

/**
 * @openapi
 * /reports/product-sales:
 *   get:
 *     tags: [Reports]
 *     summary: Units sold and revenue per product for a period
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: startDate
 *         required: true
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: endDate
 *         required: true
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *       - in: query
 *         name: channel
 *         schema: { type: string }
 *       - in: query
 *         name: sortBy
 *         schema: { type: string, enum: [quantity, revenue, profit, name, sku, transactions] }
 *       - in: query
 *         name: sortOrder
 *         schema: { type: string, enum: [asc, desc] }
 *     responses:
 *       200:
 *         description: Per-product units sold, revenue, cost and profit
 */
router.get('/product-sales', protect, canPerformSales, heavyReport, getProductSales);

/**
 * @openapi
 * /reports/personal-use:
 *   get:
 *     tags: [Reports]
 *     summary: Get personal use / stock adjustment report
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Personal use adjustment records
 */
router.get('/personal-use', protect, canManageInventory, heavyReport, getPersonalUseAdjustments);

/**
 * @openapi
 * /reports/scorecard:
 *   get:
 *     tags: [Reports]
 *     summary: The figures the signed-in role is allowed to see
 *     description: >
 *       The narrow counterpart to /reports/dashboard. Returns only the metric
 *       keys the caller's role permits and the shop owner has switched on, so a
 *       cashier gets their own shift and never cost, profit or margin.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: startDate
 *         required: true
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: endDate
 *         required: true
 *         schema: { type: string, format: date }
 *     responses:
 *       200:
 *         description: The resolved card list and the metrics for those cards
 */
// `reports:sales` (staff) OR `reports:dashboard` (admin, inventory manager):
// anyone who may read a report at all gets a 200 here. What they actually
// receive is decided inside, per card. A 403 was the bug this fixes.
router.get(
    '/scorecard',
    protect,
    requireAnyPermission('reports:sales', 'reports:dashboard'),
    heavyReport,
    getScorecard,
);

/**
 * @openapi
 * /reports/by-cashier:
 *   get:
 *     tags: [Reports]
 *     summary: Takings, baskets, discounts and refunds per person
 *     description: >
 *       The owner's half of the scorecard aggregation. Carries no profit or
 *       margin by design. Requires reports:dashboard, so a cashier cannot read
 *       their colleagues' figures.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: startDate
 *         required: true
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: endDate
 *         required: true
 *         schema: { type: string, format: date }
 *     responses:
 *       200:
 *         description: One row per person who rang up a sale in the period
 */
router.get(
    '/by-cashier',
    protect,
    requirePermission('reports:dashboard'),
    heavyReport,
    getByCashier,
);

export default router;
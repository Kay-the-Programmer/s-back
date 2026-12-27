import express from 'express';
import { heavyReport } from '../db_client';
import { registerStore, checkStoreName, verifyStoreRegistration, requestStoreSetupOtp, getMyStores, getMyStoresSummary, switchStore } from '../controllers/stores.controller';
import { protect } from '../middleware/auth.middleware';
import { requireModule } from '../middleware/entitlements.middleware';
import { MODULES } from '../services/plans';

const router = express.Router();

// Business Manager: list the user's businesses, portfolio KPIs + switch the active one.
//
// Listing and switching stay open on every tier: a shopkeeper must always be
// able to see and reach the shops they own, and a soft lock there would strand
// somebody in a business they cannot leave.
//
// The CONSOLIDATED FIGURES are what Branches sells — every shop's takings,
// trend and stock value side by side, with the totals across all of them. It
// had been built and served to everybody while the pricing page stayed quiet
// about it (PRICING.md used to say it did not exist). It does, and it is the
// one thing the top tier is actually for.
router.get('/mine', protect, getMyStores);
router.get('/mine/summary', protect, requireModule(MODULES.MULTI_SHOP), heavyReport, getMyStoresSummary);
router.post('/switch', protect, switchStore);

/**
 * @openapi
 * /stores/check-name:
 *   get:
 *     tags: [Stores]
 *     summary: Check if a store name is already taken
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: name
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Name availability status
 */
router.get('/check-name', protect, checkStoreName);

/**
 * @openapi
 * /stores/request-otp:
 *   post:
 *     tags: [Stores]
 *     summary: Email a verification code for store setup (creates no store)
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
 *     responses:
 *       200:
 *         description: Verification code sent
 */
router.post('/request-otp', protect, requestStoreSetupOtp);

/**
 * @openapi
 * /stores/register:
 *   post:
 *     tags: [Stores]
 *     summary: Register a new store for the current user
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
 *               address: { type: string }
 *     responses:
 *       201:
 *         description: Store registered
 */
router.post('/register', protect, registerStore);

/**
 * @openapi
 * /stores/verify:
 *   post:
 *     tags: [Stores]
 *     summary: Verify a newly registered store
 *     security:
 *       - bearerAuth: []
 */
router.post('/verify', protect, verifyStoreRegistration);

export default router;

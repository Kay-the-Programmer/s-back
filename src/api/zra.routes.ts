/**
 * ZRA Smart Invoice routes.
 *
 * Two shapes of caller, two permissions:
 *
 *  - SETUP is the owner's. It carries the shop's tax identity, so it sits
 *    behind `settings:manage` and nothing less.
 *  - THE QUEUE is the till's. A cashier's own till has to be able to claim
 *    and report filings while they sell, so those sit on `sales:perform`.
 *
 * Deliberately NOT behind `requireModule`. Compliance is not an upsell: a
 * shop that must file with ZRA must be able to, on whatever they pay us. The
 * day we put a tax obligation behind a tier is the day a shopkeeper is right
 * to be angry with us.
 */

import express from 'express';
import { protect } from '../middleware/auth.middleware';
import { requirePermission } from '../auth/rbac';
import {
    beginInitialize, claimWork, completeInitialize, getReceipt, getSetup,
    reportWork, retryAll, setEnabled, setRates,
} from '../controllers/zra.controller';

const router = express.Router();

// ── The owner's setup screen ──
router.get('/setup', protect, requirePermission('settings:read'), getSetup);
router.post('/initialize/begin', protect, requirePermission('settings:manage'), beginInitialize);
router.post('/initialize/complete', protect, requirePermission('settings:manage'), completeInitialize);
router.post('/enabled', protect, requirePermission('settings:manage'), setEnabled);
router.post('/rates', protect, requirePermission('settings:manage'), setRates);
router.post('/retry', protect, requirePermission('settings:manage'), retryAll);

// ── The till, which is the only machine that can reach the VSDC ──
router.get('/work', protect, requirePermission('sales:perform'), claimWork);
router.post('/work', protect, requirePermission('sales:perform'), reportWork);

// ── Printing ──
router.get('/receipt/:saleId', protect, requirePermission('sales:perform'), getReceipt);

export default router;

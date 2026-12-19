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
    beginInitialize, claimWork, classify, completeInitialize, getReceipt, getSetup,
    listProducts, reportWork, retryAll, setEnabled, setRates,
} from '../controllers/zra.controller';

const router = express.Router();

/**
 * Express 4 does not catch a rejected async handler: the request just hangs,
 * and the setup screen spins forever. Hand the error to the error middleware
 * so the owner gets an answer.
 */
const safe = (fn: (req: express.Request, res: express.Response) => Promise<unknown>): express.RequestHandler =>
    (req, res, next) => { fn(req, res).catch(next); };

// ── The owner's setup screen ──
router.get('/setup', protect, requirePermission('settings:read'), safe(getSetup));
router.post('/initialize/begin', protect, requirePermission('settings:manage'), safe(beginInitialize));
router.post('/initialize/complete', protect, requirePermission('settings:manage'), safe(completeInitialize));
router.post('/enabled', protect, requirePermission('settings:manage'), safe(setEnabled));
router.post('/rates', protect, requirePermission('settings:manage'), safe(setRates));
router.post('/retry', protect, requirePermission('settings:manage'), safe(retryAll));
router.get('/products', protect, requirePermission('settings:read'), safe(listProducts));
router.post('/products/classify', protect, requirePermission('settings:manage'), safe(classify));

// ── The till, which is the only machine that can reach the VSDC ──
router.get('/work', protect, requirePermission('sales:perform'), claimWork);
router.post('/work', protect, requirePermission('sales:perform'), reportWork);

// ── Printing ──
router.get('/receipt/:saleId', protect, requirePermission('sales:perform'), getReceipt);

export default router;

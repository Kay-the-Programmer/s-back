import express from 'express';
import { protect } from '../middleware/auth.middleware';
import { requirePermission } from '../auth/rbac';
import { requireModule } from '../middleware/entitlements.middleware';
import { MODULES } from '../services/entitlements.service';
import {
    createVariants, listVariants, updateVariantGroup,
    listBatches, labelBatch, listExpiring, writeOffBatch,
    transferDestinations, listTransfers, createTransfer, receiveTransfer, cancelTransfer,
    recordAppOpen,
} from '../controllers/inventory-depth.controller';

/**
 * Inventory depth: variants (sizes and colours), batches with expiry dates,
 * and transfers between branches. Variants and expiry are on every plan — a
 * one-till pharmacy needs expiry dates as much as a chain does. Transfers need
 * more than one shop, so they sit with the Branches plan (multi_shop).
 */
const router = express.Router();
router.use(protect);

const read = requirePermission('inventory:read');
const manage = requirePermission('inventory:manage');

router.post('/variants', manage, createVariants);
router.get('/variants/:groupId', read, listVariants);
router.patch('/variants/:groupId', manage, updateVariantGroup);

router.get('/batches', read, listBatches);
router.post('/batches', manage, labelBatch);
router.post('/batches/:id/write-off', manage, writeOffBatch);
router.get('/expiring', read, listExpiring);

const branches = requireModule(MODULES.MULTI_SHOP);
router.get('/transfers/destinations', manage, branches, transferDestinations);
router.get('/transfers', read, branches, listTransfers);
router.post('/transfers', manage, branches, createTransfer);
// Receiving is a counter job at the other shop, so inventory:read is enough there.
router.post('/transfers/:id/receive', read, branches, receiveTransfer);
router.post('/transfers/:id/cancel', manage, branches, cancelTransfer);

export const analyticsRouter = express.Router();
analyticsRouter.post('/app-open', protect, recordAppOpen);

export default router;

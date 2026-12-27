import express from 'express';
import { heavyReport } from '../db_client';
import {
    getReorderPoints, applyReorderPoints, getStockHealth, getPriceSuggestions, applyPrices,
    lookupBarcode, getDaySummary, getPriceForCost,
} from '../controllers/automation.controller';
import { protect, canManageInventory, adminOnly } from '../middleware/auth.middleware';

/**
 * Deterministic store automations (rules in services/automation.ts).
 * Every write recomputes on the server; the client only says which products.
 */
const router = express.Router();
router.use(protect);

router.get('/reorder-points', canManageInventory, heavyReport, getReorderPoints);
router.post('/reorder-points/apply', canManageInventory, applyReorderPoints);
router.get('/stock-health', canManageInventory, heavyReport, getStockHealth);
router.get('/prices', canManageInventory, heavyReport, getPriceSuggestions);
router.post('/prices/apply', canManageInventory, applyPrices);
router.get('/barcode/:code', canManageInventory, lookupBarcode);
router.get('/price-for-cost', canManageInventory, getPriceForCost);
// Profit and till variance: owners and admins only.
router.get('/day-summary', adminOnly, getDaySummary);

export default router;

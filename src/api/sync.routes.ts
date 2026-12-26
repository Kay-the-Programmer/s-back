import express from 'express';
import { protect } from '../middleware/auth.middleware';
import { listVersions } from '../services/list-versions.service';

const router = express.Router();

/**
 * The version of every list in the caller's shop, so a device can download only
 * the ones that changed. Says nothing about what is in them; each list still
 * checks its own permission when it is asked for.
 */
router.get('/versions', protect, async (req, res) => {
    const storeId = req.tenant?.storeId || req.user?.currentStoreId;
    if (!storeId) return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
    try {
        res.setHeader('Cache-Control', 'no-store');
        res.json({ storeId, versions: await listVersions(storeId, req.user?.role) });
    } catch (err: any) {
        console.error('[sync] versions failed:', err?.message);
        res.status(500).json({ message: 'Could not check for changes.' });
    }
});

export default router;

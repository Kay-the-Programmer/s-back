/**
 * GET /metrics — the one source of every summary number on every client.
 *
 *   ?scope=home|sales|inventory|procure|crm|lodge|bar|books   (default home)
 *   ?keys=revenue,low_stock          (instead of scope: exactly these)
 *   ?period=today|week|month|last_month|quarter|year|all     (default today)
 *   ?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD                 (a custom range)
 *   ?attention=1                     (also return the "needs attention" feed)
 *
 * Gating (role, plan, app switch) is per metric inside services/metrics —
 * a metric the caller may not see is left out and named in `withheld`, never
 * answered with a 403 that would blank a whole strip.
 */
import express from 'express';
import { asReport } from '../db_client';
import { protect } from '../middleware/auth.middleware';
import { computeMetrics, METRICS, MetricScope } from '../services/metrics.service';
import { Role } from '../auth/rbac';

const router = express.Router();

const SCOPES: MetricScope[] = ['home', 'sales', 'inventory', 'procure', 'crm', 'lodge', 'bar', 'books', 'orders'];

router.get('/', protect, async (req, res) => {
    const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
    if (!storeId) return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });

    const scope = SCOPES.includes(req.query.scope as MetricScope) ? req.query.scope as MetricScope : 'home';
    const keys = typeof req.query.keys === 'string' && req.query.keys.trim()
        ? req.query.keys.split(',').map(k => k.trim()).filter(Boolean).slice(0, 40)
        : undefined;

    try {
        // Figures over a long stretch read as much as a report does.
        const long = ['quarter', 'year', 'all'].includes(String(req.query.period))
            || Date.parse(String(req.query.endDate)) - Date.parse(String(req.query.startDate)) > 45 * 86400_000;
        const ask = () => computeMetrics({
            storeId,
            role: req.user?.role as Role,
            scope,
            keys,
            preset: req.query.period,
            startDate: req.query.startDate,
            endDate: req.query.endDate,
            withAttention: req.query.attention === '1' || req.query.attention === 'true',
        });
        res.json(await (long ? asReport(ask) : ask()));
    } catch (e: any) {
        console.error('[metrics] request failed:', e?.message);
        res.status(500).json({ message: 'Could not work out your figures. Try again in a moment.' });
    }
});

/** The catalogue itself — labels, formats and scopes — for settings screens and docs. */
router.get('/catalogue', protect, (_req, res) => {
    res.json(METRICS.map(({ key, label, format, scopes, requires, module, app }) => ({ key, label, format, scopes, requires, module, app })));
});

export default router;

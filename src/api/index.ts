import express from 'express';
import backupRoutes from './backups.routes';
import db from '../db_client';
import authRoutes from './auth.routes';
import productRoutes from './products.routes';
import salesRoutes from './sales.routes';
import aiRoutes from './ai.routes';
import agentRoutes from './agent.routes';
import zraRoutes from './zra.routes';
import customerRoutes from './customers.routes';
import crmRoutes from './crm.routes';
import supplierRoutes from './suppliers.routes';
import categoryRoutes from './categories.routes';
import userRoutes from './users.routes';
import returnRoutes from './returns.routes';
import purchaseOrderRoutes from './purchase-orders.routes';
import orderListRoutes from './order-lists.routes';
import stockTakeRoutes from './stock-takes.routes';
import automationRoutes from './automation.routes';
import cashSessionRoutes from './cash-sessions.routes';
import overrideRoutes from './overrides.routes';
import accountingRoutes from './accounting.routes';
import settingsRoutes from './settings.routes';
import reportRoutes from './reports.routes';
import metricsRoutes from './metrics.routes';
import auditRoutes from './audit.routes';
import storeRoutes from './stores.routes';
import superadminRoutes from './superadmin.routes';
import notificationRoutes from './notifications.routes';
import pushRoutes from './push.routes';
import expenseRoutes from './expenses.routes';
import salesDocumentRoutes from './sales-documents.routes';
import onboardingRoutes from './onboarding.routes';
import inventoryDepthRoutes, { analyticsRouter } from './inventory-depth.routes';
import subscriptionRoutes from './subscription.routes';
import verificationRoutes from './verification.routes';

import paymentRoutes from './payments.routes';
import recurringExpenseRoutes from './recurring-expenses.routes';


import whatsappRoutes from './whatsapp.routes';
import smsRoutes from './sms.routes';
import feedbackRoutes from './feedback.routes';
import releaseRoutes from './releases.routes';
import hospitalityRoutes from './hospitality.routes';
import lodgeRoutes from './lodge.routes';
import qrOrderingRoutes from './qr-ordering.routes';
import qrMenuRoutes from './qr-menu.routes';
import syncRoutes from './sync.routes';
import connectRoutes from './connect.routes';
import v1Routes from './v1.routes';

const router = express.Router();

// --- API Route Definitions ---
router.use('/auth', authRoutes);
router.use('/sync', syncRoutes);
// Other apps acting for a user: the "allow this app?" page, and what they may call.
router.use('/connect', connectRoutes);
router.use('/v1', v1Routes);
router.use('/products', productRoutes);
router.use('/sales', salesRoutes);
router.use('/ai', aiRoutes);
// The deterministic agent. /ai is the old free-text chat; /agent is the
// catalogue of actions that answer the same questions reproducibly.
router.use('/agent', agentRoutes);
// ZRA Smart Invoice. Not behind a tier: a shop that must file with the
// revenue authority must be able to, on whatever plan they pay us for.
router.use('/zra', zraRoutes);
router.use('/customers', customerRoutes);
router.use('/crm', crmRoutes);
router.use('/suppliers', supplierRoutes);
router.use('/categories', categoryRoutes);
router.use('/users', userRoutes);
router.use('/returns', returnRoutes);
router.use('/purchase-orders', purchaseOrderRoutes);
router.use('/order-lists', orderListRoutes);
router.use('/stock-takes', stockTakeRoutes);
router.use('/automation', automationRoutes);
router.use('/cash-sessions', cashSessionRoutes);
router.use('/overrides', overrideRoutes);
router.use('/accounting', accountingRoutes);
router.use('/settings', settingsRoutes);
router.use('/backups', backupRoutes);
router.use('/reports', reportRoutes);
router.use('/metrics', metricsRoutes);
router.use('/audit', auditRoutes);
router.use('/stores', storeRoutes);
router.use('/superadmin', superadminRoutes);
router.use('/notifications', notificationRoutes);
router.use('/push', pushRoutes);
router.use('/expenses', expenseRoutes);
router.use('/sales-documents', salesDocumentRoutes);
router.use('/onboarding', onboardingRoutes);
router.use('/inventory', inventoryDepthRoutes);
router.use('/analytics', analyticsRouter);
router.use('/subscriptions', subscriptionRoutes);
router.use('/verification', verificationRoutes);
router.use('/payments', paymentRoutes);
router.use('/recurring-expenses', recurringExpenseRoutes);
router.use('/whatsapp', whatsappRoutes);
router.use('/sms', smsRoutes);
router.use('/feedback', feedbackRoutes);
router.use('/releases', releaseRoutes);
router.use('/hospitality', hospitalityRoutes);
router.use('/lodge', lodgeRoutes);
router.use('/qr-ordering', qrOrderingRoutes);
// The customer-facing menu. PUBLIC: no protect, because whoever scanned the
// code is a customer at a table, not a user of the system.
router.use('/order', qrMenuRoutes);


/**
 * Health check.
 *
 * It touches the database on purpose. A process that is listening but cannot
 * reach Postgres serves errors on every till in the country, and a check that
 * only proves the HTTP server is up reports that as healthy - so an external
 * monitor watching it would stay quiet through the whole outage.
 *
 * 503 when the database is unreachable, so a monitor has something to alert on.
 * `SELECT 1` is cheap enough to poll every minute.
 */
const HEALTH_DB_TIMEOUT_MS = 3_000;

router.get('/health', async (_req, res) => {
    const timestamp = new Date().toISOString();
    try {
        // Bounded on purpose. A database that has CRASHED refuses the
        // connection and fails fast, but one that is merely wedged - frozen,
        // out of memory, out of disk - holds the socket open and never
        // answers, so an unbounded `SELECT 1` hangs instead of reporting.
        // Measured: with Postgres paused this endpoint returned nothing at
        // all until the client gave up. A health check that hangs is worse
        // than one that says it is unwell.
        await Promise.race([
            db.query('SELECT 1'),
            new Promise((_, reject) =>
                setTimeout(() => reject(new Error(`database did not answer in ${HEALTH_DB_TIMEOUT_MS}ms`)),
                    HEALTH_DB_TIMEOUT_MS).unref()),
        ]);
        res.status(200).json({ status: 'OK', database: 'up', timestamp });
    } catch (err: any) {
        console.error('[health] database unreachable:', err?.message);
        res.status(503).json({ status: 'DEGRADED', database: 'down', timestamp });
    }
});


export default router;
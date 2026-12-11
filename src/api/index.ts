import express from 'express';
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
import cashSessionRoutes from './cash-sessions.routes';
import overrideRoutes from './overrides.routes';
import accountingRoutes from './accounting.routes';
import settingsRoutes from './settings.routes';
import reportRoutes from './reports.routes';
import auditRoutes from './audit.routes';
import storeRoutes from './stores.routes';
import superadminRoutes from './superadmin.routes';
import notificationRoutes from './notifications.routes';
import pushRoutes from './push.routes';
import expenseRoutes from './expenses.routes';
import salesDocumentRoutes from './sales-documents.routes';
import onboardingRoutes from './onboarding.routes';
import subscriptionRoutes from './subscription.routes';
import verificationRoutes from './verification.routes';

import paymentRoutes from './payments.routes';
import recurringExpenseRoutes from './recurring-expenses.routes';


import whatsappRoutes from './whatsapp.routes';
import facebookRoutes from './facebook.routes';
import smsRoutes from './sms.routes';
import feedbackRoutes from './feedback.routes';
import releaseRoutes from './releases.routes';
import hospitalityRoutes from './hospitality.routes';
import lodgeRoutes from './lodge.routes';
import qrOrderingRoutes from './qr-ordering.routes';
import qrMenuRoutes from './qr-menu.routes';

const router = express.Router();

// --- API Route Definitions ---
router.use('/auth', authRoutes);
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
router.use('/cash-sessions', cashSessionRoutes);
router.use('/overrides', overrideRoutes);
router.use('/accounting', accountingRoutes);
router.use('/settings', settingsRoutes);
router.use('/reports', reportRoutes);
router.use('/audit', auditRoutes);
router.use('/stores', storeRoutes);
router.use('/superadmin', superadminRoutes);
router.use('/notifications', notificationRoutes);
router.use('/push', pushRoutes);
router.use('/expenses', expenseRoutes);
router.use('/sales-documents', salesDocumentRoutes);
router.use('/onboarding', onboardingRoutes);
router.use('/subscriptions', subscriptionRoutes);
router.use('/verification', verificationRoutes);
router.use('/payments', paymentRoutes);
router.use('/recurring-expenses', recurringExpenseRoutes);
router.use('/whatsapp', whatsappRoutes);
router.use('/facebook', facebookRoutes);
router.use('/sms', smsRoutes);
router.use('/feedback', feedbackRoutes);
router.use('/releases', releaseRoutes);
router.use('/hospitality', hospitalityRoutes);
router.use('/lodge', lodgeRoutes);
router.use('/qr-ordering', qrOrderingRoutes);
// The customer-facing menu. PUBLIC: no protect, because whoever scanned the
// code is a customer at a table, not a user of the system.
router.use('/order', qrMenuRoutes);


// A simple health check endpoint
router.get('/health', (req, res) => {
    res.status(200).json({ status: 'OK', timestamp: new Date().toISOString() });
});


export default router;
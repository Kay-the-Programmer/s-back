import express from 'express';
import { listStores, updateStore, createNotification, listSystemNotifications, getNotificationStatus, listRevenueSummary, listSubscriptionPayments, recordSubscriptionPayment, getStoreDetails, sendStoreNotification, setStoreModules, getStoreModules, updateStoreCapabilities, getStoreSmsSender, setStoreSmsSender, previewStoreDeletion, deleteStore, listStoreArchives, removeStoreArchive } from '../controllers/superadmin.controller';
import { handleSuperAdminChat } from '../controllers/ai.controller';
import {
    listCatalogModules, saveCatalogModule, removeCatalogModule,
    listCatalogPlans, saveCatalogPlan, removeCatalogPlan,
} from '../controllers/catalog.controller';
import {
    listEmailTemplatesHandler, createEmailTemplateHandler, updateEmailTemplateHandler,
    deleteEmailTemplateHandler, resetEmailTemplateHandler,
    previewEmailTemplateHandler, testEmailTemplateHandler,
} from '../controllers/email-templates.controller';
import {
    listReleasesAdmin, uploadRelease, updateRelease, deleteRelease,
} from '../controllers/releases.controller';
import releaseUpload from '../middleware/release-upload.middleware';
import { protect, superAdminOnly } from '../middleware/auth.middleware';
import { securityOverview } from '../controllers/security.controller';
import { appUsageReport } from '../controllers/inventory-depth.controller';

const router = express.Router();

/**
 * @openapi
 * /superadmin/stores:
 *   get:
 *     tags: [Super Admin]
 *     summary: List all stores in the system
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: List of all stores
 */
router.get('/stores', protect, superAdminOnly, listStores);
router.get('/security', protect, superAdminOnly, securityOverview);
// Which apps shops actually open — the data for deciding what to cut.
router.get('/analytics/app-usage', protect, superAdminOnly, appUsageReport);

/**
 * @openapi
 * /superadmin/stores/{id}:
 *   get:
 *     tags: [Super Admin]
 *     summary: Get store details by ID
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *   patch:
 *     tags: [Super Admin]
 *     summary: Update store details or status
 *     security:
 *       - bearerAuth: []
 */
router.get('/stores/:id', protect, superAdminOnly, getStoreDetails);
router.patch('/stores/:id', protect, superAdminOnly, updateStore);
// Which optional apps a store runs (menu till / Rooms). Separate from the
// subscription PATCH above: this is what the shop can DO, not what it owes.
router.patch('/stores/:id/capabilities', protect, superAdminOnly, updateStoreCapabilities);

/**
 * @openapi
 * /superadmin/stores/{id}/deletion-preview:
 *   get:
 *     tags: [Super Admin]
 *     summary: What deleting this store would destroy. Changes nothing.
 *     security:
 *       - bearerAuth: []
 */
router.get('/stores/:id/deletion-preview', protect, superAdminOnly, previewStoreDeletion);

/**
 * @openapi
 * /superadmin/stores/{id}:
 *   delete:
 *     tags: [Super Admin]
 *     summary: Erase a store and all its data. Irreversible; the store's name must be typed back.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: What was destroyed
 *       400:
 *         description: The typed name did not match
 */
router.delete('/stores/:id', protect, superAdminOnly, deleteStore);

/**
 * @openapi
 * /superadmin/store-archives:
 *   get:
 *     tags: [Super Admin]
 *     summary: Archives held from deleted stores, and how long they are kept
 *     security:
 *       - bearerAuth: []
 *   delete:
 *     tags: [Super Admin]
 *     summary: Delete one archive now, ahead of its retention
 *     security:
 *       - bearerAuth: []
 */
router.get('/store-archives', protect, superAdminOnly, listStoreArchives);
router.delete('/store-archives', protect, superAdminOnly, removeStoreArchive);

/**
 * @openapi
 * /superadmin/stores/{id}/notifications:
 *   post:
 *     tags: [Super Admin]
 *     summary: Send a notification to a specific store
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 */
router.post('/stores/:id/notifications', protect, superAdminOnly, sendStoreNotification);

/**
 * @openapi
 * /superadmin/stores/{id}/modules:
 *   get:
 *     tags: [Super Admin]
 *     summary: Get premium modules granted to a store
 *     security: [{ bearerAuth: [] }]
 *   put:
 *     tags: [Super Admin]
 *     summary: Grant/revoke premium modules for a store (unlock at a fee)
 *     security: [{ bearerAuth: [] }]
 */
router.get('/stores/:id/modules', protect, superAdminOnly, getStoreModules);
router.put('/stores/:id/modules', protect, superAdminOnly, setStoreModules);

/**
 * @openapi
 * /superadmin/stores/{id}/sms-sender:
 *   get:
 *     tags: [Super Admin]
 *     summary: A store's SMS display name and sender-id request
 *     security: [{ bearerAuth: [] }]
 *   put:
 *     tags: [Super Admin]
 *     summary: Approve, reject or revoke a store's alphanumeric SMS sender id
 *     description: >
 *       Not self-serve. The sender id must be registered with MTN/Airtel/Zamtel
 *       by the store before the networks will carry it, and the platform checks
 *       that the store is entitled to the brand it has asked for.
 *     security: [{ bearerAuth: [] }]
 */
router.get('/stores/:id/sms-sender', protect, superAdminOnly, getStoreSmsSender);
router.put('/stores/:id/sms-sender', protect, superAdminOnly, setStoreSmsSender);

/**
 * @openapi
 * /superadmin/notifications:
 *   post:
 *     tags: [Super Admin]
 *     summary: Create a system-wide notification
 *     security:
 *       - bearerAuth: []
 *   get:
 *     tags: [Super Admin]
 *     summary: Get all system notifications
 *     security:
 *       - bearerAuth: []
 */
router.post('/notifications', protect, superAdminOnly, createNotification);
router.get('/notifications', protect, superAdminOnly, listSystemNotifications);

/**
 * @openapi
 * /superadmin/notifications/{id}/status:
 *   get:
 *     tags: [Super Admin]
 *     summary: Get notification delivery status
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 */
router.get('/notifications/:id/status', protect, superAdminOnly, getNotificationStatus);

/**
 * @openapi
 * /superadmin/revenue/summary:
 *   get:
 *     tags: [Super Admin]
 *     summary: Get subscription revenue summary
 *     security:
 *       - bearerAuth: []
 */
router.get('/revenue/summary', protect, superAdminOnly, listRevenueSummary);

/**
 * @openapi
 * /superadmin/revenue/payments:
 *   get:
 *     tags: [Super Admin]
 *     summary: List all subscription payments
 *     security:
 *       - bearerAuth: []
 *   post:
 *     tags: [Super Admin]
 *     summary: Manually record a subscription payment
 *     security:
 *       - bearerAuth: []
 */
router.get('/revenue/payments', protect, superAdminOnly, listSubscriptionPayments);
router.post('/revenue/payments', protect, superAdminOnly, recordSubscriptionPayment);

// The /superadmin/refunds queue is not mounted: refund.service.ts was never
// written. Restore these routes with the service and its controller handlers.

/**
 * @openapi
 * /superadmin/ai/chat:
 *   post:
 *     tags: [Super Admin]
 *     summary: Chat with the superadmin AI assistant
 *     security:
 *       - bearerAuth: []
 */
router.post('/ai/chat', protect, superAdminOnly, handleSuperAdminChat);

/**
 * @openapi
 * /superadmin/catalog/modules:
 *   get: { tags: [Super Admin], summary: List add-on modules (catalog), security: [{ bearerAuth: [] }] }
 *   post: { tags: [Super Admin], summary: Create or update an add-on module, security: [{ bearerAuth: [] }] }
 */
router.get('/catalog/modules', protect, superAdminOnly, listCatalogModules);
router.post('/catalog/modules', protect, superAdminOnly, saveCatalogModule);
router.put('/catalog/modules/:id', protect, superAdminOnly, saveCatalogModule);
router.delete('/catalog/modules/:id', protect, superAdminOnly, removeCatalogModule);

/**
 * @openapi
 * /superadmin/catalog/plans:
 *   get: { tags: [Super Admin], summary: List subscription plans (catalog), security: [{ bearerAuth: [] }] }
 *   post: { tags: [Super Admin], summary: Create or update a subscription plan, security: [{ bearerAuth: [] }] }
 */
router.get('/catalog/plans', protect, superAdminOnly, listCatalogPlans);
router.post('/catalog/plans', protect, superAdminOnly, saveCatalogPlan);
router.put('/catalog/plans/:id', protect, superAdminOnly, saveCatalogPlan);
router.delete('/catalog/plans/:id', protect, superAdminOnly, removeCatalogPlan);

/*
 * The upsell campaign console and its funnel analytics used to be mounted
 * here. They authored and measured pitches for à-la-carte add-ons, which are
 * no longer sold — every tier includes every feature and the tiers differ on
 * capacity. Pricing per tier is edited under /superadmin/catalog.
 */


/**
 * @openapi
 * /superadmin/email-templates:
 *   get: { tags: [Super Admin], summary: List configurable email templates, security: [{ bearerAuth: [] }] }
 */
router.get('/email-templates', protect, superAdminOnly, listEmailTemplatesHandler);
router.post('/email-templates', protect, superAdminOnly, createEmailTemplateHandler);
router.put('/email-templates/:key', protect, superAdminOnly, updateEmailTemplateHandler);
router.delete('/email-templates/:key', protect, superAdminOnly, deleteEmailTemplateHandler);
router.post('/email-templates/:key/reset', protect, superAdminOnly, resetEmailTemplateHandler);
router.post('/email-templates/:key/preview', protect, superAdminOnly, previewEmailTemplateHandler);
router.post('/email-templates/:key/test', protect, superAdminOnly, testEmailTemplateHandler);

/**
 * @openapi
 * /superadmin/releases:
 *   get:
 *     tags: [Super Admin]
 *     summary: List every desktop release, published or not
 *     security:
 *       - bearerAuth: []
 *   post:
 *     tags: [Super Admin]
 *     summary: Upload a desktop installer (multipart; field name "file")
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       201:
 *         description: The created release, unpublished
 *       409:
 *         description: That version already exists for the platform
 */
router.get('/releases', protect, superAdminOnly, listReleasesAdmin);
router.post('/releases', protect, superAdminOnly, releaseUpload.single('file'), uploadRelease);

/**
 * @openapi
 * /superadmin/releases/{id}:
 *   patch:
 *     tags: [Super Admin]
 *     summary: Publish, unpublish or re-note a release
 *     security:
 *       - bearerAuth: []
 *   delete:
 *     tags: [Super Admin]
 *     summary: Delete a release and its installer file
 *     security:
 *       - bearerAuth: []
 */
router.patch('/releases/:id', protect, superAdminOnly, updateRelease);
router.delete('/releases/:id', protect, superAdminOnly, deleteRelease);

export default router;

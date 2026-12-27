import express from 'express';
import { heavyReport } from '../db_client';
import {
    getLoyaltyProgram, saveLoyaltyProgram,
    getRedemptions, createRedemption, getPointsEarned, getCustomerFigures,
    getMessageTemplates, createMessageTemplate, updateMessageTemplate, deleteMessageTemplate,
    sendCustomerEmail, getCustomerOutreach,
} from '../controllers/crm.controller';
import {
    getReminderSettings, putReminderSettings, previewReminderSettings, listReminders,
    patchCustomerCrm, getCustomerProfile, listTeam,
    listTasks, createTask, updateTask, deleteTask,
    listComplaints, createComplaint, updateComplaint,
} from '../controllers/crm-followups.controller';
import { protect, requirePermission } from '../middleware/auth.middleware';

const router = express.Router();

/**
 * @openapi
 * /crm/loyalty/program:
 *   get:
 *     tags: [CRM]
 *     summary: The store's loyalty program configuration (defaults when unset)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Loyalty configuration }
 *   put:
 *     tags: [CRM]
 *     summary: Save the store's loyalty program configuration
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Saved configuration }
 */
router.route('/loyalty/program')
    .get(protect, requirePermission('customers:read'), getLoyaltyProgram)
    .put(protect, requirePermission('customers:manage'), saveLoyaltyProgram);

/**
 * @openapi
 * /crm/loyalty/points:
 *   get:
 *     tags: [CRM]
 *     summary: Points earned per customer, from the ledger
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: customerId
 *         schema: { type: string }
 *     responses:
 *       200: { description: One row per customer who has earned points }
 */
router.get('/loyalty/points', protect, requirePermission('customers:read'), getPointsEarned);

/**
 * @openapi
 * /crm/customer-figures:
 *   get:
 *     tags: [CRM]
 *     summary: Lifetime spend, order count and first/last purchase per customer
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Figures over the whole sales history }
 */
router.get('/customer-figures', protect, requirePermission('customers:read'), heavyReport, getCustomerFigures);

/**
 * @openapi
 * /crm/loyalty/redemptions:
 *   get:
 *     tags: [CRM]
 *     summary: Redemption ledger for the store (optionally one customer)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: customerId
 *         schema: { type: string }
 *     responses:
 *       200: { description: Redemptions, newest first }
 *   post:
 *     tags: [CRM]
 *     summary: Redeem a customer's points for store credit (atomic)
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [customerId]
 *             properties:
 *               customerId: { type: string }
 *     responses:
 *       201: { description: Redemption recorded and store credit granted }
 *       409: { description: Program paused or not enough points }
 */
router.route('/loyalty/redemptions')
    .get(protect, requirePermission('customers:read'), getRedemptions)
    .post(protect, requirePermission('customers:manage'), createRedemption);

/**
 * @openapi
 * /crm/templates:
 *   get:
 *     tags: [CRM]
 *     summary: Reusable message templates for the store
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Templates }
 *   post:
 *     tags: [CRM]
 *     summary: Create a message template
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       201: { description: Created }
 */
router.route('/templates')
    .get(protect, requirePermission('messaging:read'), getMessageTemplates)
    .post(protect, requirePermission('messaging:manage'), createMessageTemplate);

/**
 * @openapi
 * /crm/templates/{id}:
 *   put:
 *     tags: [CRM]
 *     summary: Update a message template
 *     security: [{ bearerAuth: [] }]
 *   delete:
 *     tags: [CRM]
 *     summary: Delete a message template
 *     security: [{ bearerAuth: [] }]
 */
router.route('/templates/:id')
    .put(protect, requirePermission('messaging:manage'), updateMessageTemplate)
    .delete(protect, requirePermission('messaging:manage'), deleteMessageTemplate);

/**
 * @openapi
 * /crm/email:
 *   post:
 *     tags: [CRM]
 *     summary: Email a customer from the CRM
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [message]
 *             properties:
 *               customerId: { type: string }
 *               subject: { type: string }
 *               message: { type: string }
 *     responses:
 *       200: { description: Sent }
 *       400: { description: No valid address or empty message }
 *       502: { description: The transport rejected the email }
 */
router.post('/email', protect, requirePermission('messaging:send'), sendCustomerEmail);

/**
 * @openapi
 * /crm/outreach:
 *   get:
 *     tags: [CRM]
 *     summary: Email + SMS + WhatsApp outreach timeline for a customer
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: customerId
 *         schema: { type: string }
 *     responses:
 *       200: { description: Outreach entries, newest first }
 */
router.get('/outreach', protect, requirePermission('messaging:read'), getCustomerOutreach);

/**
 * @openapi
 * /crm/debt-reminders/settings:
 *   get:
 *     tags: [CRM]
 *     summary: Automatic debt reminder settings, and why they could not send (if so)
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: Settings } }
 *   put:
 *     tags: [CRM]
 *     summary: Save automatic debt reminder settings
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Saved }
 *       400: { description: The chosen channel cannot send yet }
 * /crm/debt-reminders/preview:
 *   post:
 *     tags: [CRM]
 *     summary: Who would be reminded today with these settings, and the wording. Sends nothing
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: Preview } }
 * /crm/debt-reminders:
 *   get:
 *     tags: [CRM]
 *     summary: Reminders already sent, newest first
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: Reminders } }
 * /crm/customers/{id}:
 *   patch:
 *     tags: [CRM]
 *     summary: Set a customer's tags, or pause their debt reminders
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: Updated customer } }
 * /crm/customers/{id}/profile:
 *   get:
 *     tags: [CRM]
 *     summary: Bookings, quotes, orders, rewards, reminders, follow-ups and complaints for one customer
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: Everything on file } }
 * /crm/tasks:
 *   get:
 *     tags: [CRM]
 *     summary: Follow-ups (status=open or done)
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: Follow-ups } }
 *   post:
 *     tags: [CRM]
 *     summary: Add a follow-up for a customer
 *     security: [{ bearerAuth: [] }]
 *     responses: { 201: { description: Created } }
 * /crm/complaints:
 *   get:
 *     tags: [CRM]
 *     summary: Complaints (status=open or resolved)
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: Complaints } }
 *   post:
 *     tags: [CRM]
 *     summary: Log a complaint from a customer
 *     security: [{ bearerAuth: [] }]
 *     responses: { 201: { description: Created } }
 */
const canRead = requirePermission('customers:read');
// Whoever serves customers may note what they need; settings stay with the owner.
const canNote = requirePermission('customers:create');
const canManage = requirePermission('customers:manage');

router.get('/debt-reminders', protect, canRead, listReminders);
router.route('/debt-reminders/settings')
    .get(protect, canRead, getReminderSettings)
    .put(protect, canManage, putReminderSettings);
router.post('/debt-reminders/preview', protect, canManage, previewReminderSettings);

router.patch('/customers/:id', protect, canNote, patchCustomerCrm);
router.get('/customers/:id/profile', protect, canRead, getCustomerProfile);
router.get('/team', protect, canRead, listTeam);

router.route('/tasks').get(protect, canRead, listTasks).post(protect, canNote, createTask);
router.route('/tasks/:id').patch(protect, canNote, updateTask).delete(protect, canNote, deleteTask);
router.route('/complaints').get(protect, canRead, listComplaints).post(protect, canNote, createComplaint);
router.patch('/complaints/:id', protect, canNote, updateComplaint);

export default router;

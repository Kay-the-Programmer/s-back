/**
 * QR ordering, the venue's side: the printed codes, the offers, the members
 * they bring in, and the queue of orders coming off the tables.
 *
 * Permissions follow who actually does the job, using the ones the system
 * already has rather than inventing more:
 *
 *   - the ORDER QUEUE is `tabs:operate` — the waiter's job, the same
 *     permission as taking an order onto a bill by hand, because that is
 *     exactly what accepting one does;
 *   - the CODES and the SWITCH are `settings:manage` — the owner's job. Staff
 *     hold `settings:read`, so a waiter can see the codes and reprint one
 *     without being able to retire a table;
 *   - OFFERS are the CRM's (`customers:read` / `customers:manage`), and
 *     texting one out is `messaging:send`, like every other outbound message.
 *
 * Nothing here is gated on the store's business mode. A shop that puts a code
 * on its counter is not doing anything a restaurant is not.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import {
    listCodes, createCodes, updateCode,
    getQrSettings, saveQrSettings,
    listOrders, acceptOrder, rejectOrder, releaseOrder, fulfillOrder,
    listPromotions, createPromotion, updatePromotion, notifyPromotion,
    listMembers, checkMemberPhone, confirmMemberPhone,
    listMemberRewards, lookupMemberReward, redeemMemberReward, grantMemberReward,
} from '../controllers/qr-ordering.controller';
import { protect } from '../middleware/auth.middleware';
import { requireModule } from '../middleware/entitlements.middleware';
import { MODULES } from '../services/plans';
import { requireAnyPermission, requirePermission } from '../auth/rbac';

const router = express.Router();

const memberCodeLimiter = rateLimit({
    windowMs: 60_000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false,
    keyGenerator: (req: any) => String(req.user.id),
    message: { message: 'Too many tries. Wait a minute and try again.' },
});

/**
 * @openapi
 * /qr-ordering/codes:
 *   get:
 *     tags: [QR Ordering]
 *     summary: Every table code, with the link each one encodes
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Codes and the venue's QR-ordering settings }
 *   post:
 *     tags: [QR Ordering]
 *     summary: Create one code, or a batch of them
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               label: { type: string, description: "Table 4, Bar, Patio 2" }
 *               labels: { type: array, items: { type: string } }
 *     responses:
 *       201: { description: Created, with any labels skipped as already in use }
 */
router.route('/codes')
    .get(protect, requirePermission('settings:read'), listCodes)
    // Gated at the point a shop OPENS the channel, not where a guest uses it.
    // Codes already printed and stuck to tables keep working whatever happens
    // to the subscription: a customer halfway through ordering their dinner is
    // not the right person to collect a bill from. A shop without the
    // capability simply cannot make new ones.
    .post(protect, requirePermission('settings:manage'), requireModule(MODULES.GUEST_ORDERING), createCodes);

/**
 * @openapi
 * /qr-ordering/codes/{id}:
 *   patch:
 *     tags: [QR Ordering]
 *     summary: Rename a code, or retire and restore it (the token never changes)
 *     security: [{ bearerAuth: [] }]
 */
router.patch('/codes/:id', protect, requirePermission('settings:manage'), updateCode);

/**
 * @openapi
 * /qr-ordering/settings:
 *   get:
 *     tags: [QR Ordering]
 *     summary: Whether table ordering is on, and the birthday reward
 *     security: [{ bearerAuth: [] }]
 *   put:
 *     tags: [QR Ordering]
 *     summary: Save those settings (only the fields sent are written)
 *     security: [{ bearerAuth: [] }]
 */
/*
 * Either door opens this row.
 *
 * It holds two different jobs that happen to live together: the SWITCH and the
 * birthday reward, which are the owner's (`settings:*`), and the GREETING and
 * the welcome offer, which are the CRM's (`customers:*`) and are edited on
 * Scan & rewards. One row, so a greeting changed in either place is the one
 * every scan reads; one endpoint, so the two cannot drift.
 */
router.route('/settings')
    .get(protect, requireAnyPermission('settings:read', 'customers:read'), getQrSettings)
    .put(protect, requireAnyPermission('settings:manage', 'customers:manage'), saveQrSettings);

/**
 * @openapi
 * /qr-ordering/orders:
 *   get:
 *     tags: [QR Ordering]
 *     summary: The order queue (status=live|pending|accepted|fulfilled|all)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Orders with their lines, oldest first }
 */
router.get('/orders', protect, requirePermission('tabs:operate'), listOrders);

/**
 * @openapi
 * /qr-ordering/orders/{id}/accept:
 *   post:
 *     tags: [QR Ordering]
 *     summary: Take an order — onto the table's bill, or into the cart to ring up now
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               intoTab:
 *                 type: boolean
 *                 description: Default true. False takes the order without opening a bill.
 *     responses:
 *       200: { description: The order, and the bill it went onto }
 *       409: { description: Another till already took it, or the table is being paid for }
 */
router.post('/orders/:id/accept', protect, requirePermission('tabs:operate'), acceptOrder);
router.post('/orders/:id/reject', protect, requirePermission('tabs:operate'), rejectOrder);
router.post('/orders/:id/release', protect, requirePermission('tabs:operate'), releaseOrder);

/**
 * @openapi
 * /qr-ordering/orders/{id}/fulfill:
 *   post:
 *     tags: [QR Ordering]
 *     summary: Mark an order sold against the sale that settled it
 *     description: >
 *       For the till that rings an order up directly. Orders that went onto a
 *       bill are stamped by closing the bill instead, inside the same
 *       transaction.
 *     security: [{ bearerAuth: [] }]
 */
router.post('/orders/:id/fulfill', protect, requirePermission('sales:perform'), fulfillOrder);

/**
 * @openapi
 * /qr-ordering/promotions:
 *   get:
 *     tags: [QR Ordering]
 *     summary: The venue's offers, and how many members could be texted
 *     security: [{ bearerAuth: [] }]
 *   post:
 *     tags: [QR Ordering]
 *     summary: Create an offer, shown on every member's menu
 *     security: [{ bearerAuth: [] }]
 */
router.route('/promotions')
    .get(protect, requirePermission('customers:read'), listPromotions)
    .post(protect, requirePermission('customers:manage'), createPromotion);

router.patch('/promotions/:id', protect, requirePermission('customers:manage'), updatePromotion);

/**
 * @openapi
 * /qr-ordering/promotions/{id}/notify:
 *   post:
 *     tags: [QR Ordering]
 *     summary: Text the offer to members who agreed to hear about them
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: How many were texted }
 *       402: { description: SMS is not included in this plan }
 *       503: { description: SMS is not configured on this server }
 */
router.post('/promotions/:id/notify', protect, requirePermission('messaging:send'), notifyPromotion);

/**
 * @openapi
 * /qr-ordering/members:
 *   get:
 *     tags: [QR Ordering]
 *     summary: Customers who joined from a table code, with points and order counts
 *     security: [{ bearerAuth: [] }]
 */
router.get('/members', protect, requirePermission('customers:read'), listMembers);
// A guest whose number was already on file shows staff a code. The first call
// says whose record it is, the second lets that phone see it.
router.get('/members/phone/:code', protect, requirePermission('sales:perform'), memberCodeLimiter, checkMemberPhone);
router.post('/members/phone/:code', protect, requirePermission('sales:perform'), memberCodeLimiter, confirmMemberPhone);

/**
 * Rewards: the codes a member carries away from a scan and brings back.
 *
 * Reading and granting are the CRM's (`customers:*`), because a reward is a
 * relationship with a customer. LOOKING ONE UP and SPENDING it are the till's
 * (`sales:perform`) — a cashier who can ring up a sale can honour the code the
 * customer is holding, without being able to mint one.
 */
router.get('/rewards', protect, requirePermission('customers:read'), listMemberRewards);
router.post('/rewards', protect, requirePermission('customers:manage'), grantMemberReward);
router.get('/rewards/lookup/:code', protect, requirePermission('sales:perform'), lookupMemberReward);
router.post('/rewards/:code/redeem', protect, requirePermission('sales:perform'), redeemMemberReward);

export default router;

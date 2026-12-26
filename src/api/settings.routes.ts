import express from 'express';
import { revalidate } from '../services/list-versions.service';
import { getSettings, updateSettings, uploadStoreLogo } from '../controllers/settings.controller';
import { getRoleReports, updateRoleReports } from '../controllers/role-reports.controller';
import { protect, adminOnly, requirePermission } from '../middleware/auth.middleware';
import { requireStoreOwner } from '../auth/rbac';
import upload from '../middleware/upload.middleware';

const router = express.Router();

// Store logo upload (multipart single "logo") — admin only.
router.post('/logo', protect, adminOnly, upload.single('logo'), uploadStoreLogo);

/**
 * @openapi
 * /settings:
 *   get:
 *     tags: [Settings]
 *     summary: Get store settings
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Store settings object
 *   put:
 *     tags: [Settings]
 *     summary: Update store settings (admin only)
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name: { type: string }
 *               taxRate: { type: number }
 *               currency:
 *                 type: object
 *                 properties:
 *                   symbol: { type: string }
 *                   code: { type: string }
 *                   position: { type: string, enum: [before, after] }
 *     responses:
 *       200:
 *         description: Updated settings
 */
router.route('/')
    .get(protect, requirePermission('settings:read'), revalidate('settings'), getSettings)
    .put(protect, adminOnly, updateSettings);

/**
 * @openapi
 * /settings/role-reports:
 *   get:
 *     tags: [Settings]
 *     summary: Which report cards each role is shown
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Every configurable role with its available cards and their state
 *   put:
 *     tags: [Settings]
 *     summary: Switch a report card on or off for a role (shop owner only)
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               role: { type: string, enum: [staff, inventory_manager] }
 *               cards:
 *                 type: object
 *                 additionalProperties: { type: boolean }
 *     responses:
 *       200:
 *         description: The role's cards after the change
 *       403:
 *         description: The caller holds admin but does not own this shop
 */
// Its own route rather than a field on PUT /settings — see the comment at the
// top of role-reports.controller.ts for why that distinction is load-bearing.
//
// READ is `adminOnly`, not `settings:read`. A cashier HOLDS settings:read —
// the till needs the currency, tax rate and receipt header — so gating on it
// let a cashier fetch the whole management surface, their own role's switches
// and the inventory manager's. It discloses no money, but the only consumer is
// the admin-only Team app, so there is no reason for it to answer them at all.
// The write was always owner-only; now the read matches.
router.route('/role-reports')
    .get(protect, adminOnly, getRoleReports)
    .put(protect, adminOnly, requireStoreOwner, updateRoleReports);

export default router;
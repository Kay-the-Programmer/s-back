import express from 'express';
import rateLimit from 'express-rate-limit';
import { connected, connectedApp, connectedStore } from '../middleware/connected-app.middleware';
import {
    getAccount, getImport, getStore, importProducts, knownOrigin, listProducts, listStores, revokeToken, token,
} from '../controllers/connected-apps.controller';

/**
 * What a connected app may use, and all it may use. The shop is always in the
 * address: the rest of the API works on whichever shop the user last switched
 * to, which another app must neither depend on nor change.
 */
const router = express.Router();
const wrap = (fn: express.RequestHandler): express.RequestHandler => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const limit = (windowMs: number, max: number, perConnection = false) => rateLimit({
    windowMs, limit: max, standardHeaders: 'draft-7', legacyHeaders: false,
    ...(perConnection ? { keyGenerator: (req: any) => connected(req).connectionId } : {}),
    message: { message: 'Too many requests. Wait a minute and try again.', code: 'RATE_LIMITED' },
});

const oauthLimit = limit(10 * 60_000, 120);
/**
 * @openapi
 * /v1/oauth/token:
 *   post:
 *     tags: [Connected apps]
 *     summary: Exchange a code (PKCE) or the refresh cookie for a 15-minute access token
 *     security: []
 * /v1/oauth/revoke:
 *   post:
 *     tags: [Connected apps]
 *     summary: Disconnect
 *     security: []
 */
router.post('/oauth/token', oauthLimit, knownOrigin, wrap(token));
router.post('/oauth/revoke', oauthLimit, knownOrigin, wrap(revokeToken));

/**
 * @openapi
 * /v1/account:
 *   get: { tags: [Connected apps], summary: The connected user }
 * /v1/stores:
 *   get: { tags: [Connected apps], summary: Shops the connected user can work in }
 * /v1/stores/{storeId}/products:
 *   get:
 *     tags: [Connected apps]
 *     summary: Products of one shop, 1000 at a time; pass `next` back as `after`
 *     parameters:
 *       - { in: path, name: storeId, required: true, schema: { type: string } }
 *       - { in: query, name: after, schema: { type: string } }
 * /v1/stores/{storeId}/products/bulk-import:
 *   post:
 *     tags: [Connected apps]
 *     summary: Add or update up to 200 products, each on its own
 *     description: >
 *       `importId` and each `rowId` are chosen by the app. Sending the same pair
 *       again returns the first result and writes nothing. An update names the
 *       product and the fields to change; everything else is left alone.
 *     parameters:
 *       - { in: path, name: storeId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [importId, rows]
 *             properties:
 *               importId: { type: string }
 *               rows:
 *                 type: array
 *                 items:
 *                   type: object
 *                   required: [rowId, action, fields]
 *                   properties:
 *                     rowId: { type: string }
 *                     action: { type: string, enum: [create, update] }
 *                     productId: { type: string }
 *                     updateFields: { type: array, items: { type: string } }
 *                     allowSameName: { type: boolean }
 *                     fields:
 *                       type: object
 *                       properties:
 *                         name: { type: string }
 *                         sku: { type: string }
 *                         barcode: { type: string }
 *                         category: { type: string }
 *                         costPrice: { type: number }
 *                         price: { type: number }
 *                         quantity: { type: number }
 *                         unit: { type: string, enum: [unit, kg] }
 *                         description: { type: string }
 *                         expiryDate: { type: string, format: date }
 * /v1/stores/{storeId}/imports/{importId}:
 *   get: { tags: [Connected apps], summary: The rows an import has already written }
 */
const perMinute = () => limit(60_000, 60, true);
router.get('/account', connectedApp('stores:read'), perMinute(), getAccount);
router.get('/stores', connectedApp('stores:read'), perMinute(), wrap(listStores));
router.get('/stores/:storeId', connectedApp('stores:read'), perMinute(), connectedStore, wrap(getStore));
router.get('/stores/:storeId/products', connectedApp('products:read'), perMinute(), connectedStore, wrap(listProducts));
router.post('/stores/:storeId/products/bulk-import', connectedApp('products:write'), perMinute(), connectedStore, wrap(importProducts));
router.get('/stores/:storeId/imports/:importId', connectedApp('products:read'), perMinute(), connectedStore, wrap(getImport));

export default router;

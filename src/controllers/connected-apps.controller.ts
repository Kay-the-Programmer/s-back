import express from 'express';
import db from '../db_client';
import { auditService } from '../services/audit.service';
import { sendIfBooksLocked } from '../services/accounting.service';
import { storeProblem } from '../services/store-standing';
import { findClient, isIntegrationOrigin, redirectAllowed, SCOPES, Scope, IntegrationClient } from '../services/integrations/clients';
import {
    ACCESS_TTL_S, CHALLENGE, CONNECTION_TTL_DAYS, endConnection, Grant, issueCode, OAuthError, redeemCode, refreshGrant,
} from '../services/integrations/oauth.service';
import { bulkImport, MAX_BATCH } from '../services/integrations/bulk-import.service';
import { asUser, connected, mayConnect, SHOP_ACCESS } from '../middleware/connected-app.middleware';
import { readCookie } from '../auth/session-cookie';

// ── The user's side: SalePilot's own page asks "allow this app?" ─────────────

type Ask = { client: IntegrationClient; redirectUri: string; challenge: string; scopes: Scope[]; state: string };

/** What an app is asking for, checked. Text back means the request itself is wrong. */
const readAsk = (q: any): Ask | string => {
    const client = findClient(q?.client_id);
    if (!client) return 'SalePilot does not know the app that sent you here.';
    if (!redirectAllowed(client, q.redirect_uri)) return `${client.name} is not running at an address SalePilot trusts.`;
    if (q.response_type !== 'code' || q.code_challenge_method !== 'S256' || !CHALLENGE.test(String(q.code_challenge ?? ''))) {
        return `${client.name} sent an incomplete request. Go back and connect again.`;
    }
    const state = String(q.state ?? '');
    if (state.length < 16 || state.length > 200) return `${client.name} sent an incomplete request. Go back and connect again.`;
    const scopes = String(q.scope ?? '').split(' ').filter(Boolean) as Scope[];
    if (!scopes.length || scopes.some(s => !client.scopes.includes(s))) return `${client.name} asked for something it may not have.`;
    return { client, redirectUri: q.redirect_uri, challenge: q.code_challenge, scopes: [...new Set(scopes)], state };
};

const NOT_ALLOWED = 'Only a shop owner or an inventory manager can connect this app.';

/** GET /connect/request — what the consent page shows. */
export const getConnectRequest = async (req: express.Request, res: express.Response) => {
    const ask = readAsk(req.query);
    if (typeof ask === 'string') return res.status(400).json({ message: ask, code: 'INVALID_REQUEST' });
    const { rows } = await db.query(`SELECT id, name FROM stores WHERE ${SHOP_ACCESS} ORDER BY created_at`, [req.user!.id]);
    res.json({
        app: { name: ask.client.name, address: new URL(ask.redirectUri).host },
        permissions: ask.scopes.map(s => SCOPES[s]),
        account: { name: req.user!.name, email: req.user!.email },
        stores: rows,
        allowed: mayConnect(req.user!.role),
        ...(mayConnect(req.user!.role) ? {} : { reason: NOT_ALLOWED }),
    });
};

/** POST /connect/approve — the user said yes. */
export const approveConnect = async (req: express.Request, res: express.Response) => {
    const ask = readAsk(req.body);
    if (typeof ask === 'string') return res.status(400).json({ message: ask, code: 'INVALID_REQUEST' });
    if (!mayConnect(req.user!.role)) return res.status(403).json({ message: NOT_ALLOWED, code: 'FORBIDDEN' });
    const code = await issueCode({
        clientId: ask.client.id, userId: req.user!.id, redirectUri: ask.redirectUri, codeChallenge: ask.challenge, scopes: ask.scopes,
    });
    await auditService.log(req.user!, 'App Connected', `${ask.client.name} was allowed to see and add products`);
    res.json({ redirectTo: `${ask.redirectUri}?${new URLSearchParams({ code, state: ask.state })}` });
};

// ── The app's side: /api/v1 ──────────────────────────────────────────────────

const REFRESH_COOKIE = 'sp_connect';
/**
 * Out of reach of the page's own scripts, sent to these two addresses only,
 * and never from another site. The app has to live on the same site as the API
 * (import.salepilot.space with api.salepilot.space) for a browser to send it;
 * anywhere else the user is simply asked to connect again.
 */
const cookieOptions = (): express.CookieOptions => ({
    httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production', path: '/api/v1/oauth',
});

const sendGrant = (res: express.Response, grant: Grant) => {
    if (grant.refreshToken) {
        res.cookie(REFRESH_COOKIE, grant.refreshToken, { ...cookieOptions(), maxAge: CONNECTION_TTL_DAYS * 86400_000 });
    }
    res.set('Cache-Control', 'no-store');
    res.json({ access_token: grant.accessToken, token_type: 'Bearer', expires_in: ACCESS_TTL_S, scope: grant.scopes.join(' ') });
};

/** These two act on a cookie, so they answer only to pages we know. */
export const knownOrigin = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const origin = req.get('origin');
    if (!origin || !isIntegrationOrigin(origin)) return res.status(403).json({ error: 'invalid_client', message: 'Unknown app.' });
    next();
};

export const token = async (req: express.Request, res: express.Response) => {
    const b = req.body ?? {};
    try {
        const client = findClient(b.client_id);
        if (!client) throw new OAuthError('invalid_client', 'Unknown app.');
        if (b.grant_type === 'authorization_code') {
            const grant = await redeemCode({
                code: String(b.code ?? ''), verifier: String(b.code_verifier ?? ''), clientId: client.id, redirectUri: String(b.redirect_uri ?? ''),
            });
            return sendGrant(res, grant);
        }
        if (b.grant_type === 'refresh_token') {
            const refresh = readCookie(req, REFRESH_COOKIE);
            if (!refresh) throw new OAuthError('invalid_grant', 'Connect your SalePilot account.');
            return sendGrant(res, await refreshGrant(refresh, client.id));
        }
        throw new OAuthError('invalid_request', 'Unknown request.');
    } catch (e) {
        if (!(e instanceof OAuthError)) throw e;
        if (b.grant_type === 'refresh_token') res.clearCookie(REFRESH_COOKIE, cookieOptions());
        res.status(e.code === 'invalid_client' ? 401 : 400).json({ error: e.code, message: e.message });
    }
};

/** Always succeeds: "not connected" is what was asked for. */
export const revokeToken = async (req: express.Request, res: express.Response) => {
    const bearer = (req.headers.authorization || '').startsWith('Bearer ') ? req.headers.authorization!.slice(7) : '';
    for (const t of [readCookie(req, REFRESH_COOKIE), bearer]) {
        const ended = t ? await endConnection(t) : null;
        if (!ended) continue;
        const { rows } = await db.query('SELECT id, name, email, role, current_store_id FROM users WHERE id = $1', [ended.userId]);
        if (rows[0]) {
            await auditService.log({ ...rows[0], currentStoreId: rows[0].current_store_id }, 'App Disconnected', findClient(ended.clientId)?.name ?? ended.clientId);
        }
    }
    res.clearCookie(REFRESH_COOKIE, cookieOptions());
    res.json({ disconnected: true });
};

export const getAccount = (req: express.Request, res: express.Response) => {
    const u = connected(req);
    res.json({ id: u.id, name: u.name, email: u.email, role: u.role });
};

const storeOut = async (s: any) => {
    const settings = (await db.query('SELECT currency FROM store_settings WHERE store_id = $1', [s.id])).rows[0];
    const problem = storeProblem(s);
    return {
        id: s.id, name: s.name, currency: settings?.currency ?? null,
        available: !problem, ...(problem ? { reason: problem.body.message } : {}),
    };
};

export const listStores = async (req: express.Request, res: express.Response) => {
    const { rows } = await db.query(`SELECT * FROM stores WHERE ${SHOP_ACCESS} ORDER BY created_at`, [connected(req).id]);
    res.json({ stores: await Promise.all(rows.map(storeOut)) });
};

export const getStore = async (req: express.Request, res: express.Response) => {
    res.json(await storeOut((req as any).connectedStore));
};

const PAGE = 1000;

/** Every product, archived ones too: their SKU and barcode are still taken. */
export const listProducts = async (req: express.Request, res: express.Response) => {
    const after = String(req.query.after ?? '');
    const { rows } = await db.query(
        `SELECT p.id, p.name, p.sku, p.barcode, p.price, p.cost_price, p.stock, p.unit_of_measure, p.description, p.status,
                p.item_kind, p.expiry_date, c.name AS category,
                COALESCE((SELECT array_agg(k->>'barcode') FROM jsonb_array_elements(
                    CASE WHEN jsonb_typeof(p.sell_packs) = 'array' THEN p.sell_packs ELSE '[]'::jsonb END) k
                  WHERE COALESCE(k->>'barcode','') <> ''), '{}') AS pack_barcodes
           FROM products p LEFT JOIN categories c ON c.id = p.category_id
          WHERE p.store_id = $1 AND p.id > $2 ORDER BY p.id LIMIT ${PAGE + 1}`,
        [req.params.storeId, after],
    );
    const page = rows.slice(0, PAGE);
    res.json({
        products: page.map((p: any) => ({
            id: p.id, name: p.name, sku: p.sku, barcode: p.barcode, packBarcodes: p.pack_barcodes, category: p.category,
            price: p.price, costPrice: p.cost_price, quantity: p.stock, unit: p.unit_of_measure, description: p.description,
            expiryDate: p.expiry_date, archived: p.status === 'archived', kind: p.item_kind,
        })),
        next: rows.length > PAGE ? page[page.length - 1].id : null,
    });
};

const KEY = /^[A-Za-z0-9_-]{8,64}$/;

export const importProducts = async (req: express.Request, res: express.Response) => {
    const { importId, rows } = req.body ?? {};
    if (typeof importId !== 'string' || !KEY.test(importId)) return res.status(400).json({ message: 'The import has no valid number.', code: 'INVALID_REQUEST' });
    if (!Array.isArray(rows) || !rows.length || rows.length > MAX_BATCH) {
        return res.status(400).json({ message: `Send between 1 and ${MAX_BATCH} products at a time.`, code: 'INVALID_REQUEST' });
    }
    const ids = rows.map((r: any) => r?.rowId);
    if (ids.some(id => typeof id !== 'string' || !KEY.test(id)) || new Set(ids).size !== ids.length) {
        return res.status(400).json({ message: 'Every product needs its own row number.', code: 'INVALID_REQUEST' });
    }
    const user = connected(req);
    const { storeId } = req.params;
    try {
        const outcome = await bulkImport({ storeId, userId: user.id, clientId: user.clientId, importId, rows });
        if (outcome.created || outcome.updated) {
            auditService.log(asUser(user, storeId), 'Products Imported',
                `${findClient(user.clientId)?.name}: ${outcome.created} added, ${outcome.updated} updated, ${outcome.failed} refused (import ${importId})`,
            ).catch(e => console.error('[bulk-import] audit failed:', e));
        }
        res.json({ importId, ...outcome });
    } catch (e: any) {
        if (sendIfBooksLocked(res, e)) return;
        console.error('[bulk-import] batch failed:', e);
        res.status(500).json({ message: 'This batch could not be saved. None of it was added.', code: 'BATCH_FAILED' });
    }
};

/** What an import has already written, for a device that lost the reply. */
export const getImport = async (req: express.Request, res: express.Response) => {
    const { rows } = await db.query(
        `SELECT r.row_key, r.action, r.product_id FROM product_import_rows r JOIN product_imports i ON i.id = r.import_id
          WHERE i.store_id = $1 AND i.import_key = $2`, [req.params.storeId, req.params.importId]);
    res.json({ importId: req.params.importId, rows: rows.map((r: any) => ({ rowId: r.row_key, status: r.action, productId: r.product_id })) });
};

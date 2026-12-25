import jwt from 'jsonwebtoken';
import db from '../db_client';
import express from 'express';
import { User } from '../types';
import { authorize, requirePermission, roleHasPermission, Role } from '../auth/rbac';
import { deriveIsStoreOwner } from '../auth/ownership';
import { tokenFromRequest } from '../auth/session-cookie';
import { GRACE_DAYS } from '../services/plan-modules';

// Re-export the centralized RBAC helpers so routes can import everything
// authorization-related from a single module if they prefer.
export { authorize, requirePermission, requireAnyPermission, roleHasPermission, ROLE_PERMISSIONS, permissionsForRole } from '../auth/rbac';
export type { Role, Permission } from '../auth/rbac';

// In production a missing JWT_SECRET must be a hard failure: falling back to a
// publicly-known string would make every auth token forgeable.
if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET) {
    throw new Error('FATAL: JWT_SECRET must be set in production.');
}
const JWT_SECRET = process.env.JWT_SECRET || 'CHANGE_ME_DEV_ONLY';

// Per-request auth logging is opt-in (AUTH_DEBUG=true): it floods production
// logs (2 lines × every request × every polling client) and leaks token prefixes.
const AUTH_DEBUG = process.env.AUTH_DEBUG === 'true';

// Simple in-memory cache for user records to reduce per-request DB lookups
// Keyed by user id, with a short TTL to balance freshness and performance
const USER_CACHE_TTL_MS = parseInt(process.env.AUTH_USER_CACHE_TTL_MS || '60000', 10); // default 60s
const userCache = new Map<string, { user: any; expires: number }>();

export const invalidateUserCache = (userId: string) => {
    userCache.delete(userId);
};

/** Who a token says it is, if we signed it. Quick: does not ask whether it has since been revoked. */
export const tokenSubject = (token: string): string | null => {
    try {
        return (jwt.verify(token, JWT_SECRET) as { id?: string }).id || null;
    } catch {
        return null;
    }
};

/**
 * The user a session token belongs to right now, or null if it is not valid,
 * has been revoked, or the account is gone. For connections that do not pass
 * through `protect` (the live-update socket). Never cached.
 */
export const userForToken = async (token: string): Promise<{
    id: string; role: string; current_store_id: string | null; is_verified: boolean;
} | null> => {
    let decoded: { id: string; tv?: number };
    try {
        decoded = jwt.verify(token, JWT_SECRET) as { id: string; tv?: number };
    } catch {
        return null;
    }
    const { rows } = await db.query(
        'SELECT id, role, current_store_id, is_verified, token_version FROM users WHERE id = $1',
        [decoded.id],
    );
    const user = rows[0];
    if (!user || (Number(decoded.tv) || 0) !== (Number(user.token_version) || 0)) return null;
    return user;
};

export const protect = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    // Either credential is accepted: the Authorization header (native clients,
    // tests, and web sessions signed in before cookies existed) or the httpOnly
    // session cookie. The header wins when both are present, so nothing about
    // the existing clients changes. See auth/session-cookie.ts.
    const token = tokenFromRequest(req);
    const url = req.originalUrl || req.url;

    if (AUTH_DEBUG) console.log(`[auth] Request to ${url} | credential: ${token ? (req.headers.authorization ? 'header' : 'cookie') : 'none'}`);

    if (token) {
        try {
            const decoded = jwt.verify(token, JWT_SECRET) as { id: string; tv?: number };

            // Try cache first unless this is an explicit freshness-critical endpoint (e.g., /api/auth/me)
            let dbUser: any | undefined;
            const now = Date.now();
            const currentUrl = (req.originalUrl || req.url || '').toLowerCase();
            const isFreshUserRequest = currentUrl.endsWith('/auth/me') || currentUrl.includes('/auth/me?');
            const cacheEntry = userCache.get(decoded.id);
            if (!isFreshUserRequest && cacheEntry && cacheEntry.expires > now && cacheEntry.user && cacheEntry.user.current_store_id) {
                dbUser = cacheEntry.user;
            } else {
                const result = await db.query(`
                    SELECT u.id, u.name, u.email, u.role, u.phone, u.current_store_id, u.is_verified,
                           u.token_version,
                           s.status AS store_status,
                           s.subscription_status, s.subscription_ends_at, s.subscription_plan,
                           -- Who owns the shop this person is standing in. The join
                           -- is already here for the subscription fields, so knowing
                           -- the owner costs nothing extra.
                           s.owner_id
                    FROM users u
                    LEFT JOIN stores s ON u.current_store_id = s.id
                    WHERE u.id = $1
                `, [decoded.id]);
                dbUser = result.rows[0] as any;
                if (dbUser) {
                    // If TTL is 0 (disabled), do not cache
                    if (USER_CACHE_TTL_MS > 0) {
                        userCache.set(decoded.id, { user: dbUser, expires: now + USER_CACHE_TTL_MS });
                    } else {
                        userCache.delete(decoded.id);
                    }
                }
            }
            if (!dbUser) {
                return res.status(401).json({ message: 'Not authorized, user not found', code: 'USER_NOT_FOUND' });
            }

            // ── Session revocation ──────────────────────────────────────────────
            // A token is only as current as the token_version it was signed with.
            // If the column has moved on, this token belongs to a session that
            // was deliberately ended — a password change, a role change, or an
            // explicit sign-out-everywhere — and it stops working here, decades
            // before its 30-day expiry would have retired it.
            //
            // A token signed before this check existed carries no `tv` claim at
            // all; it reads as 0 and matches the column default, so deploying
            // this does not sign everyone out. Only an actual bump does.
            const tokenVersion = typeof decoded.tv === 'number' ? decoded.tv : 0;
            const currentVersion = typeof dbUser.token_version === 'number' ? dbUser.token_version : 0;
            if (tokenVersion !== currentVersion) {
                // Evict the cached row too: this request proved the token is
                // stale, and holding the row would keep answering with it.
                userCache.delete(decoded.id);
                return res.status(401).json({
                    message: 'Session ended, please sign in again',
                    code: 'SESSION_REVOKED',
                });
            }
            if (dbUser.current_store_id) {
                // Attach tenant context for convenience
                (req as any).tenant = { storeId: dbUser.current_store_id };
            }
            // Normalize to camelCase for req.user
            const user: User = {
                id: dbUser.id,
                name: dbUser.name,
                email: dbUser.email,
                phone: dbUser.phone,
                role: dbUser.role,
                currentStoreId: dbUser.current_store_id || undefined,
                isVerified: dbUser.is_verified,
                storeStatus: dbUser.store_status,
                subscriptionStatus: dbUser.subscription_status,
                subscriptionEndsAt: dbUser.subscription_ends_at,
                subscriptionPlan: dbUser.subscription_plan,
                isStoreOwner: deriveIsStoreOwner(dbUser),
            };
            req.user = user;

            // ── Email-verification gate (unbypassable choke point) ──────────────
            // Every protected route passes through here, so no token — however it
            // was obtained — grants access to any application resource while the
            // account's email is unverified. The ONLY endpoints reachable while
            // unverified are the ones required to complete verification or inspect
            // the session. `superadmin` is exempt: it is a seeded platform operator
            // and can never be reached through self-registration (registerUser and
            // googleLogin hardcode non-superadmin roles).
            const lowerUrl = (req.originalUrl || req.url || '').toLowerCase();
            const verificationExempt = /^\/api\/auth\/(me|resend-verification|verify-registration|verify-email|logout)(\/|\?|$)/.test(lowerUrl);
            if (!user.isVerified && user.role !== 'superadmin' && !verificationExempt) {
                return res.status(403).json({
                    message: 'Please verify your email address to continue.',
                    code: 'EMAIL_NOT_VERIFIED',
                    requiresVerification: true,
                    email: user.email,
                });
            }

            // Enforce store activation unless superadmin.
            // Store-agnostic routes are exempt: /auth/* (session) and /stores/*
            // (the Business Manager — check-name, register, mine, summary,
            // switch, verify are all account-level). Without this, an owner
            // whose ACTIVE store is suspended could never switch to one of
            // their healthy businesses — the whole account would be bricked.
            const enforcePath = (req.originalUrl || req.url || '').toLowerCase();
            // Billing must stay reachable from inside the lock, or a store that
            // has run out of trial can never pay its way back in — the same
            // catch-22 the notification exemption below avoids. `subscriptions`
            // carries the plans and the checkout (`/subscriptions/pay`), which
            // is all that is needed.
            //
            // Deliberately NOT `/payments`: that is the Lenco charge the till
            // and the storefront use to take money from a CUSTOMER, so
            // exempting it would let a suspended or unpaid shop keep trading
            // on mobile money with the rest of the app locked.
            const storeAgnostic = /^\/api\/(auth|stores|subscriptions)(\/|$|\?)/.test(enforcePath);
            // Notification polling stays reachable even when the store is
            // suspended/canceled: it's the only channel that can still deliver the
            // suspend/cancel notice explaining why access was cut off. Blocking it
            // would create a catch-22 where the notice can never be seen.
            const isNotificationRead =
                (req.method === 'GET' && /^\/api\/notifications(\/|$|\?)/.test(enforcePath))
                // Dismissing one too, or the notice comes back on every poll.
                || (req.method === 'PATCH' && /^\/api\/notifications\/[^/?]+\/read(\/|$|\?)/.test(enforcePath))
                // And registering a device, so the notice can reach a phone.
                || /^\/api\/push\/(un)?subscribe(\/|$|\?)/.test(enforcePath);
            try {
                if (!storeAgnostic && !isNotificationRead && user.currentStoreId && user.role !== 'superadmin' && user.role !== 'customer') {
                    const storeRes = await db.query('SELECT status, subscription_status, subscription_ends_at, status_reason FROM stores WHERE id = $1', [user.currentStoreId]);
                    const store = storeRes.rows[0];
                    if (!store) {
                        return res.status(403).json({ message: 'Store not found or not accessible' });
                    }
                    if (store.status !== 'active') {
                        const reason = String(store.status_reason || '').trim();
                        return res.status(403).json({
                            message: `Store is ${store.status}.${reason ? ` Reason: ${reason}.` : ''} Please contact support.`,
                            code: 'STORE_INACTIVE',
                            storeStatus: store.status,
                        });
                    }
                    if (store.subscription_status === 'canceled') {
                        return res.status(403).json({ message: 'Subscription canceled. Store is not accessible.', code: 'SUBSCRIPTION_CANCELED' });
                    }
                    // SalePilot is a paid product: there is no free tier behind
                    // the trial any more, so an unpaid store loses access. The
                    // cut is deliberately NOT at the expiry date — GRACE_DAYS
                    // of slack keep a till trading while a mobile-money payment
                    // clears, and the client warns throughout. Past that, the
                    // shop must pay to carry on.
                    //
                    // Computed from the dates rather than trusting the nightly
                    // lifecycle job to have marked the row: if the job is late
                    // or has not run, a lapsed store must still be locked, and
                    // a store inside its grace must still be let through even
                    // if the job marked it past_due early.
                    const endsAt = store.subscription_ends_at ? new Date(store.subscription_ends_at) : null;
                    const lockedAt = endsAt ? new Date(endsAt.getTime() + GRACE_DAYS * 86400000) : null;
                    const lapsed = lockedAt ? Date.now() > lockedAt.getTime() : store.subscription_status === 'past_due';
                    if (lapsed) {
                        const wasTrial = store.subscription_status === 'trial';
                        return res.status(402).json({
                            message: wasTrial
                                ? 'Your free trial has ended. Choose a plan to carry on using SalePilot.'
                                : 'This shop has no active subscription. Choose a plan to carry on using SalePilot.',
                            code: 'SUBSCRIPTION_REQUIRED',
                            subscriptionStatus: store.subscription_status,
                            endedAt: store.subscription_ends_at,
                            action: 'upgrade',
                        });
                    }
                }
            } catch (e) {
                console.error('Store enforcement error', e);
                // Fail closed for safety
                return res.status(403).json({ message: 'Access denied due to store status' });
            }

            next();
        } catch (error: any) {
            console.error('[auth] JWT verification failed:', error.message);
            // The reason stays in the server log. The only distinction the
            // client needs is "expired" (refresh and retry) versus anything
            // else; echoing error.message back described our token internals
            // to an unauthenticated caller.
            const expired = error?.name === 'TokenExpiredError';
            return res.status(401).json({
                message: expired ? 'Session expired, please sign in again' : 'Not authorized, token failed',
                code: expired ? 'TOKEN_EXPIRED' : 'TOKEN_INVALID'
            });
        }
    }

    if (!token) {
        return res.status(401).json({ 
            message: 'Not authorized, no token',
            code: 'NO_TOKEN'
        });
    }
};

export const optionalProtect = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    // Same dual credential as `protect`; identity stays optional here.
    const token = tokenFromRequest(req);
    if (token) {
        try {
            const decoded = jwt.verify(token, JWT_SECRET) as { id: string; tv?: number };

            const result = await db.query(`
                SELECT u.id, u.name, u.email, u.role, u.phone, u.current_store_id, u.is_verified,
                       u.token_version,
                       s.subscription_status, s.subscription_ends_at, s.subscription_plan,
                       s.owner_id
                FROM users u
                LEFT JOIN stores s ON u.current_store_id = s.id
                WHERE u.id = $1
            `, [decoded.id]);
            const dbUser = result.rows[0];

            // Same revocation rule as `protect`, so a signed-out token cannot
            // still be used to identify its owner on the public storefront
            // routes (where identity drives things like trade pricing). The
            // contract here is "optional", so a revoked token simply means no
            // user rather than an error: the request continues anonymously.
            const tv = typeof decoded.tv === 'number' ? decoded.tv : 0;
            const current = typeof dbUser?.token_version === 'number' ? dbUser.token_version : 0;
            if (dbUser && tv !== current) {
                return next();
            }

            if (dbUser) {
                req.user = {
                    id: dbUser.id,
                    name: dbUser.name,
                    email: dbUser.email,
                    phone: dbUser.phone,
                    role: dbUser.role as any,
                    currentStoreId: dbUser.current_store_id,
                    isVerified: dbUser.is_verified,
                    subscriptionStatus: dbUser.subscription_status,
                    subscriptionEndsAt: dbUser.subscription_ends_at,
                    subscriptionPlan: dbUser.subscription_plan,
                    isStoreOwner: deriveIsStoreOwner(dbUser)
                } as any;
            }
        } catch (error) {
            console.error('Optional auth failed:', error);
            // Don't fail the request, just proceed without req.user
        }
    }
    next();
};

/**
 * Legacy role guards — retained for backwards compatibility but now implemented
 * in terms of the centralized RBAC matrix (see src/auth/rbac.ts). Prefer
 * `requirePermission(...)` in new code.
 */

// Admin-level store management (also satisfied by the platform superadmin).
export const adminOnly = authorize('admin', 'superadmin');

// Platform-only surface.
export const superAdminOnly = authorize('superadmin');

// Anyone who can manage inventory (admin, inventory_manager, superadmin).
export const canManageInventory = requirePermission('inventory:manage');

// Anyone who can operate the POS, with the additional email-verification gate.
// Requirement: an unverified non-admin must verify their email before selling.
export const canPerformSales = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!req.user) {
        return res.status(401).json({ message: 'Not authorized, no token', code: 'NO_TOKEN' });
    }
    if (!roleHasPermission(req.user.role as Role, 'sales:perform')) {
        return res.status(403).json({ message: 'Forbidden: Sales access required', code: 'FORBIDDEN' });
    }
    if (!req.user.isVerified && req.user.role !== 'admin' && req.user.role !== 'superadmin') {
        return res.status(403).json({ message: 'Forbidden: Email verification required to perform sales.', code: 'EMAIL_NOT_VERIFIED' });
    }
    next();
};
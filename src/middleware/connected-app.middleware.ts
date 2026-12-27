import express from 'express';
import db from '../db_client';
import type { User } from '../types';
import { roleHasPermission, Role } from '../auth/rbac';
import { storeProblem } from '../services/store-standing';
import { userForAccessToken, ConnectedUser } from '../services/integrations/oauth.service';
import type { Scope } from '../services/integrations/clients';

/** Who can connect an app at all: people who may add and change products. */
export const mayConnect = (role: string): boolean =>
    // The platform's own operators can reach every shop; no app gets that.
    role !== 'superadmin' && roleHasPermission(role as Role, 'inventory:manage');

export const connected = (req: express.Request): ConnectedUser => (req as any).connected;

/** Signed in through a connected app, with this scope. Only access tokens from /oauth/token count. */
export const connectedApp = (scope: Scope) =>
    async (req: express.Request, res: express.Response, next: express.NextFunction) => {
        try {
            const [scheme, token] = (req.headers.authorization || '').split(' ');
            const user = scheme === 'Bearer' && token ? await userForAccessToken(token) : null;
            if (!user) return res.status(401).json({ message: 'Your SalePilot connection has run out.', code: 'TOKEN_INVALID' });
            if (!user.isVerified || !mayConnect(user.role)) {
                return res.status(403).json({ message: 'Your SalePilot account is not allowed to manage products.', code: 'FORBIDDEN' });
            }
            if (!user.scopes.includes(scope)) {
                return res.status(403).json({ message: 'This app was not given permission to do that.', code: 'INSUFFICIENT_SCOPE' });
            }
            (req as any).connected = user;
            next();
        } catch (e) { next(e); }
    };

/** Shops this person works in: the ones they own, and the one they are staff of. */
export const SHOP_ACCESS = `(owner_id = $1 OR id = (SELECT current_store_id FROM users WHERE id = $1))`;

/**
 * The shop named in the address, if it is theirs and open for business.
 * A shop that is not theirs gets the same answer as one that does not exist.
 */
export const connectedStore = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    try {
        const user = connected(req);
        const { rows } = await db.query(`SELECT * FROM stores WHERE ${SHOP_ACCESS} AND id = $2`, [user.id, req.params.storeId]);
        const store = rows[0];
        if (!store) return res.status(404).json({ message: 'You do not have access to that shop.', code: 'STORE_NOT_FOUND' });
        const problem = storeProblem(store);
        if (problem) return res.status(problem.status).json(problem.body);
        (req as any).connectedStore = store;
        next();
    } catch (e) { next(e); }
};

/** The connected person as the audit trail knows people, standing in `storeId`. */
export const asUser = (u: ConnectedUser, storeId: string): User =>
    ({ id: u.id, name: u.name, email: u.email, role: u.role, currentStoreId: storeId } as User);

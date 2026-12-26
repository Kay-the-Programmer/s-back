/**
 * OAuth 2.0 Authorization Code with PKCE, for apps that run in a browser.
 *
 * SalePilot's own session is a 30-day JWT that can do everything its user can,
 * so it is never given to another app. What a connected app gets instead:
 *
 *  - an access token that lasts minutes, is only understood by /api/v1 (it is
 *    not a JWT, so `protect` refuses it), and carries only the agreed scopes;
 *  - a refresh token the page never sees: it travels in an httpOnly cookie
 *    that is only sent to /api/v1/oauth, and changes every time it is used.
 */
import crypto from 'crypto';
import db from '../../db_client';
import { generateId } from '../../utils/helpers';
import type { Scope } from './clients';

const CODE_TTL_S = 60;
export const ACCESS_TTL_S = 15 * 60;
export const CONNECTION_TTL_DAYS = 30;
/** Two tabs may refresh at the same moment; that is not theft. */
const REUSE_GRACE_S = 30;

const secret = () => crypto.randomBytes(32).toString('base64url');
const hash = (v: string) => crypto.createHash('sha256').update(v).digest('hex');

export class OAuthError extends Error {
    constructor(public code: 'invalid_grant' | 'invalid_request' | 'invalid_client', message: string) {
        super(message);
    }
}

/** RFC 7636: 43 to 128 unreserved characters; a S256 challenge is always 43. */
const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;
export const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

export const issueCode = async (p: {
    clientId: string; userId: string; redirectUri: string; codeChallenge: string; scopes: Scope[];
}): Promise<string> => {
    const code = secret();
    // Read fresh: the cached user can be a minute behind a sign-out-everywhere.
    await db.query(
        `INSERT INTO integration_codes (code_hash, client_id, user_id, token_version, redirect_uri, code_challenge, scopes, expires_at)
         SELECT $1, $2, u.id, COALESCE(u.token_version, 0), $4, $5, $6, NOW() + make_interval(secs => $7)
           FROM users u WHERE u.id = $3`,
        [hash(code), p.clientId, p.userId, p.redirectUri, p.codeChallenge, p.scopes, CODE_TTL_S],
    );
    // Housekeeping: nothing here is useful once it has run out.
    db.query(`DELETE FROM integration_codes WHERE expires_at < NOW() - INTERVAL '1 day'`).catch(() => undefined);
    db.query(`DELETE FROM integration_tokens WHERE expires_at < NOW() - INTERVAL '1 hour'`).catch(() => undefined);
    db.query(`DELETE FROM integration_connections WHERE expires_at < NOW() - INTERVAL '30 days'`).catch(() => undefined);
    return code;
};

const issueAccessToken = async (q: { query: typeof db.query }, connectionId: string): Promise<string> => {
    const token = secret();
    await q.query(
        `INSERT INTO integration_tokens (token_hash, connection_id, expires_at)
         VALUES ($1, $2, NOW() + make_interval(secs => $3))`,
        [hash(token), connectionId, ACCESS_TTL_S],
    );
    return token;
};

const revoke = async (q: { query: typeof db.query }, connectionId: string) => {
    await q.query('UPDATE integration_connections SET revoked_at = COALESCE(revoked_at, NOW()) WHERE id = $1', [connectionId]);
    await q.query('DELETE FROM integration_tokens WHERE connection_id = $1', [connectionId]);
};

export interface Grant {
    accessToken: string;
    /** Absent when the caller's cookie is already the current one. */
    refreshToken?: string;
    scopes: Scope[];
    userId: string;
}

export const redeemCode = async (p: {
    code: string; verifier: string; clientId: string; redirectUri: string;
}): Promise<Grant> => {
    const bad = () => new OAuthError('invalid_grant', 'That sign-in link has run out. Connect again.');
    const client = await (db as any)._pool.connect();
    try {
        await client.query('BEGIN');
        const { rows } = await client.query('SELECT *, expires_at < NOW() AS expired FROM integration_codes WHERE code_hash = $1 FOR UPDATE', [hash(p.code)]);
        const row = rows[0];
        if (!row) throw bad();
        if (row.used_at) {
            // Used twice: somebody else has seen it. End what it opened.
            if (row.connection_id) await revoke(client, row.connection_id);
            await client.query('COMMIT');
            throw bad();
        }
        const matches = VERIFIER.test(p.verifier)
            && crypto.createHash('sha256').update(p.verifier).digest('base64url') === row.code_challenge;
        if (row.expired || row.client_id !== p.clientId || row.redirect_uri !== p.redirectUri || !matches) throw bad();

        const refreshToken = secret();
        const connectionId = generateId('conn');
        await client.query(
            `INSERT INTO integration_connections (id, client_id, user_id, token_version, scopes, refresh_hash, expires_at)
             VALUES ($1,$2,$3,$4,$5,$6, NOW() + make_interval(days => $7))`,
            [connectionId, row.client_id, row.user_id, row.token_version, row.scopes, hash(refreshToken), CONNECTION_TTL_DAYS],
        );
        await client.query('UPDATE integration_codes SET used_at = NOW(), connection_id = $2 WHERE code_hash = $1', [row.code_hash, connectionId]);
        const accessToken = await issueAccessToken(client, connectionId);
        await client.query('COMMIT');
        return { accessToken, refreshToken, scopes: row.scopes, userId: row.user_id };
    } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
    } finally {
        client.release();
    }
};

const LIVE = `c.revoked_at IS NULL AND c.expires_at > NOW() AND COALESCE(u.token_version, 0) = c.token_version`;

export const refreshGrant = async (refreshToken: string, clientId: string): Promise<Grant> => {
    const bad = () => new OAuthError('invalid_grant', 'Your SalePilot connection has ended. Connect again.');
    const client = await (db as any)._pool.connect();
    try {
        await client.query('BEGIN');
        const { rows } = await client.query(
            `SELECT c.*, (${LIVE}) AS live, c.refresh_hash = $1 AS current,
                    c.refreshed_at > NOW() - make_interval(secs => $3) AS just_refreshed
               FROM integration_connections c JOIN users u ON u.id = c.user_id
              WHERE (c.refresh_hash = $1 OR c.previous_refresh_hash = $1) AND c.client_id = $2
              FOR UPDATE OF c`,
            [hash(refreshToken), clientId, REUSE_GRACE_S],
        );
        const row = rows[0];
        if (!row || !row.live) throw bad();
        if (!row.current && !row.just_refreshed) {
            // An old refresh token turning up later means a copy exists.
            await revoke(client, row.id);
            await client.query('COMMIT');
            throw bad();
        }
        let next: string | undefined;
        if (row.current) {
            next = secret();
            await client.query(
                `UPDATE integration_connections SET previous_refresh_hash = refresh_hash, refresh_hash = $2, refreshed_at = NOW() WHERE id = $1`,
                [row.id, hash(next)],
            );
        }
        const accessToken = await issueAccessToken(client, row.id);
        await client.query('COMMIT');
        return { accessToken, refreshToken: next, scopes: row.scopes, userId: row.user_id };
    } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
    } finally {
        client.release();
    }
};

/** End a connection, by either token. Says nothing about whether it existed. */
export const endConnection = async (token: string): Promise<{ userId: string; clientId: string } | null> => {
    const { rows } = await db.query(
        `SELECT c.id, c.user_id, c.client_id FROM integration_connections c
          WHERE c.revoked_at IS NULL AND (c.refresh_hash = $1 OR c.previous_refresh_hash = $1
             OR c.id = (SELECT connection_id FROM integration_tokens WHERE token_hash = $1))`,
        [hash(token)],
    );
    if (!rows[0]) return null;
    await revoke(db as any, rows[0].id);
    return { userId: rows[0].user_id, clientId: rows[0].client_id };
};

export interface ConnectedUser {
    id: string; name: string; email: string; role: string; currentStoreId: string | null;
    isVerified: boolean; clientId: string; connectionId: string; scopes: Scope[];
}

/** Who an access token speaks for right now, or null. Never cached. */
export const userForAccessToken = async (token: string): Promise<ConnectedUser | null> => {
    const { rows } = await db.query(
        `SELECT u.id, u.name, u.email, u.role, u.current_store_id, u.is_verified, c.client_id, c.id AS connection_id, c.scopes
           FROM integration_tokens t
           JOIN integration_connections c ON c.id = t.connection_id
           JOIN users u ON u.id = c.user_id
          WHERE t.token_hash = $1 AND t.expires_at > NOW() AND ${LIVE}`,
        [hash(token)],
    );
    const r = rows[0];
    return r ? {
        id: r.id, name: r.name, email: r.email, role: r.role, currentStoreId: r.current_store_id,
        isVerified: r.is_verified, clientId: r.client_id, connectionId: r.connection_id, scopes: r.scopes,
    } : null;
};

import express from 'express';
import db from '../db_client';
import { tokenFromRequest } from '../auth/session-cookie';
import { tokenSubject, userForToken } from './auth.middleware';

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Idempotency guard for write requests that carry an `X-Idempotency-Key` header.
 *
 * The offline-capable clients (web / desktop / mobile) attach a stable key to
 * every queued mutation, so a write replayed after a response was lost on a
 * flaky network is applied **at most once**:
 *
 *   - The first request with a given key claims it, runs the handler, and caches
 *     the SUCCESS (2xx) response.
 *   - A later request with the same key replays the cached response verbatim
 *     instead of re-executing the handler (so a sale/product isn't created
 *     twice). The replay carries an `Idempotent-Replay: true` header.
 *   - Non-2xx responses release the key, so a genuinely failed write can be
 *     retried cleanly.
 *   - A saved reply is only replayed to the person who made the request, and
 *     only while their session still stands: it used to be handed to anybody
 *     who sent the same key, signed in or not. Someone else on the same till
 *     sending the queued write (cashiers change over) is told it is already
 *     recorded, and it is still not written twice.
 *   - A claim nobody finished (the server stopped mid-request) can be taken
 *     over after two minutes. It used to block that write for a week.
 *   - A duplicate that arrives while the original is still in flight gets `429`
 *     (the clients treat 429 as "retry later"), so it re-checks once the first
 *     request has finished and cached its result.
 *
 * Mounted globally before the API routes. Requests without the header — and all
 * non-mutating methods — pass straight through, so existing behaviour is
 * unchanged unless a client opts in by sending the key.
 */
export const idempotency = async (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
) => {
    const sent = req.header('x-idempotency-key');
    if (!sent || !MUTATING.has(req.method.toUpperCase())) {
        return next();
    }
    const token = tokenFromRequest(req);
    const owner = token ? tokenSubject(token) : 'guest';
    // A session we did not issue, or that ran out: the route turns it away.
    if (!owner) return next();
    const key = sent;
    const userId = owner === 'guest' ? null : owner;
    (req as any).idempotencyKey = key;

    try {
        // Atomically claim the key. ON CONFLICT DO NOTHING → rowCount 0 means
        // the key already exists (completed or in-flight).
        const claim = await db.query(
            `INSERT INTO idempotency_keys (key, user_id, method, path)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (key) DO UPDATE SET created_at = NOW(), user_id = EXCLUDED.user_id
              WHERE idempotency_keys.status_code IS NULL
                AND idempotency_keys.created_at < NOW() - INTERVAL '2 minutes'
                AND idempotency_keys.method = EXCLUDED.method AND idempotency_keys.path = EXCLUDED.path
             RETURNING key`,
            [key, userId, req.method.toUpperCase(), req.originalUrl],
        );

        if (claim.rowCount === 0) {
            const existing = await db.query(
                'SELECT status_code, response_body, user_id, method, path FROM idempotency_keys WHERE key = $1',
                [key],
            );
            const row = existing.rows[0];
            if (row && (row.method !== req.method.toUpperCase() || row.path !== req.originalUrl)) {
                return res.status(422).json({ message: 'That request key was already used for something else.', code: 'IDEMPOTENCY_KEY_REUSED' });
            }
            if (row && row.status_code != null) {
                // Signed out since: let the route say so.
                if (token && !(await userForToken(token))) return next();
                if (row.user_id !== userId) {
                    return res.status(409).json({ message: 'This has already been recorded.', code: 'ALREADY_RECORDED' });
                }
                // Completed before → replay the cached response.
                res.setHeader('Idempotent-Replay', 'true');
                return res.status(row.status_code).json(row.response_body);
            }
            // Claimed but not finished → a concurrent duplicate is in flight.
            // 429 tells the offline clients to back off and retry, by which time
            // the original has cached its result.
            res.setHeader('Retry-After', '2');
            return res.status(429).json({
                message: 'A duplicate request is already being processed.',
                code: 'IDEMPOTENCY_IN_PROGRESS',
            });
        }
    } catch (e) {
        // Never block a write because the idempotency store hiccuped — degrade
        // to non-idempotent behaviour rather than failing the request.
        console.error('[idempotency] claim failed:', e);
        return next();
    }

    // We own the key for this request: capture the outcome to cache it (on
    // success) or release it (on failure / non-JSON response).
    const originalJson = res.json.bind(res);
    let finalized = false;

    res.json = (body: any) => {
        finalized = true;
        const status = res.statusCode;
        // Saved BEFORE the answer goes out. Answering first left a moment in
        // which the write had happened and nothing remembered it.
        const saved = status >= 200 && status < 300
            ? db.query(
                'UPDATE idempotency_keys SET status_code = $1, response_body = $2 WHERE key = $3',
                [status, body === undefined ? null : JSON.stringify(body), key],
            )
            : db.query('DELETE FROM idempotency_keys WHERE key = $1', [key]);
        saved
            .catch((err) => console.error('[idempotency] could not save the outcome:', err))
            .then(() => originalJson(body))
            .catch((err) => console.error('[idempotency] could not answer:', err));
        return res;
    };

    // If the handler ends the response without res.json (res.send/end, or an
    // unhandled error), release the claim so it isn't stuck "in progress".
    res.on('finish', () => {
        if (!finalized) {
            db.query('DELETE FROM idempotency_keys WHERE key = $1', [key]).catch(() => {
                /* best effort */
            });
        }
    });

    // Opportunistically purge keys older than 7 days (~1% of guarded requests)
    // so the table stays bounded without needing a separate scheduled job.
    if (Math.random() < 0.01) {
        db.query(`DELETE FROM idempotency_keys WHERE created_at < NOW() - INTERVAL '7 days'`).catch(() => {
            /* best effort */
        });
    }

    next();
};

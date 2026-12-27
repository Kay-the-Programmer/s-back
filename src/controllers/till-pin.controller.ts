import { soldByToken } from '../services/sold-by';
import express from 'express';
import { hashPassword, matchesEach, passwordMatches } from '../utils/passwordHash';
import db from '../db_client';
import { toCamelCase } from '../utils/helpers';
import { generateToken } from './auth.controller';
import { setSessionCookies } from '../auth/session-cookie';
import { invalidateUserCache } from '../middleware/auth.middleware';
import { auditService } from '../services/audit.service';

/**
 * Switching cashier on a shared till with a short PIN.
 *
 * Each staff member sets their own 4–6 digit till PIN. Whoever is signed in on
 * the till can hand it over by typing the next person's PIN; the session then
 * belongs to that person, so every sale is stamped with who really made it.
 * A PIN only works for staff of the shop the till is signed in to, and
 * guessing is limited (see the limits below).
 *
 * A PIN is short enough to guess or watch over a shoulder, so it hands over a
 * TILL and no more: reaching an admin's account from a cashier's session also
 * takes that admin's password.
 */

const PIN_RE = /^\d{4,6}$/;
const STAFF_ROLES = ['admin', 'owner', 'manager', 'staff', 'cashier', 'inventory_manager', 'accountant'];

const storeOf = (req: express.Request): string | undefined =>
    (req as any).tenant?.storeId || req.user?.currentStoreId;

const staffOf = async (storeId: string) => (await db.query(
    `SELECT u.*, s.status AS store_status, s.subscription_status, s.subscription_ends_at, s.subscription_plan
       FROM users u LEFT JOIN stores s ON s.id = u.current_store_id
      WHERE u.current_store_id = $1 AND u.till_pin_hash IS NOT NULL AND u.role <> ALL($2)`,
    [storeId, ['customer', 'supplier', 'superadmin']],
)).rows;

/** PUT /auth/till-pin { pin } — set (or with pin null, clear) my own till PIN. */
export const setTillPin = async (req: express.Request, res: express.Response) => {
    const userId = req.user?.id;
    const storeId = storeOf(req);
    if (!userId || !storeId) return res.status(400).json({ message: 'No shop is selected.' });
    const pin = req.body?.pin;
    if (pin === null) {
        await db.query('UPDATE users SET till_pin_hash = NULL WHERE id = $1', [userId]);
        invalidateUserCache(userId);
        return res.json({ hasTillPin: false });
    }
    if (typeof pin !== 'string' || !PIN_RE.test(pin)) {
        return res.status(400).json({ message: 'Use 4 to 6 digits.' });
    }
    if (/^(\d)\1+$/.test(pin) || '0123456789'.includes(pin) || '9876543210'.includes(pin)) {
        return res.status(400).json({ message: 'Choose a PIN that is not a run or a repeat, like 1234 or 0000.' });
    }
    // Two people with one PIN would make the switch ambiguous.
    const others = (await staffOf(storeId)).filter(row => row.id !== userId);
    if ((await matchesEach(pin, others.map(row => row.till_pin_hash))).includes(true)) {
        return res.status(409).json({ message: 'Someone in this shop already uses that PIN. Pick another.' });
    }
    await db.query('UPDATE users SET till_pin_hash = $1 WHERE id = $2', [await hashPassword(pin), userId]);
    invalidateUserCache(userId);
    return res.json({ hasTillPin: true });
};

/** GET /auth/till-pin — does the signed-in user have a till PIN? */
export const getTillPin = async (req: express.Request, res: express.Response) => {
    const r = await db.query('SELECT till_pin_hash IS NOT NULL AS has FROM users WHERE id = $1', [req.user?.id]);
    res.json({ hasTillPin: !!r.rows[0]?.has });
};

// Wrong tries, counted three ways. Nothing but time clears them: a right PIN
// used to, so anybody could guess four, type their own, and start again.
//   - per signed-in person, 5 in 5 minutes: ordinary fat fingers;
//   - per signed-in person, 40 in a day: patient guessing;
//   - per shop, 20 in 5 minutes: guessing from several logins at once.
// Per shop rather than per address: one mobile network puts many shops behind
// one address, and they must not lock each other out.
const tries = new Map<string, { n: number; until: number }>();
const FIVE_MINUTES = 5 * 60 * 1000;
const limitsFor = (userId: string, storeId: string) => [
    { key: `u:${userId}`, max: 5, window: FIVE_MINUTES },
    { key: `d:${userId}`, max: 40, window: 24 * 60 * 60 * 1000 },
    { key: `s:${storeId}`, max: 20, window: FIVE_MINUTES },
];
type Limit = ReturnType<typeof limitsFor>[number];
const blocked = ({ key, max }: Limit) => { const t = tries.get(key); return !!t && t.until > Date.now() && t.n >= max; };
const miss = ({ key, window }: Limit) => {
    const now = Date.now();
    if (tries.size > 5000) for (const [k, t] of tries) if (t.until < now) tries.delete(k);
    const t = tries.get(key);
    if (!t || t.until < now) tries.set(key, { n: 1, until: now + window });
    else t.n += 1;
};
const takeBack = ({ key }: Limit) => { const t = tries.get(key); if (t && t.n > 0) t.n -= 1; };

/** POST /auth/till-switch { pin } — hand this till to the staff member with that PIN. */
export const switchCashier = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId || !req.user?.id) return res.status(400).json({ message: 'No shop is selected.' });
    const limits = limitsFor(req.user.id, storeId);
    if (limits.some(blocked)) {
        return res.status(429).json({ message: 'Too many wrong PINs. Wait a while, or sign in with email and password.' });
    }
    const pin = String(req.body?.pin ?? '');
    if (!PIN_RE.test(pin)) return res.status(400).json({ message: 'Enter a 4 to 6 digit PIN.' });

    // Counted as wrong before it is checked, and taken back if it was right:
    // guesses sent all at once would otherwise all pass the limit above
    // before the first of them had been counted.
    limits.forEach(miss);
    const staff = await staffOf(storeId);
    const matched = await matchesEach(pin, staff.map(row => row.till_pin_hash));
    const match: any = staff[matched.indexOf(true)];
    if (!match || !STAFF_ROLES.includes(String(match.role))) {
        return res.status(401).json({ message: 'That PIN doesn’t match anyone in this shop.' });
    }
    if (match.role === 'admin' && !['admin', 'superadmin'].includes(String(req.user.role))) {
        const password = String(req.body?.password ?? '');
        if (!password) {
            limits.forEach(takeBack);
            return res.status(403).json({ message: `${match.name} is an admin. Enter their password as well.`, code: 'PASSWORD_REQUIRED' });
        }
        if (!match.password_hash || !(await passwordMatches(password, match.password_hash))) {
            return res.status(403).json({ message: 'That password is not right.', code: 'PASSWORD_REQUIRED' });
        }
    }

    limits.forEach(takeBack);
    const token = generateToken(match.id, match.token_version);
    setSessionCookies(res, token);
    auditService.log(req.user as any, 'Till handed over', `${req.user.name || req.user.id} → ${match.name}`);
    return res.json(toCamelCase({
        id: match.id, name: match.name, email: match.email, role: match.role, phone: match.phone,
        profile_picture: match.profile_picture, current_store_id: match.current_store_id, is_verified: match.is_verified,
        store_status: match.store_status, subscription_status: match.subscription_status,
        subscription_ends_at: match.subscription_ends_at, subscription_plan: match.subscription_plan,
        sold_by_token: soldByToken(match.id, match.current_store_id),
        token,
    }));
};

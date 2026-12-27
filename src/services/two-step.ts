import crypto from 'crypto';
import db from '../db_client';
import { sameText } from './email-codes';

/**
 * The second sign-in step: the six digits an authenticator app shows (RFC 6238).
 * Super admin only for now. The Android and Windows apps have nowhere to type
 * the code, so asking shop owners for it would lock them out of their tills.
 */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

const base32 = (buf: Buffer): string => {
    const bits = [...buf].map(b => b.toString(2).padStart(8, '0')).join('');
    return (bits.match(/.{1,5}/g) || []).map(b => ALPHABET[parseInt(b.padEnd(5, '0'), 2)]).join('');
};
const fromBase32 = (text: string): Buffer => {
    const bits = [...text].map(c => ALPHABET.indexOf(c).toString(2).padStart(5, '0')).join('');
    return Buffer.from((bits.match(/.{8}/g) || []).map(b => parseInt(b, 2)));
};

export const codeAt = (secret: string, step: number): string => {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const h = crypto.createHmac('sha1', fromBase32(secret)).update(counter).digest();
    const at = h[19] & 15;
    return String((h.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
};

const key = () => crypto.createHash('sha256').update(`two-step:${process.env.JWT_SECRET || 'CHANGE_ME_DEV_ONLY'}`).digest();
const lock = (text: string): string => {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
    const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
};
const unlock = (text: string): string => {
    const all = Buffer.from(text, 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', key(), all.subarray(0, 12));
    d.setAuthTag(all.subarray(12, 28));
    return Buffer.concat([d.update(all.subarray(28)), d.final()]).toString('utf8');
};
const hashRecovery = (code: string) => crypto.createHash('sha256').update(code.toUpperCase().replace(/[^A-Z0-9]/g, '')).digest('hex');

const rowOf = async (userId: string) =>
    (await db.query('SELECT * FROM user_two_step WHERE user_id = $1', [userId])).rows[0];

export const twoStepOn = async (userId: string): Promise<boolean> => !!(await rowOf(userId))?.enabled_at;

/** A new secret, not in force until a code from it comes back. */
export const beginTwoStep = async (userId: string, email: string) => {
    const secret = base32(crypto.randomBytes(20));
    const r = await db.query(
        `INSERT INTO user_two_step (user_id, secret) VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE SET secret = EXCLUDED.secret, last_step = 0
          WHERE user_two_step.enabled_at IS NULL`, [userId, lock(secret)]);
    if (!r.rowCount) return null; // already on: turn it off first
    return { secret, link: `otpauth://totp/SalePilot:${encodeURIComponent(email)}?secret=${secret}&issuer=SalePilot` };
};

/** Checks a code from the app, each usable once, or spends a recovery code. */
export const checkTwoStep = async (userId: string, given: unknown): Promise<boolean> => {
    const row = await rowOf(userId);
    const text = String(given ?? '').trim();
    if (!row || !text) return false;
    if (/^\d{6}$/.test(text)) {
        const secret = unlock(row.secret);
        const now = Math.floor(Date.now() / 30_000);
        // One step either side, for a phone whose clock is a little out.
        const step = [now, now - 1, now + 1].find(s => sameText(codeAt(secret, s), text));
        if (!step) return false;
        return !!(await db.query('UPDATE user_two_step SET last_step = $2 WHERE user_id = $1 AND last_step < $2', [userId, step])).rowCount;
    }
    return !!(await db.query(
        `UPDATE user_two_step SET recovery_hashes = recovery_hashes - $2::text
          WHERE user_id = $1 AND enabled_at IS NOT NULL AND recovery_hashes ? $2::text`, [userId, hashRecovery(text)])).rowCount;
};

/** Turns it on, and returns the recovery codes. This is the only time they can be read. */
export const finishTwoStep = async (userId: string, code: unknown): Promise<string[] | null> => {
    if (await twoStepOn(userId) || !/^\d{6}$/.test(String(code ?? '').trim()) || !(await checkTwoStep(userId, code))) return null;
    const codes = Array.from({ length: 8 }, () => base32(crypto.randomBytes(7)).slice(0, 10).replace(/(.{5})/, '$1-'));
    await db.query('UPDATE user_two_step SET enabled_at = NOW(), recovery_hashes = $2 WHERE user_id = $1',
        [userId, JSON.stringify(codes.map(hashRecovery))]);
    return codes;
};

export const stopTwoStep = (userId: string) => db.query('DELETE FROM user_two_step WHERE user_id = $1', [userId]);

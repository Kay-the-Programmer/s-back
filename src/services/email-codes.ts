import crypto from 'crypto';
import db from '../db_client';

/**
 * The six-digit codes that prove an email address. A code is only as good as
 * how few times it can be guessed, so each one lasts ten minutes and five
 * tries, counted on the account rather than on the connection.
 */
export const CODE_MINUTES = 10;
export const CODE_TRIES = 5;

export const newCode = () => crypto.randomInt(100000, 1000000).toString();

/**
 * Asks to send this account one more code or reset email: at most one every 30
 * seconds and six an hour, so nobody can fill a stranger's inbox through us.
 */
export const mayEmail = async (userId: string): Promise<boolean> => {
    const r = await db.query(
        `UPDATE users SET
            code_emails = CASE WHEN code_emails_since > NOW() - INTERVAL '1 hour' THEN code_emails + 1 ELSE 1 END,
            code_emails_since = CASE WHEN code_emails_since > NOW() - INTERVAL '1 hour' THEN code_emails_since ELSE NOW() END,
            last_verification_sent_at = NOW()
          WHERE id = $1
            AND (last_verification_sent_at IS NULL OR last_verification_sent_at < NOW() - INTERVAL '30 seconds')
            AND (code_emails_since IS NULL OR code_emails_since <= NOW() - INTERVAL '1 hour' OR code_emails < 6)`,
        [userId]);
    return (r.rowCount ?? 0) > 0;
};

/** Replaces this account's email code, with a fresh ten minutes and five tries. */
export const setEmailCode = async (userId: string): Promise<string> => {
    const code = newCode();
    await db.query(
        `UPDATE users SET verification_token = $1, verification_attempts = 0,
                verification_token_expires = NOW() + make_interval(mins => $2) WHERE id = $3`,
        [code, CODE_MINUTES, userId]);
    return code;
};

/**
 * Marks the account confirmed if this is its code. The try is counted in the
 * same statement that reads the code, so guesses sent all at once cannot share one.
 */
export const confirmEmailCode = async (email: string, given: unknown): Promise<{ id: string; name: string } | null> => {
    const { rows } = await db.query(
        `UPDATE users SET verification_attempts = verification_attempts + 1
          WHERE email = $1 AND is_verified = FALSE AND verification_token IS NOT NULL
            AND verification_token_expires > NOW() AND verification_attempts < $2
          RETURNING id, name, verification_token`,
        [email, CODE_TRIES]);
    const user = rows[0];
    if (!user || !sameText(user.verification_token, String(given ?? '').trim())) return null;
    const done = await db.query(
        `UPDATE users SET is_verified = TRUE, verification_token = NULL, verification_token_expires = NULL
          WHERE id = $1 AND verification_token = $2`, [user.id, user.verification_token]);
    return done.rowCount ? { id: user.id, name: user.name } : null;
};

/** Compares without telling, by how long it took, how much was right. */
export const sameText = (a: string, b: string): boolean => {
    const h = (s: string) => crypto.createHash('sha256').update(s).digest();
    return crypto.timingSafeEqual(h(a), h(b));
};

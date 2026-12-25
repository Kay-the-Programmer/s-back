import jwt from 'jsonwebtoken';
import db from '../db_client';

// Production refuses to start without one: see auth.middleware.
const JWT_SECRET = process.env.JWT_SECRET || 'CHANGE_ME_DEV_ONLY';

/**
 * Who rang a sale up, when somebody else's session sends it.
 *
 * A sale made offline waits on the till and goes out with whoever is signed in
 * when the connection returns, so a change of cashier used to credit it, and
 * its cash, to the wrong person. The till now puts a note on each sale: this
 * token, given to the cashier when they signed in. The server signed it, so a
 * cashier cannot put a sale in a colleague's name by typing one.
 *
 * It carries no `id`, which is what a session token is read by, so it can
 * never be used to sign in. Dated to the day, so asking twice gives the same
 * note and the apps do not see a changed session on every check.
 */
export const soldByToken = (userId: string, storeId: string | null | undefined): string | null =>
    storeId ? jwt.sign({ soldBy: userId, store: storeId, iat: Math.floor(Date.now() / 864e5) * 86400 }, JWT_SECRET, { expiresIn: '90d' }) : null;

export interface Seller { id: string; name: string; role: string }

/** The person on the note, or null when there is no note we can trust. */
export const sellerFrom = async (note: unknown, storeId: string): Promise<Seller | null> => {
    if (typeof note !== 'string' || !note) return null;
    let read: { soldBy?: string; store?: string };
    try {
        read = jwt.verify(note, JWT_SECRET) as typeof read;
    } catch {
        return null;
    }
    if (!read.soldBy || read.store !== storeId) return null;
    const { rows } = await db.query('SELECT id, name, role FROM users WHERE id = $1', [read.soldBy]);
    return rows[0] ?? null;
};

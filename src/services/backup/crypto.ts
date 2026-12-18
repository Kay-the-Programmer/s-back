/**
 * Secrets for the backup feature.
 *
 *  - Drive refresh tokens are encrypted at rest with AES-256-GCM. A database
 *    dump alone must not hand anyone write access to every shop's Drive.
 *  - Snapshots are signed with HMAC-SHA256. A backup sits in the owner's Drive
 *    where it can be edited; restore only accepts a file this server wrote and
 *    nobody changed since, so a hand-edited file cannot be used to plant rows.
 *
 * Keys: BACKUP_ENCRYPTION_KEY / BACKUP_SIGNING_KEY, each falling back to a key
 * derived from JWT_SECRET. Set them explicitly in production: rotating
 * JWT_SECRET (to sign everyone out) would otherwise invalidate every stored
 * token and every backup signature along with the sessions.
 */
import crypto from 'crypto';

const base = () => process.env.JWT_SECRET || 'CHANGE_ME_DEV_ONLY';
const derive = (envName: string, label: string): Buffer =>
    crypto.createHash('sha256').update(process.env[envName] || `${label}:${base()}`).digest();

const encKey = () => derive('BACKUP_ENCRYPTION_KEY', 'salepilot-backup-enc');
const signKey = () => derive('BACKUP_SIGNING_KEY', 'salepilot-backup-sign');

export const encryptSecret = (plain: string): string => {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
    const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), body.toString('base64')].join('.');
};

export const decryptSecret = (packed: string): string => {
    const [v, iv, tag, body] = packed.split('.');
    if (v !== 'v1' || !iv || !tag || !body) throw new Error('Unreadable stored secret.');
    const decipher = crypto.createDecipheriv('aes-256-gcm', encKey(), Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]).toString('utf8');
};

export const signPayload = (payload: string): string =>
    crypto.createHmac('sha256', signKey()).update(payload, 'utf8').digest('hex');

export const signatureMatches = (payload: string, sig: unknown): boolean => {
    if (typeof sig !== 'string' || !/^[0-9a-f]{64}$/.test(sig)) return false;
    return crypto.timingSafeEqual(Buffer.from(signPayload(payload), 'hex'), Buffer.from(sig, 'hex'));
};

/** Short-lived signed OAuth state: which store/user started the connect. */
export const signState = (data: { storeId: string; userId: string }): string => {
    const body = Buffer.from(JSON.stringify({ ...data, exp: Date.now() + 15 * 60_000, n: crypto.randomBytes(8).toString('hex') })).toString('base64url');
    return `${body}.${signPayload('state:' + body)}`;
};

export const readState = (state: string): { storeId: string; userId: string } | null => {
    const [body, sig] = String(state || '').split('.');
    if (!body || !signatureMatches('state:' + body, sig)) return null;
    try {
        const d = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
        if (typeof d.exp !== 'number' || d.exp < Date.now()) return null;
        if (typeof d.storeId !== 'string' || typeof d.userId !== 'string') return null;
        return { storeId: d.storeId, userId: d.userId };
    } catch {
        return null;
    }
};

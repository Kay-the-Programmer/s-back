import express from 'express';
import db from '../db_client';
import { sendEmail, escapeHtml } from './email.service';

/** What the Super Admin's Security page shows. Kept 90 days. */
export type SecurityEvent =
    | 'signup' | 'signup_blocked' | 'login_failed' | 'two_step_failed'
    | 'rate_limited' | 'google_rejected' | 'new_device';

/** Never awaited and never throws: a log must not slow or break a sign-in. */
export const noteSecurity = (kind: SecurityEvent, req: express.Request, email?: unknown, detail?: string): void => {
    db.query(
        'INSERT INTO security_events (kind, email, ip, detail) VALUES ($1, $2, $3, $4)',
        [kind, typeof email === 'string' ? email.toLowerCase().slice(0, 200) : null, req.ip || null, detail?.slice(0, 300) ?? null],
    ).catch((e: any) => console.error('[security] could not record:', e?.message));
};

const perHour = (name: string, fallback: number) => Number(process.env[name]) || fallback;
let alertedAt = 0;

/** Emails the super admins when sign-ups or wrong passwords jump. At most every six hours. */
export const checkForSpikes = async (): Promise<boolean> => {
    if (Date.now() - alertedAt < 6 * 60 * 60_000) return false;
    const { rows } = await db.query(
        `SELECT COUNT(*) FILTER (WHERE kind = 'signup')::int AS signups,
                COUNT(*) FILTER (WHERE kind IN ('login_failed', 'two_step_failed'))::int AS failures
           FROM security_events WHERE at > NOW() - INTERVAL '1 hour'`);
    const { signups, failures } = rows[0];
    if (signups < perHour('ALERT_SIGNUPS_PER_HOUR', 30) && failures < perHour('ALERT_FAILED_LOGINS_PER_HOUR', 200)) return false;
    alertedAt = Date.now();
    const text = `In the last hour SalePilot had ${signups} new sign-ups and ${failures} failed sign-ins. `
        + 'If that is not your marketing at work, open Super Admin, Security to see where they came from.';
    const admins = await db.query(`SELECT email FROM users WHERE role = 'superadmin'`);
    for (const a of admins.rows) await sendEmail(a.email, 'Unusual activity on SalePilot', `<p>${escapeHtml(text)}</p>`, text);
    return true;
};

/**
 * Accounts nobody ever confirmed, a week on. Only ones that never had a shop:
 * anything a person might come back to is left alone.
 */
export const removeUnconfirmedAccounts = async (): Promise<number> => {
    const { rows } = await db.query(
        `SELECT u.id FROM users u
          WHERE u.is_verified = FALSE AND u.current_store_id IS NULL
            AND u.role IN ('staff', 'customer', 'supplier')
            AND u.created_at < NOW() - INTERVAL '7 days'
            AND COALESCE(u.last_verification_sent_at, u.created_at) < NOW() - INTERVAL '7 days'
            AND NOT EXISTS (SELECT 1 FROM stores s WHERE s.owner_id = u.id)
          LIMIT 1000`);
    let removed = 0;
    for (const { id } of rows) {
        // One at a time: an account something still points at is refused by the
        // database, and must not keep the rest.
        try {
            removed += (await db.query('DELETE FROM users WHERE id = $1 AND is_verified = FALSE AND current_store_id IS NULL', [id])).rowCount ?? 0;
        } catch { /* still referenced: leave it */ }
    }
    return removed;
};

export const forgetOldEvents = () => db.query(`DELETE FROM security_events WHERE at < NOW() - INTERVAL '90 days'`);

/** "Chrome on Windows". Version numbers are left out, or every update would be a new device. */
const deviceName = (req: express.Request): string => {
    const ua = req.get('user-agent') || '';
    if (/^Dart/i.test(ua)) return 'the SalePilot app';
    const browser = /Edg/.test(ua) ? 'Edge' : /OPR/.test(ua) ? 'Opera' : /Firefox/.test(ua) ? 'Firefox'
        : /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'an unknown browser';
    const system = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone or iPad' : /Windows/.test(ua) ? 'Windows'
        : /Mac OS/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'an unknown device';
    return `${browser} on ${system}`;
};

/** Tells an admin when their account is used from a kind of device it never was before. */
export const noteDevice = async (req: express.Request, user: { id: string; email: string; role: string }): Promise<void> => {
    if (user.role !== 'admin' && user.role !== 'superadmin') return;
    try {
        const device = deviceName(req);
        const known = (await db.query('SELECT device FROM known_devices WHERE user_id = $1', [user.id])).rows.map((r: any) => r.device);
        if (known.includes(device)) return;
        const added = await db.query('INSERT INTO known_devices (user_id, device) VALUES ($1, $2) ON CONFLICT DO NOTHING', [user.id, device]);
        // The first one is only remembered: there is nothing yet to compare it with.
        if (!known.length || !added.rowCount) return;
        noteSecurity('new_device', req, user.email, device);
        const text = `Your SalePilot account was just signed in to from ${device}. If this was you, there is nothing to do. `
            + 'If not, reset your password now: that signs out every device.';
        await sendEmail(user.email, 'New sign-in to your SalePilot account', `<p>${escapeHtml(text)}</p>`, text);
    } catch (e: any) {
        console.error('[security] device check failed:', e?.message);
    }
};

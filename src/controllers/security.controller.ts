import express from 'express';
import rateLimit from 'express-rate-limit';
import { passwordMatches } from '../utils/passwordHash';
import db from '../db_client';
import { beginTwoStep, checkTwoStep, finishTwoStep, stopTwoStep, twoStepOn } from '../services/two-step';

export const twoStepLimiter = rateLimit({
    windowMs: 10 * 60_000, limit: 15, standardHeaders: 'draft-7', legacyHeaders: false,
    keyGenerator: (req: any) => String(req.user.id),
    message: { message: 'Too many attempts. Please try again in a few minutes.' },
});

const passwordOk = async (userId: string, password: unknown) => {
    const { rows } = await db.query('SELECT password_hash FROM users WHERE id = $1', [userId]);
    return passwordMatches(String(password ?? ''), rows[0].password_hash);
};
const wrap = (fn: (req: express.Request, res: express.Response) => Promise<any>): express.RequestHandler =>
    (req, res, next) => { fn(req, res).catch(next); };

export const twoStepStatus = wrap(async (req, res) => {
    res.json({ enabled: await twoStepOn(req.user!.id) });
});

/** The password again, so a computer left open cannot be used to lock its owner out. */
export const startTwoStep = wrap(async (req, res) => {
    if (!(await passwordOk(req.user!.id, req.body?.password))) return res.status(400).json({ message: 'That password is not right.' });
    const setup = await beginTwoStep(req.user!.id, req.user!.email);
    if (!setup) return res.status(409).json({ message: 'Two-step sign-in is already on.' });
    res.json(setup);
});

export const confirmTwoStep = wrap(async (req, res) => {
    const recoveryCodes = await finishTwoStep(req.user!.id, req.body?.code);
    if (!recoveryCodes) return res.status(400).json({ message: 'That code is not right. Wait for the next one and try again.' });
    res.json({ enabled: true, recoveryCodes });
});

export const turnOffTwoStep = wrap(async (req, res) => {
    if (!(await passwordOk(req.user!.id, req.body?.password)) || !(await checkTwoStep(req.user!.id, req.body?.code))) {
        return res.status(400).json({ message: 'The password or the code is not right.' });
    }
    await stopTwoStep(req.user!.id);
    res.json({ enabled: false });
});

/** GET /superadmin/security: what has been tried against the platform lately. */
export const securityOverview = wrap(async (_req, res) => {
    const [counts, sources, events] = await Promise.all([
        db.query(`SELECT kind, COUNT(*) FILTER (WHERE at > NOW() - INTERVAL '24 hours')::int AS day, COUNT(*)::int AS week
                    FROM security_events WHERE at > NOW() - INTERVAL '7 days' GROUP BY kind`),
        db.query(`SELECT ip, COUNT(*)::int AS count, MAX(at) AS last_at FROM security_events
                   WHERE at > NOW() - INTERVAL '24 hours' AND ip IS NOT NULL AND kind NOT IN ('signup', 'new_device')
                   GROUP BY ip ORDER BY count DESC LIMIT 10`),
        db.query('SELECT id, at, kind, email, ip, detail FROM security_events ORDER BY at DESC LIMIT 200'),
    ]);
    res.json({
        counts: Object.fromEntries(counts.rows.map((r: any) => [r.kind, { day: r.day, week: r.week }])),
        sources: sources.rows.map((r: any) => ({ ip: r.ip, count: r.count, lastAt: r.last_at })),
        events: events.rows,
    });
});

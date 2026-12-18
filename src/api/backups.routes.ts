/**
 * /api/backups — Google Drive backups and restores. Shop owner only.
 *
 *   GET    /                      status, recent runs
 *   GET    /google/connect        { url } to send the owner to Google
 *   GET    /google/callback       Google redirects here (no session needed:
 *                                 the signed state says which store/user)
 *   DELETE /google                disconnect + revoke
 *   PATCH  /settings              { enabled }
 *   POST   /run                   back up now
 *   GET    /download              the signed snapshot, straight to the browser
 *   GET    /restore-points        backups in Drive this shop can go back to
 *   POST   /restore               { runId, confirm }      restore from Drive
 *   POST   /restore/upload        raw .salepilot.gz body, X-Confirm-Store header
 *   POST   /restore/:id/undo      { confirm }             put back the pre-restore copy
 */
import express from 'express';
import db from '../db_client';
import { protect } from '../middleware/auth.middleware';
import { requireStoreOwner } from '../auth/rbac';
import { auditService } from '../services/audit.service';
import { appUrl } from '../utils/helpers';
import { signState, readState } from '../services/backup/crypto';
import * as drive from '../services/backup/drive';
import * as backups from '../services/backup/backup.service';
import { buildSnapshot, SnapshotError } from '../services/backup/snapshot';

const router = express.Router();

const storeOf = (req: express.Request): string | undefined =>
    (req as any).tenant?.storeId || (req.user as any)?.currentStoreId;

const fail = (res: express.Response, e: any) => {
    if (e instanceof SnapshotError) return res.status(e.status).json({ message: e.message });
    console.error('[backups]', e);
    return res.status(500).json({ message: 'Something went wrong. Nothing was changed.' });
};

/** Restoring replaces the whole shop: the owner types its name to confirm. */
const confirmName = async (storeId: string, typed: unknown) => {
    const { rows } = await db.query('SELECT name FROM stores WHERE id = $1', [storeId]);
    const name = String(rows[0]?.name ?? '');
    const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
    if (!name || typeof typed !== 'string' || norm(typed) !== norm(name)) {
        throw new SnapshotError('Type the shop name exactly to confirm the restore.', 400);
    }
};

const settingsUrl = (q: string) => `${appUrl()}/config/backups?${q}`;

// Google comes back here in the owner's browser.
router.get('/google/callback', async (req, res) => {
    const state = readState(String(req.query.state || ''));
    if (!state) return res.redirect(settingsUrl('drive=expired'));
    if (req.query.error) return res.redirect(settingsUrl('drive=cancelled'));
    try {
        const owner = await db.query('SELECT 1 FROM stores WHERE id = $1 AND owner_id = $2', [state.storeId, state.userId]);
        if (!owner.rowCount) return res.redirect(settingsUrl('drive=forbidden'));
        const { refreshToken, email } = await drive.exchangeCode(String(req.query.code || ''));
        await backups.saveConnection(state.storeId, state.userId, refreshToken, email);
        // First backup straight away, in the background.
        backups.runBackup(state.storeId, 'manual', state.userId).catch(e => console.error('[backups] first backup:', e?.message));
        return res.redirect(settingsUrl('drive=connected'));
    } catch (e: any) {
        console.error('[backups] callback:', e?.response?.data || e?.message);
        return res.redirect(settingsUrl('drive=failed'));
    }
});

router.use(protect, requireStoreOwner);

router.get('/', async (req, res) => {
    try { res.json(await backups.getStatus(storeOf(req)!)); } catch (e) { fail(res, e); }
});

router.get('/google/connect', (req, res) => {
    if (!drive.driveConfigured()) return res.status(503).json({ message: 'Google Drive backups are not set up on this server yet.' });
    res.json({ url: drive.authUrl(signState({ storeId: storeOf(req)!, userId: req.user!.id })) });
});

router.delete('/google', async (req, res) => {
    try {
        await backups.disconnect(storeOf(req)!);
        auditService.log(req.user!, 'Backups', 'Google Drive disconnected.');
        res.json({ ok: true });
    } catch (e) { fail(res, e); }
});

router.patch('/settings', async (req, res) => {
    try {
        await backups.setEnabled(storeOf(req)!, Boolean(req.body?.enabled));
        res.json(await backups.getStatus(storeOf(req)!));
    } catch (e) { fail(res, e); }
});

router.post('/run', async (req, res) => {
    try {
        const out = await backups.runBackup(storeOf(req)!, 'manual', req.user!.id);
        auditService.log(req.user!, 'Backups', `Backed up to Google Drive (${out.rowCount} records).`);
        res.json(out);
    } catch (e) { fail(res, e); }
});

router.get('/download', async (req, res) => {
    try {
        const { buffer, payload } = await buildSnapshot(storeOf(req)!);
        const name = `${payload.storeName.replace(/[^A-Za-z0-9]+/g, '-')}-${payload.createdAt.slice(0, 10)}.salepilot.gz`;
        auditService.log(req.user!, 'Backups', 'Downloaded a backup file.');
        res.setHeader('Content-Type', 'application/gzip');
        res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
        res.send(buffer);
    } catch (e) { fail(res, e); }
});

router.get('/restore-points', async (req, res) => {
    try { res.json(await backups.listRestorePoints(storeOf(req)!)); } catch (e) { fail(res, e); }
});

router.post('/restore', async (req, res) => {
    try {
        const storeId = storeOf(req)!;
        await confirmName(storeId, req.body?.confirm);
        const out = await backups.restoreFromDrive(storeId, String(req.body?.runId || ''), req.user!.id);
        auditService.log(req.user!, 'Backups', `Restored the shop from the Google Drive backup of ${out.backupTakenAt} (${out.totalRows} records).`);
        res.json(out);
    } catch (e) { fail(res, e); }
});

router.post('/restore/upload',
    express.raw({ type: () => true, limit: process.env.BACKUP_UPLOAD_LIMIT || '200mb' }),
    async (req, res) => {
        try {
            const storeId = storeOf(req)!;
            await confirmName(storeId, decodeURIComponent(String(req.header('x-confirm-store') || '')));
            if (!Buffer.isBuffer(req.body) || !req.body.length) throw new SnapshotError('Choose a backup file.');
            const out = await backups.restoreFromBuffer(storeId, req.body, req.user!.id, 'upload');
            auditService.log(req.user!, 'Backups', `Restored the shop from an uploaded backup of ${out.backupTakenAt} (${out.totalRows} records).`);
            res.json(out);
        } catch (e) { fail(res, e); }
    });

router.post('/restore/:id/undo', async (req, res) => {
    try {
        const storeId = storeOf(req)!;
        await confirmName(storeId, req.body?.confirm);
        const out = await backups.undoRestore(storeId, req.params.id, req.user!.id);
        auditService.log(req.user!, 'Backups', `Undid a restore (${out.totalRows} records put back).`);
        res.json(out);
    } catch (e) { fail(res, e); }
});

export default router;

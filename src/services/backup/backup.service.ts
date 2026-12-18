/**
 * Backups to the owner's Google Drive, and restores.
 *
 * Each backup is a dated folder in "SalePilot Backups/<Shop>/" holding:
 *   <shop>-<stamp>.salepilot.gz   the signed snapshot a restore reads
 *   products.csv, customers.csv … readable copies the owner can open
 * The newest BACKUP_KEEP folders are kept; older ones go to the Drive bin.
 *
 * Every restore first writes a safety snapshot of the shop as it stands, to
 * the server's archive directory (and to Drive when connected), so a restore
 * can itself be undone.
 */
import path from 'path';
import { promises as fs } from 'fs';
import db from '../../db_client';
import { generateId } from '../../utils/helpers';
import { decryptSecret, encryptSecret } from './crypto';
import * as drive from './drive';
import {
    buildSnapshot, parseSnapshot, assertBelongsTo, restoreSnapshot, toCsv,
    READABLE_TABLES, SnapshotError, RestoreResult,
} from './snapshot';

const ARCHIVE_ROOT = path.join(__dirname, '../../../archives');

const num = (v: string | undefined, d: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : d;
};
export const backupKeep = () => num(process.env.BACKUP_KEEP, 30);
const intervalHours = () => num(process.env.BACKUP_INTERVAL_HOURS, 24);

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'shop';
const stamp = (d = new Date()) => d.toISOString().slice(0, 16).replace('T', ' ').replace(':', '-');

interface Connection {
    store_id: string; google_email: string | null; refresh_token_enc: string; folder_id: string | null;
    enabled: boolean; last_backup_at: Date | null; last_backup_status: string | null;
    last_backup_error: string | null; failure_count: number;
}

const getConnection = async (storeId: string): Promise<Connection | null> => {
    const { rows } = await db.query('SELECT * FROM store_drive_connections WHERE store_id = $1', [storeId]);
    return rows[0] ?? null;
};

export const getStatus = async (storeId: string) => {
    const conn = await getConnection(storeId);
    const { rows } = await db.query(
        `SELECT id, kind, trigger, status, file_name, bytes, row_count, error, started_at, finished_at,
                (safety_file IS NOT NULL) AS undoable
           FROM store_backup_runs WHERE store_id = $1 ORDER BY started_at DESC LIMIT 20`, [storeId]);
    const store = await db.query('SELECT name FROM stores WHERE id = $1', [storeId]);
    return {
        storeName: String(store.rows[0]?.name ?? ''),
        driveConfigured: drive.driveConfigured(),
        connected: Boolean(conn),
        googleEmail: conn?.google_email ?? null,
        enabled: conn?.enabled ?? false,
        lastBackupAt: conn?.last_backup_at ?? null,
        lastBackupStatus: conn?.last_backup_status ?? null,
        lastBackupError: conn?.last_backup_error ?? null,
        keep: backupKeep(),
        intervalHours: intervalHours(),
        runs: rows,
    };
};

export const saveConnection = async (storeId: string, userId: string, refreshToken: string, email: string | null) => {
    await db.query(
        `INSERT INTO store_drive_connections (store_id, google_email, refresh_token_enc, connected_by)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (store_id) DO UPDATE SET google_email = EXCLUDED.google_email,
             refresh_token_enc = EXCLUDED.refresh_token_enc, connected_by = EXCLUDED.connected_by,
             connected_at = NOW(), enabled = TRUE, failure_count = 0, last_backup_error = NULL,
             folder_id = CASE WHEN store_drive_connections.google_email IS NOT DISTINCT FROM EXCLUDED.google_email
                              THEN store_drive_connections.folder_id ELSE NULL END`,
        [storeId, email, encryptSecret(refreshToken), userId],
    );
};

export const disconnect = async (storeId: string) => {
    const conn = await getConnection(storeId);
    if (!conn) return;
    try { await drive.revoke(decryptSecret(conn.refresh_token_enc)); } catch { /* best effort */ }
    await db.query('DELETE FROM store_drive_connections WHERE store_id = $1', [storeId]);
};

export const setEnabled = async (storeId: string, enabled: boolean) => {
    await db.query('UPDATE store_drive_connections SET enabled = $2 WHERE store_id = $1', [storeId, enabled]);
};

/** The shop's folder, created (or re-created if the owner binned it) on demand. */
const ensureFolder = async (token: string, conn: Connection, storeName: string): Promise<string> => {
    if (conn.folder_id && await drive.folderAlive(token, conn.folder_id)) return conn.folder_id;
    const root = await drive.createFolder(token, drive.ROOT_FOLDER_NAME);
    const folder = await drive.createFolder(token, storeName, root);
    await db.query('UPDATE store_drive_connections SET folder_id = $2 WHERE store_id = $1', [conn.store_id, folder]);
    return folder;
};

const tokenFor = async (conn: Connection) => drive.accessToken(decryptSecret(conn.refresh_token_enc));

/** Postgres session lock so two backups of one shop never run together. */
const withStoreLock = async <T>(key: string, fn: () => Promise<T>): Promise<T | null> => {
    const client = await (db as any)._pool.connect();
    try {
        const { rows } = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [key]);
        if (!rows[0]?.ok) return null;
        try { return await fn(); } finally {
            await client.query('SELECT pg_advisory_unlock(hashtext($1))', [key]).catch(() => {});
        }
    } finally {
        client.release();
    }
};

const notifyOwner = async (storeId: string, title: string, message: string) => {
    try {
        await db.query(
            `INSERT INTO notifications (id, store_id, title, message, type, is_read, link, created_at)
             VALUES ($1, $2, $3, $4, 'system', false, '/config/backups', NOW())`,
            [generateId('notif'), storeId, title, message]);
    } catch (e) {
        console.error('[backup] could not notify owner:', e);
    }
};

export interface BackupOutcome { runId: string; fileName: string; bytes: number; rowCount: number; }

export const runBackup = async (storeId: string, trigger: 'manual' | 'scheduled', userId: string | null = null): Promise<BackupOutcome> => {
    const result = await withStoreLock(`store-backup:${storeId}`, async () => {
        const conn = await getConnection(storeId);
        if (!conn) throw new SnapshotError('Connect Google Drive first.', 409);

        const runId = generateId('bkp');
        await db.query(
            `INSERT INTO store_backup_runs (id, store_id, kind, trigger, user_id) VALUES ($1, $2, 'backup', $3, $4)`,
            [runId, storeId, trigger, userId]);
        try {
            const { buffer, payload, rowCount } = await buildSnapshot(storeId);
            const token = await tokenFor(conn);
            const folder = await ensureFolder(token, conn, payload.storeName);
            const when = stamp();
            const dayFolder = await drive.createFolder(token, when, folder);
            const fileName = `${slug(payload.storeName)}-${when.replace(' ', '_')}.salepilot.gz`;
            const fileId = await drive.uploadFile(token, dayFolder, fileName, 'application/gzip', buffer);
            for (const t of READABLE_TABLES) {
                const rows = payload.tables[t];
                if (rows?.length) {
                    await drive.uploadFile(token, dayFolder, `${t}.csv`, 'text/csv', Buffer.from('﻿' + toCsv(rows), 'utf8'));
                }
            }
            await pruneDrive(token, folder);

            await db.query(
                `UPDATE store_backup_runs SET status = 'ok', file_name = $2, drive_folder_id = $3, drive_file_id = $4,
                        bytes = $5, row_count = $6, finished_at = NOW() WHERE id = $1`,
                [runId, fileName, dayFolder, fileId, buffer.length, rowCount]);
            await db.query(
                `UPDATE store_drive_connections SET last_backup_at = NOW(), last_backup_status = 'ok',
                        last_backup_error = NULL, failure_count = 0 WHERE store_id = $1`, [storeId]);
            return { runId, fileName, bytes: buffer.length, rowCount };
        } catch (e: any) {
            const msg = e instanceof drive.DriveAuthError || e instanceof SnapshotError
                ? e.message
                : `Backup failed: ${e?.response?.data?.error?.message || e?.message || 'unknown error'}`;
            await db.query(`UPDATE store_backup_runs SET status = 'failed', error = $2, finished_at = NOW() WHERE id = $1`, [runId, msg]);
            const { rows } = await db.query(
                `UPDATE store_drive_connections SET last_backup_at = NOW(), last_backup_status = 'failed',
                        last_backup_error = $2, failure_count = failure_count + 1
                  WHERE store_id = $1 RETURNING failure_count`, [storeId, msg]);
            // Tell the owner once, not every retry.
            if (rows[0]?.failure_count === 1) await notifyOwner(storeId, 'Backup to Google Drive failed', msg);
            throw new SnapshotError(msg, 502);
        }
    });
    if (!result) throw new SnapshotError('A backup of this shop is already running.', 409);
    return result;
};

/** Keep the newest N backup folders; bin the rest. */
const pruneDrive = async (token: string, folder: string) => {
    const keep = backupKeep();
    const folders = (await drive.listChildren(token, folder, true))
        .filter(f => /^\d{4}-\d{2}-\d{2} \d{2}-\d{2}$/.test(f.name))
        .sort((a, b) => b.createdTime.localeCompare(a.createdTime));
    for (const old of folders.slice(keep)) {
        await drive.trash(token, old.id).catch(e => console.error('[backup] prune failed:', e?.message));
    }
};

/** Called hourly: back up every connected shop that is due. */
export const runDueBackups = async (): Promise<number> => {
    if (!drive.driveConfigured()) return 0;
    const hours = intervalHours();
    const { rows } = await db.query(
        `SELECT c.store_id FROM store_drive_connections c JOIN stores s ON s.id = c.store_id
          WHERE c.enabled
            AND (c.last_backup_at IS NULL
                 OR c.last_backup_at < NOW() - make_interval(hours => CASE WHEN c.failure_count > 0 THEN LEAST(6 * c.failure_count, $1) ELSE $1 - 1 END))`,
        [hours]);
    let done = 0;
    for (const r of rows) {
        try { await runBackup(r.store_id, 'scheduled'); done++; } catch (e: any) {
            console.error(`[backup] ${r.store_id}: ${e?.message}`);
        }
    }
    return done;
};

export const listRestorePoints = async (storeId: string) => {
    const { rows } = await db.query(
        `SELECT id, file_name, bytes, row_count, started_at, trigger FROM store_backup_runs
          WHERE store_id = $1 AND kind = 'backup' AND status = 'ok' AND drive_file_id IS NOT NULL
          ORDER BY started_at DESC LIMIT $2`, [storeId, backupKeep()]);
    return rows;
};

const safetyName = (storeId: string) =>
    `prerestore-store-${storeId.replace(/[^A-Za-z0-9_-]/g, '_')}-${new Date().toISOString().replace(/[:.]/g, '-')}.json.gz`;

/** Restore a verified snapshot over the shop, after saving what is there now. */
export const restoreFromBuffer = async (
    storeId: string, buffer: Buffer, userId: string, source: string,
): Promise<RestoreResult & { runId: string; backupTakenAt: string }> => {
    const payload = await parseSnapshot(buffer);
    assertBelongsTo(payload, storeId);

    const out = await withStoreLock(`store-backup:${storeId}`, async () => {
        const runId = generateId('rst');
        await db.query(
            `INSERT INTO store_backup_runs (id, store_id, kind, trigger, user_id, file_name) VALUES ($1, $2, 'restore', $3, $4, $5)`,
            [runId, storeId, source, userId, `backup of ${payload.createdAt}`]);
        try {
            // Safety net first. If it cannot be written, nothing is restored.
            const safety = await buildSnapshot(storeId);
            await fs.mkdir(ARCHIVE_ROOT, { recursive: true });
            const safetyFile = safetyName(storeId);
            await fs.writeFile(path.join(ARCHIVE_ROOT, safetyFile), safety.buffer);
            await db.query('UPDATE store_backup_runs SET safety_file = $2 WHERE id = $1', [runId, safetyFile]);

            const conn = await getConnection(storeId);
            if (conn) {
                try {
                    const token = await tokenFor(conn);
                    const folder = await ensureFolder(token, conn, safety.payload.storeName);
                    await drive.uploadFile(token, folder, `before-restore-${stamp().replace(' ', '_')}.salepilot.gz`, 'application/gzip', safety.buffer);
                } catch (e: any) {
                    console.error('[backup] safety copy to Drive failed (local copy kept):', e?.message);
                }
            }

            const result = await restoreSnapshot(storeId, payload);
            await db.query(
                `UPDATE store_backup_runs SET status = 'ok', row_count = $2, bytes = $3, finished_at = NOW() WHERE id = $1`,
                [runId, result.totalRows, buffer.length]);
            return { ...result, runId, backupTakenAt: payload.createdAt };
        } catch (e: any) {
            await db.query(`UPDATE store_backup_runs SET status = 'failed', error = $2, finished_at = NOW() WHERE id = $1`,
                [runId, String(e?.message || e)]);
            throw e;
        }
    });
    if (!out) throw new SnapshotError('A backup or restore of this shop is already running.', 409);
    return out;
};

export const restoreFromDrive = async (storeId: string, runId: string, userId: string) => {
    const { rows } = await db.query(
        `SELECT drive_file_id FROM store_backup_runs WHERE id = $1 AND store_id = $2 AND kind = 'backup' AND status = 'ok'`,
        [runId, storeId]);
    if (!rows[0]?.drive_file_id) throw new SnapshotError('Backup not found.', 404);
    const conn = await getConnection(storeId);
    if (!conn) throw new SnapshotError('Connect Google Drive first.', 409);
    let buffer: Buffer;
    try {
        buffer = await drive.download(await tokenFor(conn), rows[0].drive_file_id);
    } catch (e: any) {
        if (e instanceof drive.DriveAuthError) throw new SnapshotError(e.message, 409);
        if (e?.response?.status === 404) throw new SnapshotError('That backup is no longer in Google Drive.', 404);
        throw e;
    }
    return restoreFromBuffer(storeId, buffer, userId, 'drive');
};

/** Put back the shop as it was just before a restore. */
export const undoRestore = async (storeId: string, restoreRunId: string, userId: string) => {
    const { rows } = await db.query(
        `SELECT safety_file FROM store_backup_runs WHERE id = $1 AND store_id = $2 AND kind = 'restore' AND safety_file IS NOT NULL`,
        [restoreRunId, storeId]);
    const name = rows[0]?.safety_file;
    if (!name || !/^[A-Za-z0-9._-]+\.json\.gz$/.test(name)) throw new SnapshotError('Nothing to undo.', 404);
    let buffer: Buffer;
    try {
        buffer = await fs.readFile(path.join(ARCHIVE_ROOT, name));
    } catch {
        throw new SnapshotError('The copy taken before that restore has expired.', 410);
    }
    return restoreFromBuffer(storeId, buffer, userId, 'undo');
};

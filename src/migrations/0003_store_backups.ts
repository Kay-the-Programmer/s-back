/**
 * Store backups to the owner's own Google Drive, and restores from them.
 *
 *  - store_drive_connections: one per store. The refresh token is encrypted at
 *    rest (services/backup/crypto.ts); the folder id is the store's own folder
 *    inside "SalePilot Backups", which the app created and so can see under the
 *    drive.file scope.
 *  - store_backup_runs: every backup and restore, kept for the owner to see and
 *    for us to debug. A restore row names the safety snapshot taken before it,
 *    which is what "Undo restore" puts back.
 *
 * Both carry store_id, so deleting a store removes them with it. The backup
 * service excludes both from snapshots by name.
 */
import type { MigrationClient } from './runner';

export async function up(client: MigrationClient): Promise<void> {
    await client.query(`
        CREATE TABLE IF NOT EXISTS store_drive_connections (
            store_id TEXT PRIMARY KEY REFERENCES stores(id) ON DELETE CASCADE,
            google_email TEXT,
            refresh_token_enc TEXT NOT NULL,
            folder_id TEXT,
            enabled BOOLEAN NOT NULL DEFAULT TRUE,
            connected_by TEXT,
            connected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            last_backup_at TIMESTAMPTZ,
            last_backup_status TEXT,
            last_backup_error TEXT,
            failure_count INT NOT NULL DEFAULT 0
        );`);

    await client.query(`
        CREATE TABLE IF NOT EXISTS store_backup_runs (
            id TEXT PRIMARY KEY,
            store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
            kind TEXT NOT NULL CHECK (kind IN ('backup', 'restore')),
            trigger TEXT NOT NULL DEFAULT 'manual',
            status TEXT NOT NULL DEFAULT 'running',
            file_name TEXT,
            drive_folder_id TEXT,
            drive_file_id TEXT,
            bytes BIGINT,
            row_count INT,
            safety_file TEXT,
            error TEXT,
            user_id TEXT,
            started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            finished_at TIMESTAMPTZ
        );`);
    await client.query(`
        CREATE INDEX IF NOT EXISTS idx_store_backup_runs_store
            ON store_backup_runs(store_id, started_at DESC);`);
}

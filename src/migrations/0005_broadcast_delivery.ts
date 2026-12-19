/**
 * Broadcasts whose delivery can be trusted.
 *
 *  - notification_reads: who read what. A message to a shop is one row shared
 *    by everybody there, and "read" was a flag on that row, so the first
 *    cashier to dismiss a broadcast hid it from the owner. Messages addressed
 *    to one person keep using notifications.is_read. Old shared rows already
 *    flagged read stay read for everyone, so nothing old pops up again.
 *  - system_notifications.type: the priority the Super Admin picks was sent by
 *    the form and dropped here.
 *  - push_sent / push_failed: devices reached. NULL means not known (sent
 *    before this, or still going out).
 */
import type { MigrationClient } from './runner';

export async function up(client: MigrationClient): Promise<void> {
    await client.query(`
        CREATE TABLE IF NOT EXISTS notification_reads (
            notification_id TEXT NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (notification_id, user_id)
        );`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_notification_reads_user ON notification_reads(user_id);`);
    await client.query(`
        ALTER TABLE system_notifications
            ADD COLUMN IF NOT EXISTS type TEXT NOT NULL DEFAULT 'info',
            ADD COLUMN IF NOT EXISTS push_sent INTEGER,
            ADD COLUMN IF NOT EXISTS push_failed INTEGER;`);
}

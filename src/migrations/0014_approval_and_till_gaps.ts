/**
 * What the second round of loophole fixes needs to remember.
 *
 *  - `returns.approved_by`: the manager who allowed a refund. Refunds nobody
 *    allowed are added up per sale, so a large one cannot be split into
 *    several small ones that each pass on their own.
 *  - `open_tabs.removed_unapproved`: the value taken off an open bill without
 *    a manager, added up for the same reason.
 *  - `cash_sessions.auto_opened`: a till the server opened by itself, because
 *    a cashier took cash without opening one.
 */
import type { MigrationClient } from './runner';

export async function up(client: MigrationClient): Promise<void> {
    await client.query(`ALTER TABLE returns ADD COLUMN IF NOT EXISTS approved_by TEXT`);
    await client.query(`ALTER TABLE open_tabs ADD COLUMN IF NOT EXISTS removed_unapproved NUMERIC(12,2) NOT NULL DEFAULT 0`);
    await client.query(`ALTER TABLE cash_sessions ADD COLUMN IF NOT EXISTS auto_opened BOOLEAN NOT NULL DEFAULT FALSE`);
}

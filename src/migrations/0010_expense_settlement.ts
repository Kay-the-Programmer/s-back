/**
 * Paying an expense that was taken on account.
 *
 * "On account (pay later)" put the cost into what the shop owes and stopped
 * there: nothing could record that it had since been paid, so the debt stayed
 * in the books for good. These say when it was paid, from which account and in
 * the shop's own words how. Empty means it is still owed (or never was).
 */
import type { MigrationClient } from './runner';

export async function up(client: MigrationClient): Promise<void> {
    await client.query(`
        ALTER TABLE expenses
            ADD COLUMN IF NOT EXISTS settled_on DATE,
            ADD COLUMN IF NOT EXISTS settled_account_id VARCHAR(50),
            ADD COLUMN IF NOT EXISTS settled_account_name VARCHAR(255),
            ADD COLUMN IF NOT EXISTS settled_method TEXT,
            ADD COLUMN IF NOT EXISTS settled_by VARCHAR(50);`);
}

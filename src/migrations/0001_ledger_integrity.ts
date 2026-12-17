/**
 * Ledger-integrity columns (audit of 2026-12-17). First versioned migration:
 * it was written into the boot-time baseline the same day and has never been
 * deployed, so it moves here instead. IF NOT EXISTS keeps it safe on a dev
 * database that already ran the old boot-time copy.
 *
 *  - returns.store_credit_restored — the part of a refund that went back to
 *    store credit (the rest went out by the refund method).
 *  - supplier_invoices.debit_account_id — what a non-stock bill is charged to.
 *  - cash_movements.offset_account_id — where a till pay-in/pay-out posts.
 */
import type { MigrationClient } from './runner';

export async function up(client: MigrationClient): Promise<void> {
    await client.query(`ALTER TABLE returns ADD COLUMN IF NOT EXISTS store_credit_restored NUMERIC(12,2) NOT NULL DEFAULT 0;`);
    await client.query(`ALTER TABLE supplier_invoices ADD COLUMN IF NOT EXISTS debit_account_id TEXT;`);
    await client.query(`ALTER TABLE cash_movements ADD COLUMN IF NOT EXISTS offset_account_id TEXT;`);
}

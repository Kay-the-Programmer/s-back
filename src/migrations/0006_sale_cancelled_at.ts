/**
 * When a sale was cancelled.
 *
 * The VAT report left cancelled sales out altogether, so cancelling one from a
 * month already filed changed that month's VAT after the fact. With the date
 * known, the sale stays in the month it was made and its VAT is taken back in
 * the month it was cancelled, which is what the ledger has always done.
 *
 * Existing cancellations take their date from the reversing journal entry. One
 * with no entry never reached the books; it is dated with the sale itself, so
 * it nets to nothing in its own month and no past figure moves.
 */
import type { MigrationClient } from './runner';

export async function up(client: MigrationClient): Promise<void> {
    await client.query(`ALTER TABLE sales ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;`);
    await client.query(`
        UPDATE sales s
           SET cancelled_at = COALESCE((
                   SELECT MAX(je.date) FROM journal_entries je
                    WHERE je.store_id = s.store_id AND je.source_type = 'sale' AND je.source_id = s.transaction_id
                      AND je.description LIKE 'VOID/CANCELLED Sale%'), s."timestamp")
         WHERE s.fulfillment_status = 'cancelled' AND s.cancelled_at IS NULL;`);
    await client.query(`
        CREATE INDEX IF NOT EXISTS idx_sales_store_cancelled_at ON sales(store_id, cancelled_at) WHERE cancelled_at IS NOT NULL;`);
}

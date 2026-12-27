/**
 * Indexes for lookups that had none, so they read a whole table (or a whole
 * shop) to find a few rows. Nobody notices at a few hundred sales; at tens of
 * thousands "was this product ever sold?" read every line ever rung up.
 *
 * All five are foreign keys, and lead with the key itself, not store_id: an id
 * belongs to one shop already, and Postgres checks a delete by the id alone.
 */
import type { MigrationClient } from './runner';

export async function up(client: MigrationClient): Promise<void> {
    await client.query(`CREATE INDEX IF NOT EXISTS idx_sales_customer_id ON sales(customer_id) WHERE customer_id IS NOT NULL;`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_sale_items_product_id ON sale_items(product_id);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_sale_items_sale_id ON sale_items(sale_id);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_payments_sale_id ON payments(sale_id);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_journal_entry_lines_account_id ON journal_entry_lines(account_id);`);
}

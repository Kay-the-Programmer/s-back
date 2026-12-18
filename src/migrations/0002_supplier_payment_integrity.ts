/**
 * Supplier payment integrity (audit of 2026-12-18).
 *
 * A bill for K1,350 took two K1,350 payments: the single-bill payment read the
 * bill without a lock, so two requests in flight together both passed the
 * "already paid?" check, and each overwrote amount_paid with its own stale sum.
 * The payment rows and the journal said K2,700 paid; amount_paid said K1,350.
 *
 *  - supplier_invoices.amount_paid is re-derived from the payment rows. The
 *    rows are what the journal was posted from, so they are the truth; a bill
 *    the race overpaid now SHOWS as overpaid until a duplicate is voided.
 *  - journal_entries.source_line_id ties a journal to the one payment (or
 *    void) it books, unique per store, so the same payment cannot post twice
 *    and a void can reverse exactly what was posted.
 *  - CHECKs as a backstop: a bill is never paid past its amount, a payment is
 *    never zero or negative. NOT VALID: rows from before are left alone
 *    (an overpaid bill stays visible), every new write is held to them.
 */
import type { MigrationClient } from './runner';

export async function up(client: MigrationClient): Promise<void> {
    await client.query(`ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS source_line_id TEXT;`);
    await client.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS uq_journal_entries_source_line
            ON journal_entries(store_id, source_line_id) WHERE source_line_id IS NOT NULL;`);

    await client.query(`
        UPDATE supplier_invoices si
           SET amount_paid = x.paid,
               status = CASE WHEN x.paid >= si.amount - 0.005 AND si.amount > 0 THEN 'paid'
                             WHEN x.paid > 0.005 THEN 'partially_paid'
                             ELSE 'unpaid' END
          FROM (SELECT si2.id, COALESCE(SUM(sp.amount), 0) AS paid
                  FROM supplier_invoices si2
                  LEFT JOIN supplier_payments sp ON sp.supplier_invoice_id = si2.id
                 GROUP BY si2.id) x
         WHERE x.id = si.id AND ABS(COALESCE(si.amount_paid, 0) - x.paid) >= 0.005;`);

    await client.query(`
        DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'supplier_invoices_paid_within_amount') THEN
                ALTER TABLE supplier_invoices ADD CONSTRAINT supplier_invoices_paid_within_amount
                    CHECK (amount_paid >= 0 AND amount_paid <= amount + 0.005) NOT VALID;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'supplier_payments_amount_positive') THEN
                ALTER TABLE supplier_payments ADD CONSTRAINT supplier_payments_amount_positive
                    CHECK (amount > 0) NOT VALID;
            END IF;
        END $$;`);
}

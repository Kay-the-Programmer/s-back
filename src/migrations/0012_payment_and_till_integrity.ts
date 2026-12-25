/**
 * What the money fixes of 2026-12-25 need to remember.
 *
 *  - `payments.cash_session_id`: the till a payment was taken at. It used to
 *    be read off the SALE, so an old debt paid today in cash was added to the
 *    till that made the sale weeks ago, and today's drawer looked over.
 *  - `sale_cancellations`: what a cancelled sale gave back, and from which
 *    till. Without it the cash handed back was still expected in the drawer.
 *  - `gateway_payments`: every automatic mobile money request, so one payment
 *    can settle one sale and no more.
 *  - `return_items.sale_item_id`: which line of the sale came back, for a
 *    product that was on the sale twice.
 *  - `sale_batch_uses`: which expiry batches a sale took, so goods that come
 *    back go to the batch they left.
 *  - `trial_claims`: who has had a free trial. No `store_id` column on
 *    purpose: deleting a shop must not hand out another one.
 */
import type { MigrationClient } from './runner';

export async function up(client: MigrationClient): Promise<void> {
    await client.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS cash_session_id TEXT`);
    await client.query(`
        UPDATE payments p SET cash_session_id = s.cash_session_id
          FROM sales s
         WHERE s.transaction_id = p.sale_id AND s.store_id = p.store_id
           AND s.cash_session_id IS NOT NULL AND p.cash_session_id IS NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS payments_cash_session_idx ON payments (cash_session_id)`);

    await client.query(`ALTER TABLE return_items ADD COLUMN IF NOT EXISTS sale_item_id INTEGER`);

    await client.query(`
        CREATE TABLE IF NOT EXISTS sale_cancellations (
            sale_id TEXT PRIMARY KEY,
            store_id TEXT NOT NULL,
            cash_session_id TEXT,
            money NUMERIC(12,2) NOT NULL DEFAULT 0,
            store_credit NUMERIC(12,2) NOT NULL DEFAULT 0,
            owed NUMERIC(12,2) NOT NULL DEFAULT 0,
            value NUMERIC(12,2) NOT NULL DEFAULT 0,
            tax NUMERIC(12,2) NOT NULL DEFAULT 0,
            lines JSONB NOT NULL DEFAULT '[]',
            cancelled_by_id TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
    await client.query(`CREATE INDEX IF NOT EXISTS sale_cancellations_store_idx ON sale_cancellations (store_id, cash_session_id)`);

    await client.query(`
        CREATE TABLE IF NOT EXISTS gateway_payments (
            store_id TEXT NOT NULL,
            reference TEXT NOT NULL,
            amount NUMERIC(12,2),
            collected NUMERIC(12,2),
            phone TEXT,
            status TEXT NOT NULL DEFAULT 'pending',
            sale_id TEXT,
            requested_by_id TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            used_at TIMESTAMPTZ,
            PRIMARY KEY (store_id, reference)
        )`);

    await client.query(`
        CREATE TABLE IF NOT EXISTS sale_batch_uses (
            id BIGSERIAL PRIMARY KEY,
            store_id TEXT NOT NULL,
            sale_id TEXT NOT NULL,
            product_id TEXT NOT NULL,
            batch_id TEXT NOT NULL,
            quantity NUMERIC(12,3) NOT NULL,
            restored NUMERIC(12,3) NOT NULL DEFAULT 0
        )`);
    await client.query(`CREATE INDEX IF NOT EXISTS sale_batch_uses_sale_idx ON sale_batch_uses (store_id, sale_id)`);

    await client.query(`
        CREATE TABLE IF NOT EXISTS trial_claims (
            id BIGSERIAL PRIMARY KEY,
            owner_id TEXT,
            phone9 TEXT,
            first_shop TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
    await client.query(`CREATE INDEX IF NOT EXISTS trial_claims_owner_idx ON trial_claims (owner_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS trial_claims_phone_idx ON trial_claims (phone9)`);
    // Everybody who already has a shop has had theirs.
    await client.query(`
        INSERT INTO trial_claims (owner_id, phone9, first_shop, created_at)
        SELECT s.owner_id,
               CASE WHEN LENGTH(d.digits) >= 9 THEN RIGHT(d.digits, 9) END,
               s.id, COALESCE(s.created_at, NOW())
          FROM stores s
          LEFT JOIN store_settings ss ON ss.store_id = s.id
          CROSS JOIN LATERAL (SELECT regexp_replace(COALESCE(ss.phone, ''), '\\D', '', 'g') AS digits) d
         WHERE s.owner_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM trial_claims t WHERE t.first_shop = s.id)`);
}

/**
 * A counter of changes per shop and table, so a device can ask "has anything
 * changed?" without the server reading the lists again.
 *
 * Kept by the database, not by the controllers: sales, background jobs,
 * restores and hand-run SQL all move the same tables, and one forgotten call
 * would leave a till showing an old price with nothing to say so.
 *
 * Rows are only ever added, and a version is their SUM. One row per shop,
 * updated in place, would make two tills in a shop wait for each other's sale
 * to finish (or deadlock). MAX(id) would miss a change that commits after a
 * later-numbered one. `compactShopChanges` folds the rows together.
 *
 * The column is `shop_id`, not `store_id`, on purpose: backup and shop deletion
 * work on every table with a `store_id`, and these counters are not shop data.
 */
import type { MigrationClient } from './runner';

/** Table, and the column that says whose row it is. */
const TRACKED: [table: string, shopColumn: string][] = [
    ['stores', 'id'],
    ['store_settings', 'store_id'],
    ['products', 'store_id'],
    ['categories', 'store_id'],
    ['customers', 'store_id'],
    ['suppliers', 'store_id'],
    ['sales', 'store_id'],
    ['sale_items', 'store_id'],
    ['payments', 'store_id'],
    ['returns', 'store_id'],
    ['return_items', 'store_id'],
    ['purchase_orders', 'store_id'],
    ['purchase_order_items', 'store_id'],
    ['accounts', 'store_id'],
    ['journal_entries', 'store_id'],
    ['journal_entry_lines', 'store_id'],
    ['supplier_invoices', 'store_id'],
    ['supplier_payments', 'store_id'],
    ['users', 'current_store_id'],
    ['audit_logs', 'store_id'],
    ['stock_takes', 'store_id'],
    ['stock_take_items', 'store_id'],
    ['expenses', 'store_id'],
    ['recurring_expenses', 'store_id'],
];

export async function up(client: MigrationClient): Promise<void> {
    await client.query(`
        CREATE TABLE IF NOT EXISTS shop_changes (
            shop_id TEXT NOT NULL,
            table_name TEXT NOT NULL,
            n BIGINT NOT NULL DEFAULT 1
        );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_shop_changes_shop ON shop_changes (shop_id);`);

    // One row per shop and table for a whole transaction, however many
    // statements it takes: a sale touches some tables once per line. The note
    // of what is already counted is transaction-local, so it goes with a
    // rollback just as the row does.
    await client.query(`
        CREATE OR REPLACE FUNCTION note_shop_change() RETURNS trigger LANGUAGE plpgsql AS $fn$
        DECLARE
            col TEXT := TG_ARGV[0];
            shops TEXT[];
            shop TEXT;
            mark TEXT;
            counted TEXT := COALESCE(current_setting('salepilot.counted', true), '');
        BEGIN
            IF TG_OP = 'INSERT' THEN
                EXECUTE format('SELECT array_agg(DISTINCT %1$I::text) FROM new_rows WHERE %1$I IS NOT NULL', col) INTO shops;
            ELSIF TG_OP = 'DELETE' THEN
                EXECUTE format('SELECT array_agg(DISTINCT %1$I::text) FROM old_rows WHERE %1$I IS NOT NULL', col) INTO shops;
            ELSE
                -- Both sides: a row can move from one shop to another.
                EXECUTE format('SELECT array_agg(DISTINCT s) FROM (SELECT %1$I::text AS s FROM new_rows UNION SELECT %1$I::text FROM old_rows) x WHERE s IS NOT NULL', col) INTO shops;
            END IF;

            FOREACH shop IN ARRAY COALESCE(shops, '{}'::text[]) LOOP
                mark := '|' || TG_TABLE_NAME || ':' || shop || '|';
                IF position(mark IN counted) = 0 THEN
                    INSERT INTO shop_changes (shop_id, table_name) VALUES (shop, TG_TABLE_NAME);
                    -- A platform-wide update names every shop; do not build a huge list.
                    IF length(counted) < 4000 THEN counted := counted || mark; END IF;
                END IF;
            END LOOP;
            PERFORM set_config('salepilot.counted', counted, true);
            RETURN NULL;
        END
        $fn$;
    `);

    for (const [table, column] of TRACKED) {
        const found = await client.query(`SELECT to_regclass($1) AS t`, [table]);
        if (!found.rows[0].t) throw new Error(`table ${table} is missing`);
        for (const [event, rows] of [
            ['INSERT', 'NEW TABLE AS new_rows'],
            ['UPDATE', 'OLD TABLE AS old_rows NEW TABLE AS new_rows'],
            ['DELETE', 'OLD TABLE AS old_rows'],
        ]) {
            const name = `trg_${table}_shop_change_${event.toLowerCase()}`;
            await client.query(`DROP TRIGGER IF EXISTS ${name} ON ${table};`);
            await client.query(`
                CREATE TRIGGER ${name} AFTER ${event} ON ${table}
                REFERENCING ${rows}
                FOR EACH STATEMENT EXECUTE FUNCTION note_shop_change('${column}');
            `);
        }
    }
}

/**
 * Count changes to the rest of the tables Home's figures are read from, so an
 * answer already worked out can stand until something in the shop moves
 * (services/shop-answers). The counter itself is migration 0015's.
 */
import type { MigrationClient } from './runner';

const TABLES = ['cash_sessions', 'rooms', 'room_bookings', 'open_tabs', 'open_tab_items', 'customer_orders', 'product_batches'];

export async function up(client: MigrationClient): Promise<void> {
    for (const table of TABLES) {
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
                FOR EACH STATEMENT EXECUTE FUNCTION note_shop_change('store_id');
            `);
        }
    }
}

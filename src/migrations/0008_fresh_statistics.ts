/**
 * Keep the planner's statistics fresh on the tables every figure is read from.
 *
 * Postgres re-analyses a table once 10% of it has changed. These tables are
 * shared by every shop, so a new shop can sell for days before that happens,
 * and until then the planner believes it has one row: a join of its sales to
 * their items then compares every pair. 200 sales made Home cost 500 ms of
 * database time instead of 50, and it grows with the square of the shop.
 *
 * Analysing after a few hundred changed rows, whatever the table's size, keeps
 * that guess honest. It reads a fixed-size sample, so it stays cheap as the
 * tables grow.
 */
import type { MigrationClient } from './runner';

const TABLES: [table: string, changedRows: number][] = [
    ['sales', 200],
    ['sale_items', 400],
    ['payments', 200],
    ['returns', 100],
    ['journal_entries', 300],
    ['journal_entry_lines', 800],
    ['stock_adjustments', 300],
    ['products', 200],
    ['accounts', 100],
];

export async function up(client: MigrationClient): Promise<void> {
    for (const [table, rows] of TABLES) {
        const found = await client.query(`SELECT to_regclass($1) AS t`, [table]);
        if (!found.rows[0].t) continue;
        await client.query(
            `ALTER TABLE ${table} SET (autovacuum_analyze_scale_factor = 0, autovacuum_analyze_threshold = ${rows})`);
        await client.query(`ANALYZE ${table}`);
    }
}

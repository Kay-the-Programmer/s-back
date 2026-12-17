/**
 * npm run migrate          → run the baseline + every pending migration, then exit
 * npm run migrate:status   → list applied and pending migrations, change nothing
 */
import db from '../db_client';
import initializeDatabase from '../init_db';
import { appliedMigrationIds, loadMigrations } from '../migrations/runner';
import path from 'path';

async function main() {
    const pool = (db as any)._pool;
    if (process.argv.includes('--status')) {
        const client = await pool.connect();
        try {
            const done = await appliedMigrationIds(client);
            for (const m of loadMigrations(path.join(__dirname, '..', 'migrations'))) {
                console.log(`${done.has(m.id) ? 'applied ' : 'PENDING '} ${m.id}`);
            }
        } finally { client.release(); }
    } else {
        await initializeDatabase();
    }
    await pool.end();
}

main().catch(e => { console.error(e); process.exit(1); });

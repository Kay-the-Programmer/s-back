/**
 * Versioned schema migrations.
 *
 * Before this, every schema change went into the boot-time "ensure" pass in
 * `init_db.ts`: thousands of lines re-run on every boot, written so that order
 * and re-running would not matter. That pass stays, frozen, as the BASELINE:
 * it is what every database already in existence was built by.
 *
 * Every change from now on is a file in this folder instead:
 *
 *   src/migrations/NNNN_short_name.ts   exporting  { up(client) }
 *
 * Each runs ONCE per database, in name order, inside its own transaction, and
 * is recorded in `schema_migrations`. A failure rolls that migration back and
 * stops the boot: an app running on a half-changed schema is worse than one
 * that refuses to start.
 *
 * A Postgres advisory lock makes two containers booting at once (a rolling
 * deploy, `docker compose up` with a restart) take turns instead of racing.
 */
import fs from 'fs';
import path from 'path';

export type MigrationClient = { query: (text: string, params?: any[]) => Promise<any> };

export interface Migration {
    /** File name without extension, e.g. `0001_ledger_integrity`. */
    id: string;
    up: (client: MigrationClient) => Promise<void>;
}

/** Arbitrary constant: the advisory-lock key all SalePilot boots agree on. */
const MIGRATION_LOCK_KEY = 74_201_771;

const MIGRATION_FILE = /^\d{4}_[a-z0-9_]+\.(ts|js)$/;

/** Load every migration file in this folder, sorted by id. */
export function loadMigrations(dir: string = __dirname): Migration[] {
    const seen = new Set<string>();
    const out: Migration[] = [];
    for (const file of fs.readdirSync(dir).sort()) {
        if (!MIGRATION_FILE.test(file) || file.endsWith('.d.ts')) continue;
        const id = file.replace(/\.(ts|js)$/, '');
        if (seen.has(id)) continue; // ts-node sees .ts; dist sees .js — never both
        seen.add(id);
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const mod = require(path.join(dir, file));
        const up = mod.up ?? mod.default?.up ?? mod.default;
        if (typeof up !== 'function') {
            throw new Error(`Migration ${file} exports no up(client) function`);
        }
        out.push({ id, up });
    }
    return out;
}

export async function ensureMigrationsTable(client: MigrationClient): Promise<void> {
    await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
            id TEXT PRIMARY KEY,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            duration_ms INT NOT NULL DEFAULT 0
        );
    `);
}

export async function appliedMigrationIds(client: MigrationClient): Promise<Set<string>> {
    await ensureMigrationsTable(client);
    const { rows } = await client.query(`SELECT id FROM schema_migrations`);
    return new Set(rows.map((r: any) => r.id));
}

/**
 * Apply every pending migration. The caller holds a dedicated client with
 * statement_timeout already lifted. Returns the ids applied this run.
 */
export async function runPendingMigrations(
    client: MigrationClient,
    migrations: Migration[] = loadMigrations(),
): Promise<string[]> {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    try {
        const done = await appliedMigrationIds(client);
        const applied: string[] = [];
        for (const m of migrations) {
            if (done.has(m.id)) continue;
            const started = Date.now();
            await client.query('BEGIN');
            try {
                await m.up(client);
                await client.query(
                    `INSERT INTO schema_migrations (id, duration_ms) VALUES ($1, $2)`,
                    [m.id, Date.now() - started],
                );
                await client.query('COMMIT');
            } catch (e: any) {
                await client.query('ROLLBACK').catch(() => undefined);
                throw new Error(`Migration ${m.id} failed and was rolled back: ${e?.message ?? e}`);
            }
            applied.push(m.id);
            console.log(`✅ Migration ${m.id} applied (${Date.now() - started} ms)`);
        }
        return applied;
    } finally {
        await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => undefined);
    }
}

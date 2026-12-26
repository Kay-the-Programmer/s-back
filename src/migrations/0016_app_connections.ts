/**
 * Letting another app (first: the Stock Importer) act for a SalePilot user.
 *
 *  - `integration_codes`: the one-minute code handed over after the user says
 *    yes on SalePilot's own page.
 *  - `integration_connections`: that "yes", one row per device connected. It
 *    remembers the user's token_version, so signing out everywhere, changing a
 *    password or changing somebody's role ends the connection too.
 *  - `integration_tokens`: the short-lived keys issued under a connection.
 *  - `product_imports` / `product_import_rows`: what each import has already
 *    written. A row is noted in the same transaction as the product, so an
 *    import sent twice (lost reply, closed tab) never adds a product twice.
 *
 * Codes, refresh tokens and access tokens are kept as SHA-256 hashes only.
 * The two import tables carry `store_id` on purpose: a backup put back must
 * rewind them together with the products they describe.
 */
import type { MigrationClient } from './runner';

export async function up(client: MigrationClient): Promise<void> {
    await client.query(`
        CREATE TABLE IF NOT EXISTS integration_connections (
            id TEXT PRIMARY KEY,
            client_id TEXT NOT NULL,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            token_version INT NOT NULL DEFAULT 0,
            scopes TEXT[] NOT NULL,
            refresh_hash TEXT NOT NULL,
            previous_refresh_hash TEXT,
            refreshed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            expires_at TIMESTAMPTZ NOT NULL,
            revoked_at TIMESTAMPTZ
        );
    `);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS uidx_integration_connections_refresh ON integration_connections (refresh_hash);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_integration_connections_previous ON integration_connections (previous_refresh_hash);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_integration_connections_user ON integration_connections (user_id);`);

    await client.query(`
        CREATE TABLE IF NOT EXISTS integration_codes (
            code_hash TEXT PRIMARY KEY,
            client_id TEXT NOT NULL,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            token_version INT NOT NULL DEFAULT 0,
            redirect_uri TEXT NOT NULL,
            code_challenge TEXT NOT NULL,
            scopes TEXT[] NOT NULL,
            expires_at TIMESTAMPTZ NOT NULL,
            used_at TIMESTAMPTZ,
            connection_id TEXT REFERENCES integration_connections(id) ON DELETE SET NULL
        );
    `);

    await client.query(`
        CREATE TABLE IF NOT EXISTS integration_tokens (
            token_hash TEXT PRIMARY KEY,
            connection_id TEXT NOT NULL REFERENCES integration_connections(id) ON DELETE CASCADE,
            expires_at TIMESTAMPTZ NOT NULL
        );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_integration_tokens_connection ON integration_tokens (connection_id);`);

    await client.query(`
        CREATE TABLE IF NOT EXISTS product_imports (
            id TEXT PRIMARY KEY,
            store_id TEXT NOT NULL,
            import_key TEXT NOT NULL,
            user_id TEXT NOT NULL,
            client_id TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            UNIQUE (store_id, import_key)
        );
    `);
    await client.query(`
        CREATE TABLE IF NOT EXISTS product_import_rows (
            id TEXT PRIMARY KEY,
            store_id TEXT NOT NULL,
            import_id TEXT NOT NULL REFERENCES product_imports(id) ON DELETE CASCADE,
            row_key TEXT NOT NULL,
            action TEXT NOT NULL CHECK (action IN ('created','updated')),
            product_id TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            UNIQUE (import_id, row_key)
        );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_product_import_rows_store ON product_import_rows (store_id);`);
}

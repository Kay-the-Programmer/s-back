/**
 * Inventory depth for real retail: variants, batches with expiry dates, and
 * stock transfers between branches. Usage analytics live here too, since they
 * landed in the same change.
 *
 * Called from `init_db.ts` in the one boot-time schema pass and bound by its
 * rules: everything is IF NOT EXISTS, nothing is dropped or narrowed, and every
 * table carries `store_id` so `store-deletion.service.ts` erases it with the shop.
 *
 * VARIANTS ARE ORDINARY PRODUCTS. A "T-shirt" in three sizes is three product
 * rows sharing a `variant_group_id`, each with its own SKU, barcode, price and
 * stock, and a name like "T-shirt — M / Red". That one choice means the till,
 * stock counts, purchase orders, reports, the books, offline sync and the
 * Windows and Android apps all handle a size or colour with no new code: to
 * them it is just a product. The group only matters to the screens that edit
 * and list products together.
 */

type SchemaClient = { query: (text: string, params?: any[]) => Promise<any> };

const initializeInventoryDepthSchema = async (client: SchemaClient): Promise<void> => {
    // ── Variants ──────────────────────────────────────────────────────────
    await client.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS variant_group_id TEXT;`);
    await client.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS variant_group_name TEXT;`);
    // { "Size": "M", "Colour": "Red" } — what makes this row differ from its siblings.
    await client.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS variant_options JSONB;`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_products_variant_group ON products(store_id, variant_group_id) WHERE variant_group_id IS NOT NULL;`);

    // ── Batches and expiry ────────────────────────────────────────────────
    // Opt-in per product: a pharmacy or grocery turns it on for the lines that
    // spoil. Most of a hardware shop never needs it.
    await client.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS tracks_expiry BOOLEAN NOT NULL DEFAULT FALSE;`);
    await client.query(`
        CREATE TABLE IF NOT EXISTS product_batches (
            id TEXT PRIMARY KEY,
            store_id TEXT NOT NULL,
            product_id TEXT NOT NULL,
            batch_no TEXT,
            expiry_date DATE,
            qty_received NUMERIC(12,3) NOT NULL,
            qty_remaining NUMERIC(12,3) NOT NULL,
            unit_cost NUMERIC(12,4),
            source TEXT NOT NULL DEFAULT 'manual',  -- manual | purchase_order | transfer | opening
            source_id TEXT,
            received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            written_off_at TIMESTAMPTZ
        );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_batches_product ON product_batches(store_id, product_id) WHERE qty_remaining > 0;`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_batches_expiry ON product_batches(store_id, expiry_date) WHERE qty_remaining > 0;`);
    await client.query(`
        DO $$ BEGIN
            ALTER TABLE product_batches ADD CONSTRAINT product_batches_qty_ok CHECK (qty_remaining >= 0 AND qty_remaining <= qty_received);
        EXCEPTION WHEN duplicate_object THEN NULL; WHEN others THEN RAISE WARNING 'product_batches_qty_ok: %', SQLERRM; END $$;
    `);

    // ── Transfers between branches ────────────────────────────────────────
    // Two-step, as in real life: the sending shop dispatches (stock leaves
    // there at once and is "in transit"), the receiving shop confirms what
    // actually arrived. A short delivery is recorded, not hidden.
    await client.query(`
        CREATE TABLE IF NOT EXISTS stock_transfers (
            id TEXT PRIMARY KEY,
            store_id TEXT NOT NULL,          -- the sending shop
            to_store_id TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'in_transit' CHECK (status IN ('in_transit','received','cancelled')),
            note TEXT,
            created_by TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            received_by TEXT,
            received_at TIMESTAMPTZ
        );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_transfers_to ON stock_transfers(to_store_id, status);`);
    await client.query(`
        CREATE TABLE IF NOT EXISTS stock_transfer_items (
            id TEXT PRIMARY KEY,
            transfer_id TEXT NOT NULL REFERENCES stock_transfers(id) ON DELETE CASCADE,
            store_id TEXT NOT NULL,
            product_id TEXT NOT NULL,         -- in the sending shop
            name TEXT NOT NULL,
            sku TEXT,
            quantity NUMERIC(12,3) NOT NULL CHECK (quantity > 0),
            unit_cost NUMERIC(12,4),
            received_quantity NUMERIC(12,3),
            to_product_id TEXT,               -- in the receiving shop, once received
            batch_no TEXT,
            expiry_date DATE
        );
    `);

    // ── Usage analytics ───────────────────────────────────────────────────
    // One counter per shop, app and day: which parts of SalePilot shops open.
    // No user id, no content, no URLs — enough to decide what to keep and
    // what to cut, and nothing that identifies what a shop sells or to whom.
    await client.query(`
        CREATE TABLE IF NOT EXISTS app_usage_daily (
            store_id TEXT NOT NULL,
            app TEXT NOT NULL,
            day DATE NOT NULL,
            opens INTEGER NOT NULL DEFAULT 0,
            client TEXT NOT NULL DEFAULT 'web',
            PRIMARY KEY (store_id, app, day, client)
        );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_app_usage_day ON app_usage_daily(day);`);
};

export default initializeInventoryDepthSchema;

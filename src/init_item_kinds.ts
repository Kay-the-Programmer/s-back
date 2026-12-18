/**
 * Item kinds: every product says what it is (see services/itemKind.ts).
 *
 * Runs after the lodge schema, because the backfill reads `rooms`. Same rules
 * as every block of the boot-time pass: idempotent, additive, and anything that
 * could fail on one shop's data is guarded so it cannot stop the app booting.
 */

type SchemaClient = { query: (text: string, params?: any[]) => Promise<any> };

const initializeItemKindSchema = async (client: SchemaClient): Promise<void> => {
    await client.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS item_kind TEXT NOT NULL DEFAULT 'stock';`);
    await client.query(`
        DO $$
        BEGIN
            ALTER TABLE products ADD CONSTRAINT products_item_kind_check
                CHECK (item_kind IN ('stock','made_to_order','ingredient','room'));
        EXCEPTION WHEN duplicate_object THEN NULL;
                  WHEN others THEN RAISE WARNING 'Skipping products_item_kind_check: %', SQLERRM;
        END $$;
    `);

    // Backfill, idempotently. A product a room points at is a room; an
    // uncounted product that is not a room is made to order. Re-running finds
    // nothing left to change. Rooms first, so a room night (track_stock false)
    // is never filed as a dish.
    await client.query(`
        UPDATE products p SET item_kind = 'room'
         WHERE p.item_kind <> 'room'
           AND EXISTS (SELECT 1 FROM rooms r WHERE r.store_id = p.store_id AND r.product_id = p.id);
    `);
    await client.query(`
        UPDATE products SET item_kind = 'made_to_order'
         WHERE item_kind = 'stock' AND track_stock = FALSE;
    `);

    // One truth, two columns. `track_stock` stays because every client, report
    // and SQL filter written before kinds reads it; this trigger keeps it equal
    // to "is this kind counted" whichever of the two a writer touched.
    //
    //  - a writer that names a kind gets track_stock to match;
    //  - a writer that only knows track_stock (an older till, an offline
    //    replay) gets the kind it implies — off is made to order, on is stock;
    //  - a room never stops being a room by a track_stock write, and an
    //    ingredient switched "on" stays an ingredient.
    await client.query(`
        CREATE OR REPLACE FUNCTION products_sync_item_kind() RETURNS trigger AS $$
        BEGIN
            IF TG_OP = 'UPDATE' AND NEW.item_kind IS NOT DISTINCT FROM OLD.item_kind
               AND NEW.track_stock IS DISTINCT FROM OLD.track_stock THEN
                IF OLD.item_kind = 'room' THEN
                    NEW.item_kind := 'room';
                ELSIF NEW.track_stock = FALSE THEN
                    NEW.item_kind := 'made_to_order';
                ELSIF OLD.item_kind = 'made_to_order' THEN
                    NEW.item_kind := 'stock';
                END IF;
            ELSIF TG_OP = 'INSERT' AND NEW.item_kind = 'stock' AND NEW.track_stock = FALSE THEN
                NEW.item_kind := 'made_to_order';
            END IF;
            NEW.track_stock := NEW.item_kind IN ('stock','ingredient');
            RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
    `);
    await client.query(`DROP TRIGGER IF EXISTS trg_products_sync_item_kind ON products;`);
    await client.query(`
        CREATE TRIGGER trg_products_sync_item_kind
            BEFORE INSERT OR UPDATE OF item_kind, track_stock ON products
            FOR EACH ROW EXECUTE FUNCTION products_sync_item_kind();
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_products_store_kind ON products(store_id, item_kind);`);

    // The plate cost of a made-to-order line, frozen at the sale. An ESTIMATE
    // for margin reports only: cost_at_sale (what the books post) stays 0 for
    // anything that held no stock. NULL means "no plate cost was known", which
    // reports show as unknown — never as a 100% margin.
    await client.query(`ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS est_cost_at_sale DECIMAL(12,4);`);

    console.log('✅ Item kinds verified/created');
};

export default initializeItemKindSchema;

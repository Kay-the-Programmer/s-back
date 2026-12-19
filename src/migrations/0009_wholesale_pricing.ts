/**
 * Wholesale selling: wholesale prices, quantity breaks and packs at the till.
 *
 * `products.wholesale_price` and `products.price_tiers` already exist (the old
 * marketplace made them); they are reused with the meaning they always had.
 * What is new is the pack (a carton, a dozen) with its own SELLING price.
 * `products.carton_price` is what the SUPPLIER charges for a carton and is
 * never a selling price.
 *
 * `sale_items.price_at_sale` gains decimals because a carton of 24 at K400 is
 * K16.666667 a unit. Held to two decimals the line came back as K400.08, and a
 * refund or a tax invoice would have been worked out on the wrong figure.
 */
import type { MigrationClient } from './runner';

export async function up(client: MigrationClient): Promise<void> {
    await client.query(`
        ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS wholesale_enabled BOOLEAN NOT NULL DEFAULT FALSE;`);
    await client.query(`
        ALTER TABLE customers ADD COLUMN IF NOT EXISTS is_wholesale BOOLEAN NOT NULL DEFAULT FALSE;`);
    await client.query(`
        ALTER TABLE products
            ADD COLUMN IF NOT EXISTS wholesale_price NUMERIC(12,2),
            ADD COLUMN IF NOT EXISTS price_tiers JSONB,
            ADD COLUMN IF NOT EXISTS sell_packs JSONB;`);
    await client.query(`
        ALTER TABLE sale_items
            ADD COLUMN IF NOT EXISTS sold_as TEXT,
            ALTER COLUMN price_at_sale TYPE NUMERIC(16,6);`);

    // Saving settings with no TPIN used to store the word "null", and receipts
    // printed "TPIN: null". The save is fixed; this clears what it left behind.
    await client.query(`UPDATE store_settings SET tpin = NULL WHERE tpin = 'null';`);
    await client.query(`UPDATE store_settings SET business_tagline = NULL WHERE business_tagline = 'null';`);
}

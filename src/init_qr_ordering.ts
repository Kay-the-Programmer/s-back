/**
 * QR ordering schema: table codes, members, their orders, and the offers they
 * unlock.
 *
 * Called from `init_db.ts` as part of the one boot-time schema pass, and bound
 * by the same rules as every block in that file:
 *
 *   - every statement is `IF NOT EXISTS` / `ADD … IF NOT EXISTS`, so re-running
 *     a boot is a no-op;
 *   - every constraint that could fail on existing data sits inside a guarded
 *     `DO $$ … EXCEPTION … RAISE WARNING` block, so a surprise in one shop's
 *     data cannot stop the app booting for everybody;
 *   - nothing is dropped, renamed or narrowed.
 *
 * The shape of the thing
 * ----------------------
 * A venue prints one code per table. A customer scans it, gives their name,
 * phone and birthday to become a MEMBER of that venue, browses the menu and
 * sends an order. The order lands in the till's queue; a waiter accepts it onto
 * the table's bill; the bill is settled through the ordinary POST /sales path,
 * which is what marks the order sold.
 *
 * Two deliberate re-uses, because a parallel copy of either would have drifted
 * within a month:
 *
 *   - A MEMBER IS A CUSTOMER ROW. Membership adds `birth_month`/`birth_day`,
 *     an opt-in flag and a hashed access token to `customers` — it is not a
 *     second contact book. So everything the CRM already does (history, SMS,
 *     WhatsApp, loyalty points, store credit) applies to them on day one, and
 *     "the customer details stay in the CRM" is true by construction rather
 *     than by a sync job.
 *   - POINTS ARE THE EXISTING LEDGER. Nothing here awards a point: the sale
 *     that settles the order does, through `loyalty.service`, at the rate in
 *     force at that moment. A member's balance is the same number the CRM
 *     shows.
 *
 * Every table carries `store_id`, which is what makes them picked up
 * automatically by `store-deletion.service.ts` (it discovers store-scoped
 * tables from `information_schema`), so there is nothing to register for
 * erasing a shop.
 */

type SchemaClient = { query: (text: string, params?: any[]) => Promise<any> };

const initializeQrOrderingSchema = async (client: SchemaClient): Promise<void> => {
    // --- Membership, on the customer record itself ---------------------------
    //
    // Month and day, with no year. A birthday discount needs the date it falls
    // on and nothing else, and asking a customer their year of birth at a bar
    // table — in the thirty seconds they are willing to give a QR code — is how
    // you lose the sign-up. A fake year in a DATE column would have been worse:
    // every report touching it would quietly be wrong.
    await client.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS birth_month SMALLINT;`);
    await client.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS birth_day SMALLINT;`);
    await client.query(`
        DO $$
        BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'customers_birthday_check') THEN
                ALTER TABLE customers ADD CONSTRAINT customers_birthday_check
                    CHECK (
                        (birth_month IS NULL AND birth_day IS NULL)
                        OR (birth_month BETWEEN 1 AND 12 AND birth_day BETWEEN 1 AND 31)
                    );
            END IF;
        EXCEPTION WHEN others THEN
            RAISE WARNING 'Skipping customers birthday CHECK (unexpected values present): %', SQLERRM;
        END $$;
    `);
    // When they joined, and whether they agreed to hear about offers. Opt-in
    // defaults to FALSE and is set only by the customer ticking the box: a
    // default of TRUE would have signed up every existing customer in every
    // shop to marketing they never asked for.
    await client.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS member_since TIMESTAMPTZ;`);
    await client.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS marketing_opt_in BOOLEAN NOT NULL DEFAULT FALSE;`);
    // The member's access token, HASHED (sha256 hex). It is a bearer
    // credential: it lets whoever holds it read that member's name, points and
    // orders, so the raw value is shown to the customer's phone once and never
    // stored. A leaked table therefore hands over nothing usable.
    await client.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS member_token_hash TEXT;`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS uidx_customers_member_token ON customers(member_token_hash) WHERE member_token_hash IS NOT NULL;`);

    // --- The printed codes --------------------------------------------------
    //
    // One row per table tent / poster. `token` is what the customer's phone
    // carries in the URL, so it is the lookup key and globally unique; it is
    // random rather than the row id because a guessable code is a code anyone
    // can order against from the car park.
    //
    // Codes are DEACTIVATED, never deleted, so the orders already placed
    // against a retired table keep pointing at something.
    await client.query(`
        CREATE TABLE IF NOT EXISTS qr_order_codes (
            id TEXT PRIMARY KEY,
            store_id TEXT NOT NULL,
            label TEXT NOT NULL,
            token TEXT NOT NULL UNIQUE,
            active BOOLEAN NOT NULL DEFAULT TRUE,
            scan_count INTEGER NOT NULL DEFAULT 0,
            last_scanned_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            created_by TEXT,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_qr_order_codes_store ON qr_order_codes(store_id, active);`);

    // What a code opens. A restaurant prints one per table and it opens the
    // menu; a lodge prints one for reception, the car park or its own website
    // and it opens the rooms. One kind of code rather than two tables, because
    // everything around it — the token, the scan count, the member who scans
    // it, the offer they are given — is the same job either way.
    //
    // 'table' by default, so every code printed before rooms existed keeps
    // opening the menu.
    await client.query(`ALTER TABLE qr_order_codes ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'table';`);
    await client.query(`
        DO $$
        BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'qr_order_codes_kind_check') THEN
                ALTER TABLE qr_order_codes ADD CONSTRAINT qr_order_codes_kind_check
                    CHECK (kind IN ('table','rooms'));
            END IF;
        EXCEPTION WHEN others THEN
            RAISE WARNING 'Skipping qr_order_codes kind CHECK: %', SQLERRM;
        END $$;
    `);
    // Two codes called "Table 4" in one venue means two queues for one table
    // and a waiter carrying drinks to the wrong one. Only live codes collide:
    // the name is free again once a code is retired.
    await client.query(`
        DO $$
        BEGIN
            CREATE UNIQUE INDEX IF NOT EXISTS uidx_qr_order_codes_live_label
                ON qr_order_codes (store_id, LOWER(TRIM(label)))
                WHERE active;
        EXCEPTION WHEN others THEN
            RAISE WARNING 'Skipping unique live QR code label index (duplicates present): %', SQLERRM;
        END $$;
    `);

    // --- What the venue lets customers do -----------------------------------
    //
    // One row per store, created on first read with these defaults, so a venue
    // that has never opened the screen behaves sensibly: ordering is OFF until
    // the owner turns it on, because a live code taking orders nobody is
    // watching is worse than no code at all.
    await client.query(`
        CREATE TABLE IF NOT EXISTS qr_order_settings (
            store_id TEXT PRIMARY KEY,
            enabled BOOLEAN NOT NULL DEFAULT FALSE,
            welcome_message TEXT,
            show_points BOOLEAN NOT NULL DEFAULT TRUE,
            birthday_discount_percent DECIMAL(5,2) NOT NULL DEFAULT 10,
            birthday_window_days INTEGER NOT NULL DEFAULT 7,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_by TEXT
        );
    `);
    // What a scan SAYS, and what it GIVES. Both belong to whoever runs the
    // customer relationship, so both are edited in the CRM rather than buried
    // in a settings tab — see `crm.routes.ts`.
    //
    // `welcome_message` above greets a menu scan. This is its counterpart for
    // a rooms scan, kept separate because "Kitchen closes at 22:00" is not
    // what a guest looking for a bed needs to read.
    await client.query(`ALTER TABLE qr_order_settings ADD COLUMN IF NOT EXISTS rooms_welcome_message TEXT;`);

    // Scanning is switched on per KIND, not once for the venue.
    //
    // `enabled` above is "customers may order from the table", and it ships off
    // because orders arriving at a till nobody is watching is a bad first day.
    // A rooms code is a different proposition: the booking lands in Bookings
    // for the desk to confirm and nothing reaches the till, so it is on from
    // the moment a lodge prints one. Keeping the two apart also means a lodge
    // with a restaurant can run the rooms code without opening the kitchen to
    // table orders, and a lodge with NO restaurant never has to go looking for
    // a switch inside the Menu app.
    await client.query(`ALTER TABLE qr_order_settings ADD COLUMN IF NOT EXISTS rooms_enabled BOOLEAN NOT NULL DEFAULT TRUE;`);

    // The welcome reward: what a first-time scanner is offered for joining.
    //
    // ON by default. A shop that switches scanning on is after the sign-up,
    // and the reward is what buys it — shipping it off meant the thing worked
    // perfectly and showed a customer nothing. The CRM turns it off or changes
    // the figure in one tap, and the ceiling is the CHECK below. The message is
    // the shop's own words; the default copy lives in the client, not here, so
    // rewording it never needs a migration.
    await client.query(`ALTER TABLE qr_order_settings ADD COLUMN IF NOT EXISTS join_offer_enabled BOOLEAN NOT NULL DEFAULT TRUE;`);
    // Rows written while the default was FALSE — the column was added the same
    // day — would otherwise be the only shops with nothing to offer. Once.
    await client.query(`ALTER TABLE qr_order_settings ALTER COLUMN join_offer_enabled SET DEFAULT TRUE;`);
    await client.query(`ALTER TABLE qr_order_settings ADD COLUMN IF NOT EXISTS join_offer_percent DECIMAL(5,2) NOT NULL DEFAULT 10;`);
    await client.query(`ALTER TABLE qr_order_settings ADD COLUMN IF NOT EXISTS join_offer_message TEXT;`);
    await client.query(`ALTER TABLE qr_order_settings ADD COLUMN IF NOT EXISTS join_offer_valid_days INTEGER NOT NULL DEFAULT 90;`);

    /*
     * Where the customer's menu comes from.
     *
     * 'menu' — the deliberate list: only the categories somebody put on the
     * menu in the Menu app. Right for a kitchen, which cooks eight things and
     * files paraffin under Household.
     *
     * 'stock' — everything on the shelf that is actually there. Right for a
     * bar, where the "menu" IS the fridge: two hundred lines that change by
     * the crate, and keeping a second hand-made list in step with them is work
     * nobody does twice. Out-of-stock lines are left off rather than greyed,
     * and a category hidden in the Menu app stays off either way, which is how
     * an owner keeps Cleaning out of it.
     *
     * 'menu' by default, including for every shop that already has one: a
     * venue's published menu must not change shape because the server
     * restarted.
     */
    await client.query(`ALTER TABLE qr_order_settings ADD COLUMN IF NOT EXISTS menu_source TEXT NOT NULL DEFAULT 'menu';`);
    await client.query(`
        DO $$
        BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'qr_order_settings_menu_source_check') THEN
                ALTER TABLE qr_order_settings
                    ADD CONSTRAINT qr_order_settings_menu_source_check
                    CHECK (menu_source IN ('menu','stock'));
            END IF;
        END $$;
    `);
    // Shops whose settings row predates the line above hold FALSE, and a
    // column default never reaches a row that already exists. Applied once and
    // recorded, so a shop that later decides against the reward and turns it
    // off does not find it back on after the next boot.
    await client.query(`
        CREATE TABLE IF NOT EXISTS catalog_meta (
            key TEXT PRIMARY KEY,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
    const JOIN_OFFER_ON = 'qr_join_offer_default_on_v1';
    const already = await client.query('SELECT 1 FROM catalog_meta WHERE key = $1', [JOIN_OFFER_ON]);
    if (already.rowCount === 0) {
        const turnedOn = await client.query(
            'UPDATE qr_order_settings SET join_offer_enabled = TRUE WHERE join_offer_enabled = FALSE',
        );
        if (turnedOn.rowCount) console.log(`[qr-ordering] Welcome reward switched on for ${turnedOn.rowCount} shop(s).`);
        await client.query('INSERT INTO catalog_meta (key) VALUES ($1) ON CONFLICT DO NOTHING', [JOIN_OFFER_ON]);
    }

    await client.query(`
        DO $$
        BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'qr_order_settings_join_offer_check') THEN
                ALTER TABLE qr_order_settings ADD CONSTRAINT qr_order_settings_join_offer_check
                    CHECK (join_offer_percent >= 0 AND join_offer_percent <= 50
                           AND join_offer_valid_days >= 1 AND join_offer_valid_days <= 730);
            END IF;
        EXCEPTION WHEN others THEN
            RAISE WARNING 'Skipping qr_order_settings join-offer CHECK: %', SQLERRM;
        END $$;
    `);

    await client.query(`
        DO $$
        BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'qr_order_settings_birthday_check') THEN
                ALTER TABLE qr_order_settings ADD CONSTRAINT qr_order_settings_birthday_check
                    CHECK (birthday_discount_percent >= 0 AND birthday_discount_percent <= 50
                           AND birthday_window_days >= 0 AND birthday_window_days <= 60);
            END IF;
        EXCEPTION WHEN others THEN
            RAISE WARNING 'Skipping qr_order_settings CHECK: %', SQLERRM;
        END $$;
    `);

    // --- The orders ---------------------------------------------------------
    //
    //   pending   — sent from a phone, waiting for the till
    //   accepted  — a till took it; `tab_id` is the bill it went onto
    //   fulfilled — the sale that settled it exists; `sale_id` names it
    //   rejected  — the venue turned it down (out of stock, kitchen closed)
    //   cancelled — the member pulled it back before anyone accepted it
    //
    // There is NO money logic here, deliberately — the same rule open bills
    // follow. `subtotal` is a frozen display figure for the queue card; what
    // the customer pays is computed by POST /sales, server-side, as always.
    await client.query(`
        CREATE TABLE IF NOT EXISTS customer_orders (
            id TEXT PRIMARY KEY,
            store_id TEXT NOT NULL,
            code_id TEXT REFERENCES qr_order_codes(id) ON DELETE SET NULL,
            table_label TEXT NOT NULL,
            customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
            customer_name TEXT,
            customer_phone TEXT,
            status TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','accepted','fulfilled','rejected','cancelled')),
            note TEXT,
            subtotal DECIMAL(12,2) NOT NULL DEFAULT 0,
            offer_label TEXT,
            offer_discount_percent DECIMAL(5,2),
            placed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            accepted_at TIMESTAMPTZ,
            accepted_by TEXT,
            tab_id TEXT,
            sale_id TEXT,
            closed_at TIMESTAMPTZ,
            decided_reason TEXT,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_customer_orders_store_status ON customer_orders(store_id, status, placed_at);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_customer_orders_customer ON customer_orders(store_id, customer_id, placed_at DESC);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_customer_orders_tab ON customer_orders(tab_id) WHERE tab_id IS NOT NULL;`);

    // Lines are SNAPSHOTS of name, price, cost and tax class at the moment the
    // order was sent — the same rule open bills follow, and for the same
    // reason: a seven o'clock menu reprice must not rewrite an order placed at
    // five. Price is read off the product by the server and never taken from
    // the phone, or a customer could name their own.
    await client.query(`
        CREATE TABLE IF NOT EXISTS customer_order_items (
            id TEXT PRIMARY KEY,
            order_id TEXT NOT NULL REFERENCES customer_orders(id) ON DELETE CASCADE,
            store_id TEXT NOT NULL,
            product_id TEXT,
            name TEXT NOT NULL,
            sku TEXT,
            price DECIMAL(10,2) NOT NULL DEFAULT 0,
            cost_price DECIMAL(10,2),
            quantity DECIMAL(10,3) NOT NULL DEFAULT 1,
            unit_of_measure TEXT,
            tax_class TEXT,
            track_stock BOOLEAN NOT NULL DEFAULT TRUE,
            note TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_customer_order_items_order ON customer_order_items(order_id);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_customer_order_items_store ON customer_order_items(store_id);`);

    // The offer a member sees on the menu, and the one the venue texts them
    // about. The standing birthday reward is not a row here — it is the
    // percentage in `qr_order_settings`, because every member earns it on their
    // own date and a venue should configure it once, not re-enter it each year.
    await client.query(`
        CREATE TABLE IF NOT EXISTS store_promotions (
            id TEXT PRIMARY KEY,
            store_id TEXT NOT NULL,
            title TEXT NOT NULL,
            body TEXT,
            discount_percent DECIMAL(5,2),
            active BOOLEAN NOT NULL DEFAULT TRUE,
            starts_at TIMESTAMPTZ,
            ends_at TIMESTAMPTZ,
            notified_at TIMESTAMPTZ,
            notified_count INTEGER NOT NULL DEFAULT 0,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            created_by TEXT,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_store_promotions_store ON store_promotions(store_id, active);`);

    // --- The reward a customer carries away ---------------------------------
    //
    // A promise is not a reward. "10% off your next visit" shown on a phone is
    // forgotten by Friday and cannot be checked at a till, so joining issues a
    // ROW: a short code the customer keeps, with what it is worth, when it
    // dies, and — once used — which sale used it.
    //
    // `code` is what the customer reads out at the counter, so it is short and
    // unambiguous (no O/0, no I/1) rather than a UUID. Unique per shop, not
    // globally: two venues may both issue WELCOME-7KQ2 without either becoming
    // the other's problem.
    //
    // Single-use by construction: `redeemed_at` is set inside the transaction
    // that applies it, under a row lock, so two tills cannot spend one code.
    await client.query(`
        CREATE TABLE IF NOT EXISTS member_rewards (
            id TEXT PRIMARY KEY,
            store_id TEXT NOT NULL,
            customer_id TEXT REFERENCES customers(id) ON DELETE CASCADE,
            code TEXT NOT NULL,
            kind TEXT NOT NULL DEFAULT 'join'
                CHECK (kind IN ('join','promotion','birthday','manual')),
            label TEXT NOT NULL,
            message TEXT,
            discount_percent DECIMAL(5,2) NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'issued'
                CHECK (status IN ('issued','redeemed','expired','void')),
            issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            expires_at TIMESTAMPTZ,
            redeemed_at TIMESTAMPTZ,
            redeemed_sale_id TEXT,
            redeemed_by TEXT,
            source TEXT,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_member_rewards_store_status ON member_rewards(store_id, status, issued_at DESC);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_member_rewards_customer ON member_rewards(store_id, customer_id, issued_at DESC);`);
    await client.query(`
        DO $$
        BEGIN
            CREATE UNIQUE INDEX IF NOT EXISTS uidx_member_rewards_code
                ON member_rewards (store_id, UPPER(TRIM(code)));
        EXCEPTION WHEN others THEN
            RAISE WARNING 'Skipping unique member reward code index (duplicates present): %', SQLERRM;
        END $$;
    `);
    // One welcome reward per member. A customer who scans a second table on the
    // same evening is still the same member, and must not collect the joining
    // gift twice.
    await client.query(`
        DO $$
        BEGIN
            CREATE UNIQUE INDEX IF NOT EXISTS uidx_member_rewards_one_join
                ON member_rewards (store_id, customer_id)
                WHERE kind = 'join' AND customer_id IS NOT NULL;
        EXCEPTION WHEN others THEN
            RAISE WARNING 'Skipping one-join-reward index (duplicates present): %', SQLERRM;
        END $$;
    `);

    // The offer fields on a bill. An order accepted onto Table 4 carries the
    // member's birthday reward with it, so the till can apply the discount the
    // customer was promised instead of being told about it by the customer.
    await client.query(`ALTER TABLE open_tabs ADD COLUMN IF NOT EXISTS offer_label TEXT;`);
    await client.query(`ALTER TABLE open_tabs ADD COLUMN IF NOT EXISTS offer_discount_percent DECIMAL(5,2);`);
};

export default initializeQrOrderingSchema;

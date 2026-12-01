/**
 * Lodge schema: rooms and bookings.
 *
 * Called from `init_db.ts` as part of the one boot-time schema pass, and bound
 * by the same rules as every block in that file:
 *
 *   - every statement is `IF NOT EXISTS` / `ADD … IF NOT EXISTS`, so re-running
 *     a boot is a no-op;
 *   - every constraint and index that could fail on existing data sits inside a
 *     guarded `DO $$ … EXCEPTION … RAISE WARNING` block, so a surprise in one
 *     shop's data cannot stop the app booting for everybody;
 *   - nothing is dropped, renamed or narrowed.
 *
 * It lives in its own module only because `init_db.ts` is already 2,500 lines.
 *
 * Both tables carry `store_id`, which is what makes them picked up automatically
 * by `store-deletion.service.ts` (it discovers store-scoped tables from
 * `information_schema`), so there is nothing to register for erasing a shop.
 */

type SchemaClient = { query: (text: string, params?: any[]) => Promise<any> };

const initializeLodgeSchema = async (client: SchemaClient): Promise<void> => {
    // A sellable room. `product_id` is the room-night item it charges as, and
    // `rate` is this room's nightly price — so two rooms of one type can differ
    // (a corner room with a view) without inventing a second room type.
    await client.query(`
        CREATE TABLE IF NOT EXISTS rooms (
            id TEXT PRIMARY KEY,
            store_id TEXT NOT NULL,
            name TEXT NOT NULL,
            room_type TEXT NOT NULL,
            product_id TEXT NOT NULL REFERENCES products(id),
            rate DECIMAL(10,2) NOT NULL DEFAULT 0,
            capacity INT,
            note TEXT,
            status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','out_of_service','archived')),
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_rooms_store_status ON rooms(store_id, status);`);

    // Two rooms called "101" is a booking handed to the wrong guest. A retired
    // room frees its number again, so only live rooms collide.
    await client.query(`
        DO $$
        BEGIN
            CREATE UNIQUE INDEX IF NOT EXISTS uidx_rooms_live_name
                ON rooms (store_id, LOWER(TRIM(name)))
                WHERE status <> 'archived';
        EXCEPTION WHEN others THEN
            RAISE WARNING 'Skipping unique room name index: %', SQLERRM;
        END $$;
    `);

    // A stay.
    //
    // `check_out` is EXCLUSIVE — a guest leaving on the 5th frees the room for
    // someone arriving on the 5th, which is how a lodge actually turns a room
    // around. Getting that boundary wrong costs a night's trade at every
    // changeover, which is why it is stated here and tested.
    //
    // `room_name`, `product_id` and `rate` are SNAPSHOTS: renaming room 101 or
    // repricing a room type must not rewrite what a guest who stayed last March
    // agreed to pay.
    //
    // No money lives in this table. `sale_id` is the sale that settled the stay,
    // and it is the only link to the ledger.
    await client.query(`
        CREATE TABLE IF NOT EXISTS room_bookings (
            id TEXT PRIMARY KEY,
            store_id TEXT NOT NULL,
            room_id TEXT NOT NULL REFERENCES rooms(id),
            product_id TEXT NOT NULL,
            room_name TEXT NOT NULL,
            guest_name TEXT NOT NULL,
            guest_phone TEXT,
            customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
            check_in DATE NOT NULL,
            check_out DATE NOT NULL,
            rate DECIMAL(10,2) NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'reserved'
                CHECK (status IN ('reserved','checked_in','checked_out','cancelled','no_show')),
            sale_id TEXT,
            note TEXT,
            cancel_reason TEXT,
            created_by TEXT,
            created_by_name TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            checked_in_at TIMESTAMPTZ,
            checked_out_at TIMESTAMPTZ,
            cancelled_at TIMESTAMPTZ,
            CONSTRAINT room_bookings_dates_check CHECK (check_out > check_in)
        );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_room_bookings_store_status ON room_bookings(store_id, status);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_room_bookings_store_checkin ON room_bookings(store_id, check_in);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_room_bookings_room_checkin ON room_bookings(room_id, check_in);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_room_bookings_sale ON room_bookings(sale_id);`);

    // The one invariant a lodge cannot lose: no room is let twice over the same
    // night. `lodge.controller.ts` locks the room row and re-checks the overlap
    // inside the transaction — that is the working guard. This range-exclusion
    // constraint is the net underneath it, for anything that ever writes to this
    // table by another route.
    //
    // Both halves are guarded. On a managed Postgres where the role may not
    // create an extension, the boot warns and carries on rather than refusing
    // to start an app whose other sixty tables are fine.
    await client.query(`
        DO $$
        BEGIN
            CREATE EXTENSION IF NOT EXISTS btree_gist;
        EXCEPTION WHEN others THEN
            RAISE WARNING 'Could not create btree_gist; no-double-booking relies on the row lock alone: %', SQLERRM;
        END $$;
    `);
    await client.query(`
        DO $$
        BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'room_bookings_no_overlap') THEN
                ALTER TABLE room_bookings ADD CONSTRAINT room_bookings_no_overlap
                    EXCLUDE USING gist (
                        room_id WITH =,
                        daterange(check_in, check_out, '[)') WITH &&
                    ) WHERE (status IN ('reserved','checked_in'));
            END IF;
        EXCEPTION WHEN others THEN
            RAISE WARNING 'Skipping room_bookings_no_overlap exclusion constraint: %', SQLERRM;
        END $$;
    `);

    console.log('✅ Lodge (rooms and bookings) tables verified/created');
};

export default initializeLodgeSchema;

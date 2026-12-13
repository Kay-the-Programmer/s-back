/**
 * Throwaway store for looking at the Menu, Rooms and Quotes apps in a browser.
 * Not part of the product. `node ./.seed-ui-demo.mjs --drop` removes it.
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';
const S = 'store-uidemo';
const U = 'user-uidemo';
const EMAIL = 'uidemo@test.local';
const PASSWORD = 'uidemo-password-1';

const db = new pg.Client({ connectionString: DATABASE_URL });
const day = (n) => {
    const d = new Date();
    d.setDate(d.getDate() + n);
    return d.toISOString().slice(0, 10);
};

const drop = async () => {
    const tables = [
        'journal_entry_lines', 'journal_entries', 'sale_items', 'sales', 'payments',
        'sales_document_items', 'sales_documents',
        'customer_order_items', 'customer_orders', 'qr_order_codes', 'qr_order_settings',
        'notifications', 'open_tab_items', 'open_tabs',
        'loyalty_points', 'loyalty_redemptions', 'loyalty_programs',
        'room_bookings', 'rooms',
        'accounts', 'products', 'categories', 'customers', 'audit_logs', 'store_settings',
    ];
    for (const t of tables) {
        await db.query(`DELETE FROM ${t} WHERE store_id = $1`, [S]).catch(() => {});
    }
    await db.query('DELETE FROM users WHERE id = $1', [U]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = $1', [S]).catch(() => {});
    console.log('Removed the uidemo store.');
};

const seed = async () => {
    const hash = bcrypt.hashSync(PASSWORD, 10);
    await db.query(
        `INSERT INTO stores (id, name, status, subscription_status, subscription_plan,
                             subscription_ends_at, business_types)
         VALUES ($1, 'Riverside Lodge & Grill', 'active', 'active', 'plan_enterprise',
                 NOW() + INTERVAL '90 days', ARRAY['food_beverage'])`,
        [S],
    );
    await db.query(
        `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
         VALUES ($1, 'Demo Owner', $2, $3, 'admin', $4, true)`,
        [U, EMAIL, hash, S],
    );
    await db.query(
        `INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold,
                                    enable_store_credit, business_mode, lodge_enabled)
         VALUES ($1, 'Riverside Lodge & Grill', 0,
                 '{"symbol":"K","code":"ZMW","position":"before"}', 5, false, 'hospitality', TRUE)`,
        [S],
    );

    // --- menu: five sections, one off the menu, one hidden ---
    const sections = [
        ['cat-uidemo-starters', 'Starters', 10, true, false],
        ['cat-uidemo-mains', 'Mains', 20, true, false],
        ['cat-uidemo-grill', 'From the Grill', 30, true, false],
        ['cat-uidemo-drinks', 'Drinks', 40, true, false],
        ['cat-uidemo-puddings', 'Puddings', 50, true, true],
        ['cat-uidemo-cleaning', 'Cleaning', 60, false, false],
    ];
    for (const [id, name, order, onMenu, hidden] of sections) {
        await db.query(
            `INSERT INTO categories (id, name, attributes, store_id, sort_order, on_menu, is_hidden)
             VALUES ($1, $2, '[]', $3, $4, $5, $6)`,
            [id, name, S, order, onMenu, hidden],
        );
    }

    //                name, price, section, tracked, stock
    const items = [
        ['Village Chicken Soup', 45, 'cat-uidemo-starters', false, 0],
        ['Kapenta Croquettes', 55, 'cat-uidemo-starters', false, 0],
        ['Beef Samoosas (3)', 40, 'cat-uidemo-starters', false, 0],
        ['Beef Stew & Nshima', 95, 'cat-uidemo-mains', false, 0],
        ['Grilled Bream & Nshima', 120, 'cat-uidemo-mains', false, 0],
        ['Chicken Curry & Rice', 105, 'cat-uidemo-mains', false, 0],
        ['Vegetable Pilau', 75, 'cat-uidemo-mains', false, 0],
        ['T-Bone 400g', 185, 'cat-uidemo-grill', false, 0],
        ['Pork Ribs', 165, 'cat-uidemo-grill', false, 0],
        ['Mixed Grill Platter', 240, 'cat-uidemo-grill', false, 0],
        ['Mosi Lager 375ml', 25, 'cat-uidemo-drinks', true, 48],
        ['Castle Lite 330ml', 28, 'cat-uidemo-drinks', true, 36],
        ['Coca-Cola 500ml', 15, 'cat-uidemo-drinks', true, 60],
        ['Still Water 500ml', 10, 'cat-uidemo-drinks', true, 4],
        ['Fresh Mango Juice', 30, 'cat-uidemo-drinks', false, 0],
        ['Malva Pudding', 50, 'cat-uidemo-puddings', false, 0],
        ['Ice Cream (2 scoops)', 35, 'cat-uidemo-puddings', false, 0],
        ['Jik Bleach 750ml', 22, 'cat-uidemo-cleaning', true, 12],
    ];
    let n = 0;
    for (const [name, price, cat, tracked, stock] of items) {
        n += 1;
        await db.query(
            `INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id,
                                   image_urls, tax_class, category_id, track_stock, unit_of_measure)
             VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, '{}', 'standard', $8, $9, 'unit')`,
            [`prod-uidemo-${n}`, name, `UID-${String(n).padStart(3, '0')}`, price,
                Math.round(price * 0.42 * 100) / 100, stock, S, cat, tracked],
        );
    }

    // --- rooms ---
    const rooms = [
        ['Chalet 1', 'Chalet', 2, 650, 'active'],
        ['Chalet 2', 'Chalet', 2, 650, 'active'],
        ['Chalet 3', 'Chalet', 4, 950, 'active'],
        ['River View 1', 'Double', 2, 480, 'active'],
        ['River View 2', 'Double', 2, 480, 'active'],
        ['River View 3', 'Double', 2, 480, 'out_of_service'],
        ['Garden 1', 'Twin', 2, 420, 'active'],
        ['Garden 2', 'Twin', 2, 420, 'active'],
        ['Garden 3', 'Twin', 2, 420, 'active'],
        ['Family Suite', 'Suite', 6, 1400, 'active'],
    ];
    let r = 0;
    for (const [name, type, sleeps, rate, status] of rooms) {
        r += 1;
        const productId = `prod-uidemo-room-${r}`;
        await db.query(
            `INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id,
                                   image_urls, tax_class, track_stock, unit_of_measure)
             VALUES ($1, $2, $3, $4, 0, 0, 'active', $5, '{}', 'standard', false, 'unit')`,
            [productId, `${name} — room night`, `UID-ROOM-${r}`, rate, S],
        );
        await db.query(
            `INSERT INTO rooms (id, store_id, name, room_type, capacity, rate, status, product_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [`room-uidemo-${r}`, S, name, type, sleeps, rate, status, productId],
        );
    }

    // --- bookings: some in tonight, some arriving ---
    const stays = [
        ['room-uidemo-1', 'Mwansa Banda', '0977111222', day(-1), day(2), 'checked_in'],
        ['room-uidemo-4', 'Grace Tembo', '0966333444', day(0), day(3), 'checked_in'],
        ['room-uidemo-10', 'The Phiri Family', '0955555666', day(-2), day(1), 'checked_in'],
        ['room-uidemo-2', 'Joseph Mulenga', '0977777888', day(0), day(2), 'reserved', true],
        ['room-uidemo-7', 'Natasha Zulu', '0966999000', day(1), day(4), 'reserved', true],
        ['room-uidemo-8', 'Chipo Nkandu (scanned)', '0977222333', day(0), day(1), 'reserved', false],
    ];
    let b = 0;
    for (const [roomId, guest, phone, from, to, status, okd] of stays) {
        b += 1;
        const idx = Number(roomId.split('-').pop()) - 1;
        const rate = rooms[idx][3];
        await db.query(
            `INSERT INTO room_bookings (id, store_id, room_id, product_id, room_name, guest_name, guest_phone,
                                        check_in, check_out, rate, status, source, confirmed_at, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW())`,
            [`book-uidemo-${b}`, S, roomId, `prod-uidemo-room-${idx + 1}`, rooms[idx][0],
                guest, phone, from, to, rate, status,
                okd === false ? 'qr' : 'staff', okd ? new Date() : null],
        );
    }

    // --- customers and a few documents ---
    const customers = [
        ['cust-uidemo-1', 'Zambezi Safaris Ltd', '0211123456'],
        ['cust-uidemo-2', 'Copperbelt Energy', '0212987654'],
        ['cust-uidemo-3', 'Mercy Chanda', '0977456123'],
    ];
    for (const [id, name, phone] of customers) {
        await db.query(
            `INSERT INTO customers (id, name, phone, created_at, store_credit, account_balance, store_id)
             VALUES ($1, $2, $3, NOW(), 0, 0, $4)`,
            [id, name, phone, S],
        );
    }

    const docs = [
        ['quotation', 'QUO-0001', 'cust-uidemo-1', 'Zambezi Safaris Ltd', 'sent', day(-3), day(11), 4800],
        ['quotation', 'QUO-0002', 'cust-uidemo-2', 'Copperbelt Energy', 'sent', day(-20), day(-6), 12600],
        ['quotation', 'QUO-0003', 'cust-uidemo-3', 'Mercy Chanda', 'draft', day(0), day(14), 1850],
        ['quotation', 'QUO-0004', 'cust-uidemo-1', 'Zambezi Safaris Ltd', 'accepted', day(-8), day(6), 7350],
        ['quotation', 'QUO-0005', null, 'Walk-in group', 'declined', day(-30), day(-16), 2400],
        ['invoice', 'INV-0001', 'cust-uidemo-1', 'Zambezi Safaris Ltd', 'sent', day(-5), day(10), 7350],
        ['invoice', 'INV-0002', 'cust-uidemo-2', 'Copperbelt Energy', 'draft', day(-1), day(13), 3200],
        ['invoice', 'INV-0003', 'cust-uidemo-3', 'Mercy Chanda', 'sent', day(-25), day(-11), 980],
        ['receipt', 'RCP-0001', 'cust-uidemo-3', 'Mercy Chanda', 'sent', day(-2), null, 980],
        ['delivery_note', 'DN-0001', 'cust-uidemo-1', 'Zambezi Safaris Ltd', 'sent', day(-4), null, 0],
    ];
    let d = 0;
    for (const [type, number, custId, custName, status, issue, until, total] of docs) {
        d += 1;
        const id = `sdoc-uidemo-${d}`;
        await db.query(
            `INSERT INTO sales_documents
                (id, store_id, doc_type, number, status, customer_id, customer_name,
                 issue_date, valid_until, subtotal, discount, tax, tax_rate, total,
                 notes, terms, created_at, created_by, created_by_name)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, 0, 0, $11, '', '', NOW(), $12, 'Demo Owner')`,
            [id, S, type, number, status, custId, custName, issue, until, total, total, U],
        );
        if (type !== 'receipt') {
            await db.query(
                `INSERT INTO sales_document_items
                    (id, document_id, store_id, product_id, name, sku, quantity, unit_price, line_total, position)
                 VALUES ($1, $2, $3, NULL, $4, NULL, $5, $6, $7, 0)`,
                [`sdi-uidemo-${d}`, id, S, 'Conference catering, per head',
                    12, Math.round((total / 12) * 100) / 100, total],
            );
        }
    }

    console.log(`Seeded ${S}. Sign in as ${EMAIL} / ${PASSWORD}`);
};

const main = async () => {
    await db.connect();
    await drop();
    if (!process.argv.includes('--drop')) await seed();
    await db.end();
};

main().catch(e => { console.error(e); process.exitCode = 1; });

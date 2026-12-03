/**
 * A throwaway bar with a table code and a waiting order, so the till's alarm
 * can be looked at in a browser. `--drop` takes it all away again.
 * `--order` just sends one more order into the existing store.
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';
const STORE = 'store-tilldemo';
const OWNER = 'owner-tilldemo';
const EMAIL = 'tilldemo@test.local';
const PASSWORD = 'till-demo-pass-1';
const PRODUCT = 'prod-tilldemo-mosi';
const CODE = 'qrc-tilldemo';
const TOKEN = 'TillDemo1234';

const db = new pg.Client({ connectionString: DATABASE_URL });
await db.connect();

const req = async (method, path, body, headers = {}) => {
    const r = await fetch(API + path, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
};

const sendOrder = async (who, phone, qty) => {
    const joined = await req('POST', `/order/${TOKEN}/join`, { name: who, phone });
    const MH = { 'X-Member-Token': joined.data.memberToken };
    const order = await req('POST', `/order/${TOKEN}/orders`, {
        items: [{ productId: PRODUCT, quantity: qty }],
    }, MH);
    console.log('order:', order.status, order.data?.order?.id || JSON.stringify(order.data).slice(0, 120));
};

if (process.argv.includes('--order')) {
    await sendOrder('Mulenga Phiri', '0955' + Math.floor(100000 + Math.random() * 899999), 2);
    await db.end();
    process.exit(0);
}

for (const t of [
    'notifications', 'member_rewards', 'customer_order_items', 'customer_orders', 'qr_order_codes',
    'qr_order_settings', 'store_promotions', 'open_tab_items', 'open_tabs', 'room_bookings', 'rooms',
    'loyalty_points', 'loyalty_programs', 'sale_items', 'sales', 'payments',
    'products', 'categories', 'customers', 'audit_logs', 'accounts', 'store_settings',
]) {
    await db.query(`DELETE FROM ${t} WHERE store_id = $1`, [STORE]).catch(() => {});
}
await db.query('UPDATE users SET current_store_id = NULL WHERE id = $1', [OWNER]).catch(() => {});
await db.query('DELETE FROM users WHERE id = $1', [OWNER]).catch(() => {});
await db.query('DELETE FROM stores WHERE id = $1', [STORE]).catch(() => {});

if (process.argv.includes('--drop')) {
    console.log('gone');
    await db.end();
    process.exit(0);
}

await db.query(
    `INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at, owner_id, business_types)
     VALUES ($1, 'The Corner Bar', 'active', 'active', 'plan_enterprise', $2, $3, ARRAY['restaurant'])`,
    [STORE, new Date(Date.now() + 90 * 86400000), OWNER],
);
await db.query(
    `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
     VALUES ($1, 'Demo Owner', $2, $3, 'admin', $4, TRUE)`,
    [OWNER, EMAIL, bcrypt.hashSync(PASSWORD, 10), STORE],
);
await db.query(
    `INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit, business_mode)
     VALUES ($1, 'The Corner Bar', 0, '{"symbol":"K","code":"ZMW","position":"before"}', 5, FALSE, 'hospitality')`,
    [STORE],
);
await db.query(
    `INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id, image_urls, tax_class, track_stock)
     VALUES ($1, 'Mosi Lager 375ml', 'TILLDEMO-1', 25.00, 15.00, 60, 'active', $2, '{}', 'standard', true)`,
    [PRODUCT, STORE],
);
await db.query(
    `INSERT INTO qr_order_codes (id, store_id, label, token, kind, active)
     VALUES ($1, $2, 'Table 4', $3, 'table', TRUE)`,
    [CODE, STORE, TOKEN],
);
await db.query(
    `INSERT INTO qr_order_settings (store_id, enabled, show_points, birthday_discount_percent, birthday_window_days)
     VALUES ($1, TRUE, TRUE, 10, 7)`,
    [STORE],
);

await sendOrder('Chanda Mwale', '0977123456', 3);
console.log(JSON.stringify({ email: EMAIL, password: PASSWORD, scan: `/order/${TOKEN}` }));
await db.end();

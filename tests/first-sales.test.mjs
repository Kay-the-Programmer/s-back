/**
 * A new shop's first sales, rung up on several tills at the same moment.
 *
 * The ledger accounts are created by the first sale. Done row by row, tills
 * doing it together deadlocked and Postgres threw one of the sales away.
 *
 *   npm run test:first-sales
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';
import { accountingService } from '../dist/services/accounting.service.js';
import appDb from '../dist/db_client.js';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const db = new pg.Client({ connectionString: process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot' });
const RUN = `first-${Date.now()}`, ROUNDS = 6, TILLS = 6;
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ` | ${detail}` : ''}`); };
const shops = Array.from({ length: ROUNDS }, (_, i) => `${RUN}-${i}`);

const sell = async (token, shop, i) => {
    const r = await fetch(`${API}/sales`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
            transactionId: `${shop}-sale-${i}`, timestamp: new Date().toISOString(),
            cart: [{ productId: `${shop}-p${i}`, name: 'Bread', price: 20, quantity: 1, costPrice: 15 }],
            subtotal: 20, tax: 0, discount: 0, total: 20, paymentStatus: 'paid', amountPaid: 20,
            payments: [{ id: `${shop}-pay-${i}`, amount: 20, method: 'CASH', date: new Date().toISOString() }],
        }),
    });
    return r.status;
};

const run = async () => {
    await db.connect();
    const hash = await bcrypt.hash('first-pass-1', 10);
    const statuses = [];
    for (const shop of shops) {
        await db.query(`INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at)
                        VALUES ($1, $1, 'active', 'active', 'plan_enterprise', NOW() + INTERVAL '30 days')`, [shop]);
        await db.query(`INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
                        VALUES ($1, 'Owner', $2, $3, 'admin', $1, TRUE)`, [shop, `${shop}@test.local`, hash]);
        await db.query('UPDATE stores SET owner_id = $1 WHERE id = $1', [shop]);
        // One product per till: the same one would make them queue for its stock.
        await db.query(`INSERT INTO products (id, store_id, name, sku, price, cost_price, stock, status)
                        SELECT $1::text || '-p' || g, $1, 'Bread', $1::text || g, 20, 15, 100, 'active' FROM generate_series(0, $2::int - 1) g`, [shop, TILLS]);
        const login = await fetch(`${API}/auth/login`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: `${shop}@test.local`, password: 'first-pass-1' }),
        }).then(r => r.json());
        statuses.push(...await Promise.all(Array.from({ length: TILLS }, (_, i) => sell(login.token, shop, i))));
    }
    check('every first sale is taken', statuses.every(s => s === 201), statuses.filter(s => s !== 201).join(',') || `${statuses.length} sales`);

    const books = await db.query(
        `SELECT s.id,
                (SELECT COUNT(*)::int FROM accounts a WHERE a.store_id = s.id) AS accounts,
                (SELECT COUNT(DISTINCT number)::int FROM accounts a WHERE a.store_id = s.id) AS numbers,
                (SELECT balance FROM accounts a WHERE a.store_id = s.id AND a.sub_type = 'cash') AS cash
           FROM stores s WHERE s.id = ANY($1)`, [shops]);
    check('each shop has one full set of accounts', books.rows.every(r => r.accounts === r.numbers && r.accounts >= 25), books.rows.map(r => r.accounts).join(','));
    check('and its cash is what was sold', books.rows.every(r => Number(r.cash) === 20 * TILLS), books.rows.map(r => Number(r.cash)).join(','));
};

/** The collision itself, many times over: transactions released together on a shop with no accounts. */
const collide = async () => {
    const pool = (appDb.default ?? appDb)._pool;
    const bare = Array.from({ length: 60 }, (_, i) => `${RUN}-bare-${i}`);
    shops.push(...bare);
    await db.query(`INSERT INTO stores (id, name) SELECT x, x FROM unnest($1::text[]) x`, [bare]);
    const clients = await Promise.all(Array.from({ length: 8 }, () => pool.connect()));
    const errors = [];
    for (const shop of bare) {
        await Promise.all(clients.map(c => c.query('BEGIN')));
        await Promise.all(clients.map(c => accountingService.ensureCoreAccounts(shop, c)
            .then(() => c.query('COMMIT'), e => { errors.push(e.code); return c.query('ROLLBACK'); })));
    }
    clients.forEach(c => c.release());
    check('tills setting up the same books never collide', errors.length === 0, `${errors.length} of ${bare.length * 8} failed ${[...new Set(errors)]}`);
};

const cleanup = async () => {
    await db.query('UPDATE users SET current_store_id = NULL WHERE id = ANY($1)', [shops]);
    for (const table of ['journal_entry_lines', 'journal_entries', 'payments', 'sale_items', 'sales', 'products', 'accounts', 'store_settings']) {
        await db.query(`DELETE FROM ${table} WHERE store_id = ANY($1)`, [shops]);
    }
    await db.query('DELETE FROM audit_logs WHERE user_id = ANY($1)', [shops]);
    await db.query('DELETE FROM stores WHERE id = ANY($1)', [shops]);
    await db.query('DELETE FROM users WHERE id = ANY($1)', [shops]);
};

let crashed = false;
await run().then(collide).catch(e => { crashed = true; console.error(e); });
await cleanup().catch(e => console.error('cleanup:', e.message));
await db.end();
await (appDb.default ?? appDb)._pool.end();
console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(crashed || results.includes(false) ? 1 : 0);

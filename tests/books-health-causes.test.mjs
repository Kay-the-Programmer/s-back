/**
 * GET /accounting/health — every flag says WHY, with a link to the record.
 *
 * A books-health flag ("Stock value: off by K4,000") used to stop at the
 * difference. Each failing check now lists the records behind it, and each
 * record carries a link that opens it. This pins one cause of every kind:
 *
 *   stock         an item with stock that never reached the books; negative
 *                 stock; stock with no cost price. Untracked items (dishes,
 *                 room nights) are neither flagged nor counted as stock value.
 *   receivables   a customer whose balance moved with no invoice behind it,
 *                 and an entry posted to the account with no customer.
 *   payables      a supplier bill that never reached the books.
 *   unbalanced    the entry itself, and the journal finds it by its id.
 *
 * Usage:
 *   API_URL=http://localhost:5000/api \
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   node tests/books-health-causes.test.mjs
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';

const RUN = `bh-${Date.now()}`;
const STORE = `store-${RUN}`;
const OWNER = `owner-${RUN}`;
const P_UNPOSTED = `p-unposted-${RUN}`;
const P_NEG = `p-neg-${RUN}`;
const P_NOCOST = `p-nocost-${RUN}`;
const P_DISH = `p-dish-${RUN}`;
const C_DRIFT = `c-drift-${RUN}`;
const BILL = `bill-${RUN}`;
const JE_LOOSE = `je-loose-${RUN}`;
const JE_BAD = `je-bad-${RUN}`;
const PASSWORD = 'health-password-1';

const results = [];
const check = (name, ok, detail = '') => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}`);
};
const req = async (method, path, headers = {}) => {
    const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...headers } });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
};

const db = new pg.Client({ connectionString: DATABASE_URL });
const cleanup = async () => {
    for (const t of ['journal_entry_lines', 'journal_entries', 'supplier_invoices', 'customers', 'products', 'accounts', 'store_settings']) {
        await db.query(`DELETE FROM ${t} WHERE store_id = $1`, [STORE]).catch(() => {});
    }
    await db.query('UPDATE users SET current_store_id = NULL WHERE id = $1', [OWNER]).catch(() => {});
    await db.query('DELETE FROM users WHERE id = $1', [OWNER]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = $1', [STORE]).catch(() => {});
};

const run = async () => {
    await db.connect();
    await cleanup();
    const endsAt = new Date(Date.now() + 30 * 86400000).toISOString();
    await db.query(
        `INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at, owner_id)
         VALUES ($1, $2, 'active', 'active', 'plan_enterprise', $3, $4)`,
        [STORE, `Health Shop ${RUN}`, endsAt, OWNER],
    );
    await db.query(
        `INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, business_mode, day_start_hour, enable_store_credit)
         VALUES ($1, 'Health Shop', 0, '{"symbol":"K","code":"ZMW","position":"before"}', 5, 'hospitality', 0, FALSE)`,
        [STORE],
    );
    await db.query(
        `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
         VALUES ($1, $1, $2, $3, 'admin', $4, TRUE)`,
        [OWNER, `${OWNER}@test.local`, await bcrypt.hash(PASSWORD, 10), STORE],
    );
    await db.query(
        `INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id, track_stock)
         VALUES ($1, 'Typed-in Stock', $6, 50, 20, 10, 'active', $5, TRUE),
                ($2, 'Oversold Item',  $7, 50, 30, -2, 'active', $5, TRUE),
                ($3, 'No Cost Item',   $8, 50, 0,  4,  'active', $5, TRUE),
                ($4, 'Grilled Fish',   $9, 90, 35, 7,  'active', $5, FALSE)`,
        [P_UNPOSTED, P_NEG, P_NOCOST, P_DISH, STORE, `A-${RUN}`, `B-${RUN}`, `C-${RUN}`, `D-${RUN}`],
    );
    // A customer who owes 100 with no invoice behind it.
    await db.query(
        `INSERT INTO customers (id, name, account_balance, store_credit, store_id) VALUES ($1, 'Drifted Debtor', 100, 0, $2)`,
        [C_DRIFT, STORE],
    );
    // A supplier bill of 500, never posted.
    await db.query(
        `INSERT INTO supplier_invoices (id, invoice_number, supplier_name, invoice_date, due_date, amount, amount_paid, status, store_id)
         VALUES ($1, 'INV-77', 'Zam Supply', NOW(), NOW() + INTERVAL '30 days', 500, 0, 'unpaid', $2)`,
        [BILL, STORE],
    );

    const login = await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `${OWNER}@test.local`, password: PASSWORD }) });
    const H = { Authorization: `Bearer ${(await login.json()).token}` };

    // First call creates the shop's core accounts; then post two bad entries.
    await req('GET', '/accounting/health', H);
    const acct = async (sub) => (await db.query('SELECT id, name FROM accounts WHERE store_id = $1 AND sub_type = $2 LIMIT 1', [STORE, sub])).rows[0];
    const ar = await acct('accounts_receivable');
    const cash = await acct('cash') || (await db.query(`SELECT id, name FROM accounts WHERE store_id = $1 AND sub_type <> 'accounts_receivable' LIMIT 1`, [STORE])).rows[0];
    await db.query(`INSERT INTO journal_entries (id, date, description, source_type, source_id, store_id) VALUES ($1, NOW(), 'Hand-posted debtor', 'manual', NULL, $2), ($3, NOW(), 'Lopsided entry', 'manual', NULL, $2)`, [JE_LOOSE, STORE, JE_BAD]);
    await db.query(
        `INSERT INTO journal_entry_lines (journal_entry_id, account_id, type, amount, account_name, store_id) VALUES
           ($1, $2, 'debit', 40, $3, $6), ($1, $4, 'credit', 40, $5, $6), ($7, $4, 'debit', 15, $5, $6)`,
        [JE_LOOSE, ar.id, ar.name, cash.id, cash.name, STORE, JE_BAD],
    );

    const h = (await req('GET', '/accounting/health', H)).data;
    const byKey = Object.fromEntries((h.checks || []).map(c => [c.key, c]));
    const titles = (k) => (byKey[k]?.causes || []).map(c => c.title);
    const cause = (k, title) => (byKey[k]?.causes || []).find(c => c.title === title);

    // ---- stock
    const inv = byKey.inventory;
    check('stock: untracked dish is not stock value', inv && Math.abs(inv.records - (10 * 20 - 2 * 30)) < 0.01, `records=${inv?.records}`);
    check('stock: typed-in stock is a cause, linked to the product',
        cause('inventory', 'Typed-in Stock')?.href === `/inv/items?product=${P_UNPOSTED}`, JSON.stringify(cause('inventory', 'Typed-in Stock')));
    check('stock: says it never reached the books, in the shop currency', /ever reached the books/.test(cause('inventory', 'Typed-in Stock')?.detail || '') && /K200\.00/.test(cause('inventory', 'Typed-in Stock')?.detail || ''));
    check('stock: negative stock is a cause', /Stock is -2/.test(cause('inventory', 'Oversold Item')?.detail || ''));
    check('stock: no cost price is a cause', /no cost price/.test(cause('inventory', 'No Cost Item')?.detail || ''));
    check('stock: the untracked dish is not flagged', !titles('inventory').includes('Grilled Fish'), titles('inventory').join(','));

    // ---- receivables
    const debtor = cause('receivables', 'Drifted Debtor');
    check('receivables: the drifted customer is a cause, linked to them', debtor?.href === `/crm/customers?customer=${C_DRIFT}`, JSON.stringify(debtor));
    check('receivables: shows customer vs books', /K100\.00 on the customer, K0\.00 in the books/.test(debtor?.detail || ''), debtor?.detail);
    const loose = cause('receivables', 'Hand-posted debtor');
    check('receivables: an entry with no customer is a cause, linked to the entry', loose?.href?.startsWith(`/books#journal:entry=${JE_LOOSE}@`), loose?.href);

    // ---- payables
    const bill = cause('payables', 'Bill INV-77 from Zam Supply');
    check('payables: the unposted bill is a cause, linked to the bill', bill?.href === `/books#ap_management:bill=${BILL}`, JSON.stringify(byKey.payables?.causes));
    check('payables: says it was never posted', /never posted/.test(bill?.detail || ''));

    // ---- unbalanced
    const bad = (h.unbalancedCauses || []).find(c => c.title === 'Lopsided entry');
    check('unbalanced: the entry is listed with its link', !!bad && bad.href.startsWith(`/books#journal:entry=${JE_BAD}@`), JSON.stringify(h.unbalancedCauses));

    // ---- the link lands: the journal finds an entry by its id
    const day = bad?.href.split('@')[1];
    const j = (await req('GET', `/accounting/journal?from=${day}&to=${day}&q=${JE_BAD}`, H)).data;
    check('journal: an entry id finds exactly that entry', j?.items?.length === 1 && j.items[0].id === JE_BAD, `got ${j?.items?.length}`);

    // ---- a passing check carries no causes
    check('a passing check lists no causes', (byKey.store_credit?.ok && (byKey.store_credit.causes || []).length === 0));

    // ---- the metric names what is off
    const m = (await req('GET', '/metrics?keys=books_warnings&attention=1', H)).data;
    const bw = m?.metrics?.books_warnings;
    check('Books tile names the check and amount', /Stock value off by K/.test(bw?.note || ''), bw?.note);
    check('Books tile opens the health card', bw?.href === '/books#overview:health', bw?.href);
    check('attention item says see why', /see why/.test((m?.attention || []).find(a => a.key === 'books_warnings')?.message || ''));
};

run()
    .catch(e => { console.error(e); results.push({ name: 'crash', ok: false }); })
    .finally(async () => {
        await cleanup().catch(() => {});
        await db.end().catch(() => {});
        const passed = results.filter(r => r.ok).length;
        console.log(`\n${passed}/${results.length} passed`);
        process.exit(passed === results.length ? 0 : 1);
    });

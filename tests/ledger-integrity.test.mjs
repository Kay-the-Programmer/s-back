/**
 * Ledger integrity (audit of 2026-12-17, gaps 1–22), end to end through the API.
 *
 * Every check here was first a probe that showed the books going wrong
 * (tests/ledger-audit-probes). Each is labelled with the audit's gap number so
 * a failure points straight at the finding it reopens.
 *
 *   P0 (1–9):  the books stop balancing, or money moves without a posting.
 *   P1 (10–22): the books balance but a figure is wrong.
 *
 * Self-contained: seeds a throwaway store (an owner and a cashier), removes it
 * after. Gaps 6 and 8b call compiled services directly, so build first:
 *   npm run test:ledger      (builds, then runs this file)
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';
// The compiled services read DATABASE_URL at import; point them at the same DB.
process.env.DATABASE_URL = DATABASE_URL;
const DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');

const RUN = `ledger-${Date.now()}`;
const S = `store-${RUN}`;
const S2 = `store2-${RUN}`;
const OWNER = `user-${RUN}`;
const CASHIER = `cashier-${RUN}`;
const PW = 'ledger-pass-1';
const P = (x) => `${x}-${RUN}`;
const CUST = `c-${RUN}`;

const results = [];
const check = (gap, name, ok, detail = '') => {
    results.push({ gap, name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'} | G${gap} ${name}${detail ? ' | ' + detail : ''}`);
};
const near = (a, b, tol = 0.006) => Math.abs(Number(a) - Number(b)) < tol;
const f2 = (n) => Number(n).toFixed(2);
const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();

const db = new pg.Client({ connectionString: DATABASE_URL });

let H = {};
let HC = {};
const call = async (headers, m, p, b) => {
    const r = await fetch(API + p, { method: m, headers: { 'Content-Type': 'application/json', ...headers }, body: b === undefined ? undefined : JSON.stringify(b) });
    const t = await r.text();
    let d; try { d = JSON.parse(t); } catch { d = t; }
    return { s: r.status, d };
};
const req = (m, p, b) => call(H, m, p, b);
const reqC = (m, p, b) => call(HC, m, p, b);

/** Net debit balance of the account with this sub_type (or number). */
const gl = async (sub) => Number((await db.query(
    `SELECT COALESCE(SUM(CASE WHEN l.type='debit' THEN l.amount ELSE -l.amount END),0) n
       FROM journal_entry_lines l JOIN accounts a ON a.id=l.account_id
      WHERE l.store_id=$1 AND (a.sub_type=$2 OR a.number=$2)`, [S, sub])).rows[0].n);
const unbalanced = async () => Number((await db.query(
    `SELECT COUNT(*) c FROM (SELECT journal_entry_id FROM journal_entry_lines WHERE store_id=$1
      GROUP BY 1 HAVING ABS(SUM(CASE WHEN type='debit' THEN amount ELSE -amount END)) > 0.005) x`, [S])).rows[0].c);
const stock = async (id) => Number((await db.query('SELECT stock FROM products WHERE id=$1', [id])).rows[0].stock);
const cust = async (id = CUST) => (await db.query('SELECT store_credit, account_balance FROM customers WHERE id=$1', [id])).rows[0];
const lockBooks = (until) => db.query('UPDATE store_settings SET books_locked_until=$1 WHERE store_id=$2', [until, S]);
const unlockBooks = () => db.query('UPDATE store_settings SET books_locked_until=NULL WHERE store_id=$1', [S]);
const sell = (body, h = H) => call(h, 'POST', '/sales', body);
const cashSale = (productId, qty, price, total) => sell({ cart: [{ productId, quantity: qty, price }], paymentStatus: 'paid', payments: [{ amount: total, method: 'Cash' }] });
const ret = (saleId, productId, qty, extra = {}) => req('POST', '/returns', { originalSaleId: saleId, returnedItems: [{ productId, quantity: qty, addToStock: true, reason: 'test', productName: 'x' }], refundMethod: 'cash', ...extra });

const cleanup = async () => {
    const { rows } = await db.query(`SELECT table_name FROM information_schema.columns WHERE column_name='store_id' AND table_schema='public'`);
    for (let i = 0; i < 4; i++) for (const { table_name } of rows) {
        if (table_name === 'stores') continue;
        await db.query(`DELETE FROM "${table_name}" WHERE store_id = ANY($1)`, [[S, S2]]).catch(() => {});
    }
    await db.query('DELETE FROM users WHERE id = ANY($1)', [[OWNER, CASHIER]]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = ANY($1)', [[S, S2]]).catch(() => {});
};

const seed = async () => {
    const hash = bcrypt.hashSync(PW, 10);
    for (const id of [S, S2]) {
        await db.query(`INSERT INTO stores (id,name,status,subscription_status) VALUES ($1,$2,'active','active')`, [id, `Ledger ${id}`]);
        await db.query(`INSERT INTO store_settings (store_id,name,tax_rate,currency,low_stock_threshold,enable_store_credit,is_online_store_enabled,enabled_modules)
            VALUES ($1,'Ledger',16,'{"symbol":"K","code":"ZMW","position":"before"}',5,true,false,ARRAY['books','till','expenses','crm','procurement','reports'])`, [id]);
    }
    await db.query(`INSERT INTO users (id,name,email,password_hash,role,current_store_id,is_verified) VALUES ($1,'Owner',$2,$3,'admin',$4,true)`, [OWNER, `${RUN}@test.local`, hash, S]);
    await db.query(`INSERT INTO users (id,name,email,password_hash,role,current_store_id,is_verified) VALUES ($1,'Cashier',$2,$3,'staff',$4,true)`, [CASHIER, `${RUN}-c@test.local`, hash, S]);
    for (const [id, price, cost] of [['pa', 10, 4], ['pb', 7, 3], ['pc', 3.33, 3], ['pd', 10, 4], ['pe', 10, 4], ['pf', 10, 4], ['pg', 10, 4]])
        await db.query(`INSERT INTO products (id,name,sku,price,cost_price,stock,status,store_id,image_urls) VALUES ($1,$1,$1,$2,$3,100,'active',$4,'{}')`, [P(id), price, cost, S]);
    await db.query(`INSERT INTO customers (id,name,phone,created_at,store_credit,account_balance,store_id) VALUES ($1,'Credit Cust','0977000001',NOW(),0,0,$2)`, [CUST, S]);
    const login = async (email) => (await (await fetch(API + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: PW }) })).json()).token;
    H = { Authorization: `Bearer ${await login(`${RUN}@test.local`)}` };
    HC = { Authorization: `Bearer ${await login(`${RUN}-c@test.local`)}` };
    await req('GET', '/accounting/accounts'); // core accounts
    // The seeded shelf stock is opening stock: put its value in the books, so
    // the health check's inventory comparison starts level.
    const inv = await db.query(`SELECT id FROM accounts WHERE store_id=$1 AND sub_type='inventory'`, [S]);
    const eq0 = await db.query(`SELECT id FROM accounts WHERE store_id=$1 AND sub_type='owner_equity'`, [S]);
    const shelf = Number((await db.query('SELECT SUM(stock*cost_price) v FROM products WHERE store_id=$1', [S])).rows[0].v);
    await db.query(`INSERT INTO journal_entries (id,date,description,source_type,store_id) VALUES ($1,NOW(),'seed stock','manual',$2)`, [`je-stock-${RUN}`, S]);
    await db.query(`INSERT INTO journal_entry_lines (journal_entry_id,account_id,type,amount,account_name,store_id) VALUES ($1,$2,'debit',$4,'Inventory',$5),($1,$3,'credit',$4,'Equity',$5)`, [`je-stock-${RUN}`, inv.rows[0].id, eq0.rows[0].id, shelf, S]);
    // Give the customer opening store credit through the API, so it is posted.
    await db.query('UPDATE customers SET store_credit=50 WHERE id=$1', [CUST]);
    const eq = await db.query(`SELECT id FROM accounts WHERE store_id=$1 AND sub_type='owner_equity'`, [S]);
    const sc = await db.query(`SELECT id FROM accounts WHERE store_id=$1 AND sub_type='store_credit_payable'`, [S]);
    await db.query(`INSERT INTO journal_entries (id,date,description,source_type,store_id) VALUES ($1,NOW(),'seed credit','manual',$2)`, [`je-seed-${RUN}`, S]);
    await db.query(`INSERT INTO journal_entry_lines (journal_entry_id,account_id,type,amount,account_name,store_id) VALUES ($1,$2,'debit',50,'Equity',$4),($1,$3,'credit',50,'SCP',$4)`, [`je-seed-${RUN}`, eq.rows[0].id, sc.rows[0].id, S]);
};

const step = async (label, fn) => {
    try { await fn(); } catch (e) { check(0, `${label} threw`, false, e?.stack || String(e)); }
    finally { await unlockBooks().catch(() => {}); }
};

await db.connect();
try {
    await seed();

    // ───────────── P0 ─────────────

    await step('G1', async () => {
        const ar0 = await gl('accounts_receivable'), sc0 = await gl('store_credit_payable'), c0 = await cust();
        const r = await sell({ cart: [{ productId: P('pa'), quantity: 2, price: 10 }], customerId: CUST, storeCreditUsed: 5, paymentStatus: 'unpaid', dueDate: new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10), amountPaid: 0, payments: [] });
        check(1, 'unpaid sale using store credit is recorded', r.s === 201, `${r.s} ${r.d?.message || ''}`);
        const c1 = await cust();
        check(1, 'AR GL rises by the amount owed (18.20)', near(await gl('accounts_receivable') - ar0, 18.2), f2(await gl('accounts_receivable') - ar0));
        check(1, 'AR GL equals the customer balance change', near((await gl('accounts_receivable')) - ar0, Number(c1.account_balance) - Number(c0.account_balance)));
        check(1, 'store credit liability falls by 5 (GL and customer)', near(await gl('store_credit_payable') - sc0, 5) && near(Number(c0.store_credit) - Number(c1.store_credit), 5));
        if (r.s === 201) {
            const x = await req('PUT', `/sales/${r.d.transactionId}/fulfillment`, { status: 'cancelled' });
            const c2 = await cust();
            check(1, 'cancelling it gives the 5 of store credit back to the customer', x.s === 200 && near(c2.store_credit, c0.store_credit), `${x.s} credit ${c2.store_credit}`);
            check(1, 'and clears the AR it raised', near(await gl('accounts_receivable'), ar0) && near(c2.account_balance, c0.account_balance));
        }
    });

    await step('G2', async () => {
        const r = await cashSale(P('pa'), 2, 10, 23.2);
        const cash0 = await gl('cash');
        const rr = await Promise.all([1, 2, 3].map(() => ret(r.d.transactionId, P('pa'), 2)));
        const ok = rr.filter(x => x.s === 201).length;
        check(2, 'three parallel full returns: exactly one succeeds', ok === 1, rr.map(x => x.s).join(','));
        check(2, 'cash refunded is the sale value, once (23.20)', near(cash0 - await gl('cash'), 23.2), f2(cash0 - await gl('cash')));
    });

    await step('G3', async () => {
        // a. full return, then cancel: refused, nothing reversed twice
        let r = await cashSale(P('pd'), 2, 10, 23.2);
        const id = r.d.transactionId;
        const st0 = await stock(P('pd')), cash0 = await gl('cash'), inv0 = await gl('inventory');
        await ret(id, P('pd'), 2);
        const x = await req('PUT', `/sales/${id}/fulfillment`, { status: 'cancelled' });
        check(3, 'cancel after a full return is refused', x.s === 409 || x.s === 400, String(x.s));
        check(3, 'stock / cash / inventory reversed once', (await stock(P('pd'))) - st0 === 2 && near(await gl('cash') - cash0, -23.2) && near(await gl('inventory') - inv0, 8),
            `${(await stock(P('pd'))) - st0} / ${f2(await gl('cash') - cash0)} / ${f2(await gl('inventory') - inv0)}`);

        // b. partial return then cancel: cancel reverses only what is left
        r = await cashSale(P('pd'), 2, 10, 23.2);
        const id2 = r.d.transactionId;
        const st1 = await stock(P('pd')), cash1 = await gl('cash'), inv1 = await gl('inventory'), rev1 = await gl('sales_revenue');
        await ret(id2, P('pd'), 1);
        const y = await req('PUT', `/sales/${id2}/fulfillment`, { status: 'cancelled' });
        check(3, 'cancel after a partial return succeeds', y.s === 200, String(y.s));
        check(3, 'together they reverse the sale exactly once', (await stock(P('pd'))) - st1 === 2 && near(await gl('cash') - cash1, -23.2) && near(await gl('inventory') - inv1, 8) && near(await gl('sales_revenue') - rev1, 20),
            `${(await stock(P('pd'))) - st1} / ${f2(await gl('cash') - cash1)} / ${f2(await gl('inventory') - inv1)} / rev ${f2(await gl('sales_revenue') - rev1)}`);

        // c. cancel then return: the return is refused
        r = await cashSale(P('pd'), 2, 10, 23.2);
        const id3 = r.d.transactionId;
        const st2 = await stock(P('pd')), cash2 = await gl('cash');
        await req('PUT', `/sales/${id3}/fulfillment`, { status: 'cancelled' });
        const z = await ret(id3, P('pd'), 2);
        check(3, 'a return on a cancelled sale is refused', z.s === 400 || z.s === 409, String(z.s));
        check(3, 'cash / stock reversed once', near(await gl('cash') - cash2, -23.2) && (await stock(P('pd'))) - st2 === 2);
    });

    await step('G4', async () => {
        const r = await cashSale(P('pa'), 1, 10, 11.6);
        await lockBooks(new Date(Date.now() - 86400000).toISOString().slice(0, 10));
        const old = await sell({ cart: [{ productId: P('pa'), quantity: 1, price: 10 }], timestamp: daysAgo(3), paymentStatus: 'paid', payments: [{ amount: 11.6, method: 'Cash' }] });
        check(4, 'a sale in a closed period answers 423 BOOKS_LOCKED, not 409', old.s === 423 && old.d?.code === 'BOOKS_LOCKED', `${old.s} ${old.d?.code}`);
        await unlockBooks();
        const dup = await sell({ transactionId: r.d.transactionId, cart: [{ productId: P('pa'), quantity: 1, price: 10 }], paymentStatus: 'paid', payments: [{ amount: 11.6, method: 'Cash' }] });
        check(4, 'a duplicate sale still answers 409', dup.s === 409 && dup.d?.code !== 'BOOKS_LOCKED', String(dup.s));
        const r2 = await cashSale(P('pa'), 1, 10, 11.6);
        await db.query('UPDATE sales SET "timestamp"=$1 WHERE transaction_id=$2', [daysAgo(3), r2.d.transactionId]);
        await lockBooks(today());
        const rr = await ret(r2.d.transactionId, P('pa'), 1);
        // A return is dated now, so a lock up to today refuses it.
        check(4, 'a return refused by a closed period answers 423 BOOKS_LOCKED', rr.s === 423 && rr.d?.code === 'BOOKS_LOCKED', `${rr.s} ${rr.d?.code}`);
    });

    await step('G5', async () => {
        const t = await req('POST', '/cash-sessions', { openingFloat: 100 });
        const tid = t.d?.id;
        const c0 = await gl('cash'), ox0 = await gl('6090'), eq0 = await gl('owner_equity');
        const po = await req('POST', `/cash-sessions/${tid}/movements`, { type: 'pay_out', amount: 40, reason: 'fuel' });
        check(5, 'pay-out 40 posts Cash -40', po.s === 201 && near(await gl('cash') - c0, -40), `${po.s} ${f2(await gl('cash') - c0)}`);
        check(5, 'against Other Expenses by default', near(await gl('6090') - ox0, 40));
        const pi = await req('POST', `/cash-sessions/${tid}/movements`, { type: 'pay_in', amount: 15, reason: 'change from owner' });
        check(5, 'pay-in 15 posts Cash +15 against Owner\'s Equity by default', pi.s === 201 && near(await gl('cash') - c0, -25) && near(await gl('owner_equity') - eq0, -15));
        const accs = (await req('GET', '/accounting/accounts')).d;
        const bank = accs.find(a => a.subType === 'bank');
        const pi2 = await req('POST', `/cash-sessions/${tid}/movements`, { type: 'pay_in', amount: 5, reason: 'from bank', offsetAccountId: bank.id });
        check(5, 'a chosen offset account is used', pi2.s === 201 && near(await gl('bank'), -5), f2(await gl('bank')));
        const bad = await req('POST', `/cash-sessions/${tid}/movements`, { type: 'pay_out', amount: 1, reason: 'x', offsetAccountId: accs.find(a => a.subType === 'inventory').id });
        check(5, 'a control account is refused as the offset', bad.s === 400, String(bad.s));
        // expected = 100 - 40 + 15 + 5 = 80; counted 70 → short 10
        const cl = await req('POST', `/cash-sessions/${tid}/close`, { countedCash: 70 });
        check(5, 'close 10 short: variance -10', cl.s === 200 && near(cl.d?.variance, -10), `${cl.s} ${cl.d?.variance}`);
        check(5, 'the shortage is posted: Cash -10, Cash Over/Short +10', near(await gl('cash') - c0, -30) && near(await gl('cash_over_short'), 10), `${f2(await gl('cash') - c0)} / ${f2(await gl('cash_over_short'))}`);
    });

    await step('G6', async () => {
        const { creditVerifiedCollection } = await import(pathToFileURL(path.join(DIST, 'services', 'lenco-credit.js')).href);
        const r = await sell({ cart: [{ productId: P('pb'), quantity: 1, price: 10 }], customerId: CUST, paymentStatus: 'unpaid', dueDate: new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10), amountPaid: 0, payments: [] });
        const id = r.d.transactionId;
        await db.query(`INSERT INTO payments (id,sale_id,date,amount,method,reference,store_id) VALUES ($1,$2,NOW(),0,'lenco_mobile_money',$3,$4)`, [`pay-l-${RUN}`, id, `ref-l-${RUN}`, S]);
        const ar0 = await gl('accounts_receivable'), mm0 = await gl('mobile_money'), c0 = await cust();
        const pool = new pg.Pool({ connectionString: DATABASE_URL });
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            await creditVerifiedCollection(client, { storeId: S, saleId: id, amount: 11.6, reference: `ref-l-${RUN}` });
            await client.query('COMMIT');
        } finally { client.release(); await pool.end(); }
        const c1 = await cust();
        const sale = (await db.query('SELECT amount_paid, payment_status FROM sales WHERE transaction_id=$1', [id])).rows[0];
        check(6, 'a verified Lenco collection marks the sale paid', sale.payment_status === 'paid' && near(sale.amount_paid, 11.6));
        check(6, 'and posts Dr Mobile Money / Cr AR', near(await gl('mobile_money') - mm0, 11.6) && near(await gl('accounts_receivable') - ar0, -11.6));
        check(6, 'and lowers what the customer owes', near(Number(c0.account_balance) - Number(c1.account_balance), 11.6));
    });

    await step('G7', async () => {
        const sc0 = await gl('store_credit_payable');
        const nc = await req('POST', '/customers', { name: 'Opening Credit', storeCredit: 25 });
        check(7, 'new customer with opening store credit 25 posts the liability', nc.s === 201 && near(sc0 - await gl('store_credit_payable'), 25), f2(sc0 - await gl('store_credit_payable')));
        const sc1 = await gl('store_credit_payable');
        const up = await req('PUT', `/customers/${nc.d.id}`, { ...nc.d, storeCredit: 30 });
        check(7, 'editing store credit 25→30 posts the 5', up.s === 200 && near(sc1 - await gl('store_credit_payable'), 5), `${up.s} ${f2(sc1 - await gl('store_credit_payable'))}`);
        const ab = await req('PUT', `/customers/${nc.d.id}`, { ...nc.d, storeCredit: 30, accountBalance: 99 });
        check(7, 'editing the account balance directly is refused', ab.s === 400, String(ab.s));
        // loyalty redemption
        await db.query(`INSERT INTO loyalty_points (id,store_id,customer_id,reason,points) VALUES ($1,$2,$3,'adjustment',200)`, [`lp-${RUN}`, S, nc.d.id]);
        const sc2 = await gl('store_credit_payable');
        const rd = await req('POST', '/crm/loyalty/redemptions', { customerId: nc.d.id });
        check(7, 'loyalty redemption (200 pts → 10) posts the liability', rd.s === 201 && near(sc2 - await gl('store_credit_payable'), 10), `${rd.s} ${f2(sc2 - await gl('store_credit_payable'))}`);
        // pay an invoice with store credit
        const inv = await sell({ cart: [{ productId: P('pb'), quantity: 1, price: 10 }], customerId: nc.d.id, paymentStatus: 'unpaid', dueDate: new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10), amountPaid: 0, payments: [] });
        const before = Number((await cust(nc.d.id)).store_credit);
        const pay = await req('POST', `/sales/${inv.d.transactionId}/payments`, { amount: 11.6, method: 'store_credit' });
        const after = Number((await cust(nc.d.id)).store_credit);
        check(7, 'paying an invoice with store credit spends the customer\'s credit', pay.s === 200 && near(before - after, 11.6), `${pay.s} ${before}→${after}`);
        const inv2 = await sell({ cart: [{ productId: P('pb'), quantity: 10, price: 10 }], customerId: nc.d.id, paymentStatus: 'unpaid', dueDate: new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10), amountPaid: 0, payments: [] });
        const over = await req('POST', `/sales/${inv2.d.transactionId}/payments`, { amount: 100, method: 'store_credit' });
        check(7, 'store credit beyond what the customer has is refused', over.s === 400, String(over.s));
        const c = await cust(nc.d.id);
        const scBal = -(await gl('store_credit_payable'));
        const all = Number((await db.query('SELECT COALESCE(SUM(store_credit),0) s FROM customers WHERE store_id=$1', [S])).rows[0].s);
        check(7, 'store credit GL equals the customers\' store credit', near(scBal, all), `${f2(scBal)} vs ${f2(all)} (${c.store_credit})`);
    });

    await step('G8', async () => {
        const accs = (await req('GET', '/accounting/accounts')).d;
        const util = accs.find(a => a.number === '6030'), cash = accs.find(a => a.subType === 'cash'), rev = accs.find(a => a.subType === 'sales_revenue'), invA = accs.find(a => a.subType === 'inventory');
        const e = await req('POST', '/expenses', { date: today(), description: 'power', amount: 12, expenseAccountId: util.id, paymentAccountId: cash.id, category: 'Utilities' });
        const x = await req('PUT', `/expenses/${e.d.id}`, { date: today(), description: 'power', amount: 12, expenseAccountId: rev.id, expenseAccountName: 'x', paymentAccountId: invA.id, paymentAccountName: 'y' });
        check(8, 'editing an expense onto Dr Revenue / Cr Inventory is refused', x.s === 400, String(x.s));
        const foreign = await db.query(`SELECT id FROM accounts WHERE store_id=$1 LIMIT 1`, [S2]);
        await call(H, 'GET', '/accounting/accounts'); // keep S core accounts
        // S2 has no accounts until someone opens its books; make one.
        await db.query(`INSERT INTO accounts (id,name,number,type,is_debit_normal,balance,store_id) VALUES ($1,'Foreign','6999','expense',true,0,$2) ON CONFLICT DO NOTHING`, [`acc-f-${RUN}`, S2]);
        const rc = await req('POST', '/recurring-expenses', { description: 'rent', amount: 5, expenseAccountId: `acc-f-${RUN}`, paymentAccountId: cash.id, frequency: 'monthly', startDate: today() });
        check(8, 'a recurring expense on another store\'s account is refused', rc.s === 400, `${rc.s} ${foreign.rowCount}`);
        // runner: one bad row must not stop the others
        const good = await req('POST', '/recurring-expenses', { description: 'good', amount: 7, expenseAccountId: util.id, paymentAccountId: cash.id, frequency: 'monthly', startDate: today() });
        await db.query(`INSERT INTO recurring_expenses (id,store_id,description,amount,expense_account_id,expense_account_name,payment_account_id,payment_account_name,frequency,start_date,next_run_date,created_by,status)
            VALUES ($1,$2,'bad',3,$3,'F',$4,'C','monthly',$5,$5,'t','active')`, [`rexp-bad-${RUN}`, S, `acc-f-${RUN}`, cash.id, today()]);
        const { runRecurringExpenses } = await import(pathToFileURL(path.join(DIST, 'controllers', 'recurring-expenses.controller.js')).href);
        let threw = false; try { await runRecurringExpenses(); } catch (e) { threw = String(e?.message || e); }
        const ran = await db.query(`SELECT description FROM expenses WHERE store_id=$1 AND created_by='system'`, [S]);
        check(8, 'the recurring runner posts the good one and skips the bad one', !threw && ran.rows.some(r => r.description === 'good') && !ran.rows.some(r => r.description === 'bad'), `threw=${threw} ${ran.rows.map(r => r.description)} good=${good.s}`);
        process.exitCode = 0;
    });

    await step('G9', async () => {
        const st0 = await stock(P('pa'));
        const n = await sell({ cart: [{ productId: P('pa'), quantity: -3, price: 10 }], paymentStatus: 'paid', payments: [] });
        check(9, 'a negative quantity is refused', n.s === 400 && (await stock(P('pa'))) === st0, `${n.s} stock ${(await stock(P('pa'))) - st0}`);
        const np = await sell({ cart: [{ productId: P('pa'), quantity: 1, price: -10 }], paymentStatus: 'paid', payments: [] });
        check(9, 'a negative price is refused', np.s === 400, String(np.s));
        await db.query(`UPDATE store_settings SET override_thresholds='{"discountPercent":10}' WHERE store_id=$1`, [S]);
        const low = await sell({ cart: [{ productId: P('pa'), quantity: 1, price: 0.01 }], paymentStatus: 'paid', payments: [{ amount: 0.01, method: 'Cash' }] }, HC);
        check(9, 'a cashier pricing a K10 item at K0.01 needs a manager override', low.s === 403 && low.d?.requiresOverride === 'discount', `${low.s} ${low.d?.message || ''}`);
        const fine = await sell({ cart: [{ productId: P('pa'), quantity: 1, price: 9.5 }], paymentStatus: 'paid', payments: [{ amount: 11.02, method: 'Cash' }] }, HC);
        check(9, 'a small markdown inside the limit goes through', fine.s === 201, String(fine.s));
        const own = await sell({ cart: [{ productId: P('pa'), quantity: 1, price: 0.01 }], paymentStatus: 'paid', payments: [{ amount: 0.01, method: 'Cash' }] });
        check(9, 'the owner can authorise their own markdown', own.s === 201, String(own.s));
        await db.query(`UPDATE store_settings SET override_thresholds=NULL WHERE store_id=$1`, [S]);
    });

    // ───────────── P1 ─────────────

    await step('G10', async () => {
        await db.query('UPDATE customers SET store_credit = store_credit + 0 WHERE id=$1', [CUST]);
        const r = await sell({ cart: [{ productId: P('pe'), quantity: 2, price: 10 }], customerId: CUST, storeCreditUsed: 5, paymentStatus: 'paid', payments: [{ amount: 18.2, method: 'Cash' }] });
        const rev0 = await gl('sales_revenue'), tax0 = await gl('sales_tax_payable'), cash0 = await gl('cash'), c0 = await cust();
        const x = await ret(r.d.transactionId, P('pe'), 2);
        const c1 = await cust();
        check(10, 'full return of a sale part-paid in store credit refunds its whole value (23.20)', x.s === 201 && near(x.d?.refundAmount, 23.2), `${x.s} ${x.d?.refundAmount}`);
        check(10, 'revenue 20 / tax 3.20 reversed', near(await gl('sales_revenue') - rev0, 20) && near(await gl('sales_tax_payable') - tax0, 3.2), `${f2(await gl('sales_revenue') - rev0)} / ${f2(await gl('sales_tax_payable') - tax0)}`);
        check(10, 'cash back 18.20 and store credit back 5', near(cash0 - await gl('cash'), 18.2) && near(Number(c1.store_credit) - Number(c0.store_credit), 5), `${f2(cash0 - await gl('cash'))} / ${Number(c1.store_credit) - Number(c0.store_credit)}`);
    });

    await step('G11', async () => {
        const st = await req('POST', '/stock-takes');
        await cashSale(P('pb'), 5, 7, 40.6);
        const physical = await stock(P('pb'));
        await req('PUT', `/stock-takes/active/items/${P('pb')}`, { count: physical });
        const inv0 = await gl('inventory');
        const f = await req('POST', '/stock-takes/active/finalize');
        check(11, 'a sale during the count does not post phantom shrinkage', st.s === 201 && f.s === 200 && near(await gl('inventory') - inv0, 0), `${f.s} ${f2(await gl('inventory') - inv0)}`);
        check(11, 'and stock stays at the counted figure', (await stock(P('pb'))) === physical);
    });

    await step('G12', async () => {
        const sup = `sup-${RUN}`; await db.query(`INSERT INTO suppliers (id,name,store_id) VALUES ($1,'Sup',$2)`, [sup, S]);
        const po = await req('POST', '/purchase-orders', { supplierId: sup, supplierName: 'Sup', status: 'ordered', subtotal: 30, shippingCost: 0, tax: 0, total: 30, items: [{ productId: P('pc'), productName: 'C', sku: 'c', quantity: 10, costPrice: 3 }] });
        await req('POST', `/purchase-orders/${po.d.id}/receive`, [{ productId: P('pc'), quantity: 10 }]);
        const x = await req('PUT', `/purchase-orders/${po.d.id}`, { supplierId: sup, supplierName: 'Sup', status: 'received', subtotal: 50, shippingCost: 0, tax: 0, total: 50, items: [{ productId: P('pc'), productName: 'C', sku: 'c', quantity: 10, costPrice: 5, receivedQuantity: 10 }] });
        check(12, 'changing the cost of goods already received is refused', x.s === 400, String(x.s));
        check(12, 'GR/IR nets to zero', near(await gl('gr_ir'), 0), f2(await gl('gr_ir')));
        const po2 = await req('POST', '/purchase-orders', { supplierId: sup, supplierName: 'Sup', status: 'ordered', subtotal: 999, shippingCost: 0, tax: 0, total: 999, items: [{ productId: P('pc'), productName: 'C', sku: 'c', quantity: 4, costPrice: 2 }] });
        const row = (await db.query('SELECT subtotal,total FROM purchase_orders WHERE id=$1', [po2.d.id])).rows[0];
        check(12, 'PO totals are computed by the server, not taken from the client', near(row.subtotal, 8) && near(row.total, 8), JSON.stringify(row));
        const y = await req('PUT', `/purchase-orders/${po2.d.id}`, { supplierId: sup, supplierName: 'Sup', status: 'received', subtotal: 8, shippingCost: 0, tax: 0, total: 8, items: [{ productId: P('pc'), productName: 'C', sku: 'c', quantity: 4, costPrice: 2, receivedQuantity: 4 }] });
        const after = (await db.query('SELECT status FROM purchase_orders WHERE id=$1', [po2.d.id])).rows[0].status;
        const rq = (await db.query('SELECT received_quantity FROM purchase_order_items WHERE po_id=$1', [po2.d.id])).rows[0].received_quantity;
        check(12, 'an edit cannot mark goods received', after !== 'received' && Number(rq) === 0, `${y.s} ${after} rq=${rq}`);
    });

    await step('G13', async () => {
        await lockBooks(new Date(Date.now() + 86400000).toISOString().slice(0, 10));
        const s0 = await stock(P('pb'));
        const r = await req('PATCH', `/products/${P('pb')}/stock`, { newQuantity: 50, reason: 'Damaged Goods', mode: 'absolute' });
        check(13, 'a stock adjust in a closed period is refused', r.s === 423, String(r.s));
        check(13, 'and leaves stock untouched', (await stock(P('pb'))) === s0, `${s0} -> ${await stock(P('pb'))}`);
    });

    await step('G14', async () => {
        const r = await cashSale(P('pa'), 1, 10, 11.6);
        await lockBooks(new Date(Date.now() - 86400000).toISOString().slice(0, 10));
        const x = await req('PATCH', `/sales/${r.d.transactionId}/date`, { timestamp: daysAgo(3) });
        const je = (await db.query(`SELECT MIN(date) d FROM journal_entries WHERE source_id=$1`, [r.d.transactionId])).rows[0].d;
        check(14, 'moving a sale into a closed period is refused', x.s === 423, String(x.s));
        check(14, 'its journal stays where it was', new Date(je).toISOString().slice(0, 10) === today(), String(je));
    });

    await step('G15', async () => {
        await db.query(`UPDATE accounts SET sub_type=NULL WHERE store_id=$1 AND sub_type='inventory'`, [S]);
        const n0 = Number((await db.query('SELECT COUNT(*) c FROM sales WHERE store_id=$1', [S])).rows[0].c);
        let q, s;
        try {
            q = await req('POST', '/sales/quick', { items: [{ name: 'thing', amount: 5, type: 'sale' }], paymentMethod: 'Cash' });
            s = await cashSale(P('pa'), 1, 10, 11.6);
        } finally {
            await db.query(`UPDATE accounts SET sub_type='inventory' WHERE store_id=$1 AND number='1200'`, [S]);
        }
        const n1 = Number((await db.query('SELECT COUNT(*) c FROM sales WHERE store_id=$1', [S])).rows[0].c);
        check(15, 'a quick sale whose posting fails is not recorded', q.s >= 500 && n1 === n0, `${q.s} sales +${n1 - n0}`);
        check(15, 'nor is a till sale with a missing core account', s.s >= 500, String(s.s));
        const orphans = Number((await db.query(`SELECT COUNT(*) c FROM sales s WHERE s.store_id=$1 AND NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.store_id=s.store_id AND j.source_id=s.transaction_id)`, [S])).rows[0].c);
        check(15, 'every sale in the store has a journal entry', orphans === 0, String(orphans));
    });

    await step('G16', async () => {
        const adj0 = await gl('inventory_adjustment'), rv0 = await gl('stock_revaluation');
        const r = await fetch(API + '/products/import', { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ updateExisting: true, rows: [{ name: P('pg'), sku: P('pg'), price: 10, costPrice: 5, stock: 110 }] }) });
        const body = await r.text();
        const qty = -(await gl('inventory_adjustment') - adj0), cost = await gl('stock_revaluation') - rv0;
        // 100 @ 4 → 110 @ 5: 10 found units at the old cost (40) and a revaluation of 110 × 1 (110).
        check(16, 'import that changes stock and cost: quantity part to adjustments (40)', r.status === 200 && near(qty, 40), `${r.status} ${f2(qty)} ${body.slice(0, 120)}`);
        check(16, 'and cost part to revaluation (110)', near(-cost, 110), f2(cost));
    });

    await step('G17', async () => {
        const ar0 = await gl('accounts_receivable');
        const r = await sell({ cart: [{ productId: P('pb'), quantity: 1, price: 7 }], paymentStatus: 'unpaid', dueDate: new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10), amountPaid: 0, payments: [] });
        check(17, 'an unpaid sale with no customer is refused', r.s === 400 && near(await gl('accounts_receivable'), ar0), `${r.s} ${f2(await gl('accounts_receivable') - ar0)}`);
    });

    await step('G18', async () => {
        const inv = await sell({ cart: [{ productId: P('pb'), quantity: 1, price: 10 }], customerId: CUST, paymentStatus: 'unpaid', dueDate: new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10), amountPaid: 0, payments: [] });
        const x = await ret(inv.d.transactionId, P('pb'), 1, { refundMethod: 'cash' });
        check(18, 'a cash refund on an unpaid invoice is refused', x.s === 400, String(x.s));
        const y = await ret(inv.d.transactionId, P('pb'), 1, { refundMethod: 'on_account' });
        check(18, 'crediting the account instead is accepted', y.s === 201, String(y.s));
        const r = await sell({ cart: [{ productId: P('pa'), quantity: 2, price: 10 }], paymentStatus: 'paid', payments: [{ amount: 11.6, method: 'Cash' }, { amount: 11.6, method: 'MTN Mobile Money' }] });
        const c0 = await gl('cash'), m0 = await gl('mobile_money');
        await ret(r.d.transactionId, P('pa'), 2, { refundMethod: 'original_method' });
        check(18, 'original-method refund of a split tender goes back to both tenders', near(c0 - await gl('cash'), 11.6) && near(m0 - await gl('mobile_money'), 11.6), `${f2(c0 - await gl('cash'))} / ${f2(m0 - await gl('mobile_money'))}`);
    });

    await step('G19', async () => {
        const gr0 = await gl('gr_ir'), ox0 = await gl('6090');
        const r = await req('POST', '/accounting/supplier-invoices', { invoiceNumber: 'E-1', supplierName: 'ZESCO', invoiceDate: today(), dueDate: today(), amount: 300 });
        check(19, 'a bill with no purchase order does not touch GR/IR', r.s === 201 && near(await gl('gr_ir') - gr0, 0), `${r.s} ${f2(await gl('gr_ir') - gr0)}`);
        check(19, 'it is charged to Other Expenses by default', near(await gl('6090') - ox0, 300));
        const util = (await req('GET', '/accounting/accounts')).d.find(a => a.number === '6030');
        const u0 = await gl('6030');
        const r2 = await req('POST', '/accounting/supplier-invoices', { invoiceNumber: 'E-2', supplierName: 'ZESCO', invoiceDate: today(), dueDate: today(), amount: 50, debitAccountId: util.id });
        check(19, 'or to the account chosen', r2.s === 201 && near(await gl('6030') - u0, 50));
        const e = await req('PUT', `/accounting/supplier-invoices/${r2.d.id}`, { ...r2.d, amount: 60, debitAccountId: util.id });
        check(19, 'editing it reverses and reposts on the same account', e.s === 200 && near(await gl('6030') - u0, 60) && near(await gl('gr_ir') - gr0, 0), `${e.s} ${f2(await gl('6030') - u0)}`);
    });

    await step('G20', async () => {
        const accs = (await req('GET', '/accounting/accounts')).d;
        const util = accs.find(a => a.number === '6030');
        const t = await req('PUT', `/accounting/accounts/${util.id}`, { name: util.name, number: util.number, type: 'revenue', description: '' });
        check(20, 'changing the type of an account with postings is refused', t.s === 400, String(t.s));
        const fresh = await req('POST', '/accounting/accounts', { name: 'Spare', number: '6555', type: 'expense', description: '' });
        const t2 = await req('PUT', `/accounting/accounts/${fresh.d.id}`, { name: 'Spare', number: '6555', type: 'liability', description: '' });
        const dn = (await db.query('SELECT is_debit_normal FROM accounts WHERE id=$1', [fresh.d.id])).rows[0]?.is_debit_normal;
        check(20, 'retyping an unused account also fixes its normal side', t2.s === 200 && dn === false, `${t2.s} ${dn}`);
        const cash = accs.find(a => a.subType === 'cash');
        const n = await req('PUT', `/accounting/accounts/${cash.id}`, { name: cash.name, number: '1011', type: 'asset', description: '' });
        await req('GET', '/accounting/accounts');
        const cashes = Number((await db.query(`SELECT COUNT(*) c FROM accounts WHERE store_id=$1 AND (sub_type='cash' OR name='Cash on Hand')`, [S])).rows[0].c);
        check(20, 'renumbering a core account is refused (no duplicate created)', n.s === 400 && cashes === 1, `${n.s} ${cashes}`);
    });

    await step('G21', async () => {
        const t = await req('POST', '/cash-sessions', { openingFloat: 0 });
        const tid = t.d?.id;
        const b0 = await gl('bank'), c0 = await gl('cash');
        await sell({ cart: [{ productId: P('pb'), quantity: 1, price: 10 }], paymentStatus: 'paid', payments: [{ amount: 11.6, method: 'Cheque' }] });
        await sell({ cart: [{ productId: P('pb'), quantity: 1, price: 10 }], paymentStatus: 'paid', payments: [{ amount: 11.6, method: 'Zanaco' }] });
        await sell({ cart: [{ productId: P('pb'), quantity: 1, price: 10 }], paymentStatus: 'paid', payments: [{ amount: 11.6, method: 'CASH' }] });
        check(21, 'cheque and a bank-named tender land in Bank, not Cash', near(await gl('bank') - b0, 23.2) && near(await gl('cash') - c0, 11.6), `${f2(await gl('bank') - b0)} / ${f2(await gl('cash') - c0)}`);
        const rep = await req('GET', `/cash-sessions/${tid}/report`);
        check(21, 'the till expects exactly the cash the ledger took (11.60)', near(rep.d?.expectedCash, 11.6), JSON.stringify(rep.d?.expectedCash));
        await req('POST', `/cash-sessions/${tid}/close`, { countedCash: 11.6 });
    });

    await step('G22', async () => {
        const r = await cashSale(P('pf'), 1, 10, 11.6);
        const x = await req('POST', '/returns', { originalSaleId: r.d.transactionId, returnedItems: [{ productId: P('pf'), quantity: 1, addToStock: true, reason: 'x' }], refundMethod: 'cash' });
        check(22, 'a return without a product name is accepted (name filled in)', x.s === 201, `${x.s} ${x.d?.message || ''}`);
        const n = await db.query('SELECT product_name FROM return_items WHERE product_id=$1', [P('pf')]);
        check(22, 'and the name is the product\'s', n.rows[0]?.product_name === P('pf'), String(n.rows[0]?.product_name));
        const bad = await req('POST', '/returns', { originalSaleId: r.d.transactionId, returnedItems: [{ productId: 'nope', quantity: 1 }], refundMethod: 'cash' });
        check(22, 'a return of something not on the sale is a 400', bad.s === 400, String(bad.s));
    });

    // ───────────── whole-ledger invariants ─────────────
    check(0, 'no unbalanced journal entries in the test store', (await unbalanced()) === 0, String(await unbalanced()));
    const health = (await req('GET', '/accounting/health')).d;
    const bad = (health?.checks || []).filter(c => c.key !== 'cachedBalances' && Math.abs(Number(c.difference) || 0) > 0.01);
    check(0, 'books health checks all agree', bad.length === 0, bad.map(c => `${c.key}:${c.difference}`).join(' '));
} catch (e) {
    check(0, 'suite threw', false, e?.stack || String(e));
} finally {
    await cleanup();
    await db.end();
}

const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) {
    console.log('Failing gaps: ' + [...new Set(failed.map(f => f.gap))].sort((a, b) => a - b).join(', '));
    process.exit(1);
}

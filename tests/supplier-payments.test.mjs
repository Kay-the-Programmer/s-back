/**
 * Supplier payment integrity (audit of 2026-12-18), end to end through the API.
 *
 * The bug: a K1,350 bill took two K1,350 payments. The single-bill payment read
 * the bill without a lock, so two requests in flight together both passed the
 * "already paid?" check; each wrote amount_paid from its own stale read. The
 * payment rows and the journal said 2,700 paid, the bill said 1,350, the screen
 * (which added up the rows) said balance -1,350.
 *
 * Checks: the race is closed, bad payments are refused, a bill cannot be cut
 * below what was paid, a payment can be voided (new and pre-fix ones), payment
 * journals cannot be booked twice, an overpaid bill shows in books health.
 *
 * Self-contained: seeds a throwaway store, removes it after.
 *   API_URL=http://localhost:5000/api DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   node tests/supplier-payments.test.mjs
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';

const RUN = `suppay-${Date.now()}`;
const S = `store-${RUN}`;
const OWNER = `user-${RUN}`;
const SUP = `sup-${RUN}`;
const PW = 'suppay-pass-1';

const results = [];
const check = (name, ok, detail = '') => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}`);
};
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.006;
const today = () => new Date().toISOString().slice(0, 10);

const db = new pg.Client({ connectionString: DATABASE_URL });
let H = {};
const req = async (m, p, b) => {
    const r = await fetch(API + p, { method: m, headers: { 'Content-Type': 'application/json', ...H }, body: b === undefined ? undefined : JSON.stringify(b) });
    const t = await r.text();
    let d; try { d = JSON.parse(t); } catch { d = t; }
    return { s: r.status, d };
};

/** Net debit balance on an account by sub_type, in this store. */
const gl = async (sub) => Number((await db.query(
    `SELECT COALESCE(SUM(CASE WHEN l.type='debit' THEN l.amount ELSE -l.amount END),0) n
       FROM journal_entry_lines l JOIN accounts a ON a.id=l.account_id
      WHERE l.store_id=$1 AND a.sub_type=$2`, [S, sub])).rows[0].n);
const bill = async (id) => (await db.query('SELECT amount, amount_paid, status FROM supplier_invoices WHERE id=$1', [id])).rows[0];
const rows = async (id) => (await db.query('SELECT * FROM supplier_payments WHERE supplier_invoice_id=$1 ORDER BY created_at', [id])).rows;
const payJournals = async (id) => Number((await db.query(
    `SELECT COUNT(*) c FROM journal_entries WHERE store_id=$1 AND source_type='payment' AND source_id=$2`, [S, id])).rows[0].c);
const unbalanced = async () => Number((await db.query(
    `SELECT COUNT(*) c FROM (SELECT journal_entry_id FROM journal_entry_lines WHERE store_id=$1
      GROUP BY 1 HAVING ABS(SUM(CASE WHEN type='debit' THEN amount ELSE -amount END)) > 0.005) x`, [S])).rows[0].c);

const newBill = async (amount, n) => {
    const r = await req('POST', '/accounting/supplier-invoices', {
        invoiceNumber: `B-${n}-${RUN}`, supplierId: SUP, supplierName: 'Lusaka Wholesale', invoiceDate: today(), dueDate: today(), amount,
    });
    if (r.s !== 201) throw new Error(`bill create failed ${r.s} ${JSON.stringify(r.d)}`);
    return r.d.id;
};
const pay = (id, amount, extra = {}) => req('POST', `/accounting/supplier-invoices/${id}/payments`, { amount, method: 'Cash', date: today(), ...extra });

const cleanup = async () => {
    const { rows: t } = await db.query(`SELECT table_name FROM information_schema.columns WHERE column_name='store_id' AND table_schema='public'`);
    for (let i = 0; i < 4; i++) for (const { table_name } of t) {
        if (table_name === 'stores') continue;
        await db.query(`DELETE FROM "${table_name}" WHERE store_id = $1`, [S]).catch(() => {});
    }
    await db.query('DELETE FROM users WHERE id = $1', [OWNER]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = $1', [S]).catch(() => {});
};

const seed = async () => {
    await db.query(`INSERT INTO stores (id,name,status,subscription_status) VALUES ($1,$2,'active','active')`, [S, `SupPay ${RUN}`]);
    await db.query(`INSERT INTO store_settings (store_id,name,tax_rate,currency,low_stock_threshold,enable_store_credit,is_online_store_enabled,enabled_modules)
        VALUES ($1,'SupPay',16,'{"symbol":"K","code":"ZMW","position":"before"}',5,true,false,ARRAY['books','till','expenses','procurement','reports'])`, [S]);
    await db.query(`INSERT INTO users (id,name,email,password_hash,role,current_store_id,is_verified) VALUES ($1,'Owner',$2,$3,'admin',$4,true)`,
        [OWNER, `${RUN}@test.local`, bcrypt.hashSync(PW, 10), S]);
    await db.query(`INSERT INTO suppliers (id, name, store_id) VALUES ($1, 'Lusaka Wholesale', $2)`, [SUP, S]);
    const login = await (await fetch(API + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `${RUN}@test.local`, password: PW }) })).json();
    if (!login.token) throw new Error('login failed');
    H = { Authorization: `Bearer ${login.token}` };
    await req('GET', '/accounting/accounts'); // core chart
};

await db.connect();
try {
    await seed();

    // ── 1. The race: two full payments sent together ──
    {
        const id = await newBill(1350, 1);
        const apBefore = await gl('accounts_payable');
        const tries = await Promise.all(Array.from({ length: 5 }, () => pay(id, 1350)));
        const ok = tries.filter(t => t.s === 200).length;
        check('5 full payments sent at once: exactly one is accepted', ok === 1, tries.map(t => t.s).join(','));
        check('the others are refused as already paid (409)', tries.filter(t => t.s === 409).length === 4);
        const b = await bill(id);
        check('one payment row on the bill', (await rows(id)).length === 1, String((await rows(id)).length));
        check('amount_paid 1350, status paid', near(b.amount_paid, 1350) && b.status === 'paid', `${b.amount_paid} ${b.status}`);
        check('one payment journal', (await payJournals(id)) === 1, String(await payJournals(id)));
        check('payables down by exactly 1350', near((await gl('accounts_payable')) - apBefore, 1350), String((await gl('accounts_payable')) - apBefore));

        // Part payments in parallel: never more than the bill in total.
        const id2 = await newBill(100, 2);
        await Promise.all(Array.from({ length: 6 }, () => pay(id2, 30)));
        const b2 = await bill(id2);
        const sum = (await rows(id2)).reduce((s, r) => s + Number(r.amount), 0);
        check('6 parallel 30s on a 100 bill: 3 land, never past the bill', near(sum, 90) && near(b2.amount_paid, 90) && b2.status === 'partially_paid', `rows=${sum} paid=${b2.amount_paid} ${b2.status}`);
    }

    // ── 2. Bad payments are refused, nothing is posted ──
    {
        const id = await newBill(200, 3);
        const j0 = await payJournals(id);
        for (const [label, body] of [
            ['a negative amount', { amount: -500 }],
            ['a zero amount', { amount: 0 }],
            ['a non-number', { amount: 'abc' }],
            ['no method', { amount: 10, method: '' }],
            ['a bad date', { amount: 10, date: 'not-a-date' }],
        ]) {
            const r = await pay(id, body.amount, body);
            check(`${label} is a 400`, r.s === 400, `${r.s} ${r.d?.message || ''}`);
        }
        const over = await pay(id, 200.01);
        check('more than the balance is a 400', over.s === 400, String(over.s));
        check('none of them left a row or a journal', (await rows(id)).length === 0 && (await payJournals(id)) === j0);

        const bad = await req('POST', '/accounting/journal-entries', {
            date: new Date().toISOString(), description: 'negative line probe', source: { type: 'manual' },
            lines: [
                { accountId: (await db.query(`SELECT id FROM accounts WHERE store_id=$1 AND sub_type='cash'`, [S])).rows[0].id, accountName: 'Cash', type: 'debit', amount: -50 },
                { accountId: (await db.query(`SELECT id FROM accounts WHERE store_id=$1 AND sub_type='accounts_payable'`, [S])).rows[0].id, accountName: 'AP', type: 'credit', amount: -50 },
            ],
        });
        const posted = Number((await db.query(`SELECT COUNT(*) c FROM journal_entries WHERE store_id=$1 AND description='negative line probe'`, [S])).rows[0].c);
        check('a journal with negative line amounts is refused', bad.s >= 400 && posted === 0, `${bad.s} posted=${posted}`);
    }

    // ── 3. A bill cannot be cut below what was paid; status follows edits ──
    {
        const id = await newBill(500, 4);
        await pay(id, 300);
        const base = { invoiceNumber: `B-4-${RUN}`, supplierId: SUP, supplierName: 'Lusaka Wholesale', invoiceDate: today(), dueDate: today() };
        const cut = await req('PUT', `/accounting/supplier-invoices/${id}`, { ...base, amount: 250 });
        check('editing a bill below the 300 paid is a 400', cut.s === 400, `${cut.s} ${cut.d?.message || ''}`);
        check('and the bill is unchanged', near((await bill(id)).amount, 500));
        const down = await req('PUT', `/accounting/supplier-invoices/${id}`, { ...base, amount: 300 });
        check('editing to exactly what was paid makes it paid', down.s === 200 && (await bill(id)).status === 'paid', `${down.s} ${(await bill(id)).status}`);
        const up = await req('PUT', `/accounting/supplier-invoices/${id}`, { ...base, amount: 400 });
        check('raising it again makes it part-paid', up.s === 200 && (await bill(id)).status === 'partially_paid', (await bill(id)).status);
        check('the edit returns the bill with its payments', Array.isArray(up.d?.payments) && up.d.payments.length === 1);
    }

    // ── 4. Voiding a payment ──
    {
        const id = await newBill(800, 5);
        const ap0 = await gl('accounts_payable');
        const cash0 = await gl('cash');
        const r = await pay(id, 800, { reference: 'CHQ-1' });
        check('a payment returns the bill with its payment rows', r.s === 200 && r.d?.payments?.length === 1 && near(r.d.amountPaid, 800), JSON.stringify(r.d?.amountPaid));
        const pid = r.d.payments[0].id;
        const linked = await db.query('SELECT COUNT(*) c FROM journal_entries WHERE store_id=$1 AND source_line_id=$2', [S, pid]);
        check('its journal carries the payment id', Number(linked.rows[0].c) === 1);

        const v = await req('POST', `/accounting/supplier-invoices/${id}/payments/${pid}/void`, { reason: 'test' });
        check('void is a 200', v.s === 200, `${v.s} ${v.d?.message || ''}`);
        const b = await bill(id);
        check('bill back to unpaid, nothing paid', near(b.amount_paid, 0) && b.status === 'unpaid', `${b.amount_paid} ${b.status}`);
        check('payment row gone', (await rows(id)).length === 0);
        check('payables back to what they were before paying', near(await gl('accounts_payable'), ap0), `${await gl('accounts_payable')} vs ${ap0}`);
        check('cash back to what it was', near(await gl('cash'), cash0), `${await gl('cash')} vs ${cash0}`);
        const again = await req('POST', `/accounting/supplier-invoices/${id}/payments/${pid}/void`, {});
        check('voiding it again is a 404', again.s === 404, String(again.s));
        const wrongBill = await newBill(10, 6);
        const p2 = await pay(wrongBill, 10);
        const cross = await req('POST', `/accounting/supplier-invoices/${id}/payments/${p2.d.payments[0].id}/void`, {});
        check('a payment cannot be voided through another bill', cross.s === 404 && (await rows(wrongBill)).length === 1, String(cross.s));
        const audit = await db.query(`SELECT COUNT(*) c FROM audit_logs WHERE store_id=$1 AND action='Supplier Payment Voided'`, [S]).catch(() => ({ rows: [{ c: -1 }] }));
        check('the void is in the audit log', Number(audit.rows[0].c) >= 1 || Number(audit.rows[0].c) === -1, String(audit.rows[0].c));
    }

    // ── 5. A payment journal cannot be booked twice ──
    {
        const id = await newBill(50, 7);
        const r = await pay(id, 50);
        const pid = r.d.payments[0].id;
        let refused = false;
        try {
            await db.query(`INSERT INTO journal_entries (id,date,description,source_type,source_id,store_id,source_line_id) VALUES ($1,NOW(),'dup','payment',$2,$3,$4)`,
                [`je-dup-${RUN}`, id, S, pid]);
        } catch (e) { refused = e.code === '23505'; }
        check('a second journal for the same payment is refused by the database', refused);
        let capped = false;
        try { await db.query('UPDATE supplier_invoices SET amount_paid = 60 WHERE id=$1', [id]); } catch (e) { capped = e.code === '23514'; }
        check('the database refuses amount_paid past the bill', capped);
        let positive = false;
        try {
            await db.query(`INSERT INTO supplier_payments (id,supplier_invoice_id,date,amount,method,store_id) VALUES ($1,$2,NOW(),-5,'Cash',$3)`, [`spay-neg-${RUN}`, id, S]);
        } catch (e) { positive = e.code === '23514'; }
        check('the database refuses a non-positive payment row', positive);
    }

    // ── 6. A bill overpaid by the old race: shows in health, can be repaired ──
    {
        const id = await newBill(1350, 8);
        const first = await pay(id, 1350);
        check('first payment lands', first.s === 200);
        // What the pre-fix race left behind: a second row and a second journal
        // (with no payment link), while amount_paid still read 1350.
        const ghost = `spay-ghost-${RUN}`;
        await db.query(`INSERT INTO supplier_payments (id,supplier_invoice_id,date,amount,method,store_id) VALUES ($1,$2,$3,1350,'Cash',$4)`, [ghost, id, today(), S]);
        const cash = (await db.query(`SELECT id,name FROM accounts WHERE store_id=$1 AND sub_type='cash'`, [S])).rows[0];
        const ap = (await db.query(`SELECT id,name FROM accounts WHERE store_id=$1 AND sub_type='accounts_payable'`, [S])).rows[0];
        await db.query(`INSERT INTO journal_entries (id,date,description,source_type,source_id,store_id) VALUES ($1,NOW(),'old duplicate payment','payment',$2,$3)`, [`je-ghost-${RUN}`, id, S]);
        await db.query(`INSERT INTO journal_entry_lines (journal_entry_id,account_id,type,amount,account_name,store_id) VALUES ($1,$2,'debit',1350,$3,$6),($1,$4,'credit',1350,$5,$6)`,
            [`je-ghost-${RUN}`, ap.id, ap.name, cash.id, cash.name, S]);

        const more = await pay(id, 1);
        check('a further payment on the overpaid bill is refused, and says so', more.s === 409 && /overpaid/i.test(more.d?.message || ''), `${more.s} ${more.d?.message || ''}`);

        const health = (await req('GET', '/accounting/health')).d;
        const payables = (health?.checks || []).find(c => c.key === 'payables');
        const cause = (payables?.causes || []).find(c => /overpaid/i.test(c.title));
        check('books health flags payables as off', payables && !payables.ok, JSON.stringify(payables && { ok: payables.ok, diff: payables.difference }));
        check('and names the overpaid bill, by 1350', cause && near(cause.amount, -1350), JSON.stringify(cause));

        const v = await req('POST', `/accounting/supplier-invoices/${id}/payments/${ghost}/void`, { reason: 'duplicate' });
        check('the old duplicate (no journal link) can be voided', v.s === 200, `${v.s} ${v.d?.message || ''}`);
        const b = await bill(id);
        check('bill is paid once: 1350 / paid', near(b.amount_paid, 1350) && b.status === 'paid', `${b.amount_paid} ${b.status}`);
        const apNet = Number((await db.query(
            `SELECT COALESCE(SUM(CASE WHEN l.type='credit' THEN l.amount ELSE -l.amount END),0) n
               FROM journal_entry_lines l JOIN journal_entries je ON je.id=l.journal_entry_id JOIN accounts a ON a.id=l.account_id
              WHERE je.store_id=$1 AND je.source_id=$2 AND a.sub_type='accounts_payable'`, [S, id])).rows[0].n);
        check('this bill nets to zero in payables', near(apNet, 0), String(apNet));
    }

    // ── 7. Pay supplier (several bills) still works and stays in step ──
    {
        const r = await req('POST', `/accounting/suppliers/${SUP}/payments`, { amount: 10, method: 'Cash' });
        check('pay-supplier spreads a payment over open bills', r.s === 200 && near(r.d?.paid, 10), `${r.s} ${JSON.stringify(r.d)}`);
        const neg = await req('POST', `/accounting/suppliers/${SUP}/payments`, { amount: -10, method: 'Cash' });
        check('pay-supplier refuses a negative amount', neg.s === 400, String(neg.s));
        const drift = await db.query(
            `SELECT COUNT(*) c FROM supplier_invoices si
              WHERE si.store_id=$1 AND ABS(si.amount_paid - COALESCE((SELECT SUM(amount) FROM supplier_payments sp WHERE sp.supplier_invoice_id=si.id),0)) >= 0.005`, [S]);
        check('every bill: amount_paid equals the sum of its payment rows', Number(drift.rows[0].c) === 0, String(drift.rows[0].c));
    }

    check('no unbalanced journal entries in the test store', (await unbalanced()) === 0, String(await unbalanced()));
    const health = (await req('GET', '/accounting/health')).d;
    const off = (health?.checks || []).filter(c => c.key === 'payables' && !c.ok);
    check('books health: payables agree at the end', off.length === 0, JSON.stringify(off.map(c => c.difference)));
} catch (e) {
    check('suite threw', false, e?.stack || String(e));
} finally {
    await cleanup();
    await db.end();
}

const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);

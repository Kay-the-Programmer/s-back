// Read-only-in-spirit probe: seeds a throwaway store, exercises suspected ledger gaps, cleans up.
import { createRequire } from 'module';
const require = createRequire('C:/Users/MR KAY/projects/salepilot/s-back/package.json');
const bcrypt = require('bcryptjs');
const pg = require('pg');

const API = 'http://localhost:5000/api';
const db = new pg.Client({ connectionString: 'postgresql://postgres:password@localhost:5432/salepilot' });
const RUN = `probe-${Date.now()}`, S = `store-${RUN}`, U = `user-${RUN}`, EMAIL = `${RUN}@test.local`, PW = 'probe-pass-1';
const out = (k, v) => console.log(k.padEnd(44), typeof v === 'string' ? v : JSON.stringify(v));
let H;
const req = async (m, p, b) => { const r = await fetch(API + p, { method: m, headers: { 'Content-Type': 'application/json', ...H }, body: b ? JSON.stringify(b) : undefined }); const t = await r.text(); let d; try { d = JSON.parse(t); } catch { d = t; } return { s: r.status, d }; };
const gl = async (sub) => Number((await db.query(`SELECT COALESCE(SUM(CASE WHEN l.type='debit' THEN l.amount ELSE -l.amount END),0) n FROM journal_entry_lines l JOIN accounts a ON a.id=l.account_id WHERE l.store_id=$1 AND a.sub_type=$2`, [S, sub])).rows[0].n);
const unbalanced = async () => Number((await db.query(`SELECT COUNT(*) c FROM (SELECT journal_entry_id FROM journal_entry_lines WHERE store_id=$1 GROUP BY 1 HAVING SUM(CASE WHEN type='debit' THEN amount ELSE -amount END)<>0) x`, [S])).rows[0].c);
const tb = async () => Number((await db.query(`SELECT COALESCE(SUM(CASE WHEN type='debit' THEN amount ELSE -amount END),0) n FROM journal_entry_lines WHERE store_id=$1`, [S])).rows[0].n);

const cleanup = async () => {
  const { rows } = await db.query(`SELECT table_name FROM information_schema.columns WHERE column_name='store_id' AND table_schema='public'`);
  for (let i = 0; i < 4; i++) for (const { table_name } of rows) if (table_name !== 'stores') await db.query(`DELETE FROM "${table_name}" WHERE store_id=$1`, [S]).catch(() => {});
  await db.query('DELETE FROM users WHERE id=$1', [U]).catch(() => {}); await db.query('DELETE FROM stores WHERE id=$1', [S]).catch(() => {});
};

await db.connect();
try {
  await db.query(`INSERT INTO stores (id,name,status,subscription_status,subscription_plan) VALUES ($1,'Probe','active','active','branches')`, [S]).catch(async () =>
    db.query(`INSERT INTO stores (id,name,status,subscription_status) VALUES ($1,'Probe','active','active')`, [S]));
  await db.query(`INSERT INTO users (id,name,email,password_hash,role,current_store_id,is_verified) VALUES ($1,'Probe',$2,$3,'admin',$4,true)`, [U, EMAIL, bcrypt.hashSync(PW, 10), S]);
  await db.query(`INSERT INTO store_settings (store_id,name,tax_rate,currency,low_stock_threshold,enable_store_credit,is_online_store_enabled,enabled_modules) VALUES ($1,'Probe',16,'{"symbol":"K","code":"ZMW","position":"before"}',5,true,false,ARRAY['books','till','expenses','crm','procurement','reports'])`, [S]);
  for (const [id, price, cost] of [['pa', 10, 4], ['pb', 7, 3], ['pc', 3.33, 1.11]])
    await db.query(`INSERT INTO products (id,name,sku,price,cost_price,stock,status,store_id,image_urls) VALUES ($1,$1,$1,$2,$3,100,'active',$4,'{}')`, [`${id}-${RUN}`, price, cost, S]);
  const P = (x) => `${x}-${RUN}`;
  await db.query(`INSERT INTO customers (id,name,phone,created_at,store_credit,account_balance,store_id) VALUES ($1,'Credit Cust','0977000001',NOW(),50,0,$2)`, [`c-${RUN}`, S]);
  const login = await (await fetch(API + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: EMAIL, password: PW }) })).json();
  H = { Authorization: `Bearer ${login.token}` };
  await req('GET', '/accounting/accounts'); // creates core accounts

  // 1. Unpaid credit sale that also uses store credit
  const cart = [{ productId: P('pa'), quantity: 2, price: 10 }];
  let r = await req('POST', '/sales', { cart, customerId: `c-${RUN}`, storeCreditUsed: 5, discount: 0, paymentStatus: 'unpaid', dueDate: new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10), amountPaid: 0, payments: [] });
  out('G1 unpaid sale + store credit -> status', `${r.s} ${r.d?.message || ''}`);
  r = await req('POST', '/sales', { cart, customerId: `c-${RUN}`, storeCreditUsed: 5, paymentStatus: 'paid', payments: [{ amount: 18.2, method: 'Cash' }] });
  out('   control: paid sale + store credit -> status', r.s);

  // 6. rounding: 3 lines + odd discount
  const tb0 = await tb();
  r = await req('POST', '/sales', { cart: [{ productId: P('pa'), quantity: 1, price: 10 }, { productId: P('pb'), quantity: 1, price: 7 }, { productId: P('pc'), quantity: 1, price: 3.33 }], discount: 1.01, paymentStatus: 'paid', payments: [{ amount: 99, method: 'Cash' }] });
  out('G6 rounding sale status / unbalanced entries', `${r.s} / ${await unbalanced()}`);
  for (let i = 0; i < 20; i++) await req('POST', '/sales', { cart: [{ productId: P('pc'), quantity: 1, price: 3.33 }, { productId: P('pb'), quantity: 3, price: 7 }], discount: 0.07, paymentStatus: 'paid', payments: [{ amount: 99, method: 'Cash' }] });
  out('   after 20 more: unbalanced entries / TB drift', `${await unbalanced()} / ${(await tb()).toFixed(4)}`);

  // 3. cancel after a return
  r = await req('POST', '/sales', { cart: [{ productId: P('pa'), quantity: 2, price: 10 }], paymentStatus: 'paid', payments: [{ amount: 23.2, method: 'Cash' }] });
  const sid = r.d.transactionId;
  const inv0 = await gl('inventory'), cash0 = await gl('cash'), stk0 = (await db.query('SELECT stock FROM products WHERE id=$1', [P('pa')])).rows[0].stock;
  r = await req('POST', '/returns', { originalSaleId: sid, returnedItems: [{ productId: P('pa'), quantity: 2, addToStock: true, reason: 'x', productName: 'A' }], refundMethod: 'cash' });
  out('G3 full return', r.s);
  r = await req('PUT', `/sales/${sid}/fulfillment`, { status: 'cancelled' });
  out('   then cancel same sale', r.s);
  const stk1 = (await db.query('SELECT stock FROM products WHERE id=$1', [P('pa')])).rows[0].stock;
  out('   stock change (sold 2)', `${Number(stk1) - Number(stk0)} (expect +2)`);
  out('   cash change (took 23.20)', `${((await gl('cash')) - cash0).toFixed(2)} (expect -23.20)`);
  out('   inventory GL change', `${((await gl('inventory')) - inv0).toFixed(2)} (expect +8.00)`);


  // 3b. cancel first, then return
  r = await req('POST', '/sales', { cart: [{ productId: P('pa'), quantity: 2, price: 10 }], paymentStatus: 'paid', payments: [{ amount: 23.2, method: 'Cash' }] });
  const sid2 = r.d.transactionId; const cashB = await gl('cash'); const stB = (await db.query('SELECT stock FROM products WHERE id=$1', [P('pa')])).rows[0].stock;
  out('G3b cancel', (await req('PUT', `/sales/${sid2}/fulfillment`, { status: 'cancelled' })).s);
  out('    then return on the cancelled sale', (await req('POST', '/returns', { originalSaleId: sid2, returnedItems: [{ productId: P('pa'), quantity: 2, addToStock: true, reason: 'x', productName: 'A' }], refundMethod: 'cash' })).s);
  out('    cash / stock change (expect -23.20 / +2)', `${((await gl('cash')) - cashB).toFixed(2)} / ${Number((await db.query('SELECT stock FROM products WHERE id=$1', [P('pa')])).rows[0].stock) - Number(stB)}`);

  // 2. till pay-out
  r = await req('POST', '/cash-sessions', { openingFloat: 100 });
  const tid = r.d?.id;
  out('G2 open till', r.s);
  const c1 = await gl('cash');
  r = await req('POST', `/cash-sessions/${tid}/movements`, { type: 'pay_out', amount: 40, reason: 'fuel' });
  out('   pay-out 40 status / cash GL change', `${r.s} / ${((await gl('cash')) - c1).toFixed(2)} (expect -40)`);
  r = await req('POST', `/cash-sessions/${tid}/close`, { countedCash: 30 });
  out('   close short status / variance / cash GL change', `${r.s} / ${r.d?.variance} / ${((await gl('cash')) - c1).toFixed(2)}`);

  // 4. customer with opening store credit
  const sc0 = await gl('store_credit_payable');
  r = await req('POST', '/customers', { name: 'Opening Credit', storeCredit: 25 });
  out('G4 new customer w/ store credit 25 / GL change', `${r.s} / ${((await gl('store_credit_payable')) - sc0).toFixed(2)}`);

  // 12. unpaid sale without customer
  const ar0 = await gl('accounts_receivable');
  r = await req('POST', '/sales', { cart: [{ productId: P('pb'), quantity: 1, price: 7 }], paymentStatus: 'unpaid', dueDate: new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10), amountPaid: 0, payments: [] });
  out('G12 unpaid walk-in sale / AR GL change', `${r.s} / ${((await gl('accounts_receivable')) - ar0).toFixed(2)}`);

  // 5. expense then edit it onto a revenue account
  const accs = (await req('GET', '/accounting/accounts')).d;
  const util = accs.find(a => a.number === '6030'), cash = accs.find(a => a.subType === 'cash'), rev = accs.find(a => a.subType === 'sales_revenue'), invA = accs.find(a => a.subType === 'inventory');
  r = await req('POST', '/expenses', { date: new Date().toISOString().slice(0, 10), description: 'power', amount: 12, expenseAccountId: util.id, paymentAccountId: cash.id, category: 'Utilities' });
  const eid = r.d?.id;
  out('G5 expense create', r.s);
  r = await req('PUT', `/expenses/${eid}`, { date: new Date().toISOString().slice(0, 10), description: 'power', amount: 12, expenseAccountId: rev.id, expenseAccountName: 'x', paymentAccountId: invA.id, paymentAccountName: 'y' });
  out('   edit to Dr Revenue / Cr Inventory -> status', r.s);

  // 14. supplier bill not linked to a PO
  const gr0 = await gl('gr_ir');
  r = await req('POST', '/accounting/supplier-invoices', { invoiceNumber: 'E-1', supplierName: 'ZESCO', invoiceDate: new Date().toISOString().slice(0, 10), dueDate: new Date().toISOString().slice(0, 10), amount: 300 });
  out('G14 non-PO bill / GR-IR change', `${r.s} / ${((await gl('gr_ir')) - gr0).toFixed(2)} (left as debit)`);

  // 8. stock adjust while books locked
  const yest = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  await db.query('UPDATE store_settings SET books_locked_until=$1 WHERE store_id=$2', [yest, S]);
  const s0 = (await db.query('SELECT stock FROM products WHERE id=$1', [P('pb')])).rows[0].stock;
  r = await req('PATCH', `/products/${P('pb')}/stock`, { newQuantity: 50, reason: 'Damaged Goods', mode: 'absolute' });
  const s1 = (await db.query('SELECT stock FROM products WHERE id=$1', [P('pb')])).rows[0].stock;
  out('G8 adjust while locked -> status / stock', `${r.s} / ${s0} -> ${s1}`);
  await db.query('UPDATE store_settings SET books_locked_until=NULL WHERE store_id=$1', [S]);

  const health = (await req('GET', '/accounting/health')).d;
  out('health checks', (health.checks || []).map(c => `${c.key}:${c.difference}`).join(' '));
  out('health unbalancedEntries', health.unbalancedEntries);
} catch (e) { console.error('PROBE ERROR', e); }
finally { await cleanup(); await db.end(); }

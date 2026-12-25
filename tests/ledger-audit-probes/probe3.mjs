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



  let r;
  // negative quantity line
  const stN = Number((await db.query('SELECT stock FROM products WHERE id=$1', [P('pa')])).rows[0].stock);
  r = await req('POST', '/sales', { cart: [{ productId: P('pa'), quantity: -3, price: 10 }], paymentStatus: 'paid', payments: [] });
  out('N1 sale qty -3 -> status / total', `${r.s} / ${r.d?.total}`);
  out('    stock change', Number((await db.query('SELECT stock FROM products WHERE id=$1', [P('pa')])).rows[0].stock) - stN);
  r = await req('POST', '/sales', { cart: [{ productId: P('pa'), quantity: 1, price: 0.01 }], paymentStatus: 'paid', payments: [{amount:0.01, method:'Cash'}] });
  out('N2 sell K10 item at K0.01 (no override) -> status', r.s);

  // concurrent returns of the same 2 units
  r = await req('POST', '/sales', { cart: [{ productId: P('pa'), quantity: 2, price: 10 }], paymentStatus: 'paid', payments: [{ amount: 23.2, method: 'Cash' }] });
  const cs = r.d.transactionId; const cashC = await gl('cash');
  const rr = await Promise.all([1,2,3].map(() => req('POST', '/returns', { originalSaleId: cs, returnedItems: [{ productId: P('pa'), quantity: 2, addToStock: true, reason: 'x', productName: 'A' }], refundMethod: 'cash' })));
  out('N3 3 parallel full returns -> statuses', rr.map(x => x.s).join(','));
  out('    cash refunded (expect 23.20)', (cashC - await gl('cash')).toFixed(2));

  // tendered cash recorded as payment amount
  r = await req('POST', '/cash-sessions', { openingFloat: 0 }); const tid = r.d?.id;
  r = await req('POST', '/sales', { cart: [{ productId: P('pb'), quantity: 1, price: 10 }], paymentStatus: 'paid', cashReceived: 20, payments: [{ amount: 20, method: 'cash' }] });
  r = await req('POST', '/sales', { cart: [{ productId: P('pb'), quantity: 1, price: 10 }], paymentStatus: 'paid', payments: [{ amount: 11.6, method: 'Cheque' }] });
  const rep = await req('GET', `/cash-sessions/current`);
  out('N4 till expected cash (sold 11.60 cash + 11.60 cheque)', JSON.stringify({ expected: rep.d?.expectedCash ?? rep.d?.totals, cashSales: rep.d?.cashSales }));
  out('    ledger Cash on Hand', (await gl('cash')).toFixed(2));
  await req('POST', `/cash-sessions/${tid}/close`, { countedCash: 11.6 });
  const cl = (await db.query('SELECT expected_cash, variance FROM cash_sessions WHERE id=$1', [tid])).rows[0];
  out('    close: expected / variance', JSON.stringify(cl));

  // pay an invoice with store credit
  r = await req('POST', '/sales', { cart: [{ productId: P('pb'), quantity: 1, price: 10 }], customerId: `c-${RUN}`, paymentStatus: 'unpaid', dueDate: new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10), amountPaid: 0, payments: [] });
  const inv = r.d.transactionId; const sc0 = Number((await db.query('SELECT store_credit FROM customers WHERE id=$1', [`c-${RUN}`])).rows[0].store_credit); const scg = await gl('store_credit_payable');
  r = await req('POST', `/sales/${inv}/payments`, { amount: 11.6, method: 'store_credit' });
  out('N5 pay invoice w/ store credit -> status', r.s);
  out('    customer store_credit change / GL liability change', `${Number((await db.query('SELECT store_credit FROM customers WHERE id=$1', [`c-${RUN}`])).rows[0].store_credit) - sc0} / ${((await gl('store_credit_payable')) - scg).toFixed(2)}`);
  const health = (await req('GET', '/accounting/health')).d;
  out('health checks', (health.checks || []).map(c => `${c.key}:${c.difference}`).join(' '));
  out('health unbalancedEntries', health.unbalancedEntries);
} catch (e) { console.error('PROBE ERROR', e); }
finally { await cleanup(); await db.end(); }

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


  // 11. store-credit sale fully returned
  let r = await req('POST', '/sales', { cart: [{ productId: P('pa'), quantity: 2, price: 10 }], customerId: `c-${RUN}`, storeCreditUsed: 5, paymentStatus: 'paid', payments: [{ amount: 18.2, method: 'Cash' }] });
  const scSale = r.d.transactionId; const rev0 = await gl('sales_revenue'); const tax0 = await gl('sales_tax_payable');
  r = await req('POST', '/returns', { originalSaleId: scSale, returnedItems: [{ productId: P('pa'), quantity: 2, addToStock: true, reason: 'x', productName: 'A' }], refundMethod: 'cash' });
  out('G11 full return of 23.20 sale (5 in store credit)', `${r.s} refund=${r.d?.refundAmount}`);
  out('    revenue reversed / tax reversed (expect 20 / 3.20)', `${((await gl('sales_revenue')) - rev0).toFixed(2)} / ${((await gl('sales_tax_payable')) - tax0).toFixed(2)}`);

  // stock take with a sale during the count
  out('ST start', (await req('POST', '/stock-takes')).s);
  await req('POST', '/sales', { cart: [{ productId: P('pb'), quantity: 5, price: 7 }], paymentStatus: 'paid', payments: [{ amount: 40.6, method: 'Cash' }] });
  const physical = Number((await db.query('SELECT stock FROM products WHERE id=$1', [P('pb')])).rows[0].stock);
  await req('PUT', `/stock-takes/active/items/${P('pb')}`, { count: physical });
  const invS = await gl('inventory');
  out('    count = exact shelf qty after sale; finalize', (await req('POST', '/stock-takes/active/finalize')).s);
  out('    inventory GL change (expect 0)', ((await gl('inventory')) - invS).toFixed(2));

  // PO: receive at 3, then edit cost to 5
  const sup = `sup-${RUN}`; await db.query(`INSERT INTO suppliers (id,name,store_id) VALUES ($1,'Sup',$2)`, [sup, S]);
  r = await req('POST', '/purchase-orders', { supplierId: sup, supplierName: 'Sup', status: 'ordered', subtotal: 30, shippingCost: 0, tax: 0, total: 30, items: [{ productId: P('pb'), productName: 'B', sku: 'b', quantity: 10, costPrice: 3 }] });
  const po = r.d.id; out('PO create', r.s);
  out('    receive 10', (await req('POST', `/purchase-orders/${po}/receive`, [{ productId: P('pb'), quantity: 10 }])).s);
  const grA = await gl('gr_ir');
  r = await req('PUT', `/purchase-orders/${po}`, { supplierId: sup, supplierName: 'Sup', status: 'received', subtotal: 50, shippingCost: 0, tax: 0, total: 50, items: [{ productId: P('pb'), productName: 'B', sku: 'b', quantity: 10, costPrice: 5, receivedQuantity: 10 }] });
  out('    edit received PO cost 3->5', r.s);
  out('    GR/IR balance after (expect 0)', (await gl('gr_ir')).toFixed(2));
  const health = (await req('GET', '/accounting/health')).d;
  out('health checks', (health.checks || []).map(c => `${c.key}:${c.difference}`).join(' '));
  out('health unbalancedEntries', health.unbalancedEntries);
} catch (e) { console.error('PROBE ERROR', e); }
finally { await cleanup(); await db.end(); }

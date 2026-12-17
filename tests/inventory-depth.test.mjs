/**
 * Inventory depth: variants, batches + expiry (FEFO, write-off), transfers
 * between branches, and app-usage analytics.
 *
 *   API_URL=http://localhost:5000/api \
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   node tests/inventory-depth.test.mjs
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';
const RUN = Date.now().toString(36);
const PASSWORD = 'invdepth-pass-1';
const OWNER = `u-inv-own-${RUN}`, A = `s-inv-a-${RUN}`, B = `s-inv-b-${RUN}`;
const SUPER = `u-inv-sup-${RUN}`;
const CLERK = `u-inv-clk-${RUN}`, SMALL = `s-inv-small-${RUN}`, SMALL_OWNER = `u-inv-sml-${RUN}`;

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail && !ok ? ' | ' + detail : ''}`); };
const show = v => String(JSON.stringify(v) ?? v).slice(0, 200);
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.011;
const day = off => new Date(Date.now() + off * 86400000).toISOString().slice(0, 10);

const req = async (method, p, body, token) => {
    const r = await fetch(API + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
    return { status: r.status, data };
};

const db = new pg.Client({ connectionString: DATABASE_URL });
const stockOf = async (id) => Number((await db.query('SELECT stock FROM products WHERE id = $1', [id])).rows[0]?.stock);

const seed = async () => {
    const hash = bcrypt.hashSync(PASSWORD, 10);
    for (const [id, name, plan, owner] of [[A, `Main ${RUN}`, 'plan_enterprise', OWNER], [B, `Branch ${RUN}`, 'plan_enterprise', OWNER], [SMALL, `Small ${RUN}`, 'plan_basic', SMALL_OWNER]]) {
        await db.query(`INSERT INTO stores (id, name, status, subscription_status, subscription_plan, owner_id) VALUES ($1,$2,'active','active',$3,$4)`, [id, name, plan, owner]);
        await db.query(`INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit, prices_include_tax)
                        VALUES ($1,$2,0,'{"symbol":"K","code":"ZMW","position":"before"}',5,false,false)`, [id, name]);
    }
    await db.query(`INSERT INTO users (id,name,email,password_hash,role,current_store_id,is_verified) VALUES ($1,'Owner',$2,$3,'admin',$4,true)`, [OWNER, `${OWNER}@test.local`, hash, A]);
    await db.query(`INSERT INTO users (id,name,email,password_hash,role,current_store_id,is_verified) VALUES ($1,'Clerk',$2,$3,'staff',$4,true)`, [CLERK, `${CLERK}@test.local`, hash, B]);
    await db.query(`INSERT INTO users (id,name,email,password_hash,role,current_store_id,is_verified) VALUES ($1,'Small',$2,$3,'admin',$4,true)`, [SMALL_OWNER, `${SMALL_OWNER}@test.local`, hash, SMALL]);
    await db.query(`INSERT INTO users (id,name,email,password_hash,role,current_store_id,is_verified) VALUES ($1,'Super',$2,$3,'superadmin',NULL,true)`, [SUPER, `${SUPER}@test.local`, hash]);
};

const cleanup = async () => {
    const stores = [A, B, SMALL];
    for (const t of ['stock_transfer_items', 'stock_transfers', 'product_batches', 'app_usage_daily', 'sale_items', 'sales', 'journal_entries', 'accounts', 'audit_logs', 'products', 'store_settings']) {
        await db.query(`DELETE FROM ${t} WHERE store_id = ANY($1)`, [stores]).catch(() => {});
    }
    await db.query(`DELETE FROM users WHERE id = ANY($1)`, [[OWNER, CLERK, SMALL_OWNER, SUPER]]).catch(() => {});
    await db.query(`DELETE FROM stores WHERE id = ANY($1)`, [stores]).catch(() => {});
};

const login = async id => {
    const r = await req('POST', '/auth/login', { email: `${id}@test.local`, password: PASSWORD });
    if (!r.data?.token) throw new Error(`login ${id}: ${r.status} ${show(r.data)}`);
    return r.data.token;
};

const sell = (token, productId, quantity, price) => req('POST', '/sales', {
    cart: [{ productId, name: 'x', sku: '', price, quantity, stock: 0, returnedQuantity: 0 }],
    subtotal: price * quantity, tax: 0, total: price * quantity, discount: 0,
    refundStatus: 'none', paymentStatus: 'paid', amountPaid: price * quantity,
    payments: [{ id: String(Date.now() + Math.random()), amount: price * quantity, method: 'CASH', date: new Date().toISOString() }],
}, token);

const main = async () => {
    await db.connect();
    await cleanup();
    await seed();
    const own = await login(OWNER), clerk = await login(CLERK), small = await login(SMALL_OWNER);

    // ── Variants ──
    const v = await req('POST', '/inventory/variants', { name: 'T-shirt', options: { Size: ['S', 'M', 'L'], Colour: ['Red', 'Blue'] }, price: 120, costPrice: 60, skuBase: 'TSH' }, own);
    check('variants: 3 sizes × 2 colours make 6 products', v.status === 201 && v.data.created?.length === 6, show(v.data));
    const tshirtM = v.data.created?.find(p => p.name === 'T-shirt — M / Red');
    check('variants: each is a named product with its own SKU', !!tshirtM && tshirtM.sku === 'TSH-M-RED', show(v.data.created?.map(p => [p.name, p.sku])));
    const more = await req('POST', '/inventory/variants', { groupId: v.data.groupId, options: { Size: ['S', 'M', 'L', 'XL'], Colour: ['Red', 'Blue'] } }, own);
    check('variants: adding XL creates only the 2 new rows', more.status === 201 && more.data.created?.length === 2, show(more.data));
    const reprice = await req('PATCH', `/inventory/variants/${v.data.groupId}`, { price: 135 }, own);
    const group = await req('GET', `/inventory/variants/${v.data.groupId}`, null, own);
    check('variants: one price change reaches every size', reprice.data?.updated === 8 && group.data.every(p => near(p.price, 135)), show(reprice.data));
    const bad = await req('POST', '/inventory/variants', { name: 'X', options: {}, price: 10 }, own);
    check('variants: no options is refused', bad.status === 400);

    // ── Batches + FEFO ──
    const milk = `p-milk-${RUN}`;
    await db.query(`INSERT INTO products (id,name,sku,price,cost_price,stock,store_id,variants) VALUES ($1,'Milk 1L',$2,20,12,30,$3,'[]')`, [milk, `MILK-${RUN}`, A]);
    const b1 = await req('POST', '/inventory/batches', { productId: milk, quantity: 10, batchNo: 'LATE', expiryDate: day(40) }, own);
    const b2 = await req('POST', '/inventory/batches', { productId: milk, quantity: 12, batchNo: 'SOON', expiryDate: day(5) }, own);
    const b3 = await req('POST', '/inventory/batches', { productId: milk, quantity: 5, batchNo: 'GONE', expiryDate: day(-2) }, own);
    check('batches: label stock already on the shelf', [b1, b2, b3].every(r => r.status === 201), show([b1.data, b2.data, b3.data]));
    const over = await req('POST', '/inventory/batches', { productId: milk, quantity: 9, expiryDate: day(9) }, own);
    check('batches: cannot label more than the unbatched stock (3 left)', over.status === 409 && /3 unit/.test(over.data?.message), show(over.data));
    const pexp = (await db.query("SELECT to_char(expiry_date, 'YYYY-MM-DD') AS expiry_date, tracks_expiry FROM products WHERE id = $1", [milk])).rows[0];
    check('batches: product expiry = earliest open batch', pexp.tracks_expiry && pexp.expiry_date === day(-2), show(pexp));

    const s1 = await sell(own, milk, 7, 20);
    check('sale goes through', s1.status === 201 || s1.status === 200, show(s1.data));
    const after = await req('GET', `/inventory/batches?productId=${milk}`, null, own);
    const by = Object.fromEntries((after.data.batches || []).map(b => [b.batchNo, b.qtyRemaining]));
    check('FEFO: the expired batch went first, then the soonest', by.GONE === undefined && by.SOON === 10 && by.LATE === 10, show(by));

    const exp = await req('GET', '/inventory/expiring?days=30', null, own);
    check('expiring: SOON is listed as expiring, with its value', exp.data.expiringSoon?.some(i => i.batchNo === 'SOON' && i.quantity === 10 && near(i.valueAtCost, 120)), show(exp.data));

    // A count that lowers stock is caught up by the batches.
    await db.query('UPDATE products SET stock = 15 WHERE id = $1', [milk]);
    const trimmed = await req('GET', `/inventory/batches?productId=${milk}`, null, own);
    const sum = trimmed.data.batches.reduce((s, b) => s + b.qtyRemaining, 0);
    check('batches never claim more than the stock after a recount', near(sum, 15), show(trimmed.data));

    const soonId = trimmed.data.batches.find(b => b.batchNo === 'SOON')?.id;
    const before = await stockOf(milk);
    const wo = await req('POST', `/inventory/batches/${soonId}/write-off`, {}, own);
    check('write-off: stock goes down by the batch', wo.status === 200 && near(await stockOf(milk), before - wo.data.quantity), show(wo.data));
    const je = await db.query(`SELECT description FROM journal_entries WHERE store_id = $1 AND description LIKE 'Expired stock written off%'`, [A]);
    check('write-off: the loss is in the books', je.rowCount === 1);

    // ── Transfers ──
    const dests = await req('GET', '/inventory/transfers/destinations', null, own);
    check('transfers: the owner\'s other shop is a destination', dests.data?.some?.(d => d.id === B) && !dests.data.some(d => d.id === SMALL), show(dests.data));
    const sm = await req('GET', '/inventory/transfers/destinations', null, small);
    check('transfers: a plan without Branches is refused', sm.status === 402 || sm.status === 403, `${sm.status}`);

    const soap = `p-soap-${RUN}`;
    await db.query(`INSERT INTO products (id,name,sku,price,cost_price,stock,store_id,variants) VALUES ($1,'Soap',$2,15,8,50,$3,'[]')`, [soap, `SOAP-${RUN}`, A]);
    const tooMany = await req('POST', '/inventory/transfers', { toStoreId: B, items: [{ productId: soap, quantity: 60 }] }, own);
    check('transfers: cannot send more than in stock', tooMany.status === 409 && near(await stockOf(soap), 50), show(tooMany.data));
    const t = await req('POST', '/inventory/transfers', { toStoreId: B, items: [{ productId: soap, quantity: 20 }, { productId: milk, quantity: 6 }] }, own);
    check('transfers: dispatch takes stock out at once', t.status === 201 && near(await stockOf(soap), 30) && t.data.status === 'in_transit', show(t.data));
    check('transfers: expiring stock travels with its batch', t.data.items?.some(i => i.name === 'Milk 1L' && i.batchNo === 'LATE'), show(t.data.items));

    const incoming = await req('GET', '/inventory/transfers', null, clerk);
    check('transfers: the branch sees it coming in', incoming.data.incoming?.some(x => x.id === t.data.id), show(incoming.data));
    const soapLine = t.data.items.find(i => i.name === 'Soap');
    const rec = await req('POST', `/inventory/transfers/${t.data.id}/receive`, { items: [{ id: soapLine.id, receivedQuantity: 18 }] }, clerk);
    check('transfers: receive with a short count', rec.status === 200 && rec.data.status === 'received', show(rec.data));
    const bSoap = (await db.query(`SELECT stock, cost_price FROM products WHERE store_id = $1 AND sku = $2`, [B, `SOAP-${RUN}`])).rows[0];
    check('transfers: the branch gets what arrived (18), created with the same SKU and cost', bSoap && near(bSoap.stock, 18) && near(bSoap.cost_price, 8), show(bSoap));
    const bMilk = (await db.query(`SELECT p.id, p.tracks_expiry FROM products p WHERE store_id = $1 AND sku = $2`, [B, `MILK-${RUN}`])).rows[0];
    const bMilkBatch = (await db.query(`SELECT batch_no FROM product_batches WHERE store_id = $1 AND product_id = $2`, [B, bMilk?.id])).rows;
    check('transfers: the batch arrives in the branch', bMilk?.tracks_expiry && bMilkBatch.some(r => r.batch_no === 'LATE'), show(bMilkBatch));
    const again = await req('POST', `/inventory/transfers/${t.data.id}/receive`, {}, clerk);
    check('transfers: cannot be received twice', again.status === 409);
    const jA = await db.query(`SELECT 1 FROM journal_entries WHERE store_id = $1 AND description LIKE 'Stock sent to another branch%'`, [A]);
    const jB = await db.query(`SELECT 1 FROM journal_entries WHERE store_id = $1 AND description LIKE 'Stock received from another branch%'`, [B]);
    check('transfers: both shops\' books record it', jA.rowCount === 1 && jB.rowCount === 1);

    const t2 = await req('POST', '/inventory/transfers', { toStoreId: B, items: [{ productId: soap, quantity: 5 }] }, own);
    const cancel = await req('POST', `/inventory/transfers/${t2.data.id}/cancel`, {}, own);
    check('transfers: cancelling puts the stock back', cancel.status === 200 && near(await stockOf(soap), 30), show(cancel.data));
    const clerkCancel = await req('POST', `/inventory/transfers/${t.data.id}/cancel`, {}, clerk);
    check('transfers: the receiving shop cannot cancel', clerkCancel.status === 403 || clerkCancel.status === 404, `${clerkCancel.status}`);

    // ── Analytics ──
    for (const app of ['inv', 'inv', 'pos']) await req('POST', '/analytics/app-open', { app }, own);
    await req('POST', '/analytics/app-open', { app: '../etc' }, own);
    const rows = (await db.query(`SELECT app, opens FROM app_usage_daily WHERE store_id = $1 ORDER BY app`, [A])).rows;
    check('analytics: one counter per app and day, junk ignored', show(rows) === show([{ app: 'inv', opens: 2 }, { app: 'pos', opens: 1 }]), show(rows));
    const denied = await req('GET', '/superadmin/analytics/app-usage', null, own);
    check('analytics: the report is Super Admin only', denied.status === 403 || denied.status === 401, `${denied.status}`);
    const sup = await login(SUPER);
    const rep = await req('GET', '/superadmin/analytics/app-usage?days=7', null, sup);
    const invRow = rep.data?.apps?.find(a => a.app === 'inv');
    check('analytics: Super Admin sees shops per app', rep.status === 200 && invRow?.shops >= 1 && invRow?.opens >= 2 && rep.data.activeShops >= 1, show(rep.data));
};

main()
    .catch(e => { console.error(e); results.push({ name: 'crashed', ok: false }); })
    .finally(async () => {
        await cleanup().catch(() => {});
        await db.end().catch(() => {});
        const failed = results.filter(r => !r.ok).length;
        console.log(`\n${results.length - failed}/${results.length} passed`);
        process.exit(failed ? 1 : 0);
    });

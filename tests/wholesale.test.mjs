/**
 * Selling wholesale, end to end: what is saved, what a cashier may charge
 * without a manager, and what the books and a refund make of a carton.
 *
 *   API_URL=http://localhost:5000/api \
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   node tests/wholesale.test.mjs
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';
const RUN = Date.now().toString(36);
const PASSWORD = 'wholesale-pass-1';
const STORE = `s-ws-${RUN}`, OWNER = `u-ws-own-${RUN}`, CLERK = `u-ws-clk-${RUN}`;

const results = [];
const show = v => String(JSON.stringify(v) ?? v).slice(0, 220);
const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${ok ? '' : ' | ' + show(detail)}`); };
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.006;
const db = new pg.Client({ connectionString: DATABASE_URL });

const req = async (method, p, body, token) => {
    const r = await fetch(API + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
    return { status: r.status, data };
};
const login = async id => {
    const r = await req('POST', '/auth/login', { email: `${id}@test.local`, password: PASSWORD });
    if (!r.data?.token) throw new Error(`login ${id}: ${r.status} ${show(r.data)}`);
    return r.data.token;
};
const sell = (token, product, quantity, price, extra = {}) => {
    const total = Math.round(price * quantity * 100) / 100;
    return req('POST', '/sales', {
        cart: [{ productId: product.id, name: product.name, sku: product.sku, price, quantity, stock: 0, returnedQuantity: 0, soldAs: extra.soldAs }],
        subtotal: total, tax: 0, total, discount: 0, refundStatus: 'none', paymentStatus: 'paid', amountPaid: total,
        customerId: extra.customerId,
        payments: [{ id: `${Date.now()}${Math.random()}`, amount: total, method: 'CASH', date: new Date().toISOString() }],
    }, token);
};

const main = async () => {
    await db.connect();
    const hash = bcrypt.hashSync(PASSWORD, 8);
    await db.query(`INSERT INTO stores (id, name, status, subscription_status, subscription_plan, owner_id) VALUES ($1,$2,'active','active','plan_enterprise',$3)`, [STORE, STORE, OWNER]);
    await db.query(`INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit, prices_include_tax, override_thresholds)
                    VALUES ($1,$1,0,'{"symbol":"K","code":"ZMW","position":"before"}',5,false,false,'{"discountPercent":5}')`, [STORE]);
    for (const [id, role] of [[OWNER, 'admin'], [CLERK, 'staff']]) {
        await db.query(`INSERT INTO users (id,name,email,password_hash,role,current_store_id,is_verified) VALUES ($1,$1,$2,$3,$4,$5,true)`, [id, `${id}@test.local`, hash, role, STORE]);
    }
    const own = await login(OWNER), clerk = await login(CLERK);

    // ── What is saved ──
    const made = await req('POST', '/products', {
        name: 'Soap', sku: `SOAP-${RUN}`, price: 20, costPrice: 15, stock: 1000, cartonPrice: 360, unitsPerCarton: 24,
        wholesalePrice: 18, priceTiers: [{ minQty: 12, price: 17.5 }], sellPacks: [{ name: 'Carton', units: 24, price: 400, barcode: `CTN-${RUN}` }],
    }, own);
    const soap = made.data;
    check('product: wholesale price, breaks and packs are saved', made.status === 201 && soap.wholesalePrice === 18 && soap.priceTiers?.[0]?.price === 17.5 && soap.sellPacks?.[0]?.units === 24, made);
    const partial = await req('PUT', `/products/${soap.id}`, { name: 'Soap bar' }, own);
    check('product: an app that does not know the fields leaves them alone', partial.data.wholesalePrice === 18 && partial.data.priceTiers?.length === 1 && partial.data.sellPacks?.length === 1, partial);
    const dup = await req('POST', '/products', { name: 'Other', sku: `OTH-${RUN}`, price: 5, sellPacks: [{ name: 'Box', units: 6, price: 25, barcode: `CTN-${RUN}` }] }, own);
    check('product: a pack barcode cannot be on two products', dup.status === 409, dup);
    const plain = (await req('POST', '/products', { name: 'Matches', sku: `MAT-${RUN}`, price: 5, costPrice: 2, stock: 50, wholesalePrice: 4 }, own)).data;
    const cleared = await req('PUT', `/products/${plain.id}`, { wholesalePrice: '', priceTiers: '[]', sellPacks: '[]' }, own);
    check('product: sending a field empty clears it', cleared.status === 200 && cleared.data.wholesalePrice === null, cleared);

    // ── The one-screen price list ──
    const many = await req('PATCH', '/products/wholesale', { items: [
        { id: plain.id, wholesalePrice: 4.5, sellPacks: [{ name: 'Carton', units: 10, price: 42 }] },
        { id: soap.id, wholesalePrice: 18 },
    ] }, own);
    const byId = Object.fromEntries((Array.isArray(many.data) ? many.data : []).map(p => [p.id, p]));
    check('price list: saves many products at once', many.status === 200 && byId[plain.id]?.wholesalePrice === 4.5 && byId[plain.id]?.sellPacks?.[0]?.price === 42, many);
    check('price list: a field left out is left alone', byId[soap.id]?.sellPacks?.[0]?.barcode === `CTN-${RUN}` && byId[soap.id]?.priceTiers?.length === 1, byId[soap.id]);
    const half = await req('PATCH', '/products/wholesale', { items: [{ id: plain.id, wholesalePrice: 1 }, { id: 'not-here', wholesalePrice: 1 }] }, own);
    const afterHalf = Number((await db.query('SELECT wholesale_price FROM products WHERE id=$1', [plain.id])).rows[0].wholesale_price);
    check('price list: one missing product means nothing is saved', half.status === 404 && afterHalf === 4.5, [half, afterHalf]);
    const codeClash = await req('PATCH', '/products/wholesale', { items: [{ id: plain.id, sellPacks: [{ name: 'Box', units: 6, price: 25, barcode: `CTN-${RUN}` }] }] }, own);
    check('price list: cannot take another product\'s pack barcode', codeClash.status === 409, codeClash);
    const clerkList = await req('PATCH', '/products/wholesale', { items: [{ id: plain.id, wholesalePrice: 1 }] }, clerk);
    check('price list: a cashier cannot change it', clerkList.status === 403, clerkList);
    const wiped = await req('PATCH', '/products/wholesale', { items: [{ id: plain.id, wholesalePrice: '', sellPacks: [] }] }, own);
    check('price list: an emptied box clears the price', wiped.status === 200 && wiped.data[0]?.wholesalePrice === null && !wiped.data[0]?.sellPacks?.length, wiped);

    const buyer = (await req('POST', '/customers', { name: 'Tuntemba', phone: '0977000001', isWholesale: true }, own)).data;
    const walkin = (await req('POST', '/customers', { name: 'Jane', phone: '0977000002' }, own)).data;
    check('customer: marked as a wholesale buyer', buyer.isWholesale === true && walkin.isWholesale === false, [buyer, walkin]);
    const renamed = await req('PUT', `/customers/${buyer.id}`, { name: 'Tuntemba Ltd' }, own);
    check('customer: renaming one keeps them wholesale', renamed.data.isWholesale === true, renamed);
    const sneaky = await req('POST', '/customers', { name: 'Friend', phone: '0977000003', isWholesale: true }, clerk);
    check('customer: a cashier cannot make someone a wholesale buyer', sneaky.status === 403, sneaky);

    // ── Switch off: only the shelf price stands ──
    const off = await sell(clerk, soap, 5, 18, { customerId: buyer.id });
    check('switch off: the wholesale price needs a manager', off.status === 403 && off.data.requiresOverride === 'discount', off);
    const atCost = await sell(clerk, soap, 5, 15);
    check('a cashier cannot sell at the supplier carton cost without a manager', atCost.status === 403, atCost);

    const settings = (await req('GET', '/settings', null, own)).data;
    const on = await req('PUT', '/settings', { ...settings, wholesaleEnabled: true }, own);
    const { wholesaleEnabled, ...older } = on.data;
    const kept = await req('PUT', '/settings', older, own);
    check('settings: the switch turns on, and an older screen does not turn it off', wholesaleEnabled === true && kept.data.wholesaleEnabled === true, [on.status, kept.status]);

    check('settings: an empty TPIN stays empty, not the word null', kept.data.tpin == null && kept.data.businessTagline == null, [kept.data.tpin, kept.data.businessTagline]);

    // ── What a cashier may charge ──
    const ws = await sell(clerk, soap, 5, 18, { customerId: buyer.id });
    check('a wholesale buyer gets the wholesale price with no manager', ws.status === 201 && near(ws.data.total, 90), ws);
    const rt = await sell(clerk, soap, 5, 18, { customerId: walkin.id });
    check('a retail customer does not', rt.status === 403, rt);
    const brk = await sell(clerk, soap, 12, 17.5);
    check('a quantity break is open to a walk-in', brk.status === 201 && near(brk.data.total, 210), brk);
    const short = await sell(clerk, soap, 11, 17.5);
    check('one unit short of the break needs a manager', short.status === 403, short);
    const still = await sell(clerk, soap, 5, 15);
    check('cost price still needs a manager with wholesale on', still.status === 403, still);

    // ── A carton, through the books and back ──
    const unit = Math.round(1287.5 / 77 * 1e6) / 1e6;
    const stockBefore = Number((await db.query('SELECT stock FROM products WHERE id=$1', [soap.id])).rows[0].stock);
    const ctn = await sell(clerk, soap, 77, unit, { soldAs: '3 × Carton (24) + 5' });
    check('3 cartons and 5 loose: K1,287.50', ctn.status === 201 && near(ctn.data.total, 1287.5), ctn);
    const stockAfter = Number((await db.query('SELECT stock FROM products WHERE id=$1', [soap.id])).rows[0].stock);
    check('stock falls by 77 units', near(stockBefore - stockAfter, 77), [stockBefore, stockAfter]);
    const id = ctn.data.transactionId;
    const line = (await db.query('SELECT quantity * price_at_sale AS value, sold_as FROM sale_items WHERE sale_id=$1', [id])).rows[0];
    check('the stored line comes back to exactly what was charged', near(line.value, 1287.5) && line.sold_as === '3 × Carton (24) + 5', line);
    const listed = (await req('GET', `/sales?limit=20`, null, own)).data;
    const seen = (listed.items || listed).find(s => s.transactionId === id);
    check('sales history shows it was sold by the carton', seen?.cart?.[0]?.soldAs === '3 × Carton (24) + 5', seen?.cart);
    const gl = (await db.query(`SELECT COALESCE(SUM(CASE WHEN l.type='debit' THEN l.amount ELSE -l.amount END),0) AS diff, COUNT(*)::int AS n
                                  FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id WHERE e.store_id=$1 AND e.source_id=$2`, [STORE, id])).rows[0];
    check('the books balance for the sale', gl.n > 0 && near(gl.diff, 0), gl);
    const ret = await req('POST', '/returns', {
        originalSaleId: id, returnedItems: [{ productId: soap.id, productName: 'Soap', quantity: 77, reason: 'Damaged', addToStock: true }],
        refundAmount: 1287.5, refundMethod: 'CASH',
    }, own);
    check('returning it all refunds exactly K1,287.50', ret.status === 201 && near(ret.data.refundAmount, 1287.5), ret);
};

main().catch(e => { console.error(e); results.push(false); }).finally(async () => {
    for (const t of ['returns', 'payments', 'sale_items', 'sales', 'journal_entries', 'stock_adjustments', 'products', 'customers', 'accounts', 'audit_logs', 'notifications', 'store_settings']) {
        await db.query(`DELETE FROM ${t} WHERE store_id = $1`, [STORE]).catch(() => {});
    }
    await db.query('DELETE FROM users WHERE id = ANY($1)', [[OWNER, CLERK]]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = $1', [STORE]).catch(() => {});
    await db.end();
    const bad = results.filter(r => !r).length;
    console.log(`\n${results.length - bad}/${results.length} passed`);
    process.exit(bad ? 1 : 0);
});

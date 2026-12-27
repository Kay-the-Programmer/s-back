/**
 * What a made-to-order item costs the books (2026-12-03), end to end.
 *
 * A restaurant dish and a room night are sold without any stock moving: they
 * are products so the till can ring them and the books can post them, but
 * there is no shelf and nothing to count. The sale used to credit the
 * Inventory account for their cost anyway, so every plate served drained the
 * balance sheet by a cost the stock records never gave up — and the Accounting
 * health check went red and stayed red, correctly, with nothing an owner could
 * do about it.
 *
 * The rule this suite pins down:
 *
 *   Inventory, the account, holds the cost of exactly the goods the stock
 *   counter counts. Nothing else goes in it and nothing else comes out.
 *
 * So a line that holds no stock carries no cost of sale — not in the journal,
 * and not in `sale_items.cost_at_sale`, which is what every report reads, so
 * the ledger and the reports cannot disagree about what a dish cost. Its real
 * cost reaches the books where it is incurred: the ingredients are bought.
 *
 * Self-contained: seeds a throwaway store and user, and removes them after.
 *   node tests/untracked-cost.test.mjs
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';

const RUN = `untracked-${Date.now()}`;
const STORE_ID = `store-${RUN}`;
const USER_ID = `user-${RUN}`;
const SUPPLIER_ID = `sup-${RUN}`;
const EMAIL = `${RUN}@test.local`;
const PASSWORD = 'untracked-password-1';

const results = [];
const check = (name, ok, detail = '') => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}`);
};
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.006;
const pad = (n) => String(n).padStart(2, '0');
const day = (offset = 0) => { const d = new Date(Date.now() + offset * 86400000); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

const req = async (method, path, body, headers = {}) => {
    const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
};

const db = new pg.Client({ connectionString: DATABASE_URL });

const seed = async () => {
    const hash = bcrypt.hashSync(PASSWORD, 10);
    await db.query(`INSERT INTO stores (id, name, status, subscription_status) VALUES ($1, $2, 'active', 'active')`, [STORE_ID, `Untracked ${RUN}`]);
    await db.query(`INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified) VALUES ($1, 'Kitchen Owner', $2, $3, 'admin', $4, true)`, [USER_ID, EMAIL, hash, STORE_ID]);
    // No tax, so every figure below is the cost arithmetic and nothing else.
    // Capabilities granted by name rather than by tier: what a tier includes is
    // a Super Admin decision, and a correctness suite should not start failing
    // because somebody repriced a plan.
    await db.query(
        `INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit, is_online_store_enabled, enabled_modules)
         VALUES ($1, 'Kitchen', 0, '{"symbol":"K","code":"ZMW","position":"before"}', 5, false, false, ARRAY['books'])`, [STORE_ID]);
    await db.query(`INSERT INTO suppliers (id, name, store_id) VALUES ($1, 'Soweto Market', $2)`, [SUPPLIER_ID, STORE_ID]);
};

const cleanup = async () => {
    const { rows } = await db.query(`SELECT table_name FROM information_schema.columns WHERE column_name = 'store_id' AND table_schema = 'public'`);
    for (let pass = 0; pass < 4; pass++) {
        for (const { table_name } of rows) {
            if (table_name === 'stores') continue;
            await db.query(`DELETE FROM "${table_name}" WHERE store_id = $1`, [STORE_ID]).catch(() => {});
        }
    }
    await db.query('DELETE FROM users WHERE id = $1', [USER_ID]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = $1', [STORE_ID]).catch(() => {});
};

const main = async () => {
    await db.connect();
    await seed();
    try {
        const login = await req('POST', '/auth/login', { email: EMAIL, password: PASSWORD });
        if (!login.data?.token) throw new Error(`login failed: ${login.status} ${JSON.stringify(login.data)}`);
        const H = { Authorization: `Bearer ${login.data.token}` };

        const accounts = async () => (await req('GET', '/accounting/accounts', null, H)).data;
        const bySub = (list, sub) => list.find(a => a.subType === sub);
        const bal = (list, sub) => Number(bySub(list, sub)?.balance || 0);
        const stockOf = async (id) =>
            Number((await db.query('SELECT stock FROM products WHERE id = $1', [id])).rows[0]?.stock || 0);

        // ── two products: one you count, one you cook ──────────────────────
        const beer = await req('POST', '/products', {
            name: 'Mosi Lager 375ml', sku: `B-${RUN}`, price: 30, costPrice: 18,
            stock: 0, trackStock: true, status: 'active', unitOfMeasure: 'unit', imageUrls: [],
        }, H);
        const nshima = await req('POST', '/products', {
            name: 'Beef Stew & Nshima', sku: `N-${RUN}`, price: 45, costPrice: 20,
            stock: 0, trackStock: false, status: 'active', unitOfMeasure: 'unit', imageUrls: [],
        }, H);
        check('both products created', beer.status === 201 && nshima.status === 201,
            `beer=${beer.status} nshima=${nshima.status} ${JSON.stringify(nshima.data).slice(0, 140)}`);
        const BEER = beer.data?.id;
        const NSHIMA = nshima.data?.id;
        check('the dish is saved as made-to-order', nshima.data?.trackStock === false, `trackStock=${nshima.data?.trackStock}`);

        // ── a dish is not bought (item kinds, 2026-12-18) ──────────────────
        // It used to be allowed onto an order and expensed on arrival. Now a
        // dish cannot be ordered at all: what is bought is its ingredients
        // (as stock of kind `ingredient`) or a kitchen expense. See
        // tests/item-kinds.test.mjs for where that cost lands.
        const dishPo = await req('POST', '/purchase-orders', {
            supplierId: SUPPLIER_ID, supplierName: 'Soweto Market', status: 'ordered',
            items: [{ productId: NSHIMA, productName: 'Beef Stew & Nshima', sku: 'N', quantity: 10, costPrice: 20, receivedQuantity: 0 }],
            createdAt: new Date().toISOString(), orderedAt: new Date().toISOString(), shippingCost: 0, tax: 0,
        }, H);
        check('a dish cannot be put on a purchase order', dishPo.status === 409 && dishPo.data?.code === 'ITEM_NOT_PURCHASABLE',
            `status=${dishPo.status}`);

        // ── receiving: the beer becomes stock ──────────────────────────────
        const po = await req('POST', '/purchase-orders', {
            id: `new_${Date.now()}`, poNumber: 'PO-1', supplierId: SUPPLIER_ID, supplierName: 'Soweto Market', status: 'ordered',
            items: [
                { productId: BEER, productName: 'Mosi Lager 375ml', sku: 'B', quantity: 10, costPrice: 18, receivedQuantity: 0 },
            ],
            createdAt: new Date().toISOString(), orderedAt: new Date().toISOString(),
            subtotal: 180, shippingCost: 0, tax: 0, total: 180,
        }, H);
        const rcv = await req('POST', `/purchase-orders/${po.data?.id}/receive`, [
            { productId: BEER, quantity: 10 },
        ], H);
        check('the order is received', rcv.status === 200, `po=${po.status} receive=${rcv.status} ${JSON.stringify(rcv.data).slice(0, 140)}`);

        let acc = await accounts();
        check('only the beer is in Inventory (10 × 18)', near(bal(acc, 'inventory'), 180), `inventory=${bal(acc, 'inventory')}`);
        check('nothing reaches cost of sales on receipt', near(bal(acc, 'cogs'), 0), `cogs=${bal(acc, 'cogs')}`);
        check('the beer’s stock went up to 10', (await stockOf(BEER)) === 10, `stock=${await stockOf(BEER)}`);
        check('the dish holds no stock to go up', (await stockOf(NSHIMA)) === 0, `stock=${await stockOf(NSHIMA)}`);

        // ── selling the beer: the ordinary stock case, unchanged ───────────
        const beerSale = await req('POST', '/sales', {
            cart: [{ productId: BEER, name: 'Mosi Lager 375ml', price: 30, quantity: 1 }],
            subtotal: 30, discount: 0, tax: 0, total: 30,
            paymentStatus: 'paid', amountPaid: 30, storeCreditUsed: 0,
            payments: [{ amount: 30, method: 'Cash' }],
        }, H);
        check('the beer sells', beerSale.status === 201, `status=${beerSale.status}`);
        acc = await accounts();
        check('the beer relieves Inventory (180 − 18)', near(bal(acc, 'inventory'), 162), `inventory=${bal(acc, 'inventory')}`);
        check('…and adds its 18 to cost of sales', near(bal(acc, 'cogs'), 18), `cogs=${bal(acc, 'cogs')}`);
        check('the beer’s stock came down to 9', (await stockOf(BEER)) === 9, `stock=${await stockOf(BEER)}`);

        // ── selling the dish: revenue yes, inventory no ────────────────────
        const dishSale = await req('POST', '/sales', {
            cart: [{ productId: NSHIMA, name: 'Beef Stew & Nshima', price: 45, quantity: 2 }],
            subtotal: 90, discount: 0, tax: 0, total: 90,
            paymentStatus: 'paid', amountPaid: 90, storeCreditUsed: 0,
            payments: [{ amount: 90, method: 'Cash' }],
        }, H);
        check('the dish sells', dishSale.status === 201, `status=${dishSale.status} ${JSON.stringify(dishSale.data).slice(0, 140)}`);
        acc = await accounts();
        check('the dish does not touch Inventory', near(bal(acc, 'inventory'), 162), `inventory=${bal(acc, 'inventory')}`);
        check('…and posts no cost of sales of its own', near(bal(acc, 'cogs'), 18), `cogs=${bal(acc, 'cogs')}`);
        check('the dish’s revenue is recognised in full (30 + 90)', near(bal(acc, 'sales_revenue'), 120), `revenue=${bal(acc, 'sales_revenue')}`);

        // ── the one number every report reads ─────────────────────────────
        const lines = (await db.query(
            `SELECT product_id, cost_at_sale FROM sale_items WHERE store_id = $1 ORDER BY product_id`, [STORE_ID],
        )).rows;
        const dishLine = lines.find(l => l.product_id === NSHIMA);
        const beerLine = lines.find(l => l.product_id === BEER);
        check('the dish’s line records no cost at sale', near(dishLine?.cost_at_sale, 0), `cost_at_sale=${dishLine?.cost_at_sale}`);
        check('the beer’s line still records its 18', near(beerLine?.cost_at_sale, 18), `cost_at_sale=${beerLine?.cost_at_sale}`);

        // ── the records and the ledger agree ──────────────────────────────
        const sum = (await req('GET', `/accounting/summary?startDate=${day(-1)}&endDate=${day()}`, null, H)).data;
        check('reported revenue is 120', near(sum?.period?.revenue, 120), `revenue=${sum?.period?.revenue}`);
        check('reported cost of sales is the 18 of stock sold', near(sum?.period?.cogs, 18), `cogs=${sum?.period?.cogs}`);
        check('reported gross profit is 102', near(sum?.period?.grossProfit, 102), `gross=${sum?.period?.grossProfit}`);

        const health = (await req('GET', '/accounting/health', null, H)).data;
        const stock = health?.checks?.find(c => c.key === 'inventory');
        check('health: stock records match the Inventory account', stock?.ok === true, `records=${stock?.records} ledger=${stock?.ledger}`);
        check('stock on hand is valued at 162 (9 beers)', near(stock?.records, 162), `value=${stock?.records}`);
        check('books health: every check agrees', health?.allOk === true,
            JSON.stringify(health?.checks?.filter(c => !c.ok)));

        const st = (await req('GET', `/accounting/statements?from=${day(-1)}&to=${day()}&asOf=${day()}`, null, H)).data;
        check('the balance sheet balances', st?.balanceSheet?.balanced === true, `diff=${st?.balanceSheet?.difference}`);
        check('the trial balance balances', st?.trialBalance?.balanced === true,
            `${st?.trialBalance?.totalDebit} / ${st?.trialBalance?.totalCredit}`);
        check('the ledger’s cost of sales is the 18 really incurred', near(st?.profitAndLoss?.totalCogs, 18),
            `cogs=${st?.profitAndLoss?.totalCogs}`);

        // ── the dashboard a shop actually looks at ────────────────────────
        const dash = (await req('GET', `/reports/dashboard?startDate=${day(-1)}&endDate=${day()}`, null, H)).data;
        const dashCogs = Number(dash?.sales?.totalCogs ?? NaN);
        check('the sales dashboard agrees with the summary on cost', near(dashCogs, 18), `cogs=${dashCogs}`);

        // ── sending a dish back takes nothing out of stock ────────────────
        const back = await req('POST', '/returns', {
            originalSaleId: dishSale.data?.transactionId || dishSale.data?.id,
            refundAmount: 45,
            refundMethod: 'Cash',
            returnedItems: [
                { productId: NSHIMA, productName: 'Beef Stew & Nshima', quantity: 1, reason: 'Sent back', addToStock: true },
            ],
        }, H);
        check('the dish can be sent back', back.status === 201 || back.status === 200, `status=${back.status} ${JSON.stringify(back.data).slice(0, 140)}`);
        acc = await accounts();
        check('sending it back puts nothing into Inventory', near(bal(acc, 'inventory'), 162), `inventory=${bal(acc, 'inventory')}`);
        check('…and the dish still holds no stock', (await stockOf(NSHIMA)) === 0, `stock=${await stockOf(NSHIMA)}`);
        const after = (await req('GET', '/accounting/health', null, H)).data;
        check('books health still agrees after the return', after?.allOk === true,
            JSON.stringify(after?.checks?.filter(c => !c.ok)));
    } finally {
        await cleanup();
        await db.end();
    }

    const failed = results.filter(r => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
    if (failed.length) { console.log('Failed:'); failed.forEach(f => console.log(`  - ${f.name}`)); process.exit(1); }
};

main().catch(async (err) => {
    console.error('FATAL', err);
    try { await cleanup(); await db.end(); } catch { /* ignore */ }
    process.exit(1);
});

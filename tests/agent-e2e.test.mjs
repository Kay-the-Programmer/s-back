/**
 * The deterministic agent, end to end.
 *
 * The pure suite (tests/agent.test.mjs) proves the rules and the routing. This
 * one proves the parts only a real request can: the premium gate, the
 * permission filter, that a plan cannot be applied twice or tampered with, that
 * a manager's PIN is genuinely required where the plan says so, and — the claim
 * the whole design rests on — that asking the same question twice against the
 * same `asOf` returns a byte-identical answer.
 *
 * Every assertion reads what a CLIENT receives, not the row a handler wrote: a
 * rule enforced only in the database is not enforced.
 *
 * Usage:
 *   API_URL=http://localhost:5000/api \
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   node tests/agent-e2e.test.mjs
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';

const RUN = `ag-${Date.now()}`;
const STORE = `store-${RUN}`;
const FREE_STORE = `storefree-${RUN}`;
const OWNER = `owner-${RUN}`;
const CASHIER = `cash-${RUN}`;
const FREE_OWNER = `freeowner-${RUN}`;
const PASSWORD = 'agent-password-1';
const PIN = '246813';

const P_LOW = `p-low-${RUN}`;
const P_DEAD = `p-dead-${RUN}`;
const P_EXPIRING = `p-exp-${RUN}`;
const P_DUP_A = `p-dupa-${RUN}`;
const P_DUP_B = `p-dupb-${RUN}`;
const P_PRICEY = `p-pricey-${RUN}`;
const P_OTHER_STORE = `p-other-${RUN}`;

const USERS = [OWNER, CASHIER, FREE_OWNER];
const STORES = [STORE, FREE_STORE];

const results = [];
const check = (name, ok, detail = '') => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}`);
};

const req = async (method, path, body, headers = {}) => {
    const r = await fetch(API + path, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
};

const db = new pg.Client({ connectionString: DATABASE_URL });

const cleanup = async () => {
    for (const s of STORES) {
        for (const sql of [
            'DELETE FROM agent_runs WHERE store_id = $1',
            'DELETE FROM override_authorizations WHERE store_id = $1',
            'DELETE FROM purchase_order_items WHERE store_id = $1',
            'DELETE FROM purchase_orders WHERE store_id = $1',
            'DELETE FROM payments WHERE store_id = $1',
            'DELETE FROM sale_items WHERE store_id = $1',
            'DELETE FROM sales WHERE store_id = $1',
            'DELETE FROM stock_take_items WHERE store_id = $1',
            'DELETE FROM stock_takes WHERE store_id = $1',
            'DELETE FROM cash_movements WHERE store_id = $1',
            'DELETE FROM cash_sessions WHERE store_id = $1',
            'DELETE FROM journal_entry_lines WHERE store_id = $1',
            'DELETE FROM journal_entries WHERE store_id = $1',
            'DELETE FROM audit_logs WHERE store_id = $1',
            'DELETE FROM products WHERE store_id = $1',
            'DELETE FROM customers WHERE store_id = $1',
            'DELETE FROM suppliers WHERE store_id = $1',
            'DELETE FROM accounts WHERE store_id = $1',
            'DELETE FROM store_settings WHERE store_id = $1',
        ]) await db.query(sql, [s]).catch(() => {});
    }
    await db.query('DELETE FROM audit_logs WHERE user_id = ANY($1)', [USERS]).catch(() => {});
    await db.query('UPDATE users SET current_store_id = NULL WHERE id = ANY($1)', [USERS]).catch(() => {});
    await db.query('DELETE FROM users WHERE id = ANY($1)', [USERS]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = ANY($1)', [STORES]).catch(() => {});
};

const run = async () => {
    await db.connect();
    await cleanup();

    const endsAt = new Date(Date.now() + 30 * 86400000).toISOString();
    await db.query(
        `INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at, owner_id)
         VALUES ($1, $2, 'active', 'active', 'plan_pro', $3, $4)`,
        [STORE, `Agent Shop ${RUN}`, endsAt, OWNER],
    );
    // A shop whose trial ran out past its grace, which is what an unpaid shop
    // actually looks like. Its owner must get nothing from the agent.
    //
    // The agent's own 402 (MODULES.AI_ASSISTANT) cannot be the thing under test
    // here: the catalogue marks the assistant included on every tier
    // (catalog_modules.ai_assistant.is_core), so for a shop in good standing
    // that gate is open by design and only a Super Admin unticking it would
    // close it. Proving that would mean editing the shared catalogue row mid
    // test, which would gate the assistant for every other store if cleanup
    // ever failed. What is asserted instead is the line that does the work in
    // production: no money, no agent.
    const lapsed = new Date(Date.now() - 10 * 86400000).toISOString();
    await db.query(
        `INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at, owner_id)
         VALUES ($1, $2, 'active', 'trial', NULL, $3, $4)`,
        [FREE_STORE, `Lapsed Shop ${RUN}`, lapsed, FREE_OWNER],
    );

    const hash = await bcrypt.hash(PASSWORD, 10);
    const pinHash = await bcrypt.hash(PIN, 10);
    for (const [id, name, role, store, pin] of [
        [OWNER, 'Agent Owner', 'admin', STORE, pinHash],
        [CASHIER, 'Agent Cashier', 'staff', STORE, null],
        [FREE_OWNER, 'Lapsed Shop Owner', 'admin', FREE_STORE, null],
    ]) {
        await db.query(
            `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified, manager_pin_hash)
             VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7)`,
            [id, name, `${id}@test.local`, hash, role, store, pin],
        );
    }

    for (const s of STORES) {
        await db.query(
            `INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit)
             VALUES ($1, $2, 16, '{"symbol":"K","code":"ZMW","position":"before"}'::jsonb, 5, TRUE)`,
            [s, `Shop ${s}`],
        );
    }
    // Thresholds the rules judge by, set explicitly so the assertions below are
    // about the agent and not about what the defaults happen to be.
    await db.query(
        `UPDATE store_settings
            SET agent_policy = '{"deadStockDays":60,"expiryWarningDays":30,"stockAdjustmentValueLimit":500,"cashVarianceTolerance":2}'::jsonb,
                override_thresholds = '{"payOutAmount":100}'::jsonb
          WHERE store_id = $1`,
        [STORE],
    );

    const supplier = `sup-${RUN}`;
    await db.query(
        `INSERT INTO suppliers (id, name, store_id) VALUES ($1, 'Agent Supplier', $2)`,
        [supplier, STORE],
    );

    const longAgo = new Date(Date.now() - 400 * 86400000).toISOString();
    const soon = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
    await db.query(
        `INSERT INTO products (id, name, sku, price, cost_price, stock, status, reorder_point, store_id, supplier_id, created_at, expiry_date, barcode)
         VALUES
            ($1, 'Nearly Out',   $2, 40,  25,   2, 'active', 10, $8, $9,  $10, NULL, NULL),
            ($3, 'Never Moves',  $4, 80,  50,  12, 'active', NULL, $8, NULL, $10, NULL, NULL),
            ($5, 'Milk Crate',   $6, 60,  30,   8, 'active', NULL, $8, NULL, $10, $11,  NULL),
            ($7, 'Pricey Thing', $12, 4000, 1000, 10, 'active', NULL, $8, NULL, $10, NULL, NULL)`,
        [P_LOW, `SKU-LOW-${RUN}`, P_DEAD, `SKU-DEAD-${RUN}`, P_EXPIRING, `SKU-EXP-${RUN}`, P_PRICEY,
            STORE, supplier, longAgo, soon, `SKU-PRICEY-${RUN}`],
    );
    // One product entered twice. The barcodes differ by a stray space, which is
    // exactly the collision uidx_products_store_barcode cannot see and the shop
    // floor cannot tell apart — the duplicate rule's strongest ground.
    await db.query(
        `INSERT INTO products (id, name, sku, price, cost_price, stock, status, store_id, created_at, barcode)
         VALUES ($1, 'Twin Pack', $2, 10, 5, 4, 'active', $5, $6, '55500111'),
                ($3, 'twin  pack', $4, 10, 5, 3, 'active', $5, $6, ' 55500111')`,
        [P_DUP_A, `SKU-DUPA-${RUN}`, P_DUP_B, `SKU-DUPB-${RUN}`, STORE, longAgo],
    );
    // A product in the OTHER shop, which must never appear in this shop's answers.
    await db.query(
        `INSERT INTO products (id, name, sku, price, cost_price, stock, status, reorder_point, store_id, created_at)
         VALUES ($1, 'Other Shop Item', $2, 10, 5, 0, 'active', 50, $3, NOW())`,
        [P_OTHER_STORE, `SKU-OTHER-${RUN}`, FREE_STORE],
    );

    // Two identical sales to one customer, seconds apart — a double submission.
    const customer = `cust-${RUN}`;
    await db.query(`INSERT INTO customers (id, name, phone, store_id) VALUES ($1, 'Agent Customer', '0970000001', $2)`, [customer, STORE]);
    // Three hours ago, but never before midnight: the questions below ask about
    // "today", so before 03:00 these landed on yesterday and the suite failed.
    const midnight = new Date(`${new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lusaka' }).format(new Date())}T00:00:00+02:00`);
    const base = new Date(Math.max(Date.now() - 3 * 3600000, midnight.getTime()));
    for (const [i, offsetSec] of [[1, 0], [2, 20]]) {
        const id = `S-DUP${i}-${RUN}`;
        const ts = new Date(base.getTime() + offsetSec * 1000).toISOString();
        await db.query(
            `INSERT INTO sales (transaction_id, "timestamp", customer_id, total, subtotal, tax, discount, store_credit_used,
                                payment_status, fulfillment_status, channel, amount_paid, refund_status, store_id,
                                attended_by, attended_by_id)
             VALUES ($1, $2, $3, 150, 150, 0, 0, 0, 'paid', 'fulfilled', 'pos', 150, 'none', $4, 'Agent Cashier', $5)`,
            [id, ts, customer, STORE, CASHIER],
        );
        // Deliberately NOT the dead-stock product: selling it would make it
        // move, and the dead-stock assertion below would be testing nothing.
        await db.query(
            `INSERT INTO sale_items (sale_id, product_id, quantity, price_at_sale, cost_at_sale, store_id)
             VALUES ($1, $2, 1, 150, 90, $3)`,
            [id, P_LOW, STORE],
        );
        await db.query(
            `INSERT INTO payments (id, sale_id, date, amount, method, store_id)
             VALUES ($1, $2, $3, 150, 'cash', $4)`,
            [`pay-${id}`, id, ts, STORE],
        );
    }
    // A sale whose running paid figure disagrees with its payments.
    const badSale = `S-BAD-${RUN}`;
    await db.query(
        `INSERT INTO sales (transaction_id, "timestamp", total, subtotal, tax, discount, store_credit_used,
                            payment_status, fulfillment_status, channel, amount_paid, refund_status, store_id)
         VALUES ($1, NOW() - INTERVAL '2 hours', 200, 200, 0, 0, 0, 'paid', 'fulfilled', 'pos', 200, 'none', $2)`,
        [badSale, STORE],
    );
    await db.query(
        `INSERT INTO payments (id, sale_id, date, amount, method, store_id)
         VALUES ($1, $2, NOW() - INTERVAL '2 hours', 120, 'cash', $3)`,
        [`pay-${badSale}`, badSale, STORE],
    );

    const login = async (id) => {
        const r = await req('POST', '/auth/login', { email: `${id}@test.local`, password: PASSWORD });
        return { token: r.data?.token, status: r.status };
    };
    const owner = await login(OWNER);
    const cashier = await login(CASHIER);
    const freeOwner = await login(FREE_OWNER);
    if (!owner.token || !cashier.token || !freeOwner.token) {
        check('everyone can sign in', false,
            `owner=${owner.status} cashier=${cashier.status} free=${freeOwner.status}`);
        return;
    }
    const OH = { Authorization: `Bearer ${owner.token}` };
    const CH = { Authorization: `Bearer ${cashier.token}` };
    const FH = { Authorization: `Bearer ${freeOwner.token}` };

    /* ------------------------------ the gate ------------------------------ */

    const unpaid = await req('POST', '/agent/ask', { query: 'what is low on stock' }, FH);
    check('an unpaid shop is refused with 402, not answered', unpaid.status === 402,
        `status=${unpaid.status} ${JSON.stringify(unpaid.data).slice(0, 120)}`);
    check('and the refusal carries no answer with it', !unpaid.data?.plan && !unpaid.data?.runId,
        JSON.stringify(unpaid.data).slice(0, 120));

    const anon = await req('POST', '/agent/ask', { query: 'what is low on stock' });
    check('no token, no answer', anon.status === 401, `status=${anon.status}`);

    const catalogue = await req('GET', '/agent/catalogue', null, OH);
    check('the catalogue lists what the agent can do', catalogue.status === 200 && Array.isArray(catalogue.data?.actions) && catalogue.data.actions.length >= 25,
        `status=${catalogue.status} actions=${catalogue.data?.actions?.length}`);
    check('the catalogue carries the store\'s own thresholds', catalogue.data?.policy?.deadStockDays === 60,
        `deadStockDays=${catalogue.data?.policy?.deadStockDays}`);

    const cashierCatalogue = await req('GET', '/agent/catalogue', null, CH);
    const cashierIds = (cashierCatalogue.data?.actions ?? []).map(a => a.id);
    check('a cashier is not even offered the books', !cashierIds.includes('finance.gross_profit') && !cashierIds.includes('finance.report'),
        `offered=${cashierIds.length}`);
    check('a cashier is still offered low stock', cashierIds.includes('inventory.low_stock'));

    /* ----------------------------- answering ------------------------------ */

    const low = await req('POST', '/agent/ask', { query: 'what is low on stock' }, OH);
    const lowFindings = low.data?.plan?.findings ?? [];
    check('low stock is answered', low.data?.status === 'answered' && low.data?.action?.id === 'inventory.low_stock',
        `status=${low.data?.status} action=${low.data?.action?.id}`);
    // 18 is the shared reorder rule, not a number chosen here: stock 2 against
    // a reorder point of 10 buys up to twice the threshold (services/reorder.ts).
    check('the low product is found, with a suggested order', lowFindings.some(f => f.facts.productId === P_LOW && Number(f.facts.suggestedQuantity) === 18),
        JSON.stringify(lowFindings.map(f => [f.facts.sku, f.facts.suggestedQuantity])));
    check('another shop\'s stock never appears', !JSON.stringify(low.data).includes(P_OTHER_STORE));
    check('the answer shows its working', Array.isArray(low.data?.plan?.basis) && low.data.plan.basis.length > 0);

    const dead = await req('POST', '/agent/ask', { query: 'show me dead stock' }, OH);
    check('dead stock is found by the threshold, not by guesswork',
        (dead.data?.plan?.findings ?? []).some(f => f.facts.productId === P_DEAD),
        JSON.stringify((dead.data?.plan?.findings ?? []).map(f => f.facts.sku)));

    const expiring = await req('POST', '/agent/ask', { query: 'what is expiring' }, OH);
    check('expiring stock is found inside the window',
        (expiring.data?.plan?.findings ?? []).some(f => f.facts.productId === P_EXPIRING),
        JSON.stringify((expiring.data?.plan?.findings ?? []).map(f => f.facts.daysLeft)));

    const dupProducts = await req('POST', '/agent/ask', { query: 'any duplicate products' }, OH);
    check('a barcode the database thinks is unique is reported as a duplicate',
        (dupProducts.data?.plan?.findings ?? []).some(f => f.facts.ground === 'barcode'),
        JSON.stringify((dupProducts.data?.plan?.findings ?? []).map(f => f.facts.ground)));

    const dupSales = await req('POST', '/agent/ask', { query: 'any duplicate transactions today' }, OH);
    check('two identical sales seconds apart are reported once',
        (dupSales.data?.plan?.findings ?? []).length === 1,
        JSON.stringify((dupSales.data?.plan?.findings ?? []).map(f => f.title)));

    const reconcile = await req('POST', '/agent/ask', { query: 'reconcile sales this month' }, OH);
    check('a sale that disagrees with its payments is caught',
        (reconcile.data?.plan?.findings ?? []).some(f => f.facts.saleId === badSale && Number(f.facts.difference) === 80),
        JSON.stringify((reconcile.data?.plan?.findings ?? []).map(f => [f.facts.saleId, f.facts.difference])));

    const revenue = await req('POST', '/agent/ask', { query: 'how much did we take today' }, OH);
    check('revenue is answered in the store currency', typeof revenue.data?.plan?.headline === 'string' && revenue.data.plan.headline.includes('K'),
        revenue.data?.plan?.headline);

    const nonsense = await req('POST', '/agent/ask', { query: 'what is the weather in lusaka' }, OH);
    check('a question outside the catalogue is refused honestly', nonsense.data?.status === 'unsupported' && (nonsense.data?.suggestions ?? []).length > 0,
        `status=${nonsense.data?.status}`);

    const ambiguous = await req('POST', '/agent/ask', { query: 'stock reconciliation and sales reconciliation' }, OH);
    check('an ambiguous question becomes a choice, not a guess', ambiguous.data?.status === 'ambiguous' && (ambiguous.data?.choices ?? []).length >= 2,
        `status=${ambiguous.data?.status}`);

    const cashierProfit = await req('POST', '/agent/ask', { query: 'what is my gross profit this month' }, CH);
    check('a cashier asking for profit gets no figure', cashierProfit.data?.status === 'unsupported' && !JSON.stringify(cashierProfit.data).includes('margin'),
        `status=${cashierProfit.data?.status}`);

    /* ---------------------------- determinism ----------------------------- */

    const asOf = new Date().toISOString();
    const a1 = await req('POST', '/agent/ask', { query: 'what is low on stock', asOf }, OH);
    const a2 = await req('POST', '/agent/ask', { query: 'what is low on stock', asOf }, OH);
    const strip = (r) => JSON.stringify({ ...r.data, runId: null });
    check('THE SAME QUESTION, THE SAME INSTANT, THE SAME ANSWER — byte for byte', strip(a1) === strip(a2),
        strip(a1) === strip(a2) ? '' : 'answers differed');

    const viaButton = await req('POST', '/agent/actions/inventory.low_stock/run', { params: {} }, OH);
    check('a button press and a sentence reach the same action', viaButton.data?.action?.id === 'inventory.low_stock' && viaButton.data?.status === 'answered',
        `status=${viaButton.data?.status}`);

    const monitor = await req('GET', '/agent/monitor', null, OH);
    check('the monitor sweep runs every read-only rule', monitor.status === 200 && (monitor.data?.ran ?? []).length >= 8,
        `ran=${(monitor.data?.ran ?? []).length}`);
    check('no rule in the sweep failed', (monitor.data?.ran ?? []).every(r => !r.error),
        JSON.stringify((monitor.data?.ran ?? []).filter(r => r.error)));
    check('every finding says which rule produced it', (monitor.data?.findings ?? []).every(f => typeof f.source === 'string'));
    check('findings are sorted: critical before info',
        (() => {
            const order = { critical: 0, warning: 1, info: 2 };
            const seq = (monitor.data?.findings ?? []).map(f => order[f.severity]);
            return seq.every((v, i) => i === 0 || seq[i - 1] <= v);
        })());

    /* ------------------------- a change, confirmed ------------------------ */

    const draft = await req('POST', '/agent/ask', { query: 'raise a purchase order' }, OH);
    check('a change comes back as a proposal, not as a done deed',
        draft.data?.status === 'needs_confirmation' && !!draft.data?.confirm?.planHash && (draft.data?.plan?.changes ?? []).length > 0,
        `status=${draft.data?.status} changes=${(draft.data?.plan?.changes ?? []).length}`);

    const posBefore = await db.query('SELECT COUNT(*)::int AS n FROM purchase_orders WHERE store_id = $1', [STORE]);
    check('nothing was written while it was only a proposal', posBefore.rows[0].n === 0, `pos=${posBefore.rows[0].n}`);

    const tampered = await req('POST', '/agent/confirm', { planId: draft.data.confirm.planId, planHash: 'deadbeef' }, OH);
    check('a confirmation quoting the wrong plan is refused', tampered.status === 409, `status=${tampered.status}`);

    const applied = await req('POST', '/agent/confirm', {
        planId: draft.data.confirm.planId, planHash: draft.data.confirm.planHash,
    }, OH);
    check('confirming applies it', applied.status === 200 && applied.data?.result?.applied >= 1,
        `status=${applied.status} applied=${applied.data?.result?.applied}`);

    const pos = await db.query(
        `SELECT po.id, po.status, po.supplier_id, COUNT(i.id)::int AS lines
           FROM purchase_orders po LEFT JOIN purchase_order_items i ON i.po_id = po.id
          WHERE po.store_id = $1 GROUP BY po.id, po.status, po.supplier_id`,
        [STORE],
    );
    check('the order was created as a DRAFT', pos.rows.length >= 1 && pos.rows.every(r => r.status === 'draft'),
        JSON.stringify(pos.rows.map(r => r.status)));
    check('the low product is on it', pos.rows.some(r => r.lines >= 1), JSON.stringify(pos.rows.map(r => r.lines)));

    const twice = await req('POST', '/agent/confirm', {
        planId: draft.data.confirm.planId, planHash: draft.data.confirm.planHash,
    }, OH);
    check('the same plan cannot be applied twice', twice.status === 409, `status=${twice.status}`);

    /* ----------------------- a change needing a manager ------------------- */

    const adjust = await req('POST', '/agent/actions/inventory.adjust_stock/run', {
        params: { productId: P_PRICEY, product: 'Pricey Thing', quantity: -2 },
    }, OH);
    check('a write-off worth more than the limit needs a manager',
        adjust.data?.status === 'needs_authorization' && adjust.data?.plan?.requiresOverride?.amount === 2000,
        `status=${adjust.data?.status} amount=${adjust.data?.plan?.requiresOverride?.amount}`);
    check('the proposal states the before and after', (adjust.data?.plan?.changes ?? []).some(c => JSON.stringify(c.fields.stock) === JSON.stringify([10, 8])),
        JSON.stringify((adjust.data?.plan?.changes ?? []).map(c => c.fields)));

    const noPin = await req('POST', '/agent/confirm', {
        planId: adjust.data.confirm.planId, planHash: adjust.data.confirm.planHash,
    }, OH);
    check('without a PIN it is refused', noPin.status === 403, `status=${noPin.status}`);

    const stillTen = await db.query('SELECT stock FROM products WHERE id = $1', [P_PRICEY]);
    check('and nothing moved', Number(stillTen.rows[0].stock) === 10, `stock=${stillTen.rows[0].stock}`);

    const badPin = await req('POST', '/overrides', { action: 'pay_out', amount: 2000, pin: '999999' }, OH);
    check('a wrong PIN grants nothing', badPin.status === 403, `status=${badPin.status}`);

    const granted = await req('POST', '/overrides', { action: 'pay_out', amount: 2000, pin: PIN, reason: 'agent test' }, OH);
    check('the manager PIN grants an authorisation', granted.status === 201 || granted.status === 200, `status=${granted.status}`);

    const authorized = await req('POST', '/agent/confirm', {
        planId: adjust.data.confirm.planId, planHash: adjust.data.confirm.planHash, overrideId: granted.data?.id,
    }, OH);
    check('with the authorisation it applies', authorized.status === 200 && authorized.data?.result?.applied === 1,
        `status=${authorized.status} ${JSON.stringify(authorized.data).slice(0, 200)}`);
    check('and the answer names who approved it', String(authorized.data?.result?.headline ?? '').includes('approved by'),
        authorized.data?.result?.headline);

    const nowEight = await db.query('SELECT stock FROM products WHERE id = $1', [P_PRICEY]);
    check('the stock figure moved by exactly what was shown', Number(nowEight.rows[0].stock) === 8, `stock=${nowEight.rows[0].stock}`);

    const journal = await db.query(
        `SELECT COUNT(*)::int AS n FROM journal_entries WHERE store_id = $1 AND description ILIKE '%Pricey Thing%'`,
        [STORE],
    );
    check('the write-off reached the books', journal.rows[0].n >= 1, `entries=${journal.rows[0].n}`);

    const audit = await db.query(
        `SELECT COUNT(*)::int AS n FROM audit_logs WHERE store_id = $1 AND action = 'Stock Adjusted (agent)'`,
        [STORE],
    );
    check('and the audit trail', audit.rows[0].n === 1, `logs=${audit.rows[0].n}`);

    const spentAgain = await req('POST', '/agent/confirm', {
        planId: adjust.data.confirm.planId, planHash: adjust.data.confirm.planHash, overrideId: granted.data?.id,
    }, OH);
    check('an authorisation is single use', spentAgain.status === 409 || spentAgain.status === 403, `status=${spentAgain.status}`);

    /* ------------------------- a cashier cannot ---------------------------- */

    const cashierAdjust = await req('POST', '/agent/actions/inventory.adjust_stock/run', {
        params: { productId: P_LOW, product: 'Nearly Out', quantity: -1 },
    }, CH);
    check('a cashier cannot even plan a stock adjustment', cashierAdjust.data?.status === 'unsupported',
        `status=${cashierAdjust.data?.status}`);

    /* ----------------------------- stale plans ---------------------------- */

    const stale = await req('POST', '/agent/ask', { query: 'raise a purchase order' }, OH);
    if (stale.data?.confirm) {
        await db.query(`UPDATE agent_runs SET as_of = NOW() - INTERVAL '2 hours' WHERE id = $1`, [stale.data.confirm.planId]);
        const tooOld = await req('POST', '/agent/confirm', {
            planId: stale.data.confirm.planId, planHash: stale.data.confirm.planHash,
        }, OH);
        check('a plan left too long is refused rather than applied to new figures', tooOld.status === 410, `status=${tooOld.status}`);
    } else {
        check('a plan left too long is refused rather than applied to new figures', false, `no proposal: ${stale.data?.status}`);
    }

    /* -------------------------- missing parameters ------------------------ */

    const needs = await req('POST', '/agent/ask', { query: 'adjust stock' }, OH);
    check('a question missing what it needs asks, rather than guessing',
        needs.data?.status === 'needs_input' && (needs.data?.needs ?? []).length === 2,
        `status=${needs.data?.status} needs=${JSON.stringify((needs.data?.needs ?? []).map(n => n.name))}`);

    const ambiguousProduct = await req('POST', '/agent/actions/inventory.adjust_stock/run', {
        params: { product: 'twin', quantity: -1 },
    }, OH);
    check('a name matching two products is a question, not a coin toss',
        (ambiguousProduct.data?.plan?.changes ?? []).length === 0 && JSON.stringify(ambiguousProduct.data).includes('Did you mean'),
        `changes=${(ambiguousProduct.data?.plan?.changes ?? []).length}`);

    /* ------------------------------ the record ---------------------------- */

    const runs = await req('GET', '/agent/runs?limit=50', null, OH);
    check('every run is recorded', runs.status === 200 && runs.data.length >= 10, `runs=${runs.data?.length}`);
    check('an applied run keeps the plan it applied',
        (runs.data ?? []).some(r => r.appliedAt && r.plan && r.plan.changes?.length > 0));
    check('a refused confirmation did not mark the run applied',
        (runs.data ?? []).filter(r => r.actionId === 'inventory.adjust_stock' && r.appliedAt).length === 1);

    /* ------------------------------- policy ------------------------------- */

    const policy = await req('PUT', '/agent/policy', { deadStockDays: 999999, expiryWarningDays: 7 }, OH);
    check('a threshold out of range is clamped, not obeyed', policy.data?.policy?.deadStockDays === 730,
        `deadStockDays=${policy.data?.policy?.deadStockDays}`);
    check('a sane threshold is kept', policy.data?.policy?.expiryWarningDays === 7);

    const afterPolicy = await req('POST', '/agent/ask', { query: 'what is expiring' }, OH);
    check('changing the threshold changes the answer',
        (afterPolicy.data?.plan?.findings ?? []).length === 0,
        JSON.stringify((afterPolicy.data?.plan?.findings ?? []).map(f => f.facts.daysLeft)));

    const cashierPolicy = await req('PUT', '/agent/policy', { deadStockDays: 30 }, CH);
    check('a cashier cannot move the thresholds', cashierPolicy.status === 403, `status=${cashierPolicy.status}`);

    /* ------------------------------- handoffs ------------------------------ */

    const refund = await req('POST', '/agent/ask', { query: 'issue a refund' }, OH);
    check('a refund is handed to a person, never executed',
        refund.data?.status === 'handoff' && !!refund.data?.plan?.handoff?.route && (refund.data?.plan?.changes ?? []).length === 0,
        `status=${refund.data?.status}`);

    const closeTill = await req('POST', '/agent/ask', { query: 'close the till' }, OH);
    check('closing a till is handed over, and the expected cash is not disclosed',
        closeTill.data?.status === 'handoff' && !JSON.stringify(closeTill.data).includes('expected_cash'),
        `status=${closeTill.data?.status}`);
};

run()
    .catch(e => { check('the suite ran', false, String(e?.stack ?? e)); })
    .finally(async () => {
        await cleanup().catch(() => {});
        await db.end().catch(() => {});
        const failed = results.filter(r => !r.ok);
        console.log(`\n${results.length - failed.length}/${results.length} passed`);
        if (failed.length) {
            console.log('failed:\n' + failed.map(f => ` - ${f.name}`).join('\n'));
            process.exit(1);
        }
        process.exit(0);
    });

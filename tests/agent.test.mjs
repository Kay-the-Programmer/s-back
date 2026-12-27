/**
 * The deterministic agent, tested where it must be deterministic — no server,
 * no database.
 *
 * The claim this suite defends is narrow and total: the same sentence, the same
 * rows and the same `asOf` produce the same action, the same parameters, the
 * same findings in the same order, and the same plan hash. Every assertion here
 * would fail if a language model were put back into the decision path.
 *
 * Usage:
 *   npm run build && node tests/agent.test.mjs
 */
import assert from 'node:assert/strict';

import { normalize, readParams, resolve, scoreAction } from '../dist/services/agent/resolve.js';
import {
    ACTIONS, actionById, actionsFor, catalogueFor, matchablesFor, monitorsFor, startersFor,
} from '../dist/services/agent/registry.js';
import { hashPlan } from '../dist/services/agent/runner.js';
import { DEFAULT_POLICY, parsePolicy } from '../dist/services/agent/policy.js';
import {
    adjustmentNeedsManager, cancellationPatternFindings, cashVarianceFindings,
    deadStockFindings, discountOutlierFindings, duplicateProductFindings, duplicateSaleFindings,
    discontinuedCandidates, expiryFindings, incompleteSaleFindings, lowStockFindings, normalizeName,
    overdueInvoiceFindings, paymentMismatchFindings, reconciliationFindings, suspiciousFindings,
} from '../dist/services/agent/rules.js';

let passed = 0;
let failed = 0;
const test = (name, fn) => {
    try { fn(); passed++; console.log(`  ok  ${name}`); }
    catch (err) { failed++; console.log(`  FAIL ${name}\n       ${err.message}`); }
};

const POLICY = { ...DEFAULT_POLICY };
const ASOF = new Date('2026-06-15T10:30:00.000Z');
const ADMIN = 'admin';
const STAFF = 'staff';

const route = (text, role = ADMIN) => resolve(text, matchablesFor(role));

const product = (over = {}) => ({
    id: 'p1', name: 'Thing', sku: 'SKU1', barcode: null, stock: 10, reorderPoint: null,
    safetyStock: null, unitsPerCarton: null, unitOfMeasure: 'unit', costPrice: 10, price: 20,
    status: 'active', expiryDate: null, lastSoldAt: null, firstStockedAt: null,
    supplierId: null, supplierName: null, ...over,
});

const sale = (over = {}) => ({
    transactionId: 's1', timestamp: '2026-06-15T09:00:00.000Z', customerId: null, customerName: null,
    total: 100, subtotal: 100, discount: 0, amountPaid: 100, owed: 0, paymentsTotal: 100,
    paymentStatus: 'paid', fulfillmentStatus: 'fulfilled', dueDate: null,
    attendedBy: 'Ada', attendedById: 'u1', channel: 'pos', ...over,
});

/* ============================== the catalogue ============================= */

console.log('\ncatalogue');
test('every action has a unique id (asserted at import)', () => {
    assert.equal(new Set(ACTIONS.map(a => a.id)).size, ACTIONS.length);
});
test('the catalogue is ordered by id, so every listing is stable', () => {
    assert.deepEqual(ACTIONS.map(a => a.id), [...ACTIONS.map(a => a.id)].sort());
});
test('every action declares at least one phrase', () => {
    for (const a of ACTIONS) assert.ok(a.match.phrases.length > 0, a.id);
});
test('anything that writes has an apply(); observers and handoffs do not', () => {
    for (const a of ACTIONS) {
        if (a.effect === 'change' || a.effect === 'authorized') assert.ok(a.apply, a.id);
        else assert.equal(a.apply, undefined, a.id);
    }
});
test('every monitored action is read-only', () => {
    for (const a of ACTIONS) if (a.monitor) assert.equal(a.effect, 'observe', a.id);
});
test('all three domains are covered', () => {
    assert.deepEqual([...new Set(ACTIONS.map(a => a.domain))].sort(), ['finance', 'inventory', 'sales']);
});
test('the spec is covered: inventory monitoring, reorder, transfer, expiry, dead stock, duplicates, reconciliation', () => {
    for (const id of [
        'inventory.stock_snapshot', 'inventory.low_stock', 'inventory.adjust_stock',
        'inventory.reorder_draft', 'inventory.transfer_stock', 'inventory.expiring',
        'inventory.dead_stock', 'inventory.reconcile', 'inventory.duplicates',
        'inventory.flag_discontinued',
    ]) assert.ok(actionById(id), id);
});
test('the spec is covered: live sales, incomplete, duplicates, reconcile, discounts, cancellations, summary, close', () => {
    for (const id of [
        'sales.live_monitor', 'sales.incomplete', 'sales.duplicates', 'sales.reconcile',
        'sales.discount_outliers', 'sales.cancellations', 'sales.summary', 'sales.close_till',
    ]) assert.ok(actionById(id), id);
});
test('the spec is covered: revenue, profit, tenders, cash gap, reports, receivables, overdue, expenses, suspicion', () => {
    for (const id of [
        'finance.revenue', 'finance.gross_profit', 'finance.tender_reconcile',
        'finance.cash_variance', 'finance.report', 'finance.receivables',
        'finance.overdue_invoices', 'finance.expenses', 'finance.suspicious',
    ]) assert.ok(actionById(id), id);
});
test('refunds, pay-outs and closing a till are never executed by the agent', () => {
    for (const id of ['finance.refund', 'finance.payout', 'sales.close_till']) {
        assert.equal(actionById(id).effect, 'handoff', id);
    }
});

console.log('\nwho may run what');
test('a cashier cannot reach the books', () => {
    const ids = actionsFor(STAFF).map(a => a.id);
    assert.ok(!ids.includes('finance.gross_profit'));
    assert.ok(!ids.includes('finance.report'));
    assert.ok(!ids.includes('inventory.adjust_stock'));
});
test('a cashier can still ask what sold and what is low', () => {
    const ids = actionsFor(STAFF).map(a => a.id);
    assert.ok(ids.includes('sales.summary'));
    assert.ok(ids.includes('inventory.low_stock'));
});
test('an admin holds the whole catalogue', () => {
    assert.equal(actionsFor(ADMIN).length, ACTIONS.length);
});
test('the catalogue a client is served carries no functions', () => {
    for (const row of catalogueFor(ADMIN)) {
        assert.equal(typeof row.plan, 'undefined');
        assert.equal(typeof row.example, 'string');
    }
});
test('starters are offered only when the role may run them', () => {
    assert.ok(startersFor(STAFF).every(a => actionsFor(STAFF).some(b => b.id === a.id)));
});
test('an inventory manager gets inventory monitors', () => {
    assert.ok(monitorsFor('inventory_manager').some(a => a.id === 'inventory.low_stock'));
});

/* ================================ routing ================================= */

console.log('\nnormalising');
test('case, punctuation and spacing are noise', () => {
    assert.equal(normalize('  LOW   Stock!! '), normalize('low stock'));
});
test('plurals collapse', () => assert.equal(normalize('duplicate sales'), normalize('duplicate sale')));
test('abbreviations expand', () => assert.ok(normalize('raise a PO').includes('purchase order')));
test('a padded phrase cannot match inside a longer word', () => {
    assert.ok(!normalize('stocktake today').includes(' stock '));
});

console.log('\nrouting');
const EXPECTED = [
    ['what is low on stock', 'inventory.low_stock'],
    ['anything running low', 'inventory.low_stock'],
    ['show me dead stock', 'inventory.dead_stock'],
    ['what is expiring soon', 'inventory.expiring'],
    ['any duplicate products', 'inventory.duplicates'],
    ['raise a purchase order for me', 'inventory.reorder_draft'],
    ['transfer stock to the other branch', 'inventory.transfer_stock'],
    ['adjust stock of "Coca Cola" by -3', 'inventory.adjust_stock'],
    ['how much did we take today', 'finance.revenue'],
    ['what is my gross profit this month', 'finance.gross_profit'],
    ['is any till short', 'finance.cash_variance'],
    ['who owes me money', 'finance.receivables'],
    ['which invoices are overdue', 'finance.overdue_invoices'],
    ['what did we spend this month', 'finance.expenses'],
    ['show me the profit and loss', 'finance.report'],
    ['any unusual discounts this week', 'sales.discount_outliers'],
    ['are there duplicate transactions', 'sales.duplicates'],
    ['any incomplete sales', 'sales.incomplete'],
    ['who cancels sales', 'sales.cancellations'],
    ['what are the latest sales', 'sales.live_monitor'],
    ['issue a refund', 'finance.refund'],
    ['close the till', 'sales.close_till'],
];
for (const [text, expected] of EXPECTED) {
    test(`"${text}" → ${expected}`, () => {
        const r = route(text);
        assert.equal(r.kind, 'matched', `got ${r.kind} (top: ${r.candidates.slice(0, 3).map(c => `${c.id}:${c.score}`).join(', ')})`);
        assert.equal(r.actionId, expected);
    });
}

test('EVERY declared phrase routes to its own action — nothing is shadowed', () => {
    // The strongest statement this suite makes. If two actions claim
    // overlapping language, one of them becomes unreachable and the agent
    // silently answers the wrong question — so the whole phrase table is
    // checked, not a sample of it.
    const shadowed = [];
    const candidates = matchablesFor(ADMIN);
    for (const a of actionsFor(ADMIN)) {
        for (const phrase of a.match.phrases) {
            const r = resolve(phrase, candidates);
            if (r.kind !== 'matched' || r.actionId !== a.id) {
                shadowed.push(`${a.id} ← "${phrase}" resolved to ${r.kind}:${r.actionId ?? '—'}`);
            }
        }
    }
    assert.deepEqual(shadowed, []);
});
test('the same sentence routes identically every time', () => {
    const a = route('what is low on stock');
    const b = route('what is low on stock');
    assert.deepEqual(a, b);
});
test('routing is pure: a hundred runs give one answer', () => {
    const ids = new Set();
    for (let i = 0; i < 100; i++) ids.add(route('how much did we take today').actionId);
    assert.equal(ids.size, 1);
});
test('a specific phrase beats a general one', () => {
    const low = actionById('inventory.low_stock');
    const snap = actionById('inventory.stock_snapshot');
    const n = normalize('what is low on stock');
    assert.ok(scoreAction(n, low) > scoreAction(n, snap));
});
test('a genuinely ambiguous sentence is a question, not a guess', () => {
    const r = route('stock reconciliation and sales reconciliation');
    assert.equal(r.kind, 'ambiguous');
    assert.ok(r.candidates.length >= 2);
});
test('an ambiguous sentence lists its candidates in a fixed order', () => {
    const a = route('stock reconciliation and sales reconciliation').candidates;
    const b = route('stock reconciliation and sales reconciliation').candidates;
    assert.deepEqual(a, b);
});
test('a sentence about nothing in the catalogue says so', () => {
    assert.equal(route('what is the weather in lusaka').kind, 'unsupported');
});
test('one weak word is below the floor rather than a wild guess', () => {
    assert.equal(route('stuff').kind, 'unsupported');
});
test('a cashier asking about profit is told it is not for them, not given a number', () => {
    const r = route('what is my gross profit this month', STAFF);
    assert.notEqual(r.actionId, 'finance.gross_profit');
});
test('an excluded phrase disqualifies outright', () => {
    const r = route('any duplicate sale today');
    assert.equal(r.actionId, 'sales.duplicates');
});

console.log('\nreading parameters');
const specs = id => actionById(id).params;
test('an explicit day count wins', () => {
    assert.equal(readParams('dead stock in the last 90 days', specs('inventory.dead_stock')).params.days, 90);
});
test('"this week" is seven days', () => {
    assert.equal(readParams('cash variance this week', specs('finance.cash_variance')).params.days, 7);
});
test('a period is read as a period', () => {
    assert.equal(readParams('revenue this month', specs('finance.revenue')).params.period, 'month');
});
test('no period named falls back to the declared default, not to chance', () => {
    assert.equal(readParams('revenue', specs('finance.revenue')).params.period, 'today');
});
test('a quoted subject wins over guesswork', () => {
    const r = readParams('adjust stock of "Coca Cola 500ml" by -3', specs('inventory.adjust_stock'));
    assert.equal(r.params.product, 'Coca Cola 500ml');
    assert.equal(r.params.quantity, -3);
});
test('an unquoted subject after "of" is read, with time words stripped', () => {
    assert.equal(readParams('adjust stock of bread by 2', specs('inventory.adjust_stock')).params.product, 'bread');
});
test('the name ends at the quantity: a reason written after it is not part of it', () => {
    const r = readParams('adjust stock of Imported Blender by -2 damaged in transit', specs('inventory.adjust_stock'));
    assert.equal(r.params.product, 'Imported Blender');
    assert.equal(r.params.quantity, -2);
});
test('a required parameter the sentence never gave is reported, not invented', () => {
    const r = readParams('adjust stock', specs('inventory.adjust_stock'));
    assert.deepEqual(r.missing.sort(), ['product', 'quantity']);
});
test('a bare number is not read as money', () => {
    assert.equal(readParams('pay out', specs('finance.payout')).params.amount, undefined);
});
test('an amount is read where the sentence says it is a bound', () => {
    assert.equal(readParams('pay out K250 to the bank', specs('finance.payout')).params.amount, 250);
});
test('an id is read from the raw text, case kept', () => {
    assert.equal(readParams('open sale sale-abc123', specs('sales.review_sale')).params.saleId, 'sale-abc123');
});

/* ============================== plan hashing ============================== */

console.log('\nplan hashing');
const planA = {
    actionId: 'x', params: { a: 1, b: 2 }, headline: 'h', metrics: [], findings: [], tables: [],
    changes: [{ entity: 'products', operation: 'update', id: 'p1', subject: 's', fields: { stock: [1, 2] } }],
    basis: [], requiresOverride: null, handoff: null,
};
test('key order does not change the hash', () => {
    const reordered = { ...planA, params: { b: 2, a: 1 } };
    assert.equal(hashPlan(planA), hashPlan(reordered));
});
test('a different change gives a different hash', () => {
    const other = { ...planA, changes: [{ ...planA.changes[0], fields: { stock: [1, 3] } }] };
    assert.notEqual(hashPlan(planA), hashPlan(other));
});
test('hashing is stable across runs', () => {
    assert.equal(hashPlan(planA), hashPlan(JSON.parse(JSON.stringify(planA))));
});

/* ================================= policy ================================= */

console.log('\npolicy');
test('empty settings give the documented defaults', () => {
    assert.deepEqual(parsePolicy(null), DEFAULT_POLICY);
});
test('a value out of range is clamped, not obeyed', () => {
    assert.equal(parsePolicy({ deadStockDays: 100000 }).deadStockDays, 730);
    assert.equal(parsePolicy({ deadStockDays: 1 }).deadStockDays, 7);
});
test('rubbish falls back to the default rather than throwing', () => {
    assert.equal(parsePolicy({ expiryWarningDays: 'soon' }).expiryWarningDays, DEFAULT_POLICY.expiryWarningDays);
});
test('a zero tolerance is a real choice and is kept', () => {
    assert.equal(parsePolicy({ cashVarianceTolerance: 0 }).cashVarianceTolerance, 0);
});

/* ================================= rules ================================== */

console.log('\nlow stock');
test('at the reorder point is low', () => {
    assert.equal(lowStockFindings([product({ stock: 5, reorderPoint: 5 })], 0, POLICY).length, 1);
});
test('above it is not', () => {
    assert.equal(lowStockFindings([product({ stock: 6, reorderPoint: 5 })], 0, POLICY).length, 0);
});
test('nothing on the shelf is critical, not a warning', () => {
    assert.equal(lowStockFindings([product({ stock: 0, reorderPoint: 5 })], 0, POLICY)[0].severity, 'critical');
});
test('archived products are not reported', () => {
    assert.equal(lowStockFindings([product({ stock: 0, status: 'archived' })], 5, POLICY).length, 0);
});
test('a room or made-to-order dish has no shelf to run out of', () => {
    const dish = product({ stock: 0, reorderPoint: 5, trackStock: false });
    assert.equal(lowStockFindings([dish], 5, POLICY).length, 0);
    assert.equal(lowStockFindings([{ ...dish, trackStock: true }], 5, POLICY).length, 1);
});
test('a room or dish that never sold is not offered for archiving', () => {
    const dish = product({ stock: 0, trackStock: false });
    assert.equal(discontinuedCandidates([dish], POLICY, new Date('2026-06-15T00:00:00Z')).length, 0);
    assert.equal(discontinuedCandidates([{ ...dish, trackStock: true }], POLICY, new Date('2026-06-15T00:00:00Z')).length, 1);
});
test('the suggested order comes from the shared reorder rule', () => {
    const f = lowStockFindings([product({ stock: 2, reorderPoint: 5 })], 0, POLICY)[0];
    assert.equal(f.facts.suggestedQuantity, 8);
});
test('furthest below its threshold is reported first', () => {
    const f = lowStockFindings([
        product({ id: 'a', stock: 4, reorderPoint: 5 }),
        product({ id: 'b', stock: 1, reorderPoint: 5 }),
    ], 0, POLICY);
    assert.deepEqual(f.map(x => x.facts.productId), ['b', 'a']);
});

console.log('\nexpiry');
test('inside the window is reported', () => {
    const f = expiryFindings([product({ stock: 3, expiryDate: '2026-06-30' })], POLICY, ASOF);
    assert.equal(f.length, 1);
    assert.equal(f[0].facts.daysLeft, 15);
});
test('beyond the window is not', () => {
    assert.equal(expiryFindings([product({ stock: 3, expiryDate: '2026-12-30' })], POLICY, ASOF).length, 0);
});
test('already expired is critical and stays in the list', () => {
    const f = expiryFindings([product({ stock: 3, expiryDate: '2026-06-01' })], POLICY, ASOF);
    assert.equal(f[0].severity, 'critical');
    assert.equal(f[0].facts.daysLeft, -14);
});
test('nothing on the shelf is nothing to lose', () => {
    assert.equal(expiryFindings([product({ stock: 0, expiryDate: '2026-06-16' })], POLICY, ASOF).length, 0);
});
test('no date recorded is not a finding', () => {
    assert.equal(expiryFindings([product({ stock: 5 })], POLICY, ASOF).length, 0);
});
test('soonest first', () => {
    const f = expiryFindings([
        product({ id: 'a', stock: 1, expiryDate: '2026-06-20' }),
        product({ id: 'b', stock: 1, expiryDate: '2026-06-16' }),
    ], POLICY, ASOF);
    assert.deepEqual(f.map(x => x.facts.productId), ['b', 'a']);
});

console.log('\ndead stock');
test('past the threshold without a sale', () => {
    const f = deadStockFindings([product({ stock: 4, lastSoldAt: '2026-01-01T00:00:00Z' })], POLICY, ASOF);
    assert.equal(f.length, 1);
    assert.equal(f[0].facts.tiedUpValue, 40);
});
test('sold recently is not dead', () => {
    assert.equal(deadStockFindings([product({ stock: 4, lastSoldAt: '2026-06-01T00:00:00Z' })], POLICY, ASOF).length, 0);
});
test('never sold counts from when it was stocked, so new stock is not dead on arrival', () => {
    assert.equal(deadStockFindings([product({ stock: 4, firstStockedAt: '2026-06-10T00:00:00Z' })], POLICY, ASOF).length, 0);
    assert.equal(deadStockFindings([product({ stock: 4, firstStockedAt: '2025-06-10T00:00:00Z' })], POLICY, ASOF).length, 1);
});
test('an empty shelf is not dead stock, there is no money in it', () => {
    assert.equal(deadStockFindings([product({ stock: 0, lastSoldAt: '2025-01-01T00:00:00Z' })], POLICY, ASOF).length, 0);
});
test('most money stuck is reported first', () => {
    const f = deadStockFindings([
        product({ id: 'a', stock: 1, costPrice: 5, lastSoldAt: '2025-01-01T00:00:00Z' }),
        product({ id: 'b', stock: 10, costPrice: 50, lastSoldAt: '2025-01-01T00:00:00Z' }),
    ], POLICY, ASOF);
    assert.deepEqual(f.map(x => x.facts.productId), ['b', 'a']);
});

console.log('\nduplicate products');
test('a name is reduced to what it is', () => {
    assert.equal(normalizeName('Coca-Cola  500ML'), normalizeName('coca cola 500ml'));
});
test('500ml and 1l are different products', () => {
    assert.notEqual(normalizeName('coke 500ml'), normalizeName('coke 1l'));
});
test('the same barcode is a duplicate', () => {
    const f = duplicateProductFindings([
        product({ id: 'a', barcode: '123', name: 'A' }),
        product({ id: 'b', barcode: '123', name: 'B' }),
    ]);
    assert.equal(f.length, 1);
    assert.equal(f[0].facts.ground, 'barcode');
});
test('a pair caught twice is reported once, on the stronger ground', () => {
    const f = duplicateProductFindings([
        product({ id: 'a', barcode: '123', sku: 'S', name: 'Same Thing' }),
        product({ id: 'b', barcode: '123', sku: 'S', name: 'same thing' }),
    ]);
    assert.equal(f.length, 1);
    assert.equal(f[0].facts.ground, 'barcode');
});
test('an archived duplicate is already dealt with', () => {
    assert.equal(duplicateProductFindings([
        product({ id: 'a', barcode: '123' }),
        product({ id: 'b', barcode: '123', status: 'archived' }),
    ]).length, 0);
});
test('no barcode at all is not a match', () => {
    assert.equal(duplicateProductFindings([
        product({ id: 'a', sku: 'x', name: 'A' }),
        product({ id: 'b', sku: 'y', name: 'B' }),
    ]).length, 0);
});

console.log('\nstock reconciliation');
test('a gap of any size is a finding', () => {
    const f = reconciliationFindings([{ productId: 'p', name: 'P', sku: 'S', recorded: 10, counted: 9, costPrice: 2, takeId: 't', countedAt: '2026-06-14T00:00:00Z' }]);
    assert.equal(f.length, 1);
    assert.equal(f[0].facts.difference, -1);
    assert.equal(f[0].facts.valueOfGap, 2);
});
test('a match is not', () => {
    assert.equal(reconciliationFindings([{ productId: 'p', name: 'P', sku: 'S', recorded: 10, counted: 10, costPrice: 2, takeId: 't', countedAt: '2026-06-14T00:00:00Z' }]).length, 0);
});

console.log('\nincomplete sales');
test('money still owed on an old sale', () => {
    const f = incompleteSaleFindings([sale({ timestamp: '2026-06-14T09:00:00Z', amountPaid: 40, owed: 60, paymentStatus: 'partially_paid' })], POLICY, ASOF);
    assert.equal(f.length, 1);
    assert.equal(f[0].facts.owed, 60);
});
test('a sale rung up minutes ago is in progress, not incomplete', () => {
    assert.equal(incompleteSaleFindings([sale({ timestamp: '2026-06-15T10:29:00Z', amountPaid: 0, owed: 100, paymentStatus: 'unpaid' })], POLICY, ASOF).length, 0);
});
test('paid but not handed over is its own problem', () => {
    const f = incompleteSaleFindings([sale({ timestamp: '2026-06-14T09:00:00Z', fulfillmentStatus: 'pending' })], POLICY, ASOF);
    assert.equal(f.length, 1);
    assert.ok(f[0].title.includes('not fulfilled'));
});
test('a cancelled sale is over, not incomplete', () => {
    assert.equal(incompleteSaleFindings([sale({ timestamp: '2026-06-01T09:00:00Z', fulfillmentStatus: 'cancelled', amountPaid: 0, owed: 100, paymentStatus: 'unpaid' })], POLICY, ASOF).length, 0);
});

console.log('\nduplicate sales');
test('same customer, same total, inside the window', () => {
    const f = duplicateSaleFindings([
        sale({ transactionId: 'a', customerId: 'c1', timestamp: '2026-06-15T09:00:00Z' }),
        sale({ transactionId: 'b', customerId: 'c1', timestamp: '2026-06-15T09:00:30Z' }),
    ], POLICY);
    assert.equal(f.length, 1);
    assert.equal(f[0].facts.secondsApart, 30);
});
test('outside the window is two sales', () => {
    assert.equal(duplicateSaleFindings([
        sale({ transactionId: 'a', customerId: 'c1', timestamp: '2026-06-15T09:00:00Z' }),
        sale({ transactionId: 'b', customerId: 'c1', timestamp: '2026-06-15T09:30:00Z' }),
    ], POLICY).length, 0);
});
test('a different customer is a different sale', () => {
    assert.equal(duplicateSaleFindings([
        sale({ transactionId: 'a', customerId: 'c1', timestamp: '2026-06-15T09:00:00Z' }),
        sale({ transactionId: 'b', customerId: 'c2', timestamp: '2026-06-15T09:00:10Z' }),
    ], POLICY).length, 0);
});
test('three rapid identical sales are two duplicates, not three', () => {
    assert.equal(duplicateSaleFindings([
        sale({ transactionId: 'a', customerId: 'c1', timestamp: '2026-06-15T09:00:00Z' }),
        sale({ transactionId: 'b', customerId: 'c1', timestamp: '2026-06-15T09:00:10Z' }),
        sale({ transactionId: 'c', customerId: 'c1', timestamp: '2026-06-15T09:00:20Z' }),
    ], POLICY).length, 2);
});

console.log('\npayment reconciliation');
test('a sale that disagrees with its payments', () => {
    const f = paymentMismatchFindings([sale({ amountPaid: 100, paymentsTotal: 80 })]);
    assert.equal(f.length, 1);
    assert.equal(f[0].facts.difference, 20);
    assert.equal(f[0].severity, 'critical');
});
test('agreement is silence', () => {
    assert.equal(paymentMismatchFindings([sale({ amountPaid: 100, paymentsTotal: 100 })]).length, 0);
});

console.log('\ndiscounts');
test('a quarter off the basket is an outlier at the default threshold', () => {
    const f = discountOutlierFindings([sale({ subtotal: 100, discount: 25 })], POLICY);
    assert.equal(f.length, 1);
    assert.equal(f[0].facts.discountPercent, 25);
});
test('a token discount on a big basket is not', () => {
    assert.equal(discountOutlierFindings([sale({ subtotal: 5000, discount: 50 })], POLICY).length, 0);
});
test('the same money off a small basket is', () => {
    assert.equal(discountOutlierFindings([sale({ subtotal: 60, discount: 50 })], POLICY).length, 1);
});
test('no discount is never an outlier, whatever the threshold', () => {
    assert.equal(discountOutlierFindings([sale({ subtotal: 100, discount: 0 })], { ...POLICY, discountOutlierPercent: 1 }).length, 0);
});

console.log('\ncancellations');
test('a pattern is flagged, a one-off is not', () => {
    assert.equal(cancellationPatternFindings([{ attendedById: 'u1', attendedBy: 'Ada', cancelled: 1, total: 50, value: 10 }], POLICY).length, 0);
    assert.equal(cancellationPatternFindings([{ attendedById: 'u1', attendedBy: 'Ada', cancelled: 3, total: 50, value: 90 }], POLICY).length, 1);
});
test('the share of their own sales is reported alongside the count', () => {
    const f = cancellationPatternFindings([{ attendedById: 'u1', attendedBy: 'Ada', cancelled: 3, total: 6, value: 90 }], POLICY);
    assert.equal(f[0].facts.sharePercent, 50);
    assert.equal(f[0].severity, 'warning');
});

console.log('\ncash');
test('inside tolerance is not a discrepancy', () => {
    assert.equal(cashVarianceFindings([{ id: 's', openedBy: 'Ada', openedAt: '', closedAt: '2026-06-15T18:00:00Z', countedCash: 999, expectedCash: 1000, variance: -1, status: 'closed' }], POLICY).length, 0);
});
test('past tolerance is', () => {
    const f = cashVarianceFindings([{ id: 's', openedBy: 'Ada', openedAt: '', closedAt: '2026-06-15T18:00:00Z', countedCash: 950, expectedCash: 1000, variance: -50, status: 'closed' }], POLICY);
    assert.equal(f.length, 1);
    assert.ok(f[0].title.includes('short'));
});
test('an open till has no count and is not judged', () => {
    assert.equal(cashVarianceFindings([{ id: 's', openedBy: 'Ada', openedAt: '', closedAt: null, countedCash: null, expectedCash: null, variance: null, status: 'open' }], POLICY).length, 0);
});
test('a surplus is reported too', () => {
    const f = cashVarianceFindings([{ id: 's', openedBy: 'Ada', openedAt: '', closedAt: '', countedCash: 1050, expectedCash: 1000, variance: 50, status: 'closed' }], POLICY);
    assert.ok(f[0].title.includes('over'));
});

console.log('\noverdue invoices');
const invoice = (over = {}) => ({ id: 'i1', number: 'INV-1', customerName: 'Ada', total: 500, issueDate: '2026-05-01', validUntil: null, status: 'sent', ...over });
test("the invoice's own due date wins", () => {
    const f = overdueInvoiceFindings([invoice({ validUntil: '2026-06-01' })], POLICY, ASOF);
    assert.equal(f.length, 1);
    assert.equal(f[0].facts.daysLate, 14);
    assert.equal(f[0].facts.basedOn, 'due date');
});
test('with no due date the grace period applies to the issue date', () => {
    const f = overdueInvoiceFindings([invoice()], POLICY, ASOF);
    assert.equal(f.length, 1);
    assert.equal(f[0].facts.dueDate, '2026-05-31');
});
test('not yet due is not chased', () => {
    assert.equal(overdueInvoiceFindings([invoice({ validUntil: '2026-07-01' })], POLICY, ASOF).length, 0);
});
test('converted and cancelled documents are left alone', () => {
    assert.equal(overdueInvoiceFindings([invoice({ status: 'converted' }), invoice({ status: 'cancelled' })], POLICY, ASOF).length, 0);
});
test('a month late is critical', () => {
    assert.equal(overdueInvoiceFindings([invoice({ validUntil: '2026-05-01' })], POLICY, ASOF)[0].severity, 'critical');
});

console.log('\nsuspicion');
test('a same-day refund above tolerance is reported', () => {
    const f = suspiciousFindings({
        sameDayRefunds: [{ saleId: 's1', refundId: 'r1', amount: 300, soldAt: '2026-06-14T09:00:00Z', refundedAt: '2026-06-14T17:00:00Z', processedBy: 'Ada' }],
        unauthorizedDiscounts: [], repeatShortTills: [],
    }, POLICY);
    assert.equal(f.length, 1);
    assert.ok(f[0].title.includes('same day'));
});
test('small change refunded the same day is not an accusation', () => {
    assert.equal(suspiciousFindings({
        sameDayRefunds: [{ saleId: 's1', refundId: 'r1', amount: 1, soldAt: '', refundedAt: '', processedBy: null }],
        unauthorizedDiscounts: [], repeatShortTills: [],
    }, POLICY).length, 0);
});
test('one short till is not a pattern, two are', () => {
    assert.equal(suspiciousFindings({ sameDayRefunds: [], unauthorizedDiscounts: [], repeatShortTills: [{ openedBy: 'Ada', openedById: 'u1', times: 1, total: -50 }] }, POLICY).length, 0);
    assert.equal(suspiciousFindings({ sameDayRefunds: [], unauthorizedDiscounts: [], repeatShortTills: [{ openedBy: 'Ada', openedById: 'u1', times: 2, total: -50 }] }, POLICY).length, 1);
});

console.log('\nescalation to a manager');
test('a write-off worth the limit or more needs a manager', () => {
    assert.equal(adjustmentNeedsManager(-50, 10, POLICY), true);
    assert.equal(adjustmentNeedsManager(-49, 10, POLICY), false);
});
test('value decides, not quantity: two hundred pens is not two laptops', () => {
    assert.equal(adjustmentNeedsManager(-200, 0.5, POLICY), false);
    assert.equal(adjustmentNeedsManager(-2, 5000, POLICY), true);
});
test('a limit of zero catches every real adjustment but not an empty one', () => {
    const strict = { ...POLICY, stockAdjustmentValueLimit: 0 };
    assert.equal(adjustmentNeedsManager(-1, 10, strict), true);
    assert.equal(adjustmentNeedsManager(0, 10, strict), false);
});
test('a product with no cost price cannot escalate on value', () => {
    assert.equal(adjustmentNeedsManager(-1000, null, POLICY), false);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
process.exit(0);

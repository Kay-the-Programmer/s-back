/**
 * Store automation rules, tested on their own — no server, no database.
 *   npm run test:automation
 */
import assert from 'node:assert/strict';
import * as a from '../dist/services/automation.js';

let passed = 0, failed = 0;
const test = (name, fn) => {
    try { fn(); passed++; console.log(`  ok  ${name}`); }
    catch (err) { failed++; console.log(`  FAIL ${name}\n       ${err.message}`); }
};

console.log('lead time');
test('no history → default', () => assert.equal(a.leadTimeDays([]), a.DEFAULT_LEAD_TIME_DAYS));
test('median ignores one slow order', () => assert.equal(a.leadTimeDays([3, 4, 90]), 4));
test('even count averages the middle', () => assert.equal(a.leadTimeDays([2, 3, 4, 5]), 4));
test('clamped to 60', () => assert.equal(a.leadTimeDays([200]), 60));
test('same-day delivery counts as one day', () => assert.equal(a.leadTimeDays([0.2]), 1));

console.log('learned reorder point');
test('2/day × (7 + 3) = 20', () => assert.equal(a.learnedReorderPoint({ unitsSold: 60, windowDays: 30, leadTimeDays: 7 }), 20));
test('no sales → nothing to learn', () => assert.equal(a.learnedReorderPoint({ unitsSold: 0 }), null));
test('slow seller still at least 1', () => assert.equal(a.learnedReorderPoint({ unitsSold: 1, windowDays: 30, leadTimeDays: 1 }), 1));
test('weighed goods keep decimals', () => assert.equal(a.learnedReorderPoint({ unitsSold: 3, windowDays: 30, leadTimeDays: 7, unitOfMeasure: 'kg' }), 1));
test('strings from Postgres', () => assert.equal(a.learnedReorderPoint({ unitsSold: '30.000', windowDays: '30', leadTimeDays: '2' }), 5));
test('unset current always suggested', () => assert.equal(a.reorderPointChanged(null, 4), true));
test('small change is noise', () => assert.equal(a.reorderPointChanged(10, 11), false));
test('20% change suggested', () => assert.equal(a.reorderPointChanged(10, 12), true));
test('one-unit change on tiny point is not', () => assert.equal(a.reorderPointChanged(2, 2.4), false));

console.log('stock health');
const base = { stock: 10, price: 20, costPrice: 10, soldLast14Days: 1, soldLast60Days: 5, ageDays: 100 };
const kinds = p => a.stockHealthIssues({ ...base, ...p }).map(i => i.kind);
test('healthy product has no issues', () => assert.deepEqual(kinds({}), []));
test('negative stock', () => assert.deepEqual(kinds({ stock: -3 }), ['negative_stock']));
test('selling at zero', () => assert.deepEqual(kinds({ stock: 0 }), ['selling_at_zero']));
test('zero stock, no recent sales is fine', () => assert.deepEqual(kinds({ stock: 0, soldLast14Days: 0 }), []));
test('below cost', () => assert.deepEqual(kinds({ price: 8 }), ['below_cost']));
test('missing cost', () => assert.deepEqual(kinds({ costPrice: null }), ['missing_cost']));
test('dead stock', () => assert.deepEqual(kinds({ soldLast14Days: 0, soldLast60Days: 0 }), ['dead_stock']));
test('new product is not dead yet', () => assert.deepEqual(kinds({ soldLast14Days: 0, soldLast60Days: 0, ageDays: 10 }), []));
test('untracked item: only price checks', () =>
    assert.deepEqual(kinds({ trackStock: false, stock: -5, costPrice: null, soldLast60Days: 0 }), []));
test('most serious first', () => assert.deepEqual(kinds({ stock: -1, costPrice: 30 }).slice(0, 2), ['negative_stock', 'below_cost']));

console.log('prices');
test('margin of 20 / 15 = 25%', () => assert.equal(a.marginOf(20, 15), 0.25));
test('price for 25% on 15 = 20', () => assert.equal(a.priceForMargin(15, 0.25), 20));
test('rounds UP to K0.50', () => assert.equal(a.priceForMargin(13, 0.25), 17.5));
test('float noise does not add a step', () => assert.equal(a.priceForMargin(7.5, 0.25), 10));
test('margin clamped at 90%', () => assert.equal(a.priceForMargin(1, 0.99), 10));
test('cost rose 15 → 18, shelf still 20: suggest 24', () => {
    const s = a.priceSuggestion({ price: 20, costPrice: 18, usualMargin: 0.25 });
    assert.equal(s.suggestedPrice, 24);
});
test('margin intact → no suggestion', () => assert.equal(a.priceSuggestion({ price: 20, costPrice: 15, usualMargin: 0.25 }), null));
test('within 2 points → no suggestion', () => assert.equal(a.priceSuggestion({ price: 20, costPrice: 15.3, usualMargin: 0.25 }), null));
test('no history uses 25% default', () => assert.equal(a.priceSuggestion({ price: 10, costPrice: 9, usualMargin: null }).suggestedPrice, 12));
test('no cost → nothing', () => assert.equal(a.priceSuggestion({ price: 10, costPrice: 0, usualMargin: 0.3 }), null));
test('median', () => assert.equal(a.median([3, 1, 2]), 2));

console.log('day summary');
const day = { storeName: 'Shop', dateLabel: '2026-12-17', currency: 'K', salesCount: 2, revenue: 150, profit: 40,
    cashVariance: -5, topItems: [{ name: 'Bread', quantity: 3 }], lowStockCount: 1, issueCount: 0 };
test('full message', () => assert.equal(a.formatDaySummary(day).message,
    '2 sales. Net sales: K150.00. Gross profit: K40.00. Till short by K5.00. Best sellers: Bread (3). 1 item to reorder.'));
test('title carries the total', () => assert.equal(a.formatDaySummary(day).title, 'Shop: 2026-12-17 — K150.00'));
test('no sales', () => assert.equal(a.formatDaySummary({ ...day, salesCount: 0 }).message, 'No sales recorded on 2026-12-17.'));
test('balanced till not mentioned', () => assert.ok(!a.formatDaySummary({ ...day, cashVariance: 0 }).message.includes('Till')));

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);

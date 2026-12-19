/**
 * The wholesale price rule on its own. No server, no database.
 *
 * `salepilot/utils/wholesalePricing.test.ts` pins the same numbers: the till
 * quotes the price and the server judges it, so the two must agree.
 *
 * Usage: npm run build && node tests/wholesale-rules.test.mjs
 */
import assert from 'node:assert/strict';
import { cleanPacks, cleanTiers, priceLine } from '../dist/services/wholesale-pricing.js';

let passed = 0;
const test = (name, fn) => {
    try { fn(); passed++; console.log(`  ok  ${name}`); }
    catch (err) { console.error(`  FAIL  ${name}\n        ${err.message}`); process.exitCode = 1; }
};

// K20 on the shelf, K18 wholesale, K17.50 from 12, a carton of 24 at K400.
const SOAP = { wholesalePrice: 18, priceTiers: [{ minQty: 12, price: 17.5 }], sellPacks: [{ name: 'Carton', units: 24, price: 400 }] };
const at = (qty, buyer, p = SOAP, shelf = 20) => priceLine(shelf, p, qty, buyer);

test('a retail customer pays the shelf price', () => assert.deepEqual(at(5, false), { unitPrice: 20, total: 100, soldAs: null, reason: null }));
test('a wholesale customer pays the wholesale price', () => assert.deepEqual(at(5, true), { unitPrice: 18, total: 90, soldAs: null, reason: 'wholesale' }));
test('a quantity break is open to everyone, from its exact quantity', () => {
    assert.equal(at(11, false).unitPrice, 20);
    assert.deepEqual(at(12, false), { unitPrice: 17.5, total: 210, soldAs: null, reason: 'break' });
});
test('a carton that does not divide evenly still comes to its price', () => {
    const r = at(24, false);
    assert.equal(r.total, 400);
    assert.equal(Math.round(r.unitPrice * 24 * 100) / 100, 400);
    assert.equal(r.soldAs, '1 × Carton (24)');
});
test('three cartons and five loose', () => {
    const r = at(77, true);
    assert.equal(r.total, 1287.5); // 3 × 400 + 5 × 17.50
    assert.equal(r.soldAs, '3 × Carton (24) + 5');
    assert.equal(Math.round(r.unitPrice * 77 * 100) / 100, 1287.5);
});
test('the largest pack is used first, then smaller ones', () => {
    const p = { sellPacks: [{ name: 'Dozen', units: 12, price: 210 }, { name: 'Carton', units: 24, price: 400 }] };
    assert.equal(at(37, false, p).soldAs, '1 × Carton (24) + 1 × Dozen (12) + 1');
    assert.equal(at(37, false, p).total, 630);
});
test('nothing ever costs more than the shelf price', () => {
    const p = { wholesalePrice: 25, priceTiers: [{ minQty: 2, price: 22 }], sellPacks: [{ name: 'Carton', units: 10, price: 250 }] };
    assert.deepEqual(at(10, true, p), { unitPrice: 20, total: 200, soldAs: null, reason: null });
});
test('a product with nothing set up is untouched', () => assert.deepEqual(at(3, true, {}), { unitPrice: 20, total: 60, soldAs: null, reason: null }));
test('goods sold by weight work in part units', () => assert.equal(at(50.5, false, { sellPacks: [{ name: 'Bag', units: 50, price: 900 }] }).total, 910));
test('half-filled and repeated rows are dropped', () => {
    assert.deepEqual(cleanTiers('[{"minQty":"48","price":"16.2"},{"minQty":12,"price":""},{"minQty":12,"price":18},{"minQty":12,"price":17}]'),
        [{ minQty: 12, price: 18 }, { minQty: 48, price: 16.2 }]);
    assert.deepEqual(cleanPacks([{ name: '', units: 24, price: 400 }, { name: 'x', units: 1, price: 5 }, null]),
        [{ name: 'Pack', units: 24, price: 400, barcode: null }]);
    assert.deepEqual(cleanTiers('not json'), []);
});
console.log(`\n${passed} passed`);

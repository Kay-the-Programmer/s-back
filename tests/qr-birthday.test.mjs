/**
 * The birthday window, tested on its own.
 *
 * No server, no database. This one rule decides whether a customer who scanned
 * a code is handed a discount, so the edges matter more than the middle: a
 * birthday on 1 January with the window reaching back into December, a window
 * of zero meaning "on the day only", and 29 February, which does not exist in
 * three years out of four.
 *
 * Usage:
 *   npm run build && node tests/qr-birthday.test.mjs
 */
import assert from 'node:assert/strict';
import { isWithinBirthdayWindow } from '../dist/services/qr-ordering.service.js';

let passed = 0;
const test = (name, fn) => {
    try {
        fn();
        passed++;
        console.log(`  ok  ${name}`);
    } catch (err) {
        console.error(`  FAIL  ${name}`);
        console.error(`        ${err.message}`);
        process.exitCode = 1;
    }
};

/** Noon, so no timezone offset can push a date onto the day either side. */
const on = (y, m, d) => new Date(y, m - 1, d, 12, 0, 0);

test('the day itself is in the window', () => {
    assert.equal(isWithinBirthdayWindow(6, 15, on(2026, 6, 15), 7), true);
});

test('a day with no birthday on record is never in the window', () => {
    assert.equal(isWithinBirthdayWindow(null, null, on(2026, 6, 15), 7), false);
    assert.equal(isWithinBirthdayWindow(6, null, on(2026, 6, 15), 7), false);
    assert.equal(isWithinBirthdayWindow(null, 15, on(2026, 6, 15), 7), false);
});

test('a window of seven days reaches a week either side', () => {
    assert.equal(isWithinBirthdayWindow(6, 15, on(2026, 6, 8), 7), true);
    assert.equal(isWithinBirthdayWindow(6, 15, on(2026, 6, 22), 7), true);
    assert.equal(isWithinBirthdayWindow(6, 15, on(2026, 6, 7), 7), false);
    assert.equal(isWithinBirthdayWindow(6, 15, on(2026, 6, 23), 7), false);
});

test('a window of nothing means on the day only', () => {
    assert.equal(isWithinBirthdayWindow(6, 15, on(2026, 6, 15), 0), true);
    assert.equal(isWithinBirthdayWindow(6, 15, on(2026, 6, 14), 0), false);
    assert.equal(isWithinBirthdayWindow(6, 15, on(2026, 6, 16), 0), false);
});

test('a New Year birthday is still in the window in December', () => {
    assert.equal(isWithinBirthdayWindow(1, 1, on(2026, 12, 28), 7), true);
    assert.equal(isWithinBirthdayWindow(1, 1, on(2026, 12, 25), 7), true);
    assert.equal(isWithinBirthdayWindow(1, 1, on(2026, 12, 24), 7), false);
});

test('a New Year’s Eve birthday is still in the window in January', () => {
    assert.equal(isWithinBirthdayWindow(12, 31, on(2027, 1, 3), 7), true);
    assert.equal(isWithinBirthdayWindow(12, 31, on(2027, 1, 7), 7), true);
    assert.equal(isWithinBirthdayWindow(12, 31, on(2027, 1, 8), 7), false);
});

test('a birthday halfway round the year is not in a week-long window', () => {
    assert.equal(isWithinBirthdayWindow(1, 1, on(2026, 7, 1), 7), false);
    assert.equal(isWithinBirthdayWindow(7, 1, on(2026, 1, 1), 7), false);
});

test('29 February is treated as the 28th, so it comes round every year', () => {
    // 2026 is not a leap year: the birthday still has to land somewhere.
    assert.equal(isWithinBirthdayWindow(2, 29, on(2026, 2, 28), 0), true);
    assert.equal(isWithinBirthdayWindow(2, 29, on(2026, 3, 1), 1), true);
    assert.equal(isWithinBirthdayWindow(2, 29, on(2026, 2, 20), 0), false);
});

test('a leap day does not shift anybody else’s window', () => {
    // 2028 IS a leap year, and 1 March is a day later in it than in 2026.
    assert.equal(isWithinBirthdayWindow(3, 1, on(2028, 3, 1), 0), true);
    assert.equal(isWithinBirthdayWindow(3, 1, on(2028, 2, 29), 1), true);
});

test('a very wide window takes in the whole year', () => {
    assert.equal(isWithinBirthdayWindow(1, 1, on(2026, 7, 1), 60), false);
    assert.equal(isWithinBirthdayWindow(1, 1, on(2026, 2, 20), 60), true);
});

test('nonsense dates are refused rather than guessed at', () => {
    assert.equal(isWithinBirthdayWindow(13, 1, on(2026, 1, 1), 7), false);
    assert.equal(isWithinBirthdayWindow(0, 1, on(2026, 1, 1), 7), false);
    assert.equal(isWithinBirthdayWindow(6, 32, on(2026, 6, 15), 7), false);
    assert.equal(isWithinBirthdayWindow(6, 0, on(2026, 6, 15), 7), false);
});

console.log(`\n${passed} checks passed`);

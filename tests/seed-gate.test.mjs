/**
 * The demo-seed gate, tested on its own.
 *
 * `seedDatabase()` runs on every backend boot and its store-scoped seeds pick
 * their target with an unordered `LIMIT 1`, so on the production box they were
 * writing 22 American-grocery demo products and 10 fictional suppliers into an
 * arbitrary real customer's shop. This predicate is the only thing standing
 * between that code and live data, so it gets checked in isolation: no server,
 * no database.
 *
 * Usage:
 *   npm run build && node tests/seed-gate.test.mjs
 */
import assert from 'node:assert/strict';
import { isDemoSeedEnabled } from '../dist/utils/seed-gate.js';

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

console.log('\nDemo seed gate\n');

test('production is off by default — the whole point', () => {
    assert.equal(isDemoSeedEnabled({ NODE_ENV: 'production' }), false);
});

test('production stays off when SEED_DEMO_DATA is absent or empty', () => {
    assert.equal(isDemoSeedEnabled({ NODE_ENV: 'production', SEED_DEMO_DATA: '' }), false);
    assert.equal(isDemoSeedEnabled({ NODE_ENV: 'production', SEED_DEMO_DATA: '   ' }), false);
});

test('a bare or unrecognised value never opens the gate in production', () => {
    for (const v of ['maybe', 'TRUE_ISH', 'on', '2', 'null', 'undefined']) {
        assert.equal(isDemoSeedEnabled({ NODE_ENV: 'production', SEED_DEMO_DATA: v }), false, v);
    }
});

test('development seeds as it always has — developers rely on it', () => {
    assert.equal(isDemoSeedEnabled({ NODE_ENV: 'development' }), true);
    assert.equal(isDemoSeedEnabled({ NODE_ENV: 'test' }), true);
    assert.equal(isDemoSeedEnabled({}), true);
});

test('SEED_DEMO_DATA opts a production-mode box in, explicitly', () => {
    for (const v of ['true', 'TRUE', ' True ', '1', 'yes']) {
        assert.equal(isDemoSeedEnabled({ NODE_ENV: 'production', SEED_DEMO_DATA: v }), true, v);
    }
});

test('SEED_DEMO_DATA=false opts a dev box out', () => {
    for (const v of ['false', 'FALSE', ' False ', '0', 'no']) {
        assert.equal(isDemoSeedEnabled({ NODE_ENV: 'development', SEED_DEMO_DATA: v }), false, v);
    }
});

test('reads process.env when given no argument', () => {
    const saved = { node: process.env.NODE_ENV, flag: process.env.SEED_DEMO_DATA };
    try {
        process.env.NODE_ENV = 'production';
        delete process.env.SEED_DEMO_DATA;
        assert.equal(isDemoSeedEnabled(), false);
        process.env.SEED_DEMO_DATA = 'true';
        assert.equal(isDemoSeedEnabled(), true);
    } finally {
        if (saved.node === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved.node;
        if (saved.flag === undefined) delete process.env.SEED_DEMO_DATA; else process.env.SEED_DEMO_DATA = saved.flag;
    }
});

console.log(`\n${passed} passed${process.exitCode ? ' — with failures' : ''}\n`);

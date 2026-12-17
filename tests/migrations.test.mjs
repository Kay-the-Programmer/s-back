/**
 * The versioned-migration runner, on a fake client (no database needed):
 * order, run-once, rollback + stop on failure, advisory lock always released.
 *
 * Usage: npm run build && node tests/migrations.test.mjs
 */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { runPendingMigrations, loadMigrations } from '../dist/migrations/runner.js';

let passed = 0;
const test = async (name, fn) => {
    try { await fn(); passed++; console.log(`  ok  ${name}`); }
    catch (err) { console.error(`  FAIL  ${name}\n        ${err.message}`); process.exitCode = 1; }
};

function fakeClient(applied = []) {
    const ids = new Set(applied);
    const log = [];
    return {
        log, ids,
        async query(sql, params) {
            const s = sql.trim();
            log.push(s.split(/\s+/).slice(0, 2).join(' '));
            if (s.startsWith('SELECT id FROM schema_migrations')) return { rows: [...ids].map(id => ({ id })) };
            if (s.startsWith('INSERT INTO schema_migrations')) ids.add(params[0]);
            return { rows: [] };
        },
    };
}
const mig = (id, ran, fail) => ({ id, up: async () => { if (fail) throw new Error('boom'); ran.push(id); } });

console.log('\nMigration runner\n');

await test('applies pending migrations in order and records them', async () => {
    const ran = []; const c = fakeClient();
    const out = await runPendingMigrations(c, [mig('0001_a', ran), mig('0002_b', ran)]);
    assert.deepEqual(out, ['0001_a', '0002_b']);
    assert.deepEqual(ran, ['0001_a', '0002_b']);
    assert.ok(c.ids.has('0002_b'));
});

await test('skips migrations already applied', async () => {
    const ran = []; const c = fakeClient(['0001_a']);
    await runPendingMigrations(c, [mig('0001_a', ran), mig('0002_b', ran)]);
    assert.deepEqual(ran, ['0002_b']);
});

await test('a failure rolls back, stops later migrations, and throws', async () => {
    const ran = []; const c = fakeClient();
    await assert.rejects(
        runPendingMigrations(c, [mig('0001_a', ran, true), mig('0002_b', ran)]),
        /0001_a failed and was rolled back/);
    assert.deepEqual(ran, []);
    assert.ok(!c.ids.has('0001_a'));
    assert.ok(c.log.includes('ROLLBACK'));
});

await test('the advisory lock is released even after a failure', async () => {
    const c = fakeClient();
    await runPendingMigrations(c, [mig('0001_a', [], true)]).catch(() => {});
    assert.ok(c.log.some(l => l.startsWith('SELECT pg_advisory_unlock')));
});

await test('the shipped folder loads, ids are unique and sorted', () => {
    const ids = loadMigrations(fileURLToPath(new URL('../dist/migrations/', import.meta.url))).map(m => m.id);
    assert.ok(ids.includes('0001_ledger_integrity'));
    assert.deepEqual(ids, [...ids].sort());
    assert.equal(new Set(ids).size, ids.length);
});

console.log(`\n${passed} passed\n`);

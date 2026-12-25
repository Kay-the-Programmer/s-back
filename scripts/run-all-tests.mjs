/**
 * Run every backend suite in one go, and report all of them.
 *
 * The suites are standalone .mjs files that talk to a live API and a live
 * database, so they cannot run under a unit-test runner. Before this, CI ran
 * exactly one of them and the other forty-odd only ran when somebody
 * remembered to, which meant they only ever caught what was already
 * suspected.
 *
 * Two deliberate choices:
 *
 *   - It keeps going after a failure and fails at the end. Stopping at the
 *     first red hides every suite behind it, and when a schema change breaks
 *     things it usually breaks several at once - you want the whole list.
 *
 *   - It strips a leading `npm run build` off a suite's script. Eleven of
 *     them rebuild first so they work standalone; in a run of 43 that is
 *     eleven redundant builds. The caller builds once beforehand.
 *
 * Usage:
 *   node scripts/run-all-tests.mjs
 *   node scripts/run-all-tests.mjs --only=test:books,test:tax
 *   node scripts/run-all-tests.mjs --skip=test:store-deletion
 *   node scripts/run-all-tests.mjs --part=1/2
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const arg = (name) => {
    const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3).split(',').map((s) => s.trim()).filter(Boolean) : [];
};

const only = arg('only');
const skip = arg('skip');
// The first half, or the second: see the CI workflow for why.
const [part, parts] = (arg('part')[0] ?? '1/1').split('/').map(Number);

const scripts = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts;

// Matched on what the script DOES, not what it is called: `test:all` is a
// test:* script too, so discovering it would make this file spawn itself,
// once per suite, forever. Keying off the filename survives a rename.
const SELF = 'run-all-tests';

const suites = Object.keys(scripts)
    .filter((k) => k.startsWith('test:'))
    .filter((k) => !scripts[k].includes(SELF))
    .filter((k) => (only.length ? only.includes(k) : true))
    .filter((k) => !skip.includes(k))
    .filter((_, i, all) => Math.floor((i * parts) / all.length) === part - 1);

if (!suites.length) {
    console.error('No suites matched.');
    process.exit(1);
}

// `npm run build && node tests/x.mjs` -> `node tests/x.mjs`
const command = (name) => scripts[name].replace(/^\s*npm run build\s*&&\s*/, '');

console.log(`Running ${suites.length} suite${suites.length === 1 ? '' : 's'}\n`);

const failed = [];
const started = Date.now();

for (const name of suites) {
    const t0 = Date.now();
    const run = spawnSync(command(name), { shell: true, encoding: 'utf8' });
    const secs = ((Date.now() - t0) / 1000).toFixed(0);
    const output = `${run.stdout || ''}${run.stderr || ''}`;
    const ok = run.status === 0;

    if (!ok) failed.push({ name, output, status: run.status });

    // One line per suite, with its own summary line if it printed one.
    const summary = output.split('\n').reverse()
        .find((l) => /checks passed|passed,|All checks/i.test(l))?.trim() ?? '';
    console.log(`${ok ? 'pass' : 'FAIL'}  ${name.padEnd(22)} ${String(secs).padStart(3)}s  ${summary.slice(0, 70)}`);
}

console.log(`\n${suites.length - failed.length}/${suites.length} suites passed in ${((Date.now() - started) / 1000).toFixed(0)}s`);

if (failed.length) {
    for (const f of failed) {
        console.error(`\n${'='.repeat(70)}\n${f.name} (exit ${f.status})\n${'='.repeat(70)}`);
        console.error(f.output.split('\n').slice(-40).join('\n'));
    }
    console.error(`\n${failed.length} suite${failed.length === 1 ? '' : 's'} failed: ${failed.map((f) => f.name).join(', ')}`);
    process.exit(1);
}

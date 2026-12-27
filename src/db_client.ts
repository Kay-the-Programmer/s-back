import { AsyncLocalStorage } from 'async_hooks';
import express from 'express';
import { Pool, PoolConfig, types } from 'pg';
import dotenv from 'dotenv';

dotenv.config();

import { BUSINESS_TZ } from './utils/businessTime';

// NUMERIC/DECIMAL (OID 1700) arrives as a string by default. Every money column
// (sales.subtotal, accounts.balance, …) is NUMERIC, and consumers sum these values
// with `+` — with strings that concatenates instead of adds, silently corrupting
// report totals. Parse to number at the driver boundary so the whole API serves
// real numbers.
types.setTypeParser(1700, (v: string) => parseFloat(v));

// DATE (OID 1082) is a calendar day, not an instant — an invoice due on the 11th
// is due on the 11th in every timezone. The driver's default turns it into a JS
// Date at the SERVER's local midnight, which then serialises to an instant and
// lands on the previous day for any client behind the server. Handing back the
// raw `YYYY-MM-DD` keeps a date a date, and lets `toCamelCase` tell it apart
// from a real timestamp — the column type is the only place that distinction
// survives, since `date` is a DATE on expenses but a timestamptz on payments.
types.setTypeParser(1082, (v: string) => v);

// SSL when explicitly requested (DB_SSL=true, e.g. managed Postgres), or in
// production UNLESS explicitly disabled (DB_SSL=false — e.g. a containerized
// Postgres on the same host, which has no SSL support).
const useSsl = process.env.DB_SSL === 'true'
    || (process.env.NODE_ENV === 'production' && process.env.DB_SSL !== 'false');

const num = (v: string | undefined, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : fallback;
};

const settings: PoolConfig = {
    connectionString: process.env.DATABASE_URL,
    ssl: useSsl ? { rejectUnauthorized: false } : undefined,

    // The pg defaults are max 10 with no timeouts of any kind, which makes one
    // slow query everybody's problem: a heavy report on a large shop holds its
    // connection until it finishes, ten of those exhaust the pool, and then
    // every OTHER shop's till stops responding too. These three bounds mean a
    // pathological query dies instead of spreading.
    max: num(process.env.DB_POOL_MAX, 15),

    // No single statement in a point-of-sale request is legitimately slower
    // than this. Migrations are exempted explicitly (see init_db), because
    // they genuinely can take longer on a large table.
    statement_timeout: num(process.env.DB_STATEMENT_TIMEOUT_MS, 30_000),

    // Fail fast when the pool is saturated rather than queueing forever: a
    // till that reports an error can be retried, one that hangs cannot.
    connectionTimeoutMillis: num(process.env.DB_CONNECT_TIMEOUT_MS, 10_000),

    idleTimeoutMillis: num(process.env.DB_IDLE_TIMEOUT_MS, 30_000),

    // Every session reckons calendar days in the shop's timezone, not UTC, so
    // DATE(s.timestamp), '2026-12-17'::date bounds and NOW()::date all put a
    // sale rung at 00:30 on the day it was actually rung. Instants are
    // unaffected: timestamptz values still round-trip exactly.
    //
    // JIT compiles a query before running it. It pays off on queries that run
    // for minutes; ours take a second at most, and compiling cost up to half.
    options: `-c TimeZone=${BUSINESS_TZ} -c jit=off`,
};

const pool = new Pool(settings);

/**
 * A lane of its own for heavy reports: two connections, however many are asked
 * for. A report runs up to eight queries at once, and on a small server one
 * shop's yearly report made every other shop's sale fourteen times slower. Here
 * they wait for each other instead, and the tills keep the rest.
 */
const reportPool = new Pool({
    ...settings,
    max: num(process.env.DB_REPORT_POOL_MAX, 2),
    statement_timeout: num(process.env.DB_REPORT_TIMEOUT_MS, 20_000),
    // Waiting for a turn here is normal, so allow longer for it.
    connectionTimeoutMillis: num(process.env.DB_REPORT_WAIT_MS, 25_000),
    options: `${settings.options} -c max_parallel_workers_per_gather=0`,
});

const reporting = new AsyncLocalStorage<boolean>();

/** Every `db.query` made inside `work()`, however deep, takes the report lane. */
export const asReport = <T>(work: () => T): T => reporting.run(true, work);

/** Put before a report's handler (and after its permission checks). Reads only. */
export const heavyReport: express.RequestHandler = (_req, _res, next) => asReport(() => next());

// A dropped/errored idle client emits 'error' on the pool; without a handler
// Node treats it as an uncaught exception and crashes the whole process.
for (const p of [pool, reportPool]) {
    p.on('error', (err) => {
        console.error('[db] Unexpected error on idle client:', err.message);
    });
}

export default {
    query: (text: string, params?: any[]) => (reporting.getStore() ? reportPool : pool).query(text, params),
    // Expose the pool for scripts like seeding to manage connection lifecycle
    _pool: pool,
    _reportPool: reportPool,
};
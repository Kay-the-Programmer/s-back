/**
 * Shaping an answer: date windows, money, tables.
 *
 * Two things here matter more than they look.
 *
 * WINDOWS ARE DERIVED FROM `asOf`, NEVER FROM THE CLOCK. Every range is
 * computed from the instant recorded on the run, so re-running a question
 * against unchanged data gives the same window and therefore the same figures.
 * A rule that called `new Date()` inside itself would quietly make the agent
 * non-deterministic at midnight.
 *
 * DAY BOUNDARIES ARE UTC, and every answer says so in its basis lines. A store
 * two hours ahead of UTC has a "today" that starts at 02:00 local, which is
 * before any shop opens, so the window holds a full trading day — but it is
 * stated rather than assumed, because a shopkeeper comparing the agent with the
 * till roll deserves to know where the line was drawn.
 */

import type { AgentContext, AgentMetric, AgentPlan, AgentTable } from './types';
import { num, round2 } from './rules';

export type Window = { from: Date; to: Date; label: string; days: number };

const startOfUtcDay = (d: Date): Date =>
    new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

const addDays = (d: Date, n: number): Date => new Date(d.getTime() + n * 86400000);

/** `today`, `week`, … → a half-open window ending at the end of `asOf`'s day. */
export const windowForPeriod = (period: string, asOf: Date): Window => {
    const dayStart = startOfUtcDay(asOf);
    const tomorrow = addDays(dayStart, 1);
    switch (period) {
        case 'yesterday':
            return { from: addDays(dayStart, -1), to: dayStart, label: 'yesterday', days: 1 };
        case 'week':
            return { from: addDays(dayStart, -6), to: tomorrow, label: 'the last 7 days', days: 7 };
        case 'month': {
            const from = new Date(Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth(), 1));
            return { from, to: tomorrow, label: 'this month', days: Math.max(1, Math.round((tomorrow.getTime() - from.getTime()) / 86400000)) };
        }
        case 'quarter': {
            const q = Math.floor(asOf.getUTCMonth() / 3) * 3;
            const from = new Date(Date.UTC(asOf.getUTCFullYear(), q, 1));
            return { from, to: tomorrow, label: 'this quarter', days: Math.max(1, Math.round((tomorrow.getTime() - from.getTime()) / 86400000)) };
        }
        case 'year': {
            const from = new Date(Date.UTC(asOf.getUTCFullYear(), 0, 1));
            return { from, to: tomorrow, label: 'this year', days: Math.max(1, Math.round((tomorrow.getTime() - from.getTime()) / 86400000)) };
        }
        case 'today':
        default:
            return { from: dayStart, to: tomorrow, label: 'today', days: 1 };
    }
};

/** A rolling window of N whole days, the last of which is `asOf`'s own day. */
export const windowForDays = (days: number, asOf: Date): Window => {
    const n = Math.max(1, Math.round(num(days)));
    const dayStart = startOfUtcDay(asOf);
    return {
        from: addDays(dayStart, -(n - 1)),
        to: addDays(dayStart, 1),
        label: n === 1 ? 'today' : `the last ${n} days`,
        days: n,
    };
};

/** The window an action's params ask for: an explicit period wins over days. */
export const windowFor = (params: Record<string, unknown>, asOf: Date): Window => {
    if (typeof params.period === 'string') return windowForPeriod(params.period, asOf);
    if (params.days !== undefined && params.days !== null) return windowForDays(num(params.days), asOf);
    return windowForPeriod('today', asOf);
};

/** One money format for the whole agent, and it never rounds to the nearest unit. */
export const money = (ctx: AgentContext, value: unknown): string => {
    const n = round2(num(value));
    const body = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return `${n < 0 ? '-' : ''}${ctx.currency.symbol}${body}`;
};

export const qty = (value: unknown): string => {
    const n = num(value);
    return Number.isInteger(n) ? String(n) : String(round2(n));
};

export const pct = (value: unknown): string => `${round2(num(value))}%`;

export const metric = (label: string, value: string, raw?: number | null): AgentMetric => ({ label, value, raw: raw ?? null });

/**
 * Trim a table to the policy's row cap and say what was left out.
 *
 * The cap is fixed per store rather than per question, so "show me dead stock"
 * returns the same rows today as it did yesterday on the same data — a table
 * whose length depended on how the question was phrased would make two correct
 * answers look like a disagreement.
 */
export const capped = (table: AgentTable, maxRows: number): AgentTable => {
    if (table.rows.length <= maxRows) return table;
    const hidden = table.rows.length - maxRows;
    return {
        ...table,
        rows: table.rows.slice(0, maxRows),
        note: [table.note, `${hidden} more row${hidden === 1 ? '' : 's'} not shown.`].filter(Boolean).join(' '),
    };
};

/**
 * Build a plan with every field present.
 *
 * Clients render whatever is non-empty, so an action that forgets `changes`
 * must still produce `changes: []` rather than `undefined` — a missing array
 * and an empty one are the difference between "nothing will change" and "we
 * don't know what will change".
 */
export const planOf = (
    actionId: string,
    params: Record<string, unknown>,
    parts: Partial<Omit<AgentPlan, 'actionId' | 'params'>>,
): AgentPlan => ({
    actionId,
    params,
    headline: '',
    metrics: [],
    findings: [],
    tables: [],
    changes: [],
    basis: [],
    requiresOverride: null,
    handoff: null,
    ...parts,
});

/** The line every answer carries: when it was taken, and on what boundary. */
export const windowBasis = (w: Window, asOf: Date): string =>
    `Window: ${w.label} — ${w.from.toISOString().slice(0, 16).replace('T', ' ')} to ${w.to.toISOString().slice(0, 16).replace('T', ' ')} UTC, as of ${asOf.toISOString().slice(0, 16).replace('T', ' ')} UTC.`;

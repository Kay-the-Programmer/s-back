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
 * DAYS ARE THE SHOP'S TRADING DAYS (utils/businessTime), the ones Reports and
 * the dashboard use. They used to be UTC days, which begin at 02:00 in Lusaka:
 * a bar's sales between midnight and two were told apart from the rest of the
 * night, and "today" here was never the dashboard's today. Every answer still
 * says where the line was drawn, in the shop's own time.
 */

import type { AgentContext, AgentMetric, AgentPlan, AgentTable } from './types';
import { num, round2 } from './rules';
import { BUSINESS_TZ, dayStartIso, localDateOf } from '../../utils/businessTime';
import { tradingToday } from '../metricsPeriod';
import { addDays } from '../receivables';

export type Window = { from: Date; to: Date; label: string; days: number };

/** What a window needs from the run: the instant, and when the shop's day starts. */
type Anchor = Pick<AgentContext, 'asOf' | 'dayStartHour'>;

/** The half-open window of trading days [first, last]. */
const daysWindow = (first: string, last: string, label: string, { dayStartHour }: Anchor): Window => ({
    from: new Date(dayStartIso(first, dayStartHour)),
    to: new Date(dayStartIso(addDays(last, 1), dayStartHour)),
    label,
    days: Math.round((Date.parse(last) - Date.parse(first)) / 86400000) + 1,
});

const todayOf = (at: Anchor): string => tradingToday(at.dayStartHour, at.asOf.getTime());

/** `today`, `week`, … → a half-open window ending at the end of `asOf`'s day. */
export const windowForPeriod = (period: string, at: Anchor): Window => {
    const today = todayOf(at);
    const [year, month] = [today.slice(0, 4), Number(today.slice(5, 7))];
    const firstOf = (m: number) => `${year}-${String(m).padStart(2, '0')}-01`;
    switch (period) {
        case 'yesterday': return daysWindow(addDays(today, -1), addDays(today, -1), 'yesterday', at);
        case 'week': return daysWindow(addDays(today, -6), today, 'the last 7 days', at);
        case 'month': return daysWindow(firstOf(month), today, 'this month', at);
        case 'quarter': return daysWindow(firstOf(Math.floor((month - 1) / 3) * 3 + 1), today, 'this quarter', at);
        case 'year': return daysWindow(firstOf(1), today, 'this year', at);
        case 'today':
        default: return daysWindow(today, today, 'today', at);
    }
};

/** A rolling window of N whole days, the last of which is `asOf`'s own day. */
export const windowForDays = (days: number, at: Anchor): Window => {
    const n = Math.max(1, Math.round(num(days)));
    const today = todayOf(at);
    return daysWindow(addDays(today, -(n - 1)), today, n === 1 ? 'today' : `the last ${n} days`, at);
};

/** The window an action's params ask for: an explicit period wins over days. */
export const windowFor = (params: Record<string, unknown>, at: Anchor): Window => {
    if (typeof params.period === 'string') return windowForPeriod(params.period, at);
    if (params.days !== undefined && params.days !== null) return windowForDays(num(params.days), at);
    return windowForPeriod('today', at);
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
    `Window: ${w.label} — ${shopTime(w.from)} to ${shopTime(w.to)}, as of ${shopTime(asOf)} (shop time).`;

/** '2026-12-26 06:00' on the shop's clock. */
const shopTime = (d: Date): string =>
    `${localDateOf(d)} ${new Intl.DateTimeFormat('en-GB', { timeZone: BUSINESS_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d)}`;

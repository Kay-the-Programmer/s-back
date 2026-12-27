/**
 * The run loop: resolve → gate → plan → (confirm) → apply → record.
 *
 * The important property is the SEPARATION OF PLAN AND APPLY. A question that
 * would change records is answered with a proposal and a hash of that
 * proposal; applying it quotes the hash, and the apply executes the STORED
 * plan rather than recomputing one. A confirmation therefore authorises the
 * exact rows the shopkeeper read, not "whatever the agent concludes a second
 * later" — which on a busy till is a different thing.
 *
 * Everything is written to `agent_runs`: the sentence, the action, the params,
 * the plan, its hash, the instant it was anchored to, who confirmed it and
 * which manager authorisation was spent. Routing is deterministic, so that row
 * is enough to replay any run exactly.
 */

import crypto from 'crypto';
import db from '../../db_client';
import { generateId } from '../../utils/helpers';
import { getDayStartHour } from '../../utils/dayStart';
import { consumeOverride, OverrideError } from '../override.service';
import { loadStoreConfig } from './queries';
import { resolve, readParams } from './resolve';
import { actionById, actionsFor, catalogueFor, matchablesFor, monitorsFor, startersFor } from './registry';
import { sortFindings } from './rules';
import { restockList } from '../restock.service';
import type {
    ActionSpec, AgentAnswer, AgentContext, AgentPlan, AppliedResult, Finding,
} from './types';

/** How long a proposal stays confirmable. Long enough to read, short enough
 *  that the figures behind it are still the figures. */
export const PLAN_TTL_SECONDS = 600;

/* --------------------------------- hashing -------------------------------- */

/**
 * A stable hash of a plan.
 *
 * Keys are sorted at every level before serialising, because `JSON.stringify`
 * preserves insertion order — two structurally identical plans built by
 * different code paths would otherwise hash differently and a valid
 * confirmation would be refused.
 */
const canonical = (value: unknown): string => {
    if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    const entries = Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
};

export const hashPlan = (plan: AgentPlan): string =>
    crypto.createHash('sha256').update(canonical(plan)).digest('hex');

/* -------------------------------- context --------------------------------- */

export const buildContext = async (
    storeId: string,
    user: { id: string; name: string; role: string },
    asOf?: Date,
): Promise<AgentContext> => {
    const [cfg, dayStartHour] = await Promise.all([loadStoreConfig(storeId), getDayStartHour(storeId)]);
    return {
        storeId,
        user,
        policy: cfg.policy,
        // Truncated to the second: a plan hash must not change because two
        // requests were a millisecond apart.
        asOf: new Date(Math.floor((asOf ?? new Date()).getTime() / 1000) * 1000),
        dayStartHour,
        currency: cfg.currency,
        overrideId: null,
    };
};

/* ------------------------------- persistence ------------------------------ */

const recordRun = async (args: {
    ctx: AgentContext;
    utterance: string;
    actionId: string | null;
    status: AgentAnswer['status'];
    score: number;
    params: Record<string, unknown>;
    plan: AgentPlan | null;
    planHash: string | null;
}): Promise<string> => {
    const id = generateId('agr');
    await db.query(
        `INSERT INTO agent_runs
            (id, store_id, user_id, user_name, utterance, action_id, status, score, params, plan, plan_hash, as_of)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12)`,
        [
            id, args.ctx.storeId, args.ctx.user.id, args.ctx.user.name,
            args.utterance.slice(0, 2000), args.actionId, args.status, args.score,
            JSON.stringify(args.params ?? {}),
            args.plan ? JSON.stringify(args.plan) : null,
            args.planHash, args.ctx.asOf.toISOString(),
        ],
    );
    return id;
};

/* --------------------------------- asking --------------------------------- */

const effectStatus = (action: ActionSpec, plan: AgentPlan): AgentAnswer['status'] => {
    if (action.effect === 'observe') return 'answered';
    if (action.effect === 'handoff') return 'handoff';
    // Nothing to write is nothing to confirm: an action that found no work
    // answers rather than asking for permission it does not need.
    if (plan.changes.length === 0) return 'answered';
    if (action.effect === 'authorized' || plan.requiresOverride) return 'needs_authorization';
    return 'needs_confirmation';
};

const confirmPrompt = (action: ActionSpec, plan: AgentPlan): string => {
    const n = plan.changes.length;
    const subject = n === 1 ? plan.changes[0].subject : `${n} records`;
    return plan.requiresOverride
        ? `${action.title}: ${subject}. This needs a manager's PIN.`
        : `${action.title}: ${subject}. Apply this?`;
};

/** Run one action with explicit params — the path a client's button takes. */
export const runAction = async (
    ctx: AgentContext,
    actionId: string,
    params: Record<string, unknown>,
    utterance = '',
): Promise<AgentAnswer> => {
    const allowed = actionsFor(ctx.user.role).find(a => a.id === actionId);
    if (!allowed) {
        // Unknown id and "not yours to run" answer the same way, deliberately:
        // the catalogue a role is served is the catalogue it may ask about, and
        // distinguishing the two tells a cashier what exists above them.
        const id = await recordRun({ ctx, utterance, actionId, status: 'unsupported', score: 0, params, plan: null, planHash: null });
        return {
            runId: id,
            status: 'unsupported',
            suggestions: startersFor(ctx.user.role).map(a => ({ id: a.id, title: a.title, summary: a.summary })),
            trace: { utterance, matched: null, score: 0, params, asOf: ctx.asOf.toISOString() },
        };
    }

    // Defaults are filled in from the action's own specs, so a button press and
    // a sentence that reached the same action answer identically.
    const defaults = readParams('', allowed.params).params;
    const merged = { ...defaults, ...params };
    const missing = allowed.params
        .filter(p => p.required && (merged[p.name] === undefined || merged[p.name] === null || merged[p.name] === ''))
        .map(p => p.name);

    if (missing.length) {
        const id = await recordRun({ ctx, utterance, actionId, status: 'needs_input', score: 0, params: merged, plan: null, planHash: null });
        return {
            runId: id,
            status: 'needs_input',
            action: { id: allowed.id, title: allowed.title, domain: allowed.domain, effect: allowed.effect },
            needs: allowed.params.filter(p => missing.includes(p.name)),
            trace: { utterance, matched: allowed.id, score: 0, params: merged, asOf: ctx.asOf.toISOString() },
        };
    }

    const plan = await allowed.plan(ctx, merged);
    plan.findings = sortFindings(plan.findings);
    const status = effectStatus(allowed, plan);
    const planHash = hashPlan(plan);
    const runId = await recordRun({ ctx, utterance, actionId, status, score: 0, params: merged, plan, planHash });

    return {
        runId,
        status,
        action: { id: allowed.id, title: allowed.title, domain: allowed.domain, effect: allowed.effect },
        plan,
        confirm: status === 'needs_confirmation' || status === 'needs_authorization'
            ? {
                planId: runId,
                planHash,
                expiresAt: new Date(ctx.asOf.getTime() + PLAN_TTL_SECONDS * 1000).toISOString(),
                prompt: confirmPrompt(allowed, plan),
            }
            : undefined,
        trace: { utterance, matched: allowed.id, score: 0, params: merged, asOf: ctx.asOf.toISOString() },
    };
};

/** Answer one sentence. */
export const ask = async (ctx: AgentContext, utterance: string): Promise<AgentAnswer> => {
    const text = String(utterance ?? '').trim();
    const candidates = matchablesFor(ctx.user.role);
    const resolution = resolve(text, candidates);

    if (resolution.kind === 'unsupported') {
        const runId = await recordRun({ ctx, utterance: text, actionId: null, status: 'unsupported', score: resolution.score, params: {}, plan: null, planHash: null });
        return {
            runId,
            status: 'unsupported',
            suggestions: startersFor(ctx.user.role).map(a => ({ id: a.id, title: a.title, summary: a.summary })),
            trace: { utterance: text, matched: null, score: resolution.score, params: {}, asOf: ctx.asOf.toISOString() },
        };
    }

    if (resolution.kind === 'ambiguous') {
        const choices = resolution.candidates.slice(0, 3)
            .map(c => actionById(c.id))
            .filter((a): a is ActionSpec => Boolean(a))
            .map(a => ({ id: a.id, title: a.title, summary: a.summary }));
        const runId = await recordRun({ ctx, utterance: text, actionId: null, status: 'ambiguous', score: resolution.score, params: {}, plan: null, planHash: null });
        return {
            runId,
            status: 'ambiguous',
            choices,
            trace: { utterance: text, matched: null, score: resolution.score, params: {}, asOf: ctx.asOf.toISOString() },
        };
    }

    const action = actionById(resolution.actionId)!;

    if (resolution.missing.length) {
        const runId = await recordRun({ ctx, utterance: text, actionId: action.id, status: 'needs_input', score: resolution.score, params: resolution.params, plan: null, planHash: null });
        return {
            runId,
            status: 'needs_input',
            action: { id: action.id, title: action.title, domain: action.domain, effect: action.effect },
            needs: action.params.filter(p => resolution.missing.includes(p.name)),
            trace: { utterance: text, matched: action.id, score: resolution.score, params: resolution.params, asOf: ctx.asOf.toISOString() },
        };
    }

    const plan = await action.plan(ctx, resolution.params);
    plan.findings = sortFindings(plan.findings);
    const status = effectStatus(action, plan);
    const planHash = hashPlan(plan);
    const runId = await recordRun({ ctx, utterance: text, actionId: action.id, status, score: resolution.score, params: resolution.params, plan, planHash });

    return {
        runId,
        status,
        action: { id: action.id, title: action.title, domain: action.domain, effect: action.effect },
        plan,
        confirm: status === 'needs_confirmation' || status === 'needs_authorization'
            ? {
                planId: runId,
                planHash,
                expiresAt: new Date(ctx.asOf.getTime() + PLAN_TTL_SECONDS * 1000).toISOString(),
                prompt: confirmPrompt(action, plan),
            }
            : undefined,
        trace: { utterance: text, matched: action.id, score: resolution.score, params: resolution.params, asOf: ctx.asOf.toISOString() },
    };
};

/* ------------------------------- confirming -------------------------------- */

export class AgentError extends Error {
    constructor(message: string, readonly status = 400) { super(message); }
}

/**
 * Apply a plan that was proposed earlier.
 *
 * Every condition is in the lookup: right store, not already applied, inside
 * its window, and the hash the caller quotes matches the plan on the row. The
 * row is then claimed with an UPDATE that repeats `applied_at IS NULL`, so two
 * taps on Confirm cannot apply the same plan twice — the second finds nothing
 * to claim and is told the work is already done.
 */
export const confirm = async (
    ctx: AgentContext,
    planId: string,
    planHash: string,
    overrideId?: string | null,
): Promise<{ runId: string; result: AppliedResult }> => {
    const { rows } = await db.query(
        `SELECT id, action_id, status, params, plan, plan_hash, as_of, applied_at
           FROM agent_runs
          WHERE id = $1 AND store_id = $2`,
        [planId, ctx.storeId],
    );
    const row = rows[0];
    if (!row) throw new AgentError('That plan is not available any more. Ask again.', 404);
    if (row.applied_at) throw new AgentError('That plan has already been applied.', 409);
    if (row.status !== 'needs_confirmation' && row.status !== 'needs_authorization') {
        throw new AgentError('That run had nothing to apply.', 400);
    }
    if (!row.plan_hash || row.plan_hash !== planHash) {
        throw new AgentError('This proposal has changed since you read it. Ask again for a fresh plan.', 409);
    }
    if (Date.now() - new Date(row.as_of).getTime() > PLAN_TTL_SECONDS * 1000) {
        throw new AgentError('That plan is too old to apply. Ask again for current figures.', 410);
    }

    const action = actionsFor(ctx.user.role).find(a => a.id === row.action_id);
    if (!action?.apply) throw new AgentError('You cannot apply this action.', 403);

    const plan = row.plan as AgentPlan;

    // A manager's PIN, where the plan said one was needed. Spent BEFORE the
    // write and in one atomic statement, so an authorisation cannot be reused
    // by two confirmations arriving together.
    let authorizedBy: string | null = null;
    if (plan.requiresOverride || action.effect === 'authorized') {
        try {
            const spent = await consumeOverride({
                overrideId,
                storeId: ctx.storeId,
                action: plan.requiresOverride?.action ?? 'pay_out',
                amount: plan.requiresOverride?.amount ?? 0,
            });
            authorizedBy = spent.authorizedBy;
        } catch (e) {
            if (e instanceof OverrideError) throw new AgentError(e.message, 403);
            throw e;
        }
    }

    // Claim the row first. Whoever claims it does the work; everybody else is
    // told it is already done.
    const claim = await db.query(
        `UPDATE agent_runs
            SET applied_at = NOW(), applied_by = $3, applied_by_id = $4, override_id = $5
          WHERE id = $1 AND store_id = $2 AND applied_at IS NULL
          RETURNING id`,
        [planId, ctx.storeId, ctx.user.name, ctx.user.id, overrideId ?? null],
    );
    if (!claim.rowCount) throw new AgentError('That plan has already been applied.', 409);

    let result: AppliedResult;
    try {
        result = await action.apply({ ...ctx, overrideId: overrideId ?? null }, plan);
    } catch (e: any) {
        // The claim is released so a genuine failure can be retried, and the
        // reason is kept on the row.
        await db.query(
            `UPDATE agent_runs SET applied_at = NULL, applied_by = NULL, applied_by_id = NULL,
                                   result = $2::jsonb
              WHERE id = $1`,
            [planId, JSON.stringify({ error: String(e?.message ?? e).slice(0, 500) })],
        );
        throw e;
    }

    await db.query(
        `UPDATE agent_runs SET status = 'applied', result = $2::jsonb WHERE id = $1`,
        [planId, JSON.stringify({ ...result, authorizedBy })],
    );

    return { runId: planId, result: authorizedBy ? { ...result, headline: `${result.headline} (approved by ${authorizedBy})` } : result };
};

/* -------------------------------- monitoring ------------------------------- */

export interface MonitorReport {
    asOf: string;
    findings: Finding[];
    byRule: { rule: string; count: number }[];
    bySeverity: { critical: number; warning: number; info: number };
    /** Which rules ran, and which failed. A silent rule is worse than a loud one. */
    ran: { actionId: string; findings: number; error?: string }[];
}

/**
 * Run every read-only rule the role may run.
 *
 * One rule failing must not take the sweep with it — a shop whose stock-take
 * table is empty should still be told its till came up short. Failures are
 * reported in `ran` rather than swallowed.
 */
export const sweep = async (ctx: AgentContext): Promise<MonitorReport> => {
    const monitors = monitorsFor(ctx.user.role);
    const findings: Finding[] = [];
    const ran: MonitorReport['ran'] = [];

    for (const action of monitors) {
        try {
            const params = readParams('', action.params).params;
            const plan = await action.plan(ctx, params);
            // Nobody asked: low stock is only volunteered for what still sells.
            // Asked for, the action itself lists everything that is low.
            if (plan.findings.some(f => f.rule === 'low_stock')) {
                const wanted = new Set((await restockList(ctx.storeId)).map(i => i.id));
                plan.findings = plan.findings.filter(f => f.rule !== 'low_stock' || wanted.has(String(f.facts.productId)));
            }
            // Tagged with its source so a client can open the rule in full
            // without keeping its own rule-to-action map, which would drift.
            findings.push(...plan.findings.map(f => ({ ...f, source: action.id })));
            ran.push({ actionId: action.id, findings: plan.findings.length });
        } catch (e: any) {
            ran.push({ actionId: action.id, findings: 0, error: String(e?.message ?? e).slice(0, 200) });
        }
    }

    const sorted = sortFindings(findings);
    const byRule = new Map<string, number>();
    for (const f of sorted) byRule.set(f.rule, (byRule.get(f.rule) ?? 0) + 1);

    return {
        asOf: ctx.asOf.toISOString(),
        findings: sorted,
        byRule: [...byRule.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([rule, count]) => ({ rule, count })),
        bySeverity: {
            critical: sorted.filter(f => f.severity === 'critical').length,
            warning: sorted.filter(f => f.severity === 'warning').length,
            info: sorted.filter(f => f.severity === 'info').length,
        },
        ran: ran.sort((a, b) => a.actionId.localeCompare(b.actionId)),
    };
};

export { catalogueFor };

/**
 * The deterministic agent — contracts.
 *
 * "Ask SalePilot AI" used to be a language model with a prompt full of numbers:
 * the same question could come back phrased three ways, with a figure the model
 * had rounded or invented, and it could not *do* anything. A shopkeeper cannot
 * run a till on an answer that changes when you ask twice.
 *
 * This replaces it with an agent that is deterministic in the strict sense:
 *
 *   same utterance + same data + same `asOf`  →  byte-identical result
 *
 * Three rules make that true, and every file in this folder obeys them.
 *
 *  1. ROUTING IS CODE. An utterance is matched against a fixed catalogue by an
 *     ordered, scored matcher (./resolve). No model decides what to run. When
 *     two actions tie, the agent ASKS rather than guessing — the one honest
 *     answer when the question really is ambiguous.
 *
 *  2. FIGURES COME FROM THE DATABASE. Every number is produced by SQL or by a
 *     pure function over SQL rows (./rules). Nothing in the answer path is
 *     generated text. Phrasing is a template; the data fills the slots.
 *
 *  3. EFFECTS ARE DECLARED. An action says up front whether it only looks
 *     (`observe`), writes records (`change`), needs a manager (`authorized`),
 *     or will never be executed by the agent at all (`handoff`). Anything that
 *     is not `observe` is PLANNED first, shown in full, and applied only on an
 *     explicit confirmation of that exact plan — matched by hash, so what gets
 *     applied is what was shown and nothing else.
 */

import type { Permission } from '../../auth/rbac';
import type { AgentPolicy } from './policy';

/** Which part of the shop an action belongs to. Drives grouping in clients. */
export type AgentDomain = 'inventory' | 'sales' | 'finance';

/**
 * What an action does to the business, declared and enforced.
 *
 * The split is the whole safety model, so it is deliberately coarse:
 *
 * - `observe`    reads. Runs immediately, needs no confirmation, changes nothing.
 * - `change`     writes records. Planned, shown, applied on confirmation.
 * - `authorized` writes records a cashier may not write alone (money, write-offs).
 *                Everything `change` requires, plus a manager's PIN.
 * - `handoff`    the agent prepares the work and stops. Issuing a refund,
 *                moving money and editing the books are never executed from a
 *                sentence typed into a chat box, however well it was parsed.
 */
export type AgentEffect = 'observe' | 'change' | 'authorized' | 'handoff';

export const EFFECT_ORDER: Record<AgentEffect, number> = {
    observe: 0,
    change: 1,
    authorized: 2,
    handoff: 3,
};

/** How loud a finding is. Ordered, and used to sort — never cosmetic. */
export type Severity = 'critical' | 'warning' | 'info';

export const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };

/**
 * One thing the agent noticed, keyed so the same condition on the same subject
 * is always the same finding. `key` is what lets a monitor say "this is the
 * low-stock finding for SKU-12 again" rather than raising it anew every run.
 */
export interface Finding {
    /** Stable identity: `<rule>:<subject>`. Never contains a timestamp. */
    key: string;
    rule: string;
    severity: Severity;
    /** One line, already readable. No model rewrites this. */
    title: string;
    /** The figures behind the title, for clients that render detail. */
    facts: Record<string, string | number | null>;
    /** The action id a client should offer next, when one applies. */
    suggests?: string;
    /** Params to pass to `suggests`, so the offer is one tap. */
    suggestParams?: Record<string, unknown>;
    /** Which action produced this, set by a monitor sweep. Lets a client offer
     *  "show me this in full" without having to know which rule lives where. */
    source?: string;
}

/** A table the agent returns. Headers and rows, no prose. */
export interface AgentTable {
    title: string;
    headers: string[];
    rows: (string | number | null)[][];
    /** Printed under the table — how the figures were derived. */
    note?: string;
}

/** A single figure, for a metric strip. */
export interface AgentMetric {
    label: string;
    value: string;
    /** The raw number, so clients can chart without re-parsing. */
    raw?: number | null;
}

/** One record the agent intends to write. Shown to the user before it is. */
export interface PlannedChange {
    /** `products`, `purchase_orders`, … — the table that will change. */
    entity: string;
    /** `create` | `update` | `archive` — what will happen to it. */
    operation: 'create' | 'update' | 'archive';
    /** The row, where one exists yet. */
    id?: string;
    /** Readable subject: a product name, a PO number. */
    subject: string;
    /** Column → [from, to]. `from` is null on a create. */
    fields: Record<string, [string | number | null, string | number | null]>;
}

/**
 * The result of planning an action: what is true now, and what would change.
 *
 * For an `observe` action this IS the answer. For everything else it is the
 * proposal, and `changes` is exactly what `apply` will write — no more.
 */
export interface AgentPlan {
    actionId: string;
    /** Resolved, normalised params. The plan is a function of these alone. */
    params: Record<string, unknown>;
    /** The headline, built from a template and the figures. */
    headline: string;
    metrics: AgentMetric[];
    findings: Finding[];
    tables: AgentTable[];
    changes: PlannedChange[];
    /** Why the agent reached this answer: the rule and the thresholds used. */
    basis: string[];
    /** Set when the effect is `authorized` and the amount crosses a threshold. */
    requiresOverride?: { action: 'discount' | 'refund' | 'pay_out' | 'no_sale'; amount: number } | null;
    /** For `handoff`: where the human finishes the job. */
    handoff?: { route: string; label: string; payload?: Record<string, unknown> } | null;
}

/** What `apply` reports back. Counts, never prose. */
export interface AppliedResult {
    applied: number;
    /** Ids written, so the client can link straight to them. */
    ids: string[];
    headline: string;
    tables?: AgentTable[];
}

/** A parameter an action takes, and how it is read off an utterance. */
export interface ParamSpec {
    name: string;
    type: 'days' | 'period' | 'amount' | 'quantity' | 'text' | 'id' | 'flag';
    required?: boolean;
    /** Used when the utterance says nothing. Keeps answers reproducible. */
    default?: string | number | boolean | null;
    /** Human label for the client's parameter row. */
    label: string;
}

/** Everything an action is allowed to know about its caller. */
export interface AgentContext {
    storeId: string;
    user: { id: string; name: string; role: string };
    policy: AgentPolicy;
    /** The instant the run is anchored to. Recorded, so a replay is exact. */
    asOf: Date;
    currency: { symbol: string; code: string };
    /** A manager authorisation id, when one was supplied with a confirmation. */
    overrideId?: string | null;
}

/** One entry in the catalogue. */
export interface ActionSpec {
    id: string;
    domain: AgentDomain;
    title: string;
    /** One sentence, shown in the catalogue and in "I can do this instead". */
    summary: string;
    effect: AgentEffect;
    /** Held before the action is even offered. Deny by default. */
    permission: Permission;
    params: ParamSpec[];
    /** Phrases that resolve here. See ./resolve for how they are scored. */
    match: {
        /** Whole phrases. Strongest signal. */
        phrases: string[];
        /** Single terms. Weaker, additive. */
        terms?: string[];
        /** Every one of these must appear, or the action is not a candidate. */
        requireAll?: string[];
        /** Any of these disqualifies the action outright. */
        exclude?: string[];
    };
    /** Read-only. Produces the answer, or the proposal. */
    plan: (ctx: AgentContext, params: Record<string, unknown>) => Promise<AgentPlan>;
    /** Writes exactly `plan.changes`. Absent for `observe` and `handoff`. */
    apply?: (ctx: AgentContext, plan: AgentPlan) => Promise<AppliedResult>;
    /** Included in a monitor sweep. Only ever `observe` actions. */
    monitor?: boolean;
}

/** What the HTTP layer hands back for a question. */
export interface AgentAnswer {
    runId: string;
    status:
        | 'answered'
        | 'needs_confirmation'
        | 'needs_authorization'
        | 'needs_input'
        | 'handoff'
        | 'ambiguous'
        | 'unsupported';
    action?: { id: string; title: string; domain: AgentDomain; effect: AgentEffect };
    plan?: AgentPlan;
    /** Present when `status` is `needs_confirmation` / `needs_authorization`. */
    confirm?: { planId: string; planHash: string; expiresAt: string; prompt: string };
    /** Present when `status` is `ambiguous`: the candidates, in fixed order. */
    choices?: { id: string; title: string; summary: string }[];
    /** Present when `status` is `unsupported`: what the agent CAN do. */
    suggestions?: { id: string; title: string; summary: string }[];
    /** Present when `status` is `needs_input`: the parameters still wanted. */
    needs?: ParamSpec[];
    /** Always present. The agent says what it did and on what basis. */
    trace: {
        utterance: string;
        matched: string | null;
        score: number;
        params: Record<string, unknown>;
        asOf: string;
    };
}

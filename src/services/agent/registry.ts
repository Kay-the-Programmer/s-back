/**
 * The catalogue.
 *
 * Thirty-one actions, assembled once at import. The list is closed on purpose:
 * the agent can do exactly these things, a client can enumerate them, and
 * "what can you do?" has an answer that is checked by the compiler rather than
 * written in a prompt and hoped for.
 *
 * Ids are asserted unique at load. A duplicate id would make routing depend on
 * array order, which is exactly the kind of quiet non-determinism this whole
 * folder exists to remove.
 */

import { roleHasPermission, type Role } from '../../auth/rbac';
import { FINANCE_ACTIONS } from './actions.finance';
import { INVENTORY_ACTIONS } from './actions.inventory';
import { SALES_ACTIONS } from './actions.sales';
import type { Matchable } from './resolve';
import type { ActionSpec, AgentDomain } from './types';

const ALL: ActionSpec[] = [...INVENTORY_ACTIONS, ...SALES_ACTIONS, ...FINANCE_ACTIONS];

const seen = new Set<string>();
for (const action of ALL) {
    if (seen.has(action.id)) throw new Error(`[agent] duplicate action id: ${action.id}`);
    seen.add(action.id);
    if (action.effect !== 'observe' && action.effect !== 'handoff' && !action.apply) {
        throw new Error(`[agent] ${action.id} writes records but has no apply()`);
    }
    if (action.monitor && action.effect !== 'observe') {
        throw new Error(`[agent] ${action.id} is in the monitor sweep but is not read-only`);
    }
}

/** Every action, ordered by id so every listing is stable. */
export const ACTIONS: ActionSpec[] = [...ALL].sort((a, b) => a.id.localeCompare(b.id));

export const actionById = (id: unknown): ActionSpec | null =>
    ACTIONS.find(a => a.id === id) ?? null;

/**
 * The actions a role may use.
 *
 * Routing only ever considers these, so a cashier's question cannot resolve to
 * an action they are not allowed to run. That is both the access rule and a
 * better answer: they are told what they CAN ask instead of being refused
 * after the fact.
 */
export const actionsFor = (role: unknown): ActionSpec[] =>
    ACTIONS.filter(a => roleHasPermission(role as Role, a.permission));

export const matchablesFor = (role: unknown): Matchable[] =>
    actionsFor(role).map(a => ({
        id: a.id, title: a.title, summary: a.summary, params: a.params, match: a.match,
    }));

/** The read-only rules a monitor sweep runs, for a role that may run them. */
export const monitorsFor = (role: unknown): ActionSpec[] =>
    actionsFor(role).filter(a => a.monitor);

/**
 * What to offer when nothing matched.
 *
 * A fixed shortlist rather than the nearest miss: offering the action that
 * *almost* matched is how an assistant answers a question nobody asked. One
 * per domain, in a fixed order, filtered by what the role may run.
 */
const STARTERS = [
    'inventory.low_stock',
    'sales.summary',
    'finance.revenue',
    'finance.cash_variance',
    'inventory.dead_stock',
];

export const startersFor = (role: unknown): ActionSpec[] => {
    const allowed = new Set(actionsFor(role).map(a => a.id));
    return STARTERS.filter(id => allowed.has(id)).map(id => actionById(id)!).filter(Boolean);
};

export const DOMAINS: AgentDomain[] = ['inventory', 'sales', 'finance'];

/** The catalogue as a client renders it: no functions, just the contract. */
export const catalogueFor = (role: unknown) =>
    actionsFor(role).map(a => ({
        id: a.id,
        domain: a.domain,
        title: a.title,
        summary: a.summary,
        effect: a.effect,
        permission: a.permission,
        params: a.params,
        monitor: a.monitor === true,
        /** One example phrase, so a client can show "try: …". */
        example: a.match.phrases[0] ?? a.title.toLowerCase(),
    }));

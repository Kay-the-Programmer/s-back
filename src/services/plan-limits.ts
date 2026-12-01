import db from '../db_client';
import { getEffectivePlan } from './subscription.service';
import { PLANS, DEFAULT_PLAN, planById, PlanLimits } from './plans';

/**
 * How much of the product each tier holds. Derived from the one tier table in
 * `plans.ts` — do not add numbers here.
 *
 * The ladder is built out of jobs, not caps (see `salepilot/PRICING.md`), so
 * only one dial is actually in use: **staff logins**, the one capacity that
 * genuinely tracks how big a shop is. Products and shops are uncapped (`-1`):
 * the product cap punished SKU-heavy trades and fired during onboarding, and
 * the shops cap was double-charging, since every shop is already its own
 * subscription. Both fields are kept so a Super Admin can reinstate a ceiling
 * per plan through `catalog_plans.limits` without a deploy.
 */
export type { PlanLimits } from './plans';

/** Capacity per tier, keyed by plan id. */
export const PLAN_LIMITS: Record<string, PlanLimits> = Object.fromEntries(
    PLANS.map(p => [p.id, { ...p.limits }]),
);

/** What an unknown or missing plan gets: the entry tier's capacity. */
export const DEFAULT_LIMITS: PlanLimits = { ...DEFAULT_PLAN.limits };

/** Whether a limit allows one more of something. */
export const withinLimit = (used: number, limit: number): boolean =>
    limit === -1 || used < limit;

/** How a limit reads to a shopkeeper. */
export const describeLimit = (limit: number): string => (limit === -1 ? 'unlimited' : String(limit));

/**
 * Capacity for a plan id. The catalogue is consulted first so a Super Admin
 * can retune a tier without a deploy; the tier table is the fallback.
 */
export const limitsForPlan = async (planId?: string | null): Promise<PlanLimits> => {
    const known = planById(planId);
    const base: PlanLimits = known ? { ...known.limits } : { ...DEFAULT_LIMITS };
    if (!planId) return base;
    try {
        const plan: any = await getEffectivePlan(planId);
        // Super Admin edits to the AI allowance already live on the plan row;
        // honour them so there is one source of truth for that number.
        if (plan && typeof plan.aiRequestsLimit === 'number') base.aiRequests = plan.aiRequestsLimit;
        if (plan && plan.limits && typeof plan.limits === 'object') {
            for (const key of ['stores', 'seats', 'products'] as const) {
                const v = Number(plan.limits[key]);
                if (Number.isFinite(v)) base[key] = v;
            }
        }
    } catch {
        // Catalogue unreachable — the tier table is a safe floor.
    }
    return base;
};

/** Capacity for the plan a store is on. */
export const limitsForStore = async (storeId?: string | null): Promise<PlanLimits> => {
    if (!storeId) return { ...DEFAULT_LIMITS };
    try {
        const res = await db.query('SELECT subscription_plan FROM stores WHERE id = $1', [storeId]);
        return limitsForPlan(res.rows[0]?.subscription_plan);
    } catch {
        return { ...DEFAULT_LIMITS };
    }
};

/**
 * Capacity for a store owner's whole portfolio.
 *
 * Shops are uncapped on every tier now, so this no longer decides whether a
 * second shop may be opened. It is kept because the rule it encodes is still
 * the right one if a ceiling is ever reinstated through the catalogue: the most
 * generous plan the owner holds wins, so paying for the top tier on one shop is
 * not undone by an older entry-tier shop sitting alongside it.
 */
export const limitsForOwner = async (ownerId?: string | null): Promise<PlanLimits> => {
    if (!ownerId) return { ...DEFAULT_LIMITS };
    try {
        const res = await db.query(
            `SELECT subscription_plan FROM stores
              WHERE owner_id = $1 AND subscription_status IN ('trial', 'active')`,
            [ownerId],
        );
        if (res.rowCount === 0) return { ...DEFAULT_LIMITS };
        const all = await Promise.all(res.rows.map(r => limitsForPlan(r.subscription_plan)));
        return all.reduce((best, l) => {
            if (best.stores === -1 || l.stores === -1) return l.stores === -1 ? l : best;
            return l.stores > best.stores ? l : best;
        });
    } catch {
        return { ...DEFAULT_LIMITS };
    }
};

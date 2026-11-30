import { PLANS, ALL_MODULES as PAID_MODULES, ModuleId, planById } from './plans';

/**
 * Which paid capabilities each tier includes. Derived from the one tier table
 * in `plans.ts` — do not list capabilities here.
 *
 * The ladder is built out of jobs a shopkeeper can name: the books, the money
 * owed to them, what to reorder, reaching a customer by SMS. Everything needed
 * to ring up a sale and see the real margin on it is core and ungated. The
 * reasoning is in `salepilot/PRICING.md`.
 */
export const PLAN_MODULES: Record<string, ModuleId[]> = Object.fromEntries(
    PLANS.map(p => [p.id, [...p.modules]]),
);

/** Every paid capability — the "taste everything" set used during the trial. */
export const ALL_MODULES: ModuleId[] = [...PAID_MODULES];

/** Capabilities a brand-new store gets to try for free during the trial. */
export const TRIAL_MODULES: ModuleId[] = ALL_MODULES;

/**
 * Length of the free trial, in days.
 *
 * 14, not 7. A shop has to import a catalogue, train whoever stands at the
 * till and trade through a full weekly cycle before it can tell whether this
 * is worth paying for; 7 days put the paywall in front of them before any of
 * that had happened. Set `TRIAL_DAYS=7` to revert.
 */
export const TRIAL_DAYS = parseInt(process.env.TRIAL_DAYS || '14', 10);

/**
 * Days of grace after `subscription_ends_at` before the shop is locked out.
 *
 * Nothing is free after the trial, so this is what stops a till dying mid
 * trading day over a mobile-money payment that has not cleared yet. The app
 * keeps working and warns during these days; past them it locks.
 */
export const GRACE_DAYS = parseInt(process.env.SUBSCRIPTION_GRACE_DAYS || '3', 10);

/**
 * Capabilities granted by a plan.
 *
 * An unrecognised plan id gets the full set rather than nothing: a store that
 * has paid for something should never be left half-working because its plan
 * row is stale or because a Super Admin invented a tier.
 */
export const modulesForPlan = (planId?: string | null): ModuleId[] => {
    if (!planId) return [];
    const plan = planById(planId);
    return plan ? [...plan.modules] : [...ALL_MODULES];
};

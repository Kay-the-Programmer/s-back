import db from '../db_client';
import {
    ALL_KNOWN_MODULES,
    isCoreModule as isSeedCoreModule,
} from './plans';
import {
    effectivePlans,
    isCatalogCoreModule,
    modulesForPlan as catalogModulesForPlan,
} from './catalog.service';

/**
 * What a store may use.
 *
 * The **catalogue** decides which paid capabilities each tier includes, which
 * is what makes a Super Admin's packaging change real: move `books` down to
 * the entry tier in the console and this gate opens for every shop on it, with
 * no deploy. The tier table in `plans.ts` seeds that catalogue and is the
 * fallback when it cannot be read, so a database outage lands on the packaging
 * somebody wrote down rather than on nothing.
 *
 * `store_settings.enabled_modules` is a per-store grant layered on top, never
 * the source of truth. The reasoning for every gate is in
 * `salepilot/PRICING.md`.
 */

/**
 * Capability ids, paid and legacy — straight off the tier table.
 *
 * The legacy ones were sold as à-la-carte add-ons under a retired model and
 * are now **included on every tier** (see `plans.CORE_MODULES`): a shopkeeper
 * cannot buy or lose them. They are kept as named constants so old
 * `enabled_modules` rows, old client builds and the existing call sites keep
 * resolving — to "yes, included".
 *
 * `social_marketing` is the exception: it is neither paid nor core, it is **off
 * sale**, because the Marketing Suite is not in the launcher. It stays locked
 * unless a Super Admin grants it explicitly.
 */
export const MODULES = ALL_KNOWN_MODULES;

export type { ModuleId } from './plans';
export { CORE_MODULES } from './plans';

/**
 * Whether a capability is included on every tier.
 *
 * The seed list in `plans.ts` is the floor — those ids can never become
 * gated — and the catalogue is layered on top, so a Super Admin who ticks
 * "included on every tier" against a capability ungates it everywhere without
 * a deploy.
 */
export const isCoreModule = async (moduleId: string): Promise<boolean> =>
    isSeedCoreModule(moduleId) || (await isCatalogCoreModule(moduleId));

/**
 * The cheapest tier that includes a capability, as the catalogue has it — so a
 * 402 names the tier a shopkeeper actually has to buy, at the price the
 * Super Admin set, rather than a tier the code was shipped believing in.
 */
export const cheapestPlanWith = async (moduleId: string) => {
    const plans = await effectivePlans();
    return [...plans]
        .sort((a, b) => a.price - b.price)
        .find(p => (p.modules as readonly string[]).includes(moduleId));
};

/** All capabilities granted to a store by hand (empty when none / unknown). */
export const getEnabledModules = async (storeId?: string | null): Promise<string[]> => {
    if (!storeId) return [];
    try {
        const result = await db.query('SELECT enabled_modules FROM store_settings WHERE store_id = $1', [storeId]);
        const mods = result.rows[0]?.enabled_modules;
        return Array.isArray(mods) ? mods : [];
    } catch (e: any) {
        // Column missing on an un-migrated DB — fail closed (treat as locked).
        console.warn('[entitlements] could not read enabled_modules (treating as locked):', e.message);
        return [];
    }
};

/** A store's subscription row, as entitlement needs it. */
interface StoreSubscription {
    status: string | null;
    plan: string | null;
    endsAt: Date | null;
}

/**
 * What the database says about a shop's plan. Whoever has already read these
 * columns (`protect` does, on every request) passes them on instead of having
 * them read again.
 */
export interface PlanFacts {
    enabled_modules?: unknown;
    subscription_status?: string | null;
    subscription_plan?: string | null;
    subscription_ends_at?: string | Date | null;
}

const readPlanFacts = async (storeId: string): Promise<PlanFacts | null> => {
    try {
        const res = await db.query(
            `SELECT s.subscription_status, s.subscription_plan, s.subscription_ends_at, ss.enabled_modules
               FROM stores s LEFT JOIN store_settings ss ON ss.store_id = s.id WHERE s.id = $1`,
            [storeId],
        );
        return res.rows[0] ?? null;
    } catch (e: any) {
        console.warn('[entitlements] could not read the plan (treating as unsubscribed):', e.message);
        return null;
    }
};

/** Whether a subscription row is inside its paid period plus the grace days. */
const isCurrent = async (sub: StoreSubscription): Promise<boolean> => {
    if (sub.status === 'canceled') return false;
    if (!sub.endsAt) {
        // No end date: an open-ended store (legacy or platform-granted).
        return sub.status === 'active' || sub.status === 'trial';
    }
    const { GRACE_DAYS } = await import('./plan-modules');
    return Date.now() <= sub.endsAt.getTime() + GRACE_DAYS * 86400000;
};

/**
 * Whether a store may use a given capability.
 *
 *     explicit Super Admin grant
 *  OR the capability is core (included on every tier)
 *  OR (paid up AND on trial)              — the trial unlocks everything
 *  OR (paid up AND the tier includes it)
 *
 * The grant is checked first so a Super Admin can hand one feature to one shop
 * that is not currently subscribed. Everything after it follows the money:
 * `enabled_modules` is only written at checkout and cleared on a lapse, so a
 * store that has paid must never go half-working because that column drifted.
 */
export const isModuleEnabled = async (
    storeId: string | null | undefined, moduleId: string, known?: PlanFacts | null,
): Promise<boolean> => {
    if (!storeId) return false;

    const facts = known ?? await readPlanFacts(storeId);
    if (!facts) return false;
    if (Array.isArray(facts.enabled_modules) && facts.enabled_modules.includes(moduleId)) return true;

    const sub: StoreSubscription = {
        status: facts.subscription_status ?? null,
        plan: facts.subscription_plan ?? null,
        endsAt: facts.subscription_ends_at ? new Date(facts.subscription_ends_at) : null,
    };
    if (!(await isCurrent(sub))) return false;

    // Included on every tier — nothing to check against the plan.
    if (await isCoreModule(moduleId)) return true;

    // On trial the whole product is open, so the shop can taste what it would
    // be paying for before it has chosen a tier.
    if (sub.status === 'trial') return true;

    // The catalogue answers this, so moving a capability between tiers in the
    // console takes effect here. An unrecognised plan id (a stale row) resolves
    // to the whole set rather than nothing: refusing a paying store is the
    // worse bug. A tier a Super Admin added themselves is answered from its own
    // row, so the capabilities they ticked are exactly what it grants.
    const tierModules = await catalogModulesForPlan(sub.plan);
    return tierModules.includes(moduleId);
};

/** Replace a store's granted modules (superadmin-controlled "unlock at a fee"). */
export const setEnabledModules = async (storeId: string, modules: string[]): Promise<string[]> => {
    const clean = Array.from(new Set((modules || []).filter(m => typeof m === 'string' && m.trim()).map(m => m.trim())));
    await db.query('UPDATE store_settings SET enabled_modules = $1 WHERE store_id = $2', [clean, storeId]);
    return clean;
};

/** Add modules to a store's granted set (union) — used when a grant is made. */
export const addEnabledModules = async (storeId: string, modules: string[]): Promise<string[]> => {
    const current = await getEnabledModules(storeId);
    const next = Array.from(new Set([...current, ...(modules || []).filter(m => typeof m === 'string' && m.trim())]));
    await db.query('UPDATE store_settings SET enabled_modules = $1 WHERE store_id = $2', [next, storeId]);
    return next;
};

/** Remove specific modules from a store's granted set (leaves everything else intact). */
export const removeEnabledModules = async (storeId: string, modules: string[]): Promise<string[]> => {
    const current = await getEnabledModules(storeId);
    const remove = new Set(modules || []);
    const next = current.filter(m => !remove.has(m));
    await db.query('UPDATE store_settings SET enabled_modules = $1 WHERE store_id = $2', [next, storeId]);
    return next;
};

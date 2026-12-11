import db from '../db_client';
import { ALL_MODULES } from './plan-modules';
import { ALL_KNOWN_MODULES as MODULES, PLANS, PlanDef, PlanLimits } from './plans';

/**
 * The catalogue the Super Admin console edits: tier prices and copy, the
 * capabilities each tier includes, the pages a capability unlocks, and each
 * tier's capacity. Persisted in `catalog_plans` / `catalog_modules`.
 *
 * **This is what the running system bills, gates and shows.** The tier table
 * in `plans.ts` seeds it and is the fallback when these tables are empty or
 * unreachable, so packaging can be retuned without a deploy and a database
 * outage still lands on something somebody wrote down.
 *
 * Everything a Super Admin edits here reaches the rest of the system through
 * {@link effectivePlans} — the catalogue row laid over the seed, field by
 * field — which is what the entitlement gate, the paywall copy, the capacity
 * ceilings, the AI allowance, the pricing API and the MRR figure all read.
 * The clients fetch the same thing from `GET /api/subscriptions/plans`.
 */

export interface CatalogModule {
    id: string;
    name: string;
    description: string;
    price: number;
    currency: string;
    pages: string[];
    independentlyPurchasable: boolean;
    isCore: boolean;
    active: boolean;
    sortOrder: number;
}

export interface CatalogPlan {
    id: string;
    name: string;
    description: string;
    price: number;
    currency: string;
    interval: 'month' | 'year';
    moduleIds: string[];
    features: string[];
    /** Capacity for this tier (seats / products / shops / AI). `-1` = unlimited. */
    limits: PlanLimits;
    aiRequestsLimit: number; // -1 = unlimited
    isPopular: boolean;
    active: boolean;
    sortOrder: number;
}

// --- Seed data (derived from the one tier table in plans.ts) -----------------

/**
 * Catalogue rows for the paid capabilities. Prices are 0 and nothing is
 * independently purchasable: nothing is sold per feature any more, a tier is.
 * The rows exist so the Super Admin console can see what each tier includes and
 * so the page -> capability map that locks a launcher tile has somewhere to live.
 */
const MODULE_SEED: CatalogModule[] = [
    { id: MODULES.BOOKS, name: 'The books', description: 'Ledger, journals, supplier bills, statements, cash flow and a VAT return.', price: 0, currency: 'ZMW', pages: ['books'], independentlyPurchasable: false, isCore: false, active: false, sortOrder: 1 },
    { id: MODULES.RECEIVABLES, name: 'Invoices & money owed', description: 'Quotations, invoices, customer accounts with credit limits, and statements.', price: 0, currency: 'ZMW', pages: ['sales-docs'], independentlyPurchasable: false, isCore: false, active: false, sortOrder: 2 },
    { id: MODULES.AUTO_REORDER, name: 'Buying suggestions', description: 'Tells you what to reorder and from whom, as draft purchase orders.', price: 0, currency: 'ZMW', pages: [], independentlyPurchasable: false, isCore: false, active: false, sortOrder: 3 },
    { id: MODULES.SMS_MESSAGING, name: 'SMS to customers', description: 'Send SMS to customers directly from the app.', price: 0, currency: 'ZMW', pages: [], independentlyPurchasable: false, isCore: false, active: false, sortOrder: 4 },
    { id: MODULES.AI_ASSISTANT, name: 'Ask SalePilot', description: 'Ask questions about your shop. Included on every tier, with a monthly allowance.', price: 0, currency: 'ZMW', pages: ['quick-view'], independentlyPurchasable: false, isCore: true, active: false, sortOrder: 5 },
    { id: MODULES.MULTI_SHOP, name: 'All your shops on one dashboard', description: "Every shop's takings, trend and stock value side by side, with the totals across all of them.", price: 0, currency: 'ZMW', pages: [], independentlyPurchasable: false, isCore: false, active: false, sortOrder: 6 },
    { id: MODULES.LODGE, name: 'Rooms and bookings', description: 'For a lodge or guesthouse: rooms, bookings without double-letting, and what the rooms earned.', price: 0, currency: 'ZMW', pages: ['lodge'], independentlyPurchasable: false, isCore: false, active: false, sortOrder: 7 },
    { id: MODULES.GUEST_ORDERING, name: 'Guests order from their table', description: 'A QR code on each table, your menu on the customer\'s own phone, and the order arriving at the till.', price: 0, currency: 'ZMW', pages: [], independentlyPurchasable: false, isCore: false, active: false, sortOrder: 8 },
];

/**
 * Capability rows retired by the move to value tiers. Each was once sold as an
 * add-on; all but `social_marketing` are now included on every tier, and that
 * one is off sale because the Marketing Suite is not in the launcher. The rows
 * are flagged rather than deleted so an already-seeded catalogue stops offering
 * them while keeping its history.
 */
const RETIRED_MODULE_IDS: string[] = [
    MODULES.ADVANCED_REPORTS,
    MODULES.UNLIMITED_PRODUCTS,
    MODULES.TEAM_MEMBERS,
    MODULES.QUICK_IMPORT,
    MODULES.WHATSAPP_MESSAGING,
    MODULES.PAYMENT_GATEWAY,
    MODULES.SOCIAL_MARKETING,
];

/**
 * Capability ids included on every tier, so they read as core rows and stop
 * locking a launcher tile: the retired add-ons (all but `social_marketing`,
 * which is off sale rather than included) plus any live capability that every
 * tier grants — Ask SalePilot, which is metered rather than gated.
 */
const CORE_MODULE_IDS: string[] = [
    ...RETIRED_MODULE_IDS.filter(id => id !== MODULES.SOCIAL_MARKETING),
    ...ALL_MODULES.filter(id => PLANS.every(p => (p.modules as readonly string[]).includes(id))),
];

/** The three tiers, straight from the tier table. */
const PLAN_SEED: CatalogPlan[] = PLANS.map(p => ({
    id: p.id,
    name: p.name,
    description: p.description,
    price: p.price,
    currency: p.currency,
    interval: p.interval,
    moduleIds: [...p.modules],
    features: [...p.features],
    limits: { ...p.limits },
    aiRequestsLimit: p.limits.aiRequests,
    isPopular: p.isPopular,
    active: true,
    sortOrder: p.sortOrder,
}));

// --- Schema + seeding --------------------------------------------------------

let seeded = false;

export const ensureCatalogSeeded = async (): Promise<void> => {
    await db.query(`
        CREATE TABLE IF NOT EXISTS catalog_modules (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            price NUMERIC(10,2) NOT NULL DEFAULT 0,
            currency TEXT NOT NULL DEFAULT 'ZMW',
            pages TEXT[] NOT NULL DEFAULT '{}',
            independently_purchasable BOOLEAN NOT NULL DEFAULT TRUE,
            is_core BOOLEAN NOT NULL DEFAULT FALSE,
            active BOOLEAN NOT NULL DEFAULT TRUE,
            sort_order INT NOT NULL DEFAULT 0,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS catalog_plans (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            price NUMERIC(10,2) NOT NULL DEFAULT 0,
            currency TEXT NOT NULL DEFAULT 'ZMW',
            interval TEXT NOT NULL DEFAULT 'month',
            module_ids TEXT[] NOT NULL DEFAULT '{}',
            features TEXT[] NOT NULL DEFAULT '{}',
            ai_requests_limit INT NOT NULL DEFAULT 0,
            is_popular BOOLEAN NOT NULL DEFAULT FALSE,
            active BOOLEAN NOT NULL DEFAULT TRUE,
            sort_order INT NOT NULL DEFAULT 0,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);

    // À-la-carte add-on purchases: each row is one module's paid billing period
    // for a store, so independently-bought modules expire on their own schedule.
    await db.query(`
        CREATE TABLE IF NOT EXISTS module_purchases (
            store_id TEXT NOT NULL,
            module_id TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'active',
            current_period_end TIMESTAMPTZ NOT NULL,
            price NUMERIC(10,2) NOT NULL DEFAULT 0,
            currency TEXT NOT NULL DEFAULT 'ZMW',
            reference TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (store_id, module_id)
        );
    `);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_module_purchases_period ON module_purchases(status, current_period_end);`);
    // Auto-renew tracking for à-la-carte add-ons.
    await db.query(`ALTER TABLE module_purchases ADD COLUMN IF NOT EXISTS auto_renew BOOLEAN NOT NULL DEFAULT TRUE;`);
    await db.query(`ALTER TABLE module_purchases ADD COLUMN IF NOT EXISTS renewal_attempts INT NOT NULL DEFAULT 0;`);
    await db.query(`ALTER TABLE module_purchases ADD COLUMN IF NOT EXISTS last_renewal_at TIMESTAMPTZ;`);
    await db.query(`ALTER TABLE module_purchases ADD COLUMN IF NOT EXISTS last_renewal_reference TEXT;`);
    // Tag subscription_payments rows that are add-on purchases (vs plan payments).
    await db.query(`ALTER TABLE subscription_payments ADD COLUMN IF NOT EXISTS module_ids TEXT[];`);
    // Billing cycle for plan payments ('monthly' | 'annual') — drives the period extended.
    await db.query(`ALTER TABLE subscription_payments ADD COLUMN IF NOT EXISTS billing_cycle TEXT;`);
    // Plan auto-renew / dunning tracking on the store.
    await db.query(`ALTER TABLE stores ADD COLUMN IF NOT EXISTS plan_auto_renew BOOLEAN NOT NULL DEFAULT TRUE;`);
    await db.query(`ALTER TABLE stores ADD COLUMN IF NOT EXISTS subscription_billing_cycle TEXT;`);
    await db.query(`ALTER TABLE stores ADD COLUMN IF NOT EXISTS plan_renewal_attempts INT NOT NULL DEFAULT 0;`);
    await db.query(`ALTER TABLE stores ADD COLUMN IF NOT EXISTS plan_last_renewal_at TIMESTAMPTZ;`);
    await db.query(`ALTER TABLE stores ADD COLUMN IF NOT EXISTS plan_last_renewal_reference TEXT;`);

    // The catalogue needs somewhere to record the one-time corrections below,
    // so they are not re-applied over a Super Admin's later decision.
    await db.query(`
        CREATE TABLE IF NOT EXISTS catalog_meta (
            key TEXT PRIMARY KEY,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
    // Capacity per tier, so a Super Admin can retune a ceiling without a deploy.
    await db.query(`ALTER TABLE catalog_plans ADD COLUMN IF NOT EXISTS limits JSONB;`);

    const mCount = await db.query('SELECT COUNT(*)::int AS n FROM catalog_modules');
    if (mCount.rows[0].n === 0) {
        for (const m of MODULE_SEED) await writeModule(m);
        console.log(`[catalog] seeded ${MODULE_SEED.length} capability rows.`);
    }

    // --- Value tiers (one-time) ---------------------------------------------
    // SalePilot's ladder used to rest on capacity caps: every tier held every
    // feature and they differed on how many products, logins and shops you got.
    // Two of those caps were indefensible — the product cap punished SKU-heavy
    // trades and fired during onboarding, and the shops cap double-charged an
    // owner who was already paying per shop — so the ladder is rebuilt out of
    // jobs instead: the books, the money owed to you, what to reorder, SMS.
    //
    // Seeding above only runs on an empty catalogue, so an existing database
    // would keep the old names, prices, copy, capacity and "every tier grants
    // everything" module sets. This brings it to the tier table once, and
    // records that it did, so a Super Admin's own edits survive the next boot.
    //
    // The reasoning for every price and gate is in `salepilot/PRICING.md`.
    const VALUE_TIERS_KEY = 'value_tiers_v1';
    const retiered = await db.query('SELECT 1 FROM catalog_meta WHERE key = $1', [VALUE_TIERS_KEY]);
    if (retiered.rowCount === 0) {
        // Nothing is sold per feature, so no capability row is on sale.
        await db.query(
            `UPDATE catalog_modules
                SET active = FALSE, independently_purchasable = FALSE, price = 0, updated_at = NOW()`,
        );
        // Capabilities now included on every tier read as core; the Marketing
        // Suite is off sale rather than core, because its app is not shipped.
        await db.query(
            `UPDATE catalog_modules SET is_core = TRUE, updated_at = NOW() WHERE id = ANY($1::text[])`,
            [CORE_MODULE_IDS],
        );
        await db.query(
            `UPDATE catalog_modules SET is_core = FALSE, updated_at = NOW() WHERE id = $1`,
            [MODULES.SOCIAL_MARKETING],
        );
        // Add any capability row this database has never seen (the new packs).
        for (const m of MODULE_SEED) {
            const exists = await db.query('SELECT 1 FROM catalog_modules WHERE id = $1', [m.id]);
            if (exists.rowCount === 0) await writeModule(m);
        }
        // A capability every tier includes must stop locking a launcher tile, or
        // a shop would find a core app behind an add-on nobody can buy any more.
        await db.query(
            `UPDATE catalog_modules SET pages = '{}', updated_at = NOW() WHERE id = ANY($1::text[])`,
            [CORE_MODULE_IDS],
        );
        // The retired public shipment-tracking row has no product behind it.
        await db.query('DELETE FROM catalog_modules WHERE id = $1', ['public_tracking']);

        // The three known tiers come to the tier table in full: name, price,
        // copy, capacity and the capabilities they include. A tier a Super
        // Admin added themselves is left exactly as it is, except that it
        // stops granting a capability that no longer exists.
        for (const seed of PLAN_SEED) await writePlan(seed);
        await db.query(
            `UPDATE catalog_plans
                SET module_ids = array_remove(module_ids, $1), updated_at = NOW()
              WHERE $1 = ANY(module_ids)`,
            ['public_tracking'],
        );

        await db.query('INSERT INTO catalog_meta (key) VALUES ($1) ON CONFLICT DO NOTHING', [VALUE_TIERS_KEY]);
        console.log('[catalog] value tiers applied: Till / Shop / Branches; product and shop caps removed.');
    }

    // --- Value tiers, second cut (one-time) ---------------------------------
    //
    // `value_tiers_v1` has already run everywhere, so changing PLAN_SEED alone
    // would move nothing on a database that has seen it. This re-applies the
    // three known tiers and adds the capability rows v1 never knew about.
    //
    // What changed, and why (full reasoning in `salepilot/PRICING.md` §0):
    //
    //  - Branches 549 -> 599. It now carries `multi_shop`, the cross-shop
    //    console, which was BUILT and serving every tier unadvertised while
    //    the top tier was sold on "unlimited logins and support".
    //  - `lodge` moved DOWN to Shop. A six-room guesthouse was being pushed to
    //    the top tier for one capability that has nothing to do with branches.
    //  - `guest_ordering` is new and paid, from Shop up. Guests ordering from
    //    a QR code on the table is a sales channel, not a faster till.
    //
    // A tier a Super Admin added themselves is left alone, as in v1.
    const VALUE_TIERS_V2_KEY = 'value_tiers_v2';
    const retieredV2 = await db.query('SELECT 1 FROM catalog_meta WHERE key = $1', [VALUE_TIERS_V2_KEY]);
    if (retieredV2.rowCount === 0) {
        for (const m of MODULE_SEED) {
            const exists = await db.query('SELECT 1 FROM catalog_modules WHERE id = $1', [m.id]);
            if (exists.rowCount === 0) await writeModule(m);
        }
        for (const seed of PLAN_SEED) await writePlan(seed);
        await db.query('INSERT INTO catalog_meta (key) VALUES ($1) ON CONFLICT DO NOTHING', [VALUE_TIERS_V2_KEY]);
        console.log('[catalog] value tiers v2: Branches 599 + cross-shop console; rooms and guest ordering from Shop.');
    }

    // --- Lodge capability (one-time) ----------------------------------------
    // Seeding above only runs on an EMPTY catalogue, and the value-tiers
    // correction has already been recorded on every live database, so neither
    // would introduce a capability added after them. This brings `lodge` in
    // once: the row that locks the /lodge tile, and its place on Branches.
    //
    // Recorded in catalog_meta so a Super Admin who later moves it to another
    // tier, or takes it off one, does not have that undone on the next boot.
    // --- One AI allowance per tier (one-time) -------------------------------
    // Rows written before the pair was reconciled can hold two different
    // numbers: a tier advertising 5,000 questions a month while the meter cuts
    // the shop off at 50. The JSON wins (see `aiAllowanceOf`), so the column is
    // brought to it. Recorded, so a Super Admin's later edit is not undone.
    const AI_ALLOWANCE_KEY = 'ai_allowance_single_source_v1';
    const aiReconciled = await db.query('SELECT 1 FROM catalog_meta WHERE key = $1', [AI_ALLOWANCE_KEY]);
    if (aiReconciled.rowCount === 0) {
        const fixed = await db.query(
            `UPDATE catalog_plans
                SET ai_requests_limit = (limits->>'aiRequests')::int, updated_at = NOW()
              WHERE limits ? 'aiRequests'
                AND (limits->>'aiRequests') ~ '^-?[0-9]+$'
                AND ai_requests_limit IS DISTINCT FROM (limits->>'aiRequests')::int
              RETURNING id`,
        );
        if (fixed.rowCount) {
            console.log(`[catalog] AI allowance reconciled on ${fixed.rowCount} tier(s): ${fixed.rows.map(r => r.id).join(', ')}`);
        }
        await db.query('INSERT INTO catalog_meta (key) VALUES ($1) ON CONFLICT DO NOTHING', [AI_ALLOWANCE_KEY]);
    }

    const LODGE_MODULE_KEY = 'lodge_module_v1';
    const lodgeApplied = await db.query('SELECT 1 FROM catalog_meta WHERE key = $1', [LODGE_MODULE_KEY]);
    if (lodgeApplied.rowCount === 0) {
        const lodgeSeed = MODULE_SEED.find(m => m.id === MODULES.LODGE);
        if (lodgeSeed) {
            const exists = await db.query('SELECT 1 FROM catalog_modules WHERE id = $1', [MODULES.LODGE]);
            if (exists.rowCount === 0) await writeModule(lodgeSeed);
        }
        // Only the tiers the tier table says include it, and only by adding —
        // a Super Admin's own tier is left exactly as it is.
        for (const plan of PLANS) {
            if (!(plan.modules as readonly string[]).includes(MODULES.LODGE)) continue;
            await db.query(
                `UPDATE catalog_plans
                    SET module_ids = array_append(module_ids, $2), updated_at = NOW()
                  WHERE id = $1 AND NOT ($2 = ANY(module_ids))`,
                [plan.id, MODULES.LODGE],
            );
        }
        await db.query('INSERT INTO catalog_meta (key) VALUES ($1) ON CONFLICT DO NOTHING', [LODGE_MODULE_KEY]);
        console.log('[catalog] lodge capability applied (rooms and bookings).');
    }

    const pCount = await db.query('SELECT COUNT(*)::int AS n FROM catalog_plans');
    if (pCount.rows[0].n === 0) {
        for (const p of PLAN_SEED) await writePlan(p);
        console.log(`[catalog] seeded ${PLAN_SEED.length} subscription plans.`);
    }
    seeded = true;
    invalidateCache();
};

// --- Row mapping -------------------------------------------------------------

const toModule = (r: any): CatalogModule => ({
    id: r.id,
    name: r.name,
    description: r.description ?? '',
    price: parseFloat(r.price) || 0,
    currency: r.currency || 'ZMW',
    pages: Array.isArray(r.pages) ? r.pages : [],
    independentlyPurchasable: !!r.independently_purchasable,
    isCore: !!r.is_core,
    active: !!r.active,
    sortOrder: r.sort_order ?? 0,
});

/**
 * Capacity off a `catalog_plans.limits` row, falling back to the tier table
 * (and to the entry tier for a plan the table has never heard of). A Super
 * Admin may set just one ceiling, so each field falls back on its own.
 */
const toLimits = (raw: any, planId?: string): PlanLimits => {
    const base = { ...(PLANS.find(p => p.id === planId)?.limits ?? PLANS[0].limits) };
    if (raw && typeof raw === 'object') {
        for (const key of ['stores', 'seats', 'products', 'aiRequests'] as const) {
            const v = Number((raw as any)[key]);
            if (Number.isFinite(v)) base[key] = v;
        }
    }
    return base;
};

/**
 * The tier's AI allowance, as ONE number.
 *
 * A tier row carries it twice — `limits.aiRequests` in the JSON and the
 * `ai_requests_limit` column — and nothing ever forced the two to agree. They
 * are read by different code: the pricing payload and the console's capacity
 * form take the JSON, while the meter and the "you have reached your monthly
 * AI request limit" refusal take the column. A row where they had drifted
 * therefore advertised one allowance and cut the shop off at another, which is
 * exactly the "configured it but nothing changed" failure this service exists
 * to end.
 *
 * `limits.aiRequests` wins, because it is what the tier table in `plans.ts`
 * holds and what a Super Admin edits beside the other ceilings. The column is
 * a mirror: read only when the JSON does not carry the key at all (an older
 * row), and written from the same number on every save, so the pair cannot
 * drift again from here.
 */
const aiAllowanceOf = (r: any, planId?: string): number => {
    const fromJson = Number(r?.limits?.aiRequests);
    if (Number.isFinite(fromJson)) return fromJson;
    const fromColumn = typeof r?.ai_requests_limit === 'number'
        ? r.ai_requests_limit
        : parseInt(r?.ai_requests_limit ?? '', 10);
    if (Number.isFinite(fromColumn) && fromColumn !== 0) return fromColumn;
    return (PLANS.find(p => p.id === planId)?.limits ?? PLANS[0].limits).aiRequests;
};

const toPlan = (r: any): CatalogPlan => {
    const aiRequests = aiAllowanceOf(r, r.id);
    return {
        id: r.id,
        name: r.name,
        description: r.description ?? '',
        price: parseFloat(r.price) || 0,
        currency: r.currency || 'ZMW',
        interval: (r.interval === 'year' ? 'year' : 'month'),
        moduleIds: Array.isArray(r.module_ids) ? r.module_ids : [],
        features: Array.isArray(r.features) ? r.features : [],
        // Both fields carry the same number, whatever the row says.
        limits: { ...toLimits(r.limits, r.id), aiRequests },
        aiRequestsLimit: aiRequests,
        isPopular: !!r.is_popular,
        active: !!r.active,
        sortOrder: r.sort_order ?? 0,
    };
};

// --- Cache (invalidated on every write, and expired on a timer) --------------

/**
 * How long a cached catalogue read is trusted.
 *
 * A write through this process clears the cache outright, so the Super Admin
 * who saved a price sees it immediately. The timer is for every OTHER reader:
 * a second API instance, the renewal job in its own tick, a client that asked
 * a moment later. Without it, a process that had read the catalogue once would
 * keep billing and gating on the old packaging until it restarted — exactly
 * the "configured it but nothing changed" failure this is meant to end.
 *
 * `CATALOG_CACHE_TTL_MS=0` disables caching (every read hits the database).
 */
const CACHE_TTL_MS = parseInt(process.env.CATALOG_CACHE_TTL_MS || '30000', 10);

let moduleCache: CatalogModule[] | null = null;
let planCache: CatalogPlan[] | null = null;
let moduleCachedAt = 0;
let planCachedAt = 0;

const fresh = (at: number) => CACHE_TTL_MS > 0 && Date.now() - at < CACHE_TTL_MS;

const invalidateCache = () => {
    moduleCache = null;
    planCache = null;
    moduleCachedAt = 0;
    planCachedAt = 0;
};

/** Drop the cached catalogue so the next read goes to the database. */
export const refreshCatalog = (): void => invalidateCache();

const loadModules = async (): Promise<CatalogModule[]> => {
    if (moduleCache && fresh(moduleCachedAt)) return moduleCache;
    try {
        const res = await db.query('SELECT * FROM catalog_modules ORDER BY sort_order, name');
        moduleCache = res.rows.map(toModule);
        moduleCachedAt = Date.now();
    } catch (e: any) {
        console.warn('[catalog] module read failed, using seed fallback:', e.message);
        return moduleCache || MODULE_SEED;
    }
    return moduleCache.length ? moduleCache : MODULE_SEED;
};

const loadPlans = async (): Promise<CatalogPlan[]> => {
    if (planCache && fresh(planCachedAt)) return planCache;
    try {
        const res = await db.query('SELECT * FROM catalog_plans ORDER BY sort_order, price');
        planCache = res.rows.map(toPlan);
        planCachedAt = Date.now();
    } catch (e: any) {
        console.warn('[catalog] plan read failed, using seed fallback:', e.message);
        return planCache || PLAN_SEED;
    }
    return planCache.length ? planCache : PLAN_SEED;
};

// --- The effective tier table ------------------------------------------------

/**
 * A tier as the running system sees it: the Super Admin's catalogue row laid
 * over the seed from `plans.ts`, field by field.
 *
 * Same shape as `PlanDef`, so a call site can move from the shipped table to
 * the configured one without changing what it reads.
 */
export type EffectivePlan = PlanDef & { active: boolean };

const seedById = new Map(PLANS.map(p => [p.id, p]));

/**
 * One catalogue row merged onto its seed.
 *
 * A tier a Super Admin invented has no seed, so it stands on its own row, with
 * the entry tier's capacity as the floor for any ceiling they left blank (that
 * floor is applied in `toLimits`). A tier that IS in the seed keeps the seed's
 * copy for anything the row does not carry — an empty feature list means "the
 * shipped bullets", never "a pricing card with no bullets on it".
 */
const merge = (row: CatalogPlan): EffectivePlan => {
    const seed = seedById.get(row.id);
    return {
        id: row.id,
        name: row.name || seed?.name || row.id,
        price: row.price,
        currency: row.currency || seed?.currency || 'ZMW',
        interval: row.interval,
        description: row.description || seed?.description || '',
        features: row.features.length ? [...row.features] : [...(seed?.features ?? [])],
        limits: { ...row.limits, aiRequests: row.aiRequestsLimit },
        modules: [...row.moduleIds] as EffectivePlan['modules'],
        isPopular: row.isPopular,
        sortOrder: row.sortOrder,
        active: row.active,
    };
};

/** The seed as an effective tier, for when the catalogue cannot be read. */
const seedAsEffective = (p: PlanDef): EffectivePlan => ({
    ...p,
    features: [...p.features],
    limits: { ...p.limits },
    modules: [...p.modules],
    active: true,
});

/**
 * **The tier table the whole system runs on.** Prices, names, copy, bullets,
 * capacity, the capabilities each tier includes — all as configured, with the
 * shipped table underneath.
 *
 * Inactive tiers are left out by default: a tier a Super Admin switched off is
 * not on sale. Pass `true` to see them too, which is what a store already
 * sitting on a withdrawn tier needs — it must keep the capabilities it pays
 * for until it moves.
 */
export const effectivePlans = async (includeInactive = false): Promise<EffectivePlan[]> => {
    let plans: EffectivePlan[];
    try {
        const rows = await loadPlans();
        plans = rows.length ? rows.map(merge) : PLANS.map(seedAsEffective);
    } catch {
        plans = PLANS.map(seedAsEffective);
    }
    const visible = includeInactive ? plans : plans.filter(p => p.active);
    return (visible.length ? visible : PLANS.map(seedAsEffective))
        .sort((a, b) => a.sortOrder - b.sortOrder || a.price - b.price);
};

/**
 * One tier as configured. Withdrawn tiers are included, because a store on one
 * still has to be told what it is on and still has to be charged for it.
 *
 * An unknown or missing id resolves to the cheapest tier on sale, which is
 * what `DEFAULT_PLAN` meant before the packaging became configurable.
 */
export const effectivePlan = async (planId?: string | null): Promise<EffectivePlan> => {
    const all = await effectivePlans(true);
    const found = planId ? all.find(p => p.id === planId) : undefined;
    if (found) return found;
    const onSale = all.filter(p => p.active).sort((a, b) => a.price - b.price);
    return onSale[0] || seedAsEffective(PLANS[0]);
};

/**
 * Whether the catalogue marks a capability as included on every tier.
 *
 * This is the Super Admin's "included on every tier" tick. The seed's
 * `CORE_MODULES` is the floor and is checked separately, in
 * `entitlements.service.isCoreModule`.
 */
export const isCatalogCoreModule = async (moduleId: string): Promise<boolean> => {
    try {
        return (await loadModules()).some(m => m.id === moduleId && m.isCore);
    } catch {
        return false;
    }
};

// --- Reads -------------------------------------------------------------------

export const getModules = async (includeInactive = false): Promise<CatalogModule[]> => {
    const all = await loadModules();
    return includeInactive ? all : all.filter(m => m.active);
};

export const getModule = async (id: string): Promise<CatalogModule | undefined> =>
    (await loadModules()).find(m => m.id === id);

export const getPlans = async (includeInactive = false): Promise<CatalogPlan[]> => {
    const all = await loadPlans();
    return includeInactive ? all : all.filter(p => p.active);
};

/**
 * One catalogue row by id, withdrawn tiers included: a store already sitting on
 * a tier switched off in the console still has to be charged for it and still
 * has to keep what it pays for until somebody moves it.
 */
export const getPlan = async (id: string): Promise<CatalogPlan | undefined> =>
    (await loadPlans()).find(p => p.id === id);

/**
 * Capabilities a tier grants, as the catalogue has it — so a Super Admin can
 * move a capability between tiers without a deploy.
 *
 * This is what the entitlement gate asks, so it decides what a route answers:
 * untick `books` on the entry tier in the console and that tier's shops get a
 * 402 from the books routes on their next request.
 *
 * A tier the catalogue has never heard of — a stale `stores.subscription_plan`,
 * a row deleted from under a paying store — gets the whole set rather than
 * nothing, because refusing a store that has paid is the worse bug. A tier
 * that IS in the catalogue is answered from its own row, empty included: a
 * Super Admin who unticks everything on a tier means it, and silently handing
 * that tier the full product would make the console a decoration.
 */
export const modulesForPlan = async (planId?: string | null): Promise<string[]> => {
    if (!planId) return [];
    const plan = await getPlan(planId);
    if (plan) return [...plan.moduleIds];
    return [...ALL_MODULES];
};

/** Monthly AI request allowance for a plan (-1 unlimited; 0 when unknown). */
export const getPlanAiLimit = async (planId?: string | null): Promise<number> => {
    if (!planId) return 0;
    const plan = await getPlan(planId);
    return plan ? plan.aiRequestsLimit : 0;
};

/** Page-key -> module-id map for entitlement gating (only non-core, gated pages). */
export const getPageModuleMap = async (): Promise<Record<string, string>> => {
    const map: Record<string, string> = {};
    for (const m of await loadModules()) {
        if (m.isCore) continue;
        for (const page of m.pages) map[page] = m.id;
    }
    return map;
};

// --- Writes (Super Admin) ----------------------------------------------------

const writeModule = async (m: CatalogModule): Promise<void> => {
    await db.query(
        `INSERT INTO catalog_modules (id, name, description, price, currency, pages, independently_purchasable, is_core, active, sort_order, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, NOW())
         ON CONFLICT (id) DO UPDATE SET
            name = EXCLUDED.name, description = EXCLUDED.description, price = EXCLUDED.price,
            currency = EXCLUDED.currency, pages = EXCLUDED.pages,
            independently_purchasable = EXCLUDED.independently_purchasable,
            is_core = EXCLUDED.is_core, active = EXCLUDED.active, sort_order = EXCLUDED.sort_order,
            updated_at = NOW()`,
        [m.id, m.name, m.description, m.price, m.currency, m.pages, m.independentlyPurchasable, m.isCore, m.active, m.sortOrder]
    );
};

const writePlan = async (p: CatalogPlan): Promise<void> => {
    await db.query(
        `INSERT INTO catalog_plans (id, name, description, price, currency, interval, module_ids, features, limits, ai_requests_limit, is_popular, active, sort_order, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, NOW())
         ON CONFLICT (id) DO UPDATE SET
            name = EXCLUDED.name, description = EXCLUDED.description, price = EXCLUDED.price,
            currency = EXCLUDED.currency, interval = EXCLUDED.interval, module_ids = EXCLUDED.module_ids,
            features = EXCLUDED.features, limits = EXCLUDED.limits,
            ai_requests_limit = EXCLUDED.ai_requests_limit,
            is_popular = EXCLUDED.is_popular, active = EXCLUDED.active, sort_order = EXCLUDED.sort_order,
            updated_at = NOW()`,
        [p.id, p.name, p.description, p.price, p.currency, p.interval, p.moduleIds, p.features,
         JSON.stringify(p.limits), p.aiRequestsLimit, p.isPopular, p.active, p.sortOrder]
    );
};

const slugify = (s: string) =>
    s.toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || `mod_${Date.now()}`;

export const upsertModule = async (input: Partial<CatalogModule> & { name: string }): Promise<CatalogModule> => {
    const existing = input.id ? await getModule(input.id) : undefined;
    const module: CatalogModule = {
        id: input.id || slugify(input.name),
        name: input.name,
        description: input.description ?? existing?.description ?? '',
        price: input.price ?? existing?.price ?? 0,
        currency: input.currency ?? existing?.currency ?? 'ZMW',
        pages: input.pages ?? existing?.pages ?? [],
        independentlyPurchasable: input.independentlyPurchasable ?? existing?.independentlyPurchasable ?? true,
        isCore: input.isCore ?? existing?.isCore ?? false,
        active: input.active ?? existing?.active ?? true,
        sortOrder: input.sortOrder ?? existing?.sortOrder ?? 0,
    };
    await writeModule(module);
    invalidateCache();
    return module;
};

export const deleteModule = async (id: string): Promise<void> => {
    await db.query('DELETE FROM catalog_modules WHERE id = $1', [id]);
    invalidateCache();
};

export const upsertPlan = async (input: Partial<CatalogPlan> & { name: string }): Promise<CatalogPlan> => {
    const existing = input.id ? await getPlan(input.id) : undefined;
    const plan: CatalogPlan = {
        id: input.id || `plan_${slugify(input.name)}`,
        name: input.name,
        description: input.description ?? existing?.description ?? '',
        price: input.price ?? existing?.price ?? 0,
        currency: input.currency ?? existing?.currency ?? 'ZMW',
        interval: input.interval ?? existing?.interval ?? 'month',
        moduleIds: input.moduleIds ?? existing?.moduleIds ?? [],
        features: input.features ?? existing?.features ?? [],
        limits: { ...(existing?.limits ?? PLANS[0].limits), ...(input.limits ?? {}) },
        // Placeholder: both this and `limits.aiRequests` are set to the single
        // allowance just below, so a save can never store two of them.
        aiRequestsLimit: 0,
        isPopular: input.isPopular ?? existing?.isPopular ?? false,
        active: input.active ?? existing?.active ?? true,
        sortOrder: input.sortOrder ?? existing?.sortOrder ?? 0,
    };

    // The AI allowance, settled once and written to both places. The console
    // sends it as `aiRequestsLimit`, as `limits.aiRequests`, or (editing a
    // price, say) as neither; whichever arrives, the row ends up holding one
    // number. See `aiAllowanceOf`.
    const ai = [
        input.aiRequestsLimit,
        input.limits?.aiRequests,
        existing?.limits?.aiRequests,
        existing?.aiRequestsLimit,
    ].map(Number).find(n => Number.isFinite(n) && n !== 0)
        ?? (PLANS.find(p => p.id === plan.id)?.limits ?? PLANS[0].limits).aiRequests;
    plan.limits = { ...plan.limits, aiRequests: ai };
    plan.aiRequestsLimit = ai;

    await writePlan(plan);
    invalidateCache();
    return plan;
};

export const deletePlan = async (id: string): Promise<void> => {
    await db.query('DELETE FROM catalog_plans WHERE id = $1', [id]);
    invalidateCache();
};

export const catalogReady = () => seeded;

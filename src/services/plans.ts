/**
 * THE tier table. One place for what a plan costs, who it is for, how much of
 * the product it holds and which paid capabilities it includes.
 *
 * Everything else derives from here:
 *   - `plan-limits.ts`        capacity (seats / products / shops / AI)
 *   - `plan-modules.ts`       capabilities per tier, trial and grace lengths
 *   - `catalog.service.ts`    seeds and repairs catalog_plans / catalog_modules
 *   - `subscription.service`  fallback plans for the pricing API
 * and the clients mirror it (`salepilot/utils/entitlements.ts`,
 * `salepilot_mobile_v2/lib/features/subscription/domain/plan_limits.dart`).
 *
 * The reasoning behind the prices and the gates is in `salepilot/PRICING.md`.
 * The short version: the ladder is built out of jobs a shopkeeper can name —
 * the books, money owed to them, what to reorder — and NOT out of caps on the
 * things they need to ring up a sale. Products are uncapped, shops are
 * uncapped (each shop is its own subscription, so multi-shop already bills
 * N times), and the only capacity dial left is staff logins, which is the one
 * that genuinely tracks how big a business is.
 *
 * Plan **ids are frozen**. `stores.subscription_plan`, every payment row and
 * the Super Admin screens all reference them, so the names and prices move but
 * `plan_basic` / `plan_pro` / `plan_enterprise` stay.
 */

/** Paid capabilities. A capability absent from a tier answers 402 FEATURE_NOT_IN_PLAN. */
export const MODULES = {
    /** The Accounting Hub: ledger, journals, supplier bills, statements, VAT return, period lock. */
    BOOKS: 'books',
    /** Quotations, invoices, customer accounts and statements of what is owed. */
    RECEIVABLES: 'receivables',
    /** Reorder suggestions from reorder rules and sales velocity. */
    AUTO_REORDER: 'auto_reorder',
    /** SMS to customers (costs real money per message). */
    SMS_MESSAGING: 'sms_messaging',
    /**
     * A lodge's rooms: what rooms exist, who is in them tonight, and what the
     * rooms earned. Gated rather than core — unlike a bar's open bill, which is
     * just ringing up a sale, this ships a booking layer (availability across
     * dates, one room never let twice) that is a job of its own.
     */
    LODGE: 'lodge',
    /** Ask SalePilot. On every tier — metered by `aiRequests`, not gated. */
    AI_ASSISTANT: 'ai_assistant',
    /**
     * All your shops on one dashboard. Declared so there is one place to wire
     * it, but NOT built and NOT advertised — see PRICING.md section 4.
     */
    MULTI_SHOP: 'multi_shop',
} as const;

export type ModuleId = typeof MODULES[keyof typeof MODULES];

/**
 * Capability ids retired by the move to value tiers. Each was once sold as an
 * a-la-carte add-on; all but `social_marketing` are now included on every tier
 * (see CORE_MODULES below), and that one is off sale because the Marketing
 * Suite is not in the launcher.
 *
 * They live here, beside the paid ids, so that the catalogue and the
 * entitlement service can both name them without importing each other.
 */
export const LEGACY_MODULES = {
    ADVANCED_REPORTS: 'advanced_reports',
    UNLIMITED_PRODUCTS: 'unlimited_products',
    TEAM_MEMBERS: 'team_members',
    QUICK_IMPORT: 'quick_import',
    WHATSAPP_MESSAGING: 'whatsapp_messaging',
    PAYMENT_GATEWAY: 'payment_gateway',
    HOSPITALITY: 'hospitality',
    SOCIAL_MARKETING: 'social_marketing',
} as const;

/** Every capability id this codebase knows, paid and legacy. */
export const ALL_KNOWN_MODULES = { ...MODULES, ...LEGACY_MODULES } as const;

/**
 * Capabilities nobody can buy or lose: they are included on every tier because
 * gating them would break ringing up a sale, or knowing what the sale was
 * worth. `isModuleEnabled` short-circuits to true for these, so a stale row or
 * an old client asking about one is always answered yes.
 *
 * These ids were sold as add-ons under the retired à-la-carte model. They are
 * kept here rather than deleted so that an old `enabled_modules` row, an old
 * client build or an old catalogue row still resolves to "yes, included".
 */
export const CORE_MODULES: readonly string[] = [
    'advanced_reports',     // true margin, product sales, personal use — how value is proven
    'unlimited_products',   // the product cap is gone
    'team_members',         // seats are a capacity dial, not a feature
    'quick_import',         // getting the catalogue in must never be charged for
    'whatsapp_messaging',   // needs Meta dashboard work a one-till shop cannot do alone
    'payment_gateway',      // never charge a shop for the ability to be paid
    'hospitality',          // a bar's open bill IS ringing up a sale
];

/** How much of the product a tier holds. `-1` means unlimited. */
export interface PlanLimits {
    /** Shops one owner may run. Uncapped: each shop is billed separately. */
    stores: number;
    /** User logins in a shop, the owner included — so 3 is owner + 2 cashiers. */
    seats: number;
    /** Products in a shop's catalogue. Uncapped. */
    products: number;
    /** AI requests per month. */
    aiRequests: number;
}

export interface PlanDef {
    id: string;
    /** What the tier is called on the pricing page. */
    name: string;
    /** ZMW per shop per month. */
    price: number;
    currency: string;
    interval: 'month' | 'year';
    /** One line under the name: who this is for. */
    description: string;
    /** Bullets on the pricing card. Only ever promises what is actually built. */
    features: string[];
    limits: PlanLimits;
    /** Paid capabilities this tier includes (core ones are implicit). */
    modules: ModuleId[];
    isPopular: boolean;
    sortOrder: number;
}

export const PLANS: PlanDef[] = [
    {
        id: 'plan_basic',
        name: 'Till',
        price: 149,
        currency: 'ZMW',
        interval: 'month',
        description: 'One counter, one till — everything you need to sell and keep stock straight',
        features: [
            'Sell, refund and print receipts — also when the network is down',
            'Unlimited products, bulk import and stock takes',
            'Your real profit: cost price, margin and what is not selling',
            'Till sessions, cash counts and manager PIN approvals',
            'Suppliers and purchase orders',
            'Customers, loyalty and the WhatsApp inbox',
            'Owner + 2 staff logins',
            'Web, Windows and Android — no extra charge per device',
            '100 questions to Ask SalePilot each month',
            'Email support',
        ],
        limits: { stores: -1, seats: 3, products: -1, aiRequests: 100 },
        modules: [MODULES.AI_ASSISTANT],
        isPopular: false,
        sortOrder: 1,
    },
    {
        id: 'plan_pro',
        name: 'Shop',
        price: 399,
        currency: 'ZMW',
        interval: 'month',
        description: 'Staff on shifts, books to keep and customers who owe you',
        features: [
            'Everything in Till',
            'Up to 8 staff logins, each accountable on the till',
            'Your books kept for you: ledger, profit, cash flow and a VAT return',
            'Supplier bills on account and recurring costs',
            'Quotations, invoices and statements of what you are owed',
            'Customer accounts with credit limits',
            'Tells you what to reorder, and from whom',
            'SMS to customers',
            '1,000 questions to Ask SalePilot each month',
            'Priority support on WhatsApp',
        ],
        limits: { stores: -1, seats: 8, products: -1, aiRequests: 1000 },
        modules: [
            MODULES.AI_ASSISTANT,
            MODULES.BOOKS,
            MODULES.RECEIVABLES,
            MODULES.AUTO_REORDER,
            MODULES.SMS_MESSAGING,
        ],
        isPopular: true,
        sortOrder: 2,
    },
    {
        id: 'plan_enterprise',
        name: 'Branches',
        price: 549,
        currency: 'ZMW',
        interval: 'month',
        description: 'For shops you own but are not standing in',
        features: [
            'Everything in Shop',
            'No limit on staff logins — a login for every branch manager and their team',
            'Add as many shops as you like, each on its own subscription',
            'Rooms and bookings for a lodge or guesthouse, with what the rooms earned',
            '5,000 questions to Ask SalePilot each month',
            'Priority support, and we set your shops up with you',
        ],
        limits: { stores: -1, seats: -1, products: -1, aiRequests: 5000 },
        modules: [
            MODULES.AI_ASSISTANT,
            MODULES.BOOKS,
            MODULES.RECEIVABLES,
            MODULES.AUTO_REORDER,
            MODULES.SMS_MESSAGING,
            MODULES.MULTI_SHOP,
            MODULES.LODGE,
        ],
        isPopular: false,
        sortOrder: 3,
    },
];

/** Every paid capability, in tier order — the set the trial unlocks. */
export const ALL_MODULES: ModuleId[] = Array.from(
    new Set(PLANS.flatMap(p => p.modules)),
) as ModuleId[];

/** The entry tier: what an unknown or missing plan id resolves to. */
export const DEFAULT_PLAN: PlanDef = PLANS[0];

export const planById = (planId?: string | null): PlanDef | undefined =>
    planId ? PLANS.find(p => p.id === planId) : undefined;

/** Whether a capability is included on every tier (see CORE_MODULES). */
export const isCoreModule = (moduleId: string): boolean => CORE_MODULES.includes(moduleId);

/**
 * The cheapest tier that includes a capability — so a 402 can name the tier a
 * shopkeeper has to be on, rather than just saying "upgrade".
 */
export const cheapestPlanWith = (moduleId: string): PlanDef | undefined =>
    [...PLANS].sort((a, b) => a.price - b.price).find(p => (p.modules as string[]).includes(moduleId));

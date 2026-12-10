/**
 * The report-card catalogue — single source of truth.
 * --------------------------------------------------------------------------
 * Which figures each role may be shown, and which of those the shop owner has
 * switched on. The server resolves this; a client only renders the keys it is
 * given, so a card can be withdrawn without shipping an Android or Windows
 * release.
 *
 * Three gates, applied in this order by `resolveCards`:
 *
 *   1. PERMISSION — the role must hold every permission the card requires.
 *      Unconditional, and checked first: an owner can switch a card OFF freely
 *      but can never switch one ON for a role that has no business seeing it.
 *   2. OWNER TOGGLE — `store_settings.role_report_cards[role][key]`, when the
 *      owner has expressed a preference for that exact card.
 *   3. DEFAULT — otherwise `defaultOn[role]`, and absent means off.
 *
 * `sensitive: true` marks a card that discloses cost, profit or margin. No
 * sensitive card is on by default for `staff`, and none ever can be: staff hold
 * neither `reports:dashboard` nor `accounting:manage`, so gate 1 refuses them.
 *
 * Scope note (see salepilot/ROLE_REPORTS_PLAN.md Part 7): a production audit on
 * 2026-12-10 found ZERO `inventory_manager` accounts and no closed till session
 * in any shop. So this first catalogue is the cashier's own figures plus the
 * owner's per-cashier view. Inventory-manager cards and anything resting on
 * till variance are deliberately absent — adding them later is an entry in this
 * array, not a code change.
 */
import { Permission, Role, roleHasPermission } from './rbac';

export type ReportCardKey =
    // The cashier's own shift
    | 'my_sales'
    | 'my_transactions'
    | 'my_basket'
    | 'my_top_items'
    | 'my_payment_mix'
    | 'my_credit_given'
    | 'my_returns'
    | 'my_trend'
    // The shop around them
    | 'store_takings'
    | 'low_stock';

export interface ReportCardDef {
    key: ReportCardKey;
    /** Shown as the card's heading. One source, so three clients agree. */
    label: string;
    /** What the owner's settings screen groups it under. */
    group: 'My shift' | 'The shop';
    /** One line for the owner, explaining what switching it on discloses. */
    description: string;
    /** Every permission the role must hold. Empty means "any report reader". */
    requires: Permission[];
    /** Does this disclose cost, profit or margin? */
    sensitive: boolean;
    /** Per-role default when the owner has expressed no preference. */
    defaultOn: Partial<Record<Role, boolean>>;
}

export const REPORT_CARDS: ReportCardDef[] = [
    {
        key: 'my_sales',
        label: 'My sales',
        group: 'My shift',
        description: 'What this person rang up themselves, for the period.',
        requires: ['reports:sales'],
        sensitive: false,
        defaultOn: { staff: true },
    },
    {
        key: 'my_transactions',
        label: 'My transactions',
        group: 'My shift',
        description: 'How many sales they took, and how many items went out.',
        requires: ['reports:sales'],
        sensitive: false,
        defaultOn: { staff: true },
    },
    {
        key: 'my_basket',
        label: 'My average basket',
        group: 'My shift',
        description: 'Their average sale value — the figure upselling moves.',
        requires: ['reports:sales'],
        sensitive: false,
        defaultOn: { staff: true },
    },
    {
        key: 'my_top_items',
        label: 'My top items',
        group: 'My shift',
        description: 'What they sold most of, by units. No prices.',
        requires: ['reports:sales'],
        sensitive: false,
        defaultOn: { staff: true },
    },
    {
        key: 'my_payment_mix',
        label: 'My payment mix',
        group: 'My shift',
        description: 'Cash, mobile money and card split across their own sales.',
        requires: ['reports:sales'],
        sensitive: false,
        defaultOn: { staff: true },
    },
    {
        key: 'my_credit_given',
        label: 'Credit I gave',
        group: 'My shift',
        description: 'Sales they let go out unpaid, so they can chase them.',
        requires: ['reports:sales'],
        sensitive: false,
        defaultOn: { staff: true },
    },
    {
        key: 'my_returns',
        label: 'Returns I processed',
        group: 'My shift',
        description: 'Refunds they handled, in count and value.',
        requires: ['reports:sales', 'returns:perform'],
        sensitive: false,
        defaultOn: { staff: true },
    },
    {
        key: 'my_trend',
        label: 'Against last period',
        group: 'My shift',
        description: 'Their own figures against the previous period.',
        requires: ['reports:sales'],
        sensitive: false,
        // Off by default: useful to some, and a comparison nobody asked for can
        // read as a performance review.
        defaultOn: { staff: false },
    },
    {
        key: 'store_takings',
        label: "The shop's takings",
        group: 'The shop',
        description:
            "The whole shop's sales for the period — revenue only, never profit or margin. "
            + 'Off unless you switch it on.',
        requires: ['reports:sales'],
        sensitive: false,
        // THE judgement call. Some owners are glad for a cashier to see the
        // day's take; many are not. Off means no shop discloses anything today
        // that it did not disclose yesterday, and the owner opts in.
        defaultOn: { staff: false },
    },
    {
        key: 'low_stock',
        label: 'Running low',
        group: 'The shop',
        description:
            'Items at or below their reorder point, so they stop promising stock that is not there. '
            + 'Counts and names only, no cost.',
        requires: ['inventory:read'],
        sensitive: false,
        defaultOn: { staff: true },
    },
];

export const CARD_BY_KEY: Record<string, ReportCardDef> = REPORT_CARDS.reduce(
    (acc, c) => { acc[c.key] = c; return acc; },
    {} as Record<string, ReportCardDef>,
);

/** The owner's stored preferences: `{ staff: { my_sales: true } }`. */
export type RoleReportCards = Partial<Record<Role, Partial<Record<ReportCardKey, boolean>>>>;

/**
 * Read whatever is in the JSONB column into a shape we can trust.
 *
 * Unknown roles and unknown card keys are DROPPED rather than carried: a key
 * retired from the catalogue must not keep overriding anything, and a value
 * that is not a boolean is not a preference.
 */
export const parseRoleReportCards = (raw: unknown): RoleReportCards => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: RoleReportCards = {};
    for (const [role, cards] of Object.entries(raw as Record<string, unknown>)) {
        if (!KNOWN_ROLES.includes(role as Role)) continue;
        if (!cards || typeof cards !== 'object' || Array.isArray(cards)) continue;
        const clean: Partial<Record<ReportCardKey, boolean>> = {};
        for (const [key, value] of Object.entries(cards as Record<string, unknown>)) {
            if (!CARD_BY_KEY[key]) continue;
            if (typeof value !== 'boolean') continue;
            clean[key as ReportCardKey] = value;
        }
        if (Object.keys(clean).length) out[role as Role] = clean;
    }
    return out;
};

/**
 * Roles the owner may configure.
 *
 * `staff` only, for now, because `staff` is the only role that is actually
 * SHOWN a scorecard. An inventory manager holds both `reports:dashboard` and
 * `inventory:manage`, so they get the full Business Dashboard — switching
 * their scorecard cards would move nothing on any screen, and a control that
 * does nothing is worse than no control. The catalogue already carries their
 * defaults (`defaultOn.inventory_manager`), so adding them here is all it takes
 * once they have a scorecard of their own to configure.
 *
 * Admins and the operator see everything; neither is configurable.
 */
export const CONFIGURABLE_ROLES: Role[] = ['staff'];

const KNOWN_ROLES: Role[] = [
    'superadmin', 'admin', 'staff', 'inventory_manager', 'customer', 'supplier',
];

/** Does the role hold every permission this card needs? */
export const roleMayHoldCard = (role: Role | undefined, card: ReportCardDef): boolean =>
    card.requires.every(p => roleHasPermission(role, p));

/**
 * The cards this role should actually be shown.
 *
 * Permission first and unconditionally, so no stored preference — however it got
 * into the column — can widen what a role sees.
 */
export const resolveCards = (
    role: Role | undefined,
    toggles: RoleReportCards | undefined,
): ReportCardKey[] => {
    const forRole = (toggles || {})[role as Role] || {};
    return REPORT_CARDS
        .filter(card => {
            if (!roleMayHoldCard(role, card)) return false;
            const chosen = forRole[card.key];
            return typeof chosen === 'boolean' ? chosen : (card.defaultOn[role as Role] ?? false);
        })
        .map(card => card.key);
};

/**
 * What the owner's settings screen needs: every card this role COULD be shown,
 * each with its current state and where that state came from.
 */
export const cardSettingsForRole = (
    role: Role,
    toggles: RoleReportCards | undefined,
): Array<ReportCardDef & { enabled: boolean; isDefault: boolean }> => {
    const forRole = (toggles || {})[role] || {};
    return REPORT_CARDS
        .filter(card => roleMayHoldCard(role, card))
        .map(card => {
            const chosen = forRole[card.key];
            const fallback = card.defaultOn[role] ?? false;
            return {
                ...card,
                enabled: typeof chosen === 'boolean' ? chosen : fallback,
                isDefault: typeof chosen !== 'boolean',
            };
        });
};

/**
 * The numbers the agent judges by.
 *
 * Every threshold the rules use lives here, in one struct, read from
 * `store_settings.agent_policy` and defaulted when a shop has never set any.
 * Nothing in ./rules may hard-code a limit: a shopkeeper who thinks "dead
 * stock" means ninety days and not sixty must be able to say so and have every
 * answer move together.
 *
 * Pure, and free of any database import, so the arithmetic that decides whether
 * a cashier is accused of a shortage can be tested on its own.
 */

export interface AgentPolicy {
    /** Days before a batch expires at which it starts being reported. */
    expiryWarningDays: number;
    /** No sale in this many days makes a stocked product dead stock. */
    deadStockDays: number;
    /** Two sales of the same value to the same customer inside this many
     *  seconds are reported as a possible double submission. */
    duplicateSaleWindowSeconds: number;
    /** A discount at or above this share of the basket is an outlier. */
    discountOutlierPercent: number;
    /** Cash counted may differ from expected by this much before it is a
     *  discrepancy. Coins go missing; a tolerance of zero cries wolf daily. */
    cashVarianceTolerance: number;
    /** Cancellations by one cashier in the window at or above which the
     *  pattern is reported. */
    cancellationCountThreshold: number;
    /** The window the cancellation count is taken over. */
    cancellationWindowDays: number;
    /** An unpaid sale older than this many days is overdue when it carries no
     *  due date of its own. A due date, where present, always wins. */
    receivableGraceDays: number;
    /** A stock adjustment worth at or above this needs a manager, whoever
     *  asked for it. Set to 0 to require one for every adjustment. */
    stockAdjustmentValueLimit: number;
    /** A sale left unpaid or unfulfilled this long is reported as incomplete. */
    staleSaleMinutes: number;
    /** How many rows a table in an answer carries. Fixed, so two runs of the
     *  same question return the same table. */
    maxRows: number;
}

export const DEFAULT_POLICY: AgentPolicy = {
    expiryWarningDays: 30,
    deadStockDays: 60,
    duplicateSaleWindowSeconds: 120,
    discountOutlierPercent: 25,
    cashVarianceTolerance: 2,
    cancellationCountThreshold: 3,
    cancellationWindowDays: 7,
    receivableGraceDays: 30,
    stockAdjustmentValueLimit: 500,
    staleSaleMinutes: 120,
    maxRows: 25,
};

/** Bounds, so a typo in settings cannot make a rule nonsensical. */
const LIMITS: Record<keyof AgentPolicy, [number, number]> = {
    expiryWarningDays: [1, 365],
    deadStockDays: [7, 730],
    duplicateSaleWindowSeconds: [5, 3600],
    discountOutlierPercent: [1, 100],
    cashVarianceTolerance: [0, 10000],
    cancellationCountThreshold: [1, 100],
    cancellationWindowDays: [1, 90],
    receivableGraceDays: [0, 365],
    stockAdjustmentValueLimit: [0, 1000000],
    staleSaleMinutes: [5, 10080],
    maxRows: [5, 200],
};

const clamp = (key: keyof AgentPolicy, raw: unknown): number => {
    const fallback = DEFAULT_POLICY[key];
    if (raw === null || raw === undefined || raw === '') return fallback;
    const n = typeof raw === 'number' ? raw : parseFloat(String(raw));
    if (!Number.isFinite(n)) return fallback;
    const [lo, hi] = LIMITS[key];
    if (n < lo) return lo;
    if (n > hi) return hi;
    // Whole numbers where the unit is whole: half a day is not a threshold.
    return key === 'cashVarianceTolerance' || key === 'stockAdjustmentValueLimit' ||
        key === 'discountOutlierPercent'
        ? Math.round(n * 100) / 100
        : Math.round(n);
};

/**
 * Read a policy off a settings row, ignoring anything malformed.
 *
 * A bad value falls back to the default rather than throwing: the agent must
 * still answer "how much did we take today" for a shop whose policy JSON
 * someone hand-edited.
 */
export const parsePolicy = (raw: unknown): AgentPolicy => {
    const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const out = {} as AgentPolicy;
    for (const key of Object.keys(DEFAULT_POLICY) as (keyof AgentPolicy)[]) {
        out[key] = clamp(key, o[key]);
    }
    return out;
};

/** What a client shows on the agent's settings card. */
export const POLICY_LABELS: Record<keyof AgentPolicy, string> = {
    expiryWarningDays: 'Warn this many days before expiry',
    deadStockDays: 'Dead stock after this many days without a sale',
    duplicateSaleWindowSeconds: 'Duplicate-sale window (seconds)',
    discountOutlierPercent: 'Unusual discount at this % of the basket',
    cashVarianceTolerance: 'Cash counted may differ by',
    cancellationCountThreshold: 'Cancellations that make a pattern',
    cancellationWindowDays: 'Cancellation window (days)',
    receivableGraceDays: 'Unpaid sale overdue after (days)',
    stockAdjustmentValueLimit: 'Stock adjustment needing a manager (value)',
    staleSaleMinutes: 'Sale incomplete after (minutes)',
    maxRows: 'Rows per table',
};

/**
 * The ONE timezone a trading day is measured in.
 *
 * A sale rung at 00:30 in Lusaka is 22:30 UTC the evening before. Every place
 * that turned an instant into a calendar day (or a calendar day into bounds)
 * used UTC — the database session, `DATE(s.timestamp)`, `'YYYY-MM-DD'::date`,
 * and the `+24h-1ms` end bounds built in JS — so the first two hours after
 * midnight were filed under the previous day, and a sale moved to a date with
 * the date editor showed on a different day in reports than in the list.
 *
 * The database pool sets its session TimeZone to this (see db_client), so SQL
 * date casts agree with it; the helpers below are the JS side of the same rule.
 * Override per deployment with BUSINESS_TZ (AUTOMATION_TZ is honoured for
 * backward compatibility).
 */
export const BUSINESS_TZ = process.env.BUSINESS_TZ || process.env.AUTOMATION_TZ || 'Africa/Lusaka';

const PLAIN_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Offset of `tz` from UTC at the given instant, in milliseconds. */
const offsetMs = (instantMs: number, tz: string): number => {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(instantMs));
    const get = (t: string) => Number(parts.find(p => p.type === t)?.value);
    const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
    return asUtc - Math.floor(instantMs / 1000) * 1000;
};

/** The UTC instant (ms) of local midnight starting `YYYY-MM-DD` in the business timezone. */
export const localMidnightMs = (date: string, tz = BUSINESS_TZ): number => {
    const [y, m, d] = date.split('-').map(Number);
    const guess = Date.UTC(y, m - 1, d);
    // Two passes settle the offset even across a DST change.
    let t = guess - offsetMs(guess, tz);
    t = guess - offsetMs(t, tz);
    return t;
};

export const isPlainDate = (v: unknown): v is string => typeof v === 'string' && PLAIN_DATE.test(v);

const HOUR = 60 * 60 * 1000;

/**
 * Hour (0–11) at which a shop's TRADING day begins. A bar that trades until
 * 03:00 sets 6: its 01:30 sales then belong to the night before, not to the
 * next afternoon's shift. 0 is the plain calendar day.
 */
export const clampDayStartHour = (v: unknown): number => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n >= 0 && n <= 11 ? n : 0;
};

/** Default when a shop has never chosen: bars/restaurants trade past midnight. */
export const DEFAULT_HOSPITALITY_DAY_START_HOUR = 6;

export const effectiveDayStartHour = (stored: unknown, businessMode?: string | null): number =>
    stored === null || stored === undefined
        ? (businessMode === 'hospitality' ? DEFAULT_HOSPITALITY_DAY_START_HOUR : 0)
        : clampDayStartHour(stored);

/** Start of a requested day/instant as an ISO instant. */
export const dayStartIso = (v: string, dayStartHour = 0): string =>
    isPlainDate(v) ? new Date(localMidnightMs(v) + dayStartHour * HOUR).toISOString() : new Date(v).toISOString();

/**
 * Inclusive end of a requested day as an ISO instant: the last millisecond of
 * that LOCAL day. Anything that is not a plain date is taken as given.
 */
export const dayEndIso = (v: string, dayStartHour = 0): string => {
    if (!isPlainDate(v)) return new Date(v).toISOString();
    const [y, m, d] = v.split('-').map(Number);
    const next = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
    return new Date(localMidnightMs(next) + dayStartHour * HOUR - 1).toISOString();
};

/**
 * SQL for the trading day an instant belongs to. The hour is an integer we
 * clamp ourselves, so interpolating it is safe.
 */
export const sqlTradingDay = (col: string, dayStartHour = 0): string => {
    const h = clampDayStartHour(dayStartHour);
    return h ? `DATE(${col} - INTERVAL '${h} hours')` : `DATE(${col})`;
};

/** Calendar date (`YYYY-MM-DD`) of an instant in the business timezone. */
export const localDateOf = (instant: Date | string | number, tz = BUSINESS_TZ): string =>
    new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
        .format(new Date(instant));

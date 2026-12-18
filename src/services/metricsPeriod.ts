/**
 * THE reporting-period definition for every summary figure on every client.
 *
 * The web dashboard and the Windows dashboard used to resolve periods on their
 * own clocks with different rules: web compared "This Month" against the same
 * elapsed slice of last month, Windows against the days immediately before.
 * The same arrow pointed different ways on two tills. Periods are now resolved
 * here, in the shop's timezone and trading day, and clients only send a name.
 *
 * Rules:
 *  - Presets are calendar-based in the shop's timezone (BUSINESS_TZ) and run
 *    to `now`. Days are TRADING days (`day_start_hour`), so a bar's 01:30 sale
 *    belongs to the night before.
 *  - The comparison window is the SAME ELAPSED SLICE of the previous period:
 *    on the 3rd, "This Month" compares days 1–3 against days 1–3 of last month.
 *  - `last_month` and custom ranges are complete periods, compared against the
 *    complete period before them.
 *  - `all` has no comparison.
 *
 * Every bound is an exact instant; `end` is EXCLUSIVE.
 */
import { dayStartIso, localDateOf } from '../utils/businessTime';

export const PERIOD_PRESETS = ['today', 'week', 'month', 'last_month', 'quarter', 'year', 'all'] as const;
export type PeriodPreset = typeof PERIOD_PRESETS[number];

export const PERIOD_LABEL: Record<PeriodPreset, string> = {
    today: 'Today',
    week: 'Last 7 days',
    month: 'This month',
    last_month: 'Last month',
    quarter: 'This quarter',
    year: 'This year',
    all: 'All time',
};

export interface ResolvedPeriod {
    preset: PeriodPreset | 'custom';
    label: string;
    /** Inclusive start / exclusive end, ISO instants. */
    start: string;
    end: string;
    prevStart: string;
    prevEnd: string;
    comparable: boolean;
    /** The local trading days covered, for display and day-based queries. */
    startDay: string;
    endDay: string;
}

const HOUR = 3600_000;
const isDay = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

/** Plain-date arithmetic, done in UTC so no local clock interferes. */
const addDays = (day: string, n: number): string => {
    const [y, m, d] = day.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};
const ymd = (y: number, m: number, d = 1): string => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string): number =>
    Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400_000);

/** The shop's current trading day as YYYY-MM-DD. */
export const tradingToday = (dayStartHour: number, now = Date.now()): string =>
    localDateOf(now - dayStartHour * HOUR);

export const resolvePeriod = (
    input: { preset?: unknown; startDate?: unknown; endDate?: unknown },
    dayStartHour: number,
    now = Date.now(),
): ResolvedPeriod => {
    const at = (day: string) => dayStartIso(day, dayStartHour);
    const nowIso = new Date(now).toISOString();

    // A custom range: two inclusive local days.
    if (isDay(input.startDate) && isDay(input.endDate)) {
        let [s, e] = [input.startDate, input.endDate];
        if (e < s) [s, e] = [e, s];
        const span = daysBetween(s, e) + 1;
        const ps = addDays(s, -span);
        return {
            preset: 'custom',
            label: s === e ? s : `${s} – ${e}`,
            start: at(s), end: at(addDays(e, 1)),
            prevStart: at(ps), prevEnd: at(s),
            comparable: true,
            startDay: s, endDay: e,
        };
    }

    const preset: PeriodPreset = (PERIOD_PRESETS as readonly string[]).includes(String(input.preset))
        ? input.preset as PeriodPreset
        : 'today';
    const today = tradingToday(dayStartHour, now);
    const [y, m] = today.split('-').map(Number).map((n, i) => (i === 1 ? n - 1 : n));

    let startDay: string;
    let prevPeriodStartDay: string;
    switch (preset) {
        case 'today':
            startDay = today; prevPeriodStartDay = addDays(today, -1); break;
        case 'week':
            startDay = addDays(today, -6); prevPeriodStartDay = addDays(startDay, -7); break;
        case 'month':
            startDay = ymd(y, m); prevPeriodStartDay = ymd(y, m - 1); break;
        case 'last_month': {
            const s = ymd(y, m - 1);
            const e = ymd(y, m);
            return {
                preset, label: PERIOD_LABEL[preset],
                start: at(s), end: at(e),
                prevStart: at(ymd(y, m - 2)), prevEnd: at(s),
                comparable: true,
                startDay: s, endDay: addDays(e, -1),
            };
        }
        case 'quarter': {
            const q = Math.floor(m / 3) * 3;
            startDay = ymd(y, q); prevPeriodStartDay = ymd(y, q - 3); break;
        }
        case 'year':
            startDay = ymd(y, 0); prevPeriodStartDay = ymd(y - 1, 0); break;
        case 'all':
        default:
            return {
                preset: 'all', label: PERIOD_LABEL.all,
                start: at('2000-01-01'), end: nowIso,
                prevStart: at('2000-01-01'), prevEnd: at('2000-01-01'),
                comparable: false,
                startDay: '2000-01-01', endDay: today,
            };
    }

    const start = at(startDay);
    const prevStartMs = Date.parse(at(prevPeriodStartDay));
    const elapsed = Math.max(0, now - Date.parse(start));
    // Never let the comparison window run into the current one.
    const prevEndMs = Math.min(prevStartMs + elapsed, Date.parse(start));
    return {
        preset, label: PERIOD_LABEL[preset],
        start, end: nowIso,
        prevStart: new Date(prevStartMs).toISOString(),
        prevEnd: new Date(prevEndMs).toISOString(),
        comparable: true,
        startDay, endDay: today,
    };
};

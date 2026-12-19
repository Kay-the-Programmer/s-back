import db from '../db_client';
import { clampDayStartHour } from '../utils/businessTime';

/**
 * THE profit figure, read from the general ledger.
 *
 * Reports, Home, the Books overview and the assistant each used to add up
 * sales, returns and expenses for themselves, while Books → Profit & Loss read
 * the ledger. The hand-made sums left out everything that is not a sale or a
 * typed-in expense (stock found missing, till shortages, freight, stock
 * revaluation), so one shop had two profits. Now they all come from here.
 *
 * Because every entry keeps the date it was posted, a past period does not
 * move: cancelling an old sale lands on the day it was cancelled, exactly like
 * a refund lands on the day it was given.
 */

const round2 = (n: number) => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;

/** Cost of sales is what was sold AND what the kitchen used to make it. */
export const COST_OF_SALES = new Set(['cogs', 'kitchen_cost']);

/**
 * When an entry counts, for a shop whose trading day starts at `dayStartHour`.
 *
 * Something that only has a DATE (an expense, a supplier payment) is stored at
 * local midnight. For a bar whose day starts at 06:00 that midnight would fall
 * in the night before, so a date-only entry is moved to the start of its own
 * trading day. Anything with a real time is left alone.
 */
export const sqlEntryTime = (col: string, dayStartHour = 0): string => {
    const h = clampDayStartHour(dayStartHour);
    return h ? `(${col} + CASE WHEN ${col}::time = '00:00' THEN INTERVAL '${h} hours' ELSE INTERVAL '0' END)` : col;
};

export interface ProfitFigures {
    revenue: number;
    cogs: number;
    grossProfit: number;
    operating: number;
    netProfit: number;
    /** Running costs by account, largest first. */
    operatingLines: { title: string; amount: number }[];
}

/**
 * One entry's lines, looked up entry by entry.
 *
 * A plain join lets the planner choose, and for a shop newer than the table's
 * last ANALYZE it guesses one row and compares every line with every entry:
 * 400 entries took 30 ms and it grew with the square of the shop. OFFSET 0
 * keeps this as one index lookup per entry, whatever the statistics say.
 */
const LINES_OF_ENTRY = `CROSS JOIN LATERAL (
                SELECT x.account_id, x.type, x.amount FROM journal_entry_lines x
                 WHERE x.store_id = je.store_id AND x.journal_entry_id = je.id OFFSET 0) l`;

/** Profit for [start, end): `end` is exclusive. */
export const loadProfit = async (
    storeId: string, start: string, end: string, dayStartHour = 0,
): Promise<ProfitFigures> => {
    const at = sqlEntryTime('je.date', dayStartHour);
    const { rows } = await db.query(
        `SELECT a.name, a.type, a.sub_type, t.net
           FROM (SELECT l.account_id, SUM(CASE WHEN l.type = 'debit' THEN l.amount ELSE -l.amount END) AS net
                   FROM journal_entries je ${LINES_OF_ENTRY}
                  WHERE je.store_id = $1 AND ${at} >= $2::timestamptz AND ${at} < $3::timestamptz
                  GROUP BY l.account_id) t
           JOIN accounts a ON a.id = t.account_id AND a.store_id = $1
          WHERE a.type IN ('revenue', 'expense')`,
        [storeId, start, end],
    );
    let revenue = 0, cogs = 0, operating = 0;
    const operatingLines: { title: string; amount: number }[] = [];
    for (const r of rows) {
        const net = Number(r.net) || 0; // debit-positive
        if (r.type === 'revenue') revenue -= net;
        else if (COST_OF_SALES.has(String(r.sub_type))) cogs += net;
        else {
            operating += net;
            if (Math.abs(net) >= 0.005) operatingLines.push({ title: r.name, amount: round2(net) });
        }
    }
    operatingLines.sort((a, b) => b.amount - a.amount);
    return {
        revenue: round2(revenue),
        cogs: round2(cogs),
        grossProfit: round2(revenue - cogs),
        operating: round2(operating),
        netProfit: round2(revenue - cogs - operating),
        operatingLines,
    };
};

/** The same figures split into buckets. `bucketSql` receives the entry-time SQL. */
export const loadProfitTrend = async (
    storeId: string, start: string, end: string, dayStartHour: number, bucketSql: (entryTime: string) => string,
): Promise<{ bucket: any; revenue: number; cogs: number; operating: number }[]> => {
    const at = sqlEntryTime('je.date', dayStartHour);
    const { rows } = await db.query(
        `SELECT ${bucketSql(at)} AS bucket,
                COALESCE(SUM(CASE WHEN l.type = 'credit' THEN l.amount ELSE -l.amount END) FILTER (WHERE a.type = 'revenue'), 0) AS revenue,
                COALESCE(SUM(CASE WHEN l.type = 'debit' THEN l.amount ELSE -l.amount END)
                         FILTER (WHERE a.type = 'expense' AND a.sub_type = ANY($4::text[])), 0) AS cogs,
                COALESCE(SUM(CASE WHEN l.type = 'debit' THEN l.amount ELSE -l.amount END)
                         FILTER (WHERE a.type = 'expense' AND (a.sub_type IS NULL OR a.sub_type <> ALL($4::text[]))), 0) AS operating
           FROM journal_entries je ${LINES_OF_ENTRY}
           JOIN accounts a ON a.id = l.account_id AND a.store_id = je.store_id
          WHERE je.store_id = $1 AND a.type IN ('revenue', 'expense')
            AND ${at} >= $2::timestamptz AND ${at} < $3::timestamptz
          GROUP BY 1 ORDER BY 1`,
        [storeId, start, end, [...COST_OF_SALES]],
    );
    return rows.map((r: any) => ({
        bucket: r.bucket, revenue: Number(r.revenue) || 0, cogs: Number(r.cogs) || 0, operating: Number(r.operating) || 0,
    }));
};

/** The exclusive end for an inclusive last-millisecond bound (utils/revenue periodBounds). */
export const afterInclusive = (end: string): string => new Date(new Date(end).getTime() + 1).toISOString();

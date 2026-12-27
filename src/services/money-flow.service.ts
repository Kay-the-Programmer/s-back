import { cents } from '../utils/money';
import db from '../db_client';
import { sqlEntryTime } from './profit.service';
import { MONEY_SUB_TYPES } from './payment-methods';

/**
 * Money in and out of the shop, from the ledger: cash, mobile money and bank
 * together. Goods sold on credit are not here until the customer pays.
 *
 * Each entry counts once, by what it did to all three accounts together, so
 * banking the day's cash is neither money in nor money out.
 *
 * [start, end): `end` is exclusive, as in services/profit.
 */
export const loadMoneyFlow = async (
    storeId: string, start: string, end: string, dayStartHour = 0,
): Promise<{ moneyIn: number; moneyOut: number }> => {
    const at = sqlEntryTime('je.date', dayStartHour);
    const { rows } = await db.query(
        `SELECT COALESCE(SUM(GREATEST(e.net, 0)), 0) AS money_in,
                COALESCE(SUM(GREATEST(-e.net, 0)), 0) AS money_out
           FROM (SELECT SUM(CASE WHEN l.type = 'debit' THEN l.amount ELSE -l.amount END) AS net
                   FROM journal_entries je
                   JOIN journal_entry_lines l ON l.journal_entry_id = je.id AND l.store_id = je.store_id
                   JOIN accounts a ON a.id = l.account_id AND a.store_id = je.store_id
                  WHERE je.store_id = $1 AND a.sub_type = ANY($4::text[])
                    AND ${at} >= $2::timestamptz AND ${at} < $3::timestamptz
                  GROUP BY je.id) e`,
        [storeId, start, end, [...MONEY_SUB_TYPES]],
    );
    return { moneyIn: cents(rows[0]?.money_in), moneyOut: cents(rows[0]?.money_out) };
};

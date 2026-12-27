/**
 * Morning notices to the shop: the follow-ups due that day, and the money due
 * from customers. `reference_id` keeps each to one a day however often this runs.
 */
import { round2 } from '../utils/money';
import db from '../db_client';
import { generateId } from '../utils/helpers';
import { NOT_CANCELLED } from '../utils/revenue';
import { localNow } from './automation.service';
import { getSettings, loadDebts, prettyDate, storeFacts } from './debt-reminder.service';

const MORNING_HOUR = 8;

export const runFollowUpNotices = async (now = new Date()): Promise<number> => {
    const { date, hour } = localNow(now);
    if (hour < MORNING_HOUR) return 0;
    const ref = `followups:${date}`;
    const { rows } = await db.query(
        `SELECT t.store_id, COUNT(*)::int AS n, (ARRAY_AGG(t.title ORDER BY t.due_on))[1] AS first
           FROM crm_tasks t JOIN stores s ON s.id = t.store_id AND s.status = 'active'
          WHERE t.status = 'open' AND t.due_on <= $1::date
            AND NOT EXISTS (SELECT 1 FROM notifications x WHERE x.store_id = t.store_id AND x.reference_id = $2)
          GROUP BY t.store_id`, [date, ref]);
    for (const r of rows) {
        await db.query(
            `INSERT INTO notifications (id, store_id, title, message, type, is_read, link, reference_id, created_at)
             VALUES ($1, $2, $3, $4, 'info', false, '/crm/followups', $5, NOW())`,
            [generateId('notif'), r.store_id, r.n === 1 ? 'A follow-up is due' : `${r.n} follow-ups are due`,
                r.n === 1 ? r.first : `${r.first}, and ${r.n - 1} more.`, ref]);
    }
    return rows.length;
};

/**
 * Who should be paying today, or should have paid already. Goes to every shop
 * that is owed, whether or not it messages its customers automatically.
 */
export const runCollectionNotices = async (now = new Date()): Promise<number> => {
    const { date, hour } = localNow(now);
    if (hour < MORNING_HOUR) return 0;
    const ref = `collect:${date}`;
    const { rows } = await db.query(
        `SELECT DISTINCT s.store_id
           FROM sales s
           JOIN stores st ON st.id = s.store_id AND st.status = 'active'
           LEFT JOIN debt_reminder_settings d ON d.store_id = s.store_id
          WHERE s.payment_status <> 'paid' AND s.customer_id IS NOT NULL AND s.total - s.amount_paid > 0.004 AND ${NOT_CANCELLED}
            AND COALESCE(s.due_date, DATE(s."timestamp") + COALESCE(d.terms_days, 30)) <= $1::date
            AND NOT EXISTS (SELECT 1 FROM notifications x WHERE x.store_id = s.store_id AND x.reference_id = $2)`, [date, ref]);
    let sent = 0;
    for (const { store_id: storeId } of rows) {
        try {
            const debts = (await loadDebts(storeId, (await getSettings(storeId)).termsDays)).filter(d => d.dueOn <= date);
            if (!debts.length) continue;
            const { money } = await storeFacts(storeId);
            const customers = new Set(debts.map(d => d.customerId)).size;
            const late = new Set(debts.filter(d => d.dueOn < date).map(d => d.customerId)).size;
            const total = round2(debts.reduce((a, d) => a + d.owed, 0));
            const first = debts[0];
            const title = customers === 1 ? `Collect ${money(total)} from ${first.name}` : `Collect ${money(total)} from ${customers} customers`;
            const message = customers === 1
                ? `${first.dueOn < date ? 'Was due' : 'Due'} ${first.dueOn === date ? 'today' : `on ${prettyDate(first.dueOn)}`}.`
                : `${late ? `${late} overdue. ` : ''}Start with ${first.name}, due ${first.dueOn === date ? 'today' : prettyDate(first.dueOn)}.`;
            await db.query(
                `INSERT INTO notifications (id, store_id, title, message, type, is_read, link, reference_id, created_at)
                 VALUES ($1, $2, $3, $4, 'info', false, '/pos/collect', $5, NOW())`,
                [generateId('notif'), storeId, title, message, ref]);
            sent++;
        } catch (e: any) {
            console.error(`[collections] store ${storeId} failed:`, e?.message);
        }
    }
    return sent;
};

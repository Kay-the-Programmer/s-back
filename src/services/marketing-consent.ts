/**
 * Who may be sent offers, and how a customer says no.
 *
 * `customers.marketing_opt_in` is the one record of consent: ticked by the
 * customer on the QR sign-up form, or by staff on the customer form. Offers go
 * only to people who have it. A one-to-one message (an order is ready, an
 * answer to a question) is not an offer and does not need it.
 */
import db from '../db_client';

/** The last nine digits of a phone column: two spellings of one number match. */
export const phoneTailSql = (column: string): string =>
    `RIGHT(regexp_replace(COALESCE(${column}, ''), '\\D', '', 'g'), 9)`;

/** Phone tails that wrote to this shop within WhatsApp's 24-hour reply window. Expects the store id at $1. */
export const OPEN_WINDOW_TAILS = `
    SELECT ${phoneTailSql('v.customer_phone')}
      FROM whatsapp_messages m
      JOIN whatsapp_conversations v ON v.id = m.conversation_id
     WHERE v.store_id = $1 AND m.direction = 'inbound' AND m.created_at > NOW() - INTERVAL '24 hours'`;

const STOP_MESSAGES = new Set([
    'stop', 'stop all', 'stopall', 'stop messages', 'stop sending', 'stop sending me messages', 'stop please',
    'please stop', 'unsubscribe', 'opt out', 'optout', 'stop promotions', 'remove me', 'no more messages',
]);

/**
 * Whether the WHOLE message asks us to stop. "Stop by at 5?" must not opt
 * anyone out, so this never looks for the word inside a sentence.
 */
export const isStopMessage = (text: unknown): boolean =>
    STOP_MESSAGES.has(String(text ?? '').toLowerCase().replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim());

/** Stop offers AND automatic debt reminders for every record this shop holds under the number. */
export const optOutByPhone = async (storeId: string, phone: string): Promise<number> => {
    const digits = String(phone ?? '').replace(/\D/g, '');
    if (digits.length < 7) return 0;
    const r = await db.query(
        `UPDATE customers c SET marketing_opt_in = FALSE, debt_reminders_paused = TRUE
          WHERE c.store_id = $1 AND (c.marketing_opt_in OR NOT c.debt_reminders_paused) AND ${phoneTailSql('c.phone')} = RIGHT($2, 9)`,
        [storeId, digits],
    );
    return r.rowCount || 0;
};

/** Whether WhatsApp will deliver free text to this number right now. */
export const replyWindowOpen = async (storeId: string, phone: string): Promise<boolean> => {
    const digits = String(phone ?? '').replace(/\D/g, '');
    if (digits.length < 7) return false;
    const r = await db.query(`SELECT 1 FROM (${OPEN_WINDOW_TAILS}) AS t(tail) WHERE t.tail = RIGHT($2, 9) LIMIT 1`, [storeId, digits]);
    return (r.rowCount || 0) > 0;
};

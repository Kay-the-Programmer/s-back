/**
 * The two database-touching halves of sending a text: who the store says it is,
 * and the record that it was sent.
 *
 * Both used to live privately inside `sms.controller`, which was fine while the
 * CRM was the only thing that texted a customer. It is not any more — a venue
 * can now text its members about an offer from the QR-ordering screens — and a
 * second copy of either would have drifted: a message sent from one screen
 * would have carried the store's name while the other went out anonymous, or
 * landed in the customer's outreach history from one screen and vanished from
 * the other.
 *
 * The *rules* about prefixes, sender ids and segment counting stay in
 * `sms-branding.ts`, which touches neither the database nor the network so its
 * maths can be tested on its own.
 */
import db from '../db_client';
import { generateId } from '../utils/helpers';
import { sanitizeDisplayName, sanitizeSenderId, SmsSenderIdStatus, SmsBranding } from './sms-branding';

/**
 * How this store identifies itself to a customer: the name prepended to the
 * body, and the sender id — but only once a superadmin has approved it, since
 * the networks reject an unregistered one and nothing stops a store typing
 * someone else's brand into the box.
 */
export const getStoreBranding = async (storeId?: string): Promise<SmsBranding & { displayName: string }> => {
    const none = { displayName: '', senderId: null as string | null, senderIdStatus: 'none' as SmsSenderIdStatus };
    if (!storeId) return none;
    try {
        const r = await db.query(
            'SELECT name, sms_display_name, sms_sender_id, sms_sender_id_status FROM store_settings WHERE store_id = $1',
            [storeId],
        );
        const row = r.rows[0];
        if (!row) return none;
        return {
            // A store that has never opened the SMS settings still gets its
            // trading name, so no message goes out anonymous.
            displayName: sanitizeDisplayName(row.sms_display_name || row.name || ''),
            senderId: sanitizeSenderId(row.sms_sender_id) || null,
            senderIdStatus: (row.sms_sender_id_status || 'none') as SmsSenderIdStatus,
        };
    } catch (e: any) {
        // Un-migrated deployment: fall back to no branding rather than refusing
        // to send a message the store is paying for.
        console.warn('[sms] branding lookup failed (non-fatal):', e.message);
        return none;
    }
};

/**
 * Persist an SMS attempt. Best-effort: a logging failure (e.g. the table not
 * yet migrated) must never fail an SMS that was actually sent.
 */
export const logSms = async (row: {
    storeId?: string; customerId?: string | null; recipient: string; message: string;
    status: string; providerMessageId?: string | null; cost?: string | null; error?: string | null; sentBy?: string | null;
    sender?: string | null; prefix?: string | null;
}): Promise<string | null> => {
    try {
        const id = generateId('sms');
        await db.query(
            `INSERT INTO sms_messages (id, store_id, customer_id, recipient, message, status, provider, provider_message_id, cost, error, sent_by, sender, prefix)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
            [id, row.storeId || null, row.customerId || null, row.recipient, row.message, row.status,
                'africastalking', row.providerMessageId || null, row.cost || null, row.error || null, row.sentBy || null,
                row.sender || null, row.prefix || null],
        );
        return id;
    } catch (e: any) {
        console.warn('[sms] Failed to persist SMS log (non-fatal):', e.message);
        return null;
    }
};

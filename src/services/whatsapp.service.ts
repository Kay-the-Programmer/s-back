
import axios from 'axios';
import db from '../db_client';
import CryptoJS from 'crypto-js';

const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'default-secret-key-change-in-prod';

export interface WhatsAppConfig {
    store_id: string;
    phone_number_id: string;
    access_token: string;
    /**
     * The Meta APP SECRET of the app this store connected, used to verify the
     * `X-Hub-Signature-256` on its inbound webhooks. Per store, because every
     * store creates its own Meta app and Meta signs with that app's secret.
     */
    app_secret?: string | null;
    business_account_id?: string;
    webhook_verify_token: string;
    is_enabled: boolean;
    auto_reply_enabled: boolean;
    business_hours?: any;
    away_message?: string;
    display_phone_number?: string;
    greeting_message?: string;
}

/**
 * Columns a caller may write, and how the value is stored.
 *
 * This list is also the SQL whitelist. `updateStoreConfig` used to build its
 * UPDATE from `Object.entries(req.body)`, interpolating the caller's own keys
 * as column names - so a store admin could write arbitrary SQL into the
 * statement. Column names now only ever come from here.
 */
const WRITABLE_COLUMNS = {
    phone_number_id: 'plain',
    access_token: 'secret',
    app_secret: 'secret',
    business_account_id: 'plain',
    webhook_verify_token: 'plain',
    is_enabled: 'plain',
    auto_reply_enabled: 'plain',
    business_hours: 'json',
    away_message: 'plain',
    greeting_message: 'plain',
    display_phone_number: 'plain',
} as const;

type WritableColumn = keyof typeof WRITABLE_COLUMNS;

/**
 * Invisible characters that survive a copy-and-paste.
 *
 * Meta's dashboard wraps ids in Unicode directional isolates, so selecting a
 * Phone Number ID with the mouse can carry a trailing U+2069 that renders as
 * nothing at all. The value then looks perfect in the input box, in the
 * database and in a log line, and matches nothing: outbound gets "Object with
 * ID '…' does not exist" from Meta, and inbound finds no store for the id Meta
 * sends. `String.prototype.trim` is no help - these are format characters, not
 * whitespace.
 *
 * None of them belongs in an id, a token or a secret, so they are dropped
 * rather than rejected: the person pasting cannot see what they pasted.
 */
const INVISIBLE_CHARS = /[\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/g;

/** A pasted identifier or secret, with what the clipboard added taken off. */
export const stripInvisible = (value: string): string => String(value ?? '').replace(INVISIBLE_CHARS, '').trim();

/**
 * The country code assumed for a number typed the local way (`09…`).
 *
 * Falls back to the SMS default so one shop setting covers both channels.
 */
const defaultCountryCode = (): string =>
    (process.env.WHATSAPP_DEFAULT_COUNTRY_CODE || process.env.AT_DEFAULT_COUNTRY_CODE || '260').replace(/\D/g, '');

/**
 * A recipient in the form Meta's Cloud API actually delivers to: country code
 * first, digits only, no `+` and no leading zero.
 *
 * This is the difference between a message arriving and a message vanishing.
 * The API does NOT reject a national number like `0979124278`: it answers 200
 * with a `wamid`, we file the message as sent, and the only sign of trouble is
 * a `failed` status webhook minutes later. Every number is put in this shape
 * before it is sent to, so a phone saved off a till receipt works the same as
 * one typed in full.
 */
export const normalizeWhatsAppNumber = (phone: string): string => {
    const raw = stripInvisible(String(phone ?? ''));
    if (!raw) return '';
    const hadPlus = raw.startsWith('+');
    const digits = raw.replace(/\D/g, '');
    if (!digits) return '';
    const cc = defaultCountryCode();
    if (hadPlus) return digits;
    if (digits.startsWith('00')) return digits.slice(2);
    if (digits.startsWith(cc)) return digits;
    if (digits.startsWith('0')) return `${cc}${digits.slice(1)}`;
    // A bare national number (9XXXXXXXX) - prefix the country code.
    return `${cc}${digits}`;
};

/** The last 9 digits, which is what two spellings of one number share. */
export const phoneKey = (phone: string): string =>
    String(phone ?? '').replace(/\D/g, '').slice(-9);

/** Columns that hold an id, a token or a secret - never prose. */
const SANITIZED_COLUMNS: WritableColumn[] = [
    'phone_number_id', 'business_account_id', 'webhook_verify_token',
    'display_phone_number', 'access_token', 'app_secret',
];

/** Columns the table declares NOT NULL, so a first save must carry them. */
const REQUIRED_ON_INSERT: WritableColumn[] = ['phone_number_id', 'access_token', 'webhook_verify_token'];

export class WhatsAppService {

    // --- Configuration Section ---

    private encryptToken(token: string): string {
        return CryptoJS.AES.encrypt(token, ENCRYPTION_KEY).toString();
    }

    private decryptToken(encryptedToken: string): string {
        try {
            const bytes = CryptoJS.AES.decrypt(encryptedToken, ENCRYPTION_KEY);
            return bytes.toString(CryptoJS.enc.Utf8);
        } catch (error) {
            console.error('Error decrypting token:', error);
            return '';
        }
    }

    async getStoreConfig(storeId: string): Promise<WhatsAppConfig | null> {
        const result = await db.query(
            'SELECT * FROM whatsapp_config WHERE store_id = $1',
            [storeId]
        );
        if (result.rows.length === 0) return null;

        const config = result.rows[0];
        // Decrypt secrets for internal use. Neither ever leaves the server:
        // the controller strips both before answering the browser.
        config.access_token = stripInvisible(this.decryptToken(config.access_token));
        config.app_secret = config.app_secret ? stripInvisible(this.decryptToken(config.app_secret)) : null;
        return config;
    }

    /**
     * Every store that claims this `phone_number_id`, with its signing secret.
     *
     * The webhook has nothing else to identify the sender by, and it has to
     * pick a secret BEFORE it can verify anything - so this reads an
     * unverified value out of the payload. That is safe: a forged
     * phone_number_id only selects a secret the forger cannot sign with.
     *
     * Returns a list rather than one row because nothing stops two stores
     * pasting the same id (one of them in error); trying each candidate is
     * cheaper and safer than guessing which is right.
     */
    async getSigningCandidates(phoneNumberId: string): Promise<{ storeId: string; appSecret: string | null }[]> {
        if (!phoneNumberId) return [];
        const result = await db.query(
            'SELECT store_id, app_secret FROM whatsapp_config WHERE phone_number_id = $1',
            [stripInvisible(phoneNumberId)],
        );
        return result.rows.map((r: any) => ({
            storeId: r.store_id,
            appSecret: r.app_secret ? stripInvisible(this.decryptToken(r.app_secret)) : null,
        }));
    }

    /**
     * Note that a delivery for this number was accepted or refused. At most
     * one write a minute per outcome, so a flood of forged requests costs
     * nothing, and never allowed to fail the webhook itself.
     */
    async noteInbound(phoneNumberId: string, accepted: boolean): Promise<void> {
        if (!phoneNumberId) return;
        const col = accepted ? 'inbound_ok_at' : 'inbound_refused_at';
        await db.query(
            `UPDATE whatsapp_config SET ${col} = NOW()
              WHERE phone_number_id = $1 AND (${col} IS NULL OR ${col} < NOW() - INTERVAL '1 minute')`,
            [stripInvisible(phoneNumberId)],
        ).catch((e: any) => console.warn('[whatsapp] could not note inbound health (non-fatal):', e.message));
    }

    /**
     * Why customers' replies are not reaching this shop, or null when they
     * are (or nothing says otherwise). A reply accepted since the last refusal
     * settles it, whatever is or is not saved: the platform's own app secret
     * may be the one Meta signs with.
     */
    inboundProblem(config: WhatsAppConfig | null): 'no_secret' | 'wrong_secret' | null {
        if (!config?.access_token || !config.phone_number_id) return null;
        const at = (v: any) => (v ? new Date(v).getTime() : 0);
        const ok = at((config as any).inbound_ok_at);
        const refused = at((config as any).inbound_refused_at);
        if (ok && ok >= refused) return null;
        if (!config.app_secret) return 'no_secret';
        return refused ? 'wrong_secret' : null;
    }

    /**
     * Create or update a store's connection.
     *
     * Partial by design: the UI sends only what changed, and an absent secret
     * means "keep the one you have" rather than "clear it" - a blank token box
     * must never wipe a working connection.
     */
    async updateStoreConfig(storeId: string, config: Partial<WhatsAppConfig>): Promise<void> {
        const entries = (Object.keys(config) as WritableColumn[])
            .filter(k => k in WRITABLE_COLUMNS && (config as any)[k] !== undefined)
            .map(k => {
                const kind = WRITABLE_COLUMNS[k];
                let raw = (config as any)[k];
                if (SANITIZED_COLUMNS.includes(k) && typeof raw === 'string') raw = stripInvisible(raw);
                if (kind === 'secret') return [k, this.encryptToken(String(raw))] as const;
                if (kind === 'json') return [k, JSON.stringify(raw)] as const;
                return [k, raw] as const;
            });

        if (entries.length === 0) return;

        const exists = await db.query('SELECT 1 FROM whatsapp_config WHERE store_id = $1', [storeId]);

        if (exists.rows.length > 0) {
            const sets = entries.map(([col], i) => `${col} = $${i + 1}`);
            // A new secret has refused nothing yet.
            if ('app_secret' in config) sets.push('inbound_refused_at = NULL');
            const values: any[] = entries.map(([, v]) => v);
            values.push(storeId);
            await db.query(
                `UPDATE whatsapp_config SET ${sets.join(', ')}, updated_at = NOW() WHERE store_id = $${values.length}`,
                values,
            );
            return;
        }

        const given = entries.map(([col]) => col);
        const missing = REQUIRED_ON_INSERT.filter(col => !given.includes(col));
        if (missing.length > 0) {
            // A clear message beats a raw not-null violation: this is what the
            // admin sees if they try to save half a connection.
            throw new Error(`Cannot create a WhatsApp connection without: ${missing.join(', ')}`);
        }

        const cols = ['store_id', ...given];
        const values: any[] = [storeId, ...entries.map(([, v]) => v)];
        const placeholders = values.map((_, i) => `$${i + 1}`);
        await db.query(
            `INSERT INTO whatsapp_config (${cols.join(', ')}, updated_at)
             VALUES (${placeholders.join(', ')}, NOW())`,
            values,
        );
    }

    // --- Messaging Section ---

    async sendMessage(storeId: string, to: string, messageData: any): Promise<any> {
        const config = await this.getStoreConfig(storeId);
        if (!config || !config.is_enabled || !config.access_token || !config.phone_number_id) {
            throw new Error('WhatsApp not configured or enabled for this store');
        }

        // Graph API version is overridable so we can bump it without a code change
        // when Meta deprecates an older one.
        const version = process.env.WHATSAPP_GRAPH_API_VERSION || 'v21.0';
        const url = `https://graph.facebook.com/${version}/${config.phone_number_id}/messages`;

        // Meta takes a national number without complaint and then never
        // delivers it, so normalising here means no caller can get this wrong.
        const recipient = normalizeWhatsAppNumber(to);
        if (!recipient) throw new Error('No valid recipient phone number for WhatsApp.');

        try {
            const response = await axios.post(url, {
                messaging_product: 'whatsapp',
                to: recipient,
                ...messageData
            }, {
                headers: {
                    'Authorization': `Bearer ${config.access_token}`,
                    'Content-Type': 'application/json'
                }
            });

            return response.data;
        } catch (error: any) {
            const apiErr = error.response?.data?.error;
            console.error('Meta API Error:', error.response?.data || error.message);

            if (apiErr) {
                const code = apiErr.code;
                // The code travels with the error so the thread can keep it.
                const refused = (text: string) => Object.assign(new Error(text), { metaCode: Number(code) || null });
                const detail = `${apiErr.message || 'Unknown error'}${code != null ? ` (code ${code}${apiErr.error_subcode ? `/${apiErr.error_subcode}` : ''})` : ''}`;
                // Token/permission failures: give an actionable hint instead of a bare relay.
                // Decided on the code alone: Meta labels nearly every refusal
                // `OAuthException`, a mistyped template name included.
                if (code === 190 || code === 10 || code === 0 || (code >= 200 && code < 300)) {
                    throw refused(
                        `WhatsApp authentication failed: ${detail}. The access token is invalid, expired, or lacks the ` +
                        `whatsapp_business_messaging permission. Reconnect with a permanent System User token in WhatsApp → Connect.`,
                    );
                }
                // Test/development mode: only verified test recipients can be messaged.
                if (code === 131030) {
                    throw refused(
                        `Recipient not allowed: ${detail}. Your WhatsApp app is in test mode, which only sends to numbers ` +
                        `added as test recipients in Meta. Add this number to the allowed list, or take the app Live with a ` +
                        `registered business number to message any customer.`,
                    );
                }
                throw refused(explainWhatsAppError(code, `Failed to send WhatsApp message: ${detail}`));
            }
            throw new Error('Failed to send WhatsApp message: ' + (error.message || 'network error'));
        }
    }

    async sendTextMessage(storeId: string, to: string, text: string): Promise<any> {
        return this.sendMessage(storeId, to, {
            type: 'text',
            text: { body: text }
        });
    }

    /**
     * Send an approved template message — the only way to message a customer
     * outside the 24h service window (i.e. proactive marketing). `bodyParams`
     * fill the template's {{1}}, {{2}}… body variables in order.
     */
    async sendTemplateMessage(storeId: string, to: string, templateName: string, langCode = 'en_US', bodyParams: string[] = []): Promise<any> {
        const components = bodyParams.length
            ? [{ type: 'body', parameters: bodyParams.map(t => ({ type: 'text', text: t })) }]
            : [];
        return this.sendMessage(storeId, to, {
            type: 'template',
            template: {
                name: templateName,
                language: { code: langCode },
                ...(components.length ? { components } : {}),
            },
        });
    }

    // --- Conversation & Message Storage ---

    async getOrCreateConversation(storeId: string, customerPhone: string, customerName?: string): Promise<string> {
        const phone = normalizeWhatsAppNumber(customerPhone) || customerPhone;
        const key = phoneKey(phone);

        // Match on the last nine digits so `0979124278`, `+260979124278` and
        // `260979124278` are one thread rather than three.
        const existing = await db.query(
            `SELECT id, customer_phone FROM whatsapp_conversations
             WHERE store_id = $1 AND regexp_replace(customer_phone, '\\D', '', 'g') LIKE $2
             ORDER BY last_message_at DESC NULLS LAST LIMIT 1`,
            [storeId, `%${key}`],
        );

        if (existing.rows.length > 0) {
            const row = existing.rows[0];
            // Heal a thread opened with a local-format number, so its next
            // reply goes out in the shape Meta delivers.
            if (row.customer_phone !== phone) {
                await db.query('UPDATE whatsapp_conversations SET customer_phone = $1 WHERE id = $2', [phone, row.id]);
            }
            return row.id;
        }

        // Create new
        const id = `conv_${Math.random().toString(36).substr(2, 9)}`;

        // Try to link to existing customer
        // Note: Basic exact match on phone. Ideally normalize phone formats.
        const customerSearch = await db.query(
            `SELECT id, name FROM customers WHERE store_id = $1
               AND regexp_replace(COALESCE(phone, ''), '\\D', '', 'g') LIKE $2
             LIMIT 1`,
            [storeId, `%${key}`],
        );

        let customerId = null;
        let finalName = customerName;

        if (customerSearch.rows.length > 0) {
            customerId = customerSearch.rows[0].id;
            if (!finalName) finalName = customerSearch.rows[0].name;
        }

        await db.query(
            `INSERT INTO whatsapp_conversations (
                id, store_id, customer_phone, customer_name, customer_id, status, created_at, last_message_at
            ) VALUES ($1, $2, $3, $4, $5, 'active', NOW(), NOW())`,
            [id, storeId, phone, finalName, customerId]
        );

        return id;
    }

    async logMessage(
        conversationId: string,
        storeId: string,
        direction: 'inbound' | 'outbound',
        messageType: string,
        content: string,
        whatsappMessageId?: string,
        status: string = 'sent',
        isAiGenerated: boolean = false,
        error?: { code?: number | null; message?: string | null },
    ): Promise<string> {
        const id = `msg_${Math.random().toString(36).substr(2, 9)}`;

        await db.query(
            `INSERT INTO whatsapp_messages (
                id, conversation_id, store_id, direction, message_type, content, whatsapp_message_id, status, is_ai_generated, error_code, error_message, created_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())`,
            [id, conversationId, storeId, direction, messageType, content, whatsappMessageId, status, isAiGenerated,
             error?.code ?? null, error?.message ?? null]
        );

        // Update conversation timestamp
        await db.query(
            'UPDATE whatsapp_conversations SET last_message_at = NOW() WHERE id = $1',
            [conversationId]
        );

        return id;
    }

    /**
     * Update an outbound message's delivery state from a webhook `statuses[]`
     * event (sent → delivered → read, or failed). Keyed on the WhatsApp message
     * id (`wamid.*`) returned when we sent it. Best-effort — never throws.
     */
    async updateMessageStatus(
        whatsappMessageId: string,
        status: string,
        error?: { code?: number | null; message?: string | null },
    ): Promise<void> {
        if (!whatsappMessageId || !status) return;
        try {
            await db.query(
                `UPDATE whatsapp_messages
                 SET status = $1,
                     error_code = COALESCE($3, error_code),
                     error_message = COALESCE($4, error_message)
                 WHERE whatsapp_message_id = $2`,
                [status, whatsappMessageId, error?.code ?? null, error?.message ?? null],
            );
        } catch (error: any) {
            console.warn('[whatsapp] failed to update message status (non-fatal):', error.message);
        }
    }
}

/**
 * What a Meta error code means to the shopkeeper, in their words.
 *
 * Meta's own text ("Message undeliverable") says nothing a shop can act on,
 * and these four codes cover nearly every failure a connected store sees.
 */
export const explainWhatsAppError = (code?: number | null, fallback?: string | null): string => {
    switch (Number(code)) {
        case 131026:
            return 'That number is not on WhatsApp, or it was typed without its country code.';
        case 131047:
            return 'More than 24 hours have passed since this customer last wrote. Wait for their reply, or send an approved template.';
        case 131051:
            return 'That kind of message is not supported on this number.';
        case 131053:
            return 'WhatsApp could not fetch the attached media.';
        case 130472:
            return 'This customer is in a WhatsApp experiment group and cannot receive business messages right now.';
        case 131030:
            return 'Your Meta app is still in test mode, so it only messages numbers on its test-recipient list.';
        case 131042:
            return 'WhatsApp could not charge your Meta account. Add or fix the payment method in WhatsApp Manager.';
        case 131049:
            return 'WhatsApp held this back because the customer has had enough offers for now. Try again in a day or more.';
        case 132000:
            return 'The number of values does not match this template.';
        case 132001:
            return 'Your WhatsApp account has no approved template with that name and language. Pick one from the list in WhatsApp → Templates.';
        case 132015:
        case 132016:
            return 'WhatsApp has paused this template because of customer feedback. Use another one.';
        case 190:
            return 'The access token has expired. Reconnect with a permanent token in WhatsApp → Connect.';
        default:
            return fallback || 'WhatsApp could not deliver this message.';
    }
};

export default new WhatsAppService();

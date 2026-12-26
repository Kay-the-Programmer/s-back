
import express from 'express';
import crypto from 'crypto';
import whatsAppService, { explainWhatsAppError, normalizeWhatsAppNumber, phoneKey } from '../services/whatsapp.service';
import { markCampaignSendFailed } from '../services/whatsapp-campaign.service';
import { markReminderFailed } from '../services/debt-reminder.service';
import { listTemplates, submitTemplate, rememberAccountId } from '../services/whatsapp-templates.service';
import whatsAppAIService from '../services/whatsapp-ai.service';
import db from '../db_client';
import { MODULES, isModuleEnabled } from '../services/entitlements.service';
import { auditService } from '../services/audit.service';
import { isStopMessage, optOutByPhone, replyWindowOpen } from '../services/marketing-consent';

/**
 * Platform-level Meta app secret, used for the superadmin support desk (store
 * `system`) and as a fallback for a store that has not saved its own.
 *
 * It is NOT enough on its own: every store connects its own Meta app, and Meta
 * signs each store's webhooks with that app's secret. Verifying everyone
 * against one secret is what made inbound messages vanish for every shop but
 * the one that owned it - see `isValidSignature`.
 */
const PLATFORM_APP_SECRET = process.env.WHATSAPP_APP_SECRET || process.env.APP_SECRET || '';

/**
 * The `phone_number_id` a payload claims to be for.
 *
 * Unverified by definition - it is read in order to CHOOSE a secret, before
 * anything has been checked. That is safe: a forged id only selects a secret
 * the forger still cannot produce a signature with.
 */
const claimedPhoneNumberId = (body: any): string => {
    for (const entry of body?.entry || []) {
        for (const change of entry?.changes || []) {
            const id = change?.value?.metadata?.phone_number_id;
            if (id) return String(id);
        }
    }
    return '';
};

/** Constant-time check of one candidate secret against the raw body. */
const signedWith = (secret: string, raw: Buffer, header: string): boolean => {
    const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
    if (header.length !== expected.length) return false;
    try {
        return crypto.timingSafeEqual(Buffer.from(header), Buffer.from(expected));
    } catch {
        return false;
    }
};

/**
 * Verify `X-Hub-Signature-256` against the secret belonging to the STORE the
 * payload is for, falling back to the platform secret.
 *
 * Returns true when no secret is available anywhere, so early testing is not
 * blocked - the same dev convenience as before, now decided per store.
 *
 * A mismatch is logged with the reason, because the failure is otherwise
 * invisible: Meta reports the message delivered, the customer sees two ticks,
 * and the shop's inbox simply stays empty.
 */
const isValidSignature = async (req: express.Request): Promise<boolean> => {
    const phoneNumberId = claimedPhoneNumberId(req.body);
    const candidates = await whatsAppService.getSigningCandidates(phoneNumberId).catch((e: any) => {
        console.warn('[whatsapp] could not read store signing secrets (non-fatal):', e.message);
        return [] as { storeId: string; appSecret: string | null }[];
    });

    const secrets = candidates.map(c => c.appSecret).filter((x): x is string => !!x);
    if (PLATFORM_APP_SECRET) secrets.push(PLATFORM_APP_SECRET);

    if (secrets.length === 0) {
        console.warn(
            `[whatsapp] no app secret available for phone_number_id ${phoneNumberId || '(none in payload)'} `
            + '- accepting the webhook unverified. Save the App Secret in WhatsApp -> Connect.',
        );
        return true;
    }

    const header = req.header('x-hub-signature-256') || '';
    const raw = (req as any).rawBody as Buffer | undefined;
    if (!header || !raw) return false;

    if (secrets.some(secret => signedWith(secret, raw, header))) return true;

    const storeMissingSecret = candidates.find(c => !c.appSecret);
    if (storeMissingSecret) {
        console.warn(
            `[whatsapp] signature mismatch for phone_number_id ${phoneNumberId}: store ${storeMissingSecret.storeId} `
            + 'has no App Secret saved, so only the platform secret could be tried. Add the Meta app secret in '
            + 'Customers -> WhatsApp -> Connect.',
        );
    } else if (candidates.length === 0) {
        console.warn(`[whatsapp] signature mismatch: no store is connected with phone_number_id ${phoneNumberId || '(none in payload)'}.`);
    } else {
        console.warn(`[whatsapp] signature mismatch for phone_number_id ${phoneNumberId}: the saved App Secret does not match the app Meta signed with.`);
    }
    return false;
};

/**
 * WhatsApp messaging ships INCLUDED, not sold — this is a launch decision, not
 * the dev override it started life as. Connecting the inbox means the shop
 * creating a Meta app, obtaining a phone_number_id and a permanent access
 * token, and registering our callback URL in the Meta dashboard; there is no
 * shared platform number for stores. A one-till shop cannot do that unaided,
 * so billing 110 a month for it would be selling support calls. The catalogue
 * row is off sale to match (see catalog.service `whatsapp_included_v1`).
 *
 * Set `WHATSAPP_FREE=false` here and `VITE_WHATSAPP_FREE=false` on the frontend
 * to charge for it once onboarding is self-serve; the gates below are already
 * written for that day and are covered by tests/entitlement-gates.
 */
const WHATSAPP_FREE = process.env.WHATSAPP_FREE !== 'false';

/** Whether a store may use WhatsApp — free unless the add-on is switched on. */
const isWhatsappEntitled = async (storeId?: string | null): Promise<boolean> =>
    WHATSAPP_FREE || isModuleEnabled(storeId, MODULES.WHATSAPP_MESSAGING);

// Webhook Verification (GET)
export const verifyWebhook = async (req: express.Request, res: express.Response) => {
    try {
        const mode = req.query['hub.mode'];
        const token = req.query['hub.verify_token'];
        const challenge = req.query['hub.challenge'];

        // In a real multi-tenant scenario, we might need a central verification token 
        // OR search which store matches this token. 
        // For simplicity, we assume a system-wide env var for verification 
        // OR we query DB to find if ANY store has this verify token.
        // Let's use a system-wide fallback or check against database.

        let isValid = false;

        // Check system level env first (easiest for single setup)
        if (process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN && token === process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN) {
            isValid = true;
        } else {
            // Check database for specific store configuration matching this token
            const result = await db.query('SELECT store_id FROM whatsapp_config WHERE webhook_verify_token = $1', [token]);
            if (result.rows.length > 0) isValid = true;
        }

        if (mode === 'subscribe' && isValid) {
            console.log('Webhook verified successfully');
            res.status(200).send(challenge);
        } else {
            res.sendStatus(403);
        }
    } catch (error) {
        console.error('Webhook verification error:', error);
        res.sendStatus(500);
    }
};

// Webhook Event Handler (POST)
export const handleWebhook = async (req: express.Request, res: express.Response) => {
    try {
        // Reject forged payloads before trusting any of their contents.
        const accepted = await isValidSignature(req);
        void whatsAppService.noteInbound(claimedPhoneNumberId(req.body), accepted);
        if (!accepted) {
            console.warn('[whatsapp] webhook signature mismatch — rejecting.');
            return res.sendStatus(401);
        }

        const body = req.body;

        // Meta Cloud API payloads
        if (body.object === 'whatsapp_business_account') {

            // Iterate over entries (usually 1)
            for (const entry of body.entry) {
                void rememberAccountId(claimedPhoneNumberId({ entry: [entry] }), entry.id);
                // Determine store ID from phone number ID or business account ID
                // The payload contains `changes[0].value.metadata.phone_number_id`

                for (const change of entry.changes) {
                    const value = change.value;
                    const phoneNumberId = value.metadata?.phone_number_id;

                    if (value.messages) {
                        // Find store config by phone_number_id
                        const storeResult = await db.query(
                            'SELECT store_id, is_enabled, auto_reply_enabled FROM whatsapp_config WHERE phone_number_id = $1',
                            [phoneNumberId]
                        );

                        if (storeResult.rows.length === 0) {
                            console.warn(`Received message for unknown phone_number_id: ${phoneNumberId}`);
                            continue;
                        }

                        const storeConfig = storeResult.rows[0];
                        const storeId = storeConfig.store_id;

                        if (!storeConfig.is_enabled) continue;

                        for (const message of value.messages) {
                            const from = message.from; // Customer phone
                            const messageBody = message.text?.body || ''; // For text messages
                            const messageType = message.type;

                            // 1. Get/Create Conversation
                            const customerName = value.contacts?.[0]?.profile?.name;
                            const conversationId = await whatsAppService.getOrCreateConversation(storeId, from, customerName);

                            // 2. Log Incoming Message
                            await whatsAppService.logMessage(
                                conversationId,
                                storeId,
                                'inbound',
                                messageType,
                                messageBody,
                                message.id,
                                'delivered'
                            );

                            // --- Push Notification for Staff ---
                            try {
                                const { pushService } = await import('../services/push.service');
                                let userRes;
                                if (storeId === 'system') {
                                    userRes = await db.query("SELECT id FROM users WHERE role = 'superadmin'");
                                } else {
                                    userRes = await db.query('SELECT id FROM users WHERE current_store_id = $1', [storeId]);
                                }
                                const userIds = userRes.rows.map(u => u.id);
                                if (userIds.length > 0) {
                                    await pushService.sendToUsers(userIds, {
                                        title: `New WhatsApp: ${customerName || from}`,
                                        body: messageBody || `Received ${messageType} message`,
                                        url: `/whatsapp/${conversationId}`
                                    });
                                }
                            } catch (pushErr) {
                                console.error('Push failed for inbound WhatsApp:', pushErr);
                            }

                            // "STOP" ends offers for this number, typed or tapped
                            // on a template's button, and is never argued with.
                            const stopped = isStopMessage(messageBody || message.button?.text);
                            if (stopped) await optOutByPhone(storeId, from);

                            // 3. Trigger AI Auto-Reply (if enabled)
                            if (!stopped && storeConfig.auto_reply_enabled && messageType === 'text') {
                                // Async processing - don't block 200 OK to WhatsApp
                                whatsAppAIService.handleIncomingMessage(storeId, from, messageBody, conversationId)
                                    .catch(err => console.error('Background AI processing failed:', err));
                            }
                        }
                    } else if (value.statuses) {
                        // Handle message status updates (sent, delivered, read, failed)
                        for (const status of value.statuses) {
                            // A failure arrives here and nowhere else: the send
                            // itself returned 200. Keep the reason with the
                            // message so the inbox can say why it never landed.
                            const err = status.errors?.[0];
                            await whatsAppService.updateMessageStatus(
                                status.id,
                                status.status,
                                err
                                    ? {
                                        code: Number(err.code) || null,
                                        message: explainWhatsAppError(err.code, err.title || err.message || err.error_data?.details),
                                    }
                                    : undefined,
                            );
                            if (status.status === 'failed') {
                                const why = explainWhatsAppError(err?.code, err?.title || err?.message);
                                await markCampaignSendFailed(status.id, why);
                                await markReminderFailed(status.id, why);
                            }
                        }
                    }
                }
            }

            res.sendStatus(200);
        } else {
            res.sendStatus(404);
        }
    } catch (error) {
        console.error('Webhook handler error:', error);
        res.sendStatus(500);
    }
};

// --- Config Endpoints ---

export const getConfiguration = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = req.user?.currentStoreId;
        if (!storeId) return res.status(400).json({ message: 'Store ID required' });

        const config = await whatsAppService.getStoreConfig(storeId);
        if (!config) return res.json({});

        // The Meta access token is a secret and must never be echoed back to the
        // browser (write-only). Tell the UI only whether one is set.
        const { access_token, app_secret, ...rest } = config;
        res.json({
            ...rest,
            access_token: '',
            access_token_set: !!(access_token && access_token !== 'system'),
            app_secret: '',
            app_secret_set: !!app_secret,
        });
    } catch (error) {
        res.status(500).json({ message: 'Failed to fetch config' });
    }
};

export const updateConfiguration = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = req.user?.currentStoreId;
        if (!storeId) return res.status(400).json({ message: 'Store ID required' });

        // Write-only secret: a blank token means "keep the existing one" — never
        // overwrite a stored token with an empty value.
        const payload = { ...req.body };
        for (const secret of ['access_token', 'app_secret']) {
            if (!payload[secret] || !String(payload[secret]).trim()) delete payload[secret];
            else payload[secret] = String(payload[secret]).trim();
        }

        await whatsAppService.updateStoreConfig(storeId, payload);
        res.json({ message: 'Configuration updated successfully' });
    } catch (error) {
        res.status(500).json({ message: 'Failed to update config' });
    }
};

/**
 * Lightweight, no-secrets connection status for the CRM. Mirrors GET /sms/config:
 * tells the client whether WhatsApp is connected, switched on, and entitled —
 * so it can show the right inbox/upsell state without ever seeing credentials.
 */
export const getStatus = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = req.user?.currentStoreId;
        const entitled = await isWhatsappEntitled(storeId);

        let configured = false;
        let enabled = false;
        let appSecretSet = false;
        let displayPhoneNumber: string | null = null;
        let inboundProblem: string | null = null;

        if (storeId) {
            const config = await whatsAppService.getStoreConfig(storeId);
            if (config) {
                configured = !!(config.access_token && config.phone_number_id);
                // Outbound works without it; inbound cannot be verified without it.
                appSecretSet = !!config.app_secret;
                inboundProblem = whatsAppService.inboundProblem(config);
                enabled = !!config.is_enabled;
                displayPhoneNumber = config.display_phone_number || null;
            }
        }

        res.json({ configured, enabled, entitled, appSecretSet, inboundProblem, displayPhoneNumber });
    } catch (error) {
        res.status(500).json({ message: 'Failed to fetch WhatsApp status' });
    }
};

/**
 * GET /api/whatsapp/test — ask Meta whether these credentials actually work.
 *
 * "I filled everything in" and "it can send" are different claims: a token can
 * be expired, a phone number id can belong to another app, and the shop has no
 * way to tell the two apart from a failed message. This asks the Graph API for
 * the number behind the saved credentials and reports exactly what it says.
 */
export const testConnection = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = req.user?.currentStoreId;
        if (!storeId) return res.status(400).json({ ok: false, message: 'Store ID required' });

        const config = await whatsAppService.getStoreConfig(storeId);
        if (!config?.access_token || !config?.phone_number_id) {
            return res.json({ ok: false, message: 'WhatsApp is not connected yet — add your Phone number ID and access token.' });
        }

        const version = process.env.WHATSAPP_GRAPH_API_VERSION || 'v21.0';
        const url = `https://graph.facebook.com/${version}/${config.phone_number_id}`;
        const axios = (await import('axios')).default;
        try {
            const { data } = await axios.get(url, {
                params: { fields: 'display_phone_number,verified_name,quality_rating,code_verification_status' },
                headers: { Authorization: `Bearer ${config.access_token}` },
                timeout: 15000,
            });
            // Keep the number Meta reports, so the UI stops showing a stale one.
            if (data?.display_phone_number && data.display_phone_number !== config.display_phone_number) {
                await whatsAppService.updateStoreConfig(storeId, { display_phone_number: data.display_phone_number });
            }
            return res.json({
                ok: true,
                message: `Connected as ${data?.verified_name || 'your business'} on ${data?.display_phone_number || 'this number'}.`,
                number: data?.display_phone_number || null,
                name: data?.verified_name || null,
                quality: data?.quality_rating || null,
                appSecretSet: !!config.app_secret,
                enabled: !!config.is_enabled,
            });
        } catch (err: any) {
            const apiErr = err.response?.data?.error;
            return res.json({
                ok: false,
                message: apiErr
                    ? explainWhatsAppError(apiErr.code, apiErr.message)
                    : (err.message || 'Could not reach Meta.'),
                code: apiErr?.code ?? null,
            });
        }
    } catch (error: any) {
        res.status(500).json({ ok: false, message: 'Could not test the WhatsApp connection.' });
    }
};

// --- Approved templates ---

/** GET /api/whatsapp/templates — what Meta has approved (or not) for this shop. */
export const getTemplates = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = req.user?.currentStoreId;
        if (!storeId) return res.status(400).json({ message: 'Store ID required' });
        res.json(await listTemplates(storeId));
    } catch (error: any) {
        res.status(error.status || 500).json({ message: error.status ? error.message : 'Could not load your templates.', code: error.code });
    }
};

/** POST /api/whatsapp/templates — send a new template to Meta for approval. */
export const postTemplate = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = req.user?.currentStoreId;
        if (!storeId) return res.status(400).json({ message: 'Store ID required' });
        const created = await submitTemplate(storeId, req.body);
        if (req.user) auditService.log(req.user, 'WhatsApp Template Submitted', created.name).catch(() => { /* best-effort */ });
        res.status(201).json(created);
    } catch (error: any) {
        res.status(error.status || 500).json({ message: error.status ? error.message : 'Could not submit the template.', code: error.code });
    }
};

// --- Conversation Endpoints ---

export const getConversations = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = req.user?.currentStoreId;
        const isSystemRequest = req.query.system === 'true' && req.user?.role === 'superadmin';

        if (!storeId && !isSystemRequest) return res.status(400).json({ message: 'Store ID required' });

        const targetStoreId = (isSystemRequest ? 'system' : storeId) as string;

        // The list carries what a chat list has to show without opening a
        // thread: the last line, who wrote it, how many unread, and when the
        // customer last wrote - the 24h service window the inbox warns about.
        const result = await db.query(
            `SELECT c.*,
                    last.content      AS last_message,
                    last.direction    AS last_direction,
                    last.status       AS last_status,
                    inb.last_inbound_at,
                    COALESCE(unread.n, 0)::int AS unread_count
             FROM whatsapp_conversations c
             LEFT JOIN LATERAL (
                 SELECT m.content, m.direction, m.status FROM whatsapp_messages m
                 WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1
             ) last ON TRUE
             LEFT JOIN LATERAL (
                 SELECT MAX(m.created_at) AS last_inbound_at FROM whatsapp_messages m
                 WHERE m.conversation_id = c.id AND m.direction = 'inbound'
             ) inb ON TRUE
             LEFT JOIN LATERAL (
                 SELECT COUNT(*) AS n FROM whatsapp_messages m
                 WHERE m.conversation_id = c.id AND m.direction = 'inbound'
                   AND m.created_at > COALESCE((
                       SELECT MAX(o.created_at) FROM whatsapp_messages o
                       WHERE o.conversation_id = c.id AND o.direction = 'outbound'
                   ), TIMESTAMPTZ '-infinity')
             ) unread ON TRUE
             WHERE c.store_id = $1
             ORDER BY c.last_message_at DESC NULLS LAST LIMIT 100`,
            [targetStoreId]
        );
        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ message: 'Failed to fetch conversations' });
    }
};

export const getMessages = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = req.user?.currentStoreId;
        const { id } = req.params; // Conversation ID
        const isSystemRequest = req.query.system === 'true' && req.user?.role === 'superadmin';

        const targetStoreId = (isSystemRequest ? 'system' : storeId) as string;

        // Security check: ensure conversation belongs to store
        const check = await db.query('SELECT 1 FROM whatsapp_conversations WHERE id = $1 AND store_id = $2', [id, targetStoreId]);
        if (check.rows.length === 0) return res.status(403).json({ message: 'Access denied' });

        const messages = await db.query(
            `SELECT * FROM whatsapp_messages 
             WHERE conversation_id = $1 
             ORDER BY created_at ASC`,
            [id]
        );
        res.json(messages.rows);
    } catch (error) {
        res.status(500).json({ message: 'Failed to fetch messages' });
    }
};

/**
 * Send an outbound WhatsApp message. Accepts two shapes:
 *   • Reply in a thread (inbox):   { conversationId, content }
 *   • New message to a customer:   { to, message, customerId }
 * The superadmin support desk passes `system: true` to act as the platform.
 */
export const sendManualMessage = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = req.user?.currentStoreId;
        const { conversationId, content, message, to, customerId, system, template, marketing } = req.body as {
            conversationId?: string; content?: string; message?: string;
            to?: string; customerId?: string; system?: boolean;
            /** An approved Meta template: the only send WhatsApp delivers once
             *  the 24h service window has shut. */
            template?: { name?: string; language?: string; params?: unknown };
            /** An offer rather than an answer: needs the customer's consent. */
            marketing?: boolean;
        };
        const isSystemRequest = system === true && req.user?.role === 'superadmin';

        if (!storeId && !isSystemRequest) return res.status(400).json({ message: 'Store ID required' });

        const targetStoreId = (isSystemRequest ? 'system' : storeId) as string;

        // Premium gate for store users (the platform support desk is exempt).
        // Bypassed while WHATSAPP_FREE is on (dev/testing).
        if (!isSystemRequest && !(await isWhatsappEntitled(storeId))) {
            return res.status(402).json({
                success: false,
                message: 'WhatsApp messaging is a premium feature. Unlock it to message customers.',
                code: 'MODULE_LOCKED',
                module: MODULES.WHATSAPP_MESSAGING,
            });
        }

        // A template is named by its Meta name (lowercase, digits, _), filled
        // with plain-text {{1}}, {{2}}… values. What we file in the thread is a
        // readable stand-in, since Meta holds the real wording.
        let tpl: { name: string; language: string; params: string[] } | null = null;
        if (template) {
            const name = String(template.name || '').trim();
            if (!/^[a-z0-9_]{1,512}$/.test(name)) {
                return res.status(400).json({ success: false, message: 'Enter the template name exactly as Meta shows it (lowercase letters, numbers and _).' });
            }
            const language = /^[A-Za-z]{2,3}(_[A-Za-z]{2,4})?$/.test(String(template.language || '')) ? String(template.language) : 'en_US';
            const params = Array.isArray(template.params)
                ? template.params.map(v => String(v ?? '').trim()).slice(0, 20)
                : [];
            if (params.some(v => !v)) return res.status(400).json({ success: false, message: 'Fill in every template value, or remove the empty ones.' });
            tpl = { name, language, params };
        }

        const body = tpl
            ? `[Template: ${tpl.name}]${tpl.params.length ? ' ' + tpl.params.join(' · ') : ''}`
            : (content ?? message ?? '').trim();
        if (!body) return res.status(400).json({ success: false, message: 'Message text is required.' });
        const msgType = tpl ? 'template' : 'text';

        // Offers go only to customers who agreed to hear them, and only in a
        // form WhatsApp will deliver. Meta accepts free text after the 24h
        // window and fails it later, so it is refused here, where it can be said.
        if (marketing === true) {
            const found = await db.query(
                'SELECT phone, marketing_opt_in FROM customers WHERE id = $1 AND store_id = $2',
                [customerId || '', targetStoreId],
            );
            const target = found.rows[0];
            if (!target) return res.status(404).json({ success: false, message: 'Customer not found' });
            if (!target.marketing_opt_in) {
                return res.status(403).json({ success: false, code: 'NO_MARKETING_CONSENT', message: 'This customer has not agreed to hear about offers.' });
            }
            if (phoneKey(target.phone) !== phoneKey(to || '')) {
                return res.status(400).json({ success: false, message: 'That is not the number saved for this customer.' });
            }
            if (!tpl && !(await replyWindowOpen(targetStoreId, target.phone))) {
                return res.status(409).json({ success: false, code: 'REPLY_WINDOW_CLOSED', message: explainWhatsAppError(131047) });
            }
        }

        // Resolve the conversation + recipient phone.
        let convId = conversationId;
        let recipient: string;

        if (convId) {
            const conv = await db.query('SELECT customer_phone FROM whatsapp_conversations WHERE id = $1 AND store_id = $2', [convId, targetStoreId]);
            if (conv.rows.length === 0) return res.status(404).json({ success: false, message: 'Conversation not found' });
            // A thread opened before numbers were normalised still holds the
            // local spelling; put it right as we reply, so the chat list and
            // the message agree on who this is.
            const stored = conv.rows[0].customer_phone as string;
            recipient = normalizeWhatsAppNumber(stored);
            if (!recipient) return res.status(400).json({ success: false, message: 'This chat has no usable phone number.' });
            if (recipient !== stored) {
                await db.query('UPDATE whatsapp_conversations SET customer_phone = $1 WHERE id = $2', [recipient, convId])
                    .catch(() => { /* cosmetic - the send below is what matters */ });
            }
        } else {
            if (!to || !to.trim()) return res.status(400).json({ success: false, message: 'A recipient phone number is required.' });
            recipient = normalizeWhatsAppNumber(to);
            if (!recipient) return res.status(400).json({ success: false, message: 'That phone number does not look like a number WhatsApp can reach.' });
            convId = await whatsAppService.getOrCreateConversation(targetStoreId, recipient);
            // Link the CRM customer if the caller knows it (don't clobber an existing link).
            if (customerId) {
                await db.query(
                    'UPDATE whatsapp_conversations SET customer_id = COALESCE(customer_id, $1) WHERE id = $2',
                    [customerId, convId],
                );
            }
        }

        // Meta accepts free text to someone who has not written in 24 hours and
        // fails it minutes later, so it is refused here, where it can be said.
        // Not when replies are being turned away: then a customer may well have
        // written and we would not know.
        if (!tpl && !isSystemRequest && !(await replyWindowOpen(targetStoreId, recipient))
            && !whatsAppService.inboundProblem(await whatsAppService.getStoreConfig(targetStoreId))) {
            return res.status(409).json({
                success: false, code: 'REPLY_WINDOW_CLOSED',
                message: 'WhatsApp only delivers your own words to customers who wrote to you in the last 24 hours. Send an approved template instead.',
            });
        }

        let apiResp: any;
        try {
            apiResp = tpl
                ? await whatsAppService.sendTemplateMessage(targetStoreId, recipient, tpl.name, tpl.language, tpl.params)
                : await whatsAppService.sendTextMessage(targetStoreId, recipient, body);
        } catch (sendErr: any) {
            // Keep the rejected message in the thread, marked failed and with
            // the reason attached, so the shop can read it and try again
            // instead of watching its reply disappear.
            if (convId) {
                await whatsAppService
                    .logMessage(convId, targetStoreId, 'outbound', msgType, body, undefined, 'failed', false, {
                        code: sendErr?.metaCode ?? null,
                        message: sendErr?.message || 'WhatsApp rejected this message.',
                    })
                    .catch(() => { /* the error below is what matters */ });
            }
            throw sendErr;
        }
        const waMessageId = apiResp?.messages?.[0]?.id;
        await whatsAppService.logMessage(convId!, targetStoreId, 'outbound', msgType, body, waMessageId, 'sent', false);

        if (req.user) {
            auditService.log(req.user, 'WhatsApp Sent', `To ${recipient}${customerId ? ` (customer ${customerId})` : ''}`)
                .catch(() => { /* audit is best-effort */ });
        }

        res.json({ success: true, conversationId: convId, messageId: waMessageId || null, status: 'sent' });
    } catch (error: any) {
        // A Meta API rejection (e.g. outside the 24h window) is a 502, not a server bug.
        res.status(502).json({ success: false, message: error.message || 'Failed to send message' });
    }
};

/**
 * WhatsApp message history for the current store, optionally filtered to one CRM
 * customer (joined through the conversation). Reserved for a profile timeline.
 */
export const getMessageHistory = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = req.user?.currentStoreId;
        if (!storeId) return res.status(400).json({ message: 'No store selected.' });
        const { customerId } = req.query as { customerId?: string };

        let result;
        if (customerId) {
            result = await db.query(
                `SELECT m.* FROM whatsapp_messages m
                 JOIN whatsapp_conversations c ON m.conversation_id = c.id
                 WHERE c.store_id = $1 AND c.customer_id = $2
                 ORDER BY m.created_at DESC LIMIT 200`,
                [storeId, customerId],
            );
        } else {
            result = await db.query(
                'SELECT * FROM whatsapp_messages WHERE store_id = $1 ORDER BY created_at DESC LIMIT 200',
                [storeId],
            );
        }
        res.json(result.rows);
    } catch (error: any) {
        // Table may not exist yet on an un-migrated deployment — empty, not 500.
        console.warn('[whatsapp] history query failed:', error.message);
        res.json([]);
    }
};

/**
 * GET /api/whatsapp/support-contact/public  — no authentication.
 *
 * The person who most needs to reach support is the one who cannot get in:
 * locked out, unverified, or not yet a customer. The authenticated version of
 * this endpoint cannot serve them, and it also returns `phone_number_id` and
 * `webhook_verify_token`, which must never reach an anonymous browser — hence
 * a separate handler that can only ever answer with the two things a person
 * needs in order to ask us for help.
 */
export const getPublicSupportContact = async (_req: express.Request, res: express.Response) => {
    try {
        const result = await db.query(
            'SELECT display_phone_number, greeting_message FROM whatsapp_config WHERE store_id = $1',
            ['system'],
        );
        const config = result.rows[0];
        if (!config?.display_phone_number) {
            return res.status(404).json({ message: 'Support contact not configured' });
        }
        res.json({ phone: config.display_phone_number, message: config.greeting_message });
    } catch (error) {
        console.error('Error fetching public support contact:', error);
        res.status(500).json({ message: 'Failed to load support contact' });
    }
};

export const getSupportContact = async (req: express.Request, res: express.Response) => {
    try {
        // Fetch config for the SYSTEM store (superadmin support)
        const result = await db.query(
            'SELECT display_phone_number, greeting_message, phone_number_id, access_token, webhook_verify_token FROM whatsapp_config WHERE store_id = $1',
            ['system']
        );

        if (result.rows.length === 0 || !result.rows[0].display_phone_number) {
            return res.status(404).json({ message: 'Support contact not configured' });
        }

        const config = result.rows[0];
        // The Meta access token is a secret and is never returned to the browser (write-only).
        // We only tell the UI whether one is configured so it can show a hint.
        const hasToken = !!(config.access_token && config.access_token !== 'system');

        res.json({
            phone: config.display_phone_number,
            message: config.greeting_message,
            phone_number_id: config.phone_number_id,
            webhook_verify_token: config.webhook_verify_token,
            access_token: '',
            access_token_set: hasToken
        });
    } catch (error) {
        res.status(500).json({ message: 'Failed to fetch support contact' });
    }
};

export const updateSupportContact = async (req: express.Request, res: express.Response) => {
    try {
        if (req.user?.role !== 'superadmin') {
            return res.status(403).json({ message: 'Only superadmins can configure support contact' });
        }

        const { phone, message, phone_number_id, access_token, webhook_verify_token } = req.body;

        if (!phone) return res.status(400).json({ message: 'Phone number is required' });

        // Write-only secret: a blank token means "keep the existing one" rather than wiping it.
        let tokenToStore = (access_token || '').trim();
        if (!tokenToStore) {
            const existing = await whatsAppService.getStoreConfig('system');
            tokenToStore = existing?.access_token || 'system';
        }

        await whatsAppService.updateStoreConfig('system', {
            store_id: 'system',
            display_phone_number: phone,
            greeting_message: message,
            phone_number_id: phone_number_id || 'system_placeholder',
            webhook_verify_token: webhook_verify_token || 'system',
            access_token: tokenToStore,
            is_enabled: true,
            auto_reply_enabled: false
        });

        res.json({ message: 'Support contact updated successfully' });
    } catch (error) {
        console.error('Update support contact error:', error);
        res.status(500).json({ message: 'Failed to update support contact' });
    }
};

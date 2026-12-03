import express from 'express';
import db from '../db_client';
import { smsService } from '../services/sms.service';
import { auditService } from '../services/audit.service';
import { MODULES, isModuleEnabled } from '../services/entitlements.service';
import { ensureModule } from '../middleware/entitlements.middleware';
import { generateId, toCamelCase } from '../utils/helpers';
import {
    resolveOutboundSms,
    sanitizeDisplayName,
    sanitizeSenderId,
    SmsSenderIdStatus,
} from '../services/sms-branding';
import { getStoreBranding, logSms } from '../services/sms-outreach.service';

export const getSmsConfig = async (req: express.Request, res: express.Response) => {
    const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
    const entitled = await isModuleEnabled(storeId, MODULES.SMS_MESSAGING);
    const branding = await getStoreBranding(storeId);
    // The composer needs the prefix to price a message: the characters it costs
    // are charged whether or not whoever is typing can see them.
    const approved = branding.senderIdStatus === 'approved' && !!branding.senderId;
    res.status(200).json({
        ...smsService.publicConfig(),
        entitled,
        displayName: branding.displayName || null,
        storeSenderId: approved ? branding.senderId : null,
        senderIdStatus: branding.senderIdStatus,
        // When the handset already shows the store's name, the body is left alone.
        prefixesBody: !approved && !!branding.displayName,
    });
};

export const sendSms = async (req: express.Request, res: express.Response) => {
    const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
    const { to, message, customerId } = req.body as { to?: string; message?: string; customerId?: string };

    if (!to || !to.trim()) return res.status(400).json({ message: 'A recipient phone number is required.' });
    if (!message || !message.trim()) return res.status(400).json({ message: 'Message text is required.' });

    // Reaching a customer by SMS is a paid capability (Shop tier up). It also
    // costs us real money per message, so it is one of the few gates that is
    // about cost as well as value — see `salepilot/PRICING.md`.
    if (!(await ensureModule(req, res, MODULES.SMS_MESSAGING))) return;

    if (!smsService.isConfigured()) {
        return res.status(503).json({ message: 'SMS is not configured for this server. Add Africa\'s Talking credentials.', code: 'SMS_NOT_CONFIGURED' });
    }

    const recipient = smsService.normalizePhone(to);
    if (!recipient) return res.status(400).json({ message: 'Invalid recipient phone number.' });

    // Branding is applied here, not in the client: a prefix the cashier can
    // delete is a prefix that will be forgotten.
    const branding = await getStoreBranding(storeId);
    const outbound = resolveOutboundSms(branding, message);

    try {
        const result = await smsService.sendSms(recipient, outbound.text, outbound.from);
        const first = result.recipients[0];
        const status = first?.status || 'Submitted';
        const ok = /success|sent|submitted/i.test(status);

        const logId = await logSms({
            // The log stores what was actually delivered, prefix included, so the
            // outreach history matches the customer's handset.
            storeId, customerId, recipient, message: outbound.text,
            status: ok ? status : `Failed: ${status}`,
            providerMessageId: first?.messageId, cost: first?.cost, sentBy: req.user?.id,
            sender: outbound.from || null, prefix: outbound.prefix || null,
        });

        if (req.user) {
            auditService.log(req.user, 'SMS Sent', `To ${recipient}${customerId ? ` (customer ${customerId})` : ''} — ${status}`)
                .catch(() => { /* audit is best-effort */ });
        }

        return res.status(ok ? 200 : 502).json({
            success: ok,
            id: logId,
            recipient,
            status,
            cost: first?.cost,
            messageId: first?.messageId,
            providerMessage: result.message,
            sender: outbound.from || null,
            text: outbound.text,
            segments: outbound.segments.segments,
        });
    } catch (error: any) {
        const code = error?.code || 'SMS_ERROR';
        const msg = error?.message || 'Failed to send SMS.';
        await logSms({
            storeId, customerId, recipient, message: outbound.text, status: 'Failed', error: msg,
            sentBy: req.user?.id, sender: outbound.from || null, prefix: outbound.prefix || null,
        });
        console.error('[sms] send error:', msg);
        const httpStatus = code === 'SMS_NOT_CONFIGURED' ? 503 : 502;
        return res.status(httpStatus).json({ success: false, message: msg, code });
    }
};

export const getSmsHistory = async (req: express.Request, res: express.Response) => {
    const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
    if (!storeId) return res.status(400).json({ message: 'No store selected.' });
    const { customerId } = req.query as { customerId?: string };

    try {
        const params: any[] = [storeId];
        let where = 'store_id = $1';
        if (customerId) { params.push(customerId); where += ` AND customer_id = $${params.length}`; }
        const result = await db.query(
            `SELECT * FROM sms_messages WHERE ${where} ORDER BY created_at DESC LIMIT 200`,
            params,
        );
        return res.status(200).json(toCamelCase(result.rows));
    } catch (error: any) {
        // Table may not exist yet on un-migrated deployments — return an empty list rather than 500.
        console.warn('[sms] history query failed:', error.message);
        return res.status(200).json([]);
    }
};

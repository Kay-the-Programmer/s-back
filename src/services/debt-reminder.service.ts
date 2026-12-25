/**
 * Automatic debt reminders: who owes money, whether today is a day to ask,
 * and the asking.
 *
 * Off until the shop turns it on. The promises this file keeps:
 *   - ONE message per customer, for everything they owe, not one per invoice;
 *   - never more than one a day, never outside working hours, and it stops
 *     after the number of reminders the shop chose;
 *   - the debt is read again just before each send, so somebody who paid a
 *     minute ago is not chased;
 *   - goods returned on account count, by the same rule as the books.
 */
import db from '../db_client';
import { generateId } from '../utils/helpers';
import { moneyFormatter } from '../utils/storeMoney';
import { NOT_CANCELLED } from '../utils/revenue';
import { localNow } from './automation.service';
import { MODULES, isModuleEnabled } from './entitlements.service';
import { smsService } from './sms.service';
import { resolveOutboundSms } from './sms-branding';
import { getStoreBranding, logSms } from './sms-outreach.service';
import whatsAppService from './whatsapp.service';
import { isStoreSendable } from './whatsapp-campaign.service';

export const DEFAULT_MESSAGE = 'Hi [Name], a friendly reminder that [Amount] [Due]. Please pay at the shop or by mobile money. If you have already paid, thank you.';
/** No reminder goes out from this hour on, local time. */
const LAST_HOUR = 18;
/** Customers messaged per shop per tick; the rest follow on the next one. */
const MAX_PER_TICK = 200;
/** This many failures in a row means the connection is broken, not the numbers. */
const GIVE_UP_AFTER = 5;
/** A number that keeps failing rests after this many tries in two weeks. */
const MAX_RECENT_FAILURES = 3;

export interface ReminderSettings {
    enabled: boolean;
    channel: 'sms' | 'whatsapp';
    /** Days before the due date for the first, gentle message. 0 = none. */
    daysBefore: number;
    repeatDays: number;
    maxReminders: number;
    /** A credit sale with no due date falls due this many days after it. */
    termsDays: number;
    sendHour: number;
    message: string;
    templateName: string;
    templateLang: string;
}

const DEFAULTS: ReminderSettings = {
    enabled: false, channel: 'sms', daysBefore: 2, repeatDays: 7, maxReminders: 4, termsDays: 30, sendHour: 9,
    message: DEFAULT_MESSAGE, templateName: '', templateLang: 'en_US',
};

const within = (v: unknown, fallback: number, min: number, max: number): number => {
    if (v === undefined || v === null || v === '') return fallback;
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

/** Whatever a client sent, laid over what is stored, inside sane limits. */
export const mergeSettings = (base: ReminderSettings, b: any = {}): ReminderSettings => ({
    enabled: typeof b.enabled === 'boolean' ? b.enabled : base.enabled,
    channel: b.channel === 'sms' || b.channel === 'whatsapp' ? b.channel : base.channel,
    daysBefore: within(b.daysBefore, base.daysBefore, 0, 14),
    repeatDays: within(b.repeatDays, base.repeatDays, 1, 60),
    maxReminders: within(b.maxReminders, base.maxReminders, 1, 12),
    termsDays: within(b.termsDays, base.termsDays, 0, 365),
    sendHour: within(b.sendHour, base.sendHour, 7, LAST_HOUR - 1),
    message: typeof b.message === 'string' ? (b.message.trim().slice(0, 480) || DEFAULT_MESSAGE) : base.message,
    templateName: typeof b.templateName === 'string' ? b.templateName.trim().toLowerCase().slice(0, 100) : base.templateName,
    templateLang: typeof b.templateLang === 'string' ? (b.templateLang.trim().slice(0, 12) || 'en_US') : base.templateLang,
});

export const getSettings = async (storeId: string): Promise<ReminderSettings> => {
    const r = await db.query('SELECT * FROM debt_reminder_settings WHERE store_id = $1', [storeId]);
    const s = r.rows[0];
    return s ? mergeSettings(DEFAULTS, {
        enabled: s.enabled, channel: s.channel, daysBefore: s.days_before, repeatDays: s.repeat_days, maxReminders: s.max_reminders,
        termsDays: s.terms_days, sendHour: s.send_hour, message: s.message ?? '', templateName: s.template_name ?? '', templateLang: s.template_lang ?? '',
    }) : { ...DEFAULTS };
};

export const saveSettings = async (storeId: string, s: ReminderSettings, userId: string | null): Promise<void> => {
    await db.query(
        `INSERT INTO debt_reminder_settings (store_id, enabled, channel, days_before, repeat_days, max_reminders, terms_days, send_hour, message, template_name, template_lang, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (store_id) DO UPDATE SET enabled = EXCLUDED.enabled, channel = EXCLUDED.channel, days_before = EXCLUDED.days_before,
            repeat_days = EXCLUDED.repeat_days, max_reminders = EXCLUDED.max_reminders, terms_days = EXCLUDED.terms_days, send_hour = EXCLUDED.send_hour,
            message = EXCLUDED.message, template_name = EXCLUDED.template_name, template_lang = EXCLUDED.template_lang, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [storeId, s.enabled, s.channel, s.daysBefore, s.repeatDays, s.maxReminders, s.termsDays, s.sendHour, s.message, s.templateName || null, s.templateLang, userId],
    );
};

/** Why this channel cannot send for this shop right now. Null when it can. */
export const channelProblem = async (storeId: string, s: ReminderSettings): Promise<string | null> => {
    if (s.channel === 'whatsapp') {
        if (!/^[a-z0-9_]+$/.test(s.templateName)) return 'Enter the name of a WhatsApp template approved in WhatsApp Manager.';
        return (await isStoreSendable(storeId)) ? null : 'WhatsApp is not connected. Connect it under WhatsApp, Connect.';
    }
    if (!(await isModuleEnabled(storeId, MODULES.SMS_MESSAGING))) return 'SMS is not part of your plan.';
    return smsService.isConfigured() ? null : 'SMS is not set up on this server yet.';
};

// ── Deciding ──────────────────────────────────────────────────────────────────

export interface Debt { saleId: string; customerId: string; name: string; phone: string; paused: boolean; dueOn: string; owed: number }
/** A debt with what a cashier needs to recognise it. `dueDate` is null when the sale never had one. */
export interface OpenDebt extends Debt { soldAt: string; dueDate: string | null; total: number }
export interface PastReminder { customerId: string; stage: string; saleIds: string[]; status: string; sentOn: string }
export interface PlannedReminder { customerId: string; name: string; phone: string; stage: 'upcoming' | 'due'; saleIds: string[]; amount: number; dueOn: string }
export interface ReminderPlan { send: PlannedReminder[]; noPhone: number; paused: number }

const daysFrom = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

/** Who should hear from the shop today. No database, no clock: easy to test. */
export const planReminders = (debts: Debt[], past: PastReminder[], s: ReminderSettings, today: string): ReminderPlan => {
    const by = <T extends { customerId: string }>(rows: T[]) => {
        const m = new Map<string, T[]>();
        for (const r of rows) m.set(r.customerId, [...(m.get(r.customerId) ?? []), r]);
        return m;
    };
    const history = by(past);
    const plan: ReminderPlan = { send: [], noPhone: 0, paused: 0 };

    for (const [customerId, own] of by(debts)) {
        const log = history.get(customerId) ?? [];
        // A claim left at "sending" by a crash may have gone out: it counts.
        const sent = log.filter(r => r.status !== 'failed');
        if (log.some(r => daysFrom(r.sentOn, today) <= 0)) continue;
        if (log.filter(r => r.status === 'failed' && daysFrom(r.sentOn, today) <= 14).length >= MAX_RECENT_FAILURES) continue;

        const timesSent = (stage: string, saleId: string) => sent.filter(r => r.stage === stage && r.saleIds.includes(saleId)).length;
        const overdue = own.filter(d => d.dueOn <= today);
        const askedRecently = sent.some(r => r.stage === 'due' && daysFrom(r.sentOn, today) < s.repeatDays);
        let stage: 'upcoming' | 'due' | null = null;
        let rows: Debt[] = [];
        if (overdue.length) {
            if (!askedRecently && overdue.some(d => timesSent('due', d.saleId) < s.maxReminders)) { stage = 'due'; rows = overdue; }
        } else if (s.daysBefore > 0) {
            rows = own.filter(d => daysFrom(today, d.dueOn) <= s.daysBefore && timesSent('upcoming', d.saleId) === 0);
            if (rows.length) stage = 'upcoming';
        }
        if (!stage) continue;
        const { name, phone, paused } = own[0];
        if (paused) { plan.paused++; continue; }
        if (phone.replace(/\D/g, '').length < 9) { plan.noPhone++; continue; }
        plan.send.push({
            customerId, name, phone, stage,
            saleIds: rows.map(d => d.saleId),
            amount: Math.round(rows.reduce((a, d) => a + d.owed, 0) * 100) / 100,
            dueOn: rows.map(d => d.dueOn).sort()[0],
        });
    }
    plan.send.sort((a, b) => a.dueOn.localeCompare(b.dueOn) || b.amount - a.amount);
    return plan;
};

export const loadDebts = async (storeId: string, termsDays: number, customerId?: string): Promise<OpenDebt[]> => {
    const r = await db.query(
        `SELECT * FROM (
            SELECT s.transaction_id AS sale_id, c.id AS customer_id, c.name, COALESCE(c.phone, '') AS phone, c.debt_reminders_paused AS paused,
                   s."timestamp" AS sold_at, to_char(s.due_date, 'YYYY-MM-DD') AS due_date, s.total,
                   to_char(COALESCE(s.due_date, DATE(s."timestamp") + $2::int), 'YYYY-MM-DD') AS due_on,
                   s.total - s.amount_paid - COALESCE((
                        SELECT SUM(r.refund_amount - r.store_credit_restored) FROM returns r
                         WHERE r.original_sale_id = s.transaction_id AND r.store_id = s.store_id
                           AND r.refund_method IN ('on_account', 'accounts_receivable')), 0) AS owed
              FROM sales s JOIN customers c ON c.id = s.customer_id AND c.store_id = s.store_id
             WHERE s.store_id = $1 AND s.payment_status <> 'paid' AND ${NOT_CANCELLED}
               -- An online order nobody has handed over yet is not a debt.
               AND NOT (s.channel = 'online' AND s.fulfillment_status IN ('pending', 'accepted'))
               AND ($3::text IS NULL OR c.id = $3)) d
          WHERE d.owed > 0.004 ORDER BY d.due_on, d.sold_at`,
        [storeId, termsDays, customerId ?? null],
    );
    return r.rows.map((d: any) => ({
        saleId: d.sale_id, customerId: d.customer_id, name: d.name, phone: d.phone, paused: d.paused, dueOn: d.due_on, owed: Number(d.owed),
        soldAt: new Date(d.sold_at).toISOString(), dueDate: d.due_date, total: Number(d.total),
    }));
};

const loadPast = async (storeId: string, customerId?: string): Promise<PastReminder[]> => {
    const r = await db.query(
        `SELECT customer_id, stage, sale_ids, status, to_char(sent_on, 'YYYY-MM-DD') AS sent_on FROM debt_reminders
          WHERE store_id = $1 AND ($2::text IS NULL OR customer_id = $2)`, [storeId, customerId ?? null]);
    return r.rows.map((p: any) => ({ customerId: p.customer_id, stage: p.stage, saleIds: p.sale_ids, status: p.status, sentOn: p.sent_on }));
};

/** Who would be messaged today with these settings, whether or not they are on. */
export const previewReminders = async (storeId: string, s: ReminderSettings, now = new Date()): Promise<ReminderPlan> =>
    planReminders(await loadDebts(storeId, s.termsDays), await loadPast(storeId), s, localNow(now).date);

// ── Saying it ─────────────────────────────────────────────────────────────────

export const prettyDate = (d: string) =>
    new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** "was due on 3 Jan 2027": reads on after the amount. */
export const duePhrase = (dueOn: string, today: string): string =>
    dueOn === today ? 'is due today' : `${dueOn < today ? 'was' : 'is'} due on ${prettyDate(dueOn)}`;

const firstName = (name: string) => name.trim().split(/\s+/)[0] || name;

export const fillMessage = (text: string, v: { name: string; amount: string; due: string; store: string }): string => {
    const values: Record<string, string> = { name: firstName(v.name), amount: v.amount, due: v.due, store: v.store };
    return text.replace(/\[(name|amount|due|store)\]/gi, (_, k: string) => values[k.toLowerCase()]);
};

export const storeFacts = async (storeId: string) => {
    const r = await db.query('SELECT COALESCE(ss.name, s.name) AS name, ss.currency FROM stores s LEFT JOIN store_settings ss ON ss.store_id = s.id WHERE s.id = $1', [storeId]);
    return { storeName: r.rows[0]?.name || 'our shop', money: moneyFormatter(r.rows[0]?.currency) };
};

/** The exact words one customer would get. */
export const wordReminder = async (storeId: string, s: ReminderSettings, p: Pick<PlannedReminder, 'name' | 'amount' | 'dueOn'>, now = new Date()): Promise<string> => {
    const { storeName, money } = await storeFacts(storeId);
    const text = fillMessage(s.message, { name: p.name, amount: money(p.amount), due: duePhrase(p.dueOn, localNow(now).date), store: storeName });
    return s.channel === 'sms' ? resolveOutboundSms(await getStoreBranding(storeId), text).text : text;
};

const deliver = async (storeId: string, s: ReminderSettings, p: PlannedReminder, today: string): Promise<string | null> => {
    const { storeName, money } = await storeFacts(storeId);
    const v = { name: p.name, amount: money(p.amount), due: duePhrase(p.dueOn, today), store: storeName };
    if (s.channel === 'whatsapp') {
        const res = await whatsAppService.sendTemplateMessage(storeId, p.phone, s.templateName, s.templateLang, [firstName(v.name), v.amount, v.due, v.store]);
        const wamid = res?.messages?.[0]?.id ?? null;
        // Sent already: failing to file it in the chat must not read as "not sent".
        try {
            const conversation = await whatsAppService.getOrCreateConversation(storeId, p.phone, p.name);
            await whatsAppService.logMessage(conversation, storeId, 'outbound', 'template', `Debt reminder: ${v.amount} ${v.due}`, wamid, 'sent', false);
        } catch (e: any) { console.warn('[debt-reminders] sent, but not filed in the chat:', e?.message); }
        return wamid;
    }
    const out = resolveOutboundSms(await getStoreBranding(storeId), fillMessage(s.message, v));
    const log = { storeId, customerId: p.customerId, recipient: smsService.normalizePhone(p.phone), message: out.text, sender: out.from || null, prefix: out.prefix || null };
    let first;
    try {
        first = (await smsService.sendSms(p.phone, out.text, out.from)).recipients[0];
    } catch (e: any) {
        await logSms({ ...log, status: 'Failed', error: e?.message });
        throw e;
    }
    const status = first?.status || 'Submitted';
    const ok = /success|sent|submitted/i.test(status);
    await logSms({ ...log, status: ok ? status : `Failed: ${status}`, providerMessageId: first?.messageId, cost: first?.cost });
    if (!ok) throw new Error(status);
    return null;
};

const remindStore = async (storeId: string, now: Date): Promise<number> => {
    const s = await getSettings(storeId);
    const { date: today, hour } = localNow(now);
    if (!s.enabled || hour < s.sendHour || hour >= LAST_HOUR) return 0;
    if (await channelProblem(storeId, s)) return 0;

    let sent = 0, failedInARow = 0;
    for (const { customerId } of (await previewReminders(storeId, s, now)).send.slice(0, MAX_PER_TICK)) {
        // Read again: they may have paid, or been paused, since the list was made.
        const [p] = planReminders(await loadDebts(storeId, s.termsDays, customerId), await loadPast(storeId, customerId), s, today).send;
        if (!p) continue;
        const id = generateId('debtrem');
        const claim = await db.query(
            `INSERT INTO debt_reminders (id, store_id, customer_id, customer_name, phone, stage, sale_ids, amount, channel, sent_on)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (store_id, customer_id, sent_on) DO NOTHING`,
            [id, storeId, customerId, p.name, p.phone, p.stage, p.saleIds, p.amount, s.channel, today],
        );
        if (!claim.rowCount) continue; // another server has this one
        try {
            const wamid = await deliver(storeId, s, p, today);
            await db.query(`UPDATE debt_reminders SET status = 'sent', whatsapp_message_id = $2 WHERE id = $1`, [id, wamid]);
            sent++; failedInARow = 0;
        } catch (e: any) {
            await db.query(`UPDATE debt_reminders SET status = 'failed', error = $2 WHERE id = $1`, [id, String(e?.message || 'error').slice(0, 300)]);
            if (++failedInARow >= GIVE_UP_AFTER) break;
        }
    }
    return sent;
};

let running = false;

/** Every shop with reminders on. Safe to call often: each customer is claimed once a day. */
export const runDebtReminders = async (now = new Date()): Promise<number> => {
    if (running) return 0;
    running = true;
    let total = 0;
    try {
        const { rows } = await db.query(
            `SELECT r.store_id FROM debt_reminder_settings r JOIN stores s ON s.id = r.store_id WHERE r.enabled AND s.status = 'active'`);
        for (const { store_id } of rows) {
            try { total += await remindStore(store_id, now); } catch (e: any) { console.error(`[debt-reminders] store ${store_id} failed:`, e?.message); }
        }
    } finally {
        running = false;
    }
    return total;
};

/** WhatsApp accepted the message and later could not deliver it. Never throws. */
export const markReminderFailed = async (wamid: string, reason: string): Promise<void> => {
    if (!wamid) return;
    await db.query(`UPDATE debt_reminders SET status = 'failed', error = $2 WHERE whatsapp_message_id = $1 AND status = 'sent'`, [wamid, reason.slice(0, 300)])
        .catch(e => console.warn('[debt-reminders] could not record a failed delivery:', e.message));
};

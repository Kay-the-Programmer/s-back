import db from '../db_client';
import whatsAppService from './whatsapp.service';
import { MODULES, isModuleEnabled } from './entitlements.service';
import { generateId } from '../utils/helpers';
import { OPEN_WINDOW_TAILS, phoneTailSql } from './marketing-consent';
import { CUSTOMER_FIGURES_SQL } from './customer-figures.service';

/** WhatsApp ships included rather than sold — see whatsapp.controller. */
const WHATSAPP_FREE = process.env.WHATSAPP_FREE !== 'false';
/** Safety cap: max recipients messaged per campaign per scheduler tick. */
const MAX_PER_RUN = 250;
/** How often a trigger campaign re-evaluates (avoids hammering every tick). */
const TRIGGER_MIN_GAP_MS = 50 * 60 * 1000;

export type CampaignType = 'one_off' | 'recurring' | 'trigger';

interface AudienceRow { id: string; name: string; phone: string; }

interface CampaignRow {
    id: string; store_id: string; name: string; type: CampaignType; status: string;
    segment: string; segment_params: any;
    message_mode: 'text' | 'template'; message_text: string | null;
    template_name: string | null; template_lang: string | null; template_params: any;
    scheduled_at: string | null; recurrence: string | null;
    trigger_event: string | null; trigger_params: any;
    last_run_at: string | null; next_run_at: string | null; sent_count: number;
    /** Set while this round still has people left to reach. */
    round_started_at: string | null;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const personalize = (text: string, c: AudienceRow, storeName: string): string => {
    const first = (c.name || '').trim().split(/\s+/)[0] || c.name || '';
    return (text || '').replace(/\[Name\]/g, first).replace(/\[Store\]/g, storeName || 'our shop');
};

const getStoreName = async (storeId: string): Promise<string> => {
    try {
        const r = await db.query('SELECT name FROM stores WHERE id = $1', [storeId]);
        return r.rows[0]?.name || 'our shop';
    } catch { return 'our shop'; }
};

/** Store can actually send right now: connected, enabled and entitled. */
export const isStoreSendable = async (storeId: string): Promise<boolean> => {
    const config = await whatsAppService.getStoreConfig(storeId);
    if (!config || !config.is_enabled || !config.access_token || !config.phone_number_id) return false;
    return WHATSAPP_FREE || isModuleEnabled(storeId, MODULES.WHATSAPP_MESSAGING);
};

const num = (v: any, d: number): number => { const n = Number(v); return Number.isFinite(n) ? n : d; };

const computeNextRun = (recurrence: string | null, from: Date): Date => {
    const d = new Date(from);
    if (recurrence === 'weekly') d.setDate(d.getDate() + 7);
    else if (recurrence === 'monthly') d.setMonth(d.getMonth() + 1);
    else d.setDate(d.getDate() + 1); // daily default
    return d;
};

const PHONE_FILTER = `c.phone IS NOT NULL AND c.phone <> ''`;
const CONSENT_FILTER = 'c.marketing_opt_in';
/** Free text only arrives if the customer wrote in the last 24 hours. */
const WINDOW_FILTER = `${phoneTailSql('c.phone')} IN (${OPEN_WINDOW_TAILS})`;

/** Attempts per customer before a welcome message gives up on them. */
const MAX_WELCOME_ATTEMPTS = 3;

// ── Audience resolution ───────────────────────────────────────────────────────

/** Who a campaign is FOR, before asking whether we may or can reach them. */
const audienceConditions = (c: CampaignRow): { where: string[]; params: any[] } => {
    const where: string[] = [];
    const params: any[] = [c.store_id];
    const bind = (v: any) => { params.push(v); return `$${params.length}`; };
    const ago = (days: number) => `NOW() - (${bind(days)}::int * INTERVAL '1 day')`;
    const sends = (extra: string) => `SELECT 1 FROM whatsapp_campaign_sends w WHERE w.campaign_id = ${bind(c.id)} AND w.customer_id = c.id AND ${extra}`;

    if (c.type === 'trigger') {
        const p = c.trigger_params || {};
        if (c.trigger_event === 'welcome') {
            where.push(`c.created_at >= ${ago(num(p.days, 7))}`);
            where.push(`NOT EXISTS (${sends("w.status = 'sent'")})`);
            // A number that cannot be reached is not retried every hour all week.
            where.push(`(SELECT COUNT(*) FROM (${sends('TRUE')}) tries) < ${MAX_WELCOME_ATTEMPTS}`);
        } else if (c.trigger_event === 'winback') {
            const days = num(p.days, 30);
            where.push(`f.last_purchase < ${ago(days)}`);
            where.push(`NOT EXISTS (${sends(`w.sent_at > ${ago(days)}`)})`);
        } else if (c.trigger_event === 'post_purchase') {
            where.push(`f.last_purchase >= ${ago(num(p.days, 2))}`);
            where.push(`NOT EXISTS (${sends('w.sent_at > f.last_purchase')})`);
        } else {
            where.push('FALSE');
        }
        return { where, params };
    }

    const p = c.segment_params || {};
    if (c.segment === 'inactive') where.push(`(f.last_purchase IS NULL OR f.last_purchase < ${ago(num(p.days, 30))})`);
    else if (c.segment === 'new') where.push(`c.created_at >= ${ago(num(p.days, 14))}`);
    else if (c.segment === 'vip') where.push(`COALESCE(f.total_spend, 0) >= ${bind(num(p.minSpend, 1000))}`);
    // Each person once per round, so the next batch carries on where this one stopped.
    where.push(`NOT EXISTS (${sends(`w.sent_at >= ${bind(c.round_started_at)}::timestamptz`)})`);
    return { where, params };
};

const audienceSql = (select: string, c: CampaignRow, filters: string[]) => {
    const { where, params } = audienceConditions(c);
    const sql = `SELECT ${select}
           FROM customers c
           LEFT JOIN (${CUSTOMER_FIGURES_SQL}) f ON f.customer_id = c.id
          WHERE c.store_id = $1 AND ${[PHONE_FILTER, ...filters, ...where].join(' AND ')}`;
    return { sql, params };
};

const usesTemplate = (c: CampaignRow) => c.message_mode === 'template' && !!c.template_name;

/** The next batch: people who agreed to offers and whom WhatsApp will deliver to. */
const resolveAudience = async (c: CampaignRow): Promise<{ batch: AudienceRow[]; more: boolean }> => {
    const { sql, params } = audienceSql('c.id, c.name, c.phone', c, usesTemplate(c) ? [CONSENT_FILTER] : [CONSENT_FILTER, WINDOW_FILTER]);
    const r = await db.query(`${sql} ORDER BY c.id LIMIT ${MAX_PER_RUN + 1}`, params);
    return { batch: r.rows.slice(0, MAX_PER_RUN), more: r.rows.length > MAX_PER_RUN };
};

/** Who was left out and why, so "0 sent" is never a mystery. */
const countSkipped = async (c: CampaignRow): Promise<{ noConsent: number; windowClosed: number }> => {
    const count = async (filters: string[]) => {
        const { sql, params } = audienceSql('COUNT(*)::int AS n', c, filters);
        return Number((await db.query(sql, params)).rows[0].n);
    };
    return {
        noConsent: await count([`NOT ${CONSENT_FILTER}`]),
        windowClosed: usesTemplate(c) ? 0 : await count([CONSENT_FILTER, `NOT (${WINDOW_FILTER})`]),
    };
};

// ── Sending ───────────────────────────────────────────────────────────────────

const recordSend = (campaignId: string, storeId: string, customerId: string | null, phone: string, status: string, error: string | null, wamid: string | null = null) =>
    db.query(
        `INSERT INTO whatsapp_campaign_sends (id, campaign_id, store_id, customer_id, phone, status, error, whatsapp_message_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [generateId('wac'), campaignId, storeId, customerId, phone, status, error, wamid],
    ).catch(e => console.warn('[wa-campaign] failed to record send:', e.message));

const sendToCustomer = async (c: CampaignRow, cust: AudienceRow, storeName: string): Promise<boolean> => {
    let recorded = false;
    try {
        let apiResp: any; let content: string; let type: 'text' | 'template';
        if (c.message_mode === 'template' && c.template_name) {
            const params = (Array.isArray(c.template_params) ? c.template_params : []).map((x: string) => personalize(String(x), cust, storeName));
            apiResp = await whatsAppService.sendTemplateMessage(c.store_id, cust.phone, c.template_name, c.template_lang || 'en_US', params);
            content = `[template: ${c.template_name}]`;
            type = 'template';
        } else {
            content = personalize(c.message_text || '', cust, storeName);
            apiResp = await whatsAppService.sendTextMessage(c.store_id, cust.phone, content);
            type = 'text';
        }
        const wamid = apiResp?.messages?.[0]?.id;
        // Recorded first: once Meta has it, a hitch in filing the thread below
        // must not make the next batch send it again.
        await recordSend(c.id, c.store_id, cust.id, cust.phone, 'sent', null, wamid || null);
        recorded = true;
        const convId = await whatsAppService.getOrCreateConversation(c.store_id, cust.phone, cust.name);
        await whatsAppService.logMessage(convId, c.store_id, 'outbound', type, content, wamid, 'sent', false);
        return true;
    } catch (e: any) {
        if (recorded) { console.warn('[wa-campaign] sent, but not filed in the chat:', e?.message); return true; }
        await recordSend(c.id, c.store_id, cust.id, cust.phone, 'failed', (e?.message || 'error').slice(0, 300));
        return false;
    }
};

/** Campaigns sending in this process, so a slow batch is not started twice. */
const running = new Set<string>();

/** `sent_count` is always the count of sends still standing, never a running tally. */
const SENT_COUNT = `(SELECT COUNT(*) FROM whatsapp_campaign_sends w WHERE w.campaign_id = whatsapp_campaigns.id AND w.status = 'sent')`;

export interface CampaignRunResult { sent: number; failed: number; more: boolean; noConsent: number; windowClosed: number }

/**
 * Send the next batch, and close the round once everyone has been reached. A
 * round that is not finished keeps `round_started_at`, and the scheduler picks
 * it up again on its next tick. Null when a batch is already going out.
 */
const runCampaign = async (campaign: CampaignRow): Promise<CampaignRunResult | null> => {
    if (running.has(campaign.id)) return null;
    running.add(campaign.id);
    try {
        const c = { ...campaign };
        if (c.type !== 'trigger') {
            const r = await db.query(
                `UPDATE whatsapp_campaigns SET round_started_at = COALESCE(round_started_at, NOW()) WHERE id = $1 RETURNING round_started_at::text AS at`,
                [c.id],
            );
            if (r.rowCount === 0) return { sent: 0, failed: 0, more: false, noConsent: 0, windowClosed: 0 };
            // As text: a JS Date drops the microseconds and would sit just before the round.
            c.round_started_at = r.rows[0].at;
        }

        const storeName = await getStoreName(c.store_id);
        const skipped = await countSkipped(c);
        const { batch, more } = await resolveAudience(c);
        let sent = 0, failed = 0;
        for (const cust of batch) {
            if (await sendToCustomer(c, cust, storeName)) sent++; else failed++;
        }

        const done = !more;
        await db.query(
            `UPDATE whatsapp_campaigns
                SET last_run_at = NOW(), updated_at = NOW(), sent_count = ${SENT_COUNT},
                    round_started_at = CASE WHEN $2 THEN NULL ELSE round_started_at END,
                    status = CASE WHEN $2 AND type = 'one_off' THEN 'completed' ELSE status END,
                    next_run_at = CASE WHEN $2 AND type = 'recurring' AND (next_run_at IS NULL OR next_run_at <= NOW())
                                       THEN $3::timestamptz ELSE next_run_at END
              WHERE id = $1`,
            [c.id, done, computeNextRun(c.recurrence, new Date())],
        );
        return { sent, failed, more, ...skipped };
    } finally {
        running.delete(campaign.id);
    }
};

/**
 * Meta took the message and later reported it undelivered. Correct the send,
 * and the campaign's count with it. Never throws: the webhook must answer 200.
 */
export const markCampaignSendFailed = async (wamid: string, reason: string): Promise<void> => {
    if (!wamid) return;
    try {
        const r = await db.query(
            `UPDATE whatsapp_campaign_sends SET status = 'failed', error = $2
              WHERE whatsapp_message_id = $1 AND status = 'sent' RETURNING campaign_id`,
            [wamid, reason.slice(0, 300)],
        );
        if (r.rowCount) await db.query(`UPDATE whatsapp_campaigns SET sent_count = ${SENT_COUNT} WHERE id = $1`, [r.rows[0].campaign_id]);
    } catch (e: any) {
        console.warn('[wa-campaign] could not record a failed delivery:', e.message);
    }
};

// ── Scheduler entry point (called from index.ts on an interval) ───────────────

export const runDueCampaigns = async (): Promise<number> => {
    const now = Date.now();
    let processed = 0;
    let rows: CampaignRow[] = [];
    try {
        rows = (await db.query(`SELECT * FROM whatsapp_campaigns WHERE status IN ('scheduled','active')`)).rows;
    } catch (e: any) {
        // Table may not exist on an un-migrated deployment — skip quietly.
        console.warn('[wa-campaign] scheduler skipped:', e.message);
        return 0;
    }

    for (const c of rows) {
        try {
            let due = false;
            if (c.type === 'one_off' && c.status === 'scheduled') {
                due = !!c.round_started_at || (!!c.scheduled_at && new Date(c.scheduled_at).getTime() <= now);
            } else if (c.type === 'recurring' && c.status === 'active') {
                due = !!c.round_started_at || !c.next_run_at || new Date(c.next_run_at).getTime() <= now;
            } else if (c.type === 'trigger' && c.status === 'active') {
                due = !c.last_run_at || (now - new Date(c.last_run_at).getTime()) > TRIGGER_MIN_GAP_MS;
            }
            if (!due) continue;
            if (!(await isStoreSendable(c.store_id))) continue; // not connected/entitled — leave for later

            if (!(await runCampaign(c))) continue; // still sending from an earlier tick
            processed++;
        } catch (err: any) {
            console.error(`[wa-campaign] run error for ${c.id}:`, err.message);
        }
    }
    if (processed > 0) console.log(`[wa-campaign] processed ${processed} campaign(s).`);
    return processed;
};

// ── CRUD (used by the controller) ─────────────────────────────────────────────

export const listCampaigns = async (storeId: string): Promise<any[]> => {
    const r = await db.query('SELECT * FROM whatsapp_campaigns WHERE store_id = $1 ORDER BY created_at DESC', [storeId]);
    return r.rows;
};

export const createCampaign = async (storeId: string, userId: string | undefined, body: any): Promise<any> => {
    const type: CampaignType = ['one_off', 'recurring', 'trigger'].includes(body.type) ? body.type : 'one_off';
    const id = generateId('wacmp');

    // Initial status + scheduling per type.
    let status = 'scheduled';
    let scheduledAt: Date | null = body.scheduledAt ? new Date(body.scheduledAt) : null;
    let nextRun: Date | null = null;
    if (type === 'one_off') { status = 'scheduled'; if (!scheduledAt) scheduledAt = new Date(); }
    else if (type === 'recurring') { status = 'active'; nextRun = scheduledAt || new Date(); }
    else { status = 'active'; } // trigger

    const r = await db.query(
        `INSERT INTO whatsapp_campaigns
          (id, store_id, name, type, status, segment, segment_params, message_mode, message_text,
           template_name, template_lang, template_params, scheduled_at, recurrence, trigger_event, trigger_params,
           next_run_at, created_by, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,NOW(),NOW())
         RETURNING *`,
        [
            id, storeId, (body.name || 'Untitled campaign').slice(0, 120), type, status,
            body.segment || 'all', body.segmentParams ? JSON.stringify(body.segmentParams) : null,
            body.messageMode === 'template' ? 'template' : 'text', body.messageText || null,
            body.templateName || null, body.templateLang || 'en_US', body.templateParams ? JSON.stringify(body.templateParams) : null,
            scheduledAt, body.recurrence || null, body.triggerEvent || null, body.triggerParams ? JSON.stringify(body.triggerParams) : null,
            nextRun, userId || null,
        ],
    );
    return r.rows[0];
};

export const updateCampaignStatus = async (storeId: string, id: string, status: string): Promise<any | null> => {
    const allowed = ['active', 'paused', 'scheduled', 'cancelled'];
    if (!allowed.includes(status)) return null;
    const r = await db.query(
        'UPDATE whatsapp_campaigns SET status=$3, updated_at=NOW() WHERE id=$1 AND store_id=$2 RETURNING *',
        [id, storeId, status],
    );
    return r.rows[0] || null;
};

export const deleteCampaign = async (storeId: string, id: string): Promise<boolean> => {
    const r = await db.query('DELETE FROM whatsapp_campaigns WHERE id=$1 AND store_id=$2', [id, storeId]);
    return (r.rowCount || 0) > 0;
};

/** Send a campaign immediately (the "Run now" / "Send now" action). */
export const runCampaignNow = async (storeId: string, id: string): Promise<CampaignRunResult> => {
    const r = await db.query('SELECT * FROM whatsapp_campaigns WHERE id=$1 AND store_id=$2', [id, storeId]);
    const c: CampaignRow = r.rows[0];
    if (!c) throw new Error('Campaign not found.');
    if (!(await isStoreSendable(storeId))) throw new Error('WhatsApp isn\'t connected/enabled for this store.');
    const result = await runCampaign(c);
    if (!result) throw new Error('This campaign is already sending.');
    return result;
};

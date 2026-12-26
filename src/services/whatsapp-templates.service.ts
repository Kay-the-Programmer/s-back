/**
 * The message templates Meta has approved for a shop's own WhatsApp account.
 *
 * WhatsApp delivers a first message, or one sent more than 24 hours after the
 * customer last wrote, only as an approved template. Shops used to type the
 * template's name from memory, and a name Meta does not hold is refused. So
 * the list comes from Meta, and a new one can be sent for approval from here.
 */
import axios from 'axios';
import db from '../db_client';
import whatsAppService, { explainWhatsAppError, stripInvisible, WhatsAppConfig } from './whatsapp.service';

const graph = () => `https://graph.facebook.com/${process.env.WHATSAPP_GRAPH_API_VERSION || 'v21.0'}`;
const TIMEOUT = 15000;

export interface MetaTemplate {
    name: string;
    language: string;
    /** APPROVED, PENDING, REJECTED, PAUSED… exactly as Meta reports it. */
    status: string;
    category: string;
    body: string;
    /** How many {{n}} values the body needs. */
    params: number;
    /** Approved, and of a kind SalePilot can fill in (body values only). */
    sendable: boolean;
    /** Why it cannot be sent, in the shop's words. */
    reason: string | null;
}

/** An error whose message is meant for the shop. */
export class TemplateError extends Error {
    constructor(message: string, public status = 400, public code?: string) { super(message); }
}

const placeholders = (text: unknown): string[] =>
    [...new Set([...String(text ?? '').matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)].map(m => m[1]))];

/** One template as Meta returns it, reduced to what the send screens need. */
export const readTemplate = (t: any): MetaTemplate => {
    const parts: any[] = Array.isArray(t?.components) ? t.components : [];
    const part = (type: string) => parts.find(c => String(c?.type).toUpperCase() === type);
    const body = String(part('BODY')?.text ?? '');
    const vars = placeholders(body);
    const header = part('HEADER');
    const buttons: any[] = part('BUTTONS')?.buttons || [];
    const status = String(t?.status || '').toUpperCase();

    // Sends fill the body's numbered values and nothing else.
    const unsupported = vars.some(v => !/^\d+$/.test(v))
        || !!(header && (String(header.format || 'TEXT').toUpperCase() !== 'TEXT' || placeholders(header.text).length))
        || buttons.some(b => placeholders(b?.url).length || ['COPY_CODE', 'OTP', 'FLOW', 'CATALOG', 'MPM'].includes(String(b?.type).toUpperCase()))
        || !!part('CAROUSEL')
        || !body;

    const reason = status === 'APPROVED'
        ? (unsupported ? 'Uses pictures, links or named values that SalePilot cannot fill in yet.' : null)
        : ['PENDING', 'IN_APPEAL'].includes(status) ? 'Waiting for WhatsApp to approve it.'
            : status === 'REJECTED' ? `WhatsApp rejected it${t?.rejected_reason && t.rejected_reason !== 'NONE' ? ` (${String(t.rejected_reason).toLowerCase().replace(/_/g, ' ')})` : ''}.`
                : status === 'PAUSED' ? 'WhatsApp paused it because of customer feedback.'
                    : 'WhatsApp does not allow it to be sent.';

    return {
        name: String(t?.name || ''), language: String(t?.language || ''), status,
        category: String(t?.category || ''), body, params: vars.length,
        sendable: !reason, reason,
    };
};

/** What a shop typed, as Meta's create-template payload. */
export const buildTemplate = (input: any) => {
    const name = String(input?.name ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 512);
    const language = String(input?.language ?? '').trim() || 'en';
    const category = String(input?.category ?? '').toUpperCase();
    const text = String(input?.body ?? '').trim();
    if (!name) throw new TemplateError('Give the template a name.');
    if (!/^[A-Za-z]{2,3}(_[A-Za-z]{2,4})?$/.test(language)) throw new TemplateError('That language code is not valid. Use en for English.');
    if (!['UTILITY', 'MARKETING'].includes(category)) throw new TemplateError('Choose whether this is an offer or an update.');
    if (!text) throw new TemplateError('Write the message.');
    if (text.length > 1024) throw new TemplateError('The message is too long. WhatsApp allows 1,024 characters.');
    const vars = placeholders(text);
    if (vars.some((v, i) => v !== String(i + 1))) throw new TemplateError('Number the values in order: {{1}}, then {{2}}.');
    // Meta rejects these outright, with a message that does not say why.
    if (/^\{\{[^}]*\}\}/.test(text) || /\{\{[^}]*\}\}[\s.,!?]*$/.test(text)) {
        throw new TemplateError('WhatsApp does not accept a message that starts or ends with the customer\'s name. Add some words around it.');
    }
    const samples = Array.isArray(input?.samples) ? input.samples : [];
    const component: any = { type: 'BODY', text };
    if (vars.length) component.example = { body_text: [vars.map((_, i) => String(samples[i] ?? '').trim() || 'Mary')] };
    return { name, language, category, components: [component] };
};

const connected = async (storeId: string): Promise<WhatsAppConfig> => {
    const config = await whatsAppService.getStoreConfig(storeId);
    if (!config?.access_token || !config.phone_number_id) {
        throw new TemplateError('WhatsApp is not connected yet.', 409, 'NOT_CONNECTED');
    }
    return config;
};

const auth = (config: WhatsAppConfig) => ({ headers: { Authorization: `Bearer ${config.access_token}` }, timeout: TIMEOUT });

/**
 * The WhatsApp Business Account that holds the templates. The Connect screen
 * calls it optional, so it is often blank. The saved token knows which
 * accounts it was given; the right one owns this shop's number.
 */
const accountId = async (storeId: string, config: WhatsAppConfig): Promise<string> => {
    const saved = stripInvisible(config.business_account_id || '');
    if (saved) return saved;

    const { data } = await axios.get(`${graph()}/debug_token`, { ...auth(config), params: { input_token: config.access_token } })
        .catch(() => ({ data: null as any }));
    const ids: string[] = [...new Set<string>((data?.data?.granular_scopes || [])
        .filter((s: any) => /^whatsapp_business_/.test(s?.scope))
        .flatMap((s: any) => (s.target_ids || []).map(String)))];
    for (const id of ids) {
        const owned = await axios.get(`${graph()}/${id}/phone_numbers`, { ...auth(config), params: { fields: 'id', limit: 100 } })
            .then(r => (r.data?.data || []).some((p: any) => String(p.id) === config.phone_number_id))
            .catch(() => false);
        if (owned) {
            await whatsAppService.updateStoreConfig(storeId, { business_account_id: id });
            return id;
        }
    }
    throw new TemplateError(
        'SalePilot needs your WhatsApp Business Account ID to read your templates. Copy it from WhatsApp Manager into WhatsApp → Connect.',
        409, 'ACCOUNT_ID_NEEDED',
    );
};

const asTemplateError = (err: any): TemplateError => {
    if (err instanceof TemplateError) return err;
    const e = err?.response?.data?.error;
    if (!e) return new TemplateError('Could not reach WhatsApp. Try again in a moment.', 502);
    const code = Number(e.code);
    if (code === 10 || (code >= 200 && code < 300)) {
        return new TemplateError('Your access token cannot manage templates. Create one with the whatsapp_business_management permission and save it in WhatsApp → Connect.', 502, 'TOKEN_PERMISSION');
    }
    if (code === 100 && Number(e.error_subcode) === 33) {
        return new TemplateError('The Business Account ID saved in WhatsApp → Connect is not one your access token can open.', 502, 'ACCOUNT_ID_WRONG');
    }
    return new TemplateError(e.error_user_msg || explainWhatsAppError(code, e.message), 502);
};

export const listTemplates = async (storeId: string): Promise<MetaTemplate[]> => {
    try {
        const config = await connected(storeId);
        const id = await accountId(storeId, config);
        const { data } = await axios.get(`${graph()}/${id}/message_templates`, {
            ...auth(config),
            params: { fields: 'name,language,status,category,components,rejected_reason', limit: 200 },
        });
        return (data?.data || []).map(readTemplate)
            .sort((a: MetaTemplate, b: MetaTemplate) => Number(b.sendable) - Number(a.sendable) || a.name.localeCompare(b.name));
    } catch (err) { throw asTemplateError(err); }
};

export const submitTemplate = async (storeId: string, input: any): Promise<{ name: string; status: string }> => {
    const payload = buildTemplate(input);
    try {
        const config = await connected(storeId);
        const id = await accountId(storeId, config);
        const { data } = await axios.post(`${graph()}/${id}/message_templates`, payload, auth(config));
        return { name: payload.name, status: String(data?.status || 'PENDING') };
    } catch (err) { throw asTemplateError(err); }
};

/** Meta names the account in every signed delivery; keep it if none is saved. */
export const rememberAccountId = async (phoneNumberId: string, id: unknown): Promise<void> => {
    if (!phoneNumberId || !/^\d{5,}$/.test(String(id ?? ''))) return;
    await db.query(
        `UPDATE whatsapp_config SET business_account_id = $1
          WHERE phone_number_id = $2 AND COALESCE(business_account_id, '') = ''`,
        [String(id), stripInvisible(phoneNumberId)],
    ).catch((e: any) => console.warn('[whatsapp] could not save the business account id (non-fatal):', e.message));
};

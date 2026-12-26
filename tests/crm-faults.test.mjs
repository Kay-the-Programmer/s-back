/**
 * Six CRM faults, each held shut:
 *   - offers reach only customers who agreed, and STOP is honoured;
 *   - free text is not "sent" to people WhatsApp will not deliver to;
 *   - a campaign larger than one batch reaches everyone, once each;
 *   - automatic replies are off until chosen, and our errors are never texted;
 *   - customer figures cover the whole history, not the newest 1,000 sales;
 *   - a customer with a chat or a quote can be deleted.
 *
 * Needs a running API on the same database. Meta is stubbed: nothing is sent.
 *
 *   npm run build && node tests/crm-faults.test.mjs
 */
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { createRequire } from 'module';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';
process.env.DATABASE_URL = DATABASE_URL;
process.env.API_KEY = ''; // the AI must not be reachable from here

const require = createRequire(import.meta.url);
const wa = require('../dist/services/whatsapp.service.js').default;
const ai = require('../dist/services/whatsapp-ai.service.js').default;
const campaigns = require('../dist/services/whatsapp-campaign.service.js');
const { isStopMessage } = require('../dist/services/marketing-consent.js');
const { sendManualMessage } = require('../dist/controllers/whatsapp.controller.js');

const outbox = [];
wa.sendMessage = async (_store, to, data) => {
    outbox.push({ to, data });
    return { messages: [{ id: `wamid.${RUN}.${outbox.length}` }] };
};

const RUN = `crmfault-${Date.now()}`;
const PHONE_ID = String(Date.now());
const PASSWORD = 'crmfault-password-1';
const db = new pg.Client({ connectionString: DATABASE_URL });
await db.connect();

const results = [];
const check = (name, ok, detail = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${ok || detail === '' ? '' : ` | ${JSON.stringify(detail)}`}`); };

let token = '';
const req = async (method, path, body) => {
    const r = await fetch(API + path, {
        method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json().catch(() => null) };
};
const webhook = async value => {
    const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: { metadata: { phone_number_id: PHONE_ID }, ...value } }] }] });
    const sig = 'sha256=' + crypto.createHmac('sha256', 'app-secret').update(raw).digest('hex');
    return (await fetch(`${API}/whatsapp/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig }, body: raw })).status;
};
const inbound = (from, body) => webhook({ messages: [{ from, id: `in.${RUN}.${Math.random()}`, type: 'text', text: { body } }] });
const send = async body => {
    let status = 200, data;
    const res = { status(c) { status = c; return res; }, json(d) { data = d; return res; } };
    await sendManualMessage({ user: { id: RUN, name: 'T', role: 'admin', currentStoreId: RUN }, body }, res);
    return { status, data };
};
const addCustomer = async (id, phone, optIn, created = 'NOW()') => db.query(
    `INSERT INTO customers (id, name, phone, store_id, marketing_opt_in, created_at) VALUES ($1,$1,$2,$3,$4,${created})`, [id, phone, RUN, optIn]);
/** Far enough ahead that the running server's own scheduler leaves it to this test. */
const LATER = new Date(Date.now() + 864e5).toISOString();
const optedIn = async id => (await db.query('SELECT marketing_opt_in AS v FROM customers WHERE id = $1', [id])).rows[0].v;
const campaign = async id => (await db.query('SELECT * FROM whatsapp_campaigns WHERE id = $1', [id])).rows[0];

const run = async () => {
    await db.query(`INSERT INTO stores (id, name, status, subscription_status) VALUES ($1,$1,'active','active')`, [RUN]);
    await db.query(`INSERT INTO store_settings (store_id, name, tax_rate, currency, receipt_message, low_stock_threshold, sku_prefix, enable_store_credit, payment_methods, supplier_payment_methods)
        VALUES ($1,$1,16,'{}','',5,'T',TRUE,'[]','[]')`, [RUN]);
    await db.query(`INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified) VALUES ($1,$1,$2,$3,'admin',$1,TRUE)`,
        [RUN, `${RUN}@test.local`, await bcrypt.hash(PASSWORD, 10)]);
    token = (await req('POST', '/auth/login', { email: `${RUN}@test.local`, password: PASSWORD })).data?.token;
    check('signed in', !!token);

    // ── Automatic replies ──
    await req('PUT', '/whatsapp/config', { phone_number_id: PHONE_ID, access_token: 'tok', app_secret: 'app-secret', webhook_verify_token: RUN, is_enabled: true });
    check('a new connection does not answer customers by itself', (await req('GET', '/whatsapp/config')).data?.auto_reply_enabled === false);
    await req('PUT', '/whatsapp/config', { auto_reply_enabled: true });
    check('the shop can turn it on', (await req('GET', '/whatsapp/config')).data?.auto_reply_enabled === true);
    await req('PUT', '/whatsapp/config', { auto_reply_enabled: false });

    // ── Consent ──
    const made = await req('POST', '/customers', { name: 'Asked', phone: '0970000001', marketingOptIn: true });
    const yes = made.data.id;
    check('staff can record that a customer agreed', made.status === 201 && await optedIn(yes) === true, made);
    const no = (await req('POST', '/customers', { name: 'Not asked', phone: '0970000002' })).data.id;
    check('a customer nobody asked has not agreed', await optedIn(no) === false);
    await req('PUT', `/customers/${yes}`, { name: 'Asked Again' });
    check('an edit that does not mention consent leaves it alone', await optedIn(yes) === true);

    const template = { name: 'we_miss_you', language: 'en_US', params: ['Asked'] };
    let r = await send({ to: '0970000002', customerId: no, template, marketing: true });
    check('an offer to someone who has not agreed is refused', r.status === 403 && outbox.length === 0, r);
    r = await send({ to: '0970000002', customerId: no, message: 'Your order is ready' });
    check('free text to someone who has not written is refused, offer or not', r.status === 409 && outbox.length === 0, r);
    r = await send({ to: '0970000002', customerId: no, template });
    check('an ordinary message to them still goes', r.status === 200 && outbox.length === 1, r);
    r = await send({ to: '0970000001', customerId: yes, message: 'Sale on!', marketing: true });
    check('free text outside 24 hours is refused, not reported as sent', r.status === 409 && outbox.length === 1, r);
    r = await send({ to: '0970000001', customerId: yes, template, marketing: true });
    check('a template outside 24 hours goes', r.status === 200 && outbox.length === 2, r);
    r = await send({ to: '0979999999', customerId: yes, template, marketing: true });
    check("one customer's consent does not cover another number", r.status === 400 && outbox.length === 2, r);

    await inbound('260970000001', 'Hello, what time do you open?');
    r = await send({ to: '0970000001', customerId: yes, message: 'Sale on!', marketing: true });
    check('free text goes once they have written', r.status === 200, r);
    check('"Stop by at 5?" does not opt anyone out', !isStopMessage('Can I stop by at 5?') && isStopMessage(' STOP. ') && isStopMessage('unsubscribe'));
    await inbound('260970000001', 'Stop');
    check('STOP from the customer ends offers, whichever way the number is written', await optedIn(yes) === false);

    // ── Automatic replies: failures and who is asking ──
    const before = outbox.length;
    await ai.handleIncomingMessage(RUN, '260970000002', 'Where is my order?', 'none');
    check('a missing AI key is never texted to a customer', outbox.length === before);
    check('the assistant knows who is writing', await ai.findCustomerId(RUN, 'none', '260970000002') === no);

    // ── Figures ──
    const old = `${RUN}-old`;
    await addCustomer(old, '0970000003', true, `NOW() - INTERVAL '2 years'`);
    await db.query(
        `INSERT INTO sales (transaction_id, "timestamp", customer_id, total, subtotal, tax, discount, payment_status, amount_paid, store_id, fulfillment_status)
         VALUES ($1||'-s1', NOW() - INTERVAL '400 days', $1, 116, 100, 16, 0, 'unpaid', 0, $2, 'fulfilled'),
                ($1||'-s2', NOW() - INTERVAL '300 days', $1, 232, 200, 32, 0, 'paid', 232, $2, 'fulfilled'),
                ($1||'-s3', NOW() - INTERVAL '1 day', $1, 999, 999, 0, 0, 'paid', 0, $2, 'cancelled')`, [old, RUN]);
    await db.query(
        `INSERT INTO sales (transaction_id, "timestamp", total, subtotal, tax, discount, payment_status, amount_paid, store_id, fulfillment_status)
         SELECT $1||'-w'||g, NOW() - g * INTERVAL '1 minute', 10, 10, 0, 0, 'paid', 10, $1, 'fulfilled' FROM generate_series(1, 1005) g`, [RUN]);
    const listed = (await req('GET', '/sales')).data;
    check('(the plain sales list no longer holds this customer)', listed.length === 1000 && !listed.some(s => s.customerId === old && s.fulfillmentStatus !== 'cancelled'));
    const f = (await req('GET', '/crm/customer-figures')).data.customers.find(c => c.customerId === old);
    check('their spend, orders and last visit are still right', f?.totalSpend === 300 && f.orderCount === 2 && Date.now() - new Date(f.lastPurchase) > 299 * 864e5, f);
    const own = (await req('GET', `/sales?customerId=${old}`)).data;
    check('and their old unpaid invoice can still be found', own.some(s => s.transactionId === `${old}-s1` && s.paymentStatus === 'unpaid'));

    // ── Campaigns ──
    await db.query(
        `INSERT INTO customers (id, name, phone, store_id, marketing_opt_in) SELECT $1||'-c'||g, 'Bulk '||g, '0971'||LPAD(g::text, 6, '0'), $1, TRUE FROM generate_series(1, 260) g`, [RUN]);
    const blast = await campaigns.createCampaign(RUN, RUN, { name: 'Blast', type: 'one_off', scheduledAt: LATER, segment: 'all', messageMode: 'template', templateName: 'promo' });
    outbox.length = 0;
    // Either call may get there first; exactly one must.
    const both = await Promise.allSettled([campaigns.runCampaignNow(RUN, blast.id), campaigns.runCampaignNow(RUN, blast.id)]);
    const first = both.find(x => x.status === 'fulfilled'), clash = both.find(x => x.status === 'rejected');
    check('starting it twice at once sends one batch', first?.value.sent === 250 && !!clash && outbox.length === 250, [both, outbox.length]);
    check('it says who was left out', first.value.noConsent === 2 && first.value.more === true, first.value);
    check('and is not called completed while people are waiting', (await campaign(blast.id)).status === 'scheduled');
    await campaigns.runDueCampaigns();
    const done = await campaign(blast.id);
    check('the next tick reaches the rest, once each', done.status === 'completed' && outbox.length === 261 && new Set(outbox.map(m => m.to)).size === 261, [done.status, outbox.length]);
    check('nobody who said no was messaged', !outbox.some(m => /97000000[12]$/.test(m.to)));
    const wamid = (await db.query(`SELECT whatsapp_message_id AS id FROM whatsapp_campaign_sends WHERE campaign_id = $1 LIMIT 1`, [blast.id])).rows[0].id;
    for (let i = 0; i < 2; i++) await webhook({ statuses: [{ id: wamid, status: 'failed', errors: [{ code: 131026 }] }] });
    check('a message Meta later could not deliver is taken off "sent", once', (await campaign(blast.id)).sent_count === 260);

    await db.query(`UPDATE customers SET marketing_opt_in = (id = $2) WHERE store_id = $1`, [RUN, old]);
    outbox.length = 0;
    const text = await campaigns.createCampaign(RUN, RUN, { name: 'Text', type: 'one_off', scheduledAt: LATER, segment: 'all', messageMode: 'text', messageText: 'Hi [Name]' });
    const t = await campaigns.runCampaignNow(RUN, text.id);
    check('a text campaign leaves out people outside 24 hours and says so', t.sent === 0 && t.windowClosed === 1 && outbox.length === 0, t);

    const weekly = await campaigns.createCampaign(RUN, RUN, { name: 'Weekly', type: 'recurring', recurrence: 'weekly', segment: 'all', messageMode: 'template', templateName: 'promo' });
    await campaigns.runDueCampaigns(); await campaigns.runDueCampaigns();
    check('a weekly campaign sends once and waits a week', outbox.length === 1 && new Date((await campaign(weekly.id)).next_run_at) - Date.now() > 6 * 864e5, outbox.length);
    await db.query(`UPDATE whatsapp_campaigns SET next_run_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [weekly.id]);
    await campaigns.runDueCampaigns();
    check('and sends again when the week is up', outbox.length === 2, outbox.length);

    outbox.length = 0;
    const sent = {};
    for (const [event, days] of [['winback', 60], ['welcome', 1000], ['post_purchase', 1000]]) {
        const c = await campaigns.createCampaign(RUN, RUN, { name: event, type: 'trigger', triggerEvent: event, triggerParams: { days }, messageMode: 'template', templateName: 'promo' });
        sent[event] = [(await campaigns.runCampaignNow(RUN, c.id)).sent, (await campaigns.runCampaignNow(RUN, c.id)).sent];
    }
    check('each automation messages a customer once', Object.values(sent).every(([a, b]) => a === 1 && b === 0), sent);
    const segs = {};
    for (const [segment, segmentParams] of [['inactive', { days: 60 }], ['vip', { minSpend: 300 }], ['new', { days: 14 }]]) {
        const c = await campaigns.createCampaign(RUN, RUN, { name: segment, type: 'one_off', scheduledAt: LATER, segment, segmentParams, messageMode: 'template', templateName: 'promo' });
        segs[segment] = (await campaigns.runCampaignNow(RUN, c.id)).sent;
    }
    check('groups ignore cancelled sales', segs.inactive === 1 && segs.vip === 1 && segs.new === 0, segs);

    // ── Delete ──
    await db.query(`INSERT INTO sales_documents (id, store_id, doc_type, number, customer_id, customer_name, issue_date, created_by) VALUES ($1||'-q',$1,'quotation','Q-1',$2,'Not asked',NOW(),$1)`, [RUN, no]);
    const chat = (await db.query('SELECT id FROM whatsapp_conversations WHERE customer_id = $1', [no])).rows[0]?.id;
    r = await req('DELETE', `/customers/${no}`);
    check('a customer with a chat and a quote can be deleted', !!chat && r.status === 200, r);
    const kept = await db.query(`SELECT (SELECT customer_name FROM sales_documents WHERE id = $1||'-q') AS quote, (SELECT customer_phone FROM whatsapp_conversations WHERE id = $2) AS chat`, [RUN, chat]);
    check('the quote and the chat stay on record', kept.rows[0].quote === 'Not asked' && !!kept.rows[0].chat, kept.rows[0]);
    r = await req('DELETE', `/customers/${old}`);
    check('one with sales is still refused, in plain words', r.status === 400 && /sales on record/.test(r.data.message), r);
};

let crashed = false;
await run().catch(e => { crashed = true; console.error(e); });
const cleanup = async () => {
    await db.query('UPDATE users SET current_store_id = NULL WHERE id = $1', [RUN]);
    for (const t of ['whatsapp_campaign_sends', 'whatsapp_campaigns', 'whatsapp_messages', 'whatsapp_conversations', 'whatsapp_config', 'sales_documents', 'sales', 'customers', 'accounts', 'store_settings']) {
        await db.query(`DELETE FROM ${t} WHERE store_id = $1`, [RUN]);
    }
    await db.query('DELETE FROM notifications WHERE user_id = $1', [RUN]);
    await db.query('DELETE FROM audit_logs WHERE user_id = $1', [RUN]);
    await db.query('DELETE FROM stores WHERE id = $1', [RUN]);
    await db.query('DELETE FROM users WHERE id = $1', [RUN]);
};
await cleanup().catch(e => console.error('cleanup:', e.message));
await db.end();
console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(crashed || results.includes(false) ? 1 : 0);

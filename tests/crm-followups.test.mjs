/**
 * Debt reminders, the full customer profile, follow-ups, tags and complaints.
 *
 * Needs a running API on the same database. SMS and WhatsApp are stubbed:
 * nothing is sent.
 *
 *   npm run build && node tests/crm-followups.test.mjs
 */
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { createRequire } from 'module';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
process.env.DATABASE_URL ||= 'postgresql://postgres:password@localhost:5432/salepilot';
process.env.AT_API_KEY = 'stub';
process.env.AT_USERNAME = 'stub';

const require = createRequire(import.meta.url);
const { smsService } = require('../dist/services/sms.service.js');
const wa = require('../dist/services/whatsapp.service.js').default;
const debt = require('../dist/services/debt-reminder.service.js');
const { runFollowUpNotices } = require('../dist/services/followup-notice.service.js');
const { optOutByPhone } = require('../dist/services/marketing-consent.js');
const { creditVerifiedCollection } = require('../dist/services/lenco-credit.js');

const RUN = `crmfollow-${Date.now()}`;
const OTHER = `${RUN}-other`;
const PHONE_ID = String(Date.now());
const PASSWORD = 'crmfollow-password-1';
const outbox = [];
let smsBroken = false, onSms = null;
smsService.sendSms = async (to, message) => {
    await onSms?.(to);
    if (smsBroken) throw new Error('Provider down');
    outbox.push({ to, message });
    return { message: 'Sent', recipients: [{ number: to, status: 'Success', messageId: `at-${outbox.length}`, cost: 'ZMW 0.2' }] };
};
wa.sendMessage = async (_s, to, data) => { outbox.push({ to, data }); return { messages: [{ id: `wamid.${RUN}.${outbox.length}` }] }; };

const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
await db.query(`SET TIME ZONE 'Africa/Lusaka'`);

const results = [];
const check = (name, ok, detail = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${ok || detail === '' ? '' : ` | ${JSON.stringify(detail)}`}`); };
const tokens = {};
const req = async (who, method, path, body) => {
    const r = await fetch(API + path, {
        method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens[who]}` }, body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json().catch(() => null) };
};
/** 10:00 in Lusaka, `n` days from today. */
const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lusaka' }).format(new Date());
const at = (n, time = '10:00') => new Date(Date.parse(`${TODAY}T${time}:00+02:00`) + n * 864e5);
const day = n => at(n).toISOString().slice(0, 10);

const sale = (id, customer, o = {}) => db.query(
    `INSERT INTO sales (transaction_id, "timestamp", customer_id, total, subtotal, tax, discount, payment_status, amount_paid, due_date, store_id, fulfillment_status, channel)
     VALUES ($1, $2, $3, $4, $4, 0, 0, $5, $6, $7, $8, $9, $10)`,
    [`${RUN}-${id}`, o.on ?? at(-1), customer, o.total ?? 100, o.paid ? 'partially_paid' : (o.status ?? 'unpaid'), o.paid ?? 0, o.due ?? null, RUN, o.fulfil ?? 'fulfilled', o.channel ?? 'pos']);
const cust = async (id, name, phone) => { await db.query('INSERT INTO customers (id, name, phone, store_id) VALUES ($1,$2,$3,$4)', [`${RUN}-${id}`, name, phone, RUN]); return `${RUN}-${id}`; };
const run = async (n, time) => { outbox.length = 0; await debt.runDebtReminders(at(n, time)); return outbox.map(m => m.to); };

const tests = async () => {
    const hash = await bcrypt.hash(PASSWORD, 8);
    for (const s of [RUN, OTHER]) {
        await db.query(`INSERT INTO stores (id, name, status, subscription_status, subscription_plan) VALUES ($1,$1,'active','active','branches')`, [s]);
        await db.query(`INSERT INTO store_settings (store_id, name, sms_display_name, tax_rate, currency, low_stock_threshold, enable_store_credit)
            VALUES ($1,$1,'Kay Hardware',16,'{"symbol":"K","position":"before"}',5,TRUE)`, [s]);
    }
    for (const [who, role, store] of [['owner', 'admin', RUN], ['staff', 'staff', RUN], ['stock', 'inventory_manager', RUN], ['other', 'admin', OTHER]]) {
        await db.query(`INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified) VALUES ($1,$2,$3,$4,$5,$6,TRUE)`,
            [`${RUN}-${who}`, who, `${RUN}-${who}@test.local`, hash, role, store]);
        tokens[who] = (await req(who, 'POST', '/auth/login', { email: `${RUN}-${who}@test.local`, password: PASSWORD })).data?.token;
    }
    check('signed in', Object.values(tokens).every(Boolean));

    // ── Debt reminders ──
    const late = await cust('late', 'Mary Banda', '0970000001');
    const soon = await cust('soon', 'Soon Due', '0970000002');
    const nodate = await cust('nodate', 'No Date', '0970000003');
    const returned = await cust('ret', 'Returned Goods', '0970000004');
    const nophone = await cust('nophone', 'No Phone', '');
    const online = await cust('online', 'Online Order', '0970000005');
    await sale('l1', late, { total: 150, paid: 30, due: day(-3) });
    await sale('l2', late, { total: 80, due: day(-1) });
    await sale('l3', late, { total: 999, due: day(-9), fulfil: 'cancelled' });
    await sale('l4', late, { total: 500, due: day(20) });
    await sale('s1', soon, { total: 60, due: day(2) });
    await sale('n1', nodate, { total: 40, on: at(-31) });
    await sale('r1', returned, { total: 200, due: day(-5) });
    await db.query(`INSERT INTO returns (id, original_sale_id, "timestamp", refund_amount, refund_method, store_id) VALUES ($1,$2,NOW(),200,'on_account',$3)`, [`${RUN}-ret1`, `${RUN}-r1`, RUN]);
    await sale('p1', nophone, { total: 70, due: day(-2) });
    await sale('o1', online, { total: 90, channel: 'online', fulfil: 'pending', due: day(-2) });

    check('reminders are off until chosen, and nothing goes out', (await req('owner', 'GET', '/crm/debt-reminders/settings')).data?.enabled === false && (await run(0)).length === 0);
    let r = await req('owner', 'POST', '/crm/debt-reminders/preview', {});
    check('the preview names who would be asked, and for how much', r.data?.count === 3 && r.data.total === 300 && r.data.noPhone === 1
        && r.data.customers.find(c => c.customerId === late)?.amount === 200, r);
    check('goods returned on account are not chased', !r.data.customers.some(c => c.customerId === returned));
    await sale('r2', returned, { total: 100, paid: 20, due: day(5) });
    await db.query(`INSERT INTO returns (id, original_sale_id, "timestamp", refund_amount, refund_method, store_id) VALUES ($1,$3,NOW(),30,'on_account',$4),($2,$3,NOW(),10,'cash',$4)`, [`${RUN}-ret2`, `${RUN}-ret3`, `${RUN}-r2`, RUN]);
    const theirSales = (await req('staff', 'GET', `/sales?customerId=${returned}`)).data;
    const left = id => { const s = theirSales.find(x => x.transactionId === `${RUN}-${id}`); return Number(s.total) - Number(s.amountPaid) - Number(s.returnedOnAccount); };
    check('the sales list says what came off the debt, so a profile can too', left('r1') === 0 && left('r2') === 50, theirSales);
    check('nor an online order still waiting to be handed over', !r.data.customers.some(c => c.customerId === online));
    check('the preview shows the wording', /^Kay Hardware: Hi Mary, a friendly reminder that K200\.00 was due on /.test(r.data.sampleText), r.data.sampleText);
    r = await req('staff', 'PUT', '/crm/debt-reminders/settings', { enabled: true });
    check('staff cannot turn them on', r.status === 403);
    r = await req('owner', 'PUT', '/crm/debt-reminders/settings', { enabled: true, channel: 'whatsapp', templateName: '' });
    check('a channel that cannot send is refused in plain words', r.status === 400 && /template/.test(r.data.message), r);
    await db.query(`INSERT INTO debt_reminder_settings (store_id, enabled) VALUES ($1, TRUE)`, [RUN]);
    r = await req('owner', 'PUT', '/crm/debt-reminders/settings', { repeatDays: 0, sendHour: 23, maxReminders: 2 });
    check('settings are kept within sane limits', r.data?.repeatDays === 1 && r.data.sendHour === 17 && r.data.maxReminders === 2, r);
    await req('owner', 'PUT', '/crm/debt-reminders/settings', { repeatDays: 7, sendHour: 9 });

    check('nothing before the chosen hour', (await run(0, '08:30')).length === 0);
    check('nothing in the evening', (await run(0, '19:00')).length === 0);
    onSms = to => (to === '0970000003' ? null : db.query(`UPDATE sales SET payment_status = 'paid', amount_paid = total WHERE transaction_id = $1`, [`${RUN}-s1`]));
    const first = await run(0);
    onSms = null;
    check('one message each, for everything overdue', first.length === 2 && outbox.filter(m => m.to === '0970000001').length === 1
        && outbox.some(m => /Hi Mary, .*K200\.00 was due on/.test(m.message)), outbox);
    check('somebody who paid while the list was going out is not asked', !first.includes('0970000002'));
    check('it is in their message history', (await db.query(`SELECT 1 FROM sms_messages WHERE customer_id = $1 AND status = 'Success'`, [late])).rowCount === 1);
    check('running again the same day sends nothing', (await run(0, '15:00')).length === 0);
    check('nor the next day', (await run(1)).length === 0);
    check('a week later they are asked again', (await run(7)).includes('0970000001'));
    check('and after the chosen number of reminders it stops', !(await run(14)).includes('0970000001'));
    check('until a newer invoice falls due', (await run(21)).includes('0970000001') && /K700\.00/.test(outbox.find(m => m.to === '0970000001').message), outbox);

    const both = await cust('both', 'Two Servers', '0970000006');
    await sale('b1', both, { due: day(-1) });
    await db.query(`INSERT INTO debt_reminders (id, store_id, customer_id, customer_name, phone, stage, sale_ids, amount, channel, sent_on) VALUES ($1,$2,$3,'x','x','due',$4,100,'sms',$5)`,
        [`${RUN}-claim`, RUN, both, [`${RUN}-b1`], day(22)]);
    check('a customer another server has claimed is left alone', !(await run(22)).includes('0970000006'));

    const pause = await cust('pause', 'Paused', '0970000007');
    await sale('pa1', pause, { due: day(-1) });
    check('staff cannot pause reminders', (await req('staff', 'PATCH', `/crm/customers/${pause}`, { debtRemindersPaused: true })).status === 403);
    await req('owner', 'PATCH', `/crm/customers/${pause}`, { debtRemindersPaused: true });
    check('a paused customer is not asked', !(await run(23)).includes('0970000007'));
    await req('owner', 'PATCH', `/crm/customers/${pause}`, { debtRemindersPaused: false });
    await optOutByPhone(RUN, '+260970000007');
    check('replying STOP pauses them too', (await db.query('SELECT debt_reminders_paused AS p FROM customers WHERE id = $1', [pause])).rows[0].p === true);

    const flaky = await cust('flaky', 'Flaky', '0970000008');
    await sale('f1', flaky, { due: day(-1) });
    smsBroken = true;
    for (const n of [24, 25, 26, 27]) await run(n);
    smsBroken = false;
    const fails = await db.query(`SELECT status, error FROM debt_reminders WHERE customer_id = $1`, [flaky]);
    check('a failure is recorded and retried, but not forever', fails.rowCount === 3 && fails.rows.every(x => x.status === 'failed' && x.error === 'Provider down'), fails.rows);
    check('and tried again once it has rested', (await run(45)).includes('0970000008'));

    const waCust = await cust('wa', 'Wa Person', '0970000009');
    await sale('w1', waCust, { due: day(50) });
    await req('owner', 'PUT', '/whatsapp/config', { phone_number_id: PHONE_ID, access_token: 'tok', app_secret: 'app-secret', webhook_verify_token: RUN, is_enabled: true });
    r = await req('owner', 'PUT', '/crm/debt-reminders/settings', { enabled: true, channel: 'whatsapp', templateName: 'debt_reminder' });
    check('WhatsApp can be chosen once connected', r.status === 200 && r.data.problem === null, r);
    await run(48);
    const params = outbox.find(m => m.data && /970000009$/.test(m.to))?.data.template;
    check('the gentle one goes before the due date, as a template', params?.name === 'debt_reminder' && params.components[0].parameters.map(p => p.text)[1] === 'K100.00'
        && /^is due on/.test(params.components[0].parameters[2].text), params);
    await run(49);
    check('only once', !outbox.some(m => /970000009$/.test(m.to)));
    const wamid = (await db.query('SELECT whatsapp_message_id AS id FROM debt_reminders WHERE customer_id = $1', [waCust])).rows[0].id;
    const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: { metadata: { phone_number_id: PHONE_ID }, statuses: [{ id: wamid, status: 'failed', errors: [{ code: 131026 }] }] } }] }] });
    await fetch(`${API}/whatsapp/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + crypto.createHmac('sha256', 'app-secret').update(raw).digest('hex') }, body: raw });
    r = await req('owner', 'GET', `/crm/debt-reminders?customerId=${waCust}`);
    check('one WhatsApp could not deliver is shown as failed, with why', r.data?.[0]?.status === 'failed' && /not on WhatsApp/.test(r.data[0].error), r.data);
    await db.query(`UPDATE stores SET status = 'suspended' WHERE id = $1`, [RUN]);
    check('a suspended shop sends nothing', (await run(80)).length === 0);
    await db.query(`UPDATE stores SET status = 'active' WHERE id = $1`, [RUN]);

    // ── Receiving a payment after goods came back on account ──
    const payer = await cust('payer', 'Paying Customer', '0970000011');
    await db.query('UPDATE customers SET account_balance = 150 WHERE id = $1', [payer]);
    await sale('y1', payer, { total: 90, due: day(-6) });
    await sale('y2', payer, { total: 200, due: day(-4) });
    const back = (id, on, amount, method) => db.query(`INSERT INTO returns (id, original_sale_id, "timestamp", refund_amount, refund_method, store_id) VALUES ($1,$2,NOW(),$3,$4,$5)`, [`${RUN}-${id}`, `${RUN}-${on}`, amount, method, RUN]);
    await back('b1', 'y1', 90, 'on_account'); await back('b2', 'y2', 50, 'accounts_receivable');
    const payNow = amount => req('owner', 'POST', `/customers/${payer}/payments`, { amount, method: 'Cash' });
    r = await payNow(290);
    check('more than they owe after the return is refused, naming the right figure', r.status === 400 && /150\.00/.test(r.data.message), r);
    r = await payNow(100);
    check('a part payment skips the invoice that came back whole', r.status === 200 && r.data.applied.length === 1 && r.data.applied[0].saleId === `${RUN}-y2` && r.data.remainingOwed === 50, r);
    // Held as a return holds it: the payment must wait, then see the return.
    await db.query('BEGIN');
    await db.query('SELECT 1 FROM sales WHERE transaction_id = $1 FOR UPDATE', [`${RUN}-y2`]);
    const racing = payNow(50);
    await new Promise(done => setTimeout(done, 700));
    await back('b3', 'y2', 20, 'on_account');
    await db.query('COMMIT');
    r = await racing;
    check('a payment that meets a return half way through counts it', r.status === 400 && /30\.00/.test(r.data.message), r);
    await db.query('UPDATE customers SET account_balance = account_balance - 20 WHERE id = $1', [payer]);
    r = await payNow(30);
    const settled = (await db.query('SELECT s.payment_status, s.amount_paid::float8 AS paid, c.account_balance::float8 AS balance FROM sales s JOIN customers c ON c.id = s.customer_id WHERE s.transaction_id = $1', [`${RUN}-y2`])).rows[0];
    check('paying the rest closes the invoice and leaves their balance at nothing', r.status === 200 && settled.payment_status === 'paid' && settled.paid === 130 && settled.balance === 0, [r, settled]);
    check('and there is nothing left to take', (await payNow(1)).status === 400);

    // ── One invoice at a time, and mobile money Lenco has confirmed ──
    await db.query('UPDATE customers SET account_balance = 220 WHERE id = $1', [payer]);
    await sale('z1', payer, { total: 200 }); await back('c1', 'z1', 50, 'on_account');
    await sale('z2', payer, { total: 100 }); await back('c2', 'z2', 30, 'on_account');
    const invoice = async id => (await db.query('SELECT payment_status AS st, amount_paid::float8 AS paid FROM sales WHERE transaction_id = $1', [`${RUN}-${id}`])).rows[0];
    const payOne = (id, amount) => req('owner', 'POST', `/sales/${RUN}-${id}/payments`, { amount, method: 'Cash' });
    r = await payOne('z1', 200);
    check('Record Payment refuses the figure from before the return', r.status === 400 && /150\.00/.test(r.data.message), r);
    r = await payOne('z1', 150);
    check('and closes the invoice at the right one', r.status === 200 && (await invoice('z1')).st === 'paid', r);
    check('a second payment on it is refused', (await payOne('z1', 1)).status === 400);
    const lenco = async (id, amount) => {
        const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL }); const c = await pool.connect();
        try { await c.query('BEGIN'); const out = await creditVerifiedCollection(c, { storeId: RUN, saleId: `${RUN}-${id}`, amount, reference: `${RUN}-${id}-${amount}` }); await c.query('COMMIT'); return out; }
        finally { c.release(); await pool.end(); }
    };
    r = await lenco('z2', 20);
    check('confirmed mobile money counts toward what is really owed', r.credited === 20 && r.paymentStatus === 'partially_paid', r);
    r = await lenco('z2', 80);
    check('never past it, and the invoice closes', r.credited === 50 && r.paymentStatus === 'paid' && (await invoice('z2')).paid === 70, r);
    check('the same notice again credits nothing', (await lenco('z2', 80)).credited === 0);
    check('and their balance ends at nothing', (await db.query('SELECT account_balance::float8 AS b FROM customers WHERE id = $1', [payer])).rows[0].b === 0);

    // ── Tags ──
    r = await req('staff', 'PATCH', `/crm/customers/${late}`, { tags: ['Builder', ' builder ', 'Lusaka  West', ''] });
    check('tags are tidied and not repeated', JSON.stringify(r.data?.tags) === '["Builder","Lusaka West"]', r);
    check('they come back with the customer list', (await req('staff', 'GET', '/customers')).data.find(c => c.id === late)?.tags?.length === 2);
    await req('owner', 'PUT', `/customers/${late}`, { name: 'Mary Banda' });
    check('and survive an ordinary edit', (await db.query('SELECT tags FROM customers WHERE id = $1', [late])).rows[0].tags.length === 2);

    // ── Follow-ups ──
    r = await req('staff', 'POST', '/crm/tasks', { customerId: late, title: 'Call about the roof sheets', dueOn: day(0), assignedTo: `${RUN}-staff` });
    const task = r.data;
    check('staff can add a follow-up for somebody on the team', r.status === 201 && task.dueOn === day(0) && task.assignedName === 'staff' && task.customerName === 'Mary Banda', r);
    check('not for somebody outside it', (await req('staff', 'POST', '/crm/tasks', { customerId: late, title: 'x', assignedTo: `${RUN}-other` })).status === 400);
    check('nor without saying what', (await req('staff', 'POST', '/crm/tasks', { customerId: late, title: ' ' })).status === 400);
    check('nor with a date that is not one', (await req('staff', 'POST', '/crm/tasks', { customerId: late, title: 'x', dueOn: 'soon' })).status === 400);
    await runFollowUpNotices(at(0, '07:00'));
    const notice = () => db.query(`SELECT message, link FROM notifications WHERE store_id = $1 AND reference_id LIKE 'followups:%'`, [RUN]);
    check('no notice before the morning', (await notice()).rowCount === 0);
    await runFollowUpNotices(at(0)); await runFollowUpNotices(at(0, '12:00'));
    const n = await notice();
    check('one notice on the day it is due', n.rowCount === 1 && n.rows[0].message === 'Call about the roof sheets' && n.rows[0].link === '/crm/followups', n.rows);
    r = await req('staff', 'PATCH', `/crm/tasks/${task.id}`, { status: 'done' });
    check('marking it done records who and when', r.data?.status === 'done' && r.data.doneByName === 'staff' && !!r.data.doneAt && r.data.title === task.title, r);
    check('it leaves the open list', (await req('staff', 'GET', '/crm/tasks')).data.length === 0 && (await req('staff', 'GET', '/crm/tasks?status=done')).data.length === 1);
    r = await req('staff', 'PATCH', `/crm/tasks/${task.id}`, { status: 'open' });
    check('and can be reopened', r.data?.status === 'open' && r.data.doneAt === null, r);

    // ── Complaints ──
    r = await req('staff', 'POST', '/crm/complaints', { customerId: late, details: 'Paint was the wrong colour' });
    const complaint = r.data;
    check('a complaint can be logged', r.status === 201 && complaint.status === 'open' && complaint.createdByName === 'staff', r);
    check('resolving needs a word on how', (await req('staff', 'PATCH', `/crm/complaints/${complaint.id}`, { status: 'resolved' })).status === 400);
    r = await req('staff', 'PATCH', `/crm/complaints/${complaint.id}`, { status: 'resolved', resolution: 'Swapped the tin' });
    check('and keeps it', r.data?.status === 'resolved' && r.data.resolution === 'Swapped the tin' && !!r.data.resolvedAt, r);

    // ── Profile ──
    await db.query(`INSERT INTO products (id, name, sku, price, stock, store_id, status) VALUES ($1,'Room night',$1,300,0,$2,'active')`, [`${RUN}-night`, RUN]);
    await db.query(`INSERT INTO rooms (id, store_id, name, room_type, product_id, rate) VALUES ($1,$2,'Room 1','Double',$3,300)`, [`${RUN}-room`, RUN, `${RUN}-night`]);
    await db.query(`INSERT INTO room_bookings (id, store_id, room_id, product_id, room_name, guest_name, guest_phone, check_in, check_out, rate, status, created_by, created_by_name)
        VALUES ($1,$2,$3,$4,'Room 1','Mary','260970000001',$5,$6,300,'checked_out',$2,'x')`, [`${RUN}-bk`, RUN, `${RUN}-room`, `${RUN}-night`, day(-6), day(-4)]);
    const doc = (id, customer, phone) => db.query(`INSERT INTO sales_documents (id, store_id, doc_type, number, customer_id, customer_name, customer_phone, issue_date, created_by, total) VALUES ($1,$2,'quotation',$1,$3,'x',$4,NOW(),$2,75)`, [`${RUN}-${id}`, RUN, customer, phone]);
    await doc('q1', late, null); await doc('q2', null, '+260 970 000 001'); await doc('q3', soon, '0970000001');
    await db.query(`INSERT INTO member_rewards (id, store_id, customer_id, code, kind, label, discount_percent, status, issued_at, expires_at) VALUES ($1,$2,$3,$1,'manual','10% off',10,'issued',NOW() - INTERVAL '9 days',NOW() - INTERVAL '1 day')`, [`${RUN}-rw`, RUN, late]);
    r = await req('staff', 'GET', `/crm/customers/${late}/profile`);
    const p = r.data;
    check('the profile answers', r.status === 200 && ['bookings', 'documents', 'orders', 'rewards', 'reminders', 'tasks', 'complaints'].every(k => Array.isArray(p[k])), r);
    check('quotes made for their number are theirs; another customer\'s are not', p.documents?.map(d => d.id).sort().join() === [`${RUN}-q1`, `${RUN}-q2`].join(), p.documents);
    check('a stay booked under their number is theirs', p.bookings?.length === 1 && p.bookings[0].nights === 2 && p.bookings[0].checkIn === day(-6), p.bookings);
    check('a reward past its date reads as expired', p.rewards?.[0]?.status === 'expired', p.rewards);
    check('reminders, follow-ups and complaints are there', p.reminders?.length >= 3 && p.tasks?.length === 1 && p.complaints?.length === 1);
    check('an online order shows its progress', (await req('staff', 'GET', `/crm/customers/${online}/profile`)).data.orders?.[0]?.status === 'pending');
    await db.query('UPDATE customers SET phone = $2 WHERE id = $1', [nophone, '12']);
    check('a scrap of a number matches nobody else\'s papers', (await req('staff', 'GET', `/crm/customers/${nophone}/profile`)).data.documents.length === 0);

    // ── Walls ──
    const foreign = await Promise.all([
        req('other', 'GET', `/crm/customers/${late}/profile`), req('other', 'PATCH', `/crm/customers/${late}`, { tags: ['x'] }),
        req('other', 'PATCH', `/crm/tasks/${task.id}`, { status: 'done' }), req('other', 'DELETE', `/crm/tasks/${task.id}`),
        req('other', 'PATCH', `/crm/complaints/${complaint.id}`, { status: 'open' }), req('other', 'POST', '/crm/tasks', { customerId: late, title: 'x' }),
        req('other', 'POST', '/crm/complaints', { customerId: late, details: 'x' }),
    ]);
    check('another shop can reach none of it', foreign.every(x => x.status === 404), foreign.map(x => x.status));
    check('nor can a stock manager', (await Promise.all(['/crm/tasks', '/crm/complaints', '/crm/debt-reminders'].map(u => req('stock', 'GET', u)))).every(x => x.status === 403));

    const gone = await cust('gone', 'Leaving', '0970000010');
    await req('staff', 'POST', '/crm/tasks', { customerId: gone, title: 'x' });
    await req('staff', 'POST', '/crm/complaints', { customerId: gone, details: 'Rude service' });
    r = await req('owner', 'DELETE', `/customers/${gone}`);
    check('deleting a customer takes their follow-ups and keeps the complaint', r.status === 200
        && (await db.query('SELECT 1 FROM crm_tasks WHERE customer_id = $1', [gone])).rowCount === 0
        && (await req('staff', 'GET', '/crm/complaints')).data.some(c => c.customerName === 'Leaving' && c.customerId === null), r);
};

let crashed = false;
await tests().catch(e => { crashed = true; console.error(e); });
const cleanup = async () => {
    const both = [[RUN, OTHER]];
    for (const t of ['debt_reminders', 'debt_reminder_settings', 'crm_tasks', 'crm_complaints', 'member_rewards', 'sms_messages', 'whatsapp_messages', 'whatsapp_conversations', 'whatsapp_config', 'notifications', 'sales_documents', 'returns', 'payments', 'journal_entries', 'sales', 'room_bookings', 'customers', 'rooms', 'products', 'accounts', 'store_settings']) {
        await db.query(`DELETE FROM ${t} WHERE store_id = ANY($1)`, both);
    }
    await db.query('DELETE FROM audit_logs WHERE user_id LIKE $1', [`${RUN}-%`]);
    await db.query('DELETE FROM notifications WHERE user_id LIKE $1', [`${RUN}-%`]);
    await db.query('DELETE FROM users WHERE id LIKE $1', [`${RUN}-%`]);
    await db.query('DELETE FROM stores WHERE id = ANY($1)', both);
};
await cleanup().catch(e => console.error('cleanup:', e.message));
await db.end();
console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(crashed || results.includes(false) ? 1 : 0);

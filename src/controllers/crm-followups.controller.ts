/**
 * Debt reminder settings, follow-up tasks, complaints, tags, and the one call
 * that gathers everything a shop knows about a customer.
 */
import { round2 } from '../utils/money';
import express from 'express';
import db from '../db_client';
import { generateId, toCamelCase } from '../utils/helpers';
import { isPlainDate } from '../utils/businessTime';
import { roleHasPermission } from '../auth/rbac';
import { auditService } from '../services/audit.service';
import { phoneTailSql } from '../services/marketing-consent';
import { channelProblem, getSettings, mergeSettings, previewReminders, saveSettings, wordReminder } from '../services/debt-reminder.service';

type Handler = (req: express.Request, res: express.Response, storeId: string) => Promise<unknown>;

/** Find the shop, run the handler, and answer 500 in plain words if it throws. */
const inStore = (what: string, run: Handler): express.RequestHandler => async (req, res) => {
    const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
    if (!storeId) { res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' }); return; }
    try {
        await run(req, res, storeId);
    } catch (error) {
        console.error(`[crm] could not ${what}:`, error);
        if (!res.headersSent) res.status(500).json({ message: `Could not ${what}. Try again.` });
    }
};

const text = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);
const audit = (req: express.Request, action: string, details: string) => { auditService.log(req.user!, action, details).catch(() => { /* best effort */ }); };
const customerIn = async (storeId: string, id: unknown) =>
    (await db.query('SELECT id, name, phone FROM customers WHERE id = $1 AND store_id = $2', [String(id ?? ''), storeId])).rows[0];

/* ───────────────────────────── Debt reminders ────────────────────────────── */

const withProblem = async (storeId: string, s: Awaited<ReturnType<typeof getSettings>>) => ({ ...s, problem: await channelProblem(storeId, s) });

export const getReminderSettings = inStore('load the reminder settings', async (_req, res, storeId) =>
    res.json(await withProblem(storeId, await getSettings(storeId))));

export const putReminderSettings = inStore('save the reminder settings', async (req, res, storeId) => {
    const before = await getSettings(storeId);
    const next = mergeSettings(before, req.body);
    const out = await withProblem(storeId, next);
    // Never show "on" for something that would silently send nothing.
    if (next.enabled && !before.enabled && out.problem) return res.status(400).json({ message: out.problem, code: 'CHANNEL_NOT_READY' });
    await saveSettings(storeId, next, req.user?.id ?? null);
    if (next.enabled !== before.enabled) audit(req, 'Debt Reminders', next.enabled ? `Turned on (${next.channel})` : 'Turned off');
    return res.json(out);
});

export const previewReminderSettings = inStore('work out who would be reminded', async (req, res, storeId) => {
    const s = mergeSettings(await getSettings(storeId), req.body);
    const plan = await previewReminders(storeId, s);
    const sample = plan.send[0] ?? { name: 'Mary Banda', amount: 250, dueOn: '2027-01-03' };
    return res.json({
        count: plan.send.length,
        total: round2(plan.send.reduce((a, p) => a + p.amount, 0)),
        noPhone: plan.noPhone, paused: plan.paused,
        customers: plan.send.slice(0, 50).map(({ customerId, name, amount, dueOn }) => ({ customerId, name, amount, dueOn })),
        sampleText: await wordReminder(storeId, s, sample),
    });
});

export const listReminders = inStore('load the reminders sent', async (req, res, storeId) => {
    const customerId = req.query.customerId ? String(req.query.customerId) : null;
    const r = await db.query(
        `SELECT id, customer_id, customer_name, stage, amount::float8 AS amount, channel, status, error, created_at FROM debt_reminders
          WHERE store_id = $1 AND ($2::text IS NULL OR customer_id = $2) ORDER BY created_at DESC LIMIT 100`, [storeId, customerId]);
    return res.json(toCamelCase(r.rows));
});

/* ───────────────────────── Tags and per-customer pause ───────────────────── */

const cleanTags = (raw: unknown): string[] => {
    const seen = new Map<string, string>();
    for (const t of Array.isArray(raw) ? raw : []) {
        const tag = text(t, 30).replace(/\s+/g, ' ');
        if (tag && !seen.has(tag.toLowerCase())) seen.set(tag.toLowerCase(), tag);
    }
    return [...seen.values()].slice(0, 12);
};

export const patchCustomerCrm = inStore('update the customer', async (req, res, storeId) => {
    const { tags, debtRemindersPaused } = req.body ?? {};
    if (typeof debtRemindersPaused === 'boolean' && !roleHasPermission(req.user?.role as any, 'customers:manage')) {
        return res.status(403).json({ message: 'Only an owner can pause reminders for a customer.', code: 'FORBIDDEN' });
    }
    const r = await db.query(
        `UPDATE customers SET tags = COALESCE($3::text[], tags), debt_reminders_paused = COALESCE($4::boolean, debt_reminders_paused)
          WHERE id = $1 AND store_id = $2 RETURNING *`,
        [req.params.id, storeId, tags === undefined ? null : cleanTags(tags), typeof debtRemindersPaused === 'boolean' ? debtRemindersPaused : null]);
    if (!r.rowCount) return res.status(404).json({ message: 'Customer not found' });
    if (typeof debtRemindersPaused === 'boolean') audit(req, 'Debt Reminders', `${debtRemindersPaused ? 'Paused' : 'Resumed'} for "${r.rows[0].name}"`);
    return res.json(toCamelCase(r.rows[0]));
});

/* ───────────────────────────── Tasks ─────────────────────────────────────── */

const TASKS = `SELECT t.id, t.customer_id, c.name AS customer_name, c.phone AS customer_phone, t.title, t.due_on, t.assigned_to, t.assigned_name,
                      t.status, t.created_by_name, t.created_at, t.done_at, t.done_by_name
                 FROM crm_tasks t JOIN customers c ON c.id = t.customer_id WHERE t.store_id = $1`;
const TASK_ORDER = `ORDER BY (t.status = 'open') DESC, CASE WHEN t.status = 'open' THEN t.due_on END NULLS LAST, t.done_at DESC NULLS LAST, t.created_at DESC`;
const oneTask = async (storeId: string, id: string) => toCamelCase((await db.query(`${TASKS} AND t.id = $2`, [storeId, id])).rows[0]);

const TEAM = `SELECT id, name FROM users WHERE current_store_id = $1 AND role IN ('admin', 'inventory_manager', 'staff')`;

export const listTeam = inStore('load the team', async (_req, res, storeId) => res.json((await db.query(`${TEAM} ORDER BY name`, [storeId])).rows));

export const listTasks = inStore('load the follow-ups', async (req, res, storeId) => {
    const status = req.query.status === 'done' ? 'done' : 'open';
    const r = await db.query(`${TASKS} AND t.status = $2 ${TASK_ORDER} LIMIT 300`, [storeId, status]);
    return res.json(toCamelCase(r.rows));
});

/** Null for "nobody", a name for a team member, undefined for somebody who is not one. */
const assigneeName = async (storeId: string, id: string | null) =>
    id ? (await db.query(`${TEAM} AND id = $2`, [storeId, id])).rows[0]?.name : null;

export const createTask = inStore('save the follow-up', async (req, res, storeId) => {
    const title = text(req.body?.title, 200);
    const dueOn = req.body?.dueOn || null;
    const assignedTo = req.body?.assignedTo ? String(req.body.assignedTo) : null;
    if (!title) return res.status(400).json({ message: 'Say what needs doing.' });
    if (dueOn && !isPlainDate(dueOn)) return res.status(400).json({ message: 'Choose a valid date.' });
    if (!(await customerIn(storeId, req.body?.customerId))) return res.status(404).json({ message: 'Customer not found' });
    const name = await assigneeName(storeId, assignedTo);
    if (name === undefined) return res.status(400).json({ message: 'That person is not on this shop\'s team.' });
    const id = generateId('task');
    await db.query(
        `INSERT INTO crm_tasks (id, store_id, customer_id, title, due_on, assigned_to, assigned_name, created_by, created_by_name) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [id, storeId, req.body.customerId, title, dueOn, assignedTo, name, req.user!.id, req.user!.name]);
    return res.status(201).json(await oneTask(storeId, id));
});

export const updateTask = inStore('update the follow-up', async (req, res, storeId) => {
    const b = req.body ?? {};
    const cur = (await db.query('SELECT * FROM crm_tasks WHERE id = $1 AND store_id = $2', [req.params.id, storeId])).rows[0];
    if (!cur) return res.status(404).json({ message: 'Follow-up not found' });
    const title = b.title === undefined ? cur.title : text(b.title, 200);
    const dueOn = b.dueOn === undefined ? cur.due_on : (b.dueOn || null);
    if (!title) return res.status(400).json({ message: 'Say what needs doing.' });
    if (b.dueOn && !isPlainDate(b.dueOn)) return res.status(400).json({ message: 'Choose a valid date.' });
    let assignedTo = cur.assigned_to, name = cur.assigned_name;
    if (b.assignedTo !== undefined) {
        assignedTo = b.assignedTo ? String(b.assignedTo) : null;
        name = await assigneeName(storeId, assignedTo);
        if (name === undefined) return res.status(400).json({ message: 'That person is not on this shop\'s team.' });
    }
    const status = b.status === 'done' || b.status === 'open' ? b.status : cur.status;
    await db.query(
        `UPDATE crm_tasks SET title = $3, due_on = $4, assigned_to = $5, assigned_name = $6, status = $7,
                done_at = CASE WHEN $7 = 'open' THEN NULL WHEN status = 'done' THEN done_at ELSE NOW() END,
                done_by_name = CASE WHEN $7 = 'open' THEN NULL WHEN status = 'done' THEN done_by_name ELSE $8 END
          WHERE id = $1 AND store_id = $2`,
        [cur.id, storeId, title, dueOn, assignedTo, name, status, req.user!.name]);
    return res.json(await oneTask(storeId, cur.id));
});

export const deleteTask = inStore('delete the follow-up', async (req, res, storeId) => {
    const r = await db.query('DELETE FROM crm_tasks WHERE id = $1 AND store_id = $2', [req.params.id, storeId]);
    return r.rowCount ? res.json({ message: 'Follow-up deleted' }) : res.status(404).json({ message: 'Follow-up not found' });
});

/* ───────────────────────────── Complaints ────────────────────────────────── */

const COMPLAINT_COLS = 'id, customer_id, customer_name, details, status, resolution, created_by_name, created_at, resolved_at, resolved_by_name';

export const listComplaints = inStore('load the complaints', async (req, res, storeId) => {
    const status = req.query.status === 'resolved' ? 'resolved' : 'open';
    const r = await db.query(`SELECT ${COMPLAINT_COLS} FROM crm_complaints WHERE store_id = $1 AND status = $2 ORDER BY COALESCE(resolved_at, created_at) DESC LIMIT 300`, [storeId, status]);
    return res.json(toCamelCase(r.rows));
});

export const createComplaint = inStore('save the complaint', async (req, res, storeId) => {
    const details = text(req.body?.details, 2000);
    if (!details) return res.status(400).json({ message: 'Say what went wrong.' });
    const customer = await customerIn(storeId, req.body?.customerId);
    if (!customer) return res.status(404).json({ message: 'Customer not found' });
    const r = await db.query(
        `INSERT INTO crm_complaints (id, store_id, customer_id, customer_name, details, created_by, created_by_name) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING ${COMPLAINT_COLS}`,
        [generateId('cmp'), storeId, customer.id, customer.name, details, req.user!.id, req.user!.name]);
    audit(req, 'Complaint Logged', `From "${customer.name}"`);
    return res.status(201).json(toCamelCase(r.rows[0]));
});

/** Resolve with a note of what was done, or reopen. What was said is never edited. */
export const updateComplaint = inStore('update the complaint', async (req, res, storeId) => {
    const resolved = req.body?.status === 'resolved';
    if (!resolved && req.body?.status !== 'open') return res.status(400).json({ message: 'Resolve or reopen the complaint.' });
    const resolution = text(req.body?.resolution, 1000);
    if (resolved && !resolution) return res.status(400).json({ message: 'Say how it was put right.' });
    const r = await db.query(
        `UPDATE crm_complaints SET status = $3, resolution = COALESCE($4, resolution),
                resolved_at = CASE WHEN $3 = 'resolved' THEN NOW() END, resolved_by_name = CASE WHEN $3 = 'resolved' THEN $5 END
          WHERE id = $1 AND store_id = $2 RETURNING ${COMPLAINT_COLS}`,
        [req.params.id, storeId, resolved ? 'resolved' : 'open', resolved ? resolution : null, req.user!.name]);
    if (!r.rowCount) return res.status(404).json({ message: 'Complaint not found' });
    audit(req, resolved ? 'Complaint Resolved' : 'Complaint Reopened', `From "${r.rows[0].customer_name}"`);
    return res.json(toCamelCase(r.rows[0]));
});

/* ─────────────────────── Everything about one customer ───────────────────── */

export const getCustomerProfile = inStore('load this customer\'s history', async (req, res, storeId) => {
    const customer = await customerIn(storeId, req.params.id);
    if (!customer) return res.status(404).json({ message: 'Customer not found' });
    const digits = String(customer.phone ?? '').replace(/\D/g, '');
    const tail = digits.length >= 9 ? digits.slice(-9) : null;
    // A booking or quote made for a name and number nobody tied to the record
    // is still theirs. One tied to a different customer is not.
    const theirs = (phone: string) => `store_id = $1 AND (customer_id = $2 OR (customer_id IS NULL AND $3::text IS NOT NULL AND ${phoneTailSql(phone)} = $3))`;
    const linked = [storeId, customer.id, tail];
    const own = [storeId, customer.id];
    const rows = async (sql: string, params: any[]) => toCamelCase((await db.query(sql, params)).rows);

    const [bookings, documents, orders, rewards, reminders, tasks, complaints] = await Promise.all([
        rows(`SELECT id, room_name, check_in, check_out, status, rate::float8 AS rate, (check_out - check_in) AS nights FROM room_bookings
               WHERE ${theirs('guest_phone')} ORDER BY check_in DESC LIMIT 50`, linked),
        rows(`SELECT id, doc_type, number, status, issue_date, valid_until, total::float8 AS total FROM sales_documents
               WHERE ${theirs('customer_phone')} ORDER BY issue_date DESC, created_at DESC LIMIT 50`, linked),
        rows(`SELECT * FROM (
                SELECT id, 'scan' AS kind, table_label AS label, status, subtotal::float8 AS total, placed_at FROM customer_orders WHERE ${theirs('customer_phone')}
                UNION ALL
                SELECT transaction_id, 'online', NULL, fulfillment_status, total::float8, "timestamp" FROM sales WHERE store_id = $1 AND customer_id = $2 AND channel = 'online'
                UNION ALL
                SELECT id, 'bill', label, status, NULL, opened_at FROM open_tabs WHERE store_id = $1 AND customer_id = $2 AND status IN ('open', 'settling')
              ) o ORDER BY placed_at DESC LIMIT 50`, linked),
        rows(`SELECT id, code, label, discount_percent::float8 AS discount_percent, issued_at, expires_at, redeemed_at,
                     CASE WHEN status = 'issued' AND expires_at < NOW() THEN 'expired' ELSE status END AS status
                FROM member_rewards WHERE store_id = $1 AND customer_id = $2 ORDER BY issued_at DESC LIMIT 50`, own),
        rows(`SELECT id, stage, amount::float8 AS amount, channel, status, error, created_at FROM debt_reminders WHERE store_id = $1 AND customer_id = $2 ORDER BY created_at DESC LIMIT 20`, own),
        rows(`${TASKS} AND t.customer_id = $2 ${TASK_ORDER} LIMIT 50`, own),
        rows(`SELECT ${COMPLAINT_COLS} FROM crm_complaints WHERE store_id = $1 AND customer_id = $2 ORDER BY (status = 'open') DESC, created_at DESC LIMIT 50`, own),
    ]);
    return res.json({ bookings, documents, orders, rewards, reminders, tasks, complaints });
});

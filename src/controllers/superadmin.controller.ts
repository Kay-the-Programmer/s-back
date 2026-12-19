import express from 'express';
import db from '../db_client';
import { generateId, toCamelCase } from '../utils/helpers';
import { auditService } from '../services/audit.service';
import { getEnabledModules, setEnabledModules } from '../services/entitlements.service';
import { MODULES } from '../services/plans';
import { SUBSCRIPTION_PLANS, getPlans } from '../services/subscription.service';
import { planStoreDeletion, executeStoreDeletion, listArchives, deleteArchive, archiveRetentionDays } from '../services/store-deletion.service';
import { storageService } from '../services/storage.service';
import { referralService } from '../services/referral.service';
import { sanitizeSenderId } from '../services/sms-branding';
import { NOT_CANCELLED, SALE_REVENUE } from '../utils/revenue';

/**
 * Monthly price per plan id, for MRR — read from the configured catalogue at
 * request time, with the shipped table underneath.
 *
 * This used to be a module-level constant off `SUBSCRIPTION_PLANS`, so the
 * revenue figure on the Super Admin dashboard was computed from the prices the
 * code shipped with: repricing a tier in the console moved what shops were
 * charged but not what the dashboard said they were worth.
 */
const planMonthlyPrices = async (): Promise<Record<string, number>> => {
  const plans = await getPlans().catch(() => SUBSCRIPTION_PLANS);
  const byId: Record<string, number> = Object.fromEntries(
    SUBSCRIPTION_PLANS.map(p => [p.id, p.interval === 'year' ? p.price / 12 : p.price])
  );
  for (const p of plans) byId[p.id] = p.interval === 'year' ? p.price / 12 : p.price;
  return byId;
};

/**
 * Grant or revoke premium add-on modules for a store (the controlled "unlock at
 * a fee" path — the platform enables a module after the store pays for it).
 */
export const setStoreModules = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;
    const { enabledModules } = req.body as { enabledModules?: string[] };
    if (!Array.isArray(enabledModules)) {
        return res.status(400).json({ message: 'enabledModules must be an array of module ids.' });
    }
    try {
        const exists = await db.query('SELECT 1 FROM store_settings WHERE store_id = $1', [id]);
        if (exists.rowCount === 0) {
            return res.status(404).json({ message: 'Store settings not found. The store must finish setup first.' });
        }
        const saved = await setEnabledModules(id, enabledModules);
        await auditService.log(req.user!, 'Store Modules Updated', `Store ${id}: [${saved.join(', ')}]`);
        return res.status(200).json({ storeId: id, enabledModules: saved });
    } catch (e: any) {
        console.error('Error updating store modules', e);
        return res.status(500).json({ message: 'Failed to update store modules.' });
    }
};

/** Read the premium modules granted to a store. */
export const getStoreModules = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;
    try {
        const enabledModules = await getEnabledModules(id);
        return res.status(200).json({ storeId: id, enabledModules });
    } catch (e: any) {
        console.error('Error reading store modules', e);
        return res.status(500).json({ message: 'Failed to read store modules.' });
    }
};

/**
 * Read a store's SMS sender identity: the display name prepended to messages,
 * the id it has asked the networks for, and whether that has been approved.
 */
export const getStoreSmsSender = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;
    try {
        const r = await db.query(
            'SELECT name, sms_display_name, sms_sender_id, sms_sender_id_requested, sms_sender_id_status FROM store_settings WHERE store_id = $1',
            [id],
        );
        if (r.rowCount === 0) return res.status(404).json({ message: 'Store settings not found.' });
        return res.status(200).json({ storeId: id, ...toCamelCase(r.rows[0]) });
    } catch (e: any) {
        console.error('Error reading store SMS sender', e);
        return res.status(500).json({ message: 'Failed to read the store SMS sender.' });
    }
};

/**
 * Approve or reject a store's requested alphanumeric sender id.
 *
 * Deliberately not self-serve. An alphanumeric sender has to be registered with
 * MTN, Airtel and Zamtel before they will carry it, an unregistered one is
 * rewritten or dropped, and nothing in the string stops a shop typing a bank's
 * name into the box — so a human checks the paperwork, exactly as premium
 * modules are granted above.
 */
export const setStoreSmsSender = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;
    const { action, senderId } = req.body as { action?: 'approve' | 'reject' | 'revoke'; senderId?: string };
    if (!action || !['approve', 'reject', 'revoke'].includes(action)) {
        return res.status(400).json({ message: 'action must be one of approve, reject, revoke.' });
    }
    try {
        const cur = await db.query(
            'SELECT sms_sender_id, sms_sender_id_requested FROM store_settings WHERE store_id = $1',
            [id],
        );
        if (cur.rowCount === 0) return res.status(404).json({ message: 'Store settings not found.' });

        let sql: string;
        let params: any[];
        let detail: string;
        if (action === 'approve') {
            // Approving the request as it stands is the normal path; a sender id
            // passed explicitly lets the operator approve the corrected spelling
            // the networks actually registered.
            const value = sanitizeSenderId(senderId ?? cur.rows[0].sms_sender_id_requested);
            if (!value) return res.status(400).json({ message: 'There is no sender id to approve.' });
            sql = `UPDATE store_settings SET sms_sender_id = $2, sms_sender_id_requested = NULL, sms_sender_id_status = 'approved'
                   WHERE store_id = $1 RETURNING sms_sender_id, sms_sender_id_requested, sms_sender_id_status`;
            params = [id, value];
            detail = `Approved SMS sender id "${value}" for store ${id}`;
        } else if (action === 'reject') {
            sql = `UPDATE store_settings SET sms_sender_id_requested = NULL, sms_sender_id_status = CASE WHEN sms_sender_id IS NULL THEN 'rejected' ELSE 'approved' END
                   WHERE store_id = $1 RETURNING sms_sender_id, sms_sender_id_requested, sms_sender_id_status`;
            params = [id];
            detail = `Rejected the requested SMS sender id for store ${id}`;
        } else {
            // Revoking drops the approval too, so the store falls back to the
            // display-name prefix rather than silently sending unbranded.
            sql = `UPDATE store_settings SET sms_sender_id = NULL, sms_sender_id_requested = NULL, sms_sender_id_status = 'none'
                   WHERE store_id = $1 RETURNING sms_sender_id, sms_sender_id_requested, sms_sender_id_status`;
            params = [id];
            detail = `Revoked the SMS sender id for store ${id}`;
        }

        const saved = await db.query(sql, params);
        await auditService.log(req.user!, 'Store SMS Sender Updated', detail);
        return res.status(200).json({ storeId: id, ...toCamelCase(saved.rows[0]) });
    } catch (e: any) {
        console.error('Error updating store SMS sender', e);
        return res.status(500).json({ message: 'Failed to update the store SMS sender.' });
    }
};

/** Resolve a plan id to its display name (catalog first, constants as fallback). */
const resolvePlanName = (planId: string | null | undefined, plans: { id: string; name: string }[]): string | null => {
  if (!planId) return null;
  return plans.find(p => p.id === planId)?.name
    ?? SUBSCRIPTION_PLANS.find(p => p.id === planId)?.name
    ?? planId;
};

export const listStores = async (req: express.Request, res: express.Response) => {
  try {
    // One row per store, enriched with contact info, seat count and paid
    // subscription revenue so the admin pages can show real details.
    const [result, plans] = await Promise.all([
      db.query(
        `SELECT s.id, s.name, s.status, s.subscription_status, s.subscription_plan,
                s.subscription_ends_at, s.created_at, s.updated_at,
                COALESCE(ss.email, ou.email) AS email,
                COALESCE(ss.phone, ou.phone) AS phone,
                ou.name AS owner_name,
                COALESCE(uc.users_count, 0)::int AS users_count,
                COALESCE(rev.total_revenue, 0)::float AS total_revenue,
                rev.first_paid_at AS subscription_started_at,
                rev.last_paid_at AS last_payment_at
         FROM stores s
         LEFT JOIN store_settings ss ON ss.store_id = s.id
         LEFT JOIN users ou ON ou.id = s.owner_id
         LEFT JOIN (
             SELECT current_store_id, COUNT(*) AS users_count
             FROM users GROUP BY current_store_id
         ) uc ON uc.current_store_id = s.id
         LEFT JOIN (
             SELECT store_id, SUM(amount) AS total_revenue,
                    MIN(paid_at) AS first_paid_at, MAX(paid_at) AS last_paid_at
             FROM subscription_payments
             WHERE paid_at IS NOT NULL
             GROUP BY store_id
         ) rev ON rev.store_id = s.id
         ORDER BY s.created_at DESC`
      ),
      getPlans().catch(() => [] as { id: string; name: string }[]),
    ]);

    const stores = result.rows.map((row: any) => ({
      ...row,
      plan_name: resolvePlanName(row.subscription_plan, plans),
    }));

    return res.status(200).json(toCamelCase({ stores }));
  } catch (e) {
    console.error('Error listing stores', e);
    return res.status(500).json({ message: 'Error listing stores' });
  }
};

export const updateStore = async (req: express.Request, res: express.Response) => {
  try {
    const { id } = req.params;
    const { status, subscriptionStatus, subscriptionEndsAt, subscriptionPlan, reason } = req.body || {};

    if (!id) return res.status(400).json({ message: 'Store id required' });

    // Require a reason for destructive lifecycle changes so the audit trail is accountable.
    if ((status === 'suspended' || status === 'inactive') && !String(reason || '').trim()) {
      return res.status(400).json({ message: 'A reason is required to suspend or deactivate a store.' });
    }

    const fields: string[] = [];
    const params: any[] = [];

    if (status) {
      if (!['active', 'inactive', 'suspended'].includes(status)) {
        return res.status(400).json({ message: 'Invalid status' });
      }
      params.push(status);
      fields.push(`status = $${params.length}`);
      // Persist the reason (cleared on reactivation) so the store-status 403 and
      // the operator's device can explain why access was cut off.
      params.push(status === 'active' ? null : String(reason).trim());
      fields.push(`status_reason = $${params.length}`);
    }
    if (subscriptionStatus) {
      if (!['trial', 'active', 'past_due', 'canceled'].includes(subscriptionStatus)) {
        return res.status(400).json({ message: 'Invalid subscriptionStatus' });
      }
      params.push(subscriptionStatus);
      fields.push(`subscription_status = $${params.length}`);
    }
    if (subscriptionEndsAt !== undefined) {
      const endsAt = subscriptionEndsAt ? new Date(subscriptionEndsAt) : null;
      if (endsAt && isNaN(endsAt.getTime())) {
        return res.status(400).json({ message: 'Invalid subscriptionEndsAt date' });
      }
      params.push(endsAt);
      fields.push(`subscription_ends_at = $${params.length}`);
    }
    if (subscriptionPlan !== undefined) {
      // Assign or clear the store's plan; validate against the live catalog (with constants fallback).
      if (subscriptionPlan !== null && subscriptionPlan !== '') {
        const plans = await getPlans().catch(() => SUBSCRIPTION_PLANS);
        const known = plans.some(p => p.id === subscriptionPlan) || SUBSCRIPTION_PLANS.some(p => p.id === subscriptionPlan);
        if (!known) return res.status(400).json({ message: `Unknown plan: ${subscriptionPlan}` });
      }
      params.push(subscriptionPlan || null);
      fields.push(`subscription_plan = $${params.length}`);
    }

    if (fields.length === 0) {
      return res.status(400).json({ message: 'No updates provided' });
    }

    params.push(new Date().toISOString());
    fields.push(`updated_at = $${params.length}`);

    params.push(id);
    const q = `UPDATE stores SET ${fields.join(', ')} WHERE id = $${params.length} RETURNING id, name, status, subscription_status, subscription_plan, subscription_ends_at, created_at, updated_at`;

    const result = await db.query(q, params);
    if (result.rowCount === 0) return res.status(404).json({ message: 'Store not found' });

    const updatedStore = result.rows[0];

    // --- Push Notification for Store Updates ---
    if (status || subscriptionStatus) {
      try {
        const { pushService } = await import('../services/push.service');
        let title = 'Store Update ℹ️';
        let body = `Your store "${updatedStore.name}" has been updated by system administration.`;

        if (status === 'suspended') {
          title = 'Store Suspended ⚠️';
          body = `Your store "${updatedStore.name}" has been suspended.${reason ? ` Reason: ${reason}.` : ''} Please contact support.`;
        } else if (subscriptionStatus === 'past_due') {
          title = 'Subscription Past Due 💳';
          body = `Your subscription for "${updatedStore.name}" is past due. Please update payment info.`;
        }

        await pushService.sendToStore(id, {
          title,
          body,
          url: '/settings'
        });
      } catch (pushErr) {
        console.error('Push failed for store update by superadmin:', pushErr);
      }
    }

    // Audit log
    await auditService.log(req.user!, 'Store Updated', `Store ${id}: ${fields.join(', ')}${reason ? ` | reason: ${String(reason).trim()}` : ''}`);

    return res.status(200).json(toCamelCase({ store: result.rows[0] }));
  } catch (e) {
    console.error('Error updating store', e);
    return res.status(500).json({ message: 'Error updating store' });
  }
};

const BROADCAST_TYPES = ['info', 'warning', 'urgent', 'maintenance'];

export const createNotification = async (req: express.Request, res: express.Response) => {
  try {
    const title = String(req.body?.title ?? '').trim();
    const message = String(req.body?.message ?? '').trim();
    const type = req.body?.type ?? 'info';
    if (!title || !message) return res.status(400).json({ message: 'Title and message are required' });
    if (!BROADCAST_TYPES.includes(type)) return res.status(400).json({ message: 'Unknown broadcast priority' });

    const id = generateId('notif');
    const createdAt = new Date().toISOString();

    // One statement, so a broadcast reaches every active store or none. It used
    // to be an insert per store: a failure half way left some shops with the
    // message, an error on screen, and a second copy for those shops on retry.
    const fanOut = await db.query(
      `WITH sent AS (
         INSERT INTO system_notifications (id, title, message, type, created_at, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, title, message, created_at
       )
       INSERT INTO notifications (id, store_id, title, message, type, is_read, reference_id, created_at)
       SELECT sent.id || '-' || s.id, s.id, sent.title, sent.message, 'system_priority', FALSE, sent.id, sent.created_at
         FROM sent CROSS JOIN stores s
        WHERE s.status = 'active'`,
      [id, title, message, type, createdAt, req.user!.id]
    );
    const totalStores = fanOut.rowCount || 0;

    await auditService.log(req.user!, 'System Notification Sent', `Title: ${title} to ${totalStores} stores`);
    res.status(201).json(toCamelCase({
      notification: { id, title, message, type, created_at: createdAt, created_by: req.user!.id, total_stores: totalStores }
    }));

    // Phones after the reply: the message is already in every store's inbox,
    // and a slow push service must not look like a failed broadcast.
    void (async () => {
      try {
        const { pushService } = await import('../services/push.service');
        const push = await pushService.broadcast({ title: `📢 ${title}`, body: message, url: '/notifications' });
        await db.query('UPDATE system_notifications SET push_sent = $2, push_failed = $3 WHERE id = $1', [id, push.sent, push.failed]);
      } catch (pushErr) {
        console.error('Failed to send push broadcast:', pushErr);
      }
    })();
    return;
  } catch (e) {
    console.error('Error creating notification', e);
    return res.status(500).json({ message: 'Error creating notification' });
  }
};

/**
 * Who in the store has read a store's copy of a broadcast. A superadmin looking
 * around inside a shop is not the shop reading its message.
 */
const STORE_READS = `
  SELECT r.read_at, u.name
    FROM notification_reads r
    JOIN users u ON u.id = r.user_id AND u.role <> 'superadmin'
   WHERE r.notification_id = n.id`;

export const listSystemNotifications = async (req: express.Request, res: express.Response) => {
  try {
    const [result, active] = await Promise.all([
      db.query(`
        SELECT sn.*, COALESCE(u.name, 'Super Admin') AS created_by_name,
               COALESCE(d.total_stores, 0) AS total_stores, COALESCE(d.read_stores, 0) AS read_stores
          FROM system_notifications sn
          LEFT JOIN users u ON u.id = sn.created_by
          LEFT JOIN LATERAL (
            SELECT COUNT(*)::int AS total_stores,
                   COUNT(*) FILTER (WHERE n.is_read OR EXISTS (${STORE_READS}))::int AS read_stores
              FROM notifications n
             WHERE n.reference_id = sn.id AND n.type = 'system_priority'
          ) d ON TRUE
         ORDER BY sn.created_at DESC`),
      db.query(`SELECT COUNT(*)::int AS n FROM stores WHERE status = 'active'`),
    ]);
    return res.status(200).json(toCamelCase({ notifications: result.rows, active_stores: active.rows[0].n }));
  } catch (e) {
    console.error('Error listing system notifications', e);
    return res.status(500).json({ message: 'Error listing notifications' });
  }
};

export const getNotificationStatus = async (req: express.Request, res: express.Response) => {
  try {
    const { id } = req.params; // system_notification id
    const original = await db.query(
      `SELECT sn.*, COALESCE(u.name, 'Super Admin') AS created_by_name
         FROM system_notifications sn LEFT JOIN users u ON u.id = sn.created_by
        WHERE sn.id = $1`, [id]);
    if (!original.rowCount) return res.status(404).json({ message: 'Broadcast not found' });

    const result = await db.query(`
      SELECT s.id AS store_id, s.name AS store_name, n.created_at AS sent_at,
             (COALESCE(n.is_read, FALSE) OR d.first_read IS NOT NULL) AS is_read,
             d.first_read AS read_at, d.readers
        FROM notifications n
        JOIN stores s ON s.id = n.store_id
        LEFT JOIN LATERAL (
          SELECT MIN(x.read_at) AS first_read,
                 COALESCE(ARRAY_AGG(x.name ORDER BY x.read_at), '{}') AS readers
            FROM (${STORE_READS}) x
        ) d ON TRUE
       WHERE n.reference_id = $1 AND n.type = 'system_priority'
       ORDER BY is_read DESC, s.name ASC`, [id]);

    return res.status(200).json(toCamelCase({
      notification: original.rows[0],
      statuses: result.rows
    }));
  } catch (e) {
    console.error('Error fetching notification status', e);
    return res.status(500).json({ message: 'Error fetching notification status' });
  }
};

export const listRevenueSummary = async (req: express.Request, res: express.Response) => {
  try {
    // Revenue = cash that was actually paid. Pending/cancelled rows (paid_at IS NULL) are excluded.
    const PAID = `paid_at IS NOT NULL`;

    const [totalRes, byMonth, thisMonthRes, storeAgg] = await Promise.all([
      db.query(`SELECT COALESCE(SUM(amount),0) as total_amount, COUNT(*) as count FROM subscription_payments WHERE ${PAID}`),
      db.query(`
        SELECT to_char(date_trunc('month', paid_at), 'YYYY-MM') as month,
               COALESCE(SUM(amount),0) as amount,
               COUNT(*) as count
        FROM subscription_payments
        WHERE ${PAID}
        GROUP BY 1
        ORDER BY 1 DESC
        LIMIT 12
      `),
      db.query(`
        SELECT COALESCE(SUM(amount),0) as amount
        FROM subscription_payments
        WHERE ${PAID} AND date_trunc('month', paid_at) = date_trunc('month', NOW())
      `),
      // Mutually-exclusive subscription breakdown (one row per store).
      db.query(`SELECT subscription_status, subscription_plan, COUNT(*) as count FROM stores GROUP BY subscription_status, subscription_plan`),
    ]);

    const monthlyPrice = await planMonthlyPrices();
    let mrr = 0;
    let activeSubscriptions = 0;
    let activeWithoutPlan = 0;
    let trialCount = 0;
    let pastDueCount = 0;
    let canceledCount = 0;

    for (const row of storeAgg.rows) {
      const n = Number(row.count) || 0;
      switch (row.subscription_status) {
        case 'active': {
          activeSubscriptions += n;
          const price = monthlyPrice[row.subscription_plan];
          if (price) mrr += price * n; else activeWithoutPlan += n;
          break;
        }
        case 'trial': trialCount += n; break;
        case 'past_due': pastDueCount += n; break;
        case 'canceled': canceledCount += n; break;
      }
    }

    return res.status(200).json(toCamelCase({
      summary: {
        totalAmount: Number(totalRes.rows[0]?.total_amount || 0),
        count: Number(totalRes.rows[0]?.count || 0),
        thisMonthCollected: Number(thisMonthRes.rows[0]?.amount || 0),
        byMonth: byMonth.rows,
        mrr: Math.round(mrr * 100) / 100,
        arr: Math.round(mrr * 12 * 100) / 100,
        activeSubscriptions,
        activeWithoutPlan,
        trialCount,
        pastDueCount,
        canceledCount,
        currency: 'ZMW',
      }
    }));
  } catch (e) {
    console.error('Error fetching revenue summary', e);
    return res.status(500).json({ message: 'Error fetching revenue summary' });
  }
};

export const listSubscriptionPayments = async (req: express.Request, res: express.Response) => {
  try {
    const { storeId } = req.query as { storeId?: string };
    const params: any[] = [];
    let where = '';
    if (storeId) {
      params.push(storeId);
      where = `WHERE sp.store_id = $${params.length}`;
    }
    const rows = await db.query(`
      SELECT sp.*, s.name as store_name
      FROM subscription_payments sp
      LEFT JOIN stores s ON s.id = sp.store_id
      ${where}
      ORDER BY COALESCE(sp.paid_at, sp.created_at) DESC
      LIMIT 200
    `, params);
    return res.status(200).json(toCamelCase({ payments: rows.rows }));
  } catch (e) {
    console.error('Error listing subscription payments', e);
    return res.status(500).json({ message: 'Error listing subscription payments' });
  }
};

/**
 * Manually record a subscription payment and *extend* the store's subscription.
 *
 * Strict & accurate workflow:
 *  - Extends from max(now, current expiry) so paying early never burns remaining days.
 *  - Insert + store update run in one transaction with a row lock (no races / partial writes).
 *  - Idempotent on `reference`: re-submitting the same key returns the original payment
 *    instead of double-charging / double-extending.
 *  - Flips the store to `active` and notifies the owner.
 */
export const recordSubscriptionPayment = async (req: express.Request, res: express.Response) => {
  const { storeId, amount, currency, periodDays, paidAt, method, paymentMethod, reference, notes, planId } = req.body || {};

  if (!storeId || amount === undefined || amount === null || !currency) {
    return res.status(400).json({ message: 'A shop, an amount and a currency are all needed to record a payment.' });
  }
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    return res.status(400).json({ message: 'amount must be a positive number' });
  }
  const days = Number.isFinite(Number(periodDays)) && Number(periodDays) > 0 ? Math.floor(Number(periodDays)) : 30;
  const payMethod = method || paymentMethod || 'manual';

  // A recorded payment has to put the shop ON the plan it paid for, not merely
  // mark it active. Storing the plan only on the payment row left the store at
  // subscription_plan = NULL, and the billing screen reads that column: the
  // shop showed "Active plan" next to "You are not on a paid plan yet" with a
  // blank amount, because the client resolves the price by plan id.
  const paidPlanId: string | null = planId ? String(planId) : null;
  if (paidPlanId) {
    const plans = await getPlans().catch(() => SUBSCRIPTION_PLANS);
    const known = plans.some(p => p.id === paidPlanId) || SUBSCRIPTION_PLANS.some(p => p.id === paidPlanId);
    if (!known) return res.status(400).json({ message: `Unknown plan: ${paidPlanId}` });
  }

  const client = await db._pool.connect();
  try {
    // Idempotency: if this reference was already recorded, return it unchanged.
    if (reference) {
      const existing = await client.query('SELECT * FROM subscription_payments WHERE reference = $1 LIMIT 1', [reference]);
      if (existing.rowCount && existing.rowCount > 0) {
        const storeRow = await client.query('SELECT subscription_ends_at FROM stores WHERE id = $1', [storeId]);
        client.release();
        return res.status(200).json(toCamelCase({
          payment: existing.rows[0],
          subscriptionEndsAt: storeRow.rows[0]?.subscription_ends_at ?? null,
          idempotent: true,
        }));
      }
    }

    await client.query('BEGIN');

    // Lock the store row so concurrent extensions can't race.
    const storeRes = await client.query('SELECT subscription_ends_at FROM stores WHERE id = $1 FOR UPDATE', [storeId]);
    if (storeRes.rowCount === 0) {
      await client.query('ROLLBACK');
      client.release();
      return res.status(404).json({ message: 'Store not found' });
    }

    const now = new Date();
    const currentEnd = storeRes.rows[0].subscription_ends_at ? new Date(storeRes.rows[0].subscription_ends_at) : null;
    const periodStart = currentEnd && currentEnd > now ? currentEnd : now;
    const periodEnd = new Date(periodStart);
    periodEnd.setDate(periodEnd.getDate() + days);

    const paidAtDate = paidAt ? new Date(paidAt) : now;
    const id = generateId('subpay');
    const createdAt = now.toISOString();

    await client.query(
      `INSERT INTO subscription_payments
        (id, store_id, amount, currency, plan_id, period_start, period_end, paid_at, method, reference, notes, status, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'completed',$12)`,
      [id, storeId, numericAmount, currency, paidPlanId, periodStart, periodEnd, paidAtDate, payMethod, reference || null, notes || null, createdAt]
    );

    // COALESCE, so a payment recorded without a plan (a top-up on a shop that
    // already has one) extends the period without wiping the plan it is on.
    await client.query(
      `UPDATE stores
          SET subscription_status = 'active',
              subscription_ends_at = $1,
              subscription_plan = COALESCE($4, subscription_plan),
              updated_at = $2
        WHERE id = $3`,
      [periodEnd, createdAt, storeId, paidPlanId]
    );

    await client.query('COMMIT');

    await referralService.onPayment(storeId, numericAmount);

    await auditService.log(req.user!, 'Subscription Payment Recorded', `Store: ${storeId}, Amount: ${numericAmount} ${currency}, +${days}d (active until ${periodEnd.toISOString().slice(0, 10)})`);

    // Notify the store that their subscription was extended.
    try {
      const { pushService } = await import('../services/push.service');
      await pushService.sendToStore(storeId, {
        title: 'Payment recorded ✅',
        body: `Your subscription is active until ${periodEnd.toISOString().slice(0, 10)}.`,
        url: '/settings/subscription'
      });
    } catch (pushErr) {
      console.error('Push failed for manual payment:', pushErr);
    }

    return res.status(201).json(toCamelCase({
      payment: { id, store_id: storeId, amount: numericAmount, currency, plan_id: planId || null, period_start: periodStart, period_end: periodEnd, paid_at: paidAtDate, method: payMethod, reference: reference || null, notes: notes || null, status: 'completed', created_at: createdAt },
      subscriptionEndsAt: periodEnd,
    }));
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    console.error('Error recording subscription payment', e);
    return res.status(500).json({ message: 'Error recording subscription payment' });
  } finally {
    client.release();
  }
};
export const getStoreDetails = async (req: express.Request, res: express.Response) => {
  try {
    const { id } = req.params;

    // parallelize queries for efficiency
    const [storeRes, settingsRes, ownerRes, adminRes, statsRes, revenueRes, paymentsRes, plans] = await Promise.all([
      db.query(`SELECT * FROM stores WHERE id = $1`, [id]),
      db.query(`SELECT * FROM store_settings WHERE store_id = $1`, [id]),
      // Registered owner (multi-store ownership model)
      db.query(`SELECT u.name, u.email, u.phone FROM stores s JOIN users u ON u.id = s.owner_id WHERE s.id = $1`, [id]),
      // Fallback: a user who is likely the owner (admin role + current_store_id matches)
      db.query(`SELECT name, email, phone FROM users WHERE current_store_id = $1 AND role = 'admin' LIMIT 1`, [id]),
      // Usage stats (users, products, sales) in one round trip
      db.query(
        // `sales_total` is the store's revenue, so it uses the platform
        // definition like every other screen. It used to be SUM(total):
        // tax-inclusive, refund-blind and counting cancelled sales, so a store
        // read higher here than on its own dashboard, and the gap grew with
        // every refund. `sales_count` stays a plain count of rows.
        `SELECT
            (SELECT COUNT(*) FROM users WHERE current_store_id = $1)::int AS users_count,
            (SELECT COUNT(*) FROM products WHERE store_id = $1)::int AS products_count,
            (SELECT COUNT(*) FROM sales WHERE store_id = $1)::int AS sales_count,
            (SELECT COALESCE(SUM(${SALE_REVENUE}), 0) FROM sales s WHERE s.store_id = $1 AND ${NOT_CANCELLED})::float AS sales_total`,
        [id]
      ),
      // Paid subscription revenue for this store
      db.query(
        `SELECT COALESCE(SUM(amount), 0)::float AS total_revenue,
                COUNT(*)::int AS payments_count,
                MIN(paid_at) AS first_paid_at,
                MAX(paid_at) AS last_paid_at
         FROM subscription_payments WHERE store_id = $1 AND paid_at IS NOT NULL`,
        [id]
      ),
      // Recent payment history (paid + pending) for the billing panel
      db.query(
        `SELECT id, amount, currency, plan_id, period_start, period_end, paid_at, method, reference, status, notes, created_at
         FROM subscription_payments WHERE store_id = $1
         ORDER BY COALESCE(paid_at, created_at) DESC
         LIMIT 20`,
        [id]
      ),
      getPlans().catch(() => [] as { id: string; name: string }[]),
    ]);

    if (storeRes.rowCount === 0) {
      return res.status(404).json({ message: 'Store not found' });
    }

    const store = storeRes.rows[0];
    const settings = settingsRes.rows[0] || {};
    const owner = ownerRes.rows[0] || adminRes.rows[0] || {};
    const stats = statsRes.rows[0] || {};
    const revenue = revenueRes.rows[0] || {};

    // Merge info for the frontend
    const detailedStore = {
      ...store,
      plan: store.subscription_plan,
      planName: resolvePlanName(store.subscription_plan, plans),
      address: settings.address,
      phone: settings.phone || owner.phone, // fallback to owner phone
      email: settings.email || owner.email, // fallback to owner email
      ownerName: owner.name,
      ownerEmail: owner.email,
      usersCount: Number(stats.users_count || 0),
      productsCount: Number(stats.products_count || 0),
      salesCount: Number(stats.sales_count || 0),
      salesTotal: Number(stats.sales_total || 0),
      totalRevenue: Number(revenue.total_revenue || 0),
      paymentsCount: Number(revenue.payments_count || 0),
      subscriptionStartedAt: revenue.first_paid_at || null,
      lastPaymentAt: revenue.last_paid_at || null,
      // Which optional apps this shop runs, so the console can show the two
      // switches rather than the operator guessing from the business type.
      businessMode: settings.business_mode || 'retail',
      lodgeEnabled: settings.lodge_enabled === true,
      grantedModules: Array.isArray(settings.enabled_modules) ? settings.enabled_modules : [],
    };

    return res.status(200).json(toCamelCase({ store: detailedStore, payments: paymentsRes.rows }));
  } catch (e) {
    console.error('Error fetching store details', e);
    return res.status(500).json({ message: 'Error fetching store details' });
  }
};

/**
 * Which optional apps a store runs — set by the platform operator.
 *
 * The business type is picked once at registration and there is no screen that
 * takes an owner back to it, so a shop that opened a kitchen or started letting
 * a room had no way to get the app for it. The owner can now switch these on
 * themselves in Settings; this is the same two switches for support, for the
 * shop that phones in rather than finding the screen.
 *
 * Two different kinds of switch, deliberately kept apart:
 *   - `businessMode`  what shape the till takes (menu + open bills, or a
 *                     product grid). Free: it is a choice, not a purchase.
 *   - `lodgeEnabled`  whether the Rooms app is on. Rooms is also a PAID
 *                     capability, so switching it on here grants `lodge` to
 *                     this store as well — that is what makes it an upgrade
 *                     rather than a tile that 402s the moment it is opened.
 *                     Switching it off withdraws the grant with it.
 */
export const updateStoreCapabilities = async (req: express.Request, res: express.Response) => {
  try {
    const { id } = req.params;
    const { businessMode, lodgeEnabled } = req.body || {};
    if (!id) return res.status(400).json({ message: 'Store id required' });

    if (businessMode !== undefined && businessMode !== 'retail' && businessMode !== 'hospitality') {
      return res.status(400).json({ message: "businessMode must be 'retail' or 'hospitality'" });
    }
    if (lodgeEnabled !== undefined && typeof lodgeEnabled !== 'boolean') {
      return res.status(400).json({ message: 'lodgeEnabled must be a boolean' });
    }
    if (businessMode === undefined && lodgeEnabled === undefined) {
      return res.status(400).json({ message: 'Nothing to change' });
    }

    const storeRes = await db.query('SELECT id, name FROM stores WHERE id = $1', [id]);
    if (storeRes.rowCount === 0) return res.status(404).json({ message: 'Store not found' });
    const storeName = storeRes.rows[0].name;

    // A store that has never opened Settings has no settings row yet, and a
    // capability granted into nothing would silently do nothing.
    // The same minimum the settings screen itself creates on first open: the
    // columns with no database default. Everything else takes its own.
    await db.query(
      `INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold, enable_store_credit)
       VALUES ($1, $2, 0, $3, 5, FALSE)
       ON CONFLICT (store_id) DO NOTHING`,
      [id, storeName || 'My Store', JSON.stringify({ symbol: 'K', code: 'ZMW', position: 'before' })],
    );
    const updated = await db.query(
      `UPDATE store_settings
          SET business_mode = COALESCE($2, business_mode),
              lodge_enabled = COALESCE($3, lodge_enabled)
        WHERE store_id = $1
        RETURNING business_mode, lodge_enabled, enabled_modules`,
      [id, businessMode ?? null, lodgeEnabled ?? null],
    );

    // The paid half of the Rooms switch. `enabled_modules` is checked before
    // the tier (see entitlements.service), so this opens Rooms for a shop whose
    // plan does not include it without moving the shop onto another plan.
    if (lodgeEnabled !== undefined) {
      const current = await getEnabledModules(id);
      const next = lodgeEnabled
        ? Array.from(new Set([...current, MODULES.LODGE]))
        : current.filter(m => m !== MODULES.LODGE);
      await setEnabledModules(id, next);
    }

    const row = updated.rows[0] || {};
    const changes = [
      businessMode !== undefined ? `till = ${businessMode}` : null,
      lodgeEnabled !== undefined ? `rooms = ${lodgeEnabled ? 'on' : 'off'}` : null,
    ].filter(Boolean).join(', ');
    await auditService.log(req.user!, 'Store Capabilities Updated', `Store: ${id} (${changes})`);

    // Tell the shop, so the new app is not a tile that appeared overnight with
    // no explanation. Settings is where both switches live.
    try {
      const { pushService } = await import('../services/push.service');
      const bits = [
        businessMode === 'hospitality' ? 'the Menu app and table service' : null,
        businessMode === 'retail' ? 'the shop till' : null,
        lodgeEnabled === true ? 'Rooms and bookings' : null,
      ].filter(Boolean);
      if (bits.length) {
        await pushService.sendToStore(id, {
          title: 'New app switched on',
          body: `${bits.join(' and ')} is now available for "${storeName}". Find it in your app list.`,
          url: '/settings',
        });
      }
    } catch (pushErr) {
      console.error('Push failed for capability change:', pushErr);
    }

    return res.status(200).json(toCamelCase({
      storeId: id,
      businessMode: row.business_mode ?? 'retail',
      lodgeEnabled: row.lodge_enabled === true,
      grantedModules: await getEnabledModules(id),
    }));
  } catch (e) {
    console.error('Error updating store capabilities', e);
    return res.status(500).json({ message: 'Error updating store capabilities' });
  }
};

export const sendStoreNotification = async (req: express.Request, res: express.Response) => {
  try {
    const { id } = req.params; // store id
    const { title, message, type } = req.body;

    if (!title || !message) {
      return res.status(400).json({ message: 'Title and message are required' });
    }

    // Verify store exists
    const storeCheck = await db.query('SELECT 1 FROM stores WHERE id = $1', [id]);
    if (storeCheck.rowCount === 0) {
      return res.status(404).json({ message: 'Store not found' });
    }

    const notifId = generateId('notif');
    const createdAt = new Date().toISOString();

    await db.query(
      `INSERT INTO notifications (id, store_id, title, message, type, is_read, created_at) 
             VALUES ($1, $2, $3, $4, $5, false, $6)`,
      [notifId, id, title, message, type || 'system_targeted', createdAt]
    );

    // Send Push Notification to store users
    try {
      const { pushService } = await import('../services/push.service');
      // Devices only: the row above is already in everyone's inbox.
      await pushService.pushToStoreDevices(id, {
        title: `⚠️ ${title}`,
        body: message,
        url: '/notifications'
      });
    } catch (pushErr) {
      console.error('Failed to send push notification to store:', pushErr);
    }

    // Also log this as a system notification reference if we want global tracking? 
    // For simple targeted messaging, just inserting into local notifications is enough, 
    // but let's log audit.
    await auditService.log(req.user!, 'Store Notification Sent', `To Store ${id}: ${title}`);

    return res.status(201).json({ message: 'Notification sent successfully' });
  } catch (e) {
    console.error('Error sending store notification', e);
    return res.status(500).json({ message: 'Error sending notification' });
  }
};

/**
 * What deleting a store would destroy.
 *
 * Answered before anything is touched, because the consequence is not obvious
 * even to the person asking for it: somebody clearing out a defunct branch does
 * not necessarily realise its staff logins go with it, and there is no undo to
 * discover that through.
 */
export const previewStoreDeletion = async (req: express.Request, res: express.Response) => {
    try {
        const plan = await planStoreDeletion(req.params.id);
        if (!plan) return res.status(404).json({ message: 'Store not found.' });
        return res.json(plan);
    } catch (e: any) {
        console.error('previewStoreDeletion failed:', e?.message);
        return res.status(500).json({ message: 'Could not work out what would be deleted.' });
    }
};

/**
 * Erase a store and everything belonging to it. There is no undo.
 *
 * The caller has to type the store's name back. It is the standard rail for an
 * irreversible act and it is here for the ordinary reason: the id in a URL is
 * easy to get wrong by one character, and the difference between deleting a
 * test store and a live one is otherwise invisible at the moment of clicking.
 */
export const deleteStore = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = req.params.id;
        const plan = await planStoreDeletion(storeId);
        if (!plan) return res.status(404).json({ message: 'Store not found.' });

        const typed = String(req.body?.confirmName ?? '').trim();
        if (typed !== plan.storeName.trim()) {
            return res.status(400).json({
                message: `Type the store's name exactly to confirm: "${plan.storeName}".`,
            });
        }

        // Written down before the rows disappear. Afterwards there is nothing
        // left to describe what was destroyed, and the audit log is the only
        // record that the store ever existed.
        await auditService.log(
            req.user!,
            'Store Deleted',
            `"${plan.storeName}" (${storeId}) — ${plan.totalRows} rows across ` +
                `${plan.tables.length} tables, ${plan.usersOrphaned.length} accounts left without a store, ` +
                `${plan.usersRepointed.length} moved to another store` +
                `${req.body?.archive === false ? ', NOT archived' : ', archived first'}`,
        );

        // Archived by default. Turning it off is for the one case where an
        // archive would be wrong rather than careless — somebody exercising a
        // right to be erased, where keeping a copy defeats the request.
        const result = await executeStoreDeletion(
            storeId, storageService.deleteFile, { archive: req.body?.archive !== false },
        );
        if (!result) return res.status(404).json({ message: 'Store not found.' });

        // The path is the only way back, and nothing else records it.
        if (result.archivePath) {
            await auditService.log(
                req.user!,
                'Store Archived',
                `"${plan.storeName}" written to ${result.archivePath} (${result.archiveBytes} bytes)`,
            );
        }
        return res.json(result);
    } catch (e: any) {
        console.error('deleteStore failed:', e?.message);
        return res.status(500).json({ message: 'Could not delete the store. Nothing was removed.' });
    }
};

/**
 * What archives are being held.
 *
 * A data-protection necessity rather than a convenience: this directory holds
 * complete businesses, and nobody can answer "what are you still keeping about
 * my customers" without being able to see it.
 */
export const listStoreArchives = async (_req: express.Request, res: express.Response) => {
    try {
        const files = await listArchives();
        return res.json({
            retentionDays: archiveRetentionDays(),
            totalBytes: files.reduce((a, f) => a + f.bytes, 0),
            archives: files,
        });
    } catch (e: any) {
        console.error('listStoreArchives failed:', e?.message);
        return res.status(500).json({ message: 'Could not list the archives.' });
    }
};

/**
 * Delete one archive now.
 *
 * For the erasure request that arrives after the store was already deleted and
 * archived — waiting out the retention window is not an answer someone is owed.
 */
export const removeStoreArchive = async (req: express.Request, res: express.Response) => {
    try {
        const name = String(req.body?.name ?? '');
        const gone = await deleteArchive(name);
        if (!gone) return res.status(404).json({ message: 'No such archive.' });
        await auditService.log(req.user!, 'Store Archive Deleted', name);
        return res.json({ ok: true });
    } catch (e: any) {
        console.error('removeStoreArchive failed:', e?.message);
        return res.status(500).json({ message: 'Could not delete that archive.' });
    }
};

// ── Refund queue ────────────────────────────────────────────────────────────
// The operator half of the money-back window is not live: refund.service.ts
// was never written, so listRefunds/approveRefund/denyRefund are removed
// rather than left calling a service that does not exist. Restore them with
// the service and the refund_requests table; note auditService.log takes
// (user, action, details), not an object.

import { referralService } from '../services/referral.service';
import express from 'express';
import crypto from 'crypto';
import db from '../db_client';
import { generateId, toCamelCase } from '../utils/helpers';
import { storeInitService } from '../services/store-init.service';
import { subscriptionService, SUBSCRIPTION_PLANS, getEffectivePlan } from '../services/subscription.service';
import { sendStoreOTPVerificationEmail } from '../services/email.service';
import { invalidateUserCache } from '../middleware/auth.middleware';
import SocketService from '../services/socket.service';
import { setEnabledModules } from '../services/entitlements.service';
import { TRIAL_MODULES, TRIAL_DAYS, GRACE_DAYS } from '../services/plan-modules';
import { limitsForOwner, withinLimit, describeLimit } from '../services/plan-limits';
import { NOT_CANCELLED, SALE_REVENUE } from '../utils/revenue';
import { lowStockSql } from '../services/reorder';
import { BUSINESS_TZ, dayStartIso, localDateOf } from '../utils/businessTime';

export const checkStoreName = async (req: express.Request, res: express.Response) => {
  try {
    const { name } = req.query;
    if (!name || String(name).trim().length < 2) {
      return res.status(200).json({ exists: false });
    }
    const result = await db.query('SELECT id FROM stores WHERE LOWER(trim(name)) = LOWER($1) LIMIT 1', [String(name).trim()]);
    return res.status(200).json({ exists: result.rows.length > 0 });
  } catch (error) {
    console.error('Error checking store name:', error);
    return res.status(500).json({ message: 'Error checking store name' });
  }
};

/**
 * Sends a verification code to the current user's email WITHOUT creating a store.
 * This lets us verify ownership of the email before any store row is persisted, so an
 * abandoned setup never leaves an unverified store sitting on the chosen name.
 */
export const requestStoreSetupOtp = async (req: express.Request, res: express.Response) => {
  try {
    const user = req.user!;
    const { name } = req.body || {};

    if (!user || !user.id) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    if (!name || String(name).trim().length < 2) {
      return res.status(400).json({ message: 'Store name is required' });
    }

    if (!user.email) {
      return res.status(400).json({ message: 'Your account has no email on file to send a verification code to.' });
    }

    // Re-check name availability at request time for a fast, friendly failure.
    const existing = await db.query('SELECT id FROM stores WHERE LOWER(trim(name)) = LOWER($1) LIMIT 1', [String(name).trim()]);
    if (existing.rows.length > 0) {
      return res.status(400).json({ message: 'A store with this name already exists. Please choose a different name.' });
    }

    const otp = crypto.randomInt(100000, 999999).toString();
    const expires = new Date();
    expires.setHours(expires.getHours() + 1); // short-lived; the whole setup happens in one sitting

    await db.query(
      'UPDATE users SET store_setup_otp = $1, store_setup_otp_expires = $2, last_verification_sent_at = NOW() WHERE id = $3',
      [otp, expires, user.id]
    );

    // Fire and forget OTP email
    sendStoreOTPVerificationEmail(user.email, String(name).trim(), otp).catch(console.error);

    // Mask the email so the UI can show "code sent to j***@example.com" without exposing it fully.
    const [local, domain] = String(user.email).split('@');
    const maskedEmail = domain ? `${local.slice(0, 1)}***@${domain}` : undefined;

    return res.status(200).json({ message: 'Verification code sent', email: maskedEmail });
  } catch (error) {
    console.error('Error requesting store setup OTP:', error);
    return res.status(500).json({ message: 'Error sending verification code' });
  }
};

export const registerStore = async (req: express.Request, res: express.Response) => {

  try {
    const user = req.user!;
    const { name, phone, address, planId = 'plan_basic', paymentMethod = 'LENCO', otp } = req.body || {};

    if (!user || !user.id) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    // Store registration is for business accounts only. Customer and supplier
    // accounts are retired and cannot register a store.
    if (user.role === 'customer' || user.role === 'supplier') {
      return res.status(403).json({ message: 'This account type cannot register a store. Please sign up with a business account.' });
    }
    if (!name || String(name).trim().length < 2) {
      return res.status(400).json({ message: 'Store name is required' });
    }

    // The phone number is optional, but when given it has to be digits. The
    // registration form enforces that as you type; a request that skips the form
    // must not become the way a store's only callback number ends up as prose.
    // A single leading '+' is allowed for the country code, and separators are
    // stripped so the stored value is canonical whatever typed it.
    let normalizedPhone: string | null = null;
    if (phone !== undefined && phone !== null && String(phone).trim() !== '') {
      const raw = String(phone).trim();
      if (!/^\+?[0-9\s()-]+$/.test(raw)) {
        return res.status(400).json({ message: 'Phone number may only contain digits.' });
      }
      const digits = raw.replace(/\D/g, '');
      if (digits.length < 7 || digits.length > 15) {
        return res.status(400).json({ message: 'Phone number must be between 7 and 15 digits.' });
      }
      normalizedPhone = (raw.startsWith('+') ? '+' : '') + digits;
    }

    // If an OTP is supplied, this is the deferred-creation setup flow: the email is verified
    // up front and the store is created here, atomically, in a single request. We validate the
    // code BEFORE writing anything. (When no OTP is supplied we keep the legacy behaviour so the
    // public self-service signup in Register.tsx is unaffected.)
    const hasOtp = otp !== undefined && otp !== null && String(otp).trim() !== '';
    if (hasOtp) {
      const urow = (await db.query(
        'SELECT store_setup_otp, store_setup_otp_expires FROM users WHERE id = $1',
        [user.id]
      )).rows[0];
      if (!urow || !urow.store_setup_otp) {
        return res.status(400).json({ message: 'No verification in progress. Please request a new code.' });
      }
      if (urow.store_setup_otp !== String(otp).trim()) {
        return res.status(400).json({ message: 'Invalid verification code.' });
      }
      if (new Date(urow.store_setup_otp_expires) < new Date()) {
        return res.status(400).json({ message: 'Verification code has expired. Please request a new one.' });
      }
    }

    // 1. Check for uniqueness
    const existing = await db.query('SELECT id FROM stores WHERE LOWER(trim(name)) = LOWER($1) LIMIT 1', [String(name).trim()]);
    if (existing.rows.length > 0) {
      return res.status(400).json({ message: 'A store with this name already exists. Please choose a different name.' });
    }

    // How many shops this owner may run is a plan capacity. The first store is
    // always allowed — a new account has no plan to read yet, and refusing it
    // would make signing up impossible.
    if (user.role !== 'superadmin') {
      const ownedRes = await db.query(
        `SELECT COUNT(*)::int AS c FROM stores WHERE owner_id = $1 AND status <> 'inactive'`,
        [user.id],
      );
      const owned = ownedRes.rows[0]?.c ?? 0;
      if (owned > 0) {
        const { stores: storeLimit } = await limitsForOwner(user.id);
        if (!withinLimit(owned, storeLimit)) {
          return res.status(402).json({
            message: `Your plan covers ${describeLimit(storeLimit)} shop${storeLimit === 1 ? '' : 's'}. Upgrade to run more than one business.`,
            code: 'PLAN_LIMIT',
            limit: 'stores',
            allowed: storeLimit,
            used: owned,
          });
        }
      }
    }

    const storeId = generateId('store');
    const plan = (await getEffectivePlan(planId)) || SUBSCRIPTION_PLANS[0];

    // One connection for the whole sign-up. BEGIN and COMMIT on the shared pool
    // can each land on a different one, which left shops half made and
    // connections stuck inside a transaction when several people signed up.
    const client = await db._pool.connect();
    let committed = false;
    try {
      await client.query('BEGIN');

      // One free trial per person. Every extra shop used to start its own, so
      // opening a new shop every fortnight was free for ever. The phone number
      // counts too: a second email address is easier to get than a second line.
      const phone9 = (normalizedPhone || '').replace(/\D/g, '').slice(-9);
      const phoneKey = phone9.length === 9 ? phone9 : null;
      let trialUsed = false;
      if (user.role !== 'superadmin') {
        // Two sign-ups at once must not both find the trial unused.
        for (const who of [user.id, phoneKey].filter(Boolean).sort()) {
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`trial:${who}`]);
        }
        trialUsed = ((await client.query(
          'SELECT 1 FROM trial_claims WHERE owner_id = $1 OR phone9 = $2 LIMIT 1', [user.id, phoneKey],
        )).rowCount ?? 0) > 0;
        if (!trialUsed) {
          await client.query('INSERT INTO trial_claims (owner_id, phone9, first_shop) VALUES ($1, $2, $3)', [user.id, phoneKey, storeId]);
        }
      }

      // 2. The only free period a shop gets is TRIAL_DAYS, after which it pays.
      // With the trial already used, the shop is created and waits for its
      // first payment: dated past the grace days, so it asks for a plan at once.
      // When the email was verified up front (hasOtp), the store is created already verified and
      // we skip the legacy "store OTP" email. Otherwise we keep the old verify-after-create flow.
      const subscriptionStatus = trialUsed ? 'past_due' : 'trial';
      const trialEndsAt = (() => { const e = new Date(); e.setDate(e.getDate() + (trialUsed ? -(GRACE_DAYS + 1) : TRIAL_DAYS)); return e; })();
      // Store verification is about proving the owner's email. If the account
      // email is already verified (registration OTP or Google sign-in), the
      // store inherits it — no second OTP ceremony.
      const isVerifiedStore = hasOtp || !!user.isVerified;
      const storeOtp = isVerifiedStore ? null : crypto.randomInt(100000, 999999).toString();
      const storeOtpExpires = isVerifiedStore ? null : (() => { const e = new Date(); e.setHours(e.getHours() + 24); return e; })();

      await client.query(
        "INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at, is_verified, verification_token, verification_token_expires, owner_id) VALUES ($1, $2, 'active', $3, $4, $5, $6, $7, $8, $9)",
        [storeId, String(name).trim(), subscriptionStatus, planId, trialEndsAt, isVerifiedStore, storeOtp, storeOtpExpires, user.id]
      );

      // 3. Make the registering user an admin of the new store (superadmin keeps
      //    the platform role — registering a store must never demote it), set
      //    current store, and clear any pending setup OTP now that it's consumed.
      const newRole = user.role === 'superadmin' ? 'superadmin' : 'admin';
      await client.query(
        'UPDATE users SET role = $1, current_store_id = $2, store_setup_otp = NULL, store_setup_otp_expires = NULL WHERE id = $3',
        [newRole, storeId, user.id]
      );

      // 4. Initialize the new store with defaults (creates the store_settings row).
      const businessTypes = req.body.businessTypes || [];
      await storeInitService.initializeNewStore(storeId, String(name).trim(), businessTypes, normalizedPhone ?? undefined, address, client);
      await client.query('COMMIT');
      committed = true;
      invalidateUserCache(user.id);
      SocketService.getInstance()?.dropUser(user.id);

      // Fire and forget OTP email (legacy verify-after-create path only)
      if (!isVerifiedStore && user.email) {
        sendStoreOTPVerificationEmail(user.email, String(name).trim(), storeOtp!).catch(console.error);
      }

      // Grant the premium add-ons for the duration of the intro trial so the user
      // experiences the paid features. The lifecycle job revokes these at trial end
      // unless they pay (which re-grants the plan's modules).
      if (subscriptionStatus === 'trial') {
        try {
          await setEnabledModules(storeId, [...TRIAL_MODULES]);
        } catch (modErr) {
          console.error('Failed to grant trial modules:', modErr);
        }
      }

      // Records who referred them, and credits anything they had already
      // earned. Their referrer is paid on their first payment (never throws).
      await referralService.onShopOpened(user.id, req.body.referralCode);

      // 5. Paid plan + an actionable payment method → initiate payment now.
      // Otherwise the store simply starts its trial and pays in-app later —
      // initiating unconditionally used to create a dangling 'pending'
      // subscription_payments row for every self-service registration.
      let paymentInfo = null;
      if (plan.price > 0 && paymentMethod === 'mobile-money' && normalizedPhone) {
        try {
          paymentInfo = await subscriptionService.initiatePayment(storeId, planId, paymentMethod, normalizedPhone);
        } catch (payErr) {
          console.error('Error initiating initial payment:', payErr);
          // We don't fail registration, but we tell the user they need to pay
        }
      }

      const store = (await db.query('SELECT id, name, subscription_status, subscription_plan, created_at FROM stores WHERE id = $1', [storeId])).rows[0];

      return res.status(201).json(toCamelCase({
        store,
        payment: paymentInfo,
        trialUsed,
        ...(trialUsed ? { message: 'Your free trial was used on your first shop, so this one starts when you choose a plan.' } : {}),
      }));

    } catch (err) {
      if (!committed) await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } catch (error: any) {
    // Unique-index race: two requests claimed the same name between the SELECT
    // check and the INSERT — surface it as the same friendly validation error.
    if (error?.code === '23505') {
      return res.status(400).json({ message: 'A store with this name already exists. Please choose a different name.' });
    }
    console.error('Error registering store:', error);
    return res.status(500).json({ message: 'Error registering store' });
  }
};

export const verifyStoreRegistration = async (req: express.Request, res: express.Response) => {
  try {
    const { storeId, otp } = req.body;
    if (!storeId || !otp) {
      return res.status(400).json({ message: 'Store ID and OTP are required' });
    }

    const storeRes = await db.query(
      'SELECT id, verification_token, verification_token_expires FROM stores WHERE id = $1',
      [storeId]
    );

    if (storeRes.rows.length === 0) {
      return res.status(404).json({ message: 'Store not found' });
    }

    const store = storeRes.rows[0];

    if (!store.verification_token) {
      return res.status(400).json({ message: 'Store is already verified or no OTP requested' });
    }

    if (store.verification_token !== String(otp).trim()) {
      return res.status(400).json({ message: 'Invalid OTP' });
    }

    if (new Date(store.verification_token_expires) < new Date()) {
      return res.status(400).json({ message: 'OTP has expired' });
    }

    // Mark as verified
    await db.query(
      'UPDATE stores SET is_verified = TRUE, verification_token = NULL, verification_token_expires = NULL WHERE id = $1',
      [storeId]
    );

    return res.status(200).json({ message: 'Store successfully verified' });
  } catch (error) {
    console.error('Error verifying store OTP:', error);
    return res.status(500).json({ message: 'Error verifying store OTP' });
  }
};

// ── Multi-Store Manager ───────────────────────────────────────────────────────

/** Every business the current user owns (for the Multi-Store Manager). */
export const getMyStores = async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user!.id;
    const currentStoreId = req.user?.currentStoreId;
    const result = await db.query(
      `SELECT id, name, status, subscription_status, subscription_plan, subscription_ends_at, is_verified, created_at
       FROM stores WHERE owner_id = $1 ORDER BY created_at ASC`,
      [userId],
    );
    const stores = result.rows.map((s: any) => ({
      id: s.id,
      name: s.name,
      status: s.status,
      subscriptionStatus: s.subscription_status,
      subscriptionPlan: s.subscription_plan,
      subscriptionEndsAt: s.subscription_ends_at,
      isVerified: s.is_verified,
      createdAt: s.created_at,
      isCurrent: s.id === currentStoreId,
    }));
    res.json(stores);
  } catch (error: any) {
    console.warn('[stores] my-stores failed:', error.message);
    res.json([]);
  }
};

/**
 * Portfolio summary for the Business Manager hub: per-store KPIs and a daily
 * revenue trend for every business the user owns, plus combined totals — in
 * one round trip. Window semantics: `days=1` = today (from midnight),
 * `days=7` = last 7 calendar days, etc.; the delta baseline (`prevRevenue`)
 * is the equal-length window immediately before.
 */
export const getMyStoresSummary = async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user!.id;
    const currentStoreId = req.user?.currentStoreId;
    const days = Math.min(Math.max(parseInt(String(req.query.days ?? '7'), 10) || 7, 1), 90);

    const storesRes = await db.query(
      `SELECT id, name, status, subscription_status, subscription_plan, subscription_ends_at, is_verified, created_at
       FROM stores WHERE owner_id = $1 ORDER BY created_at ASC`,
      [userId],
    );
    if (storesRes.rows.length === 0) {
      return res.json({ days, stores: [], totals: null });
    }
    const ids = storesRes.rows.map((r: any) => r.id);

    // Day-boundary windows in the SHOP's timezone, not the server's (UTC in
    // our containers, which split every Lusaka day at 02:00). Current =
    // [start of today - (days-1)d, now]; previous = the same ELAPSED slice of
    // the period before, so a part-day today is compared with a part-day,
    // the rule every other dashboard follows (services/metricsPeriod).
    const addDays = (day: string, k: number) => {
      const [y, m, d] = day.split('-').map(Number);
      return new Date(Date.UTC(y, m - 1, d + k)).toISOString().slice(0, 10);
    };
    const todayLocal = localDateOf(Date.now());
    const firstDay = addDays(todayLocal, -(days - 1));
    const windowStart = new Date(dayStartIso(firstDay));
    const prevStart = new Date(dayStartIso(addDays(firstDay, -days)));
    const prevEnd = new Date(Math.min(prevStart.getTime() + (Date.now() - windowStart.getTime()), windowStart.getTime()));
    const tz = BUSINESS_TZ.replace(/'/g, '');

    const [curSales, prevSales, trendRes, refundsRes, refundTrendRes, productsRes, customersRes, usersRes] = await Promise.all([
      db.query(
        // Same revenue definition as every other screen: ex-tax, net of the
        // order discount, cancelled sales excluded. This used SUM(total) —
        // tax-inclusive and refund-blind — so the portfolio read higher than
        // each store's own dashboard. Refunds are subtracted below, dated by
        // the RETURN, exactly as the dashboard does it.
        `SELECT s.store_id, COALESCE(SUM(${SALE_REVENUE}),0)::float AS revenue, COUNT(*)::int AS transactions
         FROM sales s
         WHERE s.store_id = ANY($1) AND s."timestamp" >= $2 AND ${NOT_CANCELLED}
         GROUP BY s.store_id`,
        [ids, windowStart],
      ),
      db.query(
        `SELECT s.store_id, COALESCE(SUM(${SALE_REVENUE}),0)::float AS revenue
         FROM sales s
         WHERE s.store_id = ANY($1) AND s."timestamp" >= $2 AND s."timestamp" < $3 AND ${NOT_CANCELLED}
         GROUP BY s.store_id`,
        [ids, prevStart, prevEnd],
      ),
      db.query(
        `SELECT s.store_id, to_char(timezone('${tz}', s."timestamp"), 'YYYY-MM-DD') AS day,
                COALESCE(SUM(${SALE_REVENUE}),0)::float AS revenue
         FROM sales s
         WHERE s.store_id = ANY($1) AND s."timestamp" >= $2 AND ${NOT_CANCELLED}
         GROUP BY 1, 2`,
        [ids, windowStart],
      ),
      // Refunds by store, dated by the return — subtracted from the windows
      // above so a refund reduces the period it happened in.
      db.query(
        `SELECT store_id,
                COALESCE(SUM(subtotal_amount) FILTER (WHERE "timestamp" >= $2), 0)::float AS refunds,
                COALESCE(SUM(subtotal_amount) FILTER (WHERE "timestamp" >= $3 AND "timestamp" < $4), 0)::float AS prev_refunds
         FROM returns WHERE store_id = ANY($1) AND "timestamp" >= $3
         GROUP BY store_id`,
        [ids, windowStart, prevStart, prevEnd],
      ),
      db.query(
        `SELECT store_id, to_char(timezone('${tz}', "timestamp"), 'YYYY-MM-DD') AS day,
                COALESCE(SUM(subtotal_amount),0)::float AS refunds
         FROM returns WHERE store_id = ANY($1) AND "timestamp" >= $2
         GROUP BY 1, 2`,
        [ids, windowStart],
      ),
      db.query(
        // Low stock by THE reorder rule (services/reorder): it used
        // COALESCE(reorder_point, 5), which ignored the shop's own threshold.
        `SELECT p.store_id,
                COUNT(*) FILTER (WHERE p.status = 'active')::int AS products_count,
                COUNT(*) FILTER (WHERE ${lowStockSql('p', 'ss.low_stock_threshold')})::int AS low_stock_count,
                COALESCE(SUM(p.stock * COALESCE(p.cost_price, 0)) FILTER (WHERE p.status = 'active'), 0)::float AS inventory_value,
                COALESCE(SUM(p.stock * COALESCE(p.price, 0)) FILTER (WHERE p.status = 'active' AND p.track_stock IS NOT FALSE), 0)::float AS inventory_retail_value
         FROM products p LEFT JOIN store_settings ss ON ss.store_id = p.store_id
         WHERE p.store_id = ANY($1) GROUP BY p.store_id`,
        [ids],
      ),
      db.query(
        `SELECT store_id, COUNT(*)::int AS customers_count FROM customers WHERE store_id = ANY($1) GROUP BY store_id`,
        [ids],
      ),
      db.query(
        `SELECT current_store_id AS store_id, COUNT(*)::int AS users_count FROM users WHERE current_store_id = ANY($1) GROUP BY 1`,
        [ids],
      ),
    ]);

    const byStore = <T extends { store_id: string }>(rows: T[]) => new Map(rows.map(r => [r.store_id, r]));
    const cur = byStore(curSales.rows);
    const prev = byStore(prevSales.rows);
    const refunds = byStore(refundsRes.rows);
    const prod = byStore(productsRes.rows);
    const cust = byStore(customersRes.rows);
    const usrs = byStore(usersRes.rows);

    // Revenue per store per day, with every day of the window present (0-filled).
    const dayKeys: string[] = [];
    for (let i = 0; i < days; i++) dayKeys.push(addDays(firstDay, i));
    const trendMap = new Map<string, Map<string, number>>();
    for (const row of trendRes.rows as any[]) {
      if (!trendMap.has(row.store_id)) trendMap.set(row.store_id, new Map());
      trendMap.get(row.store_id)!.set(row.day, Number(row.revenue) || 0);
    }
    // A refund reduces the day it was given, not the day of the original sale.
    for (const row of refundTrendRes.rows as any[]) {
      if (!trendMap.has(row.store_id)) trendMap.set(row.store_id, new Map());
      const day = trendMap.get(row.store_id)!;
      day.set(row.day, (day.get(row.day) || 0) - (Number(row.refunds) || 0));
    }

    const stores = storesRes.rows.map((s: any) => {
      const c: any = cur.get(s.id) || {};
      const p: any = prev.get(s.id) || {};
      const pr: any = prod.get(s.id) || {};
      const cu: any = cust.get(s.id) || {};
      const us: any = usrs.get(s.id) || {};
      const tm = trendMap.get(s.id);
      return {
        id: s.id,
        name: s.name,
        status: s.status,
        subscriptionStatus: s.subscription_status,
        subscriptionPlan: s.subscription_plan,
        subscriptionEndsAt: s.subscription_ends_at,
        isVerified: s.is_verified,
        createdAt: s.created_at,
        isCurrent: s.id === currentStoreId,
        revenue: (Number(c.revenue) || 0) - (Number((refunds.get(s.id) as any)?.refunds) || 0),
        prevRevenue: (Number(p.revenue) || 0) - (Number((refunds.get(s.id) as any)?.prev_refunds) || 0),
        transactions: Number(c.transactions) || 0,
        productsCount: Number(pr.products_count) || 0,
        lowStockCount: Number(pr.low_stock_count) || 0,
        inventoryValue: Number(pr.inventory_value) || 0,
        inventoryRetailValue: Number(pr.inventory_retail_value) || 0,
        customersCount: Number(cu.customers_count) || 0,
        usersCount: Number(us.users_count) || 0,
        trend: dayKeys.map(day => ({ date: day, revenue: tm?.get(day) || 0 })),
      };
    });

    const totals = stores.reduce((t, s) => ({
      revenue: t.revenue + s.revenue,
      prevRevenue: t.prevRevenue + s.prevRevenue,
      transactions: t.transactions + s.transactions,
      productsCount: t.productsCount + s.productsCount,
      lowStockCount: t.lowStockCount + s.lowStockCount,
      inventoryValue: t.inventoryValue + s.inventoryValue,
      inventoryRetailValue: t.inventoryRetailValue + s.inventoryRetailValue,
      customersCount: t.customersCount + s.customersCount,
      usersCount: t.usersCount + s.usersCount,
    }), { revenue: 0, prevRevenue: 0, transactions: 0, productsCount: 0, lowStockCount: 0, inventoryValue: 0, inventoryRetailValue: 0, customersCount: 0, usersCount: 0 });

    return res.json({ days, stores, totals });
  } catch (error: any) {
    console.error('[stores] my-stores summary failed:', error.message);
    return res.status(500).json({ message: 'Failed to load businesses summary.' });
  }
};

/** Switch the active business — only among stores the user owns. */
export const switchStore = async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user!.id;
    const { storeId } = req.body || {};
    if (!storeId) return res.status(400).json({ message: 'Choose which shop this is for.' });
    const owns = await db.query('SELECT id FROM stores WHERE id = $1 AND owner_id = $2', [storeId, userId]);
    if ((owns.rowCount ?? 0) === 0) return res.status(403).json({ message: 'You do not have access to that business.' });
    await db.query('UPDATE users SET current_store_id = $1 WHERE id = $2', [storeId, userId]);
    invalidateUserCache(userId);
    SocketService.getInstance()?.dropUser(userId);
    res.json({ success: true, storeId });
  } catch (error: any) {
    res.status(500).json({ message: error.message || 'Failed to switch business.' });
  }
};

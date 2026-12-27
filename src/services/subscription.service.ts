import { round2 } from '../utils/money';
import db from '../db_client';
// @ts-ignore
import { v4 as uuidv4 } from 'uuid';
import axios from 'axios';
import dotenv from 'dotenv';
import LencoService from './lenco.service';
import { notifyStoreOwner } from './email-template.service';
import { setEnabledModules } from './entitlements.service';
import { referralService } from './referral.service';
import {
    modulesForPlan as catalogModulesForPlan,
    effectivePlans,
    EffectivePlan,
} from './catalog.service';
import { processSuccessfulModulePayment } from './module-purchase.service';
import { PLANS, PlanDef, PlanLimits } from './plans';
import { collectedProblem } from './collected';

dotenv.config();

const getLencoConfig = () => ({
    secretKey: process.env.LENCO_SECRET_KEY,
    baseUrl: (process.env.LENCO_API_BASE_URL || 'https://api.lenco.co/access/v2').replace(/\/+$/, '')
});

/**
 * A tier as everything outside the catalogue sees it: what it is called, what
 * it costs, what it promises, how much of the product it holds and which paid
 * capabilities it includes.
 *
 * `limits` and `moduleIds` are carried here deliberately. Without them a
 * Super Admin could set a seat ceiling or move a capability between tiers and
 * nothing downstream would ever see it — the capacity check and the clients
 * both read a tier through this shape.
 */
export interface SubscriptionPlan {
    id: string;
    name: string;
    price: number;
    currency: string;
    interval: 'month' | 'year';
    description: string;
    features: string[];
    aiRequestsLimit: number; // Monthly limit, -1 for unlimited
    /** Capacity: shops / seats / products / AI requests. `-1` = unlimited. */
    limits: PlanLimits;
    /** Paid capabilities this tier includes (core ones are implicit). */
    moduleIds: string[];
    isPopular: boolean;
    sortOrder: number;
    /**
     * The yearly discount, as a percentage. It is one global setting
     * (`ANNUAL_DISCOUNT_PERCENT`), repeated on every tier so the pricing API
     * stays a plain array — without it the clients were printing "save 20%"
     * from a constant of their own while the server charged something else.
     */
    annualDiscountPercent: number;
}

/**
 * The shipped tier table, in this shape: the fallback for when the Super Admin
 * catalogue cannot be read. Derived from the one tier table in
 * `services/plans.ts` — never edit prices or copy here. The reasoning behind
 * them is in `salepilot/PRICING.md`.
 */
/** Annual discount, e.g. 20 = pay 12 months at 20% off (≈ 9.6 months). */
export const ANNUAL_DISCOUNT_PERCENT = parseInt(process.env.ANNUAL_DISCOUNT_PERCENT || '20', 10);

const toSubscriptionPlan = (p: PlanDef | EffectivePlan): SubscriptionPlan => ({
    id: p.id,
    name: p.name,
    price: p.price,
    currency: p.currency,
    interval: p.interval,
    description: p.description,
    features: [...p.features],
    aiRequestsLimit: p.limits.aiRequests,
    limits: { ...p.limits },
    moduleIds: [...p.modules],
    isPopular: p.isPopular,
    sortOrder: p.sortOrder,
    annualDiscountPercent: ANNUAL_DISCOUNT_PERCENT,
});

export const SUBSCRIPTION_PLANS: SubscriptionPlan[] = PLANS.map(toSubscriptionPlan);

/**
 * The tiers on sale, as configured. This is what `GET /subscriptions/plans`
 * answers, so a price, a name, a bullet, a capacity or a capability edited in
 * the Super Admin console is what every pricing screen — web, Windows,
 * Android — then shows, and what the clients gate on.
 */
export const getPlans = async (): Promise<SubscriptionPlan[]> => {
    try {
        const plans = await effectivePlans(false);
        if (plans.length) return plans.map(toSubscriptionPlan);
    } catch (e: any) {
        console.warn('[subscription] catalog plans unavailable, using constants:', e.message);
    }
    return SUBSCRIPTION_PLANS;
};

/** Static lookup (shipped table only) — for the few callers that must be sync. */
export const getPlanById = (planId: string) => {
    return SUBSCRIPTION_PLANS.find(p => p.id === planId);
};

/**
 * One tier as configured — the price that gets charged, the capacity that gets
 * enforced, the capabilities that get granted. Withdrawn tiers are included: a
 * store already sitting on one still has to be able to renew.
 */
export const getEffectivePlan = async (planId: string): Promise<SubscriptionPlan | undefined> => {
    try {
        const found = (await effectivePlans(true)).find(p => p.id === planId);
        if (found) return toSubscriptionPlan(found);
    } catch { /* fall through to the shipped table */ }
    return SUBSCRIPTION_PLANS.find(p => p.id === planId);
};

export type BillingCycle = 'monthly' | 'annual';


const normalizeCycle = (c?: string): BillingCycle => (c === 'annual' || c === 'year' || c === 'yearly' ? 'annual' : 'monthly');

/** The amount to charge for a plan given the billing cycle (annual applies the discount). */
export const chargeForCycle = (monthlyPrice: number, cycle: BillingCycle): number =>
    cycle === 'annual' ? Math.round(monthlyPrice * 12 * (1 - ANNUAL_DISCOUNT_PERCENT / 100)) : monthlyPrice;

/** A subscription payment that was really made. Pending and cancelled rows have no date paid, and are not income. */
export const PAID = `paid_at IS NOT NULL`;

export const subscriptionService = {
    getPlans,
    getPlanById,
    initiatePayment: (async (...args: any[]) => {
        // @ts-ignore
        return initiatePayment(...args);
    }) as any, // Placeholder for type safety if needed, or just export the functions
    verifyPayment: (async (...args: any[]) => {
        // @ts-ignore
        return verifyPayment(...args);
    }) as any
};

/** Run `fn` in a transaction holding the store's row, so its credit cannot be spent twice. */
const withStoreLock = async <T>(storeId: string, fn: (client: any) => Promise<T>): Promise<T> => {
    const client = await db._pool.connect();
    try {
        await client.query('BEGIN');
        await client.query('SELECT 1 FROM stores WHERE id = $1 FOR UPDATE', [storeId]);
        const out = await fn(client);
        await client.query('COMMIT');
        return out;
    } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
    } finally {
        client.release();
    }
};

/** Give back credit still reserved by a store's unpaid payments (one, or all of them). */
const returnHeldCredit = (client: any, storeId: string, reference: string | null = null) => client.query(
    `WITH released AS (
         UPDATE subscription_payments SET discount_held = FALSE
          WHERE store_id = $1 AND discount_held AND ($2::text IS NULL OR reference = $2)
          RETURNING discount_applied
     )
     UPDATE stores
        SET discount_balance = COALESCE(discount_balance, 0) + (SELECT SUM(discount_applied) FROM released)
      WHERE id = $1 AND EXISTS (SELECT 1 FROM released)`,
    [storeId, reference],
);

/**
 * Open a pending payment with the store's referral credit taken off it.
 *
 * The credit is RESERVED here, not spent: it is spent when the payment
 * completes and returned when it fails, is cancelled or goes stale. Opening a
 * new payment also takes back whatever an earlier abandoned one was holding,
 * so closing the checkout and trying again keeps the discount.
 */
const openPayment = (p: {
    storeId: string; planId: string; method: string; reference: string;
    cycle: BillingCycle; currency: string; charge: number; notes: string;
}) => withStoreLock(p.storeId, async (client) => {
    await returnHeldCredit(client, p.storeId);
    const { rows } = await client.query('SELECT discount_balance FROM stores WHERE id = $1', [p.storeId]);
    const discount = Math.max(0, Math.min(Number(rows[0]?.discount_balance) || 0, p.charge));
    const amount = round2(p.charge - discount);
    if (discount > 0) {
        await client.query('UPDATE stores SET discount_balance = discount_balance - $1 WHERE id = $2', [discount, p.storeId]);
    }
    const paymentId = `pay_${uuidv4()}`;
    // billing_cycle drives the period extended on success
    await client.query(
        `INSERT INTO subscription_payments
            (id, store_id, amount, currency, plan_id, method, reference, notes, billing_cycle, created_at, status,
             discount_applied, discount_held)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), 'pending', $10, $11)`,
        [paymentId, p.storeId, amount, p.currency, p.planId, amount > 0 ? p.method : 'referral-credit', p.reference, p.notes, p.cycle, discount, discount > 0],
    );
    return { paymentId, amount, discount };
});

/** The gateway says this one is dead: close it and return its credit. */
const failPayment = (storeId: string, reference: string) => withStoreLock(storeId, async (client) => {
    await client.query(
        `UPDATE subscription_payments SET status = 'failed' WHERE reference = $1 AND store_id = $2 AND status = 'pending'`,
        [reference, storeId],
    );
    await returnHeldCredit(client, storeId, reference);
});

/** The gateway took money, but not the money that was due. The plan does not start. */
export class ShortPaymentError extends Error {}

/** Keep the money on record for support to sort out, and stop asking about it. */
const holdShortPayment = (payment: any, problem: string) => withStoreLock(payment.store_id, async (client) => {
    await client.query(
        `UPDATE subscription_payments
            SET status = 'short_paid', notes = CONCAT_WS(' | ', NULLIF(notes, ''), $2::text)
          WHERE id = $1 AND status NOT IN ('completed', 'short_paid')`,
        [payment.id, problem],
    );
    await returnHeldCredit(client, payment.store_id, payment.reference);
});

/**
 * Mark a payment completed, spend its credit and extend the subscription, all
 * in one transaction: a crash between the two used to leave a payment marked
 * completed that had bought nothing. False if it was already completed, so two
 * confirmations of one payment cannot both extend.
 */
const completePayment = (payment: any, transactionId: string | null) => withStoreLock(payment.store_id, async (client) => {
    const { rows } = await client.query('SELECT status, discount_applied, discount_held FROM subscription_payments WHERE id = $1 FOR UPDATE', [payment.id]);
    if (rows[0].status === 'completed') return false;
    await client.query(
        `UPDATE subscription_payments
            SET paid_at = NOW(), status = 'completed', transaction_id = $1, discount_held = FALSE
          WHERE id = $2`,
        [transactionId, payment.id],
    );
    // Written off as dead, its credit returned, and then the money arrived
    // after all: the discount was given, so it comes off the balance again.
    if (!rows[0].discount_held && Number(rows[0].discount_applied) > 0) {
        await client.query(
            'UPDATE stores SET discount_balance = GREATEST(0, COALESCE(discount_balance, 0) - $1) WHERE id = $2',
            [rows[0].discount_applied, payment.store_id],
        );
    }

    // From the LATER of now and the current end, so a renewal stacks on top of
    // the time remaining instead of cutting it short.
    const cur = await client.query('SELECT subscription_ends_at FROM stores WHERE id = $1', [payment.store_id]);
    const curEnd = cur.rows[0]?.subscription_ends_at ? new Date(cur.rows[0].subscription_ends_at) : null;
    const endDate = new Date(curEnd && curEnd.getTime() > Date.now() ? curEnd : new Date());
    endDate.setMonth(endDate.getMonth() + (payment.billing_cycle === 'annual' ? 12 : 1));
    await client.query(
        `UPDATE stores
            SET subscription_status = 'active',
                subscription_plan = $1,
                subscription_ends_at = $2,
                subscription_billing_cycle = $4,
                plan_renewal_attempts = 0,
                updated_at = NOW()
          WHERE id = $3`,
        [payment.plan_id || 'plan_pro', endDate, payment.store_id, payment.billing_cycle || 'monthly'],
    );
    return true;
});

export const initiatePayment = async (storeId: string, planId: string, method: string, phoneNumber?: string, billingCycle?: string) => {
    // Charge the Super-Admin-configured price (catalog), not a hardcoded constant.
    const plan = await getEffectivePlan(planId);
    if (!plan) throw new Error('Invalid plan selected');

    const cycle = normalizeCycle(billingCycle);
    const baseCharge = chargeForCycle(plan.price, cycle); // annual applies the discount
    const currency = plan.currency;

    // Use a unique reference for Lenco
    const reference = `SP_SUB_${Date.now()}_${storeId.substring(0, 8).toUpperCase()}`;

    const { paymentId, amount: finalAmount, discount: appliedDiscount } = await openPayment({
        storeId, planId, method, reference, cycle, currency, charge: baseCharge,
        notes: `Plan: ${plan.name} (${cycle}), Phone: ${phoneNumber || 'N/A'}`,
    });

    // Referral credit covered the whole charge. There is nothing to collect,
    // and the gateway refuses a K0 collection, so the plan starts now.
    if (finalAmount <= 0) {
        await processSuccessfulPayment(reference, {});
        return {
            paymentId, reference, amount: 0, appliedDiscount, currency,
            status: 'completed', lencoResult: null,
            message: 'Paid in full with your referral credit.',
        };
    }

    let lencoResult = null;
    if (method === 'mobile-money' && phoneNumber) {
        try {
            // Determine operator - simple logic or pass from frontend
            // For now, assume Airtel if it starts with 097/077 or MTN if 096/076
            lencoResult = await LencoService.chargeMobileMoney(finalAmount, reference, phoneNumber);
        } catch (error) {
            console.error('Failed to trigger direct mobile money charge:', error);
            // We don't throw here, as we still have the reference and can fallback to widget if needed
        }
    }

    return {
        paymentId,
        reference,
        amount: finalAmount,
        appliedDiscount,
        currency,
        status: 'pending',
        lencoResult,
        message: method === 'mobile-money' ? 'Payment initiated. Please check your phone for a prompt.' : 'Payment initiated. Proceed with Lenco popup.'
    };
};

/**
 * A payment reference is attacker-controlled path input on its way to Lenco.
 * Two separate problems come with it, so both are closed here:
 *
 *  - Shape. Unencoded, a reference containing `../` walks off
 *    /collections/status/ onto any other endpoint of the Lenco API, carrying
 *    our live secret key. Only our own reference alphabet is accepted, and the
 *    value is still URL-encoded before it is interpolated.
 *  - Ownership. The reference alone used to be enough: the row was looked up
 *    globally, so any store owner could settle or cancel another store's
 *    payment. Callers must now say which store they are acting for.
 */
const REFERENCE_RE = /^[A-Za-z0-9_-]{1,80}$/;

const assertOwnedReference = async (reference: string, storeId: string) => {
    if (!REFERENCE_RE.test(reference)) {
        const err: any = new Error('Invalid payment reference');
        err.status = 400;
        throw err;
    }
    const owned = await db.query(
        'SELECT 1 FROM subscription_payments WHERE reference = $1 AND store_id = $2',
        [reference, storeId]
    );
    if (owned.rowCount === 0) {
        // Deliberately indistinguishable from a reference that does not exist:
        // a different message here would confirm other stores' references.
        const err: any = new Error('Payment not found');
        err.status = 404;
        throw err;
    }
};

export const verifyPayment = async (reference: string, storeId: string) => {
    await assertOwnedReference(reference, storeId);
    // Already settled — including a payment referral credit covered in full,
    // which the gateway has never heard of.
    const settled = await db.query(
        `SELECT id FROM subscription_payments WHERE reference = $1 AND store_id = $2 AND status = 'completed'`,
        [reference, storeId],
    );
    if (settled.rowCount) return { success: true, status: 'completed', paymentId: settled.rows[0].id };
    try {
        const { secretKey, baseUrl } = getLencoConfig();
        const response = await axios.get(`${baseUrl}/collections/status/${encodeURIComponent(reference)}`, {
            headers: {
                'Authorization': `Bearer ${secretKey}`
            }
        });

        const lencoData = response.data;

        const lencoStatus = lencoData.data?.status;

        if (lencoData.status && lencoStatus === 'successful') {
            const paymentId = await processSuccessfulPayment(reference, lencoData.data);
            // The Android app polls for `status`; the web reads `success`.
            return { success: true, status: 'completed', paymentId };
        } else if (lencoData.status && lencoStatus !== 'failed') {
            return { success: false, pending: true, status: 'pending', message: `Payment status: ${lencoStatus || 'processing'}` };
        }

        if (lencoStatus === 'failed') await failPayment(storeId, reference);
        return { success: false, status: 'failed', message: lencoData.data?.reasonForFailure || `Payment ${lencoStatus || 'failed'}` };
    } catch (error: any) {
        if (error instanceof ShortPaymentError) {
            return { success: false, status: 'failed', message: `${error.message} Your plan has not started. Contact SalePilot support with reference ${reference}.` };
        }
        console.error('Lenco Verification Error:', error.response?.data || error.message);
        throw new Error('Failed to verify payment with Lenco');
    }
};

const processSuccessfulPayment = async (reference: string, lencoDetails: any) => {
    // 1. Get payment details from our DB
    const paymentRes = await db.query('SELECT * FROM subscription_payments WHERE reference = $1', [reference]);
    if (paymentRes.rowCount === 0) throw new Error('Payment record not found');

    const payment = paymentRes.rows[0];
    const storeId = payment.store_id;
    if (payment.status === 'completed') return payment.id;

    // Nothing is due when referral credit covered it all.
    if (Number(payment.amount) > 0) {
        const problem = collectedProblem(lencoDetails, payment);
        if (problem) {
            console.error(`[subscription] ${reference} not applied: ${problem}`);
            await holdShortPayment(payment, problem);
            throw new ShortPaymentError(problem);
        }
    }

    // Add-on purchases are tagged with module_ids — process them as à-la-carte
    // grants (their own billing periods) rather than a plan subscription.
    if (Array.isArray(payment.module_ids) && payment.module_ids.length > 0) {
        return processSuccessfulModulePayment(reference, lencoDetails);
    }

    // 2. Mark payment as completed, spending any referral credit on it
    if (!await completePayment(payment, lencoDetails.lencoReference ?? null)) {
        return payment.id; // Already processed
    }
    await referralService.onPayment(storeId, Number(payment.amount));

    const planId = payment.plan_id || 'plan_pro';

    // Reconcile the tier checkout with the entitlement system: grant the modules
    // this plan includes (free-core + paid add-ons model). Without this, a paying
    // customer would still hit every premium paywall.
    try {
        await setEnabledModules(storeId, await catalogModulesForPlan(planId));
    } catch (modErr) {
        console.error('Failed to grant plan modules after payment:', modErr);
    }

    // 4. Invalidate cache for users of this store (or just the processing user)
    // For simplicity, we invalidate the cache if we had a userId, but we don't have it here easily.
    // However, the middleware will fetch fresh data if /api/auth/me is called.
    // To be safe, we can't easily find all userIds for this store without another query.
    // We'll skip explicit invalidation for now as the 60s TTL is short enough, 
    // or we can just hope the frontend refetches user info.

    // --- Subscription Activated email (configurable engine) ---
    try {
        await notifyStoreOwner('SUBSCRIPTION_ACTIVE', storeId, {
            planId: payment.plan_id || 'plan_pro',
            paymentId: payment.id,
        });
    } catch (eventError) {
        console.error('Failed to trigger subscription event:', eventError);
    }
    // ----------------------------------------------------

    // --- Push Notification for Subscription ---
    try {
        const { pushService } = await import('./push.service');
        const userRes = await db.query('SELECT id FROM users WHERE current_store_id = $1', [storeId]);
        const userIds = userRes.rows.map(u => u.id);
        if (userIds.length > 0) {
            await pushService.sendToUsers(userIds, {
                title: 'Subscription Active! ✨',
                // The tier's configured NAME, not its frozen id: nobody bought
                // "plan_pro", they bought whatever the pricing page calls it.
                body: `Your store is now on the ${(await getEffectivePlan(payment.plan_id))?.name || 'new'} plan. Thank you for your support!`,
                url: '/settings/subscription'
            });
        }
    } catch (pushErr) {
        console.error('Push failed for subscription active:', pushErr);
    }
    // ----------------------------------------------------

    return payment.id;
}

export const cancelPayment = async (reference: string, storeId: string) => {
    await assertOwnedReference(reference, storeId);
    // store_id is repeated in the UPDATE itself, so the write is scoped even if
    // a future caller reaches this without the check above.
    const result = await db.query(
        'UPDATE subscription_payments SET status = $1 WHERE reference = $2 AND store_id = $4 AND status = $3 RETURNING *',
        ['cancelled', reference, 'pending', storeId]
    );
    if (result.rowCount === 0) {
        throw new Error('Payment not found or already processed');
    }
    await withStoreLock(storeId, client => returnHeldCredit(client, storeId, reference));

    // Best effort to notify Lenco
    await LencoService.cancelTransaction(reference);

    // --- Subscription Cancelled email (configurable engine) ---
    if (result.rowCount && result.rowCount > 0) {
        try {
            const payment = result.rows[0];
            await notifyStoreOwner('SUBSCRIPTION_CANCELLED', payment.store_id, {
                planId: payment.plan_id || 'unknown',
                paymentId: payment.id,
            });
        } catch (eventError) {
            console.error('Failed to trigger subscription cancel event:', eventError);
        }
    }
    // ----------------------------------------------------

    return result.rows[0];
};

export const getSubscriptionHistory = async (storeId: string) => {
    const result = await db.query(
        `SELECT * FROM subscription_payments 
         WHERE store_id = $1 
         ORDER BY created_at DESC`,
        [storeId]
    );

    // Names off the configured catalogue, withdrawn tiers included, so an
    // invoice says what the shop believes it bought — a tier renamed in the
    // console reads by its new name, and a tier a Super Admin created reads by
    // its own name instead of being mislabelled as one of the shipped three.
    const plans = await effectivePlans(true).catch(() => SUBSCRIPTION_PLANS as any[]);

    return result.rows.map(row => {
        const isAddon = Array.isArray(row.module_ids) && row.module_ids.length > 0;
        // An id in no catalogue and no shipped tier prints as itself. It used to
        // print as SUBSCRIPTION_PLANS[1] — every unknown plan showed up on the
        // shop's own invoice list as "Shop", whatever it had actually paid for.
        const planLabel = plans.find((p: any) => p.id === row.plan_id)?.name
            || SUBSCRIPTION_PLANS.find(p => p.id === row.plan_id)?.name
            || row.plan_id
            || 'Subscription';
        const planName = isAddon
            ? (row.module_ids.length > 1 ? `Add-ons (${row.module_ids.length})` : 'Add-on')
            : `${planLabel}${row.billing_cycle === 'annual' ? ' (yearly)' : ''}`;
        // A payment recorded by hand carries no reference and, on older rows, no
        // created_at. Both used to reach `null.substring(...)` / an Invalid Date
        // and throw, and the throw took the WHOLE history endpoint down with a
        // 500 — which the billing screen renders as "No invoices yet". Payments
        // that really happened simply vanished from the shop's own history.
        const paidAtRaw = row.created_at || row.paid_at || row.period_start;
        const startDate = paidAtRaw ? new Date(paidAtRaw) : new Date();
        const safeStart = isNaN(startDate.getTime()) ? new Date() : startDate;
        const endDate = new Date(safeStart);
        endDate.setMonth(endDate.getMonth() + 1); // Approximation

        // Keep the old shape (8 characters out of the reference) where there is
        // one, and fall back to the payment's own id so every row still gets a
        // stable, unique-looking invoice number.
        const invoiceSeed = String(row.reference || row.transaction_id || row.id || '');
        const invoiceSuffix = (invoiceSeed.length > 7 ? invoiceSeed.substring(7, 15) : invoiceSeed.slice(-8)) || String(row.id);

        return {
            id: row.id,
            planName,
            amount: parseFloat(row.amount),
            discountApplied: Number(row.discount_applied) || 0,
            currency: row.currency,
            status: row.status === 'completed' ? 'succeeded' : row.status,
            startDate: safeStart.toISOString(),
            endDate: endDate.toISOString(),
            paymentMethod: row.method,
            reference: row.reference,
            createdAt: row.created_at,
            invoiceId: `INV-${invoiceSuffix}`, // Generate a pseudo invoice ID
            invoiceUrl: '#' // We handle generation on frontend
        };
    });
};

// --- Plan auto-renew & dunning ----------------------------------------------

const PLAN_RENEW_LEAD_DAYS = parseInt(process.env.PLAN_RENEW_LEAD_DAYS || '3', 10);
const PLAN_RENEW_RETRY_HOURS = parseInt(process.env.PLAN_RENEW_RETRY_HOURS || '24', 10);
const PLAN_RENEW_MAX_ATTEMPTS = parseInt(process.env.PLAN_RENEW_MAX_ATTEMPTS || '3', 10);
// Global kill-switch: when false the job only reminds (no auto-initiated charge).
const PLAN_AUTO_CHARGE = (process.env.PLAN_AUTO_CHARGE ?? 'true') !== 'false';

/** Whether the store's plan currently auto-renews. */
export const getPlanAutoRenew = async (storeId: string): Promise<boolean> => {
    const r = await db.query('SELECT plan_auto_renew FROM stores WHERE id = $1', [storeId]);
    return r.rowCount ? r.rows[0].plan_auto_renew !== false : true;
};

/** Turn plan auto-renew on/off for a store. */
export const setPlanAutoRenew = async (storeId: string, autoRenew: boolean): Promise<void> => {
    await db.query('UPDATE stores SET plan_auto_renew = $1, updated_at = NOW() WHERE id = $2', [autoRenew, storeId]);
};

const planOwnerPhone = async (storeId: string): Promise<string | null> => {
    const r = await db.query('SELECT u.phone FROM stores s JOIN users u ON u.id = s.owner_id WHERE s.id = $1', [storeId]);
    return r.rows[0]?.phone || null;
};

const pushToStore = async (storeId: string, title: string, body: string) => {
    try {
        const users = await db.query('SELECT id FROM users WHERE current_store_id = $1', [storeId]);
        const userIds = users.rows.map((u: any) => u.id as string);
        if (userIds.length === 0) return;
        const { pushService } = await import('./push.service');
        await pushService.sendToUsers(userIds, { title, body, url: '/settings/subscription' }).catch(() => {});
    } catch { /* best effort */ }
};

/** Open (and, where a phone is known, prompt for) one store's plan renewal. */
export const renewStorePlan = async (store: {
    id: string; subscription_plan: string; subscription_billing_cycle?: string;
}): Promise<boolean> => {
    const storeId = store.id;
    const plan = await getEffectivePlan(store.subscription_plan);
    if (!plan) return false;
    const cycle = normalizeCycle(store.subscription_billing_cycle);
    const charge = chargeForCycle(plan.price, cycle);
    if (charge <= 0) return false; // free plan — nothing to charge

    const phone = await planOwnerPhone(storeId);
    const reference = `SP_RENEW_PLAN_${Date.now()}_${storeId.substring(0, 8).toUpperCase()}`;
    const { amount } = await openPayment({
        storeId, planId: store.subscription_plan, method: 'mobile-money', reference, cycle,
        currency: plan.currency, charge, notes: `Auto-renew: ${plan.name} (${cycle})`,
    });

    // Credit covers the renewal: nothing to approve, so just renew.
    if (amount <= 0) {
        await processSuccessfulPayment(reference, {});
        return true;
    }

    let charged = false;
    if (PLAN_AUTO_CHARGE && phone) {
        try { await LencoService.chargeMobileMoney(amount, reference, phone); charged = true; }
        catch (e: any) { console.warn(`[plan-renewal] charge init failed for ${storeId}:`, e.message); }
    }

    await db.query(
        `UPDATE stores SET plan_renewal_attempts = plan_renewal_attempts + 1,
                plan_last_renewal_at = NOW(), plan_last_renewal_reference = $2 WHERE id = $1`,
        [storeId, reference]
    );

    await pushToStore(
        storeId,
        charged ? `Renewing your ${plan.name} plan` : `Your ${plan.name} plan renews soon`,
        charged
            ? `Approve the prompt on your phone to keep your ${plan.name} plan active (${plan.currency} ${amount}).`
            : `Your ${plan.name} plan is about to expire. Open SalePilot to renew it.`,
    );
    return true;
};

/**
 * Ask Lenco about one subscription payment and act on the answer.
 *
 * For everything that is not the payer's own screen: the webhook and the
 * sweeps below. A payer who closes the app after approving the prompt has
 * still paid, and used to get nothing for it.
 *
 *  settled — nothing more will come of it (paid, failed, or short)
 *  pending — not decided yet; ask again later
 *  unknown — no subscription payment has this reference
 */
export const confirmSubscriptionPayment = async (reference: string): Promise<'settled' | 'pending' | 'unknown'> => {
    const { rows } = await db.query('SELECT store_id, status FROM subscription_payments WHERE reference = $1', [reference]);
    if (!rows.length) return 'unknown';
    if (rows[0].status === 'completed' || rows[0].status === 'short_paid') return 'settled';
    const resp = await LencoService.verifyTransaction(reference);
    const status = resp?.data?.status;
    if (resp?.status && status === 'successful') {
        try {
            await processSuccessfulPayment(reference, resp.data);
        } catch (e) {
            if (!(e instanceof ShortPaymentError)) throw e;
        }
        return 'settled';
    }
    if (status === 'failed') {
        await failPayment(rows[0].store_id, reference);
        return 'settled';
    }
    return 'pending';
};

/** Confirm open plan payments started within the last `hours`. */
export const confirmPendingSubscriptionPayments = async (hours: number): Promise<number> => {
    const { rows } = await db.query(
        `SELECT reference FROM subscription_payments
          WHERE status = 'pending' AND (reference LIKE 'SP_RENEW_PLAN_%' OR reference LIKE 'SP_SUB_%')
            AND created_at BETWEEN NOW() - make_interval(hours => $1) AND NOW() - INTERVAL '2 minutes'
          ORDER BY created_at LIMIT 200`,
        [hours],
    );
    let settled = 0;
    for (const row of rows) {
        try {
            if (await confirmSubscriptionPayment(row.reference) === 'settled') settled++;
        } catch (e: any) {
            console.warn(`[subscription] could not check ${row.reference}:`, e?.message);
        }
    }
    return settled;
};

/**
 * Auto-renew & dunning for subscription PLANS (mirrors the add-on renewal job).
 * Mobile-money has no stored mandate, so renewals are *initiated* near expiry and
 * the merchant approves a USSD prompt — never a silent debit. Phases:
 *   1. Confirm pending plan-renewal charges (extend on success via the normal flow).
 *   2. Initiate renewals for auto-renew stores nearing expiry (capped + spaced).
 *   3. Remind stores whose plan will lapse but have auto-renew off.
 */
export const runPlanRenewals = async (): Promise<number> => {
    let actions = 0;

    // --- Phase 1: confirm pending payments, before any is given up on --------
    actions += await confirmPendingSubscriptionPayments(7 * 24);
    const stale = await db.query(
        `SELECT store_id, reference FROM subscription_payments
          WHERE status = 'pending' AND reference LIKE 'SP_RENEW_PLAN_%'
            AND created_at < NOW() - INTERVAL '2 days'`
    );
    for (const row of stale.rows) await failPayment(row.store_id, row.reference);
    // A checkout somebody closed. It stays pending, because the money could
    // still turn up, but it stops sitting on the shop's referral credit.
    const abandoned = await db.query(
        `SELECT store_id, reference FROM subscription_payments
          WHERE status = 'pending' AND discount_held AND reference LIKE 'SP_SUB_%'
            AND created_at < NOW() - INTERVAL '2 hours'`
    );
    for (const row of abandoned.rows) {
        await withStoreLock(row.store_id, client => returnHeldCredit(client, row.store_id, row.reference));
    }

    // --- Phase 2: initiate renewals near expiry ------------------------------
    const due = await db.query(
        `SELECT s.id, s.subscription_plan, s.subscription_billing_cycle
           FROM stores s
          WHERE s.subscription_status = 'active' AND s.plan_auto_renew = TRUE
            AND s.subscription_plan IS NOT NULL
            AND s.subscription_ends_at > NOW()
            AND s.subscription_ends_at <= NOW() + make_interval(days => $1)
            AND s.plan_renewal_attempts < $2
            AND (s.plan_last_renewal_at IS NULL OR s.plan_last_renewal_at < NOW() - make_interval(hours => $3))
            AND NOT EXISTS (
                SELECT 1 FROM subscription_payments sp
                 WHERE sp.store_id = s.id AND sp.status = 'pending' AND sp.reference LIKE 'SP_RENEW_PLAN_%'
            )`,
        [PLAN_RENEW_LEAD_DAYS, PLAN_RENEW_MAX_ATTEMPTS, PLAN_RENEW_RETRY_HOURS]
    );

    for (const store of due.rows) {
        const storeId = store.id as string;
        try {
            if (await renewStorePlan(store)) actions++;
        } catch (e: any) {
            console.error(`[plan-renewal] initiate failed for ${storeId}:`, e.message);
        }
    }

    // --- Phase 3: remind stores with auto-renew OFF --------------------------
    const manual = await db.query(
        `SELECT id, subscription_plan FROM stores
          WHERE subscription_status = 'active' AND plan_auto_renew = FALSE
            AND subscription_plan IS NOT NULL
            AND subscription_ends_at > NOW()
            AND subscription_ends_at <= NOW() + make_interval(days => $1)
            AND (plan_last_renewal_at IS NULL OR plan_last_renewal_at < NOW() - make_interval(hours => $2))`,
        [PLAN_RENEW_LEAD_DAYS, PLAN_RENEW_RETRY_HOURS]
    );
    for (const store of manual.rows) {
        try {
            await db.query('UPDATE stores SET plan_last_renewal_at = NOW() WHERE id = $1', [store.id]);
            const plan = await getEffectivePlan(store.subscription_plan);
            await pushToStore(store.id, `${plan?.name || 'Your plan'} expires soon`, 'Auto-renew is off. Renew in SalePilot to keep your plan.');
            actions++;
        } catch (e: any) {
            console.warn(`[plan-renewal] manual reminder failed for ${store.id}:`, e.message);
        }
    }

    if (actions) console.log(`[plan-renewal] processed ${actions} action(s).`);
    return actions;
};


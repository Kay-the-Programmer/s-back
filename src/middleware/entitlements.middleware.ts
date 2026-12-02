import express from 'express';
import { cheapestPlanWith, isModuleEnabled } from '../services/entitlements.service';

/**
 * Server-side gate for the capabilities a tier includes.
 *
 * Frontend hiding is UX, not security — without this a shop on the entry tier
 * can call a gated API directly. Apply this to a wholly-paid route group, or
 * use `ensureModule` inline for a paid sub-feature inside an otherwise-core
 * controller.
 *
 * Responds with **402 Payment Required** and `code: 'FEATURE_NOT_IN_PLAN'`,
 * distinct both from 403 role-forbidden and from the `SUBSCRIPTION_REQUIRED`
 * 402 of a lapsed shop, so the client can show a soft nudge naming the tier
 * rather than a full-screen lock. See `salepilot/PRICING.md`.
 */

/**
 * The 402 body: says what is locked, which tier includes it and what that tier
 * costs — all read from the Super Admin catalogue, so the nudge quotes the tier
 * and the price a shopkeeper will actually be asked to pay. A tier renamed or
 * repriced in the console changes this sentence on the next request.
 */
const refusal = async (moduleId: string) => {
    const plan = await cheapestPlanWith(moduleId);
    return {
        message: plan
            ? `This is included on ${plan.name} (${plan.currency} ${plan.price}/${plan.interval}). Upgrade to unlock it.`
            : 'This feature is not included in your plan. Upgrade to unlock it.',
        code: 'FEATURE_NOT_IN_PLAN',
        module: moduleId,
        requiredPlan: plan?.id,
        requiredPlanName: plan?.name,
        requiredPlanPrice: plan?.price,
        requiredPlanCurrency: plan?.currency,
        action: 'upgrade',
    };
};

export const requireModule = (moduleId: string) =>
    async (req: express.Request, res: express.Response, next: express.NextFunction) => {
        // Platform admins bypass entitlement checks.
        if (req.user?.role === 'superadmin') return next();

        const storeId = req.user?.currentStoreId;
        if (await isModuleEnabled(storeId, moduleId)) return next();

        return res.status(402).json(await refusal(moduleId));
    };

/**
 * Inline guard for controllers that gate a single paid sub-feature. Returns
 * `true` when entitled; otherwise writes a 402 and returns `false` so the caller
 * can `if (!(await ensureModule(...))) return;`.
 */
export const ensureModule = async (
    req: express.Request,
    res: express.Response,
    moduleId: string,
): Promise<boolean> => {
    if (req.user?.role === 'superadmin') return true;
    if (await isModuleEnabled(req.user?.currentStoreId, moduleId)) return true;
    res.status(402).json(await refusal(moduleId));
    return false;
};

/**
 * The display name of a tier, for copy that has to say which plan is meant.
 * Read from the catalogue, so a tier renamed in the console reads correctly
 * everywhere; `undefined` for an id the catalogue has never heard of.
 */
export const planName = async (planId?: string | null): Promise<string | undefined> => {
    if (!planId) return undefined;
    const { effectivePlans } = await import('../services/catalog.service');
    return (await effectivePlans(true)).find(p => p.id === planId)?.name;
};

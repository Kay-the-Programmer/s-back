import { GRACE_DAYS } from './plan-modules';

export interface StoreStanding {
    status: number;
    body: Record<string, unknown> & { message: string; code: string };
}

/**
 * Why a shop may not be worked in right now, or null when it may.
 *
 * One rule for every way in: `protect` asks it about the shop somebody is
 * standing in, and /api/v1 about the shop named in the address.
 */
export const storeProblem = (store: {
    status: string; status_reason?: string | null; subscription_status?: string | null; subscription_ends_at?: string | Date | null;
}): StoreStanding | null => {
    if (store.status !== 'active') {
        const reason = String(store.status_reason || '').trim();
        return {
            status: 403,
            body: {
                message: `Store is ${store.status}.${reason ? ` Reason: ${reason}.` : ''} Please contact support.`,
                code: 'STORE_INACTIVE',
                storeStatus: store.status,
            },
        };
    }
    if (store.subscription_status === 'canceled') {
        return { status: 403, body: { message: 'Subscription canceled. Store is not accessible.', code: 'SUBSCRIPTION_CANCELED' } };
    }
    // SalePilot is a paid product: there is no free tier behind the trial any
    // more, so an unpaid store loses access. The cut is deliberately NOT at
    // the expiry date — GRACE_DAYS of slack keep a till trading while a
    // mobile-money payment clears, and the client warns throughout. Past that,
    // the shop must pay to carry on.
    //
    // Computed from the dates rather than trusting the nightly lifecycle job
    // to have marked the row: if the job is late or has not run, a lapsed
    // store must still be locked, and a store inside its grace must still be
    // let through even if the job marked it past_due early.
    const endsAt = store.subscription_ends_at ? new Date(store.subscription_ends_at) : null;
    const lockedAt = endsAt ? new Date(endsAt.getTime() + GRACE_DAYS * 86400000) : null;
    const lapsed = lockedAt ? Date.now() > lockedAt.getTime() : store.subscription_status === 'past_due';
    if (!lapsed) return null;
    return {
        status: 402,
        body: {
            message: store.subscription_status === 'trial'
                ? 'Your free trial has ended. Choose a plan to carry on using SalePilot.'
                : 'This shop has no active subscription. Choose a plan to carry on using SalePilot.',
            code: 'SUBSCRIPTION_REQUIRED',
            subscriptionStatus: store.subscription_status,
            endedAt: store.subscription_ends_at,
            action: 'upgrade',
        },
    };
};

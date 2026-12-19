import crypto from 'crypto';
import db from '../db_client';
import { generateId } from '../utils/helpers';

/**
 * Refer a shop, get money off your own subscription.
 *
 *   share code → friend signs up with it → friend makes their first
 *   subscription payment → K20 lands on the referrer's shop → the next subscription payment,
 *       manual or auto-renewed, is that much cheaper.
 *
 * This file owns everything up to the credit landing. Spending it belongs to
 * subscription.service, which reserves it when a payment opens.
 *
 * The reward waits for the friend's first PAYMENT. It used to land when they
 * opened a shop, which costs nothing, so made-up shops could farm credit.
 * Rewards already given under that rule stand.
 */

/** ZMW credited to the referrer per business. The clients print this figure. */
export const REFERRAL_REWARD = 20;

// No 0/O/1/I/L: codes get read out over the phone and off paper.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const randomCode = () => Array.from({ length: 7 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');

const cleanCode = (code: unknown): string => String(code ?? '').trim().toUpperCase();

/**
 * The shop a referrer's credit belongs on: the one they are standing in if it
 * is theirs, else their oldest. Never the shop they merely work in, which is
 * what matching on current_store_id alone used to do with a cashier's reward.
 */
const creditStoreFor = async (userId: string): Promise<string | null> => {
    const { rows } = await db.query(
        `SELECT s.id FROM users u
           JOIN stores s ON s.owner_id = u.id
                OR (s.owner_id IS NULL AND s.id = u.current_store_id AND u.role = 'admin')
          WHERE u.id = $1 AND s.status <> 'inactive'
          ORDER BY (s.id = u.current_store_id) DESC NULLS LAST, s.created_at, s.id
          LIMIT 1`,
        [userId],
    );
    return rows[0]?.id ?? null;
};

/** Everyone gets a code on demand: Google sign-ups and staff were never given one. */
const ensureReferralCode = async (userId: string): Promise<string | null> => {
    for (let i = 0; i < 5; i++) {
        try {
            const { rows } = await db.query(
                `UPDATE users SET referral_code = COALESCE(referral_code, $2) WHERE id = $1 RETURNING referral_code`,
                [userId, randomCode()],
            );
            return rows[0]?.referral_code ?? null;
        } catch (e: any) {
            if (e?.code !== '23505') throw e; // someone else has that code: draw again
        }
    }
    throw new Error('Could not allocate a referral code');
};

const findReferrer = async (code: unknown): Promise<string | null> => {
    const clean = cleanCode(code);
    if (!clean) return null;
    const { rows } = await db.query('SELECT id FROM users WHERE referral_code = $1', [clean]);
    return rows[0]?.id ?? null;
};

/**
 * Move every uncredited reward onto the referrer's shop. One statement, so a
 * reward is marked credited and paid in together or not at all. With no shop
 * to credit the rewards simply wait for one.
 */
const settleRewards = async (referrerId: string): Promise<string | null> => {
    const storeId = await creditStoreFor(referrerId);
    if (!storeId) return null;
    const { rowCount } = await db.query(
        `WITH paid AS (
             UPDATE referral_rewards
                SET is_processed = TRUE, credited_store_id = $2, credited_at = NOW()
              WHERE referrer_id = $1 AND is_processed IS NOT TRUE
              RETURNING reward_value
         )
         UPDATE stores
            SET discount_balance = COALESCE(discount_balance, 0) + (SELECT SUM(reward_value) FROM paid)
          WHERE id = $2 AND EXISTS (SELECT 1 FROM paid)`,
        [referrerId, storeId],
    );
    return rowCount ? storeId : null;
};

const rewardReferrer = async (referredUserId: string): Promise<void> => {
    const { rows } = await db.query(
        `INSERT INTO referral_rewards (id, referrer_id, referred_user_id, reward_value)
         SELECT $1, r.id, u.id, $3
           FROM users u JOIN users r ON r.id = u.referred_by
          WHERE u.id = $2 AND r.id <> u.id
         ON CONFLICT (referred_user_id) DO NOTHING
         RETURNING referrer_id`,
        [generateId('refrew'), referredUserId, REFERRAL_REWARD],
    );
    const referrerId = rows[0]?.referrer_id;
    if (!referrerId) return; // not referred, or already rewarded

    const storeId = await settleRewards(referrerId);
    const { pushService } = await import('./push.service');
    await pushService.sendToUsers([referrerId], {
        title: `You earned K${REFERRAL_REWARD} 🎉`,
        body: storeId
            ? 'A business you referred just made its first payment. The credit comes off your next subscription payment.'
            : 'A business you referred just made its first payment. The credit is waiting for you to open a shop.',
        url: '/account',
    }, storeId ?? undefined);
};

export const referralService = {
    ensureReferralCode,

    isValidCode: async (code: unknown): Promise<boolean> => (await findReferrer(code)) !== null,

    /**
     * Record who referred a brand-new account. Never throws: a referral must
     * not be able to fail a sign-up. False means the code matched nobody.
     */
    attribute: async (userId: string, code: unknown): Promise<boolean> => {
        try {
            const referrerId = await findReferrer(code);
            if (!referrerId || referrerId === userId) return false;
            const { rowCount } = await db.query(
                'UPDATE users SET referred_by = $1 WHERE id = $2 AND referred_by IS NULL',
                [referrerId, userId],
            );
            return !!rowCount;
        } catch (error) {
            console.error('[referral] attribution failed:', error);
            return false;
        }
    },

    /**
     * A shop was opened. Credits its owner with anything they earned before
     * they had one. Whoever referred them is paid later, by onPayment.
     *
     * A code is accepted here as well as at sign-up because Google sign-in has
     * no form to type one into; only on a FIRST shop, so an established owner
     * cannot be "referred" years later.
     */
    onShopOpened: async (userId: string, code?: unknown): Promise<void> => {
        try {
            if (cleanCode(code)) {
                const { rows } = await db.query('SELECT COUNT(*)::int AS c FROM stores WHERE owner_id = $1', [userId]);
                if (rows[0].c <= 1) await referralService.attribute(userId, code);
            }
            await settleRewards(userId);
        } catch (error) {
            console.error('[referral] credit failed:', error);
        }
    },

    /**
     * A subscription payment went through for a shop. Its owner's referrer is
     * paid once, on the first payment of real money: a period covered entirely
     * by referral credit earns nothing, or credit would breed more credit.
     * Never throws: a reward must not be able to fail a payment.
     */
    onPayment: async (storeId: string, amount: number): Promise<void> => {
        if (!(Number(amount) > 0)) return;
        try {
            const { rows } = await db.query(
                `SELECT COALESCE(s.owner_id, (
                            SELECT u.id FROM users u
                             WHERE u.current_store_id = s.id AND u.role = 'admin'
                             ORDER BY u.created_at LIMIT 1)) AS owner
                   FROM stores s WHERE s.id = $1`,
                [storeId],
            );
            if (rows[0]?.owner) await rewardReferrer(rows[0].owner);
        } catch (error) {
            console.error('[referral] reward failed:', error);
        }
    },

    /** Everything the "Refer a shop" card shows. */
    getSummary: async (userId: string) => {
        await settleRewards(userId);
        const code = await ensureReferralCode(userId);
        const storeId = await creditStoreFor(userId);
        const [store, referrals, totals] = await Promise.all([
            // Credit an unfinished checkout is holding counts: the next payment
            // takes it back first, so it is still there to spend.
            db.query(
                `SELECT s.name, COALESCE(s.discount_balance, 0) + COALESCE((
                            SELECT SUM(discount_applied) FROM subscription_payments
                             WHERE store_id = s.id AND discount_held), 0) AS balance
                   FROM stores s WHERE s.id = $1`,
                [storeId],
            ),
            db.query(
                `SELECT split_part(trim(u.name), ' ', 1) AS name, r.reward_value, r.is_processed,
                        COALESCE(r.created_at, u.created_at) AS at, r.id IS NOT NULL AS rewarded
                   FROM users u
                   LEFT JOIN referral_rewards r ON r.referred_user_id = u.id
                  WHERE u.referred_by = $1
                  ORDER BY at DESC NULLS LAST
                  LIMIT 50`,
                [userId],
            ),
            db.query(
                `SELECT (SELECT COUNT(*) FROM users WHERE referred_by = $1)::int AS signed_up,
                        COALESCE(SUM(reward_value), 0) AS earned,
                        COALESCE(SUM(reward_value) FILTER (WHERE is_processed IS NOT TRUE), 0) AS waiting
                   FROM referral_rewards WHERE referrer_id = $1`,
                [userId],
            ),
        ]);
        return {
            code,
            rewardValue: REFERRAL_REWARD,
            currency: 'ZMW',
            /** Spendable on the next payment, on the shop named here. */
            balance: Number(store.rows[0]?.balance ?? 0),
            storeId,
            storeName: store.rows[0]?.name ?? null,
            totalEarned: Number(totals.rows[0].earned),
            /** Earned, but there is no shop to put it on yet. */
            waiting: Number(totals.rows[0].waiting),
            signedUp: totals.rows[0].signed_up,
            referrals: referrals.rows.map((r: any) => ({
                name: r.name || 'Someone',
                status: r.rewarded ? 'rewarded' : 'signed_up',
                reward: r.rewarded ? Number(r.reward_value) : 0,
                at: r.at,
            })),
        };
    },
};

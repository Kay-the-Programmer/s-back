/**
 * Referral rewards that can be trusted end to end.
 *
 *  - subscription_payments records the credit it took (`discount_applied`) and
 *    whether that credit is still only reserved (`discount_held`). Credit used
 *    to be deducted when checkout OPENED and never given back, so closing the
 *    payment window burned it. What was burned is given back here, read out of
 *    the payment's own note, the only place it was ever written down.
 *  - referral_rewards.is_processed now means "credited to a shop". It was never
 *    set, so it is derived: the old code credited a reward straight away if the
 *    referrer had a shop at the time, and dropped it if not. Dropped ones stay
 *    FALSE and are credited the next time the referrer is settled.
 *  - one reward per referred account, enforced by the database.
 *  - deleting an account no longer trips over the reward it earned somebody.
 */
import type { MigrationClient } from './runner';

export async function up(client: MigrationClient): Promise<void> {
    await client.query(`
        ALTER TABLE subscription_payments
            ADD COLUMN IF NOT EXISTS discount_applied DECIMAL(10,2) NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS discount_held BOOLEAN NOT NULL DEFAULT FALSE;`);
    await client.query(`
        UPDATE subscription_payments
           SET discount_applied = substring(notes from 'Discount applied: ([0-9]+\\.?[0-9]*)')::numeric
         WHERE notes ~ 'Discount applied: [0-9]';`);
    await client.query(`
        UPDATE stores s
           SET discount_balance = COALESCE(s.discount_balance, 0) + x.burned
          FROM (SELECT store_id, SUM(discount_applied) AS burned
                  FROM subscription_payments
                 WHERE discount_applied > 0 AND paid_at IS NULL
                   AND status IS DISTINCT FROM 'completed'
                 GROUP BY store_id) x
         WHERE x.store_id = s.id;`);

    await client.query(`
        ALTER TABLE referral_rewards
            ADD COLUMN IF NOT EXISTS credited_store_id TEXT,
            ADD COLUMN IF NOT EXISTS credited_at TIMESTAMPTZ;`);
    await client.query(`
        UPDATE referral_rewards r
           SET is_processed = TRUE, credited_at = r.created_at
         WHERE r.is_processed IS NOT TRUE
           AND EXISTS (SELECT 1 FROM users u
                         JOIN stores s ON s.owner_id = u.id OR s.id = u.current_store_id
                        WHERE u.id = r.referrer_id AND s.created_at <= r.created_at);`);
    await client.query(`
        DELETE FROM referral_rewards a USING referral_rewards b
         WHERE a.referred_user_id = b.referred_user_id
           AND (a.created_at, a.id) > (b.created_at, b.id);`);
    await client.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS uq_referral_rewards_referred
            ON referral_rewards(referred_user_id);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_users_referred_by ON users(referred_by) WHERE referred_by IS NOT NULL;`);

    await client.query(`
        ALTER TABLE referral_rewards ALTER COLUMN referred_user_id DROP NOT NULL;
        ALTER TABLE referral_rewards
            DROP CONSTRAINT IF EXISTS referral_rewards_referrer_id_fkey,
            DROP CONSTRAINT IF EXISTS referral_rewards_referred_user_id_fkey;
        ALTER TABLE referral_rewards
            ADD CONSTRAINT referral_rewards_referrer_id_fkey
                FOREIGN KEY (referrer_id) REFERENCES users(id) ON DELETE CASCADE,
            ADD CONSTRAINT referral_rewards_referred_user_id_fkey
                FOREIGN KEY (referred_user_id) REFERENCES users(id) ON DELETE SET NULL;`);
}

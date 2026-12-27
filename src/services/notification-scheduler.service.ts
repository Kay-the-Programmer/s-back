import db from '../db_client';
import { generateId } from '../utils/helpers';
import { referralService } from './referral.service';
import { getScheduledTipTemplates, sendTemplatedEmail } from './email-template.service';

export const notificationSchedulerService = {
    /**
     * Sends onboarding tip emails that are due.
     *
     * Tips are now configurable email templates (superadmin: /superadmin/emails):
     * each carries an editable subject/HTML, an on/off switch, and a "send N days
     * after signup" schedule. This job finds verified users whose account age (in
     * days) matches an enabled tip's send-day and hasn't received it yet, then
     * renders + sends it through the brand-consistent email engine.
     */
    sendPeriodicTips: async () => {
        console.log('[scheduler] Starting periodic tips job...');
        try {
            const tips = await getScheduledTipTemplates();
            if (tips.length === 0) return;

            // Account age approximated from the 'user-<ms>-...' id timestamp.
            // Ids are TEXT and not all follow that shape (e.g. seeded 'user-fintest-...'),
            // so only rows whose second segment is numeric are considered.
            const usersResult = await db.query(`
                SELECT id, name, email,
                (EXTRACT(EPOCH FROM (NOW() - TO_TIMESTAMP(CAST(SPLIT_PART(id, '-', 2) AS BIGINT) / 1000.0))) / 86400)::INT as days_since_reg
                FROM users
                WHERE id LIKE 'user-%'
                  AND SPLIT_PART(id, '-', 2) ~ '^[0-9]{1,18}$'
                  AND is_verified = TRUE AND email IS NOT NULL
            `);

            for (const user of usersResult.rows) {
                const dueTips = tips.filter(t => t.sendDay === user.days_since_reg);
                for (const tip of dueTips) {
                    // Skip if this tip was already sent to this user.
                    const logResult = await db.query(
                        'SELECT id FROM periodic_notification_logs WHERE user_id = $1 AND notification_type = $2',
                        [user.id, tip.key],
                    );
                    if (logResult.rowCount && logResult.rowCount > 0) continue;

                    const sent = await sendTemplatedEmail(tip.key, user.email, {
                        userName: user.name || 'there',
                        referralCode: (await referralService.ensureReferralCode(user.id)) || '',
                    });

                    if (sent) {
                        await db.query(
                            'INSERT INTO periodic_notification_logs (id, user_id, notification_type) VALUES ($1, $2, $3)',
                            [generateId('notlog'), user.id, tip.key],
                        );
                        console.log(`[scheduler] Sent ${tip.key} to user ${user.id}`);
                    }
                }
            }
        } catch (error) {
            console.error('[scheduler] Error in periodic tips job:', error);
        }
    },
};

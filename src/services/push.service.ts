import admin from 'firebase-admin';
import db from '../db_client';

export interface PushNotificationPayload {
    title: string;
    body: string;
    icon?: string;
    url?: string;
}

/** Devices a push reached, and devices it did not. */
export interface PushResult {
    sent: number;
    failed: number;
}

/** FCM refuses a multicast to more devices than this, and then sends to none. */
const FCM_BATCH = 500;
/** FCM refuses a message over 4 KB. The whole text is in the app. */
const MAX_PUSH_BODY = 240;

const clip = (text: string, max: number) => {
    const chars = Array.from(text);
    return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
};

class PushService {
    /**
     * Send a push notification to specific users
     */
    async sendToUsers(userIds: string[], payload: PushNotificationPayload, storeId?: string) {
        if (userIds.length === 0) return;
        try {
            // 1. Persist to database notifications table for each user
            for (const userId of userIds) {
                const notifId = `notif_${Math.random().toString(36).slice(2, 9)}`;
                await db.query(
                    `INSERT INTO notifications (id, user_id, store_id, title, message, link, type, created_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`,
                    [notifId, userId, storeId || null, payload.title, payload.body, payload.url || null, 'info']
                );
            }

            // 2. Get all tokens for these users
            const result = await db.query(
                'SELECT endpoint FROM push_subscriptions WHERE user_id = ANY($1::text[])',
                [userIds]
            );

            const tokens = result.rows.map(sub => sub.endpoint).filter(Boolean);

            if (tokens.length === 0) {
                console.log(`No push tokens found for users: ${userIds.join(', ')}`);
                return;
            }

            return this.sendToTokens(tokens, payload);
        } catch (error) {
            console.error('Error in sendToUsers:', error);
        }
    }

    /**
     * Send to all users of a specific store (admins + staff)
     */
    async sendToStore(storeId: string, payload: PushNotificationPayload, roles?: string[]) {
        try {
            let userQuery = 'SELECT id FROM users WHERE current_store_id = $1';
            const params = [storeId];
            if (roles && roles.length > 0) {
                userQuery += ' AND role = ANY($2::text[])';
                params.push(roles as any);
            }
            const userRes = await db.query(userQuery, params);
            const userIds = userRes.rows.map(u => u.id);
            return this.sendToUsers(userIds, payload, storeId);
        } catch (error) {
            console.error('Error in sendToStore:', error);
        }
    }

    /**
     * Push to a store's devices WITHOUT writing an inbox entry per person, for
     * callers that already wrote one entry for the whole store. (sendToStore
     * would put the same message in every inbox twice.) The owner is included
     * even while they are working in another of their shops.
     */
    async pushToStoreDevices(storeId: string, payload: PushNotificationPayload): Promise<PushResult> {
        const { rows } = await db.query(
            `SELECT DISTINCT p.endpoint
               FROM push_subscriptions p
               JOIN users u ON u.id = p.user_id
              WHERE u.current_store_id = $1
                 OR u.id = (SELECT owner_id FROM stores WHERE id = $1)`,
            [storeId],
        );
        return this.sendToTokens(rows.map(r => r.endpoint), payload);
    }

    /**
     * Push to everybody working in, or owning, an active store. Shoppers also
     * have accounts and devices; messages to shops are not for them.
     */
    async broadcast(payload: PushNotificationPayload): Promise<PushResult> {
        const { rows } = await db.query(
            `SELECT DISTINCT p.endpoint
               FROM push_subscriptions p
               JOIN users u ON u.id = p.user_id
               JOIN stores s ON s.id = u.current_store_id OR s.owner_id = u.id
              WHERE s.status = 'active' AND u.role NOT IN ('customer', 'superadmin')`,
        );
        return this.sendToTokens(rows.map(r => r.endpoint), payload);
    }

    /**
     * Internal: send to raw FCM tokens, in batches FCM accepts. Never throws:
     * one refused batch must not cost the others their message, and the caller
     * gets a count of what did not go.
     */
    private async sendToTokens(endpoints: string[], payload: PushNotificationPayload): Promise<PushResult> {
        const tokens = [...new Set(endpoints.filter(Boolean))];
        const result: PushResult = { sent: 0, failed: 0 };
        const dead: string[] = [];

        for (let i = 0; i < tokens.length; i += FCM_BATCH) {
            const batch = tokens.slice(i, i + FCM_BATCH);
            try {
                const response = await admin.messaging().sendEachForMulticast({
                    notification: {
                        title: clip(payload.title, 100),
                        body: clip(payload.body, MAX_PUSH_BODY),
                    },
                    data: { url: payload.url || '/' },
                    tokens: batch,
                });
                result.sent += response.successCount;
                result.failed += response.failureCount;
                response.responses.forEach((resp, idx) => {
                    const code = resp.error?.code;
                    if (code === 'messaging/invalid-registration-token' ||
                        code === 'messaging/registration-token-not-registered') {
                        dead.push(batch[idx]);
                    }
                });
            } catch (error) {
                result.failed += batch.length;
                console.error(`FCM: a batch of ${batch.length} could not be sent:`, error);
            }
        }

        if (tokens.length) console.log(`FCM: sent ${result.sent}, failed ${result.failed}.`);

        if (dead.length) {
            try {
                await db.query('DELETE FROM push_subscriptions WHERE endpoint = ANY($1::text[])', [dead]);
                console.log(`Cleaned up ${dead.length} invalid FCM tokens.`);
            } catch (error) {
                console.error('Could not clean up invalid FCM tokens:', error);
            }
        }
        return result;
    }
}

export const pushService = new PushService();

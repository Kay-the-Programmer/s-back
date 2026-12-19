import express from 'express';
import db from '../db_client';
import { pushService } from '../services/push.service';

console.log('--- Push Notification Initialization ---');
console.log('✅ FCM Push notifications ready');

function genId(prefix: string): string {
    return `${prefix}_${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36)}`;
}

export const getVapidPublicKey = (req: express.Request, res: express.Response) => {
    res.status(200).json({ publicKey: process.env.VAPID_PUBLIC_KEY || '' });
};

export const subscribe = async (req: express.Request, res: express.Response) => {
    // Whose device this is comes from the session. The body's userId (older
    // clients still send one) is ignored: trusting it let anybody receive
    // somebody else's notifications.
    const { subscription } = req.body;
    const fcmToken = typeof subscription === 'string' ? subscription : subscription?.endpoint;

    if (!fcmToken || typeof fcmToken !== 'string') {
        return res.status(400).json({ message: 'Invalid subscription (FCM token required)' });
    }

    try {
        await db.query(`
            INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth)
            VALUES ($1, $2, $3, $4, $5)
            ON CONFLICT (endpoint) DO UPDATE SET
                user_id = EXCLUDED.user_id
        `, [genId('psub'), req.user!.id, fcmToken, null, null]);

        res.status(201).json({ message: 'Subscribed successfully' });
    } catch (error) {
        console.error('Error subscribing to push:', error);
        res.status(500).json({ message: 'Failed to subscribe' });
    }
};

export const unsubscribe = async (req: express.Request, res: express.Response) => {
    const { endpoint } = req.body;

    if (!endpoint) {
        return res.status(400).json({ message: 'Endpoint (FCM token) required' });
    }

    try {
        await db.query('DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2', [endpoint, req.user!.id]);
        res.status(200).json({ message: 'Unsubscribed successfully' });
    } catch (error) {
        console.error('Error unsubscribing from push:', error);
        res.status(500).json({ message: 'Failed to unsubscribe' });
    }
};

export const sendTestNotification = async (req: express.Request, res: express.Response) => {
    const { userId, title, message } = req.body;

    // With no userId this reaches every shop on the platform, and any signed-in
    // cashier could call it. Testing your own device stays open to everyone.
    if (req.user?.role !== 'superadmin' && userId !== req.user?.id) {
        return res.status(403).json({ message: 'You can only send a test notification to yourself' });
    }

    try {
        if (userId) {
            await pushService.sendToUsers([userId], {
                title: title || 'Test Notification',
                body: message || 'This is a test notification from SalePilot.',
                url: '/'
            });
        } else {
            await pushService.broadcast({
                title: title || 'Test Broadcast',
                body: message || 'This is a test broadcast to everyone.',
                url: '/'
            });
        }

        res.status(200).json({ message: 'Test notification process triggered' });
    } catch (error) {
        console.error('Error sending test notification:', error);
        res.status(500).json({ message: 'Failed to send test notification' });
    }
};

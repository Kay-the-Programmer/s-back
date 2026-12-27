import express from 'express';
import db from '../db_client';
import { toCamelCase } from '../utils/helpers';

/** How many notifications a list carries. Apps poll this, so it cannot grow with the shop's history. */
const NOTIFICATION_LIMIT = 100;

export const getStoreNotifications = async (req: express.Request, res: express.Response) => {
    const { storeId } = req.params;
    const userId = req.user?.id;
    const currentStoreId = req.user?.currentStoreId;

    // No per-fetch logging here: this endpoint is polled every 30s by every
    // client and was the single largest source of production log noise.

    if (!userId) {
        return res.status(401).json({ 
            message: 'User not authenticated',
            code: 'USER_NOT_FOUND_IN_REQUEST'
        });
    }

    // Multi-tenant isolation: user must be in the store they are requesting or be a superadmin
    if (req.user?.role !== 'superadmin' && currentStoreId !== storeId) {
        console.log(`[notifications] 403: Store mismatch. Requested: ${storeId}, User's: ${currentStoreId}`);
        return res.status(403).json({ message: 'Forbidden: Access to this store notifications is denied' });
    }

    try {
        // Fetch notifications:
        // 1. Specifically for this user (optionally scoped to this store or global)
        // 2. Broadcast to this specific store
        // 3. System-wide broadcasts
        //
        // `is_read` is per person. A row shared by the whole shop counts as read
        // for this user once THEY read it (notification_reads); n.is_read covers
        // rows addressed to one person, and shared rows read before receipts
        // existed. Anything sent before the account was opened is history, not
        // news, so a new cashier is not met by a queue of old broadcasts.
        //
        // The newest NOTIFICATION_LIMIT are sent, plus any older SalePilot
        // broadcast this person has not read: those must be seen, and a shop
        // with many stock alerts would otherwise push one off the end.
        const result = await db.query(`
            WITH mine AS (
            SELECT n.id, n.store_id, n.user_id, n.title, n.message, n.type, n.link,
                   n.reference_id, n.created_at, sn.type AS priority,
                   COALESCE(n.is_read, FALSE)
                     OR r.user_id IS NOT NULL
                     OR COALESCE(n.user_id IS NULL AND n.created_at < u.created_at, FALSE) AS is_read
            FROM notifications n
            JOIN users u ON u.id = $1
            LEFT JOIN notification_reads r ON r.notification_id = n.id AND r.user_id = $1
            LEFT JOIN system_notifications sn ON sn.id = n.reference_id AND n.type = 'system_priority'
            WHERE
                (n.user_id = $1 AND (n.store_id = $2 OR n.store_id IS NULL))
                OR (n.store_id = $2 AND n.user_id IS NULL)
                OR (n.store_id IS NULL AND n.user_id IS NULL)
            ), ranked AS (
                SELECT mine.*, ROW_NUMBER() OVER (ORDER BY created_at DESC, id) AS place FROM mine
            )
            SELECT id, store_id, user_id, title, message, type, link,
                   reference_id, created_at, priority, is_read
              FROM ranked
             WHERE place <= $3 OR (type = 'system_priority' AND NOT is_read)
             ORDER BY place
        `, [userId, storeId, NOTIFICATION_LIMIT]);
        res.status(200).json(toCamelCase(result.rows));
    } catch (error) {
        console.error('Error fetching notifications:', error);
        res.status(500).json({ message: 'Failed to fetch notifications', error: (error as Error).message });
    }
};

// createLowStockNotification is no longer used directly as alerts are handled in products/sales controllers via pushService.sendToStore

export const markAsRead = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;
    const userId = req.user!.id;
    const currentStoreId = req.user!.currentStoreId || null;
    try {
        // Only what this person can see: their own, or one shared with a shop
        // they are in or own.
        const found = await db.query(
            `SELECT n.user_id
               FROM notifications n
               LEFT JOIN stores s ON s.id = n.store_id
              WHERE n.id = $1
                AND (n.user_id = $2
                     OR (n.user_id IS NULL
                         AND (n.store_id IS NULL OR n.store_id = $3 OR s.owner_id = $2 OR $4)))`,
            [id, userId, currentStoreId, req.user!.role === 'superadmin'],
        );
        if (!found.rowCount) return res.status(404).json({ message: 'Notification not found' });

        if (found.rows[0].user_id) {
            await db.query('UPDATE notifications SET is_read = TRUE WHERE id = $1', [id]);
        } else {
            // A broadcast puts one copy in every shop. Somebody with three shops
            // reads it once, so their copies in the other two are read as well.
            await db.query(
                `INSERT INTO notification_reads (notification_id, user_id)
                 SELECT n.id, $2
                   FROM notifications n
                   LEFT JOIN stores s ON s.id = n.store_id
                  WHERE n.id = $1
                     OR (n.type = 'system_priority'
                         AND n.user_id IS NULL
                         AND n.reference_id = (SELECT reference_id FROM notifications
                                                WHERE id = $1 AND type = 'system_priority')
                         AND (n.store_id = $3 OR s.owner_id = $2))
                 ON CONFLICT DO NOTHING`,
                [id, userId, currentStoreId],
            );
        }
        res.status(200).json({ message: 'Notification marked as read' });
    } catch (error) {
        console.error('Error marking notification as read:', error);
        res.status(500).json({ message: 'Failed to update notification' });
    }
};

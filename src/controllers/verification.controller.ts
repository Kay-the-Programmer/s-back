import express from 'express';
import multer from 'multer';
import db from '../db_client';
import { generateId } from '../utils/helpers';
import { VerificationDocument } from '../types';
import { invalidateUserCache } from '../middleware/auth.middleware';

// Configure storage
// Configure storage (Memory for cloud upload)
const storage = multer.memoryStorage();

const upload = multer({
    storage: storage,
    limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
    fileFilter: (req, file, cb) => {
        // Accept images and PDFs
        if (file.mimetype.startsWith('image/') || file.mimetype === 'application/pdf') {
            cb(null, true);
        } else {
            cb(new Error('Only images and PDF files are allowed'));
        }
    }
});

import { openPrivateLink, privateLink, savePrivateFile } from '../services/storage.service';

const withLinks = (docs: VerificationDocument[] | null) => (docs || []).map(d => ({ ...d, url: privateLink(d.url) }));

/** GET /verification/file/:name: the link itself is the permission, and it runs out. */
export const openVerificationFile = (req: express.Request, res: express.Response) => {
    const found = openPrivateLink(req.params.name, req.query.until, req.query.sig);
    if (!found) return res.status(404).json({ message: 'This link has run out. Open the document from Settings again.' });
    res.removeHeader('Content-Security-Policy'); // the browser's own PDF viewer needs to load itself
    res.type(found.type);
    return res.sendFile(found.file, { cacheControl: false }, err => { if (err && !res.headersSent) res.status(404).json({ message: 'Not found.' }); });
};

export const uploadVerificationDocument = [
    upload.single('document'),
    async (req: express.Request, res: express.Response) => {
        try {
            const file = req.file;
            const user = req.user!;

            if (!user || !user.currentStoreId) {
                return res.status(401).json({ message: 'Unauthorized or no store selected' });
            }

            if (!file) {
                return res.status(400).json({ message: 'No file uploaded' });
            }

            const fileUrl = await savePrivateFile(file);

            const docId = generateId('doc');
            const newDoc: VerificationDocument = {
                id: docId,
                name: file.originalname,
                url: fileUrl,
                uploadedAt: new Date().toISOString()
            };

            // Add to store's verificationDocuments array
            const storeId = user.currentStoreId;

            await db.query(`
        UPDATE stores 
        SET verification_documents = verification_documents || $1::jsonb
        WHERE id = $2
      `, [JSON.stringify(newDoc), storeId]);

            return res.status(201).json(withLinks([newDoc])[0]);

        } catch (error) {
            console.error('Error uploading document:', error);
            return res.status(500).json({ message: 'Error uploading document' });
        }
    }
];

export const getVerificationStatus = async (req: express.Request, res: express.Response) => {
    try {
        const user = req.user!;
        if (!user || !user.currentStoreId) {
            return res.status(401).json({ message: 'Unauthorized' });
        }

        // Fetch store-level business verification
        const storeResult = await db.query(
            'SELECT is_verified, verification_documents FROM stores WHERE id = $1',
            [user.currentStoreId]
        );

        if (storeResult.rowCount === 0) {
            return res.status(404).json({ message: 'Store not found' });
        }

        // Fetch user-level email/phone verification
        const userResult = await db.query(
            'SELECT is_verified AS email_verified, phone FROM users WHERE id = $1',
            [user.id]
        );

        const { is_verified, verification_documents } = storeResult.rows[0];
        const userRow = userResult.rows[0] || {};

        return res.json({
            isVerified: is_verified,
            verificationDocuments: withLinks(verification_documents),
            isEmailVerified: userRow.email_verified ?? false,
            isPhoneVerified: !!userRow.phone,
            phoneNumber: userRow.phone || null,
        });

    } catch (error) {
        console.error('Error getting verification status:', error);
        return res.status(500).json({ message: 'Error fetching status' });
    }
};

// Verify phone number via Firebase ID Token
export const verifyPhone = async (req: express.Request, res: express.Response) => {
    try {
        const user = req.user!;
        if (!user) return res.status(401).json({ message: 'Unauthorized' });

        const { phoneIdToken } = req.body;
        if (!phoneIdToken) {
            return res.status(400).json({ message: 'phoneIdToken is required.' });
        }
        // Only the number the code was sent to. The one in the request is
        // whatever the caller typed, which proves nothing.
        let phoneNumber: string;

        // Verify the Firebase ID token from phone auth
        const { adminApp } = await import('../firebase');
        if (adminApp) {
            try {
                const decoded = await adminApp.auth().verifyIdToken(phoneIdToken);
                if (!decoded.phone_number) {
                    return res.status(400).json({ message: 'No phone number in token.' });
                }
                phoneNumber = decoded.phone_number;
            } catch (authError) {
                console.error('[verifyPhone] Firebase token verification failed:', authError);
                return res.status(401).json({ message: 'Invalid phone authentication token.' });
            }
        } else {
            console.warn('[verifyPhone] Firebase Admin not available.');
            return res.status(503).json({ message: 'Authentication service unavailable.' });
        }

        // Save the verified phone number
        await db.query('UPDATE users SET phone = $1 WHERE id = $2', [phoneNumber, user.id]);
        
        invalidateUserCache(user.id);

        return res.json({ message: 'Phone verified and saved successfully.', phoneNumber });
    } catch (error) {
        console.error('Error verifying phone:', error);
        return res.status(500).json({ message: 'Failed to verify phone number.' });
    }
};

/** Super admin only: a shop must not be able to vouch for itself, or for another shop. */
export const verifyStore = async (req: express.Request, res: express.Response) => {
    try {
        const { storeId, status } = req.body; // status: boolean

        await db.query('UPDATE stores SET is_verified = $1 WHERE id = $2', [status === true, storeId]);

        // --- Push Notification for Verification ---
        try {
            const { pushService } = await import('../services/push.service');
            await pushService.sendToStore(storeId, {
                title: status ? 'Store Verified! ✅' : 'Verification Revoked ⚠️',
                body: status
                    ? 'Your store account has been successfully verified by our team.'
                    : 'Your store verification status has been revoked. Please check your documents.',
                url: '/settings/verification'
            });
        } catch (pushErr) {
            console.error('Push failed for store verification update:', pushErr);
        }

        return res.json({ message: `Store verification status updated to ${status}` });
    } catch (error) {
        console.error('Error verifying store:', error);
        return res.status(500).json({ message: 'Error verifying store' });
    }
};

import admin from 'firebase-admin';
import dotenv from 'dotenv';
dotenv.config();

// Checks phone verification tokens and emails purchase orders to suppliers (the Firestore `mail` collection).
let adminApp: admin.app.App | null = null;
let adminDb: admin.firestore.Firestore | null = null;

try {
    const serviceAccountVar = process.env.FIREBASE_SERVICE_ACCOUNT;

    if (serviceAccountVar) {
        let serviceAccount;
        if (serviceAccountVar.startsWith('{')) {
            serviceAccount = JSON.parse(serviceAccountVar);
        } else {
            // Assume file path if not JSON string
            // serviceAccount = require(path.resolve(serviceAccountVar));
            console.warn('FIREBASE_SERVICE_ACCOUNT should be a JSON string content.');
        }

        if (serviceAccount) {
            adminApp = admin.initializeApp({
                credential: admin.credential.cert(serviceAccount),
            });

            // Support custom Database ID if provided, otherwise default to '(default)'
            const databaseId = process.env.FIREBASE_DATABASE_ID || '(default)';
            adminDb = adminApp.firestore();

            console.log(`Firebase Admin SDK initialized successfully for project: ${serviceAccount.project_id}, database: ${databaseId}`);
        }
    } else {
        console.warn('FIREBASE_SERVICE_ACCOUNT env var not found. Phone number verification is off.');
    }
} catch (error) {
    console.error('Error initializing Firebase Admin SDK:', error);
}

export { adminDb, adminApp };

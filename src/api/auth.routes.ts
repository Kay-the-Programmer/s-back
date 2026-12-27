import express from 'express';
// ... imports
import {
    loginUser,
    registerUser,
    getCurrentUser,
    forgotPassword,
    changePassword,
    googleLogin,
    verifyRegistration,
    resendVerificationEmail,
    resetPassword,
    signOutEverywhere,
    logout
} from '../controllers/auth.controller';
import { protect, superAdminOnly } from '../middleware/auth.middleware';
import { botCheck, checkNewEmail, codeEmailLimiter, loginLimiters, signupLimiter } from '../services/signup-guard';
import { confirmTwoStep, startTwoStep, turnOffTwoStep, twoStepLimiter, twoStepStatus } from '../controllers/security.controller';
import { setTillPin, getTillPin, switchCashier } from '../controllers/till-pin.controller';

const router = express.Router();

/**
 * @openapi
 * /auth/login:
 *   post:
 *     tags: [Auth]
 *     summary: Login a user
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, password]
 *             properties:
 *               email: { type: string }
 *               password: { type: string }
 *     responses:
 *       200:
 *         description: Login successful
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 token: { type: string }
 *                 user: { $ref: '#/components/schemas/User' }
 */
router.post('/login', ...loginLimiters, loginUser);

/**
 * @openapi
 * /auth/google:
 *   post:
 *     tags: [Auth]
 *     summary: Login with Google
 */
router.post('/google', googleLogin);

/**
 * @openapi
 * /auth/register:
 *   post:
 *     tags: [Auth]
 *     summary: Register a new admin user
 */
router.post('/register', signupLimiter, checkNewEmail, botCheck, registerUser);
// Customer and supplier accounts are retired, and no app asks for one. Left
// open they were only a second door for bots.
router.post(['/register-customer', '/register-supplier'], (_req, res) => {
    res.status(410).json({ message: 'This kind of account is no longer offered. Please sign up with a business account.' });
});

// Password Reset
router.post('/forgot-password', codeEmailLimiter, forgotPassword);
router.post('/reset-password', resetPassword);

// Email Verification.
// These must be reachable WITHOUT a session: under the enforced flow an
// unverified account is never issued a token, so it can only complete
// verification through these public, email-addressed endpoints. Brute-force is
// bounded by the strict authLimiter applied to them in index.ts.
// A code on its own used to be enough here, so one guess was tried against
// every waiting account. No email SalePilot sends uses this address.
router.post('/verify-email', (_req, res) => {
    res.status(410).json({ message: 'Please enter your email address and the code we sent you.' });
});
router.post('/verify-registration', verifyRegistration);
router.post('/resend-verification', codeEmailLimiter, resendVerificationEmail);

/**
 * @openapi
 * /auth/me:
 *   get:
 *     tags: [Auth]
 *     summary: Get current authenticated user
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/User'
 */
router.get('/me', protect, getCurrentUser);
router.post('/sign-out-everywhere', protect, signOutEverywhere);
// Unauthenticated: clearing your own cookie proves nothing and needs nothing.
router.post('/logout', logout);
router.post('/change-password', protect, changePassword);
router.get('/till-pin', protect, getTillPin);
router.put('/till-pin', protect, setTillPin);

// The second sign-in step (super admin only).
router.get('/two-step', protect, superAdminOnly, twoStepStatus);
router.post('/two-step/start', protect, superAdminOnly, twoStepLimiter, startTwoStep);
router.post('/two-step/confirm', protect, superAdminOnly, twoStepLimiter, confirmTwoStep);
router.post('/two-step/off', protect, superAdminOnly, twoStepLimiter, turnOffTwoStep);
router.post('/till-switch', protect, switchCashier);

export default router;
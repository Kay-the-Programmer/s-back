import { soldByToken } from '../services/sold-by';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { hashPassword, passwordMatches } from '../utils/passwordHash';
import db from '../db_client';
import { generateId, toCamelCase } from '../utils/helpers';
import express from 'express';
import { invalidateUserCache } from '../middleware/auth.middleware';
import { deriveIsStoreOwner } from '../auth/ownership';
import { revokeUserSessions } from '../services/session.service';
import { setSessionCookies, clearSessionCookies } from '../auth/session-cookie';

// Use a safe fallback to avoid runtime 500s if JWT_SECRET is missing in env.
// In production, set JWT_SECRET in your hosting provider (Render) dashboard.
const JWT_SECRET = process.env.JWT_SECRET || 'CHANGE_ME_DEV_ONLY';

/**
 * `tv` is the user's token_version at signing time. `protect` compares it with
 * the column and rejects the token if the column has moved on, which is how a
 * password change, a demotion or a sign-out-everywhere reaches tokens that are
 * already out there (see services/session.service.ts).
 *
 * Callers must pass the CURRENT value. Signing a token right after revoking
 * sessions needs the post-bump number, or the new token is dead on arrival.
 */
export const generateToken = (id: string, tokenVersion: number = 0) => {
    return jwt.sign({ id, tv: tokenVersion }, JWT_SECRET, {
        expiresIn: '30d',
    });
};

import crypto from 'crypto';
import { sendOTPVerificationEmail, sendPasswordResetEmail, sendWelcomeEmail } from '../services/email.service';
import { confirmEmailCode, mayEmail, newCode, setEmailCode, CODE_MINUTES } from '../services/email-codes';
import { checkTwoStep, twoStepOn } from '../services/two-step';
import { noteDevice, noteSecurity } from '../services/security-log.service';
import { referralService } from '../services/referral.service';

// Helper to generate random token
const generateRandomToken = () => {
    return crypto.randomBytes(32).toString('hex');
};

/**
 * The second step, for an account that has it on. Answers the request itself
 * and returns false when sign-in must stop here. Every way in has to call it:
 * a step Google sign-in skips is no step at all.
 */
const passedTwoStep = async (req: express.Request, res: express.Response, user: { id: string; email: string }): Promise<boolean> => {
    if (!(await twoStepOn(user.id))) return true;
    const given = req.body?.twoStepCode;
    if (!given) {
        res.locals.notAGuess = true;
        res.status(403).json({ message: 'Enter the code from your authenticator app.', code: 'TWO_STEP_REQUIRED' });
        return false;
    }
    if (await checkTwoStep(user.id, given)) return true;
    noteSecurity('two_step_failed', req, user.email);
    res.status(403).json({ message: 'That code is not right, or was already used. Try the next one.', code: 'TWO_STEP_INVALID' });
    return false;
};

/** Checked when no account matches, so a wrong email takes as long as a wrong password. */
const NO_SUCH_USER_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);

export const loginUser = async (req: express.Request, res: express.Response) => {
    const { email, password } = req.body || {};
    try {
        if (!email || !password) {
            return res.status(400).json({ message: 'Email and password are required' });
        }
        const normEmail = String(email).toLowerCase();
        const result = await db.query(`
            SELECT u.*, s.status AS store_status, s.subscription_status, s.subscription_ends_at, s.subscription_plan,
                   -- Who owns this shop. u.* is the users row, so the owner has
                   -- to be selected explicitly off the join.
                   s.owner_id
            FROM users u
            LEFT JOIN stores s ON u.current_store_id = s.id 
            WHERE u.email = $1
        `, [normEmail]);
        const user = result.rows[0];

        const matches = await passwordMatches(String(password), user?.password_hash || NO_SUCH_USER_HASH);
        if (user?.password_hash && matches) {
            // Hard gate: an unverified account cannot obtain a session. We issue no
            // token and instead re-send a fresh OTP so the user can verify. The
            // seeded superadmin is exempt (see the protect-middleware rationale).
            if (!user.is_verified && user.role !== 'superadmin') {
                res.locals.notAGuess = true;
                let otpSent = false;
                try {
                    // One was sent moments ago, or too many this hour: the last still stands.
                    otpSent = !(await mayEmail(user.id)) || await sendOTPVerificationEmail(user.email, await setEmailCode(user.id));
                } catch (e) {
                    console.error('[login] Failed to resend verification OTP:', e);
                }
                return res.status(403).json({
                    message: otpSent
                        ? 'Please verify your email address before signing in. Enter the latest code we sent to your inbox.'
                        : 'Please verify your email address before signing in. We could not send a verification code right now — use "Resend code" in a moment.',
                    code: 'EMAIL_NOT_VERIFIED',
                    requiresVerification: true,
                    emailSent: otpSent,
                    email: user.email,
                });
            }
            if (!(await passedTwoStep(req, res, user))) return;
            void noteDevice(req, user);
            const loginToken = generateToken(user.id, user.token_version);
            const userResponse = toCamelCase({
                id: user.id,
                name: user.name,
                email: user.email,
                role: user.role,
                phone: user.phone,
                profile_picture: user.profile_picture,
                current_store_id: user.current_store_id,
                is_verified: user.is_verified,
                store_status: user.store_status,
                subscription_status: user.subscription_status,
                subscription_ends_at: user.subscription_ends_at,
                subscription_plan: user.subscription_plan,
                // Whether this person owns the shop or merely holds admin in it.
                // Clients render the owner-only switches read-only without it.
                is_store_owner: deriveIsStoreOwner(user),
                // Still in the body: the Flutter till, the mobile apps and the
                // test suites all read it from here, and a browser client is
                // free to ignore it now that the cookie carries the session.
                sold_by_token: soldByToken(user.id, user.current_store_id),
                token: loginToken,
            });
            // The browser gets the same token as an httpOnly cookie, out of
            // reach of any script — which is the point of the exercise.
            setSessionCookies(res, loginToken);
            return res.json(userResponse);
        }
        noteSecurity('login_failed', req, normEmail);
        return res.status(401).json({ message: 'Invalid credentials' });
    } catch (error) {
        console.error('Login error:', error);
        return res.status(500).json({ message: 'Server error during login' });
    }
};

export const registerUser = async (req: express.Request, res: express.Response) => {
    const { name, email, password } = req.body || {};
    if (!name || !email || !password) {
        return res.status(400).json({ message: 'Please add all fields' });
    }
    if (String(password).length < 8) {
        return res.status(400).json({ message: 'Password must be at least 8 characters long.' });
    }

    try {
        const normEmail = String(email).toLowerCase();
        const userExistsResult = await db.query('SELECT id FROM users WHERE email = $1', [normEmail]);
        if ((userExistsResult.rowCount ?? 0) > 0) {
            return res.status(409).json({ message: 'User already exists' });
        }

        const password_hash = await hashPassword(String(password));
        const id = generateId('user');
        const role = 'staff'; // Default role

        // Generate verification OTP
        const verificationToken = newCode();


        const insertResult = await db.query(
            `INSERT INTO users(id, name, email, password_hash, role, verification_token, is_verified,
                               verification_token_expires, last_verification_sent_at, code_emails, code_emails_since)
             VALUES($1, $2, $3, $4, $5, $6, $7, NOW() + make_interval(mins => $8), NOW(), 1, NOW())
             RETURNING id, name, email, role, phone, is_verified`,
            [id, String(name).trim().slice(0, 80), normEmail, password_hash, role, verificationToken, false, CODE_MINUTES]
        );
        const newUser = insertResult.rows[0];
        noteSecurity('signup', req, normEmail);

        // Who sent them. The reward is paid when they open their first shop.
        const referralApplied = req.body.referralCode
            ? await referralService.attribute(newUser.id, req.body.referralCode)
            : undefined;

        // Send OTP verification email. The account is created either way (the
        // user can "Resend code" later), but the client is told the truth.
        let emailSent = false;
        try {
            emailSent = await sendOTPVerificationEmail(newUser.email, verificationToken);
        } catch (emailError) {
            console.error('Failed to send verification email:', emailError);
        }

        // No session token is issued at registration — the account is unusable
        // until the email is verified (enforced by loginUser + the protect gate).
        // The client must call /auth/verify-registration, then /auth/login.
        const userResponse = toCamelCase({
            ...newUser,
            requiresVerification: true,
            emailSent,
            referralApplied,
        });

        return res.status(201).json(userResponse);
    } catch (error: any) {
        console.error('Registration error:', error);
        const message = (error?.code === '23505') ? 'User already exists' : 'Server error during registration';
        const status = (error?.code === '23505') ? 409 : 500;
        return res.status(status).json({ message });
    }
};

export const getCurrentUser = (req: express.Request, res: express.Response) => {
    res.status(200).json({
        ...toCamelCase(req.user),
        soldByToken: soldByToken(req.user!.id, req.user!.currentStoreId),
    });
};

/**
 * POST /auth/verify-registration { email, emailOtp }
 *
 * The one place a code is checked. /auth/verify-email used to take a code with
 * no address, so a guess was tried against every waiting account at once.
 * A wrong code and an unknown address get the same answer.
 */
export const verifyRegistration = async (req: express.Request, res: express.Response) => {
    const { email, emailOtp } = req.body || {};
    if (!email || !emailOtp) {
        return res.status(400).json({ message: 'Email and OTP code are required.' });
    }
    try {
        const normEmail = String(email).trim().toLowerCase();
        const user = await confirmEmailCode(normEmail, emailOtp);
        if (!user) {
            return res.status(400).json({ message: 'That code is wrong or has expired. Ask for a new one.', code: 'CODE_INVALID' });
        }
        invalidateUserCache(user.id);
        sendWelcomeEmail(normEmail, user.name || 'there').catch(e => console.error('[email] Failed to send welcome email:', e));
        res.status(200).json({ message: 'Email verified successfully.' });
    } catch (error) {
        console.error('Verify registration error:', error);
        res.status(500).json({ message: 'Internal server error during verification.' });
    }
};

/** POST /auth/resend-verification. Says the same whether or not the account exists. */
export const resendVerificationEmail = async (req: express.Request, res: express.Response) => {
    const email = String(req.body?.email ?? '').trim().toLowerCase();
    if (!email) return res.status(400).json({ message: 'Email is required' });
    try {
        const { rows } = await db.query('SELECT id FROM users WHERE email = $1 AND is_verified = FALSE', [email]);
        if (rows[0] && await mayEmail(rows[0].id) && !(await sendOTPVerificationEmail(email, await setEmailCode(rows[0].id)))) {
            // The email transport is configured but rejected/failed — telling the
            // user "sent" here would strand them at the OTP screen.
            return res.status(502).json({ message: 'We could not send the verification email. Please try again shortly.' });
        }
        res.json({ message: 'If this account is waiting to be confirmed, a code is in its inbox.' });
    } catch (error) {
        console.error('Resend error:', error);
        res.status(500).json({ message: 'Error resending email' });
    }
};

export const forgotPassword = async (req: express.Request, res: express.Response) => {
    const normEmail = String(req.body?.email ?? '').trim().toLowerCase();

    try {
        const result = await db.query('SELECT id FROM users WHERE email = $1', [normEmail]);
        if ((result.rowCount ?? 0) > 0 && await mayEmail(result.rows[0].id)) {
            const user = result.rows[0];
            const resetToken = generateRandomToken();
            const expires = new Date(Date.now() + 3600000); // 1 hour

            await db.query('UPDATE users SET reset_password_token = $1, reset_password_expires = $2 WHERE id = $3',
                [resetToken, expires.toISOString(), user.id]);

            // Not awaited: the wait would tell a stranger the account exists.
            sendPasswordResetEmail(normEmail, resetToken).catch(e => console.error('[email] reset failed:', e));
        }
        // Always return success to prevent enumeration
        res.status(200).json({ message: 'If an account with that email exists, a password reset link has been sent.' });
    } catch (error) {
        console.error('Forgot password error:', error);
        res.status(500).json({ message: 'Error processing request' });
    }
};

export const resetPassword = async (req: express.Request, res: express.Response) => {
    const { token, newPassword } = req.body;

    if (typeof token !== 'string' || !token || typeof newPassword !== 'string' || newPassword.length < 8) {
        return res.status(400).json({ message: 'Invalid input. Password must be at least 8 chars.' });
    }

    try {
        const result = await db.query(
            'SELECT id FROM users WHERE reset_password_token = $1 AND reset_password_expires > NOW()',
            [token]
        );

        if (result.rowCount === 0) {
            return res.status(400).json({ message: 'Invalid or expired password reset token' });
        }

        const user = result.rows[0];
        const password_hash = await hashPassword(newPassword);

        // A reset is the recovery path for an account the owner may have lost
        // control of, so every session already out there has to die with the
        // old password — otherwise whoever prompted the reset keeps their
        // 30-day token. Bumped in the same statement so a password can never
        // land without its revocation.
        await db.query(
            `UPDATE users
                SET password_hash = $1,
                    reset_password_token = NULL,
                    reset_password_expires = NULL,
                    token_version = token_version + 1
              WHERE id = $2`,
            [password_hash, user.id]
        );
        invalidateUserCache(user.id);

        // No token is issued here: this flow is unauthenticated (it runs from
        // an emailed link), so the user signs in again with the new password.
        res.json({ message: 'Password has been reset successfully' });
    } catch (error) {
        console.error('Reset password error:', error);
        res.status(500).json({ message: 'Error resetting password' });
    }
};

export const changePassword = async (req: express.Request, res: express.Response) => {
    const { currentPassword, newPassword } = req.body;
    const userId = req.user!.id;

    if (!currentPassword || !newPassword || newPassword.length < 8) {
        return res.status(400).json({ message: 'Invalid input. New password must be at least 8 characters.' });
    }

    try {
        const result = await db.query('SELECT password_hash FROM users WHERE id = $1', [userId]);
        const user = result.rows[0];

        if (!user || !(await passwordMatches(currentPassword, user.password_hash))) {
            return res.status(401).json({ message: 'Invalid current password.' });
        }

        const new_password_hash = await hashPassword(newPassword);

        // Changing a password signs out everywhere else — the point of the
        // change is usually that somebody else may have had it. The caller is
        // the exception: they are standing right here and proved the old
        // password, so they get a token carrying the new version and stay
        // signed in on this device while every other session is stranded.
        const result2 = await db.query(
            `UPDATE users
                SET password_hash = $1,
                    token_version = token_version + 1
              WHERE id = $2
              RETURNING token_version`,
            [new_password_hash, userId]
        );
        invalidateUserCache(userId);

        const reissued = generateToken(userId, result2.rows[0]?.token_version ?? 0);
        // The cookie must be replaced as well, not just the body token: the
        // bump above just invalidated the token the browser is holding, so
        // without this a cookie-based session is signed out by its own
        // password change — the exact thing the reissue exists to prevent.
        setSessionCookies(res, reissued);

        res.status(200).json({
            message: 'Password changed successfully.',
            // Clients that persist this keep their session; a client that
            // ignores it simply lands on a 401 and signs in again.
            token: reissued,
            otherSessionsEnded: true,
        });
    } catch (error) {
        console.error('Change password error:', error);
        res.status(500).json({ message: 'Server error changing password' });
    }
};




export const googleLogin = async (req: express.Request, res: express.Response) => {
    const { idToken, role: requestedRole } = req.body;
    if (!idToken || typeof idToken !== 'string') {
        return res.status(400).json({ message: 'Missing idToken' });
    }

    try {
        // Correctly verify Firebase ID Token using Identity Toolkit API
        // This validates that the token was signed by Firebase (Google) for THIS specific project
        const apiKey = "AIzaSyBqcS-rap5P5jRl7nhfdESKWEJtZb4Zy8c"; // Hardcoded from firebase.ts because importing generated circular deps or module issues occasionally
        const verifyUrl = `${process.env.IDENTITY_TOOLKIT_URL || 'https://identitytoolkit.googleapis.com'}/v1/accounts:lookup?key=${apiKey}`;

        const googleRes = await fetch(verifyUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ idToken })
        });

        if (!googleRes.ok) {
            const errorData = await googleRes.json();
            console.error('Firebase token validation failed:', errorData);
            return res.status(401).json({ message: 'Invalid Google token' });
        }

        const payload = await googleRes.json();
        // Identity Toolkit returns { users: [ { localId, email, displayName, photoUrl, ... } ] }
        const googleUser = payload.users?.[0];

        // Google has just checked this token's signature, so what is written in
        // it can be read. Firebase signs the same kind of token for an account
        // anybody makes with somebody else's address and a password of their
        // own, so the token must say Google itself vouched, for this address.
        const claims = jwt.decode(idToken) as any;
        if (claims?.firebase?.sign_in_provider !== 'google.com' || claims?.email_verified !== true || String(claims?.email).toLowerCase() !== String(googleUser?.email).toLowerCase()) {
            noteSecurity('google_rejected', req, googleUser?.email, String(claims?.firebase?.sign_in_provider || 'unknown'));
            return res.status(401).json({ message: 'Please sign in with a Google account.' });
        }

        if (!googleUser || !googleUser.email) {
            return res.status(400).json({ message: 'Google account has no email' });
        }

        const email = googleUser.email;
        const name = googleUser.displayName;
        const normEmail = String(email).toLowerCase();
        const profilePicture = googleUser.photoUrl || null;
        // Check if user exists
        const result = await db.query(`
            SELECT u.*, s.status AS store_status, s.subscription_status, s.subscription_ends_at, s.subscription_plan,
                   -- Who owns this shop. u.* is the users row, so the owner has
                   -- to be selected explicitly off the join.
                   s.owner_id
            FROM users u
            LEFT JOIN stores s ON u.current_store_id = s.id 
            WHERE u.email = $1
        `, [normEmail]);
        let user = result.rows[0];

        if (!user) {
            // Create new user (Role: customer by default)
            const id = generateId('user');
            // Placeholder password for a Google-only account: nobody ever uses
            // it, but it must be unguessable, because anyone who can predict it
            // can sign in with password auth as this user. Math.random() gave
            // ~41 bits from a recoverable PRNG stream; this gives 256 bits.
            const randomPassword = crypto.randomBytes(32).toString('hex');
            const password_hash = await hashPassword(randomPassword);

            let role = 'customer';
            if (requestedRole === 'business') {
                role = 'staff';
            } else if (requestedRole === 'customer') {
                role = 'customer';
            }

            const insertResult = await db.query(
                'INSERT INTO users(id, name, email, password_hash, role, profile_picture, is_verified) VALUES($1, $2, $3, $4, $5, $6, $7) RETURNING id, name, email, role, phone, profile_picture, is_verified',
                [id, String(name || 'Google User').slice(0, 80), normEmail, password_hash, role, profilePicture, true]
            );
            user = insertResult.rows[0];
            noteSecurity('signup', req, normEmail, 'Google');
        } else {
            // Nobody had proved this address until now, so whoever set its
            // password may not be the person Google has just vouched for. The
            // password goes, or they could still sign in with it.
            if (!user.is_verified) {
                const unusable = await hashPassword(crypto.randomBytes(32).toString('hex'));
                const fixed = await db.query(
                    `UPDATE users SET is_verified = TRUE, password_hash = $2, verification_token = NULL,
                            token_version = token_version + 1 WHERE id = $1 RETURNING token_version`, [user.id, unusable]);
                user.is_verified = true;
                user.token_version = fixed.rows[0].token_version;
                invalidateUserCache(user.id);
            }

            if (profilePicture && user.profile_picture !== profilePicture) {
                // Update profile picture if it has changed
                await db.query('UPDATE users SET profile_picture = $1 WHERE id = $2', [profilePicture, user.id]);
                user.profile_picture = profilePicture;
            }
        }

        if (!(await passedTwoStep(req, res, user))) return;
        void noteDevice(req, user);

        // Generate App Token using EXISTING logic. A just-inserted row has no
        // token_version in its RETURNING list, which falls through to the
        // parameter default of 0 — the same value the column defaults to.
        const token = generateToken(user.id, user.token_version);
        setSessionCookies(res, token);

        const userResponse = toCamelCase({
            id: user.id,
            name: user.name,
            email: user.email,
            role: user.role,
            phone: user.phone,
            profile_picture: user.profile_picture,
            current_store_id: user.current_store_id,
            sold_by_token: soldByToken(user.id, user.current_store_id),
            token: token,
            is_verified: user.is_verified,
            store_status: user.store_status,
            // The shop's billing state, exactly as the password login returns
            // it. Omitting it here was not cosmetic: the web client persists
            // this object as the session and the billing screen reads the plan,
            // the amount and the expiry straight off it — so everyone who
            // signed in with Google saw "No active plan" and a blank amount on
            // a shop that was paid up. A brand-new Google account has no shop
            // yet, so all three are null and the screen says so honestly.
            subscription_status: user.subscription_status ?? null,
            subscription_ends_at: user.subscription_ends_at ?? null,
            subscription_plan: user.subscription_plan ?? null,
            // Same as the password login returns. A brand-new Google account has
            // no shop yet, so this is false until they register one.
            is_store_owner: deriveIsStoreOwner(user),
        });
        return res.json(userResponse);

    } catch (error) {
        console.error('Google login error:', error);
        return res.status(500).json({ message: 'Server error during Google login' });
    }
};

/**
 * POST /auth/sign-out-everywhere
 *
 * Ends every session for the calling account, including this one. This is the
 * control a user needs after losing a phone or a till: before token_version
 * existed there was no way to take a 30-day token back, and "logging out" only
 * dropped the copy held by the browser doing it.
 *
 * The caller is signed out too, deliberately — an attacker who has a token
 * could otherwise use this to strand the real owner while keeping their own
 * access. Everyone signs in again.
 */
export const signOutEverywhere = async (req: express.Request, res: express.Response) => {
    try {
        const userId = req.user!.id;
        await revokeUserSessions(userId);
        // This device is one of the devices: its cookie now holds a stranded
        // token, so clear it rather than leaving the browser to discover that
        // on its next request.
        clearSessionCookies(res);
        return res.status(200).json({
            message: 'Signed out on all devices. Please sign in again.',
            signedOutEverywhere: true,
        });
    } catch (error) {
        console.error('Sign-out-everywhere error:', error);
        return res.status(500).json({ message: 'Could not sign out other sessions' });
    }
};


/**
 * POST /auth/logout
 *
 * Clears the session cookies for this browser. There was no server-side logout
 * before, because the token lived in localStorage and the client could simply
 * drop it — an httpOnly cookie is precisely the thing a client CANNOT drop by
 * itself, so this endpoint has to exist.
 *
 * Deliberately not a revocation: this ends the session on this device only and
 * leaves other devices signed in. `/auth/sign-out-everywhere` is the one that
 * strands every token.
 *
 * Unauthenticated on purpose — clearing a cookie you already hold needs no
 * proof of anything, and an expired session must still be able to tidy up.
 */
export const logout = async (_req: express.Request, res: express.Response) => {
    // A shared computer must not keep what this person was shown.
    res.setHeader('Clear-Site-Data', '"cache"');
    clearSessionCookies(res);
    return res.status(200).json({ message: 'Signed out.' });
};

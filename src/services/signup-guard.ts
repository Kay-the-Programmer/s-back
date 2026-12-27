import dns from 'node:dns';
import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { noteSecurity } from './security-log.service';

/**
 * What stands between a bot and a new account.
 *
 * Counted per connection on purpose loosely: many phones in Zambia share one
 * address, and a limit that stops the fifth honest shop of the hour is worse
 * than the bot it slows. The bot check and the confirmed email do the rest.
 */
const HOUR = 60 * 60_000;
const num = (name: string, fallback: number) => Number(process.env[name]) || fallback;

/** Writes one line when a caller first goes over, not one for every request after. */
const tooMany = (message: string): express.RequestHandler => (req, res) => {
    const info = (req as any).rateLimit;
    if (info?.used === info?.limit + 1) noteSecurity('rate_limited', req, req.body?.email, req.originalUrl.split('?')[0]);
    res.status(429).json({ message, code: 'RATE_LIMITED' });
};
const common = { standardHeaders: 'draft-7' as const, legacyHeaders: false };

/** Counts sign-ups that WORKED as well; the older limiter counts only failures. */
export const signupLimiter = rateLimit({
    ...common, windowMs: HOUR, limit: num('SIGNUPS_PER_HOUR_PER_IP', 20),
    handler: tooMany('Too many new accounts from this connection. Please try again in an hour.'),
});

/** "Resend code" and "Forgot password": each one sends an email. */
export const codeEmailLimiter = rateLimit({
    ...common, windowMs: HOUR, limit: num('CODE_EMAILS_PER_HOUR_PER_IP', 30),
    handler: tooMany('Too many emails requested from this connection. Please try again in an hour.'),
});

const accountOf = (req: express.Request) => String(req.body?.email ?? '').toLowerCase().slice(0, 200);
const guessesOnly = {
    ...common, windowMs: 15 * 60_000, skipSuccessfulRequests: true,
    // Being asked for a code, or to confirm an email, is not a wrong password.
    requestWasSuccessful: (_req: express.Request, res: express.Response) => res.statusCode < 400 || res.locals.notAGuess === true,
    handler: tooMany('Too many wrong passwords. Wait 15 minutes, or reset your password.'),
};
/** One account from one place, then one account from anywhere. The second is high, or strangers could lock an owner out. */
export const loginLimiters = [
    rateLimit({ ...guessesOnly, limit: 10, keyGenerator: (req: any) => `${ipKeyGenerator(req.ip || '')}|${accountOf(req)}` }),
    rateLimit({ ...guessesOnly, limit: 100, keyGenerator: (req: any) => accountOf(req) || ipKeyGenerator(req.ip || '') }),
];

/** Addresses made to be thrown away. More can be added with BLOCKED_EMAIL_DOMAINS. */
const THROWAWAY = new Set(`
10minutemail.com 10minutemail.net 10minemail.com 20minutemail.com 1secmail.com 1secmail.net 1secmail.org 33mail.com
anonbox.net burnermail.io byom.de cool.fr.nf cuvox.de dayrep.com deadaddress.com discard.email discardmail.com
dispostable.com disposablemail.com dropmail.me einrot.com emailfake.com emailondeck.com emailsensei.com emltmp.com fakeinbox.com
fakemail.net fakemailgenerator.com fleckens.hu generator.email getairmail.com getnada.com grr.la guerrillamail.biz
guerrillamail.com guerrillamail.de guerrillamail.info guerrillamail.net guerrillamail.org guerrillamailblock.com gustr.com
harakirimail.com inboxkitten.com inboxbear.com incognitomail.com jetable.org jourrapide.com mail-temp.com mail.tm mail7.io
mailcatch.com maildrop.cc mailexpire.com mailinator.com mailinator.net mailnesia.com mailnull.com mailpoof.com mailsac.com
mailtemp.net mailto.plus mintemail.com minuteinbox.com moakt.cc moakt.com mohmal.com mytemp.email mytrashmail.com nada.email
nowmymail.com one-time.email rhyta.com sharklasers.com smailpro.com spam4.me spambog.com spambox.us spamgourmet.com superrito.com
teleworm.us temp-mail.io temp-mail.org tempail.com tempemail.com tempinbox.com tempmail.com tempmail.dev tempmail.net tempmail.plus
tempmailo.com tempmailaddress.com tempr.email throwawaymail.com tmail.ws tmailor.com tmpmail.net tmpmail.org trash-mail.com
trashmail.com trashmail.de trashmail.io trashmail.me trashmail.net trbvm.com wegwerfmail.de yopmail.com yopmail.fr yopmail.net
`.trim().split(/\s+/).concat((process.env.BLOCKED_EMAIL_DOMAINS || '').toLowerCase().split(/[\s,]+/).filter(Boolean)));

export const looksLikeEmail = (e: string) => e.length <= 254 && /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>".]{2,}$/.test(e);

const isThrowaway = (domain: string) => domain.split('.').some((_, i, parts) => THROWAWAY.has(parts.slice(i).join('.')));

/** False only when the domain certainly takes no mail. Any doubt, such as a slow answer, lets the person through. */
const takesMail = async (domain: string): Promise<boolean> => {
    if (process.env.NODE_ENV !== 'production') return true;
    const resolver = new dns.promises.Resolver({ timeout: 2000, tries: 1 });
    try {
        const mx = await resolver.resolveMx(domain);
        return !(mx.length === 1 && mx[0].exchange === '');
    } catch (e: any) {
        return e?.code !== 'ENOTFOUND';
    }
};

/**
 * One mailbox, one spelling: Gmail ignores dots, and most services ignore
 * "+anything". Used to give one free trial per mailbox, never to sign in.
 */
export const mailboxKey = (email: string): string => {
    const [name, domain = ''] = email.toLowerCase().split('@');
    const plain = name.split('+')[0];
    return /^(gmail|googlemail)\.com$/.test(domain) ? `${plain.replace(/\./g, '')}@gmail.com` : `${plain}@${domain}`;
};

/** Cloudflare's answer about one visitor. Unreachable counts as a pass: their outage must not close our door. */
const passedBotCheck = async (token: string, ip?: string): Promise<boolean> => {
    try {
        const r = await fetch(process.env.TURNSTILE_VERIFY_URL || 'https://challenges.cloudflare.com/turnstile/v0/siteverify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ secret: process.env.TURNSTILE_SECRET_KEY, response: token, remoteip: ip }),
            signal: AbortSignal.timeout(5000),
        });
        if (r.status >= 500) return true;
        return ((await r.json()) as any)?.success === true;
    } catch (e: any) {
        console.error('[signup] bot check unreachable:', e?.message);
        return true;
    }
};

/** For callers with no bot check to show: the Android and Windows apps, and anything claiming to be them. */
const appLimiter = rateLimit({
    ...common, windowMs: HOUR, limit: num('APP_SIGNUPS_PER_HOUR_PER_IP', 8),
    handler: tooMany('Too many requests from this connection. Please try again in an hour, or use salepilot.space.'),
});

/** Off until TURNSTILE_SECRET_KEY is set, so the server can go live before the web app does. */
export const botCheck: express.RequestHandler = async (req, res, next) => {
    if (!process.env.TURNSTILE_SECRET_KEY) return next();
    const token = req.body?.botToken;
    if (typeof token === 'string' && token) {
        if (await passedBotCheck(token, req.ip)) return next();
    } else if (!req.get('origin') && !req.get('sec-fetch-site')) {
        // Not a browser. The released apps cannot show the check, so they get
        // a much smaller allowance instead.
        return appLimiter(req, res, next);
    }
    noteSecurity('signup_blocked', req, req.body?.email, 'bot check');
    res.status(400).json({ message: 'We could not confirm you are a person. Refresh the page and try again.', code: 'BOT_CHECK_FAILED' });
};

/** Turns away the hidden field a person never sees, and addresses that cannot be real. */
export const checkNewEmail: express.RequestHandler = async (req, res, next) => {
    const email = String(req.body?.email ?? '').trim().toLowerCase();
    if (!email) return next(); // the handler says which fields are missing
    const refuse = (message: string, why: string) => {
        noteSecurity('signup_blocked', req, email, why);
        res.status(400).json({ message, code: 'EMAIL_NOT_ACCEPTED' });
    };
    if (req.body.faxNumber) return refuse('We could not create this account. Please contact support.', 'hidden field filled in');
    if (!looksLikeEmail(email)) return refuse('Please enter a valid email address.', 'not an email address');
    const domain = email.split('@')[1];
    if (isThrowaway(domain)) return refuse('Please use your normal email address. Temporary ones are not accepted.', 'throwaway address');
    if (!(await takesMail(domain))) return refuse('This email address does not seem to exist. Check the spelling.', 'domain does not exist');
    req.body.email = email;
    next();
};

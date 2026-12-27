import dotenv from 'dotenv';
dotenv.config();
// Straight after dotenv and before anything else is built: a crash during
// start-up is exactly the one you never hear about otherwise.
import { initSentry, installProcessHandlers, sentryErrorHandler } from './observability/sentry';
initSentry();
installProcessHandlers();
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import rateLimit from 'express-rate-limit';
import { createServer } from 'http';
import { Server } from 'socket.io';
import apiRoutes from './api';
import { errorMiddleware } from './middleware/error.middleware';
import { notFound, responseGuard } from './middleware/response-guard.middleware';
import { idempotency } from './middleware/idempotency.middleware';
import { csrfGuard, CSRF_HEADER } from './auth/session-cookie';
import { isIntegrationOrigin } from './services/integrations/clients';
import './types/request';
import initializeDatabase from './init_db';
import seedDatabase from './seed';
import path from 'path';
import SocketService from './services/socket.service';
import './firebase';
import swaggerUi from 'swagger-ui-express';
import swaggerSpec from './swagger';
import db from './db_client';

const app = express();
const port = process.env.PORT || 5000;
const isProduction = process.env.NODE_ENV === 'production';

// Behind Caddy (prod) / any reverse proxy: trust the first X-Forwarded-For hop
// so req.ip is the real client — required for per-IP rate limiting to work
// (otherwise every request appears to come from the proxy container).
app.set('trust proxy', 1);

if (isProduction && !process.env.LENCO_WEBHOOK_SECRET) {
  console.warn('[security] LENCO_WEBHOOK_SECRET is not set — Lenco webhook signatures are NOT checked; only the call back to Lenco protects payment crediting. Set it from the Lenco dashboard.');
}

// --- Security headers & response compression ---
app.use(helmet({
  // Nothing here is a page: if a browser is ever made to open an answer as one,
  // it may run and load nothing, and no site may frame it.
  contentSecurityPolicy: {
    useDefaults: false,
    directives: { defaultSrc: ["'none'"], baseUri: ["'none'"], formAction: ["'none'"], frameAncestors: ["'none'"] },
  },
  xFrameOptions: { action: 'deny' },
  // /uploads images are embedded by the frontend on a DIFFERENT origin
  // (Vercel/salepilot.space) — the default same-origin policy would block them.
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  // Google Sign-In uses a popup window; allow it to communicate with the opener.
  crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
}));
app.use(compression());

// --- Middleware ---
// Configure CORS. In production only the real app origins are allowed; the
// broad dev conveniences (any localhost port, any *.vercel.app preview) are
// enabled outside production or explicitly via CORS_ALLOW_DEV_ORIGINS=true.
const devOrigins: (string | RegExp)[] = [
  /https?:\/\/.+\.vercel\.app$/,
  /https?:\/\/.+\.onrender\.com$/,
  // Any localhost port — local dev servers (vite picks 5173/5180/5191/…)
  /^https?:\/\/localhost(:\d+)?$/,
  'http://localhost',
  'https://localhost',
];
const allowedOrigins: (string | RegExp)[] = [
  process.env.FRONTEND_URL || '',
  'https://salepilot-scope.vercel.app',
  'https://salepilot-gamma.vercel.app',
  'https://www.salepilot.space',
  'https://salepilot.space',
  ...((!isProduction || process.env.CORS_ALLOW_DEV_ORIGINS === 'true') ? devOrigins : []),
].filter(Boolean) as (string | RegExp)[];


const normalizeOrigin = (o: string) => o.replace(/\/+$/, '').toLowerCase().trim();

const isAllowedOrigin = (origin: string): boolean => allowedOrigins.some((o) => (
  typeof o === 'string' ? normalizeOrigin(origin) === normalizeOrigin(o) : o.test(origin)
));

const corsOptions: cors.CorsOptions = {
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);

    const normalizedOrigin = normalizeOrigin(origin);
    if (isAllowedOrigin(origin)) {
      return callback(null, true);
    } else {
      console.error(`❌ CORS Blocked Origin: "${origin}" (Normalized: "${normalizedOrigin}")`);
      return callback(Object.assign(new Error('CORS: origin not allowed'), { type: 'cors.refused' }), false);
    }
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  // 'x-idempotency-key' is sent by the web client on every mutation (and on
  // offline-queue replays) so the server can dedupe retried writes. It MUST be
  // allowed here or the CORS preflight fails and every cross-origin mutation
  // (including POST /auth/google sign-in) is blocked by the browser.
  // 'x-member-token' is how a customer's phone identifies itself on the public
  // QR-ordering routes. It MUST be allowed here or the CORS preflight fails and
  // every member request from the web menu is blocked by the browser.
  allowedHeaders: ['Content-Type', 'Authorization', 'x-firebase-appcheck', 'x-idempotency-key', 'x-member-token', 'x-order-token', 'x-confirm-store', CSRF_HEADER],
  credentials: true,
  // How long a browser may remember the answer to "may this site call the API?"
  // Without it the question is asked again seconds later: one extra round trip in
  // front of nearly every request. Two hours is the most Chrome accepts. It only
  // saves the asking; origins and credentials are still checked on every request.
  maxAge: 7200,
};
// Connected apps (the Stock Importer) may call /api/v1 and nothing else. They
// are not added to the list above: that one lets a page read answers made with
// the user's own session cookie.
const connectedAppCors = cors({
  origin: (origin, callback) => callback(null, !origin || isIntegrationOrigin(origin)),
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  exposedHeaders: ['Retry-After'],
  credentials: true, // the refresh cookie, on /api/v1/oauth only
  maxAge: 7200,
});
const appCors = cors(corsOptions);
app.use((req, res, next) => (req.path.startsWith('/api/v1/') ? connectedAppCors : appCors)(req, res, next)); // answers preflights too
app.use('/api', responseGuard);
// Capture the raw request body so webhook handlers can verify signatures
// (e.g. WhatsApp's X-Hub-Signature-256 must be computed over the exact bytes).
// 5mb is ample for JSON payloads — image uploads go through multer (multipart),
// not this parser, and an oversized limit is a memory-DoS lever.
app.use(express.json({
    limit: '5mb',
    verify: (req, _res, buf) => { (req as any).rawBody = buf; },
}));
app.use(express.urlencoded({ extended: true, limit: '5mb' }));

// --- Rate limiting ---
// Strict limiter on credential endpoints (login brute-force protection).
// Successful logins don't count toward the limit, so a shared shop IP where
// several staff sign in each morning isn't throttled.
const authLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: Number(process.env.AUTH_FAILURES_PER_10_MIN) || 30,
  skipSuccessfulRequests: true,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { message: 'Too many attempts. Please try again in a few minutes.' },
});
// verify-* and resend-verification are included so a 6-digit OTP can't be
// brute-forced: skipSuccessfulRequests means only wrong guesses count, capping
// attempts at 30 per 10 min per IP.
for (const p of ['/api/auth/login', '/api/auth/register', '/api/auth/register-customer', '/api/auth/register-supplier', '/api/auth/google', '/api/auth/forgot-password', '/api/auth/reset-password', '/api/auth/verify-registration', '/api/auth/verify-email', '/api/auth/resend-verification']) {
  app.use(p, authLimiter);
}
// Generous global limiter — a ceiling against runaway clients/scrapers, far
// above what the app generates (30s notification polling ≈ 10 req/5min/tab).
app.use('/api', rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 1500,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { message: 'Too many requests. Please slow down.' },
}));

// CSRF, for cookie-authenticated writes only. A cookie travels on any request
// the browser is persuaded to make, so once the session lives in one, another
// site can aim a write at us; a Bearer header cannot be set cross-site and is
// therefore left alone, which is what keeps the native clients working.
// Mounted ahead of the routes so no handler can be reached without it.
app.use('/api', csrfGuard);

// Dedupe retried writes (offline-queue replays) by X-Idempotency-Key before
// they reach the route handlers. No-op for requests without the header.
app.use('/api', idempotency);

app.use('/api', apiRoutes);
app.use('/api', notFound);

// --- Swagger Documentation ---
// Never expose the full API map on the public internet: available in
// non-production, or in production only when ENABLE_API_DOCS=true is set.
if (!isProduction || process.env.ENABLE_API_DOCS === 'true') {
  app.use('/api-docs', (_req: express.Request, res: express.Response, next: express.NextFunction) => { res.removeHeader('Content-Security-Policy'); next(); }, swaggerUi.serve, swaggerUi.setup(swaggerSpec));
}

// --- Basic Route ---
app.get('/', (req: express.Request, res: express.Response) => {
  res.send('SalePilot Backend is running!');
});


// Serve static files from uploads directory
// ID documents are opened through a short-lived link instead (storage.service.ts).
app.use('/uploads/verification', notFound);
app.use('/uploads', express.static(path.join(__dirname, '../uploads')));
app.use('/images', express.static(path.join(__dirname, '../public/images')));

// --- Error Handling ---
app.use(sentryErrorHandler);
app.use(errorMiddleware);

const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: {
    origin: (origin, cb) => cb(null, !origin || isAllowedOrigin(origin)),
    methods: ['GET', 'POST'],
    credentials: true,
  }
});
// Initialize socket service
new SocketService(io, isAllowedOrigin);

import { runRecurringExpenses } from './controllers/recurring-expenses.controller';
import { notificationSchedulerService } from './services/notification-scheduler.service';
import { runSubscriptionLifecycle } from './services/subscription-lifecycle.service';
import { runStaleOrderCleanup } from './services/stale-order.service';
import { runPlanRenewals, confirmPendingSubscriptionPayments } from './services/subscription.service';
import { ensureCatalogSeeded } from './services/catalog.service';
import { ensureEmailTemplatesSeeded } from './services/email-template.service';

const startServer = async () => {
  try {
    await initializeDatabase();
    await seedDatabase();

    // Seed the configurable commerce catalog (add-on modules + plans) if empty.
    await ensureCatalogSeeded().catch(err => console.error('[catalog] seed failed:', err));

    // Seed the configurable email templates (superadmin-editable) if missing.
    await ensureEmailTemplatesSeeded().catch(err => console.error('[email-templates] seed failed:', err));

    // Process recurring expenses on startup
    runRecurringExpenses().then(count => {
      if (count > 0) console.log(`[recurring] Processed ${count} expenses on startup`);
    }).catch(err => console.error('[recurring] Error on startup processing:', err));

    // Run every hour
    setInterval(() => {
      runRecurringExpenses().then(count => {
        if (count > 0) console.log(`[recurring] Processed ${count} expenses`);
      }).catch(err => console.error('[recurring] Error in interval processing:', err));
    }, 60 * 60 * 1000);

    // Run periodic notifications every 24 hours
    notificationSchedulerService.sendPeriodicTips().catch((err: unknown) => console.error('[scheduler] Error in startup tips processing:', err));
    setInterval(() => {
      notificationSchedulerService.sendPeriodicTips().catch((err: unknown) => console.error('[scheduler] Error in periodic tips processing:', err));
    }, 24 * 60 * 60 * 1000);

    // Expire lapsed trials / unpaid renewals every 6 hours (downgrades to past_due
    // and revokes premium add-ons; core POS stays free). This is what makes the
    // freemium model actually enforce — without it, trials never end.
    runSubscriptionLifecycle().catch(err => console.error('[lifecycle] Error on startup run:', err));
    setInterval(() => {
      runSubscriptionLifecycle().catch(err => console.error('[lifecycle] Error in interval run:', err));
    }, 6 * 60 * 60 * 1000);

    // Auto-renew / dunning for subscription plans (initiate near expiry, confirm
    // pending charges, remind manual renewers). Every 12 hours.
    //
    // The à-la-carte add-on sweep that used to run alongside this is gone:
    // nothing is sold per-feature any more, so it was a live billing path with
    // no product behind it, waking twice a day to look for module_purchases
    // rows that can no longer be created.
    const runRenewals = () => {
      runPlanRenewals().catch(err => console.error('[plan-renewal] error:', err));
    };
    runRenewals();
    setInterval(runRenewals, 12 * 60 * 60 * 1000);

    // A plan paid for after the checkout was closed starts within minutes, not
    // at the next renewal sweep.
    setInterval(() => {
      confirmPendingSubscriptionPayments(6).catch(err => console.error('[subscription] confirm error:', err));
    }, 10 * 60 * 1000);

    // Auto-cancel stale unpaid online orders (pay-on-delivery no-shows) so
    // they release the stock they reserved at checkout. Every 6 hours.
    runStaleOrderCleanup().catch(err => console.error('[stale-orders] Error on startup run:', err));
    setInterval(() => {
      runStaleOrderCleanup().catch(err => console.error('[stale-orders] Error in interval run:', err));
    }, 6 * 60 * 60 * 1000);

    // Delete store archives past their retention. Each one is a whole business
    // — customers, phone numbers, what everybody bought — so the directory is
    // swept rather than left to accumulate. Daily is often enough for a
    // ninety-day window, and the startup run means a long-stopped server
    // clears its backlog as soon as it is back.
    const { pruneArchives } = await import('./services/store-deletion.service');
    const sweepArchives = async () => {
      try {
        const { deleted, keptDays } = await pruneArchives();
        if (deleted.length) {
          console.log(`[archives] Removed ${deleted.length} archive(s) older than ${keptDays} days.`);
        }
      } catch (err) {
        console.error('[archives] Sweep failed:', err);
      }
    };
    sweepArchives();
    setInterval(sweepArchives, 24 * 60 * 60 * 1000);

    // Accounts nobody confirmed within a week, and old security records. Daily.
    // The spike check looks at the last hour, so it runs often.
    const { checkForSpikes, forgetOldEvents, removeUnconfirmedAccounts } = await import('./services/security-log.service');
    const tidyAccounts = () => {
      removeUnconfirmedAccounts().then(n => { if (n) console.log(`[accounts] Removed ${n} never-confirmed account(s)`); })
        .catch(err => console.error('[accounts] tidy error:', err));
      forgetOldEvents().catch(err => console.error('[security] tidy error:', err));
    };
    tidyAccounts();
    setInterval(tidyAccounts, 24 * 60 * 60 * 1000);
    setInterval(() => { checkForSpikes().catch(err => console.error('[security] spike check error:', err)); }, 10 * 60 * 1000);

    // WhatsApp marketing automation: send due scheduled/recurring campaigns and
    // evaluate triggers (win-back, welcome, post-purchase) every 5 minutes.
    const { runDueCampaigns } = await import('./services/whatsapp-campaign.service');
    runDueCampaigns().catch(err => console.error('[wa-campaign] startup run error:', err));
    setInterval(() => {
      runDueCampaigns().catch(err => console.error('[wa-campaign] interval error:', err));
    }, 5 * 60 * 1000);

    // Ask customers for overdue money, for shops that turned it on. Each
    // customer is claimed once a day, so running often only means running soon.
    const { runDebtReminders } = await import('./services/debt-reminder.service');
    const { runFollowUpNotices, runCollectionNotices } = await import('./services/followup-notice.service');
    setInterval(() => {
      runDebtReminders().then(n => { if (n) console.log(`[debt-reminders] Sent ${n}`); })
        .catch(err => console.error('[debt-reminders] interval error:', err));
      runFollowUpNotices().catch(err => console.error('[follow-ups] interval error:', err));
      runCollectionNotices().catch(err => console.error('[collections] interval error:', err));
    }, 15 * 60 * 1000);

    // Keep the change counters (what lets devices skip lists they already
    // have) to a row per shop and table. Every 10 minutes.
    const { compactShopChanges } = await import('./services/list-versions.service');
    setInterval(() => {
      compactShopChanges().catch(err => console.error('[list-versions] compact error:', err));
    }, 10 * 60 * 1000);

    // End-of-day owner summary: hourly check, sends once per store per local
    // day after the summary hour (deduped by notification reference_id).
    const { runDaySummaries } = await import('./services/automation.service');
    setInterval(() => {
      runDaySummaries().then(n => { if (n) console.log(`[day-summary] Sent ${n} summaries`); })
        .catch(err => console.error('[day-summary] interval error:', err));
    }, 60 * 60 * 1000);

    // Google Drive backups: hourly check, each connected shop backed up once
    // per BACKUP_INTERVAL_HOURS (default 24), failures retried with backoff.
    const { runDueBackups } = await import('./services/backup/backup.service');
    setInterval(() => {
      runDueBackups().then(n => { if (n) console.log(`[backup] Backed up ${n} store(s) to Google Drive`); })
        .catch(err => console.error('[backup] interval error:', err));
    }, 60 * 60 * 1000);

    // Use httpServer.listen instead of app.listen
    httpServer.listen(port, () => {
      console.log(`[server]: Server is running at http://localhost:${port}`);
    });
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
};

// Graceful shutdown: stop accepting connections, let in-flight requests finish,
// then close DB connections — so `docker stop` / deploys don't sever requests
// mid-flight (Docker sends SIGTERM, then SIGKILL after the grace period).
let shuttingDown = false;
const shutdown = (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] ${signal} received — draining connections…`);
  httpServer.close(() => {
    Promise.all([db._pool.end(), db._reportPool.end()])
      .catch((err: unknown) => console.error('[server] pool close error:', err))
      .finally(() => {
        console.log('[server] shutdown complete');
        process.exit(0);
      });
  });
  // Hard exit if draining takes longer than Docker's default 10s grace period.
  setTimeout(() => { console.error('[server] drain timeout — forcing exit'); process.exit(1); }, 9000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

startServer();
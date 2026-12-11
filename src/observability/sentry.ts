/**
 * Error tracking.
 *
 * Until now the first sign that production had broken was a shopkeeper saying
 * so. This reports crashes as they happen — but it reports them to a third
 * party, and this database holds other people's customers: names, phone
 * numbers, what they bought and what they owe. So the rule here is that an
 * error report carries enough to FIND the bug and nothing that identifies
 * anybody:
 *
 *  - the request body is never sent (a sale payload is a customer record),
 *  - cookies, Authorization and CSRF headers are never sent (they are keys),
 *  - query-string VALUES are stripped, keys kept,
 *  - no email, name, phone or IP is attached to the user,
 *  - and error text itself is swept for anything that looks like an email or
 *    a phone number, because Postgres helpfully quotes the offending row back
 *    at you in `detail` ("Key (email)=(someone@real.person) already exists").
 *
 * `storeId` and the opaque user id ARE sent, as tags. Without them you cannot
 * tell "one shop is broken" from "everyone is broken", which is most of the
 * value of having this at all.
 *
 * Off unless `SENTRY_DSN` is set, so development and anyone running this
 * without the env var report nothing. The DSN can point at Sentry or at any
 * Sentry-compatible collector (GlitchTip self-hosted, for instance) — nothing
 * here is specific to the hosted product.
 */
import * as Sentry from '@sentry/node';

const DSN = process.env.SENTRY_DSN?.trim();

/** Whether reporting is switched on at all. */
export const sentryEnabled = !!DSN;

// ── Scrubbing ───────────────────────────────────────────────────────────────

/** Headers worth keeping. Everything else is dropped rather than inspected. */
const SAFE_HEADERS = new Set(['user-agent', 'content-type', 'accept', 'referer']);

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
/** +260 977 000 000, 0977000000, 260977000000 — 9 or more digits run together. */
const PHONE = /(?:\+?\d[\d\s-]{8,}\d)/g;
/** Postgres quotes the row back: `Key (email)=(a@b.c) already exists.` */
const PG_KEY_DETAIL = /(Key \([^)]*\)=\()[^)]*(\))/g;

/** Strip anything that identifies a person from free text. */
export const redactPII = (text: string): string =>
    text
        .replace(PG_KEY_DETAIL, '$1[redacted]$2')
        .replace(EMAIL, '[email]')
        .replace(PHONE, '[phone]');

const scrubUrl = (url: string): string => {
    const cut = url.indexOf('?');
    if (cut === -1) return url;
    const keys = new URLSearchParams(url.slice(cut + 1));
    const masked = [...keys.keys()].map(k => `${k}=[redacted]`).join('&');
    return masked ? `${url.slice(0, cut)}?${masked}` : url.slice(0, cut);
};

/**
 * The last gate every event passes through. Written defensively: a throw in
 * here would lose the event, so each step is independently guarded.
 */
const scrubEvent = (event: Sentry.ErrorEvent): Sentry.ErrorEvent | null => {
    try {
        const req = event.request;
        if (req) {
            // The body is the single most dangerous field — a POST /sales is a
            // customer's name, phone and basket.
            delete req.data;
            delete req.cookies;
            if (req.url) req.url = scrubUrl(req.url);
            if (req.query_string) req.query_string = '[redacted]';
            if (req.headers) {
                req.headers = Object.fromEntries(
                    Object.entries(req.headers).filter(([k]) => SAFE_HEADERS.has(k.toLowerCase())),
                ) as typeof req.headers;
            }
        }

        // Keep the opaque id for triage; drop everything that names a person.
        if (event.user) {
            event.user = event.user.id ? { id: String(event.user.id) } : {};
        }

        if (event.message) event.message = redactPII(event.message);
        event.exception?.values?.forEach(v => {
            if (v.value) v.value = redactPII(v.value);
        });
        event.breadcrumbs?.forEach(b => {
            if (b.message) b.message = redactPII(b.message);
            delete b.data;
        });

        return event;
    } catch {
        // Never let scrubbing failure send an UNSCRUBBED event.
        return null;
    }
};

// ── Setup ───────────────────────────────────────────────────────────────────

/**
 * Call this before anything else in `index.ts`, and before `dotenv` has been
 * superseded by any other config — it reads `SENTRY_DSN` at import time.
 */
export const initSentry = (): void => {
    if (!sentryEnabled) {
        console.log('[sentry] SENTRY_DSN not set — error reporting is off.');
        return;
    }

    Sentry.init({
        dsn: DSN,
        environment: process.env.NODE_ENV || 'development',
        release: process.env.APP_VERSION || process.env.GIT_SHA || undefined,

        // Errors only. Tracing would sample every request, cost quota and add
        // overhead to a till that has to stay responsive on a slow connection.
        tracesSampleRate: 0,

        // Switch the collection OFF AT SOURCE. This matters: as of v11 the
        // SDK's defaults are permissive — `userInfo`, `cookies`, `httpHeaders`
        // and `urlQueryParams` all default to true and `httpBodies` collects
        // every body. On this database that would ship customer records to a
        // third party by default. (`cookies: false` also keeps the session JWT
        // and CSRF cookie out of reports.)
        dataCollection: {
            userInfo: false,      // we attach an opaque id ourselves, in the error handler
            cookies: false,
            httpHeaders: { request: { allow: [...SAFE_HEADERS] }, response: false },
            httpBodies: [],       // empty array = collect no bodies at all
            urlQueryParams: false,
        },

        // And scrub again on the way out, so a future SDK default, a new
        // integration or a leaky error string cannot undo the above.
        beforeSend: scrubEvent,

        // A shop on a bad connection should not queue error reports forever.
        maxBreadcrumbs: 20,
    });

    console.log(`[sentry] error reporting on (${process.env.NODE_ENV || 'development'}).`);
};

/**
 * Report something we caught ourselves — a failing scheduled job, a degraded
 * path we handled. A no-op when reporting is off.
 */
export const captureError = (
    error: unknown,
    context: { job?: string; storeId?: string; [k: string]: unknown } = {},
): void => {
    if (!sentryEnabled) return;
    Sentry.withScope(scope => {
        Object.entries(context).forEach(([k, v]) => {
            if (v !== undefined && v !== null) scope.setTag(k, String(v));
        });
        Sentry.captureException(error);
    });
};

/**
 * Express error reporter. Sits immediately before `errorMiddleware`, reports,
 * and hands the error on so the response is unchanged — this must never alter
 * what a client sees.
 */
export const sentryErrorHandler = (
    err: any,
    req: any,
    _res: any,
    next: (e?: any) => void,
): void => {
    if (!sentryEnabled) return next(err);
    try {
        Sentry.withScope(scope => {
            const user = req?.user;
            const storeId = req?.tenant?.storeId || user?.currentStoreId;
            if (user?.id) scope.setUser({ id: String(user.id) });
            if (storeId) scope.setTag('store', String(storeId));
            scope.setTag('method', req?.method);
            // req.path, not the full URL: no query values reach the tag.
            scope.setTag('path', req?.route?.path || req?.path);
            Sentry.captureException(err);
        });
    } catch (reportErr) {
        console.error('[sentry] failed to report an error:', reportErr);
    }
    return next(err);
};

/**
 * The crashes that never reach Express: a rejected promise in a scheduled job,
 * a throw in a socket handler. Previously these left no trace at all.
 *
 * `uncaughtException` deliberately does NOT exit. This process is a shop's
 * till; killing it over one bad async path costs sales. It is logged loudly
 * instead, and the report says it was uncaught.
 */
export const installProcessHandlers = (): void => {
    process.on('unhandledRejection', (reason: unknown) => {
        console.error('[unhandledRejection]', reason);
        captureError(reason, { kind: 'unhandledRejection' });
    });
    process.on('uncaughtException', (error: Error) => {
        console.error('[uncaughtException]', error);
        captureError(error, { kind: 'uncaughtException' });
    });
};

export { Sentry };

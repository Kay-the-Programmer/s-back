/**
 * Error reports must not carry other people's customers.
 *
 * Turning on error tracking points a firehose at a third party, and this
 * database is full of names, phone numbers and what people bought. Worse, as
 * of SDK v11 the defaults are PERMISSIVE: `cookies`, `httpHeaders`,
 * `urlQueryParams` and `userInfo` all default to true and `httpBodies`
 * collects every body. So "we configured it carefully" is not something to
 * take on trust — this stands up a fake Sentry collector, sends events
 * through the real SDK with the real configuration, and reads the bytes that
 * actually leave the process.
 *
 * Usage:
 *   node tests/error-reporting.test.mjs
 *
 * No database and no running API: this is about what the SDK transmits.
 */
import http from 'http';

const results = [];
const check = (name, ok, detail = '') => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}`);
};

// ── A stand-in for Sentry: accept envelopes, keep the decoded events ────────
const received = [];
const collector = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        received.push({ url: req.url, raw: body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
    });
});

const listen = () => new Promise(resolve => collector.listen(0, '127.0.0.1', resolve));

/** Envelopes are newline-delimited JSON; the event is the line with exception/message. */
const decodedEvents = () => {
    const events = [];
    for (const { raw } of received) {
        for (const line of raw.split('\n')) {
            if (!line.trim().startsWith('{')) continue;
            try {
                const obj = JSON.parse(line);
                if (obj.exception || obj.message || obj.request || obj.user) events.push(obj);
            } catch { /* envelope headers and non-JSON items */ }
        }
    }
    return events;
};

const run = async () => {
    await listen();
    const { port } = collector.address();

    // Point the SDK at the fake collector BEFORE the module reads the env.
    process.env.SENTRY_DSN = `http://publickey@127.0.0.1:${port}/1`;
    process.env.NODE_ENV = 'test';

    const sentryModule = await import('../dist/observability/sentry.js');
    const { initSentry, redactPII, sentryEnabled, Sentry } = sentryModule;

    check('reporting switches on when a DSN is present', sentryEnabled === true);
    initSentry();

    // ── 1. The redactor, on the shapes that actually leak ───────────────────
    check(
        'an email in error text is redacted',
        redactPII('duplicate key for mary.banda@example.com here') === 'duplicate key for [email] here',
        redactPII('duplicate key for mary.banda@example.com here'),
    );
    check(
        'a phone number in error text is redacted',
        !redactPII('customer +260 977 123 456 failed').includes('977'),
        redactPII('customer +260 977 123 456 failed'),
    );
    check(
        'a local-format phone number is redacted',
        !redactPII('sms to 0977123456 failed').includes('0977123456'),
        redactPII('sms to 0977123456 failed'),
    );
    check(
        "Postgres' quoted row detail is redacted",
        redactPII('Key (phone)=(0977123456) already exists.') === 'Key (phone)=([redacted]) already exists.',
        redactPII('Key (phone)=(0977123456) already exists.'),
    );
    check(
        'ordinary error text is left alone',
        redactPII('connection terminated unexpectedly') === 'connection terminated unexpectedly',
    );

    // ── 2. A full event, carrying everything we must never transmit ─────────
    Sentry.captureEvent({
        message: 'Checkout failed for grace.phiri@example.com on 0966123456',
        request: {
            url: 'https://api.salepilot.space/api/sales?token=SECRET123&customerId=cus_42',
            query_string: 'token=SECRET123&customerId=cus_42',
            method: 'POST',
            data: { customerName: 'Grace Phiri', phone: '0966123456', total: 450 },
            cookies: { sp_session: 'JWT.SECRET.VALUE', sp_csrf: 'csrf-secret' },
            headers: {
                'user-agent': 'Mozilla/5.0',
                authorization: 'Bearer SECRET-TOKEN',
                cookie: 'sp_session=JWT.SECRET.VALUE',
                'x-csrf-token': 'csrf-secret',
            },
        },
        user: {
            id: 'user-123',
            email: 'owner@shop.example.com',
            username: 'graceshop',
            ip_address: '41.63.1.2',
        },
    });

    await Sentry.flush(5000);
    await new Promise(r => setTimeout(r, 400));

    const events = decodedEvents();
    check('the event reached the collector', events.length > 0, `${events.length} event(s)`);

    const everythingSent = JSON.stringify(events);

    // The single most important assertion in this file.
    check(
        'the request body never leaves the process',
        !everythingSent.includes('Grace Phiri') && !everythingSent.includes('customerName'),
    );
    check('cookies are not transmitted', !everythingSent.includes('JWT.SECRET.VALUE'));
    check('the CSRF token is not transmitted', !everythingSent.includes('csrf-secret'));
    check('the Authorization header is not transmitted', !everythingSent.includes('SECRET-TOKEN'));
    check('query-string values are not transmitted', !everythingSent.includes('SECRET123'));
    check("the user's email is not transmitted", !everythingSent.includes('owner@shop.example.com'));
    check("the user's name is not transmitted", !everythingSent.includes('graceshop'));
    check('the IP address is not transmitted', !everythingSent.includes('41.63.1.2'));
    check(
        'PII inside the message itself is redacted',
        !everythingSent.includes('grace.phiri@example.com') && !everythingSent.includes('0966123456'),
    );

    // ── 3. …while keeping what makes a report worth having ──────────────────
    const ev = events[0] || {};
    check('the opaque user id IS kept, for triage', JSON.stringify(ev.user || {}).includes('user-123'));
    check(
        'the path is kept so you know what broke',
        JSON.stringify(ev.request || {}).includes('/api/sales'),
    );
    check('the environment is tagged', ev.environment === 'test', `environment=${ev.environment}`);

    // ── 4. A real exception still reports, with its stack ───────────────────
    received.length = 0;
    Sentry.captureException(new Error('a plain failure with no personal data'));
    await Sentry.flush(5000);
    await new Promise(r => setTimeout(r, 400));
    const exEvents = decodedEvents();
    check(
        'an ordinary exception is reported with its type and message',
        JSON.stringify(exEvents).includes('a plain failure with no personal data'),
    );
    check(
        'and it carries a stack trace',
        JSON.stringify(exEvents).includes('stacktrace'),
    );

    // ── 5. The Express handler tags the shop, and changes no response ──────
    received.length = 0;
    const { sentryErrorHandler } = sentryModule;
    let passedOn;
    sentryErrorHandler(
        new Error('route blew up'),
        {
            method: 'POST',
            path: '/api/sales',
            user: { id: 'user-77', currentStoreId: 'store-abc' },
            tenant: { storeId: 'store-abc' },
        },
        {},
        (e) => { passedOn = e; },
    );
    await Sentry.flush(5000);
    await new Promise(r => setTimeout(r, 400));
    const tagged = decodedEvents();
    const taggedJson = JSON.stringify(tagged);
    check(
        'the error handler hands the error on, so the response is unchanged',
        passedOn instanceof Error && passedOn.message === 'route blew up',
    );
    check('the report is tagged with the shop', taggedJson.includes('store-abc'));
    check('the report is tagged with the route', taggedJson.includes('/api/sales'));
    check('the report carries the opaque user id', taggedJson.includes('user-77'));

    collector.close();

    const passed = results.filter(r => r.ok).length;
    console.log(`\n${passed}/${results.length} checks passed`);
    if (passed !== results.length) {
        console.log('\nFAILED:');
        results.filter(r => !r.ok).forEach(r => console.log(`  - ${r.name}`));
        process.exit(1);
    }
    process.exit(0);
};

run().catch(e => {
    console.error('\nTest run error:', e);
    try { collector.close(); } catch { /* already down */ }
    process.exit(1);
});

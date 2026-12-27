import express from 'express';

/**
 * What an answer may carry to a browser.
 *
 * Anyone can read every answer in their own browser's network panel, so the
 * only way to keep something from them is not to send it.
 */

/** Text that comes out of the machinery rather than from us: SQL, stack traces, addresses, file paths. */
const INTERNAL = /\b(relation|column|constraint|table) "|violates .*constraint|duplicate key value|syntax error at|invalid input (syntax|value)|deadlock detected|statement timeout|\bE(CONN[A-Z]+|TIMEDOUT|AI_AGAIN|NOENT|ACCES)\b|ENOTFOUND|getaddrinfo|is not a function|is not defined|Cannot (read|set) propert|is not iterable|node_modules|\/usr\/src\/|\n\s+at /;

const PLAIN = 'Something went wrong on our side. Please try again.';

/** Never saved by a browser, even to check again later: who you are, and the platform's own pages. */
const NOT_KEPT = /^\/(auth|users|superadmin|verification|payments|subscriptions?|connect|whatsapp|settings)(\/|$)/;

export const responseGuard: express.RequestHandler = (req, res, next) => {
    // Lists a device may keep replace this with their own rule (list-versions.service.ts).
    res.setHeader('Cache-Control', NOT_KEPT.test(req.path) ? 'no-store' : 'private, no-cache');

    const json = res.json.bind(res);
    res.json = (body: any) => {
        if (res.statusCode < 400 || !body || typeof body !== 'object' || Array.isArray(body)) return json(body);
        const out = { ...body };
        delete out.stack;
        if (res.statusCode >= 500) {
            // The message is for the person; these are for us, and are logged.
            if (out.message) { delete out.error; }
            delete out.detail;
        }
        for (const field of ['message', 'error'] as const) {
            if (typeof out[field] === 'string' && INTERNAL.test(out[field])) {
                console.error(`[response-guard] kept back from ${req.method} ${req.baseUrl}${req.path}: ${out[field]}`);
                out[field] = PLAIN;
            }
        }
        return json(out);
    };
    next();
};

/** An address the API does not have, answered like every other refusal. */
export const notFound: express.RequestHandler = (_req, res) => { res.status(404).json({ message: 'Not found.' }); };

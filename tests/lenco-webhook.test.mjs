/**
 * The sale-payment webhook must not take an unknown caller's word for money.
 *
 * POST /api/payments/lenco/webhook is unauthenticated — Lenco has to be able
 * to call it — so the body is a claim, not a fact. The customer paying for a
 * sale holds that sale's reference, so a body of
 *
 *     { "event": "collection.successful",
 *       "data": { "reference": "<theirs>", "amount": 500 } }
 *
 * used to be enough to mark their own sale PAID with no money moving. The
 * handler now confirms every collection with Lenco over our own authenticated
 * channel and credits the amount LENCO reports, never the amount in the body.
 *
 * These checks run WITHOUT Lenco credentials on purpose. That is the realistic
 * attacker's position and the one that matters: when the server cannot
 * establish that money arrived, the sale must stay unpaid. A test that needed
 * a live gateway could not assert that.
 *
 * Usage:
 *   API_URL=http://localhost:5000/api \
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   node tests/lenco-webhook.test.mjs
 */
import crypto from 'crypto';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';

const RUN = `lencohook-${Date.now()}`;
const STORE = `store-${RUN}`;
const SALE = `sale-${RUN}`;
const PAYMENT = `pay-${RUN}`;
const REFERENCE = `SP-${RUN}`;
const TOTAL = 500;

const results = [];
const check = (name, ok, detail = '') => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}`);
};

const db = new pg.Client({ connectionString: DATABASE_URL });

const SECRET = process.env.LENCO_WEBHOOK_SECRET;

/**
 * Fire a webhook exactly as an outsider would: no auth, no session.
 *
 * When the server has a webhook secret configured it rejects anything
 * unsigned, which would mask every behavioural check below — so sign by
 * default and let a caller override the header to probe the gate itself. The
 * HMAC has to cover the exact bytes sent, hence one `JSON.stringify` shared
 * between the signature and the body.
 */
const fireWebhook = async (body, headers = {}) => {
    const raw = JSON.stringify(body);
    const signed = SECRET && !('x-lenco-signature' in headers)
        ? { 'x-lenco-signature': crypto.createHmac('sha256', SECRET).update(raw).digest('hex') }
        : {};
    const r = await fetch(`${API}/payments/lenco/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signed, ...headers },
        body: raw,
    });
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
};

const saleState = async () => {
    const { rows } = await db.query(
        'SELECT amount_paid, payment_status FROM sales WHERE transaction_id = $1',
        [SALE],
    );
    return rows[0] || {};
};

const paymentState = async () => {
    const { rows } = await db.query(
        'SELECT webhook_processed_at FROM payments WHERE reference = $1',
        [REFERENCE],
    );
    return rows[0] || {};
};

const forged = (amount = TOTAL, reference = REFERENCE) => ({
    event: 'collection.successful',
    data: { reference, amount, currency: 'ZMW', status: 'successful' },
});

const cleanup = async () => {
    await db.query('DELETE FROM payments WHERE id = $1', [PAYMENT]).catch(() => {});
    await db.query('DELETE FROM sales WHERE transaction_id = $1', [SALE]).catch(() => {});
    await db.query('DELETE FROM store_settings WHERE store_id = $1', [STORE]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = $1', [STORE]).catch(() => {});
};

const seed = async () => {
    await db.query(
        `INSERT INTO stores (id, name, created_at) VALUES ($1, $2, NOW())
         ON CONFLICT (id) DO NOTHING`,
        [STORE, `Lenco Hook Shop ${RUN}`],
    );
    // An unpaid sale, exactly as the till leaves one while mobile money is pending.
    await db.query(
        `INSERT INTO sales (transaction_id, "timestamp", total, subtotal, tax, discount,
                            payment_status, amount_paid, store_id)
         VALUES ($1, NOW(), $2, $2, 0, 0, 'unpaid', 0, $3)`,
        [SALE, TOTAL, STORE],
    );
    await db.query(
        `INSERT INTO payments (id, sale_id, date, amount, method, reference, store_id)
         VALUES ($1, $2, NOW(), $3, 'mobile_money', $4, $5)`,
        [PAYMENT, SALE, TOTAL, REFERENCE, STORE],
    );
};

const run = async () => {
    await db.connect();
    await cleanup();
    await seed();

    // ── 0. The idempotency marker must exist at all ──────────────────────────
    const col = await db.query(
        `SELECT 1 FROM information_schema.columns
          WHERE table_name = 'payments' AND column_name = 'webhook_processed_at'`,
    );
    check('payments carries a webhook_processed_at marker', col.rowCount === 1);

    // ── 1. THE HOLE: a forged "you were paid" must not pay the sale ──────────
    const forgedRes = await fireWebhook(forged());
    const afterForged = await saleState();
    check(
        'a forged collection.successful does NOT credit the sale',
        Number(afterForged.amount_paid) === 0 && afterForged.payment_status === 'unpaid',
        `amount_paid=${afterForged.amount_paid} status=${afterForged.payment_status}`,
    );
    check(
        'an unverifiable webhook is refused, not silently accepted',
        forgedRes.status === 503,
        `HTTP ${forgedRes.status} ${JSON.stringify(forgedRes.data)}`,
    );
    check(
        'a refused webhook does not burn the idempotency marker',
        (await paymentState()).webhook_processed_at === null,
        'a genuine retry must still be able to apply',
    );

    // ── 2. An inflated amount is no more persuasive than an honest one ───────
    await fireWebhook(forged(999999));
    const afterInflated = await saleState();
    check(
        'an inflated body amount credits nothing',
        Number(afterInflated.amount_paid) === 0,
        `amount_paid=${afterInflated.amount_paid}`,
    );

    // ── 3. Replay protection: a claimed payment is never credited twice ──────
    await db.query(
        'UPDATE payments SET webhook_processed_at = NOW() WHERE reference = $1',
        [REFERENCE],
    );
    const replay = await fireWebhook(forged());
    const afterReplay = await saleState();
    check(
        'a webhook for an already-processed payment is a no-op',
        replay.status === 200
            && /already processed/i.test(JSON.stringify(replay.data))
            && Number(afterReplay.amount_paid) === 0,
        `HTTP ${replay.status} ${JSON.stringify(replay.data)}`,
    );
    await db.query(
        'UPDATE payments SET webhook_processed_at = NULL WHERE reference = $1',
        [REFERENCE],
    );

    // ── 4. Noise is handled without a stack trace or a 500 ───────────────────
    const unknown = await fireWebhook(forged(TOTAL, `no-such-reference-${RUN}`));
    check(
        'an unknown reference is acknowledged, not crashed on',
        unknown.status === 200,
        `HTTP ${unknown.status}`,
    );

    const otherEvent = await fireWebhook({ event: 'collection.failed', data: { reference: REFERENCE } });
    check(
        'a non-collection event is ignored',
        otherEvent.status === 200 && Number((await saleState()).amount_paid) === 0,
        `HTTP ${otherEvent.status}`,
    );

    const noRef = await fireWebhook({ event: 'collection.successful', data: {} });
    check('a body with no reference is ignored', noRef.status === 200, `HTTP ${noRef.status}`);

    const empty = await fireWebhook({});
    check('an empty body is ignored', empty.status === 200, `HTTP ${empty.status}`);

    // ── 5. Signature gate, when a secret is configured ───────────────────────
    if (SECRET) {
        const bad = await fireWebhook(forged(), { 'x-lenco-signature': 'deadbeef' });
        check('a bad signature is rejected with 401', bad.status === 401, `HTTP ${bad.status}`);

        // Right length, wrong bytes — a length check alone must not pass it.
        const sameLength = crypto.createHmac('sha256', 'not-the-secret')
            .update(JSON.stringify(forged())).digest('hex');
        const forgedSig = await fireWebhook(forged(), { 'x-lenco-signature': sameLength });
        check(
            'a signature of the right shape but the wrong secret is rejected',
            forgedSig.status === 401,
            `HTTP ${forgedSig.status}`,
        );

        const good = await fireWebhook(forged());
        check(
            'a good signature passes the gate and still defers to Lenco',
            good.status === 503,
            `HTTP ${good.status} — the gate is not a substitute for verifying`,
        );
    } else {
        console.log('SKIP | signature gate — set LENCO_WEBHOOK_SECRET on the server to cover it');
    }

    // ── 6. Nothing above leaked a credit ────────────────────────────────────
    const final = await saleState();
    check(
        'after every attempt the sale is still unpaid',
        Number(final.amount_paid) === 0 && final.payment_status === 'unpaid',
        `amount_paid=${final.amount_paid} status=${final.payment_status}`,
    );

    await cleanup();
    await db.end();

    const passed = results.filter(r => r.ok).length;
    console.log(`\n${passed}/${results.length} checks passed`);
    if (passed !== results.length) {
        console.log('\nFAILED:');
        results.filter(r => !r.ok).forEach(r => console.log(`  - ${r.name}`));
        process.exit(1);
    }
};

run().catch(async (e) => {
    console.error('\nTest run error:', e);
    await cleanup().catch(() => {});
    await db.end().catch(() => {});
    process.exit(1);
});

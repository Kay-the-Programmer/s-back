import { round2 } from '../utils/money';
import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { creditVerifiedCollection } from '../services/lenco-credit';
import LencoService from '../services/lenco.service';
import { confirmSubscriptionPayment } from '../services/subscription.service';
import { recordGatewayRequest, requireLencoKey, storeLencoKey } from '../services/gateway-payments';
import db from '../db_client';

/**
 * Verify a Lenco payment transaction
 * POST /api/payments/lenco/verify
 * Body: { reference: string }
 */
export const verifyPayment = async (req: Request, res: Response, next: NextFunction) => {
    const { reference } = req.body;
    try {
        const storeId = (req as any).tenant?.storeId || (req as any).user?.currentStoreId;
        if (!storeId) {
            res.status(400).json({ status: false, message: 'Store context is required' });
            return;
        }

        if (!reference) {
            res.status(400).json({ status: false, message: 'Reference is required' });
            return;
        }

        const lencoSecretKey = await requireLencoKey(storeId);

        console.log(`Verifying Lenco payment: ${reference} for store ${storeId}`);
        const transaction = await LencoService.verifyTransaction(reference, lencoSecretKey);

        const lencoStatus = transaction.data?.status;

        if (transaction.status && lencoStatus === 'successful') {
            console.log(`Lenco payment SUCCESS: ${reference}`);
            res.status(200).json({
                status: true,
                message: 'Payment verified successfully',
                data: transaction.data,
            });
        } else if (transaction.status && lencoStatus !== 'failed') {
            // Treat everything else (pending, sent, initiated, accepted, otp-required) as pending
            console.log(`Lenco payment PENDING (${lencoStatus}): ${reference}`);
            res.status(200).json({
                status: true,
                pending: true,
                message: `Payment status: ${lencoStatus || 'processing'}`,
                data: transaction.data,
            });
        } else {
            console.warn(`Lenco payment FAILED or NOT FOUND: ${reference}`, transaction);
            res.status(200).json({
                status: false,
                message: transaction.message || (transaction.data?.reasonForFailure) || `Payment ${lencoStatus || 'failed'}`,
                data: transaction.data,
                errorCode: transaction.errorCode
            });
        }
    } catch (error: any) {
        console.error(`Lenco verification ERROR: ${reference}`, error);

        // If the error has a status: false (from LencoService throwing error.response.data)
        if (error.status === false) {
            res.status(200).json({
                status: false,
                message: error.message || 'Lenco verification failed',
                data: error.data || null,
                errorCode: error.errorCode
            });
            return;
        }

        res.status(400).json({
            status: false,
            message: error.message || 'An unexpected error occurred during verification'
        });
    }
};

/**
 * Get banks list
 * GET /api/payments/lenco/banks
 * Query: ?country=zm (optional)
 */
export const getBanks = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const storeId = (req as any).tenant?.storeId || (req as any).user?.currentStoreId;
        const lencoSecretKey = storeId ? await storeLencoKey(storeId) : undefined;

        const country = req.query.country as string || 'zm';
        const banks = await LencoService.getBanks(country, lencoSecretKey);
        res.status(200).json(banks);
    } catch (error: any) {
        next(error);
    }
};

/**
 * Is this webhook body really from Lenco?
 *
 * An HMAC over the exact bytes we received (`rawBody`, captured in `index.ts`)
 * compared against the signature header, in constant time. This is defence in
 * depth and NOT the thing that makes the handler safe: the authority for
 * "this was paid" is the call back to Lenco in `handleLencoWebhook`, which
 * happens whether or not a secret is configured.
 *
 * With `LENCO_WEBHOOK_SECRET` unset the check is skipped, because a wrong
 * guess at the header name would reject genuine payments. Set the secret from
 * the Lenco dashboard and confirm the header name it signs with; until then
 * the callback alone carries the weight.
 */
const webhookSignatureState = (req: Request): 'ok' | 'bad' | 'unchecked' => {
    const secret = process.env.LENCO_WEBHOOK_SECRET;
    if (!secret) return 'unchecked';

    const header = (req.headers['x-lenco-signature']
        || req.headers['x-lenco-webhook-signature']
        || req.headers['verif-hash']) as string | undefined;
    const raw: Buffer | undefined = (req as any).rawBody;
    if (!header || !raw) return 'bad';

    const expected = crypto.createHmac('sha256', secret).update(raw).digest('hex');
    const given = Buffer.from(String(header).trim().toLowerCase(), 'utf8');
    const mine = Buffer.from(expected, 'utf8');
    if (given.length !== mine.length) return 'bad';
    return crypto.timingSafeEqual(given, mine) ? 'ok' : 'bad';
};

/**
 * Handle Lenco Webhook
 * POST /api/payments/lenco/webhook
 *
 * This endpoint is unauthenticated — it has to be, Lenco calls it — so every
 * number in the request body is a CLAIM from an unknown caller, including the
 * reference and the amount. The customer paying for a sale holds its
 * reference, so a body that said `collection.successful` used to be enough to
 * mark that sale paid without any money moving. It is not enough now:
 *
 *  1. If a webhook secret is configured, the signature must match the bytes.
 *  2. The reference must name a payment we are actually waiting on.
 *  3. We ask LENCO whether it collected, over our own authenticated channel,
 *     and credit the amount LENCO reports — never the amount in the body.
 *  4. The payment row is CLAIMED before the sale is credited, so a replayed
 *     webhook (Lenco retries until it gets a 2xx) cannot credit twice.
 *
 * Status codes are chosen for the retry they provoke: 200 means "settled, do
 * not send this again", 503 means "we could not establish the truth, come
 * back" — a payment we cannot verify right now must never be silently dropped
 * NOR silently credited.
 */
export const handleLencoWebhook = async (req: Request, res: Response, next: NextFunction) => {
    const payload = req.body || {};
    const reference: unknown = payload?.data?.reference;

    try {
        // ─── 1. Is the caller plausibly Lenco? ───────────────────────────────
        if (webhookSignatureState(req) === 'bad') {
            console.warn('Lenco webhook REJECTED: signature mismatch');
            res.status(401).json({ status: false, message: 'Invalid signature' });
            return;
        }

        if (payload.event !== 'collection.successful') {
            res.status(200).json({ status: true, message: 'Ignored (not a collection)' });
            return;
        }
        if (typeof reference !== 'string' || !reference.trim()) {
            res.status(200).json({ status: true, message: 'Ignored (no reference)' });
            return;
        }

        // ─── 2. Does this reference name a payment we are waiting on? ───────
        // A plain read: no money moves here, and holding a transaction open
        // across the network call below would pin a row for the round trip.
        const found = await db.query(
            `SELECT p.sale_id, p.store_id, p.amount, p.webhook_processed_at
               FROM payments p
               JOIN sales s ON p.sale_id = s.transaction_id
              WHERE p.reference = $1`,
            [reference],
        );
        if (found.rowCount === 0) {
            // Not a sale. It may be a shop paying SalePilot for its plan, and
            // that used to be ignored here: whoever closed the checkout after
            // approving the prompt had paid for nothing.
            try {
                const plan = await confirmSubscriptionPayment(reference);
                if (plan !== 'unknown') {
                    res.status(plan === 'settled' ? 200 : 503).json({ status: plan === 'settled', message: `Subscription payment ${plan}` });
                    return;
                }
            } catch (e: any) {
                console.error(`Lenco webhook: could not confirm subscription ${reference}:`, e?.message || e);
                res.status(503).json({ status: false, message: 'Could not verify with Lenco' });
                return;
            }
            console.warn(`Lenco webhook: no payment found for reference ${reference}`);
            res.status(200).json({ status: true, message: 'Processed (no matching sale)' });
            return;
        }
        const row = found.rows[0];
        if (row.webhook_processed_at) {
            res.status(200).json({ status: true, message: 'Already processed' });
            return;
        }

        // ─── 3. Ask Lenco. The body is a claim; this is the fact. ───────────
        let collected: number;
        let currency: string | undefined;
        try {
            const storeKey = await requireLencoKey(row.store_id);
            const verified = await LencoService.verifyTransaction(reference, storeKey);
            const lencoStatus = verified?.data?.status;

            if (!verified?.status || lencoStatus !== 'successful') {
                // 'failed' is final, so stop the retries. Anything else
                // (pending, sent, otp-required) may yet settle: ask to be
                // called again rather than dropping a real payment.
                const settledFailed = lencoStatus === 'failed';
                console.warn(
                    `Lenco webhook: ${reference} claimed successful but Lenco says "${lencoStatus || 'unknown'}"`,
                );
                res.status(settledFailed ? 200 : 503).json({
                    status: false,
                    message: `Not credited — Lenco reports "${lencoStatus || 'unknown'}"`,
                });
                return;
            }

            collected = Number(verified.data?.amount);
            currency = verified.data?.currency;
        } catch (verifyErr: any) {
            // Unreachable, unauthenticated, or unknown reference at Lenco. We
            // do not know that this was paid, so we do not say that it was.
            console.error(
                `Lenco webhook: could not verify ${reference} —`,
                verifyErr?.message || verifyErr,
            );
            res.status(503).json({ status: false, message: 'Could not verify with Lenco' });
            return;
        }

        if (!Number.isFinite(collected) || collected <= 0) {
            console.warn(`Lenco webhook: ${reference} verified but amount was ${collected}`);
            res.status(200).json({ status: true, message: 'Processed (no amount to credit)' });
            return;
        }
        if (Number(row.amount) && Math.abs(Number(row.amount) - collected) > 0.009) {
            // Not a reason to refuse — the customer paid what they paid — but
            // the till expected something else and someone should see that.
            console.warn(
                `Lenco webhook: ${reference} expected ${row.amount} but Lenco collected ${collected}`,
            );
        }

        // ─── 4. Claim the payment, then credit the sale. Once. ──────────────
        const client = await db._pool.connect();
        try {
            await client.query('BEGIN');

            // The claim IS the idempotency guard: whichever concurrent webhook
            // updates this row first owns the credit, and the loser sees 0 rows.
            const claim = await client.query(
                `UPDATE payments
                    SET webhook_processed_at = NOW()
                  WHERE reference = $1 AND webhook_processed_at IS NULL
                  RETURNING sale_id`,
                [reference],
            );
            if (claim.rowCount === 0) {
                await client.query('ROLLBACK');
                res.status(200).json({ status: true, message: 'Already processed' });
                return;
            }

            // Credited, and POSTED, under a lock on the sale: the customer's
            // balance and the ledger move with it, and never past what is owed.
            const credit = await creditVerifiedCollection(client, {
                storeId: row.store_id,
                saleId: row.sale_id,
                amount: collected,
                reference,
            });
            const credited = { rows: [{ amount_paid: credit.amountPaid, total: credit.total, payment_status: credit.paymentStatus }] };

            await client.query('COMMIT');

            const after = credited.rows[0] || {};
            // Nothing credited is the usual repeat of a payment the till already
            // recorded. Part credited is money taken that nobody owed.
            const extra = credit.credited > 0 ? round2(collected - credit.credited) : 0;
            if (extra > 0) console.warn(`Lenco webhook: ${reference} collected ${extra} more than sale ${row.sale_id} owed; it is not on the sale`);
            console.log(
                `Lenco webhook: credited ${credit.credited} of ${collected} ${currency || 'ZMW'} to sale ${row.sale_id} `
                + `(${after.amount_paid}/${after.total}, ${after.payment_status})`,
            );

            // ─── Tell the shop, best effort ───
            try {
                const { pushService } = await import('../services/push.service');
                if (row.store_id) {
                    await pushService.sendToStore(row.store_id, {
                        title: 'Payment Received! 💰',
                        body: `Success! Received ${collected} ${currency || 'ZMW'} for Sale ID ${row.sale_id}.${extra > 0 ? ` That is ${extra.toFixed(2)} more than was owed; give it back to the customer.` : ''}`,
                        url: `/sales/history`,
                    });
                }
            } catch (pushErr) {
                console.error('Push failed for successful webhook payment:', pushErr);
            }

            res.status(200).json({ status: true });
        } catch (txErr) {
            await client.query('ROLLBACK').catch(() => {});
            throw txErr;
        } finally {
            client.release();
        }
    } catch (error: any) {
        console.error('Webhook Error:', error?.message || error);
        res.status(500).json({ status: false, message: 'Webhook processing failed' });
    }
};

/**
 * Initiate a Lenco payment (Generate reference)
 * POST /api/payments/lenco/initiate
 */
export const initiatePayment = async (req: Request, res: Response) => {
    try {
        // Our prefix, always: plan payments use their own, and a till must not
        // be able to make a reference that looks like one.
        const reference = LencoService.generateReference('SP');

        res.status(200).json({
            status: true,
            data: { reference }
        });
    } catch (error: any) {
        res.status(500).json({
            status: false,
            message: error.message || 'Failed to initiate payment reference'
        });
    }
};

/**
 * Charge Mobile Money directly
 * POST /api/payments/lenco/charge-mobile-money
 * Body: { amount: number, reference: string, phone: string, operator: string }
 */
export const chargeMobileMoney = async (req: Request, res: Response) => {
    try {
        const { amount, reference, phone, operator } = req.body;
        const storeId = (req as any).tenant?.storeId || (req as any).user?.currentStoreId;

        if (!storeId) {
            res.status(400).json({ status: false, message: 'Store context is required' });
            return;
        }

        if (!amount || !reference || !phone || !operator) {
            res.status(400).json({
                status: false,
                message: 'amount, reference, phone, and operator are required'
            });
            return;
        }

        const asked = round2(Number(amount));
        if (!(asked > 0)) {
            res.status(400).json({ status: false, message: 'The amount must be above zero.' });
            return;
        }

        const lencoSecretKey = await requireLencoKey(storeId);
        // Written down first, so whatever happens next there is a record that
        // this customer was asked for this money.
        if (!(await recordGatewayRequest({ storeId, reference: String(reference), amount: asked, phone, userId: req.user?.id }))) {
            res.status(200).json({ status: false, message: 'That payment request was already sent. Start a new one.' });
            return;
        }
        const result = await LencoService.chargeMobileMoney(asked, reference, phone, operator, 'zm', lencoSecretKey);

        res.status(200).json(result);
    } catch (error: any) {
        console.error('Charge Mobile Money Error:', error);
        res.status(200).json({
            status: false,
            message: error.message || 'Failed to initiate mobile money collection',
            data: error
        });
    }
};

/**
 * Cancel a Lenco payment
 * POST /api/payments/lenco/cancel
 * Body: { reference: string }
 */
export const cancelPayment = async (req: Request, res: Response) => {
    try {
        const { reference } = req.body;
        const storeId = (req as any).tenant?.storeId || (req as any).user?.currentStoreId;

        if (!storeId) {
            return res.status(400).json({ status: false, message: 'Store context is required' });
        }

        if (!reference) {
            return res.status(400).json({
                status: false,
                message: 'Reference is required'
            });
        }

        console.log(`Lenco payment reference cancelled by user: ${reference}`);

        // Best effort to notify Lenco. Without a key there was never a request.
        const lencoSecretKey = await storeLencoKey(storeId);
        if (lencoSecretKey) await LencoService.cancelTransaction(reference, lencoSecretKey);

        res.status(200).json({
            status: true,
            message: 'Transaction cancelled successfully'
        });
    } catch (error: any) {
        res.status(500).json({
            status: false,
            message: error.message || 'Failed to cancel payment'
        });
    }
};

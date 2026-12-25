import db from '../db_client';
import LencoService from './lenco.service';
import { collectedProblem } from './collected';

type Q = { query: (text: string, params?: any[]) => Promise<any> };

/**
 * Money a customer paid to a shop through its own Lenco account.
 *
 * A till saying "Lenco confirmed it" is a claim. Before a sale is recorded as
 * paid that way the server asks Lenco itself, with the SHOP's key: did this
 * reference collect, was it enough, and has it already paid for something? One
 * payment used to be able to settle any number of sales, and the check only
 * ran when the payment method happened to be named "lenco".
 *
 * There is no fallback to SalePilot's own Lenco account. A shop without a key
 * would have had its customers' money land with us.
 */
export class GatewayPaymentError extends Error {
    constructor(message: string, public code: string, public status = 400) { super(message); }
}

/** References our own tills make for automatic payments. Typed ones never look like this. */
const MADE_BY_US = /^(ref-|SP-\d{13}$|SP_\d{13}_)/;

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export const storeLencoKey = async (storeId: string): Promise<string | undefined> => {
    const { rows } = await db.query('SELECT lenco_secret_key FROM store_settings WHERE store_id = $1', [storeId]);
    return String(rows[0]?.lenco_secret_key || '').trim() || undefined;
};

/** The shop's key, or a refusal that says what to do instead. */
export const requireLencoKey = async (storeId: string): Promise<string> => {
    const key = await storeLencoKey(storeId);
    if (!key) {
        throw new GatewayPaymentError(
            'This shop has no Lenco secret key, so automatic payments cannot be checked. Add it in Settings, or record this as mobile money with the transaction ID from the SMS.',
            'GATEWAY_NOT_SET_UP',
        );
    }
    return key;
};

/** Write a request down before the customer is asked for money. False if the reference was used before. */
export const recordGatewayRequest = async (r: {
    storeId: string; reference: string; amount: number; phone?: string; userId?: string;
}): Promise<boolean> => {
    const done = await db.query(
        `INSERT INTO gateway_payments (store_id, reference, amount, phone, requested_by_id)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (store_id, reference) DO NOTHING`,
        [r.storeId, r.reference, r.amount, r.phone ?? null, r.userId ?? null],
    );
    return (done.rowCount ?? 0) > 0;
};

export interface GatewayUse { reference: string; amount: number; collected: number }

/**
 * Check every automatic payment among these with Lenco. Call BEFORE opening a
 * transaction: it goes over the internet. Returns the ones to claim inside it.
 */
export const verifyGatewayPayments = async (
    storeId: string,
    payments: { reference?: string | null; amount: number }[],
    saleId?: string,
): Promise<GatewayUse[]> => {
    const wanted = new Map<string, number>();
    for (const p of payments) {
        const ref = typeof p.reference === 'string' ? p.reference.trim() : '';
        if (ref) wanted.set(ref, round2((wanted.get(ref) || 0) + p.amount));
    }
    if (!wanted.size) return [];
    const { rows } = await db.query(
        'SELECT reference, sale_id FROM gateway_payments WHERE store_id = $1 AND reference = ANY($2::text[])',
        [storeId, [...wanted.keys()]],
    );
    const known = new Map<string, any>(rows.map((r: any) => [r.reference, r]));
    const uses: GatewayUse[] = [];
    for (const [reference, amount] of wanted) {
        if (!known.has(reference) && !MADE_BY_US.test(reference)) continue;
        const usedBy = known.get(reference)?.sale_id
            ?? (await db.query('SELECT sale_id FROM payments WHERE store_id = $1 AND reference = $2 LIMIT 1', [storeId, reference])).rows[0]?.sale_id;
        if (usedBy) {
            // The same sale sent again: let the sale itself say it is a repeat.
            if (usedBy === saleId) continue;
            throw new GatewayPaymentError('That payment has already been used for another sale.', 'PAYMENT_ALREADY_USED');
        }
        const key = await requireLencoKey(storeId);
        let answer: any;
        try {
            answer = await LencoService.verifyTransaction(reference, key);
        } catch (e: any) {
            if (e?.status === false) throw new GatewayPaymentError('Lenco has no record of that payment.', 'PAYMENT_NOT_CONFIRMED');
            throw new GatewayPaymentError(
                'Lenco could not be reached to check this payment. Try again, or record it as mobile money with the transaction ID from the SMS.',
                'GATEWAY_UNREACHABLE', 503,
            );
        }
        if (!answer?.status || answer?.data?.status !== 'successful') {
            throw new GatewayPaymentError(`Lenco has not confirmed that payment (${answer?.data?.status || 'unknown'}).`, 'PAYMENT_NOT_CONFIRMED');
        }
        const problem = collectedProblem(answer.data, { amount });
        if (problem) throw new GatewayPaymentError(problem, 'PAYMENT_TOO_SMALL');
        uses.push({ reference, amount, collected: Number(answer.data.amount) });
    }
    return uses;
};

/** Spend checked payments on this sale, inside its transaction. The row is the lock: one winner. */
export const claimGatewayPayments = async (client: Q, storeId: string, saleId: string, uses: GatewayUse[]): Promise<void> => {
    for (const u of uses) {
        const got = await client.query(
            `INSERT INTO gateway_payments (store_id, reference, amount, collected, status, sale_id, used_at)
             VALUES ($1, $2, $3, $4, 'successful', $5, NOW())
             ON CONFLICT (store_id, reference) DO UPDATE
                SET sale_id = EXCLUDED.sale_id, collected = EXCLUDED.collected, status = 'successful', used_at = NOW()
              WHERE gateway_payments.sale_id IS NULL
             RETURNING reference`,
            [storeId, u.reference, u.amount, u.collected, saleId],
        );
        if (!got.rowCount) throw new GatewayPaymentError('That payment has already been used for another sale.', 'PAYMENT_ALREADY_USED');
    }
};

/** Answer a refused payment. False when the error is something else. */
export const sendGatewayError = (res: any, e: unknown): boolean => {
    if (!(e instanceof GatewayPaymentError)) return false;
    res.status(e.status).json({ message: e.message, code: e.code });
    return true;
};

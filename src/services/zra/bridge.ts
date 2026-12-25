/**
 * The bridge: how a cloud POS reaches a VSDC that only exists on a shop counter.
 *
 * THE PROBLEM, stated plainly, because every other design decision follows
 * from it:
 *
 *   The ZRA VSDC is a Java application the taxpayer installs on their OWN
 *   machine, reachable at something like `http://localhost:8080/zravsdc`.
 *   SalePilot's server is in a datacentre. **It cannot reach that address.**
 *   `localhost` on our server is our server.
 *
 * There are three ways out, and only one of them a shopkeeper can do alone:
 *
 *  1. The shop exposes the VSDC to the internet — port forwarding, a static
 *     address, a firewall rule. This is precisely the "get an IT guy" that
 *     this work exists to remove, and it puts a tax device on the open
 *     internet. Rejected.
 *  2. We ship a separate agent for them to install. Another installer,
 *     another thing to update, another thing to go wrong. Rejected.
 *  3. **The till posts it.** SalePilot already runs ON that counter — the
 *     Windows build, on the same machine as the VSDC, reaching `localhost`
 *     the way the VSDC expects. The server never talks to the VSDC at all.
 *
 * So this module is a WORK QUEUE, not an HTTP client. The server:
 *
 *   - records every sale that owes ZRA a filing (`enqueue`),
 *   - hands the till the next ones to post (`claim`),
 *   - stores what the VSDC answered (`settle`),
 *   - and keeps the ones that failed, with the reason, so nothing is lost
 *     quietly.
 *
 * The till does the HTTP. It is the only part of the system in the right
 * building.
 *
 * This also makes the shop's compliance survive our outage AND ours survive
 * theirs: a sale rings up, goes in the queue, and is filed when the counter
 * and the VSDC are both awake. Neither has to be awake at the same moment as
 * the customer.
 */

import db from '../../db_client';
import type { ZraSaleResult } from './codes';
import type { FollowUp } from './stock';

/** Where a filing has got to. */
export type FilingStatus =
    /** Owed to ZRA, not yet handed to a till. */
    | 'pending'
    /** A till is holding it right now. Times out back to `pending`. */
    | 'claimed'
    /** The VSDC accepted it. `rcpt_no` is set and the receipt is compliant. */
    | 'filed'
    /** ZRA refused it. Needs a human: usually an unclassified product. */
    | 'rejected';

/**
 * How long a till may hold a filing before another till may take it.
 *
 * Short enough that a laptop closed mid-shift does not strand a sale for the
 * evening; long enough that a slow VSDC on a tired counter PC is not raced.
 */
const CLAIM_MINUTES = 5;

/**
 * How long to wait after a connection failure before handing a filing out again.
 *
 * Doubling from a minute, capped at an hour. Without it a wrong VSDC address
 * means a till hammering localhost every thirty seconds until someone notices,
 * and `attempts` climbing with nothing to show for it. With it, a counter PC
 * switched off over lunch is retried promptly and a genuinely misconfigured
 * one settles into a quiet hourly knock while the number of attempts tells the
 * owner's screen that something is wrong.
 */
export const BACKOFF_MINUTES = (attempts: number): number =>
    Math.min(60, Math.max(1, 2 ** Math.max(0, attempts - 1)));

/** What produced a filing, which is also how to rebuild it. */
/** `cancel` is ours: to ZRA, and so to the till that files it, it is a credit note like any refund. */
export type FilingKind = 'sale' | 'refund' | 'cancel';

/** A filing as the till receives it. */
export interface Filing {
    id: string;
    saleId: string;
    kind: FilingKind;
    /** The whole `/trnsSales/saveSales` body, built server-side. */
    payload: Record<string, unknown>;
    /**
     * Posted straight after the invoice goes through, in this order.
     *
     * The stock movement and the resulting stock levels. A failure here does
     * NOT un-file the invoice — the receipt has been printed and the customer
     * has gone — it is reported against the filing so somebody can see it.
     */
    followUps: FollowUp[];
    /**
     * How many times this has been handed to a till.
     *
     * The till must treat `attempts > 1` as "this may already be at ZRA" and
     * check `/trnsSales/selectInvoice` before posting. A sale filed twice
     * overstates the shop's turnover to the revenue authority, which is worse
     * than a sale filed late.
     */
    attempts: number;
}

/**
 * Record that a sale owes ZRA a filing.
 *
 * Idempotent on `sale_id`: a retried checkout, an offline replay or a second
 * call for the same sale must never put the same sale in the queue twice.
 * Filing one sale as two invoices would overstate the shop's turnover to the
 * revenue authority, which is a worse failure than not filing at all.
 *
 * A filing can be queued already `rejected`, with the reason, when the caller
 * can see that ZRA will refuse it — an unclassified product, or a total that
 * does not reconcile. Sending it anyway would spend a round trip to be told
 * something we already knew, in worse words.
 */
export const enqueue = async (
    storeId: string,
    saleId: string,
    payload: Record<string, unknown>,
    opts: {
        kind?: FilingKind; status?: FilingStatus; error?: string;
        followUps?: FollowUp[]; sarNo?: number;
    } = {},
): Promise<void> => {
    await db.query(
        `INSERT INTO zra_filings
             (store_id, sale_id, kind, payload, status, last_error, follow_ups, sar_no)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (sale_id) DO NOTHING`,
        [
            storeId, saleId, opts.kind ?? 'sale', JSON.stringify(payload),
            opts.status ?? 'pending', opts.error ?? null,
            JSON.stringify(opts.followUps ?? []), opts.sarNo ?? null,
        ],
    );
};

/**
 * Hand a till the next filings to post.
 *
 * Oldest first, because the queue is a tax record and ZRA's receipt numbers
 * should follow the order the shop actually traded in. `FOR UPDATE SKIP
 * LOCKED` so two tills on the same counter never take the same sale.
 */
export const claim = async (storeId: string, limit = 10): Promise<Filing[]> => {
    const { rows } = await db.query(
        `UPDATE zra_filings SET status = 'claimed', claimed_at = NOW(), attempts = attempts + 1
          WHERE id IN (
              SELECT id FROM zra_filings
               WHERE store_id = $1
                 AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())
                 AND (status = 'pending'
                      OR (status = 'claimed' AND claimed_at < NOW() - INTERVAL '${CLAIM_MINUTES} minutes'))
               ORDER BY created_at ASC
               LIMIT $2
                 FOR UPDATE SKIP LOCKED
          )
      RETURNING id, sale_id, kind, payload, follow_ups, attempts`,
        [storeId, limit],
    );
    return rows.map((r: any) => ({
        id: r.id,
        saleId: r.sale_id,
        kind: (r.kind === 'cancel' ? 'refund' : r.kind as FilingKind) ?? 'sale',
        payload: typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload,
        followUps: asFollowUps(r.follow_ups),
        attempts: Number(r.attempts) || 0,
    }));
};

const asFollowUps = (value: unknown): FollowUp[] => {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? (parsed as FollowUp[]) : [];
};

/** The till reported a receipt number the shop has already used. */
export class ReceiptNumberUsedError extends Error {
    constructor(public rcptNo: number, public saleId: string) {
        super(`Receipt number ${rcptNo} already belongs to sale ${saleId}. Check both with ZRA.`);
    }
}

/** Leave a note on a filing without un-filing it. */
const noteOnFiled = (storeId: string, filingId: string, note: string) => db.query(
    `UPDATE zra_filings SET last_error = $3 WHERE id = $2 AND store_id = $1 AND status = 'filed'`,
    [storeId, filingId, note],
);

/**
 * The VSDC accepted it. This is the moment the sale becomes compliant.
 *
 * Refuses a result with no `rcptNo`. The spec is explicit that every sales
 * receipt must be PRINTED with the rcptNo, so a filing marked done without one
 * leaves the shop holding a receipt that is not compliant while our screen
 * says it is — the one failure mode nobody would go looking for.
 */
export const settle = async (
    storeId: string,
    filingId: string,
    result: ZraSaleResult,
): Promise<boolean> => {
    const rcptNo = Number(result?.rcptNo);
    if (!Number.isFinite(rcptNo) || rcptNo <= 0) return false;

    // The number comes from the till, which is a machine a cashier controls, so
    // it is checked against the shop's other receipts. ZRA never gives one
    // number to two invoices: sales and credit notes each count on their own.
    const { rows: seen } = await db.query(
        `SELECT id, sale_id, rcpt_no FROM zra_filings
          WHERE store_id = $1 AND id <> $2 AND status = 'filed' AND rcpt_no IS NOT NULL
            AND (kind = 'sale') = (SELECT kind = 'sale' FROM zra_filings WHERE id = $2 AND store_id = $1)
            AND (sdc_id = $3 OR sdc_id IS NULL OR $3::text IS NULL)
            AND rcpt_no >= $4
          ORDER BY rcpt_no DESC`,
        [storeId, filingId, result.sdcId ?? null, rcptNo],
    );
    const twin = seen.find((r: any) => Number(r.rcpt_no) === rcptNo);
    if (twin) {
        // Either could be the false one, so both are put in front of a person.
        await noteOnFiled(storeId, twin.id, `Check this receipt with ZRA: its number, ${rcptNo}, was also returned for another sale.`);
        throw new ReceiptNumberUsedError(rcptNo, twin.sale_id);
    }

    await db.query(
        `UPDATE zra_filings
            SET status = 'filed', filed_at = NOW(), last_error = NULL,
                claimed_at = NULL, next_attempt_at = NULL,
                rcpt_no = $3, intrl_data = $4, rcpt_sign = $5,
                sdc_id = $6, mrc_no = $7, qr_code_url = $8, vsdc_date = $9
          WHERE id = $2 AND store_id = $1 AND status <> 'filed'`,
        [
            storeId, filingId,
            rcptNo, result.intrlData ?? null, result.rcptSign ?? null,
            result.sdcId ?? null, result.mrcNo ?? null, result.qrCodeUrl ?? null,
            result.vsdcRcptPbctDate ?? null,
        ],
    );
    if (seen.length) {
        await noteOnFiled(storeId, filingId, `Check this receipt with ZRA: its number, ${rcptNo}, is lower than one already used.`);
    }
    return true;
};

/**
 * It did not go through.
 *
 * `retryable` is the difference between "the VSDC was closed" and "ZRA says
 * this product has no classification code". The first fixes itself when the
 * counter PC wakes up; the second will fail identically forever and belongs
 * in front of a person. Burying the second in a retry loop is how a shop
 * discovers at the end of a quarter that nothing was filed.
 *
 * A retryable failure comes back with a wait on it, so a VSDC that is not
 * where we were told it is does not get knocked on every thirty seconds for
 * the rest of the week.
 */
export const fail = async (
    storeId: string,
    filingId: string,
    reason: string,
    retryable: boolean,
): Promise<void> => {
    const wait = retryable ? BACKOFF_MINUTES(await attemptsOf(storeId, filingId)) : 0;
    await db.query(
        `UPDATE zra_filings
            SET status = $4, last_error = $3, claimed_at = NULL,
                next_attempt_at = CASE WHEN $4 = 'pending'
                    THEN NOW() + (INTERVAL '1 minute' * $5::int) ELSE NULL END
          WHERE id = $2 AND store_id = $1`,
        [storeId, filingId, reason.slice(0, 2000), retryable ? 'pending' : 'rejected', wait],
    );
};

const attemptsOf = async (storeId: string, filingId: string): Promise<number> => {
    const { rows } = await db.query(
        `SELECT attempts FROM zra_filings WHERE id = $2 AND store_id = $1`,
        [storeId, filingId],
    );
    return Number(rows[0]?.attempts) || 0;
};

/** The filings a human has to deal with, and why. */
export const rejectedFilings = async (storeId: string, limit = 50) => {
    const { rows } = await db.query(
        `SELECT f.id, f.sale_id, f.kind, f.attempts, f.last_error, f.created_at
           FROM zra_filings f
          WHERE f.store_id = $1 AND f.status = 'rejected'
          ORDER BY f.created_at DESC
          LIMIT $2`,
        [storeId, limit],
    );
    return rows.map((r: any) => ({
        id: r.id,
        saleId: r.sale_id,
        kind: r.kind,
        attempts: Number(r.attempts) || 0,
        reason: r.last_error,
        at: r.created_at,
    }));
};

/** Every rejected filing (or only those for `sources`), so a caller can rebuild each one. */
export const listRejected = async (storeId: string, sources?: string[]) => {
    const { rows } = await db.query(
        `SELECT id, sale_id, kind, sar_no FROM zra_filings
          WHERE store_id = $1 AND status = 'rejected' AND ($2::text[] IS NULL OR sale_id = ANY($2::text[]))`,
        [storeId, sources ?? null],
    );
    return rows.map((r: any) => ({
        id: r.id,
        saleId: r.sale_id,
        kind: (r.kind as FilingKind) ?? 'sale',
        // Reused on rebuild rather than reallocated, so the shop's stock
        // record number series has no holes in it.
        sarNo: r.sar_no === null ? null : Number(r.sar_no),
    }));
};

/**
 * Put a filing back in the queue with a freshly built body.
 *
 * The rebuild is the point. A rejected filing is almost always a product with
 * no ZRA classification code; the shopkeeper adds the code and presses Retry.
 * Re-sending the body we stored would re-send the missing code with it, so the
 * retry could never succeed and the only honest thing the screen could say is
 * "try again" forever.
 */
export const requeue = async (
    storeId: string,
    filingId: string,
    payload: Record<string, unknown>,
    followUps: FollowUp[] = [],
    sarNo: number | null = null,
): Promise<void> => {
    await db.query(
        `UPDATE zra_filings
            SET payload = $3, follow_ups = $4, sar_no = COALESCE($5, sar_no),
                status = 'pending', claimed_at = NULL,
                next_attempt_at = NULL, attempts = 0, last_error = NULL
          WHERE id = $2 AND store_id = $1`,
        [storeId, filingId, JSON.stringify(payload), JSON.stringify(followUps), sarNo],
    );
};

/**
 * The invoice went through but a stock call did not.
 *
 * Recorded against a filing that stays `filed`, because it IS filed: the
 * receipt is printed and compliant. Losing that status over a stock movement
 * would make the screen say the sale never reached ZRA, which is false and is
 * the more dangerous of the two wrong answers.
 */
export const noteFollowUpProblem = async (
    storeId: string,
    filingId: string,
    reason: string,
): Promise<void> => {
    await db.query(
        `UPDATE zra_filings SET last_error = $3
          WHERE id = $2 AND store_id = $1 AND status = 'filed'`,
        [storeId, filingId, `Invoice filed. Stock update did not go through: ${reason}`.slice(0, 2000)],
    );
};

/** Give up on a filing we cannot even rebuild, keeping the reason visible. */
export const holdRejected = async (
    storeId: string,
    filingId: string,
    reason: string,
): Promise<void> => {
    await db.query(
        `UPDATE zra_filings SET last_error = $3 WHERE id = $2 AND store_id = $1`,
        [storeId, filingId, reason.slice(0, 2000)],
    );
};

/** What a sale's receipt needs in order to be printable and compliant. */
export const receiptFor = async (storeId: string, saleId: string) => {
    const { rows } = await db.query(
        `SELECT status, rcpt_no, intrl_data, rcpt_sign, sdc_id, mrc_no, qr_code_url, vsdc_date, last_error
           FROM zra_filings WHERE store_id = $1 AND sale_id = $2`,
        [storeId, saleId],
    );
    const r = rows[0];
    if (!r) return null;
    return {
        status: r.status as FilingStatus,
        rcptNo: r.rcpt_no,
        intrlData: r.intrl_data,
        rcptSign: r.rcpt_sign,
        sdcId: r.sdc_id,
        mrcNo: r.mrc_no,
        qrCodeUrl: r.qr_code_url,
        vsdcDate: r.vsdc_date,
        lastError: r.last_error,
    };
};

/**
 * What a credit note needs to quote about the sale it reverses.
 *
 * A refund can only be filed once the original sale HAS been filed: ZRA's
 * credit note is identified by the original `rcptNo` and the `sdcId` that
 * issued it, and neither exists until the VSDC has answered. A refund of a
 * sale still sitting in the queue therefore has to wait for it.
 */
export const originalOf = async (storeId: string, saleId: string) => {
    const { rows } = await db.query(
        `SELECT status, rcpt_no, sdc_id FROM zra_filings
          WHERE store_id = $1 AND sale_id = $2`,
        [storeId, saleId],
    );
    const r = rows[0];
    if (!r || r.status !== 'filed' || !r.rcpt_no) return null;
    return { rcptNo: Number(r.rcpt_no), sdcId: String(r.sdc_id ?? '') };
};

/**
 * The SDC id this shop's device signs with, from whatever it last filed.
 *
 * A fallback for `zra_config.sdc_id`: a shop initialised before that column
 * existed has no stored id, but every filing ZRA accepts comes back carrying
 * one, and it is the same device every time.
 */
export const deviceSdcId = async (storeId: string): Promise<string | null> => {
    const { rows } = await db.query(
        `SELECT sdc_id FROM zra_filings
          WHERE store_id = $1 AND status = 'filed' AND sdc_id IS NOT NULL
          ORDER BY filed_at DESC LIMIT 1`,
        [storeId],
    );
    return rows[0]?.sdc_id ?? null;
};

/** The counts behind the status light a shopkeeper actually looks at. */
export const queueHealth = async (storeId: string) => {
    const { rows } = await db.query(
        `SELECT
             COUNT(*) FILTER (WHERE status = 'pending')::int  AS pending,
             COUNT(*) FILTER (WHERE status = 'claimed')::int  AS claimed,
             COUNT(*) FILTER (WHERE status = 'filed')::int    AS filed,
             COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected,
             MIN(created_at) FILTER (WHERE status IN ('pending', 'claimed')) AS oldest_waiting,
             MAX(attempts)   FILTER (WHERE status IN ('pending', 'claimed'))::int AS worst_attempts
           FROM zra_filings WHERE store_id = $1`,
        [storeId],
    );
    const r = rows[0] ?? {};
    return {
        pending: r.pending ?? 0,
        claimed: r.claimed ?? 0,
        filed: r.filed ?? 0,
        rejected: r.rejected ?? 0,
        // One aggregate, one row: grouping by status and then taking the first
        // non-null gave whichever status the planner happened to return first.
        oldestWaiting: r.oldest_waiting ?? null,
        /** A filing tried many times over is a VSDC that is not answering. */
        worstAttempts: r.worst_attempts ?? 0,
    };
};

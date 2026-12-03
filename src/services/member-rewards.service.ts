/**
 * The reward a customer carries away from a scan, and brings back to the till.
 *
 * The promise and the thing
 * -------------------------
 * "10% off your next visit" on a phone screen is a promise. By Friday it is
 * forgotten, and a cashier has no way to tell a real one from a chancer. So
 * joining issues a ROW: a short code the customer keeps, worth a stated
 * percentage, dead after a stated number of days, and — once spent — carrying
 * the id of the sale that spent it.
 *
 * Three properties this module exists to hold:
 *
 *   - SINGLE USE. Redemption locks the row (`FOR UPDATE`) and re-checks the
 *     status inside the transaction, so two tills ringing up the same code at
 *     the same moment cannot both apply it.
 *   - READ ALOUD. The code is what a customer says across a counter, so the
 *     alphabet has no O/0 and no I/1, and matching ignores case, spaces and
 *     the dash. "welcome 7kq2" finds WELCOME-7KQ2.
 *   - ONE WELCOME EACH. A member who scans a second table the same evening is
 *     still the same member. The unique index in `init_qr_ordering.ts` is the
 *     net; `issueJoinReward` checks first so the common path is not an error.
 *
 * Nothing here moves money. A reward is a discount the till applies when it
 * rings the sale up, exactly as if the cashier had keyed it — see
 * `redeemReward`, which records WHICH sale and leaves the arithmetic to
 * POST /sales, the one authority on what a customer pays.
 */
import crypto from 'crypto';
import db from '../db_client';
import { generateId } from '../utils/helpers';

export interface Queryable {
    query: (text: string, params?: any[]) => Promise<any>;
}

const num = (v: unknown, fallback = 0): number => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
};

/**
 * No O, no 0, no I, no 1. A code is read off a phone and typed at a till by
 * two people who have never met, and those four characters are where that
 * goes wrong.
 */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const randomSuffix = (len = 4): string => {
    const bytes = crypto.randomBytes(len);
    let out = '';
    for (let i = 0; i < len; i += 1) out += ALPHABET[bytes[i] % ALPHABET.length];
    return out;
};

/** What a code looks like once every way of mistyping it is taken out. */
export const normalizeCode = (raw: unknown): string =>
    String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

export type RewardKind = 'join' | 'promotion' | 'birthday' | 'manual';

const PREFIX: Record<RewardKind, string> = {
    join: 'WELCOME',
    promotion: 'OFFER',
    birthday: 'BDAY',
    manual: 'GIFT',
};

export interface Reward {
    id: string;
    code: string;
    kind: RewardKind;
    label: string;
    message: string | null;
    discountPercent: number;
    status: 'issued' | 'redeemed' | 'expired' | 'void';
    issuedAt: string | null;
    expiresAt: string | null;
    redeemedAt: string | null;
    redeemedSaleId: string | null;
    customerId: string | null;
    customerName?: string | null;
    customerPhone?: string | null;
}

export const presentReward = (row: any): Reward => ({
    id: row.id,
    code: row.code,
    kind: row.kind,
    label: row.label,
    message: row.message ?? null,
    discountPercent: num(row.discount_percent, 0),
    // A reward past its date is spent as far as anyone is concerned, whatever
    // the stored status says. Expiry is a fact about the clock, so it is read
    // from the clock rather than waiting for a nightly job to write it down.
    status: row.status === 'issued' && row.expires_at && new Date(row.expires_at).getTime() < Date.now()
        ? 'expired'
        : row.status,
    issuedAt: row.issued_at ? new Date(row.issued_at).toISOString() : null,
    expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    redeemedAt: row.redeemed_at ? new Date(row.redeemed_at).toISOString() : null,
    redeemedSaleId: row.redeemed_sale_id ?? null,
    customerId: row.customer_id ?? null,
    ...(row.customer_name !== undefined ? { customerName: row.customer_name } : {}),
    ...(row.customer_phone !== undefined ? { customerPhone: row.customer_phone } : {}),
});

/**
 * Mint a code that is free in this shop.
 *
 * Collisions are vanishingly rare (32^4 per prefix) but not impossible, and a
 * unique index turns one into a 500 at the exact moment a customer is being
 * welcomed. So it retries, and after a few tries lengthens the suffix rather
 * than looping forever.
 */
const freeCode = async (client: Queryable, storeId: string, kind: RewardKind): Promise<string> => {
    for (let attempt = 0; attempt < 8; attempt += 1) {
        const code = `${PREFIX[kind]}-${randomSuffix(attempt < 5 ? 4 : 6)}`;
        const clash = await client.query(
            'SELECT 1 FROM member_rewards WHERE store_id = $1 AND UPPER(TRIM(code)) = $2 LIMIT 1',
            [storeId, code],
        );
        if (clash.rowCount === 0) return code;
    }
    // Eight collisions in a row is not chance; fall back to something that
    // cannot collide rather than refusing the customer their reward.
    return `${PREFIX[kind]}-${Date.now().toString(36).toUpperCase()}`;
};

export interface IssueInput {
    storeId: string;
    customerId: string;
    kind?: RewardKind;
    label: string;
    message?: string | null;
    discountPercent: number;
    validDays?: number | null;
    source?: string | null;
}

/** Issue a reward. Returns the row the customer's phone will show. */
export const issueReward = async (input: IssueInput, client: Queryable = db): Promise<Reward> => {
    const kind: RewardKind = input.kind ?? 'join';
    const code = await freeCode(client, input.storeId, kind);
    const days = Math.trunc(num(input.validDays, 0));
    const expires = days > 0 ? new Date(Date.now() + days * 86400000) : null;

    const res = await client.query(
        `INSERT INTO member_rewards
            (id, store_id, customer_id, code, kind, label, message, discount_percent,
             status, issued_at, expires_at, source, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'issued',NOW(),$9,$10,NOW())
         RETURNING *`,
        [
            generateId('rwd'), input.storeId, input.customerId, code, kind,
            input.label, input.message ?? null, num(input.discountPercent, 0),
            expires, input.source ?? null,
        ],
    );
    return presentReward(res.rows[0]);
};

/**
 * The welcome reward, issued once per member.
 *
 * Returns the reward they already hold rather than a second one, and null when
 * the shop has not switched the welcome offer on — so the caller can simply
 * show whatever comes back.
 */
export const issueJoinReward = async (
    storeId: string,
    customerId: string,
    settings: { joinOfferEnabled: boolean; joinOfferPercent: number; joinOfferMessage: string | null; joinOfferValidDays: number },
    client: Queryable = db,
): Promise<Reward | null> => {
    if (!settings.joinOfferEnabled || num(settings.joinOfferPercent, 0) <= 0) return null;

    const existing = await client.query(
        `SELECT * FROM member_rewards
          WHERE store_id = $1 AND customer_id = $2 AND kind = 'join'
          ORDER BY issued_at DESC LIMIT 1`,
        [storeId, customerId],
    );
    if (existing.rowCount > 0) return presentReward(existing.rows[0]);

    const percent = num(settings.joinOfferPercent, 0);
    return issueReward({
        storeId,
        customerId,
        kind: 'join',
        label: `${percent}% off your next visit`,
        message: settings.joinOfferMessage ?? null,
        discountPercent: percent,
        validDays: settings.joinOfferValidDays,
        source: 'qr_join',
    }, client);
};

/** Every reward this member holds, newest first. */
export const rewardsForMember = async (
    storeId: string,
    customerId: string,
    client: Queryable = db,
): Promise<Reward[]> => {
    const res = await client.query(
        `SELECT * FROM member_rewards
          WHERE store_id = $1 AND customer_id = $2
          ORDER BY issued_at DESC LIMIT 20`,
        [storeId, customerId],
    );
    return res.rows.map(presentReward);
};

export interface RewardLookup {
    ok: boolean;
    reason?: string;
    code?: string;
    reward?: Reward;
}

/**
 * Find a code and say whether it can be used, in the words a cashier should
 * repeat to the customer. Read-only: looking a code up never spends it.
 */
export const lookupReward = async (
    storeId: string,
    rawCode: string,
    client: Queryable = db,
): Promise<RewardLookup> => {
    const code = normalizeCode(rawCode);
    if (!code) return { ok: false, reason: "Type the code from the customer's phone.", code: 'REWARD_CODE_REQUIRED' };

    // Stored codes carry a dash; the customer's typing may not. Compare on
    // letters and digits alone, which is what `normalizeCode` leaves.
    const res = await client.query(
        `SELECT r.*, c.name AS customer_name, c.phone AS customer_phone
           FROM member_rewards r
           LEFT JOIN customers c ON c.id = r.customer_id
          WHERE r.store_id = $1
            AND REGEXP_REPLACE(UPPER(r.code), '[^A-Z0-9]', '', 'g') = $2
          LIMIT 1`,
        [storeId, code],
    );
    if (res.rowCount === 0) {
        return { ok: false, reason: 'No reward with that code. Check the spelling.', code: 'REWARD_NOT_FOUND' };
    }

    const reward = presentReward(res.rows[0]);
    if (reward.status === 'redeemed') {
        const when = reward.redeemedAt ? ` on ${reward.redeemedAt.slice(0, 10)}` : '';
        return { ok: false, reason: `That reward was already used${when}.`, code: 'REWARD_ALREADY_USED', reward };
    }
    if (reward.status === 'expired') {
        return { ok: false, reason: 'That reward has expired.', code: 'REWARD_EXPIRED', reward };
    }
    if (reward.status === 'void') {
        return { ok: false, reason: 'That reward was withdrawn.', code: 'REWARD_VOID', reward };
    }
    return { ok: true, reward };
};

/**
 * Spend a reward against a sale.
 *
 * The row is locked and re-checked inside the caller's transaction, so the
 * status that decides the outcome is the one true at the moment of writing,
 * not the one a lookup saw a few seconds earlier. Returns null when the code
 * cannot be spent, and the caller decides whether that is worth failing the
 * sale over — it never is, so every caller treats it as "no discount".
 */
export const redeemReward = async (
    client: Queryable,
    storeId: string,
    rawCode: string,
    saleId: string | null,
    userId?: string | null,
): Promise<Reward | null> => {
    const code = normalizeCode(rawCode);
    if (!code) return null;

    const locked = await client.query(
        `SELECT * FROM member_rewards
          WHERE store_id = $1
            AND REGEXP_REPLACE(UPPER(code), '[^A-Z0-9]', '', 'g') = $2
          FOR UPDATE`,
        [storeId, code],
    );
    if (locked.rowCount === 0) return null;

    const row = locked.rows[0];
    if (row.status !== 'issued') return null;
    if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) {
        // Write the expiry down while we hold the lock, so the next lookup is
        // answered from the row rather than recomputed.
        await client.query(
            `UPDATE member_rewards SET status = 'expired', updated_at = NOW() WHERE id = $1`,
            [row.id],
        );
        return null;
    }

    const used = await client.query(
        `UPDATE member_rewards
            SET status = 'redeemed', redeemed_at = NOW(), redeemed_sale_id = $2,
                redeemed_by = $3, updated_at = NOW()
          WHERE id = $1
          RETURNING *`,
        [row.id, saleId, userId ?? null],
    );
    return presentReward(used.rows[0]);
};

/** The shop's own list: who holds what, and what has been spent. */
export const listRewards = async (
    storeId: string,
    opts: { status?: string; limit?: number } = {},
    client: Queryable = db,
): Promise<Reward[]> => {
    const limit = Math.min(Math.max(Math.trunc(num(opts.limit, 100)), 1), 500);
    const params: any[] = [storeId];
    let where = 'r.store_id = $1';
    if (opts.status && ['issued', 'redeemed', 'expired', 'void'].includes(opts.status)) {
        params.push(opts.status);
        where += ` AND r.status = $${params.length}`;
    }
    params.push(limit);
    const res = await client.query(
        `SELECT r.*, c.name AS customer_name, c.phone AS customer_phone
           FROM member_rewards r
           LEFT JOIN customers c ON c.id = r.customer_id
          WHERE ${where}
          ORDER BY r.issued_at DESC
          LIMIT $${params.length}`,
        params,
    );
    return res.rows.map(presentReward);
};

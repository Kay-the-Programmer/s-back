/**
 * A shop's ZRA setup, and the checks that let them do it without help.
 *
 * What the shopkeeper actually has to do, start to finish:
 *
 *   1. Register at siportal.zra.org.zm, attach the Commitment Form, wait for
 *      the SMS saying they are approved. (ZRA's side. We cannot shorten it,
 *      but we CAN tell them exactly what to click.)
 *   2. Install the VSDC on the counter PC — the Java package ZRA gives them
 *      under Device Management.
 *   3. Copy three values from Device Management into SalePilot:
 *      **TPIN**, **Branch ID**, **Device Serial Number**.
 *   4. Press Connect.
 *
 * Step 4 is ours. Everything in this file exists so that step 4 either works
 * or says, in one sentence, which of the first three went wrong — because the
 * difference between "a shopkeeper can do this" and "they need their nephew"
 * is entirely in the quality of the error message.
 */

import db from '../../db_client';

export interface ZraConfig {
    storeId: string;
    /** Where the VSDC answers on the counter, e.g. http://localhost:8080/zravsdc */
    vsdcUrl: string;
    tpin: string;
    bhfId: string;
    dvcSrlNo: string;
    enabled: boolean;
    initializedAt: string | null;
    /** Straight from the init response — proof we are talking to the right shop. */
    taxpayerName: string | null;
    branchName: string | null;
    /**
     * The device's SDC id, as ZRA issued it (`sdicId` in the init response).
     *
     * Required by `/trnsSales/selectInvoice`, which is how a till asks whether
     * a filing it already posted reached ZRA. Nullable because a shop
     * initialised before this was stored has none until its next filing lands.
     */
    sdcId: string | null;
    /** The device's MRC number, kept alongside for the same reason. */
    mrcNo: string | null;
    /** Percentage per taxation type. Standard rated defaults below. */
    rates: Record<string, number>;
}

/**
 * The rate for every bucket, as ZRA's own sample request sends them.
 *
 * Defaults, not constants: a rate is a number parliament can change, so they
 * are stored per shop and editable rather than compiled in. The zero-rated and
 * exempt buckets are 0 by definition of what those words mean; the levies take
 * the figures from the specification's own worked example (`taxRtF` 10,
 * `taxRtIpl1` 5, `taxRtTl` 1.5, `taxRtEcm` 5, `taxRtExeeg` 3), which is the
 * best-grounded starting point available and is a shop's to correct.
 *
 * `TOT` is 0 because SalePilot does not file turnover tax — see
 * `SELECTABLE_BUCKETS` in codes.ts for why it cannot be declared truthfully
 * through this endpoint.
 */
export const DEFAULT_RATES: Record<string, number> = {
    A: 16, B: 16, C1: 0, C2: 0, C3: 0, D: 0, RVAT: 16, E: 0, F: 10,
    IPL1: 5, IPL2: 0, TL: 1.5, ECM: 5, EXEEG: 3, TOT: 0,
};

export const getConfig = async (storeId: string): Promise<ZraConfig | null> => {
    const { rows } = await db.query(
        `SELECT store_id, vsdc_url, tpin, bhf_id, dvc_srl_no, enabled,
                initialized_at, taxpayer_name, branch_name, rates, sdc_id, mrc_no
           FROM zra_config WHERE store_id = $1`,
        [storeId],
    );
    const r = rows[0];
    if (!r) return null;
    return {
        storeId: r.store_id,
        vsdcUrl: r.vsdc_url,
        tpin: r.tpin,
        bhfId: r.bhf_id,
        dvcSrlNo: r.dvc_srl_no,
        enabled: r.enabled === true,
        initializedAt: r.initialized_at,
        taxpayerName: r.taxpayer_name,
        branchName: r.branch_name,
        sdcId: r.sdc_id ?? null,
        mrcNo: r.mrc_no ?? null,
        rates: { ...DEFAULT_RATES, ...(r.rates ?? {}) },
    };
};

export const saveConfig = async (
    storeId: string,
    patch: Partial<Omit<ZraConfig, 'storeId'>>,
): Promise<void> => {
    // The INSERT side must hold a COMPLETE row even when this is really an
    // update: Postgres checks NOT NULL on the proposed row before it looks for
    // the conflict. Inserting the raw NULLs of a partial patch (only `enabled`,
    // only `rates`) failed every time — so the on/off switch and the rates
    // editor never saved. The UPDATE side reads the parameters, not EXCLUDED,
    // so those '' placeholders never overwrite a stored value.
    await db.query(
        `INSERT INTO zra_config (store_id, vsdc_url, tpin, bhf_id, dvc_srl_no, enabled, rates)
         VALUES ($1, COALESCE($2::text, ''), COALESCE($3::text, ''), COALESCE($4::text, ''),
                 COALESCE($5::text, ''), COALESCE($6::boolean, FALSE), COALESCE($7::jsonb, '{}'::jsonb))
         ON CONFLICT (store_id) DO UPDATE SET
            vsdc_url   = COALESCE($2::text, zra_config.vsdc_url),
            tpin       = COALESCE($3::text, zra_config.tpin),
            bhf_id     = COALESCE($4::text, zra_config.bhf_id),
            dvc_srl_no = COALESCE($5::text, zra_config.dvc_srl_no),
            enabled    = COALESCE($6::boolean, zra_config.enabled),
            rates      = COALESCE($7::jsonb, zra_config.rates),
            updated_at = NOW()`,
        [
            storeId, patch.vsdcUrl ?? null, patch.tpin ?? null, patch.bhfId ?? null,
            patch.dvcSrlNo ?? null,
            patch.enabled === undefined ? null : patch.enabled,
            patch.rates ? JSON.stringify(patch.rates) : null,
        ],
    );
};

/**
 * Record what ZRA told us about the shop when the device was initialised.
 *
 * The device identifiers are kept too, and `COALESCE`d rather than
 * overwritten: a re-run that answers "894 — already installed" carries no data
 * at all, and must not wipe the ids an earlier successful run gave us.
 */
export const markInitialized = async (
    storeId: string,
    taxpayerName: string | null,
    branchName: string | null,
    device: { sdcId?: string | null; mrcNo?: string | null } = {},
): Promise<void> => {
    await db.query(
        `UPDATE zra_config
            SET initialized_at = NOW(), taxpayer_name = $2, branch_name = $3,
                sdc_id = COALESCE($4, sdc_id), mrc_no = COALESCE($5, mrc_no),
                enabled = TRUE, updated_at = NOW()
          WHERE store_id = $1`,
        [storeId, taxpayerName, branchName, device.sdcId || null, device.mrcNo || null],
    );
};

/**
 * Remember the device ids a filing came back with.
 *
 * A shop that initialised before `sdc_id` was stored would otherwise never get
 * one, and so could never use the duplicate lookup. Every successful filing
 * carries the ids, so the first one after an upgrade fills them in.
 */
export const rememberDeviceIds = async (
    storeId: string,
    sdcId: string | null | undefined,
    mrcNo: string | null | undefined,
): Promise<void> => {
    if (!sdcId && !mrcNo) return;
    await db.query(
        `UPDATE zra_config
            SET sdc_id = COALESCE(sdc_id, $2), mrc_no = COALESCE(mrc_no, $3)
          WHERE store_id = $1 AND (sdc_id IS NULL OR mrc_no IS NULL)`,
        [storeId, sdcId || null, mrcNo || null],
    );
};

/**
 * Check the three values from the portal BEFORE anything is sent.
 *
 * The lengths are the spec's own (`tpin` 10, `bhfId` 3, `dvcSrlNo` up to
 * 100). Catching a mistyped TPIN here costs a sentence; catching it at ZRA
 * costs a refusal the shopkeeper cannot read, and usually a phone call.
 *
 * Branch IDs are written "000" and a spreadsheet will have eaten the zeros,
 * so a 1- or 2-digit number is padded rather than rejected: that is a
 * formatting accident, not a wrong answer.
 */
export const validateCredentials = (input: {
    tpin?: string; bhfId?: string; dvcSrlNo?: string; vsdcUrl?: string;
}): { ok: true; value: { tpin: string; bhfId: string; dvcSrlNo: string; vsdcUrl: string } }
  | { ok: false; problems: string[] } => {
    const problems: string[] = [];

    const tpin = String(input.tpin ?? '').trim();
    if (!/^\d{10}$/.test(tpin)) {
        problems.push('The TPIN must be the 10 digits on your ZRA registration — nothing else.');
    }

    let bhfId = String(input.bhfId ?? '').trim();
    if (/^\d{1,3}$/.test(bhfId)) bhfId = bhfId.padStart(3, '0');
    if (!/^\d{3}$/.test(bhfId)) {
        problems.push('The Branch ID is 3 digits, as shown under Device Management — the head office is usually 000.');
    }

    const dvcSrlNo = String(input.dvcSrlNo ?? '').trim();
    if (!dvcSrlNo) {
        problems.push('The Device Serial Number is missing. Copy it from Device Management on the Taxpayer Portal.');
    } else if (dvcSrlNo.length > 100) {
        problems.push('That Device Serial Number is too long to be right — check it against the portal.');
    }

    const vsdcUrl = String(input.vsdcUrl ?? '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\/.+/i.test(vsdcUrl)) {
        problems.push('The VSDC address should start with http:// — on the till itself it is usually http://localhost:8080/zravsdc.');
    }

    if (problems.length) return { ok: false, problems };
    return { ok: true, value: { tpin, bhfId, dvcSrlNo, vsdcUrl } };
};

/**
 * Products that will be refused, found before the shop switches ZRA on.
 *
 * ZRA requires a UNSPSC classification on every line of every invoice. A shop
 * that turns fiscalisation on with 400 unclassified products discovers this
 * one refused sale at a time, at the counter, with a customer waiting. This
 * is the same question asked once, in advance, in a quiet moment.
 */
export const unclassifiedProducts = async (storeId: string, limit = 200) => {
    const { rows } = await db.query(
        `SELECT id, name FROM products
          WHERE store_id = $1
            AND (zra_item_class_code IS NULL OR zra_item_class_code = '')
          ORDER BY name LIMIT $2`,
        [storeId, limit],
    );
    const { rows: countRows } = await db.query(
        `SELECT COUNT(*)::int AS n FROM products
          WHERE store_id = $1 AND (zra_item_class_code IS NULL OR zra_item_class_code = '')`,
        [storeId],
    );
    return { total: countRows[0]?.n ?? 0, sample: rows };
};

/* ───────────────────── product classification ───────────────────── */

/**
 * A ZRA item classification code: UNSPSC, as digits. ZRA's list is at the
 * commodity level (8 digits) and the spec allows up to 10, so 8–10 digits is
 * accepted. Anything else is refused here, in a sentence, rather than at the
 * counter as a result code.
 */
export const ITEM_CLASS_RE = /^\d{8,10}$/;

export interface ZraProductRow {
    id: string;
    name: string;
    category: string | null;
    itemClassCode: string | null;
    taxType: string | null;
}

/**
 * The shop's live products with their ZRA fields, for the wizard's classify
 * step. `missing` narrows to the ones ZRA would refuse today.
 */
export const listProductsForZra = async (
    storeId: string,
    opts: { missing?: boolean; q?: string; limit?: number } = {},
): Promise<{ total: number; missing: number; products: ZraProductRow[] }> => {
    const limit = Math.min(Math.max(Number(opts.limit) || 300, 1), 1000);
    const q = String(opts.q ?? '').trim();
    const params: unknown[] = [storeId];
    let where = `p.store_id = $1 AND p.status <> 'archived'`;
    if (opts.missing) where += ` AND (p.zra_item_class_code IS NULL OR p.zra_item_class_code = '')`;
    if (q) {
        params.push(`%${q}%`);
        where += ` AND (p.name ILIKE $${params.length} OR c.name ILIKE $${params.length})`;
    }
    params.push(limit);
    const { rows } = await db.query(
        `SELECT p.id, p.name, c.name AS category, p.zra_item_class_code, p.zra_tax_type
           FROM products p LEFT JOIN categories c ON c.id = p.category_id
          WHERE ${where}
          ORDER BY c.name NULLS LAST, p.name
          LIMIT $${params.length}`,
        params,
    );
    const { rows: counts } = await db.query(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE zra_item_class_code IS NULL OR zra_item_class_code = '')::int AS missing
           FROM products WHERE store_id = $1 AND status <> 'archived'`,
        [storeId],
    );
    return {
        total: counts[0]?.total ?? 0,
        missing: counts[0]?.missing ?? 0,
        products: rows.map((r: any) => ({
            id: r.id,
            name: r.name,
            category: r.category ?? null,
            itemClassCode: r.zra_item_class_code || null,
            taxType: r.zra_tax_type || null,
        })),
    };
};

/**
 * Give many products one classification at once. A shelf of soft drinks all
 * share a code, and making an owner type it forty times is how they give up.
 *
 * Scoped by store in the UPDATE itself, so an id from another shop is simply
 * not matched. `taxType` undefined leaves the override alone; '' clears it,
 * so the product goes back to following its own tax class.
 */
export const classifyProducts = async (
    storeId: string,
    productIds: string[],
    itemClassCode: string,
    taxType: string | undefined,
): Promise<number> => {
    if (!productIds.length) return 0;
    const { rowCount } = await db.query(
        `UPDATE products
            SET zra_item_class_code = $3,
                zra_tax_type = CASE WHEN $4::boolean THEN NULLIF($5, '') ELSE zra_tax_type END
          WHERE store_id = $1 AND id = ANY($2::text[])`,
        [storeId, productIds, itemClassCode, taxType !== undefined, taxType ?? ''],
    );
    return rowCount ?? 0;
};

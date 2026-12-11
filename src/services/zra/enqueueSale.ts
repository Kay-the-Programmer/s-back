/**
 * Putting a completed sale, or a refund, into the ZRA queue.
 *
 * Called AFTER the transaction has committed, never inside it. The sale is the
 * shop's record of trade and must not be rolled back because a tax queue
 * misbehaved — the customer has their goods and their change either way. If
 * this throws, the sale stands and the filing is simply missing, which is the
 * failure a person can see and fix.
 *
 * ── Why the rate comes from the SALE and not from the ZRA settings ──
 * The rate declared to ZRA has to be the rate the till actually charged. If
 * the shop's standard rate is 16% and the ZRA screen says 16%, nobody notices
 * the difference; the day somebody edits one of them, every invoice declares
 * tax the customer was never charged. So bucket A's rate is read from the
 * sale's own frozen `tax_breakdown`, falling back to the store's current rate,
 * and only the buckets SalePilot's pricing has no word for are taken from the
 * ZRA configuration.
 *
 * ── Why the total is checked before anything is queued ──
 * The last thing this should ever do is declare a different figure to the
 * revenue authority than the one in the drawer. Everything here is rebuilt
 * from the sale's own rows rather than copied from its stored totals, so the
 * two are compared, and a sale that does not reconcile is held back with the
 * discrepancy written out in kwacha instead of being filed.
 */

import db from '../../db_client';
import { getConfig } from './config';
import { buildSale, type SaleLine, type TaxRates } from './payload';
import { enqueue, originalOf, requeue, holdRejected, listRejected } from './bridge';
import { buildFollowUps, nextSarNo } from './stock';
import { paymentCodeFor } from './codes';

const num = (v: unknown): number => {
    const n = typeof v === 'number' ? v : parseFloat(String(v ?? 0));
    return Number.isFinite(n) ? n : 0;
};

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * How far the rebuilt total may sit from the stored one before we refuse to file.
 *
 * One ngwee per line plus one for the sale: that is the most that
 * four-decimal bucket arithmetic can legitimately differ from the two-decimal
 * figures the till rounded to. Anything beyond it is a disagreement, not
 * rounding.
 */
const tolerance = (lines: number): number => round2(0.01 * (lines + 1));

/* ───────────────────────────── a sale ───────────────────────────── */

interface Built {
    body: Record<string, unknown>;
    /** The product ids on the invoice, for the stock-level follow-up. */
    productIds: string[];
    problem: string | null;
}

/**
 * The standard rate this sale was charged at.
 *
 * `tax_breakdown` is frozen onto the sale at checkout precisely so that a
 * later rate change cannot reprice history. A sale that predates it falls back
 * to the store's current rate, which is the best available answer.
 */
const standardRateOf = (taxBreakdown: any, storeRatePct: number): number => {
    const rows = Array.isArray(taxBreakdown) ? taxBreakdown : [];
    const std = rows.find((r: any) => r?.taxClass === 'standard');
    return std ? num(std.ratePct) : num(storeRatePct);
};

/** The ZRA rates to declare: the shop's own for A, configuration for the rest. */
const ratesFor = (configured: TaxRates, standardRatePct: number): TaxRates => ({
    ...configured,
    A: standardRatePct,
    B: standardRatePct,
    RVAT: standardRatePct,
});

/**
 * Recover the discount in the terms prices were quoted in.
 *
 * SalePilot stores the discount EX-TAX (`tax.ts` defines it as
 * `subtotal − netAfterDiscount`), but the invoice arithmetic needs it as the
 * cashier entered it. Because the tax engine shares a discount out in
 * proportion to each line's gross value, every line's divisor factors out of
 * the sum, leaving `storedDiscount = subtotal × entered / grossValue` — so the
 * entered figure comes straight back out. Deriving it beats storing a second
 * copy that could disagree with the first.
 */
const enteredDiscount = (stored: number, grossValue: number, subtotal: number): number => {
    if (!(stored > 0) || !(subtotal > 0) || !(grossValue > 0)) return 0;
    return round2((stored * grossValue) / subtotal);
};

const buildForSale = async (
    storeId: string,
    saleId: string,
    cfg: { tpin: string; bhfId: string; rates: TaxRates },
): Promise<Built | null> => {
    // `sales` is keyed on transaction_id, not id.
    const { rows } = await db.query(
        `SELECT s.transaction_id, s."timestamp", s.total, s.subtotal, s.discount,
                s.payment_status, s.tax_breakdown, s.attended_by,
                c.name AS customer_name, c.zra_tpin AS customer_tpin,
                (SELECT p.method FROM payments p
                  WHERE p.sale_id = s.transaction_id AND p.store_id = s.store_id
                  ORDER BY p.date ASC LIMIT 1) AS tender
           FROM sales s
           LEFT JOIN customers c ON c.id = s.customer_id AND c.store_id = s.store_id
          WHERE s.transaction_id = $1 AND s.store_id = $2`,
        [saleId, storeId],
    );
    const sale = rows[0];
    if (!sale) return null;

    const { rows: lines } = await db.query(
        // `tax_class` on the LINE is the class the sale was priced at. The
        // product's current class may have been edited since; the line's is
        // what the customer was charged, which is what ZRA must be told.
        `SELECT si.product_id, si.quantity, si.price_at_sale, si.tax_class,
                p.name, p.zra_item_class_code, p.zra_tax_type, p.barcode,
                p.tax_class AS product_tax_class
           FROM sale_items si
           LEFT JOIN products p ON p.id = si.product_id AND p.store_id = $2
          WHERE si.sale_id = $1 AND si.store_id = $2
          ORDER BY si.id ASC`,
        [saleId, storeId],
    );
    if (!lines.length) return null;

    const { rows: settings } = await db.query(
        `SELECT tax_rate, prices_include_tax FROM store_settings WHERE store_id = $1`,
        [storeId],
    );
    const pricesIncludeTax = settings[0]?.prices_include_tax === true;
    const standardRatePct = standardRateOf(sale.tax_breakdown, settings[0]?.tax_rate);

    const mapped: SaleLine[] = lines.map((l: any) => ({
        productId: l.product_id,
        name: l.name ?? l.product_id,
        itemClassCode: l.zra_item_class_code,
        taxClass: l.tax_class ?? l.product_tax_class,
        taxType: l.zra_tax_type,
        quantity: num(l.quantity),
        unitPrice: num(l.price_at_sale),
        barcode: l.barcode,
    }));

    const grossValue = mapped.reduce((a, l) => a + round2(l.unitPrice * l.quantity), 0);

    const built = buildSale(
        {
            invoiceNo: sale.transaction_id,
            at: sale.timestamp ? new Date(sale.timestamp) : new Date(),
            lines: mapped,
            pricesIncludeTax,
            discount: enteredDiscount(num(sale.discount), grossValue, num(sale.subtotal)),
            customerTpin: sale.customer_tpin ?? null,
            customerName: sale.customer_name ?? null,
            cashierName: sale.attended_by || 'Till',
            paymentCode: paymentCodeFor(sale.tender, sale.payment_status),
            // The invoice is reconciled to what the till charged, not the
            // other way round. The till's figure is the money that changed
            // hands; ours is arithmetic about it.
            chargedTotal: num(sale.total),
        },
        { ...cfg, rates: ratesFor(cfg.rates, standardRatePct) },
    );

    return {
        body: built.body,
        productIds: mapped.map(l => l.productId),
        problem: problemWith(built, mapped.length, num(sale.total)),
    };
};

/**
 * Whatever would stop ZRA accepting this, in the shopkeeper's words.
 *
 * Said here rather than discovered at the counter. A filing we already know
 * will be refused is queued as rejected with this message against it, so the
 * owner's screen names the product instead of relaying a ZRA error code about
 * a request we knew was incomplete when we built it.
 */
const problemWith = (
    built: { unclassified: string[]; totalCharged: number },
    lineCount: number,
    storedTotal: number,
): string | null => {
    if (built.unclassified.length) {
        const names = [...new Set(built.unclassified)];
        const shown = names.slice(0, 3).join(', ');
        const rest = names.length > 3 ? ` and ${names.length - 3} more` : '';
        return `ZRA needs a classification code for ${shown}${rest}. Add it on the product, then press Retry.`;
    }
    const gap = Math.abs(round2(built.totalCharged - storedTotal));
    if (storedTotal > 0 && gap > tolerance(lineCount)) {
        return `Not filed: the ZRA total (K${built.totalCharged.toFixed(2)}) does not match this sale's total (K${storedTotal.toFixed(2)}). Nothing is sent to ZRA until the two agree.`;
    }
    return null;
};

/* ──────────────────────────── a refund ──────────────────────────── */

/**
 * A credit note for a return.
 *
 * SalePilot does not record a refund as another sale — it records a `returns`
 * row against the original — so there is no second transaction_id to file.
 * The return's own id becomes the credit note's `cisInvcNo`, and the original
 * sale's ZRA `rcptNo` and `sdcId` identify what it reverses. Which means a
 * refund can only be filed once the ORIGINAL has been filed: those two values
 * do not exist until the VSDC has answered for the sale.
 */
const buildForRefund = async (
    storeId: string,
    returnId: string,
    cfg: { tpin: string; bhfId: string; rates: TaxRates },
): Promise<Built | null> => {
    const { rows } = await db.query(
        `SELECT r.id, r.original_sale_id, r."timestamp", r.refund_amount,
                r.subtotal_amount, r.refund_method,
                u.name AS processed_by_name,
                s.tax_breakdown, s.attended_by,
                c.name AS customer_name, c.zra_tpin AS customer_tpin
           FROM returns r
           JOIN sales s ON s.transaction_id = r.original_sale_id
           -- Who processed the return, resolved from the stored user ID. The id
           -- is the identity; a name or an address is only how it is displayed.
           LEFT JOIN users u ON u.id = r.processed_by_id
           LEFT JOIN customers c ON c.id = s.customer_id AND c.store_id = r.store_id
          WHERE r.id = $1 AND r.store_id = $2`,
        [returnId, storeId],
    );
    const ret = rows[0];
    if (!ret) return null;

    const original = await originalOf(storeId, ret.original_sale_id);
    if (!original) {
        return {
            body: {},
            productIds: [],
            problem: 'Waiting for the original sale to reach ZRA. A credit note has to quote the ZRA number of the invoice it reverses.',
        };
    }

    const { rows: lines } = await db.query(
        `SELECT ri.product_id, ri.product_name, ri.quantity, ri.reason,
                si.price_at_sale, si.tax_class,
                p.zra_item_class_code, p.zra_tax_type, p.barcode,
                p.tax_class AS product_tax_class
           FROM return_items ri
           LEFT JOIN sale_items si ON si.sale_id = $3 AND si.product_id = ri.product_id
                                  AND si.store_id = $2
           LEFT JOIN products p ON p.id = ri.product_id AND p.store_id = $2
          WHERE ri.return_id = $1 AND ri.store_id = $2
          ORDER BY ri.id ASC`,
        [returnId, storeId, ret.original_sale_id],
    );
    if (!lines.length) return null;

    const { rows: settings } = await db.query(
        `SELECT tax_rate, prices_include_tax FROM store_settings WHERE store_id = $1`,
        [storeId],
    );
    const pricesIncludeTax = settings[0]?.prices_include_tax === true;
    const standardRatePct = standardRateOf(ret.tax_breakdown, settings[0]?.tax_rate);

    const mapped: SaleLine[] = lines.map((l: any) => ({
        productId: l.product_id,
        name: l.product_name ?? l.product_id,
        itemClassCode: l.zra_item_class_code,
        taxClass: l.tax_class ?? l.product_tax_class,
        taxType: l.zra_tax_type,
        quantity: num(l.quantity),
        unitPrice: num(l.price_at_sale),
        barcode: l.barcode,
    }));

    // The refund is usually less than the full shelf value of what came back,
    // because the sale it reverses was discounted. The gap IS that discount,
    // expressed in the terms prices are quoted in — which is the only figure
    // that makes the credit note add up to the money actually handed over.
    const grossValue = mapped.reduce((a, l) => a + round2(l.unitPrice * l.quantity), 0);
    const paidBack = pricesIncludeTax ? num(ret.refund_amount) : num(ret.subtotal_amount);
    const discount = Math.max(0, round2(grossValue - paidBack));

    const reason = lines.map((l: any) => l.reason).find((r: any) => r) ?? null;

    const built = buildSale(
        {
            invoiceNo: ret.id,
            at: ret.timestamp ? new Date(ret.timestamp) : new Date(),
            lines: mapped,
            pricesIncludeTax,
            discount,
            customerTpin: ret.customer_tpin ?? null,
            customerName: ret.customer_name ?? null,
            cashierName: ret.processed_by_name || ret.attended_by || 'Till',
            paymentCode: paymentCodeFor(ret.refund_method, null),
            isRefund: true,
            originalRcptNo: original.rcptNo,
            originalSdcId: original.sdcId,
            refundReason: reason,
            chargedTotal: num(ret.refund_amount),
        },
        { ...cfg, rates: ratesFor(cfg.rates, standardRatePct) },
    );

    return {
        body: built.body,
        productIds: mapped.map(l => l.productId),
        problem: problemWith(built, mapped.length, num(ret.refund_amount)),
    };
};

/* ─────────────────────────── the entry points ─────────────────────────── */

const liveConfig = async (storeId: string) => {
    const cfg = await getConfig(storeId);
    if (!cfg?.enabled || !cfg.initializedAt) return null;
    return { tpin: cfg.tpin, bhfId: cfg.bhfId, rates: cfg.rates as TaxRates };
};

/**
 * Queue a sale for filing, if this shop files at all.
 *
 * Silent and non-throwing by design: a shop with ZRA switched off should feel
 * nothing, and a shop with it on should never have a checkout fail because of
 * it. Problems surface on the ZRA screen, where somebody is looking for them.
 */
export const queueSaleForZra = async (storeId: string, saleId: string): Promise<void> => {
    try {
        const cfg = await liveConfig(storeId);
        if (!cfg) return;
        const built = await buildForSale(storeId, saleId, cfg);
        if (!built) return;
        await enqueueBuilt(storeId, saleId, built, 'sale');
    } catch (error: any) {
        // Never take a checkout down with us.
        console.warn('[zra] could not queue sale', saleId, error?.message);
    }
};

/** Queue a credit note for a return, on the same terms. */
export const queueRefundForZra = async (storeId: string, returnId: string): Promise<void> => {
    try {
        const cfg = await liveConfig(storeId);
        if (!cfg) return;
        const built = await buildForRefund(storeId, returnId, cfg);
        if (!built) return;
        await enqueueBuilt(storeId, returnId, built, 'refund');
    } catch (error: any) {
        console.warn('[zra] could not queue refund', returnId, error?.message);
    }
};

/**
 * Put a built filing in the queue, with the two stock calls that follow it.
 *
 * A filing we already know ZRA will refuse gets no follow-ups and no stock
 * record number: allotting one to a filing that is not going to be posted
 * would leave a gap in the shop's series for no reason.
 */
const enqueueBuilt = async (
    storeId: string,
    sourceId: string,
    built: Built,
    kind: 'sale' | 'refund',
): Promise<void> => {
    if (built.problem) {
        await enqueue(storeId, sourceId, built.body, {
            kind, status: 'rejected', error: built.problem,
        });
        return;
    }

    const sarNo = await nextSarNo(storeId);
    const followUps = await buildFollowUps(storeId, built.body, {
        sarNo, isRefund: kind === 'refund', productIds: built.productIds,
    });
    await enqueue(storeId, sourceId, built.body, { kind, followUps, sarNo });
};

/**
 * Rebuild every rejected filing and put it back in the queue.
 *
 * The REBUILD is the whole point of this function. A rejected filing is almost
 * always a product that had no ZRA classification code; the owner adds the
 * code and presses Retry. Re-sending the body we stored would re-send the
 * missing code along with it, so the retry could never succeed and the screen
 * could only ever say "try again".
 */
export const requeueRejected = async (storeId: string): Promise<{ requeued: number; held: number }> => {
    const cfg = await liveConfig(storeId);
    if (!cfg) return { requeued: 0, held: 0 };

    const rejected = await listRejected(storeId);
    let requeued = 0;
    let held = 0;

    for (const filing of rejected) {
        try {
            const built = filing.kind === 'refund'
                ? await buildForRefund(storeId, filing.saleId, cfg)
                : await buildForSale(storeId, filing.saleId, cfg);

            if (!built) {
                await holdRejected(storeId, filing.id, 'The sale behind this filing is no longer in the system.');
                held += 1;
            } else if (built.problem) {
                await holdRejected(storeId, filing.id, built.problem);
                held += 1;
            } else {
                // Reuse the number this filing already holds where it has one,
                // so a retry does not advance the shop's stock record series.
                const sarNo = filing.sarNo ?? await nextSarNo(storeId);
                const followUps = await buildFollowUps(storeId, built.body, {
                    sarNo, isRefund: filing.kind === 'refund', productIds: built.productIds,
                });
                await requeue(storeId, filing.id, built.body, followUps, sarNo);
                requeued += 1;
            }
        } catch (error: any) {
            await holdRejected(storeId, filing.id, `Could not rebuild this filing: ${error?.message ?? 'unknown error'}`);
            held += 1;
        }
    }

    return { requeued, held };
};

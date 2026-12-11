/**
 * Turning one SalePilot sale into one `/trnsSales/saveSales` body.
 *
 * The arithmetic is the whole job. ZRA does not want a total — it wants the
 * sale SPLIT by taxation type, tax-exclusive amount and tax amount in separate
 * fields per bucket (`taxblAmtA` / `taxAmtA` / `taxRtA`, then the same for
 * fourteen more), and then the same money again, grouped differently, on every
 * line. One invoice holding a standard-rated crate of drinks and an exempt
 * loaf of bread reports both, in their own buckets, adding up to the same
 * total the customer paid.
 *
 * Getting that wrong is not a display bug. It is a misdeclaration.
 *
 * ── Three things the spec insists on that are easy to get wrong ──
 *
 *  1. **All fifteen buckets, always.** Every `taxblAmt*`, `taxAmt*` and
 *     `taxRt*` is marked Required, with "pass 0.0 if not applicable". An
 *     invoice carrying only the buckets it uses is an incomplete request.
 *  2. **`taxblAmtTot` is NOT the total.** It is the Turnover Tax bucket. The
 *     grand totals are `totTaxblAmt` / `totTaxAmt` / `totAmt`. Putting the
 *     invoice total in `taxblAmtTot` declares the whole sale as
 *     turnover-taxable, which for a VAT-registered shop is simply false.
 *  3. **`prc` is the TAX-INCLUSIVE unit price**, and the line's `totAmt` is
 *     tax-inclusive too. ZRA's own sample divides the tax back out of them to
 *     reach `vatTaxblAmt`. A shop that quotes shelf prices ex-tax therefore
 *     declares a different `prc` from the one its cashier typed.
 *
 * ── On rounding ──
 * Money is held in integer NGWEE and every declared figure is a whole number
 * of them. The spec's money fields are NUMBER(18,4) and its own worked example
 * carries four decimals (86.2069), so four would be permitted — but the shop
 * trades, prints and banks in two, and the figure declared to the revenue
 * authority has to be the figure in the drawer. Declaring 240.0000 where the
 * receipt says 239.99 is a ngwee of turnover the shop never took.
 *
 * Because each line's tax is split in ngwee and the buckets are the sums of
 * those lines, `totTaxblAmt` equals the sum of the buckets equals the sum of
 * the lines, exactly, with no drift to be rejected over. Only `prc` keeps four
 * decimals, so that `qty × prc` still reaches `splyAmt` on a fractional
 * quantity like three-quarters of a kilo.
 *
 * One ngwee can still separate this from the till, because the till rounds per
 * TAX CLASS and an invoice rounds per LINE — on a discounted mixed basket the
 * two land a ngwee apart. The till's figure is the one the customer paid, so
 * `chargedTotal` wins and the odd ngwee is taken off the largest taxable line.
 * Somebody has to hold it, and the alternative is declaring turnover that was
 * never taken.
 *
 * ── On the discount ──
 * SalePilot holds ONE discount against a sale, not one per line, and its tax
 * engine spreads it across the lines in proportion to their value. That same
 * spreading happens here, into each line's `dcAmt`, rather than going into the
 * header's `cashDcAmt`. The reason is arithmetic: the header's `taxblAmt*`
 * buckets are per-line sums, so a discount that lives only in `cashDcAmt`
 * leaves every bucket declaring the pre-discount figure — more than the
 * customer actually paid. (ZRA's own sample does exactly that and does not
 * reconcile; we do not copy it.) The shares are allotted by largest remainder
 * so they add back to the discount to the last unit.
 *
 * ── What this does NOT support, stated plainly ──
 * A line attracts ONE bucket. ZRA's item schema can carry VAT and a levy on
 * the same line at once (`vatCatCd` alongside `tlCatCd`), which is what a
 * lodge room night genuinely does: 16% VAT and 1.5% tourism levy. SalePilot's
 * pricing engine computes one rate per line, so declaring both would mean
 * inventing a figure the till never charged. One bucket per line, truthfully,
 * until the pricing engine can charge both.
 */

import {
    BUCKET_BY_CODE, BUCKET_FOR_TAX_CLASS, CURRENCY, DEFAULT_PACKAGING,
    DEFAULT_TAX_TYPE, DEFAULT_UNIT, PAYMENT_TYPES, RECEIPT_TYPES, SALE_STATUS,
    SALE_TYPES, TAX_BUCKETS, cut, refundReasonFor, zraDateTime,
} from './codes';

/** One line of a sale, as SalePilot holds it. */
export interface SaleLine {
    productId: string;
    name: string;
    /** UNSPSC classification. Null when the shop has not set one yet. */
    itemClassCode?: string | null;
    /**
     * SalePilot's own tax class — `standard`, `zero` or `exempt` — as snapshot
     * on the sale line. This is what actually charged the customer.
     */
    taxClass?: string | null;
    /** A ZRA bucket set explicitly on the product, overriding `taxClass`. */
    taxType?: string | null;
    quantity: number;
    /** Unit price AS CHARGED, tax inclusive or not per `pricesIncludeTax`. */
    unitPrice: number;
    unitCode?: string | null;
    packagingCode?: string | null;
    barcode?: string | null;
}

export interface SaleForZra {
    /** Our own invoice number, echoed back by the VSDC as `cisInvcNo`. */
    invoiceNo: string;
    at: Date;
    lines: SaleLine[];
    /** Whether `unitPrice` already contains the tax. */
    pricesIncludeTax: boolean;
    /** The whole-sale discount, in the terms prices are quoted in. */
    discount?: number;
    /**
     * What the till actually charged for these goods.
     *
     * The invoice is reconciled to it exactly. Given, a residual ngwee of
     * rounding is absorbed; withheld, the arithmetic simply stands on its own.
     */
    chargedTotal?: number;
    customerTpin?: string | null;
    customerName?: string | null;
    /** Who rang it up — ZRA wants a name against the record. */
    cashierName: string;
    /** The shop's own tender name, mapped to a ZRA payment code by the caller. */
    paymentCode?: string;
    /** A refund reverses an earlier sale and is reported as a credit note. */
    isRefund?: boolean;
    /** ZRA's `rcptNo` from the sale being refunded. Required for a credit note. */
    originalRcptNo?: number | null;
    /** The `sdcId` the original invoice was issued from. Also required. */
    originalSdcId?: string | null;
    /** The shop's own words for why — goes in `remark`, and picks `rfdRsnCd`. */
    refundReason?: string | null;
}

/** The rate for each bucket code, as a percentage. */
export type TaxRates = Record<string, number>;

/** One unit = one ngwee. Every declared amount is a whole number of them. */
const SCALE = 100;

const num = (v: unknown): number => {
    const n = typeof v === 'number' ? v : parseFloat(String(v ?? 0));
    return Number.isFinite(n) ? n : 0;
};

/** Ngwee back to kwacha. Exact: these are whole ngwee by construction. */
const money = (ngwee: number): number => Math.round(ngwee) / SCALE;

/**
 * A unit price, at the four decimals the spec's NUMBER(18,4) allows.
 *
 * The one figure that keeps them. `prc` is derived by DIVIDING a line total by
 * its quantity, so two decimals would not get back to `splyAmt` on anything
 * sold by weight.
 */
const unitPrice = (ngwee: number, qty: number): number =>
    qty > 0 ? Math.round((ngwee * 100) / qty) / 10_000 : 0;

/**
 * Which bucket a line belongs in.
 *
 * `taxType` wins when a shop has set one, because that is a deliberate
 * statement about an unusual product. Otherwise the bucket comes from the tax
 * class that priced the sale, so ZRA and the customer's receipt cannot
 * disagree. Anything unrecognised falls to standard rated, the only guess that
 * cannot under-declare.
 */
export const bucketFor = (line: SaleLine): string => {
    const explicit = String(line.taxType ?? '').toUpperCase();
    if (BUCKET_BY_CODE[explicit] && BUCKET_BY_CODE[explicit].family !== 'tot') return explicit;
    return BUCKET_FOR_TAX_CLASS[String(line.taxClass ?? '')] ?? DEFAULT_TAX_TYPE;
};

export interface BuiltSale {
    body: Record<string, unknown>;
    /** Lines whose product has no UNSPSC code — ZRA will refuse these. */
    unclassified: string[];
    /** `totAmt`, so the caller can check it against what the till charged. */
    totalCharged: number;
}

/**
 * Spread one amount across weights so the parts sum back to it exactly.
 *
 * Largest remainder: everyone gets the floor of their share, then the units
 * left over go to whoever was rounded down hardest. Any other method leaves an
 * odd unit somewhere, and an odd unit here is a declared total that differs
 * from the money in the drawer.
 */
const spread = (amount: number, weights: number[]): number[] => {
    const total = weights.reduce((a, w) => a + w, 0);
    if (amount <= 0 || total <= 0) return weights.map(() => 0);

    const exact = weights.map(w => (amount * w) / total);
    const parts = exact.map(Math.floor);
    let left = amount - parts.reduce((a, p) => a + p, 0);

    const order = exact
        .map((e, i) => ({ i, frac: e - Math.floor(e) }))
        .sort((a, b) => b.frac - a.frac);
    for (let k = 0; left > 0 && k < order.length; k += 1, left -= 1) {
        parts[order[k].i] += 1;
    }
    return parts;
};

/**
 * Build the body.
 *
 * `tpin`, `bhfId` and the rates come from the store's own ZRA configuration
 * rather than from the sale, because they describe the shop and not the
 * transaction.
 */
export const buildSale = (
    sale: SaleForZra,
    cfg: { tpin: string; bhfId: string; rates: TaxRates },
): BuiltSale => {
    const stamp = zraDateTime(sale.at);
    const operator = cut(sale.cashierName || 'ADMIN', 20);
    const operatorName = cut(sale.cashierName || 'ADMIN', 60);

    // ── Pass one: the money as the customer saw it, in whole units ──
    const gross = sale.lines.map(l =>
        Math.max(0, Math.round(num(l.unitPrice) * num(l.quantity) * SCALE)),
    );
    const grossTotal = gross.reduce((a, g) => a + g, 0);
    const discount = Math.min(
        Math.max(0, Math.round(num(sale.discount) * SCALE)),
        grossTotal,
    );
    const shares = spread(discount, gross);

    // ── Pass two: the tax split, per line and per bucket ──
    const taxable: Record<string, number> = {};
    const tax: Record<string, number> = {};
    for (const b of TAX_BUCKETS) { taxable[b.suffix] = 0; tax[b.suffix] = 0; }

    const unclassified: string[] = [];

    /** One line's money, before the residual ngwee is settled. */
    interface Split {
        line: SaleLine;
        seq: number;
        code: string;
        net: number;
        taxAmt: number;
        dcInclusive: number;
    }

    const splits: Split[] = sale.lines.map((line, i) => {
        const code = bucketFor(line);
        const bucket = BUCKET_BY_CODE[code];
        const ratePct = Math.max(0, num(cfg.rates[code]));
        const rate = ratePct / 100;

        if (!line.itemClassCode) unclassified.push(line.name);

        const charged = Math.max(0, gross[i] - shares[i]);

        // An inclusive price already contains the tax, so it is divided out
        // rather than added on — the customer paid one number either way and
        // the split has to reconstruct it exactly.
        const net = sale.pricesIncludeTax ? Math.round(charged / (1 + rate)) : charged;
        const taxAmt = sale.pricesIncludeTax ? charged - net : Math.round(charged * rate);

        taxable[bucket.suffix] += net;
        tax[bucket.suffix] += taxAmt;

        // Everything below is TAX-INCLUSIVE, which is what the spec's item
        // fields mean, and is derived from `net + taxAmt` so that the line
        // reconstructs its own bucket figures rather than being computed twice.
        const dcInclusive = sale.pricesIncludeTax
            ? shares[i]
            : Math.round(shares[i] * (1 + rate));

        return {
            line, seq: i + 1, code, net, taxAmt, dcInclusive,
        };
    });

    // ── Settle the residual against the till ──
    // Taken off the largest taxable line, because that is where a single
    // ngwee distorts the declaration least, and off the TAXABLE amount rather
    // than the tax: the tax figure is the one printed on the customer's
    // receipt and the one the shop owes, and it should not be quietly moved.
    const declared = splits.reduce((a, x) => a + x.net + x.taxAmt, 0);
    const target = sale.chargedTotal === undefined
        ? declared
        : Math.round(num(sale.chargedTotal) * SCALE);
    const residual = target - declared;
    if (residual !== 0 && Math.abs(residual) <= Math.max(5, splits.length * 2)) {
        let biggest = 0;
        for (let i = 1; i < splits.length; i += 1) {
            if (splits[i].net > splits[biggest].net) biggest = i;
        }
        if (splits[biggest] && splits[biggest].net + residual >= 0) {
            splits[biggest].net += residual;
            taxable[BUCKET_BY_CODE[splits[biggest].code].suffix] += residual;
        }
    }

    const itemList = splits.map(({ line, seq, code, net, taxAmt, dcInclusive }) => {
        const bucket = BUCKET_BY_CODE[code];
        const lineTotal = net + taxAmt;
        const supply = lineTotal + dcInclusive;
        const qty = num(line.quantity);

        return {
            itemSeq: seq,
            itemCd: cut(line.productId, 100),
            itemClsCd: line.itemClassCode ? cut(line.itemClassCode, 10) : null,
            itemNm: cut(line.name, 200),
            bcd: line.barcode ? cut(line.barcode, 20) : '',
            pkgUnitCd: cut(line.packagingCode || DEFAULT_PACKAGING, 5),
            pkg: 1,
            qtyUnitCd: cut(line.unitCode || DEFAULT_UNIT, 5),
            qty,
            prc: unitPrice(supply, qty),
            splyAmt: money(supply),
            dcRt: supply > 0 ? Math.round((dcInclusive / supply) * 10_000) / 100 : 0,
            dcAmt: money(dcInclusive),
            isrccCd: '',
            isrccNm: '',
            isrcRt: 0,
            isrcAmt: 0,
            // The line reports its tax under its own levy family and 0.0 under
            // the rest. A bucket in the wrong family declares the right money
            // against the wrong tax.
            vatCatCd: bucket.family === 'vat' ? bucket.code : null,
            vatTaxblAmt: bucket.family === 'vat' ? money(net) : 0,
            vatAmt: bucket.family === 'vat' ? money(taxAmt) : 0,
            exciseTxCatCd: bucket.family === 'excise' ? bucket.code : null,
            exciseTaxblAmt: bucket.family === 'excise' ? money(net) : 0,
            exciseTxAmt: bucket.family === 'excise' ? money(taxAmt) : 0,
            tlCatCd: bucket.family === 'tl' ? bucket.code : null,
            tlTaxblAmt: bucket.family === 'tl' ? money(net) : 0,
            tlAmt: bucket.family === 'tl' ? money(taxAmt) : 0,
            iplCatCd: bucket.family === 'ipl' ? bucket.code : null,
            iplTaxblAmt: bucket.family === 'ipl' ? money(net) : 0,
            iplAmt: bucket.family === 'ipl' ? money(taxAmt) : 0,
            totAmt: money(lineTotal),
        };
    });

    const totTaxbl = TAX_BUCKETS.reduce((t, b) => t + taxable[b.suffix], 0);
    const totTax = TAX_BUCKETS.reduce((t, b) => t + tax[b.suffix], 0);

    const body: Record<string, unknown> = {
        tpin: cut(cfg.tpin, 10),
        bhfId: cut(cfg.bhfId, 3),
        // A normal sale refers to no earlier invoice; the spec's sample passes 0.
        orgInvcNo: sale.isRefund ? num(sale.originalRcptNo) : 0,
        cisInvcNo: cut(sale.invoiceNo, 50),
        custTpin: sale.customerTpin ? cut(sale.customerTpin, 10) : null,
        custNm: sale.customerName ? cut(sale.customerName, 60) : null,
        salesTyCd: SALE_TYPES.NORMAL,
        rcptTyCd: sale.isRefund ? RECEIPT_TYPES.REVERSAL : RECEIPT_TYPES.SALE,
        pmtTyCd: sale.paymentCode || PAYMENT_TYPES.CASH,
        salesSttsCd: SALE_STATUS.APPROVED,
        cfmDt: stamp,
        salesDt: stamp.slice(0, 8),
        stockRlsDt: stamp,
        // Required fields that describe a cancellation this sale is not.
        cnclReqDt: null,
        cnclDt: null,
        // "Date when refund was made (null when not a refund)", and likewise
        // the reason. ZRA's own credit-note SAMPLE leaves both null, which
        // contradicts its attribute table; the table is followed here, since a
        // credit note with no refund date is a credit note missing its date.
        rfdDt: sale.isRefund ? stamp : null,
        rfdRsnCd: sale.isRefund ? refundReasonFor(sale.refundReason) : null,
        totItemCnt: itemList.length,
        ...Object.fromEntries(TAX_BUCKETS.map(b => [`taxblAmt${b.suffix}`, money(taxable[b.suffix])])),
        // Sent for every bucket whether or not it was used: the spec marks each
        // one Required, and the rate is a property of the shop, not the sale.
        ...Object.fromEntries(TAX_BUCKETS.map(b => [`taxRt${b.suffix}`, Math.max(0, num(cfg.rates[b.code]))])),
        ...Object.fromEntries(TAX_BUCKETS.map(b => [`taxAmt${b.suffix}`, money(tax[b.suffix])])),
        totTaxblAmt: money(totTaxbl),
        totTaxAmt: money(totTax),
        // Zero because the discount is already on the lines. See the header note.
        cashDcRt: 0,
        cashDcAmt: 0,
        totAmt: money(totTaxbl + totTax),
        // The attribute table says "Pass Y"; both of ZRA's own JSON samples
        // send "N". The samples are what their sandbox was tested against, and
        // "N" is also the true answer — a till receipt is not a purchase the
        // buyer has confirmed. Flagged for UAT either way.
        prchrAcptcYn: 'N',
        remark: sale.isRefund ? cut(sale.refundReason || 'Refund', 400) : '',
        regrId: operator,
        regrNm: operatorName,
        modrId: operator,
        modrNm: operatorName,
        saleCtyCd: '1',
        lpoNumber: null,
        currencyTyCd: CURRENCY,
        exchangeRt: '1',
        destnCountryCd: '',
        dbtRsnCd: '',
        invcAdjustReason: '',
        itemList,
    };

    // A credit note must say which invoice, from which device, it reverses.
    // Without `orgSdcId` ZRA cannot match it to the original and the shop ends
    // up with a reversal floating free of anything.
    if (sale.isRefund) {
        body.orgSdcId = cut(sale.originalSdcId, 13);
    }

    return { body, unclassified, totalCharged: money(totTaxbl + totTax) };
};

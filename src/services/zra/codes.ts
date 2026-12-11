/**
 * ZRA Smart Invoice — the fixed vocabulary.
 *
 * Every value here is quoted from ZRA's own **VSDC API Specification**
 * (v1.0.7-1, August 2024). Third-party write-ups of this API disagree with
 * each other on endpoint paths and field names; where they differed, the ZRA
 * PDF won. Nothing in this file is inferred.
 *
 * The shape of the thing, because it decides the whole design:
 *
 *   The VSDC is NOT a ZRA cloud API. It is a Java WAR/JAR that the taxpayer
 *   deploys on their OWN machine — the spec's example base URL is literally
 *   `https://localhost:8080/zravsdc`. It holds the API keys it fetched during
 *   device initialization and attaches them itself, so our requests carry no
 *   credentials at all. See `bridge.ts` for what that means for a cloud POS.
 */

/** Where the spec's own example points. Used to seed the setup wizard. */
export const EXAMPLE_VSDC_URL = 'http://localhost:8080/zravsdc';

/**
 * The endpoints we use, exactly as the specification writes them.
 *
 * These are the paths that differ most from the third-party connectors on the
 * internet (which use names like `/SalesInformation/SaveSales`). Those are
 * their own wrappers. These are ZRA's.
 */
export const ZRA_ENDPOINTS = {
    /** Once per device, ever. Returns the keys the VSDC then stores itself. */
    initialize: '/initializer/selectInitInfo',
    /** The code lists: tax types, packaging units, quantity units. */
    codes: '/code/selectCodes',
    /** UNSPSC item classification. */
    itemClasses: '/itemClass/selectItemsClass',
    /** MANDATORY. The sale itself. */
    saveSales: '/trnsSales/saveSales',
    /**
     * Read back an invoice we already posted.
     *
     * The duplicate guard. If a till posts a sale and then dies before it can
     * tell us, the filing times out and another till picks it up — and would
     * file the same sale a second time. A second filing overstates the shop's
     * turnover to the revenue authority, which is worse than a late one. So a
     * filing handed out more than once must be LOOKED UP here first.
     */
    selectInvoice: '/trnsSales/selectInvoice',
    /** Stock movement for each sale — the spec names it a dependency of a sale. */
    saveStockItems: '/stock/saveStockItems',
    /** Resulting stock levels — called after saveStockItems, same dependency. */
    saveStockMaster: '/stockMaster/saveStockMaster',
} as const;

/** The VSDC answers every call with this envelope. */
export interface ZraEnvelope<T = unknown> {
    resultCd: string;
    resultMsg: string;
    resultDt: string;
    data?: T;
}

/** The one result code that means it worked. Everything else is a refusal. */
export const ZRA_OK = '000';

/**
 * What a posted sale comes back with.
 *
 * The spec is unambiguous that `rcptNo` is not optional decoration: "All sales
 * receipts must be printed with the `rcptNo` which is returned in success
 * response when sale is posted to VSDC. This is the ZRA invoice number which
 * must be referred to when taxpayer intends to issue a credit note or debit
 * note." A receipt printed without it is not a compliant receipt — which is
 * why `bridge.settle` refuses to mark a filing done without one.
 */
export interface ZraSaleResult {
    /** Our own invoice number echoed back, when the VSDC was given one. */
    cisInvcNo?: string;
    /** THE ZRA invoice number. Must appear on the printed receipt. */
    rcptNo: number;
    intrlData: string;
    rcptSign: string;
    vsdcRcptPbctDate: string;
    /** Which SDC issued it. A later credit note has to quote this as `orgSdcId`. */
    sdcId: string;
    mrcNo: string;
    /** Already a whole URL. Render it as a QR code; do not rebuild it. */
    qrCodeUrl: string;
}

/* ───────────────────────────── tax buckets ───────────────────────────── */

/**
 * The levy family a bucket belongs to.
 *
 * This matters because the invoice reports tax TWICE, in two different shapes,
 * and they are not the same shape:
 *
 *  - at the HEADER, one `taxblAmt<Suffix>` / `taxAmt<Suffix>` / `taxRt<Suffix>`
 *    trio per bucket, all fifteen of them, every one required;
 *  - at the LINE, fields grouped by family — `vatCatCd` + `vatTaxblAmt` +
 *    `vatAmt`, `iplCatCd` + `iplTaxblAmt` + `iplAmt`, and so on.
 *
 * So a bucket needs to know both its header suffix and which line-level family
 * carries it.
 */
export type TaxFamily = 'vat' | 'ipl' | 'tl' | 'excise' | 'tot';

export interface TaxBucket {
    /** The value that goes in `vatCatCd` / `iplCatCd` / `tlCatCd` / `exciseTxCatCd`. */
    code: string;
    /**
     * The header field suffix, in the spec's own casing.
     *
     * Not simply the code upper-cased: the spec writes `taxblAmtRvat`, not
     * `taxblAmtRVAT`, and `taxAmtIpl1`, not `taxAmtIPL1`. Getting this wrong
     * means the field is silently absent from a request where it is required.
     */
    suffix: string;
    family: TaxFamily;
    name: string;
}

/**
 * All fifteen, in the order the spec lists them.
 *
 * ZRA requires every one of these on every invoice — "pass 0.0 if not
 * applicable" — so an invoice that mentions only the buckets it uses is an
 * incomplete request, not a tidy one.
 */
export const TAX_BUCKETS: TaxBucket[] = [
    { code: 'A', suffix: 'A', family: 'vat', name: 'Standard Rated' },
    { code: 'B', suffix: 'B', family: 'vat', name: 'MTV — Minimum Taxable Value' },
    { code: 'C1', suffix: 'C1', family: 'vat', name: 'Exports' },
    { code: 'C2', suffix: 'C2', family: 'vat', name: 'Zero-rating LPO' },
    { code: 'C3', suffix: 'C3', family: 'vat', name: 'Zero-rated by nature' },
    { code: 'D', suffix: 'D', family: 'vat', name: 'Exempt' },
    { code: 'RVAT', suffix: 'Rvat', family: 'vat', name: 'Reverse VAT' },
    { code: 'E', suffix: 'E', family: 'vat', name: 'Disbursements' },
    { code: 'F', suffix: 'F', family: 'vat', name: 'Service charge' },
    { code: 'IPL1', suffix: 'Ipl1', family: 'ipl', name: 'Insurance Premium Levy' },
    { code: 'IPL2', suffix: 'Ipl2', family: 'ipl', name: 'Insurance Premium Levy 2' },
    { code: 'TL', suffix: 'Tl', family: 'tl', name: 'Tourism Levy' },
    { code: 'ECM', suffix: 'Ecm', family: 'excise', name: 'Excise — Coal Mining' },
    { code: 'EXEEG', suffix: 'Exeeg', family: 'excise', name: 'Excise — Electricity and Energy' },
    { code: 'TOT', suffix: 'Tot', family: 'tot', name: 'Turnover Tax' },
];

export const BUCKET_BY_CODE: Record<string, TaxBucket> = Object.fromEntries(
    TAX_BUCKETS.map(b => [b.code, b]),
);

/**
 * The buckets a shop can actually put a product in.
 *
 * `TOT` is left out on purpose. Turnover Tax has a header bucket but NO
 * line-level fields in the spec's item schema — there is no `totCatCd`,
 * `totTaxblAmt` or `totAmt` on a line — so a turnover-tax line cannot be
 * declared truthfully through this endpoint. Rather than file it as something
 * it is not, SalePilot does not offer it, and declares 0.0 as the spec asks.
 * A turnover-tax business is not VAT-registered and is not required to use
 * Smart Invoice in the first place.
 */
export const SELECTABLE_BUCKETS: TaxBucket[] = TAX_BUCKETS.filter(b => b.family !== 'tot');

/** Names only, for a settings screen. */
export const TAX_TYPES: Record<string, string> = Object.fromEntries(
    SELECTABLE_BUCKETS.map(b => [b.code, b.name]),
);

/**
 * The default for a shop that has not classified a product.
 *
 * Standard rated, because it is the only guess that cannot UNDER-declare tax.
 * Guessing "exempt" would quietly under-report VAT, which is the shop's
 * liability and not a mistake software should make on their behalf.
 */
export const DEFAULT_TAX_TYPE = 'A';

/**
 * SalePilot's own three tax classes, mapped onto ZRA's buckets.
 *
 * SalePilot prices every product as `standard`, `zero` or `exempt`, and that
 * class is what actually charged the customer. Deriving the ZRA bucket from it
 * means the figure declared to ZRA and the figure on the customer's receipt
 * cannot disagree — which they would if the bucket were held in a second,
 * separately-edited field. `products.zra_tax_type` exists only as an override
 * for the buckets SalePilot's pricing has no word for (reverse VAT, tourism
 * levy, the excise and insurance levies).
 *
 * `zero` maps to C3 "zero-rated by nature" rather than C1 "exports" or C2
 * "zero-rating LPO", both of which describe a particular kind of transaction
 * rather than a property of the goods.
 */
export const BUCKET_FOR_TAX_CLASS: Record<string, string> = {
    standard: 'A',
    zero: 'C3',
    exempt: 'D',
};

/* ───────────────────────────── code lists ───────────────────────────── */

/** §6.9 Payment Method. */
export const PAYMENT_TYPES = {
    CASH: '01',
    CREDIT: '02',
    CASH_CREDIT: '03',
    BANK_CHECK: '04',
    CARD: '05',
    MOBILE_MONEY: '06',
    OTHER: '07',
    BANK_TRANSFER: '08',
} as const;

/**
 * A store's own tender name, turned into ZRA's payment code.
 *
 * SalePilot lets each shop name its own tenders — the seeded three are CASH,
 * AIRTEL and MTN, and a shop is free to add "Zanaco transfer" or "Visa". So
 * this cannot be a lookup table; it matches on what the words mean. Filing a
 * card sale as cash is a misdeclaration of how the shop was paid, which is one
 * of the things Smart Invoice exists to see.
 *
 * An unpaid or part-paid sale is CREDIT whatever the tender says, because that
 * is what it is: goods released against a promise.
 */
export const paymentCodeFor = (
    tender: string | null | undefined,
    paymentStatus?: string | null,
): string => {
    if (paymentStatus === 'unpaid') return PAYMENT_TYPES.CREDIT;
    if (paymentStatus === 'partially_paid') return PAYMENT_TYPES.CASH_CREDIT;

    const t = String(tender ?? '').toLowerCase();
    if (!t) return PAYMENT_TYPES.CASH;
    if (/cash|till|float/.test(t)) return PAYMENT_TYPES.CASH;
    if (/mtn|airtel|zamtel|momo|mobile|wallet|zampay/.test(t)) return PAYMENT_TYPES.MOBILE_MONEY;
    if (/card|visa|master|pos machine|swipe|debit/.test(t)) return PAYMENT_TYPES.CARD;
    if (/transfer|bank|rtgs|eft|zanaco|fnb|stanbic|absa/.test(t)) return PAYMENT_TYPES.BANK_TRANSFER;
    if (/che(que|ck)/.test(t)) return PAYMENT_TYPES.BANK_CHECK;
    if (/credit|invoice|account|later/.test(t)) return PAYMENT_TYPES.CREDIT;
    return PAYMENT_TYPES.OTHER;
};

/** §6.10 Transaction Progress. */
export const SALE_STATUS = {
    APPROVED: '02',
    REJECTED: '04',
    REFUNDED: '05',
    TRANSFERRED: '06',
} as const;

/** §6.8 Sales Receipt Type. */
export const RECEIPT_TYPES = {
    /** A sale. */
    SALE: 'S',
    /** A refund after a sale — what a credit note is posted as. */
    REVERSAL: 'R',
    /** An upward adjustment after a sale — a debit note. */
    ADJUSTMENT: 'D',
} as const;

/** §6.7 Transaction Type. */
export const SALE_TYPES = { NORMAL: 'N', COPY: 'C' } as const;

/** §6.14 Stock In/Out Type — the two a shop floor generates. */
export const STOCK_TYPES = {
    /** Outgoing: a sale. */
    SALE: '11',
    /** Incoming: goods came back on a return. */
    RETURN_IN: '03',
} as const;

/** §6.11 Registration Type. 'M' is anything we post ourselves. */
export const REGISTRATION_TYPE_MANUAL = 'M';

/**
 * §6.15 Credit Note Reason Code.
 *
 * A refund must carry one. SalePilot's return flow records a free-text reason
 * per line, so the closest honest default is 07 "Other", with the shop's own
 * words sent in `remark` rather than a code we guessed at.
 */
export const REFUND_REASONS = {
    WRONG_PRODUCT: '01',
    WRONG_PRICE: '02',
    DAMAGED_GOODS: '03',
    WRONG_CUSTOMER: '04',
    DUPLICATE_INVOICE: '05',
    EXCESS_SUPPLIES: '06',
    OTHER: '07',
} as const;

/** The shop's own reason words, matched to ZRA's seven codes where they fit. */
export const refundReasonFor = (reason: string | null | undefined): string => {
    const r = String(reason ?? '').toLowerCase();
    if (/damag|broken|expired|spoil/.test(r)) return REFUND_REASONS.DAMAGED_GOODS;
    if (/wrong (item|product|goods)|not what|mistake in item/.test(r)) return REFUND_REASONS.WRONG_PRODUCT;
    if (/price|overcharg|charged too/.test(r)) return REFUND_REASONS.WRONG_PRICE;
    if (/wrong customer|other customer/.test(r)) return REFUND_REASONS.WRONG_CUSTOMER;
    if (/duplicate|twice|double/.test(r)) return REFUND_REASONS.DUPLICATE_INVOICE;
    if (/excess|too many|over.?suppl/.test(r)) return REFUND_REASONS.EXCESS_SUPPLIES;
    return REFUND_REASONS.OTHER;
};

/** Zambia's own currency. Everything we price is in it. */
export const CURRENCY = 'ZMW';

/** §6.4 Packaging Unit — "NT" is Net, the spec's own example default. */
export const DEFAULT_PACKAGING = 'NT';
/** §6.5 Unit of measure — "U" is Pieces/item [Number]. */
export const DEFAULT_UNIT = 'U';

/** `yyyyMMddHHmmss`, which is what every date field in the spec expects. */
export const zraDateTime = (at: Date): string => {
    const p = (n: number, w = 2) => String(n).padStart(w, '0');
    return (
        `${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}` +
        `${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`
    );
};

/** `yyyyMMdd`, for the date-only fields. */
export const zraDate = (at: Date): string => zraDateTime(at).slice(0, 8);

/**
 * Cut a value to the length the spec gives it.
 *
 * Not cosmetic. `regrId` is VARCHAR(20) and a cashier called
 * "Chanda Mwanawasa-Phiri" is 22 characters, so an untruncated name is a
 * refused invoice at the counter with a customer waiting. Truncating a name is
 * a small loss; failing the sale is not.
 */
export const cut = (value: string | null | undefined, max: number): string =>
    String(value ?? '').slice(0, max);

/**
 * ZRA's refusal, said in words a shopkeeper can act on.
 *
 * The raw `resultMsg` is written for an integrator ("There is no Header
 * information"), and a cashier shown that will phone their nephew rather than
 * fix it. Anything not listed falls through to the VSDC's own message, which
 * is better than inventing a reassurance we cannot stand behind.
 */
export const plainResult = (resultCd: string, resultMsg: string): string => {
    switch (resultCd) {
        case ZRA_OK:
            return 'Sent to ZRA.';
        case '001':
            return 'ZRA has no record of this device. Check the Device Serial Number against the Taxpayer Portal.';
        case '894':
            return 'This device is already set up. Nothing more to do.';
        case '901':
        case '893':
            return 'ZRA could not read the request. This is ours to fix — the details are in the log.';
        default:
            return `ZRA refused this (${resultCd}): ${resultMsg}`;
    }
};

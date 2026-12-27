/**
 * Which money account a payment method belongs to — the ONE rule.
 *
 * Three places used to answer "is this cash?" three different ways: the ledger
 * (a regex where anything it did not recognise became Cash on Hand), the till
 * (only a method spelled exactly "cash"), and the web client (an id of "cash"
 * or a name containing it). A cheque, a "Zanaco" transfer or a "POS" card
 * machine was cash to the ledger and not cash to the till, so the drawer and
 * the Cash on Hand account could never agree.
 *
 * Now every caller asks here. The web client carries a copy of this function
 * (salepilot/utils/paymentMethods.ts) with the same cases; keep them in step.
 *
 *   mobile money — MTN, Airtel, Zamtel, any wallet or "mobile", Lenco
 *   cash         — notes and coins: a method naming cash, or no method at all
 *                  (a sale with no payment rows has always been cash)
 *   bank         — everything else: card, transfer, cheque, a bank's name,
 *                  a POS machine. An unrecognised tender is NOT assumed to be
 *                  in the drawer: counting money that is not there is how a
 *                  till comes up short for no reason.
 */
export const MONEY_SUB_TYPES = ['cash', 'mobile_money', 'bank'] as const;
export type MoneySubType = typeof MONEY_SUB_TYPES[number];

export const moneySubTypeFor = (method?: string | null): MoneySubType => {
    const m = String(method ?? '').trim().toLowerCase();
    if (!m) return 'cash';
    if (/mtn|airtel|zamtel|mobile|momo|lenco|wallet/.test(m)) return 'mobile_money';
    if (/cash|notes|coins/.test(m)) return 'cash';
    return 'bank';
};

/** True when money paid this way goes through the cash drawer. */
export const isCashMethod = (method?: string | null): boolean => moneySubTypeFor(method) === 'cash';

/**
 * Methods that are not money at all: they settle a sale out of a balance the
 * customer already holds with the shop, so they never touch a money account.
 */
export const NON_MONEY_METHODS = ['store_credit', 'accounts_receivable', 'on_account'];
export const isMoneyMethod = (method?: string | null): boolean =>
    !NON_MONEY_METHODS.includes(String(method ?? '').trim().toLowerCase());

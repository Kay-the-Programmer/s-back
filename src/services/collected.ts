/**
 * Did the gateway collect what we asked for?
 *
 * "Successful" only says that some money moved. How much is a separate
 * question, and one the payer has a hand in, because a payment page runs in
 * their own browser. Pure, so it can be tested on its own.
 */
const cents = (v: unknown): number => Math.round(Number(v) * 100);

/** Null when the money covers what was due; otherwise why it does not, in plain words. */
export const collectedProblem = (
    collected: { amount?: unknown; currency?: unknown } | null | undefined,
    due: { amount: unknown; currency?: string | null },
): string | null => {
    const want = cents(due.amount);
    const got = cents(collected?.amount);
    const unit = String(due.currency || 'ZMW').toUpperCase();
    if (collected?.amount === undefined || collected?.amount === null || !Number.isFinite(got)) {
        return 'The payment provider did not say how much was paid.';
    }
    const paidIn = collected?.currency ? String(collected.currency).toUpperCase() : unit;
    if (paidIn !== unit) {
        return `Paid ${(got / 100).toFixed(2)} ${paidIn}, but ${(want / 100).toFixed(2)} ${unit} was due.`;
    }
    if (got < want) {
        return `Only ${(got / 100).toFixed(2)} ${unit} of ${(want / 100).toFixed(2)} ${unit} was received.`;
    }
    return null;
};

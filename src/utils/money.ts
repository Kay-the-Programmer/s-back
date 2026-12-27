/** The ONE way money is rounded, so K1.005 is not K1.00 on one screen and K1.01 on another. */

/** NUMERIC columns arrive as text, and a null sum must not poison a total: anything unreadable is 0. */
export const num = (v: unknown): number => {
    const n = typeof v === 'number' ? v : parseFloat(String(v ?? 0));
    return Number.isFinite(n) ? n : 0;
};

/**
 * To the nearest cent. An amount that is not a number stays NaN, so a check
 * that refuses bad payments still sees it: use {@link cents} to read it as 0.
 */
export const round2 = (n: number): number => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/** To the nearest cent, with anything unreadable counted as 0. */
export const cents = (v: unknown): number => round2(num(v));

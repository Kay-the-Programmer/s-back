/**
 * Whether a low product is worth telling anybody about. Arithmetic only; the
 * sales it is asked about are read in restock.service.
 */
import { round2 } from '../utils/money';

/** How far back sales are looked at. */
export const RESTOCK_WINDOW_DAYS = 30;
/** Sold on this many separate days: one odd sale is not demand. */
export const RESTOCK_MIN_DAYS_SOLD = 2;
/** Lasting longer than this at the pace it sells, it can wait. */
export const RESTOCK_SOON_DAYS = 10;

const num = (v: unknown): number => Number.isFinite(Number(v)) ? Number(v) : 0;

/**
 * For a product already known to be low. Null when it can wait: hardly anybody
 * buys it, or what is left lasts. A reorder point the owner set themselves is
 * kept to, however long the shelf would last; the shop's general one is a guess
 * about every product at once, so the pace decides there. An empty shelf drops
 * off by itself once its last sales are a month old: by then the shop has
 * shown that it is not buying more.
 */
export const needsRestock = (p: {
    stock: unknown; ownReorderPoint: unknown; sold: unknown; soldDays: unknown; ageDays?: unknown;
}): { perDay: number; daysLeft: number } | null => {
    const sold = num(p.sold);
    if (sold <= 0 || num(p.soldDays) < RESTOCK_MIN_DAYS_SOLD) return null;
    // A product added last week, or a shop that opened then, has a week of
    // sales, not a month of them.
    const age = p.ageDays == null ? RESTOCK_WINDOW_DAYS : num(p.ageDays);
    const days = Math.min(RESTOCK_WINDOW_DAYS, Math.max(7, Math.ceil(age)));
    const perDay = sold / days;
    const daysLeft = Math.max(0, num(p.stock)) / perDay;
    if (num(p.ownReorderPoint) <= 0 && daysLeft > RESTOCK_SOON_DAYS) return null;
    return { perDay: round2(perDay), daysLeft: round2(daysLeft) };
};

/**
 * The moment worth a message: this change took the shelf to its level, or
 * emptied it. Every later sale of a product already low used to send the same
 * message again.
 */
export const justRanLow = (before: unknown, after: unknown, threshold: number): boolean => {
    const was = num(before);
    const now = num(after);
    return now < was && ((was > threshold && now <= threshold) || (was > 0 && now <= 0));
};

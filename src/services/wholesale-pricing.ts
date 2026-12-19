/**
 * What a quantity of one product costs in a shop that sells wholesale.
 *
 * Stock and sale lines are always counted in UNITS. A carton is a way of
 * asking for 24 of them, not a second kind of stock.
 *
 *  1. The unit price is the shelf price, or the wholesale price when the
 *     customer is marked as a wholesale buyer.
 *  2. A quantity break lowers the unit price once enough units are bought. It
 *     is open to every customer: buying twelve is what earns it.
 *  3. Full packs are charged at the pack price, largest pack first, and what is
 *     left over at the unit price.
 *
 * Nothing here ever RAISES a price: a pack or break that works out dearer than
 * buying singly is ignored.
 *
 * Pure, and kept identical in two places: `s-back/src/services/wholesale-pricing.ts`
 * and `salepilot/utils/wholesalePricing.ts`. The till quotes a price before the
 * server has seen the sale, and the server uses the same rule to decide whether
 * a line was sold below what the catalogue offers. Change both, and both tests.
 */

export interface PriceTier { minQty: number; price: number }

export interface SellPack {
    /** What the shop calls it: Carton, Dozen, Bale. */
    name: string;
    /** Units in one. */
    units: number;
    /** Selling price of one whole pack. */
    price: number;
    /** The pack's own barcode, when it carries one. */
    barcode?: string | null;
}

export interface WholesaleProduct {
    wholesalePrice?: unknown;
    priceTiers?: unknown;
    sellPacks?: unknown;
}

export interface LinePrice {
    /** Price of one unit, averaged over the line. Up to 6 decimals. */
    unitPrice: number;
    /** What the line comes to, in money. */
    total: number;
    /** "3 × Carton (24) + 5", when packs were used. */
    soldAs: string | null;
    /** Why the line is not at the shelf price. */
    reason: 'wholesale' | 'break' | 'pack' | null;
}

export const MAX_TIERS = 5;
export const MAX_PACKS = 4;

const num = (v: unknown): number => {
    const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
    return Number.isFinite(n) ? n : 0;
};
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const round3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

const list = (raw: unknown): any[] => {
    if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { return []; } }
    return Array.isArray(raw) ? raw.filter(x => x && typeof x === 'object') : [];
};

/** Usable quantity breaks, smallest quantity first. Half-filled rows are dropped. */
export const cleanTiers = (raw: unknown): PriceTier[] => {
    const seen = new Set<number>();
    return list(raw)
        .map(t => ({ minQty: round3(num(t.minQty)), price: round2(num(t.price)) }))
        .filter(t => t.minQty > 1 && t.price > 0)
        .sort((a, b) => a.minQty - b.minQty)
        .filter(t => !seen.has(t.minQty) && !!seen.add(t.minQty))
        .slice(0, MAX_TIERS);
};

/** Usable packs, largest first. Half-filled rows are dropped. */
export const cleanPacks = (raw: unknown): SellPack[] => {
    const seen = new Set<number>();
    return list(raw)
        .map(p => ({
            name: String(p.name ?? '').trim().slice(0, 30) || 'Pack',
            units: round3(num(p.units)),
            price: round2(num(p.price)),
            barcode: String(p.barcode ?? '').trim().slice(0, 64) || null,
        }))
        .filter(p => p.units > 1 && p.price > 0)
        .sort((a, b) => b.units - a.units)
        .filter(p => !seen.has(p.units) && !!seen.add(p.units))
        .slice(0, MAX_PACKS);
};

export const priceLine = (
    shelfPrice: unknown,
    product: WholesaleProduct,
    quantity: unknown,
    wholesaleCustomer: boolean,
): LinePrice => {
    const shelf = Math.max(0, num(shelfPrice));
    const qty = Math.max(0, num(quantity));
    let unit = shelf;
    let reason: LinePrice['reason'] = null;

    const wholesale = num(product.wholesalePrice);
    if (wholesaleCustomer && wholesale > 0 && wholesale < unit) { unit = wholesale; reason = 'wholesale'; }

    for (const t of cleanTiers(product.priceTiers)) {
        if (qty + 1e-9 >= t.minQty && t.price < unit) { unit = t.price; reason = 'break'; }
    }

    let left = qty;
    let total = 0;
    const parts: string[] = [];
    for (const p of cleanPacks(product.sellPacks)) {
        const count = Math.floor((left + 1e-9) / p.units);
        if (count < 1 || p.price >= unit * p.units - 1e-9) continue;
        total += count * p.price;
        left = round3(left - count * p.units);
        parts.push(`${count} × ${p.name} (${p.units})`);
    }
    if (!parts.length) return { unitPrice: unit, total: round2(unit * qty), soldAs: null, reason };

    if (left > 0) parts.push(String(left));
    total = round2(total + left * unit);
    return { unitPrice: round6(total / qty), total, soldAs: parts.join(' + '), reason: 'pack' };
};

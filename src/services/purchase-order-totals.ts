import { num, round2 } from '../utils/money';

type Line = { quantity: unknown; costPrice: unknown };

/** What an order's lines cost before tax and delivery. */
const goodsOf = (items: Line[]): number => round2((items || []).reduce((a, i) => a + num(i.quantity) * num(i.costPrice), 0));

/**
 * What a purchase order comes to, worked out from its lines and never taken
 * from the client. The ONE place it is added up: orders saved, orders suggested
 * and orders the assistant drafts all come through here.
 */
export const poTotals = (items: Line[], shippingCost: unknown, tax: unknown) => {
    const subtotal = goodsOf(items);
    const shipping = round2(Math.max(0, num(shippingCost)));
    const t = round2(Math.max(0, num(tax)));
    return { subtotal, shipping, tax: t, total: round2(subtotal + shipping + t) };
};

/** The same, for an order nobody has typed a tax amount on: the shop's own rate. */
export const poTotalsAtRate = (items: Line[], taxRatePct: unknown) =>
    poTotals(items, 0, goodsOf(items) * (num(taxRatePct) / 100));

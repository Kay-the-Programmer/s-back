/**
 * What an item IS, and the rules that follow from it.
 *
 * A shop that is also a restaurant and a lodge sells different things through
 * one catalogue. Before this module the difference was inferred from side
 * effects: a room night was "a product some room happens to point at", a dish
 * was "a product with stock counting off", and every screen re-derived it with
 * its own EXISTS. That let a room night be repriced, stock-adjusted or deleted
 * from Inventory, rung up at the till with no booking, and a dish be adjusted
 * to a stock count nobody can count.
 *
 * Every product now declares one kind, and this table is the ONE place the
 * consequences are written down. The web mirrors it in `utils/itemKind.ts`.
 *
 *   stock          counted goods sold as they are: a bottle of beer, a bar of
 *                  soap. Bought on purchase orders, stock-taken, reordered,
 *                  valued; its cost leaves Inventory when it sells.
 *   made_to_order  made when ordered: a plate of food, a cocktail, a haircut.
 *                  Nothing to count, so no purchase orders, no stock take, no
 *                  value. Its cost price is an optional PLATE COST — an
 *                  estimate for margin reports, never posted to the books,
 *                  because the real cost arrives as kitchen purchases.
 *   ingredient     kitchen stock: flour, chicken, cooking oil. Counted and
 *                  bought like stock, but never sold at the till and never on
 *                  a menu. What a stock count finds missing was COOKED, so it
 *                  goes to Kitchen Cost (cost of sales), not to stock loss.
 *   room           a night in a room type. Owned by the Rooms app: created,
 *                  priced and retired there, sold only through a booking,
 *                  never counted, never on a menu, no cost; its income is
 *                  always Room Revenue.
 *
 * "On the menu" is NOT a kind. A bottled beer on the bar menu is still stock
 * and still counted; the menu is a placement (`categories.on_menu`).
 */

export type ItemKind = 'stock' | 'made_to_order' | 'ingredient' | 'room';

export const ITEM_KINDS: readonly ItemKind[] = ['stock', 'made_to_order', 'ingredient', 'room'];

export interface ItemKindRules {
    /** Holds a stock count that sales or kitchen use take down and receipts put up. */
    counted: boolean;
    /** May appear on a purchase order. */
    purchasable: boolean;
    /** May be adjusted and stock-taken. */
    stockAdjustable: boolean;
    /** Its cost of sale comes out of Inventory when it is sold. */
    postsCostOfSale: boolean;
    /** May reach a customer's menu or a table code. */
    menuable: boolean;
    /** May be rung up at the till on its own. */
    sellsFreely: boolean;
    /** May be sold at all (rooms only through a booking). */
    sellable: boolean;
    /** Created and edited through /products (rooms belong to the Rooms app). */
    catalogEditable: boolean;
}

export const ITEM_KIND_RULES: Record<ItemKind, ItemKindRules> = {
    stock: {
        counted: true, purchasable: true, stockAdjustable: true, postsCostOfSale: true,
        menuable: true, sellsFreely: true, sellable: true, catalogEditable: true,
    },
    made_to_order: {
        counted: false, purchasable: false, stockAdjustable: false, postsCostOfSale: false,
        menuable: true, sellsFreely: true, sellable: true, catalogEditable: true,
    },
    ingredient: {
        counted: true, purchasable: true, stockAdjustable: true, postsCostOfSale: false,
        menuable: false, sellsFreely: false, sellable: false, catalogEditable: true,
    },
    room: {
        counted: false, purchasable: false, stockAdjustable: false, postsCostOfSale: false,
        menuable: false, sellsFreely: false, sellable: true, catalogEditable: false,
    },
};

/** The kinds whose stock count is real (sold or consumed, bought, counted). */
export const COUNTED_KINDS: readonly ItemKind[] = ['stock', 'ingredient'];

/**
 * Read a kind a client sent. Accepts the friendly words a form or an import
 * might use. Returns null for "not said" (keep what the product already is)
 * and undefined for "said something we do not know" (refuse, never guess).
 */
export const parseItemKind = (raw: unknown): ItemKind | null | undefined => {
    if (raw === undefined || raw === null || raw === '') return null;
    const s = String(raw).trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (['stock', 'counted', 'goods', 'stock_item'].includes(s)) return 'stock';
    if (['made_to_order', 'madetoorder', 'dish', 'service', 'prepared'].includes(s)) return 'made_to_order';
    if (['ingredient', 'kitchen_stock', 'raw_material'].includes(s)) return 'ingredient';
    if (['room', 'room_night'].includes(s)) return 'room';
    return undefined;
};

/**
 * The kind of a product row, however it is spelled. Rows carry `item_kind`
 * once the schema pass has run; the fallback is for anything older.
 */
export const kindOf = (row: any): ItemKind => {
    const k = row?.item_kind ?? row?.itemKind;
    if (k === 'stock' || k === 'made_to_order' || k === 'ingredient' || k === 'room') return k;
    return (row?.track_stock ?? row?.trackStock) === false ? 'made_to_order' : 'stock';
};

export const rulesFor = (kind: ItemKind): ItemKindRules => ITEM_KIND_RULES[kind];

/** Does the stock count of this kind move? (track_stock is kept equal to this.) */
export const isCounted = (kind: ItemKind): boolean => ITEM_KIND_RULES[kind].counted;

/**
 * The refusals, in one place so every endpoint says the same thing.
 * `status` is the HTTP status; `code` is what a client branches on.
 */
export const KIND_ERRORS = {
    roomManaged: (name: string) => ({
        status: 409,
        code: 'ROOM_MANAGED_IN_ROOMS',
        message: `"${name}" is a room. Rooms are priced, changed and retired in the Rooms app.`,
    }),
    roomNotCreatable: () => ({
        status: 400,
        code: 'ROOM_MANAGED_IN_ROOMS',
        message: 'Rooms are added in the Rooms app, not as products.',
    }),
    notCounted: (name: string, kind: ItemKind) => ({
        status: 409,
        code: 'ITEM_NOT_COUNTED',
        message: kind === 'room'
            ? `"${name}" is a room. Rooms have no stock to count or adjust.`
            : `"${name}" is made to order, so it has no stock to count or adjust. Mark it sold out for the night instead.`,
    }),
    notPurchasable: (name: string, kind: ItemKind) => ({
        status: 409,
        code: 'ITEM_NOT_PURCHASABLE',
        message: kind === 'room'
            ? `"${name}" is a room and cannot be bought on a purchase order.`
            : `"${name}" is made to order, so there is nothing to buy. Buy what goes into it as ingredients, or record the spend as a kitchen expense.`,
    }),
    notSellable: (name: string) => ({
        status: 409,
        code: 'ITEM_NOT_SELLABLE',
        message: `"${name}" is an ingredient — kitchen stock that is cooked, not sold. Sell the dish it goes into, or change it to a stock item if you sell it as it is.`,
    }),
    kindHasStock: (name: string, stock: number) => ({
        status: 409,
        code: 'KIND_CHANGE_HAS_STOCK',
        message: `"${name}" still has ${stock} in stock. Sell it or write it off first, then switch it to made to order — otherwise that stock's value would vanish from your records.`,
    }),
    unknownKind: (raw: unknown) => ({
        status: 400,
        code: 'UNKNOWN_ITEM_KIND',
        message: `"${String(raw)}" is not a kind of item. Use stock, made to order or ingredient.`,
    }),
    roomNeedsBooking: (name: string) => ({
        status: 409,
        code: 'ROOM_NEEDS_BOOKING',
        message: `"${name}" is a room night. Sell it through a booking in the Rooms app so the night is held and the room shows as occupied.`,
    }),
};

export type KindError = { status: number; code: string; message: string };

export const sendKindError = (res: { status: (n: number) => { json: (b: any) => any } }, err: KindError) =>
    res.status(err.status).json({ message: err.message, code: err.code });

/**
 * Work out the kind a create or update should leave a product with.
 *
 * `itemKind` wins. A client that only knows the older `trackStock` switch (the
 * Windows and Android tills, an offline replay, the Menu app's toggle) still
 * gets a consistent answer: off means made to order, on means stock — except
 * that an ingredient switched "on" stays an ingredient. With neither, the
 * product keeps what it is.
 */
export const resolveKind = (
    body: any,
    current: ItemKind | null,
): { kind: ItemKind } | { error: KindError } => {
    const rawKind = body?.itemKind ?? body?.item_kind;
    const parsed = parseItemKind(rawKind);
    if (parsed === undefined) return { error: KIND_ERRORS.unknownKind(rawKind) };
    if (parsed) return { kind: parsed };

    const rawTrack = body?.trackStock ?? body?.track_stock;
    if (rawTrack !== undefined && rawTrack !== null && rawTrack !== '') {
        const s = String(rawTrack).trim().toLowerCase();
        const off = rawTrack === false || ['false', '0', 'no', 'off'].includes(s);
        if (off) return { kind: current === 'room' ? 'room' : 'made_to_order' };
        if (current === 'ingredient' || current === 'room') return { kind: current };
        return { kind: 'stock' };
    }
    return { kind: current ?? 'stock' };
};

/**
 * The two calls ZRA requires AFTER a sale, and why they are not optional.
 *
 * The specification's entry for `/trnsSales/saveSales` names them in its own
 * Dependency note: "After completing a sale, it's important to update the
 * inventory to reflect the correct levels of the items sold. This involves
 * using the 'Save Stock Items' endpoint to show stock movements. Following
 * this, the 'Stock Master' endpoint should be called to update the stock
 * quantities based on the sales recorded."
 *
 * So an invoice filed on its own is accepted, and leaves the shop's stock
 * position at ZRA frozen at whatever it last said. ZRA reports on that
 * position. A shop whose declared stock never moves while its declared sales
 * do is a shop with a question coming.
 *
 * These are follow-ups rather than filings of their own: the invoice is the
 * compliance artefact and the thing a customer walks out with. If a stock call
 * fails the sale stays filed and the failure is recorded against it, because
 * un-filing a receipt that has already been printed would be a lie in the
 * other direction.
 *
 * ── `sarNo` ──
 * The Stock Accounting Record Number is the shop's own sequence, not ZRA's,
 * and it has to be stable: a filing rebuilt on retry must reuse the number it
 * was allotted rather than burning the next one and leaving a hole in the
 * series. So it is allocated once, from the store's ZRA configuration, and
 * kept on the filing.
 */

import db from '../../db_client';
import {
    BUCKET_BY_CODE, DEFAULT_PACKAGING, DEFAULT_UNIT, REGISTRATION_TYPE_MANUAL,
    STOCK_TYPES, ZRA_ENDPOINTS, cut,
} from './codes';

/** One post the till makes after the invoice has gone through. */
export interface FollowUp {
    path: string;
    body: Record<string, unknown>;
}

/**
 * The next Stock Accounting Record Number for a shop.
 *
 * One statement, so two tills checking out at the same moment cannot be handed
 * the same number.
 */
export const nextSarNo = async (storeId: string): Promise<number> => {
    const { rows } = await db.query(
        `UPDATE zra_config SET next_sar_no = COALESCE(next_sar_no, 0) + 1, updated_at = NOW()
          WHERE store_id = $1
      RETURNING next_sar_no`,
        [storeId],
    );
    return Number(rows[0]?.next_sar_no) || 1;
};

/**
 * The stock movement, built from the invoice body we already assembled.
 *
 * Deliberately derived from the sale's own `itemList` rather than re-read from
 * the sale: the two have to describe the same goods at the same values, and
 * the surest way to guarantee that is to have one of them be the source of the
 * other. Note that the stock item list uses `taxblAmt` / `taxAmt` / `vatCatCd`
 * — NOT the sale item list's `vatTaxblAmt` / `vatAmt`. Same money, different
 * field names, as the specification's own two samples show.
 */
export const buildStockItems = (
    saleBody: Record<string, unknown>,
    opts: { sarNo: number; isRefund?: boolean },
): Record<string, unknown> => {
    const items = Array.isArray(saleBody.itemList) ? (saleBody.itemList as any[]) : [];

    return {
        tpin: saleBody.tpin,
        bhfId: saleBody.bhfId,
        sarNo: opts.sarNo,
        orgSarNo: 0,
        regTyCd: REGISTRATION_TYPE_MANUAL,
        custTpin: saleBody.custTpin ?? null,
        custNm: saleBody.custNm ?? null,
        custBhfId: null,
        // Goods leaving on a sale, or coming back on a return. Filing a return
        // as an outgoing sale would take the stock out of ZRA's books twice.
        sarTyCd: opts.isRefund ? STOCK_TYPES.RETURN_IN : STOCK_TYPES.SALE,
        ocrnDt: saleBody.salesDt,
        totItemCnt: items.length,
        totTaxblAmt: saleBody.totTaxblAmt,
        totTaxAmt: saleBody.totTaxAmt,
        totAmt: saleBody.totAmt,
        remark: null,
        regrId: saleBody.regrId,
        regrNm: saleBody.regrNm,
        modrId: saleBody.modrId,
        modrNm: saleBody.modrNm,
        itemList: items.map((item: any) => {
            const code = item.vatCatCd || item.tlCatCd || item.iplCatCd || item.exciseTxCatCd;
            const bucket = code ? BUCKET_BY_CODE[String(code)] : undefined;
            const family = bucket?.family;
            const taxblAmt = family === 'tl' ? item.tlTaxblAmt
                : family === 'ipl' ? item.iplTaxblAmt
                : family === 'excise' ? item.exciseTaxblAmt
                : item.vatTaxblAmt;
            const taxAmt = family === 'tl' ? item.tlAmt
                : family === 'ipl' ? item.iplAmt
                : family === 'excise' ? item.exciseTxAmt
                : item.vatAmt;
            return {
                itemSeq: item.itemSeq,
                itemCd: item.itemCd,
                itemClsCd: item.itemClsCd,
                itemNm: item.itemNm,
                pkgUnitCd: item.pkgUnitCd || DEFAULT_PACKAGING,
                qtyUnitCd: item.qtyUnitCd || DEFAULT_UNIT,
                qty: item.qty,
                prc: item.prc,
                splyAmt: item.splyAmt,
                taxblAmt,
                vatCatCd: item.vatCatCd,
                taxAmt,
                totAmt: item.totAmt,
            };
        }),
    };
};

/**
 * The resulting stock levels.
 *
 * Read from the catalogue AFTER the sale committed, so these are the numbers
 * actually on the shelf rather than a subtraction we did ourselves. Untracked
 * lines — a room night, a made-to-order dish — are left out: they have no
 * stock level to report and sending 0 for them would declare the shop out of
 * something it never counted.
 */
export const buildStockMaster = async (
    storeId: string,
    saleBody: Record<string, unknown>,
    productIds: string[],
): Promise<Record<string, unknown> | null> => {
    if (!productIds.length) return null;

    const { rows } = await db.query(
        `SELECT id, stock FROM products
          WHERE store_id = $1 AND id = ANY($2::text[]) AND track_stock = TRUE`,
        [storeId, productIds],
    );
    if (!rows.length) return null;

    return {
        tpin: saleBody.tpin,
        bhfId: saleBody.bhfId,
        regrId: saleBody.regrId,
        regrNm: saleBody.regrNm,
        modrId: saleBody.modrId,
        modrNm: saleBody.modrNm,
        stockItemList: rows.map((r: any) => ({
            itemCd: cut(r.id, 100),
            rsdQty: Number(r.stock) || 0,
        })),
    };
};

/** Both of them, in the order the spec says to call them. */
export const buildFollowUps = async (
    storeId: string,
    saleBody: Record<string, unknown>,
    opts: { sarNo: number; isRefund?: boolean; productIds: string[] },
): Promise<FollowUp[]> => {
    const followUps: FollowUp[] = [
        { path: ZRA_ENDPOINTS.saveStockItems, body: buildStockItems(saleBody, opts) },
    ];
    const master = await buildStockMaster(storeId, saleBody, opts.productIds);
    if (master) followUps.push({ path: ZRA_ENDPOINTS.saveStockMaster, body: master });
    return followUps;
};

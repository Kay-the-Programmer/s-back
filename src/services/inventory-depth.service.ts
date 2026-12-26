/**
 * Batches and expiry dates.
 *
 * `products.stock` stays the one authority on how many a shop has: the till,
 * stock counts, reports and the books all read it. Batches are a layer on
 * top that says WHICH of those units expire when. Three rules keep the layer
 * honest without making every stock-changing path aware of it:
 *
 *   1. Goods in (purchase orders, transfers, labelling stock already on the
 *      shelf) create a batch.
 *   2. Goods out by sale take from the batch that expires first (FEFO), the
 *      way a pharmacist picks from the shelf.
 *   3. Anything else that lowers stock (a count, damage, an edit) is caught
 *      up lazily: `trimToStock` drops the excess from the earliest-expiring
 *      batches whenever batches are read, so they never claim more units than
 *      the shop has.
 *
 * `products.expiry_date` is kept equal to the earliest open batch's expiry, so
 * the assistant's expiry rule, the product list and the Windows and Android
 * apps all show the date with no change of their own.
 */
import db from '../db_client';
import { generateId } from '../utils/helpers';

type Q = { query: (text: string, params?: any[]) => Promise<any> };

const n = (v: any) => Number(v) || 0;
const r2 = (v: number) => Math.round(v * 100) / 100;
const r3 = (v: number) => Math.round(v * 1000) / 1000;

/** Refresh products.expiry_date from the open batches. */
export const syncProductExpiry = async (client: Q, storeId: string, productId: string) => {
    await client.query(
        `UPDATE products SET expiry_date = (
             SELECT MIN(expiry_date) FROM product_batches
              WHERE store_id = $1 AND product_id = $2 AND qty_remaining > 0 AND expiry_date IS NOT NULL)
          WHERE id = $2 AND store_id = $1 AND tracks_expiry`,
        [storeId, productId],
    );
};

export const addBatch = async (client: Q, b: {
    storeId: string; productId: string; quantity: number;
    batchNo?: string | null; expiryDate?: string | null; unitCost?: number | null;
    source: 'manual' | 'purchase_order' | 'transfer' | 'opening'; sourceId?: string | null;
}) => {
    const qty = r3(n(b.quantity));
    if (!(qty > 0)) return null;
    // A batch with neither a number nor a date tells nobody anything.
    if (!b.batchNo && !b.expiryDate) return null;
    const id = generateId('batch');
    await client.query(
        `INSERT INTO product_batches (id, store_id, product_id, batch_no, expiry_date, qty_received, qty_remaining, unit_cost, source, source_id)
         VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9)`,
        [id, b.storeId, b.productId, b.batchNo || null, b.expiryDate || null, qty, b.unitCost ?? null, b.source, b.sourceId ?? null],
    );
    // Recording a batch is what switches expiry tracking on for a product.
    await client.query(`UPDATE products SET tracks_expiry = TRUE WHERE id = $1 AND store_id = $2 AND NOT tracks_expiry`, [b.productId, b.storeId]);
    await syncProductExpiry(client, b.storeId, b.productId);
    return id;
};

/**
 * Take `quantity` out of the batches, soonest expiry first (undated last,
 * then oldest received). Returns what was taken from which batch, which a
 * transfer carries to the other shop. Taking more than is batched is fine:
 * the rest was simply unbatched stock.
 */
export const consumeFefo = async (client: Q, storeId: string, productId: string, quantity: number) => {
    let left = r3(n(quantity));
    const taken: { batchId: string; batchNo: string | null; expiryDate: string | null; quantity: number }[] = [];
    if (!(left > 0)) return taken;
    const { rows } = await client.query(
        `SELECT id, batch_no, expiry_date, qty_remaining FROM product_batches
          WHERE store_id = $1 AND product_id = $2 AND qty_remaining > 0
          ORDER BY expiry_date ASC NULLS LAST, received_at ASC, id
          FOR UPDATE`,
        [storeId, productId],
    );
    if (!rows.length) return taken;
    for (const row of rows) {
        if (left <= 0) break;
        const take = Math.min(left, n(row.qty_remaining));
        await client.query(`UPDATE product_batches SET qty_remaining = qty_remaining - $1 WHERE id = $2`, [take, row.id]);
        taken.push({
            batchId: row.id, batchNo: row.batch_no,
            expiryDate: row.expiry_date ? new Date(row.expiry_date).toISOString().slice(0, 10) : null,
            quantity: r3(take),
        });
        left = r3(left - take);
    }
    await syncProductExpiry(client, storeId, productId);
    return taken;
};

/** Remember which batches a sale took, so goods that come back can go home. */
export const recordBatchUse = async (
    client: Q, storeId: string, saleId: string, productId: string, taken: { batchId: string; quantity: number }[],
) => {
    for (const t of taken) {
        await client.query(
            `INSERT INTO sale_batch_uses (store_id, sale_id, product_id, batch_id, quantity) VALUES ($1, $2, $3, $4, $5)`,
            [storeId, saleId, productId, t.batchId, t.quantity],
        );
    }
};

/**
 * Put returned or cancelled goods back into the batches the sale took them
 * from, soonest expiry first. Nobody at the counter says which batch a bottle
 * came from, and guessing the earliest means it is checked soonest.
 *
 * They used to come back to the stock count only, so the shop held units that
 * no expiry date covered and nothing warned about.
 */
export const restoreBatches = async (client: Q, storeId: string, saleId: string, productId: string, quantity: number) => {
    let left = r3(n(quantity));
    if (!(left > 0)) return;
    const { rows } = await client.query(
        `SELECT u.id, u.batch_id, u.quantity - u.restored AS open
           FROM sale_batch_uses u JOIN product_batches b ON b.id = u.batch_id AND b.store_id = u.store_id
          WHERE u.store_id = $1 AND u.sale_id = $2 AND u.product_id = $3 AND u.quantity > u.restored
          ORDER BY b.expiry_date ASC NULLS LAST, b.received_at ASC, u.id
            FOR UPDATE`,
        [storeId, saleId, productId],
    );
    if (!rows.length) return;
    for (const row of rows) {
        if (left <= 0) break;
        const back = Math.min(left, n(row.open));
        await client.query('UPDATE product_batches SET qty_remaining = qty_remaining + $1 WHERE id = $2', [back, row.batch_id]);
        await client.query('UPDATE sale_batch_uses SET restored = restored + $1 WHERE id = $2', [back, row.id]);
        left = r3(left - back);
    }
    await syncProductExpiry(client, storeId, productId);
};

/** Rule 3: never let batches hold more units than the shop has. */
export const trimToStock = async (client: Q, storeId: string, productId: string) => {
    const { rows } = await client.query(
        `SELECT p.stock, COALESCE(SUM(b.qty_remaining), 0) AS batched
           FROM products p LEFT JOIN product_batches b
             ON b.product_id = p.id AND b.store_id = p.store_id AND b.qty_remaining > 0
          WHERE p.id = $1 AND p.store_id = $2 GROUP BY p.stock`,
        [productId, storeId],
    );
    if (!rows.length) return;
    const excess = r3(n(rows[0].batched) - Math.max(0, n(rows[0].stock)));
    if (excess > 0) await consumeFefo(client, storeId, productId, excess);
};

/** Batches still on the shelf that expire within `days`, or already have. */
export const expiringBatches = async (storeId: string, days: number) => {
    // Catch the batches up with counts and edits before reporting them.
    const owners = await db.query(
        `SELECT DISTINCT product_id FROM product_batches WHERE store_id = $1 AND qty_remaining > 0 AND expiry_date <= CURRENT_DATE + $2::int`, [storeId, days]);
    for (const r of owners.rows) await trimToStock(db, storeId, r.product_id);
    const { rows } = await db.query(
        `SELECT b.id, b.product_id, p.name, p.sku, b.batch_no, b.expiry_date, b.qty_remaining,
                COALESCE(b.unit_cost, p.cost_price, 0) AS unit_cost, p.price,
                (b.expiry_date - CURRENT_DATE) AS days_left
           FROM product_batches b JOIN products p ON p.id = b.product_id AND p.store_id = b.store_id
          WHERE b.store_id = $1 AND b.qty_remaining > 0 AND b.expiry_date IS NOT NULL
            AND b.expiry_date <= CURRENT_DATE + $2::int
          ORDER BY b.expiry_date, p.name`, [storeId, days]);
    return rows.map((r: any) => ({
        batchId: r.id, productId: r.product_id, name: r.name, sku: r.sku, batchNo: r.batch_no,
        expiryDate: new Date(r.expiry_date).toISOString().slice(0, 10), daysLeft: n(r.days_left), quantity: n(r.qty_remaining),
        valueAtCost: r2(n(r.qty_remaining) * n(r.unit_cost)), valueAtPrice: r2(n(r.qty_remaining) * n(r.price)),
    }));
};

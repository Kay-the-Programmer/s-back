import express from 'express';
import db from '../db_client';
import { generateId, toCamelCase } from '../utils/helpers';
import { auditService } from '../services/audit.service';
import { accountingService } from '../services/accounting.service';
import { addBatch, consumeFefo, syncProductExpiry, trimToStock } from '../services/inventory-depth.service';

const n = (v: any) => Number(v) || 0;
const r2 = (v: number) => Math.round(v * 100) / 100;
const r3 = (v: number) => Math.round(v * 1000) / 1000;
const storeOf = (req: express.Request) => (req as any).tenant?.storeId || req.user?.currentStoreId;
const isoDate = (v: any): string | null => {
    if (!v) return null;
    const s = String(v).slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) ? s : null;
};
const dateOut = (v: any) => (v ? new Date(v).toISOString().slice(0, 10) : null);

const withTx = async <T>(fn: (c: any) => Promise<T>): Promise<T> => {
    const client = await (db as any)._pool.connect();
    try {
        await client.query('BEGIN');
        const out = await fn(client);
        await client.query('COMMIT');
        return out;
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
    } finally {
        client.release();
    }
};

class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }
const fail = (res: express.Response, e: any, what: string) => {
    if (e instanceof HttpError) return res.status(e.status).json({ message: e.message });
    console.error(`[inventory-depth] ${what}:`, e);
    return res.status(500).json({ message: `Could not ${what}.` });
};

// ═══════════════════════════════ Variants ═══════════════════════════════

/** Every combination of the option values: {Size:[S,M], Colour:[Red]} → [{Size:S,Colour:Red},{Size:M,Colour:Red}]. */
export const combinations = (options: Record<string, string[]>): Record<string, string>[] => {
    const keys = Object.keys(options).filter(k => (options[k] || []).length);
    let out: Record<string, string>[] = [{}];
    for (const k of keys) {
        const next: Record<string, string>[] = [];
        for (const base of out) for (const v of options[k]) next.push({ ...base, [k]: v });
        out = next;
    }
    return keys.length ? out : [];
};

const cleanOptions = (raw: any): Record<string, string[]> => {
    const out: Record<string, string[]> = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const [k, vs] of Object.entries(raw)) {
        const key = String(k).trim().slice(0, 30);
        const vals = [...new Set((Array.isArray(vs) ? vs : String(vs).split(','))
            .map(v => String(v).trim().slice(0, 30)).filter(Boolean))];
        if (key && vals.length) out[key] = vals;
    }
    return out;
};

const skuPart = (v: string) => v.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 4) || 'X';

/**
 * POST /inventory/variants
 * Make a product come in sizes/colours. Each combination becomes its own
 * product (own SKU, price, stock, barcode), grouped by `variant_group_id`.
 * Body: { name, options: { Size: ['S','M'], Colour: ['Red'] }, price, costPrice?,
 *         skuBase?, categoryId?, groupId? (add combinations to an existing group) }
 * Combinations that already exist in the group are skipped, so adding "XL"
 * later creates only the new rows.
 */
export const createVariants = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    const options = cleanOptions(req.body?.options);
    const combos = combinations(options);
    if (!combos.length) return res.status(400).json({ message: 'Add at least one option with values, such as Size: S, M, L.' });
    if (combos.length > 100) return res.status(400).json({ message: `That makes ${combos.length} products. Keep it to 100 or fewer.` });
    try {
        const out = await withTx(async c => {
            let groupId = req.body?.groupId ? String(req.body.groupId) : null;
            let name = String(req.body?.name || '').trim();
            let price = n(req.body?.price);
            let cost = req.body?.costPrice != null ? n(req.body.costPrice) : null;
            let categoryId = req.body?.categoryId || null;
            let skuBase = String(req.body?.skuBase || '').trim();
            const existing = new Set<string>();
            if (groupId) {
                const g = await c.query(
                    `SELECT variant_group_name, variant_options, price, cost_price, category_id, sku FROM products
                      WHERE store_id = $1 AND variant_group_id = $2`, [storeId, groupId]);
                if (!g.rowCount) throw new HttpError(404, 'That product group was not found.');
                name = name || g.rows[0].variant_group_name;
                price = price || n(g.rows[0].price);
                cost = cost ?? (g.rows[0].cost_price != null ? n(g.rows[0].cost_price) : null);
                categoryId = categoryId || g.rows[0].category_id;
                skuBase = skuBase || String(g.rows[0].sku).split('-')[0];
                for (const row of g.rows) existing.add(JSON.stringify(row.variant_options || {}));
            } else {
                groupId = generateId('vgrp');
            }
            if (!name) throw new HttpError(400, 'Give the product a name.');
            if (!(price > 0)) throw new HttpError(400, 'Give the product a selling price.');
            skuBase = skuBase || skuPart(name) + String(Date.now()).slice(-4);

            const created: any[] = [];
            for (const combo of combos) {
                const ordered = Object.fromEntries(Object.keys(options).map(k => [k, combo[k]]));
                if (existing.has(JSON.stringify(ordered))) continue;
                const label = Object.values(ordered).join(' / ');
                const id = generateId('prod');
                const sku = `${skuBase}-${Object.values(ordered).map(skuPart).join('-')}`;
                const { rows } = await c.query(
                    `INSERT INTO products (id, name, sku, price, cost_price, stock, unit_of_measure, status, store_id, category_id,
                                           variant_group_id, variant_group_name, variant_options, variants)
                     VALUES ($1,$2,$3,$4,$5,0,'unit','active',$6,$7,$8,$9,$10,'[]') RETURNING *`,
                    [id, `${name} — ${label}`, sku, price, cost, storeId, categoryId, groupId, name, JSON.stringify(ordered)],
                );
                created.push(toCamelCase(rows[0]));
            }
            return { groupId, created };
        });
        auditService.log(req.user!, 'Variants Created', `${out.created.length} × ${req.body?.name || out.groupId}`);
        res.status(201).json(out);
    } catch (e) { fail(res, e, 'create the variants'); }
};

/** GET /inventory/variants/:groupId — the products in one group. */
export const listVariants = async (req: express.Request, res: express.Response) => {
    const { rows } = await db.query(
        `SELECT * FROM products WHERE store_id = $1 AND variant_group_id = $2 ORDER BY name`, [storeOf(req), req.params.groupId]);
    res.json(rows.map(toCamelCase));
};

/**
 * PATCH /inventory/variants/:groupId — change the price (and/or cost) of every
 * size in one go, which is what a shop does far more often than pricing sizes apart.
 */
export const updateVariantGroup = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    const sets: string[] = []; const vals: any[] = [storeId, req.params.groupId];
    if (req.body?.price != null) { if (!(n(req.body.price) > 0)) return res.status(400).json({ message: 'Price must be above zero.' }); vals.push(n(req.body.price)); sets.push(`price = $${vals.length}`); }
    if (req.body?.costPrice != null) { vals.push(n(req.body.costPrice)); sets.push(`cost_price = $${vals.length}`); }
    if (req.body?.name) {
        const nm = String(req.body.name).trim();
        vals.push(nm); sets.push(`variant_group_name = $${vals.length}`);
        sets.push(`name = $${vals.length} || ' — ' || (SELECT string_agg(value, ' / ') FROM jsonb_each_text(COALESCE(variant_options, '{}'::jsonb)))`);
    }
    if (!sets.length) return res.status(400).json({ message: 'Nothing to change.' });
    const { rowCount } = await db.query(`UPDATE products SET ${sets.join(', ')} WHERE store_id = $1 AND variant_group_id = $2`, vals);
    res.json({ updated: rowCount });
};

// ═══════════════════════════ Batches and expiry ═══════════════════════════

/** GET /inventory/batches?productId= — open batches for a product. */
export const listBatches = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    const productId = String(req.query.productId || '');
    if (!productId) return res.status(400).json({ message: 'productId is required.' });
    await trimToStock(db as any, storeId, productId);
    const p = await db.query(`SELECT stock FROM products WHERE id = $1 AND store_id = $2`, [productId, storeId]);
    const { rows } = await db.query(
        `SELECT * FROM product_batches WHERE store_id = $1 AND product_id = $2 AND qty_remaining > 0
          ORDER BY expiry_date ASC NULLS LAST, received_at`, [storeId, productId]);
    const batched = rows.reduce((s: number, r: any) => s + n(r.qty_remaining), 0);
    res.json({
        batches: rows.map((r: any) => ({ ...toCamelCase(r), expiryDate: dateOut(r.expiry_date), qtyRemaining: n(r.qty_remaining), qtyReceived: n(r.qty_received) })),
        unbatched: r3(Math.max(0, n(p.rows[0]?.stock) - batched)),
    });
};

/**
 * POST /inventory/batches { productId, quantity, batchNo?, expiryDate? }
 * Label stock already on the shelf with its batch and expiry. It does not add
 * stock: new goods come in through purchase orders (which take a batch and
 * expiry per line) or transfers, so the books stay right.
 */
export const labelBatch = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    const productId = String(req.body?.productId || '');
    const quantity = r3(n(req.body?.quantity));
    const expiryDate = isoDate(req.body?.expiryDate);
    const batchNo = req.body?.batchNo ? String(req.body.batchNo).trim().slice(0, 60) : null;
    if (!productId || !(quantity > 0)) return res.status(400).json({ message: 'Say which product and how many units.' });
    if (!expiryDate && !batchNo) return res.status(400).json({ message: 'Give an expiry date or a batch number.' });
    try {
        const id = await withTx(async c => {
            await trimToStock(c, storeId, productId);
            const { rows } = await c.query(
                `SELECT p.stock, p.cost_price, COALESCE((SELECT SUM(qty_remaining) FROM product_batches b
                        WHERE b.product_id = p.id AND b.store_id = p.store_id AND b.qty_remaining > 0), 0) AS batched
                   FROM products p WHERE p.id = $1 AND p.store_id = $2 FOR UPDATE`, [productId, storeId]);
            if (!rows.length) throw new HttpError(404, 'Product not found.');
            const free = r3(n(rows[0].stock) - n(rows[0].batched));
            if (quantity > free) {
                throw new HttpError(409, free > 0
                    ? `Only ${free} unit${free === 1 ? '' : 's'} on the shelf are not in a batch yet.`
                    : 'All the stock on the shelf is already in a batch. New stock comes in through a purchase order.');
            }
            return addBatch(c, { storeId, productId, quantity, batchNo, expiryDate, unitCost: n(rows[0].cost_price), source: 'opening' });
        });
        res.status(201).json({ id });
    } catch (e) { fail(res, e, 'record the batch'); }
};

/** GET /inventory/expiring?days=30 — what expires soon or already has, with its value at cost. */
export const listExpiring = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    const days = Math.min(365, Math.max(0, Math.floor(n(req.query.days) || 30)));
    // Catch the batches up with counts and edits before reporting them.
    const owners = await db.query(
        `SELECT DISTINCT product_id FROM product_batches WHERE store_id = $1 AND qty_remaining > 0 AND expiry_date <= CURRENT_DATE + $2::int`, [storeId, days]);
    for (const r of owners.rows) await trimToStock(db as any, storeId, r.product_id);
    const { rows } = await db.query(
        `SELECT b.id, b.product_id, p.name, p.sku, b.batch_no, b.expiry_date, b.qty_remaining,
                COALESCE(b.unit_cost, p.cost_price, 0) AS unit_cost, p.price,
                (b.expiry_date - CURRENT_DATE) AS days_left
           FROM product_batches b JOIN products p ON p.id = b.product_id AND p.store_id = b.store_id
          WHERE b.store_id = $1 AND b.qty_remaining > 0 AND b.expiry_date IS NOT NULL
            AND b.expiry_date <= CURRENT_DATE + $2::int
          ORDER BY b.expiry_date, p.name`, [storeId, days]);
    const items = rows.map((r: any) => ({
        batchId: r.id, productId: r.product_id, name: r.name, sku: r.sku, batchNo: r.batch_no,
        expiryDate: dateOut(r.expiry_date), daysLeft: n(r.days_left), quantity: n(r.qty_remaining),
        valueAtCost: r2(n(r.qty_remaining) * n(r.unit_cost)), valueAtPrice: r2(n(r.qty_remaining) * n(r.price)),
    }));
    res.json({
        days,
        expired: items.filter(i => i.daysLeft < 0),
        expiringSoon: items.filter(i => i.daysLeft >= 0),
        totalAtCost: r2(items.reduce((s, i) => s + i.valueAtCost, 0)),
    });
};

/**
 * POST /inventory/batches/:id/write-off — take an expired (or spoiled) batch
 * off the shelf: stock goes down, the loss is booked as an inventory
 * adjustment, and the batch is closed.
 */
export const writeOffBatch = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    try {
        const out = await withTx(async c => {
            const { rows } = await c.query(
                `SELECT b.*, p.name, p.cost_price FROM product_batches b JOIN products p ON p.id = b.product_id AND p.store_id = b.store_id
                  WHERE b.id = $1 AND b.store_id = $2 FOR UPDATE OF b`, [req.params.id, storeId]);
            if (!rows.length) throw new HttpError(404, 'Batch not found.');
            const b = rows[0];
            const qty = r3(n(b.qty_remaining));
            if (!(qty > 0)) throw new HttpError(409, 'This batch is already empty.');
            const stock = await c.query(
                `UPDATE products SET stock = GREATEST(0, stock - $1) WHERE id = $2 AND store_id = $3 RETURNING stock`,
                [qty, b.product_id, storeId]);
            await c.query(`UPDATE product_batches SET qty_remaining = 0, written_off_at = NOW() WHERE id = $1`, [b.id]);
            await syncProductExpiry(c, storeId, b.product_id);
            const value = r2(qty * n(b.unit_cost ?? b.cost_price));
            await accountingService.recordConsolidatedStockAdjustment(
                -value, `Expired stock written off: ${qty} × ${b.name}${b.batch_no ? ` (batch ${b.batch_no})` : ''}`, c, storeId, 'inventory_adjustment');
            return { name: b.name, quantity: qty, value, stock: n(stock.rows[0]?.stock) };
        });
        auditService.log(req.user!, 'Batch Written Off', `${out.quantity} × ${out.name} (K${out.value})`);
        res.json(out);
    } catch (e) { fail(res, e, 'write the batch off'); }
};

// ═══════════════════════════ Transfers between branches ═══════════════════════════

/** Shops this shop may send stock to: the same owner's other active shops. */
const siblingStores = async (q: any, storeId: string) => {
    const { rows } = await q.query(
        `SELECT s.id, s.name FROM stores s
          WHERE s.id <> $1 AND s.owner_id IS NOT NULL
            AND s.owner_id = (SELECT owner_id FROM stores WHERE id = $1)
            AND COALESCE(s.status, 'active') = 'active'
          ORDER BY s.name`, [storeId]);
    return rows as { id: string; name: string }[];
};

/** GET /inventory/transfers/destinations */
export const transferDestinations = async (req: express.Request, res: express.Response) => {
    res.json(await siblingStores(db, storeOf(req)));
};

const loadTransfer = async (q: any, id: string) => {
    const t = await q.query(
        `SELECT t.*, fs.name AS from_name, ts.name AS to_name FROM stock_transfers t
           JOIN stores fs ON fs.id = t.store_id JOIN stores ts ON ts.id = t.to_store_id WHERE t.id = $1`, [id]);
    if (!t.rowCount) return null;
    const items = await q.query(`SELECT * FROM stock_transfer_items WHERE transfer_id = $1 ORDER BY name`, [id]);
    const row = t.rows[0];
    return {
        id: row.id, fromStoreId: row.store_id, fromName: row.from_name, toStoreId: row.to_store_id, toName: row.to_name,
        status: row.status, note: row.note, createdAt: row.created_at, receivedAt: row.received_at,
        items: items.rows.map((i: any) => ({
            id: i.id, productId: i.product_id, name: i.name, sku: i.sku, quantity: n(i.quantity),
            receivedQuantity: i.received_quantity == null ? null : n(i.received_quantity),
            unitCost: n(i.unit_cost), batchNo: i.batch_no, expiryDate: dateOut(i.expiry_date),
        })),
    };
};

/** GET /inventory/transfers — sent from here and coming in here. */
export const listTransfers = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    const { rows } = await db.query(
        `SELECT id FROM stock_transfers WHERE store_id = $1 OR to_store_id = $1 ORDER BY created_at DESC LIMIT 100`, [storeId]);
    const all = [];
    for (const r of rows) all.push(await loadTransfer(db, r.id));
    res.json({
        incoming: all.filter(t => t!.toStoreId === storeId),
        outgoing: all.filter(t => t!.fromStoreId === storeId),
    });
};

/**
 * POST /inventory/transfers { toStoreId, note?, items: [{ productId, quantity }] }
 * Dispatch: stock leaves this shop now and is "in transit" until the other
 * shop receives it. Expiring stock travels with its batch numbers and dates.
 */
export const createTransfer = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    const toStoreId = String(req.body?.toStoreId || '');
    const lines = new Map<string, number>();
    for (const it of Array.isArray(req.body?.items) ? req.body.items : []) {
        const q = r3(n(it?.quantity));
        if (it?.productId && q > 0) lines.set(String(it.productId), r3((lines.get(String(it.productId)) || 0) + q));
    }
    if (!lines.size) return res.status(400).json({ message: 'Add at least one product and quantity.' });
    try {
        const id = await withTx(async c => {
            const dests = await siblingStores(c, storeId);
            if (!dests.some(d => d.id === toStoreId)) throw new HttpError(403, 'Stock can only be sent to another shop with the same owner.');
            const id = generateId('xfer');
            await c.query(
                `INSERT INTO stock_transfers (id, store_id, to_store_id, note, created_by) VALUES ($1,$2,$3,$4,$5)`,
                [id, storeId, toStoreId, req.body?.note ? String(req.body.note).slice(0, 500) : null, req.user?.id]);
            let value = 0;
            for (const [productId, qty] of lines) {
                const p = await c.query(
                    `UPDATE products SET stock = stock - $1 WHERE id = $2 AND store_id = $3 AND stock >= $1
                     RETURNING name, sku, cost_price`, [qty, productId, storeId]);
                if (!p.rowCount) {
                    const left = await c.query(`SELECT name, stock FROM products WHERE id = $1 AND store_id = $2`, [productId, storeId]);
                    throw new HttpError(409, left.rowCount
                        ? `${left.rows[0].name} has only ${n(left.rows[0].stock)} in stock.`
                        : 'A product on the transfer was not found in this shop.');
                }
                const { name, sku, cost_price } = p.rows[0];
                value += qty * n(cost_price);
                // One transfer line per batch, so the receiving shop gets the right dates.
                const taken = await consumeFefo(c, storeId, productId, qty);
                const batchedQty = taken.reduce((s, t) => s + t.quantity, 0);
                const parts = [...taken.map(t => ({ quantity: t.quantity, batchNo: t.batchNo, expiryDate: t.expiryDate }))];
                if (qty - batchedQty > 0.0005) parts.push({ quantity: r3(qty - batchedQty), batchNo: null, expiryDate: null });
                for (const part of parts) {
                    await c.query(
                        `INSERT INTO stock_transfer_items (id, transfer_id, store_id, product_id, name, sku, quantity, unit_cost, batch_no, expiry_date)
                         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
                        [generateId('xfi'), id, storeId, productId, name, sku, part.quantity, n(cost_price), part.batchNo, part.expiryDate]);
                }
            }
            await accountingService.recordConsolidatedStockAdjustment(
                -r2(value), `Stock sent to another branch (transfer ${id})`, c, storeId, 'owner_equity');
            return id;
        });
        auditService.log(req.user!, 'Stock Transfer Sent', `Transfer ${id} to ${toStoreId}`);
        res.status(201).json(await loadTransfer(db, id));
    } catch (e) { fail(res, e, 'send the transfer'); }
};

/**
 * POST /inventory/transfers/:id/receive { items?: [{ id, receivedQuantity }] }
 * Done in the RECEIVING shop. Without items, everything arrived as sent. A
 * line that arrives short records the shortfall; the missing units are not
 * put back in either shop — they were lost on the way, which is what the
 * two shops need to see.
 */
export const receiveTransfer = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    const counted = new Map<string, number>();
    for (const it of Array.isArray(req.body?.items) ? req.body.items : []) {
        if (it?.id != null) counted.set(String(it.id), Math.max(0, r3(n(it.receivedQuantity))));
    }
    try {
        await withTx(async c => {
            const t = await c.query(`SELECT * FROM stock_transfers WHERE id = $1 FOR UPDATE`, [req.params.id]);
            if (!t.rowCount || t.rows[0].to_store_id !== storeId) throw new HttpError(404, 'Transfer not found for this shop.');
            if (t.rows[0].status !== 'in_transit') throw new HttpError(409, `This transfer is already ${t.rows[0].status.replace('_', ' ')}.`);
            const items = await c.query(`SELECT * FROM stock_transfer_items WHERE transfer_id = $1`, [req.params.id]);
            let value = 0;
            for (const it of items.rows) {
                const got = counted.has(it.id) ? Math.min(counted.get(it.id)!, n(it.quantity)) : n(it.quantity);
                let toId: string | null = null;
                if (got > 0) {
                    const src = await c.query(`SELECT * FROM products WHERE id = $1 AND store_id = $2`, [it.product_id, it.store_id]);
                    const s = src.rows[0] || {};
                    const mine = await c.query(
                        `SELECT id FROM products WHERE store_id = $1 AND (LOWER(sku) = LOWER($2) OR LOWER(name) = LOWER($3))
                          ORDER BY CASE WHEN LOWER(sku) = LOWER($2) THEN 0 ELSE 1 END LIMIT 1`, [storeId, it.sku || '', it.name]);
                    if (mine.rowCount) {
                        toId = mine.rows[0].id;
                        // Weighted average cost, as for any goods in.
                        await c.query(
                            `UPDATE products SET cost_price = CASE WHEN stock + $1 > 0 AND stock > 0
                                     THEN ((stock * COALESCE(cost_price, 0)) + ($1 * $2)) / (stock + $1) ELSE $2 END,
                                    stock = stock + $1
                              WHERE id = $3 AND store_id = $4`, [got, n(it.unit_cost), toId, storeId]);
                    } else {
                        toId = generateId('prod');
                        await c.query(
                            `INSERT INTO products (id, name, sku, barcode, price, cost_price, stock, unit_of_measure, status, store_id,
                                                   carton_price, units_per_carton, tax_class, variant_group_id, variant_group_name, variant_options, tracks_expiry, variants,
                                                   wholesale_price, price_tiers, sell_packs)
                             VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE($8,'unit'),'active',$9,$10,$11,$12,$13,$14,$15,$16,'[]',$17,$18::jsonb,$19::jsonb)`,
                            [toId, it.name, it.sku || generateId('sku'), s.barcode ?? null, n(s.price) || n(it.unit_cost), n(it.unit_cost), got,
                             s.unit_of_measure ?? null, storeId, s.carton_price ?? null, s.units_per_carton ?? null, s.tax_class ?? 'standard',
                             s.variant_group_id ?? null, s.variant_group_name ?? null, s.variant_options ? JSON.stringify(s.variant_options) : null,
                             !!s.tracks_expiry, s.wholesale_price ?? null, JSON.stringify(s.price_tiers ?? []), JSON.stringify(s.sell_packs ?? [])]);
                    }
                    if (it.batch_no || it.expiry_date) {
                        await addBatch(c, { storeId, productId: toId!, quantity: got, batchNo: it.batch_no, expiryDate: dateOut(it.expiry_date),
                                            unitCost: n(it.unit_cost), source: 'transfer', sourceId: req.params.id });
                    }
                    value += got * n(it.unit_cost);
                }
                await c.query(`UPDATE stock_transfer_items SET received_quantity = $1, to_product_id = $2 WHERE id = $3`, [got, toId, it.id]);
            }
            await c.query(`UPDATE stock_transfers SET status = 'received', received_by = $1, received_at = NOW() WHERE id = $2`, [req.user?.id, req.params.id]);
            await accountingService.recordConsolidatedStockAdjustment(
                r2(value), `Stock received from another branch (transfer ${req.params.id})`, c, storeId, 'owner_equity');
        });
        auditService.log(req.user!, 'Stock Transfer Received', `Transfer ${req.params.id}`);
        res.json(await loadTransfer(db, req.params.id));
    } catch (e) { fail(res, e, 'receive the transfer'); }
};

/** POST /inventory/transfers/:id/cancel — by the SENDING shop, before it arrives: the stock comes back. */
export const cancelTransfer = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    try {
        await withTx(async c => {
            const t = await c.query(`SELECT * FROM stock_transfers WHERE id = $1 FOR UPDATE`, [req.params.id]);
            if (!t.rowCount || t.rows[0].store_id !== storeId) throw new HttpError(404, 'Transfer not found for this shop.');
            if (t.rows[0].status !== 'in_transit') throw new HttpError(409, `This transfer is already ${t.rows[0].status.replace('_', ' ')}.`);
            const items = await c.query(`SELECT * FROM stock_transfer_items WHERE transfer_id = $1`, [req.params.id]);
            let value = 0;
            for (const it of items.rows) {
                await c.query(`UPDATE products SET stock = stock + $1 WHERE id = $2 AND store_id = $3`, [n(it.quantity), it.product_id, storeId]);
                if (it.batch_no || it.expiry_date) {
                    await addBatch(c, { storeId, productId: it.product_id, quantity: n(it.quantity), batchNo: it.batch_no,
                                        expiryDate: dateOut(it.expiry_date), unitCost: n(it.unit_cost), source: 'transfer', sourceId: req.params.id });
                }
                value += n(it.quantity) * n(it.unit_cost);
            }
            await c.query(`UPDATE stock_transfers SET status = 'cancelled' WHERE id = $1`, [req.params.id]);
            await accountingService.recordConsolidatedStockAdjustment(
                r2(value), `Transfer ${req.params.id} cancelled — stock back on the shelf`, c, storeId, 'owner_equity');
        });
        auditService.log(req.user!, 'Stock Transfer Cancelled', `Transfer ${req.params.id}`);
        res.json(await loadTransfer(db, req.params.id));
    } catch (e) { fail(res, e, 'cancel the transfer'); }
};

// ═══════════════════════════ Usage analytics ═══════════════════════════

const APP_ID = /^[a-z][a-z0-9-]{0,39}$/;
const CLIENTS = new Set(['web', 'android', 'windows']);

/**
 * POST /analytics/app-open { app, client? } — count one opening of an app for
 * this shop today. Only the shop, the app's route name and the day are kept.
 */
export const recordAppOpen = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    const app = String(req.body?.app || '').toLowerCase();
    const client = CLIENTS.has(String(req.body?.client)) ? String(req.body.client) : 'web';
    if (!storeId || !APP_ID.test(app)) return res.status(204).end();
    await db.query(
        `INSERT INTO app_usage_daily (store_id, app, day, opens, client) VALUES ($1, $2, CURRENT_DATE, 1, $3)
         ON CONFLICT (store_id, app, day, client) DO UPDATE SET opens = app_usage_daily.opens + 1`,
        [storeId, app, client]).catch(e => console.warn('[analytics] app-open not recorded:', e.message));
    res.status(204).end();
};

/**
 * GET /superadmin/analytics/app-usage?days=30 — per app: how many shops opened
 * it, out of how many shops were active at all, and how often. Sorted least
 * used first, because the question it answers is what to cut.
 */
export const appUsageReport = async (req: express.Request, res: express.Response) => {
    const days = Math.min(365, Math.max(1, Math.floor(n(req.query.days) || 30)));
    const active = await db.query(
        `SELECT COUNT(DISTINCT store_id)::int AS n FROM app_usage_daily WHERE day > CURRENT_DATE - $1::int`, [days]);
    const { rows } = await db.query(
        `SELECT app,
                COUNT(DISTINCT store_id)::int AS shops,
                SUM(opens)::int AS opens,
                COUNT(DISTINCT (store_id, day))::int AS shop_days,
                MAX(day) AS last_used,
                jsonb_object_agg(client, client_opens) AS by_client
           FROM (SELECT app, store_id, day, client, opens, SUM(opens) OVER (PARTITION BY app, client) AS client_opens
                   FROM app_usage_daily WHERE day > CURRENT_DATE - $1::int) u
          GROUP BY app ORDER BY shops ASC, opens ASC`, [days]);
    const activeShops = n(active.rows[0]?.n);
    res.json({
        days, activeShops,
        apps: rows.map((r: any) => ({
            app: r.app, shops: r.shops, opens: r.opens, shopDays: r.shop_days,
            shareOfShops: activeShops ? r2(r.shops / activeShops * 100) : 0,
            lastUsed: dateOut(r.last_used), byClient: r.by_client,
        })),
    });
};

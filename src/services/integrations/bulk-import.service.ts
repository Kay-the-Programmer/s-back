/**
 * Products coming from another app (the Stock Importer), a batch at a time.
 *
 * Not the CSV import (`product-import.controller`): there one rule covers the
 * whole file. Here a person has looked at every row and decided, so each row
 * says what it is — a new product, or a change to one named product, in the
 * named fields only. Nothing is matched or overwritten on a guess.
 *
 *  - Rows stand alone: a bad one is reported and the rest are saved.
 *  - A saved row is noted in the same transaction as the product. The same
 *    import and row sent again gets the first answer, and writes nothing.
 *  - One batch per shop at a time, so two devices cannot both add a product.
 *  - The batch's stock value reaches the books in that transaction too. If the
 *    books refuse it, none of the batch is saved.
 */
import crypto from 'crypto';
import db from '../../db_client';
import { generateId } from '../../utils/helpers';
import { accountingService } from '../accounting.service';
import { limitsForStore } from '../plan-limits';
import { addBatch } from '../inventory-depth.service';
import { isCounted, kindOf } from '../itemKind';

export const MAX_BATCH = 200;

export const IMPORT_FIELDS = [
    'name', 'sku', 'barcode', 'category', 'costPrice', 'price', 'quantity', 'unit', 'description', 'expiryDate',
] as const;
export type ImportField = typeof IMPORT_FIELDS[number];

const LABELS: Record<ImportField, string> = {
    name: 'Product name', sku: 'SKU', barcode: 'Barcode', category: 'Category', costPrice: 'Purchase price',
    price: 'Selling price', quantity: 'Quantity', unit: 'Unit', description: 'Description', expiryDate: 'Expiry date',
};

export interface BulkRow {
    rowId?: unknown;
    action?: unknown;
    productId?: unknown;
    fields?: Record<string, unknown>;
    updateFields?: unknown;
    allowSameName?: unknown;
}

export interface RowResult {
    rowId: string;
    status: 'created' | 'updated' | 'failed';
    productId?: string;
    code?: string;
    message?: string;
    /** The product already in the shop that this row clashes with. */
    conflict?: { productId: string; name: string };
    /** Saved by an earlier send of the same row. */
    replayed?: boolean;
}

class RowError extends Error {
    constructor(public code: string, message: string, public conflict?: { productId: string; name: string }) { super(message); }
}

type Values = {
    name?: string; sku?: string; barcode?: string; category?: string; description?: string;
    price?: number; costPrice?: number; quantity?: number; unit?: 'unit' | 'kg'; expiryDate?: string;
};

const TEXT_MAX: Partial<Record<ImportField, number>> = { name: 200, sku: 64, barcode: 64, category: 100, description: 2000 };
/** What the columns hold: DECIMAL(10,2) for money, DECIMAL(10,3) for stock. */
const NUMBER: Partial<Record<ImportField, { max: number; places: number }>> = {
    price: { max: 99_999_999.99, places: 2 },
    costPrice: { max: 99_999_999.99, places: 2 },
    quantity: { max: 9_999_999.999, places: 3 },
};

/** The row's values, checked. Blank means "not given" and is simply left out. */
const readValues = (fields: Record<string, unknown>, wanted: readonly ImportField[]): Values => {
    const out: Record<string, unknown> = {};
    for (const field of wanted) {
        const raw = fields[field];
        if (raw === undefined || raw === null) continue;
        if (typeof raw !== 'string' && typeof raw !== 'number') throw new RowError('INVALID_VALUE', `${LABELS[field]} is not valid.`);
        const text = String(raw).normalize('NFC').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
        if (text === '') continue;

        const number = NUMBER[field];
        if (number) {
            const n = /^\d+(\.\d+)?$/.test(text) ? Number(text) : NaN;
            if (!Number.isFinite(n)) throw new RowError('INVALID_VALUE', `${LABELS[field]} must be a number that is not negative.`);
            if (n > number.max) throw new RowError('INVALID_VALUE', `${LABELS[field]} is too large.`);
            const scale = 10 ** number.places;
            out[field] = Math.round(n * scale) / scale;
        } else if (field === 'unit') {
            if (text !== 'unit' && text !== 'kg') throw new RowError('INVALID_VALUE', 'Unit must be "unit" or "kg".');
            out.unit = text;
        } else if (field === 'expiryDate') {
            const day = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T00:00:00Z`) : null;
            if (!day || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== text) {
                throw new RowError('INVALID_VALUE', 'Expiry date must be a real date, written YYYY-MM-DD.');
            }
            out.expiryDate = text;
        } else {
            if (text.length > TEXT_MAX[field]!) throw new RowError('INVALID_VALUE', `${LABELS[field]} is too long.`);
            if (field === 'barcode' && /\s/.test(text)) throw new RowError('INVALID_VALUE', 'Barcode cannot contain spaces.');
            out[field] = text;
        }
    }
    return out as Values;
};

interface Money { opening: number; recount: number; kitchen: number; revalued: number }

export const bulkImport = async (p: {
    storeId: string; userId: string; clientId: string; importId: string; rows: BulkRow[];
}): Promise<{ results: RowResult[]; created: number; updated: number; failed: number; replayed: number }> => {
    const { storeId } = p;
    const { products: productLimit } = await limitsForStore(storeId);
    const client = await (db as any)._pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('product-import'), hashtext($1))`, [storeId]);

        await client.query(
            `INSERT INTO product_imports (id, store_id, import_key, user_id, client_id) VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT (store_id, import_key) DO NOTHING`,
            [generateId('imp'), storeId, p.importId, p.userId, p.clientId],
        );
        const importRow = (await client.query('SELECT id FROM product_imports WHERE store_id = $1 AND import_key = $2', [storeId, p.importId])).rows[0];
        const done = new Map<string, any>((await client.query(
            'SELECT row_key, action, product_id FROM product_import_rows WHERE import_id = $1 AND row_key = ANY($2::text[])',
            [importRow.id, p.rows.map(r => String(r?.rowId ?? ''))],
        )).rows.map((r: any) => [r.row_key, r]));

        let productCount = Number((await client.query('SELECT COUNT(*)::int AS c FROM products WHERE store_id = $1', [storeId])).rows[0].c);
        const money: Money = { opening: 0, recount: 0, kitchen: 0, revalued: 0 };
        const categories = new Map<string, string>();

        const categoryId = async (name: string): Promise<string> => {
            const key = name.toLowerCase();
            const known = categories.get(key);
            if (known) return known;
            const found = await client.query('SELECT id FROM categories WHERE store_id = $1 AND LOWER(TRIM(name)) = $2 ORDER BY id LIMIT 1', [storeId, key]);
            const id = found.rows[0]?.id ?? generateId('cat');
            if (!found.rows[0]) await client.query('INSERT INTO categories (id, name, store_id) VALUES ($1,$2,$3)', [id, name, storeId]);
            return id; // remembered by the caller once the row is safely in
        };

        /** One code must lead to one product, packs included. */
        const refuseTaken = async (v: Values, exceptId: string) => {
            if (v.sku) {
                const { rows } = await client.query('SELECT id, name FROM products WHERE store_id = $1 AND id <> $2 AND LOWER(TRIM(sku)) = LOWER($3) LIMIT 1', [storeId, exceptId, v.sku]);
                if (rows[0]) throw new RowError('DUPLICATE_SKU', `SKU ${v.sku} already belongs to “${rows[0].name}”.`, { productId: rows[0].id, name: rows[0].name });
            }
            if (v.barcode) {
                const { rows } = await client.query(
                    `SELECT id, name FROM products p WHERE store_id = $1 AND id <> $2
                        AND (barcode = $3 OR EXISTS (
                            SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p.sell_packs) = 'array' THEN p.sell_packs ELSE '[]'::jsonb END) k
                             WHERE k->>'barcode' = $3)) LIMIT 1`, [storeId, exceptId, v.barcode]);
                if (rows[0]) throw new RowError('DUPLICATE_BARCODE', `Barcode ${v.barcode} already belongs to “${rows[0].name}”.`, { productId: rows[0].id, name: rows[0].name });
            }
        };

        const create = async (row: BulkRow): Promise<{ id: string; category?: [string, string] }> => {
            const v = readValues(row.fields ?? {}, IMPORT_FIELDS);
            if (!v.name) throw new RowError('NAME_REQUIRED', 'Product name is required.');
            if (productLimit !== -1 && productCount >= productLimit) {
                throw new RowError('PLAN_LIMIT', `Your plan includes ${productLimit} products. Upgrade your plan to add more.`);
            }
            await refuseTaken(v, '');
            if (row.allowSameName !== true) {
                const { rows } = await client.query(`SELECT id, name FROM products WHERE store_id = $1 AND LOWER(TRIM(name)) = LOWER($2) LIMIT 1`, [storeId, v.name]);
                if (rows[0]) throw new RowError('DUPLICATE_NAME', `“${rows[0].name}” is already in this shop.`, { productId: rows[0].id, name: rows[0].name });
            }
            const id = generateId('prod');
            const category = v.category ? await categoryId(v.category) : null;
            const quantity = v.quantity ?? 0;
            // No price given is saved as 0, as everywhere else: the till keeps
            // an unpriced product off sale until somebody prices it.
            await client.query(
                `INSERT INTO products (id, name, description, sku, barcode, category_id, price, cost_price, stock, status, store_id, image_urls, brand, unit_of_measure, expiry_date)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'active',$10,'{}','',$11,$12)`,
                [id, v.name, v.description ?? '', v.sku ?? `IMP-${crypto.randomBytes(5).toString('hex').toUpperCase()}`, v.barcode ?? null, category,
                    v.price ?? 0, v.costPrice ?? null, quantity, storeId, v.unit ?? 'unit', v.expiryDate ?? null],
            );
            if (v.expiryDate) {
                await addBatch(client, { storeId, productId: id, quantity, expiryDate: v.expiryDate, unitCost: v.costPrice ?? null, source: 'opening', sourceId: importRow.id });
            }
            money.opening += quantity * (v.costPrice ?? 0);
            return { id, category: v.category ? [v.category.toLowerCase(), category!] : undefined };
        };

        const update = async (row: BulkRow): Promise<{ id: string; category?: [string, string] }> => {
            const wanted = Array.isArray(row.updateFields) ? row.updateFields : [];
            if (!wanted.length || wanted.some(f => !IMPORT_FIELDS.includes(f as ImportField))) {
                throw new RowError('NO_FIELDS', 'Choose which details of the existing product to change.');
            }
            const fields = [...new Set(wanted)] as ImportField[];
            const v = readValues(row.fields ?? {}, fields);
            const blank = fields.find(f => v[f] === undefined);
            if (blank) throw new RowError('INVALID_VALUE', `${LABELS[blank]} is empty, so it cannot replace what is there.`);

            const old = (await client.query('SELECT * FROM products WHERE id = $1 AND store_id = $2 FOR UPDATE', [String(row.productId ?? ''), storeId])).rows[0];
            if (!old) throw new RowError('PRODUCT_NOT_FOUND', 'That product is no longer in this shop.');
            const kind = kindOf(old);
            if (kind === 'room') throw new RowError('ROOM_MANAGED_IN_ROOMS', `“${old.name}” is a room. Change it in the Rooms app.`);
            if (v.quantity !== undefined && !isCounted(kind)) throw new RowError('ITEM_NOT_COUNTED', `“${old.name}” is made to order, so it has no stock to set.`);
            await refuseTaken(v, old.id);

            const category = v.category ? await categoryId(v.category) : null;
            const { rows: [now] } = await client.query(
                `UPDATE products SET
                    name = COALESCE($3, name), sku = COALESCE($4, sku), barcode = COALESCE($5, barcode),
                    category_id = COALESCE($6, category_id), price = COALESCE($7, price), cost_price = COALESCE($8, cost_price),
                    stock = COALESCE($9, stock), unit_of_measure = COALESCE($10, unit_of_measure), description = COALESCE($11, description)
                  WHERE id = $1 AND store_id = $2 RETURNING stock, cost_price`,
                [old.id, storeId, v.name ?? null, v.sku ?? null, v.barcode ?? null, category, v.price ?? null, v.costPrice ?? null, v.quantity ?? null, v.unit ?? null, v.description ?? null],
            );
            if (v.expiryDate) {
                const open = await client.query('SELECT 1 FROM product_batches WHERE store_id = $1 AND product_id = $2 AND qty_remaining > 0 LIMIT 1', [storeId, old.id]);
                if (open.rows[0]) throw new RowError('HAS_BATCHES', `“${old.name}” already has dated batches. Change its expiry in SalePilot, or leave expiry out.`);
                await client.query('UPDATE products SET expiry_date = $3 WHERE id = $1 AND store_id = $2', [old.id, storeId, v.expiryDate]);
                await addBatch(client, { storeId, productId: old.id, quantity: Number(now.stock), expiryDate: v.expiryDate, unitCost: now.cost_price, source: 'manual', sourceId: importRow.id });
            }
            // A different count is a recount at the cost it was carried at; a
            // different cost revalues what is now on hand. Kitchen stock goes to
            // kitchen cost, as a stock count of it does: it was cooked, not lost.
            const oldCost = Number(old.cost_price) || 0;
            const change = (Number(now.stock) - Number(old.stock)) * oldCost;
            if (kind === 'ingredient') money.kitchen += change; else money.recount += change;
            if (isCounted(kind)) money.revalued += Number(now.stock) * ((Number(now.cost_price) || 0) - oldCost);
            return { id: old.id, category: v.category ? [v.category.toLowerCase(), category!] : undefined };
        };

        const results: RowResult[] = [];
        for (const row of p.rows) {
            const rowId = String(row?.rowId ?? '');
            const before = done.get(rowId);
            if (before) {
                results.push({ rowId, status: before.action, productId: before.product_id, replayed: true });
                continue;
            }
            const moneyBefore = { ...money };
            await client.query('SAVEPOINT import_row');
            try {
                if (row.action !== 'create' && row.action !== 'update') throw new RowError('INVALID_ACTION', 'Say whether this is a new product or an update.');
                const saved = row.action === 'create' ? await create(row) : await update(row);
                const status = row.action === 'create' ? 'created' : 'updated';
                await client.query(
                    'INSERT INTO product_import_rows (id, store_id, import_id, row_key, action, product_id) VALUES ($1,$2,$3,$4,$5,$6)',
                    [generateId('irow'), storeId, importRow.id, rowId, status, saved.id],
                );
                await client.query('RELEASE SAVEPOINT import_row');
                if (saved.category) categories.set(saved.category[0], saved.category[1]);
                if (status === 'created') productCount++;
                done.set(rowId, { action: status, product_id: saved.id });
                results.push({ rowId, status, productId: saved.id });
            } catch (e: any) {
                await client.query('ROLLBACK TO SAVEPOINT import_row');
                Object.assign(money, moneyBefore);
                if (e instanceof RowError) {
                    results.push({ rowId, status: 'failed', code: e.code, message: e.message, conflict: e.conflict });
                } else if (e?.code === '23505') {
                    // Added at the till or by hand between our check and our write.
                    results.push({ rowId, status: 'failed', code: 'DUPLICATE', message: 'Another product already uses this SKU or barcode.' });
                } else {
                    console.error('[bulk-import] row failed:', e);
                    results.push({ rowId, status: 'failed', code: 'ROW_FAILED', message: 'This product could not be saved. Try it again.' });
                }
            }
        }

        const post = async (value: number, text: string, contra: 'owner_equity' | 'inventory_adjustment' | 'kitchen_cost' | 'stock_revaluation') => {
            if (Math.abs(value) > 0.01) await accountingService.recordConsolidatedStockAdjustment(value, text, client, storeId, contra);
        };
        await post(money.opening, 'Opening stock from Stock Importer', 'owner_equity');
        await post(money.recount, 'Stock recount from Stock Importer', 'inventory_adjustment');
        await post(money.kitchen, 'Kitchen stock used, from Stock Importer', 'kitchen_cost');
        await post(money.revalued, 'Purchase prices changed by Stock Importer', 'stock_revaluation');

        await client.query('COMMIT');
        const fresh = results.filter(r => !r.replayed);
        return {
            results,
            created: fresh.filter(r => r.status === 'created').length,
            updated: fresh.filter(r => r.status === 'updated').length,
            failed: fresh.filter(r => r.status === 'failed').length,
            replayed: results.length - fresh.length,
        };
    } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
    } finally {
        client.release();
    }
};

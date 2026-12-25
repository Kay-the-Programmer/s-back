import express from 'express';
import { toTaxClass } from '../services/tax';
import { cleanPacks, cleanTiers } from '../services/wholesale-pricing';
import db from '../db_client';
import { Product } from '../types';
import { generateId, toCamelCase } from '../utils/helpers';
import { auditService } from '../services/audit.service';
import { accountingService, sendIfBooksLocked } from '../services/accounting.service';
import { storageService } from '../services/storage.service';
import { limitsForStore, withinLimit } from '../services/plan-limits';
import { resolveKind, kindOf, rulesFor, isCounted, KIND_ERRORS, sendKindError, parseItemKind } from '../services/itemKind';
import path from "path";
import fs from "fs";

/**
 * Does this item hold stock?
 *
 * Restaurants sell food that is made to order, so there is nothing to count and
 * the till must never refuse the sale. Drinks still count normally.
 *
 * Tracking is ON unless something explicitly says otherwise: the product form
 * posts multipart, so the value arrives as the string "false", and treating an
 * unrecognised value as "don't track" would quietly switch stock control off
 * for a shop that never asked.
 */
export const parseTrackStock = (raw: unknown): boolean => {
    if (raw === undefined || raw === null || raw === '') return true;
    if (typeof raw === 'boolean') return raw;
    const s = String(raw).trim().toLowerCase();
    if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
    return true;
};

/**
 * The wholesale fields of a save, ready for the database.
 *
 * A field left out is `undefined`: the caller keeps what is stored, because the
 * Windows and Android apps do not know these fields and must not wipe them. A
 * field sent empty clears it.
 */
const wholesaleFields = (body: any) => {
    const price = body.wholesale_price ?? body.wholesalePrice;
    const tiers = body.price_tiers ?? body.priceTiers;
    const packs = body.sell_packs ?? body.sellPacks;
    const n = parseFloat(String(price ?? ''));
    return {
        wholesalePrice: price === undefined ? undefined : (Number.isFinite(n) && n > 0 ? n : null),
        priceTiers: tiers === undefined ? undefined : cleanTiers(tiers),
        sellPacks: packs === undefined ? undefined : cleanPacks(packs),
    };
};

/**
 * A carton's barcode must lead to one thing. Returns the product already using
 * one of these codes (as its own barcode or on one of its packs), or null.
 */
const codeTakenBy = async (storeId: string, codes: (string | null | undefined)[], exceptId: string): Promise<string | null> => {
    const wanted = [...new Set(codes.map(c => String(c ?? '').trim()).filter(Boolean))];
    if (!wanted.length) return null;
    const { rows } = await db.query(
        `SELECT p.name FROM products p
          WHERE p.store_id = $1 AND p.id <> $2
            AND (p.barcode = ANY($3::text[])
                 OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p.sell_packs) = 'array' THEN p.sell_packs ELSE '[]'::jsonb END) k
                             WHERE k->>'barcode' = ANY($3::text[])))
          LIMIT 1`,
        [storeId, exceptId, wanted],
    );
    return rows[0]?.name ?? null;
};

/** Why these packs cannot be saved, or null. */
const packProblem = async (storeId: string, packs: { barcode?: string | null }[], ownBarcode: string | null | undefined, exceptId: string): Promise<string | null> => {
    const codes = packs.map(p => p.barcode).filter(Boolean) as string[];
    if (new Set(codes).size !== codes.length || (ownBarcode && codes.includes(String(ownBarcode).trim()))) {
        return 'Each pack needs its own barcode, different from the single item’s.';
    }
    const other = await codeTakenBy(storeId, codes, exceptId);
    return other ? `A pack barcode is already used by “${other}”.` : null;
};

/**
 * Has the kitchen run out of it tonight?
 *
 * This is the one thing a counted stock level cannot say for a made-to-order
 * dish. `track_stock = false` means there is nothing to count, so until now
 * such an item was permanently available on the customer's phone and the only
 * way to stop people ordering the fish once the fish was gone was to archive
 * the dish off the menu — and build it again in the morning.
 *
 * It is a flag for today, not a change to the menu: the dish keeps its section,
 * its price and its photograph, and clearing it puts it straight back.
 *
 * The mirror image of `parseTrackStock`: absent means NOT sold out, because a
 * partial update that forgot the field must never take a dish off sale.
 */
export const parseSoldOut = (raw: unknown): boolean => {
    if (raw === undefined || raw === null || raw === '') return false;
    if (typeof raw === 'boolean') return raw;
    const s = String(raw).trim().toLowerCase();
    return s === 'true' || s === '1' || s === 'yes' || s === 'on';
};

// Helper function to handle file uploads and existing images
const processImageUrls = async (files: Express.Multer.File[], existingImages: string[] = []): Promise<string[]> => {
    const uploadPromises = files.map(file => storageService.uploadFile(file));
    const uploadedImageUrls = await Promise.all(uploadPromises);
    return [...existingImages, ...uploadedImageUrls];
};


// Helper function to delete old image files
const deleteImageFiles = async (imageUrls: string[]) => {
    const deletePromises = imageUrls.map(url => storageService.deleteFile(url));
    await Promise.all(deletePromises);
};


export const getProducts = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
        if (!storeId) {
            return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
        }
        const { name, sku, categoryId, supplierId, stockStatus, excludeRoomNights, kind } = req.query as any;
        const where: string[] = [];
        const params: any[] = [];
        // Enforce tenant boundary first
        params.push(storeId); where.push(`store_id = $${params.length}`);
        if (name) { params.push(`%${name}%`); where.push(`LOWER(name) LIKE LOWER($${params.length})`); }
        if (sku) { params.push(`%${sku}%`); where.push(`LOWER(sku) LIKE LOWER($${params.length})`); }
        if (categoryId) { params.push(categoryId); where.push(`category_id = $${params.length}`); }
        if (supplierId) { params.push(supplierId); where.push(`supplier_id = $${params.length}`); }
        if (stockStatus) {
            const ss = String(stockStatus).toLowerCase();
            if (ss === 'out_of_stock') {
                where.push(`stock <= 0`);
            } else if (ss === 'in_stock') {
                where.push(`stock > 0`);
            } else if (ss === 'low_stock') {
                // low stock compared to reorder_point when set (>0) else compare to default threshold 0
                where.push(`(reorder_point IS NOT NULL AND stock <= reorder_point)`);
            }
        }
        /**
         * `?excludeRoomNights=true` — for a client that has no Rooms app.
         *
         * The Windows and Android tills sync this catalogue and show it as
         * stock. They cannot sell a stay (that needs dates, a room and a
         * check-in), so a room night there is only a confusing line in the
         * stock list. The web keeps them, because its till does settle stays.
         */
        if (String(excludeRoomNights) === 'true') {
            where.push(`item_kind <> 'room'`);
        }
        // `?kind=stock,ingredient` — only items of these kinds.
        if (kind) {
            const kinds = String(kind).split(',').map(k => parseItemKind(k)).filter(Boolean) as string[];
            if (kinds.length) { params.push(kinds); where.push(`item_kind = ANY($${params.length}::text[])`); }
        }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        // `isRoomNight` marks the products that exist only to charge a stay.
        //
        // They are real catalogue rows — a sale has to have something to sell,
        // and the books need a revenue and a cost account — but they are not
        // stock: no shelf, no reorder point, nothing to count, and the rules
        // that govern them (which nights, which room, who is in it) live in
        // the Rooms app. This flag is what lets every stock-facing screen
        // leave them out without a second endpoint or a guessed category name.
        //
        // The filters above name columns of `products` only, and the EXISTS
        // has its own scope, so they still resolve unqualified.
        const result = await db.query(
            `SELECT p.*, (p.item_kind = 'room') AS is_room_night
               FROM products p
             ${whereSql}
              ORDER BY p.name ASC`,
            params,
        );
        res.status(200).json(toCamelCase(result.rows));
    } catch (error) {
        console.error('Error fetching products:', error);
        res.status(500).json({ message: 'Error fetching products' });
    }
};

export const getProductById = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
        if (!storeId) {
            return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
        }
        const result = await db.query('SELECT * FROM products WHERE id = $1 AND store_id = $2', [req.params.id, storeId]);
        if (result.rowCount === 0) {
            return res.status(404).json({ message: 'Product not found' });
        }
        res.status(200).json(toCamelCase(result.rows[0]));
    } catch (error) {
        console.error(`Error fetching product ${req.params.id}:`, error);
        res.status(500).json({ message: 'Error fetching product' });
    }
};

export const createProduct = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
        if (!storeId) {
            return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
        }

        // Catalogue size is a plan capacity now, not an add-on: every tier can
        // do everything, the entry tier just holds fewer products.
        const { products: productLimit } = await limitsForStore(storeId);
        if (productLimit !== -1) {
            const countRes = await db.query('SELECT COUNT(*)::int AS c FROM products WHERE store_id = $1', [storeId]);
            const used = countRes.rows[0]?.c ?? 0;
            if (!withinLimit(used, productLimit)) {
                return res.status(402).json({
                    message: `Your plan includes ${productLimit} products. Upgrade your plan to add more.`,
                    code: 'PLAN_LIMIT',
                    limit: 'products',
                    allowed: productLimit,
                    used,
                });
            }
        }

        console.log('Creating product with data:', req.body);
        console.log('Files received:', req.files);

        const {
            name, description, sku, barcode, price, stock,
            brand, status, custom_attributes,
            unit_of_measure, unitOfMeasure,
            weight, dimensions, safety_stock, safetyStock, variants,
        } = req.body;
        // Multipart form submissions send snake_case; JSON clients (quick import
        // from order lists, offline queue replay, desktop app) send camelCase —
        // accept both, exactly like updateProduct below.
        const category_id = req.body.category_id ?? req.body.categoryId;
        const cost_price = req.body.cost_price ?? req.body.costPrice;
        const supplier_id = req.body.supplier_id ?? req.body.supplierId;
        const reorder_point = req.body.reorder_point ?? req.body.reorderPoint;
        const carton_price = req.body.carton_price ?? req.body.cartonPrice;
        const units_per_carton = req.body.units_per_carton ?? req.body.unitsPerCarton;
        const cartons_received = req.body.cartons_received ?? req.body.cartonsReceived;

        const files = req.files as Express.Multer.File[];
        const id = generateId('prod');




        // Input validation
        // Only the name is truly required. Price and category are both optional
        // so a store can record a product the moment it hears of it — a supplier
        // line it plans to carry, stock arriving next week — and fill in the
        // rest later. An unpriced product is kept off the POS rather than sold
        // for nothing; an uncategorised one reports under "Uncategorized".
        if (!name) {
            return res.status(400).json({ message: 'Missing required field: name is required' });
        }

        // What the item is decides which of the fields below mean anything.
        // Rooms are the Rooms app's: they cannot be made here.
        const resolved = resolveKind(req.body, null);
        if ('error' in resolved) return sendKindError(res, resolved.error);
        const kind = resolved.kind;
        if (kind === 'room') return sendKindError(res, KIND_ERRORS.roomNotCreatable());

        // For new products, we only handle direct file uploads.
        const allImageUrls = await processImageUrls(files || []);
        // Handle null/undefined values properly with better validation
        const processedValues = {
            name: name?.trim() || '',
            description: description?.trim() || '',
            sku: sku?.trim() || '',
            barcode: barcode?.trim() || null,
            categoryId: category_id?.trim() || null,
            supplierId: supplier_id?.trim() || null,
            price: price && price.toString().trim() ? parseFloat(price.toString()) : 0,
            costPrice: cost_price && cost_price.toString().trim() ? parseFloat(cost_price.toString()) : null,
            // Only a counted kind starts with stock; a dish has none to start with.
            stock: isCounted(kind) && stock && stock.toString().trim() ? parseFloat(stock.toString()) : 0,
            imageUrls: allImageUrls,
            brand: brand?.trim() || '',
            status: status || 'active',
            reorderPoint: isCounted(kind) && reorder_point && reorder_point.toString().trim() ? parseInt(reorder_point.toString(), 10) : null,
            customAttributes: custom_attributes ?
                (typeof custom_attributes === 'string' ? JSON.parse(custom_attributes) : custom_attributes) : {},
            unitOfMeasure: (unit_of_measure || unitOfMeasure || 'unit').toString().toLowerCase() === 'kg' ? 'kg' : 'unit',
            weight: weight && weight.toString().trim() ? parseFloat(weight.toString()) : null,
            dimensions: dimensions?.toString().trim() || null,
            safetyStock: (safety_stock ?? safetyStock) && (safety_stock ?? safetyStock).toString().trim() ? parseInt((safety_stock ?? safetyStock).toString(), 10) : null,
            variants: (() => {
                if (!variants) return [];
                try {
                    const v = typeof variants === 'string' ? JSON.parse(variants) : variants;
                    return Array.isArray(v) ? v : [];
                } catch {
                    return [];
                }
            })(),
            // Carton / bulk pricing
            cartonPrice: carton_price && carton_price.toString().trim() ? parseFloat(carton_price.toString()) : null,
            unitsPerCarton: units_per_carton && units_per_carton.toString().trim() ? parseInt(units_per_carton.toString(), 10) : null,
            cartonsReceived: cartons_received && cartons_received.toString().trim() ? parseInt(cartons_received.toString(), 10) : null,
        };

        // Additional validation
        if (processedValues.price < 0) {
            return res.status(400).json({ message: 'Price cannot be negative' });
        }

        if (processedValues.stock < 0) {
            return res.status(400).json({ message: 'Stock cannot be negative' });
        }

        const wholesale = wholesaleFields(req.body);
        const packIssue = await packProblem(storeId, wholesale.sellPacks ?? [], processedValues.barcode, id);
        if (packIssue) return res.status(409).json({ message: packIssue });

        const queryText = `
            INSERT INTO products(id, name, description, sku, barcode, category_id, supplier_id, price, cost_price, stock, unit_of_measure, image_urls, brand, status, reorder_point, weight, dimensions, safety_stock, variants, custom_attributes, store_id, carton_price, units_per_carton, cartons_received, tax_class, track_stock, sold_out, item_kind, wholesale_price, price_tiers, sell_packs)
            VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30::jsonb, $31::jsonb)
            RETURNING *;
        `;
        const values = [
            id,
            processedValues.name,
            processedValues.description,
            processedValues.sku,
            processedValues.barcode,
            processedValues.categoryId,
            processedValues.supplierId,
            processedValues.price,
            processedValues.costPrice,
            processedValues.stock,
            processedValues.unitOfMeasure,
            processedValues.imageUrls,
            processedValues.brand,
            processedValues.status,
            processedValues.reorderPoint,
            processedValues.weight,
            processedValues.dimensions,
            processedValues.safetyStock,
            JSON.stringify(processedValues.variants || []),
            JSON.stringify(processedValues.customAttributes),
            storeId,
            processedValues.cartonPrice,
            processedValues.unitsPerCarton,
            processedValues.cartonsReceived,
            // Unset means standard-rated. Charging tax and being corrected is
            // recoverable; silently under-declaring a sale is not.
            toTaxClass((req.body as any)?.taxClass ?? (req.body as any)?.tax_class),
            // Made-to-order items (a steak, a cappuccino) hold no stock, so the
            // till must not refuse to sell them. Tracking stays ON unless the
            // caller says otherwise, which is what every product did before the
            // field existed. Sent as a string by the multipart product form.
            // Kept equal to the kind by a trigger; written here so the row reads
            // right even where that trigger does not exist yet.
            isCounted(kind),
            // Nothing arrives on the menu already sold out.
            parseSoldOut((req.body as any)?.soldOut ?? (req.body as any)?.sold_out),
            kind,
            wholesale.wholesalePrice ?? null,
            JSON.stringify(wholesale.priceTiers ?? []),
            JSON.stringify(wholesale.sellPacks ?? []),
        ];

        console.log('Executing query with values:', values);

        const client = await (db as any)._pool.connect();
        try {
            await client.query('BEGIN');
            const result = await client.query(queryText, values);
            const createdProduct = result.rows[0];

            if (processedValues.stock > 0 && (processedValues.costPrice || 0) > 0) {
                await accountingService.recordStockAdjustment(
                    toCamelCase(createdProduct),
                    0, // oldQuantity was 0
                    'Initial Stock',
                    client,
                    storeId
                );
            }

            await client.query('COMMIT');
            await auditService.log(req.user!, 'Product Created', `Product: "${createdProduct.name}" (SKU: ${createdProduct.sku})`);
            res.status(201).json(toCamelCase(createdProduct));
        } catch (innerError) {
            await client.query('ROLLBACK');
            throw innerError;
        } finally {
            client.release();
        }
    } catch (error) {
        // If database operation fails, clean up uploaded files
        const files = req.files as Express.Multer.File[];
        // Since we don't have the URLs here easily if they were just uploaded, 
        // and processImageUrls is what uploads them, we might have stranded files in storage if the DB insert fails.
        // To fix this properly, we would need to track the uploaded URLs.
        // For now, let's just log it or we'd need to refactor to upload AFTER DB check, but we need URLs for DB.
        // A better approach is to not do anything here or catch specific upload errors.
        // However, if we migrated to storageService, we can't easily "undo" without the URLs. 
        // Effectively, we can't delete them here easily without the URLs returned by processImageUrls.
        // So we will remove this cleanup block or update it if we had the URLs.
        // For this implementation, we will skip cleanup on error to keep it simple, or we'd need to move upload logic.
        // Let's comment out the old cleanup logic as it's for local files.
        // if (files && files.length > 0) {
        //    deleteImageFiles(files.map(file => `/uploads/products/${file.filename}`));
        // }

        // Handle known DB errors more gracefully
        const pgErr = error as any;
        if (pgErr && pgErr.code === '23505') { // unique_violation
            const constraint: string = pgErr.constraint || '';

            // Idempotency support: when a client retries a successful create
            // (e.g. after a network blip lost the original response), we hit
            // this branch because the SKU/barcode is already in our table.
            // Include the existing row in the response so the caller can
            // reconcile its `local-*` placeholder with the canonical record.
            const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
            const sku = (req.body?.sku || '').toString().trim();
            const barcode = (req.body?.barcode || '').toString().trim();
            let existing: any = null;
            if (storeId) {
                try {
                    if (constraint.includes('sku') && sku) {
                        const r = await db.query(
                            'SELECT * FROM products WHERE store_id = $1 AND sku = $2',
                            [storeId, sku],
                        );
                        existing = r.rows[0] || null;
                    } else if (constraint.includes('barcode') && barcode) {
                        const r = await db.query(
                            'SELECT * FROM products WHERE store_id = $1 AND barcode = $2',
                            [storeId, barcode],
                        );
                        existing = r.rows[0] || null;
                    }
                } catch { /* best-effort lookup; fall through */ }
            }

            if (constraint.includes('sku')) {
                return res.status(409).json({
                    message: 'A product with this SKU already exists. Please use a unique SKU.',
                    existingProduct: existing ? toCamelCase(existing) : null,
                });
            }
            if (constraint.includes('barcode')) {
                return res.status(409).json({
                    message: 'A product with this barcode already exists.',
                    existingProduct: existing ? toCamelCase(existing) : null,
                });
            }
            return res.status(409).json({ message: 'Another item already uses that SKU or barcode. Change it and save again.' });
        }

        console.error('Error creating product:', error);
        console.error('Error details:', {
            message: (error as Error).message,
            stack: (error as Error).stack,
            requestBody: req.body
        });
        res.status(500).json({
            message: 'Error creating product',
            error: process.env.NODE_ENV === 'development' ? (error as Error).message : 'Internal server error'
        });
    }
};

export const updateProduct = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;

    console.log('Request body:', req.body);
    console.log('Files:', req.files);

    // Handle both snake_case (from FormData) and camelCase (from JSON)
    const body = req.body;
    const name = body.name;
    const description = body.description;
    const sku = body.sku;
    const barcode = body.barcode;
    const category_id = body.category_id || body.categoryId;
    const supplier_id = body.supplier_id || body.supplierId;
    const price = body.price;
    const cost_price = body.cost_price || body.costPrice;
    const stock = body.stock;
    const brand = body.brand;
    const status = body.status;
    const reorder_point = body.reorder_point || body.reorderPoint;
    const custom_attributes = body.custom_attributes || body.customAttributes;
    const unit_of_measure = body.unit_of_measure || body.unitOfMeasure;
    const weight = body.weight;
    const dimensions = body.dimensions;
    const safety_stock = body.safety_stock || body.safetyStock;
    const variants = body.variants;
    const existing_images = body.existing_images;
    const images_to_delete = body.images_to_delete;
    const carton_price = body.carton_price || body.cartonPrice;
    const units_per_carton = body.units_per_carton || body.unitsPerCarton;
    const cartons_received = body.cartons_received || body.cartonsReceived;
    const tax_class = body.tax_class ?? body.taxClass;
    const track_stock = body.track_stock ?? body.trackStock;
    const sold_out = body.sold_out ?? body.soldOut;

    const files = (req.files as Express.Multer.File[]) || [];

    try {
        const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
        if (!storeId) {
            return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
        }
        // Fetch the FULL current row so we can fall back to existing values
        // for any column the caller didn't include in the request body.
        // Without this, PUT acts as a destructive replace — sending an
        // update that omits `stock` would null it out and violate the
        // NOT NULL constraint. Required for partial updates (e.g. the
        // desktop client updating only box config, or only price).
        const currentProductResult = await db.query('SELECT * FROM products WHERE id = $1 AND store_id = $2', [id, storeId]);
        if (currentProductResult.rowCount === 0) {
            return res.status(404).json({ message: 'Product not found' });
        }

        const currentRow = currentProductResult.rows[0];

        // A room night is the Rooms app's: its price is the room's rate, its
        // name is the room type, and changing either here would make the
        // till and the booking disagree about what a night costs.
        const currentKind = kindOf(currentRow);
        if (currentKind === 'room') return sendKindError(res, KIND_ERRORS.roomManaged(currentRow.name));
        const resolved = resolveKind(body, currentKind);
        if ('error' in resolved) return sendKindError(res, resolved.error);
        const nextKind = resolved.kind;
        if (nextKind === 'room') return sendKindError(res, KIND_ERRORS.roomNotCreatable());

        const wholesale = wholesaleFields(body);
        if (wholesale.sellPacks?.length) {
            const packIssue = await packProblem(storeId, wholesale.sellPacks, barcode || currentRow.barcode, id);
            if (packIssue) return res.status(409).json({ message: packIssue });
        }

        const oldStock = parseFloat(currentRow.stock || 0);
        const oldCost = parseFloat(currentRow.cost_price || 0);
        let lockedStock = oldStock;
        let lockedCost = oldCost;

        const dbImageUrls = currentRow.image_urls;
        let currentImageUrls: string[] = [];
        if (Array.isArray(dbImageUrls)) {
            currentImageUrls = dbImageUrls;
        } else if (typeof dbImageUrls === 'string') {
            try {
                currentImageUrls = JSON.parse(dbImageUrls);
            } catch (e) {
                console.error('Error parsing image_urls from DB, treating as empty:', e);
            }
        }

        let finalImageUrls: string[] = body.imageUrls || currentImageUrls;

        // This logic is for multipart/form-data requests which is the primary way to update products with images
        if (files.length > 0 || images_to_delete || existing_images) {
            let existingImageUrls: string[] = [];
            if (existing_images) {
                try {
                    existingImageUrls = typeof existing_images === 'string' ? JSON.parse(existing_images) : existing_images;
                } catch (e) { console.error('Error parsing existing_images:', e); existingImageUrls = currentImageUrls; }
            } else {
                existingImageUrls = currentImageUrls;
            }

            let imagesToDeleteArr: string[] = [];
            if (images_to_delete) {
                try {
                    imagesToDeleteArr = typeof images_to_delete === 'string' ? JSON.parse(images_to_delete) : images_to_delete;
                    existingImageUrls = existingImageUrls.filter(url => !imagesToDeleteArr.includes(url));
                    await deleteImageFiles(imagesToDeleteArr);
                } catch (e) { console.error('Error parsing images_to_delete:', e); }
            }

            // const base64Images = existingImageUrls.filter(url => url.startsWith('data:image'));
            const regularUrls = existingImageUrls.filter(url => !url.startsWith('data:image'));
            finalImageUrls = await processImageUrls(files, [...regularUrls]);
        }

        let customAttributesObj = {};
        if (custom_attributes) {
            try {
                customAttributesObj = typeof custom_attributes === 'string' ? JSON.parse(custom_attributes) : custom_attributes;
            } catch (e) { console.error('Error parsing custom_attributes:', e); }
        }

        const queryText = `
            UPDATE products
            SET name = $1, description = $2, sku = $3, barcode = $4, category_id = $5, supplier_id = $6, price = $7,
                cost_price = $8, stock = $9, unit_of_measure = $10, image_urls = $11, brand = $12, status = $13, reorder_point = $14,
                custom_attributes = $15, weight = $16, dimensions = $17, safety_stock = $18, variants = $19,
                carton_price = $20, units_per_carton = $21, cartons_received = $22,
                tax_class = $23, track_stock = $26, sold_out = $27, item_kind = $28,
                wholesale_price = $29, price_tiers = $30::jsonb, sell_packs = $31::jsonb
            WHERE id = $24 AND store_id = $25
            RETURNING *;
        `;

        // Helper: pick the body value if it was supplied (non-undefined/non-empty),
        // otherwise fall back to whatever is currently in the DB. Treats empty
        // strings as "not provided" since multipart form-data tends to send "".
        const pick = <T>(bodyVal: any, dbVal: T, transform?: (v: any) => T): T => {
            if (bodyVal === undefined || bodyVal === null || bodyVal === '') return dbVal;
            return transform ? transform(bodyVal) : (bodyVal as T);
        };

        // Variants comes in as a JSON-encoded string from multipart and as a
        // raw array from JSON requests — normalize either to a string column.
        const variantsValue = variants === undefined || variants === null
            ? currentRow.variants
            : (() => {
                  try {
                      return JSON.stringify(
                          typeof variants === 'string' ? JSON.parse(variants) : variants,
                      );
                  } catch {
                      return currentRow.variants;
                  }
              })();

        const customAttrsValue = custom_attributes === undefined
            ? currentRow.custom_attributes
            : JSON.stringify(customAttributesObj);

        const values = [
            pick(name, currentRow.name),
            pick(description, currentRow.description),
            pick(sku, currentRow.sku),
            pick(barcode, currentRow.barcode),
            pick(category_id, currentRow.category_id),
            pick(supplier_id, currentRow.supplier_id),
            pick(price, currentRow.price, (v) => parseFloat(v.toString())),
            pick(cost_price, currentRow.cost_price, (v) => parseFloat(v.toString())),
            // Stock is deliberately NOT editable here. Once a product exists, its
            // stock only moves through the audited flows: the Adjust Stock modal
            // (PATCH /:id/stock), PO receiving, sales, returns and stock takes —
            // each of which posts the matching journal entry.
            currentRow.stock,
            pick(
                unit_of_measure,
                currentRow.unit_of_measure || 'unit',
                (v) => (v.toString().toLowerCase() === 'kg' ? 'kg' : 'unit'),
            ),
            // image_urls: if the request didn't touch images at all, preserve
            // existing. The earlier block already handles the file/delete case
            // and writes finalImageUrls accordingly.
            (files.length > 0 || images_to_delete || existing_images || body.imageUrls)
                ? finalImageUrls
                : currentRow.image_urls,
            pick(brand, currentRow.brand),
            pick(status, currentRow.status || 'active'),
            pick(reorder_point, currentRow.reorder_point, (v) => parseInt(v.toString(), 10)),
            customAttrsValue,
            pick(weight, currentRow.weight, (v) => parseFloat(v.toString())),
            pick(dimensions, currentRow.dimensions),
            pick(safety_stock, currentRow.safety_stock, (v) => parseInt(v.toString(), 10)),
            variantsValue,
            // Carton / bulk pricing
            pick(carton_price, currentRow.carton_price, (v) => parseFloat(v.toString())),
            pick(units_per_carton, currentRow.units_per_carton, (v) => parseInt(v.toString(), 10)),
            pick(cartons_received, currentRow.cartons_received, (v) => parseInt(v.toString(), 10)),
            // Omitted leaves the product classified as it already is.
            tax_class === undefined || tax_class === null || tax_class === ""
                ? currentRow.tax_class
                : toTaxClass(tax_class),
            id,
            storeId,
            // Omitted leaves tracking as it is: a partial update from the
            // desktop client or a price edit must not silently switch stock
            // control back on for a menu of made-to-order food.
            // Follows the kind (see resolveKind): a partial update that says
            // nothing about either leaves the product exactly as it was.
            isCounted(nextKind),
            // Same rule: a price edit that says nothing about tonight's supply
            // leaves the dish exactly as the kitchen last set it.
            sold_out === undefined || sold_out === null || sold_out === ''
                ? currentRow.sold_out === true
                : parseSoldOut(sold_out),
            nextKind,
            wholesale.wholesalePrice === undefined ? currentRow.wholesale_price : wholesale.wholesalePrice,
            JSON.stringify(wholesale.priceTiers ?? currentRow.price_tiers ?? []),
            JSON.stringify(wholesale.sellPacks ?? currentRow.sell_packs ?? []),
        ];

        const client = await (db as any)._pool.connect();
        try {
            await client.query('BEGIN');
            // Read the row again UNDER A LOCK. The figures read earlier were
            // unlocked: a sale in between changed the stock, the stale value
            // was written back over it, and the whole value difference —
            // quantity included — was booked as a revaluation. Locked, an edit
            // keeps the live stock and books only what the cost change did.
            const lockedRow = (await client.query('SELECT stock, cost_price FROM products WHERE id = $1 AND store_id = $2 FOR UPDATE', [id, storeId])).rows[0];
            if (lockedRow) {
                values[8] = lockedRow.stock;
                lockedStock = parseFloat(lockedRow.stock || 0);
                lockedCost = parseFloat(lockedRow.cost_price || 0);
            }
            // Counted -> uncounted with stock still on hand would make that
            // stock vanish from the stock records while its value stays in
            // Inventory. Checked under the lock, against the live count.
            if (isCounted(currentKind) && !isCounted(nextKind) && lockedStock > 0) {
                await client.query('ROLLBACK');
                return sendKindError(res, KIND_ERRORS.kindHasStock(currentRow.name, lockedStock));
            }
            const result = await client.query(queryText, values);
            if (result.rowCount === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ message: 'Product not found' });
            }

            const updatedProduct = result.rows[0];
            const newCost = parseFloat(updatedProduct.cost_price || 0);
            // An edit never changes the quantity (see the stock column above),
            // so the only value it can move is the cost of what is on hand.
            // A made-to-order item's cost is a plate-cost ESTIMATE with no stock
            // behind it: changing it values nothing.
            const valueDiff = isCounted(nextKind) ? lockedStock * (newCost - lockedCost) : 0;

            if (Math.abs(valueDiff) > 0.01) {
                // Editing a product changes what its stock is worth only through
                // its cost. A product that had no cost yet is being valued for
                // the first time: that is opening stock, owner's equity. A cost
                // that is corrected is a revaluation, on its own P&L line — it
                // used to be buried in stock write-offs.
                const firstValuation = lockedCost <= 0.0001 && lockedStock > 0;
                await accountingService.recordConsolidatedStockAdjustment(
                    valueDiff,
                    firstValuation
                        ? `Opening stock valued: ${updatedProduct.name}`
                        : `Cost price corrected: ${updatedProduct.name} (${lockedCost.toFixed(2)} -> ${newCost.toFixed(2)})`,
                    client,
                    storeId,
                    firstValuation ? 'owner_equity' : 'stock_revaluation',
                    updatedProduct.id,
                );
            }

            await client.query('COMMIT');
            await auditService.log(req.user!, 'Product Updated', `Product: "${updatedProduct.name}" (ID: ${updatedProduct.id})`);
            res.status(200).json(toCamelCase(updatedProduct));
        } catch (innerError) {
            await client.query('ROLLBACK');
            throw innerError;
        } finally {
            client.release();
        }
    } catch (error) {
        if (files.length > 0) {
            // Memory storage, files not saved if error occurs before upload call, 
            // or if we fail after upload we would need URLs to delete. 
            // deleteImageFiles(files.map(file => `/uploads/products/${file.filename}`));
        }
        const pgErr = error as any;
        if (pgErr && pgErr.code === '23505') { // unique_violation
            const constraint: string = pgErr.constraint || '';
            if (constraint.includes('sku')) {
                return res.status(409).json({ message: 'A product with this SKU already exists. Please use a unique SKU.' });
            }
            if (constraint.includes('barcode')) {
                return res.status(409).json({ message: 'A product with this barcode already exists.' });
            }
            return res.status(409).json({ message: 'Another item already uses that SKU or barcode. Change it and save again.' });
        }
        console.error(`Error updating product ${id}:`, error);
        res.status(500).json({ message: 'Error updating product', error: (error as Error).message });
    }
};
// ... rest of your existing controller functions
// export const updateProduct = async (req: express.Request, res: express.Response) => {
//     const { id } = req.params;
//     const {
//         name, description, sku, barcode, categoryId, supplierId, price, costPrice, stock, imageUrls,
//         brand, status, reorderPoint, customAttributes
//     } = req.body;
//
//     const queryText = `
//         UPDATE products
//         SET name = $1, description = $2, sku = $3, barcode = $4, category_id = $5, supplier_id = $6, price = $7,
//             cost_price = $8, stock = $9, image_urls = $10, brand = $11, status = $12, reorder_point = $13,
//             custom_attributes = $14
//         WHERE id = $15
//         RETURNING *;
//     `;
//     const values = [
//         name, description, sku, barcode, categoryId, supplierId, price, costPrice, stock, imageUrls,
//         brand, status, reorderPoint, customAttributes, id
//     ];
//
//     try {
//         const result = await db.query(queryText, values);
//         if (result.rowCount === 0) {
//             return res.status(404).json({ message: 'Product not found' });
//         }
//         const updatedProduct = result.rows[0];
//         await auditService.log(req.user!, 'Product Updated', `Product: "${updatedProduct.name}" (ID: ${updatedProduct.id})`);
//         res.status(200).json(toCamelCase(updatedProduct));
//     } catch (error) {
//         console.error(`Error updating product ${id}:`, error);
//         res.status(500).json({ message: 'Error updating product' });
//     }
// };

/**
 * Wholesale prices and packs for many products in one go (the Wholesale screen).
 *
 * All or nothing: a price list half saved is one nobody can trust. Only the
 * fields sent are touched, so quantity breaks set on the product form survive.
 */
export const updateWholesalePrices = async (req: express.Request, res: express.Response) => {
    const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
    if (!storeId) {
        return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
    }
    const raw: any[] = Array.isArray(req.body?.items) ? req.body.items : [];
    const items = [...new Map(raw.filter(i => i && typeof i.id === 'string').map(i => [i.id, i])).values()];
    if (!items.length) return res.status(400).json({ message: 'There are no prices to save.' });
    if (items.length > 500) return res.status(400).json({ message: 'Save up to 500 products at a time.' });

    const rows = items.map(i => {
        const f = wholesaleFields(i);
        return {
            id: i.id,
            set_price: f.wholesalePrice !== undefined, wholesale_price: f.wholesalePrice ?? null,
            set_packs: f.sellPacks !== undefined, sell_packs: f.sellPacks?.length ? f.sellPacks : null,
        };
    });
    try {
        const codes = rows.flatMap(r => (r.sell_packs ?? []).map(p => p.barcode).filter(Boolean));
        if (new Set(codes).size !== codes.length) {
            return res.status(409).json({ message: 'Two of these packs have the same barcode. Each needs its own.' });
        }
        for (const r of rows) {
            if (!r.sell_packs?.some(p => p.barcode)) continue;
            const problem = await packProblem(storeId, r.sell_packs, null, r.id);
            if (problem) return res.status(409).json({ message: problem });
        }
        // One statement, so it lands whole; the count guard undoes it when a
        // product has gone (or was never this shop's).
        const client = await (db as any)._pool.connect();
        try {
            await client.query('BEGIN');
            const saved = await client.query(
                `UPDATE products p
                    SET wholesale_price = CASE WHEN x.set_price THEN x.wholesale_price ELSE p.wholesale_price END,
                        sell_packs = CASE WHEN x.set_packs THEN x.sell_packs ELSE p.sell_packs END
                   FROM jsonb_to_recordset($2::jsonb)
                        AS x(id text, set_price boolean, wholesale_price numeric, set_packs boolean, sell_packs jsonb)
                  WHERE p.id = x.id AND p.store_id = $1
              RETURNING p.*`,
                [storeId, JSON.stringify(rows)],
            );
            if (saved.rowCount !== rows.length) {
                await client.query('ROLLBACK');
                return res.status(404).json({ message: 'Some of these products are no longer here. Refresh and try again. Nothing was saved.' });
            }
            await client.query('COMMIT');
            auditService.log(req.user!, 'Wholesale Prices Updated', `${rows.length} product${rows.length === 1 ? '' : 's'}`);
            res.status(200).json(toCamelCase(saved.rows));
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            throw error;
        } finally {
            client.release();
        }
    } catch (error) {
        console.error('Error saving wholesale prices:', error);
        res.status(500).json({ message: 'The wholesale prices could not be saved. Try again.' });
    }
};

export const deleteProduct = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;
    try {
        const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
        if (!storeId) {
            return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
        }
        const productInfoResult = await db.query('SELECT name, sku, item_kind FROM products WHERE id = $1 AND store_id = $2', [id, storeId]);
        if (productInfoResult.rowCount === 0) {
            return res.status(404).json({ message: 'Product not found' });
        }
        const deletedProductInfo = productInfoResult.rows[0];
        if (kindOf(deletedProductInfo) === 'room') return sendKindError(res, KIND_ERRORS.roomManaged(deletedProductInfo.name));

        // Check for associated sales or purchase orders
        const saleUse = await db.query('SELECT COUNT(*)::int AS count FROM sale_items WHERE product_id = $1', [id]);
        const poUse = await db.query('SELECT COUNT(*)::int AS count FROM purchase_order_items WHERE product_id = $1', [id]);
        if ((saleUse.rows[0].count ?? 0) > 0 || (poUse.rows[0].count ?? 0) > 0) {
            return res.status(400).json({
                message: 'Cannot permanently delete this product because it has associated sales or purchase order history. Please archive it instead.'
            });
        }

        await db.query('DELETE FROM products WHERE id = $1 AND store_id = $2', [id, storeId]);

        await auditService.log(req.user!, 'Product Deleted', `Product: "${deletedProductInfo.name}" (SKU: ${deletedProductInfo.sku})`);
        res.status(200).json({ message: 'Product deleted' });
    } catch (error) {
        console.error(`Error deleting product ${id}:`, error);
        res.status(500).json({ message: 'Error deleting product' });
    }
};

export const archiveProduct = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;
    try {
        const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
        if (!storeId) {
            return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
        }
        const productResult = await db.query('SELECT status, name, item_kind FROM products WHERE id = $1 AND store_id = $2', [id, storeId]);
        if (productResult.rowCount === 0) {
            return res.status(404).json({ message: 'Product not found' });
        }

        const product = productResult.rows[0];
        // A room is retired by archiving the ROOM, which also keeps the
        // booking calendar honest about which rooms still exist.
        if (kindOf(product) === 'room') return sendKindError(res, KIND_ERRORS.roomManaged(product.name));

        // Idempotency: clients can pass `targetStatus` in the body to set an
        // absolute state instead of relying on a toggle. This makes the call
        // safe to retry — re-sending the same target produces the same final
        // state regardless of how many times it lands at the server.
        //
        // Fallback: if `targetStatus` is missing or malformed, behave the
        // way old callers expect (toggle the current state).
        const requested = (req.body && (req.body as any).targetStatus) as
            | string
            | undefined;
        const validTargets = ['active', 'archived'];
        const newStatus = (requested && validTargets.includes(requested))
            ? requested
            : (product.status === 'active' ? 'archived' : 'active');

        // No-op when already in the target state. Return the current row so
        // the client can update its mirror; skip the audit log entry since
        // nothing changed.
        if (product.status === newStatus) {
            const current = await db.query(
                'SELECT * FROM products WHERE id = $1 AND store_id = $2',
                [id, storeId],
            );
            return res.status(200).json(toCamelCase(current.rows[0]));
        }

        const updateResult = await db.query('UPDATE products SET status = $1 WHERE id = $2 AND store_id = $3 RETURNING *', [newStatus, id, storeId]);

        const action = newStatus === 'archived' ? 'Product Archived' : 'Product Restored';
        await auditService.log(req.user!, action, `Product: "${product.name}" (ID: ${id})`);

        res.status(200).json(toCamelCase(updateResult.rows[0]));
    } catch (error) {
        console.error(`Error archiving product ${id}:`, error);
        res.status(500).json({ message: 'Error updating product status' });
    }
};

export const adjustStock = async (req: express.Request, res: express.Response) => {
    const { newQuantity, reason, mode } = req.body as { newQuantity: number; reason: string; mode?: 'absolute' | 'delta' };
    const { id } = req.params;

    if (typeof newQuantity !== 'number' || isNaN(newQuantity) || !reason) {
        return res.status(400).json({ message: 'Enter the new stock count and say why it changed.' });
    }

    const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
    if (!storeId) {
        return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
    }
    // One transaction, the product row locked: the stock change and its
    // journal entry land together or not at all. They used to be two separate
    // writes, so a posting refused (a closed period, a missing account) left
    // the stock changed and the books not — and a sale between the read and
    // the write was silently overwritten by the absolute value.
    const client = await (db as any)._pool.connect();
    try {
        await client.query('BEGIN');
        const productResult = await client.query('SELECT * FROM products WHERE id = $1 AND store_id = $2 FOR UPDATE', [id, storeId]);
        if (productResult.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Product not found' });
        }
        const product = productResult.rows[0];
        const adjustKind = kindOf(product);
        if (!rulesFor(adjustKind).stockAdjustable) {
            await client.query('ROLLBACK');
            return sendKindError(res, KIND_ERRORS.notCounted(product.name, adjustKind));
        }
        const oldQuantity: number = Number(product.stock) || 0;

        let finalStock: number;
        let delta: number | null = null;

        // An explicit mode wins over the legacy reason-string convention below
        // (the desktop app always sends the absolute new stock, whatever the reason).
        if (mode === 'absolute') {
            if (newQuantity < 0) {
                await client.query('ROLLBACK');
                return res.status(400).json({ message: 'Absolute stock cannot be negative.' });
            }
            finalStock = newQuantity;
            delta = finalStock - oldQuantity;
        } else if (mode === 'delta') {
            delta = newQuantity;
            finalStock = Math.max(0, oldQuantity + newQuantity);
        } else if (reason === 'Stock Count') {
            // Absolute set; must be non-negative
            if (newQuantity < 0) {
                await client.query('ROLLBACK');
                return res.status(400).json({ message: 'Stock Count cannot be negative.' });
            }
            finalStock = newQuantity;
            delta = finalStock - oldQuantity;
        } else if (reason === 'Quick adjustment') {
            // Quick +/- buttons send absolute stock
            finalStock = newQuantity;
            delta = finalStock - oldQuantity;
        } else {
            // Treat input as signed delta; clamp at 0
            delta = newQuantity;
            finalStock = Math.max(0, oldQuantity + newQuantity);
        }

        if (!Number.isFinite(finalStock)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'That would leave an impossible stock count. Check the number and try again.' });
        }

        const updateResult = await client.query('UPDATE products SET stock = $1 WHERE id = $2 AND store_id = $3 RETURNING *', [finalStock, id, storeId]);
        // The kind travels with the row: an ingredient's shortfall was cooked,
        // so it is Kitchen Cost rather than stock loss.
        await accountingService.recordStockAdjustment(updateResult.rows[0], oldQuantity, reason, client, storeId);
        await client.query('COMMIT');

        const actionDetail = delta === null ? '' : ` | Change: ${delta >= 0 ? '+' : ''}${delta}`;
        await auditService.log(
            req.user!,
            'Stock Adjusted',
            `Product: "${product.name}" | From: ${oldQuantity} To: ${finalStock}${actionDetail} | Reason: ${reason}`
        );

        // --- Low Stock Check ---
        const updated = updateResult.rows[0];
        if (updated.reorder_point !== null && finalStock <= parseFloat(updated.reorder_point)) {
            try {
                const title = "Low Stock Alert ⚠️";
                const message = `Low stock: ${updated.name} (${finalStock} left). Reorder at: ${updated.reorder_point}. Adjusted by: ${req.user!.name}`;

                const { pushService } = await import('../services/push.service');
                await pushService.sendToStore(storeId, {
                    title: title,
                    body: message,
                    url: `/inventory`
                });
            } catch (e) {
                console.error('Low stock push failed for manual adjustment:', e);
            }
        }

        res.status(200).json(toCamelCase(updated));
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        if (sendIfBooksLocked(res, error)) return;
        console.error(`Error adjusting stock for product ${id}:`, error);
        res.status(500).json({ message: 'Error adjusting stock' });
    } finally {
        client.release();
    }
};

import { externalProductService } from '../services/externalProduct.service';

export const lookupExternalProduct = async (req: express.Request, res: express.Response) => {
    const { barcode } = req.params;
    try {
        if (!barcode) {
            return res.status(400).json({ message: 'Barcode is required' });
        }

        const productData = await externalProductService.lookupByBarcode(barcode);

        if (!productData) {
            return res.status(404).json({ message: 'We couldn’t find that barcode in the global catalogue. Enter the item’s details yourself.' });
        }

        res.status(200).json(productData);
    } catch (error) {
        console.error(`Error looking up external product ${barcode}:`, error);
        res.status(500).json({ message: 'Error performing external lookup' });
    }
};

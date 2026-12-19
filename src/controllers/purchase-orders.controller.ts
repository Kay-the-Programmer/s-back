import { addBatch } from '../services/inventory-depth.service';
import { kindOf, rulesFor, KIND_ERRORS, sendKindError, KindError } from '../services/itemKind';
import express from 'express';
import db from '../db_client';
import { PurchaseOrder, ReceptionEvent, SupplierInvoice } from '../types';
import { generateId, toCamelCase } from '../utils/helpers';
import { auditService } from '../services/audit.service';
import { accountingService } from '../services/accounting.service';
import { adminDb } from '../firebase';
import { isLow, reorderQuantity, thresholdFor } from '../services/reorder';

export const getPurchaseOrders = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
        if (!storeId) {
            return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
        }
        const result = await db.query(`
            SELECT po.*,
                   COALESCE(json_agg(DISTINCT poi.*) FILTER (WHERE poi.id IS NOT NULL), '[]') as items
            FROM purchase_orders po
                     LEFT JOIN purchase_order_items poi ON po.id = poi.po_id AND poi.store_id = po.store_id
            WHERE po.store_id = $1
            GROUP BY po.id, po.created_at
            ORDER BY po.created_at DESC
        `, [storeId]);
        // Note: This simplified query doesn't fetch reception history. A more complex query would be needed.
        res.status(200).json(toCamelCase(result.rows));
    } catch (error) {
        console.error('Error fetching purchase orders:', error);
        res.status(500).json({ message: 'Error fetching purchase orders' });
    }
};

const r2 = (n: number) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/**
 * A purchase order's money is worked out here, from its lines — never taken
 * from the client, whose subtotal and total used to be stored as sent.
 */
const poTotals = (items: any[], shippingCost: unknown, tax: unknown) => {
    const subtotal = r2((items || []).reduce((a, i) => a + (Number(i.quantity) || 0) * (Number(i.costPrice) || 0), 0));
    const shipping = Math.max(0, Number(shippingCost) || 0);
    const t = Math.max(0, Number(tax) || 0);
    return { subtotal, shipping: r2(shipping), tax: r2(t), total: r2(subtotal + shipping + t) };
};

const badLine = (items: any[]): string | null => {
    if (!Array.isArray(items) || items.length === 0) return 'A purchase order needs at least one item.';
    for (const i of items) {
        if (!i?.productId) return 'Every line needs a product.';
        if (!(Number(i.quantity) > 0)) return 'Every line needs a quantity above zero.';
        if (!(Number(i.costPrice) >= 0)) return 'A cost price cannot be negative.';
    }
    return null;
};

/**
 * A line for something that cannot be bought: a dish (buy what goes into it, as
 * ingredients) or a room. Lines already on an order are let through so an
 * order raised before item kinds existed can still be edited and received.
 */
const unpurchasableLine = async (
    storeId: string, items: any[], alreadyOnOrder: Set<string> = new Set(),
): Promise<KindError | null> => {
    const ids = [...new Set((items || []).map((i: any) => String(i?.productId || '')).filter(id => id && !alreadyOnOrder.has(id)))];
    if (!ids.length) return null;
    const rows = (await db.query(
        'SELECT id, name, item_kind, track_stock FROM products WHERE store_id = $1 AND id = ANY($2::text[])',
        [storeId, ids],
    )).rows;
    for (const row of rows) {
        const kind = kindOf(row);
        if (!rulesFor(kind).purchasable) return KIND_ERRORS.notPurchasable(row.name, kind);
    }
    return null;
};

export const createPurchaseOrder = async (req: express.Request, res: express.Response) => {
    const { items, ...poData } = req.body;
    const id = generateId('po');
    const poNumber = `PO-${Date.now().toString().slice(-6)}`;
    const createdAt = new Date().toISOString();
    const client = await (db as any)._pool.connect();

    try {
        const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
        if (!storeId) {
            return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
        }

        // The supplier is optional — an order can be raised before the store has
        // settled on who it is buying from, and named later. When one IS given it
        // must belong to this store, so a bad id still fails clearly rather than
        // as an opaque foreign-key error.
        const supplierId = poData.supplierId || null;
        if (supplierId) {
            const supplierCheck = await db.query('SELECT id FROM suppliers WHERE id = $1 AND store_id = $2', [supplierId, storeId]);
            if (supplierCheck.rowCount === 0) {
                return res.status(400).json({ message: 'Selected supplier was not found for this store.' });
            }
        }
        // supplier_name is NOT NULL and is what every list and print-out shows,
        // so an unassigned order carries a readable placeholder.
        const supplierName = supplierId ? (poData.supplierName || '') : (poData.supplierName || 'Unassigned supplier');
        const lineProblem = badLine(items);
        if (lineProblem) return res.status(400).json({ message: lineProblem });
        const kindProblem = await unpurchasableLine(storeId, items);
        if (kindProblem) return sendKindError(res, kindProblem);
        const totals = poTotals(items, poData.shippingCost, poData.tax);

        await client.query('BEGIN');

        const poResult = await client.query(
            'INSERT INTO purchase_orders (id, po_number, supplier_id, supplier_name, status, created_at, ordered_at, expected_at, notes, subtotal, shipping_cost, tax, total, store_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING *',
            [id, poNumber, supplierId, supplierName, poData.status, createdAt, poData.orderedAt, poData.expectedAt, poData.notes, totals.subtotal, totals.shipping, totals.tax, totals.total, storeId]
        );
        const newPO = toCamelCase(poResult.rows[0]);

        for (const item of items) {
            await client.query(
                'INSERT INTO purchase_order_items (po_id, product_id, product_name, sku, quantity, cost_price, received_quantity, store_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
                // Honor pre-received quantities (e.g. a PO recorded after the goods
                // already arrived via the "Receiving Stock" quick flow).
                [id, item.productId, item.productName, item.sku, item.quantity, item.costPrice, item.receivedQuantity || 0, storeId]
            );
        }

        // The supplier bill follows goods received, not goods ordered: a new
        // order normally has no bill yet. One recorded as already received
        // (the Inventory "record as purchase" flow) gets its bill right away.
        await accountingService.syncSupplierBillForPO(id, storeId, client);

        await client.query('COMMIT');

        // --- Trigger Email Extension for PO Confirmation ---
        if (poData.supplierId && adminDb) {
            try {
                const supplierResult = await db.query('SELECT email, name FROM suppliers WHERE id = $1 AND store_id = $2', [poData.supplierId, storeId]);
                if (supplierResult.rowCount && supplierResult.rowCount > 0 && supplierResult.rows[0].email) {
                    const supplier = supplierResult.rows[0];
                    const emailHtml = `
                        <h2>Purchase Order: ${poNumber}</h2>
                        <p>Hi ${supplier.name || 'Supplier'},</p>
                        <p>Please find attached our purchase order request:</p>
                        <ul>
                            ${items.map((item: any) => `<li>${item.quantity}x ${item.productName || item.sku || item.productId}</li>`).join('')}
                        </ul>
                        <p><strong>Total Value:</strong> ${poData.total}</p>
                        <p>Expected Date: ${poData.expectedAt || 'Not specified'}</p>
                    `;

                    await adminDb.collection('mail').add({
                        to: supplier.email,
                        message: {
                            subject: `New Purchase Order - ${poNumber}`,
                            html: emailHtml
                        }
                    });
                    console.log(`Added PO email for ${poNumber} to Firestore mail collection.`);
                }
            } catch (emailError) {
                console.error('Failed to trigger PO confirmation email:', emailError);
            }
        }
        // ----------------------------------------------------

        auditService.log(req.user!, 'Purchase Order Created', `PO Number: ${poNumber}`);
        res.status(201).json({ ...newPO, items });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error creating PO:', error);
        res.status(500).json({ message: 'Error creating purchase order' });
    } finally {
        client.release();
    }
};

export const updatePurchaseOrder = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;
    const { items, ...poData } = req.body;
    const client = await (db as any)._pool.connect();

    try {
        const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
        if (!storeId) {
            return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
        }
        const lineProblem = badLine(items);
        if (lineProblem) return res.status(400).json({ message: lineProblem });
        const existingLines = new Set<string>((await db.query(
            'SELECT product_id FROM purchase_order_items WHERE po_id = $1 AND store_id = $2', [id, storeId],
        )).rows.map((r: any) => String(r.product_id)));
        const kindProblem = await unpurchasableLine(storeId, items, existingLines);
        if (kindProblem) return sendKindError(res, kindProblem);

        await client.query('BEGIN');

        const oldPOResult = await client.query('SELECT status FROM purchase_orders WHERE id = $1 AND store_id = $2 FOR UPDATE', [id, storeId]);
        if (oldPOResult.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Purchase Order not found' });
        }
        const oldStatus = oldPOResult.rows[0].status;

        /**
         * What has been RECEIVED is history: its quantity and its cost were
         * posted to Inventory and GR/IR when the goods arrived. An edit may
         * add lines, change what is still to come, or cancel the rest — but it
         * may not rewrite a received line, and it may not say goods arrived
         * (that is what Receive does, with its postings). Rewriting the cost of
         * received goods left the difference stranded in GR/IR for good.
         */
        const existing = await client.query(
            'SELECT product_id, quantity, cost_price, received_quantity FROM purchase_order_items WHERE po_id = $1 AND store_id = $2 FOR UPDATE',
            [id, storeId],
        );
        const received = new Map<string, { qty: number; cost: number }>();
        for (const r of existing.rows) {
            const q = Number(r.received_quantity) || 0;
            if (q > 0) received.set(r.product_id, { qty: q, cost: Number(r.cost_price) || 0 });
        }
        for (const [productId, rec] of received) {
            const line = items.find((i: any) => i.productId === productId);
            if (!line) {
                await client.query('ROLLBACK');
                return res.status(400).json({ message: 'A line that has already been received cannot be removed from the order.' });
            }
            if (Math.abs((Number(line.costPrice) || 0) - rec.cost) > 0.0001) {
                await client.query('ROLLBACK');
                return res.status(400).json({
                    message: `The cost of goods already received cannot be changed here (it was ${rec.cost.toFixed(2)}). Correct the product's cost price, or record the difference on the supplier's bill.`,
                    code: 'RECEIVED_COST_LOCKED',
                });
            }
            if (Number(line.quantity) < rec.qty - 0.0001) {
                await client.query('ROLLBACK');
                return res.status(400).json({ message: `You cannot order fewer than the ${rec.qty} already received.` });
            }
        }

        const anyReceived = received.size > 0;
        const allReceived = anyReceived && items.every((i: any) => (received.get(i.productId)?.qty || 0) >= Number(i.quantity) - 0.0001);
        const wanted = String(poData.status || '');
        const cancelling = wanted === 'canceled' || wanted === 'cancelled';
        const status = cancelling ? 'canceled'
            : allReceived ? 'received'
            : anyReceived ? 'partially_received'
            : ['draft', 'ordered'].includes(wanted) ? wanted
            : oldStatus;
        const totals = poTotals(items, poData.shippingCost, poData.tax);

        const poResult = await client.query(
            'UPDATE purchase_orders SET supplier_id=$1, supplier_name=$2, status=$3, ordered_at=$4, expected_at=$5, notes=$6, subtotal=$7, shipping_cost=$8, tax=$9, total=$10 WHERE id=$11 AND store_id=$12 RETURNING *',
            [
                poData.supplierId || null,
                poData.supplierId ? (poData.supplierName || '') : (poData.supplierName || 'Unassigned supplier'),
                status, poData.orderedAt, poData.expectedAt, poData.notes,
                totals.subtotal, totals.shipping, totals.tax, totals.total, id, storeId,
            ]
        );
        const updatedPO = toCamelCase(poResult.rows[0]);

        await client.query('DELETE FROM purchase_order_items WHERE po_id = $1 AND store_id = $2', [id, storeId]);
        for (const item of items) {
            await client.query(
                'INSERT INTO purchase_order_items (po_id, product_id, product_name, sku, quantity, cost_price, received_quantity, store_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
                [id, item.productId, item.productName, item.sku, item.quantity, item.costPrice, received.get(item.productId)?.qty || 0, storeId]
            );
        }

        // Keep the bill at the value received — an edit, a supplier change or a
        // cancellation can all move it (cancelling drops the undelivered part).
        await accountingService.syncSupplierBillForPO(id, storeId, client);

        await client.query('COMMIT');

        if (oldStatus === 'draft' && updatedPO.status === 'ordered') {
            auditService.log(req.user!, 'Purchase Order Placed', `PO Number: ${updatedPO.poNumber}`);

            // Notify staff/admin about new PO placed (if relevant)
            try {
                const { pushService } = await import('../services/push.service');
                await pushService.sendToStore(storeId, {
                    title: 'PO Placed 📦',
                    body: `Purchase Order ${updatedPO.poNumber} has been placed.`,
                    url: `/purchase-orders/${id}`
                }, ['admin', 'inventory_manager']);
            } catch (pushErr) {
                console.error('Push failed for PO update:', pushErr);
            }
        } else {
            auditService.log(req.user!, 'Purchase Order Updated', `PO Number: ${updatedPO.poNumber}`);
        }
        res.status(200).json({ ...updatedPO, items });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error(`Error updating PO ${id}:`, error);
        res.status(500).json({ message: 'Error updating purchase order' });
    } finally {
        client.release();
    }
};

export const deletePurchaseOrder = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;
    try {
        const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
        if (!storeId) {
            return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
        }
        const poResult = await db.query("SELECT status, po_number FROM purchase_orders WHERE id = $1 AND store_id = $2", [id, storeId]);
        if (poResult.rowCount === 0) {
            return res.status(404).json({ message: 'Purchase Order not found' });
        }
        const po = poResult.rows[0];
        if (po.status !== 'draft') {
            return res.status(400).json({ message: 'Only draft purchase orders can be deleted.' });
        }

        // ON DELETE CASCADE will handle deleting items
        await db.query('DELETE FROM purchase_orders WHERE id = $1 AND store_id = $2', [id, storeId]);
        auditService.log(req.user!, 'Purchase Order Deleted', `PO Number: ${po.po_number}`);
        res.status(200).json({ message: 'Purchase Order deleted' });
    } catch (error) {
        console.error(`Error deleting PO ${id}:`, error);
        res.status(500).json({ message: 'Error deleting purchase order' });
    }
};

export const receiveItems = async (req: express.Request, res: express.Response) => {
    const { id } = req.params;
    const rawItems: { productId: string, quantity: number, batchNo?: string, expiryDate?: string }[] = req.body;
    const client = await (db as any)._pool.connect();

    try {
        const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
        if (!storeId) {
            return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
        }
        if (!Array.isArray(rawItems)) {
            return res.status(400).json({ message: 'Send the items received as a list.' });
        }
        await client.query('BEGIN');

        // Lock the order for the rest of this transaction. Two receipts of the
        // same delivery (a double tap, a retry, two devices) now run one after
        // the other, and the second sees what the first already booked.
        const poCheck = await client.query(
            'SELECT id, status FROM purchase_orders WHERE id = $1 AND store_id = $2 FOR UPDATE',
            [id, storeId],
        );
        if (poCheck.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Purchase Order not found' });
        }
        const poStatus = poCheck.rows[0].status;
        if (poStatus === 'received' || poStatus === 'canceled') {
            await client.query('ROLLBACK');
            return res.status(409).json({
                message: poStatus === 'received'
                    ? 'This order has already been fully received — nothing was added again.'
                    : 'This order was cancelled, so stock cannot be received against it.',
            });
        }

        const poItemsResult = await client.query(
            'SELECT product_id, cost_price, quantity, received_quantity FROM purchase_order_items WHERE po_id = $1 AND store_id = $2 FOR UPDATE',
            [id, storeId],
        );
        const poItemsMap = new Map<string, number>(poItemsResult.rows.map((row: any) => [row.product_id, parseFloat(row.cost_price)]));
        const outstanding = new Map<string, number>(poItemsResult.rows.map((row: any) => [
            row.product_id,
            Math.max(0, Math.round(((Number(row.quantity) || 0) - (Number(row.received_quantity) || 0)) * 100) / 100),
        ]));

        // Merge repeated lines, drop non-positive amounts, and never book more
        // than is still outstanding on the order — the excess of a duplicate
        // submit is exactly what used to be counted twice.
        const requested = new Map<string, number>();
        for (const it of rawItems) {
            const q = Math.round((parseFloat(String(it?.quantity)) || 0) * 100) / 100;
            if (!it?.productId || !(q > 0)) continue;
            requested.set(it.productId, (requested.get(it.productId) || 0) + q);
        }
        // Batch number and expiry date per line, for stock that spoils.
        const batchInfo = new Map<string, { batchNo: string | null; expiryDate: string | null }>();
        for (const it of rawItems) {
            const exp = it?.expiryDate ? String(it.expiryDate).slice(0, 10) : null;
            const bn = it?.batchNo ? String(it.batchNo).trim().slice(0, 60) : null;
            if (it?.productId && (bn || (exp && /^\d{4}-\d{2}-\d{2}$/.test(exp))) && !batchInfo.has(it.productId)) {
                batchInfo.set(it.productId, { batchNo: bn, expiryDate: exp && /^\d{4}-\d{2}-\d{2}$/.test(exp) ? exp : null });
            }
        }
        const receivedItems: { productId: string, quantity: number }[] = [];
        let capped = false;
        for (const [productId, q] of requested) {
            if (!outstanding.has(productId)) continue; // not on this order
            const left = outstanding.get(productId)!;
            const take = Math.min(q, left);
            if (take < q) capped = true;
            if (take > 0) receivedItems.push({ productId, quantity: take });
        }
        if (receivedItems.length === 0) {
            await client.query('ROLLBACK');
            return res.status(409).json({ message: 'Nothing is left to receive on this order — it may already have been received.' });
        }

        for (const item of receivedItems) {
            // 1. Update received quantity on PO
            await client.query('UPDATE purchase_order_items SET received_quantity = received_quantity + $1 WHERE po_id = $2 AND product_id = $3 AND store_id = $4', [item.quantity, id, item.productId, storeId]);

            // 2. WAC Calculation & Stock Update
            const productResult = await client.query('SELECT stock, cost_price, track_stock FROM products WHERE id = $1 AND store_id = $2', [item.productId, storeId]);
            if (productResult.rowCount > 0) {
                const oldStock = parseFloat(productResult.rows[0].stock || 0);
                const oldCost = parseFloat(productResult.rows[0].cost_price || 0);
                const tracksStock = productResult.rows[0].track_stock !== false;
                const incomingQty = parseFloat(String(item.quantity));
                const incomingCost: number = poItemsMap.get(item.productId) || 0;

                let newCost = oldCost;
                if (oldStock + incomingQty > 0) {
                    if (oldStock <= 0) {
                        newCost = incomingCost;
                    } else {
                        // (Old Value + New Value) / Total Quantity
                        newCost = ((oldStock * oldCost) + (incomingQty * incomingCost)) / (oldStock + incomingQty);
                    }
                }

                /**
                 * An item that holds no stock takes the cost but not the count.
                 *
                 * The sale of a made-to-order item never decrements it, so
                 * adding to it on receipt would make the number climb forever
                 * and take the Inventory account with it. The new cost price
                 * is still recorded — it is what the item is worth and what
                 * the next margin is worked out from.
                 */
                // Two statements rather than one with a swapped text: an
                // unreferenced $1 leaves Postgres unable to infer its type and
                // the whole receipt 500s.
                if (tracksStock) {
                    await client.query(
                        'UPDATE products SET stock = stock + $1, cost_price = $2 WHERE id = $3 AND store_id = $4',
                        [incomingQty, newCost, item.productId, storeId]
                    );
                    const info = batchInfo.get(item.productId);
                    if (info) {
                        await addBatch(client, { storeId, productId: item.productId, quantity: incomingQty, batchNo: info.batchNo,
                                                 expiryDate: info.expiryDate, unitCost: incomingCost, source: 'purchase_order', sourceId: id });
                    }
                } else {
                    await client.query(
                        'UPDATE products SET cost_price = $1 WHERE id = $2 AND store_id = $3',
                        [newCost, item.productId, storeId]
                    );
                }
            }
        }

        // Update PO status
        const itemsResult = await client.query('SELECT quantity, received_quantity, cost_price, product_id FROM purchase_order_items WHERE po_id = $1 AND store_id = $2', [id, storeId]);
        const allReceived = itemsResult.rows.every((item: any) => item.received_quantity >= item.quantity);
        const newStatus = allReceived ? 'received' : 'partially_received';
        const receivedAt = new Date().toISOString();

        const updatedPOResult = await client.query('UPDATE purchase_orders SET status = $1, received_at = $2 WHERE id = $3 AND store_id = $4 RETURNING *', [newStatus, receivedAt, id, storeId]);
        const updatedPO = toCamelCase(updatedPOResult.rows[0]);

        // Record the physical reception in the journal (Debit Inventory, Credit AP)
        // We only record the journal entry for the items JUST received in this call
        await accountingService.recordPurchaseOrderReception(
            id,
            updatedPO.poNumber,
            receivedItems.map(ri => {
                const itemData = itemsResult.rows.find((row: any) => row.product_id === ri.productId);
                return {
                    productId: ri.productId,
                    quantity: ri.quantity,
                    costPrice: itemData ? parseFloat(itemData.cost_price) : 0
                };
            }),
            client,
            storeId
        );

        // The supplier bill grows with what has arrived (it is no longer raised
        // in full when the order is placed).
        await accountingService.syncSupplierBillForPO(id, storeId, client);

        await client.query('COMMIT');

        auditService.log(req.user!, 'PO Stock Received', `PO ID: ${id} | ${receivedItems.length} item types.`);

        // Answer first: the stock is booked. The notification (push, and any
        // email behind it) used to be awaited before replying, which held the
        // screen on a stale "open" order for seconds — long enough to receive
        // the same delivery again.
        res.status(200).json({ ...updatedPO, receivedItems, capped });

        // --- Push Notification for Stock Reception (fire-and-forget) ---
        void (async () => {
            try {
                const { pushService } = await import('../services/push.service');
                await pushService.sendToStore(storeId, {
                    title: 'Stock Received! 📥',
                    body: `Stock for PO ${updatedPO.poNumber} has been ${updatedPO.status === 'received' ? 'fully' : 'partially'} received.`,
                    url: `/purchase-orders/${id}`
                });
            } catch (pushErr) {
                console.error('Push failed for PO reception:', pushErr);
            }
        })();
    } catch (error) {
        await client.query('ROLLBACK');
        console.error(`Error receiving items for PO ${id}:`, error);
        res.status(500).json({ message: 'Error receiving items' });
    } finally {
        client.release();
    }
};

/**
 * Reorder suggestions — one draft purchase order per supplier, covering every
 * active product at or below its reorder point. This is the server half of the
 * AUTO_REORDER add-on: the maths lives here rather than in the browser so the
 * entitlement is actually enforceable (a client-side generator can simply be
 * un-hidden). Mirrors `generateReorderDrafts` in the web client's poModel.
 *
 * Suggested quantity tops stock back up to reorderPoint + safetyStock, never
 * less than one unit. Drafts are returned richest-first, as the UI lists them.
 */
export const getReorderSuggestions = async (req: express.Request, res: express.Response) => {
    try {
        const storeId = (req as any).tenant?.storeId || req.user?.currentStoreId;
        if (!storeId) return res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });

        const settings = await db.query('SELECT tax_rate, low_stock_threshold FROM store_settings WHERE store_id = $1', [storeId]);
        const taxRate = Number(settings.rows[0]?.tax_rate) || 0;
        const storeThreshold = settings.rows[0]?.low_stock_threshold;

        // Every active product is a candidate; the shared rule (services/reorder)
        // decides which are low, so this agrees with the low-stock alert. A
        // product with no supplier (or one pointing at a deleted supplier) is
        // still suggested, under supplierId null, for the buyer to assign.
        const { rows: candidates } = await db.query(`
            SELECT p.id, p.name, p.sku, p.cost_price, p.stock, p.reorder_point, p.safety_stock,
                   p.unit_of_measure, p.units_per_carton,
                   s.id AS supplier_id, s.name AS supplier_name
            FROM products p
                     LEFT JOIN suppliers s ON s.id = p.supplier_id AND s.store_id = p.store_id
            WHERE p.store_id = $1
              AND p.status = 'active'
              AND p.track_stock IS NOT FALSE
            ORDER BY s.name NULLS LAST, p.name
        `, [storeId]);

        const rows = candidates.filter(r => isLow({ stock: r.stock, reorderPoint: r.reorder_point }, storeThreshold));

        type DraftItem = {
            productId: string; productName: string; sku: string; quantity: number; costPrice: number; receivedQuantity: number;
            stock: number; threshold: number; unitOfMeasure: string; unitsPerCarton: number | null;
        };
        type Draft = { supplierId: string | null; supplierName: string | null; items: DraftItem[] };
        const bySupplier = new Map<string, Draft>();
        for (const r of rows) {
            const input = {
                stock: r.stock, reorderPoint: r.reorder_point, safetyStock: r.safety_stock,
                unitsPerCarton: r.units_per_carton, unitOfMeasure: r.unit_of_measure,
            };
            const key = r.supplier_id || '';
            const draft: Draft = bySupplier.get(key)
                || { supplierId: r.supplier_id || null, supplierName: r.supplier_id ? (r.supplier_name || 'Supplier') : null, items: [] };
            draft.items.push({
                productId: r.id, productName: r.name, sku: r.sku,
                quantity: reorderQuantity(input, storeThreshold),
                costPrice: Number(r.cost_price) || 0, receivedQuantity: 0,
                stock: Number(r.stock) || 0,
                threshold: thresholdFor(r.reorder_point, storeThreshold),
                unitOfMeasure: r.unit_of_measure === 'kg' ? 'kg' : 'unit',
                unitsPerCarton: r.units_per_carton ? Number(r.units_per_carton) : null,
            });
            bySupplier.set(key, draft);
        }

        const drafts = Array.from(bySupplier.values()).map(d => {
            const subtotal = d.items.reduce((s, it) => s + it.quantity * it.costPrice, 0);
            const units = d.items.reduce((s, it) => s + it.quantity, 0);
            const tax = subtotal * (taxRate / 100);
            return { ...d, units, subtotal, tax, total: subtotal + tax };
        // Biggest orders first; the "no supplier yet" group always last.
        }).sort((a, b) => (a.supplierId ? 0 : 1) - (b.supplierId ? 0 : 1) || b.total - a.total);

        res.status(200).json({ drafts });
    } catch (error) {
        console.error('Error building reorder suggestions:', error);
        res.status(500).json({ message: 'Error building reorder suggestions' });
    }
};

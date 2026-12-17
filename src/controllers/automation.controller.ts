import express from 'express';
import * as svc from '../services/automation.service';
import { auditService } from '../services/audit.service';
import { externalProductService } from '../services/externalProduct.service';

const storeOf = (req: express.Request) => (req as any).tenant?.storeId || req.user?.currentStoreId;
const NO_STORE = { message: 'No shop is selected. Pick one from My Shops and try again.' };

const ids = (body: any): string[] | null => {
    const list = body?.productIds;
    if (!Array.isArray(list) || list.length === 0 || list.length > 1000) return null;
    return list.filter((x: unknown) => typeof x === 'string');
};

const handle = (label: string, fn: (req: express.Request, res: express.Response, storeId: string) => Promise<unknown>) =>
    async (req: express.Request, res: express.Response) => {
        const storeId = storeOf(req);
        if (!storeId) return res.status(400).json(NO_STORE);
        try { await fn(req, res, storeId); }
        catch (error) {
            console.error(`Error in ${label}:`, error);
            res.status(500).json({ message: `Could not load ${label}. Please try again.` });
        }
    };

export const getReorderPoints = handle('reorder points', async (_req, res, storeId) => {
    res.json({ items: await svc.reorderPointSuggestions(storeId) });
});

export const applyReorderPoints = handle('reorder points', async (req, res, storeId) => {
    const productIds = ids(req.body);
    if (!productIds) return res.status(400).json({ message: 'Pick at least one product.' });
    const applied = await svc.applyReorderPoints(storeId, productIds);
    try { auditService.log(req.user!, 'Reorder Points Learned', `${applied.length} product(s) updated from sales history`); } catch { /* non-fatal */ }
    res.json({ applied });
});

export const getStockHealth = handle('stock health', async (_req, res, storeId) => {
    res.json({ items: await svc.stockHealth(storeId) });
});

export const getPriceSuggestions = handle('price suggestions', async (_req, res, storeId) => {
    res.json({ items: await svc.priceSuggestions(storeId) });
});

export const applyPrices = handle('price suggestions', async (req, res, storeId) => {
    const productIds = ids(req.body);
    if (!productIds) return res.status(400).json({ message: 'Pick at least one product.' });
    const applied = await svc.applyPrices(storeId, productIds);
    try {
        auditService.log(req.user!, 'Prices Updated To Keep Margin',
            applied.map(a => `${a.sku}: ${a.price} → ${a.suggestedPrice}`).join('; ').slice(0, 2000));
    } catch { /* non-fatal */ }
    res.json({ applied });
});

/**
 * Unknown barcode → everything needed to create the product in one step:
 * the shop's own match if there is one, else a public-database name (when a
 * lookup key is configured), plus a starting price from the usual margin.
 */
export const lookupBarcode = handle('barcode lookup', async (req, res, storeId) => {
    const code = String(req.params.code || '').trim();
    if (!code || code.length > 64) return res.status(400).json({ message: 'Scan or type a barcode.' });
    const existing = await svc.findByBarcode(storeId, code);
    if (existing) return res.json({ found: true, product: existing });

    const cost = Number(req.query.cost);
    const categoryId = typeof req.query.categoryId === 'string' ? req.query.categoryId : null;
    let external = null;
    try { external = await externalProductService.lookupByBarcode(code); } catch { /* lookup is best-effort */ }
    res.json({
        found: false,
        barcode: code,
        suggestion: external ? { name: external.name, brand: external.brand, unitOfMeasure: external.unitOfMeasure || 'unit' } : null,
        price: Number.isFinite(cost) && cost > 0 ? await svc.suggestNewPrice(storeId, cost, categoryId) : null,
    });
});

export const getDaySummary = handle('day summary', async (req, res, storeId) => {
    const date = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)
        ? req.query.date : svc.localNow().date;
    res.json({ date, ...(await svc.daySummary(storeId, date)) });
});

/** Starting price for a new product at this cost (category margin → shop margin → 25%). */
export const getPriceForCost = handle('price suggestion', async (req, res, storeId) => {
    const cost = Number(req.query.cost);
    if (!(cost > 0)) return res.status(400).json({ message: 'Enter what you paid first.' });
    const categoryId = typeof req.query.categoryId === 'string' && req.query.categoryId ? req.query.categoryId : null;
    res.json(await svc.suggestNewPrice(storeId, cost, categoryId));
});

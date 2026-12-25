import express from 'express';
import db from '../db_client';
import { auditService } from '../services/audit.service';
import { sendIfBooksLocked } from '../services/accounting.service';
import { fixPastCosts, loadPastCosts, PastCostError } from '../services/past-costs.service';

const NO_SHOP = 'No shop is selected. Pick one from My Shops and try again.';

const storeOf = (req: express.Request): string | undefined =>
    (req as any).tenant?.storeId || req.user?.currentStoreId || undefined;

const fail = (res: express.Response, error: any) => {
    if (sendIfBooksLocked(res, error)) return;
    if (error instanceof PastCostError) return res.status(error.status).json({ message: error.message });
    console.error('Past costs:', error);
    res.status(500).json({ message: 'Could not update past sales. Nothing was changed. Try again.' });
};

/** GET /products/:id/past-costs: past sales recorded at a cost other than today's. */
export const getPastCosts = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return res.status(400).json({ message: NO_SHOP });
    try {
        res.json(await loadPastCosts(req.params.id, storeId));
    } catch (error) { fail(res, error); }
};

/** POST /products/:id/past-costs { costs, cost }: those costs were a mistake; use today's. */
export const postPastCosts = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return res.status(400).json({ message: NO_SHOP });
    const costs: number[] = Array.isArray(req.body?.costs) ? req.body.costs.map(Number) : [];
    const cost = Number(req.body?.cost);
    if (!costs.length || costs.length > 500 || costs.some(c => !Number.isFinite(c) || c < 0) || !Number.isFinite(cost)) {
        return res.status(400).json({ message: 'Choose which cost was wrong.' });
    }
    const client = await (db as any)._pool.connect();
    let done;
    try {
        await client.query('BEGIN');
        done = await fixPastCosts(client, req.params.id, storeId, costs, cost);
        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        return fail(res, error);
    } finally {
        client.release();
    }
    await auditService.log(req.user!, 'Past Sales Cost Fixed',
        `Product: "${done.name}" (ID: ${req.params.id}) | ${done.sales} sales from ${costs.map(c => c.toFixed(2)).join(', ')} to ${done.cost.toFixed(2)}`);
    res.json(done);
};

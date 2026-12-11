/**
 * HTTP for the deterministic agent.
 *
 * Thin on purpose: every decision — what an utterance means, who may run it,
 * what will change, whether a manager is needed — belongs to
 * services/agent and is tested there without a server. This file resolves the
 * store, builds the context, and translates thrown errors into statuses.
 *
 * The premium gate is the same one the old chat used (`MODULES.AI_ASSISTANT`),
 * so turning the assistant into an agent does not change what a shop is
 * paying for.
 */

import express from 'express';
import db from '../db_client';
import { MODULES, isModuleEnabled } from '../services/entitlements.service';
import { DEFAULT_POLICY, POLICY_LABELS, parsePolicy } from '../services/agent/policy';
import { loadStoreConfig, savePolicy } from '../services/agent/queries';
import { catalogueFor } from '../services/agent/registry';
import { AgentError, PLAN_TTL_SECONDS, ask, buildContext, confirm, runAction, sweep } from '../services/agent/runner';
import { auditService } from '../services/audit.service';

const storeOf = (req: express.Request): string | null =>
    (req as any).tenant?.storeId || req.user?.currentStoreId || null;

const userOf = (req: express.Request) => ({
    id: String(req.user?.id ?? ''),
    name: String(req.user?.name ?? ''),
    role: String(req.user?.role ?? ''),
});

/**
 * Resolve the store, and check the shop is paying for the assistant.
 *
 * Returns null when it has already answered, so every handler can `if (!gate)
 * return;` without repeating the reasoning.
 */
const gate = async (req: express.Request, res: express.Response): Promise<string | null> => {
    const storeId = storeOf(req);
    if (!storeId) {
        res.status(400).json({ message: 'No shop is selected. Pick one from My Shops and try again.' });
        return null;
    }
    if (req.user?.role !== 'superadmin' && !(await isModuleEnabled(storeId, MODULES.AI_ASSISTANT))) {
        res.status(402).json({
            message: 'The business assistant is part of a paid plan. Upgrade to switch it on.',
            module: MODULES.AI_ASSISTANT,
        });
        return null;
    }
    return storeId;
};

const fail = (res: express.Response, e: any, fallback: string) => {
    if (e instanceof AgentError) return res.status(e.status).json({ message: e.message });
    console.error(`[agent] ${fallback}:`, e);
    return res.status(500).json({ message: fallback });
};

/** GET /agent/catalogue — everything this user may ask for, and how. */
export const getCatalogue = async (req: express.Request, res: express.Response) => {
    const storeId = await gate(req, res);
    if (!storeId) return;
    try {
        const cfg = await loadStoreConfig(storeId);
        res.json({
            actions: catalogueFor(req.user?.role),
            policy: cfg.policy,
            policyLabels: POLICY_LABELS,
            policyDefaults: DEFAULT_POLICY,
            planTtlSeconds: PLAN_TTL_SECONDS,
            currency: cfg.currency,
        });
    } catch (e) {
        fail(res, e, 'Could not load what the assistant can do');
    }
};

/**
 * POST /agent/ask — one sentence in, one deterministic answer out.
 *
 * `asOf` is accepted so a client (or a test) can replay a question against the
 * instant the original run was anchored to and get the same figures back.
 */
export const postAsk = async (req: express.Request, res: express.Response) => {
    const storeId = await gate(req, res);
    if (!storeId) return;
    const query = typeof req.body?.query === 'string' ? req.body.query : '';
    if (!query.trim()) return res.status(400).json({ message: 'Ask a question.' });
    try {
        const asOf = req.body?.asOf ? new Date(req.body.asOf) : undefined;
        const ctx = await buildContext(storeId, userOf(req), Number.isNaN(asOf?.getTime()) ? undefined : asOf);
        res.json(await ask(ctx, query));
    } catch (e) {
        fail(res, e, 'Could not answer that');
    }
};

/** POST /agent/actions/:id/run — run one action with explicit params. */
export const postRun = async (req: express.Request, res: express.Response) => {
    const storeId = await gate(req, res);
    if (!storeId) return;
    try {
        const params = (req.body?.params && typeof req.body.params === 'object' ? req.body.params : {}) as Record<string, unknown>;
        const ctx = await buildContext(storeId, userOf(req));
        res.json(await runAction(ctx, String(req.params.id), params, String(req.body?.query ?? '')));
    } catch (e) {
        fail(res, e, 'Could not run that');
    }
};

/**
 * POST /agent/confirm — apply a plan that was proposed earlier.
 *
 * The hash is required, not optional. Confirming without quoting what you read
 * is confirming "whatever it is now", which is the thing this endpoint exists
 * to prevent.
 */
export const postConfirm = async (req: express.Request, res: express.Response) => {
    const storeId = await gate(req, res);
    if (!storeId) return;
    const planId = typeof req.body?.planId === 'string' ? req.body.planId : '';
    const planHash = typeof req.body?.planHash === 'string' ? req.body.planHash : '';
    if (!planId || !planHash) {
        return res.status(400).json({ message: 'Confirming needs the plan it is confirming.' });
    }
    try {
        const ctx = await buildContext(storeId, userOf(req));
        const overrideId = typeof req.body?.overrideId === 'string' ? req.body.overrideId : null;
        const out = await confirm(ctx, planId, planHash, overrideId);
        res.json(out);
    } catch (e) {
        fail(res, e, 'Could not apply that');
    }
};

/** GET /agent/monitor — every read-only rule at once. */
export const getMonitor = async (req: express.Request, res: express.Response) => {
    const storeId = await gate(req, res);
    if (!storeId) return;
    try {
        const ctx = await buildContext(storeId, userOf(req));
        res.json(await sweep(ctx));
    } catch (e) {
        fail(res, e, 'Could not run the checks');
    }
};

/**
 * GET /agent/runs — what the agent has been asked and what it changed.
 *
 * The plan is included for applied runs, because "what exactly did it do to my
 * stock" must be answerable months later without reading a log file.
 */
export const getRuns = async (req: express.Request, res: express.Response) => {
    const storeId = await gate(req, res);
    if (!storeId) return;
    try {
        const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? '25'), 10) || 25));
        const { rows } = await db.query(
            `SELECT id, user_name, utterance, action_id, status, params, plan_hash, as_of,
                    created_at, applied_at, applied_by, override_id, result,
                    CASE WHEN applied_at IS NOT NULL THEN plan ELSE NULL END AS plan
               FROM agent_runs
              WHERE store_id = $1
              ORDER BY created_at DESC
              LIMIT $2`,
            [storeId, limit],
        );
        res.json(rows.map((r: any) => ({
            id: r.id,
            userName: r.user_name,
            utterance: r.utterance,
            actionId: r.action_id,
            status: r.status,
            params: r.params,
            planHash: r.plan_hash,
            plan: r.plan,
            asOf: r.as_of,
            createdAt: r.created_at,
            appliedAt: r.applied_at,
            appliedBy: r.applied_by,
            overrideId: r.override_id,
            result: r.result,
        })));
    } catch (e) {
        fail(res, e, 'Could not load the agent history');
    }
};

/**
 * PUT /agent/policy — change the numbers the agent judges by.
 *
 * Validated and clamped by `parsePolicy`, so a typo cannot make a rule
 * nonsensical, and audited, because moving the dead-stock threshold changes
 * what every future answer says.
 */
export const putPolicy = async (req: express.Request, res: express.Response) => {
    const storeId = await gate(req, res);
    if (!storeId) return;
    try {
        const before = (await loadStoreConfig(storeId)).policy;
        const after = parsePolicy({ ...before, ...(req.body ?? {}) });
        await savePolicy(storeId, after);
        const changed = (Object.keys(after) as (keyof typeof after)[])
            .filter(k => after[k] !== before[k])
            .map(k => `${k}: ${before[k]} → ${after[k]}`);
        if (changed.length) {
            await auditService.log(req.user!, 'Agent Policy Changed', changed.join(', '));
        }
        res.json({ policy: after, changed });
    } catch (e) {
        fail(res, e, 'Could not save those thresholds');
    }
};

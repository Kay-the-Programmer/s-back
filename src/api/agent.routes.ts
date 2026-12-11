import express from 'express';
import {
    getCatalogue, getMonitor, getRuns, postAsk, postConfirm, postRun, putPolicy,
} from '../controllers/agent.controller';
import { protect, requirePermission } from '../middleware/auth.middleware';

/**
 * The deterministic agent.
 *
 * `ai:use` is the door — the same permission the old chat used, so no role
 * gains or loses access by this change. It is NOT the authority to act: each
 * action carries its own permission (`inventory:manage`, `cash:manage`, …) and
 * the catalogue a caller is served is filtered by what their role holds, so a
 * cashier's sentence cannot resolve to an action they could not perform by
 * hand. Confirming a change spends a manager's PIN where the plan says one is
 * needed.
 *
 * Deliberately NOT behind `ai-limit.middleware`: the monthly `aiRequests`
 * allowance exists because every question used to cost a model call. These
 * routes call no model — an answer is SQL and arithmetic — so metering them
 * would be charging a shopkeeper per database query, and a shop that had used
 * up its allowance would lose the ability to ask what is low on stock. The
 * tier's allowance still governs the old `/ai/chat` path, which the Windows
 * app is still on. `MODULES.AI_ASSISTANT` remains the paid gate, so a Super
 * Admin who takes the assistant off a tier closes this door for that tier.
 */
const router = express.Router();

/**
 * @openapi
 * /agent/catalogue:
 *   get:
 *     tags: [Agent]
 *     summary: Every action this user may ask for, with its parameters and effect
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: The catalogue and the store's thresholds }
 */
router.get('/catalogue', protect, requirePermission('ai:use'), getCatalogue);

/**
 * @openapi
 * /agent/ask:
 *   post:
 *     tags: [Agent]
 *     summary: Route one sentence to one action and answer it deterministically
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               query: { type: string }
 *               asOf: { type: string, format: date-time, description: Replay anchor }
 *     responses:
 *       200: { description: An answer, a proposal, a question, or an honest miss }
 */
router.post('/ask', protect, requirePermission('ai:use'), postAsk);

/**
 * @openapi
 * /agent/monitor:
 *   get:
 *     tags: [Agent]
 *     summary: Run every read-only rule and return the findings
 *     security: [{ bearerAuth: [] }]
 */
router.get('/monitor', protect, requirePermission('ai:use'), getMonitor);

/**
 * @openapi
 * /agent/runs:
 *   get:
 *     tags: [Agent]
 *     summary: What the agent was asked, and what it changed
 *     security: [{ bearerAuth: [] }]
 */
router.get('/runs', protect, requirePermission('ai:use'), getRuns);

/**
 * @openapi
 * /agent/policy:
 *   put:
 *     tags: [Agent]
 *     summary: Change the thresholds the agent judges by
 *     security: [{ bearerAuth: [] }]
 */
router.put('/policy', protect, requirePermission('settings:manage'), putPolicy);

/**
 * @openapi
 * /agent/confirm:
 *   post:
 *     tags: [Agent]
 *     summary: Apply a plan that was proposed earlier, by its id and hash
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [planId, planHash]
 *             properties:
 *               planId: { type: string }
 *               planHash: { type: string }
 *               overrideId: { type: string, description: Manager authorisation, when the plan needs one }
 */
router.post('/confirm', protect, requirePermission('ai:use'), postConfirm);

/**
 * @openapi
 * /agent/actions/{id}/run:
 *   post:
 *     tags: [Agent]
 *     summary: Run one action with explicit parameters
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 */
router.post('/actions/:id/run', protect, requirePermission('ai:use'), postRun);

export default router;

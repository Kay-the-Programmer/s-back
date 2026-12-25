/**
 * ZRA Smart Invoice — the setup wizard and the till's end of the bridge.
 *
 * Two audiences, deliberately in one file because they are two halves of one
 * conversation:
 *
 *  - the OWNER, setting it up from Settings. Four fields and a Connect
 *    button, and every refusal said in a sentence they can act on.
 *  - the TILL, which is the only machine that can reach the VSDC. It asks for
 *    work, posts it to localhost, and reports back.
 */

import { auditService } from '../services/audit.service';
import type express from 'express';
import {
    DEFAULT_RATES, ITEM_CLASS_RE, classifyProducts, getConfig, listProductsForZra,
    markInitialized, rememberDeviceIds, saveConfig, unclassifiedProducts, validateCredentials,
} from '../services/zra/config';
import {
    EXAMPLE_VSDC_URL, ZRA_ENDPOINTS, ZRA_OK, plainResult, TAX_TYPES,
} from '../services/zra/codes';
import {
    claim, deviceSdcId, fail, noteFollowUpProblem, queueHealth, receiptFor,
    rejectedFilings, settle, ReceiptNumberUsedError,
} from '../services/zra/bridge';
import { releaseCreditNotes, requeueRejected } from '../services/zra/enqueueSale';

const storeOf = (req: express.Request): string | undefined => req.user?.currentStoreId;

/**
 * Everything the setup screen needs in one call.
 *
 * Including what is NOT ready: the count of products with no ZRA
 * classification is here because a shop that switches fiscalisation on
 * without it will meet the problem one refused sale at a time, at the
 * counter, with a customer waiting.
 */
export const getSetup = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return res.status(400).json({ message: 'No shop selected.' });

    const cfg = await getConfig(storeId);
    const [products, health, rejected] = await Promise.all([
        unclassifiedProducts(storeId, 25),
        queueHealth(storeId),
        rejectedFilings(storeId, 50),
    ]);

    return res.json({
        configured: Boolean(cfg?.initializedAt),
        enabled: cfg?.enabled ?? false,
        vsdcUrl: cfg?.vsdcUrl || '',
        exampleVsdcUrl: EXAMPLE_VSDC_URL,
        tpin: cfg?.tpin || '',
        bhfId: cfg?.bhfId || '',
        // The serial is shown masked: it identifies the device to ZRA and
        // there is no reason for it to sit in plain view on a shop floor.
        dvcSrlNoMasked: cfg?.dvcSrlNo ? `••••${cfg.dvcSrlNo.slice(-4)}` : '',
        initializedAt: cfg?.initializedAt ?? null,
        taxpayerName: cfg?.taxpayerName ?? null,
        branchName: cfg?.branchName ?? null,
        rates: cfg?.rates ?? DEFAULT_RATES,
        taxTypes: TAX_TYPES,
        unclassified: products,
        queue: health,
        // The filings waiting on a person, each with the reason in words. A
        // count alone tells an owner something is wrong without telling them
        // what, which is the difference between a screen they can act on and
        // one they have to ring somebody about.
        rejected,
        /** The steps that are ZRA's, not ours, so the screen can show them. */
        portal: {
            signUp: 'https://siportal.zra.org.zm',
            sandbox: 'https://sandboxportal.zra.org.zm',
            steps: [
                'Sign up on the ZRA Smart Invoice Taxpayer Portal and log in.',
                'Press Apply, choose VSDC, attach the Commitment Form and submit.',
                'Wait for the SMS telling you that ZRA has approved you.',
                'Open Device Management from the profile icon and install the VSDC on this till.',
                'Copy your TPIN, Branch ID and Device Serial Number into the boxes below.',
            ],
        },
    });
};

/**
 * Save the four values and build the init request for the till to post.
 *
 * The server cannot call `/initializer/selectInitInfo` itself — it is on the
 * shop's counter — so this validates, stores, and hands back the exact body
 * the till should send. The till posts it and returns the answer to
 * `completeInitialize` below.
 */
export const beginInitialize = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return res.status(400).json({ message: 'No shop selected.' });

    // The serial is shown back masked, so a screen re-submitting what it was
    // given sends "••••0000". An owner changing only the VSDC address should
    // not have to go back to the Taxpayer Portal for a number we already hold.
    const existing = await getConfig(storeId);
    const sent = String(req.body?.dvcSrlNo ?? '').trim();
    const keptSerial = !sent || sent.startsWith('••••') ? (existing?.dvcSrlNo ?? '') : sent;

    const checked = validateCredentials({ ...(req.body ?? {}), dvcSrlNo: keptSerial });
    if (!checked.ok) {
        return res.status(400).json({
            message: 'Some of those details are not right yet.',
            problems: checked.problems,
        });
    }
    const { tpin, bhfId, dvcSrlNo, vsdcUrl } = checked.value;
    await saveConfig(storeId, { tpin, bhfId, dvcSrlNo, vsdcUrl });

    return res.json({
        post: {
            url: `${vsdcUrl}${ZRA_ENDPOINTS.initialize}`,
            // The exact three fields the spec names, and nothing else.
            body: { tpin, bhfId, dvcSrlNo },
        },
    });
};

/** The till posted the init request; this is what the VSDC said. */
export const completeInitialize = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return res.status(400).json({ message: 'No shop selected.' });

    const { resultCd, resultMsg, data } = req.body ?? {};
    const code = String(resultCd ?? '');

    // "894 — already installed" is a success for our purposes: the device is
    // registered, which is the state the shopkeeper was trying to reach. The
    // spec says as much: a repeat call means the data was already used.
    if (code !== ZRA_OK && code !== '894') {
        return res.status(400).json({
            ok: false,
            message: plainResult(code, String(resultMsg ?? '')),
        });
    }

    // A success has to come with the taxpayer ZRA matched. The server cannot
    // reach the VSDC to check for itself, so this is the one piece of evidence
    // available that a real device answered rather than a request that went
    // nowhere and came back shaped like a success. 894 "already installed"
    // legitimately carries no data, so it is exempt.
    if (code === ZRA_OK && !data?.taxprNm) {
        return res.status(400).json({
            ok: false,
            message: 'The VSDC answered, but did not say which taxpayer it registered. Check the VSDC address and try again.',
        });
    }

    // `sdicId` is the spec's spelling of the SDC id — kept because
    // `/trnsSales/selectInvoice` cannot be called without it, and that lookup
    // is the till's only defence against filing one sale twice.
    await markInitialized(storeId, data?.taxprNm ?? null, data?.bhfNm ?? null, {
        sdcId: data?.sdicId ?? data?.sdcId ?? null,
        mrcNo: data?.mrcNo ?? null,
    });
    const cfg = await getConfig(storeId);
    return res.json({
        ok: true,
        message: data?.taxprNm
            ? `Connected. ZRA knows this till as ${data.taxprNm}${data.bhfNm ? ` — ${data.bhfNm}` : ''}.`
            : 'Connected. This till is registered with ZRA.',
        taxpayerName: cfg?.taxpayerName ?? null,
        branchName: cfg?.branchName ?? null,
    });
};

/** Turn fiscalisation on or off without losing the credentials. */
export const setEnabled = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return res.status(400).json({ message: 'No shop selected.' });

    const cfg = await getConfig(storeId);
    if (!cfg?.initializedAt && req.body?.enabled) {
        return res.status(400).json({ message: 'Connect this till to ZRA first.' });
    }
    await saveConfig(storeId, { enabled: req.body?.enabled === true });
    return res.json({ enabled: req.body?.enabled === true });
};

/** Edit the rate per taxation type — VAT is a number parliament can change. */
export const setRates = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return res.status(400).json({ message: 'No shop selected.' });

    const incoming = req.body?.rates ?? {};
    const rates: Record<string, number> = {};
    for (const key of Object.keys(DEFAULT_RATES)) {
        const v = Number(incoming[key]);
        rates[key] = Number.isFinite(v) && v >= 0 && v <= 100 ? v : DEFAULT_RATES[key];
    }
    await saveConfig(storeId, { rates });
    return res.json({ rates });
};

/** The products and their ZRA codes, for the wizard's classify step. */
export const listProducts = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return res.status(400).json({ message: 'No shop selected.' });
    const result = await listProductsForZra(storeId, {
        missing: req.query.missing === '1' || req.query.missing === 'true',
        q: typeof req.query.q === 'string' ? req.query.q : undefined,
        limit: Number(req.query.limit) || undefined,
    });
    return res.json(result);
};

/** Give a set of products one ZRA classification (and optionally a tax-type override). */
export const classify = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return res.status(400).json({ message: 'No shop selected.' });

    const ids: string[] = Array.isArray(req.body?.productIds)
        ? req.body.productIds.filter((x: unknown) => typeof x === 'string' && x).slice(0, 1000)
        : [];
    if (!ids.length) return res.status(400).json({ message: 'Pick at least one product.' });

    const code = String(req.body?.itemClassCode ?? '').replace(/\s+/g, '');
    if (!ITEM_CLASS_RE.test(code)) {
        return res.status(400).json({
            message: 'A ZRA item code is 8 to 10 digits, like 50202306. Look it up in the UNSPSC list and type the digits only.',
        });
    }

    let taxType: string | undefined;
    if (req.body?.taxType !== undefined && req.body?.taxType !== null) {
        taxType = String(req.body.taxType).trim();
        if (taxType && !(taxType in TAX_TYPES)) {
            return res.status(400).json({ message: 'That tax type is not one ZRA accepts.' });
        }
    }

    const updated = await classifyProducts(storeId, ids, code, taxType);
    const { missing } = await listProductsForZra(storeId, { limit: 1 });
    return res.json({
        updated,
        missing,
        message: `${updated} product${updated === 1 ? '' : 's'} classified.`,
    });
};

/* ───────────────────────── the till's end ───────────────────────── */

/**
 * The till asks for work.
 *
 * Returns the filings AND the address to post them to, so the till holds no
 * configuration of its own — move a shop to a new VSDC and every till follows
 * on its next poll.
 */
export const claimWork = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return res.status(400).json({ message: 'No shop selected.' });

    const cfg = await getConfig(storeId);
    if (!cfg?.enabled || !cfg.initializedAt) return res.json({ vsdcUrl: null, filings: [] });

    // `?limit=0` is a PROBE: tell me where the VSDC is, claim nothing.
    //
    // A shop can have several tills and only one VSDC, and only the machine
    // that can reach it may claim work — a till that claims a filing it cannot
    // post has taken it out of another till's reach for five minutes. So a
    // till that does not yet know whether it is the fiscal machine asks this
    // first, tries the address, and only then starts claiming.
    const asked = Number(req.query.limit);
    const probe = asked === 0;
    const [filings, queue] = await Promise.all([
        probe ? Promise.resolve([]) : claim(storeId, Math.min(asked || 10, 50)),
        // The whole backlog, not just this till's armful. The status light on
        // the till is the only one a cashier ever sees, and a refusal from last
        // Tuesday still needs somebody to act on it — counting only what this
        // poll handed out would show "all clear" over a standing problem.
        queueHealth(storeId),
    ]);
    return res.json({
        vsdcUrl: cfg.vsdcUrl,
        salesPath: ZRA_ENDPOINTS.saveSales,
        // A filing with `attempts > 1` has been handed out before and may
        // ALREADY be at ZRA — the till that had it could have posted it and
        // died before reporting back. Look it up here, by `cisInvcNo`, before
        // posting it a second time. Two filings of one sale overstate the
        // shop's turnover to the revenue authority, which is worse than one
        // filed late.
        lookupPath: ZRA_ENDPOINTS.selectInvoice,
        tpin: cfg.tpin,
        bhfId: cfg.bhfId,
        // The lookup's fourth required field. Null until the device has been
        // initialised by a build that stores it, or until one filing has
        // succeeded — and while it is null the till cannot do the duplicate
        // check, which is stated here rather than silently worked around.
        invcSdcId: cfg.sdcId ?? (await deviceSdcId(storeId)),
        queue,
        filings,
    });
};

/** The till posted a filing; this is what the VSDC said about it. */
export const reportWork = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return res.status(400).json({ message: 'No shop selected.' });

    const {
        filingId, resultCd, resultMsg, data, transportError, followUpError,
    } = req.body ?? {};
    if (!filingId) return res.status(400).json({ message: 'filingId is required.' });

    // The VSDC was unreachable — the counter PC was off, or Java was not
    // running. Always retryable: nothing about the sale is wrong.
    if (transportError) {
        await fail(storeId, filingId, `Could not reach the VSDC: ${transportError}`, true);
        return res.json({ status: 'pending' });
    }

    const code = String(resultCd ?? '');
    if (code === ZRA_OK) {
        // The spec: "All sales receipts must be printed with the rcptNo which
        // is returned in success response." A filing marked done without one
        // leaves the shop holding a receipt that is not compliant while this
        // screen says it is — the one failure nobody would go looking for. So
        // it goes back in the queue instead.
        let stored = false;
        try {
            stored = data ? await settle(storeId, filingId, data) : false;
        } catch (e) {
            if (!(e instanceof ReceiptNumberUsedError)) throw e;
            await fail(storeId, filingId, e.message, false);
            auditService.log(req.user!, 'ZRA Receipt Number Repeated', e.message);
            return res.json({ status: 'rejected', message: e.message });
        }
        // Fills in the device ids for a shop that was initialised before they
        // were stored, so its NEXT filing can use the duplicate lookup.
        if (stored) await rememberDeviceIds(storeId, data?.sdcId, data?.mrcNo);
        // A refund or cancellation that was waiting for this invoice can go now.
        if (stored) void releaseCreditNotes(storeId, filingId);
        if (!stored) {
            await fail(storeId, filingId, 'ZRA accepted this but returned no receipt number, so the receipt cannot be printed. It will be sent again.', true);
            return res.json({ status: 'pending' });
        }
        // The invoice is through. A stock call that failed after it is noted
        // against the filing WITHOUT un-filing it: the receipt is printed and
        // compliant, and saying otherwise would be the more dangerous lie.
        if (followUpError) {
            await noteFollowUpProblem(storeId, filingId, String(followUpError));
        }
        return res.json({ status: 'filed', rcptNo: data.rcptNo });
    }

    // A refusal of the DATA will fail identically forever, so it stops here
    // and waits for a person. Burying it in a retry loop is how a shop finds
    // out at the end of a quarter that nothing was filed.
    await fail(storeId, filingId, plainResult(code, String(resultMsg ?? '')), false);
    return res.json({ status: 'rejected', message: plainResult(code, String(resultMsg ?? '')) });
};

/**
 * Put every rejected filing back in the queue, once the cause is fixed.
 *
 * Each one is REBUILT from its sale rather than re-sent, so adding the missing
 * classification code is enough to make the retry work. Anything still not
 * right keeps its place with an updated reason against it, which is why this
 * answers with both numbers: what went back in the queue, and what is still
 * waiting on somebody.
 */
export const retryAll = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return res.status(400).json({ message: 'No shop selected.' });
    const { requeued, held } = await requeueRejected(storeId);
    return res.json({
        requeued,
        held,
        message: held
            ? `${requeued} sent back to ZRA. ${held} still need attention.`
            : `${requeued} sent back to ZRA.`,
    });
};

/** What a receipt needs to be printable and compliant. */
export const getReceipt = async (req: express.Request, res: express.Response) => {
    const storeId = storeOf(req);
    if (!storeId) return res.status(400).json({ message: 'No shop selected.' });
    const found = await receiptFor(storeId, String(req.params.saleId));
    if (!found) return res.status(404).json({ message: 'This sale has no ZRA filing.' });
    return res.json(found);
};

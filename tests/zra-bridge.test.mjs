/**
 * ZRA Smart Invoice — the bridge, end to end against a live backend.
 *
 * What this pins, in order of how badly it would hurt to get wrong:
 *
 *  1. A sale is NEVER filed twice. Filing one sale as two invoices overstates
 *     the shop's turnover to the revenue authority.
 *  2. A refusal of the DATA stops and waits for a person; a refusal of the
 *     CONNECTION retries. Burying the first in a retry loop is how a shop
 *     finds out at the end of a quarter that nothing was filed.
 *  3. The DECLARATION is arithmetically right: all fifteen of ZRA's tax
 *     buckets, in the spec's own field names, with the money adding up to what
 *     the customer actually paid. Declaring more or less than the drawer holds
 *     is the whole failure this integration exists to avoid.
 *  4. The setup wizard refuses a bad TPIN with a sentence a shopkeeper can
 *     act on, before anything reaches ZRA.
 *  5. A rejected filing is REBUILT on retry, so fixing the cause actually
 *     fixes it.
 *  6. Compliance is not behind a plan.
 *
 * Run: npm run test:zra  (needs the dev docker stack up)
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';

const RUN = `zra-${Date.now()}`;
const STORE = `store-${RUN}`;
const OWNER = `owner-${RUN}`;
const CASHIER = `cash-${RUN}`;
const PROD = `prod-${RUN}`;
const BREAD = `bread-${RUN}`;
const LOOSE = `loose-${RUN}`;
const PASSWORD = 'zra-password-1';
const USERS = [OWNER, CASHIER];

const results = [];
const check = (name, ok, detail = '') => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}`);
};

const req = async (method, path, body, headers = {}) => {
    const r = await fetch(API + path, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
};

const db = new pg.Client({ connectionString: DATABASE_URL });

const cleanup = async () => {
    for (const sql of [
        'DELETE FROM zra_filings WHERE store_id = $1',
        'DELETE FROM zra_config WHERE store_id = $1',
        'DELETE FROM return_items WHERE store_id = $1',
        'DELETE FROM returns WHERE store_id = $1',
        'DELETE FROM payments WHERE store_id = $1',
        'DELETE FROM sale_items WHERE store_id = $1',
        'DELETE FROM sales WHERE store_id = $1',
        'DELETE FROM products WHERE store_id = $1',
        'DELETE FROM store_settings WHERE store_id = $1',
    ]) await db.query(sql, [STORE]).catch(() => {});
    await db.query('UPDATE users SET current_store_id = NULL WHERE id = ANY($1)', [USERS]).catch(() => {});
    await db.query('DELETE FROM users WHERE id = ANY($1)', [USERS]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = $1', [STORE]).catch(() => {});
};

const login = async (id) => {
    const r = await req('POST', '/auth/login', { email: `${id}@test.local`, password: PASSWORD });
    return r.data?.token ? { Authorization: `Bearer ${r.data.token}` } : {};
};

(async () => {
    await db.connect();
    await cleanup();

    const endsAt = new Date(Date.now() + 30 * 864e5).toISOString();
    await db.query(
        `INSERT INTO stores (id, name, status, subscription_status, subscription_plan, subscription_ends_at, owner_id)
         VALUES ($1, $2, 'active', 'active', 'plan_basic', $3, $4)`,
        [STORE, `ZRA Shop ${RUN}`, endsAt, OWNER],
    );
    const hash = await bcrypt.hash(PASSWORD, 10);
    for (const [id, name, role] of [[OWNER, 'ZRA Owner', 'admin'], [CASHIER, 'ZRA Cashier', 'staff']]) {
        await db.query(
            `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
             VALUES ($1, $2, $3, $4, $5, $6, TRUE)`,
            [id, name, `${id}@test.local`, hash, role, STORE],
        );
    }
    // Tax-inclusive shelf prices at 16%, which is what Zambian retail quotes.
    // It is also the harder case: the tax has to be divided back OUT of the
    // price, and the buckets still have to reconstruct the exact total.
    await db.query(
        `INSERT INTO store_settings (store_id, name, tax_rate, currency, low_stock_threshold,
                                     enable_store_credit, prices_include_tax, payment_methods)
         VALUES ($1, $2, 16, '{"symbol":"K","code":"ZMW","position":"before"}'::jsonb, 5, FALSE, TRUE,
                 '[{"id":"cash","name":"CASH"},{"id":"mtn","name":"MTN"}]'::jsonb)`,
        [STORE, `ZRA Shop ${RUN}`],
    );
    for (const [id, name, cls, taxClass, itemCls] of [
        [PROD, 'Crate of drinks', 'A', 'standard', '50202301'],
        // Exempt, so a mixed basket must report two buckets and not one total.
        [BREAD, 'Loaf of bread', null, 'exempt', '50181905'],
        // No classification code at all: ZRA will refuse a line carrying it,
        // and we should say so before it ever leaves the building.
        [LOOSE, 'Unclassified sweets', null, 'standard', null],
    ]) {
        await db.query(
            `INSERT INTO products (id, store_id, name, sku, price, cost_price, stock, status,
                                   track_stock, tax_class, zra_item_class_code, zra_tax_type)
             VALUES ($1, $2, $3, $4, 100, 60, 50, 'active', TRUE, $5, $6, $7)`,
            [id, STORE, name, `SKU-${id}`, taxClass, itemCls, cls],
        );
    }

    const OWNER_H = await login(OWNER);
    const CASH_H = await login(CASHIER);

    /* ── 1. The wizard refuses bad details before ZRA ever sees them ── */
    const bad = await req('POST', '/zra/initialize/begin', {
        tpin: '123', bhfId: '0', dvcSrlNo: '', vsdcUrl: 'not-a-url',
    }, OWNER_H);
    check('a wrong TPIN is caught here, not at ZRA', bad.status === 400);
    const problems = (bad.data?.problems ?? []).join(' ');
    check('and it says which detail, in words a shopkeeper can act on',
        /TPIN must be the 10 digits/i.test(problems) && /Device Serial Number/i.test(problems),
        problems.slice(0, 80));

    /* ── 2. A 2-digit branch id is padded, not rejected ── */
    const begun = await req('POST', '/zra/initialize/begin', {
        tpin: '1000000000', bhfId: '0', dvcSrlNo: '20180520000000',
        vsdcUrl: 'http://localhost:8080/zravsdc',
    }, OWNER_H);
    check('a spreadsheet eating the leading zeros is forgiven', begun.status === 200);
    check('the till is told the exact ZRA endpoint to post to',
        begun.data?.post?.url === 'http://localhost:8080/zravsdc/initializer/selectInitInfo',
        begun.data?.post?.url);
    check('and the exact three fields the spec names',
        JSON.stringify(Object.keys(begun.data?.post?.body ?? {}).sort()) === '["bhfId","dvcSrlNo","tpin"]'
        && begun.data.post.body.bhfId === '000',
        JSON.stringify(begun.data?.post?.body));

    /* ── 3. Device initialization is recorded from the VSDC's answer ── */
    // The server cannot reach the VSDC to check for itself, so the taxpayer
    // name is the one piece of evidence that a real device answered rather
    // than a request that went nowhere and came back shaped like a success.
    const hollow = await req('POST', '/zra/initialize/complete', {
        resultCd: '000', resultMsg: 'It is succeeded', data: {},
    }, OWNER_H);
    check('a success with no taxpayer name is not taken on trust',
        hollow.status === 400, `status=${hollow.status}`);

    const done = await req('POST', '/zra/initialize/complete', {
        resultCd: '000', resultMsg: 'It is succeeded',
        data: {
            taxprNm: 'Kabwata Traders Ltd', bhfNm: 'Head Office',
            // The spec's own spelling. Kept because `/trnsSales/selectInvoice`
            // cannot be called without it, and that lookup is the till's only
            // defence against filing one sale twice after a power cut.
            sdicId: 'SDC0060000356', mrcNo: 'WIS00001200',
        },
    }, OWNER_H);
    check('connecting says who ZRA thinks this till belongs to',
        done.status === 200 && /Kabwata Traders Ltd/.test(done.data?.message ?? ''),
        done.data?.message);

    const deviceIds = await db.query(
        'SELECT sdc_id, mrc_no FROM zra_config WHERE store_id = $1', [STORE]);
    check('the device id ZRA issued is kept, because the duplicate check needs it',
        deviceIds.rows[0]?.sdc_id === 'SDC0060000356', deviceIds.rows[0]?.sdc_id);

    // "Already installed" is the state they were trying to reach, not a failure.
    const again = await req('POST', '/zra/initialize/complete', {
        resultCd: '894', resultMsg: 'Device already installed',
    }, OWNER_H);
    check('pressing Connect twice is not an error', again.status === 200 && again.data?.ok === true);

    const keptIds = await db.query(
        'SELECT sdc_id FROM zra_config WHERE store_id = $1', [STORE]);
    check('and does not wipe the device id, which that answer never carries',
        keptIds.rows[0]?.sdc_id === 'SDC0060000356', keptIds.rows[0]?.sdc_id);

    /* ── 4. A sale is queued once, and only once ── */
    // A mixed basket with a discount, paid by mobile money: three things that
    // are each reported separately and each easy to get wrong.
    const sale = await req('POST', '/sales', {
        cart: [
            { productId: PROD, quantity: 2, price: 100, name: 'Crate of drinks' },
            { productId: BREAD, quantity: 3, price: 20, name: 'Loaf of bread' },
        ],
        payments: [{ method: 'MTN', amount: 240 }],
        discount: 20,
        total: 240, subtotal: 240, tax: 0,
    }, CASH_H);
    const saleId = sale.data?.transactionId;
    check('a sale goes through with ZRA switched on', Boolean(saleId), `status=${sale.status}`);

    await new Promise(r => setTimeout(r, 600));
    const once = await db.query('SELECT COUNT(*)::int n FROM zra_filings WHERE sale_id = $1', [saleId]);
    check('the sale owes ZRA exactly one filing', once.rows[0]?.n === 1, `rows=${once.rows[0]?.n}`);

    // The guard that matters most: a replayed checkout must not file twice.
    await db.query(
        `INSERT INTO zra_filings (store_id, sale_id, payload, status)
         VALUES ($1, $2, '{}'::jsonb, 'pending') ON CONFLICT (sale_id) DO NOTHING`,
        [STORE, saleId],
    );
    const still = await db.query('SELECT COUNT(*)::int n FROM zra_filings WHERE sale_id = $1', [saleId]);
    check('a replayed sale cannot be filed twice', still.rows[0]?.n === 1, `rows=${still.rows[0]?.n}`);

    /* ── 5. The payload splits the sale the way ZRA asks for it ── */
    const { rows: [filing] } = await db.query(
        'SELECT payload, follow_ups, sar_no FROM zra_filings WHERE sale_id = $1', [saleId]);
    const body = typeof filing.payload === 'string' ? JSON.parse(filing.payload) : filing.payload;
    const storedSale = await db.query(
        'SELECT total, discount, subtotal FROM sales WHERE transaction_id = $1', [saleId]);
    const charged = Number(storedSale.rows[0].total);

    check('the shop is identified by TPIN and branch', body.tpin === '1000000000' && body.bhfId === '000');

    // ZRA's own field names, in ZRA's own casing. `taxblAmtRvat`, not
    // `taxblAmtRVAT`: a field spelled wrong is a required field missing.
    const SUFFIXES = ['A','B','C1','C2','C3','D','Rvat','E','F','Ipl1','Ipl2','Tl','Ecm','Exeeg','Tot'];
    check('all fifteen taxable-amount buckets are present, spelled as the spec spells them',
        SUFFIXES.every(x => typeof body[`taxblAmt${x}`] === 'number'),
        SUFFIXES.filter(x => typeof body[`taxblAmt${x}`] !== 'number').join(',') || 'all present');
    check('all fifteen tax amounts too',
        SUFFIXES.every(x => typeof body[`taxAmt${x}`] === 'number'),
        SUFFIXES.filter(x => typeof body[`taxAmt${x}`] !== 'number').join(',') || 'all present');
    check('and all fifteen RATES, which are required and were missing entirely',
        SUFFIXES.every(x => typeof body[`taxRt${x}`] === 'number') && body.taxRtA === 16,
        `taxRtA=${body.taxRtA}`);

    // The bug that would have declared every invoice as turnover-taxable:
    // `taxblAmtTot` is the Turnover Tax BUCKET, not the invoice total.
    check('taxblAmtTot is the turnover-tax bucket, not the invoice total',
        body.taxblAmtTot === 0 && body.taxAmtTot === 0,
        `taxblAmtTot=${body.taxblAmtTot}`);
    check('the invoice totals live in totTaxblAmt / totTaxAmt / totAmt',
        Math.abs((body.totTaxblAmt + body.totTaxAmt) - body.totAmt) < 0.005,
        `totTaxblAmt=${body.totTaxblAmt} totTaxAmt=${body.totTaxAmt} totAmt=${body.totAmt}`);
    // The figure declared to the revenue authority is the figure in the
    // drawer. Not within a ngwee of it — the same number.
    check('and the declared total IS what the customer paid',
        body.totAmt === charged, `totAmt=${body.totAmt} sale=${charged}`);

    // Two buckets on one invoice, and they add back up to the money taken.
    check('a mixed basket reports standard and exempt separately',
        body.taxblAmtA > 0 && body.taxblAmtD > 0 && body.taxAmtD === 0,
        `A=${body.taxblAmtA} D=${body.taxblAmtD} taxD=${body.taxAmtD}`);
    const bucketSum = SUFFIXES.reduce((a, x) => a + body[`taxblAmt${x}`] + body[`taxAmt${x}`], 0);
    check('the buckets add up to the invoice total, to the ngwee',
        Math.abs(bucketSum - body.totAmt) < 0.005, `buckets=${bucketSum.toFixed(4)} total=${body.totAmt}`);
    const lineSum = body.itemList.reduce((a, i) => a + i.totAmt, 0);
    check('and so do the lines, which is what a validator cross-checks',
        Math.abs(lineSum - body.totAmt) < 0.005, `lines=${lineSum.toFixed(4)}`);

    // Tax-inclusive prices, so the tax was divided OUT: K200 of drinks at 16%
    // is K172.41 taxable, not K200.
    check('tax is extracted from an inclusive price, not added to it',
        body.taxblAmtA < 200 && body.taxAmtA > 0,
        `taxblAmtA=${body.taxblAmtA} taxAmtA=${body.taxAmtA}`);

    // The discount is spread over the lines, not parked in cashDcAmt, so the
    // buckets declare what the customer paid rather than the shelf price.
    check('the discount comes off the lines, so the buckets are not overstated',
        body.cashDcAmt === 0 && body.itemList.some(i => i.dcAmt > 0),
        `cashDcAmt=${body.cashDcAmt}`);

    // Required header fields that were simply absent before.
    for (const field of ['cnclReqDt','cnclDt','rfdDt','rfdRsnCd','saleCtyCd',
                         'currencyTyCd','exchangeRt','cashDcRt','remark','orgInvcNo']) {
        check(`the required header field ${field} is sent`, field in body);
    }
    check('priced and declared in kwacha', body.currencyTyCd === 'ZMW');

    // Mobile money is reported as mobile money. Filing a MoMo sale as cash
    // misdeclares how the shop was paid, which is one of the things Smart
    // Invoice exists to see.
    check('the tender is declared, not assumed to be cash', body.pmtTyCd === '06',
        `pmtTyCd=${body.pmtTyCd}`);

    /* ── 5b. The LINE fields are the spec's, not the header's ── */
    const line = body.itemList?.[0];
    check('the line carries its UNSPSC classification', line?.itemClsCd === '50202301', line?.itemClsCd);
    check('the line reports VAT under vatCatCd / vatTaxblAmt / vatAmt',
        line?.vatCatCd === 'A' && typeof line?.vatTaxblAmt === 'number' && typeof line?.vatAmt === 'number',
        `vatCatCd=${line?.vatCatCd}`);
    check('and not under taxTyCd / taxblAmt, which are not line fields at all',
        !('taxTyCd' in (line ?? {})) && !('taxblAmt' in (line ?? {})));
    check('the other levy families are present at zero, as the spec requires',
        ['exciseTxCatCd','exciseTaxblAmt','exciseTxAmt','tlCatCd','tlTaxblAmt','tlAmt',
         'iplCatCd','iplTaxblAmt','iplAmt','isrcRt','isrcAmt']
            .every(f => f in (line ?? {})));
    check('prc is the TAX-INCLUSIVE unit price the spec asks for',
        Math.abs(line.prc - 100) < 0.01, `prc=${line?.prc}`);
    check('a line reconstructs its own total from its taxable and tax amounts',
        Math.abs((line.vatTaxblAmt + line.vatAmt) - line.totAmt) < 0.01,
        `${line?.vatTaxblAmt}+${line?.vatAmt} vs ${line?.totAmt}`);
    const exempt = body.itemList.find(i => i.vatCatCd === 'D');
    check('an exempt line is declared exempt and taxed at nothing',
        exempt && exempt.vatAmt === 0, `vatAmt=${exempt?.vatAmt}`);

    /* ── 5c. The stock calls the spec names as dependencies of a sale ── */
    const followUps = typeof filing.follow_ups === 'string'
        ? JSON.parse(filing.follow_ups) : (filing.follow_ups ?? []);
    check('the stock movement rides along with the invoice',
        followUps[0]?.path === '/stock/saveStockItems'
        && followUps[0]?.body?.sarTyCd === '11',
        `path=${followUps[0]?.path} sarTyCd=${followUps[0]?.body?.sarTyCd}`);
    check('and the resulting stock levels after it',
        followUps[1]?.path === '/stockMaster/saveStockMaster'
        && Array.isArray(followUps[1]?.body?.stockItemList),
        `path=${followUps[1]?.path}`);
    check('the stock record number is the shop\'s own sequence',
        Number(filing.sar_no) >= 1, `sarNo=${filing.sar_no}`);
    check('the stock item list uses taxblAmt, which the SALE item list does not',
        typeof followUps[0]?.body?.itemList?.[0]?.taxblAmt === 'number');

    /* ── 6. The till claims the work, because only it can reach the VSDC ── */
    const work = await req('GET', '/zra/work', null, CASH_H);
    check('the till is handed the filing and the local VSDC address',
        work.data?.vsdcUrl === 'http://localhost:8080/zravsdc'
        && work.data?.salesPath === '/trnsSales/saveSales'
        && (work.data?.filings ?? []).length === 1,
        `filings=${(work.data?.filings ?? []).length}`);
    const filingId = work.data.filings[0].id;
    check('and the device id the duplicate lookup needs',
        work.data?.invcSdcId === 'SDC0060000356', work.data?.invcSdcId);
    check('and the whole backlog, so one till\'s armful is not mistaken for it',
        work.data?.queue && typeof work.data.queue.pending === 'number',
        JSON.stringify(work.data?.queue));

    // A shop can have three tills and one VSDC, and a till that claims a
    // filing it cannot post has taken that filing out of the right till's
    // reach until the claim expires. So a till that does not yet know whether
    // the VSDC is on its own machine asks WITHOUT claiming.
    const probe = await req('GET', '/zra/work?limit=0', null, CASH_H);
    check('a till can ask where the VSDC is without claiming anything',
        probe.status === 200 && probe.data?.vsdcUrl === 'http://localhost:8080/zravsdc'
        && (probe.data?.filings ?? []).length === 0,
        `filings=${(probe.data?.filings ?? []).length}`);
    const stillClaimed = await db.query(
        'SELECT attempts FROM zra_filings WHERE id = $1', [filingId]);
    check('and the probe does not burn an attempt on it',
        Number(stillClaimed.rows[0]?.attempts) === 1,
        `attempts=${stillClaimed.rows[0]?.attempts}`);

    /* ── 7. Connection failure retries; data refusal does not ── */
    await req('POST', '/zra/work', { filingId, transportError: 'ECONNREFUSED' }, CASH_H);
    const afterDown = await db.query('SELECT status FROM zra_filings WHERE id = $1', [filingId]);
    check('a VSDC that is switched off just means try again later',
        afterDown.rows[0]?.status === 'pending', afterDown.rows[0]?.status);

    // ...but not three seconds later. A VSDC address that is simply wrong
    // would otherwise be knocked on every thirty seconds all day.
    const tooSoon = await req('GET', '/zra/work', null, CASH_H);
    check('a failed connection is not retried instantly',
        (tooSoon.data?.filings ?? []).length === 0,
        `filings=${(tooSoon.data?.filings ?? []).length}`);

    await db.query('UPDATE zra_filings SET next_attempt_at = NULL WHERE id = $1', [filingId]);
    const reclaim = await req('GET', '/zra/work', null, CASH_H);
    check('and the filing comes back round once the wait is up',
        (reclaim.data?.filings ?? []).length === 1);
    check('a filing handed out again is marked as such, so the till can check ZRA first',
        reclaim.data.filings[0].attempts > 1, `attempts=${reclaim.data.filings[0].attempts}`);
    check('and is told where to look it up',
        reclaim.data?.lookupPath === '/trnsSales/selectInvoice', reclaim.data?.lookupPath);

    // A "success" with no receipt number is not a success: the spec requires
    // the rcptNo to be PRINTED, so a filing marked done without one leaves the
    // shop holding a receipt that is not compliant.
    await req('POST', '/zra/work', {
        filingId, resultCd: '000', resultMsg: 'It is succeeded', data: { intrlData: 'X' },
    }, CASH_H);
    const noRcpt = await db.query('SELECT status FROM zra_filings WHERE id = $1', [filingId]);
    check('an accepted filing with no receipt number goes back in the queue',
        noRcpt.rows[0]?.status === 'pending', noRcpt.rows[0]?.status);

    await db.query('UPDATE zra_filings SET next_attempt_at = NULL WHERE id = $1', [filingId]);
    await req('GET', '/zra/work', null, CASH_H);
    await req('POST', '/zra/work', {
        filingId, resultCd: '894', resultMsg: 'Item classification is required',
    }, CASH_H);
    const afterRefusal = await db.query('SELECT status, last_error FROM zra_filings WHERE id = $1', [filingId]);
    check('but ZRA refusing the DATA stops and waits for a person',
        afterRefusal.rows[0]?.status === 'rejected', afterRefusal.rows[0]?.status);

    const retried = await req('POST', '/zra/retry', {}, OWNER_H);
    check('and an owner can put it back once they have fixed the cause',
        retried.data?.requeued === 1, `requeued=${retried.data?.requeued}`);

    /* ── 8. A filed sale carries what the receipt must print ── */
    const claimed = await req('GET', '/zra/work', null, CASH_H);
    await req('POST', '/zra/work', {
        filingId: claimed.data.filings[0].id,
        resultCd: '000', resultMsg: 'It is succeeded',
        data: {
            rcptNo: 21, intrlData: 'YO53RJAA7IKAGABBV4BWJ5SS4Q', rcptSign: 'STKXHWQ72I2O4WIX',
            vsdcRcptPbctDate: '2024-06-13 18:46:20', sdcId: 'SDC0060000356', mrcNo: 'WIS00001200',
            qrCodeUrl: 'https://sandboxportal.zra.org.zm/common/link/ebm/receipt/indexEbmReceiptData?Data=1000000668000STKXHWQ72I2O4WIX',
        },
    }, CASH_H);
    const receipt = await req('GET', `/zra/receipt/${saleId}`, null, CASH_H);
    check('the receipt gets the ZRA invoice number it must be printed with',
        receipt.data?.status === 'filed' && String(receipt.data?.rcptNo) === '21',
        `rcptNo=${receipt.data?.rcptNo}`);
    check('and the QR code the customer scans to verify it',
        /sandboxportal\.zra\.org\.zm/.test(receipt.data?.qrCodeUrl ?? ''));

    /* ── 8b. A product with no ZRA code is caught here, not at the counter ── */
    // ZRA refuses a line with no UNSPSC classification. We already know that
    // when we build the filing, so the shop is told WHICH product, in words,
    // instead of being handed a ZRA error code about a request we knew was
    // incomplete.
    const loose = await req('POST', '/sales', {
        cart: [{ productId: LOOSE, quantity: 1, price: 50, name: 'Unclassified sweets' }],
        payments: [{ method: 'CASH', amount: 50 }],
        total: 50, subtotal: 50, tax: 0, discount: 0,
    }, CASH_H);
    const looseSale = loose.data?.transactionId;
    await new Promise(r => setTimeout(r, 600));
    const looseFiling = await db.query(
        'SELECT status, last_error FROM zra_filings WHERE sale_id = $1', [looseSale]);
    check('an unclassified product is not sent to ZRA to be refused',
        looseFiling.rows[0]?.status === 'rejected', looseFiling.rows[0]?.status);
    check('and the shop is told which product, and what to do about it',
        /Unclassified sweets/.test(looseFiling.rows[0]?.last_error ?? '')
        && /classification code/i.test(looseFiling.rows[0]?.last_error ?? ''),
        (looseFiling.rows[0]?.last_error ?? '').slice(0, 70));

    // The point of Retry: the filing is REBUILT, so adding the code fixes it.
    // Re-sending the body we stored would re-send the missing code with it.
    await db.query(
        `UPDATE products SET zra_item_class_code = '50192100' WHERE id = $1`, [LOOSE]);
    const fixed = await req('POST', '/zra/retry', {}, OWNER_H);
    check('adding the code and pressing Retry actually fixes the filing',
        fixed.data?.requeued >= 1 && fixed.data?.held === 0,
        `requeued=${fixed.data?.requeued} held=${fixed.data?.held}`);
    const rebuilt = await db.query(
        'SELECT status, payload FROM zra_filings WHERE sale_id = $1', [looseSale]);
    const rebuiltBody = typeof rebuilt.rows[0].payload === 'string'
        ? JSON.parse(rebuilt.rows[0].payload) : rebuilt.rows[0].payload;
    check('and the rebuilt filing carries the code that was just added',
        rebuilt.rows[0]?.status === 'pending'
        && rebuiltBody.itemList?.[0]?.itemClsCd === '50192100',
        `itemClsCd=${rebuiltBody.itemList?.[0]?.itemClsCd}`);

    /* ── 8c. A refund is a credit note against the original invoice ── */
    const refunded = await req('POST', '/returns', {
        originalSaleId: saleId,
        returnedItems: [{ productId: PROD, productName: 'Crate of drinks', quantity: 1, reason: 'Damaged goods', addToStock: true }],
        refundMethod: 'CASH',
    }, CASH_H);
    check('a refund goes through', refunded.status === 201, `status=${refunded.status}`);
    await new Promise(r => setTimeout(r, 700));
    const credit = await db.query(
        `SELECT kind, payload, follow_ups, status, last_error FROM zra_filings
          WHERE store_id = $1 AND kind = 'refund'`, [STORE]);
    check('a refund owes ZRA a filing of its own', credit.rowCount === 1,
        `rows=${credit.rowCount} err=${credit.rows[0]?.last_error ?? ''}`);
    const cn = credit.rowCount
        ? (typeof credit.rows[0].payload === 'string'
            ? JSON.parse(credit.rows[0].payload) : credit.rows[0].payload)
        : {};
    check('it is posted as a reversal, not as another sale', cn.rcptTyCd === 'R', `rcptTyCd=${cn.rcptTyCd}`);
    check('it quotes the ZRA invoice number it reverses', Number(cn.orgInvcNo) === 21, `orgInvcNo=${cn.orgInvcNo}`);
    check('and the device that issued it, which ZRA needs to match them up',
        cn.orgSdcId === 'SDC0060000356', `orgSdcId=${cn.orgSdcId}`);
    check('a credit note carries a refund date and a refund reason code',
        Boolean(cn.rfdDt) && cn.rfdRsnCd === '03', `rfdDt=${cn.rfdDt} rfdRsnCd=${cn.rfdRsnCd}`);
    const cnFollow = credit.rowCount
        ? (typeof credit.rows[0].follow_ups === 'string'
            ? JSON.parse(credit.rows[0].follow_ups) : (credit.rows[0].follow_ups ?? []))
        : [];
    check('returned goods move INTO stock, not out of it again',
        cnFollow[0]?.body?.sarTyCd === '03', `sarTyCd=${cnFollow[0]?.body?.sarTyCd}`);
    check('the credit note declares what was actually handed back',
        Math.abs(Number(cn.totAmt) - Number(refunded.data?.refundAmount)) < 0.02,
        `cn=${cn.totAmt} refund=${refunded.data?.refundAmount}`);

    /* ── 9. Compliance is not an upsell ── */
    // The store above is on plan_basic, the cheapest tier.
    const onCheapest = await req('GET', '/zra/setup', null, OWNER_H);
    check('a shop on the cheapest plan can still file with ZRA',
        onCheapest.status === 200 && onCheapest.data?.configured === true,
        `status=${onCheapest.status}`);
    check('the setup screen names the portal steps that are ZRA\'s, not ours',
        (onCheapest.data?.portal?.steps ?? []).length >= 4);
    check('the device serial is never shown back in full',
        /^••••0000$/.test(onCheapest.data?.dvcSrlNoMasked ?? ''), onCheapest.data?.dvcSrlNoMasked);

    /* ── 10. A cashier cannot rewire the shop's tax identity ── */
    const sneaky = await req('POST', '/zra/initialize/begin', {
        tpin: '9999999999', bhfId: '000', dvcSrlNo: 'x', vsdcUrl: 'http://evil/zravsdc',
    }, CASH_H);
    check('a cashier cannot change where the shop files its tax', sneaky.status === 403,
        `status=${sneaky.status}`);

    /* ── 11. The switch and the rates save, without wiping the credentials ── */
    // saveConfig used to INSERT the NULLs of a partial patch, which Postgres
    // refuses before it ever reaches ON CONFLICT — so both of these failed
    // every time, and the request hung.
    const before = await db.query('SELECT tpin, bhf_id, dvc_srl_no, vsdc_url FROM zra_config WHERE store_id = $1', [STORE]);
    const off = await req('POST', '/zra/enabled', { enabled: false }, OWNER_H);
    const on = await req('POST', '/zra/enabled', { enabled: true }, OWNER_H);
    check('the owner can pause and resume sending to ZRA',
        off.status === 200 && off.data?.enabled === false && on.status === 200 && on.data?.enabled === true,
        `off=${off.status} on=${on.status}`);
    const rates = await req('POST', '/zra/rates', { rates: { A: 16, TL: 2 } }, OWNER_H);
    check('the owner can save the tax rates', rates.status === 200 && rates.data?.rates?.TL === 2,
        `status=${rates.status}`);
    const after = await db.query('SELECT tpin, bhf_id, dvc_srl_no, vsdc_url FROM zra_config WHERE store_id = $1', [STORE]);
    check('and neither wipes the shop\'s TPIN, branch, serial or VSDC address',
        JSON.stringify(before.rows[0]) === JSON.stringify(after.rows[0]));

    /* ── 12. Product codes, many at a time, from the setup wizard ── */
    await db.query('UPDATE products SET zra_item_class_code = NULL WHERE id = ANY($1)', [[LOOSE, BREAD]]);
    const missingList = await req('GET', '/zra/products?missing=1', null, OWNER_H);
    check('the wizard lists exactly the products ZRA would refuse',
        missingList.status === 200 && missingList.data?.missing === 2
        && (missingList.data?.products ?? []).map(p => p.id).sort().join() === [LOOSE, BREAD].sort().join(),
        `missing=${missingList.data?.missing}`);
    const badCode = await req('POST', '/zra/products/classify', { productIds: [LOOSE], itemClassCode: '12-34' }, OWNER_H);
    check('a code that is not 8–10 digits is refused in words', badCode.status === 400 && /8 to 10 digits/.test(badCode.data?.message ?? ''),
        `status=${badCode.status}`);
    const cashierCodes = await req('POST', '/zra/products/classify', { productIds: [LOOSE], itemClassCode: '50192100' }, CASH_H);
    check('a cashier cannot change product tax codes', cashierCodes.status === 403, `status=${cashierCodes.status}`);
    const bulk = await req('POST', '/zra/products/classify', {
        productIds: [LOOSE, BREAD, 'some-other-shops-product'], itemClassCode: '5019 2100',
    }, OWNER_H);
    check('one code is set on many products at once, and only on this shop\'s',
        bulk.status === 200 && bulk.data?.updated === 2 && bulk.data?.missing === 0,
        `status=${bulk.status} updated=${bulk.data?.updated} missing=${bulk.data?.missing}`);
    const override = await req('POST', '/zra/products/classify', { productIds: [BREAD], itemClassCode: '50181905', taxType: 'D' }, OWNER_H);
    const breadRow = await db.query('SELECT zra_item_class_code, zra_tax_type FROM products WHERE id = $1', [BREAD]);
    check('a tax-type override is stored alongside the code',
        override.status === 200 && breadRow.rows[0]?.zra_item_class_code === '50181905' && breadRow.rows[0]?.zra_tax_type === 'D');
    const badTax = await req('POST', '/zra/products/classify', { productIds: [BREAD], itemClassCode: '50181905', taxType: 'TOT' }, OWNER_H);
    check('a tax type ZRA will not take through this endpoint is refused', badTax.status === 400, `status=${badTax.status}`);

    await cleanup();
    await db.end();

    const passed = results.filter(r => r.ok).length;
    console.log(`\n${passed}/${results.length} checks passed`);
    if (passed !== results.length) {
        console.log('Failed:');
        for (const r of results.filter(x => !x.ok)) console.log('  - ' + r.name);
        process.exit(1);
    }
})().catch(async (e) => { console.error(e); try { await cleanup(); await db.end(); } catch {} process.exit(1); });

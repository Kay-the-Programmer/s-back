/**
 * Receiving a WhatsApp message, per store.
 *
 * Every shop connects its OWN Meta app, and Meta signs each shop's webhooks
 * with that app's secret. The server used to verify all of them against one
 * platform secret, so inbound messages were accepted for exactly one shop and
 * silently 401'd for every other one — the worst shape of failure available:
 * Meta reports the message delivered, the customer sees two ticks, and the
 * shop's inbox stays empty with nothing on screen to say why.
 *
 * So the checks that matter here are about WHOSE secret opens WHOSE webhook:
 * store A's payload must verify with A's secret and must NOT verify with B's,
 * and neither secret may ever come back out of the API.
 *
 * Usage:
 *   API_URL=http://localhost:5000/api \
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/salepilot \
 *   node tests/whatsapp-webhook.test.mjs
 */
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import pg from 'pg';

const API = (process.env.API_URL || 'http://localhost:5000/api').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/salepilot';

const RUN = `wahook-${Date.now()}`;
const STORE_A = `store-a-${RUN}`;
const STORE_B = `store-b-${RUN}`;
const STORE_C = `store-c-${RUN}`;
const ADMIN_A = `admin-a-${RUN}`;
const ADMIN_B = `admin-b-${RUN}`;
const ADMIN_C = `admin-c-${RUN}`;
const PASSWORD = 'wahook-password-1';

// Each store's Meta app: its own phone number id, its own app secret.
const PHONE_A = `phone-id-a-${RUN}`;
const PHONE_B = `phone-id-b-${RUN}`;
const PHONE_C = `phone-id-c-${RUN}`;
const SECRET_A = `app-secret-a-${RUN}`;
const SECRET_B = `app-secret-b-${RUN}`;
const SECRET_C = `app-secret-c-${RUN}`;
const VERIFY_A = `verify-a-${RUN}`;
const VERIFY_B = `verify-b-${RUN}`;
const VERIFY_C = `verify-c-${RUN}`;

const results = [];
const check = (name, ok, detail = '') => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}`);
};

const db = new pg.Client({ connectionString: DATABASE_URL });

const req = async (method, p, body, headers = {}) => {
    const r = await fetch(API + p, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
};

const bearer = token => ({ Authorization: `Bearer ${token}` });

/** An inbound text message exactly as Meta shapes it. */
const inboundPayload = (phoneNumberId, from, body) => ({
    object: 'whatsapp_business_account',
    entry: [{
        id: `waba-${RUN}`,
        changes: [{
            field: 'messages',
            value: {
                messaging_product: 'whatsapp',
                metadata: { display_phone_number: '+260970000000', phone_number_id: phoneNumberId },
                contacts: [{ profile: { name: 'Test Customer' }, wa_id: from }],
                messages: [{
                    from,
                    id: `wamid.${crypto.randomUUID()}`,
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    type: 'text',
                    text: { body },
                }],
            },
        }],
    }],
});

/**
 * Post a webhook the way Meta does: the HMAC covers the exact bytes sent, so
 * one `JSON.stringify` has to serve both the signature and the body.
 */
const fireWebhook = async (payload, secret) => {
    const raw = JSON.stringify(payload);
    const headers = { 'Content-Type': 'application/json' };
    if (secret) {
        headers['x-hub-signature-256'] = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
    }
    const r = await fetch(`${API}/whatsapp/webhook`, { method: 'POST', headers, body: raw });
    return { status: r.status, text: await r.text() };
};

const messagesFor = async (storeId) => {
    const { rows } = await db.query(
        'SELECT content FROM whatsapp_messages WHERE store_id = $1 AND direction = $2 ORDER BY created_at',
        [storeId, 'inbound'],
    );
    return rows.map(r => r.content);
};

const seedUser = async (id, storeId, role) => {
    await db.query(
        `INSERT INTO users (id, name, email, password_hash, role, current_store_id, is_verified)
         VALUES ($1,$2,$3,$4,$5,$6,TRUE)`,
        [id, id, `${id}@test.local`, await bcrypt.hash(PASSWORD, 10), role, storeId],
    );
};

const cleanup = async () => {
    const stores = [STORE_A, STORE_B, STORE_C];
    const users = [ADMIN_A, ADMIN_B, ADMIN_C];
    await db.query('DELETE FROM whatsapp_messages WHERE store_id = ANY($1)', [stores]).catch(() => {});
    await db.query('DELETE FROM whatsapp_conversations WHERE store_id = ANY($1)', [stores]).catch(() => {});
    await db.query('DELETE FROM whatsapp_config WHERE store_id = ANY($1)', [stores]).catch(() => {});
    await db.query('DELETE FROM users WHERE id = ANY($1)', [users]).catch(() => {});
    await db.query('DELETE FROM stores WHERE id = ANY($1)', [stores]).catch(() => {});
};

const main = async () => {
    await db.connect();
    await cleanup();

    for (const [store, owner] of [[STORE_A, ADMIN_A], [STORE_B, ADMIN_B], [STORE_C, ADMIN_C]]) {
        await db.query('INSERT INTO stores (id, name, owner_id, status) VALUES ($1,$2,$3,$4)',
            [store, `Store ${store}`, owner, 'active']);
    }
    await seedUser(ADMIN_A, STORE_A, 'admin');
    await seedUser(ADMIN_B, STORE_B, 'admin');
    await seedUser(ADMIN_C, STORE_C, 'admin');

    const login = async (id) => {
        const r = await req('POST', '/auth/login', { email: `${id}@test.local`, password: PASSWORD });
        if (r.status !== 200 || !r.data?.token) throw new Error(`login failed for ${id}: ${r.status} ${JSON.stringify(r.data)}`);
        return r.data.token;
    };
    const tokenA = await login(ADMIN_A);
    const tokenB = await login(ADMIN_B);
    const tokenC = await login(ADMIN_C);

    // ── Each store connects its own Meta app ─────────────────────────────────
    const saveA = await req('PUT', '/whatsapp/config', {
        phone_number_id: PHONE_A,
        access_token: `access-token-a-${RUN}`,
        app_secret: SECRET_A,
        webhook_verify_token: VERIFY_A,
        display_phone_number: '+260970000000',
        is_enabled: true,
        auto_reply_enabled: false,
    }, bearer(tokenA));
    check('store A can save its own Meta credentials', saveA.status === 200, `status ${saveA.status}`);

    const saveB = await req('PUT', '/whatsapp/config', {
        phone_number_id: PHONE_B,
        access_token: `access-token-b-${RUN}`,
        app_secret: SECRET_B,
        webhook_verify_token: VERIFY_B,
        is_enabled: true,
        auto_reply_enabled: false,
    }, bearer(tokenB));
    check('store B can save its own Meta credentials', saveB.status === 200, `status ${saveB.status}`);

    // ── Neither secret ever comes back out ───────────────────────────────────
    const cfgA = await req('GET', '/whatsapp/config', null, bearer(tokenA));
    check('GET /config says the app secret is set without returning it',
        cfgA.status === 200 && cfgA.data?.app_secret_set === true && !cfgA.data?.app_secret && !cfgA.data?.access_token,
        JSON.stringify({ set: cfgA.data?.app_secret_set, secret: cfgA.data?.app_secret, token: cfgA.data?.access_token }));

    const statusA = await req('GET', '/whatsapp/status', null, bearer(tokenA));
    check('GET /status reports appSecretSet, so the UI can warn when inbound is deaf',
        statusA.status === 200 && statusA.data?.configured === true && statusA.data?.appSecretSet === true,
        JSON.stringify(statusA.data));

    // ── Meta's challenge, against the store's own verify token ───────────────
    const challenge = `chal-${Date.now()}`;
    const verifyOk = await fetch(`${API}/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(VERIFY_A)}&hub.challenge=${challenge}`);
    const verifyBody = await verifyOk.text();
    check("store A's verify token passes Meta's challenge",
        verifyOk.status === 200 && verifyBody === challenge, `status ${verifyOk.status} body ${verifyBody}`);

    const verifyBad = await fetch(`${API}/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=not-a-real-token-${RUN}&hub.challenge=${challenge}`);
    check('an unknown verify token is refused', verifyBad.status === 403, `status ${verifyBad.status}`);

    // ── THE regression: whose secret opens whose webhook ─────────────────────
    const good = await fireWebhook(inboundPayload(PHONE_A, '260970000111', 'hello from a customer'), SECRET_A);
    check("store A's own app secret is accepted", good.status === 200, `status ${good.status}`);

    const landedA = await messagesFor(STORE_A);
    check('the message reaches store A\'s inbox',
        landedA.includes('hello from a customer'), JSON.stringify(landedA));

    const wrongSecret = await fireWebhook(inboundPayload(PHONE_A, '260970000222', 'forged'), SECRET_B);
    check("store B's secret does NOT open store A's webhook", wrongSecret.status === 401, `status ${wrongSecret.status}`);

    const unsigned = await fireWebhook(inboundPayload(PHONE_A, '260970000333', 'unsigned'), null);
    check('an unsigned payload is refused', unsigned.status === 401, `status ${unsigned.status}`);

    const stillA = await messagesFor(STORE_A);
    check('neither rejected payload was stored',
        stillA.length === landedA.length && !stillA.includes('forged') && !stillA.includes('unsigned'),
        JSON.stringify(stillA));

    // The second store is not collateral: its own secret still works.
    const goodB = await fireWebhook(inboundPayload(PHONE_B, '260970000444', 'hello store B'), SECRET_B);
    const landedB = await messagesFor(STORE_B);
    check('store B receives on its own secret, independently of A',
        goodB.status === 200 && landedB.includes('hello store B'), `status ${goodB.status} ${JSON.stringify(landedB)}`);

    // ── The invisible character the clipboard adds ───────────────────────────
    // Meta's dashboard wraps ids in Unicode directional isolates, so a mouse
    // selection can carry a trailing U+2069 that renders as nothing. It looks
    // right in the box, in the database and in a log line, and matches
    // nothing: every send comes back "Object with ID '…' does not exist" and
    // every inbound message finds no store. This is what took a real shop's
    // WhatsApp down in both directions at once.
    const pasted = await req('PUT', '/whatsapp/config', {
        phone_number_id: `${PHONE_B}⁩`,
        business_account_id: `​waba-${RUN}`,
    }, bearer(tokenB));
    const { rows: afterPaste } = await db.query(
        'SELECT phone_number_id, business_account_id FROM whatsapp_config WHERE store_id = $1', [STORE_B],
    );
    check('an id pasted with an invisible character is stored clean',
        pasted.status === 200
        && afterPaste[0]?.phone_number_id === PHONE_B
        && afterPaste[0]?.business_account_id === `waba-${RUN}`,
        JSON.stringify(afterPaste[0]));

    const afterPasteWebhook = await fireWebhook(inboundPayload(PHONE_B, '260970000555', 'after the paste'), SECRET_B);
    const landedAfter = await messagesFor(STORE_B);
    check('and messages still arrive for it',
        afterPasteWebhook.status === 200 && landedAfter.includes('after the paste'),
        `status ${afterPasteWebhook.status}`);

    // ── Adding the App Secret later, on its own ──────────────────────────────
    // A shop that connected before the App Secret existed has to add one, and
    // it must not have to re-enter the rest. It CAN'T: the access token is
    // write-only, so the one thing the form cannot show is the one thing it
    // would be asking for. Store C is that shop — connected, no secret.
    const connectC = await req('PUT', '/whatsapp/config', {
        phone_number_id: PHONE_C,
        access_token: `access-token-c-${RUN}`,
        webhook_verify_token: VERIFY_C,
        is_enabled: true,
    }, bearer(tokenC));

    const beforeSecret = await req('GET', '/whatsapp/config', null, bearer(tokenC));
    check('a connected store gets its ids back, so nothing has to be retyped',
        connectC.status === 200
        && beforeSecret.data?.phone_number_id === PHONE_C
        && beforeSecret.data?.webhook_verify_token === VERIFY_C
        && beforeSecret.data?.access_token_set === true
        && beforeSecret.data?.app_secret_set === false,
        JSON.stringify({ id: beforeSecret.data?.phone_number_id, token: beforeSecret.data?.access_token_set, secret: beforeSecret.data?.app_secret_set }));

    const secretOnly = await req('PUT', '/whatsapp/config', { app_secret: SECRET_C }, bearer(tokenC));
    const afterSecret = await req('GET', '/whatsapp/config', null, bearer(tokenC));
    check('the App Secret can be saved alone, keeping the id and the token',
        secretOnly.status === 200
        && afterSecret.data?.app_secret_set === true
        && afterSecret.data?.phone_number_id === PHONE_C
        && afterSecret.data?.access_token_set === true
        && afterSecret.data?.webhook_verify_token === VERIFY_C,
        JSON.stringify({ id: afterSecret.data?.phone_number_id, token: afterSecret.data?.access_token_set, secret: afterSecret.data?.app_secret_set }));

    const cWebhook = await fireWebhook(inboundPayload(PHONE_C, '260970000777', 'replies work now'), SECRET_C);
    const cInbox = await messagesFor(STORE_C);
    check('and that secret alone turns the inbox on',
        cWebhook.status === 200 && cInbox.includes('replies work now'),
        `status ${cWebhook.status} ${JSON.stringify(cInbox)}`);

    // ── Saving rules ─────────────────────────────────────────────────────────
    const blank = await req('PUT', '/whatsapp/config', { app_secret: '   ' }, bearer(tokenA));
    const afterBlank = await req('GET', '/whatsapp/config', null, bearer(tokenA));
    check('a blank App Secret box keeps the saved one rather than wiping it',
        blank.status === 200 && afterBlank.data?.app_secret_set === true, JSON.stringify(afterBlank.data?.app_secret_set));

    // The config writer used to build its UPDATE from the caller's own keys,
    // so a key could carry SQL. Column names now come from a whitelist only.
    const injected = await req('PUT', '/whatsapp/config', {
        "is_enabled = TRUE, phone_number_id": `pwned-${RUN}`,
        "phone_number_id = 'pwned'": 'x',
        store_id: STORE_B,
    }, bearer(tokenA));
    const { rows: afterInjection } = await db.query(
        'SELECT phone_number_id FROM whatsapp_config WHERE store_id = $1', [STORE_A],
    );
    check('unknown keys cannot reach the SQL or rewrite another column',
        injected.status === 200 && afterInjection[0]?.phone_number_id === PHONE_A,
        `phone_number_id is ${afterInjection[0]?.phone_number_id}`);

    const { rows: bUntouched } = await db.query(
        'SELECT phone_number_id FROM whatsapp_config WHERE store_id = $1', [STORE_B],
    );
    check("store A's save cannot reach store B's row",
        bUntouched[0]?.phone_number_id === PHONE_B, `store B now has ${bUntouched[0]?.phone_number_id}`);
};

main()
    .then(async () => {
        await cleanup();
        await db.end();
        const failed = results.filter(r => !r.ok);
        console.log(`\n${results.length - failed.length}/${results.length} passed`);
        process.exit(failed.length ? 1 : 0);
    })
    .catch(async (e) => {
        console.error('FATAL', e);
        await cleanup().catch(() => {});
        await db.end().catch(() => {});
        process.exit(1);
    });

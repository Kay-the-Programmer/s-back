/**
 * Messaging someone new on WhatsApp goes through a template Meta approved.
 *
 *   - the list is read from Meta, and only what can really be sent is offered;
 *   - a new template is checked for what Meta always refuses before it is sent;
 *   - a mistyped template name is not reported as a broken access token.
 *
 * No server, no database, nothing sent: the database and Graph are stubbed.
 *
 *   npm run test:whatsapp-templates
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const axios = require('axios');
const wa = require('../dist/services/whatsapp.service.js');
const { readTemplate, buildTemplate, listTemplates, submitTemplate } = require('../dist/services/whatsapp-templates.service.js');

let failed = 0;
const test = async (name, fn) => {
    try { await fn(); console.log(`  ok  ${name}`); }
    catch (err) { failed++; console.error(`  FAIL  ${name}\n        ${err.message}`); }
};
const service = wa.default;
const config = { store_id: 's', phone_number_id: '111', access_token: 'tok', business_account_id: '', is_enabled: true };
let saved = null;
service.getStoreConfig = async () => ({ ...config });
service.updateStoreConfig = async (_s, c) => { saved = c; };
const metaError = (error) => Object.assign(new Error('x'), { response: { data: { error } } });
const quiet = async (fn) => { const e = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = e; } };

const body = (text) => [{ type: 'BODY', text }];
await test('an approved text template can be sent, with its values counted', () => {
    const t = readTemplate({ name: 'hi', language: 'en', status: 'APPROVED', components: body('Hi {{1}}, order {{2}} is ready, {{1}}.') });
    assert.equal(t.sendable, true); assert.equal(t.params, 2); assert.equal(t.reason, null);
});
await test('one still waiting, or rejected, is not offered and says why', () => {
    assert.match(readTemplate({ status: 'PENDING', components: body('Hi') }).reason, /Waiting/);
    assert.match(readTemplate({ status: 'REJECTED', rejected_reason: 'INVALID_FORMAT', components: body('Hi') }).reason, /invalid format/);
});
await test('one with a picture or a changing link is not offered', () => {
    assert.equal(readTemplate({ status: 'APPROVED', components: [...body('Hi'), { type: 'HEADER', format: 'IMAGE' }] }).sendable, false);
    assert.equal(readTemplate({ status: 'APPROVED', components: [...body('Hi'), { type: 'BUTTONS', buttons: [{ type: 'URL', url: 'https://x/{{1}}' }] }] }).sendable, false);
});
await test('a new template gets a Meta-style name and a sample', () => {
    const p = buildTemplate({ name: 'Order Ready!', category: 'UTILITY', body: 'Hi {{1}}, it is ready.' });
    assert.equal(p.name, 'order_ready'); assert.equal(p.language, 'en');
    assert.deepEqual(p.components[0].example, { body_text: [['Mary']] });
});
await test('what Meta always refuses is refused here, in plain words', () => {
    const t = (over) => () => buildTemplate({ name: 'a', category: 'UTILITY', body: 'Hi there', ...over });
    assert.throws(t({ body: '{{1}}, hello' }), /starts or ends/);
    assert.throws(t({ body: 'Hello {{1}}!' }), /starts or ends/);
    assert.throws(t({ body: 'Hi {{2}} there' }), /in order/);
    assert.throws(t({ category: 'OTHER' }), /offer or an update/);
    assert.throws(t({ name: '!!' }), /name/);
});
await test('a blank account id is found from the token, by the shop\'s own number', async () => {
    axios.get = async (url) => {
        if (url.endsWith('/debug_token')) return { data: { data: { granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['9', '7'] }] } } };
        if (url.endsWith('/9/phone_numbers')) return { data: { data: [{ id: '222' }] } };
        if (url.endsWith('/7/phone_numbers')) return { data: { data: [{ id: '111' }] } };
        if (url.endsWith('/7/message_templates')) return { data: { data: [{ name: 'b', status: 'PENDING', components: body('x') }, { name: 'c', status: 'APPROVED', components: body('x') }] } };
        throw new Error(url);
    };
    assert.deepEqual((await listTemplates('s')).map(t => t.name), ['c', 'b']);
    assert.deepEqual(saved, { business_account_id: '7' });
});
await test('when it cannot be found, the shop is told what to copy', async () => {
    axios.get = async () => ({ data: { data: {} } });
    await assert.rejects(listTemplates('s'), e => e.code === 'ACCOUNT_ID_NEEDED' && e.status === 409);
});
await test('a token without template rights says so', async () => {
    config.business_account_id = '7';
    axios.post = async () => { throw metaError({ code: 200, message: 'no' }); };
    await assert.rejects(submitTemplate('s', { name: 'a', category: 'UTILITY', body: 'Hi there' }), /whatsapp_business_management/);
});
await test('an unknown template name is not blamed on the access token', async () => {
    axios.post = async () => { throw metaError({ code: 132001, type: 'OAuthException', message: 'Template name does not exist' }); };
    await quiet(() => assert.rejects(service.sendTemplateMessage('s', '0970000000', 'nope'),
        e => /no approved template/.test(e.message) && !/token/.test(e.message) && e.metaCode === 132001));
});
await test('a token that really has expired still says so', async () => {
    axios.post = async () => { throw metaError({ code: 190, type: 'OAuthException', message: 'expired' }); };
    await quiet(() => assert.rejects(service.sendTextMessage('s', '0970000000', 'hi'), /access token/));
});

console.log(failed === 0 ? '\nAll WhatsApp template checks passed.\n' : `\n${failed} check(s) failed.\n`);
process.exit(failed === 0 ? 0 : 1);

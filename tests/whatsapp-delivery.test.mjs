/**
 * Why a WhatsApp message that "sent" never arrived.
 *
 * Meta's Cloud API does not reject a recipient typed the local way. Hand it
 * `0979124278` and it answers 200 with a message id; the shop sees one grey
 * tick and nothing else, and minutes later a status webhook quietly reports
 * the message undeliverable. That is exactly the shape of the bug this suite
 * guards against:
 *
 *   - every recipient leaves here in the form Meta delivers to (country code,
 *     digits only, no leading zero), whatever shape it was saved in;
 *   - the same number written three ways is one conversation, not three;
 *   - a delivery failure carries a reason a shopkeeper can act on.
 *
 * No server, no database, no message sent: the Graph call is stubbed.
 *
 * Usage:
 *   npm run build && node tests/whatsapp-delivery.test.mjs
 */
import assert from 'node:assert/strict';
import { normalizeWhatsAppNumber, phoneKey, explainWhatsAppError } from '../dist/services/whatsapp.service.js';

let failed = 0;
const test = (name, fn) => {
    try { fn(); console.log(`  ok  ${name}`); }
    catch (err) { failed++; console.error(`  FAIL  ${name}\n        ${err.message}`); }
};

console.log('\nnormalizeWhatsAppNumber');

test('a number typed the local way gets its country code', () => {
    // The failing chat in the report: 0979124278 looked right and reached nobody.
    assert.equal(normalizeWhatsAppNumber('0979124278'), '260979124278');
});

test('a number already in international form is left alone', () => {
    assert.equal(normalizeWhatsAppNumber('260979124278'), '260979124278');
    assert.equal(normalizeWhatsAppNumber('+260 979 124 278'), '260979124278');
    assert.equal(normalizeWhatsAppNumber('00260979124278'), '260979124278');
});

test('spaces, dashes and brackets off a receipt do not survive', () => {
    assert.equal(normalizeWhatsAppNumber(' (097) 912-4278 '), '260979124278');
});

test('a bare national number gets the country code too', () => {
    assert.equal(normalizeWhatsAppNumber('979124278'), '260979124278');
});

test('a foreign number keeps its own country code', () => {
    assert.equal(normalizeWhatsAppNumber('+27821234567'), '27821234567');
});

test('nothing in, nothing out — the caller must refuse to send', () => {
    assert.equal(normalizeWhatsAppNumber(''), '');
    assert.equal(normalizeWhatsAppNumber('not a phone'), '');
    assert.equal(normalizeWhatsAppNumber(null), '');
});

test('an invisible character pasted from Meta does not reach the API', () => {
    assert.equal(normalizeWhatsAppNumber('260979124278\u2069'), '260979124278');
});

console.log('\nphoneKey');

test('three spellings of one number share one key', () => {
    const k = phoneKey('260979124278');
    assert.equal(phoneKey('0979124278'), k);
    assert.equal(phoneKey('+260 979 124 278'), k);
    assert.equal(k.length, 9);
});

console.log('\nexplainWhatsAppError');

test('undeliverable says what the shop should check', () => {
    assert.match(explainWhatsAppError(131026), /not on WhatsApp|country code/);
});

test('the 24-hour window is named, not just numbered', () => {
    assert.match(explainWhatsAppError(131047), /24 hours/);
});

test('an unknown code still says something, using Meta\'s own words', () => {
    assert.equal(explainWhatsAppError(999999, 'Some Meta text'), 'Some Meta text');
    assert.match(explainWhatsAppError(undefined), /could not deliver/i);
});

console.log(failed === 0 ? '\nAll WhatsApp delivery checks passed.\n' : `\n${failed} check(s) failed.\n`);
process.exit(failed === 0 ? 0 : 1);

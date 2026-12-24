import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { CONTACT_NAME_MAX, validateContactName } from '../lib/client/validate';
import { createHarness } from './helpers';

describe('contact name validation', () => {
  test('accepts 60 characters and rejects 61', () => {
    assert.equal(CONTACT_NAME_MAX, 60);
    assert.equal(validateContactName('a'.repeat(CONTACT_NAME_MAX)), null);
    assert.equal(validateContactName('a'.repeat(CONTACT_NAME_MAX + 1)), 'Enter a name of up to 60 characters.');
  });

  test('rejects a blank name', () => {
    assert.equal(validateContactName('   '), 'Enter a name of up to 60 characters.');
  });

  test('collapses whitespace before counting characters, like the API', () => {
    const padded = `  ${'a'.repeat(29)}${' '.repeat(40)}${'b'.repeat(30)}  `;
    assert.equal(validateContactName(padded), null);
    assert.equal(validateContactName(`${'a'.repeat(30)}   ${'b'.repeat(30)}`), 'Enter a name of up to 60 characters.');
  });

  test('the API accepts the longest name the form allows and rejects one more', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const longest = await tenant.call('POST', '/api/tenant/contacts', { name: 'a'.repeat(CONTACT_NAME_MAX), phone: '+15550100222' });
    assert.equal(longest.status, 201);
    const tooLong = await tenant.call('POST', '/api/tenant/contacts', { name: 'a'.repeat(CONTACT_NAME_MAX + 1), phone: '+15550100223' });
    assert.equal(tooLong.status, 400);
    assert.equal(tooLong.body.error, 'The name must be 1 to 60 characters.');
  });
});

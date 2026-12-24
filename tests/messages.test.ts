import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ApiError } from '../src/errors';
import { createMessages } from '../src/messages';
import { connectionError, createHarness, HOUR, sentError } from './helpers';

const PHONE = '+15550100111';

describe('sending', () => {
  test('answers 202 with the message, saves the Sent id and keeps the status queued', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const res = await tenant.call('POST', '/api/tenant/messages', { phones: [PHONE], text: 'Your cleaning is at 3pm.' });
    assert.equal(res.status, 202);
    assert.equal(res.body.accepted, 1);
    assert.deepEqual(res.body.skipped, []);
    const [message] = res.body.messages;
    assert.equal(message.phone, PHONE);
    assert.equal(message.body, 'Your cleaning is at 3pm.');
    assert.equal(message.status, 'queued');
    assert.equal(message.contactName, null);
    assert.equal((await h.store.getMessage(tenant.id, message.id))?.sentMessageId, 'sm-1');
  });

  test('the row is inserted before Sent is called', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const gate = h.sent.gate('send');
    const sending = tenant.call('POST', '/api/tenant/messages', { phones: [PHONE], text: 'Row first' });
    await gate.entered;
    const rows = await h.store.listMessages(tenant.id, { limit: 10 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.status, 'queued');
    assert.equal(rows[0]?.sentMessageId, null);
    gate.release();
    await sending;
  });

  test('sends with the idempotency key tenant-<id>-msg-<row id>', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const message = await h.sendText(tenant);
    const [call] = h.sent.of('send');
    assert.equal(call?.idempotencyKey, `tenant-${tenant.id}-msg-${message.id}`);
  });

  test('sends one request per recipient, each with its own key', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const res = await tenant.call('POST', '/api/tenant/messages', { phones: ['+15550100111', '+15550100112', '+15550100113'], text: 'Hello' });
    assert.equal(res.body.accepted, 3);
    const calls = h.sent.of('send');
    assert.equal(calls.length, 3);
    assert.equal(new Set(calls.map((c) => c.idempotencyKey)).size, 3);
    assert.deepEqual(calls.map((c) => (c.input as { to: string }).to).sort(), ['+15550100111', '+15550100112', '+15550100113']);
  });

  test('contact ids resolve to phones and the view shows the contact name', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const contact = await tenant.call('POST', '/api/tenant/contacts', { name: 'Dana Lee', phone: '+15550100222' });
    const res = await tenant.call('POST', '/api/tenant/messages', { contactIds: [contact.body.id], text: 'Hello Dana' });
    assert.equal(res.status, 202);
    assert.equal(res.body.messages[0].phone, '+15550100222');
    assert.equal(res.body.messages[0].contactName, 'Dana Lee');
    const log = await tenant.call('GET', '/api/tenant/messages');
    assert.equal(log.body.items[0].contactName, 'Dana Lee');
  });

  test('a phone listed twice, or both as a contact and a number, is sent once and reported as skipped', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const contact = await tenant.call('POST', '/api/tenant/contacts', { name: 'Dana Lee', phone: '+15550100222' });
    const res = await tenant.call('POST', '/api/tenant/messages', { contactIds: [contact.body.id], phones: ['+15550100222', PHONE, PHONE], text: 'Hello' });
    assert.equal(res.body.accepted, 2);
    assert.equal(res.body.skipped.length, 2);
    assert.deepEqual(res.body.skipped.map((s: { phone: string }) => s.phone).sort(), [PHONE, '+15550100222']);
    assert.equal(h.sent.of('send').length, 2);
  });

  test('the text is trimmed and Windows line breaks become newlines', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const res = await tenant.call('POST', '/api/tenant/messages', { phones: [PHONE], text: '  Line one\r\nLine two  ' });
    assert.equal(res.body.messages[0].body, 'Line one\nLine two');
  });

  test('a tenant that has no profile cannot send', async () => {
    const h = await createHarness();
    h.sent.failNext('createProfile', sentError(500, 'INTERNAL_001', 'down'));
    const failed = await h.createTenant();
    const row = await h.store.getTenant(failed.body.tenant.id);
    assert.equal(row?.profileId, null);
    // The failed create answers without a password, so the operator resets it to hand the account over.
    const operator = await h.signInOperator();
    const reset = await operator.call('POST', `/api/operator/tenants/${failed.body.tenant.id}/reset-password`, {});
    const owner = h.actor();
    const login = await owner.call('POST', '/api/tenant/login', { email: failed.body.tenant.ownerEmail, password: reset.body.ownerPassword });
    assert.equal(login.status, 200);
    const res = await owner.call('POST', '/api/tenant/messages', { phones: [PHONE], text: 'Hello' });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'not_provisioned');
    assert.equal(h.sent.of('send').length, 0);
  });
});

describe('x-profile-id scoping', () => {
  test('every tenant scoped Sent call carries the profile id and no organization call does', async () => {
    const h = await createHarness();
    const a = await h.tenant();
    const b = await h.tenant();
    await h.sendText(a);
    await h.sendText(b);
    await a.call('GET', '/api/tenant/readiness');
    const operator = await h.signInOperator();
    await operator.call('POST', `/api/operator/tenants/${a.id}/refresh`, {});
    await operator.call('DELETE', `/api/operator/tenants/${b.id}`);

    assert.ok(h.sent.calls.length >= 8);
    for (const call of h.sent.calls) {
      if (call.scope === 'profile') assert.match(call.profileId ?? '', /^prof-\d+$/);
      else assert.equal(call.profileId, null);
    }
    assert.deepEqual(h.sent.calls.filter((c) => c.scope === 'organization').map((c) => c.method).sort(), ['createProfile', 'createProfile', 'deleteProfile']);
    assert.equal(h.sent.of('send').filter((c) => c.profileId === a.profileId).length, 1);
    assert.equal(h.sent.of('send').filter((c) => c.profileId === b.profileId).length, 1);
  });

  test('a send uses the profile of the signed in tenant even when the body names another', async () => {
    const h = await createHarness();
    const a = await h.tenant();
    const b = await h.tenant();
    const res = await a.call('POST', `/api/tenant/messages?tenantId=${b.id}`, { phones: [PHONE], text: 'Hello', tenantId: b.id, profileId: b.profileId });
    assert.equal(res.status, 202);
    assert.equal(h.sent.of('send')[0]?.profileId, a.profileId);
    assert.equal((await h.store.listMessages(b.id, { limit: 5 })).length, 0);
  });
});

describe('validation', () => {
  const bad: [string, Record<string, unknown>][] = [
    ['no text', { phones: [PHONE] }],
    ['blank text', { phones: [PHONE], text: '   ' }],
    ['text over 1000 characters', { phones: [PHONE], text: 'a'.repeat(1001) }],
    ['text with a control character', { phones: [PHONE], text: 'bell\u0007' }],
    ['text that is not a string', { phones: [PHONE], text: 42 }],
    ['no recipients', { text: 'Hello' }],
    ['empty recipient lists', { phones: [], contactIds: [], text: 'Hello' }],
    ['a phone without a plus', { phones: ['15550100111'], text: 'Hello' }],
    ['a phone that is too short', { phones: ['+1555'], text: 'Hello' }],
    ['a phone with letters', { phones: ['+1555010abcd'], text: 'Hello' }],
    ['phones that are not a list', { phones: PHONE, text: 'Hello' }],
    ['contact ids that are not strings', { contactIds: [1], text: 'Hello' }],
  ];
  for (const [label, body] of bad) {
    test(`rejects ${label} with 400 and never calls Sent`, async () => {
      const h = await createHarness();
      const tenant = await h.tenant();
      const res = await tenant.call('POST', '/api/tenant/messages', body);
      assert.equal(res.status, 400);
      assert.ok(res.body.error.length > 5);
      assert.equal(h.sent.of('send').length, 0);
      assert.equal((await h.store.listMessages(tenant.id, { limit: 5 })).length, 0);
    });
  }

  test('accepts text of exactly 1000 characters and newlines', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    assert.equal((await tenant.call('POST', '/api/tenant/messages', { phones: [PHONE], text: 'a'.repeat(1000) })).status, 202);
    assert.equal((await tenant.call('POST', '/api/tenant/messages', { phones: [PHONE], text: 'one\ntwo' })).status, 202);
  });

  test('a body that is not JSON answers 400', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const res = await tenant.call('POST', '/api/tenant/messages', '{not json');
    assert.equal(res.status, 400);
  });
});

describe('recipient limit', () => {
  test('more distinct recipients than MAX_RECIPIENTS_PER_SEND is a 400', async () => {
    const h = await createHarness({ env: { MAX_RECIPIENTS_PER_SEND: '3' } });
    const tenant = await h.tenant();
    const phones = ['+15550100111', '+15550100112', '+15550100113', '+15550100114'];
    const res = await tenant.call('POST', '/api/tenant/messages', { phones, text: 'Hello' });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /at most 3 recipients/);
    assert.equal(h.sent.of('send').length, 0);
  });

  test('exactly the limit is accepted', async () => {
    const h = await createHarness({ env: { MAX_RECIPIENTS_PER_SEND: '3' } });
    const tenant = await h.tenant();
    const res = await tenant.call('POST', '/api/tenant/messages', { phones: ['+15550100111', '+15550100112', '+15550100113'], text: 'Hello' });
    assert.equal(res.status, 202);
    assert.equal(res.body.accepted, 3);
  });

  test('duplicates do not count toward the limit', async () => {
    const h = await createHarness({ env: { MAX_RECIPIENTS_PER_SEND: '2' } });
    const tenant = await h.tenant();
    const res = await tenant.call('POST', '/api/tenant/messages', { phones: ['+15550100111', '+15550100111', '+15550100112'], text: 'Hello' });
    assert.equal(res.status, 202);
  });

  test('at most five sends are in flight at once', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const phones = Array.from({ length: 8 }, (_, i) => `+1555010020${i}`);
    const gate = h.sent.gate('send');
    const sending = tenant.call('POST', '/api/tenant/messages', { phones, text: 'Hello' });
    await gate.entered;
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.sent.of('send').length, 5);
    gate.release();
    const res = await sending;
    assert.equal(res.body.accepted, 8);
    assert.equal(h.sent.of('send').length, 8);
  });
});

describe('rate limit', () => {
  test('messages beyond the hourly limit get 429 with a fix and nothing is inserted', async () => {
    const h = await createHarness({ env: { SENDS_PER_HOUR_PER_TENANT: '3' } });
    const tenant = await h.tenant();
    assert.equal((await tenant.call('POST', '/api/tenant/messages', { phones: ['+15550100111', '+15550100112'], text: 'One' })).status, 202);
    const res = await tenant.call('POST', '/api/tenant/messages', { phones: ['+15550100113', '+15550100114'], text: 'Two' });
    assert.equal(res.status, 429);
    assert.match(res.body.error, /3 messages per hour/);
    assert.ok(res.body.fix.length > 10);
    assert.equal((await h.store.listMessages(tenant.id, { limit: 10 })).length, 2);
    assert.equal(h.sent.of('send').length, 2);
  });

  test('the window moves: after an hour the tenant can send again', async () => {
    const h = await createHarness({ env: { SENDS_PER_HOUR_PER_TENANT: '2' } });
    const tenant = await h.tenant();
    await tenant.call('POST', '/api/tenant/messages', { phones: ['+15550100111', '+15550100112'], text: 'One' });
    assert.equal((await tenant.call('POST', '/api/tenant/messages', { phones: [PHONE], text: 'Two' })).status, 429);
    h.clock.advance(HOUR + 1000);
    assert.equal((await tenant.call('POST', '/api/tenant/messages', { phones: [PHONE], text: 'Three' })).status, 202);
  });

  test('the limit is per tenant', async () => {
    const h = await createHarness({ env: { SENDS_PER_HOUR_PER_TENANT: '1' } });
    const a = await h.tenant();
    const b = await h.tenant();
    assert.equal((await a.call('POST', '/api/tenant/messages', { phones: [PHONE], text: 'One' })).status, 202);
    assert.equal((await a.call('POST', '/api/tenant/messages', { phones: [PHONE], text: 'Two' })).status, 429);
    assert.equal((await b.call('POST', '/api/tenant/messages', { phones: [PHONE], text: 'One' })).status, 202);
  });

  test('two sends at the same moment cannot both pass the check', async () => {
    const h = await createHarness({ env: { SENDS_PER_HOUR_PER_TENANT: '3' } });
    const tenant = await h.tenant();
    const body = (a: string, b: string) => ({ phones: [a, b], text: 'Hello' });
    const results = await Promise.all([
      tenant.call('POST', '/api/tenant/messages', body('+15550100111', '+15550100112')),
      tenant.call('POST', '/api/tenant/messages', body('+15550100113', '+15550100114')),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [202, 429]);
    assert.equal((await h.store.listMessages(tenant.id, { limit: 10 })).length, 2);
  });

  test('two message services on one store cannot both pass the check', async () => {
    const h = await createHarness({ env: { SENDS_PER_HOUR_PER_TENANT: '3' } });
    const tenant = await h.tenant();
    const row = await h.store.getTenant(tenant.id);
    assert.ok(row);
    const service = (prefix: string) => {
      let n = 0;
      return createMessages({
        store: h.store,
        sent: h.sent,
        templates: { find: async () => undefined },
        config: h.config,
        now: h.clock.now,
        random: () => `${prefix}${++n}`,
      });
    };
    const body = (a: string, b: string) => ({ phones: [a, b], text: 'Hello' });
    const results = await Promise.allSettled([
      service('a').send(row, body('+15550100111', '+15550100112')),
      service('b').send(row, body('+15550100113', '+15550100114')),
    ]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    const rejected = results.find((result) => result.status === 'rejected');
    assert.ok(rejected?.status === 'rejected' && rejected.reason instanceof ApiError && rejected.reason.status === 429);
    assert.equal((await h.store.listMessages(tenant.id, { limit: 10 })).length, 2);
  });
});

describe('when Sent fails', () => {
  test('the row is failed with the explained reason and fix, and the request still answers 202', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    h.sent.failSendTo(PHONE, sentError(400, 'DELIVERY_003', 'No sender for this destination'));
    const res = await tenant.call('POST', '/api/tenant/messages', { phones: [PHONE], text: 'Hello' });
    assert.equal(res.status, 202);
    assert.equal(res.body.accepted, 0);
    const [message] = res.body.messages;
    assert.equal(message.status, 'failed');
    assert.equal(message.reasonCode, 'DELIVERY_003');
    assert.match(message.reason, /Sent rejected the request: No sender for this destination/);
    assert.match(message.fix, /US number needs a US sender/);
    const row = await h.store.getMessage(tenant.id, message.id);
    assert.equal(row?.status, 'failed');
    assert.equal(row?.sentMessageId, null);
  });

  test('one failing recipient does not stop the others', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    h.sent.failSendTo('+15550100112', sentError(500, 'INTERNAL_001', 'unavailable'));
    const res = await tenant.call('POST', '/api/tenant/messages', { phones: ['+15550100111', '+15550100112', '+15550100113'], text: 'Hello' });
    assert.equal(res.body.accepted, 2);
    assert.deepEqual(res.body.messages.map((m: { status: string }) => m.status), ['queued', 'failed', 'queued']);
  });

  test('a failed message is listed in the log with its reason', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    h.sent.failSendTo(PHONE, sentError(500, 'INTERNAL_001', 'unavailable'));
    await tenant.call('POST', '/api/tenant/messages', { phones: [PHONE], text: 'Hello' });
    const log = await tenant.call('GET', '/api/tenant/messages?status=failed');
    assert.equal(log.body.items.length, 1);
    assert.match(log.body.items[0].reason, /Sent returned an error/);
  });

  test('a sender failure moves the tenant to needs_attention', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    assert.equal((await h.store.getTenant(tenant.id))?.status, 'ready');
    h.sent.failSendTo(PHONE, sentError(400, 'DELIVERY_003', 'No sender'));
    h.clock.advance(1000);
    await tenant.call('POST', '/api/tenant/messages', { phones: [PHONE], text: 'Hello' });
    assert.equal((await h.store.getTenant(tenant.id))?.status, 'needs_attention');
  });

  test('an error that is not from Sent gets a generic reason and the detail stays out of the response', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    h.sent.failSendTo(PHONE, new Error('socket hang up at 10.0.0.1'));
    const res = await tenant.call('POST', '/api/tenant/messages', { phones: [PHONE], text: 'Hello' });
    assert.equal(res.status, 202);
    assert.equal(res.body.messages[0].status, 'failed');
    assert.ok(!res.text.includes('10.0.0.1'));
    assert.match(res.body.messages[0].reason, /could not be sent/);
  });

  test('a connection failure is explained as unreachable', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    h.sent.failSendTo(PHONE, connectionError());
    const res = await tenant.call('POST', '/api/tenant/messages', { phones: [PHONE], text: 'Hello' });
    assert.match(res.body.messages[0].reason, /Could not reach Sent/);
  });
});

describe('the message log', () => {
  test('an empty log is an empty page', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const res = await tenant.call('GET', '/api/tenant/messages');
    assert.deepEqual(res.body, { items: [], nextCursor: null });
  });

  test('pages by keyset without duplicates or gaps even when every row shares a timestamp', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    for (let i = 0; i < 7; i++) await h.sendText(tenant, `+1555010030${i}`, `Message ${i}`);
    const all = (await h.store.listMessages(tenant.id, { limit: 50 })).map((m) => m.id);
    assert.equal(new Set((await h.store.listMessages(tenant.id, { limit: 50 })).map((m) => m.createdAt)).size, 1);

    const seen: string[] = [];
    let cursor = '';
    for (let page = 0; page < 10; page++) {
      const res = await tenant.call('GET', `/api/tenant/messages?limit=3${cursor ? `&cursor=${cursor}` : ''}`);
      assert.equal(res.status, 200);
      seen.push(...res.body.items.map((m: { id: string }) => m.id));
      if (!res.body.nextCursor) break;
      cursor = res.body.nextCursor;
    }
    assert.deepEqual(seen, all);
    assert.equal(new Set(seen).size, 7);
  });

  test('the last page has no cursor and a full page that ends the log does not invent one', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    for (let i = 0; i < 4; i++) await h.sendText(tenant, `+1555010040${i}`);
    const exact = await tenant.call('GET', '/api/tenant/messages?limit=4');
    assert.equal(exact.body.items.length, 4);
    assert.equal(exact.body.nextCursor, null);
    const short = await tenant.call('GET', '/api/tenant/messages?limit=3');
    assert.equal(short.body.items.length, 3);
    assert.ok(short.body.nextCursor);
  });

  test('newest messages come first', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    await h.sendText(tenant, '+15550100501', 'first');
    h.clock.advance(60_000);
    await h.sendText(tenant, '+15550100502', 'second');
    const res = await tenant.call('GET', '/api/tenant/messages');
    assert.deepEqual(res.body.items.map((m: { body: string }) => m.body), ['second', 'first']);
  });

  test('the default page is 25 and limit 100 is allowed', async () => {
    const h = await createHarness({ env: { SENDS_PER_HOUR_PER_TENANT: '1000' } });
    const tenant = await h.tenant();
    const phones = Array.from({ length: 30 }, (_, i) => `+155501006${String(i).padStart(2, '0')}`);
    await tenant.call('POST', '/api/tenant/messages', { phones: phones.slice(0, 30), text: 'Bulk' });
    const first = await tenant.call('GET', '/api/tenant/messages');
    assert.equal(first.body.items.length, 25);
    assert.ok(first.body.nextCursor);
    const big = await tenant.call('GET', '/api/tenant/messages?limit=100');
    assert.equal(big.status, 200);
    assert.equal(big.body.items.length, 30);
  });

  for (const cursor of ['not*base64', 'e30', Buffer.from('{"c":"nope","i":"x"}').toString('base64url'), Buffer.from('[1,2]').toString('base64url'), 'a'.repeat(400)]) {
    test(`a malformed cursor (${cursor.slice(0, 12)}) answers 400`, async () => {
      const h = await createHarness();
      const tenant = await h.tenant();
      const res = await tenant.call('GET', `/api/tenant/messages?cursor=${encodeURIComponent(cursor)}`);
      assert.equal(res.status, 400);
      assert.equal(res.body.code, 'bad_cursor');
    });
  }

  for (const limit of ['0', '101', 'abc', '-1', '2.5']) {
    test(`limit=${limit} answers 400`, async () => {
      const h = await createHarness();
      const tenant = await h.tenant();
      assert.equal((await tenant.call('GET', `/api/tenant/messages?limit=${limit}`)).status, 400);
    });
  }

  test('the status filter keeps only matching messages and an unknown status is a 400', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    h.sent.failSendTo('+15550100701', sentError(500, 'INTERNAL_001', 'down'));
    await tenant.call('POST', '/api/tenant/messages', { phones: ['+15550100701', '+15550100702'], text: 'Hello' });
    assert.equal((await tenant.call('GET', '/api/tenant/messages?status=failed')).body.items.length, 1);
    assert.equal((await tenant.call('GET', '/api/tenant/messages?status=queued')).body.items.length, 1);
    assert.equal((await tenant.call('GET', '/api/tenant/messages?status=bogus')).status, 400);
  });
});

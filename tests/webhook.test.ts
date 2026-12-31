import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createHarness, type Harness, sign, type TenantActor, WEBHOOK_SECRET } from './helpers';
import { rawRows } from './store-open';

// Sends one text and returns the Sent message id the fake assigned to it.
async function sendOne(h: Harness, tenant: TenantActor, phone = '+15550100111') {
  const view = await h.sendText(tenant, phone);
  const row = await h.store.getMessage(tenant.id, view.id);
  return { view, sentId: row?.sentMessageId as string };
}

const statusOf = async (h: Harness, tenant: TenantActor, id: string) => (await h.store.getMessage(tenant.id, id))?.status;

describe('signature checks', () => {
  test('a wrong signature answers 401 and changes nothing', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const { view, sentId } = await sendOne(h, tenant);
    const res = await h.webhook(h.statusEvent(tenant.profileId, sentId, 'delivered'), { signature: 'v1,AAAA' });
    assert.equal(res.status, 401);
    assert.equal(await statusOf(h, tenant, view.id), 'queued');
  });

  test('a missing signature header answers 401', async () => {
    const h = await createHarness();
    const res = await h.webhook({ field: 'message' }, { omit: ['webhook-signature'] });
    assert.equal(res.status, 401);
  });

  test('a body altered after signing answers 401', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const { view, sentId } = await sendOne(h, tenant);
    const signedFor = JSON.stringify(h.statusEvent(tenant.profileId, sentId, 'sent'));
    const tampered = JSON.stringify(h.statusEvent(tenant.profileId, sentId, 'delivered'));
    const first = await h.webhook(null, { id: 'evt-a', raw: signedFor });
    assert.equal(first.status, 200);
    const res = await h.webhook(null, { id: 'evt-b', raw: tampered, signature: sign('evt-b', Math.floor(h.clock.now() / 1000), signedFor) });
    assert.equal(res.status, 401);
    assert.equal(await statusOf(h, tenant, view.id), 'sent');
  });

  test('a stale timestamp answers 401', async () => {
    const h = await createHarness();
    const old = Math.floor(h.clock.now() / 1000) - 3600;
    assert.equal((await h.webhook({ field: 'message' }, { timestamp: old })).status, 401);
  });

  test('without SENT_DM_WEBHOOK_SECRET the answer is 503', async () => {
    const h = await createHarness({ env: { SENT_DM_WEBHOOK_SECRET: '' } });
    const res = await h.webhook({ field: 'message' });
    assert.equal(res.status, 503);
    assert.match(res.body.error, /SENT_DM_WEBHOOK_SECRET/);
  });

  test('the secret itself is accepted in the whsec_ form', async () => {
    assert.ok(WEBHOOK_SECRET.startsWith('whsec_'));
    const h = await createHarness();
    assert.equal((await h.webhook({ field: 'other' })).status, 200);
  });

  test('a signed body that is not JSON answers 400 and does not claim the event id', async () => {
    const h = await createHarness();
    const res = await h.webhook(null, { id: 'evt-bad', raw: 'not json' });
    assert.equal(res.status, 400);
    assert.equal((await rawRows(h.store, 'SELECT event_id FROM seen_events')).length, 0);
  });

  test('a body over 100 KB answers 413', async () => {
    const h = await createHarness();
    const res = await h.webhook(null, { raw: JSON.stringify({ field: 'x', pad: 'a'.repeat(120_000) }) });
    assert.equal(res.status, 413);
  });
});

describe('applying status events', () => {
  test('a delivered event updates the message of the tenant that owns the profile', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const { view, sentId } = await sendOne(h, tenant);
    const res = await h.webhook(h.statusEvent(tenant.profileId, sentId, 'delivered'));
    assert.deepEqual(res, { status: 200, body: { received: true } });
    const page = await tenant.call('GET', '/api/tenant/messages');
    assert.equal(page.body.items[0].id, view.id);
    assert.equal(page.body.items[0].status, 'delivered');
    assert.equal(page.body.items[0].channel, 'sms');
  });

  test('a failed event stores the reason code, the reason and a fix', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const { sentId } = await sendOne(h, tenant);
    await h.webhook(h.statusEvent(tenant.profileId, sentId, 'failed', { reason_code: 'DELIVERY_007', reason: 'Recipient is not registered' }));
    const page = await tenant.call('GET', '/api/tenant/messages');
    assert.equal(page.body.items[0].status, 'failed');
    assert.equal(page.body.items[0].reasonCode, 'DELIVERY_007');
    assert.equal(page.body.items[0].reason, 'Recipient is not registered');
    assert.match(page.body.items[0].fix, /not registered on this channel/);
  });

  test('a duplicate event id is answered with duplicate:true and applied once', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const { view, sentId } = await sendOne(h, tenant);
    const first = await h.webhook(h.statusEvent(tenant.profileId, sentId, 'delivered'), { id: 'evt-dup' });
    assert.deepEqual(first.body, { received: true });
    const second = await h.webhook(h.statusEvent(tenant.profileId, sentId, 'failed'), { id: 'evt-dup' });
    assert.deepEqual(second.body, { received: true, duplicate: true });
    assert.equal(await statusOf(h, tenant, view.id), 'delivered');
  });

  test('delivered is not overwritten by an earlier state and read may follow delivered', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const { view, sentId } = await sendOne(h, tenant);
    await h.webhook(h.statusEvent(tenant.profileId, sentId, 'delivered'));
    await h.webhook(h.statusEvent(tenant.profileId, sentId, 'sent'));
    assert.equal(await statusOf(h, tenant, view.id), 'delivered');
    await h.webhook(h.statusEvent(tenant.profileId, sentId, 'read'));
    assert.equal(await statusOf(h, tenant, view.id), 'read');
    await h.webhook(h.statusEvent(tenant.profileId, sentId, 'delivered'));
    assert.equal(await statusOf(h, tenant, view.id), 'read');
    await h.webhook(h.statusEvent(tenant.profileId, sentId, 'queued'));
    assert.equal(await statusOf(h, tenant, view.id), 'read');
  });

  test('a later event moves a message forward from sent to delivered', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const { view, sentId } = await sendOne(h, tenant);
    await h.webhook(h.statusEvent(tenant.profileId, sentId, 'sent'));
    assert.equal(await statusOf(h, tenant, view.id), 'sent');
    await h.webhook(h.statusEvent(tenant.profileId, sentId, 'delivered'));
    assert.equal(await statusOf(h, tenant, view.id), 'delivered');
  });

  test('a delivered event stores the price read with the profile header', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const { view, sentId } = await sendOne(h, tenant);
    h.sent.prices.set(sentId, 0.0125);
    await h.webhook(h.statusEvent(tenant.profileId, sentId, 'delivered'));
    assert.equal((await h.store.getMessage(tenant.id, view.id))?.price, 0.0125);
    const [call] = h.sent.of('retrieveMessage');
    assert.equal(call?.profileId, tenant.profileId);
  });

  test('a failed price lookup does not fail the webhook', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const { view, sentId } = await sendOne(h, tenant);
    h.sent.failAlways('retrieveMessage');
    const res = await h.webhook(h.statusEvent(tenant.profileId, sentId, 'delivered'));
    assert.equal(res.status, 200);
    const row = await h.store.getMessage(tenant.id, view.id);
    assert.equal(row?.status, 'delivered');
    assert.equal(row?.price, null);
  });

  test('the price is not read for events that are not delivered', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const { sentId } = await sendOne(h, tenant);
    await h.webhook(h.statusEvent(tenant.profileId, sentId, 'sent'));
    assert.equal(h.sent.of('retrieveMessage').length, 0);
  });

  test('a sender failure code moves the tenant to needs_attention', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const { sentId } = await sendOne(h, tenant);
    await h.webhook(h.statusEvent(tenant.profileId, sentId, 'failed', { reason_code: 'DELIVERY_003', reason: 'No sender' }));
    assert.equal((await h.store.getTenant(tenant.id))?.status, 'needs_attention');
    const me = await tenant.call('GET', '/api/tenant/me');
    assert.equal(me.body.tenant.status, 'needs_attention');
  });
});

describe('attribution', () => {
  test('an event for an unknown profile is stored, not attributed and answered ignored', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const { view, sentId } = await sendOne(h, tenant);
    const res = await h.webhook(h.statusEvent('prof-unknown', sentId, 'delivered'), { id: 'evt-unknown' });
    assert.deepEqual(res.body, { received: true, ignored: true });
    assert.equal(await statusOf(h, tenant, view.id), 'queued');
    const rows = await rawRows<{ event_id: string; profile_id: string; event: string }>(h.store, 'SELECT event_id, profile_id, event FROM unattributed_events');
    assert.deepEqual(rows.map((r) => ({ ...r })), [{ event_id: 'evt-unknown', profile_id: 'prof-unknown', event: 'message.delivered' }]);
  });

  test('an event with no account id is stored with a null profile', async () => {
    const h = await createHarness();
    const res = await h.webhook(h.statusEvent(null, 'sm-1', 'delivered'));
    assert.deepEqual(res.body, { received: true, ignored: true });
    const rows = await rawRows<{ profile_id: string | null }>(h.store, 'SELECT profile_id FROM unattributed_events');
    assert.equal(rows[0]?.profile_id, null);
  });

  test('a stored unattributed body is capped at 20,000 characters', async () => {
    const h = await createHarness();
    const event = h.statusEvent('prof-unknown', 'sm-1', 'delivered', { text: 'x'.repeat(50_000) });
    const res = await h.webhook(event, { raw: JSON.stringify(event) });
    assert.equal(res.status, 200);
    const rows = await rawRows<{ body: string }>(h.store, 'SELECT body FROM unattributed_events');
    assert.equal(rows[0]?.body.length, 20_000);
  });

  test("an event for tenant A's profile with tenant B's message id changes nothing", async () => {
    const h = await createHarness();
    const a = await h.tenant();
    const b = await h.tenant();
    const sentB = await sendOne(h, b);
    const res = await h.webhook(h.statusEvent(a.profileId, sentB.sentId, 'delivered'));
    assert.equal(res.status, 200);
    assert.equal(await statusOf(h, b, sentB.view.id), 'queued');
    assert.equal((await h.store.getMessage(b.id, sentB.view.id))?.price, null);
    assert.equal((await b.call('GET', '/api/tenant/messages')).body.items[0].status, 'queued');
  });

  test("an event held for tenant A's profile is never applied to tenant B's message later", async () => {
    const h = await createHarness();
    const a = await h.tenant();
    const b = await h.tenant();
    await h.webhook(h.statusEvent(a.profileId, 'sm-1', 'delivered'));
    const sentB = await sendOne(h, b);
    assert.equal(sentB.sentId, 'sm-1');
    assert.equal(await statusOf(h, b, sentB.view.id), 'queued');
  });

  test('inbound messages and other fields are acknowledged and ignored', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const inbound = await h.webhook({ field: 'message', event: 'message.received', payload: { account_id: tenant.profileId, inbound_number: '+15550100999', text: 'hi' } });
    assert.deepEqual(inbound.body, { received: true });
    const other = await h.webhook({ field: 'template', event: 'template.approved', payload: {} });
    assert.deepEqual(other.body, { received: true });
    assert.equal((await rawRows(h.store, 'SELECT id FROM unattributed_events')).length, 0);
  });

  test('an unknown status word is acknowledged without changing anything', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const { view, sentId } = await sendOne(h, tenant);
    const res = await h.webhook(h.statusEvent(tenant.profileId, sentId, 'teleported'));
    assert.equal(res.status, 200);
    assert.equal(await statusOf(h, tenant, view.id), 'queued');
  });
});

describe('early events', () => {
  test('an event that arrives before the Sent id is saved is applied once the id is saved', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const gate = h.sent.gate('send');
    const sending = tenant.call('POST', '/api/tenant/messages', { phones: ['+15550100111'], text: 'Early event test' });
    await gate.entered;
    const early = await h.webhook(h.statusEvent(tenant.profileId, 'sm-1', 'delivered'));
    assert.equal(early.status, 200);
    assert.equal((await rawRows(h.store, 'SELECT sent_message_id FROM pending_status')).length, 1);
    gate.release();
    const res = await sending;
    assert.equal(res.status, 202);
    assert.equal(res.body.messages[0].status, 'delivered');
    assert.equal((await rawRows(h.store, 'SELECT sent_message_id FROM pending_status')).length, 0);
  });

  test('the early event is applied once, a repeat of it changes nothing', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const gate = h.sent.gate('send');
    const sending = tenant.call('POST', '/api/tenant/messages', { phones: ['+15550100111'], text: 'Early event test' });
    await gate.entered;
    await h.webhook(h.statusEvent(tenant.profileId, 'sm-1', 'delivered'), { id: 'evt-early' });
    gate.release();
    await sending;
    const repeat = await h.webhook(h.statusEvent(tenant.profileId, 'sm-1', 'failed'), { id: 'evt-early' });
    assert.equal(repeat.body.duplicate, true);
    const page = await tenant.call('GET', '/api/tenant/messages');
    assert.equal(page.body.items[0].status, 'delivered');
  });

  test('an early read event is not replaced by an early sent event that came after it', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const gate = h.sent.gate('send');
    const sending = tenant.call('POST', '/api/tenant/messages', { phones: ['+15550100111'], text: 'Early event test' });
    await gate.entered;
    await h.webhook(h.statusEvent(tenant.profileId, 'sm-1', 'read'));
    await h.webhook(h.statusEvent(tenant.profileId, 'sm-1', 'sent'));
    gate.release();
    assert.equal((await sending).body.messages[0].status, 'read');
  });
});

describe('failures while processing', () => {
  test('the claim is released and the answer is 500 so Sent retries, and the retry succeeds', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const { view, sentId } = await sendOne(h, tenant);
    const original = h.store.applyStatus.bind(h.store);
    let failures = 1;
    h.store.applyStatus = async (...args) => {
      if (failures-- > 0) throw new Error('database is locked');
      return original(...args);
    };
    const event = h.statusEvent(tenant.profileId, sentId, 'delivered');
    const first = await h.webhook(event, { id: 'evt-retry' });
    assert.equal(first.status, 500);
    assert.equal((await rawRows(h.store, 'SELECT event_id FROM seen_events')).length, 0);
    const second = await h.webhook(event, { id: 'evt-retry' });
    assert.deepEqual(second.body, { received: true });
    assert.equal(await statusOf(h, tenant, view.id), 'delivered');
  });

  test('the 500 body does not leak the internal error', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const { sentId } = await sendOne(h, tenant);
    h.store.applyStatus = async () => {
      throw new Error('secret internal detail');
    };
    const res = await h.webhook(h.statusEvent(tenant.profileId, sentId, 'delivered'));
    assert.equal(res.status, 500);
    assert.ok(!JSON.stringify(res.body).includes('secret internal detail'));
  });
});

describe('header sets', () => {
  test('the v1 x-webhook headers are verified and the event is applied', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const { view, sentId } = await sendOne(h, tenant);
    const res = await h.webhook(h.statusEvent(tenant.profileId, sentId, 'delivered'), { v1: true, id: 'event-1' });
    assert.deepEqual(res.body, { received: true });
    assert.equal(await statusOf(h, tenant, view.id), 'delivered');
  });

  test('v1 events share one signed id but distinct event ids, so both are processed', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const { view, sentId } = await sendOne(h, tenant);
    await h.webhook(h.statusEvent(tenant.profileId, sentId, 'sent'), { v1: true, id: 'event-1' });
    await h.webhook(h.statusEvent(tenant.profileId, sentId, 'delivered'), { v1: true, id: 'event-2' });
    assert.equal(await statusOf(h, tenant, view.id), 'delivered');
  });

  test('a replayed signed v1 request is a duplicate whatever its event id says', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const { view, sentId } = await sendOne(h, tenant);
    const raw = JSON.stringify(h.statusEvent(tenant.profileId, sentId, 'delivered'));
    const first = await h.webhook(null, { v1: true, id: 'event-1', raw });
    assert.deepEqual(first.body, { received: true });
    // Same signed content, fresh event id: must be seen as the same delivery.
    const replay = await h.webhook(null, { v1: true, id: 'event-2', raw });
    assert.deepEqual(replay.body, { received: true, duplicate: true });
    assert.equal(await statusOf(h, tenant, view.id), 'delivered');
  });

  test('a genuine second v1 event with another body is still processed', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const { view, sentId } = await sendOne(h, tenant);
    await h.webhook(h.statusEvent(tenant.profileId, sentId, 'sent'), { v1: true, id: 'event-1' });
    await h.webhook(h.statusEvent(tenant.profileId, sentId, 'delivered'), { v1: true, id: 'event-1' });
    assert.equal(await statusOf(h, tenant, view.id), 'delivered');
  });

  test('a v1 request with a bad signature answers 401', async () => {
    const h = await createHarness();
    const res = await h.webhook({ field: 'message' }, { v1: true, signature: 'v1,AAAA' });
    assert.equal(res.status, 401);
  });

  test('a v1 request without an event id is still processed', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const { sentId } = await sendOne(h, tenant);
    const res = await h.webhook(h.statusEvent(tenant.profileId, sentId, 'delivered'), { v1: true, omit: ['x-webhook-event-id'] });
    assert.equal(res.status, 200);
  });
});

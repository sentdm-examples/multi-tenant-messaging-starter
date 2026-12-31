import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, test, type TestContext } from 'node:test';
import SentDm from '@sentdm/sentdm';
import { buildDemoData, demoId, run as runSeed, SeedError, seedDemo } from '../scripts/seed-demo';
import { DEMO_PASSWORD, DEMO_PRICE, DEMO_TENANTS } from '../scripts/demo-data';
import { messageEvent, postEvent, signWebhook } from '../scripts/demo-sign';
import { createMockSent, type MockSent, type MockSentOptions, start, USAGE as MOCK_USAGE } from '../scripts/mock-sent';
import { parseArgs, planEvents, run as runSimulate, selectTenants, stepsFor, webhookEndpoint } from '../scripts/simulate';
import { loadConfig } from '../src/config';
import { verifyPassword } from '../src/passwords';
import { computeReadiness } from '../src/readiness';
import { createSent } from '../src/sent';
import { verifyWebhook } from '../src/signature';
import type { MessageRow, Store, TenantRow } from '../src/store';
import { fakeWhsec } from './fake-secret';
import { type Body, baseEnv, ORG_KEY, START, WEBHOOK_SECRET } from './helpers';
import { openTestStore } from './store-open';

const NOW = new Date('2026-03-10T23:00:00.000Z');
const fastHash = async (password: string) => `test-hash:${password}`;

interface Received {
  path: string;
  headers: IncomingHttpHeaders;
  raw: string;
  verified: boolean;
  json: Body;
}

// A local receiver that records and verifies every webhook it gets.
async function receiver(t: TestContext, options: { status?: number; secret?: string } = {}) {
  const received: Received[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const verified = verifyWebhook(
        Buffer.from(raw),
        { id: String(req.headers['webhook-id'] ?? ''), timestamp: String(req.headers['webhook-timestamp'] ?? ''), signature: String(req.headers['webhook-signature'] ?? '') },
        options.secret ?? WEBHOOK_SECRET,
      );
      received.push({ path: req.url ?? '', headers: req.headers, raw, verified, json: JSON.parse(raw) });
      res.writeHead(options.status ?? 200, { 'content-type': 'application/json' });
      res.end('{"received":true}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { received, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function startMock(t: TestContext, options: MockSentOptions = {}) {
  const logs: string[] = [];
  const mock = createMockSent({ delayMs: 0, log: (line) => logs.push(line), ...options });
  const { url } = await mock.listen(0);
  t.after(() => mock.close());
  const client = new SentDm({ apiKey: ORG_KEY, baseURL: url, maxRetries: 0 });
  return { mock, url, logs, client, sent: createSent({ sandbox: false }, client) };
}

const profileInput = (overrides: Partial<Parameters<ReturnType<typeof createSent>['organization']['createProfile']>[0]> = {}) => ({
  name: 'Maple Street Dental',
  shortName: 'MapleDental',
  inheritCompliance: true,
  usNumber: false,
  billing: 'organization' as const,
  idempotencyKey: 'tenant-t1-create-1',
  ...overrides,
});

const US_PHONE = '+15550100123';

async function addSender(url: string, profileId: string, body: Record<string, unknown> = { country: 'US', numberType: 'TEN_DLC', status: 'ACTIVE' }) {
  return fetch(`${url}/__mock/profiles/${profileId}/sender`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

// A contact that replied has an open conversation, which is what free text needs at Sent.
async function markReplied(url: string, profileId: string, phone: string) {
  return fetch(`${url}/__mock/profiles/${profileId}/replied`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone }) });
}

const REPLIED_PHONES = [US_PHONE, '+15550100124', '+447700900123'];

// The JSON body of an SDK error.
function envelope(err: unknown): Body {
  assert.ok(err instanceof SentDm.APIError);
  return err.error;
}

// Lets a test inspect a store that a script closes when it ends.
const keepOpen = (store: Store): Store => new Proxy(store, { get: (target, name) => (name === 'close' ? async () => undefined : Reflect.get(target, name, target)) });

describe('webhook signing', () => {
  const body = JSON.stringify({ field: 'message', event: 'message.sent' });

  test('a signed event passes the verification the app uses', () => {
    assert.equal(verifyWebhook(Buffer.from(body), signHeaders(WEBHOOK_SECRET, body), WEBHOOK_SECRET), true);
  });

  test('the secret works with and without the whsec_ prefix', () => {
    const bare = WEBHOOK_SECRET.replace(/^whsec_/, '');
    assert.equal(signWebhook(bare, body, { id: 'msg_1', timestamp: 1_700_000_000 })['webhook-signature'], signWebhook(WEBHOOK_SECRET, body, { id: 'msg_1', timestamp: 1_700_000_000 })['webhook-signature']);
  });

  test('the signature header has the v1 format and the id and timestamp are passed through', () => {
    const headers = signWebhook(WEBHOOK_SECRET, body, { id: 'msg_fixed', timestamp: 1_700_000_000 });
    assert.equal(headers['webhook-id'], 'msg_fixed');
    assert.equal(headers['webhook-timestamp'], '1700000000');
    assert.match(headers['webhook-signature'], /^v1,[A-Za-z0-9+/]+=*$/);
  });

  test('a changed body fails the verification', () => {
    assert.equal(verifyWebhook(Buffer.from(`${body} `), signHeaders(WEBHOOK_SECRET, body), WEBHOOK_SECRET), false);
  });

  test('another secret fails the verification', () => {
    assert.equal(verifyWebhook(Buffer.from(body), signHeaders(WEBHOOK_SECRET, body), fakeWhsec('other-secret')), false);
  });

  test('an old timestamp fails the verification', () => {
    const headers = signWebhook(WEBHOOK_SECRET, body, { timestamp: Math.floor(Date.now() / 1000) - 3600 });
    assert.equal(verifyWebhook(Buffer.from(body), { id: headers['webhook-id'], timestamp: headers['webhook-timestamp'], signature: headers['webhook-signature'] }, WEBHOOK_SECRET), false);
  });

  test('every call without an id gets a new one', () => {
    assert.notEqual(signWebhook(WEBHOOK_SECRET, body)['webhook-id'], signWebhook(WEBHOOK_SECRET, body)['webhook-id']);
  });

  test('messageEvent builds the Sent message event shape', () => {
    assert.deepEqual(messageEvent({ messageId: 'sm-1', status: 'delivered', profileId: 'prof-1' }), {
      field: 'message',
      event: 'message.delivered',
      payload: { message_id: 'sm-1', message_status: 'DELIVERED', channel: 'sms', account_id: 'prof-1' },
    });
  });

  test('messageEvent carries a reason code and reason only when given', () => {
    const failed = messageEvent({ messageId: 'sm-1', status: 'failed', profileId: 'prof-1', reasonCode: 'DELIVERY_003', reason: 'No sender.' });
    assert.equal(failed.payload.reason_code, 'DELIVERY_003');
    assert.equal(failed.payload.reason, 'No sender.');
    assert.equal('reason_code' in messageEvent({ messageId: 'sm-1', status: 'sent', profileId: 'p' }).payload, false);
  });

  test('postEvent posts a signed event and returns the HTTP status', async (t) => {
    const { received, url } = await receiver(t);
    const result = await postEvent(`${url}/webhooks/sent`, WEBHOOK_SECRET, messageEvent({ messageId: 'sm-1', status: 'sent', profileId: 'prof-1' }));
    assert.deepEqual(result, { status: 200 });
    assert.equal(received.length, 1);
    assert.equal(received[0]?.verified, true);
    assert.equal(received[0]?.path, '/webhooks/sent');
    assert.equal(received[0]?.headers['content-type'], 'application/json');
  });

  test('postEvent reports a refused connection instead of throwing', async () => {
    const result = await postEvent('http://127.0.0.1:1/webhooks/sent', WEBHOOK_SECRET, messageEvent({ messageId: 'sm-1', status: 'sent', profileId: 'prof-1' }));
    assert.equal(result.status, null);
    assert.ok(result.error);
  });
});

function signHeaders(secret: string, body: string) {
  const headers = signWebhook(secret, body);
  return { id: headers['webhook-id'], timestamp: headers['webhook-timestamp'], signature: headers['webhook-signature'] };
}

describe('mock Sent: profiles', () => {
  test('creates a profile with the Sent envelope and a fake api key', async (t) => {
    const { url } = await startMock(t);
    const response = await fetch(`${url}/v3/sender-profiles`, {
      method: 'POST',
      headers: { 'x-api-key': ORG_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Maple Street Dental', short_name: 'MapleDental' }),
    });
    const body: Body = await response.json();
    assert.equal(response.status, 201);
    assert.equal(body.success, true);
    assert.match(body.data.id, /^[0-9a-f-]{36}$/);
    assert.equal(body.data.name, 'Maple Street Dental');
    assert.equal(body.data.short_name, 'MapleDental');
    assert.match(body.data.api_key, /^mock_profile_key_/);
    assert.ok(body.meta.request_id);
  });

  test('the SDK client creates a profile through createSent', async (t) => {
    const { sent, mock } = await startMock(t);
    const created = await sent.organization.createProfile(profileInput());
    assert.equal(created.complete, true);
    assert.equal(mock.profiles.get(created.profileId)?.shortName, 'MapleDental');
  });

  test('an Idempotency-Key replays the stored answer without a second profile', async (t) => {
    const { sent, mock } = await startMock(t);
    const first = await sent.organization.createProfile(profileInput());
    const second = await sent.organization.createProfile(profileInput());
    assert.equal(second.profileId, first.profileId);
    assert.equal(mock.profiles.size, 1);
  });

  test('a new Idempotency-Key creates another profile', async (t) => {
    const { sent, mock } = await startMock(t);
    const first = await sent.organization.createProfile(profileInput());
    const second = await sent.organization.createProfile(profileInput({ name: 'Lakeside Fitness', shortName: 'Lakeside', idempotencyKey: 'tenant-t2-create-1' }));
    assert.notEqual(second.profileId, first.profileId);
    assert.equal(mock.profiles.size, 2);
  });

  for (const [shortName, why] of [
    ['ab', 'two characters'],
    ['TwelveLetter', 'twelve characters'],
    ['12345', 'no letter'],
    ['Maple-Dent', 'a symbol'],
    ['', 'empty'],
  ] as const) {
    test(`rejects a short name with ${why} as a 400 with the error envelope`, async (t) => {
      const { client, mock } = await startMock(t);
      await assert.rejects(client.senderProfiles.create({ name: 'Maple Street Dental', short_name: shortName }), (err: unknown) => {
        assert.ok(err instanceof SentDm.BadRequestError);
        assert.equal(envelope(err).error.code, 'VALIDATION_001');
        assert.match(envelope(err).error.details.short_name[0], /3 to 11/);
        return true;
      });
      assert.equal(mock.profiles.size, 0);
    });
  }

  test('accepts the shortest and the longest short name', async (t) => {
    const { client } = await startMock(t);
    assert.ok((await client.senderProfiles.create({ name: 'A', short_name: 'A1B' })).data?.id);
    assert.ok((await client.senderProfiles.create({ name: 'B', short_name: 'Maple Dent1' })).data?.id);
  });

  test('a missing name is a 400', async (t) => {
    const { client } = await startMock(t);
    await assert.rejects(client.senderProfiles.create({ short_name: 'Maple' }), SentDm.BadRequestError);
  });

  test('a request without x-api-key is a 401 with the error envelope', async (t) => {
    const { url } = await startMock(t);
    const response = await fetch(`${url}/v3/sender-profiles`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const body: Body = await response.json();
    assert.equal(response.status, 401);
    assert.equal(body.success, false);
    assert.equal(body.error.code, 'AUTH_001');
    assert.ok(body.meta.request_id);
  });

  test('an invalid JSON body is a 400', async (t) => {
    const { url } = await startMock(t);
    const response = await fetch(`${url}/v3/sender-profiles`, { method: 'POST', headers: { 'x-api-key': ORG_KEY, 'content-type': 'application/json' }, body: '{not json' });
    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as Body).success, false);
  });

  test('an unknown route is a 404 with the error envelope', async (t) => {
    const { url } = await startMock(t);
    const response = await fetch(`${url}/v3/unknown`, { headers: { 'x-api-key': ORG_KEY } });
    assert.equal(response.status, 404);
    assert.equal(((await response.json()) as Body).error.code, 'RESOURCE_001');
  });

  test('reads a profile and answers 404 for an unknown one', async (t) => {
    const { client, sent } = await startMock(t);
    const { profileId } = await sent.organization.createProfile(profileInput());
    assert.deepEqual(await sent.organization.getProfile(profileId), { id: profileId, name: 'Maple Street Dental' });
    assert.equal(await sent.organization.getProfile('00000000-0000-4000-8000-000000000000'), null);
    await assert.rejects(client.senderProfiles.retrieve('missing'), SentDm.NotFoundError);
  });

  test('deletes a profile with 204 and a second delete is a 404', async (t) => {
    const { client, sent, mock, url } = await startMock(t);
    const { profileId } = await sent.organization.createProfile(profileInput());
    const response = await fetch(`${url}/v3/sender-profiles/${profileId}`, { method: 'DELETE', headers: { 'x-api-key': ORG_KEY } });
    assert.equal(response.status, 204);
    assert.equal(await response.text(), '');
    assert.equal(mock.profiles.size, 0);
    await assert.rejects(client.senderProfiles.delete(profileId), SentDm.NotFoundError);
    await sent.organization.deleteProfile(profileId);
  });

  test('a deleted profile can no longer be used', async (t) => {
    const { sent } = await startMock(t);
    const { profileId } = await sent.organization.createProfile(profileInput());
    await sent.organization.deleteProfile(profileId);
    await assert.rejects(sent.forProfile(profileId).channels(), SentDm.NotFoundError);
  });
});

describe('mock Sent: channels and the sender control route', () => {
  test('a new profile has no SMS market, so the checklist shows the sender as blocked', async (t) => {
    const { sent } = await startMock(t);
    const { profileId } = await sent.organization.createProfile(profileInput());
    const state = await sent.forProfile(profileId).channels();
    assert.deepEqual(state.sms, []);
    const readiness = computeReadiness(state, { homeCountry: 'US', inheritCompliance: true, now: new Date(START), templates: [] });
    assert.equal(readiness.canSendHome, false);
    assert.equal(readiness.items.find((i) => i.id === 'sender')?.state, 'blocked');
  });

  test('channels reports the profile it resolved', async (t) => {
    const { sent } = await startMock(t);
    const { profileId } = await sent.organization.createProfile(profileInput());
    assert.equal((await sent.forProfile(profileId).channels()).customer_id, profileId);
  });

  test('channels for an unknown profile is a 404', async (t) => {
    const { sent } = await startMock(t);
    await assert.rejects(sent.forProfile('00000000-0000-4000-8000-000000000000').channels(), SentDm.NotFoundError);
  });

  test('the control route adds an active US sender, so the tenant becomes ready', async (t) => {
    const { sent, url } = await startMock(t);
    const { profileId } = await sent.organization.createProfile(profileInput());
    const response = await addSender(url, profileId);
    assert.equal(response.status, 200);
    const state = await sent.forProfile(profileId).channels();
    assert.equal(state.sms?.length, 1);
    assert.equal(state.sms?.[0]?.country, 'US');
    assert.equal(state.sms?.[0]?.number_type, 'TEN_DLC');
    assert.equal(state.sms?.[0]?.status, 'ACTIVE');
    assert.match(state.sms?.[0]?.numbers?.[0]?.sender_value ?? '', /^\+1555010\d{4}$/);
    assert.equal(computeReadiness(state, { homeCountry: 'US', inheritCompliance: true, now: new Date(START), templates: [] }).canSendHome, true);
  });

  test('a provisioning sender shows the sender as pending', async (t) => {
    const { sent, url } = await startMock(t);
    const { profileId } = await sent.organization.createProfile(profileInput());
    await addSender(url, profileId, { country: 'us', numberType: 'ten_dlc', status: 'provisioning' });
    const readiness = computeReadiness(await sent.forProfile(profileId).channels(), { homeCountry: 'US', inheritCompliance: true, now: new Date(START), templates: [] });
    assert.equal(readiness.canSendHome, false);
    assert.equal(readiness.items.find((i) => i.id === 'sender')?.state, 'pending');
  });

  test('the control route needs no api key and rejects bad input with details', async (t) => {
    const { sent, url } = await startMock(t);
    const { profileId } = await sent.organization.createProfile(profileInput());
    const response = await addSender(url, profileId, { country: 'United States', numberType: '', status: 'DONE' });
    const body: Body = await response.json();
    assert.equal(response.status, 400);
    assert.deepEqual(Object.keys(body.error.details).sort(), ['country', 'numberType', 'status']);
  });

  test('the control route answers 404 for an unknown profile', async (t) => {
    const { url } = await startMock(t);
    assert.equal((await addSender(url, '00000000-0000-4000-8000-000000000000')).status, 404);
  });

  test('a second sender for the same country replaces the first', async (t) => {
    const { sent, url } = await startMock(t);
    const { profileId } = await sent.organization.createProfile(profileInput());
    await addSender(url, profileId, { country: 'US', numberType: 'TEN_DLC', status: 'PROVISIONING' });
    await addSender(url, profileId, { country: 'US', numberType: 'TEN_DLC', status: 'ACTIVE' });
    const state = await sent.forProfile(profileId).channels();
    assert.equal(state.sms?.length, 1);
    assert.equal(state.sms?.[0]?.status, 'ACTIVE');
  });

  test('GET /__mock/profiles lists the profiles', async (t) => {
    const { sent, url } = await startMock(t);
    const { profileId } = await sent.organization.createProfile(profileInput());
    const body = (await (await fetch(`${url}/__mock/profiles`)).json()) as Body;
    assert.deepEqual(body.profiles, [{ id: profileId, name: 'Maple Street Dental', short_name: 'MapleDental', sms_markets: 0 }]);
  });

  test('--demo preloads the seeded profiles, two with a sender and Harbor Realty without', async (t) => {
    const { sent, mock } = await startMock(t, { demoProfiles: true });
    assert.equal(mock.profiles.size, 3);
    const ready = (profileId: string) => sent.forProfile(profileId).channels().then((state) => computeReadiness(state, { homeCountry: 'US', inheritCompliance: true, now: new Date(START), templates: [] }).canSendHome);
    assert.deepEqual(await Promise.all(DEMO_TENANTS.map((tenant) => ready(tenant.profileId))), [true, true, false]);
  });
});

describe('mock Sent: messages and webhooks', () => {
  async function tenantProfile(t: TestContext, options: MockSentOptions = {}, withSender = true) {
    const env = await startMock(t, options);
    const { profileId } = await env.sent.organization.createProfile(profileInput());
    if (withSender) await addSender(env.url, profileId);
    for (const phone of REPLIED_PHONES) await markReplied(env.url, profileId, phone);
    return { ...env, profileId };
  }

  test('a send is accepted with 202, a message id and the QUEUED status', async (t) => {
    const { client, profileId } = await tenantProfile(t);
    const { data } = await client.messages.send({ to: [US_PHONE], text: 'See you at 3pm.', 'Idempotency-Key': 'k1', 'x-profile-id': profileId });
    assert.equal(data?.status, 'QUEUED');
    assert.equal(data?.recipients?.length, 1);
    assert.equal(data?.recipients?.[0]?.to, US_PHONE);
    assert.equal(data?.recipients?.[0]?.channel, 'sms');
    assert.match(data?.recipients?.[0]?.message_id ?? '', /^[0-9a-f-]{36}$/);
  });

  test('a send with an active sender posts signed message.sent and message.delivered events', async (t) => {
    const { received, url: hook } = await receiver(t);
    const { sent, mock, profileId } = await tenantProfile(t, { webhookUrl: `${hook}/webhooks/sent`, webhookSecret: WEBHOOK_SECRET });
    const { messageId } = await sent.forProfile(profileId).send({ to: US_PHONE, text: 'See you at 3pm.', idempotencyKey: 'k1' });
    await mock.idle();
    assert.deepEqual(received.map((r) => r.json.event), ['message.sent', 'message.delivered']);
    assert.ok(received.every((r) => r.verified));
    assert.deepEqual(received[0]?.json, {
      field: 'message',
      event: 'message.sent',
      payload: { message_id: messageId, message_status: 'SENT', channel: 'sms', account_id: profileId },
    });
    assert.equal(received[1]?.json.payload.message_status, 'DELIVERED');
    assert.equal(new Set(received.map((r) => r.headers['webhook-id'])).size, 2);
  });

  test('a send without a US sender posts message.failed with DELIVERY_003 and a plain reason', async (t) => {
    const { received, url: hook } = await receiver(t);
    const { sent, mock, profileId } = await tenantProfile(t, { webhookUrl: hook, webhookSecret: WEBHOOK_SECRET }, false);
    const { messageId } = await sent.forProfile(profileId).send({ to: US_PHONE, text: 'See you at 3pm.', idempotencyKey: 'k1' });
    await mock.idle();
    assert.equal(received.length, 1);
    assert.equal(received[0]?.verified, true);
    assert.equal(received[0]?.json.event, 'message.failed');
    assert.equal(received[0]?.json.payload.message_id, messageId);
    assert.equal(received[0]?.json.payload.message_status, 'FAILED');
    assert.equal(received[0]?.json.payload.reason_code, 'DELIVERY_003');
    assert.match(received[0]?.json.payload.reason, /No sender/);
    assert.equal(received[0]?.json.payload.account_id, profileId);
  });

  test('a provisioning sender does not reach US numbers yet', async (t) => {
    const { received, url: hook } = await receiver(t);
    const { sent, mock, profileId, url } = await tenantProfile(t, { webhookUrl: hook, webhookSecret: WEBHOOK_SECRET }, false);
    await addSender(url, profileId, { country: 'US', numberType: 'TEN_DLC', status: 'PROVISIONING' });
    await sent.forProfile(profileId).send({ to: US_PHONE, text: 'Hello', idempotencyKey: 'k1' });
    await mock.idle();
    assert.deepEqual(received.map((r) => r.json.event), ['message.failed']);
  });

  test('a US sender added after the profile was created makes the next send deliver', async (t) => {
    const { received, url: hook } = await receiver(t);
    const { sent, mock, profileId, url } = await tenantProfile(t, { webhookUrl: hook, webhookSecret: WEBHOOK_SECRET }, false);
    await sent.forProfile(profileId).send({ to: US_PHONE, text: 'First', idempotencyKey: 'k1' });
    await mock.idle();
    await addSender(url, profileId);
    await sent.forProfile(profileId).send({ to: US_PHONE, text: 'Second', idempotencyKey: 'k2' });
    await mock.idle();
    assert.deepEqual(received.map((r) => r.json.event), ['message.failed', 'message.sent', 'message.delivered']);
  });

  test('a destination outside +1 is delivered without a US sender', async (t) => {
    const { received, url: hook } = await receiver(t);
    const { sent, mock, profileId } = await tenantProfile(t, { webhookUrl: hook, webhookSecret: WEBHOOK_SECRET }, false);
    await sent.forProfile(profileId).send({ to: '+447700900123', text: 'Hello', idempotencyKey: 'k1' });
    await mock.idle();
    assert.deepEqual(received.map((r) => r.json.event), ['message.sent', 'message.delivered']);
  });

  test('a local number in the US does not reach US phones', async (t) => {
    const { received, url: hook } = await receiver(t);
    const { sent, mock, profileId, url } = await tenantProfile(t, { webhookUrl: hook, webhookSecret: WEBHOOK_SECRET }, false);
    await addSender(url, profileId, { country: 'US', numberType: 'LOCAL', status: 'ACTIVE' });
    await sent.forProfile(profileId).send({ to: US_PHONE, text: 'Hello', idempotencyKey: 'k1' });
    await mock.idle();
    assert.equal(received[0]?.json.event, 'message.failed');
  });

  test('one request with several recipients accepts one message each', async (t) => {
    const { received, url: hook } = await receiver(t);
    const { client, mock, profileId } = await tenantProfile(t, { webhookUrl: hook, webhookSecret: WEBHOOK_SECRET });
    const { data } = await client.messages.send({ to: [US_PHONE, '+15550100124'], text: 'Hello', 'Idempotency-Key': 'k1', 'x-profile-id': profileId });
    await mock.idle();
    assert.equal(data?.recipients?.length, 2);
    assert.equal(received.length, 4);
    assert.equal(mock.messages.size, 2);
  });

  test('replaying a send key returns the same message and posts the webhooks once', async (t) => {
    const { received, url: hook } = await receiver(t);
    const { sent, mock, profileId } = await tenantProfile(t, { webhookUrl: hook, webhookSecret: WEBHOOK_SECRET });
    const first = await sent.forProfile(profileId).send({ to: US_PHONE, text: 'Hello', idempotencyKey: 'tenant-t1-msg-m1' });
    const second = await sent.forProfile(profileId).send({ to: US_PHONE, text: 'Hello', idempotencyKey: 'tenant-t1-msg-m1' });
    await mock.idle();
    assert.equal(second.messageId, first.messageId);
    assert.equal(mock.messages.size, 1);
    assert.equal(received.length, 2);
  });

  test('a send key is scoped to its profile', async (t) => {
    const { sent, mock, profileId } = await tenantProfile(t);
    const other = (await sent.organization.createProfile(profileInput({ name: 'Lakeside Fitness', shortName: 'Lakeside', idempotencyKey: 'other' }))).profileId;
    const first = await sent.forProfile(profileId).send({ to: US_PHONE, text: 'Hello', idempotencyKey: 'same-key' });
    const second = await sent.forProfile(other).send({ to: US_PHONE, text: 'Hello', idempotencyKey: 'same-key' });
    assert.notEqual(first.messageId, second.messageId);
    assert.equal(mock.messages.size, 2);
  });

  test('a send for an unknown or missing profile is a 404', async (t) => {
    const { client, sent } = await startMock(t);
    await assert.rejects(sent.forProfile('00000000-0000-4000-8000-000000000000').send({ to: US_PHONE, text: 'Hello', idempotencyKey: 'k1' }), SentDm.NotFoundError);
    await assert.rejects(client.messages.send({ to: [US_PHONE], text: 'Hello' }), SentDm.NotFoundError);
  });

  test('a send with a bad phone number or without text is a 400', async (t) => {
    const { client, profileId } = await tenantProfile(t);
    await assert.rejects(client.messages.send({ to: ['5550100123'], text: 'Hello', 'x-profile-id': profileId }), (err: unknown) => err instanceof SentDm.BadRequestError && Boolean(envelope(err).error.details.to));
    await assert.rejects(client.messages.send({ to: [US_PHONE], 'x-profile-id': profileId }), (err: unknown) => err instanceof SentDm.BadRequestError && Boolean(envelope(err).error.details.text));
    await assert.rejects(client.messages.send({ to: [], text: 'Hello', 'x-profile-id': profileId }), SentDm.BadRequestError);
  });

  test('the price is reported after delivery', async (t) => {
    const { sent, mock, profileId } = await tenantProfile(t);
    const api = sent.forProfile(profileId);
    const { messageId } = await api.send({ to: US_PHONE, text: 'Hello', idempotencyKey: 'k1' });
    await mock.idle();
    assert.deepEqual(await api.retrieveMessage(messageId), { price: DEMO_PRICE });
    assert.equal(DEMO_PRICE, 0.0079);
  });

  test('a failed message has no price', async (t) => {
    const { client, sent, mock, profileId } = await tenantProfile(t, {}, false);
    const { messageId } = await sent.forProfile(profileId).send({ to: US_PHONE, text: 'Hello', idempotencyKey: 'k1' });
    await mock.idle();
    const { data } = await client.messages.retrieveStatus(messageId, { 'x-profile-id': profileId });
    assert.equal(data?.status, 'FAILED');
    assert.equal(data?.price, null);
    assert.equal(data?.channel, 'sms');
  });

  test('a message is queued until its webhook steps run', async (t) => {
    const { client, sent, mock, profileId } = await tenantProfile(t, { delayMs: 60_000 });
    const { messageId } = await sent.forProfile(profileId).send({ to: US_PHONE, text: 'Hello', idempotencyKey: 'k1' });
    const { data } = await client.messages.retrieveStatus(messageId, { 'x-profile-id': profileId });
    assert.equal(data?.status, 'QUEUED');
    assert.equal(data?.price, null);
    await mock.close();
  });

  test("another profile cannot read a message, and an unknown id is a 404", async (t) => {
    const { client, sent, profileId } = await tenantProfile(t);
    const other = (await sent.organization.createProfile(profileInput({ name: 'Lakeside Fitness', shortName: 'Lakeside', idempotencyKey: 'other' }))).profileId;
    const { messageId } = await sent.forProfile(profileId).send({ to: US_PHONE, text: 'Hello', idempotencyKey: 'k1' });
    await assert.rejects(client.messages.retrieveStatus(messageId, { 'x-profile-id': other }), SentDm.NotFoundError);
    await assert.rejects(client.messages.retrieveStatus('00000000-0000-4000-8000-000000000000', { 'x-profile-id': profileId }), SentDm.NotFoundError);
  });

  test('a sandbox send is accepted and nothing is delivered', async (t) => {
    const { received, url: hook } = await receiver(t);
    const { client, mock, profileId } = await tenantProfile(t, { webhookUrl: hook, webhookSecret: WEBHOOK_SECRET });
    const { data } = await client.messages.send({ to: [US_PHONE], text: 'Hello', sandbox: true, 'x-profile-id': profileId });
    await mock.idle();
    assert.equal(data?.status, 'QUEUED');
    assert.equal(received.length, 0);
  });

  test('without a webhook secret no webhook is posted', async (t) => {
    const { received, url: hook } = await receiver(t);
    const { sent, mock, profileId } = await tenantProfile(t, { webhookUrl: hook });
    await sent.forProfile(profileId).send({ to: US_PHONE, text: 'Hello', idempotencyKey: 'k1' });
    await mock.idle();
    assert.equal(received.length, 0);
  });

  test('a receiver that answers 500 is logged and does not stop the next step', async (t) => {
    const { received, url: hook } = await receiver(t, { status: 500 });
    const { sent, mock, logs, profileId } = await tenantProfile(t, { webhookUrl: hook, webhookSecret: WEBHOOK_SECRET });
    await sent.forProfile(profileId).send({ to: US_PHONE, text: 'Hello', idempotencyKey: 'k1' });
    await mock.idle();
    assert.equal(received.length, 2);
    assert.deepEqual(logs.filter((line) => line.startsWith('webhook')), ['webhook message.sent answered 500', 'webhook message.delivered answered 500']);
  });

  test('an unreachable receiver is logged on one line per event and the mock keeps working', async (t) => {
    const { sent, mock, logs, profileId } = await tenantProfile(t, { webhookUrl: 'http://127.0.0.1:1/webhooks/sent', webhookSecret: WEBHOOK_SECRET });
    await sent.forProfile(profileId).send({ to: US_PHONE, text: 'Hello', idempotencyKey: 'k1' });
    await mock.idle();
    const lines = logs.filter((line) => line.startsWith('webhook'));
    assert.equal(lines.length, 2);
    assert.ok(lines.every((line) => line.includes('not delivered')));
    assert.equal((await sent.forProfile(profileId).channels()).sms?.length, 1);
  });

  test('closing the mock stops webhook steps that are still waiting', async (t) => {
    const { received, url: hook } = await receiver(t);
    const { sent, mock, profileId } = await tenantProfile(t, { webhookUrl: hook, webhookSecret: WEBHOOK_SECRET, delayMs: 60_000 });
    await sent.forProfile(profileId).send({ to: US_PHONE, text: 'Hello', idempotencyKey: 'k1' });
    await mock.close();
    assert.equal(received.length, 0);
  });

  test('a profile deleted before the first step gets no webhook', async (t) => {
    const { received, url: hook } = await receiver(t);
    const { sent, mock, profileId } = await tenantProfile(t, { webhookUrl: hook, webhookSecret: WEBHOOK_SECRET, delayMs: 20 });
    await sent.forProfile(profileId).send({ to: US_PHONE, text: 'Hello', idempotencyKey: 'k1' });
    await sent.organization.deleteProfile(profileId);
    await mock.idle();
    assert.equal(received.length, 0);
  });

  test('the request log has one line per request and no bodies, keys or message text', async (t) => {
    const { sent, mock, logs, profileId, client } = await tenantProfile(t);
    const created = await client.senderProfiles.create({ name: 'Harbor Realty', short_name: 'Harbor' });
    await sent.forProfile(profileId).send({ to: US_PHONE, text: 'Private message text', idempotencyKey: 'secret-looking-key' });
    await mock.idle();
    const text = logs.join('\n');
    assert.match(text, /^POST \/v3\/sender-profiles 201$/m);
    assert.match(text, /^POST \/v3\/messages 202$/m);
    assert.ok(!text.includes(ORG_KEY));
    assert.ok(!text.includes('Private message text'));
    assert.ok(!text.includes('secret-looking-key'));
    assert.ok(!text.includes(created.data?.api_key ?? 'missing'));
    assert.ok(logs.every((line) => !line.includes('\n')));
  });

  test('a replay is marked in the log', async (t) => {
    const { sent, logs } = await startMock(t);
    await sent.organization.createProfile(profileInput());
    await sent.organization.createProfile(profileInput());
    assert.deepEqual(logs.filter((line) => line.startsWith('POST')), ['POST /v3/sender-profiles 201', 'POST /v3/sender-profiles 201 (replay)']);
  });
});

describe('mock Sent: command line', () => {
  test('the header and --help say that it is a development stand in and not Sent', () => {
    const header = readFileSync(new URL('../scripts/mock-sent.ts', import.meta.url), 'utf8').split('\n').slice(0, 60).join('\n');
    assert.match(header, /stand in/);
    assert.match(header, /not Sent/);
    assert.match(header, /\/__mock\/profiles\/:id\/sender/);
    assert.match(MOCK_USAGE, /not Sent/);
    assert.match(MOCK_USAGE, /POST \/__mock\/profiles\/:id\/sender/);
    assert.match(MOCK_USAGE, /MOCK_SENT_PORT/);
    assert.match(MOCK_USAGE, /MOCK_DELAY_MS/);
  });

  test('--help prints the usage and exits cleanly', async () => {
    const lines: string[] = [];
    assert.deepEqual(await start(['--help'], {}, (line) => lines.push(line)), { code: 0 });
    assert.equal(lines.join('\n'), MOCK_USAGE);
  });

  test('an unknown option and a bad port or delay are refused', async () => {
    assert.equal((await start(['--nope'], {}, () => undefined)).code, 1);
    assert.equal((await start([], { MOCK_SENT_PORT: 'abc' }, () => undefined)).code, 1);
    assert.equal((await start([], { MOCK_SENT_PORT: '70000' }, () => undefined)).code, 1);
    assert.equal((await start([], { MOCK_SENT_PORT: '0', MOCK_DELAY_MS: '-5' }, () => undefined)).code, 1);
  });

  test('starts on the given port and prints how to point the app at it', async (t) => {
    const lines: string[] = [];
    const { code, mock } = await start(['--demo'], { MOCK_SENT_PORT: '0', SENT_DM_WEBHOOK_SECRET: WEBHOOK_SECRET, MOCK_DELAY_MS: '5' }, (line) => lines.push(line));
    assert.equal(code, 0);
    assert.ok(mock);
    t.after(() => mock.close());
    const text = lines.join('\n');
    assert.match(text, /development stand in, not Sent/);
    assert.match(text, /SENT_BASE_URL=http:\/\/127\.0\.0\.1:\d+ and SENT_SANDBOX=false/);
    assert.match(text, /Webhooks go to http:\/\/localhost:3000\/webhooks\/sent, 5 ms per step/);
    assert.match(text, /Preloaded 3 demo profiles/);
    assert.equal(mock.profiles.size, 3);
  });

  test('without a webhook secret the start message says that no webhooks are sent', async (t) => {
    const lines: string[] = [];
    const { mock } = await start([], { MOCK_SENT_PORT: '0' }, (line) => lines.push(line));
    assert.ok(mock);
    t.after(() => mock.close());
    assert.match(lines.join('\n'), /SENT_DM_WEBHOOK_SECRET is not set, so no webhooks are sent/);
  });

  test('a port that is already in use is reported', async (t) => {
    const first = await startMock(t);
    const lines: string[] = [];
    const port = new URL(first.url).port;
    const result = await start([], { MOCK_SENT_PORT: port }, (line) => lines.push(line));
    assert.equal(result.code, 1);
    assert.match(lines.join('\n'), /Could not listen on port/);
  });

  test('the mock listens on the loopback address only', async (t) => {
    const { mock } = await startMock(t);
    assert.equal((mock.server.address() as AddressInfo).address, '127.0.0.1');
  });
});

describe('demo data plan', () => {
  const plan = buildDemoData(NOW);
  const ready = plan.filter((tenant) => tenant.status === 'ready');
  const harbor = plan.find((tenant) => tenant.key === 'harbor');
  const inFlight = (status: string) => status === 'queued' || status === 'sent';
  const history = (tenant: (typeof plan)[number]) => tenant.messages.filter((m) => !inFlight(m.status));

  test('plans the three fictional businesses with their owners and short names', () => {
    assert.deepEqual(plan.map((t) => [t.name, t.shortName, t.ownerEmail]), [
      ['Maple Street Dental', 'MapleDental', 'desk@maplestreetdental.example'],
      ['Lakeside Fitness', 'Lakeside', 'team@lakesidefitness.example'],
      ['Harbor Realty', 'Harbor', 'office@harborrealty.example'],
    ]);
  });

  test('the same clock gives identical rows', () => {
    assert.deepEqual(buildDemoData(NOW), buildDemoData(new Date(NOW)));
    assert.equal(JSON.stringify(buildDemoData(NOW)), JSON.stringify(plan));
  });

  test('a clock within the same minute gives identical rows', () => {
    assert.deepEqual(buildDemoData(new Date(NOW.getTime() + 30_000)), plan);
  });

  test('an earlier clock on the same day gives the same past messages, including the blocked one', () => {
    const earlier = buildDemoData(new Date(NOW.getTime() - 5 * 60 * 60_000));
    const cutoff = NOW.getTime() - 6 * 60 * 60_000;
    const stable = (messages: (typeof plan)[number]['messages']) => messages.filter((m) => !inFlight(m.status) && Date.parse(m.createdAt) <= cutoff);
    for (const [index, tenant] of plan.entries()) assert.deepEqual(stable(earlier[index]?.messages ?? []), stable(tenant.messages));
  });

  test('another day gives different rows', () => {
    const next = buildDemoData(new Date(NOW.getTime() + 24 * 60 * 60_000));
    assert.notDeepEqual(next[0]?.messages, plan[0]?.messages);
  });

  test('profile ids are fixed constants that do not depend on the clock', () => {
    assert.deepEqual(plan.map((t) => t.profileId), DEMO_TENANTS.map((t) => t.profileId));
    assert.deepEqual(buildDemoData(new Date('2027-01-01T00:00:00Z')).map((t) => t.profileId), plan.map((t) => t.profileId));
    assert.ok(plan.every((t) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(t.profileId)));
  });

  test('every id is unique and shaped like a UUID', () => {
    const ids = plan.flatMap((t) => [t.id, t.ownerId, ...t.contacts.map((c) => c.id), ...t.messages.flatMap((m) => [m.id, m.sentMessageId])]);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids.every((id) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)));
    assert.equal(demoId('a'), demoId('a'));
    assert.notEqual(demoId('a'), demoId('b'));
  });

  test('each tenant has 6 contacts with +1555010xxxx numbers and distinct names', () => {
    for (const tenant of plan) {
      assert.equal(tenant.contacts.length, 6);
      assert.ok(tenant.contacts.every((c) => /^\+1555010\d{4}$/.test(c.phone)));
      assert.equal(new Set(tenant.contacts.map((c) => c.phone)).size, 6);
      assert.equal(new Set(tenant.contacts.map((c) => c.name)).size, 6);
    }
  });

  test('every message goes to one of the tenant contacts', () => {
    for (const tenant of plan) {
      const byId = new Map(tenant.contacts.map((c) => [c.id, c.phone]));
      assert.ok(tenant.messages.every((m) => byId.get(m.contactId) === m.phone));
    }
  });

  test('messages cover the last 30 days, oldest first', () => {
    for (const tenant of plan) {
      const days = new Set(tenant.messages.map((m) => m.createdAt.slice(0, 10)));
      assert.ok(days.size >= 15, `${tenant.name} has ${days.size} days`);
      assert.ok(tenant.messages.every((m) => m.createdAt.slice(0, 10) >= '2026-02-09' && m.createdAt <= NOW.toISOString()));
      assert.deepEqual(tenant.messages.map((m) => m.createdAt), [...tenant.messages.map((m) => m.createdAt)].sort());
    }
    assert.ok(ready.every((t) => t.messages.length >= 60));
  });

  test('history is sent during business hours', () => {
    for (const tenant of plan) {
      for (const message of history(tenant)) {
        const hour = new Date(message.createdAt).getUTCHours();
        assert.ok(hour >= 14 && hour < 22, `${message.createdAt}`);
      }
    }
  });

  test('timestamps are ordered and never in the future', () => {
    for (const tenant of plan) {
      assert.ok(tenant.messages.every((m) => m.updatedAt > m.createdAt && m.updatedAt <= NOW.toISOString()));
      assert.ok(tenant.messages.every((m) => m.createdAt > tenant.createdAt));
      assert.ok(tenant.contacts.every((c) => c.createdAt > tenant.createdAt));
    }
  });

  test('statuses are valid and only delivered and read messages carry the price 0.0079', () => {
    for (const message of plan.flatMap((t) => t.messages)) {
      assert.ok(['queued', 'sent', 'delivered', 'read', 'failed', 'blocked'].includes(message.status), message.status);
      assert.equal(message.price, message.status === 'delivered' || message.status === 'read' ? 0.0079 : null);
      assert.equal(message.channel, 'sms');
    }
  });

  test('about 85 percent or more of the Maple Street Dental and Lakeside Fitness messages are delivered or read', () => {
    const messages = ready.flatMap((t) => t.messages);
    const share = messages.filter((m) => m.status === 'delivered' || m.status === 'read').length / messages.length;
    assert.ok(share >= 0.8 && share <= 0.95, `share ${share}`);
  });

  test('some delivered messages are read', () => {
    for (const tenant of ready) {
      const reached = tenant.messages.filter((m) => m.status === 'delivered' || m.status === 'read');
      const read = reached.filter((m) => m.status === 'read').length / reached.length;
      assert.ok(read >= 0.1 && read <= 0.4, `${tenant.name} read share ${read}`);
    }
  });

  test('a few messages failed with DELIVERY_007 and exactly one is blocked with BUSINESS_004', () => {
    for (const tenant of ready) {
      const failed = tenant.messages.filter((m) => m.status === 'failed');
      assert.ok(failed.length >= 1 && failed.length <= 15, `${tenant.name} has ${failed.length} failed`);
      assert.ok(failed.every((m) => m.reasonCode === 'DELIVERY_007' && m.reason));
      const blocked = tenant.messages.filter((m) => m.status === 'blocked');
      assert.equal(blocked.length, 1);
      assert.equal(blocked[0]?.reasonCode, 'BUSINESS_004');
      assert.match(blocked[0]?.reason ?? '', /opted out/);
    }
  });

  test('each ready tenant has two messages still on their way, one queued and one sent', () => {
    for (const tenant of ready) {
      assert.deepEqual(tenant.messages.filter((m) => inFlight(m.status)).map((m) => m.status).sort(), ['queued', 'sent']);
    }
    assert.equal(harbor?.messages.filter((m) => inFlight(m.status)).length, 0);
  });

  test('Harbor Realty has no sender: it needs attention and every message failed with DELIVERY_003', () => {
    assert.ok(harbor);
    assert.equal(harbor.status, 'needs_attention');
    assert.match(harbor.failureReason ?? '', /Add a sender to this profile/);
    assert.match(harbor.failureReason ?? '', /DELIVERY_003/);
    assert.ok(harbor.messages.length >= 10);
    assert.ok(harbor.messages.every((m) => m.status === 'failed' && m.reasonCode === 'DELIVERY_003' && m.price === null));
  });

  test('Maple Street Dental and Lakeside Fitness are ready without a failure reason', () => {
    assert.deepEqual(ready.map((t) => t.name), ['Maple Street Dental', 'Lakeside Fitness']);
    assert.ok(ready.every((t) => t.failureReason === null));
  });

  test('contains no real looking data: .example emails, 555 numbers, no personal mail domains and no digit strings in texts', () => {
    const json = JSON.stringify(plan);
    assert.ok(plan.every((t) => t.ownerEmail.endsWith('.example')));
    assert.deepEqual([...json.matchAll(/\+\d+/g)].map((m) => m[0]).filter((phone) => !/^\+1555010\d{4}$/.test(phone)), []);
    assert.ok(!/@gmail|@yahoo|@outlook|https?:\/\//i.test(json));
    assert.ok(plan.flatMap((t) => t.messages).every((m) => !/\d{3}[-. ]\d{4}/.test(m.body)));
  });

  test('message texts are filled in and short', () => {
    for (const message of plan.flatMap((t) => t.messages)) {
      assert.ok(!/[{}]/.test(message.body), message.body);
      assert.ok(message.body.length > 20 && message.body.length <= 160, message.body);
    }
  });
});

describe('demo seed', () => {
  test('creates the three tenants with profile ids, statuses, owners and contacts', async () => {
    const { store, close } = await openTestStore();
    try {
      const summary = await seedDemo(store, { now: NOW, hash: fastHash });
      assert.deepEqual(summary.removed, []);
      assert.deepEqual(summary.created.map((c) => [c.name, c.status, c.contacts]), [
        ['Maple Street Dental', 'ready', 6],
        ['Lakeside Fitness', 'ready', 6],
        ['Harbor Realty', 'needs_attention', 6],
      ]);
      const tenants = await store.listTenants();
      assert.deepEqual(tenants.map((t) => [t.name, t.shortName, t.profileId, t.status]), DEMO_TENANTS.map((d, i) => [d.name, d.shortName, d.profileId, i < 2 ? 'ready' : 'needs_attention']));
      assert.ok(tenants.every((t) => t.createAttempts === 1 && t.createdAt < NOW.toISOString()));
      const owners = await store.listOwners();
      for (const tenant of tenants) assert.equal(owners.get(tenant.id), DEMO_TENANTS.find((d) => d.name === tenant.name)?.ownerEmail);
      for (const tenant of tenants) assert.equal((await store.listContacts(tenant.id)).length, 6);
      const harbor = tenants.find((t) => t.shortName === 'Harbor');
      assert.match(harbor?.failureReason ?? '', /DELIVERY_003/);
    } finally {
      await close();
    }
  });

  test('the owners sign in with the demo password', async () => {
    const { store, close } = await openTestStore();
    try {
      await seedDemo(store, { now: NOW });
      for (const def of DEMO_TENANTS) {
        const user = await store.getUserByEmail(def.ownerEmail);
        assert.ok(user);
        assert.equal(await verifyPassword(DEMO_PASSWORD, user.passwordHash), true);
        assert.equal(await verifyPassword('not-the-password', user.passwordHash), false);
      }
    } finally {
      await close();
    }
  });

  test('stored messages match the plan: statuses, reasons, prices and times', async () => {
    const { store, close } = await openTestStore();
    try {
      await seedDemo(store, { now: NOW, hash: fastHash });
      for (const planned of buildDemoData(NOW)) {
        const stored = await store.listMessages(planned.id, { limit: 1000 });
        assert.equal(stored.length, planned.messages.length);
        const byId = new Map(stored.map((m) => [m.id, m]));
        for (const message of planned.messages) {
          const row = byId.get(message.id);
          assert.equal(row?.status, message.status);
          assert.equal(row?.sentMessageId, message.sentMessageId);
          assert.equal(row?.reasonCode, message.reasonCode);
          assert.equal(row?.reason, message.reason);
          assert.equal(row?.price, message.price);
          assert.equal(row?.createdAt, message.createdAt);
          assert.equal(row?.updatedAt, message.updatedAt);
          assert.equal(row?.contactId, message.contactId);
          assert.equal(row?.channel, message.status === 'queued' ? null : 'sms');
        }
      }
    } finally {
      await close();
    }
  });

  test('usage totals follow the plan', async () => {
    const { store, close } = await openTestStore();
    try {
      await seedDemo(store, { now: NOW, hash: fastHash });
      const totals = await store.usageTotals('2026-02-09');
      for (const planned of buildDemoData(NOW)) {
        const usage = totals.get(planned.id);
        const delivered = planned.messages.filter((m) => m.status === 'delivered' || m.status === 'read').length;
        assert.equal(usage?.sent, planned.messages.length);
        assert.equal(usage?.delivered, delivered);
        assert.equal(usage?.failed, planned.messages.filter((m) => m.status === 'failed' || m.status === 'blocked').length);
        assert.ok(Math.abs((usage?.price ?? 0) - delivered * 0.0079) < 1e-6);
      }
    } finally {
      await close();
    }
  });

  test('Harbor Realty has failures only and no delivered message', async () => {
    const { store, close } = await openTestStore();
    try {
      await seedDemo(store, { now: NOW, hash: fastHash });
      const harbor = (await store.listTenants()).find((t) => t.shortName === 'Harbor');
      const usage = (await store.usageTotals('2026-02-09')).get(harbor?.id ?? '');
      assert.equal(usage?.delivered, 0);
      assert.equal(usage?.failed, usage?.sent);
      assert.ok((usage?.sent ?? 0) > 0);
    } finally {
      await close();
    }
  });

  test('a second run without --reset stops and names the existing tenants', async () => {
    const { store, close } = await openTestStore();
    try {
      await seedDemo(store, { now: NOW, hash: fastHash });
      await assert.rejects(seedDemo(store, { now: NOW, hash: fastHash }), (err: Error) => {
        assert.ok(err instanceof SeedError);
        assert.match(err.message, /already exist/);
        assert.match(err.message, /Maple Street Dental, Lakeside Fitness, Harbor Realty/);
        assert.match(err.message, /--reset/);
        return true;
      });
      assert.equal((await store.listTenants()).length, 3);
    } finally {
      await close();
    }
  });

  test('--reset deletes the demo tenants and creates identical ones', async () => {
    const { store, close } = await openTestStore();
    try {
      await seedDemo(store, { now: NOW, hash: fastHash });
      const before = await store.listMessages(demoId('maple:tenant'), { limit: 1000 });
      const summary = await seedDemo(store, { now: NOW, hash: fastHash, reset: true });
      assert.deepEqual(summary.removed, ['Maple Street Dental', 'Lakeside Fitness', 'Harbor Realty']);
      assert.equal((await store.listTenants()).length, 3);
      assert.deepEqual(await store.listMessages(demoId('maple:tenant'), { limit: 1000 }), before);
    } finally {
      await close();
    }
  });

  test('--reset leaves other tenants alone', async () => {
    const { store, close } = await openTestStore();
    try {
      await store.createTenant({ id: 'other-1', name: 'Corner Bakery', shortName: 'Bakery', inheritCompliance: true, usNumber: false, billing: 'organization', owner: { id: 'u-1', email: 'owner@cornerbakery.example', passwordHash: 'x' } }, NOW);
      await seedDemo(store, { now: NOW, hash: fastHash });
      await seedDemo(store, { now: NOW, hash: fastHash, reset: true });
      const names = (await store.listTenants()).map((t) => t.name).sort();
      assert.deepEqual(names, ['Corner Bakery', 'Harbor Realty', 'Lakeside Fitness', 'Maple Street Dental']);
    } finally {
      await close();
    }
  });

  test('a different tenant with a demo name is never replaced, even with --reset', async () => {
    const { store, close } = await openTestStore();
    try {
      await store.createTenant({ id: 'real-1', name: 'Harbor  Realty', shortName: 'HarborR', inheritCompliance: true, usNumber: false, billing: 'organization', owner: { id: 'u-1', email: 'owner@example.com.example', passwordHash: 'x' } }, NOW);
      await assert.rejects(seedDemo(store, { now: NOW, hash: fastHash, reset: true }), /not a demo tenant/);
      assert.deepEqual((await store.listTenants()).map((t) => t.id), ['real-1']);
    } finally {
      await close();
    }
  });

  test('a demo owner email used by another tenant stops the seed before anything is written', async () => {
    const { store, close } = await openTestStore();
    try {
      await store.createTenant({ id: 'real-1', name: 'Corner Bakery', shortName: 'Bakery', inheritCompliance: true, usNumber: false, billing: 'organization', owner: { id: 'u-1', email: 'desk@maplestreetdental.example', passwordHash: 'x' } }, NOW);
      await assert.rejects(seedDemo(store, { now: NOW, hash: fastHash }), /desk@maplestreetdental\.example/);
      assert.equal((await store.listTenants()).length, 1);
    } finally {
      await close();
    }
  });

  test('run prints what was created and how to sign in', async () => {
    const { store, close } = await openTestStore();
    try {
      const out: string[] = [];
      const code = await runSeed([], baseEnv(), { log: (line) => out.push(line), error: (line) => out.push(line), openStore: async () => keepOpen(store), now: NOW });
      assert.equal(code, 0);
      const text = out.join('\n');
      assert.match(text, /Created 3 demo tenants in :memory:/);
      assert.match(text, /Maple Street Dental\s+ready\s+6 contacts, \d+ messages, owner desk@maplestreetdental\.example/);
      assert.match(text, /Harbor Realty\s+needs_attention/);
      assert.ok(text.includes(DEMO_PASSWORD));
      assert.match(text, /\/tenant\/login/);
      assert.match(text, /No call was made to Sent/);
      assert.equal((await store.listTenants()).length, 3);
    } finally {
      await close();
    }
  });

  test('run without --reset on a seeded database exits 1 with the clear message', async () => {
    const { store, close } = await openTestStore();
    try {
      const options = { log: () => undefined, openStore: async () => keepOpen(store), now: NOW };
      await runSeed([], baseEnv(), { ...options, error: () => undefined });
      const errors: string[] = [];
      assert.equal(await runSeed([], baseEnv(), { ...options, error: (line) => errors.push(line) }), 1);
      assert.match(errors.join('\n'), /Run again with --reset/);
      assert.equal(await runSeed(['--reset'], baseEnv(), { ...options, error: (line) => errors.push(line) }), 0);
    } finally {
      await close();
    }
  });

  test('run refuses a Postgres DATABASE_URL unless --force is given', async () => {
    const env = baseEnv({ DATABASE_URL: 'postgres://demo:demo@db.example.com:5432/app' });
    const out: string[] = [];
    const refused = await runSeed([], env, { log: (line) => out.push(line), error: (line) => out.push(line), openStore: async () => assert.fail('the database must not be opened') });
    assert.equal(refused, 1);
    assert.match(out.join('\n'), /Refusing to seed the Postgres database/);
    assert.match(out.join('\n'), /--force/);
    assert.ok(!out.join('\n').includes('demo:demo'));

    const { store, close } = await openTestStore();
    try {
      const code = await runSeed(['--force'], env, { log: () => undefined, error: (line) => out.push(line), openStore: async () => keepOpen(store), now: NOW });
      assert.equal(code, 0);
      assert.equal((await store.listTenants()).length, 3);
    } finally {
      await close();
    }
  });

  test('run reports a missing setting, an unknown option and --help', async () => {
    const out: string[] = [];
    const deps = { log: (line: string) => out.push(line), error: (line: string) => out.push(line), openStore: async () => assert.fail('the database must not be opened') };
    assert.equal(await runSeed([], { DATABASE_PATH: ':memory:' }, deps), 1);
    assert.match(out.join('\n'), /SESSION_SECRET is not set/);
    assert.equal(await runSeed(['--nope'], baseEnv(), deps), 1);
    assert.equal(await runSeed(['--help'], baseEnv(), deps), 0);
    assert.match(out.join('\n'), /npm run seed:demo/);
  });
});

describe('simulate: planning', () => {
  const row = (overrides: Partial<MessageRow> = {}): MessageRow => ({
    id: 'm1',
    tenantId: 't1',
    contactId: null,
    phone: '+15550100101',
    body: 'Hello',
    channel: null,
    status: 'queued',
    sentMessageId: 'sm-1',
    reasonCode: null,
    reason: null,
    price: null,
    createdAt: '2026-03-10T12:00:00.000Z',
    updatedAt: '2026-03-10T12:00:00.000Z',
    ...overrides,
  });
  const tenant = (overrides: Partial<TenantRow> = {}): TenantRow => ({
    id: 't1',
    name: 'Maple Street Dental',
    shortName: 'MapleDental',
    profileId: 'prof-1',
    status: 'ready',
    failureReason: null,
    readySince: null,
    inheritCompliance: true,
    usNumber: false,
    profileOrigin: 'created',
    billing: 'organization',
    createAttempts: 1,
    createdAt: '2026-03-01T12:00:00.000Z',
    updatedAt: '2026-03-01T12:00:00.000Z',
    ...overrides,
  });

  test('the steps for each current status and target', () => {
    const cases: [Parameters<typeof stepsFor>[0], Parameters<typeof stepsFor>[1], string[]][] = [
      ['queued', 'delivered', ['sent', 'delivered']],
      ['scheduled', 'delivered', ['sent', 'delivered']],
      ['sent', 'delivered', ['delivered']],
      ['delivered', 'delivered', []],
      ['read', 'delivered', []],
      ['queued', 'read', ['sent', 'delivered', 'read']],
      ['delivered', 'read', ['read']],
      ['read', 'read', []],
      ['queued', 'failed', ['failed']],
      ['sent', 'failed', ['failed']],
      ['delivered', 'failed', []],
      ['failed', 'failed', []],
      ['failed', 'delivered', []],
      ['blocked', 'delivered', []],
      ['filtered', 'read', []],
      ['cancelled', 'delivered', []],
    ];
    for (const [current, target, expected] of cases) assert.deepEqual(stepsFor(current, target), expected, `${current} to ${target}`);
  });

  test('a queued message gets sent then delivered with the profile id as account_id', () => {
    const events = planEvents(tenant(), [row()], { status: 'delivered' });
    assert.deepEqual(events.map((e) => e.event.event), ['message.sent', 'message.delivered']);
    assert.ok(events.every((e) => e.messageId === 'sm-1' && e.event.payload.account_id === 'prof-1' && e.event.payload.message_id === 'sm-1'));
  });

  test('messages that are final or have no Sent message id are skipped', () => {
    const events = planEvents(tenant(), [row({ id: 'a', status: 'delivered' }), row({ id: 'b', status: 'failed' }), row({ id: 'c', sentMessageId: null }), row({ id: 'd', status: 'sent', sentMessageId: 'sm-4' })], { status: 'delivered' });
    assert.deepEqual(events.map((e) => [e.messageId, e.event.event]), [['sm-4', 'message.delivered']]);
  });

  test('a delivered message moves on to read only for the read target', () => {
    const delivered = row({ status: 'delivered' });
    assert.deepEqual(planEvents(tenant(), [delivered], { status: 'delivered' }), []);
    assert.deepEqual(planEvents(tenant(), [delivered], { status: 'read' }).map((e) => e.event.event), ['message.read']);
  });

  test('the failed target sends a failure with the default or the given code and its reason', () => {
    const [byDefault] = planEvents(tenant(), [row()], { status: 'failed' });
    assert.equal(byDefault?.event.event, 'message.failed');
    assert.equal(byDefault?.event.payload.reason_code, 'DELIVERY_003');
    assert.match(byDefault?.event.payload.reason ?? '', /No sender/);
    const [given] = planEvents(tenant(), [row()], { status: 'failed', code: 'DELIVERY_007' });
    assert.equal(given?.event.payload.reason_code, 'DELIVERY_007');
    assert.match(given?.event.payload.reason ?? '', /not registered/);
    const [unknown] = planEvents(tenant(), [row()], { status: 'failed', code: 'BUSINESS_099' });
    assert.equal(unknown?.event.payload.reason, 'The message could not be delivered.');
  });

  test('the plan is oldest first and keeps the steps of one message together', () => {
    const events = planEvents(
      tenant(),
      [row({ id: 'new', sentMessageId: 'sm-new', createdAt: '2026-03-10T13:00:00.000Z' }), row({ id: 'old', sentMessageId: 'sm-old', createdAt: '2026-03-10T11:00:00.000Z' })],
      { status: 'delivered' },
    );
    assert.deepEqual(events.map((e) => `${e.messageId}:${e.event.event}`), ['sm-old:message.sent', 'sm-old:message.delivered', 'sm-new:message.sent', 'sm-new:message.delivered']);
  });

  test('the input list is not changed and a tenant without a profile gets no events', () => {
    const messages = [row({ id: 'b', createdAt: '2026-03-10T13:00:00.000Z' }), row({ id: 'a' })];
    planEvents(tenant(), messages, { status: 'delivered' });
    assert.deepEqual(messages.map((m) => m.id), ['b', 'a']);
    assert.deepEqual(planEvents(tenant({ profileId: null }), messages, { status: 'delivered' }), []);
  });

  test('planned events are signable and verify', () => {
    const [first] = planEvents(tenant(), [row()], { status: 'delivered' });
    const body = JSON.stringify(first?.event);
    assert.equal(verifyWebhook(Buffer.from(body), signHeaders(WEBHOOK_SECRET, body), WEBHOOK_SECRET), true);
  });
});

describe('simulate: arguments and targets', () => {
  const tenants = (): TenantRow[] =>
    DEMO_TENANTS.map((d, i) => ({
      id: `id-${d.key}`,
      name: d.name,
      shortName: d.shortName,
      profileId: i === 2 ? null : d.profileId,
      status: 'ready',
      failureReason: null,
      readySince: null,
      inheritCompliance: true,
      usNumber: false,
      profileOrigin: 'created',
      billing: 'organization',
      createAttempts: 1,
      createdAt: '2026-03-01T12:00:00.000Z',
      updatedAt: '2026-03-01T12:00:00.000Z',
    }));

  test('defaults to the delivered status, no tenant and a local address', () => {
    assert.deepEqual(parseArgs([]), { help: false, status: 'delivered', allowRemote: false, problems: [] });
  });

  test('parses every flag, with a space or an equals sign', () => {
    const args = parseArgs(['--url', 'http://localhost:3000', '--tenant=Lakeside', '--status', 'failed', '--code', 'DELIVERY_007', '--allow-remote']);
    assert.deepEqual(args, { help: false, url: 'http://localhost:3000', tenant: 'Lakeside', status: 'failed', code: 'DELIVERY_007', allowRemote: true, problems: [] });
  });

  test('reports a bad status, a missing value, an unknown option and a misplaced code', () => {
    assert.match(parseArgs(['--status', 'queued']).problems.join(), /--status must be one of delivered, failed, read/);
    assert.match(parseArgs(['--url']).problems.join(), /--url needs a value/);
    assert.match(parseArgs(['--url', '--tenant']).problems.join(), /--url needs a value/);
    assert.match(parseArgs(['--bogus']).problems.join(), /Unknown option: --bogus/);
    assert.match(parseArgs(['--code', 'DELIVERY_003']).problems.join(), /only with --status failed/);
    assert.match(parseArgs(['--status', 'failed', '--code', 'oops']).problems.join(), /must look like DELIVERY_003/);
  });

  test('--help is recognized', () => {
    assert.equal(parseArgs(['--help']).help, true);
    assert.equal(parseArgs(['-h']).help, true);
  });

  test('webhookEndpoint turns the app address into the webhook address', () => {
    assert.equal(webhookEndpoint('http://localhost:3000', false), 'http://localhost:3000/webhooks/sent');
    assert.equal(webhookEndpoint('http://localhost:3000/', false), 'http://localhost:3000/webhooks/sent');
    assert.equal(webhookEndpoint('http://127.0.0.1:3000/webhooks/sent', false), 'http://127.0.0.1:3000/webhooks/sent');
    assert.equal(webhookEndpoint('http://[::1]:3000', false), 'http://[::1]:3000/webhooks/sent');
    assert.equal(webhookEndpoint('http://localhost:3000/app/', false), 'http://localhost:3000/app/webhooks/sent');
  });

  test('webhookEndpoint refuses a remote address unless it is allowed', () => {
    assert.throws(() => webhookEndpoint('https://platform.example.com', false), /not a local address.*--allow-remote/);
    assert.equal(webhookEndpoint('https://platform.example.com', true), 'https://platform.example.com/webhooks/sent');
    assert.throws(() => webhookEndpoint('http://localhost.evil.example', false), /not a local address/);
  });

  test('webhookEndpoint refuses invalid addresses and credentials', () => {
    assert.throws(() => webhookEndpoint('not a url', true), /not a valid URL/);
    assert.throws(() => webhookEndpoint('ftp://localhost', true), /http:\/\/ or https:\/\//);
    assert.throws(() => webhookEndpoint('http://user:pass@localhost:3000', true), /credentials/);
  });

  test('selectTenants matches an id, a name or a short name without regard to case', () => {
    assert.equal(selectTenants(tenants(), 'id-lakeside')[0]?.shortName, 'Lakeside');
    assert.equal(selectTenants(tenants(), 'maple street dental')[0]?.id, 'id-maple');
    assert.equal(selectTenants(tenants(), 'LAKESIDE')[0]?.id, 'id-lakeside');
  });

  test('selectTenants without a query returns only tenants that have a profile', () => {
    assert.deepEqual(selectTenants(tenants()).map((t) => t.id), ['id-maple', 'id-lakeside']);
  });

  test('selectTenants names the choices for an unknown tenant and refuses one without a profile', () => {
    assert.throws(() => selectTenants(tenants(), 'Nobody'), /No tenant matches "Nobody".*Maple Street Dental, Lakeside Fitness, Harbor Realty/);
    assert.throws(() => selectTenants(tenants(), 'Harbor'), /no Sent profile yet/);
  });
});

describe('simulate: against a running app', () => {
  async function seeded() {
    const { store, close } = await openTestStore();
    await seedDemo(store, { now: NOW, hash: fastHash });
    return { store, close };
  }

  const capture = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, deps: { log: (line: string) => out.push(line), error: (line: string) => err.push(line) } };
  };

  test('posts the next steps of the in flight messages of one tenant, signed and attributed', async (t) => {
    const { store, close } = await seeded();
    t.after(close);
    const { received, url } = await receiver(t);
    const { out, deps } = capture();
    const code = await runSimulate(['--url', url, '--tenant', 'Maple Street Dental'], baseEnv(), { ...deps, openStore: async () => keepOpen(store) });
    assert.equal(code, 0);
    assert.equal(received.length, 3);
    assert.ok(received.every((r) => r.verified && r.path === '/webhooks/sent'));
    assert.ok(received.every((r) => r.json.payload.account_id === DEMO_TENANTS[0]?.profileId));
    assert.deepEqual(received.map((r) => r.json.event).sort(), ['message.delivered', 'message.delivered', 'message.sent']);
    assert.equal(out.filter((line) => line.includes('HTTP 200')).length, 3);
    assert.ok(out.every((line) => !line.includes(WEBHOOK_SECRET)));
    assert.match(out.at(-1) ?? '', /^3 events accepted\.$/);
  });

  test('without --tenant every tenant with a profile is simulated and Harbor Realty has nothing to move', async (t) => {
    const { store, close } = await seeded();
    t.after(close);
    const { received, url } = await receiver(t);
    const { out, deps } = capture();
    assert.equal(await runSimulate(['--url', url], baseEnv(), { ...deps, openStore: async () => keepOpen(store) }), 0);
    assert.equal(received.length, 6);
    assert.deepEqual(new Set(received.map((r) => r.json.payload.account_id)), new Set([DEMO_TENANTS[0]?.profileId, DEMO_TENANTS[1]?.profileId]));
    assert.ok(out.includes('Harbor Realty: no message to move.'));
  });

  test('--status failed with a code posts one failure per open message', async (t) => {
    const { store, close } = await seeded();
    t.after(close);
    const { received, url } = await receiver(t);
    const { deps } = capture();
    assert.equal(await runSimulate(['--url', url, '--tenant', 'Lakeside', '--status', 'failed', '--code', 'DELIVERY_007'], baseEnv(), { ...deps, openStore: async () => keepOpen(store) }), 0);
    assert.equal(received.length, 2);
    assert.ok(received.every((r) => r.json.event === 'message.failed' && r.json.payload.reason_code === 'DELIVERY_007' && r.verified));
  });

  test('--status read also moves delivered messages on', async (t) => {
    const { store, close } = await seeded();
    t.after(close);
    const maple = (await store.listTenants()).find((x) => x.shortName === 'MapleDental');
    const delivered = (await store.listMessages(maple?.id ?? '', { limit: 1000 })).find((m) => m.status === 'delivered');
    assert.ok(delivered?.sentMessageId);
    const { received, url } = await receiver(t);
    const { deps } = capture();
    assert.equal(await runSimulate(['--url', url, '--tenant', 'MapleDental', '--status', 'read'], baseEnv(), { ...deps, openStore: async () => keepOpen(store) }), 0);
    const reads = received.filter((r) => r.json.event === 'message.read');
    assert.ok(reads.some((r) => r.json.payload.message_id === delivered.sentMessageId));
    assert.ok(received.length > 3);
  });

  test('a receiver that rejects the events makes the run exit 1 and shows the status', async (t) => {
    const { store, close } = await seeded();
    t.after(close);
    const { url } = await receiver(t, { status: 401 });
    const { out, deps } = capture();
    assert.equal(await runSimulate(['--url', url, '--tenant', 'Maple Street Dental'], baseEnv(), { ...deps, openStore: async () => keepOpen(store) }), 1);
    assert.equal(out.filter((line) => line.includes('HTTP 401')).length, 3);
    assert.match(out.at(-1) ?? '', /0 events accepted, 3 not accepted/);
  });

  test('an app that is not running is reported per event', async (t) => {
    const { store, close } = await seeded();
    t.after(close);
    const { out, deps } = capture();
    assert.equal(await runSimulate(['--url', 'http://127.0.0.1:1', '--tenant', 'Maple Street Dental'], baseEnv(), { ...deps, openStore: async () => keepOpen(store) }), 1);
    assert.equal(out.filter((line) => line.includes('no answer')).length, 3);
  });

  test('refuses to run without a webhook secret and opens no database', async () => {
    const { err, deps } = capture();
    const code = await runSimulate(['--url', 'http://localhost:3000'], baseEnv({ SENT_DM_WEBHOOK_SECRET: '' }), { ...deps, openStore: async () => assert.fail('the database must not be opened') });
    assert.equal(code, 1);
    assert.match(err.join('\n'), /SENT_DM_WEBHOOK_SECRET is not set/);
  });

  test('refuses a remote address without --allow-remote and posts nothing', async (t) => {
    const { store, close } = await seeded();
    t.after(close);
    const { err, deps } = capture();
    let posted = 0;
    const code = await runSimulate(['--url', 'https://platform.example.com'], baseEnv(), {
      ...deps,
      openStore: async () => keepOpen(store),
      fetch: async () => {
        posted++;
        return new Response('{}');
      },
    });
    assert.equal(code, 1);
    assert.equal(posted, 0);
    assert.match(err.join('\n'), /not a local address/);
  });

  test('a remote address is allowed with --allow-remote', async (t) => {
    const { store, close } = await seeded();
    t.after(close);
    const { deps } = capture();
    const urls: string[] = [];
    const code = await runSimulate(['--url', 'https://platform.example.com', '--allow-remote', '--tenant', 'Lakeside'], baseEnv(), {
      ...deps,
      openStore: async () => keepOpen(store),
      fetch: async (input) => {
        urls.push(String(input));
        return new Response('{}', { status: 200 });
      },
    });
    assert.equal(code, 0);
    assert.deepEqual(new Set(urls), new Set(['https://platform.example.com/webhooks/sent']));
    assert.equal(urls.length, 3);
  });

  test('an unknown tenant, a bad option and --help are handled', async (t) => {
    const { store, close } = await seeded();
    t.after(close);
    const { out, err, deps } = capture();
    const withStore = { ...deps, openStore: async () => keepOpen(store) };
    assert.equal(await runSimulate(['--url', 'http://localhost:3000', '--tenant', 'Nobody'], baseEnv(), withStore), 1);
    assert.match(err.join('\n'), /No tenant matches "Nobody"/);
    assert.equal(await runSimulate(['--status', 'nope'], baseEnv(), withStore), 1);
    assert.equal(await runSimulate(['--help'], {}, withStore), 0);
    assert.match(out.join('\n'), /npm run simulate/);
  });

  test('an empty database says what to do next', async (t) => {
    const { store, close } = await openTestStore();
    t.after(close);
    const { out, deps } = capture();
    assert.equal(await runSimulate(['--url', 'http://localhost:3000'], baseEnv(), { ...deps, openStore: async () => keepOpen(store) }), 0);
    assert.match(out.join('\n'), /npm run seed:demo/);
  });

  test('the configuration is read with loadConfig, so a missing setting is listed', async () => {
    const { err, deps } = capture();
    assert.equal(await runSimulate([], { DATABASE_PATH: ':memory:' }, { ...deps, openStore: async () => assert.fail('the database must not be opened') }), 1);
    assert.match(err.join('\n'), /SENT_DM_API_KEY is not set/);
    assert.equal(loadConfig(baseEnv()).webhookSecret, WEBHOOK_SECRET);
  });
});

describe('end to end: mock Sent, simulate and the signature', () => {
  test('a mock webhook and a simulated event use the same signing scheme', async (t) => {
    const { received, url: hook } = await receiver(t);
    const { sent, mock, url } = await startMock(t, { webhookUrl: hook, webhookSecret: WEBHOOK_SECRET });
    const { profileId } = await sent.organization.createProfile(profileInput());
    await addSender(url, profileId);
    await markReplied(url, profileId, US_PHONE);
    await sent.forProfile(profileId).send({ to: US_PHONE, text: 'Hello', idempotencyKey: 'k1' });
    await mock.idle();
    const simulated = await postEvent(`${hook}/webhooks/sent`, WEBHOOK_SECRET, messageEvent({ messageId: 'sm-x', status: 'delivered', profileId }));
    assert.equal(simulated.status, 200);
    assert.equal(received.length, 3);
    assert.ok(received.every((r) => r.verified));
    const shape = (r: Received) => Object.keys(r.headers).filter((name) => name.startsWith('webhook-')).sort();
    assert.deepEqual(shape(received[0] as Received), shape(received[2] as Received));
  });

  test('a mock instance exposes the type used by the tests', async (t) => {
    const { mock } = await startMock(t);
    const typed: MockSent = mock;
    assert.equal(typed.profiles.size, 0);
  });
});

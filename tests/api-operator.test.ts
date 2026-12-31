import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { TenantDetail, TenantList } from '../lib/client/types';
import { createHarness, noSenderChannels, OPERATOR_PASSWORD } from './helpers';

describe('public routes', () => {
  test('GET /api/config returns the public settings', async () => {
    const h = await createHarness({ env: { PLATFORM_NAME: 'Harbor Platform', PRIVACY_URL: 'https://example.com/privacy', MAX_RECIPIENTS_PER_SEND: '12' } });
    const res = await h.call('GET', '/api/config');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      platformName: 'Harbor Platform',
      sandbox: false,
      defaultCountryCode: '+1',
      homeCountry: 'US',
      privacyUrl: 'https://example.com/privacy',
      termsUrl: '',
      maxRecipients: 12,
      maxTextLength: 1000,
    });
  });

  test('the default platform name is Northwind Messaging', async () => {
    const h = await createHarness();
    assert.equal((await h.call('GET', '/api/config')).body.platformName, 'Northwind Messaging');
  });

  test('GET /healthz answers ok without a session', async () => {
    const h = await createHarness();
    const res = await h.call('GET', '/healthz');
    assert.deepEqual([res.status, res.body], [200, { ok: true }]);
  });

  test('a trailing slash is ignored', async () => {
    const h = await createHarness();
    assert.equal((await h.call('GET', '/api/config/')).status, 200);
  });
});

describe('operator authentication', () => {
  const routes: [string, string, unknown?][] = [
    ['GET', '/api/operator/tenants'],
    ['POST', '/api/operator/tenants', {}],
    ['GET', '/api/operator/tenants/t1'],
    ['POST', '/api/operator/tenants/t1/refresh', {}],
    ['POST', '/api/operator/tenants/t1/retry', {}],
    ['POST', '/api/operator/tenants/t1/reset-password', {}],
    ['DELETE', '/api/operator/tenants/t1'],
  ];

  test('every operator route answers 401 without a session', async () => {
    const h = await createHarness();
    for (const [method, path, body] of routes) {
      const res = await h.call(method, path, body ?? undefined);
      assert.equal(res.status, 401, `${method} ${path}`);
      assert.deepEqual(res.body, { error: 'Sign in required.' });
    }
    assert.equal(h.sent.calls.length, 0);
  });

  test('the right password answers 200 and sets the cookie', async () => {
    const h = await createHarness();
    const res = await h.call('POST', '/api/operator/login', { password: OPERATOR_PASSWORD });
    assert.deepEqual([res.status, res.body], [200, { ok: true }]);
    assert.match(res.headers.getSetCookie()[0] ?? '', /^operator_session=\d+\./);
  });

  test('a wrong password answers 401 and sets no cookie', async () => {
    const h = await createHarness();
    const res = await h.call('POST', '/api/operator/login', { password: 'nope-nope-nope' });
    assert.equal(res.status, 401);
    assert.deepEqual(res.headers.getSetCookie(), []);
  });
});

describe('tenant list', () => {
  test('is empty at first', async () => {
    const h = await createHarness();
    const operator = await h.signInOperator();
    const res = await operator.call('GET', '/api/operator/tenants');
    const body: TenantList = res.body;
    assert.deepEqual(body.tenants, []);
    assert.deepEqual(body.totals, { tenants: 0, ready: 0, needsAttention: 0, provisioning: 0, failed: 0, usage30d: { sent: 0, delivered: 0, failed: 0, price: 0 } });
  });

  test('lists every tenant as a summary and counts the statuses', async () => {
    const h = await createHarness();
    await h.tenant({ name: 'Maple Street Dental', shortName: 'Maple' });
    h.sent.defaultChannels = noSenderChannels();
    await h.createTenant({ name: 'Lakeside Fitness', shortName: 'Lakeside', email: 'lake@example.com' });
    h.sent.failNext('createProfile');
    await h.createTenant({ name: 'Harbor Realty', shortName: 'Harbor', email: 'harbor@example.com' });
    const operator = await h.signInOperator();
    const body: TenantList = (await operator.call('GET', '/api/operator/tenants')).body;
    assert.equal(body.tenants.length, 3);
    assert.deepEqual(
      { ...body.totals, usage30d: undefined },
      { tenants: 3, ready: 1, needsAttention: 1, provisioning: 0, failed: 1, usage30d: undefined },
    );
    const maple = body.tenants.find((t) => t.name === 'Maple Street Dental');
    assert.deepEqual(Object.keys(maple ?? {}).sort(), ['billing', 'createdAt', 'id', 'inheritCompliance', 'name', 'ownerEmail', 'profileId', 'profileOrigin', 'shortName', 'status', 'statusDetail', 'usNumber', 'usage30d']);
  });

  test('a tenant summary never carries a password or hash', async () => {
    const h = await createHarness();
    await h.tenant();
    const operator = await h.signInOperator();
    const res = await operator.call('GET', '/api/operator/tenants');
    assert.ok(!/password|scrypt/i.test(res.text));
  });
});

describe('tenant detail', () => {
  test('returns the profile, readiness, usage, messages and users', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    await h.sendText(tenant);
    const operator = await h.signInOperator();
    const res = await operator.call('GET', `/api/operator/tenants/${tenant.id}`);
    const detail: TenantDetail = res.body;
    assert.equal(res.status, 200);
    assert.equal(detail.profileId, tenant.profileId);
    assert.equal(detail.status, 'ready');
    assert.equal(detail.failureReason, null);
    assert.equal(detail.readiness?.canSendHome, true);
    assert.equal(detail.usageByDay.length, 30);
    assert.equal(detail.recentMessages.length, 1);
    assert.deepEqual(detail.users.map((u) => u.email), [tenant.email]);
  });

  test('readiness is the cached value and null once it has expired', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const operator = await h.signInOperator();
    assert.ok((await operator.call('GET', `/api/operator/tenants/${tenant.id}`)).body.readiness);
    h.clock.advance(61_000);
    const operatorAgain = await h.signInOperator();
    assert.equal((await operatorAgain.call('GET', `/api/operator/tenants/${tenant.id}`)).body.readiness, null);
    assert.equal(h.sent.of('channels').length, 1);
  });

  test('an unknown tenant is 404', async () => {
    const h = await createHarness();
    const operator = await h.signInOperator();
    const res = await operator.call('GET', '/api/operator/tenants/missing');
    assert.deepEqual([res.status, res.body], [404, { error: 'Tenant not found.' }]);
  });

  test('a failed tenant shows its failure reason', async () => {
    const h = await createHarness();
    h.sent.failNext('createProfile');
    const failed = await h.createTenant();
    const operator = await h.signInOperator();
    const detail = (await operator.call('GET', `/api/operator/tenants/${failed.body.tenant.id}`)).body as TenantDetail;
    assert.equal(detail.status, 'failed');
    assert.ok(detail.failureReason);
    assert.equal(detail.readiness, null);
  });
});

describe('refresh', () => {
  test('forces a fresh readiness read and updates the status', async () => {
    const h = await createHarness();
    h.sent.defaultChannels = noSenderChannels();
    const created = await h.createTenant();
    const id = created.body.tenant.id as string;
    assert.equal(created.body.tenant.status, 'needs_attention');
    h.sent.channelStates.set('prof-1', { sms: [{ country: 'US', number_type: 'TEN_DLC', status: 'ACTIVE', numbers: [{ sender_value: '+15550100001', status: 'ACTIVE' }] }] });
    const operator = await h.signInOperator();
    const res = await operator.call('POST', `/api/operator/tenants/${id}/refresh`, {});
    assert.equal(res.status, 200);
    assert.equal(res.body.tenant.status, 'ready');
    assert.equal(res.body.readiness.canSendHome, true);
    assert.equal(h.sent.of('channels').length, 2);
    assert.equal((await h.store.getTenant(id))?.status, 'ready');
  });

  test('a tenant can fall back to needs_attention', async () => {
    const h = await createHarness();
    const created = await h.createTenant();
    h.sent.channelStates.set('prof-1', { sms: [] });
    const operator = await h.signInOperator();
    const res = await operator.call('POST', `/api/operator/tenants/${created.body.tenant.id}/refresh`, {});
    assert.equal(res.body.tenant.status, 'needs_attention');
    assert.match(res.body.tenant.statusDetail, /Add a sender/);
  });

  test('a Sent failure is explained and the tenant status stays as it was', async () => {
    const h = await createHarness();
    const created = await h.createTenant();
    h.sent.failNext('channels');
    const operator = await h.signInOperator();
    const res = await operator.call('POST', `/api/operator/tenants/${created.body.tenant.id}/refresh`, {});
    assert.equal(res.status, 502);
    assert.equal((await h.store.getTenant(created.body.tenant.id))?.status, 'ready');
  });

  test('a failed tenant with no profile answers 409 and an unknown one 404', async () => {
    const h = await createHarness();
    h.sent.failNext('createProfile');
    const failed = await h.createTenant();
    const operator = await h.signInOperator();
    assert.equal((await operator.call('POST', `/api/operator/tenants/${failed.body.tenant.id}/refresh`, {})).status, 409);
    assert.equal((await operator.call('POST', '/api/operator/tenants/missing/refresh', {})).status, 404);
  });

  test('a forced refresh recovers the tenant once the sender is fixed again', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const view = await h.sendText(tenant);
    const sentId = (await h.store.getMessage(tenant.id, view.id))?.sentMessageId as string;
    h.clock.advance(1000);
    await h.webhook(h.statusEvent(tenant.profileId, sentId, 'failed', { reason_code: 'DELIVERY_003', reason: 'No sender' }));
    assert.equal((await h.store.getTenant(tenant.id))?.status, 'needs_attention');
    // The sender is fixed again: a forced refresh passes and the old failure no longer counts.
    const operator = await h.signInOperator();
    const res = await operator.call('POST', `/api/operator/tenants/${tenant.id}/refresh`, {});
    assert.equal(res.status, 200);
    assert.equal(res.body.tenant.status, 'ready');
    assert.equal((await h.store.getTenant(tenant.id))?.status, 'ready');
  });

  test('a delivered message loses its failure reason and stops flagging the tenant', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const view = await h.sendText(tenant);
    const sentId = (await h.store.getMessage(tenant.id, view.id))?.sentMessageId as string;
    h.clock.advance(1000);
    await h.webhook(h.statusEvent(tenant.profileId, sentId, 'failed', { reason_code: 'DELIVERY_003', reason: 'No sender' }));
    assert.equal((await h.store.getTenant(tenant.id))?.status, 'needs_attention');
    // The same message is delivered afterwards: the failure reason is gone from the row.
    await h.webhook(h.statusEvent(tenant.profileId, sentId, 'delivered'));
    const row = await h.store.getMessage(tenant.id, view.id);
    assert.equal(row?.status, 'delivered');
    assert.equal(row?.reasonCode, null);
    assert.equal(row?.reason, null);
    // A passing refresh finds no failed message in the window and the tenant is ready again.
    const operator = await h.signInOperator();
    const res = await operator.call('POST', `/api/operator/tenants/${tenant.id}/refresh`, {});
    assert.equal(res.body.tenant.status, 'ready');
  });
});

describe('reset password', () => {
  test('creates a new one time password and the old one stops working', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const operator = await h.signInOperator();
    const res = await operator.call('POST', `/api/operator/tenants/${tenant.id}/reset-password`, {});
    assert.equal(res.status, 200);
    assert.match(res.body.ownerPassword, /^[A-HJ-NP-Za-km-z2-9]{16}$/);
    assert.notEqual(res.body.ownerPassword, tenant.password);
    const fresh = h.actor();
    assert.equal((await fresh.call('POST', '/api/tenant/login', { email: tenant.email, password: tenant.password })).status, 401);
    assert.equal((await fresh.call('POST', '/api/tenant/login', { email: tenant.email, password: res.body.ownerPassword })).status, 200);
  });

  test('ends an existing session of the owner', async () => {
    const h = await createHarness();
    const tenant = await h.tenant();
    const operator = await h.signInOperator();
    await operator.call('POST', `/api/operator/tenants/${tenant.id}/reset-password`, {});
    assert.equal((await tenant.call('GET', '/api/tenant/me')).status, 401);
  });

  test('an unknown tenant is 404 and Sent is not called', async () => {
    const h = await createHarness();
    const operator = await h.signInOperator();
    assert.equal((await operator.call('POST', '/api/operator/tenants/missing/reset-password', {})).status, 404);
    assert.equal(h.sent.calls.length, 0);
  });
});

describe('unknown operator routes', () => {
  test('answer 404 once signed in', async () => {
    const h = await createHarness();
    const operator = await h.signInOperator();
    assert.equal((await operator.call('GET', '/api/operator/nope')).status, 404);
    assert.equal((await operator.call('PUT', '/api/operator/tenants')).status, 404);
    assert.equal((await operator.call('GET', '/api/operator/tenants/t1/refresh')).status, 404);
    assert.equal((await operator.call('POST', '/api/operator/tenants/t1/unknown', {})).status, 404);
  });
});

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { TenantDetail, TenantList, UnlinkedProfile } from '../lib/client/types';
import { activeUsChannels, connectionError, createHarness, type Harness, noSenderChannels, sentError } from './helpers';
import type { SqlStore } from '../src/sql-store';
import { rawRows } from './store-open';

const PROFILE = '2b8a0d0e-6f5a-4c52-9a52-0f5e7c1d9a01';
const OTHER = '9c1d2e3f-0a4b-4d6c-8e7f-1a2b3c4d5e6f';

// An organization that already has two profiles at Sent before any tenant of this platform exists.
async function withProfiles() {
  const h = await createHarness();
  h.sent.seedProfile(PROFILE, 'Cedar Hill Bakery', { shortName: 'CedarHill', status: 'ACTIVE', usSender: 'ACTIVE' });
  h.sent.seedProfile(OTHER, 'Pine Ridge Cafe', { shortName: 'PineRidge', status: 'NO_SENDER' });
  return h;
}

const link = (h: Harness, existingProfileId: string, over: { name?: string; shortName?: string; email?: string } = {}) =>
  h.createTenant({ existingProfileId, name: over.name ?? 'Cedar Hill Bakery', shortName: over.shortName ?? 'CedarHill', email: over.email ?? 'owner@cedarhill.example' });

describe('GET /api/operator/profiles', () => {
  test('answers 401 without a session', async () => {
    const h = await withProfiles();
    const res = await h.call('GET', '/api/operator/profiles');
    assert.equal(res.status, 401);
    assert.equal(h.sent.of('listProfiles').length, 0);
  });

  test('answers 401 to a tenant session, and the profile list is never read for it', async () => {
    const h = await withProfiles();
    const tenant = await h.tenant();
    const res = await tenant.call('GET', '/api/operator/profiles');
    assert.equal(res.status, 401);
    assert.equal(h.sent.of('listProfiles').length, 0);
    assert.ok(!res.text.includes('Cedar Hill Bakery'));
  });

  test('a tenant route for profiles does not exist', async () => {
    const h = await withProfiles();
    const tenant = await h.tenant();
    for (const path of ['/api/tenant/profiles', '/api/tenant/organization/profiles']) {
      const res = await tenant.call('GET', path);
      assert.equal(res.status, 404, path);
      assert.ok(!res.text.includes(PROFILE));
    }
  });

  test('lists the profiles with id, name, sender name, status and US sender', async () => {
    const h = await withProfiles();
    const operator = await h.signInOperator();
    const res = await operator.call('GET', '/api/operator/profiles');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.profiles, [
      { id: PROFILE, name: 'Cedar Hill Bakery', shortName: 'CedarHill', status: 'ACTIVE', usSender: 'ACTIVE' },
      { id: OTHER, name: 'Pine Ridge Cafe', shortName: 'PineRidge', status: 'NO_SENDER', usSender: null },
    ]);
  });

  test('is a read: one list call and nothing else at Sent', async () => {
    const h = await withProfiles();
    const operator = await h.signInOperator();
    await operator.call('GET', '/api/operator/profiles');
    assert.deepEqual(h.sent.calls.map((c) => c.method), ['listProfiles']);
    assert.equal(h.sent.calls[0]?.scope, 'organization');
    assert.equal(h.sent.calls[0]?.profileId, null);
  });

  test('leaves out a profile a tenant already uses, whether it was linked or created here', async () => {
    const h = await withProfiles();
    assert.equal((await link(h, PROFILE)).status, 201);
    const made = await h.tenant({ name: 'Summit Auto Repair', shortName: 'Summit', email: 'summit@example.com' });
    const operator = await h.signInOperator();
    const ids = (await operator.call('GET', '/api/operator/profiles')).body.profiles.map((p: UnlinkedProfile) => p.id);
    assert.deepEqual(ids, [OTHER]);
    assert.ok(made.profileId && !ids.includes(made.profileId));
  });

  test('an organization with no profile answers an empty list', async () => {
    const h = await createHarness();
    const operator = await h.signInOperator();
    const res = await operator.call('GET', '/api/operator/profiles');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { profiles: [] });
  });

  test('a profile that was deleted at Sent is not offered', async () => {
    const h = await withProfiles();
    await h.sent.organization.deleteProfile(OTHER);
    const operator = await h.signInOperator();
    const ids = (await operator.call('GET', '/api/operator/profiles')).body.profiles.map((p: UnlinkedProfile) => p.id);
    assert.deepEqual(ids, [PROFILE]);
  });

  test('a Sent outage answers with the explained error and nothing is stored', async () => {
    const h = await withProfiles();
    h.sent.failNext('listProfiles', connectionError());
    const operator = await h.signInOperator();
    const res = await operator.call('GET', '/api/operator/profiles');
    assert.equal(res.status, 503);
    assert.match(res.body.error, /Could not reach Sent/);
  });

  test('a rejected key answers 502 with the fix text', async () => {
    const h = await withProfiles();
    h.sent.failNext('listProfiles', sentError(401, 'AUTH_001', 'Invalid key'));
    const operator = await h.signInOperator();
    const res = await operator.call('GET', '/api/operator/profiles');
    assert.equal(res.status, 502);
    assert.match(res.body.error, /SENT_DM_API_KEY/);
  });

  test('only GET is a route', async () => {
    const h = await withProfiles();
    const operator = await h.signInOperator();
    for (const method of ['POST', 'DELETE']) assert.equal((await operator.call(method, '/api/operator/profiles', {})).status, 404, method);
  });
});

describe('POST /api/operator/tenants with existingProfileId', () => {
  test('links the profile: 201, no create call at Sent, origin linked', async () => {
    const h = await withProfiles();
    const res = await link(h, PROFILE);
    assert.equal(res.status, 201);
    assert.equal(res.body.tenant.profileId, PROFILE);
    assert.equal(res.body.tenant.profileOrigin, 'linked');
    assert.equal(h.sent.of('createProfile').length, 0);
    assert.equal(h.sent.of('deleteProfile').length, 0);
    assert.equal((await h.store.getTenant(res.body.tenant.id))?.profileOrigin, 'linked');
  });

  test('the name and sender name come from the request, not from the profile at Sent', async () => {
    const h = await withProfiles();
    const res = await link(h, PROFILE, { name: 'Cedar Hill Platform Tenant', shortName: 'CedarPlat' });
    assert.equal(res.body.tenant.name, 'Cedar Hill Platform Tenant');
    assert.equal(res.body.tenant.shortName, 'CedarPlat');
    assert.equal(h.sent.profiles.get(PROFILE)?.name, 'Cedar Hill Bakery');
  });

  test('the owner gets a one time password and can sign in', async () => {
    const h = await withProfiles();
    const res = await link(h, PROFILE);
    assert.equal(res.body.tenant.ownerEmail, 'owner@cedarhill.example');
    assert.equal(typeof res.body.ownerPassword, 'string');
    assert.ok(res.body.ownerPassword.length >= 10);
    const session = h.actor();
    const login = await session.call('POST', '/api/tenant/login', { email: 'owner@cedarhill.example', password: res.body.ownerPassword });
    assert.equal(login.status, 200);
    assert.equal((await session.call('GET', '/api/tenant/me')).body.tenant.name, 'Cedar Hill Bakery');
  });

  test('the first readiness check runs and a profile with an active sender is ready', async () => {
    const h = await withProfiles();
    h.sent.channelStates.set(PROFILE, activeUsChannels());
    const res = await link(h, PROFILE);
    assert.equal(res.body.tenant.status, 'ready');
    assert.deepEqual(h.sent.of('channels').map((c) => c.profileId), [PROFILE]);
  });

  test('a profile without a sender needs attention, like any tenant', async () => {
    const h = await withProfiles();
    h.sent.channelStates.set(PROFILE, noSenderChannels());
    const res = await link(h, PROFILE);
    assert.equal(res.status, 201);
    assert.equal(res.body.tenant.status, 'needs_attention');
  });

  test('when the first readiness check fails the tenant is still linked and waits', async () => {
    const h = await withProfiles();
    h.sent.failNext('channels', connectionError());
    const res = await link(h, PROFILE);
    assert.equal(res.status, 201);
    assert.equal(res.body.tenant.profileId, PROFILE);
    assert.equal(res.body.tenant.status, 'provisioning');
  });

  test('the summary of a linked tenant is listed and shown in the detail', async () => {
    const h = await withProfiles();
    const created = await link(h, PROFILE);
    const operator = await h.signInOperator();
    const list: TenantList = (await operator.call('GET', '/api/operator/tenants')).body;
    assert.equal(list.tenants[0]?.profileOrigin, 'linked');
    const detail: TenantDetail = (await operator.call('GET', `/api/operator/tenants/${created.body.tenant.id}`)).body;
    assert.equal(detail.profileOrigin, 'linked');
    assert.equal(detail.profileId, PROFILE);
  });

  test('an unknown profile answers 404, creates nothing and stores no tenant', async () => {
    const h = await withProfiles();
    const res = await link(h, 'not-a-profile-of-this-organization');
    assert.equal(res.status, 404);
    assert.equal(res.body.code, 'profile_not_found');
    assert.match(res.body.error, /not found in your organization/);
    assert.equal(h.sent.of('createProfile').length, 0);
    assert.equal((await h.store.listTenants()).length, 0);
    assert.equal((await rawRows(h.store, 'SELECT id FROM tenant_users')).length, 0);
  });

  test('a profile that was deleted at Sent is unknown', async () => {
    const h = await withProfiles();
    await h.sent.organization.deleteProfile(PROFILE);
    assert.equal((await link(h, PROFILE)).status, 404);
  });

  test('a profile that is already linked answers 409 with a plain message', async () => {
    const h = await withProfiles();
    assert.equal((await link(h, PROFILE)).status, 201);
    const second = await link(h, PROFILE, { name: 'Second Bakery', shortName: 'Second', email: 'second@example.com' });
    assert.equal(second.status, 409);
    assert.equal(second.body.code, 'profile_linked');
    assert.equal(second.body.error, 'That Sent profile is already linked to another tenant.');
    assert.equal((await h.store.listTenants()).length, 1);
  });

  test('the profile of a tenant created here cannot be linked a second time', async () => {
    const h = await createHarness();
    const made = await h.tenant();
    const res = await link(h, made.profileId as string, { name: 'Copycat', shortName: 'Copycat', email: 'copy@example.com' });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'profile_linked');
  });

  test('two requests for the same profile at once link it once', async () => {
    const h = await withProfiles();
    const [one, two] = await Promise.all([
      link(h, PROFILE, { name: 'First Bakery', shortName: 'First', email: 'first@example.com' }),
      link(h, PROFILE, { name: 'Second Bakery', shortName: 'Second', email: 'second@example.com' }),
    ]);
    assert.deepEqual([one.status, two.status].sort(), [201, 409]);
    const tenants = await h.store.listTenants();
    assert.equal(tenants.length, 1);
    assert.equal((await rawRows(h.store, 'SELECT id FROM tenant_users')).length, 1);
  });

  test('a taken business name still answers 409 and links nothing', async () => {
    const h = await withProfiles();
    assert.equal((await link(h, PROFILE)).status, 201);
    const res = await link(h, OTHER, { name: 'Cedar Hill Bakery', shortName: 'PineRidge', email: 'pine@example.com' });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'name_taken');
    assert.equal((await h.store.getTenantByProfile(OTHER)), undefined);
  });

  test('Sent failing to read the profile answers the explained error and stores no tenant', async () => {
    const h = await withProfiles();
    h.sent.failNext('getProfile', sentError(429, 'RATE_001', 'Slow down'));
    const res = await link(h, PROFILE);
    assert.equal(res.status, 429);
    assert.equal((await h.store.listTenants()).length, 0);
    assert.equal(h.sent.of('createProfile').length, 0);
  });

  test('linking reads the profile with one direct call, not the capped list', async () => {
    const h = await createHarness();
    // More profiles than the picker list would ever read, so a list scan could not see the target.
    for (let n = 0; n <= 1000; n++) h.sent.seedProfile(`bulk-${n}`, `Bulk ${n}`);
    h.sent.seedProfile(PROFILE, 'Cedar Hill Bakery', { status: 'ACTIVE', usSender: 'ACTIVE' });
    const res = await link(h, PROFILE);
    assert.equal(res.status, 201);
    assert.equal(res.body.tenant.profileId, PROFILE);
    assert.equal(h.sent.of('getProfile').length, 1);
    assert.equal(h.sent.of('listProfiles').length, 0);
  });

  for (const [field, value] of [
    ['inheritCompliance', true],
    ['inheritCompliance', false],
    ['billing', 'organization'],
    ['billing', 'profile'],
    ['usNumber', true],
    ['usNumber', false],
  ] as const) {
    test(`${field} ${JSON.stringify(value)} together with existingProfileId is a 400`, async () => {
      const h = await withProfiles();
      const operator = await h.signInOperator();
      const res = await operator.call('POST', '/api/operator/tenants', {
        name: 'Cedar Hill Bakery',
        shortName: 'CedarHill',
        ownerEmail: 'owner@cedarhill.example',
        existingProfileId: PROFILE,
        [field]: value,
      });
      assert.equal(res.status, 400);
      assert.ok(res.body.error.includes(field), res.body.error);
      assert.match(res.body.error, /cannot be sent with existingProfileId/);
      assert.equal(h.sent.calls.length, 0);
      assert.equal((await h.store.listTenants()).length, 0);
    });
  }

  test('the 400 names every option that was sent', async () => {
    const h = await withProfiles();
    const operator = await h.signInOperator();
    const res = await operator.call('POST', '/api/operator/tenants', {
      name: 'Cedar Hill Bakery',
      shortName: 'CedarHill',
      ownerEmail: 'owner@cedarhill.example',
      existingProfileId: PROFILE,
      inheritCompliance: true,
      billing: 'organization',
      usNumber: true,
    });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /^inheritCompliance, billing, usNumber cannot be sent/);
  });

  for (const bad of ['', '   ', 42, null, true, ['x'], { id: 'x' }, 'has space', 'semi;colon', '../etc', 'a'.repeat(129)]) {
    test(`existingProfileId ${JSON.stringify(bad)?.slice(0, 20)} is a 400`, async () => {
      const h = await withProfiles();
      const operator = await h.signInOperator();
      const res = await operator.call('POST', '/api/operator/tenants', { name: 'Cedar Hill Bakery', shortName: 'CedarHill', ownerEmail: 'owner@cedarhill.example', existingProfileId: bad });
      assert.equal(res.status, 400);
      assert.equal(res.body.error, 'existingProfileId must be the id of a Sent profile.');
      assert.equal(h.sent.calls.length, 0);
    });
  }

  test('the business name and owner email are still validated when linking', async () => {
    const h = await withProfiles();
    const operator = await h.signInOperator();
    const short = await operator.call('POST', '/api/operator/tenants', { name: 'X', shortName: 'CedarHill', ownerEmail: 'owner@cedarhill.example', existingProfileId: PROFILE });
    const email = await operator.call('POST', '/api/operator/tenants', { name: 'Cedar Hill Bakery', shortName: 'CedarHill', ownerEmail: 'nope', existingProfileId: PROFILE });
    assert.equal(short.status, 400);
    assert.equal(email.status, 400);
  });

  test('a tenant session cannot link a profile', async () => {
    const h = await withProfiles();
    const tenant = await h.tenant();
    const res = await tenant.call('POST', '/api/operator/tenants', { name: 'Cedar Hill Bakery', shortName: 'CedarHill', ownerEmail: 'x@example.com', existingProfileId: PROFILE });
    assert.equal(res.status, 401);
    assert.equal((await h.store.listTenants()).length, 1);
  });

  test('without existingProfileId a new profile is created as before', async () => {
    const h = await withProfiles();
    const res = await h.createTenant();
    assert.equal(res.status, 201);
    assert.equal(res.body.tenant.profileOrigin, 'created');
    assert.equal(h.sent.of('createProfile').length, 1);
    assert.equal(h.sent.of('listProfiles').length, 0);
  });
});

describe('deleting a linked tenant', () => {
  test('never reaches the Sent delete, leaves the profile on Sent and says so', async () => {
    const h = await withProfiles();
    const created = await link(h, PROFILE);
    const operator = await h.signInOperator();
    const res = await operator.call('DELETE', `/api/operator/tenants/${created.body.tenant.id}`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      ok: true,
      profileDeleted: false,
      message: 'The tenant was unlinked and removed from this platform. Its Sent profile was left on Sent.',
    });
    assert.deepEqual(h.sent.of('deleteProfile'), []);
    assert.equal(h.sent.profiles.get(PROFILE)?.deleted, false);
  });

  test('succeeds even when the Sent delete would fail, because it is never called', async () => {
    const h = await withProfiles();
    const created = await link(h, PROFILE);
    h.sent.failAlways('deleteProfile', sentError(500, 'INTERNAL_001', 'delete must not be called'));
    const operator = await h.signInOperator();
    const res = await operator.call('DELETE', `/api/operator/tenants/${created.body.tenant.id}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.profileDeleted, false);
    assert.equal(h.sent.of('deleteProfile').length, 0);
  });

  test('removes the tenant, its users, contacts and messages here', async () => {
    const h = await withProfiles();
    const created = await link(h, PROFILE);
    const session = h.actor();
    await session.call('POST', '/api/tenant/login', { email: 'owner@cedarhill.example', password: created.body.ownerPassword });
    await session.call('POST', '/api/tenant/contacts', { name: 'Dana Lee', phone: '+15550100222' });
    await h.sendText(session);
    const operator = await h.signInOperator();
    assert.equal((await operator.call('DELETE', `/api/operator/tenants/${created.body.tenant.id}`)).status, 200);
    assert.equal(await h.store.getTenant(created.body.tenant.id), undefined);
    assert.equal((await rawRows(h.store, 'SELECT id FROM messages')).length, 0);
    assert.equal((await rawRows(h.store, 'SELECT id FROM contacts')).length, 0);
    assert.equal((await rawRows(h.store, 'SELECT id FROM tenant_users')).length, 0);
    assert.equal((await session.call('GET', '/api/tenant/me')).status, 401);
  });

  test('the profile is offered for linking again afterwards', async () => {
    const h = await withProfiles();
    const created = await link(h, PROFILE);
    const operator = await h.signInOperator();
    await operator.call('DELETE', `/api/operator/tenants/${created.body.tenant.id}`);
    const ids = (await operator.call('GET', '/api/operator/profiles')).body.profiles.map((p: UnlinkedProfile) => p.id);
    assert.deepEqual(ids, [PROFILE, OTHER]);
    assert.equal((await link(h, PROFILE, { email: 'again@example.com' })).status, 201);
  });

  test('no other operator action on a linked tenant deletes the profile', async () => {
    const h = await withProfiles();
    const created = await link(h, PROFILE);
    const id = created.body.tenant.id as string;
    const tenant = h.actor();
    await tenant.call('POST', '/api/tenant/login', { email: 'owner@cedarhill.example', password: created.body.ownerPassword });
    await h.sendText(tenant);
    await tenant.call('GET', '/api/tenant/templates');
    const operator = await h.signInOperator();
    await operator.call('POST', `/api/operator/tenants/${id}/refresh`);
    await operator.call('POST', `/api/operator/tenants/${id}/retry`);
    await operator.call('POST', `/api/operator/tenants/${id}/reset-password`);
    await operator.call('GET', `/api/operator/tenants/${id}`);
    await operator.call('GET', '/api/operator/tenants');
    assert.equal(h.sent.of('deleteProfile').length, 0);
  });

  test('a retry of a linked tenant is refused', async () => {
    const h = await withProfiles();
    const created = await link(h, PROFILE);
    const operator = await h.signInOperator();
    const res = await operator.call('POST', `/api/operator/tenants/${created.body.tenant.id}/retry`);
    assert.equal(res.status, 409);
    assert.equal(h.sent.of('createProfile').length, 0);
  });

  test('a tenant created here still has its profile deleted, and the answer says so', async () => {
    const h = await createHarness();
    const made = await h.tenant();
    const operator = await h.signInOperator();
    const res = await operator.call('DELETE', `/api/operator/tenants/${made.id}`);
    assert.deepEqual(res.body, { ok: true, profileDeleted: true, message: 'The tenant and its Sent profile were deleted.' });
    assert.deepEqual(h.sent.of('deleteProfile').map((c) => c.input), [{ profileId: made.profileId }]);
  });

  test('a created tenant whose profile was never made answers that it had none', async () => {
    const h = await createHarness();
    h.sent.failNext('createProfile');
    const failed = await h.createTenant();
    assert.equal(failed.status, 502);
    const operator = await h.signInOperator();
    const id = failed.body.tenant.id as string;
    const res = await operator.call('DELETE', `/api/operator/tenants/${id}`);
    assert.deepEqual(res.body, { ok: true, profileDeleted: false, message: 'The tenant was deleted. It had no Sent profile.' });
    assert.equal(h.sent.of('deleteProfile').length, 0);
  });

  test('a stored origin nobody recognizes is read as linked, so its profile is never deleted', async () => {
    const h = await createHarness();
    const made = await h.tenant();
    await (h.store as SqlStore).backend.run("UPDATE tenants SET profile_origin = 'imported' WHERE id = ?", [made.id]);
    assert.equal((await h.store.getTenant(made.id))?.profileOrigin, 'linked');
    const operator = await h.signInOperator();
    const res = await operator.call('DELETE', `/api/operator/tenants/${made.id}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.profileDeleted, false);
    assert.equal(h.sent.of('deleteProfile').length, 0);
  });
});

describe('a linked tenant works like any other', () => {
  const owner = async (h: Harness, profileId = PROFILE, email = 'owner@cedarhill.example') => {
    const created = await link(h, profileId, { email });
    const session = h.actor();
    const login = await session.call('POST', '/api/tenant/login', { email, password: created.body.ownerPassword });
    assert.equal(login.status, 200);
    return { session, id: created.body.tenant.id as string };
  };

  test('sending uses the linked profile id in x-profile-id', async () => {
    const h = await withProfiles();
    const { session } = await owner(h);
    await h.sendText(session);
    const [call] = h.sent.of('send');
    assert.equal(call?.scope, 'profile');
    assert.equal(call?.profileId, PROFILE);
  });

  test('the tenant sees the templates of the linked profile', async () => {
    const h = await withProfiles();
    h.sent.seedTemplate(PROFILE, 'appointment_reminder', 'Hi {{name}}, your visit is at {{time}}.');
    const { session } = await owner(h);
    const res = await session.call('GET', '/api/tenant/templates');
    assert.equal(res.status, 200);
    const names = res.body.templates.map((t: { name: string }) => t.name);
    assert.ok(names.includes('appointment_reminder'));
    assert.deepEqual(h.sent.of('listTemplates').map((c) => c.profileId), [PROFILE]);
  });

  test('the readiness endpoint reads the linked profile', async () => {
    const h = await withProfiles();
    h.sent.channelStates.set(PROFILE, activeUsChannels());
    const { session } = await owner(h);
    const res = await session.call('GET', '/api/tenant/readiness');
    assert.equal(res.status, 200);
    assert.equal(res.body.canSendHome, true);
    assert.ok(h.sent.of('channels').every((c) => c.profileId === PROFILE));
  });

  test('a webhook with the linked profile as account_id updates the message', async () => {
    const h = await withProfiles();
    const { session } = await owner(h);
    const message = await h.sendText(session);
    const res = await h.webhook(h.statusEvent(PROFILE, 'sm-1', 'delivered'));
    assert.equal(res.status, 200);
    const page = await session.call('GET', '/api/tenant/messages');
    assert.equal(page.body.items.find((m: { id: string }) => m.id === message.id).status, 'delivered');
  });

  test('a webhook for a profile that no tenant uses is not applied to the linked tenant', async () => {
    const h = await withProfiles();
    const { session } = await owner(h);
    const message = await h.sendText(session);
    await h.webhook(h.statusEvent(OTHER, 'sm-1', 'delivered'));
    const page = await session.call('GET', '/api/tenant/messages');
    assert.notEqual(page.body.items.find((m: { id: string }) => m.id === message.id).status, 'delivered');
    assert.equal((await rawRows(h.store, 'SELECT id FROM unattributed_events')).length, 1);
  });

  test('the usage report counts the messages of the linked tenant', async () => {
    const h = await withProfiles();
    const { session } = await owner(h);
    await h.sendText(session);
    const res = await session.call('GET', '/api/tenant/usage?days=7');
    assert.equal(res.status, 200);
    assert.equal(res.body.totals.sent, 1);
  });
});

describe('isolation with a linked tenant', () => {
  const two = async () => {
    const h = await withProfiles();
    h.sent.seedTemplate(PROFILE, 'cedar_only', 'Hi {{name}}, your cake is ready.');
    h.sent.seedTemplate(OTHER, 'pine_only', 'Hi {{name}}, your table is ready.');
    const linked = await link(h, PROFILE);
    const created = await h.tenant({ name: 'Summit Auto Repair', shortName: 'Summit', email: 'summit@example.com' });
    const session = h.actor();
    await session.call('POST', '/api/tenant/login', { email: 'owner@cedarhill.example', password: linked.body.ownerPassword });
    return { h, linked: session, created };
  };

  test('the linked tenant never sees the templates of another profile, and the other way round', async () => {
    const { h, linked, created } = await two();
    const mine = (await linked.call('GET', '/api/tenant/templates')).body.templates.map((t: { name: string }) => t.name);
    const theirs = (await created.call('GET', '/api/tenant/templates')).body.templates.map((t: { name: string }) => t.name);
    assert.ok(mine.includes('cedar_only'));
    assert.ok(!mine.includes('pine_only'));
    assert.ok(!theirs.includes('cedar_only'));
    assert.ok(h.sent.of('listTemplates').every((c) => c.profileId !== null));
  });

  test('the messages of the linked tenant are not in the other tenant log', async () => {
    const { h, linked, created } = await two();
    await h.sendText(linked);
    assert.equal((await created.call('GET', '/api/tenant/messages')).body.items.length, 0);
    assert.equal((await linked.call('GET', '/api/tenant/messages')).body.items.length, 1);
  });

  test('the other tenant cannot reach the linked profile by sending', async () => {
    const { h, created } = await two();
    await h.sendText(created);
    assert.ok(h.sent.of('send').every((c) => c.profileId === created.profileId));
    assert.ok(h.sent.of('send').every((c) => c.profileId !== PROFILE));
  });

  test('no tenant response carries a list of profiles or a profile id of another tenant', async () => {
    const { linked, created } = await two();
    for (const path of ['/api/tenant/me', '/api/tenant/templates', '/api/tenant/messages', '/api/tenant/contacts', '/api/tenant/usage']) {
      const res = await created.call('GET', path);
      assert.ok(!res.text.includes(PROFILE), `${path} leaked the linked profile id`);
      assert.ok(!res.text.includes(OTHER), `${path} leaked an unlinked profile id`);
    }
    const mine = await linked.call('GET', '/api/tenant/me');
    assert.ok(!mine.text.includes(OTHER));
  });

  test('a tenant session gets 401 from every operator profile and tenant route', async () => {
    const { linked } = await two();
    for (const [method, path] of [
      ['GET', '/api/operator/profiles'],
      ['GET', '/api/operator/tenants'],
      ['POST', '/api/operator/tenants'],
    ] as const) {
      assert.equal((await linked.call(method, path, method === 'POST' ? {} : undefined)).status, 401, `${method} ${path}`);
    }
  });
});

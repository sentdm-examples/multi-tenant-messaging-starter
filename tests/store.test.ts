import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { DuplicateError, type NewTenant, type Store } from '../src/store';
import { POSTGRES_URL, openTestStore, rawRows } from './store-open';

let store: Store;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ store, close } = await openTestStore());
});
afterEach(() => close());

const at = (seconds: number, base = Date.UTC(2026, 0, 5, 12, 0, 0)) => new Date(base + seconds * 1000);
const duplicate = (field: DuplicateError['field']) => (err: unknown) => err instanceof DuplicateError && err.field === field;

let counter = 0;
const tenantInput = (over: Partial<NewTenant> & { email?: string } = {}): NewTenant => {
  const n = ++counter;
  return {
    id: `t${n}`,
    name: `Maple Street Dental ${n}`,
    shortName: `Maple ${n}`,
    inheritCompliance: true,
    usNumber: false,
    billing: 'organization',
    owner: { id: `u${n}`, email: over.email ?? `owner${n}@maple.example`, passwordHash: `hash-${n}` },
    ...over,
  };
};

const makeTenant = async (over: Partial<NewTenant> & { email?: string } = {}) => store.createTenant(tenantInput(over), at(0));

let messageCounter = 0;
const addMessage = async (tenantId: string, seconds = 0, sentId?: string) => {
  const id = `m${++messageCounter}`;
  await store.createMessage({ id, tenantId, contactId: null, phone: '+15550100001', body: 'Hello' }, at(seconds));
  if (sentId) await store.setMessageSent(tenantId, id, sentId, at(seconds));
  return id;
};

describe(`store (${POSTGRES_URL ? 'postgres' : 'sqlite'})`, () => {
  describe('tenants', () => {
    test('createTenant stores the tenant and the owner', async () => {
      const input = tenantInput({ name: 'Lakeside Fitness', shortName: 'Lakeside', inheritCompliance: false, billing: 'profile', email: 'Owner@Lakeside.example' });
      const row = await store.createTenant(input, at(5));
      assert.deepEqual(row, {
        id: input.id,
        name: 'Lakeside Fitness',
        shortName: 'Lakeside',
        profileId: null,
        status: 'provisioning',
        failureReason: null,
        readySince: null,
        inheritCompliance: false,
        usNumber: false,
        profileOrigin: 'created',
        billing: 'profile',
        createAttempts: 0,
        createdAt: at(5).toISOString(),
        updatedAt: at(5).toISOString(),
      });
      const user = await store.getUserByEmail('owner@lakeside.example');
      assert.equal(user?.tenantId, input.id);
      assert.equal(user?.email, 'owner@lakeside.example');
      assert.equal(user?.passwordHash, input.owner.passwordHash);
    });

    test('getTenant returns undefined for an unknown id', async () => {
      assert.equal(await store.getTenant('missing'), undefined);
    });

    test('a duplicate name is rejected in every case and spacing form', async () => {
      await makeTenant({ name: 'Harbor Realty' });
      for (const name of ['Harbor Realty', 'harbor realty', 'HARBOR REALTY', '  Harbor   Realty  ', 'Harbor\tRealty']) {
        await assert.rejects(store.createTenant(tenantInput({ name }), at(1)), duplicate('name'), name);
      }
    });

    test('a duplicate short name is rejected in every case and spacing form', async () => {
      await makeTenant({ shortName: 'Harbor Co' });
      for (const shortName of ['harbor co', 'HARBOR CO', ' Harbor  Co ']) {
        await assert.rejects(store.createTenant(tenantInput({ shortName }), at(1)), duplicate('short_name'), shortName);
      }
    });

    test('a duplicate owner email is rejected regardless of case', async () => {
      await makeTenant({ email: 'dana@harbor.example' });
      await assert.rejects(store.createTenant(tenantInput({ email: 'DANA@harbor.example' }), at(1)), duplicate('email'));
    });

    test('a rejected create leaves nothing behind', async () => {
      await makeTenant({ name: 'Harbor Realty' });
      const failing = tenantInput({ name: 'harbor realty' });
      await assert.rejects(store.createTenant(failing, at(1)), DuplicateError);
      assert.equal(await store.getTenant(failing.id), undefined);
      assert.equal(await store.getUser(failing.owner.id), undefined);
      assert.equal((await store.listTenants()).length, 1);
    });

    test('a taken email does not leave a half created tenant', async () => {
      await makeTenant({ email: 'dana@harbor.example' });
      const failing = tenantInput({ email: 'dana@harbor.example' });
      await assert.rejects(store.createTenant(failing, at(1)), duplicate('email'));
      assert.equal(await store.getTenant(failing.id), undefined);
    });

    test('name is reported before short name and email when several are taken', async () => {
      await makeTenant({ name: 'Harbor Realty', shortName: 'Harbor', email: 'a@harbor.example' });
      const clash = tenantInput({ name: 'harbor realty', shortName: 'harbor', email: 'a@harbor.example' });
      await assert.rejects(store.createTenant(clash, at(1)), duplicate('name'));
      await assert.rejects(store.createTenant({ ...clash, name: 'Other' }, at(1)), duplicate('short_name'));
      await assert.rejects(store.createTenant({ ...clash, name: 'Other', shortName: 'Another' }, at(1)), duplicate('email'));
    });

    test('concurrent creates with the same name produce exactly one tenant', async () => {
      const results = await Promise.allSettled(Array.from({ length: 8 }, () => store.createTenant(tenantInput({ name: 'Harbor Realty' }), at(1))));
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
      for (const r of results) if (r.status === 'rejected') assert.ok(r.reason instanceof DuplicateError && r.reason.field === 'name', String(r.reason));
      assert.equal((await store.listTenants()).length, 1);
    });

    test('concurrent creates with the same short name produce exactly one tenant', async () => {
      const results = await Promise.allSettled(Array.from({ length: 8 }, () => store.createTenant(tenantInput({ shortName: 'Harbor' }), at(1))));
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
      assert.equal((await store.listTenants()).length, 1);
    });

    test('listTenants orders by creation time then id', async () => {
      const b = await store.createTenant(tenantInput({ id: 'b' }), at(10));
      const a2 = await store.createTenant(tenantInput({ id: 'a2' }), at(5));
      const a1 = await store.createTenant(tenantInput({ id: 'a1' }), at(5));
      assert.deepEqual(
        (await store.listTenants()).map((t) => t.id),
        [a1.id, a2.id, b.id],
      );
    });

    test('setTenantProfile saves the profile id and finds the tenant by profile', async () => {
      const t = await makeTenant();
      await store.setTenantProfile(t.id, 'profile-1', at(30));
      const row = await store.getTenant(t.id);
      assert.equal(row?.profileId, 'profile-1');
      assert.equal(row?.updatedAt, at(30).toISOString());
      assert.equal((await store.getTenantByProfile('profile-1'))?.id, t.id);
      assert.equal(await store.getTenantByProfile('profile-2'), undefined);
    });

    test('one profile id cannot belong to two tenants', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      await store.setTenantProfile(a.id, 'profile-1', at(1));
      await assert.rejects(store.setTenantProfile(b.id, 'profile-1', at(2)));
      assert.equal((await store.getTenant(b.id))?.profileId, null);
    });

    test('setTenantStatus stores the status, the failure reason and the ready-since time', async () => {
      const t = await makeTenant();
      await store.setTenantStatus(t.id, 'failed', 'Sent said no.', at(9), null);
      const failed = await store.getTenant(t.id);
      assert.equal(failed?.status, 'failed');
      assert.equal(failed?.failureReason, 'Sent said no.');
      assert.equal(failed?.readySince, null);
      await store.setTenantStatus(t.id, 'ready', null, at(10), at(10).toISOString());
      const ready = await store.getTenant(t.id);
      assert.equal(ready?.status, 'ready');
      assert.equal(ready?.failureReason, null);
      assert.equal(ready?.readySince, at(10).toISOString());
      assert.equal(ready?.updatedAt, at(10).toISOString());
    });

    test('nextCreateAttempt counts up from one', async () => {
      const t = await makeTenant();
      assert.equal(await store.nextCreateAttempt(t.id), 1);
      assert.equal(await store.nextCreateAttempt(t.id), 2);
      assert.equal((await store.getTenant(t.id))?.createAttempts, 2);
    });

    test('concurrent nextCreateAttempt calls never return the same number', async () => {
      const t = await makeTenant();
      const numbers = await Promise.all(Array.from({ length: 6 }, () => store.nextCreateAttempt(t.id)));
      assert.deepEqual(numbers.sort(), [1, 2, 3, 4, 5, 6]);
    });

    test('nextCreateAttempt rejects an unknown tenant', async () => {
      await assert.rejects(store.nextCreateAttempt('missing'));
    });
  });

  describe('users', () => {
    test('getUser, getUserByEmail and listUsers', async () => {
      const t = await makeTenant({ email: 'dana@maple.example' });
      const user = await store.getUserByEmail('  Dana@Maple.example ');
      assert.ok(user);
      assert.equal((await store.getUser(user.id))?.email, 'dana@maple.example');
      assert.equal(await store.getUser('missing'), undefined);
      assert.equal(await store.getUserByEmail('nobody@maple.example'), undefined);
      assert.deepEqual((await store.listUsers(t.id)).map((u) => u.id), [user.id]);
      assert.deepEqual(await store.listUsers('missing'), []);
    });

    test('listOwners returns the earliest user of every tenant in one call', async () => {
      const a = await makeTenant({ email: 'owner@maple.example' });
      const b = await makeTenant({ email: 'owner@lakeside.example' });
      const owners = await store.listOwners();
      assert.equal(owners.get(a.id), 'owner@maple.example');
      assert.equal(owners.get(b.id), 'owner@lakeside.example');
      assert.equal(owners.size, 2);
    });

    test('setPasswordHash replaces the hash for that user only', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      const userA = (await store.listUsers(a.id))[0]!;
      const userB = (await store.listUsers(b.id))[0]!;
      await store.setPasswordHash(userA.id, 'new-hash');
      assert.equal((await store.getUser(userA.id))?.passwordHash, 'new-hash');
      assert.equal((await store.getUser(userB.id))?.passwordHash, userB.passwordHash);
    });
  });

  describe('contacts', () => {
    test('createContact returns the row and listContacts is scoped to the tenant', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      const row = await store.createContact({ id: 'c1', tenantId: a.id, name: 'Dana Lee', phone: '+15550100001' }, at(3));
      assert.deepEqual(row, { id: 'c1', tenantId: a.id, name: 'Dana Lee', phone: '+15550100001', createdAt: at(3).toISOString() });
      assert.deepEqual((await store.listContacts(a.id)).map((c) => c.id), ['c1']);
      assert.deepEqual(await store.listContacts(b.id), []);
    });

    test('the same phone twice for one tenant is a duplicate', async () => {
      const a = await makeTenant();
      await store.createContact({ id: 'c1', tenantId: a.id, name: 'Dana Lee', phone: '+15550100001' }, at(1));
      await assert.rejects(store.createContact({ id: 'c2', tenantId: a.id, name: 'Other', phone: '+15550100001' }, at(2)), duplicate('phone'));
      assert.equal((await store.listContacts(a.id)).length, 1);
    });

    test('two tenants may hold the same phone', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      await store.createContact({ id: 'c1', tenantId: a.id, name: 'Dana Lee', phone: '+15550100001' }, at(1));
      await store.createContact({ id: 'c2', tenantId: b.id, name: 'Dana Lee', phone: '+15550100001' }, at(1));
      assert.equal((await store.listContacts(b.id)).length, 1);
    });

    test('a reused contact id is a plain error, not a phone duplicate', async () => {
      const a = await makeTenant();
      await store.createContact({ id: 'c1', tenantId: a.id, name: 'Dana Lee', phone: '+15550100001' }, at(1));
      await assert.rejects(
        store.createContact({ id: 'c1', tenantId: a.id, name: 'Other', phone: '+15550100002' }, at(1)),
        (err: unknown) => err instanceof Error && !(err instanceof DuplicateError),
      );
    });

    test('getContacts returns only the tenant own contacts among the ids', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      await store.createContact({ id: 'c1', tenantId: a.id, name: 'One', phone: '+15550100001' }, at(1));
      await store.createContact({ id: 'c2', tenantId: b.id, name: 'Two', phone: '+15550100002' }, at(2));
      assert.deepEqual((await store.getContacts(a.id, ['c1', 'c2', 'nope'])).map((c) => c.id), ['c1']);
      assert.deepEqual(await store.getContacts(a.id, ['c2']), []);
      assert.deepEqual(await store.getContacts(a.id, []), []);
    });

    test('deleteContact only deletes inside the tenant and reports whether it did', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      await store.createContact({ id: 'c1', tenantId: a.id, name: 'One', phone: '+15550100001' }, at(1));
      assert.equal(await store.deleteContact(b.id, 'c1'), false);
      assert.equal((await store.listContacts(a.id)).length, 1);
      assert.equal(await store.deleteContact(a.id, 'c1'), true);
      assert.equal(await store.deleteContact(a.id, 'c1'), false);
    });

    test('deleting a contact detaches its messages without removing them', async () => {
      const a = await makeTenant();
      await store.createContact({ id: 'c1', tenantId: a.id, name: 'One', phone: '+15550100001' }, at(1));
      await store.createMessage({ id: 'm1', tenantId: a.id, contactId: 'c1', phone: '+15550100001', body: 'Hi' }, at(2));
      await store.deleteContact(a.id, 'c1');
      const message = await store.getMessage(a.id, 'm1');
      assert.equal(message?.contactId, null);
      assert.equal(message?.body, 'Hi');
    });
  });

  describe('messages', () => {
    test('createMessage inserts a queued message', async () => {
      const a = await makeTenant();
      const row = await store.createMessage({ id: 'm1', tenantId: a.id, contactId: null, phone: '+15550100001', body: 'Hello' }, at(4));
      assert.deepEqual(row, {
        id: 'm1',
        tenantId: a.id,
        contactId: null,
        phone: '+15550100001',
        body: 'Hello',
        channel: null,
        status: 'queued',
        sentMessageId: null,
        reasonCode: null,
        reason: null,
        price: null,
        createdAt: at(4).toISOString(),
        updatedAt: at(4).toISOString(),
      });
    });

    test('getMessage never returns another tenant message', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      const id = await addMessage(a.id);
      assert.ok(await store.getMessage(a.id, id));
      assert.equal(await store.getMessage(b.id, id), undefined);
      assert.equal(await store.getMessage(a.id, 'missing'), undefined);
    });

    test('setMessageSent saves the Sent id and returns the row', async () => {
      const a = await makeTenant();
      const id = await addMessage(a.id);
      const row = await store.setMessageSent(a.id, id, 'sent-1', at(7));
      assert.equal(row.sentMessageId, 'sent-1');
      assert.equal(row.status, 'queued');
      assert.equal(row.updatedAt, at(7).toISOString());
    });

    test('setMessageSent with a body replaces the stored text', async () => {
      const a = await makeTenant();
      const id = await addMessage(a.id);
      const row = await store.setMessageSent(a.id, id, 'sent-1', at(7), 'Hi Emily, your visit is confirmed.');
      assert.equal(row.body, 'Hi Emily, your visit is confirmed.');
      assert.equal((await store.getMessage(a.id, id))?.body, 'Hi Emily, your visit is confirmed.');
    });

    test('setMessageSent without a body keeps the stored text', async () => {
      const a = await makeTenant();
      const id = await addMessage(a.id);
      assert.equal((await store.setMessageSent(a.id, id, 'sent-1', at(7))).body, 'Hello');
    });

    test('setMessageSent with another tenant id does not change the body', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      const id = await addMessage(a.id);
      await assert.rejects(store.setMessageSent(b.id, id, 'sent-1', at(7), 'Changed'));
      assert.equal((await store.getMessage(a.id, id))?.body, 'Hello');
    });

    test('setMessageSent with another tenant id changes nothing and throws', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      const id = await addMessage(a.id);
      await assert.rejects(store.setMessageSent(b.id, id, 'sent-1', at(7)));
      assert.equal((await store.getMessage(a.id, id))?.sentMessageId, null);
    });

    test('a Sent id can belong to one message only', async () => {
      const a = await makeTenant();
      await addMessage(a.id, 0, 'sent-1');
      const second = await addMessage(a.id);
      await assert.rejects(store.setMessageSent(a.id, second, 'sent-1', at(1)));
    });

    test('failMessage marks a message failed with the reason', async () => {
      const a = await makeTenant();
      const id = await addMessage(a.id);
      await store.failMessage(a.id, id, 'DELIVERY_003', 'No sender reaches this country.', at(8));
      const row = await store.getMessage(a.id, id);
      assert.equal(row?.status, 'failed');
      assert.equal(row?.reasonCode, 'DELIVERY_003');
      assert.equal(row?.reason, 'No sender reaches this country.');
      assert.equal(row?.updatedAt, at(8).toISOString());
    });

    test('failMessage accepts a null reason code', async () => {
      const a = await makeTenant();
      const id = await addMessage(a.id);
      await store.failMessage(a.id, id, null, 'Timed out.', at(8));
      assert.equal((await store.getMessage(a.id, id))?.reasonCode, null);
    });

    test('failMessage with another tenant id changes nothing', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      const id = await addMessage(a.id);
      await store.failMessage(b.id, id, null, 'No.', at(8));
      assert.equal((await store.getMessage(a.id, id))?.status, 'queued');
    });

    test('failMessage does not overwrite a delivered message', async () => {
      const a = await makeTenant();
      const id = await addMessage(a.id, 0, 'sent-1');
      await store.applyStatus(a.id, 'sent-1', { status: 'delivered' }, at(1));
      await store.failMessage(a.id, id, null, 'Late failure.', at(2));
      assert.equal((await store.getMessage(a.id, id))?.status, 'delivered');
    });

    test('setPrice is scoped to the tenant', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      const id = await addMessage(a.id, 0, 'sent-1');
      await store.setPrice(b.id, 'sent-1', 9);
      assert.equal((await store.getMessage(a.id, id))?.price, null);
      await store.setPrice(a.id, 'sent-1', 0.0075);
      assert.equal((await store.getMessage(a.id, id))?.price, 0.0075);
    });

    test('countMessagesSince counts the tenant messages from the instant onward', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      await addMessage(a.id, 0);
      await addMessage(a.id, 60);
      await addMessage(a.id, 120);
      await addMessage(b.id, 120);
      assert.equal(await store.countMessagesSince(a.id, at(60).toISOString()), 2);
      assert.equal(await store.countMessagesSince(a.id, at(61).toISOString()), 1);
      assert.equal(await store.countMessagesSince(a.id, at(500).toISOString()), 0);
      assert.equal(await store.countMessagesSince('missing', at(0).toISOString()), 0);
    });

    test('recentMessages returns the newest first and respects the limit and tenant', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      const first = await addMessage(a.id, 1);
      const second = await addMessage(a.id, 2);
      const third = await addMessage(a.id, 3);
      await addMessage(b.id, 4);
      assert.deepEqual((await store.recentMessages(a.id, 2)).map((m) => m.id), [third, second]);
      assert.deepEqual((await store.recentMessages(a.id, 10)).map((m) => m.id), [third, second, first]);
    });
  });

  describe('status flow', () => {
    const seed = async () => {
      const a = await makeTenant();
      const id = await addMessage(a.id, 0, 'sent-1');
      return { a, id };
    };
    const statusOf = async (tenantId: string, id: string) => (await store.getMessage(tenantId, id))?.status;

    test('applyStatus updates the status, channel and reason', async () => {
      const { a, id } = await seed();
      const result = await store.applyStatus(a.id, 'sent-1', { status: 'failed', channel: 'sms', reasonCode: 'DELIVERY_003', reason: 'No sender.' }, at(5));
      assert.equal(result, 'applied');
      const row = await store.getMessage(a.id, id);
      assert.equal(row?.status, 'failed');
      assert.equal(row?.channel, 'sms');
      assert.equal(row?.reasonCode, 'DELIVERY_003');
      assert.equal(row?.reason, 'No sender.');
      assert.equal(row?.updatedAt, at(5).toISOString());
    });

    test('a missing channel or reason keeps the stored value', async () => {
      const { a, id } = await seed();
      await store.applyStatus(a.id, 'sent-1', { status: 'sent', channel: 'sms' }, at(1));
      await store.applyStatus(a.id, 'sent-1', { status: 'failed', reasonCode: 'X', reason: 'Y' }, at(2));
      await store.applyStatus(a.id, 'sent-1', { status: 'failed' }, at(3));
      const row = await store.getMessage(a.id, id);
      assert.equal(row?.channel, 'sms');
      assert.equal(row?.reasonCode, 'X');
      assert.equal(row?.reason, 'Y');
    });

    test('delivered is not overwritten by earlier states', async () => {
      const { a, id } = await seed();
      await store.applyStatus(a.id, 'sent-1', { status: 'delivered' }, at(1));
      for (const status of ['queued', 'scheduled', 'sent', 'failed', 'delivered'] as const) {
        assert.equal(await store.applyStatus(a.id, 'sent-1', { status }, at(2)), 'applied');
        assert.equal(await statusOf(a.id, id), 'delivered', status);
      }
    });

    test('read may follow delivered and is final against earlier states', async () => {
      const { a, id } = await seed();
      await store.applyStatus(a.id, 'sent-1', { status: 'delivered' }, at(1));
      await store.applyStatus(a.id, 'sent-1', { status: 'read' }, at(2));
      assert.equal(await statusOf(a.id, id), 'read');
      await store.applyStatus(a.id, 'sent-1', { status: 'delivered' }, at(3));
      await store.applyStatus(a.id, 'sent-1', { status: 'sent' }, at(3));
      assert.equal(await statusOf(a.id, id), 'read');
    });

    test('a terminal failure may be followed by delivered', async () => {
      const { a, id } = await seed();
      await store.applyStatus(a.id, 'sent-1', { status: 'failed' }, at(1));
      await store.applyStatus(a.id, 'sent-1', { status: 'delivered' }, at(2));
      assert.equal(await statusOf(a.id, id), 'delivered');
    });

    test('sent follows queued', async () => {
      const { a, id } = await seed();
      await store.applyStatus(a.id, 'sent-1', { status: 'sent' }, at(1));
      assert.equal(await statusOf(a.id, id), 'sent');
    });

    test('a late sent never replaces a terminal failure', async () => {
      const { a, id } = await seed();
      await store.applyStatus(a.id, 'sent-1', { status: 'failed', reasonCode: 'DELIVERY_003' }, at(1));
      await store.applyStatus(a.id, 'sent-1', { status: 'sent' }, at(2));
      await store.applyStatus(a.id, 'sent-1', { status: 'queued' }, at(3));
      assert.equal(await statusOf(a.id, id), 'failed');
    });

    test('a late queued never replaces sent', async () => {
      const { a, id } = await seed();
      await store.applyStatus(a.id, 'sent-1', { status: 'sent' }, at(1));
      await store.applyStatus(a.id, 'sent-1', { status: 'queued' }, at(2));
      await store.applyStatus(a.id, 'sent-1', { status: 'scheduled' }, at(3));
      assert.equal(await statusOf(a.id, id), 'sent');
    });

    test('an early status that was stored first does not replace a later pending one', async () => {
      const a = await makeTenant();
      assert.equal(await store.applyStatus(a.id, 'later-1', { status: 'failed', reasonCode: 'DELIVERY_003' }, at(1)), 'pending');
      assert.equal(await store.applyStatus(a.id, 'later-1', { status: 'sent' }, at(2)), 'pending');
      const id = await addMessage(a.id, 0);
      await store.setMessageSent(a.id, id, 'later-1', at(3));
      assert.equal(await statusOf(a.id, id), 'failed');
    });

    test('applyStatus never touches another tenant message with the same Sent id', async () => {
      const { a, id } = await seed();
      const b = await makeTenant();
      assert.equal(await store.applyStatus(b.id, 'sent-1', { status: 'delivered' }, at(1)), 'pending');
      assert.equal(await statusOf(a.id, id), 'queued');
    });

    test('an unknown Sent id answers pending and stores the status', async () => {
      const a = await makeTenant();
      assert.equal(await store.applyStatus(a.id, 'early-1', { status: 'delivered', channel: 'sms' }, at(1)), 'pending');
      const rows = await rawRows<{ status: string; tenant_id: string; channel: string }>(store, 'SELECT * FROM pending_status');
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.status, 'delivered');
      assert.equal(rows[0]?.tenant_id, a.id);
    });

    test('a status that arrived early is applied when the id is saved, then removed', async () => {
      const a = await makeTenant();
      const id = await addMessage(a.id);
      await store.applyStatus(a.id, 'early-1', { status: 'delivered', channel: 'sms' }, at(1));
      const row = await store.setMessageSent(a.id, id, 'early-1', at(2));
      assert.equal(row.status, 'delivered');
      assert.equal(row.channel, 'sms');
      assert.equal(row.sentMessageId, 'early-1');
      assert.deepEqual(await rawRows(store, 'SELECT * FROM pending_status'), []);
    });

    test('several early events keep the latest, and delivered is not replaced by an earlier one', async () => {
      const a = await makeTenant();
      const id = await addMessage(a.id);
      await store.applyStatus(a.id, 'early-1', { status: 'sent' }, at(1));
      await store.applyStatus(a.id, 'early-1', { status: 'delivered' }, at(2));
      await store.applyStatus(a.id, 'early-1', { status: 'sent' }, at(3));
      assert.equal((await store.setMessageSent(a.id, id, 'early-1', at(4))).status, 'delivered');
      const other = await addMessage(a.id);
      await store.applyStatus(a.id, 'early-2', { status: 'delivered' }, at(1));
      await store.applyStatus(a.id, 'early-2', { status: 'read' }, at(2));
      assert.equal((await store.setMessageSent(a.id, other, 'early-2', at(4))).status, 'read');
    });

    test('an early status of another tenant is not applied to this tenant message', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      const id = await addMessage(a.id);
      await store.applyStatus(b.id, 'shared-1', { status: 'delivered' }, at(1));
      const row = await store.setMessageSent(a.id, id, 'shared-1', at(2));
      assert.equal(row.status, 'queued');
    });

    test('setMessageSent without a pending status leaves the status alone', async () => {
      const a = await makeTenant();
      const id = await addMessage(a.id);
      assert.equal((await store.setMessageSent(a.id, id, 'sent-9', at(1))).status, 'queued');
    });

    test('concurrent applyStatus and setMessageSent always end applied', async () => {
      for (let round = 0; round < 10; round++) {
        const a = await makeTenant();
        const id = await addMessage(a.id);
        const sentId = `race-${round}-${a.id}`;
        await Promise.all([store.applyStatus(a.id, sentId, { status: 'delivered' }, at(1)), store.setMessageSent(a.id, id, sentId, at(2))]);
        assert.equal((await store.getMessage(a.id, id))?.status, 'delivered', `round ${round}`);
        assert.deepEqual(await rawRows(store, 'SELECT * FROM pending_status WHERE tenant_id = ?', [a.id]), [], `round ${round}`);
      }
    });
  });

  describe('listMessages', () => {
    test('pages through rows that share a timestamp without duplicates or gaps', async () => {
      const a = await makeTenant();
      const ids: string[] = [];
      for (let i = 0; i < 7; i++) {
        const id = `p${String(i).padStart(2, '0')}`;
        ids.push(id);
        await store.createMessage({ id, tenantId: a.id, contactId: null, phone: '+15550100001', body: `n${i}` }, at(i < 5 ? 10 : 20));
      }
      const seen: string[] = [];
      let cursor: { createdAt: string; id: string } | undefined;
      for (let guard = 0; guard < 10; guard++) {
        const page = await store.listMessages(a.id, { limit: 2, cursor });
        if (page.length === 0) break;
        seen.push(...page.map((m) => m.id));
        const last = page[page.length - 1]!;
        cursor = { createdAt: last.createdAt, id: last.id };
      }
      assert.deepEqual(seen, ['p06', 'p05', 'p04', 'p03', 'p02', 'p01', 'p00']);
    });

    test('all rows with one timestamp page cleanly at every limit', async () => {
      const a = await makeTenant();
      for (let i = 0; i < 5; i++) await store.createMessage({ id: `q${i}`, tenantId: a.id, contactId: null, phone: '+15550100001', body: 'x' }, at(1));
      for (const limit of [1, 2, 3, 5, 6]) {
        const seen: string[] = [];
        let cursor: { createdAt: string; id: string } | undefined;
        for (let guard = 0; guard < 10; guard++) {
          const page = await store.listMessages(a.id, { limit, cursor });
          if (page.length === 0) break;
          seen.push(...page.map((m) => m.id));
          cursor = { createdAt: page[page.length - 1]!.createdAt, id: page[page.length - 1]!.id };
        }
        assert.deepEqual(seen, ['q4', 'q3', 'q2', 'q1', 'q0'], `limit ${limit}`);
      }
    });

    test('filters by status and by tenant', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      const one = await addMessage(a.id, 1, 'sent-1');
      await addMessage(a.id, 2);
      await addMessage(b.id, 3, 'sent-b');
      await store.applyStatus(a.id, 'sent-1', { status: 'delivered' }, at(4));
      await store.applyStatus(b.id, 'sent-b', { status: 'delivered' }, at(4));
      assert.deepEqual((await store.listMessages(a.id, { limit: 10, status: 'delivered' })).map((m) => m.id), [one]);
      assert.equal((await store.listMessages(a.id, { limit: 10, status: 'queued' })).length, 1);
      assert.equal((await store.listMessages(a.id, { limit: 10, status: 'read' })).length, 0);
    });

    test('a cursor taken from another tenant data cannot reveal its rows', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      await addMessage(a.id, 1);
      const theirs = await addMessage(b.id, 5);
      const page = await store.listMessages(a.id, { limit: 10, cursor: { createdAt: at(9).toISOString(), id: theirs } });
      assert.ok(page.every((m) => m.tenantId === a.id));
    });
  });

  describe('usage', () => {
    // Day boundaries are in UTC.
    const day = (d: number, h = 12) => new Date(Date.UTC(2026, 0, d, h, 0, 0));
    const put = async (tenantId: string, when: Date, id: string, sentId?: string) => {
      await store.createMessage({ id, tenantId, contactId: null, phone: '+15550100001', body: 'x' }, when);
      if (sentId) await store.setMessageSent(tenantId, id, sentId, when);
    };

    test('counts sent, delivered, failed and price per UTC day', async () => {
      const a = await makeTenant();
      await put(a.id, day(2), 'u1', 's1');
      await put(a.id, day(2), 'u2', 's2');
      await put(a.id, day(2), 'u3', 's3');
      await put(a.id, day(2), 'u4');
      await put(a.id, day(3), 'u5', 's5');
      await store.applyStatus(a.id, 's1', { status: 'delivered' }, day(2));
      await store.applyStatus(a.id, 's2', { status: 'read' }, day(2));
      await store.applyStatus(a.id, 's3', { status: 'blocked' }, day(2));
      await store.failMessage(a.id, 'u4', 'DELIVERY_003', 'No sender.', day(2));
      await store.applyStatus(a.id, 's5', { status: 'sent' }, day(3));
      await store.setPrice(a.id, 's1', 0.0075);
      await store.setPrice(a.id, 's2', 0.0075);
      const usage = await store.usageByDay(a.id, '2026-01-01', '2026-01-31');
      assert.deepEqual(usage, [
        { day: '2026-01-02', sent: 3, delivered: 2, failed: 2, price: 0.015 },
        { day: '2026-01-03', sent: 1, delivered: 0, failed: 0, price: 0 },
      ]);
    });

    test('a message failed at send time counts as failed but not sent', async () => {
      const a = await makeTenant();
      await put(a.id, day(2), 'u1');
      await store.failMessage(a.id, 'u1', null, 'No.', day(2));
      assert.deepEqual(await store.usageByDay(a.id, '2026-01-02', '2026-01-02'), [{ day: '2026-01-02', sent: 0, delivered: 0, failed: 1, price: 0 }]);
    });

    test('an accepted message that Sent later fails counts as sent and failed', async () => {
      const a = await makeTenant();
      await put(a.id, day(2), 'u1', 's1');
      await store.applyStatus(a.id, 's1', { status: 'filtered' }, day(2));
      assert.deepEqual(await store.usageByDay(a.id, '2026-01-02', '2026-01-02'), [{ day: '2026-01-02', sent: 1, delivered: 0, failed: 1, price: 0 }]);
    });

    test('cancelled and queued messages count as neither delivered nor failed', async () => {
      const a = await makeTenant();
      await put(a.id, day(2), 'u1', 's1');
      await put(a.id, day(2), 'u2', 's2');
      await store.applyStatus(a.id, 's2', { status: 'cancelled' }, day(2));
      assert.deepEqual(await store.usageByDay(a.id, '2026-01-02', '2026-01-02'), [{ day: '2026-01-02', sent: 2, delivered: 0, failed: 0, price: 0 }]);
    });

    test('the day is the UTC day at the edges of midnight', async () => {
      const a = await makeTenant();
      await put(a.id, new Date(Date.UTC(2026, 0, 2, 23, 59, 59, 999)), 'u1', 's1');
      await put(a.id, new Date(Date.UTC(2026, 0, 3, 0, 0, 0, 0)), 'u2', 's2');
      const usage = await store.usageByDay(a.id, '2026-01-01', '2026-01-31');
      assert.deepEqual(usage.map((d) => [d.day, d.sent]), [['2026-01-02', 1], ['2026-01-03', 1]]);
    });

    test('the range includes both end days and nothing outside', async () => {
      const a = await makeTenant();
      for (const d of [1, 2, 3, 4, 5]) await put(a.id, day(d), `u${d}`, `s${d}`);
      assert.deepEqual((await store.usageByDay(a.id, '2026-01-02', '2026-01-04')).map((d) => d.day), ['2026-01-02', '2026-01-03', '2026-01-04']);
      assert.deepEqual((await store.usageByDay(a.id, '2026-01-04', '2026-01-04')).map((d) => d.day), ['2026-01-04']);
      assert.deepEqual(await store.usageByDay(a.id, '2026-02-01', '2026-02-28'), []);
    });

    test('usage is scoped to the tenant', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      await put(a.id, day(2), 'u1', 's1');
      assert.deepEqual(await store.usageByDay(b.id, '2026-01-01', '2026-01-31'), []);
    });

    test('price sums only known prices', async () => {
      const a = await makeTenant();
      await put(a.id, day(2), 'u1', 's1');
      await put(a.id, day(2), 'u2', 's2');
      await put(a.id, day(2), 'u3', 's3');
      await store.setPrice(a.id, 's1', 0.1);
      await store.setPrice(a.id, 's2', 0.2);
      assert.equal((await store.usageByDay(a.id, '2026-01-02', '2026-01-02'))[0]?.price, 0.3);
    });

    test('usageTotals groups every tenant in one call from the first day on', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      const c = await makeTenant();
      await put(a.id, day(1), 'u0', 's0');
      await put(a.id, day(5), 'u1', 's1');
      await put(a.id, day(6), 'u2', 's2');
      await put(b.id, day(6), 'u3', 's3');
      await store.applyStatus(a.id, 's1', { status: 'delivered' }, day(5));
      await store.applyStatus(a.id, 's2', { status: 'failed' }, day(6));
      await store.setPrice(a.id, 's1', 0.5);
      const totals = await store.usageTotals('2026-01-05');
      assert.deepEqual(totals.get(a.id), { sent: 2, delivered: 1, failed: 1, price: 0.5 });
      assert.deepEqual(totals.get(b.id), { sent: 1, delivered: 0, failed: 0, price: 0 });
      assert.equal(totals.has(c.id), false);
    });

    test('usageTotals includes the whole first day', async () => {
      const a = await makeTenant();
      await put(a.id, new Date(Date.UTC(2026, 0, 5, 0, 0, 0, 0)), 'u1', 's1');
      await put(a.id, new Date(Date.UTC(2026, 0, 4, 23, 59, 59, 999)), 'u2', 's2');
      assert.equal((await store.usageTotals('2026-01-05')).get(a.id)?.sent, 1);
    });

    test('usageTotals can be limited to one tenant', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      await put(a.id, day(6), 'u1', 's1');
      await put(b.id, day(6), 'u2', 's2');
      const totals = await store.usageTotals('2026-01-05', a.id);
      assert.deepEqual([...totals.keys()], [a.id]);
      assert.equal(totals.get(a.id)?.sent, 1);
    });
  });

  describe('deleteTenant', () => {
    test('removes the tenant and everything it owns and leaves other tenants alone', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      for (const t of [a, b]) {
        await store.createContact({ id: `c-${t.id}`, tenantId: t.id, name: 'Dana', phone: '+15550100001' }, at(1));
        await store.createMessage({ id: `m-${t.id}`, tenantId: t.id, contactId: `c-${t.id}`, phone: '+15550100001', body: 'x' }, at(1));
        await store.applyStatus(t.id, `early-${t.id}`, { status: 'sent' }, at(2));
      }
      await store.setTenantProfile(a.id, 'profile-a', at(3));
      const user = (await store.listUsers(a.id))[0]!;
      await store.deleteTenant(a.id);

      assert.equal(await store.getTenant(a.id), undefined);
      assert.equal(await store.getTenantByProfile('profile-a'), undefined);
      assert.equal(await store.getUser(user.id), undefined);
      assert.deepEqual(await store.listContacts(a.id), []);
      assert.deepEqual(await store.listMessages(a.id, { limit: 10 }), []);
      assert.deepEqual(await rawRows(store, 'SELECT * FROM pending_status WHERE tenant_id = ?', [a.id]), []);

      assert.ok(await store.getTenant(b.id));
      assert.equal((await store.listUsers(b.id)).length, 1);
      assert.equal((await store.listContacts(b.id)).length, 1);
      assert.equal((await store.listMessages(b.id, { limit: 10 })).length, 1);
      assert.equal((await rawRows(store, 'SELECT * FROM pending_status WHERE tenant_id = ?', [b.id])).length, 1);
    });

    test('frees the name, short name and owner email for reuse', async () => {
      const t = await makeTenant({ name: 'Harbor Realty', shortName: 'Harbor', email: 'dana@harbor.example' });
      await store.deleteTenant(t.id);
      await makeTenant({ name: 'Harbor Realty', shortName: 'Harbor', email: 'dana@harbor.example' });
    });

    test('deleting an unknown tenant is a no-op', async () => {
      const a = await makeTenant();
      await store.deleteTenant('missing');
      assert.ok(await store.getTenant(a.id));
    });
  });

  describe('events', () => {
    test('claimEvent is true once and false for a duplicate', async () => {
      assert.equal(await store.claimEvent('evt-1', at(0)), true);
      assert.equal(await store.claimEvent('evt-1', at(1)), false);
      assert.equal(await store.claimEvent('evt-2', at(1)), true);
    });

    test('releaseEvent lets the event be claimed again', async () => {
      await store.claimEvent('evt-1', at(0));
      await store.releaseEvent('evt-1');
      assert.equal(await store.claimEvent('evt-1', at(1)), true);
      await store.releaseEvent('never-claimed');
    });

    test('concurrent claims of one event have exactly one winner', async () => {
      for (let round = 0; round < 5; round++) {
        const results = await Promise.all(Array.from({ length: 10 }, () => store.claimEvent(`race-${round}`, at(0))));
        assert.equal(results.filter(Boolean).length, 1, `round ${round}`);
      }
    });

    test('pruneEvents removes claims older than the cutoff only', async () => {
      await store.claimEvent('old', at(0));
      await store.claimEvent('new', at(1000));
      await store.pruneEvents(at(500));
      assert.equal(await store.claimEvent('old', at(2000)), true);
      assert.equal(await store.claimEvent('new', at(2000)), false);
    });

    test('pruneEvents keeps a claim made exactly at the cutoff', async () => {
      await store.claimEvent('edge', at(500));
      await store.pruneEvents(at(500));
      assert.equal(await store.claimEvent('edge', at(600)), false);
    });

    test('pruneEvents removes stale pending statuses', async () => {
      const a = await makeTenant();
      await store.applyStatus(a.id, 'old-1', { status: 'sent' }, at(0));
      await store.applyStatus(a.id, 'new-1', { status: 'sent' }, at(1000));
      await store.pruneEvents(at(500));
      const rows = await rawRows<{ sent_message_id: string }>(store, 'SELECT sent_message_id FROM pending_status');
      assert.deepEqual(rows.map((r) => r.sent_message_id), ['new-1']);
    });

    test('storeUnattributed saves the event with its profile and time', async () => {
      await store.storeUnattributed({ eventId: 'evt-1', profileId: 'profile-x', event: 'message.sent', body: '{"a":1}' }, at(4));
      const rows = await rawRows<Record<string, string | null>>(store, 'SELECT * FROM unattributed_events');
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.event_id, 'evt-1');
      assert.equal(rows[0]?.profile_id, 'profile-x');
      assert.equal(rows[0]?.event, 'message.sent');
      assert.equal(rows[0]?.received_at, at(4).toISOString());
      assert.equal(rows[0]?.body, '{"a":1}');
    });

    test('storeUnattributed accepts a missing profile id', async () => {
      await store.storeUnattributed({ eventId: 'evt-1', profileId: null, event: 'x', body: '{}' }, at(0));
      assert.equal((await rawRows(store, 'SELECT * FROM unattributed_events'))[0]?.profile_id, null);
    });

    test('storeUnattributed caps the body at 20000 characters', async () => {
      await store.storeUnattributed({ eventId: 'evt-1', profileId: null, event: 'x', body: 'a'.repeat(25_000) }, at(0));
      const rows = await rawRows<{ body: string }>(store, 'SELECT body FROM unattributed_events');
      assert.equal(rows[0]?.body.length, 20_000);
    });

    test('storeUnattributed keeps the newest 500 events', async () => {
      for (let i = 0; i < 510; i++) await store.storeUnattributed({ eventId: `evt-${i}`, profileId: null, event: 'x', body: '{}' }, at(i));
      const rows = await rawRows<{ event_id: string }>(store, 'SELECT event_id FROM unattributed_events ORDER BY id ASC');
      assert.equal(rows.length, 500);
      assert.equal(rows[0]?.event_id, 'evt-10');
      assert.equal(rows[499]?.event_id, 'evt-509');
    });
  });

  describe('schema', () => {
    test('opening twice over the same database is idempotent', async () => {
      if (!POSTGRES_URL) return;
      const { PostgresStore } = await import('../src/postgres-store');
      const [one, two] = await Promise.all([PostgresStore.connect(POSTGRES_URL), PostgresStore.connect(POSTGRES_URL)]);
      await one.close();
      await two.close();
    });
  });
});

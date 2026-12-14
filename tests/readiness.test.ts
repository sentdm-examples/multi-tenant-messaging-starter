import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { ChannelsState } from '@sentdm/sentdm/resources/channels/channels';
import type { ChecklistItem } from '../lib/client/types';
import { computeReadiness, createReadinessService, READINESS_TTL_MS, type ReadinessOptions, sampleReadiness } from '../src/readiness';
import { createTemplates } from '../src/templates';
import type { TenantRow } from '../src/store';
import { activeUsChannels, FakeSent, noSenderChannels, sentError, START, usMarket } from './helpers';

const NOW = new Date(START);
const compute = (state: ChannelsState, options: { home?: string; inherit?: boolean; templates?: ReadinessOptions['templates'] } = {}) =>
  computeReadiness(state, { homeCountry: options.home ?? 'US', inheritCompliance: options.inherit ?? true, now: NOW, templates: options.templates === undefined ? [] : options.templates });
const item = (state: ChannelsState, id: ChecklistItem['id'], options: { home?: string; inherit?: boolean; templates?: ReadinessOptions['templates'] } = {}) =>
  compute(state, options).items.find((i) => i.id === id) as ChecklistItem;

const tenantRow = (overrides: Partial<TenantRow> = {}): TenantRow => ({
  id: 't1',
  name: 'Maple Street Dental',
  shortName: 'Maple',
  profileId: 'prof-1',
  status: 'provisioning',
  failureReason: null,
  readySince: null,
  inheritCompliance: true,
  usNumber: false,
  profileOrigin: 'created',
  billing: 'organization',
  createAttempts: 1,
  createdAt: NOW.toISOString(),
  updatedAt: NOW.toISOString(),
  ...overrides,
});

describe('the checklist', () => {
  test('always has the six items in a fixed order', () => {
    const readiness = compute(noSenderChannels());
    assert.deepEqual(readiness.items.map((i) => i.id), ['profile', 'sender', 'registration', 'replies', 'templates', 'other_countries']);
    assert.equal(readiness.checkedAt, NOW.toISOString());
  });

  test('an empty ChannelsState is handled', () => {
    const readiness = compute({});
    assert.equal(readiness.canSendHome, false);
    assert.deepEqual(readiness.senders, []);
  });

  test('the profile item is done once the profile exists', () => {
    assert.equal(item(noSenderChannels(), 'profile').state, 'done');
  });

  test('an active TEN_DLC sender for the home country is done and the tenant can send', () => {
    const readiness = compute(activeUsChannels());
    assert.equal(readiness.canSendHome, true);
    assert.equal(item(activeUsChannels(), 'sender').state, 'done');
  });

  test('no market for the home country is blocked with the DELIVERY_003 explanation and the fix', () => {
    const sender = item(noSenderChannels(), 'sender');
    assert.equal(sender.state, 'blocked');
    assert.equal(sender.code, 'DELIVERY_003');
    assert.match(sender.fix ?? '', /POST \/v3\/channels\/sms/);
    assert.match(sender.fix ?? '', /x-profile-id/);
    assert.match(sender.fix ?? '', /DELIVERY_003/);
  });

  test('a market that is provisioning is pending and mentions the 10DLC wait', () => {
    const state: ChannelsState = { sms: [usMarket({ status: 'PROVISIONING', numbers: [{ sender_value: null, status: 'PROVISIONING' }] })] };
    const sender = item(state, 'sender');
    assert.equal(sender.state, 'pending');
    assert.match(sender.detail, /1 to 7 business days/);
    assert.equal(compute(state).canSendHome, false);
  });

  test('a market in review is pending', () => {
    assert.equal(item({ sms: [usMarket({ status: 'PENDING_REVIEW' })] }, 'sender').state, 'pending');
  });

  test('an active market whose numbers are all still provisioning is not a sender yet', () => {
    const state: ChannelsState = { sms: [usMarket({ numbers: [{ sender_value: null, status: 'PROVISIONING' }] })] };
    assert.equal(compute(state).canSendHome, false);
  });

  test('a market that needs action is blocked and carries the reason and code from Sent', () => {
    const state: ChannelsState = { sms: [usMarket({ status: 'ACTION_NEEDED', reason: 'The campaign was declined', reason_code: 'COMPLIANCE_004' })] };
    const sender = item(state, 'sender');
    assert.equal(sender.state, 'blocked');
    assert.match(sender.detail, /The campaign was declined/);
    assert.equal(sender.code, 'COMPLIANCE_004');
  });

  test('a plain local US number does not count as a sender for a US home market', () => {
    const state: ChannelsState = { sms: [usMarket({ number_type: 'LOCAL' })] };
    const sender = item(state, 'sender');
    assert.equal(sender.state, 'blocked');
    assert.match(sender.fix ?? '', /TEN_DLC/);
  });

  test('a sender in another country does not make the home country ready', () => {
    const state: ChannelsState = { sms: [{ country: 'GB', number_type: 'ALPHANUMERIC', status: 'ACTIVE', numbers: [{ sender_value: 'Maple', status: 'ACTIVE' }] }] };
    const readiness = compute(state);
    assert.equal(readiness.canSendHome, false);
    assert.deepEqual(readiness.senders, [{ country: 'GB', numberType: 'ALPHANUMERIC', status: 'ACTIVE', numbers: 1 }]);
  });

  test('the home country is configurable', () => {
    const state: ChannelsState = { sms: [{ country: 'gb', number_type: 'ALPHANUMERIC', status: 'ACTIVE', numbers: [{ sender_value: 'Maple', status: 'ACTIVE' }] }] };
    const readiness = compute(state, { home: 'GB' });
    assert.equal(readiness.canSendHome, true);
    assert.match(item(state, 'sender', { home: 'GB' }).detail, /GB/);
  });

  test('the best market wins when several exist for the home country', () => {
    const state: ChannelsState = { sms: [usMarket({ status: 'PROVISIONING' }), usMarket({ number_type: 'TOLL_FREE' })] };
    assert.equal(compute(state).canSendHome, true);
  });

  test('senders summarize every market', () => {
    const state: ChannelsState = { sms: [usMarket(), usMarket({ number_type: 'TOLL_FREE', status: 'PROVISIONING', numbers: [] })] };
    assert.deepEqual(compute(state).senders.map((s) => [s.numberType, s.status, s.numbers]), [['TEN_DLC', 'ACTIVE', 1], ['TOLL_FREE', 'PROVISIONING', 0]]);
  });
});

describe('registration', () => {
  test('a profile that inherits the compliance says so and is done', () => {
    const registration = item(noSenderChannels(), 'registration', { inherit: true });
    assert.equal(registration.state, 'done');
    assert.match(registration.detail, /organization's brand and campaign/);
  });

  test('a profile with its own registration and no market is pending', () => {
    assert.equal(item(noSenderChannels(), 'registration', { inherit: false }).state, 'pending');
  });

  test('an own campaign that is active is done', () => {
    const state: ChannelsState = { sms: [usMarket({ compliance: { campaigns: [{ inherit: false, status: 'ACTIVE' }] } })] };
    assert.equal(item(state, 'registration', { inherit: false }).state, 'done');
  });

  test('an own campaign under review is pending with the wait note', () => {
    const state: ChannelsState = { sms: [usMarket({ status: 'PENDING_REVIEW', compliance: { campaigns: [{ inherit: false, status: 'PENDING_REVIEW' }] } })] };
    const registration = item(state, 'registration', { inherit: false });
    assert.equal(registration.state, 'pending');
    assert.match(registration.detail, /1 to 7 business days/);
  });

  test('an own campaign that was sent back is blocked with the reason', () => {
    const state: ChannelsState = { sms: [usMarket({ status: 'ACTION_NEEDED', reason: 'Sample messages are missing', compliance: { campaigns: [{ inherit: false, status: 'ACTION_NEEDED' }] } })] };
    const registration = item(state, 'registration', { inherit: false });
    assert.equal(registration.state, 'blocked');
    assert.match(registration.detail, /Sample messages are missing/);
  });

  test('an own 10DLC market with no campaign yet says how to add one', () => {
    const state: ChannelsState = { sms: [usMarket({ status: 'ACTION_NEEDED', compliance: { campaigns: [] } })] };
    const registration = item(state, 'registration', { inherit: false });
    assert.equal(registration.state, 'pending');
    assert.match(registration.fix ?? '', /campaigns/);
  });

  test('a market that registers with nobody is done as not applicable', () => {
    const state: ChannelsState = { sms: [{ country: 'US', number_type: 'TOLL_FREE', status: 'ACTIVE', numbers: [{ sender_value: '+15550100002', status: 'ACTIVE' }] }] };
    const registration = item(state, 'registration', { inherit: false });
    assert.equal(registration.state, 'done');
    assert.match(registration.detail, /does not register/);
  });
});

describe('replies and other countries', () => {
  test('an active TEN_DLC number can receive replies', () => {
    const readiness = compute(activeUsChannels());
    assert.equal(readiness.canReceiveReplies, true);
    assert.equal(item(activeUsChannels(), 'replies').state, 'done');
  });

  test('only an alphanumeric sender is one way, with the fix to add a number', () => {
    const state: ChannelsState = { sms: [{ country: 'US', number_type: 'ALPHANUMERIC', status: 'ACTIVE', numbers: [{ sender_value: 'Maple', status: 'ACTIVE' }] }] };
    const replies = item(state, 'replies');
    assert.equal(replies.state, 'pending');
    assert.match(replies.detail, /alphanumeric sender sends one way/);
    assert.ok(replies.fix);
    assert.equal(compute(state).canReceiveReplies, false);
  });

  test('an active WhatsApp account allows replies', () => {
    assert.equal(compute({ sms: [], whatsapp: { status: 'ACTIVE' } }).canReceiveReplies, true);
  });

  test('an active RCS agent allows replies', () => {
    assert.equal(compute({ sms: [], rcs: { status: 'ACTIVE' } }).canReceiveReplies, true);
  });

  test('a WhatsApp account that is not active does not allow replies', () => {
    assert.equal(compute({ sms: [], whatsapp: { status: 'PENDING_REVIEW' } }).canReceiveReplies, false);
  });

  test('other countries is informational and never blocks', () => {
    for (const state of [noSenderChannels(), activeUsChannels(), { sms: [usMarket({ status: 'ACTION_NEEDED' })] }]) {
      const other = item(state, 'other_countries');
      assert.equal(other.state, 'done');
      assert.match(other.detail, /never blocks/);
    }
  });
});

describe('the sandbox sample', () => {
  test('is marked as sample data and has no sender for the home country', () => {
    const sample = sampleReadiness({ homeCountry: 'US', inheritCompliance: true, now: NOW });
    assert.equal(sample.canSendHome, false);
    const sender = sample.items.find((i) => i.id === 'sender');
    assert.match(sender?.detail ?? '', /Sample data/);
    assert.match(sender?.fix ?? '', /Sandbox sends still work/);
    assert.match(sample.items.find((i) => i.id === 'profile')?.detail ?? '', /Sample data/);
  });
});

describe('the cached service', () => {
  const setup = (sandbox = false) => {
    let ms = START;
    const sent = new FakeSent();
    const config = { homeCountry: 'US', sandbox };
    const templates = createTemplates({ sent, config, now: () => ms });
    const service = createReadinessService({ sent, templates, config, now: () => ms });
    return { sent, service, advance: (by: number) => (ms += by) };
  };

  test('reads once and serves the cache for 60 seconds', async () => {
    const { sent, service, advance } = setup();
    const tenant = tenantRow();
    const first = await service.get(tenant);
    advance(READINESS_TTL_MS - 1);
    const second = await service.get(tenant);
    assert.equal(sent.of('channels').length, 1);
    assert.equal(second, first);
    advance(1);
    await service.get(tenant);
    assert.equal(sent.of('channels').length, 2);
  });

  test('force reads again', async () => {
    const { sent, service } = setup();
    await service.get(tenantRow());
    await service.get(tenantRow(), { force: true });
    assert.equal(sent.of('channels').length, 2);
  });

  test('the cache is per profile and the call carries the profile header', async () => {
    const { sent, service } = setup();
    await service.get(tenantRow({ profileId: 'prof-1' }));
    await service.get(tenantRow({ profileId: 'prof-2' }));
    assert.deepEqual(sent.of('channels').map((c) => c.profileId), ['prof-1', 'prof-2']);
  });

  test('cached() returns null until a read and after the cache expires', async () => {
    const { service, advance } = setup();
    const tenant = tenantRow();
    assert.equal(service.cached(tenant), null);
    await service.get(tenant);
    assert.ok(service.cached(tenant));
    advance(READINESS_TTL_MS);
    assert.equal(service.cached(tenant), null);
  });

  test('forget drops a profile', async () => {
    const { service } = setup();
    const tenant = tenantRow();
    await service.get(tenant);
    service.forget('prof-1');
    assert.equal(service.cached(tenant), null);
  });

  test('concurrent reads of one profile share one Sent call', async () => {
    const { sent, service } = setup();
    const gate = sent.gate('channels');
    const reads = Promise.all([service.get(tenantRow()), service.get(tenantRow())]);
    await gate.entered;
    gate.release();
    const [a, b] = await reads;
    assert.equal(sent.of('channels').length, 1);
    assert.equal(a, b);
  });

  test('a failed read is not cached', async () => {
    const { sent, service } = setup();
    sent.failNext('channels', sentError(500, 'INTERNAL_001', 'down'));
    await assert.rejects(service.get(tenantRow()));
    const ok = await service.get(tenantRow());
    assert.equal(ok.canSendHome, true);
    assert.equal(sent.of('channels').length, 2);
  });

  test('sandbox mode does not call Sent and returns the sample', async () => {
    const { sent, service } = setup(true);
    const readiness = await service.get(tenantRow());
    assert.equal(sent.of('channels').length, 0);
    assert.equal(readiness.canSendHome, false);
    assert.match(readiness.items.find((i) => i.id === 'sender')?.detail ?? '', /Sample data/);
  });

  test('a tenant without a profile cannot be read', async () => {
    const { service } = setup();
    await assert.rejects(service.get(tenantRow({ profileId: null })), /no Sent profile/);
  });
});

describe('the templates item', () => {
  const templatesItem = (templates: ReadinessOptions['templates']) => item(activeUsChannels(), 'templates', { templates });

  test('could not read the templates is pending and says so', () => {
    const result = templatesItem(null);
    assert.equal(result.state, 'pending');
    assert.match(result.detail, /Could not read templates/);
    assert.match(result.fix ?? '', /Templates page/);
  });

  test('no template at all is blocked, with the code, the reason and the fix', () => {
    const result = templatesItem([]);
    assert.equal(result.state, 'blocked');
    assert.equal(result.code, 'CONVERSATION_TEMPLATE_REQUIRED');
    assert.match(result.detail, /no template/);
    assert.match(result.detail, /Free text is blocked outside an open conversation/);
    assert.match(result.fix ?? '', /Create a template on the Templates page/);
  });

  test('one approved template is done', () => {
    const result = templatesItem([{ status: 'APPROVED' }]);
    assert.equal(result.state, 'done');
    assert.match(result.detail, /1 approved template is ready/);
    assert.equal(result.fix, undefined);
    assert.equal(result.code, undefined);
  });

  test('several approved templates are counted', () => {
    assert.match(templatesItem([{ status: 'APPROVED' }, { status: 'APPROVED' }, { status: 'PENDING' }]).detail, /2 approved templates are ready/);
  });

  test('a pending template is pending and explains that Sent decides', () => {
    const result = templatesItem([{ status: 'PENDING' }]);
    assert.equal(result.state, 'pending');
    assert.match(result.detail, /1 template is waiting for review/);
    assert.match(result.detail, /Sent decides approval/);
    assert.match(result.fix ?? '', /No action is needed/);
  });

  test('several pending templates are counted', () => {
    assert.match(templatesItem([{ status: 'PENDING' }, { status: 'PENDING' }]).detail, /2 templates are waiting for review/);
  });

  test('one approved template wins over a pending one', () => {
    assert.equal(templatesItem([{ status: 'PENDING' }, { status: 'APPROVED' }]).state, 'done');
  });

  test('a pending template wins over a rejected one', () => {
    assert.equal(templatesItem([{ status: 'REJECTED' }, { status: 'PENDING' }]).state, 'pending');
  });

  test('only rejected templates are blocked and say that none is approved', () => {
    const result = templatesItem([{ status: 'REJECTED' }]);
    assert.equal(result.state, 'blocked');
    assert.match(result.detail, /No template is approved/);
  });

  test('templates in another status do not count as approved', () => {
    assert.equal(templatesItem([{ status: 'OTHER' }]).state, 'blocked');
  });

  test('the item sits after replies and before other countries', () => {
    const ids = compute(activeUsChannels()).items.map((i) => i.id);
    assert.equal(ids.indexOf('templates'), ids.indexOf('replies') + 1);
    assert.equal(ids.indexOf('other_countries'), ids.length - 1);
  });

  test('it never changes canSendHome or canReceiveReplies', () => {
    for (const templates of [null, [], [{ status: 'APPROVED' as const }], [{ status: 'PENDING' as const }]]) {
      const readiness = compute(activeUsChannels(), { templates });
      assert.equal(readiness.canSendHome, true);
      assert.equal(readiness.canReceiveReplies, true);
      const none = compute(noSenderChannels(), { templates });
      assert.equal(none.canSendHome, false);
    }
  });

  test('it never changes the other items', () => {
    const others = (templates: ReadinessOptions['templates']) => compute(activeUsChannels(), { templates }).items.filter((i) => i.id !== 'templates');
    assert.deepEqual(others(null), others([{ status: 'APPROVED' }]));
  });

  test('the sandbox sample marks it as sample data and does not block', () => {
    const sample = sampleReadiness({ homeCountry: 'US', inheritCompliance: true, now: NOW });
    const result = sample.items.find((i) => i.id === 'templates');
    assert.equal(result?.state, 'pending');
    assert.match(result?.detail ?? '', /Sample data/);
    assert.match(result?.fix ?? '', /sandbox mode off/);
  });
});

describe('the service and the templates', () => {
  const setup = (sandbox = false) => {
    let ms = START;
    const sent = new FakeSent();
    const config = { homeCountry: 'US', sandbox };
    const templates = createTemplates({ sent, config, now: () => ms });
    const service = createReadinessService({ sent, templates, config, now: () => ms });
    return { sent, service, advance: (by: number) => (ms += by) };
  };
  const state = (readiness: { items: ChecklistItem[] }) => readiness.items.find((i) => i.id === 'templates');

  test('a profile with only the system templates is blocked', async () => {
    const { service } = setup();
    assert.equal(state(await service.get(tenantRow()))?.state, 'blocked');
  });

  test('an approved template makes the item done', async () => {
    const { sent, service } = setup();
    sent.seedTemplate('prof-1', 'visit_confirmed', 'Hi {{name}}, your visit is confirmed today.');
    assert.equal(state(await service.get(tenantRow()))?.state, 'done');
  });

  test('the templates are read with the profile header, once per cached readiness', async () => {
    const { sent, service } = setup();
    await service.get(tenantRow());
    await service.get(tenantRow());
    assert.deepEqual(sent.of('listTemplates').map((c) => c.profileId), ['prof-1']);
  });

  test('a failure to read the templates gives a pending item and the checklist still resolves', async () => {
    const { sent, service } = setup();
    sent.failNext('listTemplates', sentError(500, 'INTERNAL_001', 'down'));
    const readiness = await service.get(tenantRow());
    assert.equal(state(readiness)?.state, 'pending');
    assert.match(state(readiness)?.detail ?? '', /Could not read templates/);
    assert.equal(readiness.canSendHome, true);
  });

  test('a thrown non Sent error while reading the templates is handled the same way', async () => {
    const { sent, service } = setup();
    sent.failNext('listTemplates', new Error('socket hang up'));
    assert.equal(state(await service.get(tenantRow()))?.state, 'pending');
  });

  test('a failure of the channels call still fails the read, as before', async () => {
    const { sent, service } = setup();
    sent.failNext('channels', sentError(500, 'INTERNAL_001', 'down'));
    await assert.rejects(service.get(tenantRow()));
  });

  test('a forced read reads the templates again, and so does forget', async () => {
    const { sent, service } = setup();
    await service.get(tenantRow());
    await service.get(tenantRow(), { force: true });
    assert.equal(sent.of('listTemplates').length, 2);
    service.forget('prof-1');
    await service.get(tenantRow());
    assert.equal(sent.of('listTemplates').length, 3);
  });

  test('the sandbox sample makes no templates call', async () => {
    const { sent, service } = setup(true);
    const readiness = await service.get(tenantRow());
    assert.equal(sent.of('listTemplates').length, 0);
    assert.match(state(readiness)?.detail ?? '', /Sample data/);
  });
});

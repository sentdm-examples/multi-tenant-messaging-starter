import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { computeReadiness } from '../src/readiness';
import type { MessageRow } from '../src/store';
import { computeStatus } from '../src/tenants';
import { activeUsChannels } from './helpers';

const READINESS = computeReadiness(activeUsChannels(), {
  homeCountry: 'US',
  inheritCompliance: true,
  now: new Date('2026-03-10T12:00:00.000Z'),
  templates: [],
});

const message = (overrides: Partial<MessageRow> = {}): MessageRow => ({
  id: 'm1',
  tenantId: 't1',
  contactId: null,
  phone: '+15550001111',
  body: 'hi',
  channel: 'sms',
  status: 'failed',
  sentMessageId: 'sm-1',
  reasonCode: 'DELIVERY_003',
  reason: 'No sender',
  price: null,
  createdAt: '2026-03-10T11:00:00.000Z',
  updatedAt: '2026-03-10T11:00:00.000Z',
  ...overrides,
});

describe('computeStatus', () => {
  test('a failure older than the last passing readiness check no longer counts', () => {
    const result = computeStatus(READINESS, [message({ updatedAt: '2026-03-10T10:00:00.000Z' })], 'US', '2026-03-10T10:30:00.000Z');
    assert.equal(result.status, 'ready');
  });

  test('a failure newer than the last passing readiness check flags the tenant', () => {
    const result = computeStatus(READINESS, [message({})], 'US', '2026-03-10T10:00:00.000Z');
    assert.equal(result.status, 'needs_attention');
  });

  test('messages that are no longer failed do not flag even when they keep a sender failure code', () => {
    for (const status of ['queued', 'scheduled', 'sent', 'delivered', 'read', 'cancelled'] as const) {
      const result = computeStatus(READINESS, [message({ status })], 'US', null);
      assert.equal(result.status, 'ready', `${status} should not flag the tenant`);
    }
  });

  test('failed, blocked and filtered messages with a sender failure code flag the tenant', () => {
    for (const status of ['failed', 'blocked', 'filtered'] as const) {
      const result = computeStatus(READINESS, [message({ status })], 'US', null);
      assert.equal(result.status, 'needs_attention', `${status} should flag the tenant`);
    }
  });

  test('a broken sender takes precedence over the recent messages', () => {
    const broken = computeReadiness({ sms: [] }, { homeCountry: 'US', inheritCompliance: true, now: new Date(), templates: [] });
    const result = computeStatus(broken, [message({})], 'US', null);
    assert.equal(result.status, 'needs_attention');
    assert.match(result.detail ?? '', /Add a sender/);
  });
});

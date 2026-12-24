import type { MessageStatus } from '../lib/client/types';
import type { Config } from './config';
import { errorMessage, SENDER_FAILURE_CODES } from './errors';
import { HttpError, json, readText } from './http';
import { MESSAGE_STATUSES } from './messages';
import type { Sent } from './sent';
import { verifyWebhook } from './signature';
import type { Store } from './store';

const UNATTRIBUTED_BODY_LIMIT = 20_000;
const EVENT_RETENTION_MS = 30 * 24 * 60 * 60_000;
const PRUNE_EVERY_MS = 60 * 60_000;

// Sent signs with the v2 `webhook-*` headers or the v1 `x-webhook-*` headers. The two sets are never mixed.
// v2: `webhook-id` is the signed id and the unique event id. v1: `x-webhook-id` is the constant subscription id
// that is signed, and `x-webhook-event-id` is the unique event id used to deduplicate.
export function webhookHeaders(req: Request) {
  const get = (name: string) => req.headers.get(name) ?? '';
  if (req.headers.has('webhook-id')) {
    const id = get('webhook-id');
    return { signedId: id, eventId: id, timestamp: get('webhook-timestamp'), signature: get('webhook-signature') };
  }
  return { signedId: get('x-webhook-id'), eventId: get('x-webhook-event-id'), timestamp: get('x-webhook-timestamp'), signature: get('x-webhook-signature') };
}

interface MessagePayload {
  message_id?: unknown;
  message_status?: unknown;
  channel?: unknown;
  reason_code?: unknown;
  reason?: unknown;
  account_id?: unknown;
}

const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null);

// Postgres text columns refuse NUL characters, so every payload string is stripped of them before
// anything is stored. One odd webhook value must not turn into a permanent 500 retry loop.
function stripNul(value: unknown): unknown {
  if (typeof value === 'string') return value.includes('\0') ? value.replaceAll('\0', '') : value;
  if (Array.isArray(value)) return value.map(stripNul);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, stripNul(item)]));
  }
  return value;
}

export interface WebhookDeps {
  store: Store;
  sent: Sent;
  config: Pick<Config, 'webhookSecret'>;
  now: () => number;
  // Called after a message of a tenant failed for lack of a working sender.
  afterSenderFailure?: (tenantId: string) => Promise<void>;
}

export function createWebhook(deps: WebhookDeps): (req: Request) => Promise<Response> {
  const { store, sent, config, now, afterSenderFailure } = deps;
  let prunedAt = 0;

  async function pruneOccasionally() {
    if (now() - prunedAt < PRUNE_EVERY_MS) return;
    prunedAt = now();
    await store.pruneEvents(new Date(now() - EVENT_RETENTION_MS)).catch((err) => console.error(`Pruning webhook events failed: ${errorMessage(err)}`));
  }

  async function process(raw: string, eventId: string, event: { field?: unknown; event?: unknown; payload?: MessagePayload | null }): Promise<Response> {
    if (event.field !== 'message' || typeof event.event !== 'string' || event.event === 'message.received') {
      // This starter sends only. Inbound messages and other fields are acknowledged and ignored.
      return json({ received: true });
    }
    const payload = event.payload ?? {};
    const profileId = text(payload.account_id);
    const tenant = profileId ? await store.getTenantByProfile(profileId) : undefined;
    if (!tenant) {
      await store.storeUnattributed({ eventId, profileId, event: event.event, body: raw.slice(0, UNATTRIBUTED_BODY_LIMIT) }, new Date(now()));
      return json({ received: true, ignored: true });
    }

    const status = (text(event.event.slice('message.'.length)) ?? text(payload.message_status)?.toLowerCase()) as MessageStatus | null;
    const messageId = text(payload.message_id);
    if (!messageId || !status || !MESSAGE_STATUSES.includes(status)) return json({ received: true });

    const reasonCode = text(payload.reason_code);
    const result = await store.applyStatus(
      tenant.id,
      messageId,
      { status, channel: text(payload.channel), reasonCode, reason: text(payload.reason) },
      new Date(now()),
    );

    if (result === 'applied' && status === 'delivered' && profileId) {
      try {
        const { price } = await sent.forProfile(profileId).retrieveMessage(messageId);
        if (price !== null) await store.setPrice(tenant.id, messageId, price);
      } catch (err) {
        console.error(`Could not read the price of message ${messageId}: ${errorMessage(err)}`);
      }
    }
    if (result === 'applied' && reasonCode && SENDER_FAILURE_CODES.includes(reasonCode) && afterSenderFailure) {
      await afterSenderFailure(tenant.id).catch((err) => console.error(`Could not update the tenant status: ${errorMessage(err)}`));
    }
    return json({ received: true });
  }

  return async (req) => {
    if (!config.webhookSecret) {
      return json({ error: 'SENT_DM_WEBHOOK_SECRET is not configured, so webhooks cannot be verified.' }, 503);
    }
    let raw: string;
    try {
      raw = await readText(req);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      throw err;
    }
    const { signedId, eventId, timestamp, signature } = webhookHeaders(req);
    const verified = verifyWebhook(Buffer.from(raw, 'utf8'), { id: signedId, timestamp, signature }, config.webhookSecret, now() / 1000);
    if (!verified || !eventId) return json({ error: 'Invalid webhook signature' }, 401);

    let event: { field?: unknown; event?: unknown; payload?: MessagePayload | null };
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      event = stripNul(parsed) as { field?: unknown; event?: unknown; payload?: MessagePayload | null };
    } catch {
      return json({ error: 'The webhook body is not valid JSON.' }, 400);
    }

    if (!(await store.claimEvent(eventId, new Date(now())))) return json({ received: true, duplicate: true });

    try {
      const response = await process(raw, eventId, event);
      await pruneOccasionally();
      return response;
    } catch (err) {
      await store.releaseEvent(eventId).catch((releaseErr) => console.error(`Could not release event ${eventId}: ${errorMessage(releaseErr)}`));
      console.error(`Webhook ${eventId} failed: ${errorMessage(err)}`);
      return json({ error: 'The event could not be processed. It can be delivered again.' }, 500);
    }
  };
}

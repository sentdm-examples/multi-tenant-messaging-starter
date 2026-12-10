import { randomUUID } from 'node:crypto';
import type { ContactView, MessagePage, MessageStatus, MessageView, SendResult, UsageDay, UsageReport, UsageTotals } from '../lib/client/types';
import type { Config } from './config';
import { ApiError, errorMessage, explainReasonCode, explainSentError, SENDER_FAILURE_CODES } from './errors';
import { renderTemplate, valueProblem } from '../lib/client/template-draft';
import type { Sent, SendTemplate } from './sent';
import type { ContactRow, MessageCursor, MessageRow, Store, TenantRow } from './store';
import type { TemplateService } from './templates';

export const E164 = /^\+[1-9]\d{6,14}$/;
export const MESSAGE_STATUSES: readonly MessageStatus[] = ['queued', 'scheduled', 'sent', 'delivered', 'read', 'failed', 'blocked', 'filtered', 'cancelled'];
export const DEFAULT_PAGE = 25;
export const MAX_PAGE = 100;
export const DEFAULT_USAGE_DAYS = 30;
export const MAX_USAGE_DAYS = 90;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const SEND_CONCURRENCY = 5;

// True for C0 control characters and DEL. A newline is allowed when `allowNewline` is set.
export function hasControlCharacter(value: string, allowNewline = false): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if ((code < 0x20 && !(allowNewline && code === 0x0a)) || code === 0x7f) return true;
  }
  return false;
}

export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export const emptyTotals = (): UsageTotals => ({ sent: 0, delivered: 0, failed: 0, price: 0 });

// Prices are decimal amounts, so the sum is rounded to hide binary floating point noise.
const roundPrice = (value: number) => Math.round(value * 1e6) / 1e6;

export function addTotals(a: UsageTotals, b: UsageTotals): UsageTotals {
  return { sent: a.sent + b.sent, delivered: a.delivered + b.delivered, failed: a.failed + b.failed, price: roundPrice(a.price + b.price) };
}

// Every day from `days - 1` days ago to today, with zeros where the store has no rows.
export function fillDays(rows: UsageDay[], today: string, days: number): UsageDay[] {
  const byDay = new Map(rows.map((row) => [row.day, row]));
  const end = Date.parse(`${today}T00:00:00Z`);
  const out: UsageDay[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const day = utcDay(end - i * DAY_MS);
    out.push(byDay.get(day) ?? { day, ...emptyTotals() });
  }
  return out;
}

export const firstUsageDay = (nowMs: number, days: number) => utcDay(nowMs - (days - 1) * DAY_MS);

export function encodeCursor(cursor: MessageCursor): string {
  return Buffer.from(JSON.stringify({ c: cursor.createdAt, i: cursor.id })).toString('base64url');
}

export function decodeCursor(value: string): MessageCursor {
  const invalid = () => new ApiError(400, 'The cursor is not valid. Start again from the first page.', { code: 'bad_cursor' });
  if (!/^[A-Za-z0-9_-]{1,300}$/.test(value)) throw invalid();
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    const { c, i } = (parsed ?? {}) as { c?: unknown; i?: unknown };
    if (typeof c !== 'string' || typeof i !== 'string' || Number.isNaN(Date.parse(c)) || !i) throw invalid();
    return { createdAt: c, id: i };
  } catch (err) {
    throw err instanceof ApiError ? err : invalid();
  }
}

export const contactView = (row: ContactRow): ContactView => ({ id: row.id, name: row.name, phone: row.phone, createdAt: row.createdAt });

export function messageView(row: MessageRow, contactName: string | null): MessageView {
  return {
    id: row.id,
    phone: row.phone,
    contactName,
    body: row.body,
    channel: row.channel,
    status: row.status,
    reasonCode: row.reasonCode,
    reason: row.reason,
    fix: explainReasonCode(row.reasonCode),
    price: row.price,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

type SendContent = { text: string } | { template: SendTemplate };

interface Prepared {
  content: SendContent;
  // The text that is stored with each message before Sent answers.
  body: string;
  recipients: { phone: string; contactId: string | null }[];
  skipped: SendResult['skipped'];
}

const MAX_TEMPLATE_ID = 100;
const MAX_PARAMETERS = 20;

export interface MessageDeps {
  store: Store;
  sent: Sent;
  templates: Pick<TemplateService, 'find'>;
  config: Pick<Config, 'sendsPerHourPerTenant' | 'maxRecipients' | 'maxTextLength'>;
  now: () => number;
  random?: () => string;
  // Called after a send in which a message failed for lack of a working sender.
  afterSenderFailure?: (tenantId: string) => Promise<void>;
}

export interface MessageService {
  send(tenant: TenantRow, input: Record<string, unknown>): Promise<SendResult>;
  page(tenantId: string, query: URLSearchParams): Promise<MessagePage>;
  usage(tenantId: string, days: number): Promise<UsageReport>;
  views(tenantId: string, rows: MessageRow[]): Promise<MessageView[]>;
}

function parseParameters(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new ApiError(400, 'parameters must be an object with a text value for each variable.');
  const entries = Object.entries(value);
  if (entries.length > MAX_PARAMETERS) throw new ApiError(400, `parameters can hold at most ${MAX_PARAMETERS} values.`);
  const problem = entries.map(([name, item]) => (typeof item === 'string' ? null : `The value for ${name.slice(0, 40)} must be text.`)).find(Boolean);
  if (problem) throw new ApiError(400, problem);
  return Object.fromEntries(entries as [string, string][]);
}

function parseText(value: unknown, max: number): string {
  if (typeof value !== 'string') throw new ApiError(400, 'Write the text to send.');
  const text = value.replace(/\r\n/g, '\n').trim();
  if (text.length === 0) throw new ApiError(400, 'Write the text to send.');
  if (text.length > max) throw new ApiError(400, `The text is ${text.length} characters. The limit is ${max}.`);
  if (hasControlCharacter(text, true)) throw new ApiError(400, 'The text contains control characters. Remove them and try again.');
  return text;
}

function stringList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) throw new ApiError(400, `${field} must be a list of strings.`);
  return value as string[];
}

export function parseDays(value: string | null): number {
  if (value === null || value === '') return DEFAULT_USAGE_DAYS;
  const days = Number(value);
  if (!/^\d+$/.test(value) || days < 1 || days > MAX_USAGE_DAYS) throw new ApiError(400, `days must be a whole number from 1 to ${MAX_USAGE_DAYS}.`);
  return days;
}

export function createMessages(deps: MessageDeps): MessageService {
  const { store, sent, templates, config, now, afterSenderFailure } = deps;
  const newId = deps.random ?? randomUUID;
  const date = () => new Date(now());
  // One send at a time per tenant for the check and the inserts, so the hourly limit holds under concurrency.
  const locks = new Map<string, Promise<unknown>>();

  async function serialized<T>(tenantId: string, work: () => Promise<T>): Promise<T> {
    const previous = locks.get(tenantId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(work);
    locks.set(tenantId, run);
    try {
      return await run;
    } finally {
      if (locks.get(tenantId) === run) locks.delete(tenantId);
    }
  }

  async function views(tenantId: string, rows: MessageRow[]): Promise<MessageView[]> {
    const ids = [...new Set(rows.flatMap((row) => (row.contactId ? [row.contactId] : [])))];
    const names = new Map((ids.length > 0 ? await store.getContacts(tenantId, ids) : []).map((c) => [c.id, c.name]));
    return rows.map((row) => messageView(row, row.contactId ? (names.get(row.contactId) ?? null) : null));
  }

  async function resolveRecipients(tenantId: string, input: Record<string, unknown>) {
    const contactIds = [...new Set(stringList(input.contactIds, 'contactIds'))];
    const phones = stringList(input.phones, 'phones').map((p) => p.trim());
    if (contactIds.length === 0 && phones.length === 0) throw new ApiError(400, 'Choose at least one contact or enter a phone number.');
    for (const phone of phones) {
      if (!E164.test(phone)) throw new ApiError(400, `${phone.slice(0, 40) || 'An empty value'} is not a valid phone number. Use the international format, for example +15550100123.`);
    }
    if (contactIds.length > config.maxRecipients || new Set(phones).size > config.maxRecipients) {
      throw new ApiError(400, `A send can have at most ${config.maxRecipients} recipients.`);
    }
    const contacts = contactIds.length > 0 ? await store.getContacts(tenantId, contactIds) : [];
    if (contacts.length !== contactIds.length) throw new ApiError(404, 'Contact not found.');

    const recipients = new Map<string, { phone: string; contactId: string | null }>();
    const skipped: SendResult['skipped'] = [];
    const add = (phone: string, contactId: string | null) => {
      if (recipients.has(phone)) skipped.push({ phone, reason: 'Listed more than once, so it was sent once.' });
      else recipients.set(phone, { phone, contactId });
    };
    for (const id of contactIds) {
      const contact = contacts.find((c) => c.id === id);
      if (contact) add(contact.phone, contact.id);
    }
    for (const phone of phones) add(phone, null);
    if (recipients.size > config.maxRecipients) throw new ApiError(400, `A send can have at most ${config.maxRecipients} recipients. This one has ${recipients.size}.`);
    return { recipients: [...recipients.values()], skipped };
  }

  async function reserve(tenant: TenantRow, recipients: { phone: string; contactId: string | null }[], text: string): Promise<MessageRow[]> {
    return serialized(tenant.id, async () => {
      const used = await store.countMessagesSince(tenant.id, new Date(now() - HOUR_MS).toISOString());
      if (used + recipients.length > config.sendsPerHourPerTenant) {
        throw new ApiError(429, `This account can send ${config.sendsPerHourPerTenant} messages per hour. ${used} were sent in the last hour and this request has ${recipients.length}.`, {
          code: 'rate_limited',
          fix: 'Send fewer messages now, or wait until earlier messages leave the one hour window.',
        });
      }
      const rows: MessageRow[] = [];
      for (const { phone, contactId } of recipients) {
        rows.push(await store.createMessage({ id: newId(), tenantId: tenant.id, contactId, phone, body: text }, date()));
      }
      return rows;
    });
  }

  // What a send says: free text, or a template with its values. Everything is checked before anything is stored.
  async function prepare(tenantId: string, profileId: string, input: Record<string, unknown>): Promise<Prepared> {
    const hasText = input.text !== undefined && input.text !== null;
    const hasTemplate = input.templateId !== undefined && input.templateId !== null;
    if (hasText && hasTemplate) throw new ApiError(400, 'Send either text or a template, not both.');
    if (!hasTemplate) {
      if (input.parameters !== undefined && input.parameters !== null) throw new ApiError(400, 'Values only apply when a template is chosen.');
      const text = parseText(input.text, config.maxTextLength);
      return { content: { text }, body: text, ...(await resolveRecipients(tenantId, input)) };
    }

    const templateId = input.templateId;
    if (typeof templateId !== 'string' || templateId === '' || templateId.length > MAX_TEMPLATE_ID) throw new ApiError(400, 'Choose a template to send.');
    const supplied = parseParameters(input.parameters);
    const resolved = await resolveRecipients(tenantId, input);

    // A template of another tenant is not in this tenant's list, so it is a 404 like an unknown id.
    const template = await templates.find(profileId, templateId);
    if (!template) throw new ApiError(404, 'Template not found.');
    if (template.status !== 'APPROVED') {
      const state = template.status === 'PENDING' ? 'still waiting for review' : template.status === 'REJECTED' ? 'rejected' : 'not approved';
      throw new ApiError(409, `The template ${template.name} is ${state}, so it cannot be sent yet. Only approved templates can be sent.`, {
        code: 'template_not_approved',
        fix: template.status === 'PENDING' ? 'Wait until the review finishes. The Templates page shows the status.' : 'Create a corrected template on the Templates page, or choose an approved one.',
      });
    }
    const unknown = Object.keys(supplied).find((name) => !template.variables.includes(name));
    if (unknown !== undefined) throw new ApiError(400, `The template ${template.name} has no variable named ${unknown.slice(0, 40)}.`);
    const missing = template.variables.filter((name) => !Object.hasOwn(supplied, name));
    if (missing.length > 0) throw new ApiError(400, `Fill in every variable. Missing: ${missing.join(', ')}.`);
    for (const name of template.variables) {
      const problem = valueProblem(name, supplied[name]);
      if (problem) throw new ApiError(400, problem);
    }
    const parameters = Object.fromEntries(template.variables.map((name) => [name, supplied[name] as string]));
    // The local render is stored first. The text Sent renders replaces it once Sent answers.
    const body = template.body === '' ? `Template ${template.name}` : renderTemplate(template.body, parameters);
    return { content: { template: { name: template.name, parameters } }, body, ...resolved };
  }

  async function deliver(tenant: TenantRow, profileId: string, row: MessageRow, content: SendContent): Promise<MessageRow> {
    try {
      const { messageId, body } = await sent.forProfile(profileId).send({ to: row.phone, ...content, idempotencyKey: `tenant-${tenant.id}-msg-${row.id}` });
      try {
        const saved = await store.setMessageSent(tenant.id, row.id, messageId, date(), 'template' in content && body ? body : undefined);
        // A delivered event that arrived before the Sent id was known is applied by
        // setMessageSent, and no price was read for it. Read it now so the usage
        // price reflects the delivery without waiting for the backfill pass.
        if (saved.status === 'delivered' && saved.price === null) {
          try {
            const { price } = await sent.forProfile(profileId).retrieveMessage(messageId);
            if (price !== null) await store.setPrice(tenant.id, messageId, price);
          } catch (err) {
            console.error(`Could not read the price of message ${row.id}: ${errorMessage(err)}`);
          }
        }
        return saved;
      } catch (err) {
        console.error(`Could not save the Sent id for message ${row.id}: ${errorMessage(err)}`);
        return row;
      }
    } catch (err) {
      const explained = explainSentError(err);
      if (!explained) console.error(`Send failed for message ${row.id}: ${errorMessage(err)}`);
      const reason = explained?.message ?? 'The message could not be sent. Try again in a moment.';
      await store.failMessage(tenant.id, row.id, explained?.code ?? null, reason, date());
      return (await store.getMessage(tenant.id, row.id)) ?? row;
    }
  }

  async function runPool<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
    const results: R[] = new Array(items.length);
    let next = 0;
    const worker = async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await work(items[index] as T);
      }
    };
    await Promise.all(Array.from({ length: Math.min(SEND_CONCURRENCY, items.length) }, worker));
    return results;
  }

  return {
    views,

    async send(tenant, input) {
      const profileId = tenant.profileId;
      if (!profileId || tenant.status === 'failed') {
        throw new ApiError(409, 'Sending is not available yet. The platform operator has to finish setting up this account.', { code: 'not_provisioned' });
      }
      const { content, body, recipients, skipped } = await prepare(tenant.id, profileId, input);
      const rows = await reserve(tenant, recipients, body);
      const delivered = await runPool(rows, (row) => deliver(tenant, profileId, row, content));

      if (delivered.some((row) => row.status === 'failed' && row.reasonCode && SENDER_FAILURE_CODES.includes(row.reasonCode)) && afterSenderFailure) {
        await afterSenderFailure(tenant.id).catch((err) => console.error(`Could not update the tenant status: ${errorMessage(err)}`));
      }
      return { accepted: delivered.filter((row) => row.status !== 'failed').length, messages: await views(tenant.id, delivered), skipped };
    },

    async page(tenantId, query) {
      const rawLimit = query.get('limit');
      const limit = rawLimit === null || rawLimit === '' ? DEFAULT_PAGE : Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) throw new ApiError(400, `limit must be a whole number from 1 to ${MAX_PAGE}.`);
      const status = query.get('status') || undefined;
      if (status !== undefined && !MESSAGE_STATUSES.includes(status as MessageStatus)) throw new ApiError(400, `status must be one of ${MESSAGE_STATUSES.join(', ')}.`);
      const rawCursor = query.get('cursor');
      const cursor = rawCursor ? decodeCursor(rawCursor) : undefined;

      const rows = await store.listMessages(tenantId, { limit: limit + 1, cursor, status: status as MessageStatus | undefined });
      const pageRows = rows.slice(0, limit);
      const last = pageRows[pageRows.length - 1];
      const nextCursor = rows.length > limit && last ? encodeCursor({ createdAt: last.createdAt, id: last.id }) : null;
      return { items: await views(tenantId, pageRows), nextCursor };
    },

    async usage(tenantId, days) {
      const today = utcDay(now());
      const filled = fillDays(await store.usageByDay(tenantId, firstUsageDay(now(), days), today), today, days);
      return { days: filled, totals: filled.reduce((sum, day) => addTotals(sum, day), emptyTotals()) };
    },
  };
}

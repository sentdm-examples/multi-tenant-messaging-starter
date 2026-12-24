import type { BillingMode, MessageStatus, ProfileOrigin, TenantStatus, UsageDay, UsageTotals } from '../lib/client/types';
import type { Config } from './config';

export class DuplicateError extends Error {
  constructor(readonly field: 'name' | 'short_name' | 'email' | 'phone' | 'profile') {
    super(`duplicate ${field}`);
  }
}

export interface TenantRow {
  id: string;
  name: string;
  shortName: string;
  profileId: string | null;
  status: TenantStatus;
  failureReason: string | null;
  inheritCompliance: boolean;
  usNumber: boolean;
  // 'created' when the app made the Sent profile, 'linked' when it was already there. A linked profile is never deleted at Sent.
  profileOrigin: ProfileOrigin;
  billing: BillingMode;
  createAttempts: number;
  createdAt: string;
  updatedAt: string;
}

export interface UserRow {
  id: string;
  tenantId: string;
  email: string;
  passwordHash: string;
  createdAt: string;
}

export interface ContactRow {
  id: string;
  tenantId: string;
  name: string;
  phone: string;
  createdAt: string;
}

export interface MessageRow {
  id: string;
  tenantId: string;
  contactId: string | null;
  phone: string;
  body: string;
  channel: string | null;
  status: MessageStatus;
  sentMessageId: string | null;
  reasonCode: string | null;
  reason: string | null;
  price: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface NewTenant {
  id: string;
  name: string;
  shortName: string;
  inheritCompliance: boolean;
  usNumber: boolean;
  billing: BillingMode;
  // The Sent profile the tenant starts with. Absent for a tenant whose profile is created afterwards.
  profileId?: string;
  // Defaults to 'created'. 'linked' goes with a profileId of a profile that already existed at Sent.
  profileOrigin?: ProfileOrigin;
  owner: { id: string; email: string; passwordHash: string };
}

export interface NewMessage {
  id: string;
  tenantId: string;
  contactId: string | null;
  phone: string;
  body: string;
}

export interface StatusUpdate {
  status: MessageStatus;
  channel?: string | null;
  reasonCode?: string | null;
  reason?: string | null;
}

export interface MessageCursor {
  createdAt: string;
  id: string;
}

export interface UnattributedEvent {
  eventId: string;
  profileId: string | null;
  event: string;
  body: string;
}

export interface Store {
  // Tenants. createTenant inserts the tenant and its owner in one transaction and throws DuplicateError
  // for a taken name, short name (compared case and space insensitively), owner email or profile id.
  createTenant(input: NewTenant, now: Date): Promise<TenantRow>;
  getTenant(id: string): Promise<TenantRow | undefined>;
  getTenantByProfile(profileId: string): Promise<TenantRow | undefined>;
  listTenants(): Promise<TenantRow[]>;
  setTenantProfile(id: string, profileId: string, now: Date): Promise<void>;
  setTenantStatus(id: string, status: TenantStatus, failureReason: string | null, now: Date): Promise<void>;
  nextCreateAttempt(id: string): Promise<number>;
  deleteTenant(id: string): Promise<void>;

  // Users.
  getUser(id: string): Promise<UserRow | undefined>;
  getUserByEmail(email: string): Promise<UserRow | undefined>;
  listUsers(tenantId: string): Promise<UserRow[]>;
  // The email of the earliest user of every tenant, which is its owner.
  listOwners(): Promise<Map<string, string>>;
  setPasswordHash(userId: string, passwordHash: string): Promise<void>;

  // Contacts, always scoped by tenant. createContact throws DuplicateError('phone').
  listContacts(tenantId: string): Promise<ContactRow[]>;
  getContacts(tenantId: string, ids: string[]): Promise<ContactRow[]>;
  createContact(input: { id: string; tenantId: string; name: string; phone: string }, now: Date): Promise<ContactRow>;
  deleteContact(tenantId: string, id: string): Promise<boolean>;

  // Messages, always scoped by tenant.
  createMessage(input: NewMessage, now: Date): Promise<MessageRow>;
  // Counts the messages in the window and inserts all of them in one transaction, serialized per tenant.
  // Returns the new rows when they all fit under the limit, otherwise the count already in the window.
  reserveMessages(tenantId: string, sinceIso: string, limit: number, inputs: NewMessage[], now: Date): Promise<{ rows: MessageRow[] } | { used: number }>;
  getMessage(tenantId: string, id: string): Promise<MessageRow | undefined>;
  // Saves the Sent message id, then applies any status that arrived before the id was known.
  // A body replaces the stored text, which a template send does with the text Sent rendered.
  setMessageSent(tenantId: string, id: string, sentMessageId: string, now: Date, body?: string): Promise<MessageRow>;
  failMessage(tenantId: string, id: string, reasonCode: string | null, reason: string, now: Date): Promise<void>;
  // 'applied' when a row was found (even if the guard kept the old status), 'pending' when the id is not known yet.
  applyStatus(tenantId: string, sentMessageId: string, update: StatusUpdate, now: Date): Promise<'applied' | 'pending'>;
  setPrice(tenantId: string, sentMessageId: string, price: number): Promise<void>;
  // Delivered messages whose price is still unknown, oldest first. Used by the price backfill.
  // A message that reached 'read' counts too: it also passed through delivery and needs its price.
  listUnpricedDelivered(limit: number, olderThan: Date): Promise<MessageRow[]>;
  listMessages(tenantId: string, query: { limit: number; cursor?: MessageCursor; status?: MessageStatus }): Promise<MessageRow[]>;
  recentMessages(tenantId: string, limit: number): Promise<MessageRow[]>;
  countMessagesSince(tenantId: string, sinceIso: string): Promise<number>;

  // Usage per UTC day. Only days that have rows are returned, the caller fills the gaps.
  usageByDay(tenantId: string, fromDay: string, toDay: string): Promise<UsageDay[]>;
  usageTotals(fromDay: string, tenantId?: string): Promise<Map<string, UsageTotals>>;

  // Webhook events.
  claimEvent(eventId: string, now: Date): Promise<boolean>;
  releaseEvent(eventId: string): Promise<void>;
  storeUnattributed(event: UnattributedEvent, now: Date): Promise<void>;
  pruneEvents(olderThan: Date): Promise<void>;

  close(): Promise<void>;
}

export const FINAL_STATUSES: readonly MessageStatus[] = ['delivered', 'read', 'failed', 'blocked', 'filtered', 'cancelled'];

export const isUniqueViolation = (err: unknown) =>
  err instanceof Error && (err.message.includes('UNIQUE') || (err as { code?: string }).code === '23505');

export async function openStore(config: Pick<Config, 'databaseUrl' | 'databasePath'>): Promise<Store> {
  if (config.databaseUrl) {
    const { PostgresStore } = await import('./postgres-store');
    return PostgresStore.connect(config.databaseUrl);
  }
  const { SqliteStore } = await import('./sqlite-store');
  return new SqliteStore(config.databasePath);
}

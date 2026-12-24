import type { MessageStatus, TenantStatus, UsageDay, UsageTotals } from '../lib/client/types';
import {
  type ContactRow,
  DuplicateError,
  type MessageCursor,
  type MessageRow,
  type NewMessage,
  type NewTenant,
  type StatusUpdate,
  type Store,
  type TenantRow,
  type UnattributedEvent,
  type UserRow,
  isUniqueViolation,
} from './store';

// One implementation of the Store interface for both databases. The SQL is the common subset of SQLite
// and Postgres, written with `?` placeholders. Each backend only supplies the connection, the transaction
// handling and the schema, so the two cannot drift apart.

export interface Db {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
  // Returns the number of rows changed.
  run(sql: string, params?: unknown[]): Promise<number>;
}

export interface Tx extends Db {
  // Serializes transactions that name the same key until this one ends. SQLite runs transactions one at a time already.
  lock(key: string): Promise<void>;
}

export interface Backend extends Db {
  transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export const EVENT_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const UNATTRIBUTED_KEEP = 500;
export const UNATTRIBUTED_BODY_CHARS = 20_000;

// Columns added after the first release. CREATE TABLE IF NOT EXISTS leaves an older table as it is, so each column
// is added to an existing table here. Both statements are safe to run again. SQLite has no IF NOT EXISTS for a column,
// so its store reads PRAGMA table_info first and runs the plain ALTER only when the column is missing.
export const US_NUMBER_COLUMN = { table: 'tenants', name: 'us_number', definition: 'INTEGER NOT NULL DEFAULT 0' } as const;
// Whether the app created the tenant's Sent profile or linked one that already existed. An old row was created by the app.
export const PROFILE_ORIGIN_COLUMN = { table: 'tenants', name: 'profile_origin', definition: "TEXT NOT NULL DEFAULT 'created'" } as const;
// The time of the last readiness check that passed. Null until the first successful check.
export const READY_SINCE_COLUMN = { table: 'tenants', name: 'ready_since', definition: 'TEXT' } as const;

export const COLUMN_UPGRADES = [US_NUMBER_COLUMN, PROFILE_ORIGIN_COLUMN, READY_SINCE_COLUMN] as const;

export const postgresUpgrades = (): string[] =>
  COLUMN_UPGRADES.map(({ table, name, definition }) => `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${name} ${definition}`);

export type Dialect = 'sqlite' | 'postgres';

export function schemaStatements(dialect: Dialect): string[] {
  const pg = dialect === 'postgres';
  // Byte order comparison keeps ISO timestamps and ids sorting the same way on both databases.
  const text = pg ? 'TEXT COLLATE "C"' : 'TEXT';
  return [
    `CREATE TABLE IF NOT EXISTS tenants (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      name_key TEXT NOT NULL UNIQUE,
      short_name TEXT NOT NULL,
      short_name_key TEXT NOT NULL UNIQUE,
      profile_id TEXT UNIQUE,
      status TEXT NOT NULL,
      failure_reason TEXT,
      ready_since TEXT,
      inherit_compliance INTEGER NOT NULL,
      us_number INTEGER NOT NULL DEFAULT 0,
      profile_origin TEXT NOT NULL DEFAULT 'created',
      billing TEXT NOT NULL,
      create_attempts INTEGER NOT NULL DEFAULT 0,
      created_at ${text} NOT NULL,
      updated_at ${text} NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS tenant_users (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL REFERENCES tenants (id),
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at ${text} NOT NULL
    )`,
    'CREATE INDEX IF NOT EXISTS tenant_users_tenant ON tenant_users (tenant_id)',
    `CREATE TABLE IF NOT EXISTS contacts (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL REFERENCES tenants (id),
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      created_at ${text} NOT NULL,
      UNIQUE (tenant_id, phone)
    )`,
    `CREATE TABLE IF NOT EXISTS messages (
      id ${text} PRIMARY KEY,
      tenant_id TEXT NOT NULL REFERENCES tenants (id),
      contact_id TEXT,
      phone TEXT NOT NULL,
      body TEXT NOT NULL,
      channel TEXT,
      status TEXT NOT NULL,
      sent_message_id TEXT UNIQUE,
      reason_code TEXT,
      reason TEXT,
      price DOUBLE PRECISION,
      created_at ${text} NOT NULL,
      updated_at ${text} NOT NULL
    )`,
    'CREATE INDEX IF NOT EXISTS messages_tenant_log ON messages (tenant_id, created_at DESC, id DESC)',
    'CREATE INDEX IF NOT EXISTS messages_sent_id ON messages (sent_message_id)',
    'CREATE INDEX IF NOT EXISTS messages_usage ON messages (created_at, tenant_id)',
    'CREATE TABLE IF NOT EXISTS seen_events (event_id TEXT PRIMARY KEY, seen_at TEXT NOT NULL)',
    `CREATE TABLE IF NOT EXISTS unattributed_events (
      id ${pg ? 'BIGSERIAL' : 'INTEGER'} PRIMARY KEY${pg ? '' : ' AUTOINCREMENT'},
      event_id TEXT NOT NULL,
      profile_id TEXT,
      event TEXT NOT NULL,
      received_at TEXT NOT NULL,
      body TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS pending_status (
      sent_message_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      status TEXT NOT NULL,
      channel TEXT,
      reason_code TEXT,
      reason TEXT,
      updated_at TEXT NOT NULL
    )`,
  ];
}

export const normalizeKey = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase();

interface TenantDb {
  id: string;
  name: string;
  short_name: string;
  profile_id: string | null;
  status: TenantStatus;
  failure_reason: string | null;
  ready_since: string | null;
  inherit_compliance: number;
  us_number: number;
  profile_origin: string;
  billing: TenantRow['billing'];
  create_attempts: number;
  created_at: string;
  updated_at: string;
}

interface UserDb {
  id: string;
  tenant_id: string;
  email: string;
  password_hash: string;
  created_at: string;
}

interface ContactDb {
  id: string;
  tenant_id: string;
  name: string;
  phone: string;
  created_at: string;
}

interface MessageDb {
  id: string;
  tenant_id: string;
  contact_id: string | null;
  phone: string;
  body: string;
  channel: string | null;
  status: MessageStatus;
  sent_message_id: string | null;
  reason_code: string | null;
  reason: string | null;
  price: number | string | null;
  created_at: string;
  updated_at: string;
}

interface UsageDb {
  sent: number | string;
  delivered: number | string;
  failed: number | string;
  price: number | string;
}

const toTenant = (r: TenantDb): TenantRow => ({
  id: r.id,
  name: r.name,
  shortName: r.short_name,
  profileId: r.profile_id,
  status: r.status,
  failureReason: r.failure_reason,
  readySince: r.ready_since,
  inheritCompliance: Number(r.inherit_compliance) === 1,
  usNumber: Number(r.us_number) === 1,
  // Anything but the word created reads as linked. A value nobody recognizes must never lead to a delete at Sent.
  profileOrigin: r.profile_origin === 'created' ? 'created' : 'linked',
  billing: r.billing,
  createAttempts: Number(r.create_attempts),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toUser = (r: UserDb): UserRow => ({ id: r.id, tenantId: r.tenant_id, email: r.email, passwordHash: r.password_hash, createdAt: r.created_at });

const toContact = (r: ContactDb): ContactRow => ({ id: r.id, tenantId: r.tenant_id, name: r.name, phone: r.phone, createdAt: r.created_at });

const toMessage = (r: MessageDb): MessageRow => ({
  id: r.id,
  tenantId: r.tenant_id,
  contactId: r.contact_id,
  phone: r.phone,
  body: r.body,
  channel: r.channel,
  status: r.status,
  sentMessageId: r.sent_message_id,
  reasonCode: r.reason_code,
  reason: r.reason,
  price: r.price === null ? null : Number(r.price),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

// Sums of floating point prices pick up binary noise, so they are rounded to micro units.
const money = (value: number | string) => Math.round(Number(value) * 1e6) / 1e6;

const toUsage = (r: UsageDb): UsageTotals => ({ sent: Number(r.sent), delivered: Number(r.delivered), failed: Number(r.failed), price: money(r.price) });

const USAGE_COLUMNS = `
  SUM(CASE WHEN sent_message_id IS NOT NULL THEN 1 ELSE 0 END) AS sent,
  SUM(CASE WHEN status IN ('delivered', 'read') THEN 1 ELSE 0 END) AS delivered,
  SUM(CASE WHEN status IN ('failed', 'blocked', 'filtered') THEN 1 ELSE 0 END) AS failed,
  COALESCE(SUM(price), 0) AS price`;

// Statuses only move forward. queued, scheduled and sent never replace a later state, delivered and read are final
// against everything except read, and a terminal failure may still be followed by delivered (a route can fall back).
const statusGuard = (status: string) => {
  if (status === 'read') return '';
  if (status === 'queued' || status === 'scheduled') return " AND status IN ('queued', 'scheduled')";
  if (status === 'sent') return " AND status IN ('queued', 'scheduled', 'sent')";
  return " AND status NOT IN ('delivered', 'read')";
};

const duplicateField = (err: unknown): DuplicateError['field'] | undefined => {
  if (!isUniqueViolation(err)) return undefined;
  const detail = `${(err as Error).message} ${(err as { constraint?: string }).constraint ?? ''}`;
  if (detail.includes('profile_id')) return 'profile';
  if (detail.includes('short_name_key')) return 'short_name';
  if (detail.includes('name_key')) return 'name';
  if (detail.includes('email')) return 'email';
  if (detail.includes('phone')) return 'phone';
  return undefined;
};

const placeholders = (count: number) => Array.from({ length: count }, () => '?').join(', ');

export class SqlStore implements Store {
  constructor(readonly backend: Backend) {}

  async createTenant(input: NewTenant, now: Date): Promise<TenantRow> {
    const at = now.toISOString();
    const nameKey = normalizeKey(input.name);
    const shortNameKey = normalizeKey(input.shortName);
    const email = input.owner.email.trim().toLowerCase();
    try {
      return await this.backend.transaction(async (tx) => {
        // The checks give a stable answer when several fields are taken. The unique indexes still decide races.
        if ((await tx.query('SELECT 1 FROM tenants WHERE name_key = ?', [nameKey])).length > 0) throw new DuplicateError('name');
        if ((await tx.query('SELECT 1 FROM tenants WHERE short_name_key = ?', [shortNameKey])).length > 0) throw new DuplicateError('short_name');
        if ((await tx.query('SELECT 1 FROM tenant_users WHERE email = ?', [email])).length > 0) throw new DuplicateError('email');
        if (input.profileId && (await tx.query('SELECT 1 FROM tenants WHERE profile_id = ?', [input.profileId])).length > 0) throw new DuplicateError('profile');
        await tx.run(
          `INSERT INTO tenants (id, name, name_key, short_name, short_name_key, profile_id, profile_origin, status, inherit_compliance, us_number, billing, create_attempts, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'provisioning', ?, ?, ?, 0, ?, ?)`,
          [
            input.id,
            input.name.trim().replace(/\s+/g, ' '),
            nameKey,
            input.shortName.trim().replace(/\s+/g, ' '),
            shortNameKey,
            input.profileId ?? null,
            input.profileOrigin ?? 'created',
            input.inheritCompliance ? 1 : 0,
            input.usNumber ? 1 : 0,
            input.billing,
            at,
            at,
          ],
        );
        await tx.run('INSERT INTO tenant_users (id, tenant_id, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?)', [
          input.owner.id,
          input.id,
          email,
          input.owner.passwordHash,
          at,
        ]);
        const [row] = await tx.query<TenantDb>('SELECT * FROM tenants WHERE id = ?', [input.id]);
        return toTenant(row as TenantDb);
      });
    } catch (err) {
      const field = duplicateField(err);
      throw field ? new DuplicateError(field) : err;
    }
  }

  async getTenant(id: string) {
    const [row] = await this.backend.query<TenantDb>('SELECT * FROM tenants WHERE id = ?', [id]);
    return row && toTenant(row);
  }

  async getTenantByProfile(profileId: string) {
    const [row] = await this.backend.query<TenantDb>('SELECT * FROM tenants WHERE profile_id = ?', [profileId]);
    return row && toTenant(row);
  }

  async listTenants() {
    const rows = await this.backend.query<TenantDb>('SELECT * FROM tenants ORDER BY created_at ASC, id ASC');
    return rows.map(toTenant);
  }

  async setTenantProfile(id: string, profileId: string, now: Date) {
    await this.backend.run('UPDATE tenants SET profile_id = ?, updated_at = ? WHERE id = ?', [profileId, now.toISOString(), id]);
  }

  async setTenantStatus(id: string, status: TenantStatus, failureReason: string | null, now: Date, readySince: string | null) {
    await this.backend.run('UPDATE tenants SET status = ?, failure_reason = ?, ready_since = ?, updated_at = ? WHERE id = ?', [status, failureReason, readySince, now.toISOString(), id]);
  }

  async nextCreateAttempt(id: string) {
    const [row] = await this.backend.query<{ create_attempts: number }>('UPDATE tenants SET create_attempts = create_attempts + 1 WHERE id = ? RETURNING create_attempts', [id]);
    if (!row) throw new Error('Tenant not found.');
    return Number(row.create_attempts);
  }

  async deleteTenant(id: string) {
    await this.backend.transaction(async (tx) => {
      await tx.run('DELETE FROM pending_status WHERE tenant_id = ?', [id]);
      await tx.run('DELETE FROM messages WHERE tenant_id = ?', [id]);
      await tx.run('DELETE FROM contacts WHERE tenant_id = ?', [id]);
      await tx.run('DELETE FROM tenant_users WHERE tenant_id = ?', [id]);
      await tx.run('DELETE FROM tenants WHERE id = ?', [id]);
    });
  }

  async getUser(id: string) {
    const [row] = await this.backend.query<UserDb>('SELECT * FROM tenant_users WHERE id = ?', [id]);
    return row && toUser(row);
  }

  async getUserByEmail(email: string) {
    const [row] = await this.backend.query<UserDb>('SELECT * FROM tenant_users WHERE email = ?', [email.trim().toLowerCase()]);
    return row && toUser(row);
  }

  async listUsers(tenantId: string) {
    const rows = await this.backend.query<UserDb>('SELECT * FROM tenant_users WHERE tenant_id = ? ORDER BY created_at ASC, id ASC', [tenantId]);
    return rows.map(toUser);
  }

  async listOwners() {
    const rows = await this.backend.query<{ tenant_id: string; email: string }>('SELECT tenant_id, email FROM tenant_users ORDER BY created_at ASC, id ASC');
    const owners = new Map<string, string>();
    for (const row of rows) if (!owners.has(row.tenant_id)) owners.set(row.tenant_id, row.email);
    return owners;
  }

  async setPasswordHash(userId: string, passwordHash: string) {
    await this.backend.run('UPDATE tenant_users SET password_hash = ? WHERE id = ?', [passwordHash, userId]);
  }

  async listContacts(tenantId: string) {
    const rows = await this.backend.query<ContactDb>('SELECT * FROM contacts WHERE tenant_id = ? ORDER BY created_at ASC, id ASC', [tenantId]);
    return rows.map(toContact);
  }

  async getContacts(tenantId: string, ids: string[]) {
    if (ids.length === 0) return [];
    const rows = await this.backend.query<ContactDb>(`SELECT * FROM contacts WHERE tenant_id = ? AND id IN (${placeholders(ids.length)}) ORDER BY created_at ASC, id ASC`, [tenantId, ...ids]);
    return rows.map(toContact);
  }

  async createContact(input: { id: string; tenantId: string; name: string; phone: string }, now: Date) {
    const at = now.toISOString();
    try {
      await this.backend.run('INSERT INTO contacts (id, tenant_id, name, phone, created_at) VALUES (?, ?, ?, ?, ?)', [input.id, input.tenantId, input.name, input.phone, at]);
    } catch (err) {
      throw duplicateField(err) === 'phone' ? new DuplicateError('phone') : err;
    }
    return { id: input.id, tenantId: input.tenantId, name: input.name, phone: input.phone, createdAt: at };
  }

  async deleteContact(tenantId: string, id: string) {
    return this.backend.transaction(async (tx) => {
      const removed = await tx.run('DELETE FROM contacts WHERE tenant_id = ? AND id = ?', [tenantId, id]);
      if (removed > 0) await tx.run('UPDATE messages SET contact_id = NULL WHERE tenant_id = ? AND contact_id = ?', [tenantId, id]);
      return removed > 0;
    });
  }

  private async insertMessage(db: Db, input: NewMessage, at: string) {
    await db.run(
      "INSERT INTO messages (id, tenant_id, contact_id, phone, body, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)",
      [input.id, input.tenantId, input.contactId, input.phone, input.body, at, at],
    );
    return toMessage((await db.query<MessageDb>('SELECT * FROM messages WHERE id = ?', [input.id]))[0] as MessageDb);
  }

  async createMessage(input: NewMessage, now: Date) {
    return this.insertMessage(this.backend, input, now.toISOString());
  }

  async reserveMessages(tenantId: string, sinceIso: string, limit: number, inputs: NewMessage[], now: Date) {
    return this.backend.transaction(async (tx) => {
      await tx.lock(tenantId);
      const [row] = await tx.query<{ n: number | string }>('SELECT COUNT(*) AS n FROM messages WHERE tenant_id = ? AND created_at >= ?', [tenantId, sinceIso]);
      const used = Number(row?.n ?? 0);
      if (used + inputs.length > limit) return { used };
      const at = now.toISOString();
      const rows: MessageRow[] = [];
      for (const input of inputs) rows.push(await this.insertMessage(tx, input, at));
      return { rows };
    });
  }

  async getMessage(tenantId: string, id: string) {
    const [row] = await this.backend.query<MessageDb>('SELECT * FROM messages WHERE tenant_id = ? AND id = ?', [tenantId, id]);
    return row && toMessage(row);
  }

  async setMessageSent(tenantId: string, id: string, sentMessageId: string, now: Date, body?: string) {
    return this.backend.transaction(async (tx) => {
      await tx.lock(sentMessageId);
      const changed = await tx.run('UPDATE messages SET sent_message_id = ?, body = COALESCE(?, body), updated_at = ? WHERE tenant_id = ? AND id = ?', [
        sentMessageId,
        body ?? null,
        now.toISOString(),
        tenantId,
        id,
      ]);
      if (changed === 0) throw new Error('Message not found.');
      await this.applyPending(tx, tenantId, sentMessageId, now);
      const [row] = await tx.query<MessageDb>('SELECT * FROM messages WHERE tenant_id = ? AND id = ?', [tenantId, id]);
      return toMessage(row as MessageDb);
    });
  }

  async failMessage(tenantId: string, id: string, reasonCode: string | null, reason: string, now: Date) {
    await this.backend.run("UPDATE messages SET status = 'failed', reason_code = ?, reason = ?, updated_at = ? WHERE tenant_id = ? AND id = ? AND status NOT IN ('delivered', 'read')", [
      reasonCode,
      reason,
      now.toISOString(),
      tenantId,
      id,
    ]);
  }

  private applyUpdate(db: Db, tenantId: string, sentMessageId: string, update: StatusUpdate, at: string) {
    // A delivered or read message has succeeded, so it keeps no failure reason. Anything else keeps an old reason
    // when the incoming one is null (a delivery attempt can be followed by a fallback failure).
    const final = update.status === 'delivered' || update.status === 'read';
    return db.run(
      `UPDATE messages SET status = ?, channel = COALESCE(?, channel),
         reason_code = ${final ? 'NULL' : 'COALESCE(?, reason_code)'}, reason = ${final ? 'NULL' : 'COALESCE(?, reason)'}, updated_at = ?
       WHERE tenant_id = ? AND sent_message_id = ?${statusGuard(update.status)}`,
      final
        ? [update.status, update.channel ?? null, at, tenantId, sentMessageId]
        : [update.status, update.channel ?? null, update.reasonCode ?? null, update.reason ?? null, at, tenantId, sentMessageId],
    );
  }

  private async applyPending(db: Db, tenantId: string, sentMessageId: string, now: Date) {
    const [pending] = await db.query<{ status: MessageStatus; channel: string | null; reason_code: string | null; reason: string | null }>(
      'SELECT status, channel, reason_code, reason FROM pending_status WHERE sent_message_id = ? AND tenant_id = ?',
      [sentMessageId, tenantId],
    );
    if (!pending) return;
    await this.applyUpdate(db, tenantId, sentMessageId, { status: pending.status, channel: pending.channel, reasonCode: pending.reason_code, reason: pending.reason }, now.toISOString());
    await db.run('DELETE FROM pending_status WHERE sent_message_id = ? AND tenant_id = ?', [sentMessageId, tenantId]);
  }

  async applyStatus(tenantId: string, sentMessageId: string, update: StatusUpdate, now: Date): Promise<'applied' | 'pending'> {
    return this.backend.transaction(async (tx) => {
      await tx.lock(sentMessageId);
      const known = async () => (await tx.query('SELECT 1 FROM messages WHERE tenant_id = ? AND sent_message_id = ?', [tenantId, sentMessageId])).length > 0;
      const at = now.toISOString();
      if ((await this.applyUpdate(tx, tenantId, sentMessageId, update, at)) > 0 || (await known())) return 'applied';

      await tx.run(
        `INSERT INTO pending_status (sent_message_id, tenant_id, status, channel, reason_code, reason, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (sent_message_id) DO UPDATE SET
           status = excluded.status,
           channel = COALESCE(excluded.channel, pending_status.channel),
           reason_code = COALESCE(excluded.reason_code, pending_status.reason_code),
           reason = COALESCE(excluded.reason, pending_status.reason),
           updated_at = excluded.updated_at
         WHERE pending_status.tenant_id = excluded.tenant_id AND (
           excluded.status = 'read' OR (
             pending_status.status NOT IN ('delivered', 'read')
             AND (excluded.status NOT IN ('queued', 'scheduled', 'sent') OR pending_status.status IN ('queued', 'scheduled', 'sent'))
             AND NOT (excluded.status IN ('queued', 'scheduled') AND pending_status.status = 'sent')
           )
         )`,
        [sentMessageId, tenantId, update.status, update.channel ?? null, update.reasonCode ?? null, update.reason ?? null, at],
      );
      // The id may have been saved by a concurrent send between the update and the insert above.
      if (await known()) {
        await this.applyPending(tx, tenantId, sentMessageId, now);
        return 'applied';
      }
      return 'pending';
    });
  }

  async setPrice(tenantId: string, sentMessageId: string, price: number) {
    await this.backend.run('UPDATE messages SET price = ? WHERE tenant_id = ? AND sent_message_id = ?', [price, tenantId, sentMessageId]);
  }

  async listMessages(tenantId: string, query: { limit: number; cursor?: MessageCursor; status?: MessageStatus }) {
    const where = ['tenant_id = ?'];
    const params: unknown[] = [tenantId];
    if (query.status) {
      where.push('status = ?');
      params.push(query.status);
    }
    if (query.cursor) {
      where.push('(created_at < ? OR (created_at = ? AND id < ?))');
      params.push(query.cursor.createdAt, query.cursor.createdAt, query.cursor.id);
    }
    params.push(query.limit);
    const rows = await this.backend.query<MessageDb>(`SELECT * FROM messages WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`, params);
    return rows.map(toMessage);
  }

  async recentMessages(tenantId: string, limit: number) {
    return this.listMessages(tenantId, { limit });
  }

  async countMessagesSince(tenantId: string, sinceIso: string) {
    const [row] = await this.backend.query<{ n: number | string }>('SELECT COUNT(*) AS n FROM messages WHERE tenant_id = ? AND created_at >= ?', [tenantId, sinceIso]);
    return Number(row?.n ?? 0);
  }

  async usageByDay(tenantId: string, fromDay: string, toDay: string): Promise<UsageDay[]> {
    const rows = await this.backend.query<UsageDb & { day: string }>(
      `SELECT SUBSTR(created_at, 1, 10) AS day, ${USAGE_COLUMNS}
       FROM messages WHERE tenant_id = ? AND created_at >= ? AND SUBSTR(created_at, 1, 10) <= ?
       GROUP BY SUBSTR(created_at, 1, 10) ORDER BY day ASC`,
      [tenantId, fromDay, toDay],
    );
    return rows.map((r) => ({ day: r.day, ...toUsage(r) }));
  }

  async usageTotals(fromDay: string, tenantId?: string) {
    const scope = tenantId === undefined ? '' : ' AND tenant_id = ?';
    const rows = await this.backend.query<UsageDb & { tenant_id: string }>(
      `SELECT tenant_id, ${USAGE_COLUMNS} FROM messages WHERE created_at >= ?${scope} GROUP BY tenant_id`,
      tenantId === undefined ? [fromDay] : [fromDay, tenantId],
    );
    return new Map(rows.map((r) => [r.tenant_id, toUsage(r)]));
  }

  async claimEvent(eventId: string, now: Date) {
    return (await this.backend.run('INSERT INTO seen_events (event_id, seen_at) VALUES (?, ?) ON CONFLICT (event_id) DO NOTHING', [eventId, now.toISOString()])) > 0;
  }

  async releaseEvent(eventId: string) {
    await this.backend.run('DELETE FROM seen_events WHERE event_id = ?', [eventId]);
  }

  async storeUnattributed(event: UnattributedEvent, now: Date) {
    // Postgres text cannot hold NUL characters.
    const body = event.body.replaceAll(String.fromCharCode(0), '').slice(0, UNATTRIBUTED_BODY_CHARS);
    await this.backend.transaction(async (tx) => {
      await tx.run('INSERT INTO unattributed_events (event_id, profile_id, event, received_at, body) VALUES (?, ?, ?, ?, ?)', [event.eventId, event.profileId, event.event, now.toISOString(), body]);
      await tx.run('DELETE FROM unattributed_events WHERE id NOT IN (SELECT id FROM unattributed_events ORDER BY id DESC LIMIT ?)', [UNATTRIBUTED_KEEP]);
    });
  }

  async pruneEvents(olderThan: Date) {
    const cutoff = olderThan.toISOString();
    await this.backend.run('DELETE FROM seen_events WHERE seen_at < ?', [cutoff]);
    await this.backend.run('DELETE FROM pending_status WHERE updated_at < ?', [cutoff]);
  }

  close() {
    return this.backend.close();
  }
}

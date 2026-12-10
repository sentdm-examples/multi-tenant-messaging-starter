import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type { BillingMode, MessageStatus, TenantStatus } from '../lib/client/types';
import { type Config, ConfigError, loadConfig } from '../src/config';
import { hashPassword } from '../src/passwords';
import { computeReadiness } from '../src/readiness';
import { openStore, type Store, type TenantRow } from '../src/store';
import { DEMO_PASSWORD, DEMO_PRICE, DEMO_TENANTS, type DemoTenantDef, reasonFor } from './demo-data';

// Fills the local database with three demo tenants for screenshots and for trying the pages.
// It writes only to the local database and makes no call to Sent. The plan comes from buildDemoData,
// a pure function of the clock, so the same day gives the same rows.

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const HISTORY_DAYS = 30;
// Messages go out between 14:00 and 22:00 UTC, which is business hours across the US time zones.
const BUSINESS_START_HOUR = 14;
const BUSINESS_HOURS = 8;
const CHANNEL = 'sms';
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const TIMES = ['9:00 am', '9:30 am', '10:30 am', '11:00 am', '1:00 pm', '2:30 pm', '3:00 pm', '4:15 pm'];
const FAILED_SHARE = 0.08;
const READ_SHARE_END = 0.3;

export interface PlannedContact {
  id: string;
  name: string;
  phone: string;
  createdAt: string;
}

export interface PlannedMessage {
  id: string;
  contactId: string;
  phone: string;
  body: string;
  channel: string;
  status: MessageStatus;
  sentMessageId: string;
  reasonCode: string | null;
  reason: string | null;
  price: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface DemoTenantPlan {
  key: DemoTenantDef['key'];
  id: string;
  name: string;
  shortName: string;
  ownerId: string;
  ownerEmail: string;
  profileId: string;
  inheritCompliance: boolean;
  billing: BillingMode;
  status: TenantStatus;
  // The next step shown for a tenant that needs attention, null for a ready tenant.
  failureReason: string | null;
  createdAt: string;
  contacts: PlannedContact[];
  // Oldest first.
  messages: PlannedMessage[];
}

export class SeedError extends Error {}

// A stable UUID shaped id for a label, so every run produces the same ids.
export function demoId(label: string): string {
  const hex = createHash('sha256').update(`multi-tenant-messaging-starter:${label}`).digest('hex');
  const variant = '89ab'[Number.parseInt(hex.charAt(16), 16) % 4];
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// A small seeded generator (mulberry32). Same seed, same sequence.
function randomFrom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const iso = (ms: number) => new Date(ms).toISOString();
const pick = <T>(list: readonly T[], roll: number) => list[Math.floor(roll * list.length)] as T;

function fill(template: string, first: string, day: string, time: string): string {
  return template.replace('{first}', first).replace('{day}', day).replace('{time}', time);
}

interface Draws {
  contact: number;
  template: number;
  day: number;
  time: number;
  hour: number;
  minute: number;
  second: number;
  status: number;
  delay: number;
}

type Outcome = Pick<PlannedMessage, 'status' | 'reasonCode' | 'reason' | 'price'> & { delayMs: number };

function outcomeOf(def: DemoTenantDef, draws: Draws): Outcome {
  if (!def.hasSender) {
    return { status: 'failed', reasonCode: 'DELIVERY_003', reason: reasonFor('DELIVERY_003'), price: null, delayMs: (4 + Math.floor(draws.delay * 26)) * SECOND };
  }
  if (draws.status < FAILED_SHARE) {
    return { status: 'failed', reasonCode: 'DELIVERY_007', reason: reasonFor('DELIVERY_007'), price: null, delayMs: (4 + Math.floor(draws.delay * 26)) * SECOND };
  }
  if (draws.status < READ_SHARE_END) {
    return { status: 'read', reasonCode: null, reason: null, price: DEMO_PRICE, delayMs: (5 + Math.floor(draws.delay * 40)) * MINUTE };
  }
  return { status: 'delivered', reasonCode: null, reason: null, price: DEMO_PRICE, delayMs: (3 + Math.floor(draws.delay * 40)) * SECOND };
}

function planTenant(def: DemoTenantDef, nowMs: number, order: number): DemoTenantPlan {
  const random = randomFrom(def.seed);
  const todayMs = Math.floor(nowMs / DAY) * DAY;
  // History ends an hour before the clock so no row is dated in the future.
  const cutoffMs = nowMs - HOUR;
  // The tenants were onboarded an hour apart, so the operator list has a stable order.
  const createdMs = todayMs - (HISTORY_DAYS + 1) * DAY + 13 * HOUR + order * HOUR;

  const contacts = def.contacts.map((name, index) => ({
    id: demoId(`${def.key}:contact:${index}`),
    name,
    phone: `+1555010${def.numberBase + index}`,
    createdAt: iso(createdMs + (index + 1) * MINUTE),
  }));

  const history: PlannedMessage[] = [];
  for (let back = HISTORY_DAYS - 1; back >= 0; back--) {
    const dayMs = todayMs - back * DAY;
    const weekend = [0, 6].includes(new Date(dayMs).getUTCDay());
    const [min, max] = weekend ? def.weekend : def.weekday;
    const count = min + Math.floor(random() * (max - min + 1));
    for (let slot = 0; slot < count; slot++) {
      // Every draw is taken even when the row is dropped below, so one row never shifts another.
      const draws: Draws = {
        contact: random(),
        template: random(),
        day: random(),
        time: random(),
        hour: random(),
        minute: random(),
        second: random(),
        status: random(),
        delay: random(),
      };
      const createdAtMs =
        dayMs + (BUSINESS_START_HOUR + Math.floor(draws.hour * BUSINESS_HOURS)) * HOUR + Math.floor(draws.minute * 60) * MINUTE + Math.floor(draws.second * 60) * SECOND;
      if (createdAtMs > cutoffMs) continue;

      const contact = pick(contacts, draws.contact);
      const outcome = outcomeOf(def, draws);
      history.push({
        id: demoId(`${def.key}:message:${back}:${slot}`),
        contactId: contact.id,
        phone: contact.phone,
        body: fill(pick(def.templates, draws.template), contact.name.split(' ')[0] as string, pick(WEEKDAYS, draws.day), pick(TIMES, draws.time)),
        channel: CHANNEL,
        status: outcome.status,
        sentMessageId: demoId(`${def.key}:sent:${back}:${slot}`),
        reasonCode: outcome.reasonCode,
        reason: outcome.reason,
        price: outcome.price,
        createdAt: iso(createdAtMs),
        updatedAt: iso(createdAtMs + outcome.delayMs),
      });
    }
  }
  history.sort((a, b) => (a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt.localeCompare(b.createdAt)));

  // One message from the middle of the history is blocked. The pick looks only at past days, so the plan of a
  // later hour on the same day blocks the same message.
  const blockedFrom = todayMs - 17 * DAY;
  const blockedIndex = history.findIndex((m) => Date.parse(m.createdAt) >= blockedFrom);
  if (def.hasSender && history.length > 0) {
    const index = blockedIndex === -1 ? history.length - 1 : blockedIndex;
    const target = history[index] as PlannedMessage;
    history[index] = { ...target, status: 'blocked', reasonCode: 'BUSINESS_004', reason: reasonFor('BUSINESS_004'), price: null, updatedAt: iso(Date.parse(target.createdAt) + 2 * SECOND) };
  }

  // Two texts that are still on their way, so the simulate script has something to move.
  const inFlight: PlannedMessage[] = def.hasSender
    ? [
        { minutes: 40, status: 'sent' as const },
        { minutes: 12, status: 'queued' as const },
      ].map((entry, index) => {
        const contact = contacts[index] as DemoTenantPlan['contacts'][number];
        const at = nowMs - entry.minutes * MINUTE;
        return {
          id: demoId(`${def.key}:message:inflight:${index}`),
          contactId: contact.id,
          phone: contact.phone,
          body: fill(def.templates[0] as string, contact.name.split(' ')[0] as string, pick(WEEKDAYS, (index + 1) / 8), pick(TIMES, index / 8)),
          channel: CHANNEL,
          status: entry.status,
          sentMessageId: demoId(`${def.key}:sent:inflight:${index}`),
          reasonCode: null,
          reason: null,
          price: null,
          createdAt: iso(at),
          updatedAt: iso(at + (entry.status === 'sent' ? 20 : 1) * SECOND),
        };
      })
    : [];

  const sender = computeReadiness({ sms: [] }, { homeCountry: 'US', inheritCompliance: def.inheritCompliance, now: new Date(nowMs), templates: [] }).items.find((item) => item.id === 'sender');

  return {
    key: def.key,
    id: demoId(`${def.key}:tenant`),
    name: def.name,
    shortName: def.shortName,
    ownerId: demoId(`${def.key}:owner`),
    ownerEmail: def.ownerEmail,
    profileId: def.profileId,
    inheritCompliance: def.inheritCompliance,
    billing: def.billing,
    status: def.hasSender ? 'ready' : 'needs_attention',
    failureReason: def.hasSender ? null : (sender?.fix ?? sender?.detail ?? null),
    createdAt: iso(createdMs),
    contacts,
    messages: [...history, ...inFlight].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
  };
}

// The rows the seed writes. Pure: the same clock gives the same plan, and nothing is read or written.
// The clock is rounded down to the minute, so two runs within a minute are identical.
export function buildDemoData(now: Date = new Date()): DemoTenantPlan[] {
  const nowMs = Math.floor(now.getTime() / MINUTE) * MINUTE;
  return DEMO_TENANTS.map((def, order) => planTenant(def, nowMs, order));
}

export interface SeedOptions {
  now?: Date;
  // Delete the three demo tenants first.
  reset?: boolean;
  hash?: (password: string) => Promise<string>;
}

export interface SeedSummary {
  removed: string[];
  created: { name: string; status: TenantStatus; ownerEmail: string; contacts: number; messages: number }[];
}

const keyOf = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase();

export async function seedDemo(store: Store, options: SeedOptions = {}): Promise<SeedSummary> {
  const now = options.now ?? new Date();
  const hash = options.hash ?? hashPassword;
  const plan = buildDemoData(now);

  const tenants = await store.listTenants();
  const isDemo = (tenant: TenantRow) => plan.some((p) => tenant.id === p.id || tenant.profileId === p.profileId);
  const existing = tenants.filter(isDemo);

  const conflicts: string[] = [];
  for (const p of plan) {
    const others = tenants.filter((t) => !isDemo(t));
    if (others.some((t) => keyOf(t.name) === keyOf(p.name) || keyOf(t.shortName) === keyOf(p.shortName))) conflicts.push(p.name);
    const user = await store.getUserByEmail(p.ownerEmail);
    if (user && !existing.some((t) => t.id === user.tenantId)) conflicts.push(p.ownerEmail);
  }
  if (conflicts.length > 0) {
    throw new SeedError(`Cannot seed: ${[...new Set(conflicts)].join(', ')} already belongs to a tenant that is not a demo tenant. The seed does not change other tenants.`);
  }
  if (existing.length > 0 && !options.reset) {
    throw new SeedError(`The demo tenants already exist (${existing.map((t) => t.name).join(', ')}). Run again with --reset to delete and recreate them.`);
  }
  for (const tenant of existing) await store.deleteTenant(tenant.id);

  const created: SeedSummary['created'] = [];
  for (const p of plan) {
    const createdAt = new Date(p.createdAt);
    await store.createTenant(
      {
        id: p.id,
        name: p.name,
        shortName: p.shortName,
        inheritCompliance: p.inheritCompliance,
        // The seed never asks Sent for a number. Its demo senders come from the mock.
        usNumber: false,
        billing: p.billing,
        owner: { id: p.ownerId, email: p.ownerEmail, passwordHash: await hash(DEMO_PASSWORD) },
      },
      createdAt,
    );
    await store.nextCreateAttempt(p.id);
    await store.setTenantProfile(p.id, p.profileId, new Date(createdAt.getTime() + MINUTE));
    await store.setTenantStatus(p.id, p.status, p.failureReason, now, null);

    for (const contact of p.contacts) {
      await store.createContact({ id: contact.id, tenantId: p.id, name: contact.name, phone: contact.phone }, new Date(contact.createdAt));
    }
    for (const message of p.messages) {
      const sentAt = new Date(Date.parse(message.createdAt) + SECOND);
      await store.createMessage({ id: message.id, tenantId: p.id, contactId: message.contactId, phone: message.phone, body: message.body }, new Date(message.createdAt));
      await store.setMessageSent(p.id, message.id, message.sentMessageId, sentAt);
      if (message.status !== 'queued') {
        await store.applyStatus(p.id, message.sentMessageId, { status: message.status, channel: message.channel, reasonCode: message.reasonCode, reason: message.reason }, new Date(message.updatedAt));
      }
      if (message.price !== null) await store.setPrice(p.id, message.sentMessageId, message.price);
    }
    created.push({ name: p.name, status: p.status, ownerEmail: p.ownerEmail, contacts: p.contacts.length, messages: p.messages.length });
  }
  return { removed: existing.map((t) => t.name), created };
}

export const USAGE = `Usage:
  npm run seed:demo [-- --reset] [-- --force]

Creates three fictional demo tenants (Maple Street Dental, Lakeside Fitness, Harbor Realty) in the local
database, each with 6 contacts and 30 days of messages. It writes only to the local database and makes
no call to Sent.

  --reset   Delete the three demo tenants first, then create them again.
  --force   Run even when DATABASE_URL points at a Postgres database. The demo owners share a public password, so
            use this only on a database that holds no real data.
  --help    Show this text.

Without --reset the run stops when a demo tenant already exists.`;

export interface RunDeps {
  log?: (line: string) => void;
  error?: (line: string) => void;
  openStore?: typeof openStore;
  now?: Date;
}

export async function run(argv: string[], env: NodeJS.ProcessEnv, deps: RunDeps = {}): Promise<number> {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  if (argv.includes('--help') || argv.includes('-h')) {
    log(USAGE);
    return 0;
  }
  const unknown = argv.filter((arg) => arg !== '--reset' && arg !== '--force');
  if (unknown.length > 0) {
    error(`Unknown option: ${unknown.join(' ')}\n\n${USAGE}`);
    return 1;
  }

  let config: Config;
  try {
    config = loadConfig(env);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    error(`Cannot read the configuration:\n${err.problems.map((p) => `  - ${p}`).join('\n')}`);
    return 1;
  }

  if (config.databaseUrl && !argv.includes('--force')) {
    error(
      `Refusing to seed the Postgres database in DATABASE_URL. The demo tenants use the public password ${DEMO_PASSWORD}, so anyone could sign in to them. ` +
        'Unset DATABASE_URL to seed the local SQLite file, or pass --force if this database holds no real data.',
    );
    return 1;
  }

  const target = config.databaseUrl ? 'the Postgres database in DATABASE_URL' : config.databasePath;
  const store = await (deps.openStore ?? openStore)(config);
  try {
    const summary = await seedDemo(store, { reset: argv.includes('--reset'), now: deps.now });
    if (summary.removed.length > 0) log(`Deleted the existing demo tenants: ${summary.removed.join(', ')}.`);
    log(`Created ${summary.created.length} demo tenants in ${target}:`);
    for (const tenant of summary.created) {
      log(`  ${tenant.name.padEnd(20)} ${tenant.status.padEnd(16)} ${tenant.contacts} contacts, ${tenant.messages} messages, owner ${tenant.ownerEmail}`);
    }
    log('');
    log(`Tenant sign in (/tenant/login): any owner email above with the demo password ${DEMO_PASSWORD}`);
    log('The demo password is a public sample value, not a secret. Operator sign in (/operator) uses OPERATOR_PASSWORD from .env.');
    log('');
    log('No call was made to Sent, and the profile ids are fixed sample values. To try sends and the readiness checklist offline, run:');
    log('  npm run mock:sent -- --demo');
    log('then start the app with SENT_BASE_URL=http://localhost:4010 and SENT_SANDBOX=false.');
    log('To move the in flight messages along, run: npm run simulate -- --url http://localhost:3000');
    return 0;
  } catch (err) {
    if (err instanceof SeedError) {
      error(err.message);
      return 1;
    }
    throw err;
  } finally {
    await store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await run(process.argv.slice(2), process.env));
}

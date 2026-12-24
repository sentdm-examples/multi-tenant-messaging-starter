import { inspect } from 'node:util';
import { randomUUID } from 'node:crypto';
import type {
  BillingMode,
  DeleteTenantResponse,
  OperatorTotals,
  Readiness,
  TenantDetail,
  TenantList,
  TenantStatus,
  TenantSummary,
  UnlinkedProfile,
  UsageTotals,
} from '../lib/client/types';
import type { Config } from './config';
import { ApiError, errorMessage, explainSentError, SENDER_FAILURE_CODES } from './errors';
import { addTotals, emptyTotals, firstUsageDay, fillDays, type MessageService, utcDay } from './messages';
import { generatePassword, hashPassword } from './passwords';
import type { ReadinessService } from './readiness';
import type { CreatedProfile, Sent } from './sent';
import { DuplicateError, type MessageRow, type Store, type TenantRow } from './store';
import { validateUsNumber } from '../lib/client/validate';

const NAME_LENGTH = { min: 2, max: 40 };
const SHORT_NAME = /^(?=.*[A-Za-z])[A-Za-z0-9 ]{3,11}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BILLING: readonly BillingMode[] = ['organization', 'profile'];
// Sent profile ids are UUIDs. The pattern only keeps stray characters out of a lookup.
const PROFILE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const RECENT_FOR_STATUS = 10;
const DETAIL_DAYS = 30;
const DETAIL_MESSAGES = 20;

export interface NewTenantInput {
  name: string;
  shortName: string;
  ownerEmail: string;
  inheritCompliance: boolean;
  usNumber: boolean;
  billing: BillingMode;
  // The profile of the organization to link, or null when a new profile is created. A linked profile keeps its own
  // settings, so the three values above are fixed placeholders then and are never sent to Sent.
  existingProfileId: string | null;
}

const collapse = (value: string) => value.trim().replace(/\s+/g, ' ');

export function parseNewTenant(raw: Record<string, unknown>): NewTenantInput {
  const name = typeof raw.name === 'string' ? collapse(raw.name) : '';
  if (name.length < NAME_LENGTH.min || name.length > NAME_LENGTH.max) {
    throw new ApiError(400, `The business name must be ${NAME_LENGTH.min} to ${NAME_LENGTH.max} characters.`);
  }
  const shortName = typeof raw.shortName === 'string' ? collapse(raw.shortName) : '';
  if (!SHORT_NAME.test(shortName)) {
    throw new ApiError(400, 'The sender name must be 3 to 11 letters, numbers or spaces, with at least one letter.');
  }
  const ownerEmail = typeof raw.ownerEmail === 'string' ? raw.ownerEmail.trim().toLowerCase() : '';
  if (ownerEmail.length > 254 || !EMAIL.test(ownerEmail)) throw new ApiError(400, 'Enter a valid owner email address.');
  if (raw.existingProfileId !== undefined) {
    const existingProfileId = typeof raw.existingProfileId === 'string' ? raw.existingProfileId.trim() : '';
    if (!PROFILE_ID.test(existingProfileId)) throw new ApiError(400, 'existingProfileId must be the id of a Sent profile.');
    const own = (['inheritCompliance', 'billing', 'usNumber'] as const).filter((key) => raw[key] !== undefined);
    if (own.length > 0) {
      throw new ApiError(400, `${own.join(', ')} cannot be sent with existingProfileId. A linked profile keeps its own settings at Sent.`);
    }
    return { name, shortName, ownerEmail, inheritCompliance: false, usNumber: false, billing: 'organization', existingProfileId };
  }
  if (typeof raw.inheritCompliance !== 'boolean') throw new ApiError(400, 'inheritCompliance must be true or false.');
  if (raw.usNumber !== undefined && typeof raw.usNumber !== 'boolean') throw new ApiError(400, 'usNumber must be true or false.');
  const usNumber = raw.usNumber === true;
  const usNumberProblem = validateUsNumber({ inheritCompliance: raw.inheritCompliance, usNumber });
  if (usNumberProblem) throw new ApiError(400, usNumberProblem);
  if (typeof raw.billing !== 'string' || !BILLING.includes(raw.billing as BillingMode)) {
    throw new ApiError(400, 'billing must be "organization" or "profile".');
  }
  return { name, shortName, ownerEmail, inheritCompliance: raw.inheritCompliance, usNumber, billing: raw.billing as BillingMode, existingProfileId: null };
}

export interface StatusResult {
  status: TenantStatus;
  detail: string | null;
}

// The status of a tenant that has a Sent profile, from its readiness and its latest messages.
// Failures only count while their message is still in a failed state and after the last readiness
// check that passed, so a fixed sender followed by a refresh stops flagging old failures.
export function computeStatus(readiness: Readiness | null, recent: MessageRow[], homeCountry: string, readySince: string | null): StatusResult {
  if (!readiness) return { status: 'provisioning', detail: null };
  if (!readiness.canSendHome) {
    const sender = readiness.items.find((item) => item.id === 'sender');
    return { status: 'needs_attention', detail: sender?.fix ?? sender?.detail ?? 'The profile cannot send yet. Open the readiness checklist.' };
  }
  const failed = recent.some(
    (m) =>
      (m.status === 'failed' || m.status === 'blocked' || m.status === 'filtered') &&
      m.reasonCode &&
      SENDER_FAILURE_CODES.includes(m.reasonCode) &&
      (readySince === null || m.updatedAt > readySince),
  );
  if (failed) {
    return {
      status: 'needs_attention',
      detail: 'Recent texts failed because the profile has no working sender. Add or fix a sender, then refresh the readiness.',
    };
  }
  return { status: 'ready', detail: `Ready to send to ${homeCountry}.` };
}

export interface TenantService {
  create(raw: Record<string, unknown>): Promise<{ tenant: TenantSummary; ownerPassword: string }>;
  list(): Promise<TenantList>;
  // The profiles of the organization that no tenant uses yet, for linking one.
  unlinkedProfiles(): Promise<UnlinkedProfile[]>;
  detail(id: string): Promise<TenantDetail>;
  // Reads the readiness (fresh when forced) and stores the resulting status.
  refresh(id: string, options?: { force?: boolean }): Promise<{ tenant: TenantSummary; readiness: Readiness }>;
  retry(id: string): Promise<TenantSummary>;
  resetPassword(id: string): Promise<string>;
  // Deletes the tenant here. The Sent profile is deleted too only when the app created it. A linked profile is left on Sent.
  remove(id: string): Promise<DeleteTenantResponse>;
  // Recomputes the status from cached or fresh readiness. Errors are the caller's to ignore.
  reevaluate(id: string): Promise<void>;
  summarize(row: TenantRow): Promise<TenantSummary>;
}

export interface TenantDeps {
  store: Store;
  sent: Sent;
  readiness: ReadinessService;
  messages: MessageService;
  config: Pick<Config, 'homeCountry'>;
  now: () => number;
  random?: () => string;
}

export function createTenants(deps: TenantDeps): TenantService {
  const { store, sent, readiness, messages, config, now } = deps;
  const newId = deps.random ?? randomUUID;
  const date = () => new Date(now());
  const busy = new Set<string>();

  const missing = () => new ApiError(404, 'Tenant not found.');

  async function load(id: string): Promise<TenantRow> {
    const row = await store.getTenant(id);
    if (!row) throw missing();
    return row;
  }

  function statusDetail(row: TenantRow): string {
    switch (row.status) {
      case 'failed':
        return row.failureReason ?? 'Creating the Sent profile failed.';
      case 'needs_attention':
        return row.failureReason ?? 'Open this tenant to see the next step.';
      case 'ready':
        return `Ready to send to ${config.homeCountry}.`;
      default:
        return row.profileId ? 'Waiting for Sent to finish provisioning, or for the first readiness check.' : 'Creating the Sent profile.';
    }
  }

  function summaryOf(row: TenantRow, ownerEmail: string | null, usage: UsageTotals): TenantSummary {
    return {
      id: row.id,
      name: row.name,
      shortName: row.shortName,
      status: row.status,
      statusDetail: statusDetail(row),
      profileId: row.profileId,
      ownerEmail,
      inheritCompliance: row.inheritCompliance,
      usNumber: row.usNumber,
      profileOrigin: row.profileOrigin,
      billing: row.billing,
      createdAt: row.createdAt,
      usage30d: usage,
    };
  }

  const from30 = () => firstUsageDay(now(), DETAIL_DAYS);

  async function summarize(row: TenantRow): Promise<TenantSummary> {
    const [users, totals] = await Promise.all([store.listUsers(row.id), store.usageTotals(from30(), row.id)]);
    return summaryOf(row, users[0]?.email ?? null, totals.get(row.id) ?? emptyTotals());
  }

  async function writeStatus(row: TenantRow, result: StatusResult, readySince: string | null): Promise<TenantRow> {
    const stored = result.status === 'needs_attention' ? result.detail : null;
    await store.setTenantStatus(row.id, result.status, stored, date(), readySince);
    return { ...row, status: result.status, failureReason: stored, readySince };
  }

  // freshCheck is true when the readiness was actually read again (not served from the cache). Only a fresh
  // passing check forgives failures from before it: the cutoff for counting them moves to now.
  async function evaluate(row: TenantRow, value: Readiness | null, freshCheck: boolean): Promise<TenantRow> {
    const recent = row.profileId ? await store.recentMessages(row.id, RECENT_FOR_STATUS) : [];
    const cutoff = freshCheck && value?.canSendHome ? date().toISOString() : row.readySince;
    return writeStatus(row, computeStatus(value, recent, config.homeCountry, cutoff), value?.canSendHome ? cutoff : row.readySince);
  }

  async function markFailed(id: string, reason: string) {
    try {
      await store.setTenantStatus(id, 'failed', reason, date(), null);
    } catch (err) {
      console.error(`Could not mark tenant ${id} as failed: ${errorMessage(err)}`);
    }
  }

  async function failedWith(id: string, status: number, reason: string, details: { code?: string; fix?: string } = {}): Promise<never> {
    await markFailed(id, reason);
    const row = await store.getTenant(id);
    throw new ApiError(status, reason, { ...details, extra: row ? { tenant: await summarize(row) } : undefined });
  }

  // Reading the organization's profiles is a plain read, so a failure is shown as Sent's own explained error.
  async function organizationProfiles() {
    try {
      return await sent.organization.listProfiles();
    } catch (err) {
      const explained = explainSentError(err);
      if (!explained) console.error(`Listing the profiles of the organization failed: ${errorMessage(err)}`);
      throw new ApiError(explained?.status ?? 502, explained?.message ?? 'The profiles could not be read from Sent. Try again in a moment.', {
        code: explained?.code,
        fix: explained?.fix,
      });
    }
  }

  // A single-profile read for linking. The picker list is capped at MAX_LISTED_PROFILES, so a profile
  // beyond the cap must be looked up directly instead of scanning the list.
  async function organizationProfile(id: string) {
    try {
      return await sent.organization.getProfile(id);
    } catch (err) {
      const explained = explainSentError(err);
      if (!explained) console.error(`Reading the profile ${id} at Sent failed: ${errorMessage(err)}`);
      throw new ApiError(explained?.status ?? 502, explained?.message ?? 'The profile could not be read from Sent. Try again in a moment.', {
        code: explained?.code,
        fix: explained?.fix,
      });
    }
  }

  const alreadyLinked = () => new ApiError(409, 'That Sent profile is already linked to another tenant.', { code: 'profile_linked' });

  // The only place a tenant's Sent profile is deleted. A profile the app did not create belongs to someone else's setup,
  // so a linked tenant never gets here, and this refuses it a second time in case a caller forgets.
  async function deleteCreatedProfile(row: TenantRow, profileId: string) {
    if (row.profileOrigin !== 'created') throw new Error(`Refusing to delete the Sent profile of tenant ${row.id}: it was linked, not created here.`);
    await sent.organization.deleteProfile(profileId);
  }

  async function provision(initial: TenantRow): Promise<TenantRow> {
    const id = initial.id;
    if (busy.has(id)) throw new ApiError(409, 'This tenant is already being set up.', { code: 'in_progress' });
    busy.add(id);
    try {
      await store.setTenantStatus(id, 'provisioning', null, date(), null);
      const attempt = await store.nextCreateAttempt(id);

      let created: CreatedProfile;
      try {
        created = await sent.organization.createProfile({
          name: initial.name,
          shortName: initial.shortName,
          inheritCompliance: initial.inheritCompliance,
          usNumber: initial.usNumber,
          billing: initial.billing,
          idempotencyKey: `tenant-${id}-create-${attempt}`,
        });
      } catch (err) {
        const explained = explainSentError(err);
        const cause = err instanceof Error && err.cause ? ` (cause: ${inspect(err.cause, { depth: 4, breakLength: Infinity })})` : '';
        console.error(`Creating the profile for tenant ${id} failed: ${explained?.message ?? errorMessage(err)}${cause}`);
        return await failedWith(id, 502, explained?.message ?? 'Sent could not create the profile. Try again in a moment.', {
          code: explained?.code,
          fix: explained?.fix,
        });
      }

      try {
        await store.setTenantProfile(id, created.profileId, date());
      } catch (err) {
        console.error(`Saving the profile of tenant ${id} failed: ${errorMessage(err)}`);
        try {
          await sent.organization.deleteProfile(created.profileId);
        } catch (cleanup) {
          console.error(`Removing profile ${created.profileId} after a failed save also failed: ${errorMessage(cleanup)}`);
          return await failedWith(
            id,
            500,
            `The Sent profile ${created.profileId} was created but could not be saved here, and removing it failed. Delete that profile by hand in the Sent dashboard, then retry.`,
          );
        }
        return await failedWith(id, 500, 'The Sent profile was created but could not be saved here, so it was removed again. Retry to create it again.');
      }

      const saved = await load(id);
      if (!created.complete) return saved;
      try {
        return await evaluate(saved, await readiness.get(saved, { force: true }), true);
      } catch (err) {
        console.error(`The first readiness check for tenant ${id} failed: ${errorMessage(err)}`);
        return saved;
      }
    } finally {
      busy.delete(id);
    }
  }

  // A linked tenant already has its profile, so there is nothing to wait for: the first readiness check sets its status.
  async function firstCheck(row: TenantRow): Promise<TenantRow> {
    try {
      return await evaluate(row, await readiness.get(row, { force: true }), true);
    } catch (err) {
      console.error(`The first readiness check for tenant ${row.id} failed: ${errorMessage(err)}`);
      return row;
    }
  }

  return {
    summarize,

    async create(raw) {
      const input = parseNewTenant(raw);
      const link = input.existingProfileId;
      if (link) {
        // Checked before the tenant is stored, so a wrong id leaves nothing behind. Nothing is created at Sent.
        // One direct lookup, not the capped list: a real profile beyond the first 1000 listed profiles still links.
        if (!(await organizationProfile(link))) {
          throw new ApiError(404, 'That Sent profile was not found in your organization.', { code: 'profile_not_found' });
        }
        if (await store.getTenantByProfile(link)) throw alreadyLinked();
      }
      const ownerPassword = generatePassword();
      const passwordHash = await hashPassword(ownerPassword);
      let row: TenantRow;
      try {
        row = await store.createTenant(
          {
            id: newId(),
            name: input.name,
            shortName: input.shortName,
            inheritCompliance: input.inheritCompliance,
            usNumber: input.usNumber,
            billing: input.billing,
            ...(link && { profileId: link, profileOrigin: 'linked' as const }),
            owner: { id: newId(), email: input.ownerEmail, passwordHash },
          },
          date(),
        );
      } catch (err) {
        if (err instanceof DuplicateError) {
          if (err.field === 'profile') throw alreadyLinked();
          const text = {
            name: 'A tenant with this business name already exists.',
            short_name: 'A tenant with this sender name already exists.',
            email: 'That owner email address is already in use.',
            phone: 'That phone number is already in use.',
          }[err.field];
          throw new ApiError(409, text, { code: `${err.field}_taken` });
        }
        throw err;
      }
      const saved = link ? await firstCheck(row) : await provision(row);
      return { tenant: await summarize(saved), ownerPassword };
    },

    async list() {
      const rows = await store.listTenants();
      const [totals, owners] = await Promise.all([store.usageTotals(from30()), store.listOwners()]);
      const tenants = rows.map((row) => summaryOf(row, owners.get(row.id) ?? null, totals.get(row.id) ?? emptyTotals()));
      const count = (status: TenantStatus) => tenants.filter((t) => t.status === status).length;
      const summary: OperatorTotals = {
        tenants: tenants.length,
        ready: count('ready'),
        needsAttention: count('needs_attention'),
        provisioning: count('provisioning'),
        failed: count('failed'),
        usage30d: tenants.reduce((sum, t) => addTotals(sum, t.usage30d), emptyTotals()),
      };
      return { tenants, totals: summary };
    },

    async unlinkedProfiles() {
      const [profiles, tenantRows] = await Promise.all([organizationProfiles(), store.listTenants()]);
      const linked = new Set(tenantRows.flatMap((row) => (row.profileId ? [row.profileId] : [])));
      return profiles.filter((profile) => !linked.has(profile.id));
    },

    async detail(id) {
      const row = await load(id);
      const today = utcDay(now());
      const [summary, users, usage, recent] = await Promise.all([
        summarize(row),
        store.listUsers(id),
        store.usageByDay(id, from30(), today),
        store.recentMessages(id, DETAIL_MESSAGES),
      ]);
      return {
        ...summary,
        failureReason: row.status === 'failed' ? row.failureReason : null,
        readiness: readiness.cached(row),
        usageByDay: fillDays(usage, today, DETAIL_DAYS),
        recentMessages: await messages.views(id, recent),
        users: users.map((u) => ({ id: u.id, email: u.email, createdAt: u.createdAt })),
      };
    },

    async refresh(id, options = {}) {
      const row = await load(id);
      if (!row.profileId) throw new ApiError(409, 'This tenant has no Sent profile yet.', { code: 'no_profile' });
      let value: Readiness;
      const fromCache = !options.force && readiness.cached(row) !== null;
      try {
        value = await readiness.get(row, options);
      } catch (err) {
        const explained = explainSentError(err);
        if (!explained) console.error(`Reading the readiness of tenant ${id} failed: ${errorMessage(err)}`);
        throw new ApiError(explained?.status ?? 502, explained?.message ?? 'The readiness could not be read. Try again in a moment.', {
          code: explained?.code,
          fix: explained?.fix,
        });
      }
      const updated = await evaluate(row, value, !fromCache);
      return { tenant: await summarize(updated), readiness: value };
    },

    async retry(id) {
      const row = await load(id);
      if (row.status !== 'failed' || row.profileId) {
        throw new ApiError(409, 'Only a tenant whose profile creation failed can be retried.', { code: 'not_retryable' });
      }
      return summarize(await provision(row));
    },

    async resetPassword(id) {
      const row = await load(id);
      const owner = (await store.listUsers(row.id))[0];
      if (!owner) throw new ApiError(404, 'This tenant has no owner user.');
      const password = generatePassword();
      await store.setPasswordHash(owner.id, await hashPassword(password));
      return password;
    },

    async remove(id) {
      const row = await load(id);
      if (busy.has(id)) throw new ApiError(409, 'This tenant is being set up. Try again in a moment.', { code: 'in_progress' });
      const created = row.profileOrigin === 'created';
      if (row.profileId && created) {
        try {
          await deleteCreatedProfile(row, row.profileId);
        } catch (err) {
          const explained = explainSentError(err);
          if (!explained) console.error(`Deleting the profile of tenant ${id} failed: ${errorMessage(err)}`);
          throw new ApiError(502, explained?.message ?? 'Sent could not delete the profile. The tenant was kept.', {
            code: explained?.code,
            fix: explained?.fix ?? 'The tenant was kept. Try again, or delete the profile in the Sent dashboard first.',
          });
        }
      }
      if (row.profileId) readiness.forget(row.profileId);
      await store.deleteTenant(id);
      if (!row.profileId) return { ok: true, profileDeleted: false, message: 'The tenant was deleted. It had no Sent profile.' };
      return created
        ? { ok: true, profileDeleted: true, message: 'The tenant and its Sent profile were deleted.' }
        : { ok: true, profileDeleted: false, message: 'The tenant was unlinked and removed from this platform. Its Sent profile was left on Sent.' };
    },

    async reevaluate(id) {
      const row = await store.getTenant(id);
      if (!row?.profileId || row.status === 'failed') return;
      await evaluate(row, readiness.cached(row) ?? (await readiness.get(row)), false);
    },
  };
}

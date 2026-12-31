import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import type { ContactView, PublicConfig, TenantMe, UnlinkedProfiles } from '../lib/client/types';
import { CONTACT_NAME_MAX } from '../lib/client/validate';
import type { Config } from './config';
import { ApiError, errorMessage } from './errors';
import { clientAddress, HttpError, json, readJson, requestOrigin, sameOrigin, UNKNOWN_ADDRESS } from './http';
import { contactView, createMessages, E164, hasControlCharacter, parseDays } from './messages';
import { hashPassword, verifyAgainstDummy, verifyPassword } from './passwords';
import { createPlatformSetupService, webhookUrlFor } from './platform';
import { createPriceBackfill } from './price-backfill';
import { createReadinessService } from './readiness';
import { createSessionCodec } from './sessions';
import { createLimiter } from './limits';
import type { Sent } from './sent';
import { DuplicateError, type Store, type TenantRow, type UserRow } from './store';
import { createTemplates } from './templates';
import { createTenants } from './tenants';
import { createWebhook } from './webhook';

const LOGIN_FAILURES = 5;
const LOGIN_WINDOW_MS = 5 * 60_000;
const MIN_NEW_PASSWORD = 10;
const MAX_PASSWORD = 200;
const CONTACT_NAME = { min: 1, max: CONTACT_NAME_MAX };

const SIGN_IN_FAILED = 'The email or password is not correct.';
const OPERATOR_SIGN_IN_FAILED = 'The password is not correct.';
const TOO_MANY = 'Too many failed sign-in attempts. Wait a few minutes and try again.';

export interface ApiDeps {
  store: Store;
  sent: Sent;
  config: Config;
  now: () => number;
  // Id generator, for deterministic tests. Defaults to random UUIDs.
  random?: () => string;
}

export type Api = (req: Request) => Promise<Response>;

const decodeId = (value: string) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const compareSalt = randomBytes(16);
const digest = (value: string) => scryptSync(value, compareSalt, 32);
const safeEqual = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

const isJson = (req: Request) => (req.headers.get('content-type') ?? '').toLowerCase().split(';')[0]?.trim() === 'application/json';

const notFound = () => json({ error: 'Not found.' }, 404);
const contactMissing = () => new ApiError(404, 'Contact not found.');

export function createApi(deps: ApiDeps): Api {
  const { store, sent, config, now } = deps;
  const date = () => new Date(now());
  const codec = createSessionCodec(config.sessionSecret, config.operatorPassword);
  const templates = createTemplates({ sent, config, now });
  const readiness = createReadinessService({ sent, templates, config, now });
  const platform = createPlatformSetupService({ sent, config, now });

  // The message and webhook services report sender failures so the tenant status can change.
  let reevaluate: (tenantId: string) => Promise<void> = async () => undefined;
  const afterSenderFailure = (tenantId: string) => reevaluate(tenantId);
  const messages = createMessages({ store, sent, templates, config, now, random: deps.random, afterSenderFailure });
  const tenants = createTenants({ store, sent, readiness, messages, config, now, random: deps.random });
  reevaluate = tenants.reevaluate;
  const webhook = createWebhook({ store, sent, config, now, afterSenderFailure, backfill: createPriceBackfill({ store, sent, now }) });

  const operatorByAddress = createLimiter(LOGIN_FAILURES, LOGIN_WINDOW_MS, now);
  const operatorOverall = createLimiter(LOGIN_FAILURES, LOGIN_WINDOW_MS, now);
  const tenantByAddress = createLimiter(LOGIN_FAILURES, LOGIN_WINDOW_MS, now);
  const tenantByEmail = createLimiter(LOGIN_FAILURES, LOGIN_WINDOW_MS, now);
  const passwordChanges = createLimiter(LOGIN_FAILURES, LOGIN_WINDOW_MS, now);

  const tooManyAttempts = () => json({ error: TOO_MANY, code: 'too_many_attempts' }, 429, { 'retry-after': String(LOGIN_WINDOW_MS / 1000) });

  // Every attempt is counted before the slow work (reading the user, scrypt) and only a success takes it back. Counting
  // after the work would let a burst of parallel guesses all pass the check while the counter is still low.
  // Without a known client address there is no per address key, because one shared key would let any client lock
  // everybody out. The per email and the operator counters still apply.
  async function operatorLogin(req: Request): Promise<Response> {
    const address = clientAddress(req, config.trustProxy);
    const byAddress = address !== UNKNOWN_ADDRESS;
    const { password } = await readJson(req);
    if (typeof password !== 'string' || password === '') throw new ApiError(400, 'Enter the password.');
    const addressAllowed = byAddress ? operatorByAddress.hit(address) : true;
    const overallAllowed = operatorOverall.hit('operator');
    if (!addressAllowed || !overallAllowed) return tooManyAttempts();
    if (!safeEqual(password, config.operatorPassword)) return json({ error: OPERATOR_SIGN_IN_FAILED }, 401);
    if (byAddress) operatorByAddress.reset(address);
    operatorOverall.reset('operator');
    return json({ ok: true }, 200, { 'set-cookie': codec.operatorCookie(req, now()) });
  }

  async function tenantLogin(req: Request): Promise<Response> {
    const address = clientAddress(req, config.trustProxy);
    const byAddress = address !== UNKNOWN_ADDRESS;
    const { email, password } = await readJson(req);
    if (typeof email !== 'string' || typeof password !== 'string' || email === '' || password === '') {
      throw new ApiError(400, 'Enter your email address and password.');
    }
    const emailKey = email.trim().toLowerCase().slice(0, 254);
    const addressAllowed = byAddress ? tenantByAddress.hit(address) : true;
    const emailAllowed = tenantByEmail.hit(emailKey);
    if (!addressAllowed || !emailAllowed) return tooManyAttempts();

    const user = await store.getUserByEmail(emailKey);
    let ok = false;
    if (user) ok = await verifyPassword(password, user.passwordHash);
    else await verifyAgainstDummy(password);
    const tenant = ok && user ? await store.getTenant(user.tenantId) : undefined;
    if (!ok || !user || !tenant) return json({ error: SIGN_IN_FAILED }, 401);
    // Only failures count against an address, so a success gives its attempt back.
    if (byAddress) tenantByAddress.undo(address);
    tenantByEmail.reset(emailKey);
    return json({ ok: true }, 200, { 'set-cookie': tenantCookie(req, tenant, user) });
  }

  const tenantCookie = (req: Request, tenant: TenantRow, user: UserRow) =>
    codec.tenantCookie(req, { tenantId: tenant.id, userId: user.id, binding: codec.tenantBinding(user.passwordHash) }, now());

  const operatorSignedIn = (req: Request) => codec.readOperator(req.headers.get('cookie'), now());

  // The tenant comes only from the signed cookie, then both rows must still exist and belong together.
  async function tenantSession(req: Request): Promise<{ tenant: TenantRow; user: UserRow } | null> {
    const claims = codec.readTenant(req.headers.get('cookie'), now());
    if (!claims) return null;
    const [user, tenant] = await Promise.all([store.getUser(claims.userId), store.getTenant(claims.tenantId)]);
    // The cookie is bound to the stored password hash, so a reset or a change ends every older session of the user.
    return user && tenant && user.tenantId === tenant.id && codec.tenantBindingMatches(claims, user.passwordHash) ? { tenant, user } : null;
  }

  async function operatorRoute(req: Request, path: string, method: string): Promise<Response> {
    if (path === '/api/operator/setup' || path === '/api/operator/setup/refresh') {
      const force = path.endsWith('/refresh');
      if (method !== (force ? 'POST' : 'GET')) return notFound();
      return json(await platform.get(webhookUrlFor(config.publicBaseUrl || requestOrigin(req, config.trustProxy)), { force }));
    }
    if (path === '/api/operator/profiles') {
      if (method !== 'GET') return notFound();
      const body: UnlinkedProfiles = { profiles: await tenants.unlinkedProfiles() };
      return json(body);
    }
    if (path === '/api/operator/tenants') {
      if (method === 'GET') return json(await tenants.list());
      if (method === 'POST') return json(await tenants.create(await readJson(req)), 201);
      return notFound();
    }
    const match = /^\/api\/operator\/tenants\/([^/]+)(?:\/(refresh|retry|reset-password))?$/.exec(path);
    if (!match) return notFound();
    const id = decodeId(match[1] as string);
    const action = match[2];
    if (!action && method === 'GET') return json(await tenants.detail(id));
    if (!action && method === 'DELETE') {
      return json(await tenants.remove(id));
    }
    if (method !== 'POST') return notFound();
    if (action === 'refresh') return json(await tenants.refresh(id, { force: true }));
    if (action === 'retry') return json({ tenant: await tenants.retry(id) });
    if (action === 'reset-password') return json({ ownerPassword: await tenants.resetPassword(id) });
    return notFound();
  }

  function parseContact(body: Record<string, unknown>) {
    const name = typeof body.name === 'string' ? body.name.trim().replace(/\s+/g, ' ') : '';
    if (name.length < CONTACT_NAME.min || name.length > CONTACT_NAME.max || hasControlCharacter(name)) {
      throw new ApiError(400, `The name must be ${CONTACT_NAME.min} to ${CONTACT_NAME.max} characters.`);
    }
    const phone = typeof body.phone === 'string' ? body.phone.replace(/[\s().-]/g, '') : '';
    if (!E164.test(phone)) throw new ApiError(400, 'Enter the phone number in international format, for example +15550100123.');
    return { name, phone };
  }

  // Counted before the check, like a sign in. The session that changes the password stays valid: the response carries a
  // new cookie bound to the new hash, while the cookies issued before the change stop working.
  async function changePassword(req: Request, tenant: TenantRow, user: UserRow): Promise<Response> {
    const { current, next } = await readJson(req);
    if (typeof current !== 'string' || typeof next !== 'string') throw new ApiError(400, 'Enter your current password and a new one.');
    if (next.length < MIN_NEW_PASSWORD || next.length > MAX_PASSWORD) {
      throw new ApiError(400, `The new password must be ${MIN_NEW_PASSWORD} to ${MAX_PASSWORD} characters.`);
    }
    if (!passwordChanges.hit(user.id)) return tooManyAttempts();
    if (!(await verifyPassword(current, user.passwordHash))) throw new ApiError(400, 'The current password is not correct.');
    passwordChanges.reset(user.id);
    const passwordHash = await hashPassword(next);
    await store.setPasswordHash(user.id, passwordHash);
    return json({ ok: true }, 200, { 'set-cookie': tenantCookie(req, tenant, { ...user, passwordHash }) });
  }

  async function tenantRoute(req: Request, path: string, method: string, url: URL): Promise<Response> {
    const session = await tenantSession(req);
    if (!session) return json({ error: 'Sign in required.' }, 401);
    const { tenant, user } = session;

    if (path === '/api/tenant/me' && method === 'GET') {
      const me: TenantMe = {
        tenant: { id: tenant.id, name: tenant.name, shortName: tenant.shortName, status: tenant.status },
        user: { id: user.id, email: user.email },
        sandbox: config.sandbox,
        platformName: config.platformName,
      };
      return json(me);
    }
    if (path === '/api/tenant/password' && method === 'POST') return changePassword(req, tenant, user);

    if (path === '/api/tenant/contacts') {
      if (method === 'GET') {
        const contacts: ContactView[] = (await store.listContacts(tenant.id)).map(contactView);
        return json({ contacts });
      }
      if (method === 'POST') {
        const input = parseContact(await readJson(req));
        try {
          const row = await store.createContact({ id: deps.random?.() ?? randomUUID(), tenantId: tenant.id, ...input }, date());
          return json(contactView(row), 201);
        } catch (err) {
          if (err instanceof DuplicateError) throw new ApiError(409, 'A contact with this phone number already exists.', { code: 'phone_taken' });
          throw err;
        }
      }
      return notFound();
    }
    const contact = /^\/api\/tenant\/contacts\/([^/]+)$/.exec(path);
    if (contact && method === 'DELETE') {
      if (!(await store.deleteContact(tenant.id, decodeId(contact[1] as string)))) throw contactMissing();
      return json({ ok: true });
    }

    if (path === '/api/tenant/messages') {
      if (method === 'POST') return json(await messages.send(tenant, await readJson(req)), 202);
      if (method === 'GET') return json(await messages.page(tenant.id, url.searchParams));
      return notFound();
    }
    if (path === '/api/tenant/templates') {
      if (!tenant.profileId) throw new ApiError(409, 'This account has no Sent profile yet.', { code: 'not_provisioned' });
      if (method === 'GET') return json({ templates: await templates.list(tenant.profileId) });
      if (method === 'POST') {
        const created = await templates.create(tenant.profileId, await readJson(req));
        // A new template changes the Templates item of the checklist, so the cached checklist is dropped.
        readiness.forget(tenant.profileId);
        return json(created, 201);
      }
      return notFound();
    }
    if (path === '/api/tenant/readiness' && method === 'GET') {
      if (!tenant.profileId) throw new ApiError(409, 'This account has no Sent profile yet.', { code: 'not_provisioned' });
      const known = readiness.cached(tenant);
      return json(known ?? (await tenants.refresh(tenant.id)).readiness);
    }
    if (path === '/api/tenant/usage' && method === 'GET') return json(await messages.usage(tenant.id, parseDays(url.searchParams.get('days'))));
    return notFound();
  }

  async function route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method;

    if (path === '/healthz' && method === 'GET') return json({ ok: true });
    if (path === '/webhooks/sent' && method === 'POST') return webhook(req);
    if (path === '/api/config' && method === 'GET') {
      const body: PublicConfig = {
        platformName: config.platformName,
        sandbox: config.sandbox,
        defaultCountryCode: config.defaultCountryCode,
        homeCountry: config.homeCountry,
        privacyUrl: config.privacyUrl,
        termsUrl: config.termsUrl,
        maxRecipients: config.maxRecipients,
        maxTextLength: config.maxTextLength,
      };
      return json(body);
    }
    if (!path.startsWith('/api/')) return notFound();

    if ((method === 'POST' || method === 'PATCH' || method === 'DELETE') && (!isJson(req) || !sameOrigin(req))) {
      return json({ error: 'The request was refused. It must be JSON sent from this site.', code: 'csrf' }, 403);
    }

    if (path === '/api/operator/session' && method === 'GET') return json({ signedIn: operatorSignedIn(req) });
    if (path === '/api/operator/login' && method === 'POST') return operatorLogin(req);
    if (path === '/api/operator/logout' && method === 'POST') return json({ ok: true }, 200, { 'set-cookie': codec.clearOperatorCookie(req) });
    if (path === '/api/tenant/login' && method === 'POST') return tenantLogin(req);
    if (path === '/api/tenant/logout' && method === 'POST') return json({ ok: true }, 200, { 'set-cookie': codec.clearTenantCookie(req) });

    if (path.startsWith('/api/operator/')) {
      if (!operatorSignedIn(req)) return json({ error: 'Sign in required.' }, 401);
      return operatorRoute(req, path, method);
    }
    if (path.startsWith('/api/tenant/')) return tenantRoute(req, path, method, url);
    return notFound();
  }

  return async (req) => {
    try {
      return await route(req);
    } catch (err) {
      if (err instanceof ApiError) return json(err.body(), err.status);
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error(`Unhandled error on ${req.method} ${new URL(req.url).pathname}: ${errorMessage(err)}`);
      return json({ error: 'Something went wrong on the server. Check the server log.' }, 500);
    }
  };
}

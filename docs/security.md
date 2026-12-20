# Security

The security controls in the code, where each one lives, which tests cover it, and which risks the starter does not cover. [SECURITY.md](../SECURITY.md) says how to report a vulnerability.

## Roles and sessions

The operator has one shared password (`OPERATOR_PASSWORD`). A tenant user has an email and a password and belongs to exactly one tenant.

Sessions are signed cookies, built in [`src/sessions.ts`](../src/sessions.ts):

- The operator cookie is `operator_session` with the value `<expiry>.<signature>`. The tenant cookie is `tenant_session` with the value `<tenant id>.<user id>.<expiry>.<binding>.<signature>`.
- Each cookie is bound to the credential it was issued for. The tenant `binding` is the first 16 characters of an HMAC (keyed by `SESSION_SECRET`) of the user's stored password hash, and it is part of the signed payload. The operator cookie signs over the same kind of HMAC of `OPERATOR_PASSWORD`, which is not stored in the cookie.
- The signature is HMAC SHA 256 keyed by `SESSION_SECRET`, at least 32 characters. Each cookie type signs over its own domain string, so neither cookie can be replayed as the other. Signatures are compared in constant time.
- Cookies are `HttpOnly; SameSite=Lax; Path=/; Max-Age=43200` (12 hours). `Secure` is added when the request is HTTPS or arrives with `X-Forwarded-Proto: https`.
- A tenant cookie names a tenant and a user. On every request the app loads both rows, checks that the user belongs to the tenant and checks the binding against the stored password hash. Deleting a tenant ends its sessions at once, and so does a password reset by the operator or a password change by the user: every cookie issued before the new hash stops working. The password change response carries a new cookie, so the session that made the change stays signed in. Changing `OPERATOR_PASSWORD` ends every operator session.
- The route prefix decides which cookie is read. A tenant session never reaches an operator route and the reverse.

Sessions are stateless, and signing out is not server side revocation. Signing out clears the cookie in the browser but the server keeps no list of sessions, so a copied cookie works until it expires after 12 hours or until the credential it is bound to changes. To end a leaked tenant session, reset the owner password from the tenant page. To end every session of both roles, change `SESSION_SECRET`. Individual sessions of one user cannot be revoked separately.

## Passwords

Tenant passwords are hashed with scrypt (`node:crypto`, N=16384, r=8, p=1, a 16 byte random salt, a 32 byte key). The stored format is `scrypt$N$r$p$salt$hash`, with salt and hash in base64url ([`src/passwords.ts`](../src/passwords.ts)).

- Verification parses the stored cost values and refuses unreasonable ones, requires the exact key and salt lengths, and compares in constant time.
- For an unknown email the app hashes the submitted password against a dummy hash, so an unknown email costs about the same time as a wrong password. The sign in answer is the same text for both.
- The app generates the owner password: 16 characters from an alphabet without lookalike characters. It is returned once, in the create or reset response, and is never stored in plain text or logged. `tests/security.test.ts` checks that it appears in no log line and in no later read.
- A password chosen by a tenant has 10 to 200 characters. The operator password is compared in constant time against the environment value, which is not hashed.

## Sign in limits and the lockout trade off

[`src/limits.ts`](../src/limits.ts) counts sign in attempts in memory, 5 per 5 minute fixed window per key. At the limit the answer is 429 with `retry-after: 300`, even for a correct password. The window runs from the first failure.

An attempt is counted before the slow work (the user lookup and the scrypt check), not after it, so a burst of parallel guesses cannot all pass a check that still reads a low count. A successful sign in takes its attempt back from the address counter and clears the email, operator and shared operator counters. A password change is counted the same way and clears its counter on success. `tests/auth-hardening.test.ts` fires 25 parallel wrong guesses at each of the three and checks that only five are verified.

| Sign in | Keys counted |
| --- | --- |
| Operator | The client address, and one shared counter for the operator across all addresses |
| Tenant | The client address, and the submitted email address (trimmed and lower case) |
| Tenant password change | The user, counting wrong current passwords |

Consequences:

- The shared operator counter blocks guessing spread over many addresses. The price is that five wrong guesses from anywhere, including a deliberate attacker, lock the operator out for five minutes, and the attacker can repeat this when the window ends. A successful sign in clears the address counter and the shared counter.
- The per email counter protects one account from guessing across many addresses. Anyone who knows a tenant user's email can lock that user out for five minutes.
- The per address counter depends on how [`src/http.ts`](../src/http.ts) reads the client address. `TRUST_PROXY` must be a positive whole number, the count of reverse proxies that append to `X-Forwarded-For`. The app takes the entry that many places from the right, which is the one the outermost trusted proxy wrote. It never uses an entry further left, because the client controls those, and it never reads `X-Real-IP`. When `TRUST_PROXY` is unset or not a positive whole number (`true` and `loopback` do not count), or the header has fewer entries than the count, the address is unknown. For an unknown address the app skips the per address counter and keeps the per email counter and the operator counters. A shared fallback key would let any client lock everybody out. The cost is that without a proxy setting there is no per address limit, so guessing across many emails is limited only by the per email counters and the cost of scrypt. Behind a reverse proxy set `TRUST_PROXY` to the number of proxies. The proxy must append to the header and not replace it with the client's value.
- All counters live in memory in one process. They reset on restart and are not shared between instances.

## CSRF

Every `POST`, `PATCH` and `DELETE` under `/api/` must have the content type `application/json`. When an `Origin` header is present, its host (including the port) must equal the request host. Otherwise the answer is 403 with `code: "csrf"` and nothing changes. The scheme is not compared. The `X-Forwarded-Host` value of a proxy counts as the request host.

A browser form post cannot send `application/json` without a script, and a script on another site cannot set a matching `Origin`. Requests without `Origin`, such as `curl`, pass the origin check and still need the JSON content type and a valid cookie. With `SameSite=Lax`, this is the whole CSRF defense. The webhook route is exempt because a signature checks it. The checks are `sameOrigin` in [`src/http.ts`](../src/http.ts) and `route` in [`src/api.ts`](../src/api.ts), and `tests/security.test.ts` covers them.

## Tenant isolation

Three layers keep one tenant away from another:

1. The tenant id of a request comes only from the verified session cookie. No tenant route reads a tenant id from the URL or the body. A test sends a foreign tenant id in the query and in the body on every route and checks that it is ignored.
2. Every tenant query in the store takes the tenant id as a parameter and filters on it. A contact, message or cursor of another tenant answers 404 with the same body as one that does not exist, never 403, so ids cannot be probed.
3. Tenant code receives a `ProfileApi` bound to one profile id. Its `send`, `retrieveMessage`, `channels`, `listTemplates`, `retrieveTemplate` and `createTemplate` always send `x-profile-id`, so tenant code cannot forget the header. `createSent` returns `{ organization, forProfile(profileId) }`. Only the operator side uses `OrganizationApi`, to create, read and delete profiles and to read the organization's account, channels and webhooks ([`src/sent.ts`](../src/sent.ts)). A template id of another tenant is not in the tenant's own template list, so it answers 404 like an unknown id.

`tests/isolation.test.ts` creates two tenants and tries to cross over on every tenant route: contact ids in the URL and in a send body, message logs, cursors, usage, session cookies with swapped ids, and Sent calls that must carry the right profile id. A status event is applied by `(tenant_id, sent_message_id)`, so an event for another tenant's Sent id never changes a message.

Linking an existing profile adds no new tenant route. The list of the organization's profiles, `GET /api/operator/profiles`, is an operator route behind the operator session, so a tenant session gets 401 and no tenant route lists or reveals another profile. A profile can belong to one tenant only: the check runs before the tenant is stored and a unique index on `profile_id` decides a race, so a second link of the same profile answers 409. A linked tenant is scoped like any other, by its profile id in `x-profile-id` and in `payload.account_id`.

Deleting a linked tenant never calls Sent's profile delete. The tenant row records where its profile came from (`profile_origin`, `created` or `linked`), and the delete path calls Sent only for `created`. The helper that deletes a profile also refuses anything else, and a stored value that is not the word `created` reads as linked, so an unknown or damaged value can never lead to a delete at Sent. A profile that someone else set up is therefore not removed by this app.

This isolation protects tenants from each other inside the app. It does not protect them from a leak of the organization key, which can reach every profile. [tenants-and-profiles.md](tenants-and-profiles.md) describes the per profile key alternative.

## Webhook verification

[`src/signature.ts`](../src/signature.ts) verifies the HMAC SHA 256 signature over `<id>.<timestamp>.<body>`, using the secret with its `whsec_` prefix removed and base64 decoded. It accepts the `webhook-*` headers (v2) and the `x-webhook-*` headers (v1), never mixed. The comparison is constant time. A timestamp more than 300 seconds from the server clock is refused, so a captured request cannot be replayed later. Each event id is processed once. With `SENT_DM_WEBHOOK_SECRET` unset the endpoint answers 503, and an invalid signature answers 401. Replay, attribution, early events and unattributed events are in [tenants-and-profiles.md](tenants-and-profiles.md#webhooks-and-attribution).

## Secrets

- Every secret comes from an environment variable. `.env` is in `.gitignore` and `.dockerignore`.
- The Sent organization key, the webhook secret and the session secret stay on the server. They are in no response, no log line and no database row. `tests/security.test.ts` checks the response bodies and the log output.
- No route returns a password hash.
- When the runtime fails to start (a configuration problem or an unreachable database), the detail goes to the server log only. The client gets `500` with the generic text `The server could not handle the request.`, so no configuration problem list or database driver message leaves the server. `tests/auth-hardening.test.ts` checks this.
- `npm run seed:demo` refuses to write to a Postgres `DATABASE_URL` unless `--force` is passed, because it creates tenants with a public password.
- The one time `api_key` that Sent returns when a profile is created is discarded.
- The example values in `.env.example` for `OPERATOR_PASSWORD` and `SESSION_SECRET` start with `change-me`, and the app refuses to start while they are in place.
- Unexpected server errors answer with a generic message. The detail goes to the server log.
- `scripts/setup.ts` redacts the API key from any error it prints.

## Limits on input

- Request bodies over 100,000 bytes answer 413, checked on the declared length first and then while the body streams in, so a chunked body is cut off at the limit instead of being buffered whole. This applies to the JSON routes and the webhook. A JSON array or a bare JSON value reads as an empty object, and invalid JSON answers 400.
- A text is 1 to 1000 characters with no control characters except a newline. A send has at most `MAX_RECIPIENTS_PER_SEND` recipients. Phone numbers must match `^\+[1-9]\d{6,14}$`.
- A tenant can send at most `SENDS_PER_HOUR_PER_TENANT` messages in a rolling hour. The check and the inserts run one at a time per tenant, so concurrent requests cannot go over the limit within one process.
- Message log pages have 1 to 100 rows, and the cursor is validated before it is decoded.
- Stored webhook bodies for unattributed events are capped at 20,000 characters, and only the newest 500 are kept.
- A template has a 3 to 40 character name and a text of 20 to 1000 characters with 1 to 8 variables. A template send carries at most 20 values, each 1 to 200 characters without control characters or line breaks. The values are checked against the variables of an approved template before anything is stored or sent. `tests/isolation.test.ts` and `tests/templates-api.test.ts` cover the 404 for a template id of another tenant.

## Response headers

[`next.config.ts`](../next.config.ts) sets these headers on every route: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin` and a `Permissions-Policy` that turns off the camera, microphone and geolocation. `X-Powered-By` is off. Every API answer carries `Cache-Control: no-store`. The app sets no `Content-Security-Policy` or `Strict-Transport-Security` header. Set both at the proxy or the host when the deployment allows it.

## Checks that run automatically

CI runs the typecheck, Biome, the prose check, the tests on SQLite and on Postgres, `npm audit` at the high level and a build. Dependabot, a dependency review and CodeQL are configured in `.github/`. These are configuration files, and nothing here claims they have run.

## What the tests cover

`npm test` runs `tests/*.test.ts` against an in-memory SQLite database and a fake Sent client, with no network. With `TEST_DATABASE_URL` set, the same suite runs against Postgres.

- Isolation: two tenants and every tenant route, with foreign ids in the URL, in bodies and in cursors, swapped session cookies and the profile id on every Sent call.
- Isolation: [above](#tenant-isolation).
- Creation: validation, duplicate names, rollback and compensation when saving fails, retry, delete order.
- Linking: the operator only profile list, the checks for an unknown and an already linked profile (also under two parallel requests), the 400 for the options a linked profile does not take, the `profile_origin` column and its upgrade of an old SQLite database (and an old Postgres database when `TEST_DATABASE_URL` is set), and that deleting a linked tenant never reaches the Sent delete, even when that call would fail. A linked tenant's templates, sends and webhooks stay inside its own profile.
- US number: the `usNumber` parse rules, the exact `channels.sms` body, the 400 without the inherited registration, the `us_number` column and its upgrade of an old SQLite database (and of an old Postgres database when `TEST_DATABASE_URL` is set), the readiness of a provisioning and then active market, and the mock's number behavior.
- Webhooks: signatures for both header sets, replay, early events, unattributed events, status order, price lookup, error release.
- Messages and usage: sending, partial failure, the hourly limit, keyset paging, the usage definitions.
- Readiness and Platform setup: the mapping from channel states, templates and the organization's account to checklist items, and the caches.
- Templates: body and name rules, the definition sent to Sent, the routes, sends with a template (approval, variables, isolation), free text next to templates, blocked message reasons, and the offline mock's template behavior.
- Authentication: scrypt, the sign in limits including the shared operator counter and the parallel guess burst, sessions bound to the password, the client address rules, CSRF, cookie tampering, secrets in logs and responses.
- Configuration, the HTTP helpers, the store, the setup script and the demo scripts.

## What this starter does not cover

- Sign in rate limits are per process and held in memory. With several instances each one counts on its own, and an attacker gets the limit once per instance. A shared store such as Redis or the database would fix this.
- No two factor authentication for the operator or tenant users, no password reset by email, no sign in alerts. The operator resets an owner password by hand from the tenant page.
- The operator console has one shared password and no audit trail.
- Sessions cannot be revoked one by one and signing out is not server side revocation, as described above.
- Tenants cannot add users. Each tenant has one owner user, created by the operator.
- No Content Security Policy in the app.
- The app does not encrypt data at rest. Phone numbers and message bodies are stored as they are. Use disk or database encryption from the host.
- Postgres connections follow the connection string for TLS, and the server certificate is verified. A remote database that requires TLS needs `?sslmode=require` in `DATABASE_URL`. A plain connection string without it sends data unencrypted, so use TLS for any database that is not on the same host or a private network.
- Message bodies and phone numbers are personal data. There is no retention job for messages, no export and no deletion request flow, other than deleting a whole tenant.
- No penetration test or external review was done.

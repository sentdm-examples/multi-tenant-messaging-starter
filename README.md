<p align="center">
  <img src="docs/banner.svg" alt="Multi-tenant messaging starter: one Sent sender profile for each customer" width="100%">
</p>

# Multi-tenant Messaging Starter

A backend and console for a platform owner (the operator) who onboards business customers (tenants) and lets each one send texts under its own identity, built on the [Sent](https://sent.dm) messaging API. Each tenant is one Sent sender profile with its own contacts, templates and sender, a login for its owner, a readiness checklist and usage numbers.

<p>
  <a href="https://github.com/sentdm-examples/multi-tenant-messaging-starter/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/sentdm-examples/multi-tenant-messaging-starter/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Node 22" src="https://img.shields.io/badge/node-22-339933?logo=node.js&logoColor=white">
  <img alt="TypeScript strict" src="https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white">
  <img alt="Next.js 16" src="https://img.shields.io/badge/Next.js-16-000000?logo=next.js&logoColor=white">
  <img alt="SQLite or Postgres" src="https://img.shields.io/badge/SQLite%20%7C%20Postgres-database-336791?logo=postgresql&logoColor=white">
  <img alt="License MIT" src="https://img.shields.io/badge/license-MIT-green.svg">
</p>

The target reader is a software company that serves many small businesses and wants each customer to send under its own name. The operator creates one tenant per customer. The Platform setup page checks the organization before any tenant exists, the readiness checklist says what a tenant still needs, and both name the next step for every open item.

Key Sent integration files:

- [`src/sent.ts`](src/sent.ts) is the only code that calls the Sent SDK. `OrganizationApi` creates and deletes profiles, lists them for linking, and reads the organization's account, channels and webhooks without `x-profile-id`. `ProfileApi` sends and reads for one profile and always sets `x-profile-id`.
- [`src/tenants.ts`](src/tenants.ts) creates a profile for a tenant or links an existing one, rolls back when saving fails, retries, deletes and computes the tenant status.
- [`src/platform.ts`](src/platform.ts) builds the Platform setup checklist from the organization's account, channels and webhooks.
- [`src/readiness.ts`](src/readiness.ts) builds the readiness checklist from the channels and templates of a profile.
- [`src/templates.ts`](src/templates.ts) lists and creates the templates of a profile. The rules for a template body are in [`lib/client/template-draft.ts`](lib/client/template-draft.ts).
- [`src/webhook.ts`](src/webhook.ts) verifies, deduplicates and attributes webhook events by `payload.account_id`.
- [`src/messages.ts`](src/messages.ts) sends free text or a template, keeps the message log, computes usage and enforces the hourly limit.
- [`src/errors.ts`](src/errors.ts) turns Sent errors and reason codes such as `DELIVERY_003` into plain sentences with a fix.

More detail is in [features](docs/features.md), [tenants and profiles](docs/tenants-and-profiles.md), [security](docs/security.md) and [going live](docs/going-live.md).

## Demo

<p align="center">
  <img src="docs/demo.gif" alt="Scroll through the operator console and a tenant portal: the tenant list, a tenant with its readiness and usage, and the tenant inbox, templates and usage pages" width="800">
</p>

The recording is a run of the deployed app against a real Sent account on 2026-12-09.

## Quick start

Requires Node.js 22.13 or later.

```bash
git clone https://github.com/sentdm-examples/multi-tenant-messaging-starter.git
cd multi-tenant-messaging-starter
npm install
npm run demo
```

`npm run demo` starts an offline stand in for Sent, so it runs without an account. It needs no `.env` file and never reads a real key. It creates a temporary database with three fictional tenants, starts the stand in and the app, and prints these sample values: the operator console URL and the password `operator-demo-passphrase`, the tenant sign in URL and the password `Demo-passw0rd-2026` (shared by all three tenants) with the owner emails `desk@maplestreetdental.example`, `team@lakesidefitness.example` and `office@harborrealty.example`, the Platform setup URL and the URL of the offline mock.

Maple Street Dental and Lakeside Fitness have an active sender and two approved templates in the mock, so they are ready. Harbor Realty has no sender, so its texts to US numbers fail with `DELIVERY_003` and the tenant shows Needs attention. Nothing is delivered. Ctrl+C stops the demo and deletes the temporary files.

The app runs in development mode, so a page compiles the first time it opens. If port 3000 or 4010 is taken, the demo takes the next free port and stops nothing. The printed URLs use 127.0.0.1 and the real ports.

`npm run demo:production` builds first and runs the demo on the production build, `npm run demo -- --production` uses an existing build, and `npm run demo -- --verbose` shows the output of the app and the mock.

[Trying the app offline](docs/features.md#trying-the-app-offline) has the commands to run the mock, the seed and the simulator by hand, and [Where the mock differs from real Sent](docs/features.md#where-the-mock-differs-from-real-sent) lists the gaps.

### Real setup

Real sends need a [Sent](https://app.sent.dm) organization API key and a phone number the tester controls, because Sent rejects the fictional `555` numbers used in the demo.

```bash
npm install
export SENT_DM_API_KEY=your_organization_key   # or leave it out and edit .env afterwards
npm run init                                   # writes .env with generated secrets, sandbox mode on
npm run dev
```

`npm run init` refuses to overwrite an existing `.env` (use `-- --force`). It accepts `--operator-password`, `--api-key`, `--public-url`, `--database-url` and `--live` (sandbox mode off). It never prints secrets, so read the generated operator password from `.env`.

Open `/operator/setup`. It lists what the organization still lacks with the next step for each. Register the webhook with:

```bash
npm run setup:webhook -- https://your-public-url
```

The script prints the signing secret once. `--write-env` also saves it as `SENT_DM_WEBHOOK_SECRET` in `.env`, and `--force` replaces an existing webhook for the same address. Restart the app afterwards.

[Going live](docs/going-live.md#quick-path-with-a-real-key) has the seven steps from onboarding to a first template send, and [features](docs/features.md#from-first-message-to-first-delivery) covers the path from profile to first delivery. Sandbox mode (`SENT_SANDBOX=true` with a real key) validates requests and delivers nothing, see [going live](docs/going-live.md#5-test-in-sandbox-first).

## Deploy

The app is one Node process that keeps its data in SQLite or Postgres. Pick a host:

- Render or Docker: an always on Node process, with Postgres (`DATABASE_URL`) or a mounted volume that holds the SQLite file.
- Vercel: functions keep no files, so Postgres is required. Without a Postgres URL the app stops at startup and says so.

<p>
  <a href="https://render.com/deploy?repo=https://github.com/sentdm-examples/multi-tenant-messaging-starter"><img src="https://render.com/images/deploy-to-render-button.svg" alt="Deploy to Render"></a>
  <a href="https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fsentdm-examples%2Fmulti-tenant-messaging-starter&env=SENT_DM_API_KEY%2COPERATOR_PASSWORD%2CSESSION_SECRET%2CDATABASE_URL&envDescription=Sent%20organization%20key%2C%20operator%20password%2C%20a%20random%20secret%20of%2032%20or%20more%20characters%20and%20a%20Postgres%20URL"><img src="https://vercel.com/button" alt="Deploy with Vercel"></a>
</p>

Variables every host needs:

| Variable | Value |
| --- | --- |
| `SENT_DM_API_KEY` | The Sent organization key |
| `OPERATOR_PASSWORD` | The operator password, 12 or more characters |
| `SESSION_SECRET` | A random secret of 32 or more characters. Generate one with `openssl rand -base64 48` |
| `DATABASE_URL` | A Postgres URL. Required on Vercel, optional elsewhere. Add `?sslmode=require` when the provider needs TLS |
| `PUBLIC_BASE_URL` | The public `https://` address of the deployment, so Platform setup checks the webhook address |
| `TRUST_PROXY` | `1` behind one proxy, which Render and Vercel are |

The Vercel button asks for the first four. The address is not known before the first deploy, so add `PUBLIC_BASE_URL` and `TRUST_PROXY=1` afterwards in the project settings. `SENT_SANDBOX` defaults to `false`. Set `true` for a first look, because sandbox mode delivers nothing. The webhook secret comes later, see [After a deploy](#after-a-deploy).

### Render

The button reads [`render.yaml`](render.yaml): a Docker web service on the `starter` plan with a 1 GB disk at `/app/data` for the SQLite file, the health check path `/healthz`, a generated `SESSION_SECRET`, `TRUST_PROXY=1` and `SENT_SANDBOX=true`. Render asks for `SENT_DM_API_KEY`, `OPERATOR_PASSWORD` and `SENT_DM_WEBHOOK_SECRET`. The webhook secret does not exist yet, so enter a placeholder and replace it in step 4 below. After creation add `PUBLIC_BASE_URL` with the `onrender.com` address. To use Postgres, set `DATABASE_URL` and remove the disk. Details: [going live](docs/going-live.md#render).

### Docker

```bash
docker build -t multi-tenant-messaging-starter .
docker run -p 3000:3000 --env-file .env -v platform-data:/app/data multi-tenant-messaging-starter
```

`--env-file` reads the variables above from `.env` without quotes (`npm run init` writes one). The volume keeps the SQLite file in `/app/data`. Leave it out and set `DATABASE_URL` to use Postgres. The image checks `/healthz` every 30 seconds, so `docker ps` shows its health. Details: [going live](docs/going-live.md#docker).

### Vercel

1. Create a Postgres database with a Vercel integration or any provider. The app reads `DATABASE_URL`, and `POSTGRES_URL` when `DATABASE_URL` is empty.
2. Use the button and fill the four values. [`.vercelignore`](.vercelignore) keeps a local `.env` from being uploaded, and [`vercel.json`](vercel.json) selects Next.js.
3. After the first deploy add `PUBLIC_BASE_URL` and `TRUST_PROXY=1`, then redeploy, because a changed variable only applies to a new deployment.
4. The first request connects to Postgres and creates the tables when they are missing, so it is slower than the next ones.

Details: [going live](docs/going-live.md#vercel).

### After a deploy

The same steps for all three hosts:

1. Open `https://your-address/operator` and sign in with `OPERATOR_PASSWORD`.
2. Open Platform setup (`/operator/setup`) and fix what it lists.
3. Register the webhook from a machine that has the key: `npm run setup:webhook -- https://your-address`. It prints the signing secret once.
4. Put the secret into the host's environment as `SENT_DM_WEBHOOK_SECRET` and redeploy or restart.
5. Create a tenant or link an existing Sent profile.
6. Check the tenant's readiness and the sandbox badge in the top bar. Details: [going live](docs/going-live.md#after-a-deploy).

## Screenshots

The eight screenshots and the recording come from the deployed app run against a real Sent account.

<table>
  <tr><td width="50%"><img src="docs/screenshots/operator-setup.png" alt="Platform setup page with the organization checklist and the next step for each open item"><br><sub>Platform setup checks the organization before any tenant exists.</sub></td><td width="50%"><img src="docs/screenshots/operator-tenants.png" alt="Operator console with the tenant list, status pills and 30 day usage"><br><sub>The operator sees every tenant, its status and its usage.</sub></td></tr>
  <tr><td width="50%"><img src="docs/screenshots/operator-create-tenant.png" alt="Create tenant form with the choice between a new Sent profile and linking an existing one"><br><sub>A tenant gets a new profile or links one the organization already has.</sub></td><td width="50%"><img src="docs/screenshots/operator-tenant-detail.png" alt="Tenant detail with the profile id, the readiness checklist, usage by day and recent messages"><br><sub>One tenant: profile, readiness, usage and messages.</sub></td></tr>
  <tr><td width="50%"><img src="docs/screenshots/tenant-inbox.png" alt="Tenant inbox with contacts, the send form and the message log"><br><sub>A tenant sends texts and follows each one to delivery.</sub></td><td width="50%"><img src="docs/screenshots/tenant-templates.png" alt="Templates page with the status of each template and the create form with variable detection"><br><sub>Templates show their review status, and the form checks the rules.</sub></td></tr>
  <tr><td width="50%"><img src="docs/screenshots/tenant-readiness.png" alt="Readiness page with the profile, the US sender, the registration, replies and approved templates all done"><br><sub>The readiness page names the next step for each open item.</sub></td><td width="50%"><img src="docs/screenshots/tenant-usage.png" alt="Usage page with sent, delivered and failed counts per day"><br><sub>Usage per UTC day, with the price as reported by Sent.</sub></td></tr>
</table>

## How it works

One Next.js app serves the operator console, the tenant portal, the JSON API and the webhook endpoint. Tenants, users, contacts, messages and processed webhook events live in SQLite, or in Postgres when `DATABASE_URL` is set.

<p align="center">
  <img src="docs/flow.svg" alt="Operator console and tenant portal send JSON requests to the API layer, which checks the signed session, scopes every query by tenant and calls the Sent API with the organization key and the tenant's x-profile-id. Sent posts signed webhooks with the profile id back to the app" width="100%">
</p>

1. The operator creates a tenant such as Maple Street Dental. The app inserts the tenant and its owner, asks Sent to create a sender profile with an idempotency key, saves the profile id and reads the profile's readiness.
2. The owner signs in with the one time password, adds contacts and sends a free text or an approved template. The app inserts a `queued` message row, then calls Sent with that tenant's `x-profile-id`.
3. Sent delivers the text or fails it, and posts a signed webhook whose `payload.account_id` is the profile id. The app updates only that tenant's message.
4. The tenant sees the status, the reason and the price as reported by Sent. The operator sees totals and the readiness of every tenant.

The guides cover the rest:

- A tenant gets its Sent profile in one of two ways. The operator creates a new one, or links a profile the organization already has on Sent, which suits a platform whose customers are already set up there. A linked profile keeps its own registration, billing and sender, and deleting the tenant never deletes it from Sent. See [creating or linking a profile](docs/tenants-and-profiles.md#creating-or-linking-a-profile).
- Isolation has three layers. The tenant id comes only from the signed session. Every store query is scoped by tenant, and an id of another tenant answers 404. Tenant code only gets a `ProfileApi`, which always sends `x-profile-id`. See [security](docs/security.md#tenant-isolation).
- A tenant is `provisioning`, `ready`, `needs_attention` or `failed`. A failed create stays visible with a Retry action, and a profile that cannot be saved is deleted again. See [tenants and profiles](docs/tenants-and-profiles.md#creating-a-profile).
- Readiness has six items: Profile, Sender, Registration, Replies, Templates and Other countries. See [the checklist](docs/tenants-and-profiles.md#the-readiness-checklist).
- Usage counts sent, delivered and failed messages per UTC day, with the price as reported by Sent and no currency. See [usage](docs/features.md#usage).
- Webhooks are verified, deduplicated, attributed by `payload.account_id` and applied in order. The app is outbound only: `message.received` is acknowledged and ignored. See [webhooks](docs/tenants-and-profiles.md#webhooks-and-attribution).

## Configuration

All settings are environment variables, usually kept in `.env`. [`.env.example`](.env.example) lists each one with a comment. Invalid values stop the app at startup with one message that lists every problem.

| Variable | Default | Description |
| --- | --- | --- |
| `SENT_DM_API_KEY` | required | Sent organization API key. It stays on the server |
| `SENT_SANDBOX` | `false` in code, `true` in `.env.example` | Only the text `true` turns sandbox mode on. Sent then answers with sample data and delivers nothing |
| `SENT_DM_WEBHOOK_SECRET` | empty | Signing secret of the webhook. Without it the webhook answers 503 and startup warns |
| `OPERATOR_PASSWORD` | required | Password of the operator console. At least 8 characters, a warning under 12. Values that start with `change-me` are refused |
| `SESSION_SECRET` | required | Signs the session cookies. At least 32 characters. Values that start with `change-me` are refused |
| `PLATFORM_NAME` | `Northwind Messaging` | Name shown in the pages, up to 60 characters |
| `DEFAULT_COUNTRY_CODE` | `+1` | Prefix added to phone numbers typed without one. Must look like `+1` or `+44` |
| `HOME_COUNTRY` | `US` | Two letter ISO code of the market that the readiness checklist and the tenant status are about |
| `PUBLIC_BASE_URL` | empty | Public address of the app, `https://` (plain `http://` only for localhost), without credentials, query or fragment. Platform setup checks that Sent holds a webhook for `<address>/webhooks/sent`. When empty, the address of the request is used, and with `TRUST_PROXY` set the `X-Forwarded-Proto` and host headers are read |
| `PRIVACY_URL` | empty | Link shown in the page footer. Must start with `http://` or `https://` |
| `TERMS_URL` | empty | Link shown in the page footer. Must start with `http://` or `https://` |
| `SENDS_PER_HOUR_PER_TENANT` | `200` | Messages one tenant can send in a rolling hour, 1 to 1,000,000 |
| `MAX_RECIPIENTS_PER_SEND` | `50` | Recipients allowed in one send, 1 to 1000 |
| `PORT` | `3000` | HTTP port, 1 to 65535 |
| `TRUST_PROXY` | empty | Number of reverse proxies in front of the app, a positive whole number. The client address is the entry that many places from the right of `X-Forwarded-For`. `X-Real-IP` is never read. Unset, or with fewer entries than the number, the address is unknown and the per address sign in limit is skipped, while the per email and operator limits stay. Set `1` behind one proxy |
| `DATABASE_PATH` | `./data/platform.db` | SQLite file, used when no database URL is set |
| `DATABASE_URL` | empty | Postgres connection string. When set, Postgres is used instead of SQLite. `POSTGRES_URL` is read when `DATABASE_URL` is empty. TLS and certificate verification follow the connection string, so a remote database that requires TLS needs `?sslmode=require` |


The text length limit is fixed at 1000 characters and is not a setting. On Vercel the app refuses to start without a Postgres URL. The Sent SDK also reads `SENT_BASE_URL`, which the offline setup uses to point the app at the mock. Sent itself does not need it.

## HTTP API

All routes answer JSON with `Cache-Control: no-store`. A `POST`, `PATCH` or `DELETE` under `/api/` must be `application/json`. When it carries an `Origin` header, that host must be the request host, otherwise the answer is 403. Request bodies are limited to 100 KB. An error has the shape `{ "error": "...", "code"?: "...", "fix"?: "..." }`. The JSON types are in [`lib/client/types.ts`](lib/client/types.ts).

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/healthz` | none | Liveness check. It does not read the database or call Sent |
| `GET` | `/api/config` | none | Public settings: platform name, sandbox flag, default country code, home country, links and send limits |
| `POST` | `/webhooks/sent` | signature | Receives Sent webhooks. Not subject to the CSRF check |
| `GET` | `/api/operator/session` | none | Says whether the caller has a valid operator session |
| `POST` | `/api/operator/login` | none | Signs in with `{ "password": "..." }` and sets `operator_session`. Locked after 5 failures in 5 minutes |
| `POST` | `/api/operator/logout` | none | Clears the operator cookie |
| `GET` | `/api/operator/setup` | operator | Platform setup: `PlatformSetup` with the checklist items `key`, `brand`, `campaign`, `us_number`, `webhook`, `webhook_secret` and `sandbox`, `canCreateTenants`, `canRegisterUsNumbers` and the commands to run. Read from Sent without `x-profile-id`, cached for 60 seconds, and a failed read turns only its own items pending. In sandbox mode Sent is not called |
| `POST` | `/api/operator/setup/refresh` | operator | Reads the Platform setup from Sent again and returns it |
| `GET` | `/api/operator/profiles` | operator | Lists the profiles of the organization that no tenant uses yet, as `{ "profiles": [{ id, name, shortName, status, usSender }] }`, for linking one. Read only. `status` is the best state of the profile's text senders, or `NO_SENDER`, because Sent keeps no status on the profile itself. A tenant session gets 401, and no tenant route lists profiles |
| `GET` | `/api/operator/tenants` | operator | Lists tenants with status and 30 day usage, plus totals |
| `POST` | `/api/operator/tenants` | operator | Creates a tenant and its Sent profile. Returns the one time owner password. 400, 409 (`name_taken`, `short_name_taken`, `email_taken`) or 502 on failure. With `existingProfileId` it links that profile of the organization instead and makes no create call: 404 `profile_not_found` when the organization has no such profile, 409 `profile_linked` when another tenant already uses it, and 400 when `inheritCompliance`, `billing` or `usNumber` is sent with it, because a linked profile keeps its own settings. The optional boolean `usNumber` (default `false`) asks Sent for one US number (`channels.sms` with country `US` and number type `TEN_DLC`) in the same call and needs `inheritCompliance: true`, otherwise the answer is 400 and Sent is not called. Sent may answer 202 while the number is assigned |
| `GET` | `/api/operator/tenants/:id` | operator | Tenant detail: profile, cached readiness, usage by day, recent messages and users |
| `DELETE` | `/api/operator/tenants/:id` | operator | Deletes the Sent profile, then the tenant and everything it owns. A Sent refusal keeps the tenant and answers 502. For a linked tenant Sent is never called: only the tenant is removed here. The answer is `{ ok, profileDeleted, message }`, and `profileDeleted` is `false` when the profile was left on Sent |
| `POST` | `/api/operator/tenants/:id/refresh` | operator | Reads the readiness from Sent again and updates the status |
| `POST` | `/api/operator/tenants/:id/retry` | operator | Retries profile creation for a `failed` tenant that has no profile id. Any other state answers 409 |
| `POST` | `/api/operator/tenants/:id/reset-password` | operator | Sets a new one time password for the owner and returns it |
| `POST` | `/api/tenant/login` | none | Signs in with `{ "email", "password" }` and sets `tenant_session`. Locked per email and per address after 5 failures in 5 minutes |
| `POST` | `/api/tenant/logout` | none | Clears the tenant cookie |
| `GET` | `/api/tenant/me` | tenant | The tenant, the user, the sandbox flag and the platform name |
| `POST` | `/api/tenant/password` | tenant | Changes the password with `{ "current", "next" }`. The new one has 10 to 200 characters |
| `GET` | `/api/tenant/contacts` | tenant | Lists the tenant's contacts |
| `POST` | `/api/tenant/contacts` | tenant | Adds a contact `{ "name", "phone" }`. A duplicate phone number answers 409 |
| `DELETE` | `/api/tenant/contacts/:id` | tenant | Deletes a contact. An id of another tenant answers 404 |
| `POST` | `/api/tenant/messages` | tenant | Sends to `contactIds` and `phones`. The body has either `text` or `templateId` with `parameters`, never both. Answers 202 with one entry per recipient. 409 `template_not_approved` for a template that is not approved, 404 for an unknown template, 429 over the hourly limit |
| `GET` | `/api/tenant/messages` | tenant | The message log, newest first. `limit` 1 to 100 (default 25), `status`, and an opaque `cursor` |
| `GET` | `/api/tenant/templates` | tenant | The profile's templates with status (`PENDING`, `APPROVED`, `REJECTED` or `OTHER`), body and variables. Read live from Sent and cached for 60 seconds. Empty in sandbox mode |
| `POST` | `/api/tenant/templates` | tenant | Creates a template `{ "name", "body" }` with `{{variable}}` blanks and submits it for review. Answers 201 with status `PENDING`. 400 `invalid_template` for a broken draft, 409 `sandbox` in sandbox mode |
| `GET` | `/api/tenant/readiness` | tenant | The readiness checklist, up to 60 seconds old |
| `GET` | `/api/tenant/usage` | tenant | Usage per UTC day. `days` 1 to 90 (default 30) |

## Project layout

```text
multi-tenant-messaging-starter/
├── .github/                    CI, CodeQL, dependency review and Dependabot settings
├── app/
│   ├── operator/               Operator pages: sign in, tenant list, Platform setup, create form, tenant detail
│   ├── tenant/                 Tenant pages: sign in, inbox, templates, readiness, usage, settings
│   ├── api/[...path]/route.ts  Every /api route, handled by src/api.ts
│   ├── error.tsx, not-found.tsx  Error and not found pages
│   ├── globals.css             Styles and the bundled Inter font
│   ├── healthz/route.ts        Liveness check
│   ├── layout.tsx, page.tsx    Root layout and landing page
│   └── webhooks/sent/route.ts  The Sent webhook endpoint
├── components/                 React components for the pages
├── docs/                       Guides, diagrams, the recording and the eight screenshots
├── lib/client/                 Browser helpers: types, fetch, formatters, template rules, form checks
├── public/fonts/               The Inter variable font and its license
├── scripts/                    Demo runner, init, webhook setup, mock Sent, seed, simulator, prose check
├── src/
│   ├── api.ts, http.ts, limits.ts            Every route written against Request and Response, CSRF checks, JSON helpers, client address, in memory rate limiter
│   ├── bootstrap.ts, config.ts, runtime.ts   Builds the store, the Sent client and the API from the validated environment, one runtime per process
│   ├── sent.ts, errors.ts                    The only code that calls the Sent SDK (OrganizationApi, ProfileApi), and readable messages for Sent errors
│   ├── tenants.ts, platform.ts, readiness.ts  Tenant lifecycle, Platform setup checklist, readiness checklist
│   ├── messages.ts, templates.ts             Sending, message log, usage, rate limit, and a profile's templates cached for 60 seconds
│   ├── webhook.ts, signature.ts              Webhook handler (attribution, early events, replay) and signature verification
│   ├── sessions.ts, passwords.ts, next-auth.ts   Signed cookies, scrypt hashing and the one time password generator, session checks for server rendered pages
│   ├── next-handler.ts                       Connects the Next.js route files to the API
│   └── store.ts, sql-store.ts, sqlite-store.ts, postgres-store.ts   Storage interface and types, the SQL shared by both stores, SQLite connection, Postgres connection with schema lock
├── tests/                      The test suite and the fake Sent client
├── .dockerignore, .gitignore, .vercelignore  Ignore lists. The last one keeps .env out of a Vercel upload
├── .env.example                Every setting with its default and a comment
├── biome.json                  Biome lint settings
├── CONTRIBUTING.md, SECURITY.md  How to contribute, how to report a vulnerability
├── Dockerfile, docker-entrypoint.sh  Container image, and the entrypoint that fixes data folder permissions, then drops root
├── instrumentation.ts          Starts the runtime and prints the startup notices
├── LICENSE                     MIT license
├── next.config.ts              Next.js settings and security headers
├── package.json, package-lock.json  Scripts, dependencies and locked versions
├── README.md                   This file
├── render.yaml                 Render blueprint
├── tsconfig.json               TypeScript settings
└── vercel.json                 Selects the Next.js framework on Vercel
```

## Testing

```bash
npm test
```

`npm test` runs `tsx --test --test-concurrency=1 tests/*.test.ts` against an in-memory SQLite database and a fake Sent client, so it never calls the Sent API. The runner must report 1548 tests on SQLite and 1550 on Postgres 14, all passing (two tests only run on Postgres). Set `TEST_DATABASE_URL` to run the suite against the Postgres store. The Postgres tests empty the tables of that database, so use a throwaway one:

```bash
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/platform_test npm test
```

`npm run check` adds the typecheck for the app, the scripts and the tests, Biome, the prose check and `npm audit`. CI runs the suite on SQLite and on Postgres and also builds the app.

The tests cover tenant isolation, sessions and passwords, webhooks, sending and usage, templates, readiness and Platform setup, both stores, profile linking and the offline stand in for Sent. [What the tests cover](docs/security.md#what-the-tests-cover) lists them. The dated runs against a real Sent account and the known gaps are in [going live](docs/going-live.md#what-has-been-verified-against-the-real-sent-api).

## Security

Details are in [docs/security.md](docs/security.md). [SECURITY.md](SECURITY.md) says how to report a problem.

- Sessions are HMAC signed cookies (`HttpOnly`, `SameSite=Lax`, `Secure` on HTTPS, 12 hours) bound to the password they were issued for, so a password reset, a password change or a new `OPERATOR_PASSWORD` ends the older sessions. The operator and tenant cookies use different signing domains. Passwords use scrypt and are compared in constant time.
- Sign in is limited to 5 failures in 5 minutes per address and per email, counted before the password is checked so parallel guesses cannot beat it. The operator limit also counts failures across all addresses, so repeated failures from anywhere lock out the operator too. Without `TRUST_PROXY` the address is unknown and only the per email and operator limits apply.
- Writes under `/api/` need `application/json` and a matching `Origin` when one is sent. Responses carry `nosniff`, `X-Frame-Options: DENY` and a strict referrer policy, and the API sends `Cache-Control: no-store`. The organization key and the webhook secret come from the environment and appear in no response and no log line.
- Not covered: per process rate limits, two factor sign in, a Content Security Policy and an audit trail.

## FAQ

**Why does a new tenant show Needs attention, and why did a text to a US number fail with `DELIVERY_003`?**

A sender is never inherited, so a new profile has no sender. Without one the profile only reaches countries where Sent runs a shared route, and the US is not one of them. Add a US sender to the profile and finish the 10DLC registration, which takes 1 to 7 business days. In sandbox mode every tenant shows Needs attention, because the sample checklist has no sender.

**How does a tenant get a US number?**

Choose Request a US number now on the create form, or send `usNumber: true` to `POST /api/operator/tenants`. The number is requested from Sent in the create call, needs the organization's brand and campaign, claims a real number and can cost money. Sent may answer 202 while it assigns the number, and the readiness checklist shows the sender as pending until it is `ACTIVE`. See [tenants and profiles](docs/tenants-and-profiles.md#the-sender-is-the-part-that-blocks-sending).

**Can a tenant use a profile that already exists on Sent?**

Yes. Choose Link an existing Sent profile on the create form, or send `existingProfileId` to `POST /api/operator/tenants`. Nothing is created on Sent, and the profile keeps its own registration, billing and sender. Deleting a linked tenant removes it from this app and never deletes the profile on Sent. See [creating or linking a profile](docs/tenants-and-profiles.md#creating-or-linking-a-profile).

**Why is the first message to a customer blocked?**

Sent allows free text only inside an open conversation window, which opens when the contact replies. A message to a contact that has not replied is blocked with `CONVERSATION_TEMPLATE_REQUIRED` even though Sent accepted the request. Send an approved template instead.

**Why is a template stuck in review?**

A new template starts `PENDING` and Sent decides when to approve it. The app reads the status live, caches it for 60 seconds, and refuses to send the template with 409 `template_not_approved` until it is `APPROVED`. A template created in the 2026-12-07 run was still in review when that run ended, so there is no measured review time. A `REJECTED` template cannot be edited here. Create a corrected one under a new name.

**Can each tenant use its own Sent API key?**

Not in this code. Sent returns a per profile API key once, when the profile is created, and the app discards it. It calls Sent with the organization key and an `x-profile-id` header. [Tenants and profiles](docs/tenants-and-profiles.md#the-per-profile-api-key) describes the per profile key pattern.

**What does sandbox mode do?**

Sent validates each request and answers with sample data. Nothing is delivered and reading a sandbox message back returns 404. A sandbox left on in production still answers 202 but never delivers, so check the sandbox badge in the top bar after every deploy.

## Limitations

- Outbound only. `message.received` events are acknowledged and ignored, and there is no reply inbox.
- No opt out handling beyond showing the reason Sent reports. A tenant that needs replies needs a sender that can receive them, such as a number, WhatsApp or RCS.
- One Sent organization key for the whole app, and one shared operator password.
- One owner user per tenant, created by the operator. No invitation flow, no password reset by email, no two factor sign in.
- Sessions cannot be revoked one by one. Sign out clears the cookie and is not server side revocation, and a copied cookie works until it expires after 12 hours or the password it is bound to changes.
- With SQLite, run one instance. With Postgres the hourly send limit is shared across instances, while the sign in limits and the readiness cache are still per process.
- The operator sign in lock counts failures from all addresses, so a stranger can lock the operator out for five minutes ([security](docs/security.md#sign-in-limits-and-the-lockout-trade-off)).
- A linked profile keeps its own registration, billing, sender and templates, which this app does not change, and deleting its tenant only unlinks it ([details](docs/tenants-and-profiles.md#creating-or-linking-a-profile)).
- Text only, with no media, scheduled sends, or WhatsApp and RCS sending.
- A tenant can list and create templates but not edit or delete them, and templates are never shared between tenants.
- No per tenant API key in the code ([pattern](docs/tenants-and-profiles.md#the-per-profile-api-key)).

## License

[MIT](LICENSE), copyright Sent.

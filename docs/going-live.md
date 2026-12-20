# Going live

A checklist for moving the app from sandbox to production, in dependency order. Registration takes days, so start it first.

## Quick path with a real key

1. Finish the organization onboarding in the Sent dashboard (KYC and a payment method).
2. Run `npm run init` with `SENT_DM_API_KEY` exported (or edit `.env` afterwards). It writes `.env` with generated secrets and sandbox mode on. `-- --live` turns sandbox mode off, `-- --public-url https://your-public-url` sets `PUBLIC_BASE_URL`, and `-- --force` overwrites an existing `.env`. It never prints secrets, so read the generated operator password from `.env`.
3. Start the app with `npm run dev`, sign in at `/operator` and open Platform setup at `/operator/setup`. It lists what the organization still lacks, such as the brand, a registered campaign or the webhook, with the next step for each. Fix the blocked items first.
4. Create a tenant. The profile is created at Sent, and its readiness shows what it still needs, usually a sender, a registration and an approved template. [Why a tenant may not be able to send](tenants-and-profiles.md#why-a-tenant-may-not-be-able-to-send) lists the cases.
5. Expose the app on a public HTTPS address, register the webhook with `npm run setup:webhook -- https://your-public-url` and put the printed signing secret into `.env`. Restart the app.
6. Sign in as the tenant owner, open Templates and create a template. It starts `PENDING`, and only an approved template can start a conversation with a customer.
7. Add a contact with the tester's own number (Sent rejects the fictional `555` numbers) and send the approved template. Free text works only after that contact has replied.

The numbered sections below are the full checklist. [features](features.md#from-first-message-to-first-delivery) describes the path from profile to first delivery.

## 0. Platform setup

Open `/operator/setup` first and again after each step below. It reads the organization from Sent and lists the key, brand, campaign, US sender, webhook, webhook secret and sandbox mode, each as done, pending or blocked, with the next step for every open item. [features](features.md#platform-setup) describes each item. Set `PUBLIC_BASE_URL` to the public address of the app so the webhook is checked against the right address. The page shows the webhook and the secret as blocked until step 7.

A missing brand, webhook or webhook secret blocks creating tenants. A missing campaign does not, but until a campaign is registered a tenant cannot have a US number and US texts fail with `DELIVERY_003`. Campaign review takes 1 to 7 business days. This page has not been compared with a live account, so read it against the Sent dashboard.

## What has been verified against the real Sent API

On 2026-12-07 the app ran with a real organization key (`SENT_SANDBOX=false`, no mock) behind a public tunnel, with a real webhook registered by `npm run setup:webhook`. Confirmed on the real API:

- Creating a tenant created a real sender profile (201), and it appeared in `GET /v3/sender-profiles`.
- `GET /v3/channels` with `x-profile-id` for a new profile returned `sms: []`, `whatsapp: null` and `rcs: null`. The readiness mapping reported the sender as blocked with the `DELIVERY_003` fix.
- The real webhook arrived with the v2 headers (`webhook-id`, `webhook-timestamp`, `webhook-signature`) and the signature verified. The event had `field: "message"` and `payload.account_id` equal to the profile id, so attribution worked. The events seen were `message.queued` and `message.blocked`.
- Free text to a contact that had not replied was blocked with `CONVERSATION_TEMPLATE_REQUIRED` ("Only a template message can be sent outside an open conversation window").
- A new profile has only three system templates (`Auto-Reply (HELP)`, `Auto-Reply (OPT_IN)`, `Auto-Reply (OPT_OUT)`), which the app hides. Templates are per profile and not inherited.
- A template needs a `multiChannel` body (an `sms` only body is refused with 400 `VALIDATION_001`), starts `PENDING`, and only an approved template can send. A send with a pending template was accepted (202) and then blocked with `BUSINESS_005`. The app refuses it earlier with 409 `template_not_approved`.
- Sent rejected the fictional `+1555010xxxx` numbers with 400 `VALIDATION_002`, and the app stored that message as failed with the real reason.
- A template send response carries the rendered text in `recipients[0].body`, which the app stores as the message body.

On 2026-12-08 the app was deployed to Vercel with a temporary Postgres database and a real Sent organization key. An operator signed in and created a tenant (a real sender profile), the tenant signed in and sent a text, and the real webhook arrived at the deployed address and updated the message. The repository carries a `.vercelignore` because a local `.env` that was uploaded once pointed the deployed app at the offline mock.

Also on 2026-12-08, a real create with `usNumber` was refused by Sent on an account whose organization had a brand on its US market but no registered campaign: "Your organization has no brand to inherit." Other profiles on that account that inherited only the brand sat in `PROVISIONING`. A tenant that must reach US phones needs a campaign of its own or an organization campaign, which takes 1 to 7 business days, so the request for a number only works after that. Sandbox validation on the same account accepted the request, so sandbox does not predict this refusal.

On 2026-12-09 the app ran on Vercel with a temporary Postgres database and the organization key of Sent Demo Inc. Confirmed on the real API:

- The operator console listed the 24 profiles of the account through `GET /v3/sender-profiles`.
- The existing profile Sent Hackathon was linked as a tenant and its status became ready. Readiness showed a profile that exists, an active US 10DLC sender, a registered brand and campaign, a number that can receive replies, 57 approved templates and the shared route for other countries.
- One template message (Order Shipped Notification, one variable) was sent to one phone number. Sent answered 202 queued, the signed webhook arrived, the message was attributed to the linked tenant by `payload.account_id`, and the status became `delivered` with a price of 0.0439 (USD per message as Sent reported it).
- A created tenant (Maple Street Dental) showed Needs attention, because a new profile has no sender and no approved template yet. An earlier created test tenant was deleted and its Sent profile was deleted with it. Deleting a linked tenant never deletes its profile, which the tests cover.

On 2026-12-09 the new create path (`POST /v3/sender-profiles`) was exercised by hand against the real account with a probe profile. Sent answered 201, the response had no `status` field, the profile had the three Auto-Reply templates, and a template created and submitted for review showed `PENDING`.

Not verified live:

- Creating a tenant with a US number. Sent refused it again on 2026-12-09, because the organization has no registered campaign to inherit. The 202 answer, the time Sent needs to assign a number and the cost of a number were never seen.
- A send from a newly created profile, which needs its own approved template and a sender. The review time of a new template was never measured: the template of the 2026-12-07 run was still in review when that run ended.
- Non US markets. The readiness mapping was confirmed live for a new profile with no channels and for a linked profile with an active US 10DLC sender. The shapes Sent returns for provisioning and rejected registration states come from the SDK types and were not checked against a live account.
- The Docker image was built and ran on this version on 2026-12-09: it became healthy, the operator login worked and the SQLite file was created in the volume. The Render blueprint was not run. Several instances behind a load balancer were not tried.

Treat the unverified steps as unproven.

## 1. Onboard the Sent organization

Creating a sender profile needs an onboarded organization: KYC done and a payment method on file. Otherwise Sent answers `AUTH_005` and the app says the organization is not onboarded. Finish both in the Sent dashboard before creating the first real tenant.

Create an organization API key in the dashboard for `SENT_DM_API_KEY`. It reaches every profile of the organization, so treat it like a database password.

## 2. Decide what each tenant inherits

Decide the two choices on the create form for each kind of tenant. The reasoning is in [tenants-and-profiles.md](tenants-and-profiles.md#what-a-profile-inherits).

- Brand and campaign: the organization's, or registered for the tenant. Inheriting takes all of the organization's brand and campaign. A profile with its own brand cannot inherit the campaign.
- Billing: the organization pays, or the profile has its own billing and its own payment method in Sent.

## 3. Get a sender for every tenant

A sender is never inherited, and without one a text to a US number ends `FAILED` with `DELIVERY_003` ([why](tenants-and-profiles.md#the-sender-is-the-part-that-blocks-sending)). For US tenants:

1. Add a US sender to the tenant's profile with `POST /v3/channels/sms` and the `x-profile-id` header, or in the Sent dashboard.
2. Make sure the profile has a registered brand and campaign, the organization's or its own.
3. Wait for the registration, 1 to 7 business days for US 10DLC. Until then the readiness checklist shows the sender as pending and the tenant has the status `needs_attention`.

A tenant that needs customer replies needs a number that can receive texts, or WhatsApp or RCS. An alphanumeric sender sends one way. This starter does not read replies: an incoming `message.received` event is acknowledged and ignored.

## 4. Get an approved template

Sent allows free text only inside an open conversation window, which opens when the contact replies. The first message to a customer must use an approved template. Templates are per profile, so each tenant creates its own.

1. The tenant opens Templates and creates a template with `{{variable}}` blanks. The page checks the rules before it sends anything.
2. The template starts `PENDING`. Sent decides when it is approved. The review of a new template has never been timed (the one from the 2026-12-07 run was still pending when that run ended), so plan for a wait of unknown length.
3. Only an `APPROVED` template can be sent. Before that the app answers 409 `template_not_approved`, because Sent would accept the send and block it later with `BUSINESS_005`.

The readiness Templates item is blocked until a template exists, pending while one is in review, and done when one is approved.

## 5. Test in sandbox first

Start with `SENT_SANDBOX=true`. Sent validates the requests, answers with sample data and delivers nothing. Reading a sandbox message back returns 404, so prices never appear. The app makes no readiness or templates calls in sandbox mode: the checklist is a labelled sample in which the sender is missing, so every sandbox tenant shows `needs_attention`, the template list is empty, creating a template answers 409 `sandbox` and a template send answers 404. Only free text can be sent. Sandbox proves the app and the flow, not the account.

For a dry run without a Sent account, use the mock and the seed data in [features](features.md#trying-the-app-offline). The mock accepts the fictional 555 numbers that real Sent rejects, and approves a template after a few seconds.

## 6. Prepare the hosting

- Serve the app over HTTPS. Session cookies get the `Secure` flag when the request is HTTPS or arrives with `X-Forwarded-Proto: https`.
- Use Postgres in production. Set `DATABASE_URL` (`POSTGRES_URL` also works). A remote database that requires TLS needs `?sslmode=require` in the URL. The app verifies the server certificate, and TLS follows the connection string. SQLite suits a single instance with a persistent disk. On Vercel a Postgres `DATABASE_URL` is required and the app refuses to start without it.
- Set `OPERATOR_PASSWORD` (12 or more characters) and a random `SESSION_SECRET` (`openssl rand -base64 48`). The app refuses the example values from `.env.example`.
- Behind one reverse proxy, set `TRUST_PROXY=1` (the Render blueprint already does). Without it the client address is unknown and the per address sign in limit is skipped, so only the per email and operator limits apply. The value must be the real number of proxies, and each proxy must append to `X-Forwarded-For` and not pass the client's value through unchanged. See [security.md](security.md#sign-in-limits-and-the-lockout-trade-off).
- The hourly send limit counts rows and inserts them in one transaction with a per tenant lock, so it holds across instances on Postgres. The sign in limits and the readiness cache are still per instance, so run one instance or accept those differences.
- Set `PRIVACY_URL` and `TERMS_URL` if the platform has them, and `HOME_COUNTRY` to the market the tenants send to.

### Render

[`render.yaml`](../render.yaml) describes a Docker web service on the `starter` plan with a 1 GB disk mounted at `/app/data`, so the default SQLite file survives restarts, and the health check path `/healthz`. `SENT_SANDBOX` is `true`, `SESSION_SECRET` is generated, `TRUST_PROXY` is `1`, and `SENT_DM_API_KEY`, `SENT_DM_WEBHOOK_SECRET` and `OPERATOR_PASSWORD` are asked for on creation. The webhook secret does not exist before the webhook is registered, so enter a placeholder and replace it under [After a deploy](#after-a-deploy). Add `PUBLIC_BASE_URL` with the `onrender.com` address once the service exists. Create the service with the Deploy to Render button or from the Render dashboard with New, Blueprint. To use Postgres, set `DATABASE_URL` and remove the disk. The blueprint was not run.

### Docker

```bash
docker build -t multi-tenant-messaging-starter .
docker run -p 3000:3000 --env-file .env -v platform-data:/app/data multi-tenant-messaging-starter
```

`--env-file` passes each line of `.env` as a variable and does not strip quotes, so write `KEY=value` without quotes. The volume holds the SQLite file in `/app/data`. The image reports its health at `/healthz` and Docker runs that check every 30 seconds, so `docker ps` shows `healthy` once the app is up. It starts as root only to make `/app/data` writable, then runs the app as the unprivileged `node` user. Leave the volume out and set `DATABASE_URL` to use Postgres. Without Docker, run `npm run build` and then `npm start`.

### Vercel

Vercel keeps no files between requests, so a Postgres `DATABASE_URL` (or the `POSTGRES_URL` that a Vercel Postgres integration sets) is required. Without it the app stops at startup with a message that says so. Add `?sslmode=require` when the provider requires TLS.

1. Create the database with a Vercel integration or take a URL from any Postgres provider.
2. Use the Deploy with Vercel button from the [README](../README.md#deploy). It asks for `SENT_DM_API_KEY`, `OPERATOR_PASSWORD`, `SESSION_SECRET` (random, 32 or more characters, for example `openssl rand -base64 48`) and `DATABASE_URL`.
3. After the first deploy add `PUBLIC_BASE_URL` and `TRUST_PROXY=1` in the project settings, plus any other variable from the configuration table in the [README](../README.md#configuration), and redeploy. A changed variable only applies to a new deployment.
4. The first request opens the connection and creates the tables when they are missing, under a Postgres advisory lock so that several cold instances do not collide.

Vercel runs the app as functions, so the sign in limits and caches are per instance. [`vercel.json`](../vercel.json) selects the Next.js framework, and [`.vercelignore`](../.vercelignore) keeps `.env` out of an upload. The repository carries it because a local `.env` that was uploaded once pointed a deployed app at the offline mock.

### After a deploy

The README lists the six steps. The detail is in sections 7 and 8 below: [register the webhook](#7-register-the-webhook), put the signing secret into the host settings as `SENT_DM_WEBHOOK_SECRET` and redeploy or restart, then create or link a tenant and read its readiness. Linking is the quickest check on an account that already has profiles, see [creating or linking a profile](tenants-and-profiles.md#creating-or-linking-a-profile). Set `SENT_SANDBOX=false` ([section 8](#8-turn-sandbox-off)) only when the sender, the registrations and an approved template are in place.

## 7. Register the webhook

Without a webhook, messages are handed to Sent but their status stays `queued` in the app, and later failures never show up.

1. Deploy the app so it has a public HTTPS address.
2. From a machine that has `SENT_DM_API_KEY` in `.env`, run:

   ```bash
   npm run setup:webhook -- https://your-platform.example
   ```

   The script registers `/webhooks/sent` for message events, inherited by every sender profile, and prints the signing secret once. Sent does not show it again. If a webhook for the same address exists, the script stops and asks for `--force`, which replaces it. `--write-env` also saves the secret in the local `.env`.
3. Put the secret in the hosting settings as `SENT_DM_WEBHOOK_SECRET` and restart the app. Until it is set, the endpoint answers 503 and the startup log warns about it.
4. Open Platform setup and press Check again. The webhook and webhook secret items should be done.
5. Create a tenant, send one text and check that its status moves past `queued`.

Events with an unknown profile id are stored in the `unattributed_events` table and acknowledged. If a tenant's messages stay at `queued`, look in that table for the profile id of the event.

## 8. Turn sandbox off

Set `SENT_SANDBOX=false` (or remove it) and restart. Any value other than the text `true` turns sandbox off. A sandbox left on in production is the most common mistake: Sent answers 202 and delivers nothing, while the app keeps the messages as accepted. The app shows a sandbox badge in the top bar and prints a notice at startup while sandbox mode is on. Check both after every deploy.

Then try one real tenant before onboarding others:

1. Create the tenant and open its readiness checklist. A new profile shows the sender blocked with the `DELIVERY_003` fix, which was confirmed on the real API. The shapes for an active US 10DLC sender were confirmed on 2026-12-09 for a linked profile. The shapes for provisioning and rejected registration come from the SDK types, so read the checklist against what the Sent dashboard shows for the profile.
2. Create a template and wait until it is `APPROVED`.
3. When the sender and the registration are active, add a contact with a real phone number that the tester controls and send the approved template.
4. Confirm that the status reaches `delivered` and the price appears. Both were seen on 2026-12-09 for a linked profile that already had an approved template and an active sender. They were not seen for a newly created profile.

## 9. Back up the database

The database holds tenants, password hashes, contacts, phone numbers and message bodies.

- Postgres: use the provider's automated backups, or `pg_dump`. Test a restore once.
- SQLite: the file is `DATABASE_PATH` (default `./data/platform.db`) with its `-wal` and `-shm` files next to it, because the app uses WAL mode. Copy it with `sqlite3 platform.db ".backup backup.db"` or stop the app before copying the files.

A restored database must still match Sent. A backup older than a tenant creation loses that tenant locally while its profile still exists at Sent, so delete the orphan profile in the dashboard.

## 10. Operate

- `GET /healthz` answers `{"ok":true}` and does not check the database or Sent. Use it for liveness only.
- Rotate `SENT_DM_API_KEY` in the Sent dashboard first, then update the environment. Changing `SESSION_SECRET` signs everyone out.
- The operator resets a lost owner password from the tenant detail page.
- Deleting a tenant removes its Sent profile and every message, contact and user it owns here. There is no undo. A linked tenant is the exception: only the tenant and what it owns here are removed, and its profile stays on Sent.

## Final checks

- Platform setup shows no blocked item, and `PUBLIC_BASE_URL` is set.
- The organization is onboarded and the key is in `SENT_DM_API_KEY`.
- Each tenant has a sender, a registration and at least one approved template, and the checklist says so.
- `SENT_SANDBOX` is `false` and the sandbox badge is gone.
- The webhook is registered, `SENT_DM_WEBHOOK_SECRET` is set and one test text reached `delivered`.
- The app runs over HTTPS on Postgres, with `TRUST_PROXY` set to the real number of proxies.
- A backup exists and a restore was tried.

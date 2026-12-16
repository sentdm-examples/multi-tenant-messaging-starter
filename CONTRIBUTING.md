# Contributing

## Setup

1. Install Node 22.13 or newer.
2. Run `npm install`.
3. To try the app without a `.env` file or a Sent account, run `npm run demo`. It starts an offline stand in for Sent and the app with three fictional demo tenants. Ctrl+C deletes its temporary files.
4. For a real setup, run `npm run init`. It writes `.env` with generated secrets and sandbox mode on, and it refuses to overwrite an existing `.env` unless `-- --force` is given. Keep `SENT_SANDBOX=true` during development.
5. Run `npm run dev`. It starts Next.js on port 3000 with a SQLite file in `data/`.

## Checks

Run `npm run check` before opening a pull request. It runs the typecheck for the app, the scripts and the tests, the Biome lint, the prose check, `npm test` and `npm audit`. CI runs the same steps and also runs `npm run build`.

`npm test` runs the tests in `tests/` against an in-memory SQLite database and a fake Sent client, so it never calls the Sent API. Set `TEST_DATABASE_URL` to a Postgres connection string to run the same suite against the Postgres store as well. The Postgres tests empty the tables of that database, so use a throwaway database.

```sh
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/platform_test npm test
```

To run one test file, use `npx tsx --test tests/<file>.test.ts`.

The prose check (`npm run lint:prose`) fails on dashes, stock marketing words, "not just X but Y" phrasing, placeholder names and bold label bullets. It is a local pattern check, not an AI detector. Add `lint-prose: ignore` to a line that has to stay as it is.

## Changing the store

The `Store` interface in `src/store.ts` has two implementations, `src/sqlite-store.ts` and `src/postgres-store.ts`. A change to one needs the same change in the other, and the shared test suite must pass on both. Schema statements stay idempotent so a restart on an existing database works.

## Sample data

Use fictional US businesses and `+1555010xxxx` phone numbers in tests, docs and screenshots. Never commit a real key, number or address.

## Pull requests

- Make one change per pull request.
- Explain why the change is needed, not only what it does.
- Do not write a `whsec_` signing secret as one literal, even a fake one: secret scanning flags it. Build it at run time with `fakeWhsec` from `tests/fake-secret.ts`. `tests/secret-literals.test.ts` fails if a tracked file holds one.
- Keep the existing style: strict TypeScript, no comments unless they are needed, and plain wording in docs and UI text.

## Reporting security issues

Open a private security advisory on GitHub. Do not file a public issue that contains credentials or phone numbers.

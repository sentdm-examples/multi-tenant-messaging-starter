import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { PostgresStore } from '../src/postgres-store';
import { COLUMN_UPGRADES, postgresUpgrades, schemaStatements, type SqlStore } from '../src/sql-store';
import { SqliteStore } from '../src/sqlite-store';
import { DuplicateError, type NewTenant, type Store } from '../src/store';
import { openTestStore, POSTGRES_URL, rawRows } from './store-open';

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 5, 12, 0, seconds));

let counter = 0;
const tenantInput = (over: Partial<NewTenant> = {}): NewTenant => {
  const n = ++counter;
  return {
    id: `pl${n}`,
    name: `Cedar Hill Bakery ${n}`,
    shortName: `Cedar ${n}`,
    inheritCompliance: false,
    usNumber: false,
    billing: 'organization',
    owner: { id: `plo${n}`, email: `owner${n}@cedar.example`, passwordHash: `hash-${n}` },
    ...over,
  };
};

// The tenants table as it was before us_number and profile_origin existed.
const FIRST_TENANTS = `CREATE TABLE tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL UNIQUE,
  short_name TEXT NOT NULL,
  short_name_key TEXT NOT NULL UNIQUE,
  profile_id TEXT UNIQUE,
  status TEXT NOT NULL,
  failure_reason TEXT,
  inherit_compliance INTEGER NOT NULL,
  billing TEXT NOT NULL,
  create_attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

// The table after the us_number column and before profile_origin.
const US_NUMBER_TENANTS = FIRST_TENANTS.replace('inherit_compliance INTEGER NOT NULL,', 'inherit_compliance INTEGER NOT NULL,\n  us_number INTEGER NOT NULL DEFAULT 0,');

const OLD_ROW = `INSERT INTO tenants (id, name, name_key, short_name, short_name_key, profile_id, status, inherit_compliance, billing, create_attempts, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, 'ready', 1, 'organization', 1, ?, ?)`;
const oldRowParams = (id: string, name: string, profileId: string) => [
  id,
  name,
  name.toLowerCase(),
  name.slice(0, 6),
  name.slice(0, 6).toLowerCase(),
  profileId,
  at(0).toISOString(),
  at(0).toISOString(),
];

// The SQLite store prunes old events in the background when it opens. Waiting for a prune of its own keeps that work
// from running against a database that the test has already closed.
const open = async (path: string) => {
  const store = new SqliteStore(path);
  await store.pruneEvents(new Date(0));
  return store;
};

describe(`the profile_origin column (${POSTGRES_URL ? 'postgres' : 'sqlite'})`, () => {
  let store: Store;
  let close: () => Promise<void>;

  beforeEach(async () => {
    ({ store, close } = await openTestStore());
  });
  afterEach(() => close());

  test('a tenant created without an origin reads created', async () => {
    const row = await store.createTenant(tenantInput(), at(0));
    assert.equal(row.profileOrigin, 'created');
    assert.equal(row.profileId, null);
  });

  test('a linked tenant is stored with its profile id in the same insert', async () => {
    const input = tenantInput({ profileId: 'prof-existing-1', profileOrigin: 'linked' });
    const row = await store.createTenant(input, at(0));
    assert.equal(row.profileId, 'prof-existing-1');
    assert.equal(row.profileOrigin, 'linked');
  });

  test('getTenant, getTenantByProfile and listTenants all read the origin', async () => {
    const input = tenantInput({ profileId: 'prof-existing-2', profileOrigin: 'linked' });
    await store.createTenant(input, at(0));
    assert.equal((await store.getTenant(input.id))?.profileOrigin, 'linked');
    assert.equal((await store.getTenantByProfile('prof-existing-2'))?.profileOrigin, 'linked');
    assert.deepEqual((await store.listTenants()).map((t) => t.profileOrigin), ['linked']);
  });

  test('two tenants keep their own origin', async () => {
    const linked = tenantInput({ profileId: 'prof-existing-3', profileOrigin: 'linked' });
    const created = tenantInput();
    await store.createTenant(linked, at(0));
    await store.createTenant(created, at(1));
    await store.setTenantProfile(created.id, 'prof-made-3', at(2));
    assert.equal((await store.getTenant(linked.id))?.profileOrigin, 'linked');
    assert.equal((await store.getTenant(created.id))?.profileOrigin, 'created');
  });

  test('the stored value is the word created or linked', async () => {
    await store.createTenant(tenantInput({ profileId: 'prof-existing-4', profileOrigin: 'linked' }), at(0));
    await store.createTenant(tenantInput(), at(1));
    const rows = await rawRows<{ profile_origin: string }>(store, 'SELECT profile_origin FROM tenants ORDER BY created_at');
    assert.deepEqual(rows.map((r) => r.profile_origin), ['linked', 'created']);
  });

  test('a status update, a profile update and an attempt count leave the origin alone', async () => {
    const input = tenantInput({ profileId: 'prof-existing-5', profileOrigin: 'linked' });
    await store.createTenant(input, at(0));
    await store.setTenantStatus(input.id, 'needs_attention', 'Waiting for Sent', at(1), null);
    await store.setTenantProfile(input.id, 'prof-existing-5', at(2));
    await store.nextCreateAttempt(input.id);
    assert.equal((await store.getTenant(input.id))?.profileOrigin, 'linked');
  });

  test('a row inserted without the column gets the default created', async () => {
    await (store as SqlStore).backend.run(OLD_ROW, oldRowParams('legacy-1', 'Harbor Realty', 'prof-old-1'));
    assert.equal((await store.getTenant('legacy-1'))?.profileOrigin, 'created');
  });

  test('a second tenant cannot take a profile that is already stored', async () => {
    await store.createTenant(tenantInput({ profileId: 'prof-existing-6', profileOrigin: 'linked' }), at(0));
    await assert.rejects(
      store.createTenant(tenantInput({ profileId: 'prof-existing-6', profileOrigin: 'linked' }), at(1)),
      (err: unknown) => err instanceof DuplicateError && err.field === 'profile',
    );
    assert.equal((await store.listTenants()).length, 1);
  });

  test('a profile taken by a created tenant cannot be linked either', async () => {
    const made = tenantInput();
    await store.createTenant(made, at(0));
    await store.setTenantProfile(made.id, 'prof-made-7', at(1));
    await assert.rejects(
      store.createTenant(tenantInput({ profileId: 'prof-made-7', profileOrigin: 'linked' }), at(2)),
      (err: unknown) => err instanceof DuplicateError && err.field === 'profile',
    );
  });

  test('a refused link leaves no tenant and no owner behind', async () => {
    await store.createTenant(tenantInput({ profileId: 'prof-existing-8', profileOrigin: 'linked' }), at(0));
    const second = tenantInput({ profileId: 'prof-existing-8', profileOrigin: 'linked' });
    await assert.rejects(store.createTenant(second, at(1)));
    assert.equal(await store.getTenant(second.id), undefined);
    assert.equal(await store.getUserByEmail(second.owner.email), undefined);
  });

  test('deleting a linked tenant frees its profile for a new link', async () => {
    const first = tenantInput({ profileId: 'prof-existing-9', profileOrigin: 'linked' });
    await store.createTenant(first, at(0));
    await store.deleteTenant(first.id);
    const again = await store.createTenant(tenantInput({ profileId: 'prof-existing-9', profileOrigin: 'linked' }), at(1));
    assert.equal(again.profileId, 'prof-existing-9');
  });
});

describe('the schema text for the origin column', () => {
  test('the tenants table declares profile_origin as not null text defaulting to created on both databases', () => {
    for (const dialect of ['sqlite', 'postgres'] as const) {
      const tenants = schemaStatements(dialect).find((statement) => statement.includes('CREATE TABLE IF NOT EXISTS tenants'));
      assert.match(tenants ?? '', /profile_origin TEXT NOT NULL DEFAULT 'created'/, dialect);
    }
  });

  test('every upgraded column is also in the create statement, so a new and an old database end up the same', () => {
    for (const dialect of ['sqlite', 'postgres'] as const) {
      const tenants = schemaStatements(dialect).find((statement) => statement.includes('CREATE TABLE IF NOT EXISTS tenants')) ?? '';
      for (const column of COLUMN_UPGRADES) assert.ok(tenants.includes(`${column.name} ${column.definition}`), `${dialect} ${column.name}`);
    }
  });

  test('the Postgres upgrade adds the column only when it is missing', () => {
    assert.ok(postgresUpgrades().includes("ALTER TABLE tenants ADD COLUMN IF NOT EXISTS profile_origin TEXT NOT NULL DEFAULT 'created'"));
  });
});

describe('opening a SQLite database that lacks the origin column', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'profile-origin-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const makeOld = (path: string, table = FIRST_TENANTS) => {
    const db = new DatabaseSync(path);
    db.exec(table);
    const insert = db.prepare(OLD_ROW);
    insert.run(...(oldRowParams('legacy-1', 'Harbor Realty', 'prof-old-1') as string[]));
    insert.run(...(oldRowParams('legacy-2', 'Lakeside Fitness', 'prof-old-2') as string[]));
    db.close();
  };

  const columns = (path: string) => {
    const db = new DatabaseSync(path);
    try {
      return db.prepare('PRAGMA table_info(tenants)').all() as { name: string; type: string; notnull: number; dflt_value: string | null }[];
    } finally {
      db.close();
    }
  };

  test('the first release table has neither column before the store opens it', () => {
    const path = join(dir, 'old.db');
    makeOld(path);
    const names = columns(path).map((c) => c.name);
    assert.ok(!names.includes('profile_origin'));
    assert.ok(!names.includes('us_number'));
  });

  test('opening it adds both columns, the origin as not null text with default created', async () => {
    const path = join(dir, 'old.db');
    makeOld(path);
    await (await open(path)).close();
    const column = columns(path).find((c) => c.name === 'profile_origin');
    assert.ok(column);
    assert.equal(column.type, 'TEXT');
    assert.equal(column.notnull, 1);
    assert.equal(column.dflt_value, "'created'");
    assert.ok(columns(path).some((c) => c.name === 'us_number'));
  });

  test('a table that already has us_number only gets the origin column', async () => {
    const path = join(dir, 'mid.db');
    makeOld(path, US_NUMBER_TENANTS);
    await (await open(path)).close();
    const names = columns(path).map((c) => c.name);
    assert.equal(names.filter((n) => n === 'us_number').length, 1);
    assert.equal(names.filter((n) => n === 'profile_origin').length, 1);
  });

  test('old rows read created and keep their profile and every other value', async () => {
    const path = join(dir, 'old.db');
    makeOld(path);
    const store = await open(path);
    try {
      const rows = await store.listTenants();
      assert.deepEqual(rows.map((r) => [r.id, r.profileOrigin, r.profileId, r.usNumber, r.status, r.billing]), [
        ['legacy-1', 'created', 'prof-old-1', false, 'ready', 'organization'],
        ['legacy-2', 'created', 'prof-old-2', false, 'ready', 'organization'],
      ]);
    } finally {
      await store.close();
    }
  });

  test('opening it twice is safe and keeps the rows', async () => {
    const path = join(dir, 'old.db');
    makeOld(path);
    await (await open(path)).close();
    const again = await open(path);
    try {
      assert.equal((await again.listTenants()).length, 2);
    } finally {
      await again.close();
    }
    assert.equal(columns(path).filter((c) => c.name === 'profile_origin').length, 1);
  });

  test('after the upgrade a profile can be linked and the old rows stay created', async () => {
    const path = join(dir, 'old.db');
    makeOld(path);
    const store = await open(path);
    try {
      const input = tenantInput({ profileId: 'prof-existing-new', profileOrigin: 'linked' });
      await store.createTenant(input, at(5));
      assert.equal((await store.getTenant(input.id))?.profileOrigin, 'linked');
      assert.equal((await store.getTenant('legacy-1'))?.profileOrigin, 'created');
      assert.equal((await store.getTenant('legacy-2'))?.profileOrigin, 'created');
    } finally {
      await store.close();
    }
  });

  test('a profile of an old row cannot be linked again after the upgrade', async () => {
    const path = join(dir, 'old.db');
    makeOld(path);
    const store = await open(path);
    try {
      await assert.rejects(
        store.createTenant(tenantInput({ profileId: 'prof-old-1', profileOrigin: 'linked' }), at(5)),
        (err: unknown) => err instanceof DuplicateError && err.field === 'profile',
      );
    } finally {
      await store.close();
    }
  });

  test('a fresh database file has the column from the start', async () => {
    const path = join(dir, 'fresh.db');
    await (await open(path)).close();
    assert.ok(columns(path).some((c) => c.name === 'profile_origin'));
  });

  test('a database that already has the column keeps its linked tenants', async () => {
    const path = join(dir, 'new.db');
    const first = await open(path);
    const input = tenantInput({ profileId: 'prof-existing-keep', profileOrigin: 'linked' });
    await first.createTenant(input, at(0));
    await first.close();
    const second = await open(path);
    try {
      assert.equal((await second.getTenant(input.id))?.profileOrigin, 'linked');
    } finally {
      await second.close();
    }
  });
});

describe('opening a Postgres database that lacks the origin column', { skip: POSTGRES_URL ? false : 'TEST_DATABASE_URL is not set' }, () => {
  test('the column is added, old rows read created and a second open changes nothing', async () => {
    const first = await PostgresStore.connect(POSTGRES_URL);
    await first.backend.run('TRUNCATE tenants, tenant_users, contacts, messages, seen_events, unattributed_events, pending_status');
    await first.backend.run('ALTER TABLE tenants DROP COLUMN profile_origin');
    await first.backend.run(OLD_ROW, oldRowParams('legacy-1', 'Harbor Realty', 'prof-old-1'));
    await first.close();

    const upgraded = await PostgresStore.connect(POSTGRES_URL);
    try {
      const columns = await rawRows<{ column_name: string; is_nullable: string }>(
        upgraded,
        "SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'tenants' AND column_name = 'profile_origin'",
      );
      assert.equal(columns.length, 1);
      assert.equal(columns[0]?.is_nullable, 'NO');
      assert.equal((await upgraded.getTenant('legacy-1'))?.profileOrigin, 'created');
      const input = tenantInput({ profileId: 'prof-existing-pg', profileOrigin: 'linked' });
      await upgraded.createTenant(input, at(3));
      assert.equal((await upgraded.getTenant(input.id))?.profileOrigin, 'linked');
    } finally {
      await upgraded.close();
    }

    const again = await PostgresStore.connect(POSTGRES_URL);
    try {
      assert.equal((await again.getTenant('legacy-1'))?.profileOrigin, 'created');
    } finally {
      await again.close();
    }
  });
});

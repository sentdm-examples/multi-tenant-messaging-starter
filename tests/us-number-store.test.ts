import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { PostgresStore } from '../src/postgres-store';
import { postgresUpgrades, schemaStatements, type SqlStore } from '../src/sql-store';
import { SqliteStore } from '../src/sqlite-store';
import type { NewTenant, Store } from '../src/store';
import { openTestStore, POSTGRES_URL, rawRows } from './store-open';

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 5, 12, 0, seconds));

let counter = 0;
const tenantInput = (over: Partial<NewTenant> = {}): NewTenant => {
  const n = ++counter;
  return {
    id: `us${n}`,
    name: `Maple Street Dental ${n}`,
    shortName: `Maple ${n}`,
    inheritCompliance: true,
    usNumber: false,
    billing: 'organization',
    owner: { id: `uo${n}`, email: `owner${n}@maple.example`, passwordHash: `hash-${n}` },
    ...over,
  };
};

// The tenants table as the first release created it, before the us_number column existed.
const OLD_TENANTS = `CREATE TABLE tenants (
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

const OLD_ROW = `INSERT INTO tenants (id, name, name_key, short_name, short_name_key, status, inherit_compliance, billing, create_attempts, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, 'ready', 1, 'organization', 1, ?, ?)`;
const oldRowParams = (id: string, name: string) => [id, name, name.toLowerCase(), name.slice(0, 6), name.slice(0, 6).toLowerCase(), at(0).toISOString(), at(0).toISOString()];

// The SQLite store prunes old events in the background when it opens. Waiting for a prune of its own keeps that work
// from running against a database that the test has already closed.
const open = async (path: string) => {
  const store = new SqliteStore(path);
  await store.pruneEvents(new Date(0));
  return store;
};

describe(`the us_number column (${POSTGRES_URL ? 'postgres' : 'sqlite'})`, () => {
  let store: Store;
  let close: () => Promise<void>;

  beforeEach(async () => {
    ({ store, close } = await openTestStore());
  });
  afterEach(() => close());

  test('a tenant created without a number reads false', async () => {
    const row = await store.createTenant(tenantInput(), at(0));
    assert.equal(row.usNumber, false);
  });

  test('a tenant created with a number reads true', async () => {
    const row = await store.createTenant(tenantInput({ usNumber: true }), at(0));
    assert.equal(row.usNumber, true);
  });

  test('getTenant, getTenantByProfile and listTenants all read the value', async () => {
    const input = tenantInput({ usNumber: true });
    await store.createTenant(input, at(0));
    await store.setTenantProfile(input.id, 'prof-us', at(1));
    assert.equal((await store.getTenant(input.id))?.usNumber, true);
    assert.equal((await store.getTenantByProfile('prof-us'))?.usNumber, true);
    assert.deepEqual((await store.listTenants()).map((t) => t.usNumber), [true]);
  });

  test('two tenants keep their own value', async () => {
    const withNumber = tenantInput({ usNumber: true });
    const without = tenantInput({ usNumber: false });
    await store.createTenant(withNumber, at(0));
    await store.createTenant(without, at(1));
    assert.equal((await store.getTenant(withNumber.id))?.usNumber, true);
    assert.equal((await store.getTenant(without.id))?.usNumber, false);
  });

  test('the stored value is 1 or 0', async () => {
    const withNumber = tenantInput({ usNumber: true });
    const without = tenantInput({ usNumber: false });
    await store.createTenant(withNumber, at(0));
    await store.createTenant(without, at(1));
    const rows = await rawRows<{ id: string; us_number: number | string }>(store, 'SELECT id, us_number FROM tenants ORDER BY created_at');
    assert.deepEqual(rows.map((r) => Number(r.us_number)), [1, 0]);
  });

  test('a status update and a profile update leave the value alone', async () => {
    const input = tenantInput({ usNumber: true });
    await store.createTenant(input, at(0));
    await store.setTenantStatus(input.id, 'needs_attention', 'Waiting for Sent', at(1), null);
    await store.setTenantProfile(input.id, 'prof-keep', at(2));
    await store.nextCreateAttempt(input.id);
    assert.equal((await store.getTenant(input.id))?.usNumber, true);
  });

  test('a row inserted without the column gets the default of false', async () => {
    await (store as SqlStore).backend.run(OLD_ROW, oldRowParams('legacy-1', 'Harbor Realty'));
    assert.equal((await store.getTenant('legacy-1'))?.usNumber, false);
  });
});

describe('the schema text', () => {
  test('the tenants table declares us_number as a not null integer defaulting to 0 on both databases', () => {
    for (const dialect of ['sqlite', 'postgres'] as const) {
      const tenants = schemaStatements(dialect).find((statement) => statement.includes('CREATE TABLE IF NOT EXISTS tenants'));
      assert.match(tenants ?? '', /us_number INTEGER NOT NULL DEFAULT 0/, dialect);
    }
  });

  test('the Postgres upgrade adds the column only when it is missing', () => {
    assert.deepEqual(postgresUpgrades(), [
      'ALTER TABLE tenants ADD COLUMN IF NOT EXISTS us_number INTEGER NOT NULL DEFAULT 0',
      "ALTER TABLE tenants ADD COLUMN IF NOT EXISTS profile_origin TEXT NOT NULL DEFAULT 'created'",
      'ALTER TABLE tenants ADD COLUMN IF NOT EXISTS ready_since TEXT',
    ]);
  });
});

describe('opening a SQLite database created with the old schema', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'us-number-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const makeOld = (path: string) => {
    const db = new DatabaseSync(path);
    db.exec(OLD_TENANTS);
    const insert = db.prepare(OLD_ROW);
    insert.run(...(oldRowParams('legacy-1', 'Harbor Realty') as string[]));
    insert.run(...(oldRowParams('legacy-2', 'Lakeside Fitness') as string[]));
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

  test('the old table has no us_number column before the store opens it', () => {
    const path = join(dir, 'old.db');
    makeOld(path);
    assert.ok(!columns(path).some((c) => c.name === 'us_number'));
  });

  test('opening it adds the column as a not null integer with default 0', async () => {
    const path = join(dir, 'old.db');
    makeOld(path);
    await (await open(path)).close();
    const column = columns(path).find((c) => c.name === 'us_number');
    assert.ok(column);
    assert.equal(column.type, 'INTEGER');
    assert.equal(column.notnull, 1);
    assert.equal(column.dflt_value, '0');
  });

  test('old rows read false and keep every other value', async () => {
    const path = join(dir, 'old.db');
    makeOld(path);
    const store = await open(path);
    try {
      const rows = await store.listTenants();
      assert.equal(rows.length, 2);
      assert.deepEqual(rows.map((r) => [r.id, r.usNumber, r.status, r.inheritCompliance, r.billing]), [
        ['legacy-1', false, 'ready', true, 'organization'],
        ['legacy-2', false, 'ready', true, 'organization'],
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
    assert.equal(columns(path).filter((c) => c.name === 'us_number').length, 1);
  });

  test('a tenant created after the upgrade can request a number and the old rows stay false', async () => {
    const path = join(dir, 'old.db');
    makeOld(path);
    const store = await open(path);
    try {
      const input = tenantInput({ usNumber: true });
      await store.createTenant(input, at(5));
      assert.equal((await store.getTenant(input.id))?.usNumber, true);
      assert.equal((await store.getTenant('legacy-1'))?.usNumber, false);
      assert.equal((await store.getTenant('legacy-2'))?.usNumber, false);
    } finally {
      await store.close();
    }
  });

  test('a database that already has the column is left as it is', async () => {
    const path = join(dir, 'new.db');
    const first = await open(path);
    const input = tenantInput({ usNumber: true });
    await first.createTenant(input, at(0));
    await first.close();
    const second = await open(path);
    try {
      assert.equal((await second.getTenant(input.id))?.usNumber, true);
    } finally {
      await second.close();
    }
  });

  test('a fresh database file has the column from the start', async () => {
    const path = join(dir, 'fresh.db');
    await (await open(path)).close();
    assert.ok(columns(path).some((c) => c.name === 'us_number'));
  });
});

describe('opening a Postgres database created with the old schema', { skip: POSTGRES_URL ? false : 'TEST_DATABASE_URL is not set' }, () => {
  test('the column is added, old rows read false and a second open changes nothing', async () => {
    const first = await PostgresStore.connect(POSTGRES_URL);
    await first.backend.run('TRUNCATE tenants, tenant_users, contacts, messages, seen_events, unattributed_events, pending_status');
    await first.backend.run('ALTER TABLE tenants DROP COLUMN us_number');
    await first.backend.run(OLD_ROW, oldRowParams('legacy-1', 'Harbor Realty'));
    await first.close();

    const upgraded = await PostgresStore.connect(POSTGRES_URL);
    try {
      const columns = await rawRows<{ column_name: string; is_nullable: string }>(
        upgraded,
        "SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'tenants' AND column_name = 'us_number'",
      );
      assert.equal(columns.length, 1);
      assert.equal(columns[0]?.is_nullable, 'NO');
      assert.equal((await upgraded.getTenant('legacy-1'))?.usNumber, false);
      const input = tenantInput({ usNumber: true });
      await upgraded.createTenant(input, at(3));
      assert.equal((await upgraded.getTenant(input.id))?.usNumber, true);
    } finally {
      await upgraded.close();
    }

    const again = await PostgresStore.connect(POSTGRES_URL);
    try {
      assert.equal((await again.getTenant('legacy-1'))?.usNumber, false);
    } finally {
      await again.close();
    }
  });
});

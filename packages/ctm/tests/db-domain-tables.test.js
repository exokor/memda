'use strict';

// Unit guard for the table-ownership invariant behind a boot failure: a table created by a base
// schema block but not registered base-resident makes the domain gate refuse to start its worker.
//
// Fixed by registering 'ctm_presence_keys' in lib/db-domains.js BASE_RESIDENT_TABLES (beside its
// mobile-auth siblings). This file is the permanent guard that keeps the invariant true for the NEXT
// table a base schema block adds.
//
// THE INVARIANT
// A schema block listed in BASE_SCHEMA_BLOCKS runs its DDL with a raw `db.exec(...)` on the handle
// it is handed, and every call site for it hands the BASE handle (task-manager.db) — see the list
// below for the exact call sites. So every table such a block creates PHYSICALLY EXISTS IN THE BASE
// FILE on every install, whatever domain it is classified into (lib/db-domain-tables.js
// TABLE_DOMAINS). Gate 4 (lib/domain-split-boot-assertion.js) only tolerates that once its domain is
// `flipped` when the table is registered in lib/db-domains.js's BASE_RESIDENT_TABLES — the canonical
// set, also used by `dbFor()`'s exemption (db/init/01.js:367 `DBFOR_NEVER_ROUTED_TABLES`) and by the
// migration's NEVER_SPLIT_TABLES. `ctm_pairing_requests` and `ctm_presence_keys` are both registered
// base-resident now, so gate4 is clean; before that entry, ctm_presence_keys (classified core at
// lib/db-domain-tables.js:318) refused to start the core worker.
//
// The discriminator is the HANDLE, not the classification: a block reached through a ROUTED handle
// (`dbFor`) legitimately creates a core-classified table in core.db instead — see the
// resource-lease counter-example in the list comment below.
//
// WHAT THIS FILE CHECKS
//   1. every table a base schema block creates is classified at all (Gate 2's precondition),
//   2. GUARD: every core-classified table a base schema block creates is registered base-resident
//      — no allowlist, so a SECOND such table cannot be added in silence (this is the test the
//      NEXT new table has to get past),
//   3. the Gate 4 check itself over the REAL mobile-auth schema under a flipped core — the
//      regression that fired on a flipped install, kept green.
//
// In-memory sqlite only — no port, no data dir, no bare db.initDb() (project CLAUDE.md rule).

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { TABLE_DOMAINS } = require('../lib/db-domain-tables');
const { BASE_RESIDENT_TABLES } = require('../lib/db-domains');
const { ensureMobileAuthSchema } = require('../lib/mobile-auth-device-tokens');
const { ensureMobilePushSchema } = require('../lib/mobile-push-store');
const { checkDomainFileOwnership, ROUTING_FLAG_SETTING_PREFIX } = require('../lib/domain-split-boot-assertion');

// The base schema blocks whose DDL lands in the base file by construction (see header). Keep this
// list to blocks that (a) run on the caller's handle and (b) are reached with the BASE handle on
// every boot; a block whose DDL is routed through the schema lane (`dbFor`/`ensureTableSchema`)
// already lands in the right file and needs no entry here.
//
// Both entries are reached with `S.dbModule.getDb()` (the raw base handle):
// server/init/04.js:945  S.mobileAuthStore.ensureMobileAuthSchema(S.dbModule.getDb())
// server/init/04.js:860  S.mobilePushStore.ensureMobilePushSchema(S.dbModule.getDb())
// (db/parts/05-migrate-to.js:701 runs the mobile-auth one during the migration ladder too.)
//
// Deliberately NOT listed: lib/resource-lease.js#ensureResourceLeaseSchema, whose `resource_leases`
// is classified 'core' and is NOT base-resident. Its DDL is reached through a ROUTED handle —
// after the flip, the live `resource_leases` sits in core.db while the base file
// only keeps `_retired_split__resource_leases` — so demanding base-residency for it here would be
// wrong (and would show up as a second, bogus Gate 4 violation, which a boot should not
// report). The discriminator is the HANDLE, not the classification.
const BASE_SCHEMA_BLOCKS = Object.freeze([
  {
    label: 'lib/mobile-auth-device-tokens.js#ensureMobileAuthSchema',
    create: ensureMobileAuthSchema,
  },
  {
    label: 'lib/mobile-push-store.js#ensureMobilePushSchema',
    create: ensureMobilePushSchema,
  },
]);

function tablesCreatedBy(create) {
  const db = new Database(':memory:');
  try {
    create(db);
    return db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((row) => row.name)
      .filter((name) => !name.startsWith('sqlite_'));
  } finally {
    db.close();
  }
}

test('every table the mobile-auth base schema block creates is classified in TABLE_DOMAINS', () => {
  const unclassified = [];
  for (const block of BASE_SCHEMA_BLOCKS) {
    const created = tablesCreatedBy(block.create);
    assert.ok(created.length > 0, `${block.label} created no tables — the fixture lost its shape`);
    for (const table of created) {
      if (!Object.prototype.hasOwnProperty.call(TABLE_DOMAINS, table)) unclassified.push(`${block.label}:${table}`);
    }
  }
  assert.deepEqual(unclassified, [], 'a table created by a base schema block is missing a TABLE_DOMAINS classification');
});

test('GUARD: a core-classified table created by a base schema block must be registered base-resident', () => {
  const offenders = [];
  for (const block of BASE_SCHEMA_BLOCKS) {
    for (const table of tablesCreatedBy(block.create)) {
      if (TABLE_DOMAINS[table] !== 'core') continue; // non-core classes are gated by their own domain check
      if (BASE_RESIDENT_TABLES.has(table)) continue;
      offenders.push(table);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    'a core-classified table is created in the BASE file by a raw-DDL schema block but is not in '
    + 'lib/db-domains.js BASE_RESIDENT_TABLES: once its domain is flipped, Gate 4 reads the live '
    + 'base-file copy as a dual-write hazard and refuses to start that domain\'s worker. Either '
    + 'register it base-resident (if its readers/writers use the base handle) or create it through '
    + 'the schema lane (`dbFor`/`ensureTableSchema`).',
  );
});

// The regression itself: the REAL mobile-auth schema block, in a base file whose core domain is
// already flipped. Gate 4 must come back clean. ctm_presence_keys is registered
// base-resident, so this runs unconditionally and fails if that registration is ever removed.
test('Gate 4: the real mobile-auth schema block is clean in the base file under a flipped core', () => {
  const firehose = new Database(':memory:');
  const core = new Database(':memory:');
  try {
    firehose.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT)');
    firehose
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
      .run(`${ROUTING_FLAG_SETTING_PREFIX}core`, JSON.stringify('flipped'));
    ensureMobileAuthSchema(firehose);
    core.exec("CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT DEFAULT '')");

    const result = checkDomainFileOwnership({
      firehose,
      core,
      routingFlags: { core: 'flipped' },
    });
    assert.deepEqual(
      result.violations,
      [],
      `gate4 must be clean for the real mobile-auth schema under a flipped core, got: ${JSON.stringify(result.violations)}`,
    );
    assert.equal(result.ok, true);
  } finally {
    firehose.close();
    core.close();
  }
});

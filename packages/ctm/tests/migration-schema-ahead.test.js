'use strict';

// CTM drives its ladder in
// two halves around the reserved v18 boundary, through the SAME
// _applyRegisteredMigrationSteps() helper.
//
//   - the PRE-v18 half builds a runner whose targetVersion is 17 while the shared
//     settings.schema_version is already past it. A stored version above that
//     runner's max is normal there, so it must tolerate it (allowSchemaAhead).
//   - the POST-v18 half IS CTM's real ladder: its targetVersion is the highest
//     registered migration, so a stored version above THAT means a newer process
//     already migrated the database, and it must fail closed with BRAIN_SCHEMA_AHEAD.
//
// The opt-out must therefore be per-call, never baked into the helper.
//
// The v92 ensure-only
// AI-title bookkeeping columns on ctm_sessions are covered at the BOTTOM of this file — folded in
// rather than added as a new tests/*.test.js, because tests/ sits at its lint/test-file-count ceiling
// (2571). Unlike the numbered ladder those suites exercise, v92 is reached from the boot ensures
// catalog (db/parts/05-migrate-to.js#_bootEnsuresCatalog), which is why the tail pin below still
// reads v64. (Renumbered v91 -> v92 by the main merge: main's v91-probe-receipts holds that number.)
// @test-inputs: ../lib/migrations/v92-session-title-ai-state.js ../lib/db-schema-source-files.js ../db/parts/05-migrate-to.js

const { test, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { createMigrationRunner } = require('@memda/shared/db-migration-runner');
// The real, pure release
// schema authority. It is injected into the VM sandbox below (the extracted
// `_defaultMigrationSteps()` source calls it), and used directly here as the mutation oracle:
// the real helper must accept the real ladder and refuse every drift from it.
const releaseContract = require('@memda/shared/release-contract');
const { extractFunctionSource } = require('./helpers/source-slice');

const QUIET_LOG = { warn() {}, error() {}, log() {} };
const DB_PATH = path.join(__dirname, '..', 'db.js');

// Exercise the real source slices without importing db.js (which owns live DB state).
// The only seams below live in this VM: this adds no production test-only registry API.
//
// `assertMigrationRegistry` is the REAL helper from packages/shared/release-contract.js by default, so
// the extracted `_defaultMigrationSteps()` really validates the registry it builds (only the
// migration bodies are sentinels). Tests that need to observe or count that call pass their own
// wrapper; a wrapper that does not delegate would prove nothing about the real contract.
function migrationMetadataVm({ assertMigrationRegistry = releaseContract.assertMigrationRegistry } = {}) {
  const source = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(DB_PATH));
  const factory = extractFunctionSource(source, '_defaultMigrationSteps', {
    kind: 'function', sourcePath: DB_PATH,
  }).text;
  const ladderInfo = extractFunctionSource(source, '_getMigrationLadderInfo', {
    kind: 'function', sourcePath: DB_PATH,
  }).text;
  const calledMigrations = [];
  const sandbox = { assertMigrationRegistry };
  for (const name of new Set(factory.match(/\bmigrateToV\d+\b/g) || [])) {
    sandbox[name] = () => {
      calledMigrations.push(name);
      throw new Error(`${name} must not run while reading migration metadata`);
    };
  }
  vm.createContext(sandbox);
  vm.runInContext(`
${factory}
${ladderInfo}
let _migrationSteps = _defaultMigrationSteps();
this.defaultSteps = () => _migrationSteps;
this.getInfo = _getMigrationLadderInfo;
this.injectHigher = () => {
  const next = Math.max(...Object.keys(_migrationSteps).map(Number), 18) + 1;
  _migrationSteps = {
    ..._migrationSteps,
    [next]: () => {
      throw new Error('injected migration must not run while reading metadata');
    },
  };
  return next;
};
this.emptyRegistry = () => { _migrationSteps = {}; };
`, sandbox);
  return { sandbox, calledMigrations };
}

/** A stand-in for a better-sqlite3 handle: the runner only needs exec/prepare/transaction. */
function fakeDb() {
  const execCalls = [];
  return {
    name: '/tmp/does-not-exist/task-manager.db',
    execCalls,
    exec(sql) { execCalls.push(String(sql)); },
    prepare() { return { get: () => ({ n: 1 }), all: () => [], run: () => {} }; },
    transaction(fn) { return (...args) => fn(...args); },
  };
}

/** Mirrors _applyRegisteredMigrationSteps()'s runner config for one half of the ladder. */
function halfLadderRunner(versions, storedVersion, { allowSchemaAhead = false } = {}) {
  const store = { value: storedVersion };
  const migrations = {};
  for (const v of versions) migrations[v] = { up: () => {}, label: `v${v}`, ownTransaction: true };
  const runner = createMigrationRunner({
    name: 'ctm',
    migrations,
    baseline: () => {},
    versionStore: { get: () => store.value, set: (_d, v) => { store.value = v; } },
    log: QUIET_LOG,
    allowSchemaAhead,
  });
  return { runner, store };
}

test("CTM's pre-v18 half tolerates a stored version above its own max", () => {
  const { runner, store } = halfLadderRunner([12, 15, 16, 17], 21, { allowSchemaAhead: true });
  const result = runner.apply(fakeDb(), { isFresh: false });
  assert.deepEqual(result.applied, [], 'nothing below the stamp is replayed');
  assert.equal(store.value, 21, 'the stamp must not move backwards');
});

test("CTM's post-v18 half fails closed when the database is ahead of the code", () => {
  const { runner, store } = halfLadderRunner([19, 20, 21], 22);
  assert.throws(
    () => runner.apply(fakeDb(), { isFresh: false }),
    (error) => {
      assert.equal(error.code, 'BRAIN_SCHEMA_AHEAD');
      assert.equal(error.name, 'SchemaAheadError');
      assert.equal(error.version, 22);
      assert.equal(error.targetVersion, 21);
      return true;
    },
  );
  assert.equal(store.value, 22, 'a refusal must not touch the stamp');
});

test('db.js passes allowSchemaAhead for the pre-v18 call only', () => {
  const source = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'db.js')));
  assert.match(
    source,
    /function _applyRegisteredMigrationSteps\(versions, \{[^)]*allowSchemaAhead = false/,
    'the helper must default to fail-closed and take the opt-out per call',
  );
  assert.match(
    source,
    /_applyRegisteredMigrationSteps\(preV18Versions, \{[\s\S]{0,400}?allowSchemaAhead: true/,
    'only the pre-v18 half may opt out',
  );
  const postCall = /_applyRegisteredMigrationSteps\(postV18Versions[^\n]*/.exec(source);
  assert.ok(postCall, 'the post-v18 call site must exist');
  assert.doesNotMatch(postCall[0], /allowSchemaAhead/, "CTM's real ladder must stay fail-closed");
});

test('migration metadata targets the highest default registered ladder version', () => {
  const { sandbox, calledMigrations } = migrationMetadataVm();
  const info = sandbox.getInfo();
  const ladderVersions = Array.from(info.ladderVersions);

  assert.equal(info.targetVersion, Math.max(...ladderVersions));
  assert.deepEqual(calledMigrations, [], 'metadata lookup must not execute migrations');
});

test('migration metadata target follows an injected higher registered version', () => {
  const { sandbox, calledMigrations } = migrationMetadataVm();
  const expectedHigher = Math.max(...Array.from(sandbox.getInfo().ladderVersions)) + 1;
  const injectedVersion = sandbox.injectHigher();
  const info = sandbox.getInfo();
  const ladderVersions = Array.from(info.ladderVersions);

  assert.equal(injectedVersion, expectedHigher);
  assert.equal(info.targetVersion, Math.max(...ladderVersions));
  assert.equal(info.targetVersion, expectedHigher);
  assert.deepEqual(calledMigrations, [], 'metadata lookup must not execute migrations');
});

test('migration metadata retains reserved v18 as the target for an empty registry', () => {
  const { sandbox, calledMigrations } = migrationMetadataVm();
  sandbox.emptyRegistry();
  const info = sandbox.getInfo();

  assert.deepEqual(Array.from(info.ladderVersions), [18]);
  assert.equal(info.targetVersion, 18);
  assert.deepEqual(calledMigrations, [], 'metadata lookup must not execute migrations');
});

// ---------------------------------------------------------------------------
// The real ladder
// against the reviewed release schema authority.
//
// The authority is packages/shared/release-schema.json (CTM versions 1..64, authority ctm-settings)
// through the pure adapter packages/shared/release-contract.js. The extracted default construction is
// executed with sentinel migration bodies that throw on contact, so nothing below can pass by
// running a migration: db.js itself is never imported and no database handle exists.
// ---------------------------------------------------------------------------

const CONTRACT_CODE = 'RELEASE_SCHEMA_CONTRACT_INVALID';

function assertRefusal(run, label) {
  assert.throws(run, (error) => {
    assert.equal(error.code, CONTRACT_CODE, `${label}: ${error.message}`);
    return true;
  }, `${label} must refuse with ${CONTRACT_CODE}`);
}

/** A fresh copy of the ladder the REAL default construction produced (VM-realm object literal,
 * sentinel step functions), so every mutation below starts from the real registry. */
function defaultCtmSteps() {
  return migrationMetadataVm().sandbox.defaultSteps();
}

test('the real default ladder covers the canonical CTM metadata with v18 reserved', () => {
  const { sandbox, calledMigrations } = migrationMetadataVm();
  const steps = sandbox.defaultSteps();
  const contract = releaseContract.releaseSchemaContract();
  const keysBefore = Object.keys(steps).map(Number).sort((a, b) => a - b);
  const returned = releaseContract.assertMigrationRegistry('ctm', steps, { reservedVersions: [18] });
  const info = sandbox.getInfo();

  assert.equal(keysBefore.length, 63, 'the CTM map carries 63 registered versions (v18 is not one)');
  assert.equal(keysBefore.includes(18), false, 'v18 stays outside the map as the domain-split boundary');
  // The helper hands the caller's own registry straight back — there is no separate ladder
  // descriptor, so the assertions below read the real db.js seam and the released contract.
  assert.equal(returned, steps, 'assertMigrationRegistry returns the exact registry object it validated');
  assert.deepEqual(Object.keys(returned).map(Number).sort((a, b) => a - b), keysBefore,
    "the returned registry keeps the caller's own keys, nothing added or removed");
  assert.deepEqual(Array.from(info.ladderVersions), [...keysBefore, 18].sort((a, b) => a - b));
  assert.equal(info.targetVersion, contract.targets.ctm);
  assert.equal(info.targetVersion, contract.migrationInputs.ctm.max);
  assert.equal(info.targetVersion, 64);
  assert.deepEqual(calledMigrations, [], 'reading ladder metadata must not execute a migration');
});

test('the actual default construction validates its own registry once, with v18 reserved', () => {
  const seen = [];
  const { sandbox, calledMigrations } = migrationMetadataVm({
    assertMigrationRegistry: (domain, steps, options) => {
      seen.push({ domain, steps, options });
      return releaseContract.assertMigrationRegistry(domain, steps, options);
    },
  });
  const steps = sandbox.defaultSteps();

  assert.equal(seen.length, 1, 'the real _defaultMigrationSteps() must validate exactly once per call');
  assert.equal(seen[0].domain, 'ctm');
  assert.equal(seen[0].steps, steps, 'the validated object must be the map the function returns');
  // `options` was built inside the VM, so it and its array carry the sandbox realm's prototypes:
  // assert the exact own-key shape and copy the array into this realm instead of comparing
  // prototypes neither side owns. The real helper still receives (and validates) this exact call.
  assert.deepEqual(Object.keys(seen[0].options), ['reservedVersions']);
  assert.deepEqual(Array.from(seen[0].options.reservedVersions), [18]);
  assert.deepEqual(calledMigrations, [], 'no migration body may run while the registry is asserted');
});

test('a mutated CTM registry is refused with RELEASE_SCHEMA_CONTRACT_INVALID', () => {
  const steps = defaultCtmSteps();
  const cases = [
    ['a missing version', () => {
      const copy = { ...steps };
      delete copy[7];
      return ['ctm', copy, { reservedVersions: [18] }];
    }],
    ['an extra version beyond the contract', () => ['ctm', { ...steps, 65: () => {} }, { reservedVersions: [18] }]],
    ['a non-callable step', () => ['ctm', { ...steps, 7: 'migrateToV7' }, { reservedVersions: [18] }]],
    ['a null step', () => ['ctm', { ...steps, 7: null }, { reservedVersions: [18] }]],
    ['a zero-padded key', () => ['ctm', { ...steps, '07': () => {} }, { reservedVersions: [18] }]],
    ['a zero key', () => ['ctm', { ...steps, 0: () => {} }, { reservedVersions: [18] }]],
    ['a fractional key', () => ['ctm', { ...steps, '1.5': () => {} }, { reservedVersions: [18] }]],
    ['a non-numeric key', () => ['ctm', { ...steps, v7: () => {} }, { reservedVersions: [18] }]],
    ['no reservation for v18', () => ['ctm', steps]],
    ['an empty reservation list', () => ['ctm', steps, { reservedVersions: [] }]],
    ['a duplicated reservation', () => ['ctm', steps, { reservedVersions: [18, 18] }]],
    ['a reservation that is also a registered step', () => ['ctm', steps, { reservedVersions: [17] }]],
    ['a fractional reservation', () => ['ctm', steps, { reservedVersions: [18.5] }]],
    ['a stringified reservation', () => ['ctm', steps, { reservedVersions: ['18'] }]],
    ['a zero reservation', () => ['ctm', steps, { reservedVersions: [0] }]],
    ['another domain', () => ['memda', steps, { reservedVersions: [18] }]],
    ['an unknown domain', () => ['CTM', steps, { reservedVersions: [18] }]],
    ['an array registry', () => ['ctm', [1, 2, 3], { reservedVersions: [18] }]],
    ['a null registry', () => ['ctm', null, { reservedVersions: [18] }]],
    ['a string registry', () => ['ctm', 'ladder', { reservedVersions: [18] }]],
  ];

  for (const [label, build] of cases) {
    assertRefusal(() => releaseContract.assertMigrationRegistry(...build()), label);
  }
  // The intact registry still passes, so every refusal above is a real drift check.
  releaseContract.assertMigrationRegistry('ctm', steps, { reservedVersions: [18] });
});

test('the contract derives both targets from the canonical version arrays', () => {
  const contract = releaseContract.releaseSchemaContract();

  assert.deepEqual(contract, {
    schema: 1,
    targets: { ctm: 64, memda: 123 },
    migrationInputs: { ctm: { min: 0, max: 64 }, memda: { min: 0, max: 123 } },
    readable: { ctm: { min: 64, max: 64 }, memda: { min: 123, max: 123 } },
    authorities: { ctm: 'ctm-settings', memda: 'sqlite-user-version' },
  });
  // Pre-migration input and post-migration readability are deliberately different contracts:
  // an older database must migrate before this code reads it, so readability refuses below the
  // target rather than claiming every older schema is directly readable.
  assert.notDeepEqual(contract.migrationInputs.ctm, contract.readable.ctm);
  assert.notDeepEqual(contract.migrationInputs.memda, contract.readable.memda);
});

test('the contract refuses malformed metadata variants', () => {
  const valid = () => ({
    schema: 1,
    domains: {
      ctm: { authority: 'ctm-settings', versions: [1, 2, 3] },
      memda: { authority: 'sqlite-user-version', versions: [1, 2, 3] },
    },
  });
  const withVersions = (domain, versions) => {
    const value = valid();
    value.domains[domain] = { ...value.domains[domain], versions };
    return value;
  };
  const cases = [
    ['a null value', () => null],
    ['an array', () => []],
    ['a string', () => 'schema'],
    ['a wrong schema number', () => ({ ...valid(), schema: 2 })],
    ['a missing schema number', () => {
      const value = valid();
      delete value.schema;
      return value;
    }],
    ['an unknown top-level key', () => ({ ...valid(), note: 'x' })],
    ['a missing domain', () => {
      const value = valid();
      delete value.domains.memda;
      return value;
    }],
    ['an extra domain', () => ({
      ...valid(),
      domains: { ...valid().domains, other: { authority: 'other', versions: [1] } },
    })],
    ['a wrong authority', () => ({
      ...valid(),
      domains: { ...valid().domains, ctm: { authority: 'user_version', versions: [1] } },
    })],
    ['an unknown domain key', () => ({
      ...valid(),
      domains: { ...valid().domains, ctm: { authority: 'ctm-settings', versions: [1], note: 'x' } },
    })],
    ['a non-array versions field', () => withVersions('ctm', { 1: true })],
    ['an empty versions array', () => withVersions('ctm', [])],
    ['a gap', () => withVersions('ctm', [1, 2, 4])],
    ['a duplicate', () => withVersions('ctm', [1, 1, 2])],
    ['descending versions', () => withVersions('ctm', [3, 2, 1])],
    ['a start above 1', () => withVersions('ctm', [2, 3])],
    ['a zero version', () => withVersions('ctm', [0, 1])],
    ['a negative version', () => withVersions('ctm', [-1])],
    ['a fractional version', () => withVersions('ctm', [1, 1.5])],
    ['a stringified version', () => withVersions('ctm', ['1'])],
  ];

  for (const [label, build] of cases) {
    assertRefusal(() => releaseContract.releaseSchemaContract(build()), label);
    assertRefusal(() => releaseContract.validateReleaseSchemaMetadata(build()), label);
  }
  // The intact metadata still validates, so every refusal above is a real shape check.
  assert.ok(releaseContract.validateReleaseSchemaMetadata(valid()));
});

test('the adapter never mutates its input and never leaks a mutable nested reference', () => {
  const input = {
    schema: 1,
    domains: {
      ctm: { authority: 'ctm-settings', versions: [1, 2] },
      memda: { authority: 'sqlite-user-version', versions: [1, 2, 3] },
    },
  };
  const before = JSON.parse(JSON.stringify(input));

  const validated = releaseContract.validateReleaseSchemaMetadata(input);
  const contract = releaseContract.releaseSchemaContract(input);

  assert.deepEqual(input, before, 'the caller input must be untouched');
  assert.equal(Object.isFrozen(input), false, 'the caller input must not be frozen by the adapter');
  assert.equal(Object.isFrozen(input.domains.ctm.versions), false, 'nested input arrays stay the caller\'s');
  assert.notEqual(validated, input);
  assert.notEqual(validated.domains.ctm.versions, input.domains.ctm.versions);

  // Non-canonical metadata drives the derived contract, so the arrays really are the authority.
  assert.deepEqual(contract.targets, { ctm: 2, memda: 3 });
  assert.deepEqual(contract.readable, { ctm: { min: 2, max: 2 }, memda: { min: 3, max: 3 } });

  for (const value of [validated, contract, contract.targets, contract.migrationInputs.ctm,
    contract.readable.memda, contract.authorities]) {
    assert.equal(Object.isFrozen(value), true, 'validated metadata and every derived level are frozen');
  }
  assert.throws(() => { contract.targets.ctm = 99; }, TypeError);
  assert.throws(() => { contract.migrationInputs.ctm.max = 99; }, TypeError);
  assert.throws(() => { contract.authorities.ctm = 'other'; }, TypeError);

  // Two calls never share a nested object, so one caller can never observe another's write.
  const first = releaseContract.releaseSchemaContract(input);
  const second = releaseContract.releaseSchemaContract(input);
  assert.notEqual(first, second);
  assert.notEqual(first.targets, second.targets);
  assert.notEqual(first.migrationInputs.ctm, second.migrationInputs.ctm);
  assert.deepEqual(first, second);
});

test("assertMigrationRegistry validates structure and returns the caller's own registry unchanged", () => {
  const called = [];
  const steps = {};
  for (let version = 1; version <= 123; version += 1) {
    steps[version] = () => {
      called.push(version);
      throw new Error('a migration step must never run while the registry is validated');
    };
  }
  const keysBefore = Object.keys(steps);
  const callablesBefore = keysBefore.map((key) => steps[key]);

  const returned = releaseContract.assertMigrationRegistry('memda', steps);

  assert.deepEqual(called, [], 'no migration step may run while the registry is validated');
  assert.equal(returned, steps, "the caller's own registry object is handed straight back");
  // A live application registry is the caller's own MUTABLE object: validation is structure-only,
  // so the helper must not replace, add, remove or freeze it. (The frozen checks above apply to
  // the pure metadata/contract data, never to an app registry.)
  assert.equal(Object.isFrozen(returned), false, 'the app registry must stay the caller\'s mutable object');
  assert.deepEqual(Object.keys(steps), keysBefore, 'no key may be added or removed');
  for (let index = 0; index < keysBefore.length; index += 1) {
    assert.equal(steps[keysBefore[index]], callablesBefore[index], `v${keysBefore[index]} keeps its own callable`);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// The v92 ensure-only
// AI-title bookkeeping columns on ctm_sessions. The bare-handle cases prove the guarded ALTER is
// idempotent and typed; the cloned-DB case proves the boot ensures catalog builds them on a fresh
// database.
const Database = require('better-sqlite3');
const { resolveDomainDbPath } = require('../lib/domain-db-paths');
const tempDb = require('./helpers/temp-db');
const { ensureSessionTitleAiStateSchema, SESSION_TITLE_AI_STATE_ALTERS } =
  require('../lib/migrations/v92-session-title-ai-state');

const AI_STATE_COLUMNS = ['title_ai_msg_count', 'title_ai_generations', 'title_ai_attempts', 'title_ai_next_at'];
function aiStateColumnNames(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

describe('v92 session-title AI state columns', () => {
  it('the ALTER literals are the contract (one literal per column)', () => {
    assert.deepEqual([...SESSION_TITLE_AI_STATE_ALTERS], [
      'ALTER TABLE ctm_sessions ADD COLUMN title_ai_msg_count INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE ctm_sessions ADD COLUMN title_ai_generations INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE ctm_sessions ADD COLUMN title_ai_attempts INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE ctm_sessions ADD COLUMN title_ai_next_at TEXT',
    ]);
  });

  it('adds the four columns on a bare handle and is a no-op on a second run', () => {
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE ctm_sessions (id TEXT, title TEXT)');
      ensureSessionTitleAiStateSchema({ getDb: () => db, log: { log() {} } });
      const afterFirst = aiStateColumnNames(db, 'ctm_sessions');
      for (const column of AI_STATE_COLUMNS) assert.ok(afterFirst.includes(column), `missing ${column} after first run`);

      ensureSessionTitleAiStateSchema({ getDb: () => db, log: { log() {} } });
      assert.deepEqual(aiStateColumnNames(db, 'ctm_sessions'), afterFirst, 'a second run must not change the columns');
    } finally {
      db.close();
    }
  });

  it('keeps existing rows, defaulting the three counters to 0 and next_at to NULL', () => {
    const db = new Database(':memory:');
    try {
      db.exec("CREATE TABLE ctm_sessions (id TEXT, title TEXT); INSERT INTO ctm_sessions (id, title) VALUES ('s1', 'kept')");
      ensureSessionTitleAiStateSchema({ getDb: () => db, log: { log() {} } });
      const row = db.prepare('SELECT * FROM ctm_sessions WHERE id = ?').get('s1');
      assert.equal(row.title, 'kept');
      assert.equal(row.title_ai_msg_count, 0);
      assert.equal(row.title_ai_generations, 0);
      assert.equal(row.title_ai_attempts, 0);
      assert.equal(row.title_ai_next_at, null);
    } finally {
      db.close();
    }
  });

  it('is a no-op when ctm_sessions does not exist (no throw, no stray table)', () => {
    const db = new Database(':memory:');
    try {
      ensureSessionTitleAiStateSchema({ getDb: () => db, log: { log() {} } });
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
      assert.deepEqual(tables, []);
    } finally {
      db.close();
    }
  });

  it('requires getDb (a typed TypeError, never a silent no-op)', () => {
    assert.throws(() => ensureSessionTitleAiStateSchema({}), (error) => error instanceof TypeError);
    assert.throws(() => ensureSessionTitleAiStateSchema({ log: { log() {} } }), (error) => error instanceof TypeError);
  });

  it('a fresh database carries the four columns (the boot ensures catalog built them)', async () => {
    await tempDb.withClonedDb(async (base, dir) => {
      const basePath = path.join(dir, 'task-manager.db');
      // ctm_sessions is 'core': the same file when the split is off, core.db once it is on.
      const candidates = [...new Set([resolveDomainDbPath('core', basePath), basePath])];
      let checked = false;
      for (const dbPath of candidates) {
        if (!fs.existsSync(dbPath)) continue;
        const handle = new Database(dbPath, { readonly: true });
        try {
          const present = handle.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ctm_sessions'").get();
          if (!present) continue;
          checked = true;
          const names = handle.prepare('PRAGMA table_info(ctm_sessions)').all().map((c) => c.name);
          for (const column of AI_STATE_COLUMNS) assert.ok(names.includes(column), `fresh DB is missing ${column}`);
          break;
        } finally {
          handle.close();
        }
      }
      assert.ok(checked, 'no resolved domain database carried ctm_sessions');
    });
  });
});

// ── Moved here from worker-restart-strand.test.js ─────────────────────────────
// This file already loads the DB fixture (temp-db), so these DB-backed index tests add no new
// import edge to the test-reach graph (lint/test-reach-baseline.json hubFilesOver25Pct).
const writeLock = require('../db/parts/03-write-lock');
const runMigrationsPart = require('../db/parts/13-run-migrations-2');
const { REQUIRED_INDEXES } = require('../lib/schema-indexes');

// (main-thread-hot-reads): the S4 stranded-worker read in
// lib/program/watchdog-wiring-deps.js#listStrandedWorkers runs on the main thread every watchdog
// tick (60 s). Its predicate used to be `(terminal_at IS NULL OR terminal_at = '') AND created_at < ?`
// -- a full `SCAN worker_sessions` (thousands of rows, each ~22 KB runtime_json/launch_json) even
// with an index on (terminal_at, created_at) present, because `terminal_at` is
// `TEXT NOT NULL DEFAULT ''` (db/parts/05-migrate-to.js): the `IS NULL` branch is provably
// always-false, and SQLite does not simplify the OR away, so it refuses to use the index.
//
// The fix is BOTH halves: the non-partial index `worker_sessions_terminal_created(terminal_at,
// created_at)` (db/parts/05-migrate-to.js) AND the plain-equality query
// `WHERE terminal_at = '' AND created_at < ?` (lib/program/watchdog-wiring-deps.js). The equality
// form IS index-served:
//   SEARCH worker_sessions USING INDEX worker_sessions_terminal_created (terminal_at=? AND created_at<?)
// The two select the same rows: the column is NOT NULL DEFAULT '', so `terminal_at IS NULL` can
// never match (pinned below by the NOT NULL rejection probe).
//
// The S4 SQL is read VERBATIM from its source file, so this test cannot pin a stale copy -- if the
// prepared string drifts, `readS4Sql()` fails or returns the new text and every plan assertion
// below re-measures the query that actually runs.
//
// TIER: UNIT (tests/). This block deliberately never spells `require('../db')` -- the classifier's
// integration signal (tools/classify-test-tier.js HEAVY_REQUIRE_RE). The domain handle comes from
// db/parts/03-write-lock's dbFor(), i.e. the production routing db.js uses.

const S4_SOURCE = path.join(__dirname, '..', 'lib', 'program', 'watchdog-wiring-deps.js');

// The sibling read the same index serves (db/parts/28-get-session-4.js#listTerminalWorkerSessionsSince).
const SINCE_SQL = "SELECT ctm_session_id, parent_ctm_session_id, terminal_at, generation, runtime_json FROM worker_sessions WHERE terminal_at >= ? AND parent_ctm_session_id <> '' ORDER BY terminal_at DESC LIMIT 500";
const SINCE_SOURCE = path.join(__dirname, '..', 'db', 'parts', '28-get-session-4.js');

const INDEX_NAME = 'worker_sessions_terminal_created';
const RUNTIME_JSON_BYTES = 22 * 1024;
const ROW_COUNT = 3000;      // the brief's realistic populated size
const UNFINISHED = 2;        // only the unfinished rows the S4 read must return
const CREATED_BEFORE = '2027-01-01T00:00:00.000Z';
const SINCE_BOUND = '2026-06-01T00:00:00.000Z';

// The EXACT prepared S4 SQL, read from source. If listStrandedWorkers is reworded (or drifts back
// to the OR form), this fails loudly rather than silently measuring a stale string.
function readS4Sql() {
  const src = fs.readFileSync(S4_SOURCE, 'utf8');
  const m = src.match(/handle\.prepare\("(SELECT [^"]*FROM worker_sessions WHERE terminal_at = '' [^"]*)"\)/);
  assert.ok(m, "listStrandedWorkers no longer prepares a plain `terminal_at = ''` stranded-worker query");
  return m[1];
}

// A ~22 KB JSON payload shaped like a real worker runtime blob. Synthetic values only.
function runtimeJsonFor(i) {
  const pad = 'x'.repeat(Math.max(0, RUNTIME_JSON_BYTES - 200));
  return JSON.stringify({ workerId: `worker-${i}`, status: 'running', log: pad });
}

function seedWorkerSessions(handle, { rows, unfinished }) {
  const insert = handle.prepare(
    `INSERT INTO worker_sessions
       (ctm_session_id, parent_ctm_session_id, parent_input, agent, route_alias, model,
        report_path, created_at, terminal_at, runtime_json, launch_json, generation)
     VALUES (?, '', '', 'claude', 'worker', 'example-model', '/tmp/report.md', ?, ?, ?, '{}', 1)`
  );
  const write = handle.transaction(() => {
    for (let i = 0; i < rows; i += 1) {
      // Unfinished rows carry terminal_at = '' -- the real "still running" shape. Finished rows
      // carry a non-empty terminal timestamp so the predicate excludes them.
      insert.run(
        `worker-${i}`,
        `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
        i < unfinished ? '' : '2026-01-01T01:00:00.000Z',
        runtimeJsonFor(i),
      );
    }
  });
  write();
}

function planOf(handle, sql, param) {
  const stmt = handle.prepare(`EXPLAIN QUERY PLAN ${sql}`);
  const rows = param === undefined ? stmt.all() : stmt.all(param);
  return rows.map((r) => r.detail).join(' | ');
}

test('the S4 source still prepares the plain-equality stranded-worker query (drift guard)', () => {
  const sql = readS4Sql();
  assert.match(sql, /WHERE terminal_at = '' AND created_at < \?$/,
    `S4 must use the plain-equality predicate, got: ${sql}`);
  assert.ok(!/IS NULL/.test(sql), `the dead IS NULL branch must be gone, got: ${sql}`);
});

test('the sorted-terminal lookup is pinned to its source (drift guard)', () => {
  assert.ok(fs.readFileSync(SINCE_SOURCE, 'utf8').includes(SINCE_SQL),
    'db/parts/28-get-session-4.js no longer contains the pinned listTerminalWorkerSessionsSince '
    + 'query verbatim -- re-sync SINCE_SQL');
});

test('EXPLAIN QUERY PLAN of the exact S4 SQL seeks worker_sessions_terminal_created, never SCAN', async (t) => {
  const s4Sql = readS4Sql();
  await tempDb.withClonedDb((base, dir) => {
    void base;
    void dir;
    const handle = writeLock.dbFor('worker_sessions');

    // The index must actually be present, or the plan assertion below would be vacuous.
    const present = handle.prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND name = ?"
    ).get(INDEX_NAME);
    assert.ok(present, `${INDEX_NAME} is present on a freshly migrated worker_sessions`);

    seedWorkerSessions(handle, { rows: ROW_COUNT, unfinished: UNFINISHED });
    handle.exec('ANALYZE worker_sessions');

    const plan = planOf(handle, s4Sql, CREATED_BEFORE);
    t.diagnostic(`S4 plan: ${plan}`);
    assert.match(plan, new RegExp(`USING INDEX ${INDEX_NAME}`),
      `the exact S4 query must seek the new index, got: ${plan}`);
    assert.ok(!/(^|\| )SCAN worker_sessions/.test(plan),
      `the exact S4 query must not full-scan worker_sessions, got: ${plan}`);
    assert.ok(!/USE TEMP B-TREE/.test(plan),
      `the exact S4 query must not build a temporary sort, got: ${plan}`);
  });
});

test('the index DOES serve the sibling listTerminalWorkerSessionsSince read, with no temp sort', async (t) => {
  await tempDb.withClonedDb((base, dir) => {
    void base;
    void dir;
    const handle = writeLock.dbFor('worker_sessions');
    seedWorkerSessions(handle, { rows: ROW_COUNT, unfinished: UNFINISHED });
    handle.exec('ANALYZE worker_sessions');

    const plan = planOf(handle, SINCE_SQL, SINCE_BOUND);
    t.diagnostic(`SINCE plan: ${plan}`);
    assert.match(plan, new RegExp(`USING INDEX ${INDEX_NAME}`),
      `terminal_at >= ? should seek the new index, got: ${plan}`);
    assert.ok(!/USE TEMP B-TREE/.test(plan),
      `the ordered range read must stream from the index, not sort, got: ${plan}`);
  });
});

test('the dropped IS NULL branch was provably dead: the column rejects NULL', async () => {
  await tempDb.withClonedDb((base, dir) => {
    void base;
    void dir;
    const handle = writeLock.dbFor('worker_sessions');
    assert.throws(
      () => handle.prepare(
        `INSERT INTO worker_sessions (ctm_session_id, agent, route_alias, report_path, created_at, terminal_at)
         VALUES ('null-probe', 'claude', 'worker', '/tmp/r.md', '2026-01-01T00:00:00.000Z', NULL)`
      ).run(),
      /NOT NULL constraint failed: worker_sessions\.terminal_at/,
      'terminal_at is NOT NULL, so the old OR\'s IS NULL branch could never match a row',
    );
  });
});

test('3000 rows x ~22 KB runtime_json with 2 unfinished returns exactly those 2', async () => {
  const s4Sql = readS4Sql();
  await tempDb.withClonedDb((base, dir) => {
    void base;
    void dir;
    const handle = writeLock.dbFor('worker_sessions');
    seedWorkerSessions(handle, { rows: ROW_COUNT, unfinished: UNFINISHED });

    const stored = handle.prepare('SELECT COUNT(*) AS n FROM worker_sessions').get().n;
    assert.equal(stored, ROW_COUNT, 'fixture wrote every row');

    // The blobs really are ~22 KB each (so this is the heavy read the index is meant to avoid).
    const blobBytes = handle.prepare('SELECT LENGTH(runtime_json) AS n FROM worker_sessions LIMIT 1').get().n;
    assert.ok(blobBytes >= RUNTIME_JSON_BYTES - 200 && blobBytes <= RUNTIME_JSON_BYTES + 200,
      `runtime_json is ~22 KB, got ${blobBytes}`);

    const rows = handle.prepare(s4Sql).all(CREATED_BEFORE);
    assert.equal(rows.length, UNFINISHED, `exactly ${UNFINISHED} unfinished rows returned`);
    assert.deepEqual(rows.map((r) => r.ctm_session_id).sort(), ['worker-0', 'worker-1']);
  });
});

test('running the migration entry twice succeeds (idempotent)', async () => {
  await tempDb.withClonedDb((base, dir) => {
    void base;
    void dir;
    const handle = writeLock.dbFor('worker_sessions');
    const indexRows = () => handle.prepare(
      "SELECT name, sql FROM sqlite_master WHERE type='index' AND name = ?"
    ).all(INDEX_NAME);

    // initDb already ran the ladder once (clone open); two more passes must be a clean no-op.
    assert.equal(indexRows().length, 1, 'the index exists after the first (clone) migration pass');
    assert.doesNotThrow(() => runMigrationsPart.runMigrations(), 'second migration pass');
    assert.doesNotThrow(() => runMigrationsPart.runMigrations(), 'third migration pass');

    const after = indexRows();
    assert.equal(after.length, 1, 'the index is still exactly one row -- not duplicated');
    assert.match(after[0].sql, new RegExp(`\\b${INDEX_NAME}\\b`));
  });
});

test('the index is declared in lib/schema-indexes.js with the exact production DDL', () => {
  const declared = REQUIRED_INDEXES.find((i) => i.name === INDEX_NAME);
  assert.ok(declared, `${INDEX_NAME} is in the required-index catalog (the drift guard would fail otherwise)`);
  assert.equal(declared.table, 'worker_sessions');
  assert.equal(declared.sql,
    `CREATE INDEX ${INDEX_NAME} ON worker_sessions(terminal_at, created_at)`);
});

'use strict';

// Tests for the CTM main-loop / DB-lock "once-for-all" fix — "one file owns
// each table (boot assertion + CI)", rename-at-flip.
//
// Pure synthetic 3-file fixture — never a bare db.initDb(), never the real DB
// path (project CLAUDE.md hard rule). Each file is a plain better-sqlite3
// handle with a HAND-BUILT schema (no dependency on domain-schema-init.js's
// synthetic DDL, so this test owns its own fixture shape independent of that module).

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const {
  DomainSplitGate4Violation,
  ROUTING_FLAG_SETTING_PREFIX,
  checkDomainFileOwnership,
  assertDomainFileOwnership,
  readDomainRoutingFlags,
} = require('../lib/domain-split-boot-assertion');
const { BASE_RESIDENT_TABLES } = require('../lib/db-domains');

const tmpDirs = [];
function mkTmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tmpDirs) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
});

function openHandle(dbPath) {
  const d = new Database(dbPath);
  d.pragma('journal_mode = WAL');
  return d;
}

// Real, TABLE_DOMAINS-classified table names (one per domain), matching
// lib/domain-schema-init.js's DEFAULT_SYNTHETIC_DDL choices — real
// production tables, not made-up names, so classification actually exercises
// db-domains.js.
//   ctm_sessions        -> core
//   transcript_events    -> firehose
//   ctm_runtime_events   -> telemetry
const CORE_TABLE = 'ctm_sessions';
const FIREHOSE_TABLE = 'transcript_events';
const TELEMETRY_TABLE = 'ctm_runtime_events';

function createCoreTable(d, name = CORE_TABLE) {
  d.exec(`CREATE TABLE ${name} (id TEXT PRIMARY KEY, title TEXT DEFAULT '')`);
}
function createFirehoseTable(d, name = FIREHOSE_TABLE) {
  d.exec(`CREATE TABLE ${name} (id INTEGER PRIMARY KEY AUTOINCREMENT, ctm_session_id TEXT NOT NULL)`);
}
function createTelemetryTable(d, name = TELEMETRY_TABLE) {
  d.exec(`CREATE TABLE ${name} (id INTEGER PRIMARY KEY AUTOINCREMENT, ctm_session_id TEXT NOT NULL)`);
}

function closeAll(fx) {
  for (const h of Object.values(fx)) {
    if (h && typeof h.close === 'function') { try { h.close(); } catch {} }
  }
}

// --- 1. correctly-split (post-flip) fixture: ok ----------------------------

test('Gate 4: passes for a correctly post-flip-split fixture (old base-file tables renamed to _retired_split__*)', () => {
  const dir = mkTmpDir('gate4-postflip-ok-');
  const firehose = openHandle(path.join(dir, 'task-manager.db'));
  const core = openHandle(path.join(dir, 'core.db'));
  const telemetry = openHandle(path.join(dir, 'telemetry.db'));
  try {
    createFirehoseTable(firehose);
    firehose.exec(`CREATE TABLE _retired_split__${CORE_TABLE} (id TEXT PRIMARY KEY)`);
    firehose.exec(`CREATE TABLE _retired_split__${TELEMETRY_TABLE} (id INTEGER PRIMARY KEY)`);
    createCoreTable(core);
    createTelemetryTable(telemetry);

    const result = checkDomainFileOwnership({
      core, firehose, telemetry,
      routingFlags: { core: 'flipped', telemetry: 'flipped' },
    });
    assert.equal(result.ok, true, `expected no violations, got: ${JSON.stringify(result.violations)}`);
    assert.deepEqual(result.violations, []);
    assert.deepEqual(result.checkedFiles.sort(), ['core', 'firehose', 'telemetry']);
  } finally {
    closeAll({ firehose, core, telemetry });
  }
});

// --- 2. legitimately mid-migration (pre-flip) fixture: ok -------------------

test('Gate 4: passes for a legitimately mid-migration (pre-flip) fixture — old tables still live+authoritative in the base file', () => {
  const dir = mkTmpDir('gate4-preflip-ok-');
  const firehose = openHandle(path.join(dir, 'task-manager.db'));
  const core = openHandle(path.join(dir, 'core.db'));
  const telemetry = openHandle(path.join(dir, 'telemetry.db'));
  try {
    // Base file still holds all three domains live — expected pre-flip.
    createCoreTable(firehose);
    createFirehoseTable(firehose);
    createTelemetryTable(firehose);
    // core.db already has an in-progress verify-before-rename COPY of the
    // core table — also fine: same domain, just not yet authoritative.
    createCoreTable(core);
    // telemetry.db hasn't started its copy yet — empty file, no tables.

    const result = checkDomainFileOwnership({
      core, firehose, telemetry,
      routingFlags: {}, // default: both pre-flip
    });
    assert.equal(result.ok, true, `expected no violations, got: ${JSON.stringify(result.violations)}`);
  } finally {
    closeAll({ firehose, core, telemetry });
  }
});

test('Gate 4: pre-flip is also the default when routingFlags is omitted entirely', () => {
  const dir = mkTmpDir('gate4-preflip-default-');
  const firehose = openHandle(path.join(dir, 'task-manager.db'));
  try {
    createCoreTable(firehose);
    createFirehoseTable(firehose);
    createTelemetryTable(firehose);
    const result = checkDomainFileOwnership({ firehose });
    assert.equal(result.ok, true);
  } finally {
    closeAll({ firehose });
  }
});

// --- 3. post-flip fixture with a live duplicate: FATAL ----------------------

test('Gate 4: fails loud for a post-flip fixture where a flipped domain\'s live table still exists in the base file (dual-write hazard)', () => {
  const dir = mkTmpDir('gate4-postflip-hazard-');
  const firehose = openHandle(path.join(dir, 'task-manager.db'));
  const core = openHandle(path.join(dir, 'core.db'));
  const telemetry = openHandle(path.join(dir, 'telemetry.db'));
  try {
    // The bug: core is marked flipped, but its old table was never renamed
    // away (or something wrote it back) — still LIVE in the base file.
    createCoreTable(firehose);
    createFirehoseTable(firehose);
    createCoreTable(core);
    createTelemetryTable(telemetry);

    const result = checkDomainFileOwnership({
      core, firehose, telemetry,
      routingFlags: { core: 'flipped' },
    });
    assert.equal(result.ok, false);
    assert.equal(result.violations.length, 1);
    assert.equal(result.violations[0].file, 'firehose');
    assert.equal(result.violations[0].table, CORE_TABLE);
    assert.equal(result.violations[0].domain, 'core');
    assert.match(result.violations[0].reason, /dual-write hazard/);

    // assertDomainFileOwnership throws + logs a single loud FATAL line.
    const logged = [];
    const logger = { error: (msg) => logged.push(msg) };
    assert.throws(
      () => assertDomainFileOwnership({ core, firehose, telemetry, routingFlags: { core: 'flipped' }, logger }),
      DomainSplitGate4Violation,
    );
    assert.equal(logged.length, 1);
    assert.match(logged[0], /^\[domain-split-gate4\] FATAL:/);
    assert.match(logged[0], new RegExp(CORE_TABLE));
  } finally {
    closeAll({ firehose, core, telemetry });
  }
});

// --- 3b. the base-residency escape hatch (the rule a past incident needed) -
//
// A table can be classified 'core' in TABLE_DOMAINS and STILL have to live in the
// base file forever, because its readers/writers are handed the base handle
// (lib/db-domains.js BASE_RESIDENT_TABLES — the set dbFor()'s exemption, the
// migration's NEVER_SPLIT_TABLES and Gate 4's ALWAYS_BASE_RESIDENT_TABLES all
// share). For those tables the firehose branch above is deliberately skipped, so a
// flipped domain does NOT flag them; a copy in a SIBLING, however, is always a
// violation (lib/domain-base-resident-sweep.js drops it in Phase 1, before this
// check). The two tests below pin that asymmetric rule.
//
// The `ctm_presence_keys` incident (production: `[domain-split-gate4] FATAL:
// firehose:ctm_presence_keys(core)`, core worker never started) is the rule being
// MISSED: its mobile-auth siblings ctm_device_tokens / ctm_pairing_requests /
// ctm_desktop_pairings are registered here, and it is not. The schema-side guard
// that catches the next such table lives in tests/db-domain-tables.test.js.

test('Gate 4: a table registered in BASE_RESIDENT_TABLES is legal in the base file even for a FLIPPED domain', () => {
  const dir = mkTmpDir('gate4-base-resident-ok-');
  const firehose = openHandle(path.join(dir, 'task-manager.db'));
  const core = openHandle(path.join(dir, 'core.db'));
  const telemetry = openHandle(path.join(dir, 'telemetry.db'));
  try {
    createFirehoseTable(firehose);
    // Every base-resident table, alive in the base file, with BOTH domains flipped.
    for (const table of BASE_RESIDENT_TABLES) {
      firehose.exec(`CREATE TABLE "${table}" (id INTEGER PRIMARY KEY)`);
    }
    createCoreTable(core);
    createTelemetryTable(telemetry);

    const result = checkDomainFileOwnership({
      core, firehose, telemetry,
      routingFlags: { core: 'flipped', telemetry: 'flipped' },
    });
    assert.equal(
      result.ok,
      true,
      `base-resident tables must be legal in the base file under a flipped domain, got: ${JSON.stringify(result.violations)}`,
    );
  } finally {
    closeAll({ firehose, core, telemetry });
  }
});

test('Gate 4: a base-resident table COPIED into a sibling domain file is a violation (stale duplicate)', () => {
  const dir = mkTmpDir('gate4-base-resident-stray-');
  const firehose = openHandle(path.join(dir, 'task-manager.db'));
  const core = openHandle(path.join(dir, 'core.db'));
  try {
    const baseResident = 'ctm_device_tokens'; // classified 'core', must still live only in base
    assert.ok(BASE_RESIDENT_TABLES.has(baseResident), `${baseResident} must be base-resident for this test to mean anything`);
    createFirehoseTable(firehose);
    firehose.exec(`CREATE TABLE "${baseResident}" (id INTEGER PRIMARY KEY)`);
    createCoreTable(core);
    core.exec(`CREATE TABLE "${baseResident}" (id INTEGER PRIMARY KEY)`); // the stale sibling copy

    const result = checkDomainFileOwnership({ core, firehose, routingFlags: { core: 'flipped' } });
    assert.equal(result.ok, false);
    const hit = result.violations.find((v) => v.file === 'core' && v.table === baseResident);
    assert.ok(hit, `expected a sibling-file violation for ${baseResident}, got: ${JSON.stringify(result.violations)}`);
    assert.match(hit.reason, /base-resident and must only exist in the base file/);
  } finally {
    closeAll({ firehose, core });
  }
});

// --- 4. retired tables are invisible, never a violation ---------------------

test('Gate 4: _retired_split__* tables are invisible to the check even for an UNflipped domain (never a false violation)', () => {
  const dir = mkTmpDir('gate4-retired-invisible-');
  const firehose = openHandle(path.join(dir, 'task-manager.db'));
  const core = openHandle(path.join(dir, 'core.db'));
  const telemetry = openHandle(path.join(dir, 'telemetry.db'));
  try {
    createFirehoseTable(firehose);
    // A _retired_split__ table sitting around (e.g. reclaim phase hasn't run
    // yet) must never itself trigger a violation, flipped or not.
    firehose.exec(`CREATE TABLE _retired_split__${CORE_TABLE} (id TEXT PRIMARY KEY)`);
    firehose.exec(`CREATE TABLE _retired_split__${TELEMETRY_TABLE} (id INTEGER PRIMARY KEY)`);
    createCoreTable(core);
    createTelemetryTable(telemetry);

    const result = checkDomainFileOwnership({
      core, firehose, telemetry,
      routingFlags: { core: 'flipped', telemetry: 'flipped' },
    });
    assert.equal(result.ok, true, `expected retired tables to be invisible, got: ${JSON.stringify(result.violations)}`);
  } finally {
    closeAll({ firehose, core, telemetry });
  }
});

// --- extra coverage: FTS5 shadow tables classify via their parent table ----

test('Gate 4: FTS5 shadow tables (_data/_idx/_docsize/_config) inherit their parent virtual table\'s domain, not flagged unclassified', () => {
  const dir = mkTmpDir('gate4-fts-shadow-');
  const firehose = openHandle(path.join(dir, 'task-manager.db'));
  try {
    firehose.exec(`
      CREATE TABLE session_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ctm_session_id TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT ''
      );
      CREATE VIRTUAL TABLE session_messages_fts USING fts5(content, content='', contentless_delete=1);
    `);
    // Sanity: fts5 really did create shadow tables with type='table'.
    const shadow = firehose.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'session_messages_fts_%'"
    ).all().map((r) => r.name);
    assert.ok(shadow.length > 0, 'expected fts5 to create shadow tables');

    const result = checkDomainFileOwnership({ firehose, routingFlags: {} });
    assert.equal(result.ok, true, `expected fts5 shadow tables to classify cleanly, got: ${JSON.stringify(result.violations)}`);
  } finally {
    closeAll({ firehose });
  }
});

// --- extra coverage: unclassified table is a violation, not a pass-through -

test('Gate 4: an entirely unclassified live table is itself a violation', () => {
  const dir = mkTmpDir('gate4-unclassified-');
  const firehose = openHandle(path.join(dir, 'task-manager.db'));
  try {
    createFirehoseTable(firehose);
    firehose.exec('CREATE TABLE totally_unknown_table_xyz (id INTEGER PRIMARY KEY)');
    const result = checkDomainFileOwnership({ firehose, routingFlags: {} });
    assert.equal(result.ok, false);
    assert.equal(result.violations.length, 1);
    assert.equal(result.violations[0].table, 'totally_unknown_table_xyz');
    assert.equal(result.violations[0].domain, null);
    assert.match(result.violations[0].reason, /not classified/);
  } finally {
    closeAll({ firehose });
  }
});

// --- extra coverage: sqlite_sequence bookkeeping table never a violation ---

test('Gate 4: sqlite_sequence (AUTOINCREMENT bookkeeping) is never treated as a live table needing classification', () => {
  const dir = mkTmpDir('gate4-sqlite-sequence-');
  const firehose = openHandle(path.join(dir, 'task-manager.db'));
  try {
    createFirehoseTable(firehose); // AUTOINCREMENT -> sqlite creates sqlite_sequence too
    assert.ok(firehose.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'").get());
    const result = checkDomainFileOwnership({ firehose, routingFlags: {} });
    assert.equal(result.ok, true, `expected sqlite_sequence to be ignored, got: ${JSON.stringify(result.violations)}`);
  } finally {
    closeAll({ firehose });
  }
});

// --- forward-only guard: flipped domain with no dedicated file handle ------

test('Gate 4 forward-only guard: a domain marked flipped with NO dedicated file handle open at all is a violation', () => {
  const dir = mkTmpDir('gate4-flipped-no-handle-');
  const firehose = openHandle(path.join(dir, 'task-manager.db'));
  try {
    createFirehoseTable(firehose); // core table already correctly absent/renamed from base
    const result = checkDomainFileOwnership({ firehose, routingFlags: { core: 'flipped' } });
    assert.equal(result.ok, false);
    assert.ok(result.violations.some((v) => v.file === 'core' && v.domain === 'core' && /no core\.db handle/.test(v.reason)));
  } finally {
    closeAll({ firehose });
  }
});

// --- checkDomainFileOwnership requires the base file ------------------------

test('checkDomainFileOwnership requires a firehose (base file) handle', () => {
  assert.throws(() => checkDomainFileOwnership({}), /firehose \(base file\) handle is required/);
});

// --- readDomainRoutingFlags --------------------------------------------------

test('readDomainRoutingFlags: {} when there is no settings table, and when db is falsy', () => {
  const dir = mkTmpDir('gate4-routing-flags-nosettings-');
  const d = openHandle(path.join(dir, 't.db'));
  try {
    createFirehoseTable(d);
    assert.deepEqual(readDomainRoutingFlags(d), {});
    assert.deepEqual(readDomainRoutingFlags(null), {});
    assert.deepEqual(readDomainRoutingFlags(undefined), {});
  } finally {
    d.close();
  }
});

test('readDomainRoutingFlags: reads domain_routing_flip:<domain> JSON values from settings, ignores unrelated/malformed keys', () => {
  const dir = mkTmpDir('gate4-routing-flags-settings-');
  const d = openHandle(path.join(dir, 't.db'));
  try {
    d.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT)");
    const ins = d.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
    ins.run(`${ROUTING_FLAG_SETTING_PREFIX}core`, JSON.stringify('flipped'));
    ins.run(`${ROUTING_FLAG_SETTING_PREFIX}telemetry`, JSON.stringify('pre-flip'));
    ins.run('some_unrelated_key', JSON.stringify('flipped')); // must not be picked up
    ins.run(`${ROUTING_FLAG_SETTING_PREFIX}firehose`, JSON.stringify('flipped')); // firehose is never a valid routing-flag domain, ignored by readDomainRoutingFlags's fixed domain loop

    const flags = readDomainRoutingFlags(d);
    assert.deepEqual(flags, { core: 'flipped', telemetry: 'pre-flip' });
  } finally {
    d.close();
  }
});

test('readDomainRoutingFlags: malformed JSON value for a routing-flag key is ignored (defaults that domain to unset/pre-flip), not thrown', () => {
  const dir = mkTmpDir('gate4-routing-flags-malformed-');
  const d = openHandle(path.join(dir, 't.db'));
  try {
    d.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT)");
    d.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(`${ROUTING_FLAG_SETTING_PREFIX}core`, 'not-json{{{');
    assert.doesNotThrow(() => readDomainRoutingFlags(d));
    assert.deepEqual(readDomainRoutingFlags(d), {});
  } finally {
    d.close();
  }
});

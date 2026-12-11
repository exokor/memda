'use strict';

// @test-inputs: ../lib/brand-window-control.js ../lib/brand-window-evidence.js ../lib/memory-join.js ../lib/brand-window-readiness.js ../lib/db-domains.js ../lib/storage-migration.js ../db.js ../db-owner-client.js ../../shared/storage-brand.js ../../shared/brand-family.js

// Acceptance tests for `packages/ctm/lib/brand-window-control.js`, the brand-window CONTROL PLANE.
//
//   no record -> closed, `acceptedBrandsFor(mine)` is `[mine]`; and the DEFAULT-OFF property:
//           with the capability flag unset, `[mine]` in every state, even with a record present.
//   `openBrandWindow` refuses with a NAMED code for each precondition, one red-first case
//           each; the four preconditions that are not a read of this node's own state are refusals
//           too, and each names the source that did not clear it.
//   an expired window reads closed, with a named reason and NO process restart.
//   the flag is read only through `lib/env-flags.js` -- pinned by READING the module source
//           (exactly one occurrence of the flag name, no `process.env` at all) and by behaviour.
//   `closeBrandWindow` is idempotent, never dials, and returns the accepted set to `[mine]`;
//           "never dials" is asserted STRUCTURALLY (no HTTP/socket client is required by the module).
//   closing mutates no ROW: row counts and a per-table checksum are compared before/after,
//           and a foreign-spelled residue row is left byte-identical ("closing does not clean").
//   a refusal carries a named reason and starts no retry ladder -- asserted structurally
//           (the module requires no timer) plus the refusal object's exact shape.
//
// A later section adds the INJECTED SEAMS (`openBrandWindow(request, deps)`) and these acceptance tests,
// at the bottom of the file:
//   With no `deps` the three local facts are MEASURED from this tree's own readers (they were
//           once the same constant refusal) and only the peer fact, which has no
//           local source, keeps the "cannot be established" message.
//   A supplied GREEN seam removes exactly its own code and nothing else, and WINS over the
//           local default in both directions.
//   A local or supplied seam that is NOT green adds its code as a REAL refusal (never
//           `unverifiable`).
//   A seam that throws, rejects or returns a Promise is a failed source -- the code is added
//           and no exception (and no unhandled rejection) escapes.
//   All four seams green + flag ON + a valid TTL -> `ok: true` and the record is written.
//   Flag OFF + all four seams green -> still refused, with `window_disabled`.
//   The module still dials nothing: the peer seam is injected and the required migration is
//           the readiness module's own number, asserted behaviourally either side of it.
//
// The three LOCAL seams read their real sources (`lib/brand-window-evidence.js`: the two
// receipts -- the stage-1 proof and the parity fleet cross-build -- and `lib/memory-join.js#anyJoinInFlight`), so an ABSENT
// seam is now a MEASUREMENT rather than a constant refusal. These acceptance tests pin that:
//   The control plane and the assembler require no network client, no socket and no timer --
//         asserted structurally, and again at runtime with `http.request` / `https.request` / `fetch`
//         replaced by throwing traps while the window is refused and then opened.
//   The flipped four-precondition case (below): a refusal NAMES the source that is unmet.
//   One named-refusal case per code (every other source green -> the refusal is exactly that
//         code), plus the all-four-green `ok: true` case.
//   The local readers FAIL CLOSED (missing, unreadable, malformed, not green), each yielding
//         its own named refusal and never a throw; a caller-supplied seam wins over the local default;
//         and the peer seam's census conclusion: no local source exists, so `local: null` and an
//         unsupplied `peer_not_live` stays the ONE `unverifiable` code.
//   The harness reader reads the verdict the cross-build PRODUCER publishes (`ok`, computed by
//         the producer's own `receiptProblems` fence) and nothing
//         else, and loads nothing outside this project: the fixture is a captured producer-written
//         receipt, a non-`true` verdict reads non-green, and the module's own requires are asserted
//         contained (the public runtime closure refuses a relative load out of packages/ctm/).
//
// Tier: UNIT. A real cloned temp DB (tests/helpers/temp-db.js, one initDb per file) is driven
// in-process through the REAL settings store (db.js -> db-owner-client.js), which is the store the
// record lives in. `CTM_STORAGE_CONTROL_DIR` is pointed at a scratch directory inside `before()` and
// restored in `after()` (no `process.env` writes at module top level) so that the migration
// signal this module reads can never touch a real data home. The receipts directory the local
// readers default to is likewise redirected into that scratch directory (never the checkout's own
// `.memda/receipts/`), so a green local receipt is written by the test and nothing real is read or
// written. No port is bound, no child process is spawned, no real timer is created, and nothing is
// dialled.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');

const tempDb = require('./helpers/temp-db');
const control = require('../lib/brand-window-control');
const evidence = require('../lib/brand-window-evidence');
const memoryJoin = require('../lib/memory-join');
const readiness = require('../lib/brand-window-readiness');
const migration = require('../lib/storage-migration');
const dbDomains = require('../lib/db-domains');
const db = require(path.join(__dirname, '..', 'db.js'));
const { STORAGE_BRAND } = require('@memda/shared/storage-brand');
const { familySpellings } = require('@memda/shared/brand-family');

const MODULE_FILE = path.join(__dirname, '..', 'lib', 'brand-window-control.js');
const EVIDENCE_FILE = path.join(__dirname, '..', 'lib', 'brand-window-evidence.js');
const SETTING = 'brand_window';
// This node's own brand and a peer brand THIS BUILD can spell, both read from the brand table / brand
// seam the module itself reads — `familyBrands()` is exactly `familySpellings(STORAGE_BRAND)` — rather
// than written here. The OSS export renames a literal, and two literals that collapse onto one brand
// would make `[MINE, PEER]` a one-entry set: the inertness case, not the two-brand window this file
// exercises (and `normalisePeerBrands` accepts any spelling of the family, so the peer is free to be
// whichever of them this tree carries first).
const MINE = STORAGE_BRAND;
const PEER = familySpellings(MINE).find((spelling) => spelling !== MINE);

// The closed refusal set, RESTATED here on purpose: the module exports its own list, and a closed set
// is only closed if the two agree.
const CLOSED_CODES = [
  'window_disabled',
  'proof_not_green',
  'harness_not_green',
  'peer_not_live',
  'migrator_running',
  'join_in_flight',
  'brand_not_in_family',
  'ttl_invalid',
  'already_open',
];

// The four preconditions this build cannot establish positively. They must be REFUSALS: an
// unverifiable precondition is never assumed green.
const UNVERIFIABLE_CODES = ['proof_not_green', 'harness_not_green', 'peer_not_live', 'join_in_flight'];

let dir = null;
let controlDir = null;
/** A scratch REPOSITORY ROOT (`<dir>/repo`) whose receipts directory the local readers are
 *  pointed at for the whole file, so no test ever reads (or depends on) a receipt in this checkout.
 *  It is a repository root rather than a bare directory because the cross-build producer derives its
 *  receipt path from one: the producer's own
 *  writer and this file's reader must name the same file, and the drift test asserts exactly that. */
let repoRoot = null;
/** `<repoRoot>/.memda/receipts` -- where both producers write and this reader reads. */
let receiptsDir = null;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-brand-window-control-'));
  controlDir = path.join(dir, 'control');
  repoRoot = path.join(dir, 'repo');
  receiptsDir = path.join(repoRoot, '.memda', 'receipts');
  fs.mkdirSync(controlDir, { recursive: true });
  fs.mkdirSync(receiptsDir, { recursive: true });
  process.env.CTM_STORAGE_CONTROL_DIR = controlDir;
  delete process.env.CTM_BRAND_WINDOW;
  evidence._setReceiptsDirForTests(receiptsDir);
  memoryJoin._resetMemberJoinStateForTests();
  tempDb.cloneDb(dir, { dbModule: db });
});

after(() => {
  try { db.closeDb(); } catch { /* expected: teardown must not mask a test failure */ }
  try { evidence._setReceiptsDirForTests(null); } catch { /* expected: the override is process-local; nothing to undo */ }
  try { memoryJoin._resetMemberJoinStateForTests(); } catch { /* expected: the join state is process-local; nothing to undo */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: scratch-dir cleanup */ }
  delete process.env.CTM_STORAGE_CONTROL_DIR;
  delete process.env.CTM_BRAND_WINDOW;
});

// --- fixtures --------------------------------------------------------------------------------------

/** Set env vars for the duration of `fn`. `undefined` deletes, so a test can pin default-OFF. */
function withEnv(overrides, fn) {
  const previous = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** The capability flag ON for the duration of `fn` (per-machine opt-in, exactly as an operator sets it). */
function withFlagOn(fn) {
  return withEnv({ CTM_BRAND_WINDOW: '1' }, fn);
}

/** The record as the module persists it. Written DIRECTLY (never through `openBrandWindow`, which
 *  this build cannot let succeed) so that the read path, the expiry rule and the close
 *  rule are all exercised against the real settings store. */
function writeRecord({ openedAtMs = Date.now() - 60_000, ttlMs = 600_000, peers = [PEER] } = {}) {
  db.setSetting(SETTING, {
    schema: control.BRAND_WINDOW_SCHEMA,
    node: 'test-node',
    peers,
    opener: 'test-op',
    openedAt: new Date(openedAtMs).toISOString(),
    expiresAt: new Date(openedAtMs + ttlMs).toISOString(),
    acceptedBrands: peers,
  });
}

function readRecordRow() {
  return db.getDb().prepare('SELECT value FROM settings WHERE key = ?').get(SETTING) || null;
}

function resetWindow() {
  db.getDb().prepare('DELETE FROM settings WHERE key = ?').run(SETTING);
}

/** The migration lock the supervisor writes while a storage migration runs on this node. */
function writeMigrationLock() {
  const now = new Date().toISOString();
  fs.writeFileSync(
    path.join(controlDir, migration.LOCK_FILE),
    JSON.stringify({ state: 'running', pid: process.pid, started_at: now, heartbeat_at: now }),
  );
}

function clearMigrationLock() {
  fs.rmSync(path.join(controlDir, migration.LOCK_FILE), { force: true });
}

/** Every table's row count plus a sha256 of its rows. The names come from the settings store's own
 *  handle (`db.getDb()`); each table is read through `db.dbFor(table)`, its own domain handle, since
 *  the install domain-splits its schema (`prompts` and friends live in `core.db`, not in the file the
 *  settings row sits in), falling back to the base handle for a table the router does not classify.
 *  Rows are sorted by their serialisation before hashing, so the digest does not depend on scan order.
 *  Two equal fingerprints mean NO row was added, removed or changed anywhere in the store. */
function storeFingerprint() {
  const base = db.getDb();
  const tables = base
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => row.name);
  const counts = {};
  const digests = {};
  for (const table of tables) {
    const handle = dbDomains.isKnownTable(table) ? db.dbFor(table) : base;
    let rows = null;
    try {
      rows = handle.prepare(`SELECT * FROM "${table}"`).all();
    } catch {
      rows = null; // recorded below as UNREADABLE_FROM_BASE: a constant, so it can never mask a change
    }
    counts[table] = rows ? rows.length : -1;
    digests[table] = rows
      ? createHash('sha256').update(rows.map((row) => JSON.stringify(row)).sort().join('\n')).digest('hex')
      : 'UNREADABLE_FROM_BASE';
  }
  return { counts, digests };
}

/** Every (key -> value) row of the settings store except the window record's own row. */
function settingsRowsExceptRecord() {
  return db.getDb()
    .prepare('SELECT key, value FROM settings WHERE key <> ? ORDER BY key')
    .all(SETTING);
}

// --- the local sources, under the scratch receipts dir ----------------------------------------

/** The two receipt paths the local readers own (their relative names come from the module, not from
 *  the producers, so the test cannot silently point at the wrong file). Resolved per call: the
 *  scratch directory only exists once `before()` has run. */
const PROOF_RECEIPT = () => path.join(receiptsDir, path.basename(evidence.PROOF_RECEIPT_RELATIVE_PATH));
const HARNESS_RECEIPT = () => path.join(receiptsDir, path.basename(evidence.HARNESS_RECEIPT_RELATIVE_PATH));

/** Delete every receipt, so both local receipt readers FAIL (the empty-checkout case). */
function clearReceipts() {
  fs.rmSync(receiptsDir, { recursive: true, force: true });
  fs.mkdirSync(receiptsDir, { recursive: true });
}

/** Write one receipt DIRECTLY (raw bytes at the reader's own path). `content` is stored verbatim when
 *  it is a string, else JSON-encoded. Every receipt a test writes goes through here: the reader's whole
 *  contract is "parse the file and read its producer-published verdict", so a fixture is a document,
 *  not a call. */
function writeReceipt(file, content) {
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
}

/** THE CROSS-BUILD PRODUCER'S OWN OUTPUT SHAPE: the object the producer's receipt builder
 *  returns for a run in which both instances reached ready, including the `ok` verdict it computes from
 *  its own `receiptProblems` fence. Synthetic values in the producer's exact shape (two layouts, two
 *  temp homes, disjoint ports, both ready) -- a document, not a load any file under packages/ctm/
 *  performs. The two homes are spelled here as temp-dir paths, which is what the producer writes: never
 *  a real home, never this host's name (the producer's fence refuses those).
 *
 *  It is a literal rather than a live call because NOTHING under packages/ctm/ may load the producer's
 *  own suite: the public runtime closure refuses a relative load that leaves the contained payload
 *  ("relative load out of the contained payload"). The producer's suite
 *  is what keeps this literal honest -- it pins the producer's
 *  exact key set and asserts the fence's verdict over the same fixture. */
const PRODUCER_GREEN_RECEIPT = Object.freeze({
  schema: 'example-receipt/1',
  at: '2026-01-02T00:00:00.000Z',
  commit: '0123456789abcdef0123456789abcdef01234567',
  instances: {
    H: {
      role: 'H',
      layout: 'tools',
      home: path.join(os.tmpdir(), 'parity-cross-H-1'),
      ports: { ctm: 4791, memda: 4792 },
      ready: true,
    },
    B: {
      role: 'B',
      layout: 'memda',
      home: path.join(os.tmpdir(), 'parity-cross-B-1'),
      ports: { ctm: 4795, memda: 4796 },
      ready: true,
    },
  },
  ok: true,
});

/** A cross-build receipt as the producer would write it, with one field (or two) overridden -- the
 *  reader reads only the verdict, so the overrides that matter are `ok` and `reason`. */
function harnessReceipt(overrides = {}) {
  return { ...PRODUCER_GREEN_RECEIPT, ...overrides };
}

/** Both receipts, GREEN, as each producer publishes them: the stage-1 receipt by its own `ok === true`
 *  (its producer, `lib/brand-window-stage1-proof.js#buildReceipt`, sets exactly that), and the
 *  cross-build receipt by the producer's own receipt builder. */
function greenReceipts() {
  writeReceipt(PROOF_RECEIPT(), { ok: true, at: '2026-11-18T00:00:00.000Z', baseCommit: 'deadbeef', assertions: 3 });
  writeReceipt(HARNESS_RECEIPT(), PRODUCER_GREEN_RECEIPT);
}

/** Start a REAL member join and leave it in flight (a `requestJson` that never settles, so the
 *  advance stays suspended at its first step). The caller MUST `stopJoinInFlight()` in a `finally`. */
function startJoinInFlight() {
  memoryJoin.advanceMemberJoin(
    { instanceId: 'peer-node@test' },
    { localInstanceId: 'hub-brain@test', memda: { requestJson: () => new Promise(() => {}) } },
  );
  assert.equal(evidence.joinInFlight(), true, 'fixture precondition: a join is in flight');
}

/** Stop being in flight (the module's own test reset; a late promise from the advance cannot
 *  resurrect the signal, per that module's own contract). */
function stopJoinInFlight() {
  memoryJoin._resetMemberJoinStateForTests();
  assert.equal(evidence.joinInFlight(), false, 'fixture precondition: no join is in flight');
}

// --- The closed base state, and the default-OFF property ------------------------------------

test('with no record the window is closed and acceptedBrandsFor is exactly [mine]', () => {
  withFlagOn(() => {
    resetWindow();
    const window = control.resolveBrandWindow();
    assert.equal(window.open, false);
    assert.equal(window.reason, 'no_window');
    assert.deepEqual(window.acceptedBrands, []);
    assert.deepEqual(window.peers, []);
    assert.equal(window.node, null);
    assert.deepEqual(control.acceptedBrandsFor('x'), ['x']);
  });
});

test('with the capability flag unset the window is closed and reason names the flag', () => {
  withEnv({ CTM_BRAND_WINDOW: undefined }, () => {
    resetWindow();
    const window = control.resolveBrandWindow();
    assert.equal(window.open, false);
    assert.equal(window.reason, 'window_disabled');
    assert.deepEqual(control.acceptedBrandsFor('x'), ['x']);
  });
});

test('with the flag unset a PRESENT record still yields [mine] -- the inertness pin', () => {
  writeRecord();
  withEnv({ CTM_BRAND_WINDOW: undefined }, () => {
    assert.equal(control.BRAND_WINDOW_ENABLED(), false);
    const window = control.resolveBrandWindow();
    assert.equal(window.open, false, 'the opt-in is per machine and defaults OFF');
    assert.equal(window.reason, 'window_disabled');
    assert.deepEqual(window.acceptedBrands, []);
    assert.deepEqual(control.acceptedBrandsFor(MINE), [MINE]);
    assert.deepEqual(control.acceptedBrandsFor('x'), ['x']);
  });
  // ...and the same record, with the flag ON, IS a window: the test above is not vacuous.
  withFlagOn(() => {
    assert.equal(control.resolveBrandWindow().open, true);
    assert.deepEqual(control.acceptedBrandsFor(MINE), [MINE, PEER]);
  });
  resetWindow();
});

// --- One named refusal per precondition -----------------------------------------------------

test('the refusal-code set is exactly the nine codes it closes at', () => {
  assert.deepEqual([...control.REFUSAL_CODES].sort(), [...CLOSED_CODES].sort());
});

test('window_disabled -- a valid request is refused while the machine has not opted in', () => {
  withEnv({ CTM_BRAND_WINDOW: undefined }, () => {
    resetWindow();
    clearReceipts();
    clearMigrationLock();
    startJoinInFlight();
    try {
      const refused = control.openBrandWindow({ peers: [PEER], opener: 'op', ttlMs: 60_000 });
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'window_disabled');
      // Everything else about this request is valid. Five codes are unmet (canonical order): the flag,
      // the two receipts (the scratch dir holds none), the peer fact (no local source exists) and the
      // join (started above). Every one of the last four is a MEASUREMENT now, not a constant: only
      // the peer fact has no source at all, so it is the single `unverifiable` code.
      assert.deepEqual(refused.detail.unmet, [
        'window_disabled',
        'proof_not_green',
        'harness_not_green',
        'peer_not_live',
        'join_in_flight',
      ]);
      assert.deepEqual(refused.detail.unverifiable, ['peer_not_live']);
    } finally {
      stopJoinInFlight();
    }
  });
});

test('ttl_invalid -- 0, negative, NaN and an unbounded TTL are all refused', () => {
  withFlagOn(() => {
    for (const ttlMs of [0, -1, Number.NaN, undefined, '60000', 7 * 60 * 60 * 1000]) {
      resetWindow();
      const refused = control.openBrandWindow({ peers: [PEER], opener: 'op', ttlMs });
      assert.equal(refused.ok, false, `ttlMs=${String(ttlMs)} must be refused`);
      assert.equal(refused.code, 'ttl_invalid');
    }
  });
});

test('brand_not_in_family -- a wildcard is a refusal, not an exception from the seam', () => {
  withFlagOn(() => {
    resetWindow();
    let refused = null;
    assert.doesNotThrow(() => {
      refused = control.openBrandWindow({ peers: ['*'], opener: 'op', ttlMs: 60_000 });
    }, "acceptedStorageBrands throws on '*'; openBrandWindow must validate peers first");
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'brand_not_in_family');

    for (const peers of [[], undefined, ['Not A Brand'], ['nope'], [PEER, '*']]) {
      resetWindow();
      const other = control.openBrandWindow({ peers, opener: 'op', ttlMs: 60_000 });
      assert.equal(other.ok, false, `peers=${JSON.stringify(peers)} must be refused`);
      assert.equal(other.code, 'brand_not_in_family');
    }
  });
});

test('migrator_running -- a node with a live migration lock refuses to open a window', () => {
  withFlagOn(() => {
    resetWindow();
    // Guard: the signal must read the SCRATCH control dir, never a real data home.
    assert.equal(migration.migrationPaths().lockPath, path.join(controlDir, migration.LOCK_FILE));
    assert.ok(!migration.migrationPaths().lockPath.includes(path.join('.memda', 'control')));

    clearMigrationLock();
    assert.equal(migration.readActiveMigration().active, false, 'fixture precondition: no migration running');

    writeMigrationLock();
    try {
      assert.equal(migration.readActiveMigration().active, true, 'fixture precondition: the lock reads active');
      const refused = control.openBrandWindow({ peers: [PEER], opener: 'op', ttlMs: 60_000 });
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'migrator_running');
      assert.match(refused.detail.reason, /migration/i);
    } finally {
      clearMigrationLock();
    }
  });
});

test('already_open -- a second window cannot be opened over a live one', () => {
  withFlagOn(() => {
    resetWindow();
    writeRecord();
    const refused = control.openBrandWindow({ peers: [PEER], opener: 'op', ttlMs: 60_000 });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'already_open');
    // An EXPIRED record is not an open window, so it does not block a new one.
    resetWindow();
    writeRecord({ openedAtMs: Date.now() - 600_000, ttlMs: 1_000 });
    const afterExpiry = control.openBrandWindow({ peers: [PEER], opener: 'op', ttlMs: 60_000 });
    assert.notEqual(afterExpiry.code, 'already_open');
  });
});

// The flip of the pre-existing four-precondition case. Its old shape pinned "every
// code is unmet AND unverifiable"; now three of them are wired to this tree's own readers, so what is
// pinned now is that a refusal NAMES the source that is unmet -- measured, not assumed -- and that
// only the fact with no local source at all (peer liveness) is marked `unverifiable`.
test('the four preconditions are refusals that NAME their source, never silent acceptance', () => {
  withFlagOn(() => {
    clearReceipts();
    clearMigrationLock();
    const refused = control.openBrandWindow({ peers: [PEER], opener: 'op', ttlMs: 60_000 });
    assert.equal(refused.ok, false, 'a precondition that is not green must refuse, not open');
    assert.equal(refused.code, 'proof_not_green');
    // The refusal names the LOCAL source and the artefact it read -- a measurement of the scratch
    // receipts dir, which holds no stage-1 proof.
    assert.match(refused.detail.reason, /^the local proofReceipt source is not green: the receipt at /);
    assert.ok(refused.detail.reason.includes(PROOF_RECEIPT()), 'the refusal names the file it read');
    // Only the peer fact has no local source: it is the ONE code still marked `unverifiable`.
    assert.deepEqual(refused.detail.unverifiable, ['peer_not_live']);
    for (const code of UNVERIFIABLE_CODES) {
      assert.ok(CLOSED_CODES.includes(code), `${code} must be a code from the closed set`);
    }
    // proof + harness (no receipt in the scratch dir) and join (nothing in flight) are all unmet --
    // but as MEASURED refusals; `detail.code` is the first of them in evaluation order.
    assert.deepEqual(refused.detail.unmet, ['proof_not_green', 'harness_not_green', 'peer_not_live']);
    assert.deepEqual(
      control.UNVERIFIABLE_PRECONDITIONS.map((pre) => pre.code),
      UNVERIFIABLE_CODES,
    );
    for (const pre of control.UNVERIFIABLE_PRECONDITIONS) {
      assert.equal(typeof pre.needs, 'string');
      assert.ok(pre.needs.length > 0, `${pre.code} must name what would make it a real check`);
      // A `local` reader name or an explicit `null` (no local source) -- never a missing field.
      assert.ok(pre.local === null || typeof pre.local === 'string', `${pre.code} must declare its local source`);
    }
  });
});

// --- Expiry is evaluated on READ, with no restart -------------------------------------------

test('an expired window reads closed, with a named reason, and nothing is restarted', () => {
  writeRecord({ openedAtMs: Date.now() - 600_000, ttlMs: 60_000 });
  withFlagOn(() => {
    const window = control.resolveBrandWindow();
    assert.equal(window.open, false);
    assert.equal(window.reason, 'expired');
    assert.deepEqual(window.acceptedBrands, []);
    // The expired record is REPORTED, not deleted -- closing/expiry cleans nothing.
    assert.ok(readRecordRow(), 'an expired record stays in the store');
    assert.deepEqual(control.acceptedBrandsFor(MINE), [MINE]);
  });
  // The same record inside its TTL is open: the case above is not vacuous.
  writeRecord({ openedAtMs: Date.now() - 1_000, ttlMs: 600_000 });
  withFlagOn(() => {
    assert.equal(control.resolveBrandWindow().open, true);
  });
  resetWindow();
});

// --- The opt-in is one flag, read only through the sanctioned parser -------------------------

test('the module names the flag once, reads no process.env, and parses via lib/env-flags', () => {
  const source = fs.readFileSync(MODULE_FILE, 'utf8');
  const occurrences = source.match(/CTM_BRAND_WINDOW/g) || [];
  assert.equal(occurrences.length, 1, 'exactly one occurrence of the flag name');
  assert.match(source, /boolFlag\('CTM_BRAND_WINDOW', false\)/, 'read positionally, default OFF');
  assert.equal(source.includes('process.env'), false, 'no raw process.env read in the module');
  assert.match(source, /require\('\.\/env-flags'\)/, 'the sanctioned parser is lib/env-flags.js');
});

test('the flag is ON only for a truthy token, and OFF by default', () => {
  resetWindow();
  withEnv({ CTM_BRAND_WINDOW: undefined }, () => {
    assert.equal(control.BRAND_WINDOW_ENABLED(), false);
  });
  for (const value of ['1', 'true', 'yes', 'on', 'TRUE']) {
    withEnv({ CTM_BRAND_WINDOW: value }, () => {
      assert.equal(control.BRAND_WINDOW_ENABLED(), true, `${value} is truthy`);
    });
  }
  for (const value of ['0', 'false', 'no', 'off', '']) {
    withEnv({ CTM_BRAND_WINDOW: value }, () => {
      assert.equal(control.BRAND_WINDOW_ENABLED(), false, `${value} is falsy`);
    });
  }
});

// --- Close is immediate, idempotent, one-sided ----------------------------------------------

test('the module requires no HTTP client -- closing can never dial a peer', () => {
  const source = fs.readFileSync(MODULE_FILE, 'utf8');
  assert.equal(
    /require\(\s*['"](?:node:)?(?:http|https|net|tls|dgram|ws|undici|node-fetch)['"]\s*\)/.test(source),
    false,
    'no HTTP/socket client may be required by the control plane',
  );
  assert.equal(/\bfetch\s*\(/.test(source), false, 'no fetch() call site');
  assert.equal(/\bXMLHttpRequest\b/.test(source), false, 'no XMLHttpRequest');
});

test('closing twice is fine, returns the accepted set to [mine], and never throws', () => {
  writeRecord();
  withFlagOn(() => {
    assert.deepEqual(control.acceptedBrandsFor(MINE), [MINE, PEER]);
    const first = control.closeBrandWindow({ reason: 'operator' });
    assert.deepEqual(Object.keys(first).sort(), ['closedAt', 'ok', 'wasOpen']);
    assert.equal(first.ok, true);
    assert.equal(first.wasOpen, true);
    assert.ok(Number.isFinite(Date.parse(first.closedAt)));
    assert.deepEqual(control.acceptedBrandsFor(MINE), [MINE]);

    const second = control.closeBrandWindow({ reason: 'operator' });
    assert.equal(second.ok, true);
    assert.equal(second.wasOpen, false);
    const third = control.closeBrandWindow();
    assert.equal(third.ok, true);
    assert.equal(third.wasOpen, false);
    assert.deepEqual(control.acceptedBrandsFor(MINE), [MINE]);
  });
  resetWindow();
});

// --- Closing does not clean ----------------------------------------------------------------

test('closing an already-closed window writes NOTHING (row counts and checksums equal)', () => {
  resetWindow();
  withFlagOn(() => {
    const before = storeFingerprint();
    // The fingerprint must actually cover the store, or "equal" would be vacuous.
    const covered = Object.keys(before.counts);
    assert.ok(covered.length >= 5, `fingerprint covers ${covered.length} tables: ${covered.join(', ')}`);
    assert.ok(covered.includes('settings'), 'the settings store itself is covered');
    assert.ok(before.counts.settings >= 0, 'the settings table is readable through its own domain handle');

    const result = control.closeBrandWindow({ reason: 'nothing open' });
    assert.equal(result.wasOpen, false);
    const after = storeFingerprint();
    assert.deepEqual(after.counts, before.counts);
    assert.deepEqual(after.digests, before.digests);
  });
});

test('closing an OPEN window changes no row count and no other row -- residue untouched', () => {
  // A residue row: a foreign-spelled value this node wrote while the window was open. Closing must
  // leave it byte-identical (the cleanup is withheld, not deferred).
  db.setSetting('memda_probe_residue', { source: 'memda', spelling: 'memda-thing' });
  writeRecord();
  withFlagOn(() => {
    const before = storeFingerprint();
    const beforeSettings = settingsRowsExceptRecord();
    const recordBefore = readRecordRow();

    const result = control.closeBrandWindow({ reason: 'operator' });
    assert.equal(result.wasOpen, true);

    const after = storeFingerprint();
    assert.deepEqual(after.counts, before.counts, 'no table gained or lost a row');
    for (const [table, digest] of Object.entries(before.digests)) {
      if (table === 'settings') continue;
      assert.equal(after.digests[table], digest, `table ${table} must be untouched by a close`);
    }
    // The ONE row a close touches is the window record's own: cleared in place, not deleted.
    assert.deepEqual(settingsRowsExceptRecord(), beforeSettings, 'every other settings row is byte-identical');
    assert.ok(readRecordRow(), 'the record row survives the close');
    assert.equal(JSON.parse(readRecordRow().value), null);
    assert.notEqual(readRecordRow().value, recordBefore.value);
    assert.equal(db.getSetting('memda_probe_residue').source, 'memda');
    assert.deepEqual(control.acceptedBrandsFor(MINE), [MINE]);
  });
  db.getDb().prepare('DELETE FROM settings WHERE key = ?').run('memda_probe_residue');
  resetWindow();
});

// --- A refusal is named, parked, and starts nothing ------------------------------------------

test('a refusal carries a named reason, is not retryable, and starts no timer', () => {
  withFlagOn(() => {
    resetWindow();
    clearMigrationLock();
    const refused = control.openBrandWindow({ peers: [PEER], opener: 'op', ttlMs: 60_000 });
    assert.deepEqual(Object.keys(refused).sort(), ['code', 'detail', 'ok']);
    assert.deepEqual(
      Object.keys(refused.detail).sort(),
      ['code', 'reason', 'retryable', 'unmet', 'unverifiable'],
    );
    assert.equal(refused.ok, false);
    assert.ok(CLOSED_CODES.includes(refused.code), 'the code comes from the closed set');
    assert.equal(refused.detail.code, refused.code);
    assert.equal(typeof refused.detail.reason, 'string');
    assert.ok(refused.detail.reason.length > 0);
    assert.equal(refused.detail.retryable, false, 'a refusal is parked, never retried');
    assert.ok(Array.isArray(refused.detail.unmet));
    assert.ok(Array.isArray(refused.detail.unverifiable));
    // A refusal writes NOTHING: no partial record, no half-open window, no residue row.
    assert.equal(readRecordRow(), null, 'a refused open must not leave a record behind');
    assert.equal(control.resolveBrandWindow().open, false);

    // No ladder is started HERE, structurally: the module owns no timer of any kind. The 15-minute
    // retry ladder lives in the sync/dial layer, which this change does not touch.
    const source = fs.readFileSync(MODULE_FILE, 'utf8');
    for (const token of ['setTimeout', 'setInterval', 'setImmediate', 'process.nextTick']) {
      assert.equal(source.includes(token), false, `the module must not own ${token}`);
    }
  });
});

test('a malformed record is closed with a named reason and never throws', () => {
  withFlagOn(() => {
    const malformed = [
      { schema: 99 },
      { schema: 1, peers: [PEER], acceptedBrands: [PEER] },
      { schema: 1, nodes: [], peers: [PEER], openedAt: 'nonsense', expiresAt: 'nonsense', acceptedBrands: [PEER] },
      { schema: 1, peers: [], openedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), acceptedBrands: [] },
      'a string',
      42,
      [],
    ];
    for (const record of malformed) {
      db.setSetting(SETTING, record);
      let window = null;
      assert.doesNotThrow(() => { window = control.resolveBrandWindow(); }, `record ${JSON.stringify(record)} must not throw`);
      assert.equal(window.open, false);
      assert.equal(window.reason, 'malformed_record');
      assert.deepEqual(window.acceptedBrands, []);
      assert.doesNotThrow(() => control.acceptedBrandsFor(MINE));
      assert.deepEqual(control.acceptedBrandsFor(MINE), [MINE]);
    }
    // A stored wildcard is dropped at read time, so the seam's throw can never reach a caller.
    db.setSetting(SETTING, {
      schema: 1,
      node: 'test-node',
      peers: ['*'],
      opener: 'op',
      openedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      acceptedBrands: ['*'],
    });
    let window = null;
    assert.doesNotThrow(() => { window = control.resolveBrandWindow(); });
    assert.equal(window.open, false);
    assert.equal(window.reason, 'malformed_record');
    assert.deepEqual(control.acceptedBrandsFor(MINE), [MINE]);
  });
  resetWindow();
});

// --- The injected seams -------------------------------------------------

/** The four injected preconditions, in the canonical order the module evaluates them in. */
const INJECTED_ORDER = ['proof_not_green', 'harness_not_green', 'peer_not_live', 'join_in_flight'];

/** Each code's `deps` field, RESTATED here on purpose (same reason `CLOSED_CODES` is restated): the
 *  seam NAMES are part of the interface a caller codes against, so the test pins them. */
const SEAM_OF = {
  proof_not_green: 'proofReceipt',
  harness_not_green: 'harnessReceipt',
  peer_not_live: 'peerMigrationLevel',
  join_in_flight: 'joinInFlight',
};

/** The readiness rule's own required brain migration, imported rather than re-typed: the peer seam
 *  must use exactly this number, and the boundary test below asserts either side of it. */
const REQUIRED_LEVEL = readiness.REQUIRED_PEER_MIGRATION;

/** A request that is valid in every ORDERED respect (valid TTL, in-family peer), so the only codes
 *  left to observe are the flag and the four injected preconditions. */
function validRequest() {
  return { peers: [PEER], opener: 'op', ttlMs: 60_000 };
}

/** All four seams supplied and green. `overrides` replaces one of them per case. */
function greenSeams(overrides = {}) {
  return {
    proofReceipt: () => ({ ok: true }),
    harnessReceipt: () => ({ ok: true }),
    joinInFlight: () => false,
    // The readiness dialer's own result carries `version`; this seam's shape carries `level`.
    peerMigrationLevel: () => ({ ok: true, level: REQUIRED_LEVEL }),
    ...overrides,
  };
}

/** One seam supplied green, the other three absent -- the partly-green observation cell. */
function onlySeam(code, seam) {
  return { [SEAM_OF[code]]: seam };
}

/** Run a request with the flag ON, no window open and no migration lock: the refusal's shape is then
 *  explained entirely by the ordered checks plus the sources the caller supplied (and the local
 *  readers for whatever it did not). */
function openRefused(deps, request = validRequest()) {
  return withFlagOn(() => {
    resetWindow();
    clearMigrationLock();
    return control.openBrandWindow(request, deps);
  });
}

/** The module's own "nothing could check this" message: the old text, now reached ONLY by a
 *  code with no local source at all (`local: null`), i.e. `peer_not_live` with no `deps`. */
function absentMessage(code) {
  const pre = control.UNVERIFIABLE_PRECONDITIONS.find((entry) => entry.code === code);
  return `cannot be established in this build: needs ${pre.needs}`;
}

/** Every source green EXCEPT the one belonging to `code`, which is left to its own (real) source:
 *  the local reader for the three local codes, and -- because `peer_not_live` has no local source --
 *  a caller-supplied red peer seam. The global fixtures (receipts dir, join state) are arranged
 *  here, so the caller only has to pass the returned `deps` and stop the join afterwards. */
function redSourceWorld(code) {
  clearReceipts();
  greenReceipts();
  if (code === 'proof_not_green') fs.rmSync(PROOF_RECEIPT());
  if (code === 'harness_not_green') fs.rmSync(HARNESS_RECEIPT());
  if (code === 'join_in_flight') startJoinInFlight();
  const deps = greenSeams();
  delete deps[SEAM_OF[code]];
  if (code === 'peer_not_live') deps.peerMigrationLevel = () => ({ ok: true, level: REQUIRED_LEVEL - 1 });
  return deps;
}

test('with no deps the three LOCAL facts are MEASURED from this tree\'s readers, and only the peer fact is unverifiable', () => {
  clearReceipts();
  for (const deps of [undefined, {}, null]) {
    const refused = openRefused(deps);
    assert.equal(refused.ok, false, 'a source that is not green must refuse, not open');
    assert.equal(refused.code, 'proof_not_green');
    // The refusal NAMES the local source and the artefact it read -- a real measurement of the empty
    // scratch receipts dir, not the old constant.
    assert.match(refused.detail.reason, /^the local proofReceipt source is not green: the receipt at /);
    assert.ok(refused.detail.reason.includes(PROOF_RECEIPT()));
    assert.deepEqual(refused.detail.unmet, ['proof_not_green', 'harness_not_green', 'peer_not_live']);
    assert.deepEqual(refused.detail.unverifiable, ['peer_not_live'], 'only the fact with no local source');
    assert.equal(refused.detail.retryable, false);
    //...and the old constant is gone: this is NOT the "cannot be established" text.
    assert.ok(!refused.detail.reason.includes('cannot be established in this build'));
  }
});

test('the peer fact keeps the "cannot be established" message -- the one code with no local source', () => {
  clearReceipts();
  greenReceipts();
  const refused = openRefused({});
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'peer_not_live', 'with both receipts green the first unmet code is the peer fact');
  assert.equal(refused.detail.reason, absentMessage('peer_not_live'));
  assert.deepEqual(refused.detail.unmet, ['peer_not_live']);
  assert.deepEqual(refused.detail.unverifiable, ['peer_not_live']);
  // The module itself records that the census found no local source for it.
  const peerPre = control.UNVERIFIABLE_PRECONDITIONS.find((pre) => pre.code === 'peer_not_live');
  assert.equal(peerPre.local, null, 'no local, non-dialing source of a peer migration level exists in this tree');
  assert.match(peerPre.needs, /never dials/);
});

test('a supplied GREEN seam removes exactly its own code and nothing else', () => {
  for (const code of INJECTED_ORDER) {
    clearReceipts();
    clearMigrationLock();
    const refused = openRefused(onlySeam(code, greenSeams()[SEAM_OF[code]]));
    assert.equal(refused.ok, false, `${code} alone cannot open the window -- three sources are still red`);
    assert.ok(!refused.detail.unmet.includes(code), `${code} is satisfied by its own green seam`);
    // The other three: the local readers (no receipts, no join) and the un-supplied peer fact.
    assert.deepEqual(refused.detail.unmet, INJECTED_ORDER.filter((other) => other !== code && other !== 'join_in_flight'));
    assert.deepEqual(refused.detail.unverifiable, code === 'peer_not_live' ? [] : ['peer_not_live']);
  }
});

test('the readiness dialer\'s own result shape ({ ok, version }) satisfies the peer seam', () => {
  clearReceipts();
  clearMigrationLock();
  const refused = openRefused(onlySeam('peer_not_live', () => ({ ok: true, version: REQUIRED_LEVEL })));
  assert.ok(!refused.detail.unmet.includes('peer_not_live'));
  assert.deepEqual(refused.detail.unmet, ['proof_not_green', 'harness_not_green'], 'the local join reader is green with no join running');
  assert.deepEqual(refused.detail.unverifiable, []);
});

test('a caller-supplied seam WINS over the local default in both directions', () => {
  // (a) the local artefact is RED and the caller supplies GREEN -> the code clears.
  clearReceipts();
  clearMigrationLock();
  let refused = openRefused(greenSeams());
  assert.equal(refused.ok, true, 'supplied green seams beat the MISSING local receipts -- the window opens');
  assert.equal(refused.window.open, true);
  control.closeBrandWindow({ reason: 'wins test' });
  resetWindow();
  // (b) the local artefact is GREEN and the caller supplies RED -> the code is refused for real.
  greenReceipts();
  refused = openRefused(greenSeams({
    proofReceipt: () => ({ ok: false, reason: 'stage-1 assertions failed' }),
    harnessReceipt: () => ({ ok: false, reason: 'the instances disagreed' }),
  }));
  assert.ok(refused.detail.unmet.includes('proof_not_green'), 'a supplied red seam beats the green local receipt');
  assert.ok(refused.detail.unmet.includes('harness_not_green'));
  assert.match(refused.detail.reason, /stage-1 assertions failed/);
  assert.deepEqual(refused.detail.unverifiable, [], 'a caller-supplied source is never "unverifiable"');
  // The join seam behaves the same way against the REAL local reader in both directions.
  clearReceipts();
  greenReceipts();
  startJoinInFlight();
  try {
    refused = openRefused(greenSeams({ joinInFlight: () => false }));
    assert.equal(refused.ok, true, 'a supplied false beats a real in-flight local join -- the window opens');
    control.closeBrandWindow({ reason: 'wins test' });
    resetWindow();
  } finally {
    stopJoinInFlight();
  }
  refused = openRefused(greenSeams({ joinInFlight: () => true }));
  assert.equal(refused.code, 'join_in_flight', 'a supplied true beats the idle local reader');
});

test('a local source that is NOT green is a REAL refusal, never an unverifiable one', () => {
  for (const code of ['proof_not_green', 'harness_not_green', 'join_in_flight']) {
    const deps = redSourceWorld(code);
    try {
      const refused = openRefused(deps);
      assert.equal(refused.ok, false);
      assert.equal(refused.code, code, `${code} is the first unmet code`);
      assert.deepEqual(refused.detail.unmet, [code], 'exactly this code is unmet');
      assert.ok(
        !refused.detail.unverifiable.includes(code),
        `${code} was MEASURED by its own local reader, so it is not merely unestablished`,
      );
      assert.deepEqual(refused.detail.unverifiable, []);
      assert.equal(typeof refused.detail.reason, 'string');
      assert.ok(refused.detail.reason.length > 0);
    } finally {
      if (code === 'join_in_flight') stopJoinInFlight();
    }
  }
});

test('peer liveness needs EVERY peer -- one unreadable peer refuses, naming it', () => {
  let calls = 0;
  const seam = () => {
    calls += 1;
    return calls === 1 ? { ok: true, level: REQUIRED_LEVEL } : { ok: false, reason: 'the peer went away' };
  };
  const deps = greenSeams({ peerMigrationLevel: seam });
  const refused = openRefused(deps, { peers: [PEER, PEER], opener: 'op', ttlMs: 60_000 });
  assert.equal(calls, 2, 'one seam call per peer, in request order');
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'peer_not_live');
  assert.match(refused.detail.reason, /the peer went away/);
  assert.ok(!refused.detail.unverifiable.includes('peer_not_live'));
});

test('a seam that THROWS is a failed source -- refused, never thrown out of openBrandWindow', () => {
  for (const code of INJECTED_ORDER) {
    let refused = null;
    assert.doesNotThrow(() => {
      refused = openRefused(onlySeam(code, () => { throw new Error(`boom-${code}`); }));
    }, `${code}: a throwing seam must not escape`);
    assert.equal(refused.ok, false);
    assert.ok(refused.detail.unmet.includes(code), `${code} is refused by the throw`);
    assert.ok(!refused.detail.unverifiable.includes(code), `${code} is an asserted failure, not "unestablished"`);
  }
  // The thrown reason reaches the caller on the code that is first in evaluation order.
  const first = openRefused(onlySeam('proof_not_green', () => { throw new Error('proof seam exploded'); }));
  assert.equal(first.detail.code, 'proof_not_green');
  assert.match(first.detail.reason, /proof seam exploded/);
});

test('a seam that returns a Promise (an async seam) is a failed source; its rejection never escapes', async () => {
  let refused = null;
  assert.doesNotThrow(() => {
    refused = openRefused(onlySeam('proof_not_green', async () => ({ ok: true })));
  });
  assert.ok(refused.detail.unmet.includes('proof_not_green'), 'a resolved Promise is not a verdict this rule can read');

  // A REJECTING async seam: the code is refused and the rejection is swallowed inside the module --
  // node reports an unhandled rejection by failing this file, so reaching the end of the test is the
  // assertion for that half.
  let rejected = null;
  assert.doesNotThrow(() => {
    rejected = openRefused(greenSeams({
      peerMigrationLevel: async () => { throw new Error('async dial boom'); },
      joinInFlight: async () => { throw new Error('async join boom'); },
    }));
  });
  assert.ok(rejected.detail.unmet.includes('peer_not_live'));
  assert.ok(rejected.detail.unmet.includes('join_in_flight'));
  await new Promise((resolve) => setImmediate(resolve));
});

test('a supplied seam that is not even a function is a failed source, not a pass and not a crash', () => {
  for (const code of INJECTED_ORDER) {
    let refused = null;
    assert.doesNotThrow(() => { refused = openRefused(onlySeam(code, true)); });
    assert.equal(refused.ok, false);
    assert.ok(refused.detail.unmet.includes(code));
    assert.ok(!refused.detail.unverifiable.includes(code));
  }
  // A non-boolean, non-`false` join answer is refused too: only the absence of a join passes.
  for (const answer of [undefined, 0, 'false', {}, []]) {
    const refused = openRefused(onlySeam('join_in_flight', () => answer));
    assert.ok(refused.detail.unmet.includes('join_in_flight'), `joinInFlight() -> ${JSON.stringify(answer)} must refuse`);
  }
});

test('all four seams green, flag ON and a valid TTL -- the window opens and the record is written', () => {
  withFlagOn(() => {
    resetWindow();
    clearMigrationLock();
    const result = control.openBrandWindow(validRequest(), greenSeams());
    assert.equal(result.ok, true);
    assert.equal(result.window.open, true);
    assert.deepEqual(result.window.peers, [PEER]);
    assert.deepEqual(result.window.acceptedBrands, [PEER]);
    // The record really is in the store: a seamless read sees an open window, and the accepted set
    // grows to include the peer.
    assert.ok(readRecordRow(), 'the open wrote the one record row');
    assert.equal(control.resolveBrandWindow().open, true);
    assert.deepEqual(control.acceptedBrandsFor(MINE), [MINE, PEER]);
    // Close returns the plane to its base state (unchanged behaviour).
    assert.equal(control.closeBrandWindow({ reason: 'test' }).wasOpen, true);
    assert.deepEqual(control.acceptedBrandsFor(MINE), [MINE]);
    resetWindow();
  });
});

test('with the flag OFF, four green seams still refuse with window_disabled', () => {
  withEnv({ CTM_BRAND_WINDOW: undefined }, () => {
    resetWindow();
    clearMigrationLock();
    const refused = control.openBrandWindow(validRequest(), greenSeams());
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'window_disabled');
    assert.deepEqual(refused.detail.unmet, ['window_disabled']);
    assert.deepEqual(refused.detail.unverifiable, [], 'nothing is unestablished -- every seam was supplied');
    assert.equal(readRecordRow(), null, 'a refused open writes nothing');
  });
});

test('the peer seam is INJECTED -- this module still dials nothing and re-types no migration number', () => {
  const source = fs.readFileSync(MODULE_FILE, 'utf8');
  // The dialer is only ever NAMED in prose (the header points the caller at it); it is never called
  // and its module is required for the one constant, not for the dial.
  assert.equal(
    /\bdefaultPeerMigrationLevel\s*\(/.test(source),
    false,
    'the readiness dialer is never called from the control plane',
  );
  assert.equal(
    /require\(['"][^'"]*brand-window-readiness['"]\)\.(?:defaultPeerMigrationLevel|httpGetJson)/.test(source),
    false,
    'only the readiness constant is imported, never its dialer',
  );
  for (const client of ['node:http', 'node:https', 'node:net', 'node:tls', 'node:dgram']) {
    assert.equal(source.includes(`require('${client}')`), false, `no ${client} client in the control plane`);
  }
  // The required migration is the readiness rule's own number, read from that module: one below it
  // refuses, at it passes.
  const below = openRefused(greenSeams({ peerMigrationLevel: () => ({ ok: true, level: REQUIRED_LEVEL - 1 }) }));
  assert.ok(below.detail.unmet.includes('peer_not_live'), 'a peer below the readiness bar refuses');
  const at = openRefused(greenSeams());
  assert.equal(at.ok, true, 'the readiness rule\'s own number satisfies the peer seam');
  assert.equal(readiness.REQUIRED_PEER_MIGRATION, REQUIRED_LEVEL, 'the number comes from the readiness module');
  resetWindow();
});

// --- The local sources --------------------------------------------------------------

test('neither the control plane nor the assembler requires a network client, a socket or a timer', () => {
  for (const [label, file] of [['the control plane', MODULE_FILE], ['the assembler', EVIDENCE_FILE]]) {
    const source = fs.readFileSync(file, 'utf8');
    assert.equal(
      /require\(\s*['"](?:node:)?(?:http|https|net|tls|dgram|dns|ws|undici|node-fetch)['"]\s*\)/.test(source),
      false,
      `${label} must require no HTTP/socket/DNS client`,
    );
    assert.equal(/\bfetch\s*\(/.test(source), false, `${label} must have no fetch() call site`);
    assert.equal(/\bXMLHttpRequest\b/.test(source), false, `${label} must have no XMLHttpRequest`);
    for (const token of ['setTimeout', 'setInterval', 'setImmediate', 'process.nextTick']) {
      assert.equal(source.includes(token), false, `${label} must own no ${token}`);
    }
  }
  // The local readers are pointed at the scratch receipts dir, never at the checkout's own. The
  // scratch dir deliberately HAS the `.memda/receipts` shape (the cross-build producer derives its
  // path from a repository root), so the guard is "not under this checkout", not "not named .memda".
  assert.equal(evidence.receiptsDir(), receiptsDir);
  assert.ok(
    !evidence.receiptsDir().startsWith(`${path.resolve(__dirname, '..')}${path.sep}`),
    'a test never reads a real receipt',
  );
});

test('openBrandWindow dials nothing -- http.request, https.request and fetch are throwing traps', () => {
  const http = require('node:http');
  const https = require('node:https');
  const originals = { http: http.request, https: https.request, fetch: globalThis.fetch };
  const dialed = [];
  const trap = (name) => (...args) => { dialed.push(name); throw new Error(`${name} was dialled with ${args.length} arg(s)`); };
  http.request = trap('http.request');
  https.request = trap('https.request');
  globalThis.fetch = trap('fetch');
  try {
    withFlagOn(() => {
      resetWindow();
      clearMigrationLock();
      // (a) the refusal path: the three local readers run, the peer fact has no source.
      clearReceipts();
      const refused = control.openBrandWindow(validRequest());
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'proof_not_green');
      // (b) the open path: the local readers run green and the peer verdict is supplied by the caller.
      greenReceipts();
      const opened = control.openBrandWindow(validRequest(), { peerMigrationLevel: () => ({ ok: true, level: REQUIRED_LEVEL }) });
      assert.equal(opened.ok, true, 'the window opens with the local receipts green and an injected peer verdict');
      assert.equal(control.closeBrandWindow({ reason: 'trap test' }).wasOpen, true);
      resetWindow();
    });
  } finally {
    http.request = originals.http;
    https.request = originals.https;
    globalThis.fetch = originals.fetch;
  }
  assert.deepEqual(dialed, [], 'nothing was dialled on either path');
});

// One named-refusal case per source. Every OTHER source is green -- supplied green, or (for the
// three local codes) read green from the scratch receipts dir / the real join-state reader -- so the
// refusal can only be the code under test, and its reason names the source that is unmet.
test('each code, with every other source green, refuses with exactly its own code and names the source', () => {
  for (const code of INJECTED_ORDER) {
    const deps = redSourceWorld(code);
    try {
      const refused = openRefused(deps);
      assert.equal(refused.ok, false, `${code} must refuse`);
      assert.equal(refused.code, code, `${code} is the refusal`);
      assert.deepEqual(refused.detail.unmet, [code], `${code} is the ONLY unmet code`);
      assert.deepEqual(refused.detail.unverifiable, [], `${code} is a measurement, not a constant`);
      if (code === 'proof_not_green' || code === 'harness_not_green') {
        // The reason names the local reader AND the receipt file it measured.
        assert.match(refused.detail.reason, new RegExp(`^the local ${SEAM_OF[code]} source is not green: the receipt at `));
        const file = code === 'proof_not_green' ? PROOF_RECEIPT() : HARNESS_RECEIPT();
        assert.ok(refused.detail.reason.includes(file), `${code} names ${file}`);
      } else if (code === 'join_in_flight') {
        assert.match(refused.detail.reason, /^the local joinInFlight source reports a member join is in flight on this node$/);
      } else {
        // The peer fact has no local source, so the caller supplies the red verdict and the reason
        // names the caller's source.
        assert.match(refused.detail.reason, /^the supplied peerMigrationLevel source refuses: /);
        assert.match(refused.detail.reason, /reports brain migration/);
      }
    } finally {
      if (code === 'join_in_flight') stopJoinInFlight();
    }
  }
});

test('with all four sources green -- three local, one injected -- the window opens (ok === true)', () => {
  withFlagOn(() => {
    resetWindow();
    clearMigrationLock();
    clearReceipts();
    greenReceipts();
    stopJoinInFlight();
    const result = control.openBrandWindow(validRequest(), {
      // Only the peer verdict is caller-supplied: there is no local source for it.
      peerMigrationLevel: () => ({ ok: true, level: REQUIRED_LEVEL }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.window.open, true);
    assert.deepEqual(result.window.acceptedBrands, [PEER]);
    control.closeBrandWindow({ reason: 'test' });
    resetWindow();
  });
});

// The local readers FAIL CLOSED. Missing, unreadable, malformed and `ok: false` are each a
// refusal naming the file -- never a throw, and never an optimistic `true`.
test('the local readers fail closed on a missing, unreadable, malformed or non-green receipt', () => {
  // Each case is exercised against the file state it describes (the filesystem is mutated between
  // them), so the assertion runs inside the step, not after every mutation.
  const expectRed = (label, reader, pattern, file) => {
    let verdict = null;
    assert.doesNotThrow(() => { verdict = reader(); }, `${label}: the reader must never throw`);
    assert.equal(verdict.ok, false, `${label}: the reader must fail closed`);
    assert.match(verdict.reason, pattern, `${label}: the reason says what went wrong`);
    assert.ok(verdict.reason.includes(file), `${label}: the reason names the file`);
  };
  // (1) missing -> ENOENT
  clearReceipts();
  expectRed('missing', evidence.proofReceipt, /could not be read/, PROOF_RECEIPT());
  // (2) unreadable: a DIRECTORY at the receipt path (EISDIR)
  fs.mkdirSync(PROOF_RECEIPT(), { recursive: true });
  expectRed('unreadable (EISDIR)', evidence.proofReceipt, /could not be read/, PROOF_RECEIPT());
  fs.rmSync(PROOF_RECEIPT(), { recursive: true, force: true });
  // (3) malformed JSON
  writeReceipt(PROOF_RECEIPT(), '{"ok": true,');
  expectRed('malformed JSON', evidence.proofReceipt, /is not valid JSON/, PROOF_RECEIPT());
  // (4) valid JSON, but not an object
  writeReceipt(PROOF_RECEIPT(), [1, 2, 3]);
  expectRed('not a JSON object', evidence.proofReceipt, /is not a JSON object/, PROOF_RECEIPT());
  // (5) a well-formed receipt that is NOT green (its own ok is false or absent)
  writeReceipt(PROOF_RECEIPT(), { ok: false, at: '2026-11-18T00:00:00.000Z' });
  expectRed('ok: false', evidence.proofReceipt, /reports ok false, not true/, PROOF_RECEIPT());
  writeReceipt(PROOF_RECEIPT(), { at: '2026-11-18T00:00:00.000Z' });
  expectRed('no ok field at all', evidence.proofReceipt, /reports ok undefined, not true/, PROOF_RECEIPT());
  // The harness reader shares the code path; one case proves it is wired to its own file.
  expectRed('harness (missing)', evidence.harnessReceipt, /could not be read/, HARNESS_RECEIPT());
  clearReceipts();
});

test('a green receipt reads green, whichever commit field the producer spells', () => {
  clearReceipts();
  writeReceipt(PROOF_RECEIPT(), { ok: true, at: '2026-11-18T01:02:03.000Z', baseCommit: 'abc1234', assertions: 4 });
  writeReceipt(HARNESS_RECEIPT(), harnessReceipt({ commit: 'abc1234', at: '2026-11-18T01:02:03.000Z' }));
  assert.deepEqual(evidence.proofReceipt(), { ok: true, at: '2026-11-18T01:02:03.000Z', baseCommit: 'abc1234' });
  // The cross-build producer spells it `commit`; the reader reports it as `baseCommit` and reads the
  // verdict the producer published alongside it.
  assert.deepEqual(evidence.harnessReceipt(), { ok: true, at: '2026-11-18T01:02:03.000Z', baseCommit: 'abc1234' });
  clearReceipts();
});

// The harness reader reads the verdict the cross-build PRODUCER publishes, and adds no rule of its
// own. The producer's half of the contract -- that `ok` really is `receiptProblems(receipt).length === 0`
// over that very fixture, and that a receipt failing the fence is never written -- is pinned by the
// producer's own suite, which this file may NOT load: the public runtime closure refuses
// a relative load out of packages/ctm/ ("relative load out of the contained payload"). So the fixture
// here is the producer's own output, and part
// (d) asserts the containment rule structurally.
test('the harness reader reads the producer\'s published verdict, and loads nothing outside this project', () => {
  clearReceipts();
  // (a) the producer's own output for a green run reads green, with its commit reported as `baseCommit`.
  // The reader's file is the path the producer derives from a repository root
  // (`<repoRoot>/.memda/receipts/fleet-cross-build.json`) -- which is why the scratch dir is a
  // repository root and not a bare directory.
  assert.equal(HARNESS_RECEIPT(), path.join(repoRoot, '.memda', 'receipts', 'fleet-cross-build.json'));
  writeReceipt(HARNESS_RECEIPT(), PRODUCER_GREEN_RECEIPT);
  assert.deepEqual(evidence.harnessReceipt(), {
    ok: true,
    at: PRODUCER_GREEN_RECEIPT.at,
    baseCommit: PRODUCER_GREEN_RECEIPT.commit,
  });
  // (b) a verdict that is not the boolean `true` is NOT green. The producer writes none of these (it
  //     either fails the fence and refuses to write at all, or writes `true`), and the reader must fail
  //     closed on every one of them rather than read "no verdict" as a pass.
  for (const ok of [false, null, undefined, 'true', 1, 0]) {
    writeReceipt(HARNESS_RECEIPT(), harnessReceipt({ ok, reason: 'the two instances disagreed' }));
    const verdict = evidence.harnessReceipt();
    assert.equal(verdict.ok, false, `ok ${JSON.stringify(ok)} is not the producer's verdict, so it is not green`);
    assert.match(verdict.reason, /reports ok .*, not true/, 'the reason says what the receipt claimed');
    assert.ok(verdict.reason.includes(HARNESS_RECEIPT()), 'the reason names the file');
    assert.ok(verdict.reason.includes('the two instances disagreed'), 'a producer-written reason is carried through');
  }
  // (c) no rule of its own beyond the verdict: the fence checks the schema, the commit and both
  //     instances, so the reader does not re-check them -- a second definition of green in CTM is exactly
  //     what this contract removes (the parity suite is where the fence itself is proved).
  writeReceipt(HARNESS_RECEIPT(), harnessReceipt({ commit: 'not-a-sha', instances: {}, schema: 'other/9' }));
  assert.equal(
    evidence.harnessReceipt().ok,
    true,
    'the verdict is the producer\'s to publish and this reader\'s to read',
  );
  // (d) CONTAINMENT. Everything the assembler loads is a node builtin, a `./` sibling, or `../../shared/`:
  //     the build's closure check refuses any relative load that leaves the package's payload,
  //     which is why the verdict above is published rather than re-derived from parity here.
  const source = fs.readFileSync(EVIDENCE_FILE, 'utf8');
  const targets = [...source.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((match) => match[1]);
  assert.ok(targets.length > 0, 'the assembler loads something');
  //     The OSS export rewrites `../../shared/<m>` to the shared package's own name
  //     (`@memda/shared/<m>`), so that spelling is the same contained load.
  for (const target of targets) {
    const contained = target.startsWith('node:') || target.startsWith('./') || target.startsWith('../')
      ? !(target.startsWith('../../') && !target.startsWith('../../shared/'))
      : target.startsWith('@memda/shared/');
    assert.ok(contained, `the assembler must load nothing outside packages/ctm/ or packages/shared/ (found ${JSON.stringify(target)})`);
  }
  clearReceipts();
});

test('a red local receipt yields its OWN named refusal on the open path, never a throw', () => {
  clearReceipts();
  greenReceipts();
  // A cross-build receipt whose published verdict is not green, written raw (the producer itself never
  // writes a non-green receipt -- its writer refuses one -- so a red local receipt is either a stale file
  // from an older run or somebody else's).
  writeReceipt(HARNESS_RECEIPT(), harnessReceipt({ ok: false, reason: 'the two instances disagreed' }));
  clearMigrationLock();
  let refused = null;
  assert.doesNotThrow(() => { refused = openRefused({ peerMigrationLevel: () => ({ ok: true, level: REQUIRED_LEVEL }) }); });
  assert.equal(refused.code, 'harness_not_green');
  assert.deepEqual(refused.detail.unmet, ['harness_not_green']);
  assert.match(refused.detail.reason, /^the local harnessReceipt source is not green: the receipt at /);
  assert.ok(refused.detail.reason.includes('the two instances disagreed'), 'the producer\'s own reason is carried through');
  assert.ok(refused.detail.reason.includes(HARNESS_RECEIPT()));
  // The same for the proof receipt, and the module still opens nothing.
  writeReceipt(HARNESS_RECEIPT(), PRODUCER_GREEN_RECEIPT);
  writeReceipt(PROOF_RECEIPT(), { ok: false, reason: 'stage-1 assertion 2 failed' });
  refused = openRefused({ peerMigrationLevel: () => ({ ok: true, level: REQUIRED_LEVEL }) });
  assert.equal(refused.code, 'proof_not_green');
  assert.match(refused.detail.reason, /stage-1 assertion 2 failed/);
  assert.equal(readRecordRow(), null, 'a refused open writes no record');
  clearReceipts();
});


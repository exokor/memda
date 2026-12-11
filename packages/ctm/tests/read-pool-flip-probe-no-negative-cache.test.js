'use strict';

// Regression coverage for the read-pool worker's flip-probe negative-cache poisoning, seen live
// on the primary post-flip: `[recent-catalog] publish failed: no such table: ctm_sessions`.
//
// _domainFlipped() reads `domain_routing_flip:<domain>` from the base `settings` table. When that
// probe THREW (e.g. SQLITE_BUSY racing a checkpoint, or a freshly spawned pool worker), the old
// code cached { flipped: false } for 2s — so post-flip domain reads routed to the BASE file, where
// the table only exists as _retired_split__*, and failed with "no such table". The fix: a FAILED
// probe is "unknown", not "not flipped" — cache nothing and re-probe on the next statement. With a
// memo still around, that memo is used; with no memo at all there is nothing to answer from, so the
// call throws CTM_DOMAIN_ROUTE_UNKNOWN instead of guessing "not flipped" (a routed read that cannot
// know where a table lives must fail, never report an absent row).

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

// Require the split ENTRY first: it composes the shared `state` singleton and caches every part, so
// the direct requires below resolve to those same cached modules.
const worker = require('../workers/read-pool-worker');
const {
  _domainFlippedForTests: domainFlipped,
  _resetFlipMemoForTests: resetFlipMemo,
} = worker;
// eslint-disable-next-line global-require
const { _runOp } = require('../workers/read-pool-worker/parts/04-run-op');
// eslint-disable-next-line global-require
const { _readonlyRoutedDb, _launchMetadataProjection } = require('../workers/read-pool-worker/parts/02-parse-json');
const { _hasTable } = require('../lib/read-pool-schema-statement');
const { loadSqliteDriver } = require('../lib/sqlite-driver');

function handleThatThrows() {
  return { prepare() { throw new Error('database is locked'); } };
}

function handleWithFlip(flipped) {
  return {
    prepare() {
      return { get: () => (flipped ? { value: JSON.stringify('flipped') } : undefined) };
    },
  };
}

beforeEach(() => resetFlipMemo());

test('failed probe with no memo throws and does NOT poison the memo — next successful probe flips immediately', () => {
  // CHANGED (was `assert.strictEqual(domainFlipped(handleThatThrows(), 'core'), false, 'unknown fails
  // safe to false')`): with no memo the probe failure is "routing unknown", which must fail the read
  // rather than return a bare false that a caller folds into "this table does not exist".
  assert.throws(() => domainFlipped(handleThatThrows(), 'core'),
    (err) => err && err.code === 'CTM_DOMAIN_ROUTE_UNKNOWN', 'unknown routing throws');
  // Pre-fix this returned false for 2s (cached negative). Post-fix the very next call re-probes.
  assert.strictEqual(domainFlipped(handleWithFlip(true), 'core'), true, 'recovers on the next statement');
});

test('sticky: once flipped, a later failed probe stays flipped', () => {
  assert.strictEqual(domainFlipped(handleWithFlip(true), 'core'), true);
  assert.strictEqual(domainFlipped(handleThatThrows(), 'core'), true, 'sticky flip survives probe failure');
});

test('a genuine not-flipped row (no error) is still cached and returned', () => {
  assert.strictEqual(domainFlipped(handleWithFlip(false), 'telemetry'), false);
  // Served from the 2s memo — a throwing handle would surface an error if it were re-probed
  // AND the stale-memo path were broken; either way the answer must remain false.
  assert.strictEqual(domainFlipped(handleThatThrows(), 'telemetry'), false, 'clean negative memo is kept');
});

// =================================================================================================
// The former `read-pool-domain-route-unknown` test file, folded in to stay under the test-file
// ceiling. A routed read that cannot know where a table lives must FAIL, not answer "no row".
//
// `_domainFlipped()` probes the base `settings` table to learn whether a data domain (core,
// telemetry) has moved into its own sibling file. When that probe throws — e.g. SQLITE_BUSY racing
// a checkpoint, or a freshly spawned pool worker — the result is "unknown", not "not flipped". With
// a memo from an earlier good probe, the memo still answers. With no memo at all there is nothing
// to answer from, so the call throws CTM_DOMAIN_ROUTE_UNKNOWN; `_hasTable` rethrows that code; and a
// read routed through the proxy (e.g. the readSessionOwnership op) rejects instead of resolving
// `{ ownership: null }`, which the main thread would cache as "this live session has no owner row".
//
// Failure is what the caller needs here: a wrong "no row" silently withholds a live session from
// the peer catalog, while a rejected read leaves the caller's cache untouched.
//
// Tier: unit. The op dispatch under test is the worker's real `_runOp`; the routed proxy, the
// domain router and the schema probe are all the production ones.
// =================================================================================================

const ROUTE_UNKNOWN = 'CTM_DOMAIN_ROUTE_UNKNOWN';

// A dbPath whose `settings` table exists but cannot answer the probe (no `value` column): the probe
// throws ("no such column: value"), the same catch a locked/busy probe lands in, so the route is
// unknown. A file with NO `settings` table at all is different: it was never split, so the probe
// answers a definite "not flipped" (last test below).
let tmpDir;
let bareDbPath;
after(() => {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

function ensureBareDb() {
  if (bareDbPath) return bareDbPath;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-route-unknown-'));
  bareDbPath = path.join(tmpDir, 'task-manager.db');
  const Database = loadSqliteDriver({ source: 'read-pool-domain-route-unknown-test' });
  const db = new Database(bareDbPath);
  try { db.exec('CREATE TABLE settings (key TEXT)'); } finally { db.close(); }
  return bareDbPath;
}

test('failed probe with no memo throws CTM_DOMAIN_ROUTE_UNKNOWN', () => {
  assert.throws(() => domainFlipped(handleThatThrows(), 'core'),
    (err) => err && err.code === ROUTE_UNKNOWN,
    'routing unknown must throw, never resolve false');
});

test('failed probe with a memo returns the memo value, not a throw', () => {
  assert.strictEqual(domainFlipped(handleWithFlip(true), 'core'), true, 'a good probe memoizes flipped');
  assert.strictEqual(domainFlipped(handleThatThrows(), 'core'), true, 'a later failed probe uses the memo');
});

test('failed probe with a clean negative memo returns false, not a throw', () => {
  assert.strictEqual(domainFlipped(handleWithFlip(false), 'telemetry'), false, 'a good probe memoizes not-flipped');
  assert.strictEqual(domainFlipped(handleThatThrows(), 'telemetry'), false, 'a later failed probe uses the memo');
});

test('the thrown error names the domain it could not route', () => {
  assert.throws(() => domainFlipped(handleThatThrows(), 'telemetry'),
    (err) => err && err.code === ROUTE_UNKNOWN && err.message === 'domain routing unknown for telemetry');
});

test('_hasTable rethrows CTM_DOMAIN_ROUTE_UNKNOWN but still returns false for any other error', () => {
  const routeUnknown = () => { const err = new Error('domain routing unknown for core'); err.code = ROUTE_UNKNOWN; throw err; };
  assert.throws(() => _hasTable({ __routeForTable: routeUnknown }, 'ctm_sessions'),
    (err) => err && err.code === ROUTE_UNKNOWN, 'a routing failure is not an absent table');
  const otherError = () => { throw new Error('disk I/O error'); };
  assert.strictEqual(_hasTable({ __routeForTable: otherError }, 'ctm_sessions'), false,
    'every non-routing error still reads as "table absent here"');
});

test('the real routed proxy over a file whose settings probe fails surfaces CTM_DOMAIN_ROUTE_UNKNOWN', () => {
  const dbPath = ensureBareDb();
  const routed = _readonlyRoutedDb(dbPath);
  assert.throws(() => _hasTable(routed, 'ctm_sessions'),
    (err) => err && err.code === ROUTE_UNKNOWN, 'ctm_sessions routes through core; the probe failure must escape');
});

test('a readSessionOwnership op whose routing probe fails rejects (never resolves ownership:null)', async () => {
  const dbPath = ensureBareDb();
  await assert.rejects(
    _runOp('readSessionOwnership', { dbPath, sessionId: 'sess-route-unknown' }, null),
    (err) => err && err.code === ROUTE_UNKNOWN,
    'the op must reject rather than resolve { ownership: null }',
  );
});

test('a base file with no settings table at all is a definite "not flipped", never a routing failure', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-route-unsplit-'));
  try {
    const dbPath = path.join(dir, 'task-manager.db');
    const Database = loadSqliteDriver({ source: 'read-pool-domain-route-unknown-test' });
    const db = new Database(dbPath);
    try { db.exec('CREATE TABLE unrelated (x INTEGER)'); } finally { db.close(); }
    const routed = _readonlyRoutedDb(dbPath);
    assert.strictEqual(_hasTable(routed, 'ctm_sessions'), false, 'routes to the base file, which simply lacks the table');
    if (typeof routed.close === 'function') routed.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The launch-metadata read spans MANY domain tables, so an unknown route cannot answer any of them.
// It must not reject the whole read the way the ownership op does: the session-existence projection
// already owns the "lack of authoritative routing" answer, so the read degrades to it. Every other
// error is unchanged and still propagates.
test('readLaunchMetadata degrades to an unavailable session existence on unknown routing, and rethrows any other error', () => {
  const routeUnknown = () => { const err = new Error('domain routing unknown for core'); err.code = ROUTE_UNKNOWN; throw err; };
  const degraded = _launchMetadataProjection({ __routeForTable: routeUnknown }, { sessionId: 'brand-new-tab' });
  assert.strictEqual(degraded.sessionExistence.state, 'unavailable', 'unknown routing is not known absence');
  assert.strictEqual(degraded.sessionExistence.reason, 'required_schema_unavailable');

  // A handle whose routing probe says "present" but whose real read then fails is NOT a routing
  // failure: that error keeps today's handling and propagates to the caller.
  const readFails = {
    __routeForTable: () => readFails,
    prepare(sql) {
      if (String(sql).includes('sqlite_master')) return { get: () => ({ name: 'ctm_sessions' }) };
      const err = new Error('disk I/O error');
      err.code = 'SOME_OTHER_CODE';
      throw err;
    },
  };
  assert.throws(() => _launchMetadataProjection(readFails, { sessionId: 'brand-new-tab' }),
    (err) => err && err.code === 'SOME_OTHER_CODE', 'every non-routing error keeps today\'s handling');
});

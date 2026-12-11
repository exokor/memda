'use strict';

// A zero-byte catch-up import
// (nothing new to ingest) still owes a SEEDED row-cursor entry a correction. Before this
// change, only a real ingest (_publishTranscriptIngestCursor) recomputed a source's byte
// truth, so an idle session whose boot seed claimed a phantom lag (92,017-byte
// case) would stay lagging forever after a restart -- every catch-up request finding
// nothing to import and giving up. The test drives the real _scheduleMemdaSessionRowsCatchUp
// body (extracted verbatim from server.js, same pattern as
// tests/memda-history-catchup-contract.test.js) with stubs only at the I/O boundary.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const rootDir = path.join(__dirname, '..');
const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function sandboxRequire(id, stubs) {
  if (stubs && Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
  if (id.startsWith('.')) return require(path.join(rootDir, id));
  return require(id);
}

function createHarness({ importResult = { imported: 0 }, registryEntry = null } = {}) {
  const importCalls = [];
  const notifyCalls = [];
  const reconcileCalls = [];
  const telemetryCalls = [];
  const errorCalls = [];

  const stubs = {
    './lib/transcript-store': {
      reconcileSeededCursor: (db, args) => {
        reconcileCalls.push({ db, args });
      },
    },
  };

  const source = {
    ctmSessionId: 'ctm-catchup-reconcile-1',
    agentSessionId: 'memda-agent-catchup-reconcile-1',
    jsonlPath: '/private/memda-catchup-reconcile.jsonl',
  };

  const fnSource = extractFunctionSource(serverSource, '_scheduleMemdaSessionRowsCatchUp').text;

  const sandbox = {
    _memdaRowsCatchUpInFlight: new Set(),
    requestTargetedConversationImport: async (...args) => {
      importCalls.push(args);
      return importResult;
    },
    _notifyConversationUpdated: (...args) => notifyCalls.push(args),
    rowCursorRegistry: { get: (id) => (id === source.agentSessionId ? registryEntry : null) },
    dbModule: { getDb: () => ({ __fakeDb: true }), getDomainDb: () => ({ __fakeDb: true }) },
    telemetry: { track: (...args) => telemetryCalls.push(args) },
    console: { error: (...args) => errorCalls.push(args), log: () => {}, warn: () => {} },
    require: (id) => sandboxRequire(id, stubs),
    setTimeout,
    process,
    Object, Array, Number, String, Boolean, Math, JSON, Map, Set, Error, Promise,
  };

  vm.createContext(sandbox);
  vm.runInContext(`${fnSource}
this.schedule = _scheduleMemdaSessionRowsCatchUp;
`, sandbox);

  return {
    sandbox,
    source,
    schedule: (src, reason) => sandbox.schedule(src, reason),
    importCalls,
    notifyCalls,
    reconcileCalls,
    telemetryCalls,
    errorCalls,
  };
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

test('a zero-byte import on a seeded entry runs reconcileSeededCursor', async () => {
  const harness = createHarness({
    importResult: { imported: 0 },
    registryEntry: { publicationKind: 'seed', jsonlSize: 111_667_279, cursorOffset: 111_575_262 },
  });

  const scheduled = harness.schedule(harness.source, 'memda-history-catchup');
  assert.equal(scheduled, true);
  await flush();

  assert.equal(harness.importCalls.length, 1);
  assert.equal(harness.notifyCalls.length, 0, 'no rows changed -- no conversation-updated notify needed');
  assert.equal(harness.reconcileCalls.length, 1, 'a zero-byte import on a seeded entry must reconcile the seed');
  // reconcileCalls[0].args was built inside the vm sandbox realm -- compare via a plain
  // JSON round-trip so a cross-realm prototype mismatch doesn't fail a structurally-equal
  // deepStrictEqual.
  assert.deepEqual(JSON.parse(JSON.stringify(harness.reconcileCalls[0].args)), {
    ctmSessionId: harness.source.ctmSessionId,
    agentSessionId: harness.source.agentSessionId,
    coreDb: { __fakeDb: true },
  });
  assert.equal(harness.errorCalls.length, 0);
});

test('a zero-byte import on a non-seeded (already-ingest) entry does not reconcile', async () => {
  const harness = createHarness({
    importResult: { imported: 0 },
    registryEntry: { publicationKind: 'ingest', jsonlSize: 100, cursorOffset: 100 },
  });

  await harness.schedule(harness.source, 'memda-history-catchup');
  await flush();

  assert.equal(harness.reconcileCalls.length, 0,
    'an entry that already went through a real ingest is not a stale seed to reconcile');
});

test('an import that actually inserted rows never calls reconcileSeededCursor (the ingest publish already corrected it)', async () => {
  const harness = createHarness({
    importResult: { imported: 5 },
    registryEntry: { publicationKind: 'seed', jsonlSize: 111_667_279, cursorOffset: 111_575_262 },
  });

  await harness.schedule(harness.source, 'memda-history-catchup');
  await flush();

  assert.equal(harness.notifyCalls.length, 1, 'rows changed -- conversation-updated notify still fires');
  assert.equal(harness.reconcileCalls.length, 0);
});

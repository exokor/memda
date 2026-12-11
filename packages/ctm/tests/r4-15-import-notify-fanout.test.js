'use strict';

// R4-15: conversation-import completion fan-out blocks main. The sweep's .then ran
// _notifyConversationUpdated synchronously for EVERY imported source (0.3–1.6s off-CPU blocks
// right after scheduler:conversation-import completed). Fix: _notifyConversationUpdatedBatch —
// 16ms sliced loop (setImmediate between slices), probed as conversationImport:notifyFanout,
// and coalesced per (ctm session, row source) within a batch.
// See main-loop-round4-blockers-spec R4-15.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createStateTransitionHysteresis } = require('../lib/state-transition-hysteresis');

const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  // Shard S14: _conversationFreshnessDiagnostics + its private helper _conversationPermanentStaleSnapshot
  // moved VERBATIM out of server.js into lib/conversation-freshness-diagnostics.js, so the module
  // source is appended here (with its `_deps.` seam prefix stripped). The notify block below still
  // ends at the first server.js declaration after the moved pair -- the permanent-stale state the
  // moved snapshot reader reads through that seam.
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'conversation-freshness-diagnostics.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/");

function extractBlock(startMarker, endMarker) {
  const start = serverSource.indexOf(startMarker);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  const end = serverSource.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return serverSource.slice(start, end);
}

// Build a sandbox running the REAL _notifyConversationUpdatedBatch + _notifyConversationUpdated
// with fakes for the session map / registry / broadcast.
function buildSandbox({ now } = {}) {
  const broadcasts = [];
  const probes = [];
  let fakeNow = 0;
  const sandbox = {
    Set,
    Array,
    String,
    Number,
    Date: now === 'fake'
      ? { now: () => fakeNow }
      : Date,
    Promise,
    setImmediate,
    console,
    sessions: new Map(),
    rowCursorRegistry: { get: () => null },
    CTM_MSG_CACHE_SESSION_INVALIDATE: false,
    _maybeScheduleTerminalRowCatchUp: () => {},
    broadcastToSession: (ctmId, session, payload) => broadcasts.push({ ctmId, payload }),
    _perfTracker: {
      runSyncProbed: (name, fn, opts) => { probes.push(name); return fn(); },
    },
    createConversationPublicationBackoff: () => ({}),
    createStateTransitionHysteresis,
    _sessionMessageRowsHwm: () => ({ rowCount: 1, maxRowId: 1, maxMessageIndex: 0, rowMaxTimestamp: '' }),
    _advanceFakeNow: (ms) => { fakeNow += ms; },
  };
  vm.createContext(sandbox);
  const batchBlock = extractBlock(
    '// R4-15: sliced + deduped batch wrapper around _notifyConversationUpdated.',
    '\nfunction requestConversationImport',
  );
  const notifyBlock = extractBlock(
    'function _notifyConversationUpdated(sourceId, info = {}) {',
    // S14: this used to be '\nfunction _conversationFreshnessDiagnostics', which moved into
    // lib/conversation-freshness-diagnostics.js; the block must stay bounded by server.js text, so it
    // ends at the declaration that immediately follows the moved pair.
    '\nconst _conversationPermanentStale = new Map();',
  );
  vm.runInContext(`${notifyBlock}\n${batchBlock}\nthis._notifyConversationUpdatedBatch = _notifyConversationUpdatedBatch; this._notifyConversationUpdated = _notifyConversationUpdated;`, sandbox);
  return { sandbox, broadcasts, probes };
}

test('R4-15: duplicate sources resolving to one ctm session coalesce to a single notification per batch', async () => {
  const { sandbox, broadcasts, probes } = buildSandbox();
  // Two source ids that both resolve (via the cursor registry) to ctm session 'tab-1'.
  sandbox.sessions = new Map([['tab-1', { clients: [{}] }]]);
  sandbox.rowCursorRegistry = { get: (id) => (id === 'src-a' || id === 'src-b' ? { ctmSessionId: 'tab-1' } : null) };
  await sandbox._notifyConversationUpdatedBatch(['src-a', 'src-b', 'src-a'], { reason: 'conversation-import-sweep' });
  assert.equal(broadcasts.length, 1, 'one push per (session, row source) per batch');
  assert.equal(broadcasts[0].ctmId, 'tab-1');
  assert.equal(broadcasts[0].payload.type, 'conversation-updated');
  assert.ok(probes.every((p) => p === 'conversationImport:notifyFanout'), 'fan-out runs under the probe span');
  assert.ok(probes.length >= 1, 'probe span present');
});

test('R4-15: distinct sessions each get their notification; sessions without clients are skipped', async () => {
  const { sandbox, broadcasts } = buildSandbox();
  sandbox.sessions = new Map([
    ['tab-1', { clients: [{}] }],
    ['tab-2', { clients: [{}] }],
    ['tab-idle', { clients: [] }],
  ]);
  await sandbox._notifyConversationUpdatedBatch(['tab-1', 'tab-2', 'tab-idle', 'tab-unknown'], {});
  assert.deepEqual(broadcasts.map((b) => b.ctmId).sort(), ['tab-1', 'tab-2']);
});

test('R4-15: the loop yields between 16ms slices (setImmediate) instead of running the whole batch in one turn', async () => {
  const { sandbox, broadcasts } = buildSandbox({ now: 'fake' });
  const N = 40;
  const entries = [];
  for (let i = 0; i < N; i++) entries.push([`tab-${i}`, { clients: [{}] }]);
  sandbox.sessions = new Map(entries);
  // Every notification "costs" 5ms on the fake clock → a 16ms slice holds ~4 items.
  const originalBroadcast = sandbox.broadcastToSession;
  sandbox.broadcastToSession = (ctmId, session, payload) => {
    sandbox._advanceFakeNow(5);
    broadcasts.push({ ctmId, payload });
  };
  void originalBroadcast;
  let immediates = 0;
  const origSetImmediate = sandbox.setImmediate;
  sandbox.setImmediate = (cb) => { immediates += 1; return origSetImmediate(cb); };
  await sandbox._notifyConversationUpdatedBatch(entries.map(([id]) => id), {});
  assert.equal(broadcasts.length, N, 'all sessions eventually notified');
  assert.ok(immediates >= 5, `must yield repeatedly across the batch (yields=${immediates})`);
});

test('R4-15: non-batched _notifyConversationUpdated callers are unchanged (no dedupe without a batch Set)', () => {
  const { sandbox, broadcasts } = buildSandbox();
  sandbox.sessions = new Map([['tab-1', { clients: [{}] }]]);
  sandbox._notifyConversationUpdated('tab-1', {});
  sandbox._notifyConversationUpdated('tab-1', {});
  assert.equal(broadcasts.length, 2, 'per-call semantics preserved for delta/targeted paths');
});

test('R4-15 source guard: the sweep .then awaits the sliced batch, not a synchronous per-source loop', () => {
  const block = extractBlock('async function runConversationImportOnDbOwner', '\nfunction requestConversationImport');
  assert.match(block, /await _notifyConversationUpdatedBatch\(ids, \{ reason: 'conversation-import-sweep' \}\)/);
  assert.doesNotMatch(block, /for \(const id of new Set\(ids\)\) _notifyConversationUpdated\(/,
    'the legacy synchronous fan-out loop is gone');
});

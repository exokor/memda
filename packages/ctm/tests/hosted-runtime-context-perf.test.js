'use strict';

// Covers the getHostedRuntimeStorageContext / conversation-projection-diagnostics
// perf split: the projection doctor used to run multi-second batch-shaped SQL
// inline inside an 'interactive'-class read-pool op that /readyz and friends
// poll every ~30s (see server.js _refreshConversationProjectionDiagSnapshot and
// lib/conversation-projection-diagnostics.js). These tests assert the op is
// actually split, the new op is declared correctly, and the resulting
// _buildHostedRuntimeContext cache behaves as a single-flight TTL cache.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const workerSource = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'workers', 'read-pool-worker.js')));
const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const { extractFunctionSource } = require('./helpers/source-slice');

function caseBlock(source, caseLabel) {
  const start = source.indexOf(`case '${caseLabel}':`);
  assert.notEqual(start, -1, `missing case '${caseLabel}'`);
  const next = source.indexOf('\n    case ', start + 1);
  return source.slice(start, next < 0 ? source.length : next);
}

test('getHostedRuntimeStorageContext worker case no longer computes projection diagnostics inline', () => {
  const block = caseBlock(workerSource, 'getHostedRuntimeStorageContext');
  assert.doesNotMatch(block, /conversation-projection-diagnostics/,
    'the projection doctor must not be required from this case anymore');
  assert.doesNotMatch(block, /readConversationProjectionDiagnostics/);
  assert.doesNotMatch(block, /conversationProjection/);
  assert.match(block, /readHostedWorkspaceBindings/);
  assert.match(block, /readHostedSyncSchemaStatus/);
});

test('readConversationProjectionDiagnostics is its own worker op, transfer-backed', () => {
  const block = caseBlock(workerSource, 'readConversationProjectionDiagnostics');
  assert.match(block, /conversation-projection-diagnostics/);
  assert.match(block, /readConversationProjectionDiagnostics/);
  assert.match(block, /return _transferJson\(/, 'must use the zero-copy JSON transfer path');
});

test('registry: getHostedRuntimeStorageContext is interactive/250ms, readConversationProjectionDiagnostics is batch/30000ms', () => {
  const { getReadPoolOp } = require('../lib/read-pool-op-registry');
  const hosted = getReadPoolOp('getHostedRuntimeStorageContext');
  assert.ok(hosted, 'getHostedRuntimeStorageContext must remain declared');
  assert.equal(hosted.class, 'interactive');
  assert.equal(hosted.expectedMs, 250);

  const diag = getReadPoolOp('readConversationProjectionDiagnostics');
  assert.ok(diag, 'readConversationProjectionDiagnostics must be declared');
  assert.equal(diag.class, 'batch');
  assert.equal(diag.expectedMs, 30000);
  assert.equal(diag.resumable, true, 'batch-class ops are resumable by default');
});

test('_readHostedStorageContextOffThread sources conversationProjection from the background snapshot, not the worker call', () => {
  const start = serverSource.indexOf('async function _readHostedStorageContextOffThread(instance) {');
  const end = serverSource.indexOf('\n// --- Background conversation-projection diagnostics snapshot', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const block = serverSource.slice(start, end);
  assert.match(block, /conversationProjection: _conversationProjectionDiagSnapshot/);
  assert.doesNotMatch(block, /result\?\.conversationProjection/);
});

test('background diagnostics snapshot is single-flight, delayed ~3min past boot, and env-tunable with a 60s floor-respecting interval', () => {
  const start = serverSource.indexOf('let _conversationProjectionDiagSnapshot');
  const end = serverSource.indexOf('async function _hydrateCanonicalAgentEventCaches', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const block = serverSource.slice(start, end);
  assert.match(block, /pending: true/);
  assert.match(block, /if \(_conversationProjectionDiagRefreshInFlight\) return;/);
  assert.match(block, /stale: true/, 'a failed refresh must mark the retained snapshot stale');
  assert.match(block, /Math\.max\(60_000,\s*\n?\s*Number\(process\.env\.CTM_CONV_PROJECTION_DIAG_INTERVAL_MS\)/);
  assert.match(block, /3 \* 60 \* 1000/, 'first refresh must be delayed ~3 minutes past boot');
  assert.match(block, /setTimeout\(/);
  assert.match(block, /_perfTracker\.namedInterval\(/);
});

test('_buildHostedRuntimeContext single-flights concurrent misses', async () => {
  const start = serverSource.indexOf('const _HOSTED_CONTEXT_TTL_MS = Math.max(1000,');
  const end = serverSource.indexOf('\nfunction _manifestCorsHeaders(req) {');
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const block = serverSource.slice(start, end);

  let calls = 0;
  const sandbox = {
    Date, Math, Number, Promise, setTimeout, clearTimeout,
    process: { env: { CTM_HOSTED_CONTEXT_TTL_MS: '5000' } },
    _buildHostedRuntimeContextUncached: () => {
      calls += 1;
      const mine = calls;
      return new Promise((resolve) => setTimeout(() => resolve({ build: mine }), 15));
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(`${block}\nthis.get = _buildHostedRuntimeContext;`, sandbox);

  const [a, b, c] = await Promise.all([sandbox.get(), sandbox.get(), sandbox.get()]);
  assert.equal(calls, 1, 'three concurrent misses must trigger exactly one underlying build');
  assert.deepEqual(a, { build: 1 });
  assert.deepEqual(b, { build: 1 });
  assert.deepEqual(c, { build: 1 });

  // Still within the TTL window: served from cache, no further build.
  const cached = await sandbox.get();
  assert.deepEqual(cached, { build: 1 });
  assert.equal(calls, 1);
});

test('_buildHostedRuntimeContext refreshes after TTL and serves the last-known-good value on a failed rebuild', async () => {
  const start = serverSource.indexOf('const _HOSTED_CONTEXT_TTL_MS = Math.max(1000,');
  const end = serverSource.indexOf('\nfunction _manifestCorsHeaders(req) {');
  const block = serverSource.slice(start, end);

  let calls = 0;
  let nowMs = 1_000_000;
  const sandbox = {
    Date: { now: () => nowMs },
    Math, Number, Promise,
    process: { env: { CTM_HOSTED_CONTEXT_TTL_MS: '1000' } },
    _buildHostedRuntimeContextUncached: async () => {
      calls += 1;
      if (calls === 2) throw new Error('boom');
      return { build: calls };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(`${block}\nthis.get = _buildHostedRuntimeContext;`, sandbox);

  const first = await sandbox.get();
  assert.deepEqual(first, { build: 1 });
  assert.equal(calls, 1);

  // Past TTL: rebuild attempted, fails, falls back to the previous value.
  nowMs += 2000;
  const stale = await sandbox.get();
  assert.deepEqual(stale, { build: 1 }, 'a failed rebuild must serve the last-known-good value');
  assert.equal(calls, 2);

  // Past TTL again: rebuild succeeds with a fresh value.
  nowMs += 2000;
  const fresh = await sandbox.get();
  assert.deepEqual(fresh, { build: 3 });
  assert.equal(calls, 3);
});

// One
// Memda status authority for HTTP GETs. Before this change apiServicesStatus took `memdaStatus`
// out of `_buildHostedRuntimeContext()` — a 20 s cache nothing invalidates — so a client that
// POSTed /api/stop/memda and immediately GET /api/services/status kept reading a pre-stop
// `running:true` (a read-your-writes violation) while /api/instance/manifest, which already used
// the snapshot, said false. Both paths now read the supervisor's SNAPSHOT
// (`_getMemdaStatusSafe({ snapshot: true })` → getStatusSnapshot()); no status GET reaches the
// full ownership probe + crash-recovery await that getStatus() performs.
//
// The embedded `instance` manifest was a second way the same response could say running:true: its
// `memda` block (lib/instance-manifest.js) carries running/pid/mcpReady/code/error straight from
// the memdaStatus it was built with, so while `instance` came from the cached context the response
// was still stale. apiServicesStatus therefore builds it per request from the same snapshot —
// exactly what apiInstanceManifest already does — and its destructure is now free of both
// `memdaStatus` and `instance`.
//
// These are source-shape assertions on the production handler bodies, in the same style as the
// `_buildHostedRuntimeContext` tests above (the shared extractFunctionSource seam).

test('apiServicesStatus reads the Memda snapshot per request, never the 20 s hosted context', () => {
  const body = extractFunctionSource(serverSource, 'apiServicesStatus', { kind: 'function' }).text;
  assert.match(
    body, /_getMemdaStatusSafe\(\{ snapshot: true \}\)/,
    'services/status must read Memda state fresh per request through the snapshot accessor',
  );

  const destructure = body.match(/const \{([\s\S]*?)\} = await _buildHostedRuntimeContext\(\);/);
  assert.ok(destructure, 'apiServicesStatus must still destructure the hosted runtime context');
  assert.doesNotMatch(
    destructure[1], /\bmemdaStatus\b/,
    'memdaStatus must not come from the 20 s hosted context any more',
  );
  assert.doesNotMatch(
    destructure[1], /\binstance\b/,
    'the embedded manifest must not come from the 20 s hosted context either — its memda block carries running/pid/mcpReady/code/error',
  );
  assert.match(destructure[1], /ctmUptime/, 'the rest of the hosted-context destructure is unchanged');

  assert.match(
    body, /const memdaStatus = await _getMemdaStatusSafe\(\{ snapshot: true \}\);/,
    'the per-request value is the one every later read in the handler uses',
  );
  assert.match(
    body, /const instance = _buildInstanceManifest\(memdaStatus, ctmUptime\);/,
    'the manifest block must be rebuilt per request from that same snapshot (same cost as apiInstanceManifest)',
  );
  assert.doesNotMatch(
    body, /_buildInstanceManifest\((?!memdaStatus)/,
    'no manifest in this handler may be built from anything but the per-request snapshot',
  );
});

test('_buildHostedRuntimeContextUncached takes Memda state from the snapshot too', () => {
  const body = extractFunctionSource(serverSource, '_buildHostedRuntimeContextUncached', { kind: 'function' }).text;
  assert.match(
    body, /const memdaStatus = await _getMemdaStatusSafe\(\{ snapshot: true \}\);/,
    'no hosted-context caller (including /readyz) may wait on the crash-recovery pipeline',
  );
  assert.doesNotMatch(
    body, /_getMemdaStatusSafe\(\s*\)/, // the bare, probe-and-recovery-awaiting form
    'the full ownership probe must not be reachable from the hosted context',
  );
});

test('no status GET handler body runs the full getStatus() ownership probe', () => {
  for (const name of ['apiServicesStatus', 'apiInstanceManifest', 'apiInstanceSyncStatus']) {
    const body = extractFunctionSource(serverSource, name, { kind: 'function' }).text;
    assert.doesNotMatch(
      body, /memdaSupervisor\.getStatus\(/,
      `${name}() must read the snapshot, never getStatus()`,
    );
  }
});

test('_HOSTED_CONTEXT_TTL_MS honors a 1000ms floor even if the env var requests less', () => {
  const start = serverSource.indexOf('const _HOSTED_CONTEXT_TTL_MS = Math.max(1000,');
  const end = serverSource.indexOf('\nlet _hostedRuntimeContextCache', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const line = serverSource.slice(start, end);
  assert.match(line, /Number\(process\.env\.CTM_HOSTED_CONTEXT_TTL_MS\)\s*\|\|\s*20_000/);
});

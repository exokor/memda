'use strict';

// Cold token-seed storm at T+90s (the broadcast/heartbeat burst). A cold/unseeded
// session's lightweight (broadcast/heartbeat) token summary must NEVER compute on main —
// it must serve the stale/null value and kick exactly one off-thread
// `computeSessionTokenUsage` read-pool op (deduped per jsonlPath while in flight).
//
// Covers:
//  (a) the worker op end-to-end through a REAL read-pool worker thread (no mocking):
//      returns the summary + the internal cache entry needed to prime the main-thread cache.
//  (b) lib/session-token-usage.js primeCache/_peekCacheEntry round-trip, and that a primed
//      offset lets a subsequent incremental compute skip re-scanning from byte 0.
//  (c) server.js's `_seedSessionTokenUsageOffThread` (extracted via vm, deps mocked): two
//      concurrent calls for the same path enqueue exactly one off-thread request; a
//      pool-failure fallback never marks the session seeded (so a later tick retries) and
//      never computes on main.
//  (d) source-level regression guards: the defer branch kicks the off-thread seed and
//      returns before any on-main computeSessionTokenUsage call; the caller gates on
//      "not yet seeded" (not storm state); computeSessionTokenUsage is classified as
//      admission-controlled service work in the read-pool operation registry.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { createReadPoolClient } = require('../lib/read-pool-client');
const { READ_POOL_OPS } = require('../lib/read-pool-op-registry');
const {
  primeCache,
  _peekCacheEntry,
  computeSessionTokenUsage,
  _resetCacheForTests,
} = require('../lib/session-token-usage');

function tmpJsonlFile(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-r4-1-'));
  const p = path.join(dir, 'session.jsonl');
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return p;
}

function claudeUsageLine(input, output) {
  return {
    type: 'assistant',
    message: { role: 'assistant', id: `response-${input}-${output}`, usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
  };
}

test('read-pool op computeSessionTokenUsage returns a summary + cacheEntry through a real worker', async () => {
  const p = tmpJsonlFile([claudeUsageLine(100, 20), claudeUsageLine(50, 10)]);
  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 10000 });
  try {
    await pool.start();
    const res = await pool.request('computeSessionTokenUsage', {
      provider: 'claude',
      jsonlPath: p,
      model: 'claude-sonnet-4',
      factsWindow: 200000,
    });
    assert.ok(res && res.summary, 'worker must return a summary for a Claude usage transcript');
    assert.equal(res.summary.total, 100 + 20 + 50 + 10 - 0 /* input+output, no cache */, 'total token count matches the fixture');
    assert.ok(res.cacheEntry, 'worker must ship back its internal cache entry for priming');
    assert.ok(Number.isFinite(res.cacheEntry.offset), 'cache entry carries the scan offset for incremental resume');
  } finally {
    await pool.close();
  }
});

test('primeCache/_peekCacheEntry round-trip and let a subsequent scan resume from the primed offset', () => {
  _resetCacheForTests();
  const p = tmpJsonlFile([claudeUsageLine(100, 20)]);
  const stat = fs.statSync(p);

  // Simulate what the worker computed and shipped back.
  const fromWorker = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-sonnet-4', stat });
  const entry = _peekCacheEntry(p);
  assert.ok(entry, 'the module cache holds an entry after a compute');
  _resetCacheForTests(); // simulate a DIFFERENT process (main thread) with a cold cache
  assert.equal(_peekCacheEntry(p), null, 'cache is cold after reset');

  primeCache(p, entry);
  assert.ok(_peekCacheEntry(p), 'primeCache installs the entry');

  // Append more usage; the incremental scan should only read the NEW bytes (offset-based),
  // not rescan from 0 — verified indirectly: the primed offset equals the pre-append file size.
  fs.appendFileSync(p, JSON.stringify(claudeUsageLine(5, 5)) + '\n');
  const afterStat = fs.statSync(p);
  const primed = _peekCacheEntry(p);
  assert.equal(primed.offset, stat.size, 'primed offset resumes exactly where the worker left off');
  assert.ok(afterStat.size > primed.offset, 'the append grew the file past the primed offset');

  const resumed = computeSessionTokenUsage({ provider: 'claude', jsonlPath: p, model: 'claude-sonnet-4', stat: afterStat });
  assert.ok(resumed, 'incremental resume after priming still produces a summary');
  assert.equal(resumed.total, fromWorker.total + 5 + 5, 'incremental total accumulates only the new bytes, not a full rescan');
});

function extractServerBlock(startMarker, endMarker) {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

function buildSeedSandbox({ offthreadImpl } = {}) {
  const calls = { offthreadRead: 0, primeCache: [], recorded: [], remembered: [], broadcasts: 0, diagnostics: [] };
  const sandbox = {
    process: { env: {} },
    // token-truth-stale plumbing referenced by the sliced server regions (no-ops here).
    runtimeContextTruth: require('../lib/runtime-context-truth'),
    recordSessionDiagnostic: () => {},
    _markTokenNoRecordReason: (s, reason) => { if (s) s._tokenNoRecordReason = reason; },
    indexModel: { _markTokenNoRecordReason: (s, reason) => { if (s) s._tokenNoRecordReason = reason; } },
    heartbeatToken: { _decorateTokenStale: (s, summary) => summary },
    _tokenStaleFlags: require('../lib/env-flags').createEnvFlags({ env: {}, warn: () => {} }),
    Number,
    Math,
    Map,
    Date,
    console,
    createReadPoolBreaker: () => ({ isOpen: () => false, recordSuccess() {}, recordFailure() {} }),
    // Mirrors server.js's production default (CTM_READPOOL_INTERACTIVE_LANE !== '0').
    CTM_READPOOL_INTERACTIVE_LANE_ENABLED: true,
    // A cold seed for an unwatched session: no focused viewer, so the request keeps
    // its background/service lane rather than being promoted to interactive.
    // _sessionHasFocusedViewer moved to lib/codex-rollout-history.js, so the
    // extracted server.js block reaches it through the module object.
    codexRolloutHistory: { _sessionHasFocusedViewer: () => false },
    // The REAL narrowing, not a stub: the payload must never carry the whole pricing catalog
    // (5,611 models / 3.29MB structured-cloned on the main thread by worker.postMessage, per session
    // per broadcast tick). Wiring the real function in keeps this sandbox honest.
    narrowPricingRowsForPayload: require('../lib/model-pricing').narrowPricingRowsForPayload,
    _offthreadRead: offthreadImpl || (async ({ onSuccess }) => { calls.offthreadRead++; return onSuccess({ summary: null, cacheEntry: null }); }),
    _primeTokenUsageCache: (p, entry) => calls.primeCache.push([p, entry]),
    _shapeTokenSummary: (sum) => ({ ...sum, shaped: true }),
    _tokenFileSignature: (p) => `sig:${p}`,
    _recordRuntimeTokenSummaryForSession: (...args) => calls.recorded.push(args),
    _rememberTokenSummary: (s, shaped) => { s._lastTokenSummary = shaped; calls.remembered.push(shaped); return shaped; },
    _sameTokenSummarySignature: () => false,
    broadcastSessionList: () => { calls.broadcasts++; },
    recordSessionDiagnostic: (...args) => calls.diagnostics.push(args),
    _peekTokenUsageCacheEntry: () => null,
    sessions: new Map(),
    _heartbeatTokenMemo: new Map(),
  };
  vm.createContext(sandbox);
  return { sandbox, calls };
}

test('R4-1(c): concurrent calls for the same jsonlPath enqueue exactly one off-thread request (dedup)', async () => {
  const block = extractServerBlock(
    '// never compute a cold/unseeded token-usage read',
    '// Token-usage summary for the model chip. Kill switches:',
  );
  let resolveFirst;
  const pending = new Promise((resolve) => { resolveFirst = resolve; });
  let offthreadCalls = 0;
  const { sandbox, calls } = buildSeedSandbox({
    offthreadImpl: async ({ onSuccess }) => {
      offthreadCalls++;
      const res = await pending;
      return onSuccess(res);
    },
  });
  vm.runInContext(`${block}\nthis._seedSessionTokenUsageOffThread = _seedSessionTokenUsageOffThread; this._tokenSeedInFlight = _tokenSeedInFlight;`, sandbox);

  const s = {
    id: 'sess-1',
    model_id: 'claude-sonnet-4',
    _lightPayloadMemo: { key: 'pre-compact', payload: { tokens: { ctx: 212304 } } },
    _fileInfoPayloadCache: { at: 1, value: { filePath: '/tmp/fake.jsonl', fileSize: 10, modifiedAt: '' } },
  };
  sandbox.sessions.set(s.id, s);
  sandbox._heartbeatTokenMemo.set(s.id, { key: 'old-token-key', summary: { ctx: 212304 } });
  sandbox._seedSessionTokenUsageOffThread(s, 'claude', '/tmp/fake.jsonl', 200000, { size: 10, mtimeMs: 1 }, null);
  sandbox._seedSessionTokenUsageOffThread(s, 'claude', '/tmp/fake.jsonl', 200000, { size: 10, mtimeMs: 1 }, null);
  assert.equal(offthreadCalls, 1, 'a second call while in-flight must not enqueue a second off-thread request');
  assert.equal(sandbox._tokenSeedInFlight.size, 1, 'exactly one in-flight entry is tracked for the path');

  resolveFirst({ summary: { total: 42, ctx: 1, exact: true }, cacheEntry: { size: 10, mtimeMs: 1, offset: 10 } });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(sandbox._tokenSeedInFlight.size, 0, 'in-flight entry is cleared after resolution');
  assert.equal(calls.primeCache.length, 1, 'the resolved cacheEntry is primed into the shared lib cache');
  assert.equal(s._tokenSeedTried, true, 'the session is marked seeded once the off-thread compute completes');
  assert.equal(calls.remembered.length, 1, 'the shaped summary is remembered on the session');
  assert.equal(sandbox._heartbeatTokenMemo.has(s.id), false, 'worker success invalidates the heartbeat token projection');
  assert.equal(s._lightPayloadMemo, undefined, 'worker success invalidates the whole session-list payload');
  assert.equal(s._fileInfoPayloadCache.value.fileSize, 10, 'the successful worker stat refreshes lightweight file metadata');
  assert.equal(s._fileInfoPayloadCache.value.modifiedAt, new Date(1).toISOString());
});

test('pool failure never marks the session seeded and never falls back to a main-thread compute', async () => {
  const block = extractServerBlock(
    '// never compute a cold/unseeded token-usage read',
    '// Token-usage summary for the model chip. Kill switches:',
  );
  const { sandbox, calls } = buildSeedSandbox({
    offthreadImpl: async ({ onFail }) => onFail(), // simulates pool failure -> onFail() -> null
  });
  vm.runInContext(`${block}\nthis._seedSessionTokenUsageOffThread = _seedSessionTokenUsageOffThread; this._tokenSeedInFlight = _tokenSeedInFlight;`, sandbox);

  const s = { id: 'sess-2', model_id: 'claude-sonnet-4' };
  sandbox._seedSessionTokenUsageOffThread(s, 'claude', '/tmp/fake2.jsonl', 200000, { size: 10, mtimeMs: 1 }, null);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(s._tokenSeedTried, undefined, 'a failed seed must NOT mark the session seeded — a later tick retries');
  assert.equal(calls.primeCache.length, 0, 'nothing to prime on failure');
  assert.equal(calls.broadcasts, 0, 'no broadcast on failure');
});

test('regression guard: the defer branch seeds off-thread and returns before any on-main computeSessionTokenUsage call for file-backed sessions', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const deferStart = source.indexOf('if (opts.lightweight && opts.deferColdStartTokenSeed) {');
  assert.notEqual(deferStart, -1, 'defer branch must exist');
  const deferEnd = source.indexOf('\n    }', source.indexOf('if (fileBacked) {', deferStart));
  const deferBlock = source.slice(deferStart, deferEnd);
  assert.match(deferBlock, /_seedSessionTokenUsageOffThread\(/, 'defer branch must kick the off-thread seed');
  assert.doesNotMatch(deferBlock, /computeSessionTokenUsage\(/, 'defer branch must never call computeSessionTokenUsage on main');
});

test('regression guard: the caller gates deferColdStartTokenSeed on "not yet seeded", not storm state', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(
    source,
    /deferColdStartTokenSeed:\s*lightweight\s*&&\s*!s\._tokenSeedTried/,
    'the gate must be "not yet seeded" (storm-independent)',
  );
  assert.doesNotMatch(
    source,
    /deferColdStartTokenSeed:\s*lightweight\s*&&\s*\(stormSafe/,
    'the legacy storm-gated condition must be gone',
  );
});

test('regression guard: computeSessionTokenUsage is admission-controlled as non-interactive work', () => {
  assert.equal(
    READ_POOL_OPS.computeSessionTokenUsage?.class,
    'service',
    'computeSessionTokenUsage must be admission-controlled like the other multi-MB read ops',
  );
});

test('incremental Claude append-scan bound helper routes oversized appends off-thread, not main', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(source, /_claudeAppendExceedsMainBound/, 'bound-check helper must exist');
  assert.match(
    source,
    /agentType === 'claude' && CTM_TOKEN_SEED_OFFLOAD && _claudeAppendExceedsMainBound\(path, opts\.stat\)/,
    'the incremental branch must check the bound before computing on main',
  );
});

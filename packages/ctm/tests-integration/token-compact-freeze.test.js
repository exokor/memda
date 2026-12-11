'use strict';

// The context chip must not serve a stale summary after a compact.
//
// The 3s heartbeat off-thread seed is the ONLY steady-state writer of `context_token_usage`
// rows, so when it stops landing, the chip keeps serving the last good summary forever with
// nothing recorded. The change makes every no-record exit name itself (`s._tokenNoRecordReason`,
// server/parts/43-index-model.js) and adds ONE `token-truth-stale` diagnostic per stale episode,
// driven by the batched heartbeat stat (server/parts/46-heartbeat-token.js). It marks the served
// summary stale past the threshold so the chip shows `?` instead of an exact percent.
//
// This file covers:
//   - the source contract (the new detector exists; the unreachable `token-freeze` one is gone);
//   the gate: every exit names itself;
//   and by slice-eval (cut the real functions out of the logical server
//     source and run them against stubbed deps, so control flow is the production one);
//   - the original codex compact-boundary regression (kept: it pins the paired-event timestamp).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const db = require('../db');
const contextTruth = require('../lib/runtime-context-truth');
const { createEnvFlags } = require('../lib/env-flags');
const { computeSessionTokenUsage, _resetCacheForTests } = require('../lib/session-token-usage');
const { narrowPricingRowsForPayload } = require('../lib/model-pricing');
const tempDb = require('../tests/helpers/temp-db');

const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const REAL_DATE = Date;
const BASE_MS = 1_700_000_000_000;
const DEFAULT_THRESHOLD_MS = 120_000; // CTM_TOKEN_STALE_DIAGNOSTIC_MS default (killed/switched by CTM_TOKEN_STALE_DIAGNOSTIC)

function extractServerBlock(startMarker, endMarker) {
  const start = serverSource.indexOf(startMarker);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  const end = serverSource.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return serverSource.slice(start, end);
}

test('server reports a token-truth-stale diagnostic and no longer carries the unreachable token-freeze detector', () => {
  assert.match(serverSource, /recordSessionDiagnostic\(s\.id, 'token-truth-stale'/);
  assert.match(serverSource, /runtimeContextTruth\.shouldRecordTokenTruthStaleDiagnostic\(/);
  assert.match(serverSource, /s\._tokenTruthStaleReported = true/);
  assert.doesNotMatch(
    serverSource,
    /_tokenFreezeDiagnosticActive|shouldRecordTokenFreezeDiagnostic|CTM_TOKEN_FREEZE_DIAGNOSTIC/,
    'the open-turn detector was unreachable on both primary serve paths — it is replaced, not shadowed',
  );
});

test('gate: every no-record exit names itself on the session', () => {
  const branches = [
    'request-safe-serve', 'no-path', 'seed-in-flight', 'seed-failed', 'seed-null-summary',
    'record-no-sig', 'record-dedup', 'record-failed', 'summary-threw', 'batch-skip', 'memo-certified',
  ];
  for (const branch of branches) {
    assert.match(
      serverSource,
      new RegExp(`_markTokenNoRecordReason\\([\\s\\S]{0,90}?'${branch}'`),
      `missing no-record reason: ${branch}`,
    );
  }
  assert.match(serverSource, /_clearTokenNoRecordReason\(s\);/, 'a successful record clears the reason');
  // The reason must ride the live session object in async continuations, never the stale capture.
  assert.match(serverSource, /sessions\.get\(s\.id\) \|\| s/, 'async exits resolve the live session');
});

// ---------------------------------------------------------------------------------------------
// Slice-eval harness: the real functions, stubbed deps, fake clock.
// ---------------------------------------------------------------------------------------------

const BLOCK_REASON = extractServerBlock(
  'every branch',
  'function _recordRuntimeTokenSummaryForSession(',
);
const BLOCK_HEARTBEAT = extractServerBlock(
  'function _heartbeatTokenPath(s, agentType) {',
  'function _heartbeatProjection(s, now, stagedMemo) {',
);

function buildTokenSandbox({ killSwitch = false, env = {} } = {}) {
  const clock = { now: BASE_MS };
  function MockDate(...args) {
    return args.length ? new REAL_DATE(...args) : new REAL_DATE(clock.now);
  }
  MockDate.now = () => clock.now;
  const calls = { offthread: 0, statFiles: 0, readPoolOp: 0, runtimeTruthReads: 0, broadcasts: 0 };
  const diagnostics = [];
  // the stale-MARK kill switch / threshold ride the same env as the diagnostic flags.
  const sandboxEnv = Object.assign({}, killSwitch ? { CTM_TOKEN_STALE_DIAGNOSTIC: '0' } : {}, env);
  const sandbox = {
    process: { env: sandboxEnv },
    _tokenStaleFlags: createEnvFlags({ env: sandboxEnv, warn: () => {} }),
    console,
    crypto,
    Date: MockDate,
    dbModule: {},
    serverConfig: { CTM_PERSIST_EXACT_SESSION_TOKENS: '0' },
    runtimeContextTruth: contextTruth,
    sessions: new Map(),
    _heartbeatTokenMemo: new Map(),
    _heartbeatTokenFileInfo: new Map(),
    _tokenSeedInFlight: new Map(),
    CTM_TOKEN_SEED_OFFLOAD: true,
    _tokenSeedBreaker: { isOpen: () => false, recordSuccess() {}, recordFailure() {} },
    createReadPoolBreaker: () => ({ isOpen: () => false, recordSuccess() {}, recordFailure() {} }),
    CTM_READPOOL_INTERACTIVE_LANE_ENABLED: true,
    codexRolloutHistory: { _sessionHasFocusedViewer: () => false },
    _sessionHasFocusedViewer: () => false,
    narrowPricingRowsForPayload,
    _dshContextTruth: { badgeForSession: () => null },
    // The read pool itself: a failing seed is the production shape of the stall this guards.
    _offthreadRead: (args) => {
      calls.offthread += 1;
      return Promise.resolve().then(() => args.onFail(Object.assign(new Error('read pool unavailable'), {
        code: 'CTM_READ_POOL_UNAVAILABLE',
      })));
    },
    _primeTokenUsageCache: () => {},
    _peekTokenUsageCacheEntry: () => null,
    _shapeTokenSummary: (sum) => (sum ? { ...sum } : null),
    _rememberTokenSummary: (s, shaped) => { s._lastTokenSummary = shaped; return shaped; },
    _sameTokenSummarySignature: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    broadcastSessionList: () => { calls.broadcasts += 1; },
    recordSessionDiagnostic: (sessionId, event, details) => { diagnostics.push({ sessionId, event, details }); },
    _sessionFactsWindow: () => 200000,
    classifyClaudeSelection: () => ({ context1m: false }),
    _sessionTokenPricingRows: () => [],
    _tokenSummaryFromRuntimeTruth: () => { calls.runtimeTruthReads += 1; return null; },
    _statFilesOffThread: () => { calls.statFiles += 1; return Promise.resolve(new Map()); },
    _runReadPoolOp: () => { calls.readPoolOp += 1; return Promise.resolve(null); },
    _detachOwnerMutation: () => {},
    _scheduleCodexFullScanRecovery: () => {},
    _memdaTokenSummary: () => null,
    _tokenSummaryFromDb: () => null,
    shouldEnrichFileBackedTokenSummary: () => false,
    _claudeAppendExceedsMainBound: () => false,
    _sessionHasOpenTurn: () => false,
  };
  vm.createContext(sandbox);
  for (const block of [
    BLOCK_REASON,
    extractServerBlock('function _recordRuntimeTokenSummaryForSession(', '\nfunction _scheduleCodexFullScanRecovery'),
    extractServerBlock('function _tokenFileSignature(path, opts = {}) {', '\nfunction _rememberTokenSummary('),
    extractServerBlock('never compute a cold/unseeded token-usage read', '// Token-usage summary for the model chip. Kill switches:'),
    extractServerBlock('// Token-usage summary for the model chip. Kill switches:', '// Mirror of formatTokens for the stored-estimate fallback'),
    BLOCK_HEARTBEAT,
  ]) {
    vm.runInContext(block, sandbox, { filename: 'server.js' });
  }
  // Cross-part references the split spells `<module>.<name>` (names the split manifest predates).
  sandbox.indexModel = { _markTokenNoRecordReason: (...args) => sandbox._markTokenNoRecordReason(...args) };
  sandbox.heartbeatToken = { _decorateTokenStale: (...args) => sandbox._decorateTokenStale(...args) };
  return {
    sandbox,
    calls,
    diagnostics,
    clock,
    stale: () => diagnostics.filter((entry) => entry.event === 'token-truth-stale'),
    tick: (s, offsetMs) => {
      clock.now = BASE_MS + offsetMs;
      return sandbox._heartbeatTokenSummaryMemoized(s, 'claude', s.jsonlPath);
    },
  };
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

// A Claude session whose served summary was computed from an OLDER transcript signature than the
// one the heartbeat now observes (the post-/compact shape).
function newClaudeSession(id, filePath) {
  return {
    id,
    type: 'session',
    agentType: 'claude',
    model_id: 'claude-sonnet-4',
    jsonlPath: filePath,
    _lastTokenSummary: { ctx: 212304, label: '212k', total: 212304, cumulativeTotal: 212304 },
    _lastTokenSummaryFileSig: 'sig:pre-compact',
  };
}

const TICKS_PAST_THRESHOLD = [0, 60_000, 120_000, 180_000, 240_000]; // 180s > 120s default threshold

test('a failing heartbeat seed reports exactly ONE token-truth-stale naming branch seed-failed', async () => {
  const h = buildTokenSandbox();
  const filePath = '/tmp/ctm-fx0-seed-failed.jsonl';
  const s = newClaudeSession('fx0-seed-failed', filePath);
  h.sandbox.sessions.set(s.id, s);
  h.sandbox._heartbeatTokenFileInfo.set(filePath, { exists: true, size: 4242, mtimeMs: BASE_MS + 100_000 });

  for (const offsetMs of TICKS_PAST_THRESHOLD) {
    h.tick(s, offsetMs);
    await flush();
  }

  const stale = h.stale();
  assert.equal(stale.length, 1, 'exactly one diagnostic per episode');
  assert.equal(stale[0].sessionId, s.id);
  assert.equal(stale[0].details.agentType, 'claude');
  assert.equal(stale[0].details.branch, 'seed-failed', 'the failing seed names itself');
  assert.equal(stale[0].details.detail, 'CTM_READ_POOL_UNAVAILABLE');
  assert.equal(stale[0].details.observedFileSig, h.sandbox._tokenFileSignature(filePath, { stat: { size: 4242, mtimeMs: BASE_MS + 100_000 } }));
  assert.equal(stale[0].details.servedFileSig, 'sig:pre-compact');
  assert.equal(stale[0].details.tokenPath, filePath);
  assert.equal(stale[0].details.ageMs, 180_000, 'age is the time the mismatch has been held');
  assert.ok(stale[0].details.branchAtMs >= BASE_MS, 'the branch timestamp is stamped');
  assert.equal(s._tokenTruthStaleReported, true, 'the episode is closed after reporting');
});

test('an empty token path reports branch no-path', async () => {
  const h = buildTokenSandbox();
  const filePath = '/tmp/ctm-fx0-no-path.jsonl';
  const s = newClaudeSession('fx0-no-path', filePath);
  h.sandbox.sessions.set(s.id, s);
  h.sandbox._heartbeatTokenFileInfo.set(filePath, { exists: true, size: 12, mtimeMs: BASE_MS + 100_000 });
  // The offThreadOnly branch of the real _sessionTokenSummary kicks the seed with the path it
  // resolved; a session with no resolvable token path exits the seed at `!path`.
  h.sandbox._sessionTokenSummary = (sess) => {
    h.sandbox._seedSessionTokenUsageOffThread(sess, 'claude', '', 0, null, null);
    return sess._lastTokenSummary || null;
  };

  for (const offsetMs of [0, 60_000, 180_000]) {
    h.tick(s, offsetMs);
    await flush();
  }

  const stale = h.stale();
  assert.equal(stale.length, 1);
  assert.equal(stale[0].details.branch, 'no-path');
  assert.equal(h.calls.offthread, 0, 'no-path never reaches the read pool');
});

test('a memo hit that serves a mismatched summary reports branch memo-certified', async () => {
  const h = buildTokenSandbox();
  const filePath = '/tmp/ctm-fx0-memo.jsonl';
  const s = newClaudeSession('fx0-memo-certified', filePath);
  h.sandbox.sessions.set(s.id, s);
  h.sandbox._heartbeatTokenFileInfo.set(filePath, { exists: true, size: 99, mtimeMs: BASE_MS + 100_000 });
  const { key } = h.sandbox._heartbeatTokenMemoKey(s, 'claude', filePath);
  h.sandbox._heartbeatTokenMemo.set(s.id, { key, summary: s._lastTokenSummary });

  for (const offsetMs of [0, 60_000, 180_000]) {
    h.tick(s, offsetMs);
    await flush();
  }

  const stale = h.stale();
  assert.equal(stale.length, 1);
  assert.equal(stale[0].details.branch, 'memo-certified');
  assert.equal(h.calls.offthread, 0, 'the memo hit never re-seeds');
});

test('a successful record clears the reason and a later mismatch opens a NEW episode', async () => {
  const h = buildTokenSandbox();
  const filePath = '/tmp/ctm-fx0-episode.jsonl';
  const s = newClaudeSession('fx0-episode', filePath);
  h.sandbox.sessions.set(s.id, s);
  h.sandbox._heartbeatTokenFileInfo.set(filePath, { exists: true, size: 10, mtimeMs: 1000 });

  for (const offsetMs of [0, 60_000, 180_000]) {
    h.tick(s, offsetMs);
    await flush();
  }
  assert.equal(h.stale().length, 1, 'episode 1 reports once');
  assert.equal(s._tokenNoRecordReason, 'seed-failed');

  // A later tick materializes: the summary now carries the observed signature and is recorded.
  const observed = h.sandbox._tokenFileSignature(filePath, { stat: { size: 10, mtimeMs: 1000 } });
  s._lastTokenSummaryFileSig = observed;
  h.sandbox._recordRuntimeTokenSummaryForSession(s, 'claude', { ctx: 5, cumulativeTotal: 5 }, observed);
  assert.equal(s._tokenNoRecordReason, '', 'a successful record clears the reason');
  assert.equal(s._tokenNoRecordAtMs, 0);
  assert.equal(s._tokenNoRecordDetail, '');

  h.tick(s, 240_000);
  await flush();
  assert.equal(s._tokenMismatchSinceMs, 0, 'matching signatures close the episode');
  assert.equal(s._tokenTruthStaleReported, false);

  // The transcript moves on again → a new episode reports once more.
  h.sandbox._heartbeatTokenFileInfo.set(filePath, { exists: true, size: 11, mtimeMs: 2000 });
  for (const offsetMs of [300_000, 360_000, 480_000]) {
    h.tick(s, offsetMs);
    await flush();
  }
  assert.equal(h.stale().length, 2, 'the new episode reports again');
  assert.equal(h.stale()[1].details.branch, 'seed-failed');
});

test('the detector adds no DB read and no stat to the heartbeat path', async () => {
  const h = buildTokenSandbox();
  const filePath = '/tmp/ctm-fx0-io.jsonl';
  const s = newClaudeSession('fx0-io', filePath);
  h.sandbox.sessions.set(s.id, s);
  h.sandbox._heartbeatTokenFileInfo.set(filePath, { exists: true, size: 7, mtimeMs: BASE_MS });

  for (const offsetMs of TICKS_PAST_THRESHOLD) {
    h.tick(s, offsetMs);
    await flush();
  }
  assert.equal(h.stale().length, 1, 'the detector fired (so the counters below are meaningful)');
  assert.equal(h.calls.statFiles, 0, 'no new stat batch');
  assert.equal(h.calls.readPoolOp, 0, 'no new read-pool op');
  assert.equal(h.calls.runtimeTruthReads, 0, 'no new runtime-truth read');

  const checkSource = extractServerBlock('function _checkTokenTruthStale(', '\nfunction _heartbeatTokenSummaryMemoized(');
  assert.doesNotMatch(
    checkSource,
    /statSync|readFileSync|_statFilesOffThread|fs\.|dbModule|latestContextTruth|_offthreadRead|_runReadPoolOp/,
    'the check reads only in-memory fields and the batched heartbeat stat',
  );
});

test('CTM_TOKEN_STALE_DIAGNOSTIC=0 disables the diagnostic but not the reason plumbing', async () => {
  const h = buildTokenSandbox({ killSwitch: true });
  const filePath = '/tmp/ctm-fx0-kill.jsonl';
  const s = newClaudeSession('fx0-kill', filePath);
  h.sandbox.sessions.set(s.id, s);
  h.sandbox._heartbeatTokenFileInfo.set(filePath, { exists: true, size: 3, mtimeMs: BASE_MS });

  for (const offsetMs of TICKS_PAST_THRESHOLD) {
    h.tick(s, offsetMs);
    await flush();
  }
  assert.equal(h.stale().length, 0, 'kill switch suppresses the diagnostic');
  assert.equal(s._tokenNoRecordReason, 'seed-failed', 'the reason is still recorded for the next reader');
});

test('meta-test: 40 sessions whose seeds all fail report exactly one diagnostic each', async () => {
  const h = buildTokenSandbox();
  const list = [];
  for (let index = 0; index < 40; index += 1) {
    const filePath = `/tmp/ctm-fx0-load-${index}.jsonl`;
    const s = newClaudeSession(`fx0-load-${index}`, filePath);
    h.sandbox.sessions.set(s.id, s);
    h.sandbox._heartbeatTokenFileInfo.set(filePath, { exists: true, size: 100 + index, mtimeMs: 5000 });
    list.push(s);
  }
  for (let tick = 0; tick < 10; tick += 1) {
    h.clock.now = BASE_MS + tick * 30_000;
    for (const s of list) h.sandbox._heartbeatTokenSummaryMemoized(s, 'claude', s.jsonlPath);
    await flush();
  }

  const stale = h.stale();
  assert.equal(stale.length, 40, 'one per session, never more');
  assert.equal(new Set(stale.map((entry) => entry.sessionId)).size, 40);
  assert.equal(h.calls.statFiles + h.calls.readPoolOp + h.calls.runtimeTruthReads, 0);
  assert.ok(stale.every((entry) => entry.details.branch === 'seed-failed'));
});

// ---------------------------------------------------------------------------------------------
// once the mismatch has held past the threshold, the served summary is
// marked stale so the chip can render " · 442k · ?" instead of an exact percent. Only
// claude/codex, only past the threshold, and the shared summary object is never mutated.
// ---------------------------------------------------------------------------------------------

test('under the threshold the original summary object is served; past it, an unmutated copy', async () => {
  const h = buildTokenSandbox();
  const filePath = '/tmp/ctm-fx2-threshold.jsonl';
  const s = newClaudeSession('fx2-threshold', filePath);
  h.sandbox.sessions.set(s.id, s);
  h.sandbox._heartbeatTokenFileInfo.set(filePath, { exists: true, size: 4242, mtimeMs: BASE_MS + 100_000 });
  const original = s._lastTokenSummary;

  const first = h.tick(s, 0);
  await flush();
  assert.equal(s._tokenMismatchSinceMs, BASE_MS, 'the first mismatching tick stamps the session');
  assert.equal(first, original, 'under the threshold the SAME summary object is served');
  const under = h.tick(s, 60_000);
  await flush();
  assert.equal(under, original, 'still the same object 60s in');
  assert.equal(under.stale, undefined);

  const over = h.tick(s, 180_000);
  await flush();
  assert.notEqual(over, original, 'a stale serve is a copy, never the shared object');
  assert.equal(over.stale, true);
  assert.equal(over.staleSinceMs, BASE_MS, 'staleSinceMs is the first mismatching tick');
  assert.equal(over.ctx, original.ctx, 'the copy still carries the counts');
  assert.equal(over.label, original.label);
  assert.equal(original.stale, undefined, 'the shared summary object is never mutated');
  assert.equal(s._lastTokenSummary.stale, undefined);
});

test('a busy session whose served value keeps advancing is never stale, even if the signatures never match', async () => {
  // A long active turn: the transcript moves every tick and each seed lands one tick behind, so
  // served !== observed at every check. Fresh rows ARE landing, so neither the diagnostic nor the
  // stale mark may fire.
  const h = buildTokenSandbox();
  const filePath = '/tmp/ctm-busy.jsonl';
  const s = newClaudeSession('busy', filePath);
  h.sandbox.sessions.set(s.id, s);
  let served;
  for (let i = 0; i <= 100; i += 1) {
    const offsetMs = i * 3_000; // 300 s of 3 s heartbeats, well past the 120 s threshold
    h.sandbox._heartbeatTokenFileInfo.set(filePath, { exists: true, size: 5000 + i * 10, mtimeMs: BASE_MS + offsetMs });
    s._lastTokenSummaryFileSig = h.sandbox._tokenFileSignature(filePath, { stat: { size: 5000 + (i - 1) * 10, mtimeMs: BASE_MS + offsetMs - 3_000 } }); // one tick behind
    served = h.tick(s, offsetMs);
    await flush();
  }
  assert.equal(h.stale().length, 0, 'no token-truth-stale while rows keep landing');
  assert.notEqual(served && served.stale, true, 'the chip is not marked stale');
});

test('once the signatures match again the next serve is not stale', async () => {
  const h = buildTokenSandbox();
  const filePath = '/tmp/ctm-fx2-recover.jsonl';
  const s = newClaudeSession('fx2-recover', filePath);
  h.sandbox.sessions.set(s.id, s);
  h.sandbox._heartbeatTokenFileInfo.set(filePath, { exists: true, size: 4242, mtimeMs: BASE_MS + 100_000 });

  for (const offsetMs of TICKS_PAST_THRESHOLD) {
    h.tick(s, offsetMs);
    await flush();
  }
  assert.equal(h.tick(s, 300_000).stale, true, 'the mismatch is stale before recovery');

  s._lastTokenSummaryFileSig = h.sandbox._tokenFileSignature(filePath, { stat: { size: 4242, mtimeMs: BASE_MS + 100_000 } });
  const fresh = h.tick(s, 360_000);
  await flush();
  assert.equal(s._tokenMismatchSinceMs, 0, 'matching signatures reset the mismatch');
  assert.equal(fresh, s._lastTokenSummary, 'fresh serves the unmarked object again');
  assert.equal(fresh.stale, undefined);
});

test('the requestSafe serve path decorates identically', () => {
  const h = buildTokenSandbox();
  const s = newClaudeSession('fx2-request-safe', '/tmp/ctm-fx2-rs.jsonl');
  h.sandbox.sessions.set(s.id, s);
  s._tokenMismatchSinceMs = BASE_MS - 200_000; // mismatch held for 200s
  h.clock.now = BASE_MS;

  const served = h.sandbox._sessionTokenSummary(s, 'claude', s.jsonlPath, { requestSafe: true });
  assert.notEqual(served, s._lastTokenSummary, 'the requestSafe serve is a marked copy');
  assert.equal(served.stale, true);
  assert.equal(served.staleSinceMs, BASE_MS - 200_000);
  assert.equal(s._lastTokenSummary.stale, undefined, 'the shared object is untouched');
});

test('CTM_TOKEN_STALE_MARK=0 never marks a summary stale', async () => {
  const h = buildTokenSandbox({ env: { CTM_TOKEN_STALE_MARK: '0' } });
  const filePath = '/tmp/ctm-fx2-mark-off.jsonl';
  const s = newClaudeSession('fx2-mark-off', filePath);
  h.sandbox.sessions.set(s.id, s);
  h.sandbox._heartbeatTokenFileInfo.set(filePath, { exists: true, size: 7, mtimeMs: BASE_MS });

  const original = s._lastTokenSummary;
  let served = null;
  for (const offsetMs of [...TICKS_PAST_THRESHOLD, 300_000]) {
    served = h.tick(s, offsetMs);
    await flush();
  }
  assert.equal(s._tokenMismatchSinceMs, BASE_MS, 'the mismatch is still tracked under the kill switch');
  assert.equal(served, original, 'the mark kill switch leaves the summary object untouched');
  assert.equal(served.stale, undefined);
});

test('a non-claude/codex (memda) session is never marked', () => {
  const h = buildTokenSandbox();
  const s = newClaudeSession('fx2-memda', '/tmp/ctm-fx2-memda.jsonl');
  s.type = 'memda';
  h.sandbox.sessions.set(s.id, s);
  s._tokenMismatchSinceMs = BASE_MS - 200_000;
  h.clock.now = BASE_MS;
  const served = h.sandbox._decorateTokenStale(s, s._lastTokenSummary, 'memda');
  assert.equal(served, s._lastTokenSummary);
  assert.equal(served.stale, undefined);
});

test('_decorateTokenStale adds no DB read, stat, or fs call', () => {
  const source = extractServerBlock(
    'function _decorateTokenStale(',
    'every branch',
  );
  assert.doesNotMatch(
    source,
    /statSync|readFileSync|_statFilesOffThread|fs\.|dbModule|latestContextTruth|_offthreadRead|_runReadPoolOp/,
    'the mark reads only in-memory fields and the flags',
  );
});

test('no-record reasons: a generic reason never replaces a specific one; generics replace each other', () => {
  const ctx = vm.createContext({ Date: REAL_DATE, String });
  vm.runInContext(`${BLOCK_REASON}\nthis.mark = _markTokenNoRecordReason; this.clear = _clearTokenNoRecordReason;`, ctx);
  const s = { id: 'sess-1' };
  ctx.mark(s, 'request-safe-serve');
  assert.equal(s._tokenNoRecordReason, 'request-safe-serve');
  ctx.mark(s, 'memo-certified');
  assert.equal(s._tokenNoRecordReason, 'memo-certified', 'generic replaces generic');
  ctx.mark(s, 'seed-failed', 'CTM_READ_POOL_UNAVAILABLE');
  for (const generic of ['request-safe-serve', 'batch-skip', 'memo-certified']) ctx.mark(s, generic);
  assert.equal(s._tokenNoRecordReason, 'seed-failed', 'specific survives every generic tick');
  assert.equal(s._tokenNoRecordDetail, 'CTM_READ_POOL_UNAVAILABLE');
  ctx.mark(s, 'no-path');
  assert.equal(s._tokenNoRecordReason, 'no-path', 'specific replaces specific');
  ctx.clear(s);
  ctx.mark(s, 'batch-skip');
  assert.equal(s._tokenNoRecordReason, 'batch-skip');
});

test('DEFAULT_THRESHOLD_MS documents the production default the ticks step past', () => {
  assert.ok(TICKS_PAST_THRESHOLD[TICKS_PAST_THRESHOLD.length - 1] > DEFAULT_THRESHOLD_MS);
});

// ---------------------------------------------------------------------------------------------
// codex compact-boundary regression (unchanged behavior; recorder slice updated for)
// ---------------------------------------------------------------------------------------------

function loadRuntimeSummaryRecorder(nowValues) {
  const start = serverSource.indexOf('function _recordRuntimeTokenSummaryForSession');
  const end = serverSource.indexOf('\nfunction _scheduleCodexFullScanRecovery', start);
  assert.ok(start > 0 && end > start, 'server recorder source anchors must exist');
  const source = serverSource.slice(start, end);
  let index = 0;
  const FakeDate = {
    now() {
      const value = nowValues[Math.min(index, nowValues.length - 1)];
      index += 1;
      return value;
    },
  };
  const fakeProcess = { env: { CTM_PERSIST_EXACT_SESSION_TOKENS: '0' } };
  // eslint-disable-next-line no-new-func -- evaluates a trusted function sliced from our server source.
  return new Function(
    'runtimeContextTruth', 'dbModule', 'crypto', 'recordSessionDiagnostic', 'process', 'Date',
    'serverConfig', '_detachOwnerMutation',
    `${BLOCK_REASON}\n${source}\nreturn _recordRuntimeTokenSummaryForSession;`,
  )(contextTruth, db, crypto, () => {}, fakeProcess, FakeDate, { CTM_PERSIST_EXACT_SESSION_TOKENS: '0' }, () => {});
}

function tokenCount({ input, output, reasoning, lastTotal, window }) {
  return JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: input,
          cached_input_tokens: 0,
          output_tokens: output,
          reasoning_output_tokens: reasoning,
          total_tokens: input + output,
        },
        last_token_usage: lastTotal == null ? {
          input_tokens: input,
          cached_input_tokens: 0,
          output_tokens: output,
          reasoning_output_tokens: reasoning,
          total_tokens: input + output,
        } : {
          input_tokens: 0,
          cached_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
          total_tokens: lastTotal,
        },
        model_context_window: window,
      },
    },
  });
}

test('compact-boundary recording cannot freeze a growing Codex rollout', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-token-freeze-'));
  const rollout = path.join(dir, 'rollout.jsonl');
  tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
  _resetCacheForTests();
  try {
    fs.writeFileSync(rollout, tokenCount({ input: 60, output: 100, reasoning: 40, lastTotal: 40, window: 200000 }) + '\n');
    const first = computeSessionTokenUsage({ provider: 'codex', jsonlPath: rollout, model: 'gpt-test' });
    const firstSig = `size:${fs.statSync(rollout).size}`;
    const session = { id: 'ctm-freeze', model_id: 'gpt-test' };
    const record = loadRuntimeSummaryRecorder([1_000, 1_001]);

    record(session, 'codex', first, firstSig);

    const firstToken = db.latestRuntimeEventOfTypes('ctm-freeze', ['context_token_usage']);
    const firstCompact = db.latestRuntimeEventOfTypes('ctm-freeze', ['context_compacted']);
    assert.equal(firstToken.createdAtMs, firstCompact.createdAtMs, 'paired events share one timestamp');
    assert.equal(contextTruth.latestContextTruth(db, 'ctm-freeze').truth_source, 'runtime_token_usage');
    assert.equal(session._lastRuntimeTokenRecordedFileSig, firstSig, 'the successful record certifies the signature');
    assert.equal(session._tokenNoRecordReason, '', 'a successful record leaves no no-record reason behind');

    fs.appendFileSync(rollout, tokenCount({ input: 120, output: 130, reasoning: 50, window: 353400 }) + '\n');
    const secondSig = `size:${fs.statSync(rollout).size}`;
    const frozenTruth = contextTruth.latestContextTruth(db, 'ctm-freeze');
    assert.equal(contextTruth.runtimeTruthMatchesFile(frozenTruth, {
      fileBacked: true,
      fileSig: secondSig,
      strictFileSig: true,
    }), false);

    const second = computeSessionTokenUsage({ provider: 'codex', jsonlPath: rollout, model: 'gpt-test' });
    record(session, 'codex', second, secondSig);

    const recovered = contextTruth.latestContextTruth(db, 'ctm-freeze');
    assert.equal(recovered.truth_source, 'runtime_token_usage');
    assert.equal(recovered.ctx, 250);
    assert.equal(recovered.window, 353400);
    assert.equal(db.listRuntimeEvents('ctm-freeze', { limit: 20 })
      .filter((event) => event.type === 'context_token_usage').length, 2);

    // #6: a repeat of the same signature is a named no-record exit, not a silent one.
    record(session, 'codex', second, secondSig);
    assert.equal(session._tokenNoRecordReason, 'record-dedup');
    record(session, 'codex', second, '');
    assert.equal(session._tokenNoRecordReason, 'record-no-sig');
  } finally {
    try { db.closeDb(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ctx-after-compact: a post-compaction reading can look stale but is Codex's own post-compaction
// token_count (floor = retained user messages + tool schemas). Pin the shape: a pre-compaction turn,
// the `compacted` record, then Codex's zero-component token_count. The chip must serve the post
// figure and its native percent.
test('Codex: the context figure moves to the post-compaction token_count', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ctx-after-compact-'));
  const rollout = path.join(dir, 'rollout.jsonl');
  const tokenCount = (ts, last) => JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: { input_tokens: 900000, cached_input_tokens: 800000, output_tokens: 5000, reasoning_output_tokens: 0, total_tokens: 905000 },
    last_token_usage: last, model_context_window: 258400 } } });
  _resetCacheForTests();
  try {
    fs.writeFileSync(rollout, tokenCount('2026-12-01T22:17:24.039Z',
      { input_tokens: 230000, cached_input_tokens: 229000, output_tokens: 90, reasoning_output_tokens: 0, total_tokens: 230090 }) + '\n');
    const before = computeSessionTokenUsage({ provider: 'codex', jsonlPath: rollout, model: 'gpt-test' });
    assert.equal(before.ctx, 230090);
    assert.equal(before.ctxPct, 89);
    fs.appendFileSync(rollout, [
      JSON.stringify({ timestamp: '2026-12-01T23:07:14.358Z', type: 'compacted', payload: { message: '', replacement_history: [] } }),
      tokenCount('2026-12-01T23:07:14.429Z',
        { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 136294 }),
    ].join('\n') + '\n');
    const after = computeSessionTokenUsage({ provider: 'codex', jsonlPath: rollout, model: 'gpt-test' });
    assert.equal(after.ctx, 136294, 'the chip serves the post-compaction size, not the pre-compaction turn');
    assert.equal(after.ctxWindow, 258400);
    assert.equal(after.ctxPct, 50, 'Codex native percent: (136294-12000)/(258400-12000)');
    assert.equal(after.source, 'codex-post-compact-token-count');
    assert.equal(after.compactBoundary.postTokens, 136294);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

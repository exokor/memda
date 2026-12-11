'use strict';

// CTM heap OOM fix, main-thread half: server/parts/43-index-model.js `_sessionTokenSummary` must
// never run a Claude append-scan on main when it would read more than CTM_TOKEN_SCAN_MAIN_MAX bytes
// (or, with no stat, when the file was never cached). Both un-gated computeSessionTokenUsage sites route
// to _seedSessionTokenUsageOffThread instead and serve the stale/DB summary.
//
// Two layers: a source contract (the guards exist where they must) and a slice-eval harness that runs
// the REAL _sessionTokenSummary and _claudeAppendExceedsMainBound with stubbed dependencies. The
// harness pattern follows tests-integration/token-compact-freeze.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');

const envFlags = require('../lib/env-flags');
const serverSource = require('../tests/helpers/source-slice').readLogicalSource(path.join(__dirname, '..', 'server.js'));

function extractServerBlock(startMarker, endMarker) {
  const start = serverSource.indexOf(startMarker);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  const end = serverSource.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return serverSource.slice(start, end);
}

test('source contract: both un-gated compute sites bound the Claude scan before computing on main', () => {
  const matches = serverSource.match(
    /agentType === 'claude' && CTM_TOKEN_SEED_OFFLOAD && _claudeMainScanTooLarge\(path, opts\.stat\)/g,
  ) || [];
  assert.equal(matches.length, 2, 'the seed-once branch and the full branch both carry the bound');
  // The pre-existing gated branch must stay unchanged.
  assert.match(
    serverSource,
    /agentType === 'claude' && CTM_TOKEN_SEED_OFFLOAD && _claudeAppendExceedsMainBound\(path, opts\.stat\)/,
  );
});

// ---------------------------------------------------------------------------------------------
// Slice-eval harness: the REAL _sessionTokenSummary + _claudeAppendExceedsMainBound, stubbed deps.
// ---------------------------------------------------------------------------------------------

// The sandbox's S.CTM_TOKEN_SCAN_MAIN_MAX, taken from the SAME production parser server/init/11.js
// uses, so the test's assumed bound can never drift from the shipped default.
const MAIN_MAX = envFlags.intFlag('CTM_TOKEN_SCAN_MAIN_MAX', 256 * 1024);

function buildSandbox() {
  const calls = { compute: 0, seed: 0, offthreadOnlySeed: 0 };
  const sandbox = {
    process: { env: {} },
    console,
    CTM_TOKEN_SEED_OFFLOAD: true,
    CTM_TOKEN_SCAN_MAIN_MAX: MAIN_MAX,
    _peekTokenUsageCacheEntry: () => null,
    _markTokenNoRecordReason: () => {},
    _clearTokenNoRecordReason: () => {},
    _recordRuntimeTokenSummaryForSession: () => {},
    _scheduleCodexFullScanRecovery: () => {},
    _shapeTokenSummary: (sum) => (sum ? { ...sum } : null),
    _rememberTokenSummary: (s, shaped) => { s._lastTokenSummary = shaped; return shaped; },
    _tokenFileSignature: (p, opts) => `sig:${p}:${opts && opts.stat ? opts.stat.size : 0}`,
    _tokenSummaryFromRuntimeTruth: () => null,
    _tokenSummaryFromDb: () => null,
    _memdaTokenSummary: () => null,
    _sessionFactsWindow: () => 200000,
    classifyClaudeSelection: () => ({ context1m: false }),
    _sessionTokenPricingRows: () => [],
    shouldEnrichFileBackedTokenSummary: () => false,
    runtimeContextTruth: { runtimeTruthMatchesFile: () => false },
    heartbeatToken: { _decorateTokenStale: (sess, value) => value },
    _dshContextTruth: { badgeForSession: () => null },
    computeSessionTokenUsage: () => { calls.compute += 1; return { total: 1, ctx: 1, ctxWindow: 200000 }; },
    _seedSessionTokenUsageOffThread: () => { calls.seed += 1; },
  };
  vm.createContext(sandbox);
  for (const block of [
    // The logical source interleaves another part between this helper and its caller, so bound the
    // extraction at the next `// @@part` marker rather than at the next function.
    extractServerBlock('function _claudeAppendExceedsMainBound(', '\n// @@part'),
    extractServerBlock(
      '// Token-usage summary for the model chip. Kill switches:',
      '// Mirror of formatTokens for the stored-estimate fallback',
    ),
  ]) {
    vm.runInContext(block, sandbox, { filename: 'server.js' });
  }
  return { sandbox, calls };
}

function claudeSession(overrides = {}) {
  return {
    id: 'sess-1',
    type: 'session',
    agentType: 'claude',
    model_id: 'claude-sonnet-4-6',
    jsonlPath: '/tmp/ctm-main-bound-example.jsonl',
    _lastTokenSummary: { total: 11, ctx: 9, label: 'stale' },
    _lastTokenSummaryFileSig: 'sig:old',
    _tokenSeedTried: false,
    ...overrides,
  };
}

test('_sessionTokenSummary seeds off-thread (never computes on main) for an oversized Claude transcript', () => {
  const { sandbox, calls } = buildSandbox();
  const s = claudeSession();
  sandbox.sessions = new Map([[s.id, s]]);

  // ~10 MB un-cached transcript, far above CTM_TOKEN_SCAN_MAIN_MAX (256 KiB).
  const out = sandbox._sessionTokenSummary(s, 'claude', s.jsonlPath, {
    lightweight: true,
    stat: { size: 10 * 1024 * 1024, mtimeMs: 1_700_000_000_000 },
  });

  assert.equal(calls.compute, 0, 'computeSessionTokenUsage is never called on main for an oversized append');
  assert.equal(calls.seed, 1, 'the off-thread seed is kicked instead');
  assert.deepEqual(out, s._lastTokenSummary, 'the stale summary is served until the seed resolves');
});

test('_sessionTokenSummary seeds off-thread when the stat is missing and the file was never cached', () => {
  const { sandbox, calls } = buildSandbox();
  const s = claudeSession();
  sandbox.sessions = new Map([[s.id, s]]);

  const out = sandbox._sessionTokenSummary(s, 'claude', s.jsonlPath, { lightweight: true });

  assert.equal(calls.compute, 0, 'no stat and no cache entry means a full-file scan, so it must not run on main');
  assert.equal(calls.seed, 1, 'the off-thread seed is kicked instead');
  assert.deepEqual(out, s._lastTokenSummary, 'the stale summary is served');
});

test('_sessionTokenSummary still computes on main for a small in-bound Claude append (guard is a bound, not a blanket offload)', () => {
  const { sandbox, calls } = buildSandbox();
  const s = claudeSession();
  sandbox.sessions = new Map([[s.id, s]]);

  const out = sandbox._sessionTokenSummary(s, 'claude', s.jsonlPath, {
    lightweight: true,
    stat: { size: 4096, mtimeMs: 1_700_000_000_001 },
  });

  assert.equal(calls.seed, 0, 'a tiny in-bound append is not routed off-thread');
  assert.equal(calls.compute, 1, 'the small append is computed inline as before');
  assert.ok(out, 'a summary is returned');
});

test('_sessionTokenSummary full (non-lightweight) branch also bounds the Claude append-scan', () => {
  const { sandbox, calls } = buildSandbox();
  const s = claudeSession({ _tokenSeedTried: true });
  sandbox.sessions = new Map([[s.id, s]]);

  const out = sandbox._sessionTokenSummary(s, 'claude', s.jsonlPath, {
    stat: { size: 10 * 1024 * 1024, mtimeMs: 1_700_000_000_000 },
  });

  assert.equal(calls.compute, 0, 'the full branch never computes an oversized Claude append on main');
  assert.equal(calls.seed, 1, 'the off-thread seed is kicked instead');
  assert.deepEqual(out, s._lastTokenSummary, 'the stale summary is served');
});

test('_sessionTokenSummary computes on main when the stat is missing but the file is cached (incremental append only)', () => {
  const { sandbox, calls } = buildSandbox();
  sandbox._peekTokenUsageCacheEntry = () => ({ offset: 1024, size: 1024 });
  const s = claudeSession();
  sandbox.sessions = new Map([[s.id, s]]);

  const out = sandbox._sessionTokenSummary(s, 'claude', s.jsonlPath, { lightweight: true });

  assert.equal(calls.seed, 0, 'a cached file is not routed off-thread just because the caller had no stat');
  assert.equal(calls.compute, 1, 'the incremental scan runs inline as before');
  assert.ok(out, 'a summary is returned');
});

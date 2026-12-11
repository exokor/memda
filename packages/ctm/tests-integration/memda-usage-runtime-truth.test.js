'use strict';

// Proves that the memda coding orchestrator's live `{type:'usage', usage:{...}}` progress
// snapshot, once persisted by `_recordMemdaUsageSnapshotRuntimeTruth` (server.js), makes the
// durable runtime-truth store return the REAL contextTokens/cost for a memda session instead
// of the stale ~12k per-conversation estimate `_tokenSummaryFromDb` used to fall back to — and
// that a subsequent read (the exact mechanism `_sessionTokenSummary` uses) sees it WITHOUT any
// live event needing to fire again (the chip is seeded from this on load/resume/reconnect).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../db');
const contextTruth = require('../lib/runtime-context-truth');
const tempDb = require('../tests/helpers/temp-db');

const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
// emitMemdaProgress's usage-snapshot funnel point moved out of server.js and into
// lib/memda/turn.js.
const turnSource = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'memda', 'turn.js')));

test('server wires the usage-snapshot recorder into emitMemdaProgress (funnel point)', () => {
  assert.match(
    turnSource,
    /if \(event\.type === 'usage' && event\.usage && typeof event\.usage === 'object'\) \{\s*\n\s*_recordMemdaUsageSnapshotRuntimeTruth\(session, event\.usage,/,
    'emitMemdaProgress must persist every memda usage snapshot as it is relayed to the client',
  );
  assert.match(
    serverSource,
    /if \(runtimeTruthMatchesFile && !runtimeTruthNeedsEnrichment\) \{\s*\n\s*return _rememberTokenSummary\(s, runtimeTruth, fileSig\);/,
    '_sessionTokenSummary\'s runtime-truth early return must stay unconditional on agentType so a memda session benefits too',
  );
});

// Loads `_recordMemdaUsageSnapshotRuntimeTruth` sliced straight from server.js (server.js can't
// be required directly without side effects — same technique as
// tests/token-compact-freeze.test.js's loadRuntimeSummaryRecorder) and evaluates it with its
// real dependencies (`runtimeContextTruth`, `dbModule`) injected, so the test exercises the
// ACTUAL production code path rather than a re-implementation of it.
function loadMemdaUsageRecorder() {
  const start = serverSource.indexOf('function _recordMemdaUsageSnapshotRuntimeTruth');
  const end = serverSource.indexOf('\nfunction _scheduleCodexFullScanRecovery', start);
  assert.ok(start > 0 && end > start, 'server recorder source anchors must exist');
  const source = serverSource.slice(start, end);
  const fakeProcess = { env: {} };
  const diagnostics = [];
  const detachedOps = [];
  const _detachOwnerMutation = (label, operation) => {
    detachedOps.push(label);
    try { return Promise.resolve(operation()); } catch (err) { return Promise.reject(err); }
  };
  const recordSessionDiagnostic = (id, kind, detail) => diagnostics.push({ id, kind, detail });
  // eslint-disable-next-line no-new-func -- evaluates a trusted function sliced from our server source.
  const fn = new Function(
    'runtimeContextTruth', 'dbModule', 'process', 'recordSessionDiagnostic', '_detachOwnerMutation', 'serverConfig',
    `${source}\nreturn _recordMemdaUsageSnapshotRuntimeTruth;`,
  )(contextTruth, db, fakeProcess, recordSessionDiagnostic, _detachOwnerMutation, fakeProcess.env);
  return { fn, diagnostics, detachedOps };
}

function initTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-usage-'));
  tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
  return dir;
}

function closeTempDb(dir) {
  try { db.closeDb(); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

test('memda usage snapshot is persisted as runtime truth with the REAL contextTokens, not the stale conversation estimate', () => {
  const dir = initTempDb();
  try {
    const sessionId = 'ctm-memda-usage-1';
    // Seed the stale per-conversation estimate the header chip fell back to before this fix:
    // ~12k, inexact — the pre-fix fallback.
    db.updateSessionTokens(sessionId, { total: 12000, ctx: null, ctxWindow: 200000, exact: false, breakdown: null, cost: null });
    const staleFallback = db.getSessionTokens(sessionId);
    assert.equal(staleFallback.tokens_total, 12000);
    assert.equal(staleFallback.tokens_exact, 0);

    const { fn: record } = loadMemdaUsageRecorder();
    const session = { id: sessionId, model_id: 'claude-opus-4-8' };
    // Mirrors packages/agent/lib/usage.js usageSnapshot().
    const usage = {
      contextTokens: 150000,
      contextMax: 200000,
      contextPct: 75,
      cumulativeTokens: 152000,
      cumulativeInput: 130000,
      cumulativeOutput: 22000,
      costUsd: 0.5,
      exact: true,
      model: 'claude-opus-4-8',
      provider: 'anthropic',
      windowSource: 'model-facts',
      suppressPct: false,
    };

    record(session, usage, { agentSessionId: 'agent-memda-1', provider: 'anthropic', model: 'claude-opus-4-8' });

    // 1) The durable runtime-truth store now returns the REAL number...
    const truth = contextTruth.latestContextTruth(db, sessionId);
    assert.ok(truth, 'runtime truth recorded');
    assert.equal(truth.truth_source, 'runtime_token_usage');
    assert.equal(truth.ctx, 150000);
    assert.equal(truth.total, 152000);
    assert.equal(truth.costUsd, 0.5);
    assert.equal(truth.exact, true);
    assert.notEqual(truth.ctx, 12000, 'must not be the stale ~12k estimate');

    // 2) ...WITHOUT any live event. This is exactly the predicate _sessionTokenSummary's
    // unconditional (agentType-independent) early return uses:
    //   const runtimeTruth = _tokenSummaryFromRuntimeTruth(s, opts);
    //   const runtimeTruthMatchesFile = runtimeContextTruth.runtimeTruthMatchesFile(runtimeTruth, {...});
    //   if (runtimeTruthMatchesFile && !runtimeTruthNeedsEnrichment) return _rememberTokenSummary(s, runtimeTruth, fileSig);
    // fileBacked is false for a memda session (agentType is neither 'claude' nor 'codex'), and
    // runtimeTruthMatchesFile() short-circuits `true` whenever !fileBacked and runtimeTruth
    // exists — so this session's chip is now driven by the value just recorded on the very
    // next session-list/heartbeat broadcast, with no live 'usage' WS event required.
    assert.equal(contextTruth.runtimeTruthMatchesFile(truth, { fileBacked: false, fileSig: '' }), true);

    // 3) The session_tokens DB row (the ultimate _tokenSummaryFromDb fallback) is ALSO exact
    // now, so even that last-resort path can no longer surface the stale estimate.
    const fallbackRow = db.getSessionTokens(sessionId);
    assert.equal(fallbackRow.tokens_total, 152000);
    assert.equal(fallbackRow.tokens_ctx, 150000);
    assert.equal(fallbackRow.tokens_exact, 1);
  } finally {
    closeTempDb(dir);
  }
});

test('memda usage snapshot recording is idempotent for an unchanged snapshot (no duplicate runtime events)', () => {
  const dir = initTempDb();
  try {
    const sessionId = 'ctm-memda-usage-2';
    const { fn: record } = loadMemdaUsageRecorder();
    const session = { id: sessionId };
    const usage = { contextTokens: 50000, contextMax: 200000, cumulativeTokens: 51000, costUsd: 0.4, exact: true };

    record(session, usage, {});
    record(session, usage, {}); // identical snapshot re-emitted (e.g. a duplicate progress tick)
    record(session, { ...usage, contextTokens: 60000, cumulativeTokens: 61000 }, {}); // a real change

    const events = db.listRuntimeEvents(sessionId, { limit: 20 }).filter((e) => e.type === 'context_token_usage');
    assert.equal(events.length, 2, 'the unchanged repeat must not append a second runtime event');
    const latest = contextTruth.latestContextTruth(db, sessionId);
    assert.equal(latest.ctx, 60000);
  } finally {
    closeTempDb(dir);
  }
});

test('a zero-signal usage snapshot (no context/cumulative tokens yet) is not recorded', () => {
  const dir = initTempDb();
  try {
    const sessionId = 'ctm-memda-usage-3';
    const { fn: record } = loadMemdaUsageRecorder();
    record({ id: sessionId }, { contextTokens: 0, cumulativeTokens: 0, contextMax: 200000, exact: true }, {});
    assert.equal(contextTruth.latestContextTruth(db, sessionId), null);
  } finally {
    closeTempDb(dir);
  }
});

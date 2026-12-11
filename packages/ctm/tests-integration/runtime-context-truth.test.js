'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../db');
const contextTruth = require('../lib/runtime-context-truth');
const tempDb = require('../tests/helpers/temp-db');

function initTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-runtime-context-'));
  tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
  return dir;
}

function closeTempDb(dir) {
  try { db.closeDb(); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

test('compact boundary after token usage resets current context truth', () => {
  const dir = initTempDb();
  try {
    contextTruth.recordRuntimeTokenUsage(db, {
      ctmSessionId: 'ctm-compact',
      agentSessionId: 'agent-compact',
      turnId: 'turn-compact',
      adapter: 'codex',
      totalTokens: 133000,
      contextTokens: 120000,
      contextWindow: 200000,
      exact: true,
      diagnostics: { fileSig: 'token-file:100' },
      createdAtMs: 100,
    });
    contextTruth.recordRuntimeCompactBoundary(db, {
      ctmSessionId: 'ctm-compact',
      agentSessionId: 'agent-compact',
      turnId: 'turn-compact',
      adapter: 'codex',
      trigger: 'manual',
      preTokens: 120000,
      postTokens: 45000,
      contextWindow: 200000,
      metadata: { fileSig: 'compact-file:200' },
      createdAtMs: 200,
    });

    const summary = contextTruth.latestContextTruth(db, 'ctm-compact', { turnId: 'turn-compact' });
    assert.equal(summary.truth_source, 'runtime_compact_boundary');
    assert.equal(summary.ctx, 45000);
    assert.equal(summary.ctxPct, 23);
    assert.equal(summary.label, '45k');
    assert.equal(summary.totalLabel, '133k');
    assert.equal(summary.pctLeftNative, 77);
    assert.equal(summary.headline, 'context');
    assert.equal(summary.stale_precompact_token_usage, true);
    assert.equal(summary.exact, true);
    assert.equal(summary.diagnostics.fileSig, undefined, 'source file signatures are not durable telemetry');
  } finally {
    closeTempDb(dir);
  }
});

test('compact truth does not persist token-event file signatures', () => {
  const dir = initTempDb();
  try {
    contextTruth.recordRuntimeTokenUsage(db, {
      ctmSessionId: 'ctm-compact-fallback',
      adapter: 'codex',
      totalTokens: 1000,
      contextTokens: 900,
      contextWindow: 200000,
      diagnostics: { fileSig: 'token-file:fallback' },
      createdAtMs: 100,
    });
    contextTruth.recordRuntimeCompactBoundary(db, {
      ctmSessionId: 'ctm-compact-fallback',
      adapter: 'codex',
      postTokens: 400,
      contextWindow: 200000,
      createdAtMs: 200,
    });

    const summary = contextTruth.latestContextTruth(db, 'ctm-compact-fallback');
    assert.equal(summary.truth_source, 'runtime_compact_boundary');
    assert.equal(summary.diagnostics.fileSig, undefined);
  } finally {
    closeTempDb(dir);
  }
});

test('file-backed runtime truth requires a present equal signature in strict mode', () => {
  assert.equal(typeof contextTruth.runtimeTruthMatchesFile, 'function');
  const missing = { diagnostics: {} };
  const stale = { diagnostics: { fileSig: 'size:100' } };
  const fresh = { diagnostics: { fileSig: 'size:200' } };

  assert.equal(contextTruth.runtimeTruthMatchesFile(missing, {
    fileBacked: true,
    fileSig: 'size:200',
    strictFileSig: true,
  }), false);
  assert.equal(contextTruth.runtimeTruthMatchesFile(stale, {
    fileBacked: true,
    fileSig: 'size:200',
    strictFileSig: true,
  }), false);
  assert.equal(contextTruth.runtimeTruthMatchesFile(fresh, {
    fileBacked: true,
    fileSig: 'size:200',
    strictFileSig: true,
  }), true);
  assert.equal(contextTruth.runtimeTruthMatchesFile(missing, {
    fileBacked: true,
    fileSig: 'size:200',
    strictFileSig: false,
  }), true, 'kill switch restores legacy missing-signature semantics');
});

test('token-truth-stale diagnostics fire on a held signature mismatch, with or without an open turn', () => {
  assert.equal(typeof contextTruth.shouldRecordTokenTruthStaleDiagnostic, 'function');
  assert.equal(contextTruth.shouldRecordTokenFreezeDiagnostic, undefined, 'the unreachable open-turn detector is gone');
  const stale = {
    fileBacked: true,
    observedFileSig: 'size:200',
    servedFileSig: 'size:100',
    mismatchSinceMs: 1_000,
    nowMs: 10_000,
    thresholdMs: 5_000,
    alreadyReported: false,
  };
  assert.equal(contextTruth.shouldRecordTokenTruthStaleDiagnostic(stale), true);
  // No open-turn requirement: requiring one is what made the old detector unreachable on the
  // primary serve paths (it sat after both early returns in _sessionTokenSummary).
  assert.equal(contextTruth.shouldRecordTokenTruthStaleDiagnostic({ ...stale, openTurn: false }), true);
  // An EMPTY served signature counts as a mismatch — we cannot prove the served summary is current.
  assert.equal(contextTruth.shouldRecordTokenTruthStaleDiagnostic({ ...stale, servedFileSig: '' }), true);
  assert.equal(contextTruth.shouldRecordTokenTruthStaleDiagnostic({ ...stale, servedFileSig: undefined }), true);
  assert.equal(contextTruth.shouldRecordTokenTruthStaleDiagnostic({ ...stale, servedFileSig: 'size:200' }), false);
  assert.equal(contextTruth.shouldRecordTokenTruthStaleDiagnostic({ ...stale, alreadyReported: true }), false);
  assert.equal(contextTruth.shouldRecordTokenTruthStaleDiagnostic({ ...stale, nowMs: 5_000 }), false, 'under the threshold');
  assert.equal(contextTruth.shouldRecordTokenTruthStaleDiagnostic({ ...stale, nowMs: 6_000 }), false, 'exactly at the threshold is not past it');
  assert.equal(contextTruth.shouldRecordTokenTruthStaleDiagnostic({ ...stale, mismatchSinceMs: 0 }), false, 'no mismatch seen yet');
  assert.equal(contextTruth.shouldRecordTokenTruthStaleDiagnostic({ ...stale, fileBacked: false }), false);
  assert.equal(contextTruth.shouldRecordTokenTruthStaleDiagnostic({ ...stale, observedFileSig: '' }), false);
  assert.equal(contextTruth.shouldRecordTokenTruthStaleDiagnostic({}), false);
});

test('token usage after compact boundary supersedes compact-only context', () => {
  const dir = initTempDb();
  try {
    contextTruth.recordRuntimeCompactBoundary(db, {
      ctmSessionId: 'ctm-post',
      turnId: 'turn-post',
      adapter: 'claude',
      postTokens: 30000,
      contextWindow: 200000,
      createdAtMs: 100,
    });
    contextTruth.recordRuntimeTokenUsage(db, {
      ctmSessionId: 'ctm-post',
      turnId: 'turn-post',
      adapter: 'claude',
      totalTokens: 60000,
      contextTokens: 42000,
      contextWindow: 200000,
      source: 'claude-message-usage',
      createdAtMs: 200,
    });

    const summary = contextTruth.latestContextTruth(db, 'ctm-post', { turnId: 'turn-post' });
    assert.equal(summary.truth_source, 'runtime_token_usage');
    assert.equal(summary.ctx, 42000);
    assert.equal(summary.total, 60000);
    assert.equal(summary.label, '42k');
    assert.equal(summary.totalLabel, '60k');
    assert.equal(summary.source, 'claude-message-usage');
  } finally {
    closeTempDb(dir);
  }
});

test('latestRuntimeEventOfTypes returns the highest-id event of the given types (O(1) accessor)', () => {
  const dir = initTempDb();
  try {
    const base = { ctmSessionId: 'ctm-x', turnId: 'turn-x', adapter: 'codex', contextWindow: 200000 };
    contextTruth.recordRuntimeTokenUsage(db, { ...base, totalTokens: 1000, contextTokens: 900, createdAtMs: 100 });
    contextTruth.recordRuntimeTokenUsage(db, { ...base, totalTokens: 2000, contextTokens: 1800, createdAtMs: 200 });
    contextTruth.recordRuntimeTokenUsage(db, { ...base, totalTokens: 3000, contextTokens: 2700, createdAtMs: 300 });

    const latest = db.latestRuntimeEventOfTypes('ctm-x', ['context_token_usage', 'token_usage'], { turnId: 'turn-x' });
    assert.ok(latest, 'found a token event');
    assert.equal(latest.createdAtMs, 300, 'returns the newest token-usage (highest id), not the oldest');

    assert.equal(
      db.latestRuntimeEventOfTypes('ctm-x', ['context_compacted', 'compact_boundary'], { turnId: 'turn-x' }),
      null, 'a type group with no events → null');
    assert.equal(db.latestRuntimeEventOfTypes('ctm-nope', ['token_usage', 'context_token_usage'], {}), null, 'unknown session → null');

    const anyTurn = db.latestRuntimeEventOfTypes('ctm-x', ['token_usage', 'context_token_usage'], {});
    assert.equal(anyTurn.createdAtMs, 300, 'newest across the session without a turn filter');
  } finally {
    closeTempDb(dir);
  }
});

test('summarizeRuntimeTokenUsage aggregates latest cumulative snapshots without double-counting events', () => {
  const dir = initTempDb();
  try {
    contextTruth.recordRuntimeTokenUsage(db, {
      ctmSessionId: 'ctm-codex',
      agentSessionId: 'agent-codex',
      turnId: 'turn-1',
      adapter: 'codex',
      provider: 'openai',
      model: 'gpt-5.5',
      totalTokens: 1000,
      contextTokens: 800,
      contextWindow: 200000,
      exact: true,
      createdAtMs: 1000,
    });
    contextTruth.recordRuntimeTokenUsage(db, {
      ctmSessionId: 'ctm-codex',
      agentSessionId: 'agent-codex',
      turnId: 'turn-2',
      adapter: 'codex',
      provider: 'openai',
      model: 'gpt-5.5',
      totalTokens: 3500,
      contextTokens: 1600,
      contextWindow: 200000,
      exact: true,
      createdAtMs: 2000,
    });
    contextTruth.recordRuntimeTokenUsage(db, {
      ctmSessionId: 'ctm-claude',
      agentSessionId: 'agent-claude',
      turnId: 'turn-a',
      adapter: 'claude',
      provider: 'anthropic',
      model: 'claude-opus-4-8',
      totalTokens: 2000,
      contextTokens: 1000,
      contextWindow: 200000,
      exact: true,
      createdAtMs: 1500,
    });

    const summary = db.summarizeRuntimeTokenUsage({ since: '1970-01-01T00:00:00.000Z', until: '2100-01-01T00:00:00.000Z' });
    assert.equal(summary.totals.sessions, 2);
    assert.equal(summary.totals.events, 3);
    assert.equal(summary.totals.latest_total_tokens, 5500);
    assert.equal(summary.totals.latest_context_tokens, 2600);
    assert.equal(summary.totals.observed_delta_tokens, 2500);

    const codex = summary.byAdapter.find((row) => row.adapter === 'codex');
    assert.ok(codex, 'codex adapter aggregate should exist');
    assert.equal(codex.sessions, 1);
    assert.equal(codex.events, 2);
    assert.equal(codex.latest_total_tokens, 3500);
    assert.equal(codex.observed_delta_tokens, 2500);
    assert.equal(codex.model, 'gpt-5.5');

    const claude = summary.byAdapter.find((row) => row.adapter === 'claude');
    assert.ok(claude, 'claude adapter aggregate should exist');
    assert.equal(claude.sessions, 1);
    assert.equal(claude.latest_total_tokens, 2000);
    assert.equal(claude.model, 'claude-opus-4-8');

    assert.ok(summary.bySession.some((row) => row.ctm_session_id === 'ctm-codex' && row.total_tokens === 3500));
    assert.ok(summary.byModel.some((row) => row.adapter === 'claude' && row.model === 'claude-opus-4-8'));
  } finally {
    closeTempDb(dir);
  }
});

test('servedModel round-trips through the public summary and latestContextTruth', () => {
  assert.equal(contextTruth.buildRuntimeTokenUsagePayload({ servedModel: 'gpt-6.1-sol' }).servedModel, 'gpt-6.1-sol');
  assert.equal(contextTruth.buildRuntimeTokenUsagePayload({}).servedModel, null);
  const dir = initTempDb();
  try {
    contextTruth.recordRuntimeTokenUsage(db, {
      ctmSessionId: 'ctm-served', turnId: 'turn-served', adapter: 'codex', provider: 'codex', model: 'gpt-6.1-sol',
      totalTokens: 10, contextTokens: 5, contextWindow: 100000, createdAtMs: 300,
    });
    const summary = contextTruth.latestContextTruth(db, 'ctm-served', { turnId: 'turn-served' });
    assert.equal(summary.servedModel, 'gpt-6.1-sol');
  } finally {
    closeTempDb(dir);
  }
});

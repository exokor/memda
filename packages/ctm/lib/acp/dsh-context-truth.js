'use strict';

// Step 1 — the DeepSeek Harness context chip.
//
// A dsh session's ACP child emits one `session/update` per model response carrying
// `{ sessionUpdate: 'usage_update', used, size }` — the tokens currently in the model's context and the
// context window (see tests/fixtures/acp/dsh-0.2.1-rc.2-turn.jsonl). Nothing in CTM read them, so a dsh
// tab's context chip stayed empty.
//
// This module turns each one into runtime context truth over the SAME durable channel a MEMDA coding
// session uses (`_recordMemdaUsageSnapshotRuntimeTruth`, server.js) — and keeps the chip's badge value on
// the session, so the request-safe (lightweight) broadcast can serve it with no DB read, no transcript
// append and no reload. Rules, mirroring that precedent:
//   * only `sessionUpdate === 'usage_update'` is considered;
//   * `used`/`size` must be non-negative integers, and `used <= 0` is ignored — a 0/0 row must never
//     stamp over a good prior value;
//   * an identical repeat for the same session writes nothing (per-session signature);
//   * ACP carries NO cumulative per-request token count, so `totalTokens` is omitted rather than
//     invented (`buildRuntimeTokenUsagePayload` resolves a missing total to 0 — the honest "unknown"
//     for a harness whose wire has context occupancy only) and no cost is ever recorded;
//   * a recording failure is REPORTED via `recordDiagnostic` and never thrown into the ACP read loop.
//   * no session_tokens write: db.updateSessionTokens drops an exact write with no cumulative total
//     (db.js exact/zero-total guard), and ACP has none — the chip reads runtime truth instead.

const { formatTokens } = require('../session-token-usage');

// The `source` stamped on every runtime-truth row this module writes.
const DSH_CONTEXT_SOURCE = 'dsh-usage-update';

function _nonNegativeInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

function _message(error) {
  return error && error.message ? String(error.message) : String(error || '');
}

/**
 * The badge the chip renders for a dsh session, derived ONLY from what the harness reported.
 *
 * Field names follow lib/runtime-context-truth.js's public token summary (`ctx`/`window`/`ctxWindow`/
 * `label`/`ctxPct`/...) so the client chip reads it exactly like a provider-transcript summary or a
 * runtime-truth row — no client change is needed ("no chip code changes").
 *
 * @param {{contextTokens?: number, contextWindow?: number, model?: string, createdAtMs?: number}} input
 * @returns {object}
 */
function buildDshContextBadge(input = {}) {
  const ctx = Math.max(0, Math.round(Number(input.contextTokens) || 0));
  const window = Math.max(0, Math.round(Number(input.contextWindow) || 0));
  const ctxPct = window > 0 ? Math.round((Math.min(ctx, window) / window) * 100) : null;
  return {
    // ACP has no per-request cumulative count: total stays an explicit 0, never a fabricated sum.
    total: 0,
    cumulativeTotal: 0,
    cumulativeLabel: formatTokens(0),
    totalLabel: formatTokens(0),
    label: formatTokens(ctx),
    contextLabel: formatTokens(ctx),
    ctx,
    contextTokens: ctx,
    window,
    ctxWindow: window,
    ctxPct,
    pctLeftNative: ctxPct == null ? null : Math.max(0, 100 - ctxPct),
    exact: true,
    headline: 'context',
    fidelity: 'native',
    suppressPct: false,
    windowSource: 'acp-usage-update',
    source: DSH_CONTEXT_SOURCE,
    provider: 'dsh',
    model: String(input.model || ''),
    compacted: false,
    created_at_ms: Math.max(0, Number(input.createdAtMs) || 0),
    diagnostics: { runtimeTruth: true, truthSource: DSH_CONTEXT_SOURCE },
  };
}

/**
 * @param {object} deps
 * @param {(db: object, input: object) => object|null} [deps.recordRuntimeTokenUsage] // lib/runtime-context-truth.js
 * @param {object} [deps.db]                              // the owner db client the record is written through
 * @param {(sessionId: string, event: string, details?: object) => void} [deps.recordDiagnostic]
 * @param {() => number} [deps.now]
 * @returns {{onUsageUpdate: (session: object, update: object) => object|null, badgeForSession: (session: object) => object|null}}
 */
function createDshContextTruth(deps = {}) {
  const recordRuntimeTokenUsage = typeof deps.recordRuntimeTokenUsage === 'function' ? deps.recordRuntimeTokenUsage : null;
  const db = deps.db || null;
  const recordDiagnostic = typeof deps.recordDiagnostic === 'function' ? deps.recordDiagnostic : () => {};
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();

  // REPORT (never throw): a failed truth write must not break the ACP read loop.
  function _report(session, error) {
    if (!session || !session.id) return;
    try {
      recordDiagnostic(session.id, 'dsh-usage-runtime-truth-record-failed', { error: _message(error) });
    } catch { /* expected: a diagnostic sink that throws is not this caller's problem */ } // HANDLE: the failure is already reported elsewhere; never re-enter the sink
  }

  /**
   * Record one `usage_update` as runtime context truth and remember the chip badge on the session.
   * Returns the badge when the update was accepted, `null` when it was ignored (not a usage update, a
   * 0/0 snapshot, or an identical repeat). Never throws.
   */
  function onUsageUpdate(session, update) {
    try {
      if (!session || typeof session !== 'object' || !session.id) return null;
      if (!update || typeof update !== 'object' || update.sessionUpdate !== 'usage_update') return null;
      const contextTokens = _nonNegativeInt(update.used);
      // The 0/0 guard (mirrors _recordMemdaUsageSnapshotRuntimeTruth): a snapshot with no tokens in
      // context would otherwise stamp a bogus "exact" row over a good prior value.
      if (contextTokens == null || contextTokens <= 0) return null;
      const windowHint = _nonNegativeInt(update.size);
      const contextWindow = windowHint == null ? 0 : windowHint;
      const model = String(session.model_id || session.model || '');
      // Per-session signature: an identical repeat (same used/size/model) writes nothing at all.
      const signature = [contextTokens, contextWindow, model].join(':');
      if (session._dshUsageUpdateSig === signature) return null;
      session._dshUsageUpdateSig = signature;
      const createdAtMs = Math.max(0, Number(now()) || 0);
      const badge = buildDshContextBadge({ contextTokens, contextWindow, model, createdAtMs });
      session._dshContextBadge = badge;
      const agentSessionId = String(
        session.agentSessionId || session.chatSessionId || session._claudeSessionId || ''
      );
      if (recordRuntimeTokenUsage && db) {
        try {
          recordRuntimeTokenUsage(db, {
            ctmSessionId: session.id,
            agentSessionId,
            adapter: 'dsh',
            provider: 'dsh',
            model: model || null,
            // No totalTokens/cumulativeTotal: ACP's usage_update carries context occupancy only, so the
            // honest cumulative value is "unknown", not a guessed sum. No cost field either.
            contextTokens,
            contextWindow,
            exact: true,
            source: DSH_CONTEXT_SOURCE,
            createdAtMs,
            idempotencyKey: `${DSH_CONTEXT_SOURCE}:${session.id}:${signature}`,
          });
        } catch (error) {
          _report(session, error);
        }
      }
      return badge;
    } catch (error) {
      _report(session, error);
      return null;
    }
  }

  // The chip's read seam for a dsh session: what the harness last told us, held in memory. The server's
  // request-safe (lightweight) broadcast serves this FIRST — it is written the moment the ACP
  // notification arrives, so it is always at least as fresh as the runtime truth the heartbeat batch
  // primes — which is what makes a usage_update visible on the next debounced broadcast, with no DB
  // read, no transcript append and no reload.
  function badgeForSession(session) {
    const badge = session && session._dshContextBadge;
    return badge && typeof badge === 'object' ? badge : null;
  }

  return { onUsageUpdate, badgeForSession };
}

module.exports = {
  DSH_CONTEXT_SOURCE,
  buildDshContextBadge,
  createDshContextTruth,
};

'use strict';

// Lightweight session-payload memo for the session-list broadcast.
//
// `_doBroadcastSessionList` maps `_sessionPayload(s,{lightweight:true})` over EVERY session,
// synchronously on the main loop, on every debounced ~200ms broadcast. Each call recomputes ~15
// volatile projections (live-status, open-turn, waiting, attention, phase, token summary, title,
// worktree/workspace), so with N sessions the build blocks the loop for hundreds of ms and freezes
// keystroke render (the input box only catches up after a tab-switch forces a fresh repaint).
//
// Most sessions are idle between broadcasts, yet their full payload is rebuilt every time. This
// module memoizes the whole lightweight payload object per session, keyed by a cheap dirty signal
// assembled from in-memory scalars only (no DB read, no statSync, no classifier). When the key is
// unchanged and the memo is younger than the TTL, the prior payload object is reused verbatim.
//
// Correctness model (see server.js callers for the full contract):
//   * BOTH the debounced and the immediate (broadcastSessionList(true)) paths use the memo. The
//     immediate path fires on discrete state transitions (plan card, rename, create/destroy,
//     worktree-status change, turn finish); it still reuses a session's memoized payload when that
//     session's key is unchanged, and only rebuilds the session(s) whose key actually moved. This
//     is safe ONLY because the key is a COMPLETE superset of every field the lightweight payload
//     renders — including the two module-scope caches that are NOT session fields (worktree status +
//     workspace binding), which the caller folds in via `extras.worktreeStatusSig`. Miss that and an
//     immediate worktree-badge change would be served stale. (Set CTM_IMMEDIATE_BROADCAST_MEMO=0 to
//     force the legacy rebuild-every-payload behaviour on the immediate path.)
//   * Clock-only fields (running→idle decay, turn auto-close, waiting stale-clear, elapsed timers,
//     and the runtime-work summary's `updatedAt` — the payload's `runtimeWork`/`runtime_work` carry
//     it, but it is `Date.now()` at build time and the client's delta hasher already treats it as a
//     build-clock projection, not a fact: public/js/core/session-list-delta-client.js:44) have no
//     cheap mutation signal; they are bounded by the short TTL AND by the independent 3s
//     live-status heartbeat, which is the convergence net.
//   * Native Memda sessions (type==='memda') bypass the memo entirely — their pending-permission +
//     streaming state turns over too fast and needs a statSync to detect.
//
// Pure + dependency-free so it can be unit-tested without booting server.js (mirrors the
// lib/state-sync/* extraction pattern).

// The session-type read asks the shared family predicate instead of spelling the
// brand literal itself. Nothing this module writes changed.
const { familyEquals } = require('@memda/shared/brand-family');

const DEFAULT_TTL_MS = 1000;

// True for sessions that must never be memoized (always rebuilt fresh).
function isMemoBypass(session) {
  if (!session || !session.id) return true;
  // Native Memda chat: abortController-driven streaming + memda pending-permission projection
  // change faster than the TTL and the permission read needs a stat — keep it always-fresh.
  if (familyEquals(session.type, 'memda')) return true;
  return false;
}

// A stamp for a value that may be a timestamp, an object with `.at`/`.updatedAt`, or a flag.
function _stamp(v) {
  if (v == null) return '';
  if (typeof v === 'number') return v ? String(v) : '';
  if (typeof v === 'boolean') return v ? '1' : '';
  if (typeof v === 'string') return v;
  if (typeof v === 'object') return String(v.at || v.updatedAt || v.notifiedAt || '');
  return String(v);
}

// Quantize a continuously-advancing activity timestamp to `bucketMs` granularity.
//
// `lastActivity` / `lastPtyActivity` / `_activeTurnLastEvidenceAt` / `_lastBusyStatusAt` are stamped `Date.now()` on EVERY PTY output chunk. Stamping them raw
// into the key means any session producing output between two ~200ms broadcasts misses the memo
// and rebuilds its whole payload — so the memo only ever helped idle sessions, never the
// actively-streaming ones that actually drive the broadcast:buildPayloads cost. None of these
// sub-second advances change a rendered field (liveStatus stays "running", phase is stable), so
// flooring them to the memo's own TTL window collapses the churn: a streaming session reuses its
// payload within each bucket and rebuilds at most once per TTL (≈1/s) instead of ~5/s. This adds
// no staleness beyond what the TTL + 3s live-status heartbeat already permit (the convergence net
// for clock-only fields). Discrete transitions — waiting/approval, turn-START, attention, title,
// branch, model — keep exact stamps and still force an immediate rebuild.
function _bucketStamp(v, bucketMs) {
  const n = typeof v === 'number' ? v
    : (v && typeof v === 'object' ? Number(v.at || v.updatedAt || v.notifiedAt || 0) : Number(v));
  if (!Number.isFinite(n) || n <= 0) return _stamp(v);
  if (!bucketMs || bucketMs <= 0) return String(n);
  return String(Math.floor(n / bucketMs) * bucketMs);
}

// Build the cheap dirty key. `extras` carries values that live OUTSIDE the session object and that
// the lightweight payload depends on: the runtime-work summary's CONTENT signature (`runtimeWorkSig` —
// the counts the payload emits; its `updatedAt` is a build clock, see `_stamp` above), and the
// idle-notify projection (idleNotifyState is a module-scope Map in server.js, not a session field).
function buildMemoKey(session, extras = {}) {
  const s = session || {};
  // Per-output-chunk activity timestamps are floored to this window so streaming sessions stop
  // missing the memo every ~200ms. Defaults to the memo TTL (the caller passes its own TTL) so the
  // key's churn-sensitivity matches how long a memoized payload is allowed to live anyway.
  const bucketMs = Number(extras.bucketMs) > 0 ? Number(extras.bucketMs) : DEFAULT_TTL_MS;
  const parts = [
    // identity / static-ish shape
    s.type || '', s.agentType || s._providerId || '', s.agentMode || '', s.agentKind || '', s.taskType || '',
    s._claudeSessionId || '', s._claudeProjectDir || '',
    // activity anchors (drive live-status, phase, modifiedAt, turn, waiting). The two PTY-activity
    // stamps + busy-status churn on every output chunk → bucketed; createdAt is static → exact.
    _bucketStamp(s.lastActivity, bucketMs), _bucketStamp(s.lastPtyActivity, bucketMs),
    _stamp(s.createdAt), _bucketStamp(s._lastBusyStatusAt, bucketMs),
    // active turn: START is a discrete gate (exact); LAST-EVIDENCE churns per chunk (bucketed).
    _stamp(s._activeTurnStartedAt), _bucketStamp(s._activeTurnLastEvidenceAt, bucketMs), s._activeTurnSource || '',
    // waiting-for-input / approval
    s._waitingForInput ? '1' : '', _stamp(s._waitingForInputAt), s._waitingForInputReason || '',
    _stamp(s._lastNonResolvingWaitingInputAt), _stamp(s._lastWaitingResolveInputAt),
    // restore / resume
    s._restoreDeferred ? '1' : '', _stamp(s._restoreInterruption), _stamp(s._restoreStartedAt),
    s._resumeLoading ? '1' : '', _stamp(s._resumeLoadingFileSize), _stamp(s._resumeLoadingStartedAt),
    // process lifecycle / resource governance
    s._lifecycleState || '', s._lifecyclePinned ? '1' : '', _stamp(s.lastMeaningfulActivityAt),
    _stamp(s.rssMB), _stamp(s.cpuPct), _stamp(s.procCount), _stamp(s.resourceSampledAt), _stamp(s._lastActivation),
    // attention markers
    _stamp(s._attentionDismissedAt), _stamp(s._attentionDismissedInputAt), _stamp(s._lastUserPromptInputAt),
    // ledger background set (shell/agent/terminal entries): folded in by the caller, it lives off the session object
    extras.backgroundSig || '',
    // workspace / branch
    s.branch || '', s.worktree_path || '',
    // worktree-status + workspace-binding signature. These live in module-scope Maps in server.js
    // (`_sessionWorktreeStatusCache` / `_sessionWorkspaceBindingCache`), not on the session object,
    // so the caller folds a per-session digest in here. Without it the memoized IMMEDIATE broadcast —
    // the ONLY path that propagates a worktree badge / binding change — would serve a stale badge.
    extras.worktreeStatusSig || '',
    // model selection
    s.model_id || '', s.model_provider || '', s.model_state?.revision || 0, s.model_registry_id || '', s.model_provider_id || '',
    // The canonical authority envelope ({model_owner, model_observation_health, model_switch_event})
    // is a whole nested object, so the caller folds in its PRECOMPUTED bounded signature. Two things
    // matter here: (1) the previous `s.model_state?.owner?.providerSessionId` probe was an incorrect
    // accessor — ledger owner fields are TOP-LEVEL, so it was always '' — and (2) stringifying the
    // ledger (or worse, a transcript) on this hot path is forbidden, which the signature avoids.
    extras.modelPublicSignature || '',
    s.model_pinned ? '1' : '',
    s.model_selected || '', s.model_source || '', String(s.model_observed_at || 0), s.model_last_turn || '', s.model_effort || '',
    // The lead route projection ({ route_id, model })
    // is a payload field; without it in the signature a route applied/cleared on a relaunch would be
    // served stale from the memo within its TTL.
    s.lead_route ? (s.lead_route.route_id + '|' + s.lead_route.model) : '',
    // A relaunch that changes the subagent pick class must not be served stale from the memo.
    // The applied native effort is part of the projection too, so an effort-ONLY change
    // invalidates the memo. null (unknown) and '' (the Codex role file's known 'no role effort
    // override') are distinct claims and get
    // distinct keys -- `~` marks the unknown case so it can never collide with the empty string.
    s.subagent_pick ? [s.subagent_pick.kind, s.subagent_pick.model || '', s.subagent_pick.source || '', s.subagent_pick.reason || '',
      s.subagent_pick.effort == null ? '~' : String(s.subagent_pick.effort)].join('|') : '',
    // The routed worker's compact route
    // decision (source, basis, reason, champion model) is a payload field, and it is stamped by the
    // worker's cold pass -- i.e. ASYNCHRONOUSLY, after the first payload for that worker was already
    // built. Without it in the signature that first (empty) projection would be served from the memo
    // for the rest of the TTL, and a worker that ran off the pick would show no chip at all.
    s._workerRouteDecision ? [s._workerRouteDecision.source, s._workerRouteDecision.basis || '',
      s._workerRouteDecision.reason || '', s._workerRouteDecision.champion_model || ''].join('|') : '',
    // Worker identity: these are
    // static once set (a worker never changes role or reparents), but the in-memory markers land
    // asynchronously just after create — include them so the FIRST payload built before they land
    // isn't memoized forever within the TTL window.
    s.agentRole || '', s._parentAgentSessionId || '', _stamp(s._nativeSubagentsRev),
    // Token summaries materialize asynchronously after the heartbeat observes a new transcript
    // signature. The monotonic revision is bumped only when the projected summary/file signature
    // changes, so worker completion invalidates a stale whole-session payload without hashing the
    // token object on this hot path.
    _stamp(s._tokenSummaryRevision),
    // title (runtime bits + the 1s title-info cache version)
    // The display view is what the client renders, so its text and source are
    // part of the signature — a resolver change that alters the rendered title must invalidate the memo.
    s.title || '', s.label || '', s.aiTitle || '', s.userRenamed ? '1' : '',
    s.titleView ? `${s.titleView.text || ''}\x1e${s.titleView.source || ''}` : '', _stamp(s._titleInfoCache),
    // The title-mirror outcome is a payload field set ASYNCHRONOUSLY (_emitTitleMirrorUpdate), after
    // the rename that last moved this key. The key is also the peer serializer's elision signature,
    // so without it a mirror-only change is elided on the hub stream and the hub keeps the old `at`.
    s._titleMirror ? [s._titleMirror.state || '', s._titleMirror.error || '', s._titleMirror.value || '', s._titleMirror.at || ''].join('|') : '',
    // pid is a payload field that changes when the session's process is respawned, with no other keyed
    // field necessarily moving; the same elision would leave the hub on the old pid.
    s.pid == null ? '' : String(s.pid),
    // stream control
    s.abortController ? '1' : '',
    s.status || '',
    // already-cached DB sub-reads: their refresh bumps these `.at` versions
    _stamp(s._fileInfoPayloadCache), _stamp(s._agentSessionsPayloadCache),
    // out-of-session inputs
    _stamp(extras.runtimeWorkSig),
    extras.idleNotified ? '1' : '', _stamp(extras.idleNotifiedAt), extras.idleReason || '',
  ];
  // Join with a unit separator so two different field combinations can not collide into the same key
  // at a field boundary (e.g. title="ab",label="" vs title="a",label="b"); a false match serves stale.
  return parts.join('\x1f');
}

// Return the cached payload if the key matches and the memo is fresh; else null.
function readMemo(session, key, now, ttlMs = DEFAULT_TTL_MS) {
  const m = session && session._lightPayloadMemo;
  if (m && m.key === key && (now - m.builtAt) < ttlMs) return m.payload;
  return null;
}

// Store a freshly-built payload under its key.
function writeMemo(session, key, payload, now) {
  if (!session) return payload;
  session._lightPayloadMemo = { key, payload, builtAt: now };
  return payload;
}

module.exports = { DEFAULT_TTL_MS, isMemoBypass, buildMemoKey, readMemo, writeMemo };

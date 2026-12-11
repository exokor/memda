'use strict';

// Server-side glue for the session status ledger.
//
// lib/session-status-ledger.js is the pure verdict machine; this module owns the three things the
// server needs around it and that are worth testing without booting server.js:
//   - the source-string -> ledger-kind maps used by the _markServerSessionTurn* adapters,
//   - lazy per-session ledger construction (onDiagnostic -> session diagnostics, transition stamps),
//   - transition-only `status-verdict` bookkeeping for verdict changes that come from time passing
//     (lease expiry, stall) plus the one-row-per-10-min steady "running" heartbeat.
// Timers exist only in the wait evaluation scheduler (injected setTimer/clearTimer, default setTimeout); no I/O beyond the injected callbacks.

const { SessionStatusLedger, EVIDENCE, AGENT_OUTPUT, PROVIDER_STATUS_POLICY, sessionVerdict } = require('./session-status-ledger');
const sessionIds = require('@memda/shared/session-id.js'); // the ONE session-prefix decision (reads BOTH brands)

// A status token may be brand-prefixed (`<prefix>waiting:<reason>` / `<prefix>reconcile:<reason>`).
// The prefix is OPTIONAL and built from the shared helper's prefixes (regex-escaped), so BOTH brands
// are accepted: a hard-coded optional single-brand prefix group would be renamed by the export
// and silently DROP the carried legacy arm. Tools: one alternative, unchanged behaviour.
const AGENT_WAITING_TOKEN_RE = new RegExp(
  `^(?:${sessionIds.sessionIdPrefixes().map((prefix) => prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})?(?:waiting|reconcile):(.*)$`,
);
const { classifyPtyChunk } = require('./terminal-activity-evidence');
const { statusSampleCadenceMs } = require('./status-sample-cadence');
const { getStateDetector } = require('../workers/state-detectors');
const codexRollout = require('./codex-rollout-background');
const codexToolCalls = require('./codex-rollout-tool-calls');
const { readTranscriptRange } = require('./transcript-source');
// The owner-question
// status overlay's flag gate. The readers themselves are injected (`d.ownerQuestionOpenCount` and, for
// `d.pendingGrantCount` — both wired in server/init/07.js beside the other status-bindings
// deps) so this hot path holds no programs-API reference; the flag is consulted here so
// ("CTM_OWNER_QUESTIONS=0 → no overlay") holds at the one wire mapping that applies it, whatever reader
// a caller injects.
const { ownerQuestionsEnabled } = require('./program/owner-questions');

// Ended Codex process ids remembered per session (newest kept), so an output record written after its end record adds nothing.
const CODEX_ENDED_IDS_MAX = 256;

// A viewer-provoked repaint window (attach / keyframe / resize / focus): PTY output inside it is
// viewer evidence, never agent evidence.
const VIEWER_PROVOKE_WINDOW_MS = 1500;
const STEADY_VERDICT_ROW_MS = 10 * 60 * 1000;
const WAIT_PARITY_GRACE_MS = 5000;
// Instrument: a wait raised this soon after a clear is a re-raise (the clear was not proof).
const WAIT_RERAISE_WINDOW_MS = 30000;
// An agent ledger still `unknown` on a live terminal gets one settled-viewport idle check, then a retry this often.
const UNKNOWN_IDLE_PROBE_MS = 10000;
const UNKNOWN_IDLE_BACKOFF_MS = 60000;
// An authoritative open turn quiet this long joins the same probe cadence.
const OPEN_TURN_IDLE_PROBE_AFTER_MS = 15000;
// A session tree's CPU-time delta is process evidence at or above this floor AND at or above 5 % of one core
// over the sample interval (the park predicate's cpuPct >= 5); the rate keeps a 60 s sample from firing on 0.8 %.
const BG_OUTPUT_UNREADABLE_DIAG_MS = 10 * 60 * 1000;
const CPU_ACTIVE_MIN_DELTA_MS = 500;
const CPU_ACTIVE_MIN_CORE_FRACTION = 0.05;
// The fast tick fires on a 10 s timer whose jitter must not skip a due sample.
const CPU_TICK_SLACK_MS = 500;
// A renewed background lease reaches the store at most this late. Design value, not an env knob.
const BG_RENEW_PERSIST_MS = 10 * 60_000;
// Wait evaluation scheduler: one session gets at most one lead evaluation per second; a card on a moving
// frame needs two reads this far apart; a failed read is retried; at most this many evaluations run across all sessions.
const WAIT_EVAL_LEAD_MIN_GAP_MS = 1000;
const WAIT_EVAL_CONFIRM_MS = 500;
const WAIT_EVAL_READ_RETRY_MS = 1000;
const WAIT_EVAL_READ_RETRIES = 3;
const WAIT_EVAL_MAX_IN_FLIGHT = 4;
const WAIT_EVAL_TRAIL_PAD_MS = 100;
// A stale server-side approval wait after a RELEASED (a not-stable detection): a BLOCKING
// approval wait that owns NO live approval record at all — no escalation-owned wait entry, no
// parked hook approval, no approver review in flight / manual-review hold, no approval-attention
// chip or pending-review row, no hook-raised field latch — and that has been output-quiet this
// long is stale: nothing in the process will ever resolve or clear it, so reconcile clears it
// through _clearWaitCard (server/parts/30-wait-state.js) with the `wait-stale-cleared` diagnostic.
// N is a bound, not a measurement: at least three times the approver's own hard check
// deadline (server/approvals.js), so a slow check always finishes first — it is the deadline
// race that leaves the flags set — while the wait releases soon after a turn ends instead of
// never. The stale flags come from a shadow approver that set them directly at detection, so
// the check released `handled=false reason=prompt_not_stable` and no card was ever raised; the
// wait then blocked every automated delivery with `session_waiting_for_approval` until a CTM
// restart. Detection→card is unmeasurable today: the escalation path logs no
// `shadow-escalated` row, so only detection→result exists.
const STALE_APPROVAL_WAIT_MS = 180000;

// A hint reason is a trigger from PTY output; confirm and read-retry are the scheduler's own follow-ups (never viewer-gated).
const WAIT_EVAL_FOLLOW_REASONS = new Set(['confirm', 'read-retry']);
// For the stale server-side approval wait: the provider-authored turn boundaries, i.e. the same set
// session-status-ledger.js closes a turn on (BOUNDARY_CLOSERS there — kept in sync deliberately;
// the ledger module does not export it). A turn that ENDED this way is the moment a blocking wait
// raised mid-turn must be re-evaluated: the prompt that justified it belonged to the turn.
const TURN_END_BOUNDARIES = new Set(['end_turn', 'interrupt']);

function viewerProvoked(session, now = Date.now()) {
  const at = Number(session && session._lastViewerProvokeAt) || 0;
  return at > 0 && (now - at) >= 0 && (now - at) < VIEWER_PROVOKE_WINDOW_MS;
}

function stampViewerProvoke(session, now = Date.now()) {
  if (session) session._lastViewerProvokeAt = now;
}

// Evidence sources of _markServerSessionTurnEvidence/_markServerSessionTurnOpen -> ledger kind.
// Anything unlisted renews a lease as plain agent words (never opens a turn on its own).
const EVIDENCE_KIND_BY_SOURCE = Object.freeze({
  'pty-busy-status': EVIDENCE.AGENT_BUSY_LINE,
  'pty-codex-spinner-tick': EVIDENCE.AGENT_BUSY_LINE,
  'pty-resumed': EVIDENCE.AGENT_BUSY_LINE,
  'hook-activity': EVIDENCE.AGENT_TOOL_ACTIVITY,
  'transcript-growth': EVIDENCE.AGENT_TRANSCRIPT_GROWTH,
  'smart-routing-manager-started': EVIDENCE.AGENT_TURN_START,
  'terminal-output': AGENT_OUTPUT,
  'attached-pty-activity': AGENT_OUTPUT,
  'adopted-pty-activity': AGENT_OUTPUT,
  'pty-activity': AGENT_OUTPUT,
});

function evidenceKindForSource(source) {
  const s = String(source || '');
  if (EVIDENCE_KIND_BY_SOURCE[s]) return EVIDENCE_KIND_BY_SOURCE[s];
  if (/busy-status$/.test(s)) return EVIDENCE.AGENT_BUSY_LINE; // '<provider>-busy-status'
  return AGENT_OUTPUT;
}

// Close-side sources of _markServerSessionTurnClosed -> { kind, meta } or null (no ledger record).
// `waiting:<reason>` / `reconcile:<reason>` / `memda-waiting:<reason>` are wait transitions, not closes:
// the ledger treats a blocking wait as closing the running verdict without closing the turn.
// Sources that RAISE a wait through _markServerSessionTurnClosed (they set _waitingForInput* first). Explicit table, not a
// default: an unlisted source is a turn end. The caller's source string is unchanged (diagnostics/tests read it).
const WAIT_SOURCES = Object.freeze({
  'approval-detected': { kind: 'approval' },
  'recovered-prompt-rescue': { kind: 'approval' },
  'plan-decision': { kind: 'plan' },
});

function closeEventForSource(source, { isBlockingWait = () => true } = {}) {
  const s = String(source || '');
  if (Object.prototype.hasOwnProperty.call(WAIT_SOURCES, s)) {
    const { kind } = WAIT_SOURCES[s];
    return { kind: EVIDENCE.AGENT_WAITING, meta: { kind, blocking: !!isBlockingWait(kind) } };
  }
  if (s === 'output-quiet-backstop') return null; // ledger-internal
  if (s === 'memda-turn-finished') return null;
  if (s === 'attached-session-exit' || s === 'session-exit') return { kind: EVIDENCE.PROCESS_EXIT, meta: {} };
  if (s === 'ready-composer' || /ready-composer$/.test(s)) return { kind: EVIDENCE.AGENT_READY_COMPOSER, meta: {} };
  const m = AGENT_WAITING_TOKEN_RE.exec(s);
  if (m) {
    const reason = m[1] || 'input';
    const kind = reason === 'input' || reason === '' ? 'input' : reason;
    return { kind: EVIDENCE.AGENT_WAITING, meta: { kind, blocking: !!isBlockingWait(reason) } };
  }
  return { kind: EVIDENCE.AGENT_TURN_END, meta: {} };
}

// Lazily builds the session's ledger. Returns null for sessions that own no ledger (Memda chat).
function ensureLedger(session, { providerId, recordDiagnostic, onTransition, onBackgroundChange, policy, now = Date.now() } = {}) {
  if (!session || !session.id || session.type === 'memda') return null;
  if (session._statusLedger) return session._statusLedger;
  const ledger = new SessionStatusLedger({
    sessionId: session.id,
    providerId: providerId || '',
    now,
    ...(policy ? { policy } : {}),
    onTransition: (prev, next, event) => {
      session._statusVerdictKey = `${next.status}|${next.reason}`;
      session._statusVerdictRowAt = event && event.at ? event.at : now;
      if (typeof onTransition === 'function') onTransition(prev, next, event);
    },
    onDiagnostic: (kind, payload) => {
      if (typeof recordDiagnostic === 'function') recordDiagnostic(session.id, kind, payload);
    },
    // A background-set change that leaves the verdict key alone (the count moved) still needs its row re-broadcast.
    onBackgroundChange: () => { if (typeof onBackgroundChange === 'function') onBackgroundChange(); },
  });
  session._statusLedger = ledger;
  // A session with no agent provider (plain shell) has no turn lifecycle to be unsure about: it is
  // idle, not "unknown" (unknown is for a live agent CTM has never seen close a turn).
  if (!providerId || providerId === 'shell' || !PROVIDER_STATUS_POLICY[providerId]) {
    ledger.record(EVIDENCE.AGENT_TURN_END, { at: now, source: 'no-agent' });
  }
  return ledger;
}

// Reads the verdict and, when it changed only because time passed (lease expiry, stall) or the
// steady-running row is due, records the same `status-verdict` diagnostic a record() transition would.
// Transition-only: an unchanged verdict writes at most one row per 10 min.
function observeVerdict(session, verdict, now, { recordDiagnostic, onLeftRunning, onChanged } = {}) {
  const key = `${verdict.status}|${verdict.reason}`;
  const prevKey = session._statusVerdictKey;
  if (prevKey === undefined) {
    // First sighting on this ledger: baseline only (the row for the very first state is the create).
    session._statusVerdictKey = key;
    session._statusVerdictRowAt = now;
    return;
  }
  if (prevKey !== key) {
    const [fromStatus, ...fromReason] = prevKey.split('|');
    session._statusVerdictKey = key;
    session._statusVerdictRowAt = now;
    if (typeof recordDiagnostic === 'function') {
      recordDiagnostic(session.id, 'status-verdict', {
        from: fromStatus, fromReason: fromReason.join('|'), to: verdict.status, reason: verdict.reason,
        evidenceAges: verdict.evidenceAges, leaseUntil: verdict.leaseUntil,
        turnSource: verdict.turn ? verdict.turn.source : '', via: 'time',
      });
    }
    if (typeof onChanged === 'function') onChanged(verdict);
    if (fromStatus === 'running' && verdict.status !== 'running' && typeof onLeftRunning === 'function') {
      onLeftRunning(verdict);
    }
    return;
  }
  if (verdict.status === 'running' && now - (session._statusVerdictRowAt || 0) >= STEADY_VERDICT_ROW_MS) {
    session._statusVerdictRowAt = now;
    if (typeof recordDiagnostic === 'function') {
      recordDiagnostic(session.id, 'status-verdict', {
        from: 'running', fromReason: verdict.reason, to: 'running', reason: verdict.reason,
        evidenceAges: verdict.evidenceAges, leaseUntil: verdict.leaseUntil,
        turnSource: verdict.turn ? verdict.turn.source : '', via: 'steady',
      });
    }
  }
}

// Writes the background diagnostics rows (status-background*) the ledger queued since the last drain.
function drainBackgroundDiagnostics(session, ledger, recordDiagnostic) {
  if (!ledger || typeof ledger.drainDiagnostics !== 'function') return 0;
  const rows = ledger.drainDiagnostics();
  if (typeof recordDiagnostic === 'function') for (const row of rows) recordDiagnostic(session && session.id, row.kind, row.payload);
  return rows.length;
}

// Applies one typed status message ({ kind, source, meta } from the telemetry receiver) to a ledger. Every kind
// (including the background snapshot/task kinds) passes its meta through. `sink` ({ session, recordDiagnostic }) is
// optional: with it the background rows the record produced are written now, without it the next verdictFor drains them.
function recordTypedStatus(ledger, typed, at, sink) {
  if (!ledger || !typed || !typed.kind) return null;
  const res = ledger.record(typed.kind, { at, source: typed.source || '', meta: typed.meta || {} });
  if (sink) drainBackgroundDiagnostics(sink.session, ledger, sink.recordDiagnostic);
  return res;
}

// ---- Claude transcript tail: turn boundary (end_turn assistant record | interrupt user record) ----

const TRANSCRIPT_TAIL_BYTES = 64 * 1024;
const TRANSCRIPT_TAIL_MAX_BYTES = 4 * 1024 * 1024;

// Pure: scans a Claude JSONL tail from the end. `found` is true when the window held an assistant/user record (its verdict is
// `boundary`); false when it held none (a huge attachment can fill the whole window), so the caller may widen it.
// Other record types (system, summary, snapshots) are transparent; an unparsable (partial) line is skipped.
function transcriptBoundaryScan(text) {
  const lines = String(text || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let rec = null;
    try { rec = JSON.parse(line); } catch (err) { continue; /* expected: tail read may start/end mid-record */ }
    if (!rec || (rec.type !== 'assistant' && rec.type !== 'user')) continue;
    const msg = rec.message || {};
    if (rec.type === 'assistant') return { boundary: msg.stop_reason === 'end_turn' ? 'end_turn' : '', found: true };
    const content = Array.isArray(msg.content) ? msg.content : [{ type: 'text', text: String(msg.content || '') }];
    const interrupted = content.some(c => c && typeof c.text === 'string' && /^\[Request interrupted by user/.test(c.text));
    return { boundary: interrupted ? 'interrupt' : '', found: true };
  }
  return { boundary: '', found: false };
}

// The boundary implied by the LAST assistant/user record of a Claude JSONL tail, or ''.
function transcriptBoundaryFromTail(text) {
  return transcriptBoundaryScan(text).boundary;
}

// ---- stale-approval-wait decision (see STALE_APPROVAL_WAIT_MS above) ------------------------
// Module scope, not inside createBindings: the bindings factory's own line count is ratcheted
// (lint/file-size-lint.js), so these live beside the other pure helpers and are exposed through
// the bindings object.

// Does this session hold a BLOCKING wait in its fields? The side-effect-free sibling of keepBlockingWait
// (no evaluation is scheduled): reconcile uses it to decide whether an empty-card, long-idle session still
// needs looking at.
function holdsBlockingWait(session, isBlockingReason) {
  if (!session || session.type === 'memda') return false;
  return session._waitingForInput === true
    && typeof isBlockingReason === 'function' && !!isBlockingReason(session._waitingForInputReason);
}

// May reconcile clear this wait as stale? True only for a blocking `approval` wait with no live approval
// record (the caller supplies that evidence — it owns the approver buffer, the hook park store and the
// attention frame) that has been idle past STALE_APPROVAL_WAIT_MS, both by age and by output quiet.
function approvalWaitIsStale(session, { now = Date.now(), sinceOutput = Infinity, hasLiveRecord = false, isBlockingReason } = {}) {
  if (!session || hasLiveRecord) return false;
  if (!holdsBlockingWait(session, isBlockingReason)) return false;
  if (String(session._waitingForInputReason || '').toLowerCase() !== 'approval') return false;
  const waitingAt = Number(session._waitingForInputAt) || 0;
  if (!waitingAt || (now - waitingAt) <= STALE_APPROVAL_WAIT_MS) return false;
  return sinceOutput > STALE_APPROVAL_WAIT_MS;
}

// The "something else still owns this wait" evidence, from the stores reconcile hands over: ANY hit means the
// wait is live — the escalation card, a parked hook approval, a review in flight or a manual-review hold, a
// published attention chip / pending-review row, or a wait the provider hook raised in the fields (its own
// latch clears it at turn end).
function hasLiveApprovalRecord({ prevOwner = '', session = null, park = null, buffer = null, attentionRequestId = '' } = {}) {
  if (prevOwner === 'escalation') return true;
  if (session && session._waitFieldsFromHook === true) return true;
  if (park && typeof park.has === 'function' && park.has(session && session.id)) return true;
  if (buffer && (buffer.reviewing || buffer._workerPending || buffer.manualReview)) return true;
  return !!attentionRequestId;
}

// The one call reconcile makes for the safety net: decide, record the diagnostic naming the evidence, and
// clear through the caller's single clearer (_clearWaitCard). Returns whether it cleared.
function clearStaleApprovalWait(session, { sessionId = session && session.id, now = Date.now(), sinceOutput = Infinity, prevOwner = '', park = null, buffer = null, attentionRequestId = '', clear = null, diagnose = null, isBlockingReason } = {}) {
  if (!approvalWaitIsStale(session, {
    now,
    sinceOutput,
    isBlockingReason,
    hasLiveRecord: hasLiveApprovalRecord({ prevOwner, session, park, buffer, attentionRequestId }),
  })) return false;
  if (typeof diagnose === 'function') {
    diagnose(sessionId, 'wait-stale-cleared', {
      reason: String(session._waitingForInputReason || ''),
      ageMs: Math.max(0, now - (Number(session._waitingForInputAt) || 0)),
      sinceOutputMs: Number.isFinite(sinceOutput) ? sinceOutput : null,
      prevOwner: prevOwner || '',
      evidence: 'no-live-approval-record: no escalation entry, no hook park, no review in flight, no attention request',
      thresholdMs: STALE_APPROVAL_WAIT_MS,
    });
  }
  if (typeof clear === 'function') clear(sessionId, session, 'wait-stale-cleared', prevOwner);
  return true;
}

// Reads a 64 KB tail; while it holds no assistant/user record and does not cover the file, widens 4x up to the cap.
async function readTranscriptBoundary(filePath, fsp) {
  if (!filePath) return { boundary: '', mtimeMs: 0 };
  const fh = await fsp.open(filePath, 'r');
  try {
    const { size, mtimeMs } = await fh.stat();
    let window = TRANSCRIPT_TAIL_BYTES;
    for (;;) {
      const len = Math.min(size, window);
      if (len <= 0) return { boundary: '', mtimeMs };
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, size - len);
      const scan = transcriptBoundaryScan(buf.toString('utf8'));
      if (scan.found || len >= size || window >= TRANSCRIPT_TAIL_MAX_BYTES) return { boundary: scan.boundary, mtimeMs };
      window = Math.min(window * 4, TRANSCRIPT_TAIL_MAX_BYTES);
    }
  } finally {
    await fh.close();
  }
}

// ---- Server bindings -------------------------------------------------------------------------------
// Everything server.js does with a ledger, behind one factory so server.js only carries thin wiring
// (its file-size ceiling is a ratchet). `d` carries the server functions/consts as closures.
// The existing output-quiet backstop constant (CTM_TURN_OUTPUT_QUIET_BACKSTOP_MS, default 10 min) is the
// one stall threshold: it overrides the policy table's stallMs for providers that have a stall clock.
function stallPolicyFor(providerId, stallMs) {
  const base = PROVIDER_STATUS_POLICY[providerId];
  return base && base.stallMs > 0 && stallMs > 0 && stallMs !== base.stallMs ? { ...base, stallMs } : undefined;
}

// The moving-frame agreement key. The classifier's fingerprint of a SHORT card covers the spinner line beside it,
// which repaints with new seconds and token counts, so two reads of one card never agree on it. The key is the card kind plus the
// viewport text with blank lines and status (busy/spinner) lines removed, whitespace collapsed, hashed: stable while a spinner
// repaints around the card, different for a different card or kind. `isStatusLine(line)` is the provider detector's busy-line test.
function movingCardKey({ kind = '', viewportText = '', isStatusLine = null } = {}) {
  let h = 5381;
  const text = String(viewportText || '').split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l && !(typeof isStatusLine === 'function' && isStatusLine(l)))
    .join('\n');
  for (let i = 0; i < text.length; i += 1) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return `${kind}:${text.length}:${h.toString(16)}`;
}

// An OPEN owner question re-surfaces the session to the owner as waiting_input / "waiting:owner_question".
// The LEDGER VERDICT IS UNCHANGED (the turn is still running; nothing else about the verdict moves) — this returns only the
// BOOLEAN, and liveStatus folds it into the one wire-mapping return it already builds, so no new verdict object literal
// appears here (status-verdict-lint). True only when the flag is on, a reader is injected, the verdict is not `exited`
// and the count is > 0; a NON-LIVE session (parked/deferred, verdict idle/unknown) with an open question therefore still
// reports waiting_input — a parked EM with an open question must show Needs You. A reader fault is FAIL OPEN (false) with
// one REPORT diagnostic per distinct error per session.
//
// A PENDING GRANT counts the same way, through the same
// injected bindings object — an EM waiting on the owner's click must read as waiting on the owner, not as idle or running.
// The grant flag is NOT consulted: the gate is the owner-question surface's own, and a grant is its own surface.
function ownerQuestionOverlay(d, session, v) {
  if (v.status === 'exited') return false;
  let open = 0;
  try {
    if (typeof d.ownerQuestionOpenCount === 'function' && ownerQuestionsEnabled()) open += Number(d.ownerQuestionOpenCount(session.id)) || 0;
    if (typeof d.pendingGrantCount === 'function') open += Number(d.pendingGrantCount(session.id)) || 0;
  } catch (err) {
    // REPORT (silent-catch rule): a store fault means "no open question", which is a status row, not a crashed frame.
    const error = err && err.message ? err.message : String(err || '');
    if (error !== session._ownerQuestionOverlayError) {
      session._ownerQuestionOverlayError = error;
      d.recordDiagnostic(session.id, 'owner-question-overlay-failed', { error });
    }
    return false;
  }
  return open > 0;
}

function createBindings(d) {
  // Every verdict status change (record-driven or time-driven) reaches the user-hook bus and, for the memory-pressure
  // banner whose blocker counts (running / awaiting input) are ledger-derived.
  // A verdict change while pressure is not `normal` marks the banner stale; the next heartbeat tick (<= 3 s, so bursts
  // collapse into one send, and no timer to own) flushes it. The broadcast dedupes on its own key; nothing is sent at `normal`.
  let pressureStale = false;
  const flushPressureBanner = () => {
    if (!pressureStale) return;
    pressureStale = false;
    if (d.pressureLevel() !== 'normal') d.broadcastPressure();
  };
  const refreshPressureBanner = () => { if (typeof d.pressureLevel === 'function' && d.pressureLevel() !== 'normal') pressureStale = true; };
  const fanOut = (id, status) => {
    if (typeof d.onVerdictStatus === 'function') d.onVerdictStatus(id, status);
    refreshPressureBanner();
  };

  // Persists the hook-declared background set so an adopted PTY keeps it across a CTM restart (status-background-store).
  // Also written after a lease renewal under the BG_RENEW_PERSIST_MS throttle.
  function persistBackground(session, ledger) {
    const store = d.backgroundStore;
    if (!store) return;
    const pid = Number(typeof d.pidOf === 'function' ? d.pidOf(session) : 0) || 0;
    if (!pid) return;
    ledger.backgroundPersistedAt = Date.now();
    const snap = ledger.backgroundSnapshot(Date.now());
    const done = snap.entries.length === 0 ? store.remove(session.id) : store.write(session.id, { v: 1, pid, ...snap });
    Promise.resolve(done).then((res) => {
      if (res && res.ok === false) d.recordDiagnostic(session.id, 'status-background-persist-failed', { error: res.error });
    });
  }

  // Drains the ledger's background diagnostics; a set change (rows drained) is persisted. Returns the rows drained.
  // The ledger's own drainDiagnostics is wrapped (ledgerFor) so the hook path, which drains inside recordTypedStatus, persists too.
  function drainBg(session, ledger) {
    return drainBackgroundDiagnostics(session, ledger, d.recordDiagnostic);
  }

  // First ledger of this session in this CTM process: apply the stored set only to the same adopted agent process.
  function restoreBackground(session, ledger) {
    const store = d.backgroundStore;
    const skip = (reason, extra) => d.recordDiagnostic(session.id, 'status-background-restore-skipped', { reason, ...extra });
    return Promise.resolve(store.read(session.id)).then((rec) => {
      if (!rec || session._statusLedger !== ledger) return;
      const adopted = typeof d.isAdopted === 'function' && d.isAdopted(session) === true;
      const pid = Number(typeof d.pidOf === 'function' ? d.pidOf(session) : 0);
      const reason = rec.v !== 1 ? 'version' : !adopted ? 'not-adopted' : rec.pid !== pid ? 'pid-mismatch' : '';
      if (reason) { store.remove(session.id); skip(reason); return; }
      const now = Date.now();
      const n = ledger.restoreBackground(rec, now);
      if (n > 0) {
        d.recordDiagnostic(session.id, 'status-background-restored', { count: n, ageMs: Math.max(0, now - rec.observedAt) });
        drainBg(session, ledger);
        d.markHeartbeatDirty(session);
        return;
      }
      if (ledger.background.size === 0) store.remove(session.id);
      skip('nothing-live');
    }, (err) => {
      if (session._statusLedger === ledger) skip('unreadable', { error: err && err.message ? err.message : String(err || '') });
    }).catch((err) => {
      skip('failed', { error: err && err.message ? err.message : String(err || '') });
    });
  }

  function ledgerFor(session) {
    const had = !!(session && session._statusLedger);
    const ledger = ensureLedger(session, {
      providerId: d.providerIdForSession(session),
      policy: stallPolicyFor(d.providerIdForSession(session), d.stallDefaultMs()),
      recordDiagnostic: d.recordDiagnostic,
      onBackgroundChange: () => d.markHeartbeatDirty(session),
      onTransition: (prev, next) => {
        d.markHeartbeatDirty(session);
        if (prev.status === 'running' && next.status !== 'running') d.wakeQueue(session.id, `status:${next.reason}`);
        // The bus is the user-hook fan-out: one call per record-driven transition.
        if (prev.status !== next.status) fanOut(session.id, next.status);
      },
    });
    if (ledger && !had && d.backgroundStore) {
      const drain = ledger.drainDiagnostics.bind(ledger);
      ledger.drainDiagnostics = () => {
        const rows = drain();
        if (rows.length) persistBackground(session, ledger);
        return rows;
      };
      // The Codex rollout baseline scan waits on this promise so "restore, then apply the log tail" is the order.
      const restoring = restoreBackground(session, ledger);
      session._statusBgRestoring = restoring;
      const settled = () => { if (session._statusBgRestoring === restoring) session._statusBgRestoring = null; };
      restoring.then(settled, settled);
    }
    return ledger;
  }

  // Reads the verdict; a verdict that moved only because time passed is recorded here (lease expiry, stall).
  function verdictFor(session, now = Date.now()) {
    const ledger = ledgerFor(session);
    if (!ledger) return null;
    const v = ledger.verdict(now);
    if (drainBg(session, ledger)) d.markHeartbeatDirty(session);
    observeVerdict(session, v, now, {
      recordDiagnostic: d.recordDiagnostic,
      onLeftRunning: () => { d.wakeQueue(session.id, 'status-lease-expired'); }, // dirtying is timeDrivenTick's job
      onChanged: (next) => fanOut(session.id, next.status), // time-driven transition (lease expiry, stall)
    });
    return v;
  }

  function recordEvidence(session, kind, at, source, meta) {
    if (!kind) return null;
    if (kind === EVIDENCE.AGENT_WAITING && session && session._waitClearedAt && at - session._waitClearedAt <= WAIT_RERAISE_WINDOW_MS) {
      d.recordDiagnostic(session.id, 'status-wait-reraised', { sinceClearMs: Math.max(0, at - session._waitClearedAt), clearSource: session._waitClearedSource || '' });
      session._waitClearedAt = 0;
    }
    if (kind === EVIDENCE.PROCESS_EXIT) cancelWaitEvaluations(session); // PTY exit: no scheduled evaluation outlives the process
    const ledger = ledgerFor(session);
    const res = ledger ? ledger.record(kind, { at, source: source || '', meta: meta || {} }) : null;
    if (ledger) drainBg(session, ledger);
    // A crashed/deferred placeholder keeps its session object for the later resume; its exit was just fanned out, so the
    // spent ledger goes with it (a fresh one starts `unknown` on resume) instead of pinning `exited` or a dead wait.
    if (kind === EVIDENCE.PROCESS_EXIT && session._restoreDeferred === true) {
      if (session._waitingForInput && typeof d.clearWaitFields === 'function') d.clearWaitFields(session); // A dead placeholder holds no wait (banner, restart guard)
      session._statusLedger = null; session._statusVerdictKey = undefined; session._statusTickKey = undefined;
    }
    return res;
  }

  // The ONE PTY-chunk feed. A busy line was already recorded by the busy-status evidence path
  // (same provenance gates), so it is not re-recorded here.
  function recordPtyChunk(session, rawChunk, o = {}) {
    if (!session || !session.id || !ledgerFor(session)) return;
    const now = o.now || Date.now();
    const result = classifyPtyChunk({
      detector: d.detectorFor(session),
      chunk: rawChunk,
      waitingForInput: !!o.waitingForInput,
      uiRefreshSuppressed: !!(o.suppressedUiRefreshChunk || o.restoreActivitySuppressed),
      inputEchoSuppressed: !!o.suppressedInputEchoChunk,
      mouseProvoked: d.mouseProvoked(session, now),
      viewerProvoked: viewerProvoked(session, now),
    });
    // Agent output (words or a busy line) while a blocking wait is held asks for an evaluation of the screen.
    if (result.kind === AGENT_OUTPUT || result.kind === EVIDENCE.AGENT_BUSY_LINE) keepBlockingWait(session);
    if (!result.kind || result.kind === EVIDENCE.AGENT_BUSY_LINE) return;
    // A ready-composer shape in a raw chunk may be a partial paint: it never closes. The only close recorder
    // is the viewport idle path (checkIdleNotify 'finished').
    if (result.kind === EVIDENCE.AGENT_READY_COMPOSER) return;
    ledgerFor(session).record(result.kind, { at: now, source: 'pty' });
  }

  // The timer only wakes to look. The ledger decides `stalled` from agent-class evidence; this side
  // surfaces it (diagnostic, heartbeat, auto-nudge) and re-arms until the verdict moves.
  function fireStallBackstop(session, now) {
    const v = verdictFor(session, now);
    if (!v) return;
    if (v.status === 'stalled') {
      if (!session._turnStalledAt) {
        session._turnStalledAt = now;
        session._turnStallAutoNudged = false;
        d.recordDiagnostic(session.id, 'turn-stalled', {
          quietMs: v.evidenceAges.agentEvidence,
          evidenceAges: v.evidenceAges,
          turnOpenMs: Math.max(0, now - Number(v.turn ? v.turn.startedAt : now)),
        });
        d.markHeartbeatDirty(session);
        d.broadcastList();
      }
      if (!d.maybeAutoNudge(session, now) && !session._turnStallAutoNudged) d.scheduleBackstop(session, d.stallDefaultMs());
      return;
    }
    if (v.turn && v.turn.open && v.turn.authoritative) {
      const last = Math.max(v.turn.startedAt, v.lastAgentEvidenceAt);
      d.scheduleBackstop(session, session._statusLedger.policy.stallMs - (now - last));
    }
  }

  // Every 3rd heartbeat (every one while interrupting), while the ledger reads running, look at the Claude transcript tail: an end_turn
  // assistant record or an interrupt user record is a turn boundary (covers Esc, which fires no Stop).
  function observeTranscriptBoundary(session, transcriptPath, now) {
    if (!transcriptPath || !session || !session.id) return;
    session._transcriptBoundaryTick = (session._transcriptBoundaryTick || 0) + 1;
    if (session._transcriptBoundaryReading) return;
    const v = verdictFor(session, now);
    // The display turn can read idle while the provider's own turn is still open (a false ready-composer). Keep reading
    // the tail then, so an end_turn/interrupt still closes providerTurn.
    if (!v || !(v.status === 'running' || (v.providerTurn && v.providerTurn.open))) return;
    // An interrupting turn (Esc seen, no close yet) reads the boundary on every visit; otherwise every 3rd.
    if (!(v.turn && v.turn.interrupting) && session._transcriptBoundaryTick % 3 !== 0) return;
    session._transcriptBoundaryReading = true;
    readTranscriptBoundary(transcriptPath, d.fsp)
      .then(({ boundary, mtimeMs }) => {
        // An end_turn left from the PREVIOUS turn must not close a turn opened after the file was last written.
        const openedAt = v.turn ? v.turn.startedAt : (v.providerTurn ? v.providerTurn.startedAt : 0);
        if (!boundary || !(mtimeMs >= openedAt)) return;
        recordEvidence(session, EVIDENCE.AGENT_TRANSCRIPT_BOUNDARY, Date.now(), 'transcript-boundary', { kind: boundary });
        // The turn just ended (end_turn/interrupt). A blocking wait raised during it — the
        // shadow approver's detection-time wait, or any other raiser — was justified by a prompt
        // that belonged to THIS turn; a turn that ended must ask the wait be re-evaluated. The hook
        // only ASKS: reconcile (the single raiser/clearer) decides, and a scheduled `reason`
        // bypasses both the stale-idle skip and the moving-no-card skip.
        if (TURN_END_BOUNDARIES.has(boundary) && session._waitingForInput
            && typeof d.isBlockingWaitReason === 'function' && d.isBlockingWaitReason(session._waitingForInputReason)) {
          scheduleWaitEvaluation(session, 'turn-end');
        }
      })
      .catch((err) => {
        d.recordDiagnostic(session.id, 'transcript-boundary-read-failed', { error: err && err.message ? err.message : String(err || '') });
      })
      .finally(() => { session._transcriptBoundaryReading = false; });
  }

  // Claude appends bookkeeping records (stop_hook_summary, turn_duration, last-prompt, titles) after the final end_turn, so growth
  // seen with NO turn open is work only when the tail does not end on a turn boundary. One read in flight per session; a growth that
  // arrives meanwhile is re-checked once afterwards (latest `at`). Unknown (no path, read failed) is not bookkeeping: it records.
  function observeTranscriptGrowth(session, transcriptPath, at) {
    const ledger = session && session.id ? ledgerFor(session) : null;
    if (!ledger) return;
    const record = (when) => recordEvidence(session, EVIDENCE.AGENT_TRANSCRIPT_GROWTH, when, 'transcript-growth');
    const v = verdictFor(session, at);
    if ((v && v.turnOpen) || !transcriptPath) { record(at); return; }
    if (session._transcriptGrowthReading) { session._transcriptGrowthPendingAt = Math.max(session._transcriptGrowthPendingAt || 0, at); return; }
    session._transcriptGrowthReading = true;
    readTranscriptBoundary(transcriptPath, d.fsp)
      .then(({ boundary }) => {
        if (!boundary) { record(at); return; }
        if (ledger.closeAt !== session._growthIgnoredCloseAt) {
          d.recordDiagnostic(session.id, 'status-transcript-growth-ignored', { boundary, sinceCloseMs: Math.max(0, at - ledger.closeAt) });
          session._growthIgnoredCloseAt = ledger.closeAt;
        }
      })
      .catch((err) => {
        record(at);
        d.recordDiagnostic(session.id, 'transcript-growth-read-failed', { error: err && err.message ? err.message : String(err || '') });
      })
      .finally(() => {
        session._transcriptGrowthReading = false;
        const pending = session._transcriptGrowthPendingAt;
        session._transcriptGrowthPendingAt = 0;
        if (pending) observeTranscriptGrowth(session, transcriptPath, pending);
      });
  }

  // Codex declares a command left running in the background in its rollout log (start: a tool output naming the
  // unified-exec session id; end: item_completed CommandExecution). The log's new complete lines are read incrementally per
  // heartbeat and applied as ledger background adds/removes. The first scan of a log (or of a replaced file) is a BASELINE: it
  // reads only the tail, applies REMOVE ops only (a tail add may belong to an earlier Codex process that died with no end
  // record) and fills the ended-id set; after a CTM restart the entries come from the restart store, so the baseline waits for
  // that restore and the tail then removes what ended meanwhile. Adds are applied from INCREMENT scans only, and an add whose
  // id already ended is ignored (Codex writes the end record before the output record of a fast command). One read in flight
  // per session; a call that arrives meanwhile is kept (latest) and run once afterwards.
  function observeCodexRollout(session, rolloutPath, prevSize, size, at) {
    if (typeof prevSize === 'number' && size > prevSize) recordEvidence(session, EVIDENCE.AGENT_TRANSCRIPT_GROWTH, at, 'codex-rollout');
    if (!session || !session.id || !rolloutPath) return;
    const ledger = ledgerFor(session);
    if (!ledger) return;
    scanCodexRollout(session, ledger, { rolloutPath, size, at });
  }

  function scanCodexRollout(session, ledger, req) {
    if (session._codexBgReading) { session._codexBgPending = req; return; }
    const { rolloutPath, size, at } = req;
    const state = session._codexBgScan;
    const baseline = !state || state.path !== rolloutPath || size < state.offset;
    let start;
    let dropFirst = false;
    if (baseline) {
      start = Math.max(0, size - codexRollout.BASELINE_TAIL_BYTES);
      dropFirst = start > 0;
    } else if (size > state.offset) {
      start = state.offset;
      if (size - start > codexRollout.MAX_READ_BYTES) {
        start = size - codexRollout.MAX_READ_BYTES;
        dropFirst = true;
        d.recordDiagnostic(session.id, 'codex-rollout-scan-skipped', { bytes: start - state.offset });
      }
    } else {
      return;
    }
    session._codexBgReading = true;
    const gate = baseline && session._statusBgRestoring ? session._statusBgRestoring : null;
    const read = () => codexRollout.readAppended(rolloutPath, start, size, d.readTranscriptRange || readTranscriptRange);
    (gate ? gate.then(read, read) : read())
      .then(({ text, consumed }) => {
        if (session._statusLedger !== ledger || session._codexBgScan !== state) return;
        let body = text;
        if (dropFirst) { const nl = body.indexOf('\n'); body = nl < 0 ? '' : body.slice(nl + 1); }
        const ended = baseline ? new Set() : (state.ended || new Set());
        let applied = 0;
        for (const { op, sessionId } of codexRollout.scanRolloutText(body)) {
          if (op === 'remove') { ended.delete(sessionId); ended.add(sessionId); } else if (baseline || ended.has(sessionId)) continue;
          recordEvidence(session, EVIDENCE.AGENT_BACKGROUND_TASK, at, 'codex-rollout', { op, id: `codex-exec:${sessionId}`, type: 'terminal', label: '', source: 'rollout' });
          applied += 1;
        }
        // In-flight tool calls from the SAME body text (no second read). The first scan of a rollout is a
        // baseline: only an unmatched, recent open with no turn boundary after it is in flight. Increment scans
        // apply every op in file order.
        const toolOps = baseline ? codexToolCalls.baselineOpenCalls(body, { now: at }) : codexToolCalls.scanToolCallText(body);
        for (const o of toolOps) {
          const meta = o.op === 'tool-open' ? { op: 'open', callId: o.callId, name: o.name }
            : o.op === 'tool-close' ? { op: 'close', callId: o.callId }
            : { op: 'clear', reason: o.op };
          recordEvidence(session, EVIDENCE.AGENT_TOOL_CALL, o.at || at, 'codex-rollout', meta);
        }
        if (toolOps.length) applied += toolOps.length;
        while (ended.size > CODEX_ENDED_IDS_MAX) ended.delete(ended.values().next().value);
        session._codexBgScan = { path: rolloutPath, offset: start + consumed, ended };
        session._codexBgScanError = '';
        if (applied) d.markHeartbeatDirty(session);
      })
      .catch((err) => {
        const error = err && err.message ? err.message : String(err || '');
        if (error !== session._codexBgScanError) {
          session._codexBgScanError = error;
          d.recordDiagnostic(session.id, 'codex-rollout-scan-failed', { error });
        }
      })
      .finally(() => {
        session._codexBgReading = false;
        const pending = session._codexBgPending;
        session._codexBgPending = null;
        if (pending && session._statusLedger) scanCodexRollout(session, session._statusLedger, pending);
      });
  }

  // Instrument: the server's wait fields and the ledger verdict disagree about "waiting" for > 5 s. One diagnostic per
  // episode (transition-only, like observeVerdict); it never changes the verdict.
  function observeWaitParity(session, v, now) {
    if (!session || !v || session.type === 'memda') return;
    const fields = !!session._waitingForInput;
    // The waiting-input-leak-veto branch is an intentional field-only wait (an unconfirmed pattern match).
    if (fields && session._waitingForInputLiveConfirmed === false && v.status !== 'needs_you') { session._waitParitySince = 0; session._waitParityReported = false; return; }
    if (fields === (v.status === 'needs_you')) { session._waitParitySince = 0; session._waitParityReported = false; return; }
    if (!session._waitParitySince) session._waitParitySince = now;
    const ageMs = now - session._waitParitySince;
    if (ageMs <= WAIT_PARITY_GRACE_MS || session._waitParityReported) return;
    session._waitParityReported = true;
    d.recordDiagnostic(session.id, 'status-wait-parity', {
      fields, fieldsReason: session._waitingForInputReason || '', verdict: v.status, verdictReason: v.reason, ageMs,
    });
  }

  // The ledger verdict as the status-string shape every consumer already reads: needs_you keeps its legacy
  // name waiting_input; resume and not-yet-resumed tabs are server decisions (restore runtime); a non-live
  // PTY with nothing running has no status row (unchanged from the legacy spine).
  function liveStatus(session, v, now) {
    observeWaitParity(session, v, now);
    if (d.restoreStarting(session, now)) return sessionVerdict('resuming', 'restore:starting', { tail: { verdict: v } });
    if (session._restoreDeferred === true && v.status !== 'needs_you') return sessionVerdict('idle', 'restore:deferred', { tail: { verdict: v } });
    const owed = ownerQuestionOverlay(d, session, v);
    if (!owed && !d.isLiveTerminal(session) && ['idle', 'unknown', 'exited'].includes(v.status)) return { status: '', reason: '' };
    return { status: (owed || v.status === 'needs_you') ? 'waiting_input' : v.status, reason: owed ? 'waiting:owner_question' : v.reason, verdict: v };
  }

  // A wait was just cleared (the caller's own gate decided): clear the ledger wait too, or it outlives the banner for up to
  // waitingInputStaleMs. Call BEFORE zeroing the fields. Acts when the fields are set OR the ledger holds a wait (a
  // hook-raised wait); a no-op when neither exists.
  function recordWaitCleared(session, source) {
    if (!session) return null;
    if (!session._waitingForInput && !(session._statusLedger && session._statusLedger.wait)) return null;
    // A cleared wait whose card is still on screen must be re-raised by the next settled frame, so the
    // fingerprint the reconcile path compares against goes with it.
    const now = Date.now();
    session._waitClearedAt = now;
    session._waitFieldsFromHook = false; // Whichever path zeroed the fields, the hook no longer owns them
    session._waitClearedSource = source || '';
    if (typeof d.dropWaitFingerprint === 'function') d.dropWaitFingerprint(session);
    return recordEvidence(session, EVIDENCE.AGENT_WAIT_CLEARED, now, source);
  }

  // The Claude Notification permission_prompt hook raised a blocking ledger wait; the server's wait fields must say
  // the same or `_inputMayResolveWaiting`, the auto-approver and the clear paths never see it (one owner). Fields the hook
  // raised end with the turn (a new start or a Stop), like the ledger wait does. Call after the typed evidence is recorded.
  function syncWaitFields(session, typed, at) {
    if (!session || session.type === 'memda' || !typed) return false;
    if (typed.kind === EVIDENCE.AGENT_WAITING && typed.meta && typed.meta.blocking) {
      if (session._waitingForInput) return false;
      session._waitingForInput = true;
      session._waitingForInputReason = 'approval';
      session._waitingForInputMessage = String(typed.meta.message || '');
      session._waitingForInputAt = at;
      session._lastBusyStatusSource = 'waiting:approval';
      session._lastNonResolvingWaitingInputAt = 0;
      session._lastWaitingResolveInputAt = 0;
      session._waitFieldsFromHook = true;
      return true;
    }
    if ((typed.kind === EVIDENCE.AGENT_TURN_START || typed.kind === EVIDENCE.AGENT_TURN_END || typed.kind === EVIDENCE.AGENT_WAIT_CLEARED) && session._waitFieldsFromHook) {
      session._waitFieldsFromHook = false;
      if (!session._waitingForInput) return false;
      d.clearWaitFields(session); // the server's own clearer (records the ledger clear, drops the fingerprint, zeroes the fields)
      return true;
    }
    return false;
  }

  // A session whose provider reads a composer input wait as Idle. The idle path then records the wait for the ledger
  // (which turns it into a ready composer) but sets no server wait fields, so status-wait-parity has nothing to compare.
  function inputWaitIsIdle(session) {
    const ledger = ledgerFor(session);
    return !!(ledger && ledger.policy.inputWaitIsIdle);
  }

  // The first hook event of a session earns it authority for the rest of its life. Returns true only on the
  // call that changed the policy, so a hook stream marks the projection dirty once.
  function markHookObserved(session) {
    const ledger = ledgerFor(session);
    if (!ledger || ledger.policy.authoritative || !ledger.policy.authoritativeWhenObserved) return false;
    ledger.setAuthoritative(true);
    d.markHeartbeatDirty(session);
    return true;
  }

  // May a ready-composer sighting close this session's ledger turn (or resolve `unknown`)? Gated on the ledger, not
  // the legacy _activeTurnOpen field. Never while a wait is set. A viewer-provoked sighting is honest only for an
  // `unknown` ledger with no busy line in the same frame.
  function composerState(session, now, busyInFrame) {
    if (!session || session._waitingForInput) return 'no';
    const ledger = ledgerFor(session);
    if (!ledger) return 'no';
    // The TUI keeps the composer painted mid-call, so a sighting must not close the turn (nor re-arm the
    // age retry) while a tool call is in flight and nothing has interrupted it.
    if (ledger.toolCallsInFlight(now) > 0 && !ledger.toolCallsInterrupting) return 'no';
    const v = verdictFor(session, now);
    const unknown = v.status === 'unknown';
    if (!unknown && !(v.turn && v.turn.open)) return 'no';
    if (viewerProvoked(session, now) && !(unknown && !busyInFrame)) return 'no';
    return ledger.composerCloses(now) ? 'yes' : 'age';
  }
  const composerMayClose = (session, now, busyInFrame) => composerState(session, now, busyInFrame) === 'yes';

  // When a composer sighting was rejected ONLY by the age rule, the ms until the turn is old enough (0 otherwise):
  // the caller re-arms the idle timer, since nothing else would look again.
  function composerRetryMs(session, now, busyInFrame) {
    if (composerState(session, now, busyInFrame) !== 'age') return 0;
    const t = session._statusLedger.turn;
    return Math.max(250, session._statusLedger.policy.submitLeaseMs - (now - t.startedAt) + 250);
  }

  // ---- Wait evaluation scheduler ----
  // A hint (bell, approval-shaped output, output while a blocking wait is held) is a trigger, never a verdict: it asks for an
  // evaluation of ONE session's screen, and only reconcileSessionWaitState (behind d.evaluateWait) raises or clears. Per session:
  // a lead evaluation (moving:true) at once when the last one is >= 1 s old, else at last + 1 s; a trail evaluation (settled)
  // pushed to hint + quiet window + 100 ms by every hint; and one follow-up timer for confirm (+500 ms) and read retry (+1 s).
  // Across sessions at most 4 evaluations run; the rest wait in arrival order, one queue slot per session (a second hint for a
  // queued session is dropped: the queued evaluation reads the same live screen).
  const nowOf = () => (typeof d.nowMs === 'function' ? d.nowMs() : Date.now());
  const setTimer = typeof d.setTimer === 'function' ? d.setTimer : (fn, ms) => { const t = setTimeout(fn, ms); /* deadline-exempt: the wait evaluation scheduler's debounce and follow-up timer (lead gap 1 s, trail quiet window + 100 ms, confirm 500 ms, read retry 1 s, 3 reads at most), unref'd, cleared by cancelWaitEvaluations on PTY exit and session delete; not a recovery/activation deadline */ if (t && t.unref) t.unref(); return t; };
  const clearTimer = typeof d.clearTimer === 'function' ? d.clearTimer : clearTimeout;
  const quietMs = () => (typeof d.reconcileQuietMs === 'function' ? Number(d.reconcileQuietMs()) : 1200);
  let waitEvalInFlight = 0;
  const waitEvalQueue = [];

  const waitEvalState = (session) => (session._waitEval || (session._waitEval = {
    lead: null, trail: null, trailDue: 0, follow: null, followDue: 0, followMoving: true, lastAt: 0, queued: false, running: false, failedReads: 0,
  }));

  function cancelWaitEvaluations(session) {
    const t = session && session._waitEval;
    if (!t) return;
    for (const k of ['lead', 'trail', 'follow']) { if (t[k]) clearTimer(t[k]); t[k] = null; }
    t.trailDue = 0; t.followDue = 0; t.failedReads = 0;
    if (t.queued) { const i = waitEvalQueue.findIndex((e) => e.session === session); if (i >= 0) waitEvalQueue.splice(i, 1); t.queued = false; }
    t.cancelled = (t.cancelled || 0) + 1; // an evaluation already reading its screen drops its result
  }

  function pumpWaitEvals() {
    while (waitEvalInFlight < WAIT_EVAL_MAX_IN_FLIGHT && waitEvalQueue.length) {
      const e = waitEvalQueue.shift();
      const t = waitEvalState(e.session);
      t.queued = false;
      startWaitEval(e.session, e.moving, e.reason);
    }
  }

  function admitWaitEval(session, moving, reason) {
    const t = waitEvalState(session);
    if (t.queued) return;
    if (t.running || waitEvalInFlight >= WAIT_EVAL_MAX_IN_FLIGHT) {
      if (t.running && WAIT_EVAL_FOLLOW_REASONS.has(reason)) armFollow(session, reason, WAIT_EVAL_CONFIRM_MS, moving); // one read at a time per session
      else if (!t.running) { t.queued = true; waitEvalQueue.push({ session, moving, reason }); }
      return;
    }
    startWaitEval(session, moving, reason);
  }

  function waitEvalOwnerIsCurrent(session) {
    return !!session && !session._exited && !session._intentionalKill
      && (typeof d.getSession !== 'function' || d.getSession(session.id) === session);
  }

  // A consumer awaiting the read must revalidate in its own continuation too.
  function currentWaitViewport(session, observation) {
    return waitEvalOwnerIsCurrent(session) ? observation : { read: 'obsolete', branch: 'owner-changed' };
  }

  // Keep the asynchronous screen read and its owner fence together: an old
  // caller must neither read a replacement nor publish its predecessor's frame.
  async function readWaitViewport(session, readViewport, expectedSession) {
    const obsolete = () => (expectedSession && expectedSession !== session) || !waitEvalOwnerIsCurrent(session);
    if (obsolete()) return { read: 'obsolete', branch: 'owner-changed' };
    let text;
    try { text = await readViewport(session.id); }
    catch { return { read: 'failed', branch: 'read-failed' }; } // The existing scheduler bounds failed-read recovery.
    const observation = currentWaitViewport(session, { read: 'ok', text });
    if (observation.read !== 'ok') return observation;
    return !text || !text.trim() ? { read: 'failed', branch: 'empty-viewport' } : observation;
  }

  function startWaitEval(session, moving, reason) {
    const t = waitEvalState(session);
    if (!waitEvalOwnerIsCurrent(session)) return;
    t.running = true;
    t.lastAt = nowOf();
    waitEvalInFlight += 1;
    const generation = t.cancelled || 0;
    let evaluated;
    try { evaluated = Promise.resolve(d.evaluateWait(session.id, { moving, reason, expectedSession: session })); } catch (err) { evaluated = Promise.reject(err); }
    evaluated.then((res) => res, (err) => {
      d.recordDiagnostic(session.id, 'wait-eval-error', { reason, error: err && err.message ? err.message : String(err || '') });
      return { read: 'failed' };
    }).then((res) => {
      waitEvalInFlight -= 1;
      t.running = false;
      if (generation === (t.cancelled || 0) && waitEvalOwnerIsCurrent(session)) afterWaitEval(session, t, res, moving);
      pumpWaitEvals();
    });
  }

  // A read that failed is retried 1 s later; the third failed read in a row records one diagnostic and stops.
  function afterWaitEval(session, t, res, moving) {
    if (!res || res.read !== 'failed') { t.failedReads = 0; return; }
    t.failedReads += 1;
    if (t.failedReads >= WAIT_EVAL_READ_RETRIES) {
      cancelWaitEvaluations(session); // A pending trail/follow belongs to the exhausted observation too.
      d.recordDiagnostic(session.id, 'wait-eval-read-failed', { reads: WAIT_EVAL_READ_RETRIES });
      return;
    }
    armFollow(session, 'read-retry', WAIT_EVAL_READ_RETRY_MS, moving);
  }

  function armFollow(session, reason, delayMs, moving) {
    const t = waitEvalState(session);
    const due = nowOf() + delayMs;
    if (t.follow && t.followDue <= due) return; // the earlier follow-up already covers it
    if (t.follow) clearTimer(t.follow);
    t.followDue = due;
    t.followMoving = moving;
    t.follow = setTimer(() => { t.follow = null; t.followDue = 0; admitWaitEval(session, t.followMoving, reason); }, delayMs);
  }

  function scheduleWaitEvaluation(session, reason) {
    if (!session || !session.id || session.type === 'memda' || session._exited) return;
    const now = nowOf();
    // A CTM-provoked repaint is not the agent asking, so it starts no LEAD (moving-frame) read; the settled TRAIL read still runs (level-based:
    // a card painted while the user attaches or resizes must not fall back to the 5 s idle timer).
    const provoked = !WAIT_EVAL_FOLLOW_REASONS.has(reason) && viewerProvoked(session, now);
    const t = waitEvalState(session);
    if (reason === 'confirm') { armFollow(session, 'confirm', WAIT_EVAL_CONFIRM_MS, true); return; }
    if (reason === 'read-retry') { armFollow(session, 'read-retry', WAIT_EVAL_READ_RETRY_MS, true); return; }
    // Trail: debounced to the latest hint; re-armed lazily so a chunk storm costs one timestamp write, not a timer per chunk.
    t.trailDue = now + quietMs() + WAIT_EVAL_TRAIL_PAD_MS;
    if (!t.trail) {
      const fire = () => {
        const left = t.trailDue - nowOf();
        if (left > 0) { t.trail = setTimer(fire, left); return; }
        t.trail = null; t.trailDue = 0;
        admitWaitEval(session, false, reason);
      };
      t.trail = setTimer(fire, t.trailDue - now);
    }
    // Lead: one per second per session.
    if (provoked || t.lead) return;
    const wait = Math.max(0, t.lastAt + WAIT_EVAL_LEAD_MIN_GAP_MS - now);
    if (wait === 0) { admitWaitEval(session, true, reason); return; }
    t.lead = setTimer(() => { t.lead = null; admitWaitEval(session, true, reason); }, wait);
  }

  // Adoption has no output edge: the surviving host may already be blocked at a
  // complete prompt. Observe its live screen without inventing PTY activity.
  function observeAdoptedTerminal(session) {
    if (!session || !session.id || session.type === 'memda'
        || session.ptyProcess?._adopted !== true
        || typeof d.getSession !== 'function' || !waitEvalOwnerIsCurrent(session)
        || !d.isLiveTerminal(session)) return false;
    d.recordDiagnostic(session.id, 'adopted-terminal-observation-scheduled', { reason: 'adopted' });
    scheduleWaitEvaluation(session, 'adopted');
    return true;
  }

  // The screen is the arbiter of a BLOCKING wait. A busy chunk or plain agent output never clears one; it asks for an
  // evaluation of that session (scheduled: it bypasses the quiet gate and the load-shed selection). Returns true when the
  // caller must keep the wait (fields, ledger wait, fingerprint). Non-blocking `input` waits return false and clear as before.
  function keepBlockingWait(session) {
    if (!session || session.type === 'memda') return false;
    const w = session._statusLedger && session._statusLedger.wait;
    const fields = session._waitingForInput === true;
    if (!((fields && d.isBlockingWaitReason(session._waitingForInputReason)) || (w && w.blocking) || (fields && session._waitFieldsFromHook))) return false;
    scheduleWaitEvaluation(session, 'wait-held-output');
    return true;
  }

  // On a frame that is still moving, a card counts as gone only after two consecutive evaluations >= 500 ms apart
  // (a torn frame must not clear). `gone` is this evaluation's verdict; returns whether to clear now.
  function cardGoneTwice(session, gone, now) {
    if (!gone) { session._cardAbsentAt = 0; return false; }
    if (!session._cardAbsentAt) { session._cardAbsentAt = now; return false; }
    if (now - session._cardAbsentAt < WAIT_EVAL_CONFIRM_MS) return false;
    session._cardAbsentAt = 0;
    return true;
  }

  // The key of the card on `viewportText`: the provider detector's busy-line test drops the spinner; without a detector the generic
  // spinner shape (Claude's) does.
  function cardKeyFor(session, kind, viewportText) {
    const det = d.detectorFor(session);
    const test = det && typeof det.detectActivelyGenerating === 'function' ? det.detectActivelyGenerating : getStateDetector('claude-code').detectActivelyGenerating;
    return movingCardKey({ kind, viewportText, isStatusLine: (line) => { try { return !!test(line); } catch { return false; /* expected: detector cannot read a lone line */ } } });
  }

  // The symmetric raise rule. On a frame that is still moving, a card raises only when the SAME card key (movingCardKey, not the
  // classifier fingerprint: a repainting spinner changes that) was seen by the previous evaluation >= 500 ms earlier. A different key
  // restarts the count; '' / null (no card seen) resets it. The count is left standing after a true (the raise block resets it with
  // '') so an intent hold cannot lose it.
  function cardSeenTwice(session, key, now) {
    if (!key) { session._cardSeenFp = ''; session._cardSeenAt = 0; return false; }
    if (session._cardSeenFp !== key) { session._cardSeenFp = key; session._cardSeenAt = now; return false; }
    return now - session._cardSeenAt >= WAIT_EVAL_CONFIRM_MS;
  }

  // Per-heartbeat evidence with no PTY/hook event to ride: a self-scheduled /loop wake keeps the session
  // probable-running (the reason keeps 'looping:scheduled-wake' so the Looping badge still derives).
  function tick(session, now) {
    if (!session || session.type === 'memda') return;
    if (d.hasPendingWake(session, now)) recordEvidence(session, EVIDENCE.AGENT_BACKGROUND_WORK, now, 'looping:scheduled-wake');
  }

  // The ONE write site of process evidence. `sample` = { cpuTimeDeltaMs, sampledAt } from the resource
  // sampler (full sweep or the fast cpu tick). Agent sessions only (a plain shell has no turn lifecycle).
  // Process evidence never closes a turn; it can end a stall, so a cleared stall re-arms the backstop
  // (a nudged stall stops re-arming itself, which would otherwise leave the resumed turn unwatched).
  function applyCpuSample(session, sample) {
    if (d.processEvidence !== true || !session || session._exited || !sample) return;
    const intervalMs = Number(sample.intervalMs) || 0;
    if (!(intervalMs > 0)) return; // first sighting / re-baselined: no comparable interval, no evidence
    if (!(Number(sample.cpuTimeDeltaMs) >= Math.max(CPU_ACTIVE_MIN_DELTA_MS, CPU_ACTIVE_MIN_CORE_FRACTION * intervalMs))) return;
    const providerId = d.providerIdForSession(session);
    if (!providerId || providerId === 'shell' || !PROVIDER_STATUS_POLICY[providerId]) return;
    const at = Number(sample.sampledAt) || Date.now();
    // The delta covers [at - intervalMs, at]. An interval that began before the last close holds pre-close work, so it
    // proves nothing about the idle session: no evidence at all.
    const ledger = ledgerFor(session);
    if (ledger && at - intervalMs < ledger.quietSince(at)) return;
    const res = recordEvidence(session, EVIDENCE.PROCESS_CPU_ACTIVE, at, 'process:cpu-active', { deltaMs: sample.cpuTimeDeltaMs, intervalMs });
    if (session._turnStalledAt && res && res.verdict.status !== 'stalled') {
      session._turnStalledAt = 0;
      session._turnStallAutoNudged = false;
      d.markHeartbeatDirty(session);
      if (!session._turnOutputQuietBackstopTimer && session._statusLedger) d.scheduleBackstop(session, session._statusLedger.policy.stallMs);
    }
  }

  // Negative: two consecutive post-snapshot samples with no descendant process-group leader drop hook shells. Positive: a post-snapshot sample WITH a leader renews their lease. It never adds an entry and records no CPU/turn evidence.
  function applyProcessShape(session, sample) {
    const ledger = session && session._statusLedger;
    if (!ledger || !sample) return;
    const isHookShell = (e) => e.type === 'shell' && e.source === 'hook';
    const sampledAt = Number(sample.sampledAt) || 0;
    const shape = ledger._processShape || (ledger._processShape = { zeros: 0, observedAt: 0 });
    if (![...ledger.background.values()].some(isHookShell) || ledger.backgroundObservedAt !== shape.observedAt) {
      shape.zeros = 0; // a newer snapshot (or no shell to check) restarts the count
      shape.observedAt = ledger.backgroundObservedAt;
    }
    // A descendant CPU-time delta is silent-activity evidence; the baseline is independent of snapshots.
    const cpuNow = Number(sample.descendantCpuTimeMs);
    if (Number.isFinite(cpuNow)) {
      if (Number.isFinite(shape.cpuTimeMs)) {
        const delta = cpuNow - shape.cpuTimeMs;
        const intervalMs = Number(sample.intervalMs) > 0 ? Number(sample.intervalMs) : (sampledAt - (Number(shape.cpuSampledAt) || 0));
        if (delta >= Math.max(CPU_ACTIVE_MIN_DELTA_MS, CPU_ACTIVE_MIN_CORE_FRACTION * intervalMs)) ledger.markBackgroundActive(isHookShell, sampledAt);
      }
      shape.cpuTimeMs = cpuNow;
      shape.cpuSampledAt = sampledAt;
    }
    const leaders = Number(sample.descendantGroupLeaderCount);
    if (leaders > 0 && sampledAt > ledger.backgroundObservedAt && [...ledger.background.values()].some(isHookShell)) {
      const renewed = ledger.renewBackground(isHookShell, sampledAt); // renews every matching entry's lease
      shape.zeros = 0;
      // A renewed lease reaches the store within BG_RENEW_PERSIST_MS; the drain records the
      // one-per-entry 'status-background-renewed' row when this was the entry's first renewal. A drained batch already
      // persisted through the wrapped drainDiagnostics, so a silent drain is the only one that needs its own call.
      // Without a store there is nothing to reach: the row stays pending for the runtime's own drain (verdictFor / tick).
      if (d.backgroundStore && renewed > 0 && sampledAt - (Number(ledger.backgroundPersistedAt) || 0) >= BG_RENEW_PERSIST_MS) {
        ledger.backgroundPersistedAt = sampledAt;
        if (drainBg(session, ledger) === 0) persistBackground(session, ledger);
      }
      return;
    }
    if (!(Number(sample.descendantGroupLeaderCount) === 0) || !(sampledAt > ledger.backgroundObservedAt) || !ledger.background.size || ![...ledger.background.values()].some(isHookShell)) {
      shape.zeros = 0;
      return;
    }
    shape.zeros += 1;
    if (shape.zeros < 2) return;
    shape.zeros = 0;
    const removed = ledger.dropBackground(isHookShell, sampledAt, 'no-process');
    shape.observedAt = ledger.backgroundObservedAt;
    if (!removed) return;
    d.recordDiagnostic(session.id, 'status-background-reconciled', { removed, samples: 2 });
    drainBg(session, ledger);
    d.markHeartbeatDirty(session);
  }

  // The output file of each live hook shell is a second silent-activity signal. Never throws.
  async function observeTaskOutputs(session, sampledAt) {
    try {
      const ledger = session && session._statusLedger;
      if (!ledger || !d.fsp) return;
      const entries = [...ledger.background.values()].filter((e) => e.type === 'shell' && e.source === 'hook');
      for (const e of entries) {
        const p = typeof d.taskOutputPathFor === 'function' ? d.taskOutputPathFor(session, e.id) : '';
        if (!p) continue;
        try {
          const st = await d.fsp.stat(p);
          ledger.observeBackgroundOutput(e.id, { size: st.size, mtimeMs: st.mtimeMs }, sampledAt);
        } catch (err) {
          const at = Number(sampledAt) || Date.now();
          if (!(at - (Number(ledger._bgOutputUnreadableAt) || 0) < BG_OUTPUT_UNREADABLE_DIAG_MS)) {
            ledger._bgOutputUnreadableAt = at;
            d.recordDiagnostic(session.id, 'status-background-output-unreadable', { id: e.id, code: (err && err.code) || '' });
          }
        }
      }
    } catch { /* expected: evidence-only observer must never throw into the sampler */ }
  }

  // Cadence: 60 s baseline is the lifecycle sweep's own ps; while any ledger is probable/unknown/near-stall
  // (or a session was just CPU-active) this tick takes ONE cheap ps at STATUS_FAST_SAMPLE_MS. At baseline it is a no-op.
  let cpuTickRunning = false;
  async function processSampleTick(now = Date.now()) {
    if (d.processEvidence !== true || cpuTickRunning) return null;
    const baselineMs = d.baselineMs();
    const entries = [];
    for (const session of d.liveSessions()) {
      const ledger = ledgerFor(session);
      if (ledger) entries.push({ verdict: ledger.verdict(now), stallMs: ledger.policy.stallMs });
    }
    const cadenceMs = statusSampleCadenceMs({ entries, now, baselineMs, enabled: true });
    if (cadenceMs >= baselineMs || !d.sampler.cpuDue(cadenceMs - CPU_TICK_SLACK_MS)) return null;
    cpuTickRunning = true;
    try {
      const samples = await d.sampler.sampleCpu(d.resourceRoots());
      for (const sample of samples || []) applyCpuSample(d.getSession(sample.id), sample);
      return samples;
    } catch (err) {
      d.recordDiagnostic('', 'status-process-sample-failed', { error: err && err.message ? err.message : String(err || '') });
      return null;
    } finally {
      cpuTickRunning = false;
    }
  }

  // Once per heartbeat, BEFORE the dirty batch is taken, look at every session that owns a ledger.
  // A verdict that moved only because time passed (lease expiry, stall, stale wait) dirties the session so
  // its row is projected; observeVerdict (inside verdictFor) records the diagnostic and leaving-running wake.
  function timeDrivenTick(liveSessions, now) {
    flushPressureBanner();
    for (const session of liveSessions) {
      if (!session || session.type === 'memda') continue;
      // A live agent terminal owns a ledger even when no browser and no PTY byte ever asked for its row.
      if (!session._statusLedger && !(typeof d.isLiveTerminal === 'function' && d.isLiveTerminal(session))) continue;
      if (!ledgerFor(session)) continue;
      tick(session, now);
      const v = verdictFor(session, now);
      const key = `${v.status}|${v.reason}`;
      if (key !== session._statusTickKey) {
        if (session._statusTickKey !== undefined) d.markHeartbeatDirty(session);
        session._statusTickKey = key;
      }
      // An interrupting turn has no close but the transcript boundary or the composer: project it every heartbeat.
      if (v.turn && v.turn.interrupting) d.markHeartbeatDirty(session);
      // A Codex background command ends with no PTY byte, so only its rollout END record says so; stat the rollout every heartbeat while one is held.
      if (session._statusLedger.background && [...session._statusLedger.background.values()].some(e => e.source === 'rollout')) d.markHeartbeatDirty(session);
      // `unknown` on a live terminal asks the server for one settled-viewport idle check, retried every 10 s and,
      // after three unanswered probes, every 60 s. Leaving `unknown` resets the count.
      // An AUTHORITATIVE open turn with no agent evidence for 15 s gets the same probe (a hook start whose Stop was
      // dropped, or that never painted anything, has no PTY byte to arm the composer check). Any agent evidence ends the
      // quiet spell and resets the count. The close still goes through composerMayClose and the detector.
      const quietOpenTurn = (v.status === 'running' || v.status === 'stalled') && v.turn && v.turn.open && v.turn.authoritative
        && now - Math.max(v.turn.startedAt, v.lastAgentEvidenceAt) >= OPEN_TURN_IDLE_PROBE_AFTER_MS;
      if (v.status !== 'unknown' && !quietOpenTurn) { session._statusIdleProbes = 0; continue; }
      if (typeof d.probeIdle === 'function' && d.isLiveTerminal(session)
          && now - (session._statusIdleProbeAt || 0) >= ((session._statusIdleProbes || 0) >= 3 ? UNKNOWN_IDLE_BACKOFF_MS : UNKNOWN_IDLE_PROBE_MS)) {
        session._statusIdleProbeAt = now;
        session._statusIdleProbes = (session._statusIdleProbes || 0) + 1;
        d.probeIdle(session);
      }
    }
  }

  return { timeDrivenTick, inputWaitIsIdle, markHookObserved, ledgerFor, verdictFor, recordEvidence, recordWaitCleared, syncWaitFields, composerMayClose, composerRetryMs, keepBlockingWait, holdsBlockingWait: (s) => holdsBlockingWait(s, d.isBlockingWaitReason), approvalWaitIsStale: (s, o) => approvalWaitIsStale(s, { ...o, isBlockingReason: d.isBlockingWaitReason }), clearStaleApprovalWait: (s, o) => clearStaleApprovalWait(s, { ...o, isBlockingReason: d.isBlockingWaitReason }), staleApprovalWaitMs: STALE_APPROVAL_WAIT_MS, cardGoneTwice, cardSeenTwice, cardKeyFor, currentWaitViewport, readWaitViewport, observeAdoptedTerminal, scheduleWaitEvaluation, cancelWaitEvaluations, recordPtyChunk, fireStallBackstop, observeTranscriptBoundary, observeTranscriptGrowth, observeCodexRollout, liveStatus, tick, applyCpuSample, applyProcessShape, observeTaskOutputs, processSampleTick };
}

// Under host load shedding the wait-state sweep still owes the sessions whose status truth is at stake: wait fields set,
// a ledger wait, or approver bytes pending (a PTY approval frame without a BEL is only ever found by this sweep).
// At most `cap` per sweep, least recently visited first; every other session keeps the shed behaviour.
function shedSweepIds(sessionMap, approverBuffers, cap = 4, now = Date.now()) {
  const due = [];
  for (const [id, s] of sessionMap) {
    if (!s || s.type === 'memda') continue;
    const buf = approverBuffers && approverBuffers.get(id);
    if (s._waitingForInput || (s._waitClearedAt && now - s._waitClearedAt < 30000) || (s._statusLedger && s._statusLedger.wait) || (buf && buf.pending && buf.pending.length > 0)) {
      due.push({ id, s, at: Number(s._reconcileVisitedAt) || 0 });
    }
  }
  due.sort((a, b) => a.at - b.at);
  return due.slice(0, cap).map(({ id, s }) => { s._reconcileVisitedAt = now; return id; });
}

// Claude Code's background-shell output file. Pure; the server passes uid and its canonical project-entry encoder.
function claudeTaskOutputPathFor(session, taskId, { uid, encodeClaudeProjectEntry } = {}) {
  const sid = String((session && session.agentSessionId) || '').trim();
  const cwd = String((session && session.cwd) || '');
  if (!sid || !cwd || !/^[\w.-]{1,80}$/.test(String(taskId)) || String(taskId) === '..' || String(taskId) === '.') return '';
  return require('path').join('/tmp', 'claude-' + uid, encodeClaudeProjectEntry(cwd), sid, 'tasks', taskId + '.output');
}

// The constant-size empty keepalive frame, built on the main thread (never behind a read-pool op that can time out).
function keepaliveFrame(now) {
  return JSON.stringify({ type: 'session-activity', sessions: [], keepalive: true, statusTimestamp: Number(now) || 0, serverNow: Number(now) || 0 });
}

// The ledger fields shared by the session LIST row (the heartbeat row carries the same ones).
function rowFields(v, reason) {
  const out = { statusReason: reason || '', status_reason: reason || '' };
  if (!v) return out;
  return {
    ...out, verdictAt: v.verdictAt, leaseUntil: v.leaseUntil || 0, lastAgentOutputAt: v.lastAgentOutputAt || null,
    turnSource: v.turn ? v.turn.source : '', evidenceAges: v.evidenceAges,
  };
}

module.exports = {
  createBindings,
  claudeTaskOutputPathFor,
  movingCardKey,
  shedSweepIds,
  keepaliveFrame,
  rowFields,
  transcriptBoundaryFromTail,
  readTranscriptBoundary,
  VIEWER_PROVOKE_WINDOW_MS,
  WAIT_EVAL_LEAD_MIN_GAP_MS,
  WAIT_EVAL_CONFIRM_MS,
  WAIT_EVAL_READ_RETRY_MS,
  WAIT_EVAL_READ_RETRIES,
  WAIT_EVAL_MAX_IN_FLIGHT,
  STEADY_VERDICT_ROW_MS,
  CPU_ACTIVE_MIN_DELTA_MS,
  viewerProvoked,
  stampViewerProvoke,
  evidenceKindForSource,
  closeEventForSource,
  WAIT_SOURCES,
  ensureLedger,
  observeVerdict,
  recordTypedStatus,
  drainBackgroundDiagnostics,
};

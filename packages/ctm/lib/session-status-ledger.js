'use strict';

// Session status ledger.
//
// One pure ledger per non-Memda session. Typed evidence goes in through record(); one honest
// verdict comes out of verdict(now). No timers, no I/O, no Date.now() except as an omitted-arg
// default. Viewer and user evidence never change a verdict; only agent/process evidence
// opens, extends, or closes a turn. Leases replace holds.

const { evaluateTurnStall } = require('./turn-stall-policy');
// The 2 h cap on an in-flight tool call. Pure constant module (no fs, no clock).
const { CODEX_TOOL_CALL_MAX_MS } = require('./codex-rollout-tool-calls');

const EVIDENCE = Object.freeze({
  // agent class
  AGENT_TURN_START: 'agent:turn-start',
  AGENT_TURN_END: 'agent:turn-end',
  AGENT_BUSY_LINE: 'agent:busy-line',
  AGENT_TOOL_ACTIVITY: 'agent:tool-activity',
  AGENT_TRANSCRIPT_GROWTH: 'agent:transcript',
  AGENT_TRANSCRIPT_BOUNDARY: 'agent:transcript-boundary',
  AGENT_READY_COMPOSER: 'agent:ready-composer',
  AGENT_WAITING: 'agent:waiting',
  AGENT_WAIT_CLEARED: 'agent:wait-cleared',
  AGENT_BACKGROUND_WORK: 'agent:background',
  // Declared background work. Bookkeeping on the background set only: never
  // output, never a lease renewer, never opens or closes a turn.
  AGENT_BACKGROUND_SNAPSHOT: 'agent:background-snapshot',
  AGENT_BACKGROUND_TASK: 'agent:background-task',
  // In-flight tool call. Bookkeeping on the tool set only:
  // never a lease renewer, never an opener, never output; _apply handles it before the AGENT_EVIDENCE_KINDS return.
  AGENT_TOOL_CALL: 'agent:tool-call',
  // process class
  PROCESS_CPU_ACTIVE: 'process:cpu-active',
  PROCESS_EXIT: 'process:exit',
  // viewer class (never changes the verdict)
  VIEWER_OUTPUT: 'viewer:output',
  // user class (never changes the verdict; USER_SUBMIT opens a probable turn)
  USER_INPUT: 'user:input',
  USER_SUBMIT: 'user:submit',
  USER_INTERRUPT: 'user:interrupt',
});

// Plain agent words (classifier output 'agent:output'): renews a lease, never opens a turn.
const AGENT_OUTPUT = 'agent:output';

const PROVIDER_STATUS_POLICY = Object.freeze({
  'claude-code': { authoritative: true,  probableLeaseMs: 15000, submitLeaseMs: 5000, stallMs: 600000, waitingInputStaleMs: 1800000 },
  codex:         { authoritative: true,  probableLeaseMs: 15000, submitLeaseMs: 5000, stallMs: 600000, waitingInputStaleMs: 1800000 },
  gemini:        { authoritative: true,  probableLeaseMs: 10000, submitLeaseMs: 5000, stallMs: 600000, waitingInputStaleMs: 1800000 },
  // inputWaitIsIdle: their composer wait is not a blocker. authoritativeWhenObserved: the first hook event of a
  // session earns authority for that session (setAuthoritative).
  cursor:        { authoritative: false, probableLeaseMs: 10000, submitLeaseMs: 5000, stallMs: 600000, waitingInputStaleMs: 1800000, inputWaitIsIdle: true, authoritativeWhenObserved: true },
  opencode:      { authoritative: false, probableLeaseMs: 10000, submitLeaseMs: 5000, stallMs: 600000, waitingInputStaleMs: 1800000, inputWaitIsIdle: true, authoritativeWhenObserved: true },
  shell:         { authoritative: false, probableLeaseMs: 1500,  submitLeaseMs: 1500, stallMs: 0,      waitingInputStaleMs: 0 },
});

const AGENT_EVIDENCE_KINDS = new Set([
  EVIDENCE.AGENT_TURN_START, EVIDENCE.AGENT_TURN_END, EVIDENCE.AGENT_BUSY_LINE,
  EVIDENCE.AGENT_TOOL_ACTIVITY, EVIDENCE.AGENT_TRANSCRIPT_GROWTH, EVIDENCE.AGENT_TRANSCRIPT_BOUNDARY,
  EVIDENCE.AGENT_READY_COMPOSER, EVIDENCE.AGENT_WAITING, EVIDENCE.AGENT_BACKGROUND_WORK,
  EVIDENCE.AGENT_BACKGROUND_SNAPSHOT, EVIDENCE.AGENT_BACKGROUND_TASK,
  EVIDENCE.PROCESS_CPU_ACTIVE, AGENT_OUTPUT,
]);
// Evidence that is agent OUTPUT (words/transcript on the wire), as opposed to a control event.
const AGENT_OUTPUT_KINDS = new Set([
  EVIDENCE.AGENT_BUSY_LINE, EVIDENCE.AGENT_TRANSCRIPT_GROWTH, AGENT_OUTPUT,
]);
// Evidence that may open a probable turn when none is open.
const PROBABLE_OPENERS = new Set([
  EVIDENCE.AGENT_BUSY_LINE, EVIDENCE.AGENT_TOOL_ACTIVITY, EVIDENCE.AGENT_TRANSCRIPT_GROWTH,
  EVIDENCE.AGENT_BACKGROUND_WORK, EVIDENCE.PROCESS_CPU_ACTIVE,
]);
const LEASE_RENEWERS = new Set([...PROBABLE_OPENERS, AGENT_OUTPUT]);
const BOUNDARY_CLOSERS = new Set(['end_turn', 'interrupt']);

const BG_END_STATUSES = new Set(['completed', 'failed', 'killed', 'stopped']);
// renewal span, and the backstop expiry when no process sample arrives; the CLI has no local cap since 2.1.288
const BG_SHELL_MAX_MS = 2 * 3600_000 + 5 * 60_000;
const BG_QUIET_MS = 30 * 60_000;
const BG_DECLARED_MAX_MS = 6 * 3600_000;
const BG_LABEL_MAX = 160;
const BG_VIEW_TASKS_MAX = 8;

function ageOf(now, at) { return at > 0 ? Math.max(0, now - at) : null; }

// A provider task object -> the fields of a background entry (null without an id).
function normalizeBackgroundTask(task) {
  if (!task || task.id === undefined || task.id === null || task.id === '') return null;
  return {
    id: String(task.id),
    type: String(task.type || 'task'),
    label: String(task.command || task.description || task.agent_type || task.name || '').slice(0, BG_LABEL_MAX),
  };
}

function bgCapFor(type) { return type === 'shell' ? BG_SHELL_MAX_MS : BG_DECLARED_MAX_MS; }

// The lifetime a launcher declared inside its own command line (`bounded.js --deadline-ms N -- ...`).
// Read from the label only; nothing here parses, signals or inspects a process.
// The wrapper is recognised by SCRIPT NAME, not by the directory segment before it — the tools → memda-oss
// export renames `bin/` (to `tools/`), and a caller may also spell an absolute path (`/opt/memda/tools/bounded.js`)
// or none at all. `\b` keeps a script merely ENDING in `bounded.js` (e.g. `mybounded.js`) out.
const BG_DEADLINE_RE = /\bbounded\.js['"]?\s+--deadline-ms\s+(\d+)/;
function bgDeadlineMsOf(label) {
  const m = BG_DEADLINE_RE.exec(String(label || ''));
  return m ? Number(m[1]) : null;
}

// (status-verdict-lint, rule verdict-literal): the ONE constructor every non-ledger module builds a
// session-verdict object through. A `{ status: '<verdict>', ..., reason: ... }` literal is legal only inside
// this file, so call sites hand their fields here instead. Key order is per call site: `head` keys precede
// `status`, `mid` keys sit between `status` and `reason`, `tail` keys follow `reason`, so one spread
// reproduces the exact object (deepStrictEqual + JSON.stringify pins in the tests). Pure: it validates
// nothing, rejects no status (a caller may pass a dynamic one), and never throws on any argument shape.
function sessionVerdict(status, reason, { head = {}, mid = {}, tail = {} } = {}) {
  return { ...head, status, ...mid, reason, ...tail };
}

class SessionStatusLedger {
  constructor({
    sessionId = '', providerId = '',
    policy = PROVIDER_STATUS_POLICY[providerId] || PROVIDER_STATUS_POLICY.shell,
    now = Date.now(), onTransition = null, onDiagnostic = null, onBackgroundChange = null,
  } = {}) {
    this.sessionId = sessionId;
    this.providerId = providerId;
    this.policy = policy;
    this.onTransition = onTransition;
    this.onDiagnostic = onDiagnostic;
    this.createdAt = now;
    this.exitedAt = 0;
    this.hasClose = false;   // a CLOSE-class event was ever recorded (or restored)
    this.everTurn = false;   // a turn was ever opened; its lease expiry is an implicit close
    this.closeAt = 0;
    this.closeSource = '';
    this.lastLeaseEndAt = 0; // When the last PROBABLE lease ended (an implicit close that does not move closeAt)
    this.turn = null;        // { authoritative, source, startedAt, leaseUntil, interrupting }
    // The provider's OWN turn, beside the display turn. Opened by an authoritative AGENT_TURN_START and cleared only
    // by provider-authored evidence (Stop/StopFailure hook, a closing transcript boundary, process exit). A screen sighting
    // never touches it, so a kill path that reads this cannot be fooled by a false-idle composer paint.
    this.providerTurn = null; // { startedAt: number, source: string } | null
    this.wait = null;        // { kind, blocking, at }
    this.lastAgentOutputAt = 0;
    this.lastAgentEvidenceAt = 0;
    this.lastCpuActiveAt = 0;
    this.lastViewerOutputAt = 0;
    this.lastUserInputAt = 0;
    // Declared background work: a second fact beside the turn. id -> { id, type, label, firstSeenAt, expiresAt, source, count }
    this.background = new Map();
    // In-flight tool calls, a third fact beside the turn. callId -> { name, openedAt, lastAt }. Non-empty
    // means the agent is inside a call whose start/end pair the rollout wrote, so a lapse in append silence is not idleness.
    this.toolCalls = new Map();
    this.toolCallsInterrupting = false; // A user Esc marks the set; the next ready-composer sighting clears it
    this.backgroundDeclared = false;
    this.backgroundObservedAt = 0;
    this.backgroundPersistedAt = 0; // last store write of the background set; never serialized
    this.onBackgroundChange = onBackgroundChange;
    this._bgMissingNoted = false; // the first null snapshot this ledger saw has been noted
    this._bgPending = [];    // diagnostics rows waiting for the runtime to drain (drainDiagnostics)
    this._bgEvent = null;    // the coalesced status-background row of the current undrained batch
  }

  // Background diagnostics produced since the last drain, as [{ kind, payload }]. One status-background row per changed
  // set per batch (a storm of add/remove coalesces); snapshot-missing and expired rows are never merged.
  drainDiagnostics() {
    const out = this._bgPending;
    this._bgPending = [];
    this._bgEvent = null;
    return out;
  }

  _bgNote(op, source, before) {
    const ids = [...this.background.keys()].slice(0, 8);
    const types = {};
    for (const e of this.background.values()) types[e.type] = (types[e.type] || 0) + 1;
    if (this._bgEvent) {
      const ev = this._bgEvent.payload;
      if (ev.op !== op) ev.op = 'mixed';
      ev.after = this.background.size; ev.ids = ids; ev.types = types;
      return;
    }
    this._bgEvent = { kind: 'status-background', payload: { op, source, before, after: this.background.size, ids, types } };
    this._bgPending.push(this._bgEvent);
  }

  // Expiry is evaluated here, in verdict(now). Each expired entry is deleted when noticed and, unless it was a leased
  // screen entry (silent), writes exactly one status-background-expired row.
  _bgExpire(now) {
    if (!this.background.size) return;
    for (const [id, e] of this.background) {
      if (now < e.expiresAt) continue;
      this.background.delete(id);
      if (!e.leased) {
        // The expired row carries the terminal spell (quietForMs) and the declared deadline, so the
        // census can count quiet hours and deadline coverage without re-deriving either from the entry.
        const firstSeenAt = Number(e.firstSeenAt) || 0;
        this._bgPending.push({
          kind: 'status-background-expired',
          payload: {
            id: e.id, type: e.type,
            ageMs: Math.max(0, now - firstSeenAt),
            quietForMs: Math.max(0, now - (Number(e.activeAt) || firstSeenAt)),
            deadlineMs: bgDeadlineMsOf(e.label),
          },
        });
      }
    }
    if (!this.background.size) this._bgEvent = null;
  }

  _bgSnapshot(tasks, at, source) {
    const before = this.background.size;
    this.backgroundObservedAt = at;
    if (!Array.isArray(tasks)) { // Absent is not empty
      const hadDeclared = this.backgroundDeclared;
      // An absent set is NOT an empty one -- the CLI did not report the set, so the owner
      // retired nothing and no entry here reports a retirement. Only a set that omits an entry does that.
      this.background.clear();
      this.backgroundDeclared = false;
      // Noisy on older Claude Code (every Stop is null): only a declared->absent flip, or the ledger's first null, is a row.
      if (hadDeclared || !this._bgMissingNoted) this._bgPending.push({ kind: 'status-background-snapshot-missing', payload: { hadDeclared } });
      this._bgMissingNoted = true;
      if (before) this._bgNote('snapshot', source || 'hook', before);
      return;
    }
    const next = new Map();
    for (const task of tasks) {
      if (task && BG_END_STATUSES.has(String(task.status || '').toLowerCase())) continue;
      const n = normalizeBackgroundTask(task);
      if (!n) continue;
      const prev = this.background.get(n.id);
      const firstSeenAt = prev ? prev.firstSeenAt : at;
      // A re-declaration never shortens a live, non-leased lease, and carries its renewal evidence.
      const cap = firstSeenAt + bgCapFor(n.type);
      const keep = prev && !prev.leased;
      next.set(n.id, {
        ...n, firstSeenAt, expiresAt: keep ? Math.max(Number(prev.expiresAt) || 0, cap) : cap, source: 'hook', count: 1,
        renewedAt: keep ? (prev.renewedAt || 0) : 0, renewals: keep ? (prev.renewals || 0) : 0, capCrossedAt: keep ? (prev.capCrossedAt || 0) : 0,
        activeAt: keep ? (prev.activeAt || firstSeenAt) : firstSeenAt, outSize: keep ? (prev.outSize || 0) : 0, outMtimeMs: keep ? (prev.outMtimeMs || 0) : 0,
        nudgedAt: keep ? (prev.nudgedAt || 0) : 0, nudgeCount: keep ? (prev.nudgeCount || 0) : 0, firstNudgedAt: keep ? (prev.firstNudgedAt || 0) : 0,
      });
    }
    // An entry the new set no longer names has left the set, whether it ended or was omitted.
    for (const [id, e] of this.background) if (!next.has(id)) this._bgRetire(e, 'snapshot', at);
    let changed = next.size !== before || !this.backgroundDeclared;
    if (!changed) for (const [id, e] of next) { const o = this.background.get(id); if (!o || o.type !== e.type || o.label !== e.label) { changed = true; break; } }
    this.background = next;
    this.backgroundDeclared = true;
    if (changed) this._bgNote('snapshot', source || 'hook', before);
  }

  // One row for every entry that leaves the set and is either a hook-declared shell
  // or was ever nudged. The payload carries the whole terminal spell — the age, the
  // quiet spell, the declared deadline and the nudge tally — so a census can compute quiet hours, retirements and deadline coverage from diagnostics alone.
  // Expiry is not a retirement (_bgExpire keeps its own row); only the three callers that delete an entry report here.
  _bgRetire(entry, via, now) {
    const firstSeenAt = Number(entry.firstSeenAt) || 0;
    const firstNudgedAt = Number(entry.firstNudgedAt) || 0;
    const hookShell = entry.type === 'shell' && entry.source === 'hook';
    if (!hookShell && !(firstNudgedAt > 0)) return;
    this._bgPending.push({
      kind: 'status-background-retired',
      payload: {
        id: entry.id, type: entry.type, via,
        ageMs: Math.max(0, now - firstSeenAt),
        quietForMs: Math.max(0, now - (Number(entry.activeAt) || firstSeenAt)),
        deadlineMs: bgDeadlineMsOf(entry.label),
        nudgeCount: entry.nudgeCount || 0,
        sinceFirstNudgeMs: firstNudgedAt > 0 ? Math.max(0, now - firstNudgedAt) : null,
      },
    });
  }

  _bgTask(meta, at, source) {
    const op = meta.op;
    const n = normalizeBackgroundTask(meta);
    if (!n || (op !== 'add' && op !== 'remove')) return;
    const before = this.background.size;
    const src = meta.source || source || 'hook';
    if (op === 'remove') {
      const gone = this.background.get(n.id);
      if (!gone || !this.background.delete(n.id)) return;
      // A removed entry that was ever nudged reports its retirement.
      this._bgRetire(gone, 'remove', at);
      this.backgroundObservedAt = at;
      this._bgNote('remove', src, before);
      return;
    }
    const prev = this.background.get(n.id);
    const leaseMs = Number(meta.leaseMs) > 0 ? Number(meta.leaseMs) : 0;
    const count = Number(meta.count) > 0 ? Number(meta.count) : 1;
    const firstSeenAt = prev ? prev.firstSeenAt : at;
    const computed = leaseMs ? at + leaseMs : firstSeenAt + (Number(meta.expiresInMs) > 0 ? Number(meta.expiresInMs) : BG_DECLARED_MAX_MS);
    // The non-leased branch never shortens a live lease; a leased entry keeps its own arithmetic.
    const keep = !leaseMs && !!prev && !prev.leased;
    const entry = {
      id: n.id, type: n.type, label: n.label, firstSeenAt,
      expiresAt: keep ? Math.max(Number(prev.expiresAt) || 0, computed) : computed,
      source: src, count,
      renewedAt: keep ? (prev.renewedAt || 0) : 0, renewals: keep ? (prev.renewals || 0) : 0, capCrossedAt: keep ? (prev.capCrossedAt || 0) : 0,
      activeAt: keep ? (prev.activeAt || firstSeenAt) : firstSeenAt, outSize: keep ? (prev.outSize || 0) : 0, outMtimeMs: keep ? (prev.outMtimeMs || 0) : 0,
      nudgedAt: keep ? (prev.nudgedAt || 0) : 0, nudgeCount: keep ? (prev.nudgeCount || 0) : 0, firstNudgedAt: keep ? (prev.firstNudgedAt || 0) : 0,
    };
    if (leaseMs) entry.leased = true;
    this.background.set(n.id, entry);
    this.backgroundObservedAt = at;
    if (!prev || prev.type !== entry.type || prev.label !== entry.label || prev.count !== entry.count) this._bgNote('add', src, before);
  }

  backgroundLive(now = Date.now()) {
    this._bgExpire(now);
    return this.background.size > 0;
  }

  // Quiet = a hook-declared shell with no activity evidence for BG_QUIET_MS. Never kills; only drops park protection.
  backgroundQuiet(entry, now) {
    return entry.type === 'shell' && entry.source === 'hook' && now - (entry.activeAt || 0) >= BG_QUIET_MS;
  }

  backgroundActive(now = Date.now()) {
    this._bgExpire(now);
    return [...this.background.values()].some(e => !this.backgroundQuiet(e, now));
  }

  // The entries the owner should be asked about at this Stop, oldest quiet spell first. Pure reader:
  // it signals nothing, schedules nothing and mutates nothing (noteBackgroundNudged records the emission).
  // Nudge n for one task fires once its quiet spell reaches BG_QUIET_MS * 2**n (30 min, 1 h, 2 h, 4 h ...), and
  // activity after a nudge starts a fresh spell whose count is 0 again.
  backgroundNudges(now = Date.now(), { max = 3 } = {}) {
    this._bgExpire(now);
    const due = [];
    for (const e of this.background.values()) {
      if (e.leased || !this.backgroundQuiet(e, now)) continue;
      const activeAt = e.activeAt || 0;
      const quietForMs = Math.max(0, now - activeAt);
      // a fresh quiet spell (activity after the last nudge) resets the ladder
      const count = (e.nudgedAt && activeAt > e.nudgedAt) ? 0 : (e.nudgeCount || 0);
      if (quietForMs < BG_QUIET_MS * 2 ** count) continue;
      if (count > 0 && now - e.nudgedAt < BG_QUIET_MS * 2 ** (count - 1)) continue;
      due.push({
        id: e.id, label: e.label, type: e.type, firstSeenAt: e.firstSeenAt, activeAt,
        quietForMs, outSize: e.outSize || 0, outMtimeMs: e.outMtimeMs || 0, nudgeCount: count,
        deadlineMs: bgDeadlineMsOf(e.label),
      });
    }
    due.sort((a, b) => a.activeAt - b.activeAt);
    return due.slice(0, Math.max(0, Number(max) || 0));
  }

  // Record that the owner was asked about these ids. Bookkeeping only — no timer, no signal, no
  // onBackgroundChange (the set itself did not move). Returns how many ids were noted.
  noteBackgroundNudged(ids, now = Date.now()) {
    let noted = 0;
    for (const id of Array.isArray(ids) ? ids : []) {
      const e = this.background.get(id);
      if (!e) continue;
      if (e.nudgedAt && (e.activeAt || 0) > e.nudgedAt) e.nudgeCount = 0; // a fresh spell restarts the ladder
      e.nudgeCount = (e.nudgeCount || 0) + 1;
      e.nudgedAt = now;
      e.firstNudgedAt ||= now;
      this._bgPending.push({
        kind: 'status-background-nudged',
        payload: { id: e.id, nudgeCount: e.nudgeCount, quietForMs: Math.max(0, now - (e.activeAt || 0)), ageMs: Math.max(0, now - e.firstSeenAt) },
      });
      noted += 1;
    }
    return noted;
  }

  backgroundView(now = Date.now()) {
    this._bgExpire(now);
    if (!this.background.size) return null;
    const live = [...this.background.values()].sort((a, b) => a.firstSeenAt - b.firstSeenAt);
    const types = {};
    let count = 0;
    let quiet = 0;
    for (const e of live) { if (this.backgroundQuiet(e, now)) quiet += 1; }
    for (const e of live) { types[e.type] = (types[e.type] || 0) + e.count; count += e.count; }
    return {
      count, types, quiet,
      tasks: live.slice(0, BG_VIEW_TASKS_MAX).map(e => ({ id: e.id, type: e.type, label: e.label, since: e.firstSeenAt, activeAt: e.activeAt || 0, quiet: this.backgroundQuiet(e, now) })),
      observedAt: this.backgroundObservedAt, declared: this.backgroundDeclared,
    };
  }

  // The hook-declared (non-leased) entries, for the restart store. Leased entries are screen-derived and re-derive on their own.
  backgroundSnapshot(now = Date.now()) {
    this._bgExpire(now);
    const entries = [];
    for (const e of this.background.values()) {
      if (e.leased) continue;
      entries.push({
        id: e.id, type: e.type, label: e.label, firstSeenAt: e.firstSeenAt, expiresAt: e.expiresAt, source: e.source, count: e.count,
        renewedAt: e.renewedAt || 0, renewals: e.renewals || 0, capCrossedAt: e.capCrossedAt || 0,
        activeAt: e.activeAt || 0, outSize: e.outSize || 0, outMtimeMs: e.outMtimeMs || 0,
        nudgedAt: Number(e.nudgedAt) || 0, nudgeCount: Number(e.nudgeCount) || 0, firstNudgedAt: Number(e.firstNudgedAt) || 0,
      });
    }
    return { declared: this.backgroundDeclared, observedAt: this.backgroundObservedAt, entries };
  }

  // Rebuilds the set from a stored snapshot in a new CTM process. Only a ledger that has seen nothing takes it; it never
  // opens or closes a turn. Returns the number of entries set.
  restoreBackground(snap, now = Date.now()) {
    if (this.background.size !== 0 || this.backgroundObservedAt !== 0 || this.exitedAt) return 0;
    if (!snap || !Array.isArray(snap.entries)) return 0;
    let n = 0;
    for (const raw of snap.entries) {
      if (!raw || typeof raw.id !== 'string' || !raw.id) continue;
      // the store is at most BG_RENEW_PERSIST_MS stale
      if (!(Number(raw.expiresAt) > now)) continue;
      const type = String(raw.type || 'task');
      const firstSeenAt = Number(raw.firstSeenAt) || now;
      this.background.set(raw.id, {
        id: raw.id, type, label: String(raw.label || '').slice(0, BG_LABEL_MAX),
        firstSeenAt, expiresAt: Math.min(Number(raw.expiresAt), now + bgCapFor(type)),
        source: String(raw.source || 'hook'), count: Math.max(1, Number(raw.count) || 1),
        renewedAt: Number(raw.renewedAt) || 0, renewals: Math.max(0, Number(raw.renewals) || 0), capCrossedAt: Number(raw.capCrossedAt) || 0,
        activeAt: Number(raw.activeAt) > 0 ? Number(raw.activeAt) : now, outSize: Number(raw.outSize) || 0, outMtimeMs: Number(raw.outMtimeMs) || 0,
        nudgedAt: Number(raw.nudgedAt) || 0, nudgeCount: Number(raw.nudgeCount) || 0, firstNudgedAt: Number(raw.firstNudgedAt) || 0,
      });
      n += 1;
    }
    if (!n) return 0;
    this.backgroundDeclared = !!snap.declared;
    this.backgroundObservedAt = Number(snap.observedAt) || now;
    this._bgNote('restore', 'restart', 0);
    if (typeof this.onBackgroundChange === 'function') this.onBackgroundChange(this.backgroundView(now));
    return n;
  }

  // Remove the entries a predicate names (the runtime's process-check). Returns the removed count.
  dropBackground(predicate, now = Date.now(), reason = '') {
    this._bgExpire(now);
    const before = this.background.size;
    for (const [id, e] of this.background) {
      if (!predicate(e)) continue;
      this.background.delete(id);
      // A dropped entry that was ever nudged reports its retirement.
      this._bgRetire(e, 'drop', now);
    }
    const removed = before - this.background.size;
    if (removed) {
      this.backgroundObservedAt = now;
      this._bgNote('drop', reason, before);
      if (typeof this.onBackgroundChange === 'function') this.onBackgroundChange(this.backgroundView(now));
    }
    return removed;
  }

  // A process sample that sees a descendant group leader renews every
  // matching entry's lease. Silent except for one 'status-background-renewed' row per entry:
  // no onBackgroundChange, backgroundObservedAt untouched. Returns the number of entries whose
  // expiresAt moved.
  renewBackground(predicate, now = Date.now()) {
    let renewed = 0;
    for (const e of this.background.values()) {
      if (!predicate(e)) continue;
      const next = now + bgCapFor(e.type);
      if (next > e.expiresAt) {
        e.expiresAt = next; e.renewedAt = now; e.renewals = (e.renewals || 0) + 1; renewed += 1;
        // One receipt per entry lifetime — the first renewal that carries the lease past what the grant alone allowed.
        if (!e.capCrossedAt && next > e.firstSeenAt + bgCapFor(e.type)) {
          e.capCrossedAt = now;
          this._bgPending.push({ kind: 'status-background-renewed', payload: { id: e.id, type: e.type, ageMs: Math.max(0, now - e.firstSeenAt), renewals: e.renewals } });
        }
      }
    }
    return renewed;
  }

  // Silent activity evidence (a process-sample CPU delta). Returns the number of entries whose activeAt moved.
  markBackgroundActive(predicate, at = Date.now()) {
    let moved = 0;
    for (const e of this.background.values()) {
      if (!predicate(e)) continue;
      if (at > (e.activeAt || 0)) { e.activeAt = at; moved += 1; }
    }
    return moved;
  }

  // Output-file growth evidence; a never-seen entry counts as growth only when size > 0.
  observeBackgroundOutput(id, { size = 0, mtimeMs = 0 } = {}, at = Date.now()) {
    const e = this.background.get(id);
    if (!e) return false;
    const seen = (e.outSize || 0) > 0 || (e.outMtimeMs || 0) > 0;
    const grew = seen ? (size > (e.outSize || 0) || mtimeMs > (e.outMtimeMs || 0)) : size > 0;
    if (!grew) return false;
    e.activeAt = Math.max(e.activeAt || 0, at);
    e.outSize = size; e.outMtimeMs = mtimeMs;
    return true;
  }

  record(kind, { at = Date.now(), source = '', meta = {} } = {}) {
    const prev = this.verdict(at);
    const bgBefore = this._bgPending.length;
    const bgEventBefore = this._bgEvent ? JSON.stringify(this._bgEvent.payload) : '';
    this._apply(kind, at, source, meta || {});
    const next = this.verdict(at);
    const changed = prev.status !== next.status || prev.reason !== next.reason;
    const bgChanged = this._bgPending.length !== bgBefore
      || (this._bgEvent ? JSON.stringify(this._bgEvent.payload) : '') !== bgEventBefore;
    if (bgChanged && !changed && typeof this.onBackgroundChange === 'function') this.onBackgroundChange(next.background);
    if (changed) {
      const event = { kind, at, source, meta };
      if (typeof this.onTransition === 'function') this.onTransition(prev, next, event);
      if (typeof this.onDiagnostic === 'function') {
        this.onDiagnostic('status-verdict', {
          from: prev.status, fromReason: prev.reason, to: next.status, reason: next.reason,
          evidenceAges: next.evidenceAges, leaseUntil: next.leaseUntil,
          turnSource: next.turn ? next.turn.source : '',
        });
      }
    }
    return { changed, verdict: next };
  }

  _open(authoritative, src, at, leaseMs) {
    if (this.turn && !this.turn.authoritative) this.lastLeaseEndAt = Math.max(this.lastLeaseEndAt, Math.min(this.turn.leaseUntil, at));
    this.everTurn = true;
    this.turn = {
      authoritative, source: src, startedAt: at,
      leaseUntil: authoritative ? 0 : at + leaseMs, interrupting: false,
    };
  }

  _close(src, at) {
    this.turn = null;
    this.wait = null;
    this.hasClose = true;
    this.closeAt = at;
    this.closeSource = src;
  }

  // Open only inside the stall bound. Pure read: no clock of its own (the caller's `now` decides), no mutation.
  // Past max(startedAt, lastAgentEvidenceAt) + policy.stallMs the provider turn is the ledger's stalled case, not an open one.
  providerTurnView(now = Date.now()) {
    const pt = this.providerTurn;
    if (!pt || this.exitedAt) return null;
    const expiresAt = Math.max(pt.startedAt, this.lastAgentEvidenceAt || 0) + this.policy.stallMs;
    return now < expiresAt ? { open: true, startedAt: pt.startedAt, source: pt.source, expiresAt } : null;
  }

  // The moment the session last went quiet (close, or the end of the last probable lease). A CPU sample whose interval
  // began before it measured pre-quiet work.
  quietSince(now) {
    const t = this.turn;
    return Math.max(this.closeAt, this.lastLeaseEndAt, t && !t.authoritative && now >= t.leaseUntil ? t.leaseUntil : 0);
  }

  // A session whose provider earns authority when a hook is observed turns authoritative for the rest of its life.
  // The static table is never touched: this ledger gets its own frozen copy. No-op for every other provider.
  setAuthoritative(on) {
    if (!this.policy.authoritativeWhenObserved) return;
    this.policy = Object.freeze({ ...this.policy, authoritative: !!on });
  }

  // Whether a ready-composer sighting at `at` is honest close evidence. A composer repaint from before the first
  // busy paint must not close an authoritative turn a hook just opened: it closes one only after agent output or a busy
  // line since its start, once the turn is older than submitLeaseMs, or when the user interrupted it (Esc leaves no
  // other close evidence). No open turn (unknown / idle) always closes.
  composerCloses(at) {
    // A composer paint mid-call is the TUI's own repaint, not a close. Only an interrupting set lets the
    // composer through to the guard below.
    if (this.toolCalls.size > 0 && !this.toolCallsInterrupting) return false;
    const t = this.turn;
    return !(t && t.authoritative && !t.interrupting && this.lastAgentOutputAt <= t.startedAt && at - t.startedAt < this.policy.submitLeaseMs);
  }

  // The 2 h cap. Expedite every entry older than the cap (one codex-tool-call-expired diagnostic per entry, ever)
  // and report how many calls remain in flight. Pure reader apart from expiry; the caller's `now` decides.
  toolCallsInFlight(now = Date.now()) {
    for (const [callId, e] of this.toolCalls) {
      const ageMs = Math.max(0, now - (Number(e.openedAt) || 0));
      if (ageMs > CODEX_TOOL_CALL_MAX_MS) {
        this.toolCalls.delete(callId);
        if (typeof this.onDiagnostic === 'function') this.onDiagnostic('codex-tool-call-expired', { callId, name: e.name, ageMs });
      }
    }
    return this.toolCalls.size;
  }

  // The display view of the tool set. null when no call is in flight; name is the most recently opened call and
  // since the oldest open one, so Running shows what the agent is doing and how long the turn has really been busy.
  toolCallsView(now = Date.now()) {
    if (!this.toolCalls.size) return null;
    let name = 'tool';
    let newest = -Infinity;
    let since = Infinity;
    for (const e of this.toolCalls.values()) {
      const openedAt = Number(e.openedAt) || 0;
      if (openedAt >= newest) { newest = openedAt; name = e.name; }
      if (openedAt < since) since = openedAt;
    }
    return { count: this.toolCalls.size, name, since };
  }

  // The one place the tool set moves. `open` / `close` are the rollout's own matched pair; `clear` is a turn boundary.
  _toolCall(meta, at) {
    const op = meta.op;
    if (op === 'open') {
      const callId = meta.callId;
      if (typeof callId !== 'string' || callId.length === 0) return;
      this.toolCalls.set(callId, { name: String(meta.name || 'tool').slice(0, 64), openedAt: at, lastAt: at });
      this.toolCallsInterrupting = false;
      this.lastAgentEvidenceAt = Math.max(this.lastAgentEvidenceAt, at);
      return;
    }
    if (op === 'close') {
      this.toolCalls.delete(meta.callId);
      this.lastAgentEvidenceAt = Math.max(this.lastAgentEvidenceAt, at);
      return;
    }
    if (op === 'clear') {
      this.toolCalls.clear();
      this.toolCallsInterrupting = false;
    }
  }

  _apply(kind, at, source, meta) {
    const p = this.policy;
    if (kind === EVIDENCE.PROCESS_EXIT) {
      this.exitedAt = at;
      // The provider process is gone, so its turn is over.
      this.providerTurn = null;
      // The process is gone, so is its background work.
      const before = this.background.size;
      this.background.clear();
      this.backgroundDeclared = false;
      if (before) { this.backgroundObservedAt = at; this._bgNote('clear', 'process-exit', before); }
      // The process is gone, so is every call it had in flight.
      this.toolCalls.clear();
      this.toolCallsInterrupting = false;
      return;
    }
    if (this.exitedAt) return;

    if (kind === EVIDENCE.VIEWER_OUTPUT) { this.lastViewerOutputAt = Math.max(this.lastViewerOutputAt, at); return; }
    if (kind === EVIDENCE.USER_INPUT || kind === EVIDENCE.USER_SUBMIT || kind === EVIDENCE.USER_INTERRUPT) {
      this.lastUserInputAt = Math.max(this.lastUserInputAt, at);
      // The server knows when a keystroke answered the prompt (_inputMayResolveWaiting).
      if (meta.resolvesWait === true && this.wait && at >= this.wait.at) this.wait = null;
      const t = this.turn;
      if (kind === EVIDENCE.USER_SUBMIT && (!t || (!t.authoritative && at >= t.leaseUntil))) {
        this._open(false, 'submit', at, p.submitLeaseMs);
      } else if (kind === EVIDENCE.USER_INTERRUPT && t) {
        t.interrupting = true;
      }
      // An interrupt marks the tool set (it never removes a call: user evidence never changes a verdict alone). The
      // next ready-composer sighting is then honest close evidence and empties the set (AGENT_READY_COMPOSER).
      if (kind === EVIDENCE.USER_INTERRUPT && this.toolCalls.size > 0) this.toolCallsInterrupting = true;
      return;
    }
    if (kind === EVIDENCE.AGENT_WAIT_CLEARED) {
      // Parity with the server's wait fields: whatever cleared _waitingForInput clears the ledger wait. Bookkeeping only: it
      // is not agent progress (no stall-clock reset), never opens or closes a turn, never renews a lease.
      // No kind filter: the fields' reason can differ from the ledger wait's kind (fields 'choice' from reconcile, ledger
      // 'approval' from approval-detected); every caller is already gated on the fields.
      if (this.wait && at >= this.wait.at) this.wait = null;
      return;
    }
    if (kind === EVIDENCE.AGENT_BACKGROUND_SNAPSHOT) {
      this._bgSnapshot(meta.tasks, at, meta.source || source);
      return;
    }
    if (kind === EVIDENCE.AGENT_BACKGROUND_TASK) {
      this._bgTask(meta, at, source);
      return;
    }
    if (kind === EVIDENCE.AGENT_TOOL_CALL) {
      this._toolCall(meta, at);
      return;
    }
    if (!AGENT_EVIDENCE_KINDS.has(kind)) return;
    // A non-authoritative provider may still open on CPU, but a sample whose interval holds a viewer or user
    // stamp measured CTM-provoked work (repaint, echo), not the agent: dropped whole.
    if (kind === EVIDENCE.PROCESS_CPU_ACTIVE && !p.authoritative && Number(meta.intervalMs) > 0) {
      const from = at - Number(meta.intervalMs);
      if (this.lastViewerOutputAt >= from || this.lastUserInputAt >= from) return;
    }
    // An authoritative provider's idle session (no open authoritative turn) takes nothing from CPU: it must not stamp
    // evidence, renew a probable lease, or hold the 10 s sampling lane. Its hooks own turn boundaries.
    if (kind === EVIDENCE.PROCESS_CPU_ACTIVE && p.authoritative && !(this.turn && this.turn.authoritative)) return;

    // agent/process evidence
    this.lastAgentEvidenceAt = Math.max(this.lastAgentEvidenceAt, at);
    if (AGENT_OUTPUT_KINDS.has(kind)) this.lastAgentOutputAt = Math.max(this.lastAgentOutputAt, at);
    if (kind === EVIDENCE.PROCESS_CPU_ACTIVE) this.lastCpuActiveAt = Math.max(this.lastCpuActiveAt, at);

    switch (kind) {
      case EVIDENCE.AGENT_TURN_START: {
        this.wait = null;
        const src = meta.source || source || 'hook-start';
        if (p.authoritative) this._open(true, src, at, 0);
        else this._open(false, src, at, p.probableLeaseMs);
        // An authoritative turn-start hook is the provider owning a turn. A later start overwrites an open one (a new
        // turn). A non-authoritative provider never earns one.
        if (p.authoritative) this.providerTurn = { startedAt: at, source: src };
        return;
      }
      case EVIDENCE.AGENT_TURN_END:
        // Stop/StopFailure is the provider closing its own turn.
        this.providerTurn = null;
        // A Stop that carries the snapshot applies it first, then closes the turn. Undefined leaves the set alone
        // (A close never clears it).
        if (Array.isArray(meta.backgroundTasks) || meta.backgroundTasks === null) this._bgSnapshot(meta.backgroundTasks, at, meta.source || source);
        this._close(meta.source || source || 'turn-end', at);
        return;
      case EVIDENCE.AGENT_READY_COMPOSER: {
        // After an interrupt, the first honest composer sighting ends the calls the Esc abandoned.
        if (this.toolCalls.size > 0 && this.toolCallsInterrupting) { this.toolCalls.clear(); this.toolCallsInterrupting = false; }
        // Never clears providerTurn — a screen sighting cannot end the provider's turn. Only the display turn moves.
        if (!this.composerCloses(at)) return;
        this._close(meta.source || source || 'ready-composer', at);
        return;
      }
      case EVIDENCE.AGENT_TRANSCRIPT_BOUNDARY: {
        const b = meta.kind || meta.boundary || meta.stopReason || '';
        // end_turn/interrupt are provider-authored turn boundaries (Esc fires no Stop hook); tool_use is mid-turn.
        if (BOUNDARY_CLOSERS.has(b)) { this.providerTurn = null; this._close(`transcript-${b}`, at); }
        return;
      }
      case EVIDENCE.AGENT_WAITING: {
        const wkind = meta.kind || 'approval';
        const blocking = meta.blocking === undefined ? wkind !== 'input' : !!meta.blocking;
        // A composer waiting for input is not a blocker for a lease-only provider: it is a ready composer (same
        // close guard), and it leaves no wait behind to read Needs you.
        if (p.inputWaitIsIdle && wkind === 'input' && !blocking) {
          if (this.composerCloses(at)) this._close(meta.source || source || 'ready-composer', at);
          return;
        }
        // A wait raised with NO turn open is close evidence (the agent is at a prompt, not working), so the verdict
        // once the wait ends is `idle`, never `unknown`. With a turn open a wait still only hides the running verdict.
        if (!this.turn) { this.hasClose = true; this.closeAt = at; this.closeSource = `waiting:${wkind}`; }
        this.wait = { kind: wkind, blocking, at };
        return;
      }
      default:
        break;
    }
    // Neither a busy line nor tool activity clears a blocking wait. Claude runs PreToolUse BEFORE the permission
    // prompt and a parallel subagent's tool hooks arrive while a prompt is up. Only resolvesWait input,
    // AGENT_WAIT_CLEARED, TURN_START/TURN_END(close) and PROCESS_EXIT end it.
    if (!LEASE_RENEWERS.has(kind)) return;
    const t = this.turn;
    // With no hook/OTLP owning turn opens (authoritative:false), plain agent words ARE the open signal.
    // CPU renews the lease of an open turn but never opens one for an authoritative provider (a hook owns opens).
    const opens = (PROBABLE_OPENERS.has(kind) && !(kind === EVIDENCE.PROCESS_CPU_ACTIVE && p.authoritative))
      || (kind === AGENT_OUTPUT && !p.authoritative);
    if (t && !t.authoritative) {
      if (at < t.leaseUntil || opens) {
        if (at >= t.leaseUntil) this._open(false, source || kind, at, p.probableLeaseMs);
        else t.leaseUntil = Math.max(t.leaseUntil, at + p.probableLeaseMs);
      }
    } else if (!t && opens && at >= this.closeAt) {
      this._open(false, source || kind, at, p.probableLeaseMs);
    }
  }

  verdict(now = Date.now()) {
    const t = this.turn;
    const p = this.policy;
    let status; let reason; let since; let leaseUntil = 0;
    const w = this.wait;
    this._bgExpire(now);
    this.toolCallsInFlight(now); // Cap applies before any branch reads the set (turnOpen, toolCalls view)
    const waitLive = w && (w.blocking || !(p.waitingInputStaleMs > 0) || now - w.at < p.waitingInputStaleMs);
    if (this.exitedAt) {
      status = 'exited'; reason = 'exited:process-exit'; since = this.exitedAt;
    } else if (w && w.blocking) {
      status = 'needs_you'; reason = `waiting:${w.kind}`; since = w.at;
    } else if (t && t.authoritative && p.stallMs > 0 && this._stalled(now)) {
      status = 'stalled'; reason = 'stalled:no-agent-evidence';
      since = Math.max(t.startedAt, this.lastAgentEvidenceAt) + p.stallMs;
    } else if (t && t.authoritative) {
      status = 'running'; reason = `turn:${t.source}`; since = t.startedAt;
    } else if (this.toolCallsInFlight(now) > 0) {
      // An in-flight tool call is Running. It outranks a probable lease (the append-silence of the call itself
      // would otherwise expire the lease and read Idle) and shares the background set's place in the order.
      const tv = this.toolCallsView(now);
      status = 'running'; reason = `tool:${tv.name}`; since = tv.since;
    } else if (this.background.size > 0) {
      // Declared background work reads Running, with the work's own type as the reason. It outranks a
      // probable lease (transcript growth / hook activity after a Stop must not flip the reason back to probable).
      const live = [...this.background.values()];
      const types = new Set(live.map(e => e.type));
      status = 'running'; reason = `background:${types.size === 1 ? live[0].type : 'mixed'}`;
      since = Math.min(...live.map(e => e.firstSeenAt));
      leaseUntil = Math.min(...live.map(e => e.expiresAt));
    } else if (t && now < t.leaseUntil) {
      status = 'running'; reason = `probable:${t.source}`; since = t.startedAt; leaseUntil = t.leaseUntil;
    } else if (waitLive) {
      status = 'needs_you'; reason = `waiting:${w.kind}`; since = w.at;
    } else if (this.hasClose || this.everTurn) {
      status = 'idle';
      if (t) { reason = 'idle:lease-expired'; since = t.leaseUntil; }
      else if (this.hasClose) { reason = `idle:${this.closeSource}`; since = this.closeAt; }
      else { reason = 'idle:lease-expired'; since = this.createdAt; }
    } else {
      status = 'unknown'; reason = 'unknown:no-close-evidence'; since = this.createdAt;
    }
    return {
      status, reason, since, verdictAt: now, leaseUntil,
      turnOpen: !!(t && (t.authoritative || now < t.leaseUntil)) || this.toolCalls.size > 0,
      providerTurn: this.providerTurnView(now),
      background: this.backgroundView(now),
      toolCalls: this.toolCallsView(now),
      turn: t && (t.authoritative || now < t.leaseUntil)
        ? { open: true, authoritative: t.authoritative, source: t.source, startedAt: t.startedAt, interrupting: t.interrupting }
        : null,
      lastAgentOutputAt: this.lastAgentOutputAt,
      lastAgentEvidenceAt: this.lastAgentEvidenceAt,
      lastCpuActiveAt: this.lastCpuActiveAt,
      lastViewerOutputAt: this.lastViewerOutputAt,
      lastUserInputAt: this.lastUserInputAt,
      evidenceAges: {
        agentOutput: ageOf(now, this.lastAgentOutputAt),
        agentEvidence: ageOf(now, this.lastAgentEvidenceAt),
        cpu: ageOf(now, this.lastCpuActiveAt),
        viewerOutput: ageOf(now, this.lastViewerOutputAt),
        userInput: ageOf(now, this.lastUserInputAt),
      },
    };
  }

  // Agent-class evidence only (never viewer/user activity). Cheap age pre-check keeps the
  // common running path allocation-free; evaluateTurnStall owns the actual decision.
  _stalled(now) {
    // A quiet in-flight call is busy, not wedged: the agent is waiting on a tool, and the TUI appends nothing
    // while it does. Never demote to Stalled (or auto-nudge) while a call is open; the 2 h cap still bounds an orphan.
    if (this.toolCallsInFlight(now) > 0) return false;
    const t = this.turn;
    const last = Math.max(t.startedAt, this.lastAgentEvidenceAt);
    if (now - last < this.policy.stallMs) return false;
    return evaluateTurnStall({
      now, turnOpenAt: t.startedAt, lastPtyAt: this.lastAgentOutputAt,
      lastHookAt: this.lastAgentEvidenceAt, lastCpuActiveAt: this.lastCpuActiveAt, thresholdMs: this.policy.stallMs, processAlive: true,
    }).action === 'stall';
  }
}

module.exports = { SessionStatusLedger, EVIDENCE, AGENT_OUTPUT, PROVIDER_STATUS_POLICY, BG_END_STATUSES, BG_SHELL_MAX_MS, BG_QUIET_MS, BG_DECLARED_MAX_MS, BG_LABEL_MAX, normalizeBackgroundTask, bgDeadlineMsOf, sessionVerdict };

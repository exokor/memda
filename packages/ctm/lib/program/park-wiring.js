'use strict';

// The PRODUCTION deps of the Stop-hook park point (`lib/api/ingress.js#maybeCompactParkedLane` reads
// `_deps.programPark`). Built here so the server edit is one property in the existing
// `S.ingressApi.configure({...})` object (server/init/13.js), like lib/program/economy-wiring.js.
//
// No new reader and no new store. Each dep adapts ONE existing CTM surface:
//   lastParkedCacheRead  the per-request usage ledger, read-pool op `readUsageLedgerCalls`
//                        (lib/read-pool-op-registry.js; worker case over lib/usage-ledger/read.js, rows
//                        newest first, CALL_COLUMNS include `cache_read`). Off the main thread, bounded.
//                        Scoped to the LEAD's own calls (`scopeRoles:['self']`,
//                        `leadOnly:true`), so a delegated worker's bigger context is never read as the
//                        lane's; returns {cacheRead, ts} or null.
//   lastCompaction       the newest RECORDED compaction, observed in-process: this module subscribes
//                        park.noteCompaction to lib/runtime-context-truth.js#onCompactBoundary, the one
//                        main-thread writer of `context_compacted` (server/parts/43-index-model.js:452).
//                        No read-pool op: workers/read-pool-worker.js is frozen at its size.
//   openWaits            lib/session-create/worker-notices.js#liveWorkers (in memory).
//   isIdle               the status-ledger verdict, the SAME rule lib/program/events-wiring.js ships.
//   ownerHoldOf          the owner-interrupt hold server/init/14.js creates once.
//   submitPrompt         the SAME idle-only wire path server/init/14.js passes to lib/api/programs.js.
//
// The re-seat dep (`reseatLane`, lib/program/reseat.js) was removed with the re-seat itself,
// so `io.createSession` is gone.
//
// Every read fails SAFE: a failed ledger read is null (no action), never a throw into the hook.

const park = require('./park');
const runtimeContextTruth = require('../runtime-context-truth');
const workerNotices = require('../session-create/worker-notices');
// The production deps of the
// stop-compact rule. The rule itself is lib/stop-compact.js; this is its ONE reader set.
const stopCompact = require('../stop-compact');
const { resolveProgramDb } = require('./membership');
const { getMember, getProgram, getLane, programLabel } = require('./store-read');
const laneClose = require('./lane-close');

// Both ledger readers below are asked for the SAME session by more than one caller inside one tick —
// the Stop hook's park read and the 60 s stop-compact sweep (server/parts/27-state-sync.js) both run
// through this reader set, and each pass asks per session. Identical requests share ONE read-pool op
// (lib/usage-ledger-calls-flight.js), so a slow sweep can no longer stack identical reads behind the
// op that still occupies a worker.
const usageLedgerCallsFlight = require('../usage-ledger-calls-flight');
const { readUsageLedgerCallsCoalesced } = usageLedgerCallsFlight;

const LEDGER_READ_TIMEOUT_MS = 2000;

let _unsubscribe = null;

/**
 * @param {object} S  the server state (dbModule, getSession, _statusLedgerVerdict, remoteSessionsApi)
 * @param {{ runReadPoolOp: Function }} io
 */
function buildProgramParkDeps(S, io = {}) {
  if (_unsubscribe) _unsubscribe();
  _unsubscribe = runtimeContextTruth.onCompactBoundary(park.noteCompaction);

  const submitPrompt = ({ sessionId, text, clientMessageId }) => S.remoteSessionsApi._sendRemoteTerminalSubmission(
    { ctmAuth: {} }, sessionId, text,
    {
      messageId: clientMessageId, source: 'program-lane', action: 'submit-prompt',
      // A lane/park submission is a program-event delivery (not the owner typing).
      deliveryPath: 'program-event',
    },
  );

  return {
    lastParkedCacheRead: async (ctmSessionId) => {
      if (typeof io.runReadPoolOp !== 'function') return null;
      try {
        const page = await readUsageLedgerCallsCoalesced(
          io.runReadPoolOp,
          { dbPath: S.dbModule.getDbPath(), ctmSessionId, limit: 1, scopeRoles: ['self'], leadOnly: true, withFreshness: true },
          { timeoutMs: LEDGER_READ_TIMEOUT_MS },
        );
        // A ledger that has not consumed
        // the session's transcript is not a reading of that session — a stale `cache_read` is not
        // evidence of a big context, so this reader answers null (no action) and the park re-decides
        // next pass. "No reading" is exactly what the callers (lib/api/ingress.js:152,
        // lib/program/park.js:370) already handle.
        if (page && page.freshness && page.freshness.behind === true) return null;
        const newest = page && Array.isArray(page.calls) ? page.calls[0] : null;
        if (!newest) return null;
        return { cacheRead: Number(newest.cache_read) || 0, ts: Number(newest.ts) || 0 };
      } catch (error) {
        // HANDLE: an unreadable ledger means "no evidence of a big context" -> no compaction action this park.
        console.error('[program-park] usage ledger read failed:', (error && error.message) || error);
        return null;
      }
    },
    lastCompaction: (ctmSessionId) => park.lastNotedCompaction(ctmSessionId),
    openWaits: (ctmSessionId) => workerNotices.liveWorkers(ctmSessionId)
      .map((worker) => ({ kind: 'worker', ctm_session_id: worker.worker_id })),
    isIdle: (ctmSessionId) => {
      const session = S.getSession(ctmSessionId);
      if (!session) return false;
      const verdict = S._statusLedgerVerdict(session, Date.now());
      return Boolean(verdict) && verdict.status === 'idle';
    },
    // The same owner-hold instance
    // the drain reads (server/init/14.js creates it once). lib/program/park.js#isIdleFor answers false
    // while it is set, so a park never compacts a session the owner stopped or is typing in.
    ownerHoldOf: (ctmSessionId) => (S.ownerHold ? S.ownerHold.get(ctmSessionId) : null),
    submitPrompt,
    // The stop-compact reader set rides the same configure object, so the Stop hook and the
    // 60 s sweep share ONE reader set (`_deps.programPark.stopCompact` / the sweep's own build).
    stopCompact: buildStopCompactDeps(S, io),
  };
}

// ── The stop-compact production deps ─────────────────────────────────────────────────────
//
// The deps lib/stop-compact.js#runStopCompact asks for, each adapting ONE existing CTM surface:
//   viewOf            the RAW lifecycle view (lib/agent-bundle/drift.js:130-135 shape) — `isActiveTab`
//                     and `lastFocusedAt` read BEFORE evaluateManualPark zeroes them, plus the class
//                     and agent facts the rule needs;
//   verdictOf         S._statusLedgerVerdict — the same verdict lib/program/park.js#isIdleFor reads;
//   ownerHoldOf       the one owner-hold instance (server/init/14.js), as park-wiring already passes;
//   draftOpen         the same hold's `draftOpen` (an unsent composer draft);
//   ctxOf             the per-request usage ledger (its four context columns) and its own `ts`.
//                     Codex rollout `token_count` events are ingested into the SAME table
//                     (lib/usage-ledger/codex-parse.js:120-133), so one reader serves both providers.
//                     When the ledger has NO row for the session — every Codex program
//                     session on this box — it falls back to
//                     the IN-MEMORY context badge CTM already holds for that session, never a
//                     rollout/transcript read on main;
//   lastCompactionOf  the recorded compaction — BEST source first: the in-process note
//                     (park.noteCompaction), then the persisted-derived badge (compactionFromBadge),
//                     then the durable `context_compacted` row off the read pool
//                     (persistedCompactionOf).
//                     ASYNC — lib/stop-compact.js awaits its readers via `readSafely`;
//   submitPrompt      the SAME idle-only wire path the park point uses;
//   recordDiagnostic  the caller's own recorder (io.recordDiagnostic) — optional, telemetry only.
//
// Every read fails SAFE: an unreadable fact is null (no action), never a throw into a hook.

function nonEmpty(value) {
  return typeof value === 'string' ? value.trim().length > 0 : (value !== null && value !== undefined && value !== '');
}

/** `ctx = input + cache_read + cache_write_5m + cache_write_1h` off one usage-ledger row. */
function contextTokensOf(row) {
  if (!row || typeof row !== 'object') return 0;
  return (Number(row.input) || 0) + (Number(row.cache_read) || 0)
    + (Number(row.cache_write_5m) || 0) + (Number(row.cache_write_1h) || 0);
}

/** The agent family, as server/parts/14-record-runtime.js:447 reads it (the same two S parsers). */
function agentOfSession(S, session) {
  if (!session || session.type === 'memda' || session.transport === 'acp') return '';
  return (typeof S.normalizeAgentType === 'function' ? S.normalizeAgentType(session.agentType || session._providerId || '') : '')
    || (typeof S.detectAgentType === 'function' ? S.detectAgentType(session.cmd || '') : '')
    || 'shell';
}

/** "No model call for MIN_IDLE_MS" (the smaller agent floor, see listSessions) — the SAME fields the
 *  drift pass reads (27-state-sync.js:450-462). */
function lastActivityAtOf(S, session) {
  const ledger = typeof S._statusLedgerFor === 'function' ? S._statusLedgerFor(session) : null;
  const turn = ledger && typeof ledger.providerTurnView === 'function' ? ledger.providerTurnView(Date.now()) : null;
  const at = Math.max(
    Number(session.lastPtyActivity) || 0,
    Number(session._lastRawPtyOutputAt) || 0,
    Number(session.lastMeaningfulActivityAt) || 0,
    Number(ledger && ledger.lastAgentEvidenceAt) || 0,
    Number(ledger && ledger.lastAgentOutputAt) || 0,
    Number(turn && turn.startedAt) || 0,
  );
  return at > 0 ? at : null;
}

/**
 * The clock the idle anchor actually reads — the session's last MODEL
 * REQUEST, not its last paint, and not its transcript growth either.
 *
 * WHY IT EXISTS. `lastActivityAtOf` above is the RAW activity stamp: it folds in `lastPtyActivity`,
 * `_lastRawPtyOutputAt` and `lastMeaningfulActivityAt`, every one of which a TUI redraw, a background
 * job's output, a restore repaint or a state-sync broadcast advances. A session whose model has been
 * idle therefore does not survive the sweep's cost filter while its PTY stays chatty, and no skip row
 * is written for those misses because the sweep never asks. Sessions that pass every eligibility gate
 * but are filtered out here are the ones this clock exists to rescue.
 *
 * WHICH STAMPS, EXACTLY. Only a REQUEST the provider itself recorded, i.e. the shaped badge's own
 * timestamp (`summaryAtMs`): Claude's last `message.usage` record / Codex's `token_count` line
 * (lib/session-token-usage.js:723, :822), the SAME reading `cachedContextOf` serves the context reading and its anchor from.
 *
 * WHY `lastAgentOutputAt` IS EXCLUDED.
 * Folding in the status ledger's `lastAgentOutputAt` (transcript growth, agent output,
 * a busy line) or the provider turn's `startedAt` would treat ACTIVITY as calls: every
 * `/compact` this rule submits is written to the transcript as a user record, and its boundary (or its
 * "Not enough messages to compact." line) grows the transcript too, so `lastAgentOutputAt` re-dates the
 * anchor at every compaction the rule itself performed. The idle episode key (`${id}:${lastCallAtMs}`)
 * then changes each time, the once-per-episode rule never matches, its `already-compacted` never holds
 * (the anchor sits at or after the compaction) and the same idle EM is compacted repeatedly,
 * on ONE unchanged ctx reading. A user prompt, a local command line, a
 * compaction boundary and a stop-compact-submitted prompt must none of them move this clock.
 *
 * DELIBERATELY NOT read: `lastAgentEvidenceAt` / `lastAgentOutputAt` (CPU-active samples, CTM-side
 * `looping:scheduled-wake` bookkeeping, transcript growth and agent output lines — watchdog-wiring.js:
 * 256-262), the provider turn's `startedAt` (a TURN, opened by the prompt submit whether or not a model
 * is ever called; an open turn already refuses on its own), and every PTY/broadcast/lifecycle stamp above.
 *
 * @returns {number|null} epoch ms, or null when the session carries no model-request evidence at all.
 */
function lastModelCallAtOf(session) {
  if (!session || typeof session !== 'object') return null;
  const at = Math.max(
    summaryAtMs(session._lastTokenSummary),
    summaryAtMs(session._lastRuntimeContextTruth),
  );
  return at > 0 ? at : null;
}

/** The sweep's COST-FILTER reading (never the anchor, never the episode key) — the model
 *  request when the box has one, and the raw activity stamps only for a session that carries no
 *  model-request evidence at all. Only `listSessions` reads it: the DECISION's own anchor is
 *  `lastModelCallAtOf` (via `cachedContextOf` / the usage ledger), so activity can never re-open an
 *  idle episode (see `lastModelCallAtOf` above). */
function lastCallOrActivityAtOf(S, session) {
  const modelAt = lastModelCallAtOf(session);
  return modelAt === null ? lastActivityAtOf(S, session) : modelAt;
}

/** The time a shaped token-summary badge carries of its own, in ms (0 = no badge, or no time in it). */
function summaryAtMs(summary) {
  if (!summary || typeof summary !== 'object') return 0; // no badge at all is "no time", never a throw
  const diagnostics = summary.diagnostics && typeof summary.diagnostics === 'object' ? summary.diagnostics : null;
  // Codex's `token_count` rollout timestamp and Claude's last usage record both land in
  // `breakdown.lastUsageAt` (lib/session-token-usage.js:723, :822); a runtime-truth row carries its
  // own `created_at_ms` through the shaper (server/parts/43-index-model.js:365).
  const raw = (summary.breakdown && summary.breakdown.lastUsageAt)
    || (diagnostics && diagnostics.runtimeTruthCreatedAtMs)
    || 0;
  const ms = typeof raw === 'number' ? raw : Date.parse(String(raw));
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

/**
 * The in-memory context reading CTM already keeps for this session's badge — the
 * SAME value the model chip renders (server/parts/43-index-model.js:803 serves
 * `_dshContextTruth.badgeForSession(s) || s._lastTokenSummary || s._lastRuntimeContextTruth`).
 * `_lastTokenSummary` is where a `computeSessionTokenUsage` result lands
 * (43-index-model.js `_rememberTokenSummary`), i.e. where lib/session-token-usage.js:705's Codex
 * `_codexCurrentContextTokens` ends up. This reads the CACHE ONLY: no rollout/transcript open, no
 * stat, no DB — nothing synchronous on the main thread (owner rule), so a Codex session with no
 * usage-ledger row can still answer the context reading and its anchor.
 *
 * @returns {{ctx:number, lastCallAtMs:number, window:number}|null} null when the session holds no
 *   reading at all. `window` is the real context window (`summary.ctxWindow`, the number the provider
 *   reported — server/parts/43-index-model.js:186-188,211), 0 when the badge does not know it.
 */
function cachedContextOf(session) {
  if (!session || typeof session !== 'object') return null;
  const summary = (session._lastTokenSummary && typeof session._lastTokenSummary === 'object')
    ? session._lastTokenSummary
    : ((session._lastRuntimeContextTruth && typeof session._lastRuntimeContextTruth === 'object')
      ? session._lastRuntimeContextTruth : null);
  if (!summary) return null;
  const ctx = Number(summary.ctx);
  if (!Number.isFinite(ctx)) return null;
  // The newest of the reading's own timestamp (when it has one) and the session's last MODEL
  // REQUEST. This is the anchor the rule's idle episode is keyed on, so it is `lastModelCallAtOf`
  // (badge usage record / runtime-truth row) and NOT the sweep's cost-filter reading
  // (`lastCallOrActivityAtOf`, which may fall back to raw activity): a TUI redraw, a local command
  // line, a `/compact` this rule itself submitted and a compaction boundary are all activity and must
  // never re-date the anchor (the compaction loop — see `lastModelCallAtOf` above). 0 = "no call
  // time known", which the rule reads as `unreadable`, never as "compact".
  const lastCallAtMs = Math.max(summaryAtMs(summary), Number(lastModelCallAtOf(session)) || 0);
  // The provider's REAL window, off the same badge. `ctxWindow` is what the runtime-truth
  // shaper stores (43-index-model.js:186-188,211); `window` is the older spelling. 0 = unknown, which
  // leaves the rule's absolute 120k floor alone — never a guessed window.
  const window = Number(summary.ctxWindow != null ? summary.ctxWindow : summary.window) || 0;
  return { ctx, lastCallAtMs, window };
}

/**
 * C (follow-up): the last RECORDED compaction, read off the
 * session's own in-memory runtime-truth/token badge when `park.lastNotedCompaction` is empty.
 *
 * `park._compactions` is fed IN-PROCESS by `park.noteCompaction` (the `onCompactBoundary` observer),
 * so a primary restart empties it and the once-per-episode rule goes blind — the second half of the measured loop. The
 * badge closes that gap with NO synchronous DB read: `summary.compactBoundary` is written by the SAME
 * shapers that persist `context_compacted` (codex: lib/session-token-usage.js:734 for a post-compaction
 * `token_count`; Claude: lib/claude-usage-scan.js:139 for a `compact_boundary` record), and
 * `_lastTokenSummary` / `_lastRuntimeContextTruth` are (re)derived from those PERSISTED events by the
 * heartbeat batch (server/parts/43-index-model.js).
 *
 * WHAT THE BADGE DOES *NOT* DO. The badge holds
 * a boundary only while it is still the NEWEST reading. Codex clears it on the very next normal turn:
 * `postCompact` is true only while the LAST `token_count` is the post-compaction one
 * (lib/session-token-usage.js:734), so a turn after the compaction leaves `compactBoundary` null and
 * the once-per-episode rule goes blind again even though the compaction IS still on disk. That is the restart-then-turn gap — hence the durable `persistedCompactionOf` fallback below, which reads the
 * recorded `context_compacted` row itself and survives any number of later turns.
 *
 * The badge's `at` is the boundary's own time. A later real model call either clears the badge (codex's
 * `postCompact` is true only while the LAST `token_count` is the post-compaction one) or leaves `at`
 * in the past (Claude's accumulator keeps the boundary), and lib/stop-compact.js#decideStopCompact
 * compares it against the newest call — so a stale boundary can never skip a session that grew.
 *
 * @param {object|null} session
 * @returns {{at:number, postTokens:number, preTokens:number, trigger:string}|null}
 */
function compactionFromBadge(session) {
  if (!session || typeof session !== 'object') return null;
  const summary = (session._lastTokenSummary && typeof session._lastTokenSummary === 'object')
    ? session._lastTokenSummary
    : ((session._lastRuntimeContextTruth && typeof session._lastRuntimeContextTruth === 'object')
      ? session._lastRuntimeContextTruth : null);
  const boundary = summary && summary.compactBoundary;
  if (!boundary || typeof boundary !== 'object') return null;
  // The boundary's own time, falling back to the badge's own request time (`summaryAtMs`, the same
  // reading the idle anchor uses) so a boundary with no in-band time is still usable — 0 is "no time".
  const at = Number(boundary.at) || summaryAtMs(summary) || 0;
  if (!(at > 0)) return null;
  const num = (value) => (Number.isFinite(Number(value)) ? Math.max(0, Math.round(Number(value))) : 0);
  return {
    at,
    postTokens: num(boundary.postTokens),
    preTokens: num(boundary.preTokens),
    trigger: typeof boundary.trigger === 'string' ? boundary.trigger : '',
  };
}

/**
 * The LAST-RESORT durable
 * floor — the session's newest `ctm_runtime_events` row of type `context_compacted` with a positive
 * `post_tokens`, read through the read pool (op `readLatestCompactionEvent`). This is the only reader
 * of the recorded compaction that survives BOTH a primary restart (`park._compactions` is in-process)
 * AND any number of normal turns afterwards (the Codex badge drops `compactBoundary` on the next
 * `token_count`, see `compactionFromBadge` above). It is tried LAST, so a fresher in-process note or
 * badge boundary always wins; it answers `null` when the session has no such row, which is exactly
 * the "no recorded compaction anywhere" case — the caller then falls to the agent prior.
 *
 * Every read fails SAFE: a missing op, a null answer, or a throwing pool read is `null` (no action),
 * never a throw into the Stop hook and never a fire caused by the failure. The `at` is the
 * row's `created_at_ms` (ms — the same unit `park.noteCompaction`/`compactionFromBadge` use).
 *
 * @param {object} S  server state (reads `S.dbModule.getDbPath()`)
 * @param {{ runReadPoolOp?: Function }} io
 * @param {string} ctmSessionId
 * @returns {Promise<{at:number, postTokens:number, source:'runtime-event'}|null>}
 */
async function persistedCompactionOf(S, io, ctmSessionId) {
  const id = String(ctmSessionId || '').trim();
  if (!id) return null;
  if (!io || typeof io.runReadPoolOp !== 'function') return null;
  try {
    const answer = await io.runReadPoolOp(
      'readLatestCompactionEvent',
      { dbPath: S.dbModule.getDbPath(), ctmSessionId: id },
      { timeoutMs: LEDGER_READ_TIMEOUT_MS },
    );
    if (!answer || typeof answer !== 'object') return null;
    const at = Number(answer.at);
    const postTokens = Number(answer.postTokens);
    if (!Number.isFinite(at) || at <= 0) return null;
    if (!Number.isFinite(postTokens) || postTokens <= 0) return null;
    return { at, postTokens, source: 'runtime-event' };
  } catch (error) {
    // HANDLE: an unreadable telemetry row is not evidence of "no floor" and is never 0 — it is simply
    // no fallback, so the caller keeps whatever the note/badge/prior already said. Never a throw
    // A Stop hook must not fail because telemetry.db was busy.
    console.error('[stop-compact] persisted compaction read failed:', (error && error.message) || error);
    return null;
  }
}

/**
 * The in-memory badge reading, TAGGED with where it came from. A session with no badge at
 * all reads as `{ctx: NaN, lastCallAtMs: 0, behind: true}` — fail closed, since a caller reaching here
 * has no other evidence (a "null session reading"). `source` is one of
 * `badge` | `badge-after-ledger-error`; only the error path sets `behind`, so an ANSWERED page with no
 * calls (a Codex program session) still gets its badge anchor read the normal way.
 *
 * @param {object|null} session
 * @param {'badge'|'badge-after-ledger-error'} source
 * @returns {{ctx:number, lastCallAtMs:number, window:number, behind?:boolean, source:string}}
 */
function badgeReadingOf(session, source) {
  const cached = cachedContextOf(session);
  const reading = cached
    ? { ...cached, source }
    : { ctx: NaN, lastCallAtMs: 0, window: 0, source };
  // Only the ERROR path is `behind`: an answered page with no calls is a real (if useless) reading,
  // and the rule already refuses a non-finite ctx as `below-threshold`.
  if (source === 'badge-after-ledger-error') reading.behind = true;
  return reading;
}

/**
 * The NEWEST of several compaction readings — the non-null entry with the largest finite
 * `at`, or null when none carries one. "First non-null" was the gap: an OLDER in-memory badge boundary
 * hid a NEWER recorded row, so the episode rule compared the wrong boundary (park-wiring.js:499-501).
 * @param {Array<object|null|undefined>} candidates
 * @returns {object|null}
 */
function newestOf(candidates) {
  let best = null;
  for (const candidate of (Array.isArray(candidates) ? candidates : [])) {
    if (!candidate || typeof candidate !== 'object') continue;
    const at = Number(candidate.at);
    if (!Number.isFinite(at) || at <= 0) continue;
    if (!best || at > Number(best.at)) best = candidate;
  }
  return best;
}

/**
 * @param {object} S  the server state (sessions, getSession, dbModule, _statusLedgerVerdict,
 *                    _sessionLifecycleView, ownerHold, remoteSessionsApi)
 * @param {{ runReadPoolOp?: Function, recordDiagnostic?: Function }} io
 */
function buildStopCompactDeps(S, io = {}) {
  // The accessor the rest of this file already uses — never the raw session map
  // (bin/session-access-lint.js counts `sessions.get(` in lib/, and maxNewFileOccurrences is 0).
  const sessionOf = (ctmSessionId) => (typeof S.getSession === 'function' ? (S.getSession(ctmSessionId) || null) : null);

  // The class, or the reason this session is not one of the eligible classes.
  //
  // A
  // session with NO program_members row is the OWNER'S OWN TAB and is now an ELIGIBLE class (`owner`),
  // not a skip. The three cases that USED to answer `owner-tab` — an unreadable program store, a
  // malformed membership row, and a ticketed TL whose lane is missing — are not owner tabs and now
  // report `class-unknown` (still excluded). Workers and ended lanes keep their own reasons.
  const classOf = (ctmSessionId, session) => {
    if (typeof S.isWorkerSessionObj === 'function' && S.isWorkerSessionObj(session)) return { class: null, classReason: 'worker' };
    let db = null;
    try { db = resolveProgramDb({ dbModule: S.dbModule }); } catch { db = null; }
    if (!db) return { class: null, classReason: 'class-unknown' }; // unreadable store != an owner tab
    let member = null;
    try { member = getMember(db, ctmSessionId); } catch { member = null; }
    // No member row: the owner's own tab. Eligible (class `owner`), same rule as em/tl.
    if (!member) return { class: 'owner', classReason: null };
    const role = String(member.role || '');
    if (role === 'em') {
      const program = getProgram(db, member.programId);
      return { class: 'em', classReason: null, programLabel: program ? (program.label || programLabel(program)) : '' };
    }
    // A malformed membership (not an em, not a ticketed tl) is not an owner tab.
    if (role !== 'tl' || !nonEmpty(member.ticketId)) return { class: null, classReason: 'class-unknown' };
    let lane = null;
    try { lane = getLane(db, member.ticketId); } catch { lane = null; }
    if (!lane) return { class: null, classReason: 'class-unknown' }; // a ticketed tl with no lane
    // An ENDED lane is excluded — its fix is lanes-close, not a compaction.
    try { if (laneClose.isClosedProgramLane(db, ctmSessionId) === true) return { class: null, classReason: 'ended-lane' }; }
    catch { return { class: null, classReason: 'ended-lane' }; }
    return { class: 'tl', classReason: null, laneSlug: lane.slug, laneTicketId: lane.ticketId };
  };

  return {
    // The sweep's cost filter ("asking only sessions past MIN_IDLE_MS"): the DECISION still
    // gates on the ledger's own last-call reading, but only a session that has been quiet this long is
    // worth the ledger round trip. The floor is THIS session's own agent's (the rule:
    // Codex 10 min, Claude 30), so a Codex session is asked from its own 10 minutes while a
    // Claude session inside its own 30 is never enumerated at all — never asked, never a `too-soon` row.
    // Both numbers come from STOP_COMPACT (stop-compact.js: "the one truth for every number in the
    // rule"), the same frozen object the idle reading uses; `minIdleMsFor(agent)` is that split, not exported here
    // (exporting it is a one-line change in lib/stop-compact.js,
    // left to that module's owner). The agent is normalized first because a session
    // record may carry a harness name (`codex-cli`) rather than the family; `decideStopCompact` reaches
    // the same floor through the same normalizer.
    //
    // The floor is compared against the session's model-request clock
    // (`lastCallOrActivityAtOf`), not its last paint — the same clock the idle reading uses. Before,
    // a chatty PTY hid a session whose model had gone quiet for the whole 20-min window (see
    // `lastModelCallAtOf` above). This is a COST FILTER only — the DECISION re-reads
    // `ctxOf`/`lastModelCallAtOf` for the anchor, so nothing this filter admits can re-open an episode.
    listSessions: () => {
      const now = Date.now();
      const out = [];
      for (const session of (S.sessions && typeof S.sessions.values === 'function' ? S.sessions.values() : [])) {
        if (!session || !session.id) continue;
        if (session._exited || session._restoreDeferred || !session.ptyProcess) continue;
        if (typeof S.isWorkerSessionObj === 'function' && S.isWorkerSessionObj(session)) continue; // workers are not an eligible class
        const floorMs = stopCompact.normalizeStopCompactAgent(agentOfSession(S, session)) === 'codex'
          ? stopCompact.STOP_COMPACT.CODEX_MIN_IDLE_MS
          : stopCompact.STOP_COMPACT.MIN_IDLE_MS;
        const at = lastCallOrActivityAtOf(S, session);
        if (at === null || now - at < floorMs) continue;
        out.push(session.id);
      }
      return out;
    },
    viewOf: (ctmSessionId) => {
      const session = sessionOf(ctmSessionId);
      if (!session) return null;
      const now = Date.now();
      const base = typeof S._sessionLifecycleView === 'function' ? (S._sessionLifecycleView(session, { now }) || {}) : {};
      // `modelCallAtMs` is the session's last MODEL REQUEST (`lastModelCallAtOf`, never the activity
      // stamps), so a skip's idle episode (one `stop-compact-skipped` row per (session, reason,
      // episode)) is keyed by the model call even when the decision never reached the ledger reading
      // that carries `lastCallAtMs` — and a stop-compact submit / boundary / "Not enough messages"
      // line, none of which is a model call, cannot open a new episode.
      return {
        ...base,
        ...classOf(ctmSessionId, session),
        agent: agentOfSession(S, session),
        modelCallAtMs: lastModelCallAtOf(session),
      };
    },
    verdictOf: (ctmSessionId) => {
      const session = sessionOf(ctmSessionId);
      if (!session) return null;
      return typeof S._statusLedgerVerdict === 'function' ? (S._statusLedgerVerdict(session, Date.now()) || null) : null;
    },
    ownerHoldOf: (ctmSessionId) => (S.ownerHold ? S.ownerHold.get(ctmSessionId) : null),
    draftOpen: (ctmSessionId) => Boolean(S.ownerHold && typeof S.ownerHold.draftOpen === 'function' && S.ownerHold.draftOpen(ctmSessionId)),
    ctxOf: async (ctmSessionId) => {
      // The ledger is the FIRST source: it carries the four context columns and the provider's own
      // call time off one row.
      if (typeof io.runReadPoolOp === 'function') {
        let page;
        try {
          page = await readUsageLedgerCallsCoalesced(
            io.runReadPoolOp,
            { dbPath: S.dbModule.getDbPath(), ctmSessionId, limit: stopCompact.STOP_COMPACT.FLOOR_WINDOW_CALLS, scopeRoles: ['self'], leadOnly: true, withFreshness: true },
            { timeoutMs: LEDGER_READ_TIMEOUT_MS },
          );
        } catch (error) {
          // A ledger read that THROWS or TIMES OUT is NOT a reading. Falling through to the
          // badge here was the fire: the badge carries no freshness, so a stale badge anchor
          // was read as an idle session. Fail closed — the badge reading ships WITH `behind`, and
          // lib/stop-compact.js#decideStopCompact skips it as `ledger-behind`.
          console.error('[stop-compact] usage ledger read failed:', (error && error.message) || error);
          return badgeReadingOf(sessionOf(ctmSessionId), 'badge-after-ledger-error');
        }
        const newest = page && Array.isArray(page.calls) ? page.calls[0] : null;
        if (newest) {
          const reading = { ctx: contextTokensOf(newest), lastCallAtMs: Number(newest.ts) || 0 };
          // The SAME page answers the floor — the newest row
          // that ends a compaction drop in this window, 0 when no drop is seen (the
          // decision then uses the agent prior). One read-pool call serves both ctx and floorCtx.
          reading.floorCtx = stopCompact.floorFromLedgerRows(page.calls, contextTokensOf);
          // The ledger is
          // authoritative for the AMOUNT, never for the RECENCY. When it has not consumed the
          // session's lead transcript, `ts` is not "the last model call" and the idle band computed
          // from it is not evidence of idleness (long stretches of phantom idle on a live
          // turn). Carry the verdict; lib/stop-compact.js#decideStopCompact skips on it.
          if (page.freshness && page.freshness.behind === true) reading.behind = true;
          // The ledger carries no window, so the badge's own reading rides with it (0 when the
          // badge does not know one — it is cache-only, never a second read).
          const cached = cachedContextOf(sessionOf(ctmSessionId));
          reading.window = Number(cached && cached.window) || 0;
          reading.source = 'ledger';
          return reading;
        }
        // The ledger ANSWERED and held no call for this session (a Codex program session has no
        // ledger row). An answered page is not an error, so the badge answers without
        // `behind`.
        return badgeReadingOf(sessionOf(ctmSessionId), 'badge');
      }
      // No read pool at all: the in-memory badge is the only source, and there is nothing to be behind
      // on. Still no I/O of any kind on this thread.
      return badgeReadingOf(sessionOf(ctmSessionId), 'badge');
    },
    // The in-process note first (freshest), then the persisted-derived badge (survives a
    // restart — see compactionFromBadge above).
    // The freshest source first — the in-process note, then the (persisted-derived)
    // badge, then the DURABLE recorded row off the read pool. The two in-memory sources are empty after
    // a restart and the badge is cleared by the next normal turn, so the third is what makes the floor
    // survive a restart AND later turns.
    // ASYNC: lib/stop-compact.js#runStopCompact already awaits its readers via `readSafely`, so the
    // rule needs no change; a caller must `await` this dep.
    lastCompactionOf: async (ctmSessionId) => newestOf([
      park.lastNotedCompaction(ctmSessionId),
      compactionFromBadge(sessionOf(ctmSessionId)),
      await persistedCompactionOf(S, io, ctmSessionId),
    ]),
    // The DURABLE last fire — the newest `stop-compact` row this session owns in
    // session_diagnostics, read through the read pool (op `listSessionDiagnostics`, which routes to the
    // telemetry domain; 04-run-op.js returns the rows OLDEST-first, so the last one is the newest).
    // A THROW propagates on purpose: lib/stop-compact.js#runStopCompact reads it as `unreadable`, never
    // as "no fire". Absent read pool -> the dep is absent and only the in-process Map guards.
    ...(typeof io.runReadPoolOp === 'function' ? {
      lastFireOf: async (ctmSessionId) => {
        const page = await io.runReadPoolOp(
          'listSessionDiagnostics',
          {
            dbPath: S.dbModule.getDbPath(),
            sessionId: ctmSessionId,
            event: 'stop-compact',
            limit: 1,
            hours: stopCompact.STOP_COMPACT.LAST_FIRE_LOOKBACK_HOURS,
          },
          { timeoutMs: LEDGER_READ_TIMEOUT_MS },
        );
        const rows = page && Array.isArray(page.rows) ? page.rows : [];
        const row = rows.length ? rows[rows.length - 1] : null;
        // `created_at` is SQLite `datetime('now')`: UTC 'YYYY-MM-DD HH:MM:SS' with no zone marker.
        const at = row ? Date.parse(`${String(row.at).replace(' ', 'T')}Z`) : 0;
        return Number.isFinite(at) && at > 0 ? { at } : null;
      },
    } : {}),
    submitPrompt: ({ sessionId, text, clientMessageId }) => S.remoteSessionsApi._sendRemoteTerminalSubmission(
      { ctmAuth: {} }, sessionId, text,
      {
        messageId: clientMessageId, source: 'program-lane', action: 'submit-prompt',
        // A lane/park submission is a program-event delivery (not the owner typing).
        deliveryPath: 'program-event',
      },
    ),
    recordDiagnostic: typeof io.recordDiagnostic === 'function' ? io.recordDiagnostic : undefined,
  };
}

function _resetForTests() {
  if (_unsubscribe) _unsubscribe();
  _unsubscribe = null;
  // The reader set's coalescing windows are process-wide (lib/usage-ledger-calls-flight.js), so a
  // test that builds a second reader set must not be answered from the first one's window.
  usageLedgerCallsFlight._resetForTests();
}

module.exports = { buildProgramParkDeps, buildStopCompactDeps, contextTokensOf, LEDGER_READ_TIMEOUT_MS, _resetForTests };

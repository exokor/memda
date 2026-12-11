'use strict';

// (API, test plan).
//
// THE RULE, ONE SENTENCE. A coding-agent session that has STOPPED is compacted ONCE — while its 1h
// prompt cache is still warm — if it is big enough, it is a program class, and the owner is not in it.
//
// The trigger is a STOP, not a window. Nothing here lowers or reads a context window; the burn is
// the tail after a stop, not the cap.
// Class scope. Eligible: `em` (a program EM member), `tl` (a live program lane) and `owner`
//     (a session with NO program membership — the owner's own tab). Owner tabs are
//     compacted by the SAME rule as an EM/TL. Excluded: workers
//     (`agentRole === 'worker'`), ended lanes (their fix is closing the lane) and `class-unknown`
//     (an unreadable program store, a malformed membership row, or a ticketed TL whose lane is
//     missing — none of these is an owner tab).
// Cache warmth is a hard gate: fire only when `now - lastModelCall ∈ [minIdle, 3,000,000)` ms.
//     Earlier is a losing short-G cell; later the built-in compactor owns the stop and a cold run
// costs far more than the call accepts. The boundary is a TEST, not a comment. `minIdle` is 30 min for
//     Claude and 10 min for Codex (Codex's own compactor fires sooner
//     and its long-context tier starts at 272k); the upper bound is shared.
// The threshold is 200,000 tokens of the provider's own context reading.
// Idle means idle: the ledger verdict must be idle, `providerTurnView()` must be null and no turn
//     may be open. Declared BACKGROUND work does not block — a background task survives `/compact`
// (both CLIs), and the ledger reports declared
//     background work as `running` with a `background:<type>` reason
//     (lib/session-status-ledger.js:773-780), so "idle" here means "no TURN" — a background-only
//     `running` verdict passes, every turn-shaped state refuses.
// Once per idle episode, keyed by the last-call timestamp: a second Stop in the same episode is a
// no-op. A skip is likewise reported once per real episode — the memo is keyed by
//     the episode clock, which is the session's last MODEL CALL,
// own term, so a chatty PTY never starts a new episode).
// Never type into a session the owner is using: no owner hold, no open draft, not the active tab,
//     no recent focus. The caller passes `ownerHoldOf`/`draftOpen` explicitly —
// `_sendRemoteTerminalSubmission` does not read them itself.
// The injection is the EXISTING one: `submitPrompt` → `_sendRemoteTerminalSubmission`, source
//     'program-lane', with a deterministic client message id so a retry cannot double-submit.
// `CTM_STOP_COMPACT`, default ON in source (`boolFlag(FLAG, true)`); the threshold and the two
//     idle bounds are named constants. Never via plist/.env (an owner action, not a code path).
// NOTHING else changes: no window, no cache TTL env, no CLAUDE_CODE_SLEEP_COMPACT /
//     CLAUDE_CODE_COLD_COMPACT, no process killed, no background task stopped.
// Telemetry, aggregates only: `stop-compact` {agent, class, ctx, idle_ms, bg_count, mode} and
//     `stop-compact-skipped` {reason}. Never prompt text, never transcript content.
//
// (API). The ledger reading is
//     authoritative for the AMOUNT of a context, never for its RECENCY: `usage_calls.ts` is only as
//     new as the last ingest pass over the session's transcript. An adopted PTY absent
//     from the live roots can leave newer calls unread, so the newest row dates back and the rule
//     injects `/compact` at the end of a LIVE owner turn. `view.behind` is the reader's freshness
//     verdict (usage_files watermark vs the file's current stat, computed in the read-pool op); when it
//     is set the reading is no reading at all and the rule skips with `ledger-behind` BEFORE any idle
//     arithmetic. It is a deferral, never a fallback: no older stamp, no activity stamp, no badge.
//
// AGENT-AGNOSTIC: support every coding agent, not one vendor.
//   claude → `/compact Focus: …` (≤ 400 chars, the lib/program/park.js:265 shape widened for sa/EM)
// codex → bare `/compact` (the Codex TUI takes no focus argument; X-a ran it bare)
//   anything else → skip with reason `agent-unsupported`.
//
// ONE DECISION, TWO CALLERS. `decideStopCompact` is PURE and holds every term a diff can check;
// `runStopCompact` performs it through injected readers; `runStopCompactSweep` is the timer caller.
// The production readers live in lib/program/park-wiring.js (buildStopCompactDeps); this module opens
// no db, reads no clock of its own and needs no server, so the tests run with fake deps only.
//
// The lane park (lib/program/park.js#onLeadParked) is UNCHANGED: it keeps its own 250k/`cache_read`
// rule and its one-per-park identity. Only its exported focus/message-id shapes are mirrored here.

const { boolFlag } = require('./env-flags');
// the ONE definition of
// "no turn is running" — the same predicate the drain's busy gate reads (lib/program/events-wiring.js).
const { verdictIsTurnless } = require('./session-verdict');

// the one truth for every number in the rule.
const STOP_COMPACT = Object.freeze({
  MIN_CONTEXT_TOKENS: 120000,   // the lowest floor that pays under both the episode-anchored and the
                                // call-anchored model; a lower floor does not repay its extra compactions.
                                // ctx = input + cache_read + cache_write_5m + cache_write_1h
  MIN_IDLE_MS: 1800000,         // 30 min — the earliest a CLAUDE stop may compact
  CODEX_MIN_IDLE_MS: 600000,    // 10 min for codex
  MAX_IDLE_MS: 3000000,         // 50 min — the 1h cache is too likely to lapse; never fire
  FLAG: 'CTM_STOP_COMPACT',     // default ON in source
  SWEEP_THROTTLE_MS: 60000,     // the timer caller runs at most once a minute
  FOCUS_MAX_CHARS: 400,         // the same MAX_TEXT bound lib/program/park.js keeps
  RECENT_FOCUS_MS: 300000,      // the `capMruFloorMs` window drift.js:130-135 reads
  MESSAGE_ID_MAX_CHARS: 200,    // the client message id stays a bounded, deterministic string
  MAX_MEMORY_ENTRIES: 500,      // both in-memory maps are bounded LRUs (a primary lives for days)
  // The GAIN gate: a
  // compaction fires only when it frees MIN_GAIN_TOKENS below the session's observed floor.
  MIN_GAIN_TOKENS: 40000,       // the break-even point where a compaction pays for its own call plus
                                // the 1h-cache re-write it avoids (see MIN_CONTEXT_TOKENS above) — a
                                // compaction that frees less than this cannot pay for itself
  FLOOR_PRIOR_TOKENS: Object.freeze({ claude: 35000, codex: 75000 }), // priors: post-compaction p50s
  FLOOR_WINDOW_CALLS: 64,       // newest lead calls scanned for a compaction drop
  FLOOR_DROP_MIN_PREV: 60000,   // a drop only counts from a context at least this big
  FLOOR_DROP_RATIO: 0.85,       // ctx <= 0.85 * prev is a compaction drop
  GAIN_FLAG: 'CTM_STOP_COMPACT_GAIN_GATE', // default ON in source, never via plist/.env
  // the REAL-WINDOW floor. The absolute MIN_CONTEXT_TOKENS alone let a
  // 1,000,000-token session be compacted at 187k (19% of its window) — never acceptable.
  // `threshold = max(MIN_CONTEXT_TOKENS, floor(MIN_CONTEXT_FRACTION × window))`, so 0.25 × 1,000,000
  // = 250,000, the SAME number lib/program/park.js uses for its own gate (one number for two rules).
  // A window of 0 (unknown) leaves the 120,000 floor alone.
  MIN_CONTEXT_FRACTION: 0.25,
  // at most one stop-compact per session per hour. 60 min is deliberately more than
  // MAX_IDLE_MS (50 min), so at most ONE fire fits inside a warm-cache window; and because the reader
  // is the durable `session_diagnostics` row, a CTM restart cannot erase it (the measured
  // incident re-fired 2.8 min after a restart that had emptied every in-memory guard).
  MIN_REFIRE_MS: 3600000,
  LAST_FIRE_LOOKBACK_HOURS: 2,  // the durable reader's `hours` window (>= MIN_REFIRE_MS/3,600,000)
  // fix (follow-up). The compaction's OWN model call lands at
  // the same wall-clock SECOND as the recorded boundary: the ledger's `ts` is whole-second, the
  // boundary `at` is ms, so "the compaction is recorded AFTER the last call" is at best a tie — and
  // a tie re-fired the loop on every pass. A model call within this window of the
  // boundary IS the compaction's own call (no NEW context has arrived); a call later than the window
  // is a real new turn and may fire. 15 s comfortably spans the whole-second rounding on both sides
  // while staying far below the 10 min minimum idle band, so it can never swallow a genuine call.
  COMPACTION_CALL_TOLERANCE_MS: 15000,
});

// the enumerated skip vocabulary. A stuck rule is visible as one of these, never as silence.
const SKIP_REASONS = Object.freeze([
  'flag-off',
  'worker',              // a delegated worker (agentRole === 'worker')
  'ended-lane',          // a closed program lane (its fix is lanes-close)
  'class-unknown',       // unreadable program store / malformed membership / missing lane.
                         //        NOT an owner tab: an owner tab is `class: 'owner'` and is eligible.
  'agent-unsupported',   // not claude, not codex
  'not-idle',            // the verdict is not idle
  'provider-turn-open',  // providerTurnView() !== null
  'turn-open',           // the verdict's turn (or a tool call) is still open
  'owner-hold',          // the owner stopped this session
  'draft-open',          // the owner has unsent text in the composer
  'active-tab',          // the owner is looking at it
  'recent-focus',        // focused within RECENT_FOCUS_MS
  'ledger-behind',       // the usage ledger has not consumed the session's transcript: no
                         //        reading, so no idle. NOT a blanket block: the next pass re-decides
  'below-threshold',
  'low-yield',           // ctx − floor < MIN_GAIN_TOKENS
  'refire-too-soon',     // now − lastFireAtMs < MIN_REFIRE_MS (a durable fire, not a Map)
  'too-soon',            // idle < MIN_IDLE_MS
  'too-late',            // idle >= MAX_IDLE_MS (the built-in compactor's territory, run cold)
  'already-compacted',   // a compaction is recorded AFTER the last call
  'unreadable',          // an unreadable fact is never read as "compact"
]);

// the class-shaped refusal a caller may hand in instead of a class. Only these three exist; an
// unknown one is IGNORED (never a silent skip of an otherwise eligible session). `owner-tab` is no
// longer produced here: an owner tab is the ELIGIBLE `class: 'owner'`;
// the three non-owner "no class" cases all report `class-unknown` now.
const CLASS_SKIP_REASONS = Object.freeze(['worker', 'ended-lane', 'class-unknown']);

// The agent families this rule knows. `claude-code`/`codex-cli` and any `<family>-…` alias normalize.
const SUPPORTED_AGENTS = Object.freeze(['claude', 'codex']);

// `${sessionId}:${lastCallAtMs}` -> atMs (the episode we already acted on).
const _episodes = new Map();
// sessionId -> the wall-clock ms of this process's newest stop-compact submit. This is the
// FALLBACK, not the rule: the durable reader (`deps.lastFireOf`, a `session_diagnostics` row) is what
// survives a CTM restart — the incident refired 2.8 min after a restart that had emptied
// every in-memory guard. Bounded LRU through `remember`, cleared by `_resetForTests`.
const _lastFires = new Map();
// sessionId -> { lastCallAt, reasons:Set } — the skips already reported in THAT episode.
// One entry per SESSION (not per (session, reason, episode)), and `pruneSkipMemo` drops the entries a
// sweep did not see, so the map is bounded by the live session count, not by uptime.
const _skipNoted = new Map();
// Single-flight for the timer pass: a slow ledger read must not stack a second sweep behind it.
let _sweepPromise = null;

function nonEmpty(value) {
  return typeof value === 'string' ? value.trim().length > 0 : (value !== null && value !== undefined && value !== '');
}

function remember(map, key, value) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > STOP_COMPACT.MAX_MEMORY_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

/** default ON in source; only a plist/.env `CTM_STOP_COMPACT=0` turns it off (an owner action). */
function stopCompactEnabled() {
  return boolFlag(STOP_COMPACT.FLAG, true);
}

/** `deps.enabled` (a boolean, tests and the wiring use it) or the flag itself. */
function enabledFor(deps) {
  return typeof (deps && deps.enabled) === 'boolean' ? deps.enabled : stopCompactEnabled();
}

/** the GAIN GATE is ON unless `deps.gainGate` (tests) or the
 * `CTM_STOP_COMPACT_GAIN_GATE` flag (source default ON) says otherwise. `deps.gainGate` outranks the
 * flag, so a test can exercise the gate without writing env and vice versa.
 */
function gainGateEnabled(deps) {
  return typeof (deps && deps.gainGate) === 'boolean' ? deps.gainGate : boolFlag(STOP_COMPACT.GAIN_FLAG, true);
}

/** default reader: `ctx = input + cache_read + cache_write_5m + cache_write_1h` off one ledger row. */
function defaultContextTokensOf(row) {
  if (!row || typeof row !== 'object') return 0;
  return (Number(row.input) || 0) + (Number(row.cache_read) || 0)
    + (Number(row.cache_write_5m) || 0) + (Number(row.cache_write_1h) || 0);
}

/** PURE. `rowsNewestFirst` is the usage-ledger window (park-wiring asks the read-pool op for
 * `FLOOR_WINDOW_CALLS` of them; `page.calls[0]` is the newest, so the array is newest-first). A row
 * ENDS A COMPACTION DROP when the PREVIOUS (older) row's ctx is at least FLOOR_DROP_MIN_PREV and this
 * row's ctx is at most FLOOR_DROP_RATIO × that. Walking oldest→newest, the newest such row's ctx is the
 * session's observed post-compaction floor; 0 when no drop is in the window (then uses the agent
 * prior). Non-array / empty input is 0. `contextTokensOf` is injected; a non-function falls back to the
 * local sum.
 * @param {Array<object>} rowsNewestFirst @param {(row:object)=>number} [contextTokensOf]
 * @returns {number}
 */
function floorFromLedgerRows(rowsNewestFirst, contextTokensOf) {
  if (!Array.isArray(rowsNewestFirst) || rowsNewestFirst.length === 0) return 0;
  const ctxOf = typeof contextTokensOf === 'function' ? contextTokensOf : defaultContextTokensOf;
  let floor = 0;
  // rows[0] is newest; the pair (rows[i] older, rows[i-1] newer) is a drop when the older row is big
  // enough and the newer one fell by at least (1 - FLOOR_DROP_RATIO). Iterating i downward visits the
  // pairs oldest→newest, so the final match is the NEWEST drop row.
  for (let i = rowsNewestFirst.length - 1; i >= 1; i -= 1) {
    const prev = Number(ctxOf(rowsNewestFirst[i]));
    const cur = Number(ctxOf(rowsNewestFirst[i - 1]));
    if (Number.isFinite(prev) && Number.isFinite(cur)
      && prev >= STOP_COMPACT.FLOOR_DROP_MIN_PREV && cur <= STOP_COMPACT.FLOOR_DROP_RATIO * prev) {
      floor = cur;
    }
  }
  return floor;
}

/** (+ the follow-up): the session's OBSERVED post-compaction floor and where
 * it came from, PURE. The loop was fed the codex
 * PRIOR 75,000 while the session's own history already showed ~135k, so `ctx − floor` cleared
 * MIN_GAIN_TOKENS on a context that compacts to nothing. Sources, best first:
 *   - `lastCompactionPostTokens` — a RECORDED compaction's own `postTokens`: the exact number the
 *     last compaction left the session at (codex `token_count` and Claude `compact_boundary` both
 *     carry it). This is the strongest evidence and is what the loop was missing.
 * - the ledger drop (`v.floorCtx`, `floorFromLedgerRows`) — a real 0.85× fall in the window.
 *   - "the newest ledger call IS the compaction's own call" (within COMPACTION_CALL_TOLERANCE_MS of
 *     the boundary): that call's OWN context — the session compacted to at least what it holds now.
 * The agent PRIOR applies ONLY when nothing was observed (an unreadable floor is never 0, but it
 * is also never used to contradict observed data). When several observations exist the LARGER wins:
 * every observed value is a true lower bound on what a compaction can free, and a larger floor only
 * ever turns a fire into a `low-yield` skip — it can never fire one that observed data refuses.
 * @param {object} v the decision view (reads `lastCompactionPostTokens`, `floorCtx`)
 * @param {string} agent the normalized family (prior selector)
 * @param {number} ctx context
 * @param {number} lastCallAtMs the newest model call (may be non-finite)
 * @param {{at:number, known:boolean, callKnown:boolean}} compaction
 * @returns {{floor:number, floorSource:'observed-compaction'|'ledger-drop'|'prior'}}
 */
function observedFloorOf(v, agent, ctx, lastCallAtMs, compaction) {
  const candidates = [];
  const postTokens = Number(v.lastCompactionPostTokens);
  if (Number.isFinite(postTokens) && postTokens > 0) {
    candidates.push({ floor: postTokens, floorSource: 'observed-compaction' });
  }
  const ledgerFloor = Number(v.floorCtx);
  if (Number.isFinite(ledgerFloor) && ledgerFloor > 0) {
    candidates.push({ floor: ledgerFloor, floorSource: 'ledger-drop' });
  }
  if (compaction.known && compaction.callKnown
    && lastCallAtMs <= compaction.at + STOP_COMPACT.COMPACTION_CALL_TOLERANCE_MS) {
    candidates.push({ floor: ctx, floorSource: 'observed-compaction' });
  }
  if (candidates.length === 0) {
    return { floor: STOP_COMPACT.FLOOR_PRIOR_TOKENS[agent], floorSource: 'prior' };
  }
  return candidates.reduce((best, cur) => (cur.floor > best.floor ? cur : best));
}

/** `deps.now` may be a function or a number; anything else is the real clock. */
function resolveNow(deps) {
  const raw = deps && deps.now;
  const value = typeof raw === 'function' ? raw() : raw;
  const atMs = Number(value);
  return Number.isFinite(atMs) && atMs > 0 ? atMs : Date.now();
}

/** Made agent-specific: CODEX compacts from 10 min idle, Claude
 * stays at 30. The UPPER bound (MAX_IDLE_MS, the built-in compactor's territory) is the same for both,
 * and an unknown/unsupported agent never reaches this function's answer (it is skipped above).
 * @param {string|null} agent a family from `normalizeStopCompactAgent` @returns {number}
 */
function minIdleMsFor(agent) {
  return agent === 'codex' ? STOP_COMPACT.CODEX_MIN_IDLE_MS : STOP_COMPACT.MIN_IDLE_MS;
}

/** The agent family, or null when this rule does not know the agent (`agent-unsupported`). */
function normalizeStopCompactAgent(agent) {
  const value = String(agent == null ? '' : agent).trim().toLowerCase();
  if (!value) return null;
  for (const family of SUPPORTED_AGENTS) {
    if (value === family || value.startsWith(`${family}-`) || value.startsWith(`${family}_`)) return family;
  }
  return null;
}

/** One line of whitespace, so a multi-line program label can never break the focus line's structure. */
function oneLine(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

/** How many declared background tasks the raw view saw (telemetry only — it never gates). */
function backgroundCountOf(view) {
  const count = Number(view && view.backgroundCount);
  if (Number.isFinite(count) && count > 0) return Math.round(count);
  return view && view.hasBackgroundShell ? 1 : 0;
}

/** The Claude focus line, at most FOCUS_MAX_CHARS. It names the program or the lane,
 * or — for an owner tab (`class: 'owner'`) — the owner's own task
 * state — and tells the next burst to keep the four things a stop-compact would otherwise cost: the
 * open owner questions, the live rulings, the lane states and the pending asks. PURE.
 */
function buildStopCompactFocus(view = {}) {
  // An owner tab has
  // no program label and no lane, so it keeps the task the owner was on instead of a program/lane name.
  if (view.class === 'owner') {
    return "/compact Focus: keep the current task and its state, the owner's latest instructions, open questions, decisions made, the files being changed, and the documents, tickets and URLs created or edited (with their ids)."
      .slice(0, STOP_COMPACT.FOCUS_MAX_CHARS);
  }
  const cls = view.class === 'em' ? 'em' : 'tl';
  const keep = 'keep open owner questions, rulings, lane states and pending asks';
  if (cls === 'em') {
    const program = oneLine(view.programLabel) || '(unknown program)';
    return `/compact Focus: program ${program}; ${keep}.`.slice(0, STOP_COMPACT.FOCUS_MAX_CHARS);
  }
  const slug = oneLine(view.laneSlug) || '(unknown lane)';
  const ticket = oneLine(view.laneTicketId) || '(no ticket)';
  const waits = (Array.isArray(view.openWaits) ? view.openWaits : []).map(oneLine).filter(Boolean);
  const next = oneLine(view.nextAction) || (waits.length ? `await ${waits.length} wait(s)` : 'report stage and next step');
  return `/compact Focus: lane ${slug} (${ticket}); open waits: ${waits.join(',') || 'none'}; next: ${next}; ${keep}.`
    .slice(0, STOP_COMPACT.FOCUS_MAX_CHARS);
}

/** one `/compact` per episode — the id is derived from the last-call stamp, so a retry cannot double-submit. */
function stopCompactClientMessageId(sessionId, lastCallAtMs) {
  return `stop-compact-${String(sessionId).replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 120)}-${Number(lastCallAtMs) || 0}`
    .slice(0, STOP_COMPACT.MESSAGE_ID_MAX_CHARS);
}

function skip(reason) {
  return { action: 'skip', reason: SKIP_REASONS.includes(reason) ? reason : 'unreadable' };
}

/** PURE: the real-window floor. `max(MIN_CONTEXT_TOKENS, floor(MIN_CONTEXT_FRACTION ×
 * window))`, so a 1,000,000-token window raises the floor to 250,000 — the SAME number
 * `lib/program/park.js` uses for its own gate. An unknown window (0, absent, non-finite) leaves the
 * absolute 120,000 floor alone: the rule never guesses a window it was not told.
 * @param {number} windowTokens the provider's real context window (0 = unknown)
 * @returns {number}
 */
function contextThresholdFor(windowTokens) {
  const w = Number(windowTokens);
  const share = Number.isFinite(w) && w > 0 ? Math.floor(STOP_COMPACT.MIN_CONTEXT_FRACTION * w) : 0;
  return Math.max(STOP_COMPACT.MIN_CONTEXT_TOKENS, share);
}

/** THE DECISION. PURE: no I/O, no clock of its own, no submission — a diff can check every
 * term. `view` is the raw lifecycle view (the drift.js:130-135 shape: `isActiveTab`, `lastFocusedAt`,
 * `hasBackgroundShell`) plus the facts this rule needs; `deps` carries the injections (`now`,
 * `enabled`, `recentFocusMs`).
 * @param {{
 *   sessionId?:string,
 *   agent?:string,                     // claude | codex | anything else -> 'agent-unsupported'
 *   class?:'em'|'tl'|'owner'|null,     // the program class the caller resolved ('owner' = no membership)
 *   classReason?:string|null,          // 'worker' | 'ended-lane' | 'class-unknown' when not eligible
 * ctx?:number, // tokens
 *   lastCallAtMs?:number,              // the provider's LAST model call
 * stopAtMs?:number, // the wall-clock time the Stop hook was received; 0/absent
 *                                      // on the sweep. Only the IDLE BAND reads it (via the anchor);
 * // the key and the client message id never do (that was the
 * // re-dating loop).
 * LastFireAtMs?:number, // the newest stop-compact fire for this session
 *                                      // (durable row or the in-process fallback), 0 = none
 * windowTokens?:number, // the provider's real context window, 0 = unknown
 * behind?:boolean, // the ledger has NOT consumed the session's transcript,
 *                                      // so `ctx`/`lastCallAtMs` are stale -> skip('ledger-behind')
 *   lastCompactionAtMs?:number,        // a RECORDED compaction (context_compacted / park marker), 0 none
 * lastCompactionPostTokens?:number, // that compaction's own postTokens (the exact floor), 0 unknown
 *   verdict?:{status?:string, reason?:string, turnOpen?:boolean},
 *   providerTurnOpen?:boolean,
 *   ownerHold?:*, draftOpen?:*,
 *   isActiveTab?:boolean, lastFocusedAt?:number,
 *   hasBackgroundShell?:boolean, backgroundCount?:number,
 *   programLabel?:string, laneSlug?:string, laneTicketId?:string, openWaits?:Array, nextAction?:string,
 * }} view
 * @param {{now?:number|Function, enabled?:boolean, recentFocusMs?:number}} deps
 * @returns {{action:'compact', text:string, agent:string, class:string, ctx:number, idleMs:number, bgCount:number}
 *          | {action:'skip', reason:string}}
 */
function decideStopCompact(view = {}, deps = {}) {
  const v = view && typeof view === 'object' ? view : {};
  const now = resolveNow(deps);
  if (!enabledFor(deps)) return skip('flag-off');

  // class first: an excluded class is never asked any further question.
  if (CLASS_SKIP_REASONS.includes(v.classReason)) return skip(v.classReason);
  // `owner` is ELIGIBLE: a session with no program membership is the owner's own tab, and the
  // rule is that it is compacted by the
  // SAME rule below. An absent/unknown class is `class-unknown`, never a fire.
  const cls = v.class === 'em' || v.class === 'tl' || v.class === 'owner' ? v.class : null;
  if (!cls) return skip('class-unknown');

  // Only claude and codex are driven; anything else is skipped, not guessed.
  const agent = normalizeStopCompactAgent(v.agent);
  if (!agent) return skip('agent-unsupported');

  // (API): a usage-ledger reading the
  // ledger has not caught up with is NOT a reading. `view.behind` comes from `ctxOf` (park-wiring),
  // which asks the read-pool op for the freshness verdict; when it is set, `ctx` AND `lastCallAtMs`
  // are both stale — the newest row is merely the last one an ingest pass reached — so the idle band
  // would compute from it is not evidence of idleness (46 min of phantom idle on a live turn).
  // Fail closed: skip, submit nothing, and let the next stop/sweep re-decide. Placed before the idle
  // gates because a stale reading is not a valid input to ANY of them.
  if (v.behind === true) return skip('ledger-behind');

  // the idle gate. Codex refuses `/compact` mid-turn and Claude queues it, so this is required.
  if (v.providerTurnOpen === true) return skip('provider-turn-open');
  const verdict = v.verdict && typeof v.verdict === 'object' ? v.verdict : null;
  if (verdict && verdict.turnOpen === true) return skip('turn-open');
  if (!verdictIsTurnless(verdict)) return skip('not-idle');

  // never type into a session the owner is using.
  if (v.ownerHold) return skip('owner-hold');
  if (v.draftOpen) return skip('draft-open');
  if (v.isActiveTab === true) return skip('active-tab');
  const recentFocusMs = Number.isFinite(Number(deps.recentFocusMs))
    ? Number(deps.recentFocusMs)
    : STOP_COMPACT.RECENT_FOCUS_MS;
  if (recentFocusMs > 0 && Number(v.lastFocusedAt) > now - recentFocusMs) return skip('recent-focus');

  // big enough to be worth the compaction, measured against the REAL window. The
  // absolute 120k alone let a 1,000,000-token session be compacted at 187k (19% of its window), which
  // the real-window floor refuses; the threshold is now `max(120k, 0.25 × window)`.
  const ctx = Number(v.ctx);
  const windowTokens = Number(v.windowTokens) || 0;
  const threshold = contextThresholdFor(windowTokens);
  if (!Number.isFinite(ctx) || ctx < threshold) return skip('below-threshold');

  // the two stamps and both read, and the OBSERVED floor (with its source) the
  // gain gate and the row report. Computed once here so the decision has one reading.
  const lastCallAtMs = Number(v.lastCallAtMs);
  const callKnown = Number.isFinite(lastCallAtMs) && lastCallAtMs > 0;
  // the rule's OWN fire is a pending compaction. A `stop-compact` row is the durable
  // evidence that a compaction was submitted for this session, so it counts as a recorded boundary
  // even when the provider never wrote a `context_compacted` event (a fire can go unrecorded
  // in `ctm_runtime_events` while the badge still shows the older stamp).
  const compactedAtMs = Math.max(Number(v.lastCompactionAtMs) || 0, Number(v.lastFireAtMs) || 0);
  const compactionKnown = Number.isFinite(compactedAtMs) && compactedAtMs > 0;
  const gate = gainGateEnabled(deps);
  const floorInfo = observedFloorOf(v, agent, ctx, lastCallAtMs, { at: compactedAtMs, known: compactionKnown, callKnown });

  // (+ the follow-up): a compaction RECORDED at — or within COMPACTION_CALL_TOLERANCE_MS
  // of — the newest model call already paid for this episode. The compaction's OWN call is the newest
  // ledger row and its `ts` is whole-second while the boundary `at` is ms, so the old strict `>` was a
  // tie and re-fired the same idle session forever; the tolerance fixes the tie and also covers the
  // compaction call landing a moment AFTER the boundary. Checked BEFORE the gain gate so the loop
  // reports `already-compacted` (the honest reason: no NEW context has arrived) rather than the gain
  // gate's `low-yield` — both turn the same fire into a skip. A call later than the window is a real
  // new turn and falls through.
  if (compactionKnown && callKnown
    && lastCallAtMs <= compactedAtMs + STOP_COMPACT.COMPACTION_CALL_TOLERANCE_MS) {
    // D (codex-compaction-floor follow-up): the skip row carries the observed floor and its source.
    return {
      ...skip('already-compacted'),
      ...(gate ? { floor: floorInfo.floor, floorSource: floorInfo.floorSource } : {}),
    };
  }

  // the GAIN gate. A compaction is worth its call only when it
  // frees MIN_GAIN_TOKENS below the session's observed post-compaction floor; only when
  // NOTHING was observed does the agent prior apply. Agent-agnostic: it applies to Claude too. It can
  // only turn a fire into a skip, never a skip into a fire.
  if (gate && ctx - floorInfo.floor < STOP_COMPACT.MIN_GAIN_TOKENS) {
    return { ...skip('low-yield'), floor: floorInfo.floor, floorSource: floorInfo.floorSource, ctx };
  }

  // the DURABLE minimum interval: at most one stop-compact per session per hour. It sits
  // after the gain gate (a compaction that cannot pay is reported as low-yield, the cheaper truth) and
  // before the idle band, and it can only turn a fire into a skip. MIN_REFIRE_MS (60 min) is longer
  // than MAX_IDLE_MS (50 min), so at most ONE fire fits inside a warm-cache window — which is what
  // makes a duplicate fire impossible rather than merely unlikely.
  const lastFireAtMs = Number(v.lastFireAtMs) || 0;
  if (lastFireAtMs > 0 && now - lastFireAtMs < STOP_COMPACT.MIN_REFIRE_MS) return skip('refire-too-soon');

  // the warm band, agent-specific: codex fires from 10 min,
  // claude from 30. The bounds are inclusive/exclusive exactly as stated (the upper one is
  // shared). `agent` is already the normalized family, so `minIdleMsFor` cannot read an alias.
  // the band is measured from the ANCHOR = max(lastCallAtMs, stopAtMs) — the Stop hook is
  // itself a model call, so a Stop can never fire on its own; it records `too-soon` and the sweep owns
  // firing. `callKnown` stays on lastCallAtMs (a Stop alone is not evidence of idleness either).
  if (!callKnown) return skip('unreadable');
  const anchor = Math.max(lastCallAtMs, Number(v.stopAtMs) || 0);
  const idleMs = now - anchor;
  if (idleMs < minIdleMsFor(agent)) return skip('too-soon');
  if (idleMs >= STOP_COMPACT.MAX_IDLE_MS) return skip('too-late');

  return {
    action: 'compact',
    // codex takes no focus argument (X-a); claude gets the focus line.
    text: agent === 'codex' ? '/compact' : buildStopCompactFocus({ ...v, class: cls }),
    agent,
    class: cls,
    ctx,
    idleMs,
    bgCount: backgroundCountOf(v),
    // the two numbers the threshold used, so a fire can be read against the real window.
    threshold,
    window: windowTokens,
    // the gain gate's numbers (and the floor's source) ride the fire, but only when the gate is on.
    ...(gate ? { floor: floorInfo.floor, gain: ctx - floorInfo.floor, floorSource: floorInfo.floorSource } : {}),
  };
}

/**
 * The CHEAP half of the decision: every gate that needs no usage-ledger read. PURE. The sweep asks
 * this first so a session that cannot possibly fire never pays for the ctx/idle readings — and it is
 * the SAME function, run with the three read-only terms pinned to values that pass (`ctx` exactly at
 * the threshold, `lastCallAtMs` exactly MIN_IDLE_MS ago, no recorded compaction), so the two halves
 * can never drift apart.
 */
function stopCompactPreGate(view = {}, deps = {}) {
  const now = resolveNow(deps);
  return decideStopCompact({
    ...view,
    ctx: STOP_COMPACT.MIN_CONTEXT_TOKENS,
    // pin floorCtx so the cheap half can never answer `low-yield` — `ctx − floor` is EXACTLY
    // MIN_GAIN_TOKENS, the boundary that still fires. 0 is not enough (would fall back to the agent
    // prior, which only makes the gain larger), so the pinned floor is ctx − MIN_GAIN_TOKENS.
    floorCtx: STOP_COMPACT.MIN_CONTEXT_TOKENS - STOP_COMPACT.MIN_GAIN_TOKENS,
    // The agent's OWN floor, not Claude's: this is the SAME decision with its unreadable terms pinned
    // to values that pass, so the pinned idle has to be the band THIS view's agent is judged in (the
    // two floors are 20 min apart). Remains the authority in both cases.
    lastCallAtMs: now - minIdleMsFor(normalizeStopCompactAgent(view && view.agent)),
    // "No recorded compaction" pins BOTH terms: the boundary time (above) and, since the
    // codex-compaction-floor follow-up, its own postTokens — otherwise a caller-supplied
    // `lastCompactionPostTokens` could make the cheap half answer `low-yield`, which it must never do.
    lastCompactionAtMs: 0,
    lastCompactionPostTokens: 0,
    // the three terms the cheap half must never READ (they come from a
    // ledger/telemetry read and the cheap half has not paid for one). `windowTokens: 0` keeps the
    // absolute 120k floor, which the pinned `ctx` is exactly equal to.
    stopAtMs: 0,
    lastFireAtMs: 0,
    windowTokens: 0,
  }, deps);
}

/** A reader that never throws: an unreadable fact is `undefined`, never an exception into a hook. */
async function readSafely(reader, sessionId) {
  if (typeof reader !== 'function') return undefined;
  try {
    return await reader(sessionId);
  } catch (error) {
    reportSafely({}, error, sessionId, 'read');
    return undefined; // HANDLE: an unreadable fact is never read as "compact"
  }
}

function reportSafely(deps, error, sessionId = '', stage = 'run') {
  const sink = deps && typeof deps.reportError === 'function' ? deps.reportError : null;
  if (sink) {
    try { sink(sessionId, error); return; } catch { /* expected: a throwing sink never fails the caller */ }
  }
  console.error('[stop-compact] action failed:', (error && error.message) || error);
}

/** one diagnostic, aggregates only. `deps.recordDiagnostic(id, event, fields)` is the repo's own
 * recorder shape (wsOutbound.recordSessionDiagnostic / the drift pass's `recordDiagnostic`); a missing
 * or throwing recorder is a no-op, because telemetry must never fail the rule.
 */
function recordEvent(deps, sessionId, event, fields) {
  const record = deps && typeof deps.recordDiagnostic === 'function' ? deps.recordDiagnostic : null;
  if (!record) return;
  try {
    record(sessionId, event, fields);
  } catch (error) {
    reportSafely(deps, error, sessionId, 'telemetry');
  }
}

/** The episode identity: the last-call stamp when it is known, else the empty string (a constant skip). */
function episodeKeyOf(...candidates) {
  for (const value of candidates) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return String(n);
  }
  return '';
}

/** The same reading as a NUMBER (0 = "no call time known"): the idle episode the skip memo keys on. */
function lastCallStampOf(...candidates) {
  for (const value of candidates) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

/** one `stop-compact-skipped` row per (session, reason) per idle episode. The episode is the
 * session's LAST MODEL CALL — `lastCallAtMs`, the same clock reads — so while a session stays
 * quiet since that call a reason is recorded once and a second sweep records nothing, and a reason may
 * be recorded again only after a NEW model call opens a new episode. The memo is ONE entry
 * per session (`{lastCallAt, reasons}`) rather than a key per (session, reason, episode), and
 * `pruneSkipMemo` is what bounds it.
 */
function noteSkip(deps, sessionId, reason, lastCallAtMs, extraFields) {
  const at = lastCallStampOf(lastCallAtMs);
  const safe = SKIP_REASONS.includes(reason) ? reason : 'unreadable';
  const seen = _skipNoted.get(sessionId);
  const sameEpisode = Boolean(seen) && seen.lastCallAt === at;
  if (sameEpisode && seen.reasons.has(safe)) return; // already reported for this episode
  const reasons = sameEpisode ? new Set(seen.reasons) : new Set();
  reasons.add(safe);
  remember(_skipNoted, sessionId, { lastCallAt: at, reasons });
  // `low-yield` carries `{reason, agent, ctx, floor}`; every
  // other reason keeps exactly `{reason}` (extraFields is omitted for them).
  recordEvent(deps, sessionId, 'stop-compact-skipped', { reason: safe, ...(extraFields || {}) });
}

/** Drop the memo entries for sessions this sweep did not see, so a primary that lives for days
 * holds one entry per LIVE session and no more.
 */
function pruneSkipMemo(seenIds) {
  for (const id of [..._skipNoted.keys()]) {
    if (!seenIds.has(id)) _skipNoted.delete(id);
  }
}

/** Fire once for one session (second caller is the sweep below). Never throws into a hook; an
 * unreadable fact is never read as "compact".
 * Deps = {
 *   viewOf(sessionId),          -> the raw lifecycle view (agent/class/isActiveTab/lastFocusedAt/…)
 *   verdictOf(sessionId),       -> the status-ledger verdict ({status, reason, turnOpen, providerTurn})
 *   ownerHoldOf(sessionId),     -> lib/owner-hold.js#get (truthy while held)
 *   draftOpen(sessionId),       -> lib/owner-hold.js#draftOpen
 *   ctxOf(sessionId),           -> {ctx, lastCallAtMs, behind?} — the provider's own context reading
 * `behind:true` means the ledger has not caught up
 *                                  with the session's transcript, so the reading is stale
 * lastCompactionOf(sessionId),-> {at}|null — a RECORDED compaction
 * lastFireOf(sessionId), -> {at}|null — the newest stop-compact fire for this session
 *                                  (durable, `session_diagnostics`); a THROW is `unreadable`
 * submitPrompt({sessionId, text, clientMessageId}), -> the park-wiring.js:45-48 shape
 * recordDiagnostic(id, event, fields), -> telemetry
 *   reportError(sessionId, error), now, enabled, recentFocusMs, trigger,
 * stopAtMs, -> the Stop receipt time (maybeStopCompact); absent on the sweep
 * } @returns {Promise<'compacted'|'skipped'|'none'>}
 */
async function runStopCompact(sessionId, deps = {}) {
  const id = nonEmpty(sessionId) ? String(sessionId).trim() : '';
  if (!id) return 'none';
  const now = resolveNow(deps);
  // a disabled rule performs NOTHING and reports NOTHING — the flag is the one knob and
  // it must be silent ("CTM_STOP_COMPACT=0 makes every test above return none").
  if (!enabledFor(deps)) return 'none';

  const base = await readSafely(deps.viewOf, id);
  if (!base || typeof base !== 'object') { noteSkip(deps, id, 'unreadable', 0); return 'skipped'; }
  const verdict = await readSafely(deps.verdictOf, id);
  const ownerHold = await readSafely(deps.ownerHoldOf, id);
  const draftOpen = await readSafely(deps.draftOpen, id);
  // An ABSENT reader falls back to whatever the raw view already carried; a PRESENT reader that
  // cannot answer is read the safe way — an unreadable verdict is never idle, an unreadable hold or
  // draft counts as set (an unreadable fact is never read as "compact").
  const view = {
    ...base,
    sessionId: id,
    verdict: typeof deps.verdictOf === 'function' ? (verdict === undefined ? null : verdict) : base.verdict,
    ownerHold: typeof deps.ownerHoldOf === 'function' ? (ownerHold === undefined ? true : ownerHold) : base.ownerHold,
    draftOpen: typeof deps.draftOpen === 'function' ? (draftOpen === undefined ? true : draftOpen) : base.draftOpen,
  };
  // `gainGate` rides through so a caller (a test) can exercise the gate without env; undefined
  // leaves the flag in charge (`gainGateEnabled`).
  const gateDeps = { now, enabled: true, recentFocusMs: deps.recentFocusMs, gainGate: deps.gainGate };

  // The skip memo's episode key — the session's last MODEL CALL when the view carries one
  const viewCallStamp = lastCallStampOf(view.modelCallAtMs, view.lastCallAtMs);

  // The cheap half first: a session that cannot fire never pays for the ledger readings below.
  const pre = stopCompactPreGate(view, gateDeps);
  if (pre.action === 'skip') {
    noteSkip(deps, id, pre.reason, viewCallStamp);
    return 'skipped';
  }

  // the DURABLE last fire. Read AFTER the pre-gate (the cheap half never needs it) and
  // NOT through `readSafely`: a reader that throws is `unreadable`, never "no fire" — the same
  // fail-closed rule as every other fact. An absent reader or a null answer is "no fire".
  let lastFireAtMs = 0;
  if (typeof deps.lastFireOf === 'function') {
    let durable;
    try {
      durable = await deps.lastFireOf(id);
    } catch (error) {
      reportSafely(deps, error, id, 'last-fire');
      noteSkip(deps, id, 'unreadable', viewCallStamp);
      return 'skipped'; // zero submits: an unreadable fact is never read as "compact"
    }
    lastFireAtMs = Number(durable && durable.at) || 0;
  }
  // The in-process fallback only ever RAISES the answer: it is the same clock, and it covers the
  // window between a successful submit and the telemetry row becoming readable.
  lastFireAtMs = Math.max(lastFireAtMs, Number(_lastFires.get(id)) || 0);

  const reading = await readSafely(deps.ctxOf, id);
  const compaction = await readSafely(deps.lastCompactionOf, id);
  const ctx = Number(reading && reading.ctx);
  const lastCallAtMs = Number((reading && reading.lastCallAtMs) || view.lastCallAtMs);
  // the newest of the recorded compaction, whatever the raw view carried, and the rule's
  // own fire — `newestOf` has already run inside `lastCompactionOf`.
  const lastCompactionAtMs = Math.max(
    Number(compaction && compaction.at) || 0,
    Number(view.lastCompactionAtMs) || 0,
    lastFireAtMs,
  );
  // the window the reading carried, else whatever the raw view knows, else unknown (0).
  const windowTokens = Number(reading && reading.window) || Number(view.windowTokens) || 0;
  const threshold = contextThresholdFor(windowTokens);
  // where the ctx came from (`ledger` | `badge` | `badge-after-ledger-error`), when a reader
  // answered at all. Aggregates only — the source name never carries a reading.
  const ctxSource = reading && typeof reading.source === 'string' ? reading.source : '';
  // (codex-compaction-floor follow-up): a RECORDED compaction's own postTokens is the exact
  // observed floor — the number the last compaction left the session at. 0 when the record carries none.
  const lastCompactionPostTokens = Number(compaction && compaction.postTokens) || Number(view.lastCompactionPostTokens) || 0;
  // the reading's own freshness verdict rides into the decision, where it outranks every idle
  // term — a reading the ledger has not caught up with is not a reading (see decideStopCompact).
  const behind = Boolean(reading && reading.behind === true);
  const decisionCtx = Number.isFinite(ctx) ? ctx : view.ctx;
  const full = decideStopCompact({
    ...view,
    ctx: decisionCtx,
    lastCallAtMs: Number.isFinite(lastCallAtMs) && lastCallAtMs > 0 ? lastCallAtMs : view.lastCallAtMs,
    lastCompactionAtMs,
    lastCompactionPostTokens,
    behind,
    // the three terms the raw view may not carry (or may carry stale).
    stopAtMs: deps.stopAtMs,
    lastFireAtMs,
    windowTokens,
    // the reader's own floor reading rides into the decision (the prior applies when it is absent).
    floorCtx: reading ? reading.floorCtx : undefined,
  }, gateDeps);

  const episodeKey = episodeKeyOf(lastCallAtMs, view.lastCallAtMs);
  if (full.action === 'skip') {
    // a `low-yield` row carries `{reason, agent, ctx, floor, floor_source}`; a
    // `already-compacted` row carries the observed `{floor, floor_source}`; every other reason keeps
    // exactly `{reason}`. `floor_source` is the D's visibility knob for a recurrence.
    let extra;
    if (full.reason === 'low-yield') {
      extra = { agent: normalizeStopCompactAgent(view.agent), ctx: full.ctx, floor: full.floor, floor_source: full.floorSource };
    } else if (full.reason === 'already-compacted' && Number.isFinite(full.floor)) {
      extra = { floor: full.floor, floor_source: full.floorSource };
    } else if (full.reason === 'below-threshold') {
      // the three numbers that make the refusal auditable, plus the reading's provenance.
      extra = { ctx: decisionCtx, threshold, window: windowTokens, ...(ctxSource ? { ctx_source: ctxSource } : {}) };
    } else if (ctxSource && (full.reason === 'ledger-behind' || full.reason === 'refire-too-soon' || full.reason === 'too-soon')) {
      // the provenance of the reading the skip was decided on, when a reader answered.
      extra = { ctx_source: ctxSource };
    }
    noteSkip(deps, id, full.reason, lastCallStampOf(lastCallAtMs, view.modelCallAtMs, view.lastCallAtMs), extra);
    return 'skipped';
  }

  // once per idle episode, keyed by the last-call timestamp.
  const episode = `${id}:${episodeKey}`;
  if (_episodes.has(episode)) return 'none';
  if (typeof deps.submitPrompt !== 'function') return 'none';

  try {
    await deps.submitPrompt({
      sessionId: id,
      text: full.text,
      clientMessageId: stopCompactClientMessageId(id, Number(lastCallAtMs) || 0),
    });
  } catch (error) {
    // A refused submit performed nothing: no episode mark, so a later Stop may retry honestly.
    reportSafely(deps, error, id, 'submit');
    return 'none';
  }
  remember(_episodes, episode, now);
  // the in-process half of the durable interval, set only AFTER a submit landed. A refused
  // submit performed nothing, so it must not arm the interval (see the catch above).
  remember(_lastFires, id, now);
  recordEvent(deps, id, 'stop-compact', {
    agent: full.agent,
    class: full.class,
    ctx: full.ctx,
    idle_ms: full.idleMs,
    bg_count: full.bgCount,
    mode: deps.trigger === 'sweep' ? 'sweep' : 'stop',
    // the reading's provenance and the two numbers the threshold used.
    ...(ctxSource ? { ctx_source: ctxSource } : {}),
    threshold: full.threshold,
    window: full.window,
    // the gate's two numbers (and the floor's source) when it ran; absent (byte-for-byte the
    // old row) when it did not.
    ...(full.floor !== undefined ? { floor: full.floor, gain: full.gain, floor_source: full.floorSource } : {}),
  });
  return 'compacted';
}

/** The timer caller: one pass over the sessions the caller deems worth asking — the
 * "asking only sessions past MIN_IDLE_MS" (a wiring-side cost filter; the DECISION still gates on the
 * ledger's own last-call reading). Single-flight, so a slow ledger read cannot stack passes.
 * @returns {Promise<{asked:number, compacted:string[], skipped:number, none:number}>}
 */
function runStopCompactSweep(deps = {}) {
  if (_sweepPromise) return _sweepPromise;
  _sweepPromise = (async () => {
    const summary = { asked: 0, compacted: [], skipped: 0, none: 0 };
    if (!enabledFor(deps)) return summary; // disabled: nothing asked, nothing reported
    const list = typeof deps.listSessions === 'function' ? (deps.listSessions() || []) : [];
    const seen = new Set();
    for (const entry of list) {
      const id = typeof entry === 'string' ? entry : String((entry && entry.id) || '').trim();
      if (!id) continue;
      seen.add(id);
      summary.asked += 1;
      try {
        const outcome = await runStopCompact(id, { ...deps, trigger: deps.trigger || 'sweep' });
        if (outcome === 'compacted') summary.compacted.push(id);
        else if (outcome === 'skipped') summary.skipped += 1;
        else summary.none += 1;
      } catch (error) {
        reportSafely(deps, error, id, 'sweep'); // REPORT: one bad session never stops the pass
      }
    }
    // The skip memo is bounded by what THIS pass saw — a session the sweep no longer
    // enumerates (closed, gone, or busy again) takes its memo entry with it.
    pruneSkipMemo(seen);
    return summary;
  })().finally(() => { _sweepPromise = null; });
  return _sweepPromise;
}

/** Test seam: both maps are process-local, so a test resets them. */
function _resetForTests() {
  _episodes.clear();
  _skipNoted.clear();
  _lastFires.clear();
  _sweepPromise = null;
}

module.exports = {
  STOP_COMPACT,
  SKIP_REASONS,
  SUPPORTED_AGENTS,
  contextThresholdFor,
  stopCompactEnabled,
  normalizeStopCompactAgent,
  buildStopCompactFocus,
  stopCompactClientMessageId,
  decideStopCompact,
  stopCompactPreGate,
  floorFromLedgerRows,
  runStopCompact,
  runStopCompactSweep,
  _resetForTests,
};

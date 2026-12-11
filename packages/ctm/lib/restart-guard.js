'use strict';

// Three readers of one flag and one
// constant live here, beside the rule that measures with them:
//
//   The open-turn hold covers only UNPROVEN survival:
//         `openTurnBlocked = openTurnAgeMs !== null && openTurnAgeMs < OPEN_TURN_HOLD_MS && !survival.proven`.
//         A hosted session whose host is PROVEN to survive CTM's exit carries its young turn instead of
//         holding the restart. This narrows below; it does NOT delete the hold -- an unproven host
//         (a failed scope move, an unread pgid, a non-hosted session) is held exactly as before.
//   The status rule AND the waiting rule use the same evidence:
//         `runningBlocked = BLOCKING_STATUSES.has(status) && !survival.proven`, and
//         `waitingBlocked = status === 'waiting_input' && isBlockingWaitingReason(...) && !survival.proven`.
//         A waiting prompt on a PROVEN-surviving host is CARRIED exactly like a running turn: the pty
//         host survives the restart, so the prompt stays on its screen and input still reaches it (a
//         synthetic approval prompt in a hosted session is re-detected and
//         answered after the CTM restarts). An UNPROVEN/non-hosted wait keeps blocking. Revives,
//         creates and boot restore keep blocking exactly as today.
//   Each blocker carries `why`: `open_turn_unproven:<survival.why>`, `approval_wait`,
//         `not_hosted`, `revive:<reason>`, or a create/restore `kind`.
//
//   A session whose turn is OPEN and YOUNG blocks a non-force restart and the update gate when
//         its host's survival is UNPROVEN. open = the caller's own `_sessionHasOpenTurn`
//         answer; young = the turn's age is under OPEN_TURN_HOLD_MS. An open turn older than that, or
//         one whose start time is unknown, adds no block (today's behaviour for it is kept, and a
//         non-hosted `running` session still blocks exactly as today). Measuring from the turn's OWN
//         start is what makes the rule stateless and correct across restarts -- host survival cannot be
//         READ before the restart from inside the exiting process, which is why the guard reads it as
//         evidence per host and only what it cannot PROVE is held
//
//   The blocker row names its reason `open_turn` and carries the turn age, so the update gate
//         and the 409 explain why.
//   `force=true` is unchanged: it bypasses `blockingCount` at the call site, exactly as before.
//   The flag is read at CALL time through lib/env-flags.js `boolFlag` (the one truthiness parser
//         tools/flag-lint.js requires) and registered with `registerFlag`, default true in source. Only
//         a falsy token ('0'/'false'/'no'/'off') turns it off; unset or empty reads ON.
//   Every restart RECORDS the open turns it cuts -- session, turn age, hosted-ness -- in
//         `openTurnsCut`, so the fleet can see whether 10 minutes is the right bound instead of
//         guessing at it. The list is the complement of the hold: turns at or past OPEN_TURN_HOLD_MS
//         on a non-force restart, every open turn the caller forced through, and every
//         PROVEN young turn the restart CARRIES -- each entry now also carries `proven` and `why` so
//         the outcome join can report whether what was carried survived. It is empty when the
//         flag is off or the option is absent (nothing was measured), and capped at
//         OPEN_TURNS_CUT_MAX. Recording never changes a block decision.
//   The hold is bounded PER RESTART ATTEMPT, not per turn: an attempt that has already
//         waited OPEN_TURN_HOLD_MS for open turns proceeds and cuts them. `options.openTurnHoldWaived
//         === true` is that attempt's own verdict, handed in by the caller that waited -- an entry
//         blocked ONLY by the open-turn rule stops being a blocker and is recorded in `openTurnsCut`
//         like any other cut turn. It never widens a block: a session that is ALSO blocked for another
//         reason (a non-hosted running turn, an approval/choice wait, a revive, a create) stays a
//         blocker, which is what lets the caller keep the own precondition -- "every remaining
//         blocker is an open turn" -- by reading `open_turn_only` off the gate. Without the option
//         (every caller and test that never waited) are unchanged.
const { boolFlag, registerFlag } = require('./env-flags');

const BLOCKING_STATUSES = new Set(['running', 'busy']);

/**
 * The bound, in ms: how long an OPEN turn keeps blocking a non-force restart. Ten minutes is
 * longer than any guarded landing restart waits (the fleet-apply loop already retries against
 * `blockingCount`, `idleMaxMs` 24 h), and short enough that a turn nobody can see the end of stops
 * starving the queue.
 * @type {number}
 */
const OPEN_TURN_HOLD_MS = 10 * 60_000;

/** The reason code on the blocker row. */
const OPEN_TURN_REASON = 'open_turn';

/**
 * The cap: the most open turns ONE restart verdict will record in `openTurnsCut`. A restart
 * verdict is written to the restart ledger raw, so the list is bounded the way every other
 * diagnostics payload in this repo is -- a box with hundreds of live sessions must not grow the
 * ledger row without limit.
 * @type {number}
 */
const OPEN_TURNS_CUT_MAX = 50;

registerFlag('CTM_RESTART_OPEN_TURN_HOLD', {
  kind: 'bool',
  default: true,
  desc: 'A session whose turn is OPEN and '
    + 'younger than OPEN_TURN_HOLD_MS (10 min) blocks a non-force restart and GET /api/instance/update-gate '
    + 'even when its host would survive (a hosted session is never a blocker on status alone). 0 restores '
    + 'the pre-change guard exactly.',
});

/** The switch. True (the source default) = an open young turn blocks. */
function openTurnHoldEnabled() {
  return boolFlag('CTM_RESTART_OPEN_TURN_HOLD', true);
}

function normalizeStatus(value) {
  const text = String(value || '').trim().toLowerCase().replace(/[-\s]+/g, '_');
  if (!text) return '';
  if (text === 'waiting' || text === 'waiting_for_input' || text === 'waiting_input') return 'waiting_input';
  if (text === 'busy') return 'running';
  return text;
}

function sessionLabel(session) {
  return String(
    session?.label ||
    session?.title ||
    session?.name ||
    session?.id ||
    ''
  ).trim();
}

function sessionId(session) {
  return String(session?.id || session?.sessionId || session?.ctmSessionId || '').trim();
}

function restartSessionSummary(session, status, waitingForInput, waitingReason) {
  const normalized = waitingForInput ? 'waiting_input' : normalizeStatus(status);
  const summary = {
    id: sessionId(session),
    label: sessionLabel(session),
    status: normalized || 'idle',
  };
  if (waitingReason) summary.waitingReason = waitingReason;
  return summary;
}

function normalizeWaitingReason(value) {
  return String(value || '').trim().toLowerCase().replace(/[-\s]+/g, '_');
}

/**
 * The one normalizer: a finite age in ms, or `null` for "no open turn" "start unknown". A
 * missing/empty answer is NOT `Number(null) === 0` -- that would read as an open turn that just
 * started and block every session a caller could not measure.
 * @param {unknown} value `options.openTurnAgeMs(session)`
 * @returns {number|null}
 */
function normalizeOpenTurnAgeMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const age = Number(value);
  return Number.isFinite(age) ? age : null;
}

function defaultWaitingReasonForSession(session) {
  return normalizeWaitingReason(
    session?.waitingReason ||
    session?.waiting_reason ||
    session?.reason ||
    session?._waitingForInputReason ||
    ''
  );
}

function isBlockingWaitingReason(reason) {
  const text = normalizeWaitingReason(reason);
  return text === 'approval' || text === 'choice';
}

/**
 * The SurvivalEvidence for one
 * session's host, normalized to `{ proven, why, basis }` so every block decision reads the same three
 * fields. The one rule that is NOT the callback's to change: a session that is not hosted cannot be
 * proven to survive, whatever the callback says (there is no host to survive).
 *
 * Absent `options.hostSurvival`, survival is the pre-evidence truth: a hosted session is proven (the
 * constant `hostSurvivesRestart: () => true` every old caller/tests relied on), a non-hosted one is
 * not -- which keeps every caller that never knew about evidence byte-for-byte unchanged.
 * @param {boolean} isHosted
 * @param {((session: object) => object)|null} hostSurvivalOf
 * @param {object} session
 * @returns {{ proven: boolean, why: string, basis: string }}
 */
function sessionSurvivalEvidence(isHosted, hostSurvivalOf, session) {
  if (!isHosted) return { proven: false, why: 'not_hosted', basis: 'none' };
  if (!hostSurvivalOf) return { proven: true, why: 'own_scope', basis: 'none' };
  const evidence = hostSurvivalOf(session) || {};
  const proven = evidence.proven === true;
  return {
    proven,
    why: typeof evidence.why === 'string' && evidence.why ? evidence.why : (proven ? 'own_scope' : 'unknown'),
    basis: typeof evidence.basis === 'string' && evidence.basis ? evidence.basis : 'none',
  };
}

function isBlockingWaitingSession(session, summary, waitingForInput, waitingReason, options) {
  if (typeof options.isBlockingWaitingForInput === 'function') {
    return !!options.isBlockingWaitingForInput(session);
  }
  if (isBlockingWaitingReason(waitingReason)) return true;
  // Older callers did not provide waiting reasons. Preserve the conservative
  // behavior for unknown waiting_input rows instead of silently restarting over
  // a possible approval prompt.
  return summary.status === 'waiting_input' && !waitingReason;
}

/**
 * The human sentence for one
 * blocker's machine `why` token. Pure and total -- an unknown, empty or absent token (an older
 * caller, a future reason code) falls back to the generic sentence, so a reader never renders an
 * empty line. The detail after the first `:` is the survival/revive evidence the token carries.
 * @param {unknown} why a blocker's `why`, e.g. `open_turn_unproven:same_cgroup`
 * @returns {string}
 */
function restartBlockerWhyText(why) {
  const token = String(why || '').trim();
  const sep = token.indexOf(':');
  const key = sep >= 0 ? token.slice(0, sep) : token;
  const detail = sep >= 0 ? token.slice(sep + 1) : '';
  switch (key) {
    case 'open_turn_unproven': return `turn in progress; its host may not survive the restart (${detail})`;
    case 'unproven': return `running; its host may not survive the restart (${detail})`;
    case 'approval_wait': return 'waiting for your approval or choice';
    case 'memda_running_turn': return 'running a turn that may be using Memda right now';
    case 'not_hosted': return 'running outside a session host; a restart stops it';
    case 'revive': return `its host is gone; it would be relaunched (${detail})`;
    case 'create_in_progress': return 'a session is being created';
    case 'restore_in_progress': return 'CTM is still restoring sessions after boot';
    default: return 'would be interrupted';
  }
}

/**
 * Normalize a caller's NON-BLOCKING warning list to `{code,title,detail}` rows, dropping anything
 * malformed or nameless. The restart guard never DERIVES a warning (it is pure and knows nothing about
 * uplinks); it only carries what a caller that does know passes. Absent/empty => `[]`, so a caller that
 * never passes warnings keeps the pre-change result shape (the `warnings` key is then simply absent).
 * @param {unknown} value
 * @returns {{code:string,title:string,detail:string}[]}
 */
function normalizeRestartWarnings(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const code = String(entry.code || '').trim();
    if (!code) continue;
    out.push({ code, title: String(entry.title || ''), detail: String(entry.detail || '') });
  }
  return out;
}

function summarizeRestartGuard(sessions = [], options = {}) {
  const items = Array.from(sessions || []).filter(Boolean);
  const blockers = [];
  const restorable = [];
  // The open/young-turn hold is OPT-IN per call site. Absent `openTurnAgeMs`, no
  // reader can answer "is the turn open, and since when", so this summarizer keeps today's result
  // exactly -- which is what every caller and test that never knew about turns relies on. The flag is
  // read at call time (never memoized at module load), so a long-lived server honours the value the
  // operator set before boot and a test can pin it per call.
  const openTurnAgeOf = typeof options.openTurnAgeMs === 'function' ? options.openTurnAgeMs : null;
  const openTurnHold = openTurnAgeOf !== null && openTurnHoldEnabled();
  // The survival EVIDENCE reader. Absent, `sessionSurvivalEvidence` supplies the
  // pre-evidence truth per session -- so a caller/test that never knew about evidence is unchanged.
  const hostSurvivalOf = typeof options.hostSurvival === 'function' ? options.hostSurvival : null;
  // `force` is the caller's own verdict (the restart's `?force=true`), never a block decision --
  // it only widens what gets RECORDED, because a forced restart cuts every open turn there is.
  const forced = options.force === true;
  // The caller's own "this attempt has waited out the hold" verdict (`?open_turn_hold=0`). It is
  // The complement of the hold: what the hold saved from a cut, a waived attempt cuts.
  const openTurnHoldWaived = options.openTurnHoldWaived === true;
  /** @type {{sessionId:string, openTurnAgeMs:number, hosted:boolean, proven:boolean, why:string}[]} */
  const openTurnsCut = [];

  for (const session of items) {
    const rawStatus = typeof options.statusForSession === 'function'
      ? options.statusForSession(session)
      : (session.standupStatus || session.liveStatus || session.serverState || session.status || '');
    const waitingForInput = typeof options.isWaitingForInput === 'function'
      ? !!options.isWaitingForInput(session)
      : !!session.waitingForInput;
    const waitingReason = typeof options.waitingReasonForSession === 'function'
      ? normalizeWaitingReason(options.waitingReasonForSession(session))
      : defaultWaitingReasonForSession(session);
    const summary = restartSessionSummary(session, rawStatus, waitingForInput, waitingReason);
    // Survival is EVIDENCE read from the
    // kernel, not a constant. `options.hostSurvival(session)` answers it per
    // session; a session that is not hosted can never be proven (there is no host to survive). The
    // status rule blocks exactly what it cannot prove -- `BLOCKING_STATUSES.has(status) && !survival.proven`
    // -- so a hosted session whose host is PROVEN to survive is not a blocker on status alone. It narrows
    // the open-turn hold the same way (see below): a PROVEN host carries its young turn; only UNPROVEN
    // survival is held. Approval/choice waits are read with the SAME evidence: a waiting prompt on a
    // PROVEN host survives too (its pty host is still alive, the prompt is still on its screen and a
    // keystroke still reaches it), so it is CARRIED rather than held; only an UNPROVEN/non-hosted wait
    // keeps blocking.
    const isHosted = typeof options.isHostedSession === 'function' ? !!options.isHostedSession(session) : false;
    const survival = sessionSurvivalEvidence(isHosted, hostSurvivalOf, session);
    summary.survival = { proven: survival.proven, why: survival.why, basis: survival.basis };
    summary.hostSurvives = isHosted ? survival.proven : null;
    const runningBlocked = BLOCKING_STATUSES.has(summary.status) && !survival.proven;
    const waitingBlocked = summary.status === 'waiting_input' && !survival.proven &&
      isBlockingWaitingSession(session, summary, waitingForInput, waitingReason, options);
    // An open turn younger than OPEN_TURN_HOLD_MS blocks ONLY
    // when its host's survival is unproven -- a PROVEN host carries the turn across the restart, so it is
    // recorded but never held. `stalled` and `idle` are exactly the statuses the status-only rule
    // read as "safe to restart", so the turn is consulted whatever the status word says. The boundary is
    // strict: an age EQUAL to OPEN_TURN_HOLD_MS is old enough for the turn to be restorable.
    const openTurnAgeMs = openTurnHold ? normalizeOpenTurnAgeMs(openTurnAgeOf(session)) : null;
    const openTurnBlocked = openTurnAgeMs !== null && openTurnAgeMs < OPEN_TURN_HOLD_MS && !survival.proven;
    if (openTurnBlocked) {
      summary.reason = OPEN_TURN_REASON;
      summary.openTurnAgeMs = openTurnAgeMs;
    }
    // every blocker names WHY it blocks, most specific first (approval_wait > open_turn_unproven >
    // not_hosted), so the 409 body and the desktop/mobile confirm can say what really breaks instead of
    // "would be interrupted". The status rule's token is `not_hosted`; the open-turn
    // rule carries the survival evidence's own `why` as its detail.
    if (waitingBlocked) summary.why = 'approval_wait';
    else if (openTurnBlocked) summary.why = `open_turn_unproven:${survival.why}`;
    else if (runningBlocked) summary.why = isHosted ? `unproven:${survival.why}` : 'not_hosted';
    // The open-turn rule is the only one this attempt may be told to stop honouring, so a waived
    // open turn stops blocking -- and nothing else does. A session that is ALSO blocked for another
    // reason (`running` non-hosted, approval/choice, a revive, a create) stays a blocker exactly as
    // today, which is what leaves the caller's own "every remaining blocker is an open turn"
    // precondition intact.
    const otherBlocked = runningBlocked || waitingBlocked;
    const openTurnCut = openTurnBlocked && openTurnHoldWaived;
    // The complement of the hold -- the open turns this restart CUTS, plus the
    // PROVEN young turns it CARRIES, which are recorded too so the outcome join can report whether
    // what was carried actually survived. A turn at or past OPEN_TURN_HOLD_MS is not saved by the hold, a
    // forced restart cuts every open turn it finds, and a waived attempt cuts the young ones it was
    // told to stop holding for. Unknown ages are not recorded (there is nothing to measure), and the list
    // is capped so one crowded box cannot grow the ledger row without limit. Recording never changes a
    // block decision, and each entry now carries the survival that decided it (`proven`, `why`).
    if (openTurnHold && openTurnAgeMs !== null && openTurnsCut.length < OPEN_TURNS_CUT_MAX
      && (forced || openTurnCut || openTurnAgeMs >= OPEN_TURN_HOLD_MS
        || (openTurnAgeMs < OPEN_TURN_HOLD_MS && survival.proven))) {
      openTurnsCut.push({
        sessionId: summary.id,
        openTurnAgeMs,
        hosted: !!isHosted,
        proven: survival.proven,
        why: survival.why,
      });
    }
    if (otherBlocked || (openTurnBlocked && !openTurnHoldWaived)) blockers.push(summary);
    else restorable.push(summary);
  }

  // A session the restart will REVIVE (no live host, stale host, not hosted) loses its
  // running turn, so it blocks like an approval wait; ?force=true bypasses it exactly as it does the others.
  const preflight = options.preflight || null;
  for (const entry of (preflight && preflight.willRevive) || []) {
    const existing = blockers.find(b => b.id === entry.sessionId);
    if (existing) { existing.revive = entry.reason; existing.why = `revive:${entry.reason}`; continue; }
    const session = items.find(s => sessionId(s) === entry.sessionId);
    const idx = restorable.findIndex(b => b.id === entry.sessionId);
    const summary = idx >= 0 ? restorable.splice(idx, 1)[0] : restartSessionSummary(session, '', false, '');
    summary.revive = entry.reason;
    // A revived session's why names the revive, which is what the caller acts on (its host is gone;
    // it would be relaunched) -- more useful than the status/survival reason beneath it.
    summary.why = `revive:${entry.reason}`;
    blockers.push(summary);
  }

  // An in-flight CREATE has no session row yet, so the loop above cannot see it — but a restart
  // would still abort it. Each entry is appended VERBATIM (the caller owns the shape:
  // `{ id, kind: 'create_in_progress', ... }`), and counts as a blocker. Absent/empty => unchanged.
  // It carries its own `why` (= its `kind`) when the caller did not supply one; the caller's
  // object is copied rather than mutated, so the lease/job map is never written to from here.
  for (const entry of options.pendingCreates || []) {
    if (!entry) continue;
    blockers.push(entry.why ? entry : { ...entry, why: entry.kind });
  }

  const warnings = normalizeRestartWarnings(options.warnings);

  return {
    preflight,
    totalCount: items.length,
    blockingCount: blockers.length,
    restorableCount: restorable.length,
    // Every blocker also carries the human sentence for its machine `why` (`why_text`), so
    // the 409 body, the desktop confirm, the mobile notice and bin/restart-ctm.sh read one string
    // instead of re-deriving the mapping four times. Computed as the LAST step over fresh copies, so a
    // caller's own object (a pendingCreates entry that rides the lease/job map) is never mutated.
    blockers: blockers.map((entry) => ({ ...entry, why_text: restartBlockerWhyText(entry && entry.why) })),
    restorable,
    openTurnsCut,
    // The caller's NON-BLOCKING warnings, echoed in the result. Additive and ABSENT when there are
    // none, so every caller/test that never passed a warning keeps the byte-for-byte result it had.
    ...(warnings.length ? { warnings } : {}),
  };
}

/**
 * The Memda door's OWN verdict.
 *
 * POST /api/restart/memda restarts Memda alone -- it stops and respawns no CTM session process, so the
 * CTM door's reasons (an approval/choice prompt, a revive, a pending create, a boot restore, a CTM host
 * whose survival is unproven) do NOT apply to it. The one thing a Memda restart can really interrupt is
 * a session whose turn is RUNNING right now, because that turn may be mid a Memda tool call; a young
 * OPEN turn is the same risk read from its start time. A `waiting_input` session is EXEMPT even from the
 * young-open-turn hold: it has an open turn, but that turn is parked on a human prompt, not mid a Memda
 * call -- restarting Memda cannot cut it, so it is carried (`restartSessionSummary` normalizes the
 * `_standupLiveStatusForSession` answer 'waiting_input' to that exact status word). Everything else is
 * carried too.
 *
 * A SEPARATE summarizer (not a flag on `summarizeRestartGuard`) keeps the two doors' rules readable
 * apart: the CTM summarizer above is the only place that knows about waiting prompts, survival evidence,
 * revives, creates and boot restore. `_restartGuardSnapshot` (server/parts/52-restart-guard.js) dispatches
 * here when the caller passes `purpose: 'memda'`, and `_memdaSessionGuard`
 * (lib/api/worktrees.js) is that caller.
 *
 * Pure and total, like its sibling: absent a reader, nothing is measured and nothing blocks. Never throws.
 * @returns {{ totalCount:number, blockingCount:number, restorableCount:number, blockers:object[], restorable:object[] }}
 */
function summarizeMemdaRestartGuard(sessions = [], options = {}) {
  const items = Array.from(sessions || []).filter(Boolean);
  const openTurnAgeOf = typeof options.openTurnAgeMs === 'function' ? options.openTurnAgeMs : null;
  const openTurnHold = openTurnAgeOf !== null && openTurnHoldEnabled();
  const blockers = [];
  const restorable = [];
  for (const session of items) {
    const rawStatus = typeof options.statusForSession === 'function'
      ? options.statusForSession(session)
      : (session.standupStatus || session.liveStatus || session.serverState || session.status || '');
    // a Memda restart does not hold on a waiting prompt, so the summary never reads one (waitingForInput
    // false, no reason) -- only the status word and the turn age matter here.
    const summary = restartSessionSummary(session, rawStatus, false, '');
    const runningBlocked = BLOCKING_STATUSES.has(summary.status);
    const openTurnAgeMs = openTurnHold ? normalizeOpenTurnAgeMs(openTurnAgeOf(session)) : null;
    // a waiting_input session HAS an open turn, but that turn is parked on a prompt -- not a Memda call
    // in flight -- so the young-open-turn hold never applies to it.
    const openTurnBlocked = openTurnAgeMs !== null && openTurnAgeMs < OPEN_TURN_HOLD_MS && summary.status !== 'waiting_input';
    if (runningBlocked) summary.why = 'memda_running_turn';
    else if (openTurnBlocked) { summary.why = OPEN_TURN_REASON; summary.openTurnAgeMs = openTurnAgeMs; }
    if (runningBlocked || openTurnBlocked) blockers.push(summary);
    else restorable.push(summary);
  }
  return {
    totalCount: items.length,
    blockingCount: blockers.length,
    restorableCount: restorable.length,
    blockers: blockers.map((entry) => ({ ...entry, why_text: restartBlockerWhyText(entry && entry.why) })),
    restorable,
  };
}

/**
 * The two box guards a restart OWNER re-applies before it launches anything, as a reason code or
 * `null`: the box must be CTM-managed (`CTM_DATA_DIR` and `CTM_PORT` set) and must not be a `dev-*`
 * instance (a dev instance never restarts itself). Pure; `env` is injected so a caller and a test can
 * pin it. Lives here (not in lib/fleet-idle-restart.js, which re-exports it) so lib/fleet-update.js
 * and lib/landing/fleet-sync.js answer the guard without loading the restart sequence.
 */
function restartRefusalReason(env = process.env) {
  if (!env || !env.CTM_DATA_DIR || !env.CTM_PORT) return 'no_env';
  if (String(env.CTM_INSTANCE_TAG || '').startsWith('dev-')) return 'dev_instance';
  return null;
}

/**
 * Which supervisor would bring this
 * process back after an exit-42 restart -- `'dev-loop'` (tools/dev.sh relaunches on 42),
 * `'launchd'` (KeepAlive), `'systemd'` (Restart=on-failure), or `null` (nobody). The self-restart
 * watchdog acts only under one of these; with `null` it stays detect-only, because an exit nobody will
 * undo is worse than the fault it was reacting to. Pure, and both inputs arrive through the injected
 * `env`/`platform` -- the body never reads `process.env.X` or `process.platform` inline, so the
 * flag-read ratchet lint stays clean and a caller/test can pin either value. `dev-loop` is checked
 * first because a dev instance also runs on a machine whose launchd could `kickstart` the primary.
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform }} [deps]
 * @returns {'launchd'|'systemd'|'dev-loop'|null}
 */
function restartSupervisorOf({ env = process.env, platform = process.platform } = {}) {
  if (env.CTM_RESTART_SUPERVISOR === 'dev-loop') return 'dev-loop';
  if (env.CTM_MANAGED_BY_LAUNCHD === '1') return 'launchd';
  if (platform === 'linux' && env.INVOCATION_ID) return 'systemd';
  return null;
}

/** The refusal row for one covering entry — the holder identity is published, its token is not. */
function inhibitorRefusalRow(entry) {
  const holder = entry && entry.holder ? entry.holder : {};
  return {
    id: entry && entry.id,
    scopes: Array.isArray(entry && entry.scopes) ? [...entry.scopes] : [],
    reason: entry && entry.reason != null ? String(entry.reason) : '',
    holder: {
      pid: holder.pid == null ? null : holder.pid,
      host: holder.host == null ? '' : String(holder.host),
      cmd: holder.cmd == null ? '' : String(holder.cmd),
    },
    created_at: entry && entry.created_at != null ? String(entry.created_at) : null,
    expires_at: entry && entry.expires_at != null ? String(entry.expires_at) : null,
  };
}

/**
 * The ONE refusal sentence. Names the count, each holder's reason + pid + expiry, and the ONE
 * waiver. `buildChange` is named too, because a `build` hold is the case a same-build restart survives
 * -- a reader must be able to tell which case refused it.
 */
function inhibitorRefusalMessage(covering = [], { buildChange = false } = {}) {
  const n = covering.length;
  const noun = n === 1 ? 'job' : 'jobs';
  const list = covering.map((entry) => {
    const holder = (entry && entry.holder) || {};
    const until = entry && entry.expires_at ? `, until ${entry.expires_at}` : '';
    return `${(entry && entry.reason) || (entry && entry.id) || 'declared work'} (pid ${holder.pid}${until})`;
  }).join('; ');
  const ids = covering.map((entry) => entry && entry.id).filter(Boolean).join(',');
  return `Restart held by ${n} declared ${noun}: ${list}. `
    + `Override with override_inhibitors=${ids} if you accept interrupting ${n === 1 ? 'it' : 'them'}`
    + `${buildChange ? '; a restart onto the SAME build would not be held' : ''}.`;
}

/** The full 409 body both request doors answer with, `restart_id` included when known. */
function inhibitorRefusalBody({ covering = [], invalid = [], buildChange = false, restartId = null } = {}) {
  return {
    ok: false,
    error: 'restart_inhibited',
    message: inhibitorRefusalMessage(covering, { buildChange }),
    inhibitors: covering.map(inhibitorRefusalRow),
    build_change: buildChange === true,
    ...(invalid.length ? { invalid_entries: invalid.map((row) => ({ file: row.file, error: row.error })) } : {}),
    restart_id: restartId,
  };
}

/**
 * `override_inhibitors` waives a hold only by naming EVERY covering id. Returns the ids to record
 * when the override is complete (`[]` when nothing covers), or `null` when it is missing/incomplete --
 * in which case the door refuses exactly as it would with no override at all.
 */
function inhibitorOverrideAccepted(covering = [], overrideInhibitors = []) {
  if (!Array.isArray(covering) || covering.length === 0) return [];
  const named = new Set((Array.isArray(overrideInhibitors) ? overrideInhibitors : []).map((value) => String(value)));
  if (named.size === 0) return null;
  return covering.every((entry) => entry && named.has(String(entry.id))) ? covering.map((entry) => entry.id) : null;
}

/** `?override_inhibitors=inh_a,inh_b` -> `['inh_a','inh_b']`; absent/empty is "no waiver". */
function parseOverrideInhibitors(searchParams) {
  const raw = searchParams && typeof searchParams.get === 'function' ? searchParams.get('override_inhibitors') : '';
  if (!raw) return [];
  return String(raw).split(',').map((value) => value.trim()).filter(Boolean);
}

module.exports = {
  summarizeRestartGuard,
  summarizeMemdaRestartGuard,
  normalizeRestartWarnings,
  restartBlockerWhyText,
  restartRefusalReason,
  restartSupervisorOf,
  OPEN_TURN_HOLD_MS,
  OPEN_TURNS_CUT_MAX,
  openTurnHoldEnabled,
  inhibitorRefusalRow,
  inhibitorRefusalMessage,
  inhibitorRefusalBody,
  inhibitorOverrideAccepted,
  parseOverrideInhibitors,
  _private: {
    normalizeStatus,
    normalizeWaitingReason,
    normalizeOpenTurnAgeMs,
    isBlockingWaitingReason,
    restartSessionSummary,
  },
};

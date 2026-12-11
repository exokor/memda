'use strict';

// The self-restart policy, PURE.
//
// The full state machine: the tick state machine, the verdict pipeline, the policy API and the
// state-v2 additions. The trust and peer modules supply ctx.trust / ctx.peer / ctx.lease; this module reads them from day
// one so the policy never has to be reshaped when the suppliers land.
//
// This module DECIDES; it does nothing. No file, no socket, no clock read, no timer — every input
// is passed in, so the whole decision table can be driven with an injected "now" and no process at
// all. The runtime (lib/self-restart-watchdog.js) owns the probes, the persistence and the restart
// call. Its single import is the open-turn hold constant — a plain number — so DEFAULTS.HOLD_MAX_MS
//  can never drift from the guard it mirrors (lib/restart-guard.js).

const { OPEN_TURN_HOLD_MS } = require('./restart-guard');

/** a process-local errno cannot be a network false positive, so these restart from day one. */
const DECISIVE_CAUSES = Object.freeze(['fd_exhausted', 'outbound_local_errno']);
/** these start in shadow — they can come from outside the process, so they must earn trust. */
const SHADOW_CAUSES = Object.freeze(['main_reset', 'main_timeout', 'lan_reset', 'lan_timeout']);
const ALL_CAUSES = Object.freeze([...DECISIVE_CAUSES, ...SHADOW_CAUSES]);
/** a verdict whose causes are ONLY these never restarts an interactive machine. */
const LAN_CAUSES = Object.freeze(['lan_reset', 'lan_timeout']);
/** the process-local errnos. Nothing else is ever decisive. */
const LOCAL_ERRNOS = Object.freeze(['EMFILE', 'ENFILE', 'ENOBUFS', 'ENOMEM']);

/**
 * Plain words for each cause code the
 * watchdog can name, so no owner-facing string prints a raw code. The values are the reason the
 * machine restarted itself; `causeLabel` falls back to the code itself for one it does not list.
 */
const CAUSE_LABELS = Object.freeze({
  fd_exhausted: 'ran out of open files',
  outbound_local_errno: 'could not open new outbound connections',
  main_reset: 'its own port was resetting connections',
  main_timeout: 'its own port stopped answering',
  lan_reset: 'its network address was resetting connections',
  lan_timeout: 'its network address stopped answering',
});

/** The plain-words label for a cause code, or the code itself when it is not listed. */
function causeLabel(code) {
  if (code === undefined || code === null || code === '') return '';
  const text = String(code);
  return CAUSE_LABELS[text] || text;
}

/**
 * Every tunable in DEFAULTS plus the three additions (DECISIVE_CAUSES, VANTAGE_DEADLINE_MS,
 * VANTAGE_MAX_AGE_MS). HOLD_MAX_MS is imported, never copied.
 */
const DEFAULTS = Object.freeze({
  PROBE_INTERVAL_MS: 30_000,
  PROBE_TIMEOUT_MS: 5_000,
  UNHEALTHY_STREAK: 6,
  UNHEALTHY_MIN_SPAN_MS: 150_000,
  BOOT_GRACE_MS: 600_000,
  RESUME_GRACE_MS: 120_000,
  BUSY_ELU: 0.9,
  BUSY_TIMER_LATE_MS: 1_000,
  MAX_SELF_RESTARTS: 2,
  BUDGET_WINDOW_MS: 6 * 3600_000,
  MIN_INTERVAL_MS: 30 * 60_000,
  HOLD_MAX_MS: OPEN_TURN_HOLD_MS,
  ESCALATION_AUTO_CLEAR_MS: 24 * 3600_000,
  ESCALATION_CLEAR_HEALTHY_TICKS: 120,
  FD_SAMPLE_INTERVAL_MS: 60_000,
  FD_WARN_PCT: 0.8,
  FD_CAPTURE_PCT: 0.9,
  PRESSURE_CAPTURE_EVERY_MS: 3600_000,
  DECISIVE_CAUSES,
  VANTAGE_DEADLINE_MS: 10_000,
  // How old a stored peer/lease answer may be and still be believed. The runtime re-runs step() in
  // the SAME tick it got the answer, so the answer is normally the tick's own `now`; this
  // bound only exists so a stale answer from an earlier tick can never be mistaken for a fresh one.
  VANTAGE_MAX_AGE_MS: 60_000,
  // Added here — the pure trust module imports them, never copies them.
  PROMOTE_WINDOW_MS: 14 * 24 * 3600_000,   // (a): a shadow cause must sit in shadow this long
  PROMOTE_MIN_TRUE: 1,                     // (c): at least one shadow_true in the window
  SHADOW_PERSIST_MS: 10 * 60_000,          // judge a shadow verdict this long after the verdict
  SHADOW_ESCALATE_MS: 60 * 60_000,         // a still-unhealthy shadow fault opens an incident
  JUDGE_HEALTHY_TICKS: 10,                 // consecutive post-grace healthy ticks = fixed
  RECUR_WINDOW_MS: 6 * 3600_000,           // a fixed restart whose cause recurs inside this is `recurred`
  FALSE_FD_PCT: 0.5,                       // fd.pct below this (with an empty errno ring) = unneeded
  // The agent-escalation caps, here for the same reason as the rest of DEFAULTS
  // the launcher reads them from one place, and a dev/test role can compress them with deps.policy.
  AGENT_PER_KEY_MS: 24 * 3600_000,         // at most one debugger session per key per 24 h
  AGENT_POOL_DAILY_CAP: 3,                 // at most three pool-wide per 24 h (the hub's ledger)
  AGENT_LOCAL_DAILY_CAP: 1,                // with no hub, at most one per 24 h from the local ledger
  // Incident lifecycle. No close rule is stated, so the EM's
  // fallback is what the judging runtime implements: an open incident closes once its cause has
  // cleared for JUDGE_HEALTHY_TICKS judged ticks, or after this long regardless (journal reason
  // `recovered` / `expired`). A hub-routed incident is re-sent to the hub no more often than
  // INCIDENT_RESEND_MS until a hub acknowledges, and per-key cap keeps
  // governing a relaunch independently of the resends.
  INCIDENT_EXPIRE_MS: 24 * 3600_000,       // an incident never stays open longer than this
  INCIDENT_RESEND_MS: 5 * 60_000,          // At most one hub resend per 5 min until acked
  // A forced restart records WHICH sessions
  // it cut short (the guard's blocker ids) so the banner can name them. Capped so one crowded box
  // cannot grow the restart row without bound; the banner shows the first 5 and counts the rest.
  INTERRUPTED_SESSIONS_MAX: 20,
});

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * The scheduling tunables a dev/test role may compress (probe interval, boot grace,
 * min interval) arrive on `ctx.policy` — the object the watchdog builds by merging its `deps.policy`
 * over DEFAULTS and dropping every non-finite value. Merging over DEFAULTS here as well means a partial
 * policy can never blank a gate it does not mention, and a caller that passes no policy at all reads DEFAULTS itself — byte-for-byte the old behaviour.
 */
function policyOf(ctx) {
  const overrides = ctx && ctx.policy;
  return overrides ? { ...DEFAULTS, ...overrides } : DEFAULTS;
}

function isLocalErrno(code) {
  return typeof code === 'string' && LOCAL_ERRNOS.includes(code);
}

/**
 * The role the self-restart watchdog and its fault seam decide
 * on. `resolveInstanceRole` (lib/instance-role.js) recognises `dev` ONLY from `env.DEV_CTM_PORT`, but
 * `tools/dev.sh` keeps that variable shell-local and exports the codebase's own dev marks instead
 * (`CTM_DEV_INSTANCE=1`, lib/env-flags.js `ctmDevInstance()`), so every launcher-started dev instance
 * resolved to `unknown` and the fault seam refused with `reason:'role'` before it could inject anything.
 *
 * This is deliberately NOT the shared role: `lib/instance-role.js` is read by GitHub launch/session
 * context (server/init/03.js) and must not be changed here. So the marker is honoured ONLY where the
 * shared role would otherwise be `unknown` — a real `primary` or `installed` instance is returned
 * unchanged even if the marker is (mis)set, so the dev-only fault seam can never be unlocked on a real
 * machine. `test` stays `test` (a hermetic run is also never `dev`).
 *
 * PURE: the shared resolver is injected, never required here, so this module keeps its no-I/O contract.
 *
 * @param {object}   o
 * @param {object}   [o.env]                  the process environment
 * @param {string}   [o.configDir]            passed through to the shared resolver
 * @param {Function} [o.resolveInstanceRole]  lib/instance-role.js#resolveInstanceRole
 * @returns {string} 'test' | 'dev' | 'primary' | 'installed' | 'unknown'
 */
function selfRestartRoleOf({ env = {}, configDir = null, resolveInstanceRole } = {}) {
  const resolve = typeof resolveInstanceRole === 'function' ? resolveInstanceRole : null;
  const shared = resolve ? (resolve({ env, configDir }) || {}) : {};
  const role = typeof shared.role === 'string' ? shared.role : 'unknown';
  if (role === 'primary' || role === 'installed') return role;
  if (role === 'unknown' && env && env.CTM_DEV_INSTANCE === '1') return 'dev';
  return role;
}

/**
 * The per-cause mode a machine starts with, before any promotion/demotion.
 * Called as initialTrust(now) — an optional causes list may be passed either side
 * (also called initialTrust(causes, now), so both orders are accepted).
 */
function initialTrust(a, b) {
  const causes = Array.isArray(a) ? a : (Array.isArray(b) ? b : ALL_CAUSES);
  const at = num(Array.isArray(a) ? b : a) || 0;
  const out = {};
  for (const cause of causes) {
    out[cause] = {
      mode: DECISIVE_CAUSES.includes(cause) ? 'restart' : 'shadow',
      since: at,
      reason: 'initial',
    };
  }
  return out;
}

function emptyStreak() {
  return { count: 0, firstAt: null, lastAt: null, causes: {}, lastCause: null };
}

/**
 * The v1 → v2 upgrade. Mutates the object it is handed ("upgrade it in place") and keeps the
 * v1 fields it finds: restarts, escalated, lastBoot, lastRoleClass. Unknown fields are left alone.
 */
function normalizeState(stateIn, now) {
  const state = stateIn && typeof stateIn === 'object' ? stateIn : {};
  state.v = 2;
  if (!Array.isArray(state.restarts)) state.restarts = [];
  if (state.escalated === undefined) state.escalated = null;
  if (!state.lastBoot || typeof state.lastBoot !== 'object') {
    state.lastBoot = { at: num(now) || 0, pid: null, previousRestartMethod: null };
  }
  if (state.lastRoleClass === undefined) state.lastRoleClass = null;
  if (!state.trust || typeof state.trust !== 'object') state.trust = initialTrust(now);
  if (state.pendingJudgement === undefined) state.pendingJudgement = null;
  if (!Array.isArray(state.outcomes)) state.outcomes = [];
  if (state.incident === undefined) state.incident = null;
  if (!state.streak || typeof state.streak !== 'object') state.streak = emptyStreak();
  if (typeof state.streak.count !== 'number') state.streak.count = 0;
  if (!state.streak.causes || typeof state.streak.causes !== 'object') state.streak.causes = {};
  if (state.verdict === undefined) state.verdict = null;
  if (typeof state.healthyTicks !== 'number') state.healthyTicks = 0;
  return state;
}

function initialState(now) {
  return normalizeState({ v: 2 }, now);
}

/**
 * Probe + context in, one verdict out.
 *
 * probes = {
 *   fd:       { ok: boolean, code?: string|null },
 *   main:     { ok: boolean, status?: number, failure?: 'local_errno'|'reset'|'timeout'|'other', code?: string|null },
 *   lan:      [ { ip, port, ok, failure?, code?, skipped?: boolean } ],
 *   outbound: [ { kind, state, lastErrorCode } ],
 * }
 * ctx = { now, bootAt, lastResumeAt, shuttingDown, elu, timerLateMs, policy? }
 *
 * @returns {{ kind: 'healthy'|'unhealthy'|'inconclusive', cause: string|null, reason: string|null }}
 */
function classifyTick(probes = {}, ctx = {}) {
  const now = num(ctx.now) || 0;
  const P = policyOf(ctx);
  const unhealthy = (cause, reason) => ({ kind: 'unhealthy', cause, reason });
  const inconclusive = (reason) => ({ kind: 'inconclusive', cause: null, reason });
  const healthy = () => ({ kind: 'healthy', cause: null, reason: null });

  // exclusions. They never count; the reason is recorded.
  if (ctx.shuttingDown === true) return inconclusive('shutting_down');
  if (Number.isFinite(ctx.bootAt) && now - ctx.bootAt < P.BOOT_GRACE_MS) return inconclusive('boot_grace');
  if (Number.isFinite(ctx.lastResumeAt) && ctx.lastResumeAt > 0
    && now - ctx.lastResumeAt < P.RESUME_GRACE_MS) return inconclusive('resume');

  const busy = (typeof ctx.elu === 'number' && ctx.elu >= P.BUSY_ELU)
    || (typeof ctx.timerLateMs === 'number' && ctx.timerLateMs >= P.BUSY_TIMER_LATE_MS);

  const fd = probes.fd || null;
  const main = probes.main || null;
  const lan = (Array.isArray(probes.lan) ? probes.lan : []).filter((row) => row && row.skipped !== true);
  const outbound = Array.isArray(probes.outbound) ? probes.outbound : [];

  // (a): the fd probe itself threw a resource errno → fd_exhausted.
  if (fd && fd.ok === false && isLocalErrno(fd.code)) return unhealthy('fd_exhausted', `fd:${fd.code}`);
  // (b)/(c): a probe that fails with a local errno is decisive, however it failed.
  if (main && main.ok === false && main.failure === 'local_errno' && isLocalErrno(main.code)) {
    return unhealthy('fd_exhausted', `main:${main.code}`);
  }
  for (const row of lan) {
    if (row.ok === false && row.failure === 'local_errno' && isLocalErrno(row.code)) {
      return unhealthy('fd_exhausted', `lan:${row.code}`);
    }
  }
  // (b)/(c): connect then reset/eof before a response. Timing-independent, so busy never masks it.
  if (main && main.ok === false && main.failure === 'reset') return unhealthy('main_reset', 'main_reset');
  for (const row of lan) {
    if (row.ok === false && row.failure === 'reset') return unhealthy('lan_reset', 'lan_reset');
  }
  // +: a timeout only counts when the loop was NOT busy.
  const mainTimeout = !!(main && main.ok === false && main.failure === 'timeout');
  const lanTimeout = lan.some((row) => row.ok === false && row.failure === 'timeout');
  if (mainTimeout || lanTimeout) {
    if (busy) return inconclusive('busy');
    if (mainTimeout) return unhealthy('main_timeout', 'main_timeout');
    return unhealthy('lan_timeout', 'lan_timeout');
  }
  // (d) +: the outbound links count only for a process-local errno.
  for (const row of outbound) {
    if (row && isLocalErrno(row.lastErrorCode)) return unhealthy('outbound_local_errno', `outbound:${row.lastErrorCode}`);
  }
  // Anything else that failed is an unclassified failure → inconclusive with its reason.
  if (main && main.ok === false) return inconclusive(`main:${main.failure || 'unknown'}`);
  for (const row of lan) {
    if (row.ok === false) return inconclusive(`lan:${row.failure || 'unknown'}`);
  }
  return healthy();
}

/** The cause a streak is named for: the most frequent, decisive causes winning a tie (order). */
function dominantCause(causes) {
  let best = null;
  for (const cause of ALL_CAUSES) {
    const n = causes[cause] || 0;
    if (n > 0 && (!best || n > best.n)) best = { cause, n };
  }
  return best ? best.cause : null;
}

function isFreshPeer(peer, now) {
  if (!peer || typeof peer !== 'object') return false;
  if (!['confirmed', 'peer_disagrees', 'no_peer'].includes(peer.verdict)) return false;
  const at = num(peer.at);
  // Generous to clock skew: a value from the future is not "stale", it is just early.
  return at != null && Math.abs(now - at) <= DEFAULTS.VANTAGE_MAX_AGE_MS;
}

function isFreshLease(lease, now) {
  if (!lease || typeof lease !== 'object') return false;
  if (!['granted', 'pool_spacing', 'pool_cap', 'local_fallback'].includes(lease.verdict)) return false;
  const at = num(lease.at);
  return at != null && Math.abs(now - at) <= DEFAULTS.VANTAGE_MAX_AGE_MS;
}

/** ctx.trust → state.trust → the initial per-cause mode. */
function trustModeFor(state, ctx, cause) {
  const ctxTrust = ctx && ctx.trust;
  const trust = ctxTrust && typeof ctxTrust === 'object' ? ctxTrust : state.trust;
  if (trust && typeof trust === 'object' && trust[cause] && typeof trust[cause].mode === 'string') {
    return trust[cause].mode;
  }
  return DECISIVE_CAUSES.includes(cause) ? 'restart' : 'shadow';
}

/**
 * On a box every cause may restart. On an interactive machine only a verdict carrying one of
 * fd_exhausted / main_reset / main_timeout / outbound_local_errno may — a LAN-only verdict is
 * detect_only while the fd reading is below FD_CAPTURE_PCT.
 */
function roleAllowsRestart(roleClass, verdict, ctx) {
  if (roleClass === 'box') return true;
  const causes = Object.keys(verdict.causes || {});
  if (causes.length === 0) return true;
  const lanOnly = causes.every((cause) => LAN_CAUSES.includes(cause));
  if (!lanOnly) return true;
  const pct = ctx && ctx.fd && typeof ctx.fd.pct === 'number' ? ctx.fd.pct : null;
  return pct != null && pct >= DEFAULTS.FD_CAPTURE_PCT;
}

/** the persisted budget — at most MAX in the window, never two within the min interval. */
function budgetDecision(state, now, ctx = {}) {
  const P = policyOf(ctx);
  const windowStart = now - DEFAULTS.BUDGET_WINDOW_MS;
  const rows = state.restarts.filter((row) => row && typeof row.at === 'number');
  const used = rows.filter((row) => row.at > windowStart).length;
  if (used >= DEFAULTS.MAX_SELF_RESTARTS) return { kind: 'escalate', used };
  const last = rows.reduce((acc, row) => (acc == null || row.at > acc.at ? row : acc), null);
  if (last && now - last.at < P.MIN_INTERVAL_MS) {
    return { kind: 'defer', until: last.at + P.MIN_INTERVAL_MS, used };
  }
  return { kind: 'allow', used };
}

/**
 * Record the restart the way the next boot and the budget read it, then clear the verdict.
 *
 * `interrupted` is the number of sessions the restart guard counted as blocking. A
 * non-forced restart can only pass the guard with 0 blockers; a forced restart (after the 10-min
 * hold) interrupts exactly `blocking` sessions. It rides the restart row AND the pending judgement,
 * so the outcome row the next process judges it into can name the cost that was actually paid.
 *
 * `blockerIds` are the guard blockers' own session ids (ctx.guardBlockerIds, from the same
 * snapshot read that produced `interrupted`). A FORCED restart records them — capped at
 * DEFAULTS.INTERRUPTED_SESSIONS_MAX — as `interruptedSessions` on the row and the pending judgement,
 * so the next process can name the sessions the banner should link to. A non-forced restart records
 * `[]` (it interrupts nothing: the guard only passes with no blockers), and an old pending row/state
 * with no field is read as `[]` downstream. Only ids travel here — never titles or any user text.
 */
function restartAction(state, verdict, now, force, interrupted, blockerIds) {
  const count = num(interrupted) || 0;
  const ids = force && Array.isArray(blockerIds)
    ? blockerIds
      .map((id) => (id == null ? '' : String(id)))
      .filter((id) => id !== '')
      .slice(0, DEFAULTS.INTERRUPTED_SESSIONS_MAX)
    : [];
  state.restarts.push({
    at: now,
    restartId: null,
    cause: verdict.cause,
    evidenceId: verdict.evidenceId || null,
    interrupted: count,
    interruptedSessions: ids,
  });
  state.pendingJudgement = {
    restartId: null,
    cause: verdict.cause,
    verdictAt: verdict.verdictAt,
    evidenceId: verdict.evidenceId || null,
    peer: verdict.peer || null,
    interrupted: count,
    interruptedSessions: ids,
  };
  state.streak = emptyStreak();
  state.verdict = null;
  const action = { type: 'restart', cause: verdict.cause, reason: force ? 'guard_hold_expired' : 'verdict' };
  if (force) action.force = true;
  return action;
}

function onNonUnhealthy(state, tick, now) {
  if (tick.kind === 'healthy') state.healthyTicks = (state.healthyTicks || 0) + 1;
  // a resume at ANY time after the streak started resets it to 0; so does a healthy tick.
  const clears = tick.kind === 'healthy' || tick.reason === 'resume';
  if (clears) state.streak = emptyStreak();
  // (ii): the latch clears 24 h after escalation, once the last 120 ticks were all healthy.
  if (state.escalated
    && now - state.escalated.at >= DEFAULTS.ESCALATION_AUTO_CLEAR_MS
    && state.healthyTicks >= DEFAULTS.ESCALATION_CLEAR_HEALTHY_TICKS) {
    state.escalated = null;
  }
  // a healthy tick while holding cancels the hold.
  if (state.verdict && state.verdict.heldSince != null && tick.kind === 'healthy') {
    const cause = state.verdict.cause;
    state.verdict = null;
    state.streak = emptyStreak();
    return { state, action: { type: 'cancel_hold', cause, reason: 'recovered_while_holding' } };
  }
  if (clears) state.verdict = null;
  return { state, action: null };
}

/**
 * in order: streak verdict → capture → role class → trust →
 * supervisor/flag/hold → local budget → second vantage → pool lease
 * → guard hold → restart.
 *
 * One action per call. The runtime performs an `ask_*` (or `capture`) and calls step() again in the
 * SAME tick with the answer on ctx, which is how the pipeline above is walked without the policy
 * ever doing I/O.
 *
 * @returns {{ state: object, action: null | { type: string, cause: string|null, reason: string, force?: true, until?: number } }}
 */
function step(stateIn, tick, ctx = {}) {
  const now = num(ctx.now) || 0;
  const state = normalizeState(stateIn, now);
  const t = tick && typeof tick === 'object' ? tick : { kind: 'inconclusive', cause: null, reason: 'no_tick' };
  const roleClass = ctx.roleClass === 'box' ? 'box' : 'interactive';

  // The box latch is written to state.json so it survives a reload.
  if (roleClass === 'box') state.lastRoleClass = { value: 'box', at: now };

  if (t.kind !== 'unhealthy') return onNonUnhealthy(state, t, now);

  const streak = state.streak;
  streak.count += 1;
  streak.lastAt = now;
  if (streak.count === 1) streak.firstAt = now;
  streak.causes[t.cause] = (streak.causes[t.cause] || 0) + 1;
  streak.lastCause = t.cause;
  state.healthyTicks = 0;

  // The verdict opens once: UNHEALTHY_STREAK ticks spanning at least UNHEALTHY_MIN_SPAN_MS.
  if (!state.verdict) {
    if (streak.count < DEFAULTS.UNHEALTHY_STREAK) return { state, action: null };
    if (now - streak.firstAt < DEFAULTS.UNHEALTHY_MIN_SPAN_MS) return { state, action: null };
    state.verdict = {
      id: `${streak.firstAt}:${t.cause}`,
      cause: t.cause,
      causes: {},
      firstAt: streak.firstAt,
      verdictAt: now,
      lastAt: now,
      ticks: streak.count,
      captured: false,
      evidenceId: null,
      // "asked at" is an epoch-ms, not a boolean: the runtime re-enters step() at the SAME `now`
      // once per answer, so `=== now` means "already asked in this tick", while a later tick asks
      // again (asks on every shadow verdict; re-asks after a pool_spacing defer).
      peerAskedAt: null,
      leaseAskedAt: null,
      heldSince: null,
      peer: null,
    };
  }
  const verdict = state.verdict;
  verdict.lastAt = now;
  verdict.ticks = streak.count;
  verdict.causes = { ...streak.causes };
  verdict.cause = dominantCause(verdict.causes) || t.cause;
  if (!verdict.evidenceId && ctx.evidenceId) verdict.evidenceId = ctx.evidenceId;

  // Evidence at the verdict, before anything else, exactly once per verdict.
  if (!verdict.captured) {
    verdict.captured = true;
    return { state, action: { type: 'capture', cause: verdict.cause, reason: 'verdict' } };
  }

  // A latched escalation means no more restarts (and no further verdict action).
  if (state.escalated) return { state, action: null };

  // Role class filter.
  if (!roleAllowsRestart(roleClass, verdict, ctx)) {
    return { state, action: { type: 'detect_only', cause: verdict.cause, reason: 'role_lan_only' } };
  }

  // A shadow cause asks the peer, records `shadow` and never restarts. It asks on every
  // shadow verdict, so the ask is per-tick, not once per verdict.
  const mode = trustModeFor(state, ctx, verdict.cause);
  if (mode === 'shadow') {
    if (!isFreshPeer(ctx.peer, now)) {
      if (verdict.peerAskedAt !== now) {
        verdict.peerAskedAt = now;
        return { state, action: { type: 'ask_peer', cause: verdict.cause, reason: 'shadow_verdict' } };
      }
    } else {
      verdict.peer = ctx.peer;
    }
    return { state, action: { type: 'shadow', cause: verdict.cause, reason: 'trust_shadow' } };
  }

  // No supervisor ⇒ an exit nobody would undo ⇒ detect only. Flag off / hold file.
  if (!ctx.supervisor) return { state, action: { type: 'detect_only', cause: verdict.cause, reason: 'no_supervisor' } };
  if (ctx.restartEnabled === false) return { state, action: { type: 'detect_only', cause: verdict.cause, reason: 'restart_disabled' } };
  if (ctx.holdFilePresent === true) return { state, action: { type: 'suppressed_by_hold', cause: verdict.cause, reason: 'hold_file' } };

  // The local budget.
  const budget = budgetDecision(state, now, ctx);
  if (budget.kind === 'escalate') {
    state.escalated = { at: now, cause: verdict.cause, evidenceId: verdict.evidenceId || null };
    return { state, action: { type: 'escalate', cause: verdict.cause, reason: 'budget_exhausted' } };
  }
  if (budget.kind === 'defer') {
    return { state, action: { type: 'defer', cause: verdict.cause, reason: 'min_interval', until: budget.until } };
  }

  // The second vantage. A non-decisive cause NEEDS a fresh `confirmed`; a decisive cause is
  // recorded only and never blocked.
  const decisive = DECISIVE_CAUSES.includes(verdict.cause);
  const peerFresh = isFreshPeer(ctx.peer, now);
  if (decisive) {
    if (!peerFresh) {
      if (verdict.peerAskedAt !== now) {
        verdict.peerAskedAt = now;
        return { state, action: { type: 'ask_peer', cause: verdict.cause, reason: 'decisive_record_only' } };
      }
    } else {
      verdict.peer = ctx.peer;
    }
  } else {
    if (!peerFresh) {
      if (verdict.peerAskedAt !== now) {
        verdict.peerAskedAt = now;
        return { state, action: { type: 'ask_peer', cause: verdict.cause, reason: 'non_decisive_required' } };
      }
      return { state, action: { type: 'detect_only', cause: verdict.cause, reason: 'no_peer' } };
    }
    verdict.peer = ctx.peer;
    if (ctx.peer.verdict !== 'confirmed') {
      return { state, action: { type: 'detect_only', cause: verdict.cause, reason: ctx.peer.verdict } };
    }
  }

  // The pool lease. Absent means the runtime never answered — degrade to the local budget.
  if (!isFreshLease(ctx.lease, now)) {
    if (verdict.leaseAskedAt !== now) {
      verdict.leaseAskedAt = now;
      return { state, action: { type: 'ask_lease', cause: verdict.cause, reason: 'pool_lease' } };
    }
  } else if (ctx.lease.verdict === 'pool_spacing') {
    return { state, action: { type: 'defer', cause: verdict.cause, reason: 'pool_spacing' } };
  } else if (ctx.lease.verdict === 'pool_cap') {
    state.escalated = { at: now, cause: verdict.cause, evidenceId: verdict.evidenceId || null };
    return { state, action: { type: 'escalate', cause: verdict.cause, reason: 'pool_cap' } };
  }

  // The guard hold, bounded by HOLD_MAX_MS; a blocker at or past the bound is cut with force.
  const blocking = num(ctx.guardBlockingCount) || 0;
  if (blocking > 0) {
    if (verdict.heldSince == null) verdict.heldSince = now;
    if (now - verdict.heldSince < DEFAULTS.HOLD_MAX_MS) {
      return { state, action: { type: 'hold', cause: verdict.cause, reason: 'guard_blockers' } };
    }
    // The forced cut names the sessions it interrupted — read lazily off the same snapshot the
    // count came from (ctx.guardBlockerIds), so the banner can link each one.
    return { state, action: restartAction(state, verdict, now, true, blocking, ctx.guardBlockerIds) };
  }
  verdict.heldSince = null;
  return { state, action: restartAction(state, verdict, now, false, 0, []) };
}

module.exports = {
  DEFAULTS,
  DECISIVE_CAUSES,
  SHADOW_CAUSES,
  ALL_CAUSES,
  LAN_CAUSES,
  LOCAL_ERRNOS,
  CAUSE_LABELS,
  causeLabel,
  classifyTick,
  step,
  initialState,
  initialTrust,
  normalizeState,
  selfRestartRoleOf,
};

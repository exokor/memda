'use strict';

// The ONE policy that decides whether a scheduled local apply may restart CTM NOW or must wait for
// main to go quiet. `coalesceVerdict` is PURE: every input is a number (or null) handed in by the
// caller — `tools/fleet-apply.js` reads them through injectable seams — so this module never touches
// git, the filesystem, the clock or the network. Nesting it under CTM's lib/ keeps the policy on the
// published payload's side of the tree (the payload ships `packages/ctm/lib/**` and no `bin/`
// script), so a box that has the module but no helper still carries the constants it reasons about.
//
// WHY
//   * `land sync` (CTM's origin follower) moves main often, and every move schedules
//     `tools/fleet-apply.js --local <sha>`, whose adopt-latest loop restarts the primary.
//     On an idle box that is ONE RESTART PER LANDING, so most restarts re-restart a box
//     that booted moments ago.
//
//   * Each boot is expensive: the requested -> ready and requested -> restore_complete spans, plus
// the boot's db-owner failure storm, mean one restart costs a real window of degraded service.
//
//   * Coalescing these restarts bounds the restart rate and the fraction of any window spent
//     degraded: the cap is one restart per two hours, so the degraded fraction stays small.
//

/**
 * R: restart only once main has been quiet this long — HEAD's committer time
 * (`git log -1 --format=%ct <target>`) must be at least QUIET_MS old. The window is wide enough
 * that a genuine burst of landings collapses into the one restart that follows it instead of one
 * restart each.
 */
const QUIET_MS = 300000;

/**
 * M: and only when the last primary restart is at least this old. "Last restart" is the `at` of the
 * LAST line of the restart ledger — any requester, any stage (`lib/restart-ledger.js`); an
 * unreadable/empty ledger is "unknown", which the caller reports and this policy treats as met.
 * 120 min caps the box at one restart per two hours, which is what bounds the degraded fraction.
 */
const MIN_INTERVAL_MS = 7200000;

/**
 * W: once the OLDEST pending change (the committer time of the oldest first-parent commit in
 * `<from>..<target>`) is this old, the QUIET condition is WAIVED — a busy main must not be able to
 * postpone a restart forever. W never waives M, and it never waives the update gate (the gate stays
 * fleet-apply's own check, downstream of this verdict).
 */
const MAX_WAIT_MS = 3600000;

// ENV OVERRIDES (one per constant; every name starts with CTM_FLEET_RESTART_, which is how
// lib/fleet-update.js#fleetRestartSetenvArgs forwards them into a transient systemd unit). A box whose landing rhythm differs from the defaults above can
// tune the policy without a code change: each value is a whole number of milliseconds >= 0; anything
// else (unset, empty, negative, fractional, not a number) keeps the measured default. They are read
// through the one flag reader (lib/env-flags.js) by `policyFromEnv`, the only impure function here;
// `coalesceVerdict` stays a pure function of its inputs. `--now` remains the per-restart override.
const QUIET_ENV = 'CTM_FLEET_RESTART_QUIET_MS';
const MIN_INTERVAL_ENV = 'CTM_FLEET_RESTART_MIN_INTERVAL_MS';
const MAX_WAIT_ENV = 'CTM_FLEET_RESTART_MAX_WAIT_MS';
const POLICY_ENV = Object.freeze({ quietMs: QUIET_ENV, minIntervalMs: MIN_INTERVAL_ENV, maxWaitMs: MAX_WAIT_ENV });
const POLICY_DEFAULTS = Object.freeze({ quietMs: QUIET_MS, minIntervalMs: MIN_INTERVAL_MS, maxWaitMs: MAX_WAIT_MS });

function wholeMsFlag(name, fallback) {
  const { strFlag } = require('./env-flags');
  const raw = String(strFlag(name, '') || '').trim();
  if (!/^\d+$/.test(raw)) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : fallback;
}

/** `{ quietMs, minIntervalMs, maxWaitMs }`: the measured defaults, each replaced by its env override when valid. */
function policyFromEnv() {
  const out = {};
  for (const key of Object.keys(POLICY_ENV)) out[key] = wholeMsFlag(POLICY_ENV[key], POLICY_DEFAULTS[key]);
  return out;
}

/** The ready reasons: why a restart may happen NOW. */
const READY_REASONS = Object.freeze(['urgent', 'quiet', 'max_wait']);
/** The not-ready reasons: why the poll holds. */
const HOLD_REASONS = Object.freeze(['quiet_wait', 'min_interval']);

/**
 * The whole policy, as one pure verdict.
 *
 * @param {{nowMs?: number, headCommitMs?: number|null, oldestPendingMs?: number|null,
 *          lastRestartMs?: number|null, urgent?: boolean, quietMs?: number, minIntervalMs?: number,
 *          maxWaitMs?: number}} [input]
 *   `headCommitMs` is HEAD's committer time, `oldestPendingMs` the oldest pending change's committer
 *   time and `lastRestartMs` the ledger's last `at` — all in epoch milliseconds, `null` for "cannot
 *   read it". An UNKNOWN input never adds waiting: an unreadable HEAD is treated as quiet and an
 *   unreadable ledger as "M satisfied", because holding a box back is the one outcome a failed read
 *   may not cause on its own.
 * @returns {{ready: boolean, reason: string, waitMs: number}} `reason` is one of
 *   READY_REASONS (`urgent` | `quiet` | `max_wait`) when `ready`, else one of HOLD_REASONS
 *   (`quiet_wait` | `min_interval`). `waitMs` is how long until this box could next be ready — 0
 *   when it is ready now — for the caller's one-line log.
 */
function coalesceVerdict({
  nowMs = 0,
  headCommitMs = null,
  oldestPendingMs = null,
  lastRestartMs = null,
  urgent = false,
  quietMs = QUIET_MS,
  minIntervalMs = MIN_INTERVAL_MS,
  maxWaitMs = MAX_WAIT_MS,
} = {}) {
  // `--now` is the operator saying "this move cannot wait" — it skips Q, M and W entirely. It does
  // NOT skip the update gate: the gate is about interrupting live sessions and lives in the caller.
  if (urgent) return { ready: true, reason: 'urgent', waitMs: 0 };
  const left = (deadlineMs) => Math.max(0, Math.round(deadlineMs - nowMs));
  const mLeft = Number.isFinite(lastRestartMs) ? left(lastRestartMs + minIntervalMs) : 0;
  const qLeft = Number.isFinite(headCommitMs) ? left(headCommitMs + quietMs) : 0;
  // No oldest-pending reading means W can never fire, which is the conservative direction: it can
  // only ever make the box wait LONGER, never restart sooner.
  const wLeft = Number.isFinite(oldestPendingMs) ? left(oldestPendingMs + maxWaitMs) : Infinity;
  const maxWaitReached = wLeft === 0;
  if (mLeft === 0 && (qLeft === 0 || maxWaitReached)) {
    return { ready: true, reason: qLeft === 0 ? 'quiet' : 'max_wait', waitMs: 0 };
  }
  // M is the harder bound (a restart is a restart however quiet main is), so when both are unmet it
  // is the reason that is named; `waitMs` still reports the whole wait, since both must pass.
  if (mLeft > 0) return { ready: false, reason: 'min_interval', waitMs: Math.max(mLeft, Math.min(qLeft, wLeft)) };
  return { ready: false, reason: 'quiet_wait', waitMs: Math.min(qLeft, wLeft) };
}

/**
 * The one-line human form of a hold, for the apply log: the reason plus the two (or three) counters
 * that produced it. It is a function of its INPUTS, so a caller that wants "one line per distinct
 * reason" must hold the text still for as long as the reason holds (`tools/fleet-apply.js` does,
 * because a live counter would otherwise be a new line every 15 s poll).
 */
function coalesceHoldText({
  reason = '',
  nowMs = 0,
  headCommitMs = null,
  oldestPendingMs = null,
  lastRestartMs = null,
  quietMs = QUIET_MS,
  minIntervalMs = MIN_INTERVAL_MS,
  maxWaitMs = MAX_WAIT_MS,
} = {}) {
  const secs = (ms) => `${Math.round(ms / 1000)}s`;
  const age = (at) => (Number.isFinite(at) ? secs(Math.max(0, nowMs - at)) : 'unknown');
  const parts = [`main quiet ${age(headCommitMs)}/${secs(quietMs)}`, `last restart ${age(lastRestartMs)}/${secs(minIntervalMs)}`];
  if (Number.isFinite(oldestPendingMs)) parts.push(`oldest pending ${age(oldestPendingMs)}/${secs(maxWaitMs)}`);
  return `coalescing: ${reason} — ${parts.join(', ')}`;
}

module.exports = {
  HOLD_REASONS,
  MAX_WAIT_ENV,
  MAX_WAIT_MS,
  MIN_INTERVAL_ENV,
  MIN_INTERVAL_MS,
  POLICY_ENV,
  QUIET_ENV,
  QUIET_MS,
  READY_REASONS,
  coalesceHoldText,
  coalesceVerdict,
  policyFromEnv,
};

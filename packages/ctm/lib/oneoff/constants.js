'use strict';

// The one home for every constant, enum and mapping the one-off attempt machinery shares.
//
// WHY A SEPARATE MODULE. The values are cited from other subsystems by reference, not re-spelled:
// ONEOFF_NO_PROGRESS_MS IS the program watchdog's `stallIdleMs` (lib/program/watchdog.js:21),
// ONEOFF_HARD_CAP_MS IS the worker's ABSOLUTE_LIFETIME_MS (lib/model-proxy/request-budget.js:23), and
// ONEOFF_REPEAT_FAIL_LIMIT IS REPEATED_ERROR_LIMIT (lib/session-create/worker-progress-guard.js:24).
// They are kept numerically equal on purpose — a future change to either side is
// expected to move both; nothing here re-derives them at runtime, so the relationship is reviewable.
//
// FLAGS are NOT declared here: every flag is read through lib/env-flags.js `boolFlag(name, true)`
// at its own call site (flag-lint forbids a raw process.env.CTM_* read outside that module), and the
// list (CTM_ONEOFF_REAPER, CTM_ONEOFF_ADOPT, CTM_ONEOFF_LADDER, CTM_LANE_READY_CLOSE) belongs to
// the modules that consume them, not to this ledger-and-door package.

/** No progress for this long (20 min) is what starts the unblock ladder — never an ending. */
const ONEOFF_NO_PROGRESS_MS = 20 * 60_000;
/** The backstop only. Reaching it ends the attempt `dropped/hard_cap` through the disposition. */
const ONEOFF_HARD_CAP_MS = 24 * 3_600_000;
/** This many identical (tool, input, error) PostToolUseFailure hooks stop the attempt as a loop. */
const ONEOFF_REPEAT_FAIL_LIMIT = 3;
/** The provider-error wait ladder, then hourly (the last rung repeats). */
const ONEOFF_PROVIDER_BACKOFF_MS = Object.freeze([5, 15, 45, 60].map((minutes) => minutes * 60_000));
/** A ready lane this old closes itself (beside LANE_READY_NUDGE_MS in lib/program/lane-close.js). */
const LANE_READY_CLOSE_MS = 30 * 60_000;

/**
 * The orphan pass sweeps at most this often, whatever the tick interval is. The pass
 * reads every worktree and every `fix`/`sync` branch of the repository, so it is deliberately rarer
 * than the 60 s tick that carries it.
 */
const ONEOFF_ORPHAN_SWEEP_MS = 10 * 60_000;
/**
 * Keep anything touched in the last day. A spawn-family branch or
 * worktree whose newest touch (its tip commit, or its directory's mtime) is newer than this is left
 * strictly alone by the orphan pass.
 */
const ONEOFF_ORPHAN_MIN_AGE_MS = 24 * 3_600_000;
/**
 * A `spawning` row this old whose session never appeared is resolved
 * `dropped/spawn_incomplete` — the crash-between-intent-and-session the door concedes.
 */
const ONEOFF_SPAWN_INCOMPLETE_MS = 5 * 60_000;

/** Every terminal reason is bounded like every other program-ending reason. */
const ONEOFF_REASON_MAX = 500;

/**
 * The families. `adopted` is a session the queue did not spawn; `self_restart_debugger`
 * is the self-restart watchdog's own debugger — lib/self-restart-agent.js launches it
 * through the one-off door, and lib/oneoff/families.js
 * classifies its `fix/self-restart-<hash16>-a<n>` branch as this family.
 */
const ONEOFF_FAMILIES = Object.freeze(['red_fixer', 'fleet_resolver', 'adopted', 'self_restart_debugger']);
/**
 * The work item a family serves; `unknown` is the fallback when a branch names nothing readable.
 * `self_restart_incident` is the debugger family's work kind.
 */
const ONEOFF_WORK_KINDS = Object.freeze(['fix_request', 'sync_job', 'unknown', 'self_restart_incident']);
/** The state machine, in order: live states first, then the terminal set, then `reaped`. */
const ONEOFF_LIVE_STATES = Object.freeze(['spawning', 'running', 'ending']);
const ONEOFF_TERMINAL_STATES = Object.freeze(['landed', 'superseded', 'dropped', 'escalated']);
const ONEOFF_STATES = Object.freeze([...ONEOFF_LIVE_STATES, ...ONEOFF_TERMINAL_STATES, 'reaped']);
/** The spawner service a row hangs under. `''` is "no service" (a human/adopted row). */
const ONEOFF_SPAWNERS = Object.freeze(['', 'merge_queue', 'fleet_sync']);

/** Family -> the spawner service that owns it. `adopted` has no spawner of its own. */
const ONEOFF_SPAWNER_BY_FAMILY = Object.freeze({
  red_fixer: 'merge_queue',
  fleet_resolver: 'fleet_sync',
  adopted: '',
});

/** The spawner service for a family, or `''` for an unknown/adopted family (never a throw). */
function spawnerForFamily(family) {
  const key = family === undefined || family === null ? '' : String(family);
  return Object.prototype.hasOwnProperty.call(ONEOFF_SPAWNER_BY_FAMILY, key)
    ? ONEOFF_SPAWNER_BY_FAMILY[key]
    : '';
}

/**
 * / (SPAWNER-RECORDS): work kind -> the spawner service that owns it, for a row whose
 * family cannot answer (`adopted` — the queue did not spawn it, so the branch/work record is the only
 * evidence of which service it serves). `unknown` has no service ("keeps no service parent
 * rather than guessing one"). The values are the `ONEOFF_SPAWNERS` set the `spawner` CHECK allows.
 */
const ONEOFF_SPAWNER_BY_WORK_KIND = Object.freeze({
  sync_job: 'fleet_sync',
  fix_request: 'merge_queue',
});

/** The spawner service a WORK KIND belongs to, or `''` (unknown work, an absent kind — never a throw). */
function spawnerForWorkKind(workKind) {
  const key = workKind === undefined || workKind === null ? '' : String(workKind);
  return Object.prototype.hasOwnProperty.call(ONEOFF_SPAWNER_BY_WORK_KIND, key)
    ? ONEOFF_SPAWNER_BY_WORK_KIND[key]
    : '';
}

module.exports = {
  ONEOFF_NO_PROGRESS_MS,
  ONEOFF_HARD_CAP_MS,
  ONEOFF_REPEAT_FAIL_LIMIT,
  ONEOFF_PROVIDER_BACKOFF_MS,
  LANE_READY_CLOSE_MS,
  ONEOFF_ORPHAN_SWEEP_MS,
  ONEOFF_ORPHAN_MIN_AGE_MS,
  ONEOFF_SPAWN_INCOMPLETE_MS,
  ONEOFF_REASON_MAX,
  ONEOFF_FAMILIES,
  ONEOFF_WORK_KINDS,
  ONEOFF_LIVE_STATES,
  ONEOFF_TERMINAL_STATES,
  ONEOFF_STATES,
  ONEOFF_SPAWNERS,
  ONEOFF_SPAWNER_BY_FAMILY,
  spawnerForFamily,
  ONEOFF_SPAWNER_BY_WORK_KIND,
  spawnerForWorkKind,
};

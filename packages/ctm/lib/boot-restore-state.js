'use strict';

// The ONE
// answer to "has CTM's boot finished restoring, so a target that is not in the session map may be
// called GONE?".
//
// WHY IT EXISTS. A lane message was settled `target_gone`/`not_in_map` by the events
// relay 1.8 s before the session host adopted the lane's session, during CTM boot. The
// session came back under the SAME ctm session id moments later, so the verdict was not just early —
// it was wrong. While this window is open, "the session map has no session under this target" is
// a RETRY, never a terminal verdict. The level-triggered lane resume also gates on this
// state, so it is a module of its own rather than a private variable of the relay.
//
// WHEN THE WINDOW IS OPEN. A process generation has a boot window only once its CTM server has begun
// booting — `markBootRestoreStarted()`, called where the server's restore module loads
// (packages/ctm/server/parts/57-pid-command.js). This is the "module load" anchor, moved onto
// the SERVER's own entry rather than onto this library file: a unit test, a one-off script or any
// other process that requires the relay without booting a server never has a window at all, so every
// reader answers "settled" and the behaviour is byte-for-byte what it was before. (Anchoring on
// THIS file's module load would instead open the window inside every unit test that requires the
// relay, holding rows that the tests have always expected to settle `target_gone`.)
//
// The window closes on the FIRST of two events, whichever comes first:
//   * the restore head reported it is done — `markBootRestoreHeadDone()`, called where CTM logs
//     `[restore] head timings` (packages/ctm/server/parts/57-pid-command.js); or
//   * BOOT_RESTORE_SETTLE_MAX_MS elapsed since the boot. The ceiling: a head that never reports (a
//     wedged restore, a thrown preamble) must not hold every "gone" verdict forever — after two
//     minutes the ordinary rules return.
//
// State is MODULE MEMORY, deliberately: it describes one process generation's boot, and a restart is
// exactly what resets it. There is no persistence and no I/O.
//
// The flag (`CTM_BOOT_RESTORE_GUARD`, DEFAULT ON, read through lib/env-flags.js's single truthiness
// parser) turns the whole window off: `=0` makes every read answer "settled", which is byte-for-byte
// today's behaviour. It is read here rather than at a call site so no caller can forget it.

const flags = require('./env-flags');

const BOOT_RESTORE_SETTLE_MAX_MS = 120_000;

// Injectable clock (test seam). A test wants to advance the boot window without sleeping; production
// never replaces it.
let _now = () => Date.now();
// The instant this process generation's boot window opened, or null until a CTM server boots. A null
// anchor means "no boot here" — every read is settled.
let _bootAtMs = null;
// The head's own report, once it lands.
let _headDone = false;

/**
 * May "not in the map" be settled terminal yet?
 *
 * @returns {boolean} false while the boot's restore window is open — the caller must hold such a row
 *   pending (retry) instead of settling it `target_gone`; true once the head reported done, once the
 *   ceiling elapsed since the boot, or when no boot is running (a unit test, a one-off script) or the
 *   guard flag is off.
 */
function bootRestoreSettled() {
  // Flag off (`=0`): the window does not exist — every read answers "settled", today's behaviour.
  if (!flags.boolFlag('CTM_BOOT_RESTORE_GUARD', true)) return true;
  if (_headDone) return true;
  // No CTM server booted in this process: nothing is being restored, so nothing is "not in the map" as
  // a side effect of boot. This is what keeps unit tests and one-off scripts on today's behaviour.
  if (_bootAtMs === null) return true;
  return _now() - _bootAtMs >= BOOT_RESTORE_SETTLE_MAX_MS;
}

/**
 * Open this process generation's boot-restore window. Called where the CTM server's restore
 * module loads (packages/ctm/server/parts/57-pid-command.js) — the earliest point the relay can be
 * draining with sessions not yet in the map. Idempotent enough for one boot: a second call re-anchors
 * the ceiling, which only a re-entrant boot would do.
 */
function markBootRestoreStarted() {
  _bootAtMs = _now();
}

/**
 * The restore head finished — all startup_tasks classified and every adopt attempted. Called
 * once per boot, where `[restore] head timings` is logged.
 */
function markBootRestoreHeadDone() {
  _headDone = true;
}

/**
 * Test-only: re-anchor the window to the injected clock and forget the head report. `started:false`
 * puts the module back in the "no boot here" state (settled); the default re-opens the window at the
 * clock's current instant. One test file cannot leak boot state into the next.
 * @param {{now?:Function, started?:boolean}} [options] `now` is the clock to read from here on;
 *   omitted = real Date.now. `started` defaults to true (open a fresh window).
 */
function _resetForTest({ now, started = true } = {}) {
  _now = typeof now === 'function' ? now : () => Date.now();
  _headDone = false;
  _bootAtMs = started ? _now() : null;
}

module.exports = {
  BOOT_RESTORE_SETTLE_MAX_MS,
  bootRestoreSettled,
  markBootRestoreStarted,
  markBootRestoreHeadDone,
  _resetForTest,
};

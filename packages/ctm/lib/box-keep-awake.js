'use strict';

// The
// BOX holds its own power assertion so the box Mac stops idle-sleeping while a hub is attached
// (451 sleeps on, each freezing remote typing for seconds).
//
//   A darwin CTM that is its machine's REAL install (`isPrimaryInstance()`) and has seen at
//        least one `hub-bridge-hello` holds exactly one `/usr/bin/caffeinate -s -w <ctm pid>`.
//        The HUB holds the same assertion too, on its first box CONTROL-link hello — one latch per
//        process, whichever side asked first (`noteBoxLinked()`). Without that, the hub slept for
// minutes at a time on AC and every box lost it for each stretch. Still no hello, no
// assertion: a never-paired install holds nothing and there is no timer and no polling.
//        (Dev instances are excluded by
//        `isPrimaryInstance()` itself — lib/ctm-boot-lifecycle.js is false under NODE_TEST_CONTEXT /
//        DEV_CTM_PORT, so a test or dev run can NEVER spawn a real caffeinate.)
//   Latched for the process lifetime: a hub disconnect does NOT release it (a sleeping box
//        cannot accept the hub's re-dial), and there is no timer and no polling.
//        `-w <pid>` releases it when CTM exits; if the child dies early, the next hello respawns.
//   `-s` only (PreventSystemSleep, valid on AC): on battery the Mac idle-sleeps as before.
//   Kill switches, both '0' disables, both default ON in source: `CTM_BOX_KEEP_AWAKE` governs
//        the box's `noteHubLinked()` only; `CTM_HUB_KEEP_AWAKE` governs the hub's `noteBoxLinked()`
//        only. Neither side can disarm the other.
//
// Best-effort by construction: nothing here throws into the caller, and every failure is REPORTED
// as one `[box-keep-awake] …` line (lib/hub-bridge-box.js wraps the call in a try/catch too).

const { spawn: _spawn } = require('node:child_process');
const { platformCapabilities } = require('@memda/shared/platform/capabilities.js');
const { isPrimaryInstance } = require('./ctm-boot-lifecycle');

const CAFFEINATE_PATH = '/usr/bin/caffeinate';

function _defaultDeps() {
  return {
    platform: process.platform,
    env: process.env,
    pid: process.pid,
    isPrimaryInstance: () => isPrimaryInstance({ env: process.env }),
    spawn: _spawn,
    log: (line) => console.log(line),
  };
}

let _deps = _defaultDeps();
let _child = null; // the live caffeinate ChildProcess, or null
let _spawnCount = 0; // for status() / tests
// The role of the `_hold()` call that
// spawned the LIVE child — 'box' | 'hub' | null (null whenever no child is held). Read-only; the
// latch logic itself is unchanged.
let _role = null;

/** Tests only. Replaces deps (merged over the defaults); resets state. */
function configure(deps = {}) {
  _deps = { ..._defaultDeps(), ...(deps || {}) };
  _child = null;
  _spawnCount = 0;
  _role = null;
}

/**
 * One latch shared by BOTH roles. Idempotent; called on every hello of its side. Never
 * throws.
 *
 * @param {'box'|'hub'} role
 * @param {string} flag the env flag that governs THIS role only
 * @returns {{ held: boolean, reason: 'held'|'spawned'|'disabled'|'not-darwin'|'not-primary'|'spawn-failed' }}
 */
function _hold(role, flag) {
  if (String(_deps.env[flag] == null ? '' : _deps.env[flag]) === '0') return { held: false, reason: 'disabled' };
  // The capability table is the gate (win32: keepAwake false -> this is a no-op,
  // never a spawn of a missing program). The darwin test stays BECAUSE the assertion held here is
  // `/usr/bin/caffeinate`, which exists only on darwin; the linux keep-awake path is
  // lib/platform-service.js's systemd-inhibit plan, not this latch.
  if (_deps.platform !== 'darwin' || !platformCapabilities({ platform: _deps.platform }).keepAwake) {
    return { held: false, reason: 'not-darwin' };
  }
  if (!_deps.isPrimaryInstance()) return { held: false, reason: 'not-primary' };
  // A live child is the whole latch — repeated hellos never spawn a second one, and the side
  // that asked first owns it until the process exits (the role is in the log line, not the latch).
  if (_child && _child.exitCode === null && !_child.killed) return { held: true, reason: 'held' };
  try {
    const child = _deps.spawn(CAFFEINATE_PATH, ['-s', '-w', String(_deps.pid)], { stdio: 'ignore', detached: false });
    child.on('exit', (code, signal) => {
      if (_child === child) { _child = null; _role = null; } // The next note respawns
      _deps.log(`[box-keep-awake] caffeinate exited code=${code} signal=${signal || ''}`);
    });
    child.on('error', (err) => {
      if (_child === child) { _child = null; _role = null; }
      _deps.log(`[box-keep-awake] caffeinate error: ${err && err.message}`); // REPORT disposition
    });
    child.unref(); // never keeps CTM's event loop alive
    _child = child;
    _role = role; // Record WHICH role's hold owns the live child
    _spawnCount += 1;
    _deps.log(`[box-keep-awake] holding PreventSystemSleep (AC only) via caffeinate pid=${child.pid} for ctm pid=${_deps.pid} (role=${role})`);
    return { held: true, reason: 'spawned' };
  } catch (err) {
    _deps.log(`[box-keep-awake] spawn failed: ${err && err.message}`); // REPORT disposition
    return { held: false, reason: 'spawn-failed' };
  }
}

/** The BOX side: the hub announced itself on a `hub-bridge-hello`. */
function noteHubLinked() {
  return _hold('box', 'CTM_BOX_KEEP_AWAKE');
}

/** The HUB side: this hub completed a box CONTROL-link hello. */
function noteBoxLinked() {
  return _hold('hub', 'CTM_HUB_KEEP_AWAKE');
}

/** @returns {{ held: boolean, pid: number|null, spawnCount: number }} */
function status() {
  const held = !!(_child && _child.exitCode === null && !_child.killed);
  return { held, pid: held ? _child.pid : null, spawnCount: _spawnCount };
}

/**
 * The read-only keep-awake STATE the
 * `hostSleep24h` diagnostics block serves — `{ role: 'hub'|'box'|null, held, pid }`, where `role` is
 * the `_hold()` role that spawned the LIVE child and is null whenever nothing is held. No behaviour
 * change: this only reads the latch `status()` already reads.
 */
function state() {
  const held = !!(_child && _child.exitCode === null && !_child.killed);
  return { role: held ? _role : null, held, pid: held ? _child.pid : null };
}

module.exports = { noteHubLinked, noteBoxLinked, status, state, configure, CAFFEINATE_PATH };

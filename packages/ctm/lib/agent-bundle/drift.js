'use strict';

// The PURE
// bundle-drift rules. No fs, no db, no net — the process argv arrives as a string (or an argv
// array), the store's answer arrives as an already-resolved tree hash, and a session arrives as a
// plain view object. Everything the reconciler needs to decide is decidable here, which is why the
// whole decision surface is unit-testable without a server.
//
// The contract: `applied` is the tree hex the RUNNING process was spawned with — null when it
// was spawned with none, the string 'unknown' when the process could not be read. `expected` is what
// `store.resolveSpawnBundle(dataDir, sessionId)` answers right now, as hex (null when the box has no
// hub tree). Drift is `expected !== null && applied !== expected`; 'unknown' is NEVER drift, because
// an unreadable process is not evidence that the process is wrong.

/** At most this many relaunch attempts per (session, expected tree) pair. */
const DRIFT_MAX_ATTEMPTS = 2;

// The spawn's own shape: `--add-dir <...>/trees/<64 hex>/claude`, followed by whitespace or the end
// of the line. Anchored on the literal `--add-dir` so a `/trees/<hex>/claude` path that appears in
// some OTHER token (a cwd, a log line, a `--settings` value) is not mistaken for the bundle.
const ADD_DIR_TREE_RE = /--add-dir (\S+?)\/trees\/([0-9a-f]{64})\/claude(?=\s|$)/;

/**
 * Group 2 of the `--add-dir <dir>/trees/<hex>/claude` token in an argv (array) or a `ps` line
 * (string), or null when the spawn carried no bundle. A `ps -o args=` line is the argv joined by
 * single spaces, so both forms are read the same way.
 *
 * @param {string[]|string|null|undefined} argvOrLine
 * @returns {string|null} 64 lowercase hex characters
 */
function treeHashFromArgv(argvOrLine) {
  const line = Array.isArray(argvOrLine)
    ? argvOrLine.map((value) => String(value == null ? '' : value)).join(' ')
    : String(argvOrLine == null ? '' : argvOrLine);
  if (!line) return null;
  const match = ADD_DIR_TREE_RE.exec(line);
  return match ? match[2] : null;
}

/**
 * The hex of `'sha256:<hex>'` or a bare `'<hex>'`; null for anything else (including null,
 * undefined and the 'unknown' sentinel, which is not a tree).
 *
 * @param {string|null|undefined} treeHash
 * @returns {string|null}
 */
function treeHex(treeHash) {
  if (typeof treeHash !== 'string') return null;
  const value = treeHash.trim();
  if (/^sha256:[0-9a-f]{64}$/.test(value)) return value.slice('sha256:'.length);
  if (/^[0-9a-f]{64}$/.test(value)) return value;
  return null;
}

/**
 * Does the RUNNING process need to be respawned to carry the tree the box expects now?
 *
 *   (null, X)      -> no-bundle   the process was spawned before a tree existed (deepseek)
 *   (X, Y≠X)       -> stale       the hub pushed a different tree
 *   (X, X)         -> none
 *   (*, null)      -> none        the box has no hub tree: never force a relaunch onto nothing
 *   ('unknown', X) -> unknown-applied, drift:false
 *
 * @returns {{drift: boolean, case: 'none'|'no-bundle'|'stale'|'unknown-applied'}}
 */
function computeDrift({ applied = null, expected = null } = {}) {
  if (expected === null || expected === undefined) return { drift: false, case: 'none' };
  if (applied === 'unknown') return { drift: false, case: 'unknown-applied' };
  if (applied === null || applied === undefined) return { drift: true, case: 'no-bundle' };
  if (applied === expected) return { drift: false, case: 'none' };
  return { drift: true, case: 'stale' };
}

/**
 * The manual-park gate (`evaluateManualPark`, so an unattended relaunch is exactly as
 * acceptable as a park the user's own model switch performs) PLUS three drift-only refusals:
 *
 *   - `composer-unknown`: manual park treats an unreadable composer as "no draft" because a user
 *     asked. Nobody asked here, so an unreadable composer protects (the opposite of that treatment).
 *   - `waiting-input`: manual park also rewrites `waiting_input`/`resuming` to `idle` (the user who
 *     asked their own model switch is present to answer). An unattended relaunch would kill a turn
 *     that is waiting for input, so the drift gate keeps the protection the raw gate carries.
 *   - `input-in-flight`: a remote submission is mid-delivery (`_remoteTerminalSubmissionInFlight`).
 *   - `transition`: a deferred restore or a lead-model transition is already in flight.
 *   - `create-in-flight`: a new-session create is in flight on this box
 *     (`host.createInFlight`: lib/session-create/prepared.js `inflightCreateCount() > 0`). Relaunching
 *     while a create is in flight would park and cold-relaunch a live session mid-create, so the
 *     relaunch waits until no create is in progress (not the
 *     120 s restart lease, which outlives the create).
 *
 * Three busy-truth
 * refusals to the same gate, because `evaluateManualPark` deliberately runs with busy truth OFF
 * (`busyTruth:false` disables cpu-active and pty-output there — correct for a park the user's own
 * model switch asked for, wrong for an unattended one):
 *
 *   - `provider-turn-open`: the provider turn is still in flight (`view.providerTurnOpen`, the
 *     ledger's `providerTurnView`). A ready-composer sighting may close the DISPLAY turn; it may not
 *     authorize ending the process, which is how a park can end a session mid-turn.
 *   - `agent-output`: agent output within `config.parkOutputQuietMs` (60 s in source).
 *   - `cpu-active`: `view.cpuPct >= config.parkCpuActivePct` (5 % in source, 0 disables, as in
 *     `evaluatePark`).
 *
 * The names are drift-local (`agent-output`, not the park sweep's `pty-output`) so a deferred
 * diagnostic names which gate refused.
 *
 * A refusal DEFERS the relaunch (the caller records `drift-pending` and retries on the next sweep);
 * it never force-parks.
 *
 * @returns {{ok: boolean, protections: string[]}} the protection names
 */
function evaluateDriftRelaunch(session, host, config, { evaluateManualPark } = {}) {
  if (typeof evaluateManualPark !== 'function') throw new TypeError('evaluateDriftRelaunch requires evaluateManualPark');
  // `isActiveTab` / `isMru` are already dropped by evaluateManualPark's own view transform;
  // `pinned` is NOT — it refuses there (tests/session-lifecycle.test.js:385) because a lifecycle pin
  // is the user telling CTM not to RECLAIM the session's memory. A drift relaunch reclaims nothing:
  // it respawns the same tab onto the tree the box already owes it, so pinning must not strand a
  // session without skills. Cleared here rather than in evaluateManualPark (whose other callers rely
  // on the refusal).
  const base = evaluateManualPark({ ...session, pinned: false }, host, config) || { protections: [] };
  const protections = Array.isArray(base.protections) ? base.protections.slice() : [];
  // The automatic drift relaunch NEVER parks the tab the user is looking at. The two
  // refusals read the RAW caller view — `evaluateManualPark` above zeroes `isActiveTab`/`isMru` inside
  // its own view transform (lib/session-lifecycle.js), which is exactly why this could not be expressed
  // as a row in the relaunch policy table: by the time the table ran, `isActiveTab` was already false.
  // A deferral here is not a park attempt (the caller records `drift-pending` and retries next sweep),
  // so looking at a tab never consumes its relaunch budget. `driftDeferForeground !== false`
  // keeps this ON when the config reader has not grown the key yet; CTM_DRIFT_DEFER_FOREGROUND=0 is
  // today's decision.
  const now = Number(host?.now) || Date.now();
  if (config?.driftDeferForeground !== false) {
    if (session?.isActiveTab === true && !protections.includes('active-tab')) protections.push('active-tab');
    if (!protections.includes('recent-focus') && Number(session?.lastFocusedAt) > now - (Number(config?.capMruFloorMs) || 300_000)) {
      protections.push('recent-focus');
    }
  }
  if (session?.liveStatus === 'waiting_input' || session?.liveStatus === 'resuming') protections.push('waiting-input');
  if (session?.composerDraft === 'unknown' && !protections.includes('composer-unknown')) protections.push('composer-unknown');
  if (session?._remoteTerminalSubmissionInFlight) protections.push('input-in-flight');
  if (session?._restoreDeferred === true || session?._activationStartPromise) protections.push('transition');
  if (host?.createInFlight === true) protections.push('create-in-flight');
  // The busy truth evaluateManualPark turns off, re-read here so an unattended relaunch is never
  // more willing to cut a working turn than the automatic sweep is.
  if (session?.providerTurnOpen === true && !protections.includes('provider-turn-open')) protections.push('provider-turn-open');
  const quietMs = Math.max(1_000, Number(config?.parkOutputQuietMs) || 60_000);
  if (Number(session?.lastPtyOutputAt) > now - quietMs && !protections.includes('agent-output')) protections.push('agent-output');
  const cpuFloor = Number(config?.parkCpuActivePct) || 0; // 0 disables, as in evaluatePark
  if (cpuFloor > 0 && Number(session?.cpuPct) >= cpuFloor && !protections.includes('cpu-active')) protections.push('cpu-active');
  return { ok: protections.length === 0, protections };
}

module.exports = {
  DRIFT_MAX_ATTEMPTS,
  treeHashFromArgv,
  treeHex,
  computeDrift,
  evaluateDriftRelaunch,
};

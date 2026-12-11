'use strict';

// On Linux, the Memda daemon must
// leave ctm.service's cgroup or a CTM restart reaps it (systemd.kill(5): KillMode=control-group kills
// every process left in the unit's cgroup on unit stop). The model proxy and the MCP gateway already
// move into a transient scope (lib/systemd-scope.js `moveToOwnScope`).
//
// The DAEMON does its own move, not the supervisor, and it does it BEFORE it forks anything:
//   * the supervisor's job is size-frozen (packages/ctm/lib/memda-supervisor.js), so a move
//     there is a freeze increase; and
//   * a move issued by the supervisor AFTER the spawn races the daemon's OWN forks — a child forked
//     before the move lands is still in ctm.service's cgroup, so the restart reaps it.
// Moving itself, awaited, at the top of the boot path closes both: nothing is forked before the move
// resolves, so every later fork/Worker inherits the daemon's own scope.
//
// Under systemd the daemon inherits INVOCATION_ID from CTM — the supervisor spawns it with
// `{ ...process.env, ... }` (lib/memda-supervisor.js childEnv) and deletes only CTM_PROCESS_ROLE — so
// scopeMoveEnabled() is true there and false on macOS / a bare dev shell, where a detached daemon
// already has its own process group.
//
// `stop`/`killAll` in the supervisor still signal by pid (a scope is transparent to kill), and CTM boot
// adoption by build hash (packages/ctm/lib/memda-build-identity.js) is untouched.

const systemdScope = require('@memda/ctm/lib/systemd-scope');

/**
 * Move THIS process into its own transient systemd scope before it forks anything. Never throws.
 * @returns {Promise<{moved: boolean, unit: string|null, reason: string|null, ms: number}>}
 *   The `moveToOwnScope` result, or `{ moved:false, unit:null, reason:'not-systemd', ms:0 }` when
 *   `scopeMoveEnabled()` is false (off systemd / the CTM_HOST_OWN_SCOPE flag is off).
 */
async function moveSelfToOwnScope({
  pid = process.pid, label = 'memda', platform = process.platform, env = process.env,
  moveToOwnScope = systemdScope.moveToOwnScope, scopeMoveEnabled = systemdScope.scopeMoveEnabled, log = console,
} = {}) {
  try {
    // Off systemd there is nothing to move: a detached daemon already survives its parent's death
    // (own process group). Silent — this is the normal macOS/dev-shell path, not a failure.
    if (!scopeMoveEnabled({ platform, env })) return { moved: false, unit: null, reason: 'not-systemd', ms: 0 };
    const result = await moveToOwnScope(pid, { label });
    if (result && result.moved) {
      log.log(`[memda] self scope pid=${pid} unit=${result.unit}`);
    } else if (!result || (result.reason !== 'not-systemd' && result.reason !== 'disabled')) {
      log.warn(`[memda] self scope move failed pid=${pid} reason=${(result && result.reason) || 'unknown'}`);
    }
    return result;
  } catch (err) {
    // REPORT: `moveToOwnScope` is documented never to throw/reject (lib/systemd-scope.js:57-90); this
    // tail exists so an injected or future implementation cannot surface as an unhandled rejection and so
    // a failed move is one logged line rather than a lost daemon. Never fatal — the daemon boots either way.
    const reason = `error: ${String((err && err.message) || err).slice(0, 200)}`;
    log.warn(`[memda] self scope move failed pid=${pid} reason=${reason}`);
    return { moved: false, unit: null, reason, ms: 0 };
  }
}

module.exports = { moveSelfToOwnScope };

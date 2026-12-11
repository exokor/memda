'use strict';

// Session hosts survive a systemd CTM restart. Under ctm.service (KillMode=control-group) a `detached: true` child is still in the
// unit's cgroup and is reaped when the unit stops. tmux/podman fix this by moving the child into its own
// transient .scope right after fork (StartTransientUnit with PIDs). We issue the same call through busctl
// (no Node D-Bus binding is installed) with an argv array -- no shell.

const { execFile } = require('./process-launch');
const { registerFlag, boolFlag, createEnvFlags } = require('./env-flags');
// The systemd predicate and the survival proof
// now live in lib/restart-survival.js. The dependency is deliberately ONE-WAY (this module -> that one):
// restart-survival must not require this module back, or lib/** would gain a require() cycle that
// tools/dependency-lint.js refuses. isSystemdService is re-exported below so lib/fleet-update.js and the
// existing tests keep importing it from here.
const { isSystemdService, hostSurvivalEvidence } = require('./restart-survival');

registerFlag('CTM_HOST_OWN_SCOPE', {
  kind: 'bool',
  default: true,
  desc: 'On a systemd service host, move each session-host/pool/proxy process into its own transient scope so a CTM restart does not reap it.',
  expires: null,
});

// The process-wide singleton reads process.env; a caller-injected env (tests) gets a throwaway reader.
function _ownScopeFlag(env) {
  if (env === process.env || !env) return boolFlag('CTM_HOST_OWN_SCOPE', true);
  return createEnvFlags({ env, warn: () => {} }).boolFlag('CTM_HOST_OWN_SCOPE', true);
}

const SCOPE_MOVE_TIMEOUT_MS = 5000; // busctl is a local bus call; the probe measured 6 ms
const SCOPE_PREFIX = 'ctm-host-'; // unit = `${SCOPE_PREFIX}${sanitize(label)}-${pid}.scope`

/** True iff the scope move is enabled: a systemd service and CTM_HOST_OWN_SCOPE not explicitly falsy. */
function scopeMoveEnabled({ platform = process.platform, env = process.env } = {}) {
  return isSystemdService({ platform, env }) && _ownScopeFlag(env);
}

function _sanitizeLabel(label) {
  const cleaned = String(label || 'host').replace(/[^A-Za-z0-9_.:-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return cleaned || 'host';
}

function _scopeArgv(unit, pid, label) {
  return ['--user', 'call', 'org.freedesktop.systemd1', '/org/freedesktop/systemd1',
    'org.freedesktop.systemd1.Manager', 'StartTransientUnit', 'ssa(sv)a(sa(sv))',
    unit, 'fail', '3', 'PIDs', 'au', '1', String(pid), 'CollectMode', 's', 'inactive-or-failed',
    'Description', 's', `CTM survivor: ${label}`, '0'];
}

/**
 * Move `pid` into a new transient user scope. Never throws.
 * @returns {Promise<{ moved: boolean, unit: string|null, reason: string|null, ms: number }>}
 *   reason: 'disabled' | 'not-systemd' | 'bad-pid' | 'timeout' | `exit-${code}: ${stderr}` | 'ENOENT' | `error: ...`
 */
async function moveToOwnScope(pid, {
  label = 'host', platform = process.platform, env = process.env,
  execFileImpl = execFile, timeoutMs = SCOPE_MOVE_TIMEOUT_MS,
} = {}) {
  const started = Date.now();
  const fail = (reason) => ({ moved: false, unit: null, reason, ms: Date.now() - started });
  try {
    if (!isSystemdService({ platform, env })) return fail('not-systemd');
    if (!_ownScopeFlag(env)) return fail('disabled');
    const n = Number(pid);
    if (!Number.isInteger(n) || n <= 1) return fail('bad-pid');
    const safeLabel = _sanitizeLabel(label);
    const unit = `${SCOPE_PREFIX}${safeLabel}-${n}.scope`;
    return await new Promise((resolve) => {
      let settled = false;
      const done = (r) => { if (!settled) { settled = true; resolve(r); } };
      try {
        execFileImpl('busctl', _scopeArgv(unit, n, safeLabel), { timeout: timeoutMs }, (error, _stdout, stderr) => {
          if (!error) return done({ moved: true, unit, reason: null, ms: Date.now() - started });
          if (error.code === 'ENOENT') return done(fail('ENOENT'));
          if (error.killed || error.signal === 'SIGTERM' || error.code === 'ETIMEDOUT') return done(fail('timeout'));
          if (Number.isInteger(error.code)) return done(fail(`exit-${error.code}: ${String(stderr || error.message || '').trim().slice(0, 200)}`));
          return done(fail(`error: ${String(error.message || error).slice(0, 200)}`));
        });
      } catch (err) {
        // HANDLE: a synchronous spawn failure is classified like an async one; the caller reports it.
        done(fail(err && err.code === 'ENOENT' ? 'ENOENT' : `error: ${String(err && err.message || err).slice(0, 200)}`));
      }
    });
  } catch (err) {
    // HANDLE: moveToOwnScope never throws; the classified reason is REPORTED by the caller.
    return fail(`error: ${String(err && err.message || err).slice(0, 200)}`);
  }
}

/**
 * Synchronous truth for the restart guard. A thin wrapper over lib/restart-survival.js's
 * hostSurvivalEvidence -- the kernel read moved there, and the off-systemd constant `true` is gone.
 * Off systemd survival is proven from the host's process group, and an unprimed cache reads
 * unproven (held) rather than proven. Options pass straight through (platform, env, readFileSync,
 * pgidCache, selfPgid).
 */
function pidSurvivesServiceStop(pid, opts = {}) {
  return hostSurvivalEvidence(pid, opts).proven;
}

module.exports = { isSystemdService, scopeMoveEnabled, moveToOwnScope, pidSurvivesServiceStop, SCOPE_MOVE_TIMEOUT_MS, SCOPE_PREFIX };

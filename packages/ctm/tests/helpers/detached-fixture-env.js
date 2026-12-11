'use strict';

// Shared by every fixture that intentionally DETACHES a child which has to outlive its spawner:
// the landing fixtures that drive the real `land` CLI
// (tests-integration/landing-queue.test.js, landing-queue-abuse.test.js, landing-ref-guard.test.js)
// and the host-lifecycle fixtures whose session host spawns a handoff successor
// (tests-integration/host-socket-protocol.test.js).
//
// `land submit` starts its runner as a DETACHED child and exits at once, and
// lib/host-handoff.js#spawnSuccessorHost
// spawns the handoff successor the same way (`detached: true`), so the child is re-parented the
// moment its spawner exits. `tests/env-guard.js` -- the herd-preventing watchdog preloaded into
// every test child -- reads exactly that as an orphan: its interval check exits 75 within ~2 s, and
// its START-UP check (tools/lib-test-parent-watchdog.js#orphanedAtStart) exits 75 BEFORE the child can
// reach any of its work. Either way no runner ever takes the job -- it stays `queued` and the case
// times out -- and a handoff successor never binds its control socket.
//
// So a detached child gets no env-guard preload at all. The network guard and the exit tripwire are
// DIFFERENT preloads, composed by tools/lib-test-env.js, and stay exactly as they are: this drops one
// `--require` token, never the preload list, and never any unrelated flag. A handoff successor
// inherits its spawner's environment verbatim (lib/host-handoff.js passes `env: process.env`), so
// the fixture host its spawner starts is the boundary that has to carry the filtered NODE_OPTIONS.
//
// NODE_OPTIONS is a single whitespace-separated string and Node accepts both `--require=<file>` and
// `--require <file>` (and `-r`). Dropping only the inline form would leave a bare `--require`
// pointing at the NEXT token -- a real dangling flag -- so the flag is only removed together with
// its own path token, and the path is compared resolved, the same normalizing comparison
// tests/helpers/hang-threadpool.js uses for its own preload.

const path = require('node:path');

// The env-guard path comes from the module that composes NODE_OPTIONS for test children, not from a
// copy here: a strip keyed on anything else could silently stop matching the preload it targets.
const { CTM_ENV_GUARD_PATH, ENV_GUARD_METADATA_ENV_KEY } = require('../../../../tools/lib-test-env');

// The path this process has to drop, in order: an explicit argument, then the path the RUNNER
// published into this child's own env, then this module's own composed path. The published value is
// what makes the check layout-independent: it names the preload the runner actually appended, in
// whatever checkout the runner lives in. This tree and the runner's tools tree may lay the
// package out differently, so a path composed HERE and the path in this child's
// NODE_OPTIONS (composed by the tools tree's lib-test-env.js) name two different files, and neither
// a resolved comparison nor a repo-relative tail against the local spelling can match.
function resolveEnvGuardPath(env, envGuardPath) {
  if (envGuardPath) return path.resolve(envGuardPath);
  const published = env ? env[ENV_GUARD_METADATA_ENV_KEY] : '';
  if (typeof published === 'string' && published.trim()) return path.resolve(published.trim());
  return path.resolve(CTM_ENV_GUARD_PATH);
}

// Two spellings of "this is the env-guard preload" are accepted, both derived from the resolved
// target so neither can drift: the resolved absolute path (what tools/lib-test-env.js writes) and, for
// a relative spelling (which no process can resolve reliably: a test child runs in its own run
// root), the repo-relative tail the reviewed landing-queue fixture matched on. An absolute path is
// compared exactly, so a same-named file under another root is never stripped by accident. One
// specific file, one specific preload: the network guard and the exit tripwire have different tails
// and cannot match.
function isEnvGuardPath(candidate, target) {
  if (!candidate) return false;
  const raw = String(candidate);
  if (path.resolve(raw) === target) return true;
  if (path.isAbsolute(raw)) return false;
  const tail = target.split(path.sep).filter(Boolean).slice(-3).join('/');
  const normalized = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  return tail !== '' && (normalized === tail || normalized.endsWith(`/${tail}`));
}

// NODE_OPTIONS with the env-guard preload removed; every other token is kept verbatim, in order.
function stripEnvGuardPreload(nodeOptions, envGuardPath = CTM_ENV_GUARD_PATH) {
  const target = path.resolve(envGuardPath);
  const tokens = String(nodeOptions || '').trim().split(/\s+/).filter(Boolean);
  const kept = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const inline = /^(?:--require|-r)=(.+)$/.exec(token);
    if (inline) {
      if (isEnvGuardPath(inline[1], target)) continue;
    } else if (token === '--require' || token === '-r') {
      if (isEnvGuardPath(tokens[i + 1], target)) {
        i += 1; // drop the flag AND its own path token
        continue;
      }
    }
    kept.push(token);
  }
  return kept.join(' ');
}

// A detached fixture child's NODE_OPTIONS: this process's, minus that one preload.
function detachedFixtureNodeOptions(env = process.env, envGuardPath) {
  return stripEnvGuardPreload(env.NODE_OPTIONS, resolveEnvGuardPath(env, envGuardPath));
}

module.exports = { stripEnvGuardPreload, detachedFixtureNodeOptions };

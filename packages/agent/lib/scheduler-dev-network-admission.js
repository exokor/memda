'use strict';

// Dev hermeticity: the scheduler's
// one-time networkClass admission gate, lifted out of lib/scheduler.js (a frozen
// 2377-line module) into a cohesive helper so that module shrinks.
//
// The gate is pure with respect to the Scheduler: the caller injects the job map,
// the pause function, the log sink, the network-mode env, and the two ALREADY-READ
// flag values (the enforcement opt-out and the isolated-dev marker), so the decision
// is exercisable without a running scheduler. THIS MODULE never reads or names a
// CTM/MEMDA environment flag: the raw process.env reads stay at their production
// surface in lib/scheduler.js (the flag read-site ratchet and the flag-ownership
// registry both key off them there) and arrive here as scalars. An omitted scalar
// keeps the conservative default: the gate still runs (no opt-out) and an isolated-dev
// admission is impossible.

const { createExternalNetworkPolicy } = require('@memda/shared/network/external-network-guard');

/**
 * Defensive copy of the optional `devNetworkJobNames` list: exact job-name
 * strings, in order, with NO normalization -- a name is matched exactly or not at
 * all (no trim, no case folding). A list that is not an array (absent, null, a
 * string, an object) admits nothing, and a malformed entry is ignored rather than
 * coerced, so a malformed list can never widen the gate.
 *
 * @param {unknown} raw
 * @returns {string[]}
 */
function normalizeDevNetworkJobNames(raw) {
  if (!Array.isArray(raw)) return [];
  const names = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || entry === '') continue;
    names.push(entry);
  }
  return names;
}

/**
 * Dev hermeticity. When the process is running under CTM_NETWORK_MODE=local-only
 * (dev.sh's default), a dev Memda must not quietly behave exactly like primary -- 26+
 * scheduler jobs make real LLM calls or route through providers that MAY hit the
 * network. Pause every non-'local' job once at start() (not per-tick -- the mode is
 * fixed for the process lifetime, so a one-time admission gate is simplest and
 * cheapest) and emit exactly one boot line naming what was skipped so a dev session
 * shows this rather than papering over reduced coverage. The same background-job
 * boundary applies to an isolated dev instance in allowlist/audit mode. `--live-network`
 * exists so an explicit foreground provider test can connect; it must not silently
 * restart every background LLM/external job. Primary is unaffected because the
 * caller's isolated-dev marker is unset. The caller's opt-out flag (read only in
 * lib/scheduler.js) disables the whole gate.
 *
 * An isolated dev pair may admit a genuine default scheduled capture job
 * for qualification. The exception is deliberately narrow -- the caller's isolated-dev
 * marker is set AND policy mode is allowlist/audit AND an explicitly declared
 * networkClass === 'llm' AND the exact job name AND the descriptor already enabled.
 * A class that was never
 * declared, or that was rejected as invalid and normalized to 'llm' by register(),
 * is NOT a declaration: it stays paused even when named. Local-only mode stays
 * closed; external-class and undeclared/invalid-class jobs stay paused even when
 * named; local-class jobs are untouched (they were never gated, so they are neither
 * paused nor admitted); a job that is already disabled is never enabled. No global
 * enforcement opt-out is reused (it would also start unrelated external jobs), and no
 * model/interval/dependency is changed: the admitted job is left exactly as registered
 * and runs on the normal start()+tick path.
 *
 * @param {Object} params
 * @param {Map<string, {descriptor: Object, declaredLlmClass: boolean}>} params.jobs - the
 *   scheduler's live job map; `declaredLlmClass` is the RAW registration-time class
 *   (Scheduler.register() sets it before normalizing an absent/invalid class to 'llm')
 * @param {(name: string) => void} params.pause - pauses one job (descriptor.enabled = false)
 * @param {(line: string) => void} [params.log] - one-line boot logger
 * @param {Object} [params.env] - environment the network MODE policy is built from
 *   (its parsing lives inside the shared guard); no named flag is read through it here
 * @param {string|undefined} [params.networkClassEnforce] - the caller's raw enforcement
 *   opt-out value; only '0' disables the gate, and `undefined` (no caller value) does not
 * @param {string|undefined} [params.devInstance] - the caller's raw isolated-dev marker;
 *   only '1' can ever permit an admission, and `undefined` permits none
 * @param {unknown} [params.devNetworkJobNames] - the named-job admission list
 * @returns {{mode: string|null, scope: string|null, skipped: string[], admitted: string[]}}
 */
function applyDevNetworkAdmission({
  jobs,
  pause,
  log = (line) => console.log(line),
  env = process.env,
  networkClassEnforce,
  devInstance,
  devNetworkJobNames = [],
}) {
  const result = { mode: null, scope: null, skipped: [], admitted: [] };
  if (networkClassEnforce === '0') return result;
  let policy;
  try {
    policy = createExternalNetworkPolicy(env);
  } catch {
    return result;
  }
  if (!policy) return result;
  result.mode = policy.mode;
  const localOnly = policy.mode === 'local-only';
  const isolatedDevNetwork = devInstance === '1'
    && (policy.mode === 'allowlist' || policy.mode === 'audit');
  if (!localOnly && !isolatedDevNetwork) return result;
  result.scope = localOnly ? 'local-only' : 'dev-network';
  // Only an isolated dev pair admits anything, so local-only mode and primary both
  // keep the unconditional pause and never even build the admission set.
  const admittedNames = isolatedDevNetwork
    ? new Set(normalizeDevNetworkJobNames(devNetworkJobNames))
    : null;
  for (const [name, job] of jobs) {
    if (job.descriptor.networkClass === 'local') continue;
    if (job.descriptor.enabled === false) continue;
    if (admittedNames
      && job.declaredLlmClass === true
      && job.descriptor.networkClass === 'llm'
      && admittedNames.has(name)) {
      result.admitted.push(name);
      continue;
    }
    pause(name);
    result.skipped.push(name);
  }
  if (result.skipped.length > 0) {
    log(`[scheduler] ${result.scope}: skipped ${result.skipped.length} network jobs (${result.skipped.join(', ')})`);
  }
  if (result.admitted.length > 0) {
    log(`[scheduler] ${result.scope}: admitted ${result.admitted.length} named network jobs (${result.admitted.join(', ')})`);
  }
  return result;
}

module.exports = { applyDevNetworkAdmission, normalizeDevNetworkJobNames };

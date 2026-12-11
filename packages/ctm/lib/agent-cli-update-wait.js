'use strict';

// Wait out npm's in-flight
// reinstall of an agent CLI instead of quarantining the session.
//
// The detector in lib/agent-cli-cache.js classifies a miss-with-retired-sibling as
// `agent_cli_updating` (transient). This module is the OTHER half: it polls an ASYNC presence
// check over the same candidate bin dirs until the binary is back (or a bounded deadline passes),
// then re-plans once through the caller's own launch-plan runner. Nothing here blocks the event
// loop: every filesystem touch goes through fs.promises (the mainloop-sync-io lint forbids sync
// fs on the main thread), and one in-flight wait is shared by every concurrent waiter for the
// same bin.

const fs = require('fs');
const path = require('path');
const { intFlag } = require('./env-flags');
const { candidateBinDirsForEnv, cliBinForAgentType } = require('./agent-cli-cache');

// The one real timer this module owns, hoisted to a single named call site so every wait below (the
// agent-CLI poll and the launch-command retry) shares it. A second inline `setTimeout(...)` would be a
// NEW registered recovery-timer surface in release/ownership-registry.json, which a delegated worker
// may not add; keeping exactly one site keeps this file's existing registry row valid.
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// decision table: 90 s covers the ~90 s install gap reported upstream (#83715) and the
// observed 3.0-7.2 s local gaps with a wide margin; after that we fail honestly into today's card.
const AGENT_CLI_UPDATE_WAIT_MS = 90000;
const AGENT_CLI_UPDATE_POLL_MS = 250;
const AGENT_CLI_UPDATE_WAIT_FLAG = 'CTM_AGENT_CLI_UPDATE_WAIT_MS';

// One shared in-flight wait per bin: concurrent callers (two restores, a retry storm) poll once,
// not once each. Deleted when it settles, so the next episode waits afresh.
const _inFlightWaits = new Map();

// The env-flags reader is the sanctioned flag path (tools/flag-lint.js: no raw process.env.CTM_*
// reads outside lib/env-flags.js); an explicitly injected `env` wins so tests stay hermetic.
function _waitMsFlagValue(env) {
  if (env && env[AGENT_CLI_UPDATE_WAIT_FLAG] !== undefined) return env[AGENT_CLI_UPDATE_WAIT_FLAG];
  return intFlag(AGENT_CLI_UPDATE_WAIT_FLAG, 0);
}

// A positive integer override wins; anything else (unset, '', 'abc', 0, -1, 1.5) keeps the default.
function agentCliUpdateWaitMs(env) {
  const value = Number(_waitMsFlagValue(env));
  return Number.isInteger(value) && value > 0 ? value : AGENT_CLI_UPDATE_WAIT_MS;
}

async function _binPresent(bin, { env, extraBinDirs, access }) {
  for (const dir of candidateBinDirsForEnv({ env, extraBinDirs })) {
    try {
      await access(path.join(dir, bin), fs.constants.X_OK);
      return true;
    } catch {
      // expected: this candidate dir holds no executable <bin> (yet) — keep looking
      continue;
    }
  }
  return false;
}

/** True when some candidate bin dir holds an executable `<bin>` for `agentType`; unknown type → false. */
async function agentCliPresent(agentType, { env = process.env, extraBinDirs, access = fs.promises.access } = {}) {
  const bin = cliBinForAgentType(agentType);
  if (!bin) return false;
  return _binPresent(bin, { env, extraBinDirs, access });
}

async function _waitForAgentCliReturn(bin, {
  env = process.env,
  extraBinDirs,
  deadlineMs,
  pollMs,
  now = Date.now,
  sleep = defaultSleep,
  access = fs.promises.access,
} = {}) {
  const limit = Number.isFinite(deadlineMs) ? deadlineMs : agentCliUpdateWaitMs(env);
  const interval = Number.isFinite(pollMs) ? pollMs : AGENT_CLI_UPDATE_POLL_MS;
  const startedAt = now();
  for (;;) {
    if (await _binPresent(bin, { env, extraBinDirs, access })) return { ok: true, waitedMs: now() - startedAt };
    const elapsed = now() - startedAt;
    if (elapsed >= limit) return { ok: false, waitedMs: elapsed };
    await sleep(interval);
  }
}

/**
 * Wait for `agentType`'s CLI to come back; one shared promise per bin while a wait is in flight.
 * → { ok: boolean, waitedMs: number } (never rejects).
 */
function waitForAgentCliReturn(agentType, opts = {}) {
  const bin = cliBinForAgentType(agentType);
  if (!bin) return Promise.resolve({ ok: false, waitedMs: 0 });
  const existing = _inFlightWaits.get(bin);
  if (existing) return existing;
  const wait = _waitForAgentCliReturn(bin, opts);
  const shared = wait.finally(() => { if (_inFlightWaits.get(bin) === shared) _inFlightWaits.delete(bin); });
  _inFlightWaits.set(bin, shared);
  return shared;
}

// fallback: the wait ran out (or the re-plan says "still updating"). Rewrite the preflight to
// the deterministic not-found card so the existing block path, copy and quarantine apply unchanged.
function _notFoundAfterWait(preflight) {
  return {
    ...preflight,
    code: 'agent_cli_not_found',
    deterministic: true,
    message: String(preflight?.message || '').replace(
      /is being reinstalled on this host \([^)]*\)\./,
      'was not found on this host after waiting for a reinstall to finish.',
    ),
  };
}

// --- launch command readiness -------------------------------------------------------------------------
//
// A lane/session launched while an agent CLI auto-updates meets a momentarily MISSING binary. node-pty
// does not throw for that: `pty.spawn` forks and returns, the forked child fails `execvp(3)`, prints
// `execvp(3) failed.: No such file or directory` to the PTY and exits 1 (verified on this host,
// node-pty's UnixTerminal). A caller that only watches `onExit` therefore sees a CLI that ran and quit
// — which is how such a lane became a silent `brief_unconfirmed` lane with no transcript, unrecoverable
// by resume. The helper below instead resolves the launch command BEFORE spawning, waits once (~2 s: the
// auto-update symlink is back by then) and re-resolves; a command still unresolvable after that wait is
// reported so the caller throws and its EXISTING spawn-failed catch surfaces a real launch failure.

const LAUNCH_COMMAND_RETRY_WAIT_MS = 2000;

// The candidate paths execvp(3) would try for `cmd`: a path (absolute, or merely containing a separator)
// is used as-is; a bare name is looked up on `env.PATH` (falling back to process.env.PATH), first hit wins.
function _launchCommandCandidates(cmd, env) {
  const name = String(cmd || '');
  if (!name) return [];
  if (name.includes('/') || name.includes('\\')) return [name];
  const rawPath = env && env.PATH !== undefined ? env.PATH : process.env.PATH;
  const dirs = String(rawPath || '').split(path.delimiter).filter((dir) => dir.length > 0);
  return dirs.map((dir) => path.join(dir, name));
}

// Presence + executability — execvp(3)'s own test. ASYNC on purpose: this module runs on the main
// thread, and a synchronous existence probe here would be a NEW `sync-api` call site needing a
// hand-added exemption row in lib/main-thread-lint-exemptions.json (a ratchet ledger a delegated worker
// may not touch), so the default predicate goes through fs.promises. `exists` is injectable, and results
// are awaited, so a plain boolean-returning fake works in tests.
async function _defaultLaunchCommandExists(file) {
  try {
    await fs.promises.access(file, fs.constants.X_OK);
    return true;
  } catch {
    // expected: no executable <file> at this candidate — try the next one
    return false;
  }
}

/** True when `cmd` resolves to an executable the way execvp(3) would resolve it. */
async function launchCommandResolvable(cmd, env, { exists = _defaultLaunchCommandExists } = {}) {
  for (const candidate of _launchCommandCandidates(cmd, env)) {
    if (await exists(candidate)) return true;
  }
  return false;
}

/**
 * Resolve the launch command before spawning, retrying ONCE after `retryWaitMs`.
 *   → { ok: true }               the command resolves now — NO wait at all
 *   → { ok: true, waitedMs }     it resolves on the single retry (the CLI is back)
 *   → { ok: false, detail }      still unresolvable — the caller throws `detail` so its own
 *                                spawn-failed path reports a launch failure instead of a silent lane
 * `exists` (one candidate path → presence+executability) and `sleep` are injectable, so a unit test
 * drives it with fakes and no real clock.
 */
async function waitForLaunchCommand(cmd, env, { retryWaitMs = LAUNCH_COMMAND_RETRY_WAIT_MS, sleep = defaultSleep, exists } = {}) {
  if (await launchCommandResolvable(cmd, env, { exists })) return { ok: true };
  const startedAt = Date.now();
  await sleep(retryWaitMs);
  if (await launchCommandResolvable(cmd, env, { exists })) return { ok: true, waitedMs: Date.now() - startedAt };
  return { ok: false, detail: `launch command not found: ${String(cmd || '')}` };
}

/**
 * call-site contract (prepared.js `site:'create'`, 55-set-deferred.js `site:'deferred'`).
 *
 * plan        the blocked launch plan (read-only)
 * preflight   the effective resume preflight (its `retiredSibling` is recorded)
 * rerun       (previousPlan) => Promise<{status, plan}> — the caller's own launch-plan runner
 * record      (sessionId, event, details) => void — recordSessionDiagnostic
 * additional  waitForAgentCliReturn options (env/extraBinDirs/deadlineMs/pollMs/now/sleep/access)
 *
 * → { handled: false }                                 plan is not an update-in-flight block
 * → { handled: true, result }                          CLI came back: the single re-plan's result
 * → { handled: true, result, preflightOverride }       re-plan blocked again on `agent_cli_updating`
 * → { handled: true, result: null, preflightOverride } the wait timed out
 * The re-plan is NEVER waited on a second time.
 */
async function resolveAgentCliUpdate({ plan, preflight, site, sessionId, rerun, record, ...waitOpts } = {}) {
  if (plan?.blockReason?.code !== 'agent_cli_updating') return { handled: false };
  const agentType = plan.agentType || preflight?.agentType || '';
  const bin = cliBinForAgentType(agentType) || '';
  const { ok, waitedMs } = await waitForAgentCliReturn(agentType, waitOpts);
  try {
    record(sessionId, 'agent-cli-update-wait', {
      agentType,
      bin,
      ok,
      waitedMs,
      retiredSibling: preflight?.retiredSibling || '',
      site,
    });
  } catch (error) {
    // REPORT: a diagnostic write failure must never change the resume outcome.
    console.error('[agent-cli-update-wait] diagnostic record failed:', error?.message || error);
  }
  if (!ok) return { handled: true, result: null, preflightOverride: _notFoundAfterWait(preflight) };
  const result = await rerun(plan);
  if (result?.plan?.blockReason?.code === 'agent_cli_updating') {
    return { handled: true, result, preflightOverride: _notFoundAfterWait(result.plan.resume?.preflight || preflight) };
  }
  return { handled: true, result };
}

/**
 * The effective resume preflight after the hook (both call sites apply the SAME rule, so it
 * lives here once): the not-found override the wait produced wins; otherwise a plan that was
 * re-planned — by the rung hook's restore or by this hook — reports its OWN preflight, never the
 * stale one the first plan carried.
 */
function effectiveResumePreflight({ cliHook, rungHook, plan } = {}) {
  if (cliHook?.preflightOverride) return cliHook.preflightOverride;
  if (rungHook?.restored || (cliHook?.handled && !!cliHook.result)) return plan?.resume?.preflight;
  return rungHook?.preflight || plan?.resume?.preflight;
}

/**
 * The whole per-site hook in one call: run `resolveAgentCliUpdate`, then hand back the plan the
 * caller must now use (null when nothing changed), whether that plan is stale, and the effective
 * preflight for the block branch. Keeps both call sites to two lines.
 */
async function runAgentCliUpdateHook({ plan, rungHook, site, sessionId, rerun, record, ...waitOpts } = {}) {
  const cliHook = await resolveAgentCliUpdate({ plan, preflight: rungHook?.preflight || plan?.resume?.preflight, site, sessionId, rerun, record, ...waitOpts });
  const result = cliHook.result || null;
  return { stale: result?.status === 'stale', result, preflight: effectiveResumePreflight({ cliHook, rungHook, plan: result?.plan || plan }) };
}

/**
 * The replay short-circuit's re-check. `agent_cli_not_found` is the ONE code the host
 * can heal on its own, so an async presence check decides whether the stored block is stale. Any
 * other code — and a still-absent CLI — returns false without consulting `present`.
 */
async function revalidateAgentCliBlock({ blockedInfo, agentType, sessionId, clear, record, present = agentCliPresent } = {}) {
  if (blockedInfo?.code !== 'agent_cli_not_found') return false;
  if (!(await present(agentType))) return false;
  clear(sessionId);
  try {
    record(sessionId, 'resume-blocked-revalidated', { code: 'agent_cli_not_found', reason: 'agent_cli_present' });
  } catch (error) {
    // REPORT: a diagnostic write failure must never change the restore outcome.
    console.error('[agent-cli-update-wait] revalidation record failed:', error?.message || error);
  }
  return true;
}

module.exports = {
  AGENT_CLI_UPDATE_WAIT_MS,
  AGENT_CLI_UPDATE_POLL_MS,
  AGENT_CLI_UPDATE_WAIT_FLAG,
  LAUNCH_COMMAND_RETRY_WAIT_MS,
  defaultSleep,
  waitForLaunchCommand,
  launchCommandResolvable,
  agentCliUpdateWaitMs,
  agentCliPresent,
  waitForAgentCliReturn,
  resolveAgentCliUpdate,
  runAgentCliUpdateHook,
  effectiveResumePreflight,
  revalidateAgentCliBlock,
};

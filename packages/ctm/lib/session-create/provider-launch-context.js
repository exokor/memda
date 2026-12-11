'use strict';

// The PRIVATE launch capture a rollback recovery replays.
// It is recorded for EVERY native harness whose `recoverSource` can resume the same canonical
// thread -- Codex AND Claude -- because this capture is the only proof of THIS spawn's
// executable/argv/cwd/home/generation. It is taken from the prepared launch plan at the REAL
// spawn (never synthesized later from mutable session fields), and every field is a copy: the
// argv array is cloned, so a later `session.args` rewrite cannot edit the receipt.
// Extracted verbatim from provider-process.js (same spawn point) so that file stays under
// the file-size ceiling; behavior is unchanged. The existing Codex receipt dependency is called
// once as before; this adds no reader, state, or credential copy.

const path = require('node:path');
const { strFlag } = require('../env-flags');
const { captureGithubSessionContext } = require('../github-session-context');

/**
 * The private
 * GitHub account context of THIS spawn, captured from the ACTUAL spawn env (after every
 * model/subagent/route transform) for EVERY native CLI -- and called BEFORE the PTY starts, so a
 * planned-vs-spawn mismatch REFUSES the launch instead of being recorded after the fact.
 *
 * `undefined` means this launch never consulted the selector service at all (a dev/test/worker host,
 * or an older composition root), so no `_githubAccountContext` is written and a running session can
 * never be mistaken for one this app owns. With inputs present a null selection is still captured --
 * that is the explicit unbound owner generation, and it must be distinguishable from "no capture".
 * A non-owner launch never carries inputs (the service refuses the role), so the capture can never
 * imply an account for a worker.
 */
function captureSpawnGithubContext({ preparedLaunchPlan, spawnEnv }) {
  const plan = preparedLaunchPlan && typeof preparedLaunchPlan === 'object' ? preparedLaunchPlan : null;
  const inputs = plan ? plan.githubLaunchInputs : null;
  if (!inputs || typeof inputs !== 'object') return undefined;
  return captureGithubSessionContext({
    spawnEnv,
    selection: plan.githubSelection || null,
    machineId: inputs.machineId,
    ownerEnabled: plan.githubOwnerEnabled !== false,
  });
}

/**
 * The ONE object spread the spawn point writes onto the live session: the model-transition receipt
 * for the harnesses that can resume the same canonical thread, plus the GitHub account context when
 * (and only when) this launch resolved one. Both are copies of facts from the SAME actual spawn env.
 */
function buildProviderLaunchCapture({ agentType, preparedLaunchPlan, cmd, args, cwd, spawnEnv, serverHome,
  executionRecipe, processGeneration, nativeConfigReceipt = null, codexPaths = null, githubCapture = undefined }) {
  const capture = {};
  if (githubCapture !== undefined) capture._githubAccountContext = githubCapture;
  const modelTransition = buildModelTransitionLaunchContext({
    agentType, preparedLaunchPlan, cmd, args, cwd, spawnEnv, serverHome, executionRecipe, processGeneration,
    nativeConfigReceipt, codexPaths, githubAccountContext: githubCapture,
  });
  if (modelTransition) capture._modelTransitionLaunchContext = modelTransition;
  return capture;
}

// Explicit launch inputs (never the whole process env): the prepared plan, the caller's argv/cwd,
// the ACTUAL spawn env, the recipe/generation the launch was prepared with, the Codex config
// receipt already read for this spawn, and the existing codex-paths dependency (no extra read).
// Returns `null` for a harness with no same-canonical-thread rollout to resume.
function buildModelTransitionLaunchContext({ agentType, preparedLaunchPlan, cmd, args, cwd, spawnEnv,
  serverHome, executionRecipe, processGeneration, nativeConfigReceipt = null, codexPaths = null,
  githubAccountContext = undefined }) {
  if (agentType !== 'codex' && agentType !== 'claude') return null;
  const capturedHome = spawnEnv.HOME || serverHome || null;
  const capturedTmpDir = typeof spawnEnv.TMPDIR === 'string' && path.isAbsolute(spawnEnv.TMPDIR)
    ? spawnEnv.TMPDIR : null;
  // The private receipt carries the SAFE account facts of this spawn -- the binding
  // reference, its metadata revision and the helper mode, all read from the SAME actual spawn env
  // the child got. Never a token, a login or a profile path. null when this launch never consulted
  // the selector service (a dev/test/worker host, or an older composition root).
  const githubAccount = githubAccountContext && typeof githubAccountContext === 'object'
    ? {
      accountId: githubAccountContext.accountId === undefined ? null : githubAccountContext.accountId,
      revision: githubAccountContext.revision === undefined ? null : githubAccountContext.revision,
      helperMode: githubAccountContext.helperMode || 'none',
    }
    : null;
  if (agentType === 'claude') {
    // A native Claude launch claims NO Codex receipt/config: `codexHome`, `nativeStorageRootReceipt`
    // and `nativeConfigReceipt` (read from the Codex `config.toml`) are explicitly null, so a
    // rollback can never mistake this capture for a Codex one. The configured storage root is the
    // Claude `projects/` dir under the ACTUAL `CLAUDE_CONFIG_DIR` (else `HOME/.claude`) and stays
    // null when neither is known. The canonical thread is this launch's OWN recipe thread --
    // computed by `launchProviderThreadId` from the resume plan, an injected/explicit
    // `--session-id` and the caller's argv -- never inferred from the CTM session id, and left
    // null (a fail-closed refusal in `recoverSource`) when the identity is unknown.
    // A blank child CLAUDE_CONFIG_DIR falls back to that child's HOME/.claude, never the parent's
    // config root. Codex keeps its CTM_CODEX_SESSIONS_DIR fallback below, unchanged.
    const claudeConfigDir = spawnEnv.CLAUDE_CONFIG_DIR
      || (capturedHome ? path.join(capturedHome, '.claude') : null);
    return {
      executablePath: preparedLaunchPlan?.cmd || cmd,
      args: Array.isArray(preparedLaunchPlan?.args) ? [...preparedLaunchPlan.args] : [...args],
      workingDirectory: preparedLaunchPlan?.cwd || cwd,
      providerThreadId: executionRecipe?.providerThreadId || null,
      processGeneration,
      homeDir: capturedHome,
      codexHome: null,
      nativeStorageRootConfiguredPath: claudeConfigDir ? path.join(claudeConfigDir, 'projects') : null,
      nativeStorageRootReceipt: null,
      tmpDir: capturedTmpDir,
      nativeConfigReceipt: null,
      githubAccount,
    };
  }
  const sessionsDir = spawnEnv.CTM_CODEX_SESSIONS_DIR || strFlag('CTM_CODEX_SESSIONS_DIR', '');
  return {
    executablePath: preparedLaunchPlan?.cmd || cmd,
    args: Array.isArray(preparedLaunchPlan?.args) ? [...preparedLaunchPlan.args] : [...args],
    workingDirectory: preparedLaunchPlan?.cwd || cwd,
    providerThreadId: preparedLaunchPlan?.resume?.providerResumeId || preparedLaunchPlan?.resume?.sessionId
      || preparedLaunchPlan?.resume?.agentSessionId || null,
    processGeneration,
    homeDir: capturedHome,
    codexHome: spawnEnv.CODEX_HOME || (capturedHome ? path.join(capturedHome, '.codex') : null),
    nativeStorageRootConfiguredPath: spawnEnv.CTM_CODEX_SESSIONS_DIR
      || sessionsDir
      || ((spawnEnv.CODEX_HOME || capturedHome)
        ? path.join(spawnEnv.CODEX_HOME || path.join(capturedHome, '.codex'), 'sessions') : null),
    nativeStorageRootReceipt: codexPaths?.codexSessionsRootReceipt?.({
      homeDir: capturedHome,
      codexHomePath: spawnEnv.CODEX_HOME || (capturedHome ? path.join(capturedHome, '.codex') : null),
      sessionsDir: sessionsDir || undefined,
    }) || null,
    tmpDir: capturedTmpDir,
    nativeConfigReceipt: nativeConfigReceipt || { state: 'unknown' },
    githubAccount,
  };
}

module.exports = { buildModelTransitionLaunchContext, captureSpawnGithubContext, buildProviderLaunchCapture };

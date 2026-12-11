'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parentPort, workerData } = require('node:worker_threads');

const agentCliCache = require('./agent-cli-cache');
// The ONE executable-stem rule, shared with the other command→agent sites
// (lib/sanitize-openai-auth.js#isCodexCommand, lib/ctm-plugin-session-reload.js#isClaudeArgv). It lives
// there because that module depends on nothing but `path` — this worker entry is required from CTM's
// boot path, so a shared helper must not be reached through it.
const sanitizeOpenAiAuth = require('./sanitize-openai-auth');
const codexConfigGuard = require('./codex-config-guard');
const codexLaunchHealth = require('./codex-launch-health');
const { codexCliVersionCached } = require('./codex-cli-version-cache');
const { isHermeticTestEnv } = require('./hermetic-agent-launch-guard');
const {
  buildCodexMcpArgs,
  resolveMcpProfile,
} = require('./lifecycle-wake-experiment');
// The LEAD's ctm-chrome mount (flag off ⇒ null ⇒ today's argv).
const { resolveLeadChromeMount, leadClaudeMcpArgs } = require('./chrome-door/lead-mount');
const { codexChromeArgs } = require('./chrome-door/mount');
const projectConfig = require('./project-config');
const { resolveResumeCwdFallback } = require('./resume-cwd');
// The one dataDir resolver, so the
// bundle-trees root below is exactly the parent of every treeDir lib/agent-bundle/spawn.js hands out.
const { getDataDir } = require('./data-dir');
// The Codex auto-compact cap (a hard rule): the ONE pure rule for the `-c` pair, applied
// below on the prepared-plan argv so the plan and the spawn site cannot drift.
const leadSessionPolicy = require('./lead-session-policy');
// The Claude folder pre-trust primitive.
// Required as ONE module object so a test can swap the function out.
const claudeFolderTrust = require('./claude-folder-trust');
// The lead report directory the spawn
// will carry as `--add-dir`, and the one place that CREATES it — before the trust write below records
// its row and long before the spawn reads it. Load-light (os/path/fs.promises + the trust module
// already required above), so this adds no cycle or weight to the plan worker.
const agentBundleSpawn = require('./agent-bundle/spawn');
const { validateResumeTarget, withTrashLocation, findClaudeResumeTranscript, transcriptHasConversation } = require('./resume-preflight');
const { findTrashedTranscript } = require('./session-transcript-trash');
const sessionHistory = require('./session-history');
const { extractResumeTarget, getCodexThreadResumeCwdInfo, locateCodexRollout } = sessionHistory;
const { ensureClaudeResumeTarget } = require('./launch-model-override');
const memdaMcpAutoConfig = require('./memda-mcp-auto-config');
const { ensureMemdaMcpForAgentSession } = memdaMcpAutoConfig;
const {
  statResumeTranscriptSync,
} = require('./resume-transcript-stat');
// The native mTLS settings operations run HERE, in the worker, so crypto and every
// private-file write stay off CTM's main loop, and the worker's terminal message is a real fence
// against an outstanding writer. Static literal specifier on purpose — the module must be part of
// the planner's static reach.
const nativeLeadSettings = require('./native-lead-settings');
// The launch-path GitHub glue (pure selector + bounded read-only origin probe + the
// shared env builder + the identity/fingerprint step). No database, credential or network read.
const { buildLaunchPlanIdentity } = require('./github-launch-context');
const { homeDir: homeDirectory } = require('@memda/shared/platform/fs-path.js');

// Owner-only admission in THIS thread.
//
// On win32 the client-config lock admits a directory only when it is contained in a root this PROCESS
// verified at boot (`packages/shared/platform/secure-fs.js`). This file runs inside a worker_thread, whose
// V8 isolate has its own module registry, so the roots `server.js:17` verified in the parent are
// invisible here and `assertPrivate` would refuse every acquire with `ROOTS_UNVERIFIED` — the launch-plan
// worker's Claude folder pre-trust (lib/claude-folder-trust -> client-config-lock) is exactly such an
// acquire. The parent therefore reads its verified set (`listVerifiedRoots`, leaf module
// lib/launch-plan-pool.js) and passes it as `workerData`; adopting it here is the whole hand-over. No
// icacls/whoami runs a second time: the worker is the same user's process tree, so the ACL fact the
// parent read is the fact this thread relies on.
//
// Adopted at module load, BEFORE any request can acquire the lock. `installVerifiedRoots` takes only
// well-formed tokens and ignores everything else, so a corrupt payload cannot widen admission; on POSIX
// the list is always empty and the call is a no-op. `workerData` is null outside a real Worker (this
// file stays require()-able from a test), which the guard tolerates.
if (workerData && Array.isArray(workerData.verifiedRoots)) {
  require('@memda/shared/platform/secure-fs.js').installVerifiedRoots(workerData.verifiedRoots);
}

// The pool's private operation names. An unknown operation is refused rather than silently treated
// as an ordinary launch plan, so a typo can never prepare a launch nobody asked for.
const LAUNCH_PLAN_OPERATIONS = Object.freeze({
  LAUNCH_PLAN: 'launch-plan',
  NATIVE_LEAD_SETTINGS: 'native-lead-settings',
  ADOPT_NATIVE_LEAD_SETTINGS: 'adopt-native-lead-settings',
});

// One dispatch point for every operation the pool can ask this worker for. Both native operations
// are `async` all the way through: every `await`ed crypto/fs step resolves BEFORE the terminal
// message is posted, so no detached writer can outlive the result/error the host acts on.
async function runLaunchPlanOperation(spec = {}) {
  const operation = spec && typeof spec === 'object' && spec.operation !== undefined
    ? String(spec.operation)
    : LAUNCH_PLAN_OPERATIONS.LAUNCH_PLAN;
  switch (operation) {
    case LAUNCH_PLAN_OPERATIONS.LAUNCH_PLAN:
      return prepareLaunchPlan(spec);
    case LAUNCH_PLAN_OPERATIONS.NATIVE_LEAD_SETTINGS:
      return nativeLeadSettings.prepareNativeLeadSettings(spec);
    case LAUNCH_PLAN_OPERATIONS.ADOPT_NATIVE_LEAD_SETTINGS:
      return nativeLeadSettings.adoptNativeLeadSettings(spec);
    default: {
      const error = new TypeError('unknown launch plan operation');
      error.code = 'launch_plan_operation_unknown';
      throw error;
    }
  }
}

let maintenanceGeneration = 0;
let publishedReadiness = Object.freeze({ generation: 0, mcpAutoConfig: null, refreshedAt: 0 });

// Hoisted to
// module scope so every step of a REAL (non-maintenanceOnly) launch can post progress too, not
// just the four maintenanceOnly steps below -- same wire shape, no requestId (the pool resolves
// the pending entry via the slot's busyRequestId, see lib/launch-plan-pool.js).
function postProgressTo(port, step, elapsedMs) {
  if (port) port.postMessage({ type: 'progress', step, elapsedMs });
}

function agentTypeForCommand(cmd) {
  // The type comes from the executable's STEM, never its raw basename. After
  // the PATHEXT resolution `cmd` is `C:\Users\…\.local\bin\claude.exe`, so a basename
  // comparison produced the type `'claude.exe'` and every `agentType === 'claude'` gate below (the
  // folder-trust step, the MCP profile args, the resume branches) silently skipped on win32.
  // `commandStem` strips ONE Windows executable extension (`.exe`/`.cmd`/`.bat`/`.com`, case-
  // insensitive) and splits win32 paths with `path.win32`, so a bare `claude`, a POSIX
  // `/usr/local/bin/claude` and a win32 `claude.exe` are all one agent, while `claudex.exe` is not.
  const stem = sanitizeOpenAiAuth.commandStem(cmd);
  if (stem === 'codex') return 'codex';
  if (stem === 'claude') return 'claude';
  if (stem === 'cursor-agent' || stem === 'cursor') return 'cursor';
  return stem;
}

function cursorAuthReport(homeDir) {
  const cfgPath = homeDir ? path.join(homeDir, '.cursor', 'cli-config.json') : '';
  if (!cfgPath) return { checked: false, loggedIn: false };
  try {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const authInfo = cfg && typeof cfg.authInfo === 'object' ? cfg.authInfo : null;
    return { checked: true, loggedIn: !!(authInfo && (authInfo.authId || authInfo.email)) };
  } catch {
    return { checked: true, loggedIn: false };
  }
}

// A create resolves a known agent CLI through the SAME re-scanning discovery the boot scan uses
// (`getAvailableAgents`), never the read-only cache reader: an entry that is not fresh -- and an
// UNAVAILABLE entry is never fresh (agent-cli-cache.js#_isCachedEntryFresh) -- is re-discovered
// HERE, at create time, and the cache rewritten. A fresh available entry stays a cheap read with no
// extra discovery. Without this, a host CLI that was missing (or mid-reinstall) during the boot
// scan refused every create with `launch_cli_unavailable` until the next restart.
//
// Thread: this runs on the launch-plan WORKER thread -- lib/launch-plan-pool.js:492 loads this file
// as a `worker_threads.Worker`, so the one synchronous PATH scan added here (`agents: [base]`,
// bounded to the requested binary) is off the main thread by construction.
//
// `spec.agentCliOpts` is test-only DI carrying the cache options agent-cli-cache.js#
// isAgentCliAvailable takes (the convention already used by spec.probeMcpGateway /
// spec.locateCodexRolloutOpts): a unit test points discovery at its own bin dirs instead of the
// host's. Production callers set nothing, and the host default is unchanged.
function resolvePublishedCliCommand(cmd, spec, env) {
  const base = path.basename(String(cmd || ''));
  if (String(cmd || '').includes('/') && !agentCliCache.isCachedAgentPath(cmd, { cacheFile: spec.cliCacheFile })) {
    try {
      fs.accessSync(cmd, fs.constants.X_OK);
      return { cmd, available: true, source: 'explicit-path' };
    } catch {
      return { cmd, available: false, source: 'missing-explicit-path' };
    }
  }
  if (!agentCliCache.DEFAULT_AGENTS.includes(base)) return { cmd, available: true, source: 'explicit' };
  const cliOpts = spec.agentCliOpts || {};
  const extraBinDirs = cliOpts.extraBinDirs;
  const resolved = agentCliCache.getAvailableAgents({
    cacheFile: spec.cliCacheFile,
    env,
    agents: [base],
    extraBinDirs,
    // (field report): the per-host enable switch, threaded through the SAME test-only DI seam
    // `extraBinDirs` already uses (a unit test points discovery at its own prefs file / disabled set).
    prefsFile: cliOpts.prefsFile,
    disabledAgents: cliOpts.disabledAgents,
  });
  const entry = resolved.agents[base];
  if (entry?.available && entry.path) return { cmd: entry.path, available: true, source: 'published-cache' };
  const source = entry?.stale ? 'stale-cache' : 'missing-cache';
  // The owner turned this agent off — a DETERMINISTIC refusal, distinct from the
  // "install it" card below, and it takes precedence over the transient reinstall probe so a disabled
  // agent never engages lib/agent-cli-update-wait.js's wait-and-replan path.
  if (entry?.disabled) return { cmd, available: false, source, disabled: true };
  // The cache says no. npm retires the binary aside as `.<bin>-<8 chars>` for the 3-7 s of an
  // install, and that sibling is the one piece of evidence that the absence is a reinstall in
  // flight rather than an uninstall -- the same rule agent-cli-cache.js#isAgentCliAvailable
  // applies on the resume-preflight path. The caller classifies the miss (see
  // cliUnavailableBlockReason below); nothing is decided here beyond "is there that evidence".
  const inFlight = agentCliCache.findAgentCliInstallInFlight(base, { env, extraBinDirs });
  return inFlight
    ? { cmd, available: false, source, updating: true, retiredSibling: inFlight.path }
    : { cmd, available: false, source };
}

// A create that resolved a known agent CLI and still found it unavailable needs the block the
// launcher will act on. An install in flight is TRANSIENT: `agent_cli_updating` is the one code
// lib/agent-cli-update-wait.js#runAgentCliUpdateHook engages on (it waits out the reinstall and
// re-plans once), so a create refused mid-reinstall heals itself instead of dying on the "install
// it" card. Anything else is the unchanged `launch_cli_unavailable`, whose message text is
// untouched. The shape mirrors agent-cli-cache.js#isAgentCliAvailable's verdict (code /
// retiredSibling / message); `deterministic: false` marks it transient for the block bookkeeping
// (server/parts/55-set-deferred.js:491,494 and lib/session-create/prepared.js:397).
function cliUnavailableBlockReason(cliResolution) {
  // (field report): a DISABLED agent is refused with its own deterministic code, so a
  // create/resume of a turned-off agent never reads as the "install it" card (`launch_cli_unavailable`)
  // and never spawns a process. Reversible: re-enabling restores this exact path.
  if (cliResolution?.disabled) {
    const bin = path.basename(String(cliResolution.cmd || ''));
    return {
      code: 'agent_disabled',
      deterministic: true,
      message: `The ${bin} agent is turned off on this host, so it cannot be launched. Re-enable it in Settings (or clear it from CTM_DISABLED_AGENTS) and retry.`,
    };
  }
  if (cliResolution?.updating) {
    const bin = path.basename(String(cliResolution.cmd || ''));
    const sibling = String(cliResolution.retiredSibling || '');
    return {
      code: 'agent_cli_updating',
      deterministic: false,
      retiredSibling: sibling,
      message: `The ${bin} CLI ("${bin}") is being reinstalled on this host (${sibling} is npm's in-flight copy).`,
    };
  }
  return { code: 'launch_cli_unavailable', message: 'The requested agent CLI is not present in the published readiness cache.' };
}

// Times each of the four maintenance steps
// (rollout index build, CLI cache lookup, Memda MCP ensure, codex skill-repair walk) so the
// pool/[resume] ledger can see which one crosses the requestTimeoutMs cap. Every step posts a
// `progress` message to the parent as it completes -- one per step, no new spec option -- so the
// pool can report `lastStep=` on a timeout even though prepareLaunchPlan() itself never returns
// in that case.
//
// The 4th step -- the codex skill-repair walk -- is NOT timed here. It is the SAME
// `codexLaunchHealth.prepareCodexLaunch({ skipSkillRepair: false, ... })` call
// prepareLaunchPlan()'s own `codexHealth` block already makes for every codex launch
// (maintenance-refresh calls included, since server.js's readiness-refresh spec sets
// `cmd: 'codex'`) -- adding a second call here would run the whole-skill-tree walk twice per
// refresh. Instead prepareLaunchPlan wraps its EXISTING call with timing when
// `spec.maintenanceOnly` is true (see below) and finishes this timing object there; this
// function returns the first three steps' timings plus `startedAt`/`postProgress` so that
// completion has everything it needs without a second dependency on parentPort.
async function refreshLaunchMaintenance(spec, env, homeDir, postProgress = (step, elapsedMs) => postProgressTo(parentPort, step, elapsedMs)) {
  const startedAt = Date.now();

  const rolloutIdxStartedAt = Date.now();
  await sessionHistory.prebuildCodexRolloutIndex(homeDir);
  const rolloutIdxMs = Date.now() - rolloutIdxStartedAt;
  postProgress('rolloutIdx', rolloutIdxMs);

  const cliStartedAt = Date.now();
  // The readiness refresh reads the same enable switch as the launch gates (same DI seam).
  const cli = agentCliCache.getAvailableAgents({
    cacheFile: spec.cliCacheFile,
    env,
    prefsFile: (spec.agentCliOpts || {}).prefsFile,
    disabledAgents: (spec.agentCliOpts || {}).disabledAgents,
  });
  const cliMs = Date.now() - cliStartedAt;
  postProgress('cli', cliMs);

  const mcpEnsureStartedAt = Date.now();
  const mcpAutoConfig = await memdaMcpAutoConfig.ensureMemdaMcpForAgentSession({
    cmd: 'codex',
    memdaPort: spec.memdaPort,
    homeDir,
    env,
    minIntervalMs: 0,
  });
  const mcpEnsureMs = Date.now() - mcpEnsureStartedAt;
  postProgress('mcpEnsure', mcpEnsureMs);

  maintenanceGeneration += 1;
  publishedReadiness = Object.freeze({
    generation: maintenanceGeneration,
    cliGeneratedAt: cli.generatedAt || Date.now(),
    mcpAutoConfig,
    refreshedAt: Date.now(),
  });

  return { startedAt, rolloutIdxMs, cliMs, mcpEnsureMs, postProgress };
}

function existingDirectory(candidate) {
  try { return !!candidate && fs.statSync(candidate).isDirectory(); } catch { return false; }
}

function resolveResumeAlias(agentType, args, metadata) {
  const resume = extractResumeTarget(agentType, args);
  if (!resume) return { args, resume: null };
  let resumeId = String(resume.sessionId || '');
  if (agentType === 'codex') {
    // An explicit, known thread of THIS CTM session is kept; only an unknown id (e.g. the CTM id)
    // is replaced by the linked thread.
    const known = metadata?.resumeAgent;
    const knownIds = [known?.agent_session_id, known?.provider_resume_id].map((v) => String(v || '').trim());
    const ownedHere = !known?.ctm_session_id || !metadata?.ctmSessionId
      || String(known.ctm_session_id) === String(metadata.ctmSessionId);
    const row = metadata?.latestCodexAgentSession;
    if (resumeId && known && ownedHere && knownIds.includes(resumeId.trim())) {
      resumeId = String(known.provider_resume_id || resumeId).trim();
    } else resumeId = String(row?.provider_resume_id || row?.agent_session_id
      || metadata?.resolved?.provider_resume_id || metadata?.resolved?.agent_session_id || resumeId).trim();
  } else {
    resumeId = String(metadata?.resolved?.agent_session_id || resumeId).trim();
  }
  const nextArgs = args.slice();
  if (resumeId) nextArgs[resume.valueIndex] = resumeId;
  return { args: nextArgs, resume: { ...resume, sessionId: resumeId || resume.sessionId } };
}

// The trash lookup (findTrashedTranscript, an async fs read) is no
// longer inside the sync validateResumeTarget -- called here, the one async caller, only when the
// preflight already says 'removed' and a trash root is configured. resume-preflight.js's
// withTrashLocation() (pure) folds the result in; a miss (null) leaves `result` unchanged.
async function _applyTrashLocationForRemoved(result, spec) {
  if (!result || result.ok !== false || result.localHistory !== 'removed' || !spec.transcriptTrashRoot) return result;
  // Prefer the rollout/stored path's own basename (the exact name
  // trashSessionArtifacts preserved); Claude falls back to the conventional `<resumeId>.jsonl`.
  const fileName = result.code === 'missing_codex_rollout'
    ? (result.rolloutPath ? path.basename(result.rolloutPath) : null)
    : (result.storedPath ? path.basename(result.storedPath) : (result.resumeId ? `${result.resumeId}.jsonl` : null));
  if (!fileName) return result;
  const trashed = await findTrashedTranscript({ trashRoot: spec.transcriptTrashRoot, fileName });
  return withTrashLocation(result, trashed);
}

// Record the launch cwd's
// trust in the Claude user config BEFORE the process spawns, so an interactive Claude session in a
// fresh folder does not open on Claude Code's workspace-trust dialog. Claude has no per-launch trust
// argument (unlike Codex's `-c projects...` override), so the vendor-sanctioned config record is the
// only route; the entire write lives in lib/claude-folder-trust.js, under the same client-config
// lock Memda holds for ~/.claude.json. Claude launches only, never a maintenanceOnly refresh
// (nothing interactive is spawned). A failure is REPORTED on the plan and the launch proceeds
// exactly as today -- it can never fail the plan.
// The
// directories a Claude launch argv names with `--add-dir`. `--add-dir` is VARIADIC (the CLI's own
// option table, lib/native-lead-settings-argv.js:62 `['--add-dir', 'variadic']`, and the placement
// rule lib/agent-bundle/spawn.js:21-24 depends on): every following non-option token is one
// directory, until the next `-`-prefixed token. The `--add-dir=<dir>` single-value spelling is the
// same flag. Aliases (`--add-dirs` etc.) do not exist in the option table, so none is guessed here.
/**
 * @param {string[]} argv the launch argv
 * @returns {string[]} every `--add-dir` value, in argv order (empty values kept for the caller to skip)
 */
function addDirsOf(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const dirs = [];
  for (let i = 0; i < args.length; i++) {
    const token = String(args[i]);
    if (token === '--add-dir') {
      for (let j = i + 1; j < args.length && !String(args[j]).startsWith('-'); j++) dirs.push(String(args[j]));
    } else if (token.startsWith('--add-dir=')) {
      dirs.push(token.slice('--add-dir='.length));
    }
  }
  return dirs;
}

// The plan's argv at this point already carries every `--add-dir` the PLAN produces, and the
// rewrites that follow this call (the MCP-profile pair prepended below) only PREPEND option tokens —
// the variadic scan is unaffected by position. Both bundle pairs are inserted later, at the spawn
// (lib/session-create/provider-process/parts/02-create-provider.js:293,
// lib/api/session-attach.js:206), which is a file this change does not own; that gap is a
// reported finding, not a silent assumption.
// The pre-trust write is
// FAIL-OPEN by design, so a write that never landed leaves the CLI sitting on its folder-trust
// dialog and the launch looks merely slow. Until now the report only rode the plan
// (`maintenance.claudeTrustReport`), which nothing logs -- the miss left no trace in the instance log.
// One compact line per claude plan, emitted where the step's own result is in hand.
//
// Fields: outcome (`written` | `already_trusted` | `unchanged` | `skipped:<reason>` |
// `error:<code>`), keys (trust ROWS recorded -- a directory contributes its
// literal path and its realpath, so this counts keys, not directories), skipped (per-reason counts of
// the directories the step refused to touch, `none` when it skipped nothing), trees (the same outcome
// vocabulary for the bundle-trees root; `absent` when this host has no such folder), seen (the
// outside-read seed -- `written` | `already_present` | `flag_off` | `error:<code>` | `skipped` when
// the step did not run). No credential
// values, no paths and no ids (not even a session id) -- the log names *what happened* and its reason
// code, never where or for whom. An error that is not a code (an exception message can carry a path)
// is logged as `error:thrown`.
const CLAUDE_TRUST_LOG_PREFIX = '[claude-trust]';

// One line, whatever the upstream handed us: a whitespace run (an exception message) is folded so the
// record can never break the log's one-line-per-event shape.
function claudeTrustToken(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim() || 'unknown';
}

// A reason code is one identifier-shaped token (`CLIENT_CONFIG_LOCK_TIMEOUT`, `claude_trust_failed`).
const CLAUDE_TRUST_CODE_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function claudeTrustCode(value) {
  const token = claudeTrustToken(value);
  return CLAUDE_TRUST_CODE_RE.test(token) ? token : 'thrown';
}

// The same guarded, fixed-STRING-only read of a thrown error's phase/errno attribution (a
// hostile getter or Proxy loses the attribution rather than breaking the fail-open step).
function claudeTrustAttribution(error) {
  if (!error || typeof error !== 'object') return {};
  try {
    const out = {};
    for (const key of ['step', 'errnoClass']) {
      const value = error[key];
      if (typeof value === 'string') out[key] = value;
    }
    return out;
  } catch { /* expected: a throwing getter/Proxy drops the attribution instead of breaking fail-open */ return {}; }
}

// The FIXED phase/errno attribution a lock refusal carries (the lock's own `step` token and
// its errno/SQLite class). Each part is validated by the same identifier regex, so free text — a
// path, a message, a session id — can only ever render as `unknown`; a part that is absent appends
// nothing, so every non-lock outcome keeps its exact present shape.
function claudeTrustDetail(report) {
  const parts = [];
  for (const key of ['step', 'errnoClass']) {
    if (report[key] === undefined || report[key] === null) continue;
    const token = claudeTrustToken(report[key]);
    parts.push(CLAUDE_TRUST_CODE_RE.test(token) ? token : 'unknown');
  }
  return parts.length ? `:${parts.join(':')}` : '';
}

function claudeTrustOutcome(report) {
  if (!report) return 'absent';
  if (report.error) return `error:${claudeTrustCode(report.error)}${claudeTrustDetail(report)}`;
  if (report.disabled) return 'skipped:disabled_by_env';
  if (report.added) return 'written';
  if (report.alreadyTrusted) return 'already_trusted';
  const skipped = Array.isArray(report.skipped)
    ? String((report.skipped[0] && report.skipped[0].reason) || '')
    : String(report.skipped || '');
  return skipped ? `skipped:${claudeTrustCode(skipped)}` : 'unchanged';
}

// The outside-read seed's own token, in the SAME fixed vocabulary as the trust outcomes —
// `written` | `already_present` | `flag_off` | `error:<code>` | `skipped` (the step did not run: a
// worker/codex/maintenance plan, or a folder-trust write that was refused or failed).
function claudeTrustSeenToken(globalFlags) {
  if (!globalFlags) return 'skipped';
  if (globalFlags.error) return `error:${claudeTrustCode(globalFlags.error)}${claudeTrustDetail(globalFlags)}`;
  if (globalFlags.changed) return 'written';
  return claudeTrustCode(globalFlags.skipped || 'unchanged');
}

function claudeTrustLogLine({ report, bundleTrees, globalFlags }) {
  const counts = new Map();
  for (const entry of (report && Array.isArray(report.skipped)) ? report.skipped : []) {
    const reason = claudeTrustCode(entry && entry.reason);
    counts.set(reason, (counts.get(reason) || 0) + 1);
  }
  const skipped = counts.size ? [...counts].map(([reason, n]) => `${reason}:${n}`).join(',') : 'none';
  const keys = Array.isArray(report && report.keys) ? report.keys.length : 0;
  // How many times the write unit ran, and whether the read-back confirmed the rows.
  // Both parts are defaulted and identifier-checked, so a report that predates the fields — or one a
  // hostile caller shaped — can only ever render a bounded token, never break the one-line record.
  const attempts = Number.isSafeInteger(report && report.attempts) && report.attempts >= 0 ? report.attempts : 0;
  const verified = claudeTrustCode((report && report.verified) || 'skipped');
  return `${CLAUDE_TRUST_LOG_PREFIX}`
    + ` outcome=${claudeTrustOutcome(report)} keys=${keys} skipped=${skipped} trees=${claudeTrustOutcome(bundleTrees)}`
    + ` seen=${claudeTrustSeenToken(globalFlags)} attempts=${attempts} verified=${verified}`;
}

// Diagnostics only: a pure formatter plus one console.log, so there is nothing here to fail a launch
// with (stays fail-open) and no I/O to move off the main thread.
function logClaudeTrustReport({ report, bundleTrees, globalFlags, log = console.log }) {
  log(claudeTrustLogLine({ report, bundleTrees, globalFlags }));
}

async function runClaudeTrustStep({ agentType, cwd, homeDir, env, spec, launchArgs, postProgress }) {
  if (agentType !== 'claude' || spec.maintenanceOnly) return null;
  const startedAt = Date.now();
  // The report directory a
  // CTM-launched Claude LEAD reads its workers' reports from, created HERE so the trust write below
  // can record its row in the SAME call as the cwd/`--add-dir` directories (one lock, one write) and
  // the spawn-time transform (lib/agent-bundle/spawn.js#applyAgentBundleToSpawn) finds it on disk.
  // A delegated WORKER never gets it: `spec.agentRole` is the plan's trusted role and
  // `CTM_WORKER_AGENT` is the mark its launch env carries (the same pair read elsewhere in this
  // file) — its argv stays byte-for-byte what it was. `CTM_LEAD_REPORTS_ADD_DIR=0` turns it off for
  // every launch. Never fatal: an uncreatable directory is REPORTed into `leadReportsDirEvents` and
  // costs only the directory (the argv then keeps today's shape, exactly as a flag-off launch does).
  const leadReportsDirEvents = [];
  const leadReportsDir = spec.agentRole === 'worker' || (env && env.CTM_WORKER_AGENT)
    ? null
    : await agentBundleSpawn.ensureLeadReportsDir({
      dataDir: getDataDir(),
      env: { ...process.env, ...env },
      report: (event, details) => leadReportsDirEvents.push({ event, ...details }),
    });
  let report = null;
  try {
    report = await claudeFolderTrust.ensureClaudeFoldersTrust({
      dirs: [cwd, ...addDirsOf(launchArgs), ...(leadReportsDir ? [leadReportsDir] : [])],
      homeDir,
      env: { ...process.env, ...env },
    });
  } catch (error) {
    report = {
      added: false,
      keys: [],
      skipped: [],
      configPath: null,
      error: String((error && (error.code || error.message)) || 'claude_trust_failed'),
      // A thrown (rather than reported) trust step still names its fixed phase/errno part.
      ...claudeTrustAttribution(error),
    };
  }
  // Claude Code
  // 2.1.326 shows its directory-trust dialog for ANY `--add-dir` folder with no trust record, and
  // CTM passes `--add-dir <dataDir>/agent-bundles/trees/<hash>/claude` to every box-side Claude
  // spawn (lib/agent-bundle/spawn.js) -- a hash that changes with each bundle version, so per-hash
  // records would grow ~/.claude.json without bound and still miss the next one. Claude's trust walk
  // covers a non-git ANCESTOR, so ONE record on the stable `agent-bundles/trees` root covers every
  // hash. That folder is CTM-owned and holds only the read-only bundle copies CTM itself injects.
  // The write goes through the SAME primitive, env and flag as the cwd call above -- never
  // $HOME, never dataDir, never a per-hash treeDir. The result rides the cwd report as `bundleTrees`
  // (`null` when the folder is absent, which is the case on a host that materializes no bundle);
  // both calls finish before the ONE `claudeTrust` progress message below, whose timing covers both.
  const bundleTrees = await trustBundleTreesRoot({ homeDir, env });
  // After the folder-trust write above (its report is the gate), before the ONE progress
  // message, so this step's timing covers every write this call makes.
  const globalFlags = await seedOutsideReadSeen({ report, homeDir, env });
  postProgress('claudeTrust', Date.now() - startedAt);
  // Once per claude plan: this step runs for claude launches only (the guard above), and the plan's
  // own report is assembled from exactly this call's result.
  logClaudeTrustReport({ report, bundleTrees, globalFlags });
  return { ...report, bundleTrees, globalFlags, leadReportsDir, leadReportsDirEvents };
}

// Pre-answer Claude Code's
// one-time "Read outside the working directories" question, in the same pre-launch step as the folder
// trust, under the same client-config lock and with the LAUNCH env (so a launch that sets
// CLAUDE_CONFIG_DIR seeds that directory's `.claude.json`, not $HOME's).
//
// Skipped exactly when the folder-trust write itself was refused (CTM_CLAUDE_FOLDER_TRUST=0) or
// FAILED: those are the two states in which this repo already promises that a launch writes NOTHING
// to the client config (tests/claude-folder-trust.test.js: "a disabled trust step writes
// nothing"; tests/park-composer-dialog.test.js: "a failed write writes nothing"), and a second
// writer must not materialize a fresh config there. A refused seed is reported on the plan
// (`claudeTrustReport.globalFlags`) and on the one-line log (`seen=`), never silently swallowed; a
// throw is caught here for the same reason the trust call catches its own (this can never
// fail a launch).
async function seedOutsideReadSeen({ report, homeDir, env }) {
  if (!report || report.error || report.disabled) return null;
  const launchEnv = { ...process.env, ...env };
  try {
    return await claudeFolderTrust.ensureClaudeGlobalFlags({ homeDir, env: launchEnv });
  } catch (error) {
    return {
      ok: false,
      changed: false,
      path: claudeFolderTrust.claudeConfigPath({ homeDir, env: launchEnv }),
      error: String((error && (error.code || error.message)) || 'claude_global_flag_failed'),
    };
  }
}

// Trust `<dataDir>/agent-bundles/trees` only when it exists as a directory. The stat is
// async (`fs.promises`) on purpose -- a sync fs call in this required lib would be a new unledgered
// main-thread sync-io site (bin/main-thread-lint.js). A failure of the trust call itself is REPORTED
// on the plan and can never fail the launch, mirroring the cwd call's own catch above.
async function trustBundleTreesRoot({ homeDir, env }) {
  const treesRoot = path.join(getDataDir(), 'agent-bundles', 'trees');
  let stat = null;
  try {
    stat = await fs.promises.stat(treesRoot);
  } catch {
    // HANDLE: no bundle trees on this host (or the path is unreadable) -- there is no folder to
    // trust, and that is reported as the absent case (null), never as a failure.
    return null;
  }
  if (!stat || typeof stat.isDirectory !== 'function' || !stat.isDirectory()) return null;
  try {
    return await claudeFolderTrust.ensureClaudeFolderTrust({
      cwd: treesRoot, homeDir, env: { ...process.env, ...env },
    });
  } catch (error) {
    return {
      added: false,
      keys: [],
      configPath: null,
      error: String((error && (error.code || error.message)) || 'claude_trust_failed'),
    };
  }
}

// Design rule: EVERY
// interactive Codex session -- owner tab, sa/EM and TL lane of either arm -- compacts at 250k (Codex
// prices every token about 2x once inclusive input + cache_read passes 272k). The pair is applied HERE,
// on the prepared-plan argv -- this is the codex command line's last stop before the plan carries it to
// the one provider spawn, so the spawn site (lib/session-create/provider-process/parts/02-create-provider.js)
// no longer applies it at all.
//
// Why a helper AND why the caller's call site is on an existing line: `prepareLaunchPlan` is exactly AT
// its 500-line ratchet ceiling (lint/function-size-baseline.json), so ANY added own-line in it fails
// tools/file-size-lint.js -- while `createProviderSession` is 558 lines over its own budget at the
// merge-base, so the same is true there. The helper keeps the rule testable in isolation and the call
// site costs the frozen function zero own-lines (the pattern 02-create-provider.js:301 already uses
// for the same reason).
//
// Why no plan can reach a provider spawn without passing through it: a create with no trusted plan is
// refused before any spawn (lib/session-create/identity.js#prepareCreate -> `launch_preflight_required`),
// and a provider process whose plan carries no durable generation is refused too
// (parts/01-read-codex.js#prepareProviderSession -> `launch_generation_unavailable`). create, restore,
// resume and auto-restart (lib/session-create/response.js) alike arrive plan-backed, so the plan argv
// IS the spawn argv (lib/create/resolve-launch-params.js:159 takes its `args` from `preparedLaunchPlan.args`).
//
// Exactly ONCE: a lane argv already carries the pair (lib/program/lane-launch.js#buildLaneArgv, both
// arms), and so does a replayed restart argv, so the pair is skipped whenever the argv already names
// the key (lib/lead-session-policy.js#hasCodexCompactArg).
// A delegated WORKER is EXCLUDED: `CTM_WORKER_AGENT` is the worker mark its launch env carries
// (lib/create/resolve-launch-params.js#resolveWorkerLaunchParams, read the same way at its :457
// sanitize and at lib/worker-terminal-output.js:10), and a worker keeps the catalog's own 244,800
// (lib/worker-context-policy.js). Claude is untouched: the caller only reaches this for a codex launch.
//
// Telemetry: `recordSessionDiagnostic` is NOT reachable from this worker thread (the plan is deep-frozen
// by lib/launch-plan-pool.js#deepFreezePlan, and this thread has no DB), so the
// `lead-policy-applied {codex_compact_limit}` census row the spawn site used to write has NO home on
// this path -- reported to the lead, not silently dropped. The cap's own value is on the argv.
/**
 * @param {string[]} args the plan's codex argv
 * @param {NodeJS.ProcessEnv} env the launch env (the spec's, i.e. process env + this launch's overrides)
 * @returns {string[]} the argv with exactly one cap pair prepended, or `args` unchanged
 */
function applyCodexCompactCap(args, env) {
  const list = Array.isArray(args) ? args : [];
  if (leadSessionPolicy.hasCodexCompactArg(list)) return list;
  const cap = leadSessionPolicy.codexCompactArgs({ agentRole: env && env.CTM_WORKER_AGENT ? 'worker' : '' }, env);
  return cap.length ? [...cap, ...list] : list;
}

/**
 * The whole
 * per-launch MCP-profile step for a claude/codex session, in ONE place.
 *
 * Extracted from prepareLaunchPlan (frozen at its own-line budget in
 * lint/function-size-baseline.json) so the chrome-door addition costs that function nothing: the
 * caller-pinned skip, the core/none narrowing and the LEAD's `ctm-chrome` mount are all here.
 *
 * A caller that already pinned its own MCP config in argv -- today only the delegated-worker path
 * (lib/create/resolve-launch-params.js's claudeMcpConfigArgs(mcpServers), or a codex worker's own
 * `-c mcp_servers.*` override) -- is left completely alone. `claude --mcp-config` is variadic and
 * MERGES multiple configs (verified via `claude --help`), so prepending a second, profile-narrowed
 * `--mcp-config` here would have ADDED memda/codebase-memory-mcp's tools on top of the worker's own
 * strict set instead of narrowing anything -- exactly the widening ruled out for worker
 * launches. A codex worker that did NOT pin a server (its `-c mcp_servers={}` has no dot) is excluded
 * from the mount by lib/chrome-door/lead-mount.js's own worker mark, never by this check.
 *
 * claudeMcpConfigArgs() now emits the SINGLE token `--mcp-config=<json>` (the two-token
 * pair made the variadic option swallow a following positional prompt -- see its own note), so the
 * pin is recognised by prefix as well as by exact token. Missing the `=` spelling would let a
 * delegated worker gain the second, widening config this check exists to prevent.
 *
 * @returns {Promise<{args: string[], applied: boolean, skipped: string}>}
 */
async function applyMcpProfileArgs({ agentType, args, spec, env, homeDir, cwd, mcpProfile }) {
  const callerPinned = agentType === 'claude'
    ? (args.includes('--strict-mcp-config') || args.some((arg) => arg === '--mcp-config' || String(arg).startsWith('--mcp-config=')))
    : (agentType === 'codex' && args.some((arg) => String(arg).includes('mcp_servers.')));
  if (callerPinned) return { args, applied: false, skipped: 'caller_pinned_mcp_config' };
  if (mcpProfile === 'full' || (agentType !== 'claude' && agentType !== 'codex')) {
    return { args, applied: false, skipped: '' };
  }
  // A LEAD (never a worker — see the module note) also gets the ctm-chrome stdio shim; with
  // CTM_CHROME_DOOR=0 this is null and every line below builds today's exact argv. The role comes
  // from the plan's own trusted `agentRole` (lib/session-create/prepared.js) and the worker mark
  // from the launch env, so neither a codex worker's dot-less `-c mcp_servers={}` nor a restored
  // worker can slip into the lead half.
  const chromeMount = await resolveLeadChromeMount({ sessionId: spec.sessionId, env, profile: mcpProfile, worker: spec.agentRole === 'worker' });
  if (agentType === 'claude') {
    return { args: [...leadClaudeMcpArgs(mcpProfile, { homeDir, cwd, mount: chromeMount }), ...args], applied: true, skipped: '' };
  }
  const codexHome = spec.codexHome || env.CODEX_HOME || path.join(homeDir, '.codex');
  let codexConfigText = '';
  try { codexConfigText = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'); } catch { /* expected: no config.toml yet (first-ever codex launch on this host) -- treated as zero configured servers, nothing to disable */ }
  return { args: [...buildCodexMcpArgs(mcpProfile, { configText: codexConfigText }), ...codexChromeArgs(chromeMount), ...args], applied: true, skipped: '' };
}

// The optional port is an in-process dependency, not a launch spec or worker wire field.
// Production worker messages use their own parentPort; direct tests can supply a private port.
async function prepareLaunchPlan(spec = {}, progressPort = parentPort) {
  const postProgress = (step, elapsedMs) => postProgressTo(progressPort, step, elapsedMs);
  if (spec.mcpGateMaxWaitMs !== undefined) {
    throw new TypeError('spec.mcpGateMaxWaitMs was removed: the MCP readiness wait is server-side (awaitCodexMcpReadiness)');
  }
  if (Number(spec.testDelayMs) > 0) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(30_000, Number(spec.testDelayMs))));
  }
  let cmd = String(spec.cmd || '');
  let args = Array.isArray(spec.args) ? spec.args.map(String) : [];
  let cwd = String(spec.cwd || '');
  const env = spec.env && typeof spec.env === 'object' ? spec.env : {};
  const metadata = spec.launchMetadata && typeof spec.launchMetadata === 'object' ? spec.launchMetadata : {};
  let projectEnv = {};
  let projectModel = '';
  let projectFile = '';

  const fallback = resolveResumeCwdFallback(cwd);
  cwd = fallback.cwd || cwd;

  let agentType = agentTypeForCommand(cmd);
  // For the PRIVATE Claude model-target operation below, the recorded source argv must reach
  // the native-history classification UNTOUCHED. resolveResumeAlias is a naive
  // `indexOf('--resume')` + metadata rewrite, and an argument that merely SPELLS `--resume` while being
  // another option's operand (e.g. `--append-system-prompt --resume`) would be rewritten before the
  // canonical normalizer ever sees it. Ordinary create/restore callers and Codex keep today's order.
  const defersClaudeResumeAlias = agentType === 'claude' && spec.claudeResumeThreadId !== undefined;
  let resumeResolution = defersClaudeResumeAlias
    ? { args, resume: extractResumeTarget(agentType, args) }
    : resolveResumeAlias(agentType, args, metadata);
  args = resumeResolution.args;
  let resume = resumeResolution.resume;

  let resumeCwdInfo = null;
  let intendedCwd = cwd;
  const codexResumeCwdGuard = process.env.CTM_CODEX_RESUME_CWD_GUARD !== '0';
  // rolloutIdxMs times the codex
  // rollout-index lookup (getCodexThreadResumeCwdInfo -> findCodexSessionFiles, indexOnly:true)
  // that runs on every codex resume launch. -1 means it did not run this launch (not a codex
  // resume, or the cwd guard is disabled), not "ran in 0ms".
  let rolloutIdxMs = -1;
  if (agentType === 'codex' && resume?.sessionId && codexResumeCwdGuard) {
    const _rolloutIdxStartedAt = Date.now();
    const expectedCwd = String(metadata.resumeAgent?.project_path || metadata.ctmCwd || cwd || '');
    resumeCwdInfo = getCodexThreadResumeCwdInfo(resume.sessionId, {
      fallbackCwd: cwd,
      expectedCwd,
      homeDir: env.HOME || spec.homeDir || homeDirectory(),
      indexOnly: true,
      preferExpectedCwd: true,
    });
    rolloutIdxMs = Date.now() - _rolloutIdxStartedAt;
    if (resumeCwdInfo.cwd && existingDirectory(resumeCwdInfo.cwd)) {
      cwd = resumeCwdInfo.cwd;
      intendedCwd = cwd;
    }
  }
  // Posted even when the guard block above did not run at all (not a codex resume, or
  // disabled) -- 0 elapsedMs, distinct from the -1 sentinel `rolloutIdxMs` uses internally.
  postProgress('cwdGuard', rolloutIdxMs >= 0 ? rolloutIdxMs : 0);

  const _projectConfigStartedAt = Date.now();
  if (!spec.skipProjectConfig) {
    const found = projectConfig.findProjectConfig(cwd);
    if (found) {
      const merged = projectConfig.applyToSpec(found.data, { cmd, args, env: {}, model: spec.modelId || '' }, found.dir, spec.trustedRepoState); // found.dir = trust identity (repo-root keyed); the pool read the tri-state on the main thread
      cmd = merged.cmd;
      args = merged.args;
      projectEnv = merged.env;
      projectModel = merged.model || '';
      projectFile = found.file || '';
    }
  }
  postProgress('projectConfig', Date.now() - _projectConfigStartedAt);

  const homeDir = env.HOME || spec.homeDir || homeDirectory() || '';
  // Partial timings for the first 3 maintenance steps -- completed below, in the codex
  // block, by timing the ONE existing prepareCodexLaunch call rather than a second one.
  const maintenancePartial = spec.maintenanceOnly ? await refreshLaunchMaintenance(spec, env, homeDir, postProgress) : null;
  let maintenanceTiming = null;
  const _cliResolveStartedAt = Date.now();
  const cliResolution = resolvePublishedCliCommand(cmd, spec, env);
  cmd = cliResolution.cmd;
  agentType = agentTypeForCommand(cmd);
  const claudeTrustReport = await runClaudeTrustStep({ agentType, cwd, homeDir, env, spec, launchArgs: args, postProgress });
  // Early same-harness guard: the project config above may have just rewritten this launch to a
  // DIFFERENT harness, and the Codex-specific MCP/profile rewrites and prepareCodexLaunch() run long
  // before a plan is returned. The private Claude model-target field names a Claude thread, so a launch
  // that resolved to another harness is refused HERE -- before any of that preparation -- instead of
  // executing Codex preparation and only then refusing the produced plan.
  // Ordinary callers never set the private field, and Codex callers never set it either, so their
  // behavior is unchanged. The planner's post-plan same-harness guard remains as the outer defence.
  if (spec.claudeResumeThreadId !== undefined && agentType !== 'claude') {
    const error = new TypeError('spec.claudeResumeThreadId names a Claude thread but the launch resolved to another harness');
    error.code = 'launch_claude_target_harness_changed';
    throw error;
  }
  // A Claude
  // MODEL-TARGET preparation names the canonical source thread through the PRIVATE spec field
  // `claudeResumeThreadId`, which only the lead-transition target planner sets after its canonical
  // source proof. Claude keeps its own native transcript, so the launch must RESUME that exact
  // thread instead of starting the recorded `--session-id` again (which would collide with the
  // conversation already on disk). The classification below is the EXISTING native preflight --
  // findClaudeResumeTranscript + transcriptHasConversation -- never a second reader, and nothing is
  // written, moved, deleted or materialized here.
  //
  // A source with no recorded conversation is left EXACTLY as it is (today's fresh-launch
  // behavior): forcing `--resume` onto a metadata-only stub is what the CLI answers with
  // "No conversation found". The field is private to this worker spec, so an ordinary
  // create/restore caller -- which never sets it -- cannot reach this block at all.
  if (agentType === 'claude' && spec.claudeResumeThreadId !== undefined) {
    const canonicalThreadId = String(spec.claudeResumeThreadId || '').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(canonicalThreadId)) {
      const error = new TypeError('spec.claudeResumeThreadId must be the canonical Claude thread id');
      error.code = 'launch_claude_resume_target_invalid';
      throw error;
    }
    const canonicalTranscript = findClaudeResumeTranscript({
      resumeId: canonicalThreadId,
      jsonlPath: metadata.resumeAgent?.jsonl_path || metadata.resolved?.jsonl_path || '',
      homeDir,
      claudeConfigDir: env.CLAUDE_CONFIG_DIR || spec.claudeConfigDir,
    });
    if (canonicalTranscript && transcriptHasConversation(canonicalTranscript.path)) {
      const normalized = ensureClaudeResumeTarget(args, canonicalThreadId);
      if (!normalized.ok) {
        const error = new TypeError(`the recorded Claude launch arguments cannot name the canonical thread: ${normalized.reason}`);
        error.code = normalized.reason;
        throw error;
      }
      args = normalized.args;
    }
  }
  resumeResolution = resolveResumeAlias(agentType, args, metadata);
  args = resumeResolution.args;
  resume = resumeResolution.resume;
  postProgress('cliResolve', Date.now() - _cliResolveStartedAt);
  const mcpAutoConfig = publishedReadiness.mcpAutoConfig || { skipped: 'readiness_not_published' };

  // MCP profile is
  // first-class and defaults to 'core' -- the gate is resolveMcpProfile(spec), which resolves
  // 'none' for the dev wake-experiment arm above, a session's explicit setting, or
  // CTM_MCP_PROFILE, and otherwise 'core' (the new default; the byte-identical claim now
  // only holds for an explicit 'full').
  //
  // This rewrite runs BEFORE codexLaunchHealth.prepareCodexLaunch() below: that
  // call's applyMissingMcpEnvOverrides/applyLearnedMcpFailureOverrides each skip a server name
  // already carrying a `mcp_servers.<name>.enabled` override in the args they're handed
  // (argsContainMcpOverride) -- so running the profile rewrite first gives a union of the two
  // disable sets for free, never a duplicate `-c` flag for the same server.
  //
  // The rewriters themselves are buildClaudeMcpArgs()/buildCodexMcpArgs() -- unchanged and
  // unduplicated: there is exactly one place in this repo that knows how to say "no MCP" or
  // "only these servers" to claude and to codex.
  //
  // This is a PER-LAUNCH argv rewrite and touches no file. ~/.claude.json and ~/.codex/config.toml
  // are read-only inputs HERE -- writing either would change behaviour for agents CTM never
  // launched, including the bare iTerm baseline the whole census is measured against.
  // lib/memda-mcp-auto-config.js writes the global config but is not called from this path, and
  // <cwd>/.mcp.json is never read (repo-controlled; see resolveCoreClaudeMcpServers' security note).
  // The ONE exception: the trust row lib/claude-folder-trust.js records for the launch cwd, above.
  const mcpProfileResolution = resolveMcpProfile(spec);
  const mcpProfile = mcpProfileResolution.profile;
  // The caller-pinned skip, the core/none
  // narrowing and the LEAD's ctm-chrome mount all live in applyMcpProfileArgs() below — extracted
  // so this frozen function (lint/function-size-baseline.json) does not grow a line for any of them.
  const mcpProfileArgs = await applyMcpProfileArgs({ agentType, args, spec, env, homeDir, cwd, mcpProfile });
  args = mcpProfileArgs.args;
  const mcpProfileApplied = mcpProfileArgs.applied;
  const mcpProfileSkipped = mcpProfileArgs.skipped;

  let codexHealth = null;
  if (agentType === 'codex') {
    const _codexHealthStartedAt = Date.now();
    // The ONLY prepareCodexLaunch call per launch-plan request (real launch or maintenance
    // refresh alike) -- when this is a maintenance refresh, time it and finish the timing object
    // refreshLaunchMaintenance started above, instead of making a second call.
    const skillWalkStartedAt = maintenancePartial ? Date.now() : 0;
    codexHealth = codexLaunchHealth.prepareCodexLaunch({
      cmd, codexVersion: String(spec.codexVersion || '').trim() || await codexCliVersionCached(cmd),
      args,
      cwd,
      homeDir,
      env,
      skipSkillRepair: spec.skipSkillRepair !== false,
      dbModule: spec.mcpFailureState
        ? { getSetting: () => spec.mcpFailureState }
        : null,
    });
    if (maintenancePartial) {
      const skillWalkMs = Date.now() - skillWalkStartedAt;
      maintenancePartial.postProgress('skillWalk', skillWalkMs);
      maintenanceTiming = {
        ok: true,
        rolloutIdxMs: maintenancePartial.rolloutIdxMs,
        cliMs: maintenancePartial.cliMs,
        mcpEnsureMs: maintenancePartial.mcpEnsureMs,
        skillWalkMs,
        totalMs: Date.now() - maintenancePartial.startedAt,
        lastStep: 'skillWalk',
      };
    }
    args = codexHealth.args || args; args = applyCodexCompactCap(args, env); /* the rule: the 250k Codex cap rides the EXISTING line because `prepareLaunchPlan` is frozen at its 500-line ceiling (lint/function-size-baseline.json); the rule and its rationale live in applyCodexCompactCap below — the same frozen-function pattern 02-create-provider.js already uses at its line 301 */
    if (spec.codexTransportGuard !== false) {
      const codexHome = spec.codexHome || env.CODEX_HOME || path.join(homeDir, '.codex');
      const guardArgs = codexConfigGuard.codexMcpTransportGuardArgs(codexHome);
      if (guardArgs.length) args = [...guardArgs, ...args];
      codexHealth.transportGuardCount = guardArgs.length / 4;
    }
    postProgress('codexHealth', Date.now() - _codexHealthStartedAt);
    // This
    // worker runs entirely off the main CTM event loop (it's a worker_thread — see the
    // parentPort message handler at the bottom of this file), so awaiting a bounded readiness
    // wait here costs nothing on the main thread; it only delays THIS one codex spawn. That's the
    // seam the launch calls for ("CTM waits briefly for MCP readiness before spawning
    // codex") -- prepareCodexLaunch() itself is synchronous and used by non-worker callers/tests,
    // so the async gate is wired here rather than inside it.
    //
    // Test protection, two existing (not new) signals, no flag proliferation:
    //   - CTM_TEST_HERMETIC=1: bin/run-test-suite.js sets this for the whole `npm test` run
    //     (lib/hermetic-agent-launch-guard.js:202).
    //   - NODE_TEST_CONTEXT: node's own `--test` runner stamps this into every test process
    //     (see lib/main-db-census.js:56, lib/memda-mcp-auto-config.js:34 for the same
    //     "never do the real infra thing under a bare `node --test`" convention this reuses).
    //     This is the ONLY signal a test invoked directly with `node --test somefile.test.js`
    //     (bypassing run-test-suite.js) is guaranteed to have.
    // The project rule is "tests: DI-injected probes only, no real HTTP" against
    // 3456/3457/3458 -- not merely "no waiting" -- so a test process that did NOT inject either
    // probe skips the gate outright rather than falling through to the real default probes'
    // real sockets. A test process that DID inject at least one probe still gets the gate, but
    // capped at maxWaitMs:0 so an injected probe with no fake `sleep` can never poll for real
    // wall-clock seconds; that cap degenerates cleanly to the single, already-bounded (300ms per
    // probe) round the healthy path requires anyway.
    const isTestProcess = isHermeticTestEnv(env) || !!process.env.NODE_TEST_CONTEXT;
    const hasInjectedProbe = typeof spec.probeMcpGateway === 'function' || typeof spec.probeMemdaMcp === 'function';
    let mcpGate = { ready: true, waitedMs: 0, failing: [] };
    const _mcpProbeStartedAt = Date.now();
    if (!isTestProcess || hasInjectedProbe) {
      const probeMemda = typeof spec.probeMemdaMcp === 'function'
        ? spec.probeMemdaMcp
        : () => codexLaunchHealth._internals.defaultMemdaReadinessProbe({ memdaPort: spec.memdaPort });
      const oneRound = await codexLaunchHealth.mcpReadinessGate({
        probeGateway: spec.probeMcpGateway,
        probeMemda,
        maxWaitMs: 0,
        pollMs: 0,
      });
      // Exactly one round, so the wait is 0 by construction (the gate reports the probe's
      // own elapsed ms; the bounded wait now lives in lib/codex-mcp-launch-wait.js, server-side).
      mcpGate = { ready: oneRound.ready, waitedMs: 0, failing: oneRound.failing };
    }
    postProgress('mcpProbe', Date.now() - _mcpProbeStartedAt);
    codexHealth.mcpReadinessGate = mcpGate;
  } else {
    // codexHealth/mcpProbe only ever run for codex launches -- posted as skipped (0ms)
    // for every other agent type so a real launch's 8-step sequence is name-complete regardless
    // of agentType.
    postProgress('codexHealth', 0);
    postProgress('mcpProbe', 0);
  }

  const wakeExperimentArm = spec.devInstance === true && ['normal', 'mcp-free'].includes(spec.wakeExperimentArm)
    ? spec.wakeExperimentArm
    : '';

  let resumePreflight = { ok: true };
  let rolloutInfo = { rolloutPath: '', fileSize: 0, modifiedAt: '', mtimeMs: 0 };
  // Two named progress steps share this section -- 'resumePreflight' times the
  // validateResumeTarget() call(s), 'transcriptStat' times locateCodexRollout()/
  // statResumeTranscriptSync(). Both default to 0 (posted below) when this request has no
  // resume target at all, or the codex branch never reaches a validateResumeTarget call
  // (state_db_unavailable / unknown_thread / invalid_id).
  let _resumePreflightMs = 0;
  let _transcriptStatMs = 0;
  if (resume?.sessionId && agentType === 'claude') {
    const _rpStartedAt = Date.now();
    resumePreflight = validateResumeTarget({
      agentType,
      resumeId: resume.sessionId,
      jsonlPath: metadata.resumeAgent?.jsonl_path || metadata.resolved?.jsonl_path || '',
      cwd,
      projectPath: metadata.resumeAgent?.project_path || metadata.resolved?.project_path || metadata.resolved?.cwd || '',
      agentRow: metadata.resumeAgent || metadata.resolved || null,
      homeDir,
      claudeConfigDir: env.CLAUDE_CONFIG_DIR,
      agentCliOpts: { env },
      // Pre-fetched on the main-thread-adjacent read-pool worker (this worker thread
      // has no DB handle of its own) -- localTranscriptLedger null means "DB read found no
      // ingested-here evidence", resolving to 'never_seen', today's behavior.
      localTranscriptLedger: metadata.localTranscriptLedger || null,
      resumeRung: spec.resumeRung || null,
    });
    resumePreflight = await _applyTrashLocationForRemoved(resumePreflight, spec);
    _resumePreflightMs = Date.now() - _rpStartedAt;
    if (resumePreflight.cwdChanged && resumePreflight.effectiveCwd && existingDirectory(resumePreflight.effectiveCwd)) {
      cwd = resumePreflight.effectiveCwd;
    }
  } else if (resume?.sessionId && agentType === 'codex') {
    // The Codex state DB (threads table) is the authority for "does
    // thread X exist at all" -- getCodexThreadResumeCwdInfo's resumeCwdInfo.rolloutPath above is
    // only used for cwd resolution now, never for this block decision. Before this, an empty
    // rolloutPath (which also fires when the resume target is not a Codex thread at all)
    // collapsed into the same retryable
    // 'launch_rollout_index_pending' toast used for "state DB temporarily unreadable", which also
    // scheduled a full ~/.codex/sessions tree walk on every click (see server.js's
    // _refreshLaunchReadiness() call sites).
    const _locateStartedAt = Date.now();
    const located = locateCodexRollout(resume.sessionId, { homeDir, ...(spec.locateCodexRolloutOpts || {}) });
    _transcriptStatMs += Date.now() - _locateStartedAt;
    const resumeId = resume.sessionId;
    if (located.status === 'found') {
      const _rpStartedAt = Date.now();
      resumePreflight = validateResumeTarget({
        agentType,
        resumeId,
        codexRolloutPath: located.rolloutPath,
        cwd,
        homeDir,
        agentCliOpts: { env },
        localTranscriptLedger: metadata.localTranscriptLedger || null,
        resumeRung: spec.resumeRung || null,
      });
      resumePreflight = await _applyTrashLocationForRemoved(resumePreflight, spec);
      _resumePreflightMs += Date.now() - _rpStartedAt;
      const _statStartedAt = Date.now();
      const stat = statResumeTranscriptSync([located.rolloutPath]);
      _transcriptStatMs += Date.now() - _statStartedAt;
      if (!stat.missing) {
        rolloutInfo = {
          rolloutPath: located.rolloutPath,
          fileSize: stat.size,
          modifiedAt: stat.modifiedAt,
          mtimeMs: Number(stat.mtimeMs || 0),
        };
      }
    } else if (located.status === 'rollout_missing') {
      // Yields the existing missing_codex_rollout, deterministic:true (lib/resume-preflight.js).
      const _rpStartedAt = Date.now();
      resumePreflight = validateResumeTarget({
        agentType,
        resumeId,
        codexRolloutPath: located.rolloutPath,
        cwd,
        homeDir,
        agentCliOpts: { env },
        localTranscriptLedger: metadata.localTranscriptLedger || null,
        resumeRung: spec.resumeRung || null,
      });
      resumePreflight = await _applyTrashLocationForRemoved(resumePreflight, spec);
      _resumePreflightMs += Date.now() - _rpStartedAt;
    } else if (located.status === 'state_db_unavailable') {
      resumePreflight = {
        ok: false,
        code: 'launch_rollout_index_pending',
        deterministic: false,
        resumeId,
        message: 'Codex session state is temporarily unreadable; CTM will retry the resume shortly.',
      };
    } else { // 'unknown_thread' | 'invalid_id'
      // locateCodexRollout() lower-cases the id it compares
      // against the state DB; compare lower-cased here too so an uppercase-hex tab uuid still
      // matches its own resume target instead of falling through to launch_resume_target_unknown.
      const isTab = resumeId.toLowerCase() === String(spec.sessionId || '').toLowerCase()
        || resumeId.toLowerCase() === String(metadata.resolved?.id || '').toLowerCase();
      resumePreflight = isTab
        ? {
            ok: false,
            code: 'launch_resume_target_is_tab',
            deterministic: true,
            resumeId,
            message: 'This tab has no linked Codex thread yet, so CTM cannot tell Codex which thread to resume. Restart CTM to re-link it, or start a new Codex session in this folder.',
          }
        : {
            ok: false,
            code: 'launch_resume_target_unknown',
            deterministic: true,
            resumeId,
            message: `Cannot resume Codex session ${resumeId.slice(0, 8)}: Codex has no record of this thread on this host.`,
          };
    }
  }
  postProgress('resumePreflight', _resumePreflightMs);
  postProgress('transcriptStat', _transcriptStatMs);

  const cwdIsDirectory = existingDirectory(cwd);

  // The SAME executable-stem rule as agentTypeForCommand above. A raw
  // `path.basename(cmd)` is `claude.exe` on win32 (the PATHEXT resolution), which is in no
  // agent list, so `knownAgent` was false and the "install it" card was silently suppressed exactly
  // when the resolved CLI was missing. POSIX is unchanged: the stem of every bare/absolute POSIX
  // command name is its basename.
  const knownAgent = agentCliCache.DEFAULT_AGENTS.includes(sanitizeOpenAiAuth.commandStem(cmd));
  const blockReason = !cwdIsDirectory
    ? { code: 'launch_cwd_unavailable', message: 'The launch working directory is unavailable.', deterministic: true }
    : (knownAgent && !cliResolution.available
        ? cliUnavailableBlockReason(cliResolution)
        : (resumePreflight?.ok === false
            ? {
                code: resumePreflight.code || 'launch_resume_unavailable',
                message: resumePreflight.message || 'The resume target is unavailable.',
                deterministic: resumePreflight.deterministic === true,
                resumeId: resumePreflight.resumeId || '',
              }
            : null));
  const healthWarnings = [];
  if (mcpAutoConfig?.error) healthWarnings.push({ code: 'memda_mcp_config_error', message: String(mcpAutoConfig.error) });
  for (const disabled of codexHealth?.mcpReport?.disabled || []) {
    healthWarnings.push({ code: 'codex_mcp_disabled', server: String(disabled.server || disabled.name || '') });
  }
  // The IDENTITY phase -- the account resolution (after the FINAL resume cwd and
  // the project config are known) plus the config fingerprint it feeds -- is ONE cohesive step
  // (lib/github-launch-context.js#buildLaunchPlanIdentity). The hash input/order are unchanged.
  const _fingerprintStartedAt = Date.now();
  const { githubFields, configFingerprint } = await buildLaunchPlanIdentity({
    spec, cmd, args, cwd, intendedCwd, projectFile, projectModel, readinessGeneration: publishedReadiness.generation,
  });
  postProgress('fingerprint', Date.now() - _fingerprintStartedAt);

  return {
    cmd,
    command: cmd,
    args,
    cwd,
    intendedCwd,
    projectEnv,
    envDelta: projectEnv,
    projectModel,
    projectFile,
    ...githubFields,
    agentType,
    wakeExperiment: wakeExperimentArm ? { arm: wakeExperimentArm, measurementOnly: true } : null,
    // The resolved profile travels with the plan so server.js can stamp it on
    // the session and /api/diagnostics/session-resources can report it per session. `applied`
    // is false when the profile resolved 'none' for a provider this repo has no MCP-free
    // invocation for (cursor, a plain shell) -- reported honestly rather than implied.
    mcpProfile,
    mcpProfileSource: mcpProfileResolution.source,
    mcpProfileApplied,
    // Set exactly when the rewrite was skipped because the caller
    // already pinned its own MCP config -- '' (falsy) in every other case, including 'full'.
    mcpProfileSkipped,
    cwdIsDirectory,
    resume: resume ? {
      ...resume,
      preflight: resumePreflight,
      cwdInfo: resumeCwdInfo,
      rolloutInfo,
      resolved: metadata.resolved || null,
      agentRow: metadata.resumeAgent || null,
    } : null,
    cwdFallback: fallback,
    existingTitle: metadata.title || null,
    modelPreference: metadata.modelPreference || null,
    configFingerprint,
    healthWarnings,
    blockReason,
    // The launch
    // proceeds even when the gate never turned green (never block a session indefinitely on
    // infrastructure) -- this is the honest record of that decision, absent/empty when the gate
    // was healthy or did not run (non-codex launches). server.js / the UI layer can read this off
    // the launch plan the same way it already reads healthWarnings/blockReason above.
    mcpDegradedAtLaunch: codexHealth?.mcpReadinessGate?.failing?.length
      ? codexHealth.mcpReadinessGate.failing
      : undefined,
    readinessGeneration: publishedReadiness.generation,
    // Pre-spawn suspect durations,
    // threaded through to the [resume] line by server.js's session._preSpawnTimings. -1 means a
    // step did not run this launch, distinct from "ran in 0ms".
    preSpawnTimings: {
      rolloutIdxMs,
      codexCfgMs: Number(codexHealth?.timings?.cfgMs ?? -1),
      skillWalkMs: Number(codexHealth?.timings?.skillWalkMs ?? -1),
    },
    maintenance: {
      mcpAutoConfig,
      readiness: publishedReadiness,
      codexHealth,
      claudeTrustReport,
      cursorAuth: agentType === 'cursor' ? cursorAuthReport(homeDir) : null,
      // Only populated for a maintenanceOnly refresh request -- absent (null) for every
      // real launch, exactly as before this change.
      timing: maintenanceTiming,
    },
  };
}

// Guarded so this file stays require()-able from a test (or any other non-worker context) for
// direct unit coverage of prepareLaunchPlan() -- outside a real worker_threads Worker,
// `parentPort` is null and registering a listener on it would throw at module-load time.
if (parentPort) {
  parentPort.on('message', async message => {
    if (!message || message.type !== 'prepare') return;
    try {
      const result = await runLaunchPlanOperation(message.spec);
      parentPort.postMessage({ type: 'result', requestId: message.requestId, result });
    } catch (error) {
      parentPort.postMessage({
        type: 'error',
        requestId: message.requestId,
        error: { message: String(error?.message || error), code: String(error?.code || '') },
      });
    }
  });
}

module.exports = {
  LAUNCH_PLAN_OPERATIONS,
  runLaunchPlanOperation,
  prepareLaunchPlan,
  applyCodexCompactCap,
  refreshLaunchMaintenance,
  resolveResumeAlias,
  resolvePublishedCliCommand,
  // The `--add-dir` scan the pre-trust step runs over the launch argv (unit-tested directly).
  addDirsOf,
};

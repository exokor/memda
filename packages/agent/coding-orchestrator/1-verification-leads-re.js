// @a4-section coding-orchestrator/1-verification-leads-re -- moved verbatim from ../coding-orchestrator.js (V lines 1162-1517) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let ARTIFACT_CLASSIFICATION_VERSION, FILE_CHANGE_PROMPT_RE, MAX_AGENT_TURNS, NO_CHANGE_TASK_RE,
  VERIFICATION_KEYWORD_RE, WRAPUP_RESERVE_TURNS, _isPathSafeRelative, changedFilesSince, classifyRunArtifacts,
  contentToText, fs, isDeepStrictEqual, normalizeToolCallEvidence, path, stripPathLikeTokens;
srv.$mirrors({
  ARTIFACT_CLASSIFICATION_VERSION: (v) => { ARTIFACT_CLASSIFICATION_VERSION = v; },
  FILE_CHANGE_PROMPT_RE: (v) => { FILE_CHANGE_PROMPT_RE = v; },
  MAX_AGENT_TURNS: (v) => { MAX_AGENT_TURNS = v; }, NO_CHANGE_TASK_RE: (v) => { NO_CHANGE_TASK_RE = v; },
  VERIFICATION_KEYWORD_RE: (v) => { VERIFICATION_KEYWORD_RE = v; },
  WRAPUP_RESERVE_TURNS: (v) => { WRAPUP_RESERVE_TURNS = v; },
  _isPathSafeRelative: (v) => { _isPathSafeRelative = v; },
  changedFilesSince: (v) => { changedFilesSince = v; },
  classifyRunArtifacts: (v) => { classifyRunArtifacts = v; }, contentToText: (v) => { contentToText = v; },
  fs: (v) => { fs = v; }, isDeepStrictEqual: (v) => { isDeepStrictEqual = v; },
  normalizeToolCallEvidence: (v) => { normalizeToolCallEvidence = v; }, path: (v) => { path = v; },
  stripPathLikeTokens: (v) => { stripPathLikeTokens = v; },
});
// @a4-prelude-end
const VERIFICATION_LEADS_RE = /^\s*(screenshot|self[-\s]?critique|visual\s*review|browser[-\s]?screenshot)\b/i;

function isVerificationPrimarySubtask(subtask = {}) {
  const title = String(subtask.title || '');
  if (!VERIFICATION_KEYWORD_RE.test(title)) return false;
  return VERIFICATION_LEADS_RE.test(title);
}

function subtaskRequiresFileChanges(subtask = {}) {
  if (isVerificationPrimarySubtask(subtask)) return false;
  const text = stripPathLikeTokens(`${subtask.title || ''}\n${subtask.prompt || ''}`);
  if (!FILE_CHANGE_PROMPT_RE.test(text)) return false;
  if (NO_CHANGE_TASK_RE.test(text) && !/\b(improve|fix|implement|update|change|edit|modify|apply|make|write|create|build)\b/i.test(text)) {
    return false;
  }
  return true;
}

function toolCallHistoryFromLog(log = []) {
  return (log || []).flatMap((turn) => {
    const results = turn.toolResults || [];
    return (turn.toolCalls || []).map((call, index) => {
      const resultRecord = results[index] || {};
      return normalizeToolCallEvidence(call, resultRecord.result || resultRecord);
    });
  });
}

// Memda's own bookkeeping dir (session snapshots, side-git-snapshot bare
// repos under 'snapshots/<hash>', etc — see coding/side-git-snapshot.js's
// defaultSnapshotsDir()) normally lives outside the repo (~/.memda/data),
// so it never surfaces in `git status`. But nothing stops it from being
// placed inside cwd (tests pin MEMDA_DATA_DIR under the fixture repo for
// isolation; a real checkout could do the same). When that happens, a
// nested bare git repo shows up in git status as a single untracked
// directory entry (git doesn't descend into a nested repo), and
// validateArtifactManifestFiles() throws a hard TypeError on it — it
// resolves to a directory, not a regular file — crashing the entire run
// on memda's own scratch data instead of the classifier ignoring it like
// it already does for '.memda-tmp'. Register it as a scratch root too, so
// it is skipped the same way.
// Async on purpose: this file is a reviewed main-loop zone with a sync_io
// baseline of 0 (tests/main-loop-static-contract.test.js). realpath must not
// block the loop, and the only caller is already async.
async function registeredMemdaScratchRoots(cwd) {
  const roots = ['.memda-tmp'];
  const dataDir = process.env.MEMDA_DATA_DIR || '';
  if (dataDir) {
    // Resolve both sides through realpath before comparing containment: cwd
    // reaching this function has typically already been realpath'd (macOS
    // routes /tmp through a /private symlink), but MEMDA_DATA_DIR is raw
    // env input and may not be — a lexical-only path.relative() would see
    // two different-looking absolute roots for the same physical directory
    // and wrongly conclude the data dir sits outside cwd. realpathSync
    // silently falls back to the unresolved path when the target doesn't
    // exist yet (or isn't reachable), which just means the containment
    // check below correctly finds no match — safe either way.
    const safeRealpath = async (candidate) => {
      try {
        return await fs.promises.realpath(path.resolve(candidate));
      } catch { /* expected: the target may not exist yet or be unreachable; the unresolved path is the correct fallback and the containment check below simply finds no match */
        return path.resolve(candidate);
      }
    };
    const relative = path.relative(await safeRealpath(cwd), await safeRealpath(dataDir));
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) roots.push(relative);
  }
  return roots;
}

async function collectRunArtifactClassification({
  cwd,
  baseline,
  successfulEditTargets,
  artifactObservations,
  requestedPaths,
  artifactProvenanceEnabled = true,
  classifier = classifyRunArtifacts,
}) {
  // git reports an untracked DIRECTORY as a single entry (`.baseline/`), so a
  // directory the run created can reach the artifact manifest, where
  // validateArtifactManifestFiles rejects anything that is not a regular file
  // and throws — killing a finished turn with `internal_error` over the
  // harness's own bookkeeping. A directory is never a deliverable artifact.
  // Drop it, but say so: silently discarding changed paths is how a real
  // deliverable goes missing without anyone noticing.
  const candidateChangedFiles = [...new Set([
    ...await changedFilesSince(cwd, baseline),
    ...successfulEditTargets,
  ])].filter(_isPathSafeRelative).sort();
  const droppedDirectories = [];
  const changedFiles = [];
  for (const file of candidateChangedFiles) {
    let isDirectory = false;
    try {
      isDirectory = (await fs.promises.stat(path.resolve(cwd, file))).isDirectory();
    } catch { /* expected: the path may have been deleted mid-run; a missing path is not a directory and the downstream deletion handling owns it */ }
    if (isDirectory) droppedDirectories.push(file);
    else changedFiles.push(file);
  }
  if (droppedDirectories.length) {
    console.warn(`[memda-coding] artifact scan skipped ${droppedDirectories.length} directory entr${droppedDirectories.length === 1 ? 'y' : 'ies'}: ${droppedDirectories.slice(0, 5).join(', ')}`);
  }
  let artifacts;
  try {
    artifacts = classifier({
      cwd,
      observedFiles: changedFiles,
      observations: [
        ...artifactObservations,
        ...changedFiles.map(file => ({
          path: file,
          intent: 'unknown',
          source: 'filesystem_scan',
          operation: 'modify',
        })),
      ],
      requestedPaths,
      registeredScratchRoots: await registeredMemdaScratchRoots(cwd),
    });
  } catch {
    artifacts = {
      observedFiles: [...changedFiles],
      deliverableFiles: [],
      scratchFiles: [],
      unknownFiles: [...changedFiles],
      unresolvedFiles: [],
      conflicts: [],
      version: ARTIFACT_CLASSIFICATION_VERSION,
      fallback: true,
      errorCode: 'classification_failed',
    };
  }
  return {
    changedFiles,
    artifacts,
    finalizationFiles: artifactProvenanceEnabled
      ? [...new Set([
        ...artifacts.deliverableFiles,
        ...artifacts.unknownFiles,
      ])].sort()
      : [...changedFiles],
  };
}

function collectDeclaredArtifactObservations(call = {}, execution = {}) {
  const observations = [];
  const records = [
    ...(Array.isArray(execution?.artifacts) ? execution.artifacts : []),
    ...(Array.isArray(execution?.result?.artifacts) ? execution.result.artifacts : []),
  ];
  for (const record of records) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
    const hasPath = typeof record.path === 'string' && record.path.trim().length > 0;
    const hasRef = typeof record.ref === 'string' && record.ref.trim().length > 0;
    if (hasPath === hasRef) continue;
    const manifestShaped = Object.hasOwn(record, 'class')
      || Object.hasOwn(record, 'artifactClass')
      || Object.hasOwn(record, 'intentional')
      || Object.hasOwn(record, 'checks');
    if (!manifestShaped && !['intent', 'source', 'operation'].some((field) => Object.hasOwn(record, field))) continue;
    const normalizedRecord = manifestShaped ? {
      ...record,
      intent: record.intent || (record.intentional === false ? 'scratch' : 'deliverable'),
      source: record.source || 'tool_managed',
      operation: record.operation || 'modify',
    } : record;
    const observation = Object.hasOwn(record, 'toolCallId')
      ? { ...normalizedRecord }
      : { ...normalizedRecord, toolCallId: call.id || null };
    if (!observations.some((existing) => isDeepStrictEqual(existing, observation))) {
      observations.push(observation);
    }
  }
  return observations;
}

function isTimeoutOnlyOutput(output) {
  return /^\s*\[Timeout reached\]\s*$/i.test(contentToText(output));
}

// Resolve the run's wall-clock timeout (ms). An explicit timeoutMs always wins.
// Otherwise: headless/automated runs keep the 300s safety cap so CI/background work
// can't hang; interactive runs (a user is present) get 0 = "no deadline" so they run
// until the agent finishes or the user stops them (matches Claude Code / opencode).
// Single source of truth for "is a human present this turn?" — used by both the run
// deadline (resolveRunTimeoutMs) and the in-loop permission/acceptance behavior, so the
// two can never drift. Interactive = no headless/benchmark and not explicitly opted out.
function isInteractiveRun(opts = {}) {
  if (opts.interactive === true) return true;
  if (opts.interactive === false) return false;
  return !opts.headless && !opts.benchmark;
}

function resolveRunTimeoutMs(opts = {}) {
  if (opts.timeoutMs) return opts.timeoutMs;
  const isInteractive = isInteractiveRun(opts);
  return isInteractive ? 0 : 300000;
}

function resolveCodingDeadlinePolicy(opts = {}) {
  if (opts.deadlinePolicy === 'wall' || opts.deadlinePolicy === 'active') return opts.deadlinePolicy;
  // Compatibility for callers that explicitly requested the legacy hard wall
  // deadline. A finite timeout alone is an active-execution budget and pauses
  // while the turn is durably waiting on the user.
  return opts.deadlineIsHard === true ? 'wall' : 'active';
}

function createSuspensionAwareTimer({
  delayMs,
  timeoutBudget = null,
  callback,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  let remainingMs = Math.max(0, Number(delayMs) || 0);
  let activeSince = 0;
  let handle = null;
  let disposed = false;
  let fired = false;

  const disarm = () => {
    if (!handle) return;
    clearTimer(handle);
    handle = null;
    remainingMs = Math.max(0, remainingMs - Math.max(0, now() - activeSince));
  };
  const arm = () => {
    if (disposed || fired || handle) return;
    activeSince = now();
    handle = setTimer(() => {
      handle = null;
      fired = true;
      callback?.();
    }, remainingMs);
    handle?.unref?.();
  };
  const applyState = (state = {}) => {
    const approvalPaused = state.approvalPaused === true
      || (state.approvalPaused == null && state.paused === true);
    if (approvalPaused) disarm();
    else arm();
  };
  const unsubscribe = typeof timeoutBudget?.subscribe === 'function'
    ? timeoutBudget.subscribe(applyState)
    : null;
  if (!unsubscribe) applyState(timeoutBudget?.snapshot?.() || {});

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      disarm();
      unsubscribe?.();
    },
    remainingMs: () => remainingMs,
  };
}

function resolveDeadlineWrapupDelayMs({
  deadlineMs,
  nowMs = Date.now(),
  reserveMs = 0,
  injectedDelayMs = null,
} = {}) {
  const injected = Number(injectedDelayMs);
  if (injectedDelayMs != null && Number.isFinite(injected) && injected >= 0) {
    return Math.min(Math.floor(injected), 2_147_483_647);
  }
  const deadline = Number(deadlineMs);
  const now = Number(nowMs);
  const reserve = Math.max(0, Number(reserveMs) || 0);
  if (!Number.isFinite(deadline) || !Number.isFinite(now)) return null;
  return Math.min(Math.max(0, Math.floor(deadline - now - reserve)), 2_147_483_647);
}

function resolveAgentTurnBudget({ interactive = false, maxTurns, defaultMaxTurns = MAX_AGENT_TURNS } = {}) {
  const explicit = Number(maxTurns);
  if (Number.isFinite(explicit) && explicit > 0) return Math.floor(explicit);
  return interactive ? Infinity : defaultMaxTurns;
}

// Turns the caller-facing "usable tool-turn
// budget" (`turns`) into the loop's actual round accounting once a reserved
// wrap-up round is added on top of it.
//   total  — how many rounds the engine's loop actually runs (its maxTurns()).
//   usable — how many of those rounds still carry tools; also the count shown
//            to the model in the <budget> fragment ("Turn N of usable").
//   stripAt — the turnIndex (0-based) at which tools get stripped and the
//            max-steps wrap-up directive is injected.
// `reserveOn=false` reproduces the exact accounting: no reserved
// round, tools strip on the last budgeted turn (stripAt = turns - 1).
// The reserve never pushes `total` past `absoluteMax` — when `turns` is
// already at (or above) the absolute ceiling, the reserve eats into the
// usable budget instead (degenerate case: usable = absoluteMax - reserve).
// Infinity (interactive, no explicit maxTurns) passes through unchanged.
//   wasClamped — true when the requested `turns + reserve` collided with
//            `absoluteMax` and had to be capped. `usable` above already
//            reflects the effective (post-clamp) count — this field just
//            makes that fact explicit and testable instead of a number the
//            caller has to infer was silently reduced.
function resolveTurnAccounting({
  turns,
  absoluteMax = Infinity,
  reserveOn = true,
  reserve = WRAPUP_RESERVE_TURNS,
} = {}) {
  if (!Number.isFinite(turns)) {
    return { total: Infinity, usable: Infinity, stripAt: Infinity, wasClamped: false };
  }
  if (!reserveOn) {
    return { total: turns, usable: turns, stripAt: turns - 1, wasClamped: false };
  }
  const requestedTotal = turns + reserve;
  const total = Math.min(requestedTotal, absoluteMax);
  const wasClamped = requestedTotal > absoluteMax;
  const usable = total - reserve;
  return { total, usable, stripAt: usable, wasClamped };
}

// Compact-and-continue gate (pure, so it's unit-testable). Returns true when an
// interactive coding run that is STILL making progress has reached its turn-budget
// edge and should be extended (instead of force-stripping tools into a "summarize
// what's left" dead-end). Extends only when: enabled + interactive, at the cap edge,
// extension + absolute-ceiling budget remains, recent tool activity actually succeeded,
// and it isn't spinning on one identical call (the doom-loop detector owns that case).
function shouldExtendInteractiveBudget({
  enabled, interactive, turnIndex, turns, turnExtensions,
  maxExtensions, absoluteMax, recent = [], doomThreshold = 3, noProgressStreak = 0,
  hasUnfinishedTodos = false,
} = {}) {
  if (!enabled || !interactive) return false;
  if (turnIndex < turns - 1) return false;
  // Always-enforced backstops — even a todo-driven run must respect the true
  // ceiling and the identical-call doom-loop detector (that detector, not this
  // gate, owns the spinning case).
  if (turns >= absoluteMax) return false;
  const looping = recent.length >= doomThreshold
    && recent.every(c => c.name === recent[0].name && c.inputHash === recent[0].inputHash);
  if (looping) return false;
  // Todo-progress override (Codex-style continue_if_idle): while the model's own
  // plan still has unfinished items, keep extending regardless of the extension
  // count or a recent no-progress streak — those gates exist to stop a run that
  // has nothing left to do, which is not true while todos remain. The bounded
  // safety net for a STALLED todo-driven run lives in the progress-resetting
  // completion-audit redrive cap (MEMDA_MAX_TODO_CONTINUATIONS), not here.
  if (hasUnfinishedTodos) return true;
  if (turnExtensions >= maxExtensions) return false;
  // Mid-stall guard: recent turns produced no tool calls and were re-driven by the
  // doom-loop breaker (see noProgressRedriveStreak below) — extending the budget
  // here would just buy the monologue more turns to loop in, not more progress.
  if (noProgressStreak > 0) return false;
  if (!recent.some(c => c && c.ok === true)) return false;
  return true;
}
// @a4-epilogue-begin
srv.$provide({
  get subtaskRequiresFileChanges() { return subtaskRequiresFileChanges; },
  get toolCallHistoryFromLog() { return toolCallHistoryFromLog; },
  get collectRunArtifactClassification() { return collectRunArtifactClassification; },
  get collectDeclaredArtifactObservations() { return collectDeclaredArtifactObservations; },
  get isTimeoutOnlyOutput() { return isTimeoutOnlyOutput; },
  get isInteractiveRun() { return isInteractiveRun; },
  get resolveRunTimeoutMs() { return resolveRunTimeoutMs; },
  get resolveCodingDeadlinePolicy() { return resolveCodingDeadlinePolicy; },
  get createSuspensionAwareTimer() { return createSuspensionAwareTimer; },
  get resolveDeadlineWrapupDelayMs() { return resolveDeadlineWrapupDelayMs; },
  get resolveAgentTurnBudget() { return resolveAgentTurnBudget; },
  get resolveTurnAccounting() { return resolveTurnAccounting; },
  get shouldExtendInteractiveBudget() { return shouldExtendInteractiveBudget; },
}, 'fffffffffffff');
}; // @a4-epilogue-end

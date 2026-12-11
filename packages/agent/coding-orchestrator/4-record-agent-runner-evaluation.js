// @a4-section coding-orchestrator/4-record-agent-runner-evaluation -- moved verbatim from ../coding-orchestrator.js (V lines 3771-4866) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let MAX_CUMULATIVE_CONTEXT, MAX_DIFF_SIZE, agentRunners, bestEffortTelemetry, brainWrite, buildAcceptanceContract,
  buildPlannerRecoveryPlan, buildPlanningPrompt, buildSubtaskPrompt, changedFilesTouchFrontend,
  classifySubtaskPhase, codingContext, codingQuorum, codingReview, collectEmptyChangedFiles, crypto,
  execFileAsync, fsp, getDataDir, getDefaultConfig, getShadow, isCliRouteListed, isLegitimateNoEditResponse,
  isProviderFailureRecoverableByCli, isTimeoutOnlyOutput, loadRequestedSkillInstructions, parsePlan,
  parsePromptCapabilityHints, path, resolveCodingCapabilities, resolvePromptCapabilities,
  runAcceptanceValidators, runAgentLoopUnaccounted, runHeadless, runPlannerExploration, runPlannerPrompt,
  shouldRecoverPlannerParseFailure, subtaskRequiresFileChanges, summarizeValidatorFailures, tmpRoot,
  toolCallHistoryFromLog, withCodingUsageContext, writeCheckpoint;
srv.$mirrors({
  MAX_CUMULATIVE_CONTEXT: (v) => { MAX_CUMULATIVE_CONTEXT = v; }, MAX_DIFF_SIZE: (v) => { MAX_DIFF_SIZE = v; },
  agentRunners: (v) => { agentRunners = v; }, bestEffortTelemetry: (v) => { bestEffortTelemetry = v; },
  brainWrite: (v) => { brainWrite = v; }, buildAcceptanceContract: (v) => { buildAcceptanceContract = v; },
  buildPlannerRecoveryPlan: (v) => { buildPlannerRecoveryPlan = v; },
  buildPlanningPrompt: (v) => { buildPlanningPrompt = v; },
  buildSubtaskPrompt: (v) => { buildSubtaskPrompt = v; },
  changedFilesTouchFrontend: (v) => { changedFilesTouchFrontend = v; },
  classifySubtaskPhase: (v) => { classifySubtaskPhase = v; }, codingContext: (v) => { codingContext = v; },
  codingQuorum: (v) => { codingQuorum = v; }, codingReview: (v) => { codingReview = v; },
  collectEmptyChangedFiles: (v) => { collectEmptyChangedFiles = v; }, crypto: (v) => { crypto = v; },
  execFileAsync: (v) => { execFileAsync = v; }, fsp: (v) => { fsp = v; },
  getDataDir: (v) => { getDataDir = v; }, getDefaultConfig: (v) => { getDefaultConfig = v; },
  getShadow: (v) => { getShadow = v; }, isCliRouteListed: (v) => { isCliRouteListed = v; },
  isLegitimateNoEditResponse: (v) => { isLegitimateNoEditResponse = v; },
  isProviderFailureRecoverableByCli: (v) => { isProviderFailureRecoverableByCli = v; },
  isTimeoutOnlyOutput: (v) => { isTimeoutOnlyOutput = v; },
  loadRequestedSkillInstructions: (v) => { loadRequestedSkillInstructions = v; },
  parsePlan: (v) => { parsePlan = v; }, parsePromptCapabilityHints: (v) => { parsePromptCapabilityHints = v; },
  path: (v) => { path = v; }, resolveCodingCapabilities: (v) => { resolveCodingCapabilities = v; },
  resolvePromptCapabilities: (v) => { resolvePromptCapabilities = v; },
  runAcceptanceValidators: (v) => { runAcceptanceValidators = v; },
  runAgentLoopUnaccounted: (v) => { runAgentLoopUnaccounted = v; }, runHeadless: (v) => { runHeadless = v; },
  runPlannerExploration: (v) => { runPlannerExploration = v; },
  runPlannerPrompt: (v) => { runPlannerPrompt = v; },
  shouldRecoverPlannerParseFailure: (v) => { shouldRecoverPlannerParseFailure = v; },
  subtaskRequiresFileChanges: (v) => { subtaskRequiresFileChanges = v; },
  summarizeValidatorFailures: (v) => { summarizeValidatorFailures = v; }, tmpRoot: (v) => { tmpRoot = v; },
  toolCallHistoryFromLog: (v) => { toolCallHistoryFromLog = v; },
  withCodingUsageContext: (v) => { withCodingUsageContext = v; },
  writeCheckpoint: (v) => { writeCheckpoint = v; },
});
// @a4-prelude-end

function recordAgentRunnerEvaluation(brain, entry = {}) {
  if (!brain?.insertAgentRunnerEvaluation || !entry.runnerId) return;
  bestEffortTelemetry('coding.agent_runner_evaluation', () => brainWrite('insertAgentRunnerEvaluation', entry));
}

/**
 * Runs test command. Returns { success, output }.
 */
async function runTests(cwd, testCommand) {
  try {
    const { stdout, stderr } = await execFileAsync('sh', ['-c', testCommand], {
      cwd,
      timeout: 120000,
    });
    return { success: true, output: (stdout || '') + (stderr || '') };
  } catch (e) {
    return { success: false, output: ((e.stdout || '') + (e.stderr || '')) };
  }
}

function _isPathSafeRelative(relPath) {
  if (!relPath || path.isAbsolute(relPath)) return false;
  const segments = process.platform === 'win32' ? relPath.split(/[\\/]+/) : relPath.split('/');
  return !segments.includes('..');
}

function resolveModelId(requestedModel, provider, brain = null) {
  if (requestedModel) return requestedModel;
  const role = require('./llm/model-roles').resolveRoleModel(brain || require('./brain'), { role: 'coding' });
  // A provider of another type than the role's must not be sent the role's model name.
  if (provider?.type && role.providerType && provider.type !== role.providerType) {
    return require('./llm/client').getDefaultModelForProvider(provider.type);
  }
  return role.model;
}

async function realpathBestEffort(filePath) {
  const resolved = path.resolve(filePath);
  let current = resolved;
  const suffix = [];
  while (true) {
    try {
      return path.join(await fsp.realpath(current), ...suffix);
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return resolved;
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

async function isWithinDirectory(filePath, directory) {
  const [resolvedFile, resolvedDir] = await Promise.all([
    realpathBestEffort(filePath),
    realpathBestEffort(directory),
  ]);
  return resolvedFile === resolvedDir || resolvedFile.startsWith(resolvedDir + path.sep);
}

async function isGitRepository(cwd) {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd,
      timeout: 5000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return stdout.trim() === 'true';
  } catch {
    return false;
  }
}

async function getGitChangedFiles(cwd) {
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
      cwd,
      timeout: 10000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 2 * 1024 * 1024,
    });
    const files = new Set();
    const records = stdout.split('\0');
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];
      if (!record) continue;
      const status = record.slice(0, 2);
      const rel = record.slice(3);
      if (_isPathSafeRelative(rel)) files.add(rel);
      if (/[RC]/.test(status)) index += 1;
    }
    return files;
  } catch {
    // A status read that FAILED is not a clean tree (a sandboxed run can leave an empty
    // .git/commondir + .git/gitdir, making `git status` exit 128, and the swallowed empty Set reported
    // the run's own writes as changedFiles: []). Mark the observation instead — non-enumerable, so every existing
    // Set caller still sees an empty Set — and let workspace-change-baseline.js route it to the mtime scan.
    return unavailableChangedFiles();
  }
}

// Directories we never descend into when scanning a non-git working tree for changes.
// Dependency/build/VCS dirs would balloon the walk and never represent the agent's edits.
const _CHANGED_SCAN_SKIP_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'bower_components', '.next', '.nuxt',
  'dist', 'build', 'out', 'target', 'vendor', '.venv', 'venv', '__pycache__',
  '.cache', '.turbo', '.gradle', '.idea', '.vscode', 'coverage', '.parcel-cache',
]);

// Run change detection lives in its own pure, dependency-injected module: coding-orchestrator.js is under a
// frozen line cap, and "a status read that FAILED is not an empty tree" needs its own executable contract
// (coding/workspace-change-baseline.js). The names below are unchanged for
// every caller and for the test exports.
let createWorkspaceChangeBaseline, unavailableChangedFiles; srv.$step(() => { ({
  createWorkspaceChangeBaseline,
  unavailableChangedFiles,
} = require('./coding/workspace-change-baseline')); }, 'const');

let captureChangedFilesBaseline, changedFilesSince; srv.$step(() => { ({ captureChangedFilesBaseline, changedFilesSince } = createWorkspaceChangeBaseline({
  isGitRepository,
  getGitChangedFiles,
  collectFilesModifiedSince,
})); }, 'const');

// Walks a non-git working tree and returns relative paths of files created or modified
// at/after `sinceMs`. Bounded (skip-dirs + entry/result caps) so a huge tree — e.g. a
// folder holding a multi-hundred-MB archive — can't make change detection runaway.
async function collectFilesModifiedSince(cwd, sinceMs, { maxEntries = 60000, maxResults = 5000 } = {}) {
  const results = [];
  let visited = 0;
  const stack = [''];
  while (stack.length) {
    const relDir = stack.pop();
    let entries;
    try {
      entries = await fsp.readdir(path.join(cwd, relDir), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (visited++ >= maxEntries || results.length >= maxResults) return results;
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (_CHANGED_SCAN_SKIP_DIRS.has(ent.name)) continue;
        stack.push(rel);
      } else if (ent.isFile()) {
        if (ent.name === '.DS_Store') continue;
        let st;
        try {
          st = await fsp.stat(path.join(cwd, rel));
        } catch {
          continue;
        }
        if (st.mtimeMs >= sinceMs && _isPathSafeRelative(rel)) results.push(rel);
      }
      // Symlinks (and other non-file/non-dir entries) are intentionally skipped to avoid
      // following them out of the working tree or into cycles.
    }
  }
  return results;
}

async function getGitTrackedAndUntrackedFiles(cwd) {
  try {
    const { stdout } = await execFileAsync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      cwd,
      timeout: 10000,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout.split('\0').filter(_isPathSafeRelative);
  } catch {
    return [];
  }
}

async function captureSubtaskSnapshot(snapshot, cwd) {
  const baselineUntracked = new Set();
  try {
    const { stdout } = await execFileAsync('git', ['ls-files', '-z', '--others', '--exclude-standard'], {
      cwd,
      timeout: 10000,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    });
    const untracked = stdout.split('\0').filter(_isPathSafeRelative);
    for (const rel of untracked) baselineUntracked.add(rel);
  } catch { /* expected: git ls-files --others for the untracked baseline — fails when cwd is not a git repo; the rollback's own ls-files below fails the same way, so no untracked file is ever deleted */ }

  for (const rel of await getGitTrackedAndUntrackedFiles(cwd)) {
    const fullPath = path.join(cwd, rel);
    try { await snapshot.capture(fullPath); } catch { /* expected: snapshot.capture of one listed file — ENOENT/EACCES when the file vanished or is unreadable between ls-files and capture; that file is simply absent from the rollback snapshot */ }
  }
  return baselineUntracked;
}

async function restoreSubtaskSnapshot(snapshot, cwd, baselineUntracked) {
  await snapshot.revertAll();
  try {
    const { stdout } = await execFileAsync('git', ['ls-files', '-z', '--others', '--exclude-standard'], {
      cwd,
      timeout: 10000,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    });
    const currentUntracked = stdout.split('\0').filter(_isPathSafeRelative);
    for (const rel of currentUntracked) {
      if (baselineUntracked.has(rel)) continue;
      const fullPath = path.join(cwd, rel);
      try {
        if ((await fsp.stat(fullPath)).isFile()) await fsp.unlink(fullPath);
      } catch (error) { if (error?.code !== 'ENOENT') console.warn(`[coding] rollback could not remove agent-created file ${rel}: ${error?.message || error}`); }
    }
  } catch { /* expected: git ls-files --others during rollback — fails when cwd is not a git repo (the baseline capture above failed identically); there is no untracked-file list to reconcile */ }
}

/**
 * Gets diff for review. Checks unstaged, staged, and committed. Cap at 50KB.
 */
async function getGitDiff(cwd) {
  // Try unstaged
  try {
    const { stdout } = await execFileAsync('git', ['diff'], { cwd });
    if (stdout.trim()) return stdout.slice(0, MAX_DIFF_SIZE);
  } catch { /* expected: git diff (unstaged) — fails when cwd is not a git repo; the staged and committed probes below are tried next */ }

  // Try staged
  try {
    const { stdout } = await execFileAsync('git', ['diff', '--cached'], { cwd });
    if (stdout.trim()) return stdout.slice(0, MAX_DIFF_SIZE);
  } catch { /* expected: git diff --cached — fails when cwd is not a git repo (the unstaged probe failed the same way); the committed probe below is the last resort */ }

  // Try committed
  try {
    const { stdout } = await execFileAsync('git', ['diff', 'HEAD~1', 'HEAD'], { cwd });
    if (stdout.trim()) return stdout.slice(0, MAX_DIFF_SIZE);
  } catch { /* expected: git diff HEAD~1 HEAD — fails outside a git repo or on a single-commit history where HEAD~1 does not exist; an empty diff tells the reviewer there is nothing to review */ }

  return '';
}

async function getGitDiffForFiles(cwd, files) {
  const safeFiles = (files || []).filter(_isPathSafeRelative);
  if (safeFiles.length === 0) return '';
  const gitOutput = async (args, { acceptDiffExit = false } = {}) => {
    try {
      const { stdout } = await execFileAsync('git', args, { cwd, maxBuffer: MAX_DIFF_SIZE * 2 });
      return String(stdout || '');
    } catch (err) {
      if (acceptDiffExit && err?.code === 1) return String(err.stdout || '');
      return '';
    }
  };
  const chunks = [];
  // HEAD gives one coherent view containing both staged and unstaged changes.
  // An unborn repository has no HEAD, so fall back to the two layers.
  const againstHead = await gitOutput(['diff', 'HEAD', '--', ...safeFiles]);
  if (againstHead.trim()) chunks.push(againstHead);
  else {
    const unstaged = await gitOutput(['diff', '--', ...safeFiles]);
    const staged = await gitOutput(['diff', '--cached', '--', ...safeFiles]);
    if (unstaged.trim()) chunks.push(unstaged);
    if (staged.trim()) chunks.push(staged);
  }

  // Git diff omits untracked files. Give the reviewer a normal add-file patch
  // without staging or otherwise mutating the user's index.
  const untracked = (await gitOutput(['ls-files', '--others', '--exclude-standard', '--', ...safeFiles]))
    .split('\n').map((entry) => entry.trim()).filter(_isPathSafeRelative);
  for (const file of untracked) {
    const patch = await gitOutput(['diff', '--no-index', '--', '/dev/null', file], { acceptDiffExit: true });
    if (patch.trim()) chunks.push(patch);
    if (chunks.reduce((total, chunk) => total + chunk.length, 0) >= MAX_DIFF_SIZE) break;
  }
  return chunks.join('\n').slice(0, MAX_DIFF_SIZE);
}

/**
 * Assembles context, builds planning prompt, runs headless Claude, parses plan.
 */
async function plan(request, cwd, options = {}) {
  const config = { ...getDefaultConfig(), ...options };
  const { onProgress } = options;
  if (options.brain) config._brain = options.brain;
  const promptCapabilityHints = options.promptCapabilityHints || parsePromptCapabilityHints(request);
  const capabilities = resolveCodingCapabilities({ ...options, promptCapabilityHints }, {
    cwd,
    brain: options.brain || null,
  });
  config._promptCapabilityHints = promptCapabilityHints;

  if (onProgress) onProgress({ phase: 'planning', step: -1, message: 'Assembling context...' });

  // Assemble context
  const context = await codingContext.assembleContext(request, cwd, {
    brain: options.brain,
    mcpClient: capabilities.mcpClient,
  });

  // Resolve test command
  if (config.test_command === 'auto') {
    config.test_command = context.testCommand || null;
  }

  let promptCapabilities = await resolvePromptCapabilities({
    prompt: request,
    cwd,
    skillRunner: capabilities.skillRunner,
    mcpClient: capabilities.mcpClient,
  });
  promptCapabilities = await loadRequestedSkillInstructions(promptCapabilities, capabilities.skillRunner);
  config._promptCapabilities = promptCapabilities;

  if (options.brain) {
    try {
      const workflowService = require('./routing/workflow-service');
      await workflowService.seedTemplates(options.brain);
      const workflowMatch = await workflowService.matchWorkflowAsync(options.brain, request);
      config._workflowMatch = workflowMatch;
      const accepted = workflowMatch.matched && (workflowMatch.confidence >= 0.85 || options.acceptWorkflow === true);
      if (accepted) {
        const workflow = workflowMatch.workflow;
        const planObj = {
          summary: `Workflow: ${workflow.name}`,
          subtasks: workflow.nodes.filter(node => node.enabled).map(node => ({
            id: node.id,
            title: node.name,
            prompt: node.instruction
              .replace(/\{\{request\}\}/g, request)
              .replace(/\{\{prior\.([\w-]+)\}\}/g, (_, id) => `output from workflow step ${id}`),
            phase: node.phase,
            workflow_node_id: node.id,
            workflow_runner: node.runner,
            workflow_tool_mode: node.toolMode,
            workflow_gate: node.gate,
          })),
          workflow_id: workflow.id,
          workflow_version: workflow.version,
        };
        config._workflow = workflow;
        if (onProgress) onProgress({ phase: 'planning', step: -1, message: `Workflow matched: ${workflow.name}`, detail: { confidence: workflowMatch.confidence, source: workflowMatch.source } });
        return { plan: planObj, context, config, capabilities, promptCapabilities, workflowMatch };
      }
      if (workflowMatch.matched && onProgress) {
        onProgress({ phase: 'planning', step: -1, message: `Workflow suggested: ${workflowMatch.workflow.name}`, detail: { confidence: workflowMatch.confidence, requiresConfirmation: true } });
      }
    } catch (err) {
      if (onProgress) onProgress({ phase: 'planning', step: -1, message: 'Workflow matching unavailable; using normal planning', detail: { error: err.message } });
    }
  }

  const exploration = await runPlannerExploration(request, context, config, {
    cwd,
    onProgress,
    promptCapabilities,
    promptCapabilityHints,
    brain: options.brain,
  });
  if (exploration?.success && exploration.output) {
    context.plannerNotes = exploration.output;
  }

  // Build planning prompt
  const prompt = buildPlanningPrompt(request, context, { max_subtasks: config.max_subtasks });

  if (onProgress) onProgress({ phase: 'planning', step: -1, message: 'Generating plan...' });

  // Run LLM for planning — prefer agent loop (model-agnostic), fall back to CLI
  const useCli = config.use_cli || process.env.MEMDA_CODING_USE_CLI === 'true';
  let result = useCli
    ? await runHeadless(prompt, { cwd, timeoutMs: config.subtask_timeout_ms, budgetUsd: config.subtask_budget_usd, runnerId: config.agent_runner, model: config.model, mode: 'plan', permissionMode: config.permissionMode })
    : await runPlannerPrompt(prompt, {
        cwd,
        timeoutMs: config.planner_timeout_ms || config.subtask_timeout_ms,
        provider: config.provider,
        model: config.model,
        thinking: config.planner_thinking ?? config.thinking,
        reasoningEffort: config.reasoningEffort,
        options: config.options,
        temperature: config.planner_temperature ?? config.temperature,
        maxTokens: config.planner_max_tokens,
        onProgress,
      });
  if (!useCli // Only for a listed route.
    && !result.success
    && !config.provider
    && config.allowCliFallback !== false
    && isProviderFailureRecoverableByCli(result.providerError)
    && isCliRouteListed(options.brain, config.agent_runner || 'claude-code')) {
    if (onProgress) onProgress({ type: 'cli_fallback', phase: 'planning', step: -1, message: `Falling back to ${config.agent_runner}`, detail: { reason: result.stderr } });
    result = await runHeadless(prompt, {
      cwd,
      timeoutMs: config.subtask_timeout_ms,
      budgetUsd: config.subtask_budget_usd,
      runnerId: config.agent_runner,
      model: config.model,
      mode: 'plan',
      permissionMode: config.permissionMode,
    });
  }

  if (!result.success && !result.output) {
    throw new Error(`Planning failed: ${result.stderr || 'no output'}`);
  }

  // Shadow the planning phase (fire-and-forget)
  if (options.brain) {
    bestEffortTelemetry('coding.shadow.planning', () => getShadow().runCodingShadow({ prompt, primaryResponse: result.output || '', taskType: 'coding:planning', brain: options.brain }));
  }

  // Parse plan from output. Runners normalize `result.output` to the
  // model's text (claude-code's claude-cli wrapper is unwrapped at the
  // runner layer; see extractClaudeOutput). When parsing fails and
  // MEMDA_PLAN_DEBUG=1, dump prompt + output for diagnosis.
  let planObj;
  try {
    planObj = parsePlan(result.output);
  } catch (parseErr) {
    // Never write to the caught value's `.message`. Rebind a local to a wrapped copy
    // so buildPlannerRecoveryPlan, the progress detail and the throw all see today's exact text.
    let planErr = parseErr;
    if (!result.success) {
      planErr = new Error(`Planning failed before producing valid JSON (${result.stderr || 'provider error'}): ${parseErr.message}`, { cause: parseErr });
      if (parseErr && parseErr.code !== undefined) planErr.code = parseErr.code;
    }
    if (shouldRecoverPlannerParseFailure({ request, output: result.output, cwd })) {
      if (onProgress) {
        onProgress({
          type: 'planning_recovery',
          phase: 'planning',
          step: -1,
          message: 'Planner returned unstructured output; recovering with a direct implementation subtask.',
          detail: { reason: planErr.message },
        });
      }
      planObj = buildPlannerRecoveryPlan(request, context, planErr, result.output);
      config._planningRecovery = planObj.planning_recovery;
    } else {
      if (process.env.MEMDA_PLAN_DEBUG) {
        const dumpPath = path.join(
          process.env.MEMDA_DATA_DIR || tmpRoot({ dataDir: getDataDir() }),
          `planner-debug-${Date.now()}.txt`,
        );
        try {
          await fsp.writeFile(
            dumpPath,
            `=== prompt ===\n${prompt}\n\n=== output ===\n${result.output || ''}\n\n=== outputRaw ===\n${result.outputRaw || ''}\n`,
          );
          planErr = new Error(`${planErr.message} (planner debug dumped to ${dumpPath})`, { cause: planErr });
          if (parseErr && parseErr.code !== undefined) planErr.code = parseErr.code;
        } catch { /* expected: writeFile of the planner debug dump — an unwritable MEMDA_DATA_DIR leaves planErr without the dump path; the parse error itself is still thrown below */ }
      }
      throw planErr;
    }
  }

  // Enforce max_subtasks
  if (planObj.subtasks.length > config.max_subtasks) {
    planObj.subtasks = planObj.subtasks.slice(0, config.max_subtasks);
  }

  if (onProgress) onProgress({ phase: 'planning', step: -1, message: `Plan generated: ${planObj.subtasks.length} subtasks` });

  return { plan: planObj, context, config, capabilities, promptCapabilities };
}

/**
 * Main execution loop. For each subtask: build prompt, run headless, verify, checkpoint.
 */
async function execute(planData, { cwd, onProgress, startFrom = 0 } = {}) {
  const { plan: planObj, context, config } = planData;
  const capabilities = planData.capabilities || resolveCodingCapabilities({
    ...(config || {}),
    promptCapabilityHints: config?._promptCapabilityHints,
  }, {
    cwd,
    brain: config?._brain || null,
  });
  const promptCapabilityHints = config?._promptCapabilityHints || planData.promptCapabilities?.hints || parsePromptCapabilityHints('');
  const promptCapabilities = config?._promptCapabilities || planData.promptCapabilities || null;
  const subtasks = planObj.subtasks;
  const sessionIds = [];
  const allScreenshots = []; // aggregated across subtasks; drives visual review
  const statePath = path.join(cwd, `.coding-orchestrator-state-${Date.now()}.json`);
  let budgetUsed = 0;
  let cumulativeContext = '';
  const { SnapshotManager } = require('./tools/snapshot');
  const enforceDiffBasedCompletion = await isGitRepository(cwd);
  const preExistingDirtyFiles = await getGitChangedFiles(cwd);
  const agentChangedFiles = new Set();

  // Create or switch to branch
  try {
    await execFileAsync('git', ['checkout', '-b', planObj.branch_name], { cwd });
  } catch {
    try {
      await execFileAsync('git', ['checkout', planObj.branch_name], { cwd });
    } catch { /* expected: git checkout <existing branch> after checkout -b failed — fails when cwd is not a git repo or the branch is already checked out; subtasks run on the current branch and getGitChangedFiles reports against it */ }
  }

  for (let i = startFrom; i < subtasks.length; i++) {
    const subtask = subtasks[i];

    if (onProgress) {
      onProgress({ type: 'subtask_start', index: i, title: subtask.title });
    }

    // Budget guard
    if (budgetUsed >= config.total_budget_usd) {
      return {
        success: false,
        completed: i,
        session_ids: sessionIds,
        state_path: statePath,
        error: 'Budget exceeded',
        failed_subtask: i,
        files_changed: [...agentChangedFiles],
        pre_existing_dirty_files: [...preExistingDirtyFiles],
      };
    }

    let succeeded = false;
    let lastError = '';

    // Snapshot current file state before subtask attempts (6k).
    // Capture clean tracked files too: a failed attempt can corrupt a file
    // that was clean at subtask start, and retries must not inherit it.
    const snapshot = new SnapshotManager(cwd);
    const baselineUntracked = await captureSubtaskSnapshot(snapshot, cwd);

    for (let retry = 0; retry <= config.max_retries; retry++) {
      if (retry > 0 && budgetUsed >= config.total_budget_usd) {
        lastError = `Budget exceeded after ${retry} failed attempt(s)`;
        break;
      }

      // Build subtask prompt — use semantic compaction instead of blunt truncation
      let cappedContext = cumulativeContext;
      if (cumulativeContext.length > MAX_CUMULATIVE_CONTEXT) {
        try {
          const { compactContext } = require('./runtime/evaluation/context-compactor');
          cappedContext = compactContext(cumulativeContext, MAX_CUMULATIVE_CONTEXT);
        } catch {
          cappedContext = cumulativeContext.slice(-MAX_CUMULATIVE_CONTEXT);
        }
      }

      const prompt = buildSubtaskPrompt(subtask, cappedContext, context.claudeMd);
      const subtaskPhase = classifySubtaskPhase(subtask);
      const requiresFileChanges = subtaskRequiresFileChanges(subtask);
      const attemptStartDirtyFiles = await getGitChangedFiles(cwd);

      // Per-subtask model selection
      let subtaskModel = config.model;
      let modelReason = 'default';
      if (planData.config._brain) {
        try {
          const { getModelForPhase } = require('./evaluation/phase-detector');
          const recommendation = getModelForPhase(subtaskPhase, planData.config._brain);
          if (recommendation) {
            subtaskModel = recommendation.modelId;
            modelReason = recommendation.reason;
          }
          if (onProgress) onProgress({ type: 'model_selected', index: i, model: subtaskModel, phase: subtaskPhase, reason: modelReason });
        } catch { /* expected: getModelForPhase over the brain's phase evaluations — an absent evaluation table or unreadable brain yields no recommendation, so subtaskModel stays the configured default and the model_selected event names that reason */ }
      }

      // Run LLM — prefer agent loop (model-agnostic), fall back to CLI
      const useCli = config.use_cli || process.env.MEMDA_CODING_USE_CLI === 'true';
      let selectedRunner = config.agent_runner;
      if (useCli && (!selectedRunner || selectedRunner === 'auto')) {
        try {
          const { selectBestAgentRunner } = require('./evaluation/agent-router');
          const selected = selectBestAgentRunner(subtaskPhase, agentRunners.listAgentRunners(), planData.config._brain);
          selectedRunner = selected?.runnerId || 'claude-code';
          if (onProgress) onProgress({ type: 'agent_runner_selected', index: i, runnerId: selectedRunner, phase: subtaskPhase, score: selected?.score });
        } catch {
          selectedRunner = 'claude-code';
        }
      }
      const result = useCli
        ? await runHeadless(prompt, { cwd, timeoutMs: config.subtask_timeout_ms, budgetUsd: config.subtask_budget_usd, runnerId: selectedRunner, model: subtaskModel, mode: 'build', permissionMode: config.permissionMode, maxTurns: config.subtask_max_turns })
        : await runAgentLoop(prompt, {
            cwd,
            timeoutMs: config.subtask_timeout_ms,
            maxTurns: config.subtask_max_turns,
            provider: config.provider,
            model: subtaskModel,
            thinking: config.thinking,
            reasoningEffort: config.reasoningEffort,
            options: config.options,
            mode: 'build',
            onProgress: onProgress ? (evt) => onProgress({ ...evt, step: i }) : undefined,
            headless: config.headless,
            benchmark: config.benchmark,
            headlessPolicy: config.headlessPolicy,
            permissionTimeoutMs: config.permissionTimeoutMs,
            brain: config._brain || null,
            mcpClient: capabilities.mcpClient,
            skillRunner: capabilities.skillRunner,
            promptCapabilityHints,
            promptCapabilities,
          });

      sessionIds.push(result.sessionId);
      if (Array.isArray(result.screenshots)) allScreenshots.push(...result.screenshots);
      budgetUsed += config.subtask_budget_usd;
      const attemptChangedFiles = await changedFilesSince(cwd, attemptStartDirtyFiles);
      const reportedChangedFiles = Array.isArray(result.changedFiles) ? result.changedFiles : [];
      const changedFilesForValidation = [...new Set([...reportedChangedFiles, ...attemptChangedFiles])];
      const acceptanceContract = buildAcceptanceContract({
        request: subtask.prompt || subtask.title || '',
        subtask,
        changedFiles: changedFilesForValidation,
        frontend: changedFilesTouchFrontend(changedFilesForValidation),
        requiresFileChanges,
      });

      if (isTimeoutOnlyOutput(result.output)) {
        lastError = `Subtask timed out before producing a usable result${result.stderr ? `: ${result.stderr}` : ''}`;
        if (onProgress) onProgress({ type: 'retry', index: i, retry, error: lastError });
        if (retry < config.max_retries) await restoreSubtaskSnapshot(snapshot, cwd, baselineUntracked);
        continue;
      }

      if (!result.success && !result.output) {
        lastError = `Headless session failed: ${result.stderr || 'no output'}`;
        if (onProgress) onProgress({ type: 'retry', index: i, retry, error: lastError });
        // Revert files to pre-subtask state before retrying (6k)
        if (retry < config.max_retries) await restoreSubtaskSnapshot(snapshot, cwd, baselineUntracked);
        continue;
      }

      if (
        config.require_changes !== false
        && requiresFileChanges
        && enforceDiffBasedCompletion
        && attemptChangedFiles.length === 0
        && !isLegitimateNoEditResponse(result.output, toolCallHistoryFromLog(result.log))
      ) {
        lastError = 'Subtask ended without file changes for an implementation task';
        if (onProgress) onProgress({ type: 'retry', index: i, retry, error: lastError });
        if (retry < config.max_retries) await restoreSubtaskSnapshot(snapshot, cwd, baselineUntracked);
        continue;
      }

      // Detect truncated/empty outputs (e.g., subtask hit --max-turns
      // mid-Write and left a 0-byte file). The runner says success
      // because the CLI exited 0, but the actual artifact is broken.
      // Skip dotfiles and known-empty placeholders.
      const emptyFiles = await collectEmptyChangedFiles(cwd, changedFilesForValidation);
      if (emptyFiles.length > 0) {
        lastError = `Subtask produced empty file(s): ${emptyFiles.join(', ')}`;
        if (onProgress) onProgress({ type: 'retry', index: i, retry, error: lastError });
        if (retry < config.max_retries) await restoreSubtaskSnapshot(snapshot, cwd, baselineUntracked);
        continue;
      }

      const acceptanceReport = await runAcceptanceValidators({
        cwd,
        contract: acceptanceContract,
        changedFiles: changedFilesForValidation,
        screenshots: result.screenshots || [],
        toolCallHistory: toolCallHistoryFromLog(result.log),
        autoBrowser: false,
        requireBrowserRuntime: false,
        onProgress,
        step: i,
      });
      if (!acceptanceReport.ok) {
        lastError = `Acceptance validation failed: ${summarizeValidatorFailures(acceptanceReport).join('; ')}`;
        if (onProgress) onProgress({ type: 'retry', index: i, retry, error: lastError, acceptance: acceptanceReport });
        if (retry < config.max_retries) await restoreSubtaskSnapshot(snapshot, cwd, baselineUntracked);
        continue;
      }

      // Run tests if configured
      let testsOk = true;
      if (config.test_command) {
        const testResult = await runTests(cwd, config.test_command);
        if (!testResult.success) {
          lastError = `Tests failed: ${testResult.output.slice(0, 500)}`;
          if (onProgress) onProgress({ type: 'retry', index: i, retry, error: lastError });
          testsOk = false;
        }
      }

      // Review if configured
      let reviewOk = true;
      if (config.review && testsOk) {
        const diff = await getGitDiff(cwd);
        if (diff) {
          const workerProvider = result.providerType || result.provider || config.provider?.type || null;
          const verdict = config.review_quorum
            ? await codingQuorum.runCodingQuorum({
                request: subtask.title || '',
                taskIntent: subtask.prompt || '',
                diff,
                changedFiles: result.changedFiles || [],
                cwd,
                reviewer: config.reviewer,
                reviewers: config.reviewers,
                workerProvider,
                quorumSize: config.review_quorum_size,
                brain: config._brain,
              })
            : await codingReview.reviewSubtask(subtask, diff, {
                cwd,
                reviewer: config.reviewer,
                reviewers: config.reviewers,
                workerProvider,
                brain: config._brain,
              });
          if (!verdict.pass && verdict.severity === 'blocker') {
            lastError = `Review failed: ${verdict.issues.join(', ')}`;
            if (onProgress) onProgress({ type: 'retry', index: i, retry, error: lastError });
            reviewOk = false;
          }
        }
      }

      recordAgentRunnerEvaluation(planData.config._brain, {
        runnerId: result.runnerId || (useCli ? selectedRunner : null),
        providerType: result.providerType || result.provider || null,
        modelId: result.model || subtaskModel || null,
        taskType: 'coding:subtask',
        phase: subtaskPhase,
        qualityScore: result.success ? (testsOk && reviewOk ? 0.9 : (testsOk ? 0.6 : 0.3)) : 0.1,
        latencyMs: result.latencyMs || null,
        testsPassed: testsOk,
        reviewVerdict: config.review && testsOk ? (reviewOk ? 'pass' : 'block') : null,
        retries: retry,
        filesChanged: Array.isArray(result.changedFiles) ? result.changedFiles.length : 0,
        costEstimate: result.costEstimate || null,
        wasSelected: true,
      });

      if (testsOk && reviewOk) {
        succeeded = true;
        for (const rel of await getGitChangedFiles(cwd)) {
          if (!preExistingDirtyFiles.has(rel)) agentChangedFiles.add(rel);
        }
        // Update cumulative context
        cumulativeContext += `\n[Step ${i + 1}: ${subtask.title}] Completed. Output: ${(result.output || '').slice(0, 200)}`;

        // Record evaluation and shadow for this subtask (fire-and-forget)
        if (planData.config._brain) {
          bestEffortTelemetry('coding.model_evaluation.subtask', () => planData.config._brain.insertModelEvaluation({
            modelRegistryId: config.model || 'coding-orchestrator',
            taskType: 'coding',
            qualityScore: reviewOk ? 0.9 : 0.7,
            latencyMs: result.latencyMs || null,
            inputTokens: result.inputTokens || null,
            outputTokens: result.outputTokens || null,
            wasSelected: true,
          }));
          bestEffortTelemetry('coding.shadow.subtask', () => getShadow().runCodingShadow({ prompt, primaryResponse: result.output || '', taskType: 'coding:subtask', brain: planData.config._brain }));
        }

        break;
      }

      // Revert files to pre-subtask state before retrying (6k)
      if (retry < config.max_retries) {
        await restoreSubtaskSnapshot(snapshot, cwd, baselineUntracked);
      }
    }

    // Cleanup snapshots after subtask completes (success or final failure)
    snapshot.cleanup();

    // Checkpoint
    const state = {
      plan: planObj,
      completed: succeeded ? i + 1 : i,
      session_ids: sessionIds,
      budget_used: budgetUsed,
      cumulative_context: cumulativeContext,
      files_changed: [...agentChangedFiles],
    };
    await writeCheckpoint(statePath, state);

    if (!succeeded) {
      if (onProgress) onProgress({ type: 'subtask_failed', index: i, error: lastError });
      return {
        success: false,
        completed: i,
        session_ids: sessionIds,
        state_path: statePath,
        error: lastError,
        failed_subtask: i,
        files_changed: [...agentChangedFiles],
        pre_existing_dirty_files: [...preExistingDirtyFiles],
        screenshots: allScreenshots,
      };
    }

    if (onProgress) {
      onProgress({ type: 'subtask_done', index: i, title: subtask.title });
    }
  }

  return {
    success: true,
    completed: subtasks.length,
    session_ids: sessionIds,
    state_path: statePath,
    files_changed: [...agentChangedFiles],
    pre_existing_dirty_files: [...preExistingDirtyFiles],
    screenshots: allScreenshots,
  };
}

async function runProductionProjectVerification({
  cwd,
  config,
  artifactManifest,
  verificationApplicability,
}) {
  const { runStrictProjectVerification } = require('./coding/project-verification');
  const workspaceRevision = Number.isSafeInteger(artifactManifest?.workspaceRevision)
    ? artifactManifest.workspaceRevision
    : 0;
  return runStrictProjectVerification({
    cwd,
    config,
    timeoutMs: config?.verify_timeout_ms || config?.verifyTimeoutMs,
    workspaceRevision,
    verificationApplicability,
  });
}

/**
 * Final review, git commit, store memory, cleanup.
 */
async function complete(request, planData, executeResult, { cwd, brain, onProgress } = {}) {
  const { plan: planObj, config } = planData;
  const agentFiles = (executeResult.files_changed || []).filter(_isPathSafeRelative);
  const screenshots = Array.isArray(executeResult.screenshots) ? executeResult.screenshots : [];
  const report = {
    success: executeResult.success,
    branch: planObj.branch_name,
    commit: null,
    concerns: [],
    summary: '',
    files_changed: agentFiles,
  };

  const { scheduleFinalizationJournal } = require('./coding/finalization-service');
  const finalizationSessionIds = (executeResult.session_ids || []).filter(Boolean);
  const executionIdentity = finalizationSessionIds.at(-1) || executeResult.state_path || '';
  let finalizationJournal = null;
  if (executionIdentity) {
    let finalizationRepoKey = cwd;
    try { finalizationRepoKey = require('./coding/repo-identity').canonicalRepoKey(cwd); } catch { /* expected: canonicalRepoKey(cwd) — a cwd outside any git repo or with an unreadable .git has no canonical identity; the raw cwd is the finalization repo key */ }
    const identityHash = crypto.createHash('sha256').update(String(executionIdentity)).digest('hex').slice(0, 24);
    const sessionHash = crypto.createHash('sha256')
      .update(JSON.stringify([String(cwd || ''), String(planObj.branch_name || '')]))
      .digest('hex').slice(0, 24);
    finalizationJournal = {
      // The final subtask id or durable execution checkpoint path is stable for
      // retries of this plan completion, while distinct executions remain unique.
      runId: `finalize:${identityHash}`,
      sessionId: config.chatSessionId || config.sessionId || finalizationSessionIds[0] || `plan:${sessionHash}`,
      repoKey: finalizationRepoKey,
      dispatcher: config.journalDispatcher || null,
      dbPath: config.journalDbPath || null,
      backstopDir: config.journalBackstopDir || null,
      onError: config.onJournalError,
    };
  }
  const finishEarly = (name, detail) => {
    report.blockers = [{ name, detail: detail || report.error || name }];
    scheduleFinalizationJournal({
      journal: finalizationJournal,
      report,
      request,
      cwd,
      changedFiles: agentFiles,
    });
    return report;
  };

  if (!executeResult.success) {
    report.error = executeResult.error;
    return finishEarly('execution', report.error);
  }

  if (agentFiles.length === 0 && config.require_changes !== false) {
    report.success = false;
    report.error = 'No agent-owned file changes detected';
    return finishEarly('ownership', report.error);
  }

  let diff = '';
  if (agentFiles.length > 0) {
    diff = await getGitDiffForFiles(cwd, agentFiles);
  }

  const { finalizeRun, resolveReviewThreadEnabled } = require('./coding/finalization-service');
  // Polarity flip: shared resolver, see finalization-service.js's
  // resolveReviewThreadEnabled header comment — default-ON stable as of 2026-08-24.
  const reviewThreadEnabled = resolveReviewThreadEnabled(config);
  // Known wiring gap, this call site: genuinely no evidenceLedger/
  // instructionService to pass here. complete() is the legacy plan()/
  // execute()/complete() pipeline (chat.js's inline `coding_agent` tool,
  // subtasks driven by execute() above) — it never builds a
  // coding/completion-audit.js EvidenceLedger; only runAgentLoopInternal's
  // agentic tool loop (the other finalizeRun call site) does. Passing a
  // fresh, empty ledger here would be indistinguishable from "no evidence"
  // and would just always miss in findLedgerVerification, so omitting both
  // (both already default to null) is correct — not a gap to paper over.
  const finalization = await finalizeRun({
    cwd,
    changedFiles: agentFiles,
    agentOwnedFiles: agentFiles,
    diff,
    request,
    config,
    plan: planObj,
    screenshots,
    runAcceptanceValidators,
    buildAcceptanceContract,
    summarizeValidatorFailures,
    codingReview,
    codingQuorum,
    verificationRunner: runProductionProjectVerification,
    commitPolicy: (config.delivery === 'commit' || config.delivery === 'push' || config.delivery === 'pr') ? 'auto-on-pass' : 'never',
    // An explicit `review: false` is the caller's opt-out and must win over the
    // default-ON review thread (the 2026-08-24 polarity flip). Before that flip
    // review_thread was `=== '1'` opt-in, so `review: false` resolved to 'off';
    // after it, 'always' overrode the opt-out and — with no review-thread
    // provider on this legacy path — finalizeRun fell through to
    // codingReview.reviewFinal, i.e. a REAL `claude-code` agent review spawned
    // for a caller that asked for none (tests-integration/coding-orchestrator
    // "commits only agent-owned files": 6–12s per run, verdict parse failures
    // in the flaky ledger). Same defect class as the objective-append bug.
    reviewPolicy: config.review === false ? 'off' : (reviewThreadEnabled ? 'always' : (config.review ? 'auto' : 'off')),
    reviewThreadProvider: reviewThreadEnabled ? config.reviewThreadProvider || config.provider || null : null,
    reviewThreadModel: config.reviewThreadModel || config.model || null,
    onProgress,
    journal: finalizationJournal,
  });
  report.gates = finalization.gates || [];
  report.concerns = finalization.concerns || [];
  report.summary = finalization.summary || '';
  report.commit = finalization.commit || null;
  if (!finalization.success) {
    report.success = false;
    report.error = finalization.blockers?.[0]?.detail || finalization.blockers?.[0]?.name || 'Finalization gate failed';
    return report;
  }

  // Cleanup state file
  if (executeResult.state_path) {
    try { await fsp.unlink(executeResult.state_path); } catch { /* expected: unlink of the execution state file — ENOENT when the executor or an earlier finalization already removed it; nothing left to clean up */ }
  }

  // Clean up old truncation files (7-day retention)
  try {
    const { cleanupTruncationFiles } = require('./tools/smart-truncation');
    cleanupTruncationFiles();
  } catch (error) { console.warn('[coding] truncation-file retention cleanup failed: ' + (error?.message || error)); }

  if (onProgress) onProgress({ phase: 'completing', step: -1, message: report.commit ? `Committed: ${report.commit}` : 'Complete' });

  // Post-session evaluation (self-improvement loop)
  if (brain) {
    bestEffortTelemetry('coding.session_evaluation', async () => {
      const { evaluateSession, storeInsights } = require('./runtime/evaluation/session-evaluator');
      const sessionIds = executeResult.session_ids || [];
      // Gather modified files from git diff
      let modifiedFiles = agentFiles;
      try {
        if (report.commit) {
          const { stdout } = await execFileAsync('git', ['diff', '--name-only', 'HEAD~1'], { cwd });
          modifiedFiles = stdout.trim().split('\n').filter(Boolean);
        }
      } catch { /* expected: git diff --name-only HEAD~1 after the commit — fails on a single-commit history where HEAD~1 does not exist; the run's own agentFiles tracker remains the modified-file list */ }
      return evaluateSession({
        sessionId: sessionIds[0] || crypto.randomUUID(),
        prompt: request,
        toolCalls: planObj.subtasks.map(s => s.title || 'subtask'),
        turns: planObj.subtasks ? planObj.subtasks.length : 0,
        filesModified: modifiedFiles,
        success: report.success !== false,
        output: report.summary || '',
        testsPassed: report.concerns.length === 0,
        consecutiveErrors: 0,
        gitCommitted: !!report.commit,
      }, { brain, model: config.model }).then(({ insights }) => {
        if (insights.length > 0) storeInsights(brain, insights);
      });
    });
  }

  return report;
}

function storeTypedArtifactsForTranscript(result, { sessionId, cwd, toolCallId, toolName, transcript } = {}) {
  if (!result || typeof result !== 'object' || !transcript?.appendArtifact) return [];
  let descriptors = [];
  try {
    const { extractTypedArtifactDescriptors } = require('./coding/stream-processor');
    descriptors = extractTypedArtifactDescriptors(result, { id: toolCallId, name: toolName });
  } catch {
    descriptors = [];
  }
  if (!descriptors.length) return [];
  let artifactStore = null;
  try {
    const { ArtifactStore } = require('./coding/artifact-store');
    artifactStore = new ArtifactStore();
  } catch { /* expected: require/construct of ./coding/artifact-store — a missing or broken store module leaves artifactStore null, and each descriptor is appended to the transcript unstored (the `: descriptor` branch below) */ }
  const stored = [];
  const seen = new Set();
  for (const descriptor of descriptors) {
    try {
      const artifact = artifactStore?.storeArtifact
        ? artifactStore.storeArtifact({
          sessionId,
          toolCallId,
          toolName,
          kind: descriptor.kind,
          sourcePath: descriptor.path || descriptor.sourcePath,
          content: descriptor.content,
          mimeType: descriptor.mimeType,
          bytes: descriptor.bytes,
          sha256: descriptor.sha256,
          metadata: descriptor.metadata || {},
        })
        : descriptor;
      const key = artifact.artifactId || `${artifact.kind}:${artifact.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      transcript.appendArtifact({
        sessionId,
        cwd,
        type: artifact.kind || 'artifact',
        toolCallId,
        name: toolName,
        artifact,
      });
      stored.push(artifact);
    } catch (error) { console.warn(`[coding] typed artifact ${descriptor.kind || 'artifact'} for ${toolName} not stored: ${error?.message || error}`); }
  }
  return stored;
}

// Pure, unit-testable three(+one)-state run-outcome derivation.
// 'incomplete' covers both stopped_early (populated stoppedEarly, per the
// enum contract) and the error path (stoppedEarly stays null there,
// unaffected by this field) — neither delivered a success. On the success
// path, 'verified' requires the completion-audit gate to have actually
// adjudicated (present, pass:true, notApplicable falsy) with NO coverage gap;
// a coverage gap the gate adjudicated (real missing items, or the
// MAX_REQUIREMENTS truncation marker — never an unresolved/unknown one,
// which rides notApplicable) is its own 'partial_answer' state — additive
// only, never flips success/exitCode/next/stoppedEarly and never triggers a
// redrive, it is a label computed here after the run already finished
// successfully. Everything else that still finished successfully is
// 'delivered_unverified' — success:true/exitCode:0/next:'stop' but
// machine-distinguishable from an audited pass, never silently merged.
// Replaces the earlier vocabulary wholesale — the legacy
// blocked-reason arm this superseded is DELETED, not kept alongside its
// replacement. The verification-outcome.js split "no
// verifier" (noVerifier(): delivered_unverified/pass:true, never blocks) from
// "verification evidence itself is unusable" (evidenceUnusable():
// blocked/pass:false, reason verification_evidence_unusable) — those are the
// only two reasons this function's 'blocked'/'delivered_unverified' arms
// below can ever see for an absent-or-unusable verifier now.
function deriveRunOutcome({ streamStatus, completionAuditGate = null, verificationGate = null } = {}) {
  if (verificationGate?.outcome === 'failed' && verificationGate.reason === 'verification_failed') return 'failed';
  if (verificationGate?.outcome === 'blocked' && verificationGate.reason === 'verification_evidence_unusable') return 'blocked';
  if (streamStatus === 'stopped_early' || streamStatus === 'error') return 'incomplete';
  if (verificationGate?.outcome === 'delivered_unverified'
    && (verificationGate.reason === 'not_required' || verificationGate.reason === 'no_verifier')) {
    return 'delivered_unverified';
  }
  if (!completionAuditGate || completionAuditGate.pass !== true || completionAuditGate.notApplicable) {
    return 'delivered_unverified';
  }
  const coverageGapMissing = ((completionAuditGate.coverage?.missing?.length || 0) > 0)
    || ((completionAuditGate.coverage?.truncatedCount || 0) > 0);
  return coverageGapMissing ? 'partial_answer' : 'verified';
}

// Keep the large loop implementation context-free. Every lexical caller uses
// this wrapper, including child tasks, so ALS lineage follows the actual run.
async function runAgentLoop(prompt, opts = {}) {
  return withCodingUsageContext(prompt, opts, runAgentLoopUnaccounted);
}
// @a4-epilogue-begin
srv.$provide({
  get runTests() { return runTests; }, get _isPathSafeRelative() { return _isPathSafeRelative; },
  get resolveModelId() { return resolveModelId; }, get realpathBestEffort() { return realpathBestEffort; },
  get isWithinDirectory() { return isWithinDirectory; }, get isGitRepository() { return isGitRepository; },
  get getGitChangedFiles() { return getGitChangedFiles; },
  get captureChangedFilesBaseline() { return captureChangedFilesBaseline; },
  get changedFilesSince() { return changedFilesSince; },
  get collectFilesModifiedSince() { return collectFilesModifiedSince; },
  get getGitDiff() { return getGitDiff; }, get getGitDiffForFiles() { return getGitDiffForFiles; },
  get plan() { return plan; }, get execute() { return execute; },
  get runProductionProjectVerification() { return runProductionProjectVerification; },
  get complete() { return complete; }, get deriveRunOutcome() { return deriveRunOutcome; },
  get runAgentLoop() { return runAgentLoop; },
}, 'fffffffccfffffffff');
}; // @a4-epilogue-end

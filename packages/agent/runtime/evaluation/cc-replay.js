'use strict';

/**
 * Claude Code session replay — runs past Claude Code sessions through
 * the memda coding agent in isolated git worktrees, scores memda's
 * output against Claude's actual tool calls + diff for the same task
 * on the same repo state.
 *
 * Pipeline:
 *   1. pickRecentSessions  — walks ~/.claude/projects, filters by cwd + mtime
 *   2. recoverRepoState    — finds git commit at session start time
 *   3. makeReplaySandbox   — git worktree add at recovered commit
 *   4. replayAndScore      — runs memda on concatenated user messages,
 *                            scores tool/file Jaccard + LLM judge
 *   5. removeReplaySandbox — git worktree remove
 *
 * v1 uses concatenated-prompt scripted multi-turn (joins user messages
 * with `\n\n[user follow-up]\n`) — coding-orchestrator's resumeFromCheckpoint
 * does not natively support injecting new user messages mid-thread.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const {
  appendGeneratedCases,
  loadCodingAgentCatalog,
  loadPrivateCatalog,
  privateCatalogPath,
} = require('./catalog-store');
const {
  readTranscriptBufferSync,
  statTranscriptOrThrowSync,
} = require('@memda/ctm/lib/transcript-source');

const CODING_AGENT_SUITE = 'coding-agent';

const {
  findJsonlFiles,
  extractContent,
  extractToolCalls,
  findCommitsInWindow,
  getCommitDiff,
} = require('./harvester');

const CLAUDE_PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
// Default scratch root for replay worktrees — overridable via
// `runRoot` (see resolveSandboxPrefix) rather than hard-coded, since /tmp is
// not guaranteed writable/isolated in every environment this runs in.
const DEFAULT_SANDBOX_ROOT = path.join(os.tmpdir(), 'cc-replay');
const MIN_PROMPT_CHARS = 20;

/**
 * Resolve the prefix used to name replay worktrees. Defaults to today's
 * behaviour (a directory under the OS tmpdir) but callers (and tests) can
 * point it anywhere via `runRoot`.
 */
function resolveSandboxPrefix(runRoot) {
  return path.join(runRoot || DEFAULT_SANDBOX_ROOT, 'cc-replay-');
}

// ---------------------------------------------------------------------------
// pickRecentSessions
// ---------------------------------------------------------------------------

/**
 * Walk Claude Code session JSONLs and return candidates suitable for replay.
 *
 * @param {object} opts
 * @param {string}  opts.repoPath   - Filter to sessions whose `cwd` is under this path
 * @param {number} [opts.sinceDays] - Only consider files mtime within this window
 * @param {number} [opts.limit]     - Max sessions to return (sorted by mtime desc)
 * @returns {Array<{
 *   sessionId: string, jsonlPath: string, cwd: string, gitBranch: string|null,
 *   userMessages: string[], tsStart: string, tsEnd: string, turnCount: number,
 *   claudeToolCalls: string[], claudeFilesEdited: string[]
 * }>}
 */
function pickRecentSessions({ repoPath, sinceDays = 14, limit = 5 } = {}) {
  if (!repoPath) throw new Error('repoPath is required');
  if (!fs.existsSync(CLAUDE_PROJECTS_DIR)) return [];

  const sinceMs = Date.now() - sinceDays * 24 * 60 * 60 * 1000;
  const candidates = [];

  for (const jsonlPath of findJsonlFiles(CLAUDE_PROJECTS_DIR)) {
    let stat;
    try { stat = statTranscriptOrThrowSync(jsonlPath); } catch { continue; }
    if (stat.mtime.getTime() < sinceMs) continue;

    const session = parseSessionJsonl(jsonlPath, repoPath);
    if (!session) continue;
    if (session.userMessages.length < 1) continue;
    if (session.userMessages[0].length < MIN_PROMPT_CHARS) continue;

    candidates.push({ ...session, _mtime: stat.mtime.getTime() });
  }

  candidates.sort((a, b) => b._mtime - a._mtime);
  return candidates.slice(0, limit).map(({ _mtime: _, ...rest }) => rest);
}

/**
 * Parse a JSONL session file. Returns null if the session's cwd does not
 * fall under repoPath, or if the file has no usable user messages.
 */
function parseSessionJsonl(jsonlPath, repoPath) {
  let lines;
  try { lines = readTranscriptBufferSync(jsonlPath).toString('utf8').split('\n').filter(Boolean); }
  catch { return null; }

  const userMessages = [];
  const claudeToolCalls = [];
  const claudeFilesEditedSet = new Set();
  let cwd = null;
  let gitBranch = null;
  let tsStart = null;
  let tsEnd = null;
  const sessionId = path.basename(jsonlPath, '.jsonl');

  for (const line of lines) {
    let evt;
    try { evt = JSON.parse(line); } catch { continue; }

    if (evt.cwd && !cwd) cwd = evt.cwd;
    if (evt.gitBranch && !gitBranch) gitBranch = evt.gitBranch;
    if (evt.timestamp) {
      if (!tsStart) tsStart = evt.timestamp;
      tsEnd = evt.timestamp;
    }

    if (evt.type === 'user' && evt.message?.role === 'user') {
      const text = extractContent(evt.message);
      if (text && text.trim().length >= MIN_PROMPT_CHARS && !looksLikeToolResult(text)) {
        userMessages.push(text);
      }
    }

    if (evt.type === 'assistant' && evt.message?.role === 'assistant') {
      for (const tc of extractToolCalls(evt.message)) {
        if (tc.name) claudeToolCalls.push(tc.name);
        // Only count files actually MODIFIED — read_file/glob/grep don't
        // count toward claudeFilesEdited.
        if (!isEditToolName(tc.name)) continue;
        const fp = editedFileFromToolInput(tc.input || {});
        if (fp) claudeFilesEditedSet.add(normalizeSessionFile(fp, cwd));
      }
    }
  }

  if (!cwd) return null;
  if (!cwd.startsWith(repoPath.replace(/\/+$/, ''))) return null;

  return {
    sessionId,
    jsonlPath,
    cwd,
    gitBranch,
    userMessages,
    tsStart: tsStart || new Date(0).toISOString(),
    tsEnd: tsEnd || new Date(0).toISOString(),
    turnCount: userMessages.length,
    claudeToolCalls,
    claudeFilesEdited: [...claudeFilesEditedSet],
  };
}

function looksLikeToolResult(text) {
  if (!text) return true;
  const head = text.slice(0, 400);
  // Wrappers Claude Code injects around system/command/tool plumbing —
  // these are not real user requests, just transcript markers.
  const wrapperPatterns = [
    /^\s*\[Request interrupted/i,
    /^\s*<tool_use_error>/i,
    /^\s*<system-reminder>/i,
    /^\s*<local-command-caveat>/i,
    /^\s*<local-command-stdout>/i,
    /^\s*<local-command-stderr>/i,
    /^\s*<command-message>/i,
    /^\s*<command-name>/i,
    /^\s*<command-args>/i,
    // Skill bodies that Claude Code injects when a slash-command runs.
    // Memda doesn't have the same skill, so replaying the body is meaningless.
    /^\s*Base directory for this skill:/i,
  ];
  if (wrapperPatterns.some((re) => re.test(head))) return true;
  // Pure slash-command invocation with no follow-up prose
  if (/^\s*\/[a-z][\w:-]+\s*$/i.test(text.trim())) return true;
  return false;
}

function isEditToolName(name) {
  return /^(Edit|Write|MultiEdit|NotebookEdit|Patch|ApplyPatch|edit_file|write_file|apply_patch|multi_edit|str_replace|create_file)$/i.test(name || '');
}

function editedFileFromToolInput(input) {
  return input.path
    || input.file_path
    || input.filePath
    || input.notebook_path
    || input.notebookPath
    || null;
}

function normalizeSessionFile(filePath, cwd) {
  if (!filePath || !cwd || !path.isAbsolute(filePath)) return filePath;
  const rel = path.relative(cwd, filePath);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : filePath;
}

// ---------------------------------------------------------------------------
// recoverRepoState
// ---------------------------------------------------------------------------

/**
 * Find the git commit that was HEAD at session-start time.
 * Strategy: `git log --before=<tsStart> -n 1` — picks the most recent
 * commit reachable from any branch whose date is <= session start.
 * Returns null if the path isn't a git repo or has no commits at all.
 */
function recoverRepoState(repoPath, tsStart) {
  if (!fs.existsSync(path.join(repoPath, '.git'))) return null;
  try {
    const sha = execFileSync(
      'git', ['log', '--all', `--before=${new Date(tsStart).toISOString()}`, '-n', '1', '--format=%H'],
      { cwd: repoPath, encoding: 'utf8', timeout: 10000, stdio: ['pipe', 'pipe', 'pipe'] }
    ).trim();
    if (!sha) return null;
    return { commitSha: sha, branch: null };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// sandbox lifecycle (git worktree)
// ---------------------------------------------------------------------------

function makeReplaySandbox(repoPath, commitSha, sessionId, { runRoot } = {}) {
  const prefix = resolveSandboxPrefix(runRoot);
  fs.mkdirSync(path.dirname(prefix), { recursive: true });
  const sandbox = `${prefix}${sessionId}`;
  if (fs.existsSync(sandbox)) removeReplaySandbox(sandbox, repoPath);
  execFileSync('git', ['worktree', 'add', '--detach', sandbox, commitSha], {
    cwd: repoPath, stdio: 'pipe', timeout: 30000,
  });
  return sandbox;
}

function removeReplaySandbox(sandbox, repoPath) {
  try {
    execFileSync('git', ['worktree', 'remove', '--force', sandbox], {
      cwd: repoPath, stdio: 'pipe', timeout: 30000,
    });
  } catch {
    /* expected: `git worktree remove --force` fails when the worktree is already gone, its
       administrative entry is stale, or the index is locked. The rmSync + `worktree prune` pair
       immediately below is the declared second half of this teardown and finishes the job, so
       the only correct move here is to fall through to it. */
  }
  try {
    if (fs.existsSync(sandbox)) fs.rmSync(sandbox, { recursive: true, force: true });
  } catch { /* expected: the fs fallback for the removal above — if the directory still cannot be
       unlinked (open handle, permissions), the `worktree prune` below still detaches it from the
       repo, and the sandbox path is `cc-replay-<sessionId>` so the next replay of the same session
       calls removeReplaySandbox again before re-creating it. Throwing here would abort a batch
       replay over one leftover directory. */ }
  try {
    execFileSync('git', ['worktree', 'prune'], { cwd: repoPath, stdio: 'pipe', timeout: 10000 });
  } catch { /* expected: `git worktree prune` is pure repo hygiene against the caller's real
       checkout — a stale entry it fails to drop costs nothing but a line in `git worktree list`,
       and this runs on the teardown path of a replay whose score the caller is waiting for. */ }
}

/**
 * Sweep stale `cc-replay-*` worktrees. Run at start of a batch to clean up
 * after crashes. `runRoot` must match whatever was passed to
 * makeReplaySandbox — defaults to the same OS-tmpdir location.
 */
function gitWorktreeCleanup(repoPath, { runRoot } = {}) {
  try {
    const prefix = resolveSandboxPrefix(runRoot);
    const list = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: repoPath, encoding: 'utf8', timeout: 10000,
    });
    const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const stale = (list.match(new RegExp(`worktree (${escapedPrefix}[^\\n]+)`, 'g')) || [])
      .map(l => l.replace(/^worktree /, ''));
    for (const sb of stale) removeReplaySandbox(sb, repoPath);
  } catch { /* expected: this is the pre-batch sweep for sandboxes left by a crashed run —
      `git worktree list --porcelain` throws when repoPath is not a git repo or git is missing.
      Failing the sweep only leaves the stale worktrees in place for the next sweep; every
      replay below creates its own sandbox and removes any same-named survivor first, so the
      batch is not made incorrect by the sweep not running. */ }
}

// ---------------------------------------------------------------------------
// replayAndScore
// ---------------------------------------------------------------------------

/**
 * Replay a Claude Code session through memda and score the result.
 *
 * @param {object} session       - From pickRecentSessions
 * @param {string} sandbox       - Path returned by makeReplaySandbox
 * @param {Function} runAgentLoop - From require('../../coding-orchestrator')
 * @param {object} [opts]
 * @param {boolean} [opts.useLlmJudge=true]
 * @param {string}  [opts.model]
 * @param {object}  [opts.provider]
 * @param {number}  [opts.timeoutMs=600000]
 * @returns {Promise<object>} {sessionId, scores, memdaTools, claudeTools, memdaDiff, claudeDiff, latencyMs, error?}
 */
async function replayAndScore(session, sandbox, runAgentLoop, opts = {}) {
  const { useLlmJudge = true, model, provider, timeoutMs = 600_000, agentOptions = {} } = opts;
  const startTime = Date.now();

  const concatenatedPrompt = session.userMessages.length === 1
    ? session.userMessages[0]
    : session.userMessages
        .map((msg, i) => i === 0 ? msg : `\n\n[user follow-up ${i + 1}]\n${msg}`)
        .join('');

  let agentResult;
  try {
    const agentPromise = runAgentLoop(concatenatedPrompt, {
      ...agentOptions,
      cwd: sandbox,
      timeoutMs,
      provider,
      model,
      mode: 'build',
      persistTranscript: false,
    });
    const hardTimeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('cc-replay hard timeout exceeded')), timeoutMs + 60_000)
    );
    agentResult = await Promise.race([agentPromise, hardTimeout]);
  } catch (e) {
    return {
      sessionId: session.sessionId,
      turnCount: session.turnCount,
      error: e.message,
      latencyMs: Date.now() - startTime,
      scores: { composite: 0, tool_jaccard: 0, file_jaccard: 0, judge_score: 0 },
      memdaTools: [],
      claudeTools: session.claudeToolCalls,
      memdaDiff: '',
      claudeDiff: '',
    };
  }

  const latencyMs = Date.now() - startTime;
  const memdaTools = extractMemdaTools(agentResult);
  const claudeTools = canonicalizeToolList(session.claudeToolCalls);
  const memdaFiles = extractMemdaFiles(agentResult, sandbox);
  const memdaDiff = computeSandboxDiff(sandbox);
  const claudeDiff = computeClaudeDiff(session);

  // ---- scoring -----------------------------------------------------------
  const tool_jaccard = jaccard(new Set(memdaTools), new Set(claudeTools));
  const file_jaccard = jaccard(
    canonicalizeReplayFiles(memdaFiles),
    canonicalizeReplayFiles(session.claudeFilesEdited),
  );

  let judge_score = null;
  let judge_reason = null;
  if (useLlmJudge && (memdaDiff || claudeDiff)) {
    try {
      const judged = await scoreLlmJudge({
        prompt: session.userMessages[0],
        memdaDiff,
        claudeDiff,
        model,
      });
      judge_score = judged.score;
      judge_reason = judged.reason;
    } catch (e) {
      judge_reason = `judge failed: ${e.message}`;
    }
  }

  // Composite: 0.25·tool + 0.25·file + 0.50·judge (when judge available);
  // otherwise 0.5/0.5 split between tool+file.
  let composite;
  if (judge_score != null) {
    composite = 0.25 * tool_jaccard + 0.25 * file_jaccard + 0.50 * judge_score;
  } else {
    composite = 0.5 * tool_jaccard + 0.5 * file_jaccard;
  }

  return {
    sessionId: session.sessionId,
    turnCount: session.turnCount,
    latencyMs,
    scores: { composite, tool_jaccard, file_jaccard, judge_score, judge_reason },
    memdaTools,
    memdaFiles,
    claudeTools,
    claudeFiles: session.claudeFilesEdited,
    memdaDiff: memdaDiff.slice(0, 8000),
    claudeDiff: (claudeDiff || '').slice(0, 8000),
    usage: agentResult.usage || null,
    agentResult: summarizeAgentResult(agentResult),
  };
}

// ---------------------------------------------------------------------------
// scoring helpers
// ---------------------------------------------------------------------------

function jaccard(setA, setB) {
  if (!setA.size && !setB.size) return 1;
  const intersection = [...setA].filter(x => setB.has(x)).length;
  const union = new Set([...setA, ...setB]).size;
  return union === 0 ? 0 : intersection / union;
}

function canonicalizeReplayFiles(files = []) {
  return new Set((files || []).map(canonicalReplayFilePath).filter(Boolean));
}

// A replayed session -- and the generated installer template it may have been produced by -- can
// record a path in either repository layout: a checkout keeps the projects side by side at the root,
// the split tree keeps them under `packages/`, and older sessions carry a pre-rename agent spelling.
// The only consumer compares two canonicalized sets with each other (file Jaccard), so a canonical
// form just has to be the SAME for every spelling of one project. Each row lists all known spellings
// of one project, THIS tree's own spelling first, and every spelling is canonicalized onto that first
// one; nothing is joined onto a base and nothing probes the tree. The spellings are DATA a session
// wrote. A transformed copy of this file (the export's layout map and brand rename) respells the rows
// along with everything else, so its first entry is that tree's spelling in turn.
const REPLAY_PROJECT_ALIASES = Object.freeze([
  ['packages/agent/', 'memda/', 'packages/agent/'],
  ['packages/ctm/', 'packages/ctm/'],
  ['packages/shared/', 'packages/shared/'],
].map((aliases) => Object.freeze(aliases)));

// The installer template ships as generated source under its own directory prefix. Both spellings are
// stripped -- the checkout's installer directory and the split tree's -- so a template path
// canonicalizes like the source path the template was generated from, in either layout.
const TEMPLATE_PREFIXES = Object.freeze(
  ['create-memda', 'packages/installer'].map((dir) => `${dir}/template/`),
);

function canonicalReplayFilePath(filePath) {
  let normalized = String(filePath || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  for (const templatePrefix of TEMPLATE_PREFIXES) {
    if (normalized.startsWith(templatePrefix)) {
      normalized = normalized.slice(templatePrefix.length);
      break;
    }
  }
  for (const aliases of REPLAY_PROJECT_ALIASES) {
    const alias = aliases.find((prefix) => normalized.startsWith(prefix));
    if (alias) return aliases[0] + normalized.slice(alias.length);
  }
  return normalized;
}

function extractMemdaTools(agentResult) {
  const log = agentResult?.log || [];
  const tools = [];
  for (const turn of log) {
    for (const tc of turn.toolCalls || []) {
      const canonical = canonicalToolName(tc.name);
      if (canonical) tools.push(canonical);
    }
  }
  return tools;
}

function canonicalizeToolList(tools = []) {
  return (tools || []).map(canonicalToolName).filter(Boolean);
}

function canonicalToolName(name) {
  const raw = String(name || '').trim();
  if (!raw) return null;
  if (/^(read|read_file)$/i.test(raw)) return 'read_file';
  if (/^(bash|run_shell|exec_command|shell)$/i.test(raw)) return 'run_shell';
  if (/^(grep|glob|toolsearch|list_directory|grep_files|search|rg)$/i.test(raw)) return 'search';
  if (/^(edit|write|multiedit|notebookedit|patch|applypatch|apply_patch|edit_file|write_file|multi_edit|str_replace|create_file)$/i.test(raw)) return 'edit';
  if (/^(agent|task|taskoutput)$/i.test(raw)) return 'agent';
  if (/^askuserquestion$/i.test(raw)) return 'ask_user';
  if (/^skill$/i.test(raw)) return 'skill';
  if (/^mcp__/i.test(raw)) return 'mcp';
  return raw.toLowerCase();
}

function extractMemdaFiles(agentResult, sandbox) {
  const files = new Set();
  const log = agentResult?.log || [];
  for (const turn of log) {
    for (const tc of turn.toolCalls || []) {
      if (!isEditToolName(tc.name)) continue;
      const input = tc.input || {};
      const fp = editedFileFromToolInput(input);
      if (fp) {
        files.add(normalizeMemdaFilePath(fp, sandbox));
      }
      for (const patchFile of extractPatchFilePaths(input.patch_text || input.patchText || input.patch || '')) {
        files.add(normalizeMemdaFilePath(patchFile, sandbox));
      }
    }
  }
  return [...files];
}

function normalizeMemdaFilePath(filePath, sandbox) {
  if (!filePath || !sandbox) return filePath;
  if (!path.isAbsolute(filePath)) return filePath.replace(/^\.\//, '');
  const fileVariants = pathVariants(filePath);
  const sandboxVariants = pathVariants(sandbox);
  for (const candidate of fileVariants) {
    for (const root of sandboxVariants) {
      const rel = relativeIfUnder(candidate, root);
      if (rel) return rel;
    }
  }
  return filePath;
}

function extractPatchFilePaths(patchText) {
  if (!patchText || typeof patchText !== 'string') return [];
  const files = [];
  for (const line of patchText.split('\n')) {
    const match = line.match(/^\*\*\* (?:Add|Update|Delete) File:\s+(.+?)\s*$/);
    if (match?.[1]) files.push(match[1].trim());
    const moveMatch = line.match(/^\*\*\* Move to:\s+(.+?)\s*$/);
    if (moveMatch?.[1]) files.push(moveMatch[1].trim());
  }
  return [...new Set(files)];
}

function pathVariants(filePath) {
  const variants = new Set([filePath]);
  try { variants.add(path.resolve(filePath)); } catch { /* expected: path.resolve throws TypeError on a non-string segment produced by a malformed patch header; the literal filePath is already in `variants`, so the comparison below just loses the absolute spelling. */ }
  try { variants.add(fs.realpathSync(filePath)); } catch { /* expected: realpathSync throws ENOENT for a patch path the agent deleted or never created — that is the normal case for "*** Delete File:" entries. The literal and resolved spellings remain in `variants`, which is all the /tmp↔/private/tmp matching below needs. */ }
  for (const value of [...variants]) {
    if (value.startsWith('/private/tmp/')) variants.add(value.replace(/^\/private\/tmp\//, '/tmp/'));
    if (value.startsWith('/tmp/')) variants.add(value.replace(/^\/tmp\//, '/private/tmp/'));
  }
  return [...variants].filter(Boolean);
}

function relativeIfUnder(filePath, root) {
  if (!filePath || !root || !path.isAbsolute(filePath) || !path.isAbsolute(root)) return null;
  const rel = path.relative(root, filePath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.replace(/\\/g, '/');
}

function computeSandboxDiff(sandbox) {
  try {
    return execFileSync('git', ['diff', 'HEAD'], {
      cwd: sandbox, encoding: 'utf8', timeout: 15000, maxBuffer: 10 * 1024 * 1024,
    });
  } catch {
    return '';
  }
}

function summarizeAgentResult(agentResult) {
  if (!agentResult || typeof agentResult !== 'object') return null;
  return {
    success: agentResult.success,
    exitCode: agentResult.exitCode,
    stderr: agentResult.stderr ? String(agentResult.stderr).slice(0, 1000) : '',
    output: agentResult.output ? String(agentResult.output).slice(0, 2000) : '',
    logLength: Array.isArray(agentResult.log) ? agentResult.log.length : 0,
    sessionId: agentResult.sessionId || null,
  };
}

/**
 * Best-effort: find the commit just AFTER session end and use its diff
 * as Claude's ground-truth output. If no commit landed, return null.
 */
function computeClaudeDiff(session) {
  try {
    const commits = findCommitsInWindow(session.cwd, session.tsStart, session.tsEnd);
    if (!commits.length) return null;
    return getCommitDiff(session.cwd, commits[0].hash) || null;
  } catch {
    return null;
  }
}

/**
 * LLM-as-judge: ask Claude Haiku whether memda's diff achieves the
 * same intent as Claude's diff. Returns {score, reason}.
 */
async function scoreLlmJudge({ prompt, memdaDiff, claudeDiff, model }) {
  const { getDefaultClient } = require('../../llm/client');
  const client = getDefaultClient();
  const judgePrompt = [
    `User's request: ${(prompt || '').slice(0, 1000)}`,
    '',
    `--- Diff A (Claude Code's actual output, ground truth) ---`,
    (claudeDiff || '<no commit landed for this session>').slice(0, 4000),
    '',
    `--- Diff B (memda's output) ---`,
    (memdaDiff || '<empty>').slice(0, 4000),
    '',
    'Score 0.0 to 1.0: how well does Diff B accomplish the same intent as Diff A',
    'for the user\'s request? Consider goal achievement, not byte equality. If both',
    'diffs are empty/missing, score 0.5. Reply with ONLY a single line:',
    'SCORE: <0.0–1.0>',
    'REASON: <one sentence>',
  ].join('\n');

  const resp = await client.chat({
    model: model || 'claude-haiku-4-5-20251001',
    messages: [{ role: 'user', content: judgePrompt }],
    maxTokens: 200,
  });
  const text = (resp.content || '').trim();
  const scoreMatch = text.match(/SCORE:\s*([0-9]*\.?[0-9]+)/i);
  const reasonMatch = text.match(/REASON:\s*(.+)/i);
  let score = scoreMatch ? parseFloat(scoreMatch[1]) : 0.5;
  if (!isFinite(score) || score < 0) score = 0;
  if (score > 1) score = 1;
  return { score, reason: reasonMatch ? reasonMatch[1].trim() : null };
}

// ---------------------------------------------------------------------------
// Reap mode — harvest sessions into the persistent benchmark catalog
// ---------------------------------------------------------------------------

const crypto = require('crypto');
// Harvested sessions go to the GENERATED PRIVATE store
// beside the frozen Memda data directory, never into the shipped public seed
// this reaper used to append to. Readers see the merged view (reviewed public
// seeds + private additions); this writer persists only the cases it generated.
//
// This name documents the module's canonical default for readers/tests. It is
// NOT what reapSessions compares against: a module-time value freezes whatever
// HOME/MEMDA_DATA_DIR happened to be when this file was first required, so a
// caller that passed its own `dataDir` (or that set the env after load) would
// fail the canonical test and be treated as a caller-selected catalog. The
// comparison is therefore resolved per call from the same options.
const CODING_AGENT_BENCHMARKS_PATH = privateCatalogPath(CODING_AGENT_SUITE);

/**
 * Convert a picked session into a self-contained benchmark catalog entry.
 * The entry embeds everything needed to replay later (userMessages, recovered
 * commit, claudeTools, claudeFiles) so the original JSONL can be deleted
 * without breaking the entry.
 */
function sessionToCatalogEntry(session, recoveredCommit) {
  const sha = crypto.createHash('sha256').update(session.sessionId + '|' + (session.userMessages[0] || '')).digest('hex').slice(0, 8);
  const id = `agent-cc-${sha}`;
  const tools = session.claudeToolCalls || [];
  const traits = ['has code block'];
  if (tools.some((t) => /read_file|glob|grep|Read|Grep/.test(t))) traits.push('reads before writing');
  if (tools.some((t) => /edit_file|Edit|str_replace/.test(t))) traits.push('uses edit over write');
  if (tools.some((t) => /bash|Bash/.test(t))) traits.push('runs commands');

  const turnCount = session.turnCount || 1;
  const difficulty = turnCount > 10 ? 'hard' : turnCount > 4 ? 'medium' : 'easy';

  return {
    id,
    prompt: session.userMessages[0] || '',
    taskType: 'coding-agent',
    difficulty,
    expectedTraits: traits,
    agentExpectations: {
      expectedToolCalls: [...new Set(tools)].slice(0, 12),
      maxTurns: Math.min(turnCount * 2, 50),
      expectedFileChanges: session.claudeFilesEdited || [],
    },
    ccReplay: {
      sourceSessionId: session.sessionId,
      cwd: session.cwd,
      gitBranch: session.gitBranch || null,
      tsStart: session.tsStart,
      tsEnd: session.tsEnd,
      recoveredCommit,
      userMessages: session.userMessages,
      turnCount,
      claudeToolCalls: tools,
      claudeFilesEdited: session.claudeFilesEdited || [],
      reapedAt: new Date().toISOString(),
    },
  };
}

/**
 * Harvest fresh Claude Code sessions and append them to this machine's generated
 * private catalog — never to the shipped public seed. De-duplicates against the
 * merged coding-agent catalog (`agent-cc-*` and `agent-session-*` IDs). Returns
 * the entries that were added.
 *
 * @param {object} opts
 * @param {string} opts.repoPath
 * @param {number} [opts.limit]      — max NEW entries to add this run
 * @param {number} [opts.sinceDays]  — only consider JSONLs with this mtime window
 * @param {string} [opts.benchmarksPath] — explicit caller-selected catalog file.
 *   Absent — or this call's canonical generated-store path
 *   (`privateCatalogPath('coding-agent', {dataDir})`), which a caller may pass
 *   explicitly — means the MERGED coding-agent catalog is read for
 *   de-duplication and only the newly generated cases are appended to this
 *   machine's generated private store.
 *   Any other explicit path keeps its caller-selected-array semantics: that
 *   array is read, de-duplicated against and written back.
 * @param {string} [opts.dataDir] — test seam: generated-store data-directory root
 * @returns {{added: object[], skipped: number, total: number}}
 */
function reapSessions({ repoPath, limit = 5, sinceDays = 14, benchmarksPath, dataDir } = {}) {
  if (!repoPath) throw new Error('repoPath is required');

  // Resolve the caller's path ONCE and use that same resolved value for both the
  // read and the write — resolving twice is how a trailing-space filename ends
  // up read from one sibling and appended to the other. This is the same
  // "non-empty string means the caller named a file" rule the store applies.
  const callerCatalogPath = (typeof benchmarksPath === 'string' && benchmarksPath)
    ? path.resolve(benchmarksPath)
    : null;
  // Default ownership cannot be detected by option absence alone: callers pass
  // the canonical path explicitly, and that must mean the same thing. The
  // canonical value is resolved PER CALL from this call's dataDir/env — never
  // from a module-time snapshot.
  const canonicalDefaultPath = privateCatalogPath(CODING_AGENT_SUITE, { dataDir });
  const usesGeneratedStore = callerCatalogPath === null
    || callerCatalogPath === path.resolve(canonicalDefaultPath);

  // Load existing IDs for dedup. A catalog that is present but unreadable is
  // refused, never treated as "nothing here yet" — the append below merges into
  // what it read, so an empty read of a malformed catalog would drop it.
  const existing = usesGeneratedStore
    ? loadCodingAgentCatalog({ dataDir })
    : loadPrivateCatalog(CODING_AGENT_SUITE, { catalogPath: callerCatalogPath });
  const existingIds = new Set(existing.map((e) => e.id));
  const existingSourceIds = new Set(
    existing.filter((e) => e.ccReplay && e.ccReplay.sourceSessionId).map((e) => e.ccReplay.sourceSessionId)
  );

  // Pick more candidates than `limit` so we can skip non-replayable ones
  const candidates = pickRecentSessions({ repoPath, sinceDays, limit: limit * 4 });

  const added = [];
  let skipped = 0;
  for (const session of candidates) {
    if (added.length >= limit) break;

    if (existingSourceIds.has(session.sessionId)) { skipped++; continue; }

    const repo = recoverRepoState(session.cwd, session.tsStart);
    if (!repo) { skipped++; continue; }   // can't reconstruct repo state

    const entry = sessionToCatalogEntry(session, repo.commitSha);
    if (existingIds.has(entry.id)) { skipped++; continue; }

    existing.push(entry);
    existingIds.add(entry.id);
    existingSourceIds.add(session.sessionId);
    added.push(entry);
  }

  if (added.length > 0) {
    if (usesGeneratedStore) {
      appendGeneratedCases(CODING_AGENT_SUITE, added, { dataDir });
    } else {
      fs.writeFileSync(callerCatalogPath, JSON.stringify(existing, null, 2) + '\n');
    }
  }

  return { added, skipped, total: existing.length };
}

/**
 * Replay a catalog entry that has an embedded ccReplay block. No live JSONL
 * required — everything needed (userMessages, claudeTools, claudeFiles,
 * recoveredCommit) is in the entry itself. Used by the standard
 * /eval/coding-agent/run path when bench.id starts with `agent-cc-`.
 *
 * @param {object} bench         — catalog entry with bench.ccReplay
 * @param {Function} runAgentLoop
 * @param {object} [opts]
 * @returns {Promise<object>} same shape as replayAndScore
 */
async function replayFromCatalog(bench, runAgentLoop, opts = {}) {
  if (!bench.ccReplay) throw new Error(`Benchmark ${bench.id} has no ccReplay block`);
  const cc = bench.ccReplay;
  const session = {
    sessionId: cc.sourceSessionId,
    cwd: cc.cwd,
    gitBranch: cc.gitBranch,
    userMessages: cc.userMessages || [bench.prompt],
    tsStart: cc.tsStart,
    tsEnd: cc.tsEnd,
    turnCount: cc.turnCount || (cc.userMessages || [bench.prompt]).length,
    claudeToolCalls: cc.claudeToolCalls || [],
    claudeFilesEdited: cc.claudeFilesEdited || [],
  };

  let sandbox = null;
  try {
    sandbox = makeReplaySandbox(cc.cwd, cc.recoveredCommit, session.sessionId, { runRoot: opts.runRoot });
    return await replayAndScore(session, sandbox, runAgentLoop, opts);
  } finally {
    if (sandbox) {
      try { removeReplaySandbox(sandbox, cc.cwd); }
      catch (e) { console.warn('[cc-replay] catalog sandbox cleanup failed:', e.message); }
    }
  }
}

module.exports = {
  pickRecentSessions,
  recoverRepoState,
  makeReplaySandbox,
  removeReplaySandbox,
  gitWorktreeCleanup,
  replayAndScore,
  reapSessions,
  replayFromCatalog,
  sessionToCatalogEntry,
  // exposed for tests
  parseSessionJsonl,
  jaccard,
  canonicalReplayFilePath,
  REPLAY_PROJECT_ALIASES,
  TEMPLATE_PREFIXES,
  canonicalToolName,
  canonicalizeToolList,
  extractMemdaFiles,
  extractPatchFilePaths,
  resolveSandboxPrefix,
  DEFAULT_SANDBOX_ROOT,
};

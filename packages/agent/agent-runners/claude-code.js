'use strict';

const crypto = require('node:crypto');
const { normalizeAgentMode, normalizeAgentRunResult } = require('./contract');
const {
  sanitizeEnv,
  runCommand,
  getChangedFiles,
  getDiff,
} = require('./utils');
const { resolveCliBinary } = require('../llm/cli-binary');
const { prepareClaudeAgentShellEnv } = require('../coding/agent-shell-env');
const {
  writeStrictMcpConfigFile,
  cleanupStrictMcpConfigFile,
} = require('../coding/cli-fallback-mcp-config');
const { truncateFailureDetailTail } = require('../coding/failure-kinds');

const CLAUDE_ENV_KEYS = [
  'CLAUDECODE',
  'CLAUDE_CODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_ENABLE_TELEMETRY',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
];

// Per-mode turn budgets. The previous global default of 50 was too low
// for non-trivial build subtasks (e.g., "build a whole website from
// photos" needs to: list files, copy 5-10 images, resize each, write
// HTML, write CSS, write JS, screenshot, self-critique, fix issues —
// easily 100+ turns). Lower budgets are still right for plan/review
// where the agent shouldn't be doing long tool sequences.
const DEFAULT_MAX_TURNS_BY_MODE = {
  plan: 30,
  review: 30,
  analysis: 30,
  build: 200,
};

function defaultMaxTurns(mode) {
  return DEFAULT_MAX_TURNS_BY_MODE[mode] || 50;
}

const CLI_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Default ON — a headless CLI-fallback spawn should
// see only memda's own MCP server, never the human user's interactive-auth connectors
// (Atlassian, Slack, Google, ...). `MEMDA_CLI_FALLBACK_STRICT_MCP=0` is the documented
// escape hatch back to today's unrestricted behavior.
function strictMcpConfigEnabled() {
  return process.env.MEMDA_CLI_FALLBACK_STRICT_MCP !== '0';
}

// Claude Code's `--session-id` accepts a UUID and NOTHING else; anything else
// makes the CLI exit immediately with "Error: Invalid session ID. Must be a
// valid UUID." Memda's own run/session ids are transcript ids shaped
// `memda-<uuid>` (coding/coding-run-controller.js `_runSessionId` prefers
// request.chatSessionId), so every CLI fallback out of a Memda coding session
// died on argument validation before the model was ever reached.
//
// A transient provider error on the primary route tripped runCliFallback(),
// which passed the caller's non-UUID id straight through — so a RECOVERABLE
// provider error became a hard `agent_runtime_failed` whose final answer to
// the user was the CLI's argument-validation string.
//
// The id is a resume handle, so it must be STABLE for a given Memda session
// (a random UUID per attempt would make each retry a fresh CLI session).
// Derive a deterministic RFC 4122 v5-shaped UUID from the caller's id instead.
function toCliSessionId(rawId) {
  const id = String(rawId || '').trim();
  if (!id) return crypto.randomUUID();
  if (CLI_UUID_RE.test(id)) return id;
  const digest = crypto.createHash('sha1').update(`memda-cli-session:${id}`).digest();
  digest[6] = (digest[6] & 0x0f) | 0x50; // version 5
  digest[8] = (digest[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = digest.subarray(0, 16).toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join('-');
}

function buildClaudeArgs(prompt, opts = {}) {
  // Prompt is sent via stdin to avoid E2BIG on large prompts (macOS
  // ARG_MAX is ~260KB; planning prompts with file-tree + CLAUDE.md +
  // git-log context easily exceed this). The -p flag without a prompt
  // arg makes claude read the prompt from stdin in print mode.
  const maxTurns = opts.maxTurns || defaultMaxTurns(opts.mode);
  const args = [
    '-p',
    '--output-format', opts.outputFormat || 'json',
    '--max-turns', String(maxTurns),
    '--session-id', opts.sessionId,
  ];
  if (opts.budgetUsd) args.push('--max-budget-usd', String(opts.budgetUsd));
  if (opts.model) args.push('--model', opts.model);
  // permissionMode='bypassPermissions' is the explicit signal to opt
  // into autonomous tool use (Write/Bash without prompts). Without it,
  // non-interactive `claude -p` sits idle waiting for approval. Callers
  // should set this only when running in an isolated/disposable
  // workspace.
  //
  // An ABSENT permissionMode used to mean "pass nothing" — the
  // spawned `claude` then defaulted to its own interactive ask-mode, which a
  // non-interactive `-p` invocation can never answer. Under
  // headlessPolicy:'reject' that silently stalled until the 300s timeout,
  // producing a generic agent_runtime_failed with events:[]. Every
  // invocation now passes an EXPLICIT posture:
  // 'plan' — the most restrictive non-interactive mode the CLI supports,
  // read-only by construction, so it structurally cannot open an ask-prompt
  // waiting on a human who isn't there — unless the caller opted into
  // something else. Never default to bypassPermissions.
  if (opts.permissionMode === 'bypassPermissions') {
    // `--allow-dangerously-skip-permissions` only opts in to the capability;
    // it does NOT bypass on its own — Claude Code still asks Write/Bash for
    // approval and `claude -p` hangs in non-interactive mode. Pair it with
    // `--permission-mode bypassPermissions` to actually bypass.
    args.push('--allow-dangerously-skip-permissions');
    args.push('--permission-mode', 'bypassPermissions');
  } else if (opts.permissionMode) {
    args.push('--permission-mode', opts.permissionMode);
  } else {
    args.push('--permission-mode', 'plan');
  }
  // Contain the spawned CLI's MCP surface to memda's own server by
  // default — see coding/cli-fallback-mcp-config.js header comment. The caller
  // (runTask) is responsible for cleaning up the returned tmp path after the run.
  if (strictMcpConfigEnabled()) {
    const mcpConfigPath = writeStrictMcpConfigFile();
    args.push('--strict-mcp-config', '--mcp-config', mcpConfigPath);
  }
  void prompt;
  return args;
}

// Duplicates the byte-truncation TECHNIQUE from coding-orchestrator.js's
// _truncateFailureDetail / coding/coding-run-controller.js's truncateFailureDetail
// (tiny local copy rather than a cross-module import) but keeps the TAIL
// instead of the head — a CLI-fallback stderr's most useful signal (the actual error,
// or the "Timed out after Nms" marker appended above) is at the end, not the start.
function _truncateFailureDetail(value) {
  // CLI stderr can echo credentials too (env dumps,
  // HTTP error bodies) — scrub before keeping the tail (see failure-kinds.js).
  return truncateFailureDetailTail(value, 2048);
}

function findArgValue(args, flag) {
  const idx = args.indexOf(flag);
  return idx === -1 ? null : args[idx + 1];
}

async function runTask(options = {}) {
  const prompt = options.prompt || '';
  const cwd = options.cwd || process.cwd();
  const mode = normalizeAgentMode(options.mode);
  const sessionId = toCliSessionId(options.sessionId);
  const args = buildClaudeArgs(prompt, { ...options, sessionId, mode });
  const mcpConfigPath = findArgValue(args, '--mcp-config');
  const preparedEnv = prepareClaudeAgentShellEnv({}, {
    baseEnv: sanitizeEnv(process.env, { deleteKeys: CLAUDE_ENV_KEYS }),
  });
  let result;
  try {
    result = await runCommand(resolveCliBinary('claude') || 'claude', args, {
      cwd,
      env: preparedEnv.env,
      timeoutMs: options.timeoutMs || 300000,
      maxOutputBytes: options.maxOutputBytes,
      stdin: prompt,
    });
  } finally {
    preparedEnv.cleanup();
    // Best-effort: the strict-MCP tmp config is only needed for this one spawn's
    // lifetime. cleanupStrictMcpConfigFile() itself logs rather than throws.
    cleanupStrictMcpConfigFile(mcpConfigPath);
  }
  const changedFiles = getChangedFiles(cwd);

  const outputFormat = options.outputFormat || 'json';
  const { text, raw, runnerError } = extractClaudeOutput(result.output, outputFormat);
  const stderr = result.timedOut
    ? `${result.stderr}${result.stderr ? '\n' : ''}Timed out after ${options.timeoutMs || 300000}ms`
    : runnerError
      ? `${result.stderr}${result.stderr ? '\n' : ''}${runnerError}`
      : result.stderr;

  // `text` is empty
  // (not the raw stdout dump) whenever the CLI's stdout wasn't a decodable answer —
  // see extractClaudeOutput's non-JSON/malformed-JSON branches below. hasAnswer is
  // the one signal callers should trust for "did this lane actually answer".
  const hasAnswer = Boolean(text.trim());
  // `success` stays exit-code/wrapper
  // driven — it does NOT also require `hasAnswer`. Downstream
  // (coding/coding-run-controller.js's hasDeliveredFinalAnswer, feeding
  // deriveCodingOutcome) already recomputes its own hasAnswer from `result.output`
  // (empty here whenever hasAnswer is false) and fails the coding
  // turn as 'agent_finished_without_answer' independent of this runner's own
  // success field, so gating success on hasAnswer here would be redundant with —
  // and could disagree with — that downstream truth. A valid JSON wrapper that
  // decoded to a genuinely empty result (is_error:false, result:'') is exit-code
  // success with hasAnswer:false, not a runner failure.
  const success = result.success && !runnerError;
  // A spawned CLI fallback that fails carries no in-loop provider-error
  // classification of its own — type it explicitly so deriveCodingOutcome
  // (coding/coding-run-controller.js) surfaces cli_fallback_timeout / cli_fallback_failed
  // instead of collapsing every CLI-lane failure into the generic agent_runtime_failed.
  const failureKind = success ? null : (result.timedOut ? 'cli_fallback_timeout' : 'cli_fallback_failed');
  // When there is no answer, the failure detail is the tail of stdout+stderr
  // (redacted) — never the raw stdout returned as `output` itself.
  const failureDetail = success ? null : _truncateFailureDetail(`${raw}\n${stderr}`);
  // A SIGTERM'd child reports whatever exit code the runtime happened to surface for
  // "killed before completion" (often -1/null); 124 is the conventional shell/`timeout(1)`
  // code for "timed out", and is more useful to a human reading a turn result than -1.
  const exitCode = result.timedOut ? 124 : result.exitCode;

  return normalizeAgentRunResult({
    runnerId: 'claude-code',
    providerType: 'anthropic',
    mode,
    success,
    output: text,
    outputRaw: raw,
    stderr,
    sessionId,
    resumeHandle: sessionId,
    exitCode,
    timedOut: result.timedOut,
    signal: result.signal,
    latencyMs: result.latencyMs,
    changedFiles,
    diff: getDiff(cwd, changedFiles),
    events: [],
    // Structural marker: this CLI lane never captures in-loop tool events
    // (events is always []), so downstream consumers can distinguish "ran and did
    // zero tool calls" from "we simply can't observe this lane's tool calls".
    toolEventsUnavailable: true,
    failureKind,
    failureDetail,
    hasAnswer,
    artifacts: {
      command: 'claude',
      outputFormat,
    },
  });
}

// Extract the model's text response from `claude -p --output-format json` output.
// The wrapper has shape {"type":"result","subtype":"success|error_*","result":"<text>",
// "is_error":bool, "usage":{...}, ...}. Plain text output passes through unchanged.
// Errors surfaced via subtype (e.g., "error_max_budget_usd", "error_max_turns") are
// propagated as runnerError so the orchestrator can react.
function extractClaudeOutput(rawOutput, outputFormat) {
  const raw = rawOutput || '';
  // outputFormat !== 'json' is a genuine caller opt-in to plain text —
  // raw IS the intended answer there. But when 'json' was requested (the default)
  // and stdout doesn't even look like JSON, that is the exact incident shape (an
  // auth error / garbage line printed instead of the expected wrapper) — never
  // treat it as a real answer.
  if (outputFormat !== 'json') {
    return { text: raw, raw, runnerError: null };
  }
  if (!raw.trim().startsWith('{')) {
    return {
      text: '',
      raw,
      runnerError: raw.trim() ? 'claude CLI returned non-JSON output' : null,
    };
  }
  try {
    const wrapper = JSON.parse(raw);
    if (!wrapper || typeof wrapper !== 'object') {
      return { text: '', raw, runnerError: 'claude CLI returned an unexpected JSON shape' };
    }
    const text = typeof wrapper.result === 'string' ? wrapper.result : '';
    let runnerError = null;
    if (wrapper.is_error === true) {
      const subtype = wrapper.subtype || wrapper.terminal_reason || 'error';
      const detail = Array.isArray(wrapper.errors) && wrapper.errors.length > 0
        ? `: ${wrapper.errors.join('; ')}`
        : (typeof wrapper.result === 'string' && wrapper.result.length > 0 && wrapper.result.length < 200
          ? `: ${wrapper.result}`
          : '');
      runnerError = `claude CLI returned ${subtype}${detail}`;
    }
    return { text, raw, runnerError };
  } catch {
    return { text: '', raw, runnerError: 'claude CLI returned malformed JSON' };
  }
}

module.exports = {
  id: 'claude-code',
  providerType: 'anthropic',
  kind: 'cli-agent',
  // Exported for the CLI --session-id contract test; not part of the runner
  // interface the registry reads (agent-runners/index.js reads named fields only).
  toCliSessionId,
  capabilities: {
    modes: ['plan', 'build', 'review', 'analysis'],
    jsonOutput: true,
    streamJson: true,
    resume: true,
    worktree: true,
  },
  buildClaudeArgs,
  runTask,
  extractClaudeOutput,
  defaultMaxTurns,
  DEFAULT_MAX_TURNS_BY_MODE,
};

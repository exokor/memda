'use strict';

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { buildCodexChildEnv } = require('../coding/codex-child-env');
const { IsolatedSideGitSnapshotStore } = require('../lib/isolated-side-git-snapshot');
const { normalizeAgentMode, normalizeAgentRunResult } = require('./contract');
const {
  runCommand,
  getChangedFiles,
  getDiff,
  isGitWorkspace,
  parseJsonLinesWithRaw,
} = require('./utils');
const { resolveCliBinary } = require('../llm/cli-binary');
const { classifyCodexOutcome, isReconnectingNotice } = require('./codex-events');
const { truncateFailureDetailTail } = require('../coding/failure-kinds');

const CODEX_CLI_MODEL_RE = /^(gpt-5\.5|gpt-5\.4|gpt-5\.4-mini|gpt-5\.3-codex)$/i;
const CODEX_TOOL_ITEM_TYPES = new Set(['command_execution', 'file_change', 'mcp_tool_call', 'web_search']);
const CODEX_TOOL_OUTPUT_CAP = 8192;

function codexToolName(item = {}) {
  if (item.type === 'command_execution') return 'codex.command_execution';
  if (item.type === 'file_change') return 'codex.file_change';
  if (item.type === 'mcp_tool_call') return `codex.mcp.${String(item.tool || item.name || 'tool')}`;
  if (item.type === 'web_search') return 'codex.web_search';
  return `codex.${String(item.type || 'tool')}`;
}

function codexToolInput(item = {}) {
  if (item.type === 'command_execution') return { command: String(item.command || '') };
  if (item.type === 'file_change') return { changes: Array.isArray(item.changes) ? item.changes.slice(0, 100) : [] };
  if (item.type === 'mcp_tool_call') {
    return { server: String(item.server || ''), tool: String(item.tool || item.name || ''), arguments: item.arguments || {} };
  }
  if (item.type === 'web_search') return { query: String(item.query || '') };
  return {};
}

function projectCodexToolCalls(events = []) {
  const projected = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    const item = event?.item;
    if (!item || !CODEX_TOOL_ITEM_TYPES.has(item.type)) continue;
    const id = String(item.id || `codex-tool-${projected.size + 1}`);
    const current = projected.get(id) || {
      id,
      toolCallId: id,
      name: codexToolName(item),
      input: codexToolInput(item),
      status: 'in_progress',
      result: null,
    };
    if (event.type === 'item.completed' || event.type === 'item.failed') {
      const rawOutput = String(item.aggregated_output || item.output || item.error || '');
      const output = rawOutput.slice(0, CODEX_TOOL_OUTPUT_CAP);
      current.status = event.type === 'item.failed' || item.status === 'failed'
        || (Number.isInteger(item.exit_code) && item.exit_code !== 0) ? 'failed' : 'completed';
      current.result = {
        status: current.status,
        exitCode: Number.isInteger(item.exit_code) ? item.exit_code : null,
        output,
        ...(rawOutput.length > output.length ? { outputTruncated: true } : {}),
      };
    }
    projected.set(id, current);
  }
  return [...projected.values()];
}

function buildCodexArgs(prompt, opts = {}) {
  const args = [
    'exec',
    '--skip-git-repo-check',
    '--ephemeral',
  ];
  if (opts.json !== false) args.push('--json');
  if (opts.outputLastMessage) args.push('--output-last-message', opts.outputLastMessage);
  if (opts.fullAuto) args.push('--full-auto');
  if (opts.sandbox) args.push('--sandbox', opts.sandbox);
  if (opts.model && CODEX_CLI_MODEL_RE.test(opts.model)) args.push('-m', opts.model);
  args.push(prompt);
  return args;
}

// A real
// incident this closes spawned `codex exec` with no usable credential and
// burned ten HTTP 401s over 30s before the failure surfaced as a generic
// `agent_runtime_failed`. Check for a usable credential BEFORE spawning the
// child so that failure mode becomes an immediate, typed `cli_auth_failed`
// instead. Never throws; always resolves the checked/unchecked verdict.
function preflightCodexAuth(env = {}, { useApiKeyAuth = false } = {}) {
  if (useApiKeyAuth) {
    if (env.OPENAI_API_KEY) return { ok: true };
    return {
      ok: false,
      failureKind: 'cli_auth_failed',
      detail: 'OPENAI_API_KEY is empty; set it or run `codex login` to use ChatGPT subscription auth instead',
    };
  }
  const codexHome = env.CODEX_HOME || '';
  if (codexHome && fsSync.existsSync(path.join(codexHome, 'auth.json'))) return { ok: true };
  return {
    ok: false,
    failureKind: 'cli_auth_failed',
    detail: `no auth.json at ${codexHome || '(no CODEX_HOME)'}; run \`codex login\``,
  };
}

// This NEVER
// falls back to raw stdout anymore — that fallback would return a codex JSONL
// dump as the assistant's final answer.
// An absent agent_message means an absent answer (''), full stop; the caller
// (runTask) is responsible for classifying WHY via classifyCodexOutcome.
function extractCodexFinalMessage(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    const item = event.item || event.params?.item || event.msg?.item;
    const text = item?.text || item?.message || event.final_message || event.message;
    if (item?.type === 'agent_message' && text) return text;
    if (event.type === 'item.completed' && item?.type === 'agent_message' && text) return text;
  }
  return '';
}

async function runTask(options = {}) {
  const prompt = options.prompt || '';
  const cwd = options.cwd || process.cwd();
  const mode = normalizeAgentMode(options.mode);
  const sessionId = options.sessionId || crypto.randomUUID();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'memda-codex-runner-'));
  const outputLastMessage = path.join(dir, 'final-message.txt');
  const childHome = path.join(dir, 'home');
  const workspaceEvidenceStore = options._workspaceEvidenceStore || new IsolatedSideGitSnapshotStore();
  let gitWorkspace = false;
  let workspaceBaseline = null;
  let workspaceEvidenceError = '';
  let finalMessageReadError = '';

  try {
    await fs.mkdir(childHome, { recursive: true });
    // Managed Codex policy expands writable roots from HOME. Keep the real
    // CODEX_HOME (auth/config) but use a non-symlink scratch HOME so aliases
    // such as ~/.codex -> Dropbox cannot invalidate every coding tool.
    // buildCodexChildEnv ALWAYS sets CODEX_HOME on the child env — an
    // explicit caller value survives, and an absent one resolves to the real
    // ~/.codex — so this runner never spawns codex with an empty credential
    // home the way the comment here claimed but did not enforce.
    const env = buildCodexChildEnv(childHome, process.env, {
      useApiKeyAuth: options.useApiKeyAuth === true,
    });

    // Check for a usable credential BEFORE any of the (comparatively
    // slow) git/workspace-evidence setup below, let alone the child spawn —
    // an auth failure otherwise burns a burst of HTTP 401s before surfacing,
    // and the < 50ms pre-flight budget only holds if this runs first.
    const preflight = preflightCodexAuth(env, { useApiKeyAuth: options.useApiKeyAuth === true });
    if (!preflight.ok) {
      return normalizeAgentRunResult({
        runnerId: 'codex',
        providerType: 'openai',
        mode,
        success: false,
        output: '',
        stderr: '',
        sessionId,
        exitCode: -1,
        toolCalls: [],
        events: [],
        failureKind: preflight.failureKind,
        failureDetail: preflight.detail,
        hasAnswer: false,
      });
    }

    gitWorkspace = isGitWorkspace(cwd);
    if (!gitWorkspace) {
      try {
        workspaceBaseline = await workspaceEvidenceStore.captureWorktree({
          cwd,
          sessionId,
          boundaryId: `codex-runner-${sessionId}`,
          label: 'agent-runner-start',
        });
      } catch (error) {
        workspaceEvidenceError = String(error?.code || error?.message || 'baseline_capture_failed').slice(0, 200);
      }
    }
    const args = buildCodexArgs(prompt, { ...options, outputLastMessage });

    // Stream
    // stdout line-by-line so a caller-supplied onProgress hears about tool activity,
    // transient reconnects, and the final answer AS THE TURN RUNS — not only
    // after `codex exec` exits. `streamedEvents` mirrors what a
    // post-hoc `parseJsonLinesWithRaw(result.output)` will reconstruct once the
    // child exits; it exists only to feed projectCodexToolCalls incrementally
    // and to know when the final agent_message has already been announced.
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
    const progressPhase = options.mode || 'executing';
    let progressStep = 0;
    const streamedEvents = [];
    let finalMessageAnnounced = false;
    const onLine = onProgress ? (line, stream) => {
      if (stream !== 'stdout') return;
      const trimmed = line.trim();
      if (!trimmed) return;
      let event;
      try {
        event = JSON.parse(trimmed);
      } catch {
        return; // Non-JSON lines are handled post-hoc via parseJsonLinesWithRaw.
      }
      streamedEvents.push(event);
      const item = event?.item;
      if (isReconnectingNotice(event)) {
        onProgress({ type: 'cli_fallback_notice', phase: progressPhase, step: progressStep++, message: event.message });
        return;
      }
      if (item && CODEX_TOOL_ITEM_TYPES.has(item.type)
          && (event.type === 'item.started' || event.type === 'item.completed')) {
        const projected = projectCodexToolCalls(streamedEvents);
        const id = String(item.id || '');
        const toolCall = (id && projected.find((tc) => tc.id === id)) || projected[projected.length - 1];
        if (toolCall) {
          onProgress({ type: 'cli_fallback_tool', phase: progressPhase, step: progressStep++, toolCall });
        }
        return;
      }
      if (!finalMessageAnnounced && event.type === 'item.completed' && item?.type === 'agent_message' && item.text) {
        finalMessageAnnounced = true;
        onProgress({ type: 'cli_fallback_message', phase: progressPhase, step: progressStep++, text: item.text });
      }
    } : null;

    const result = await runCommand(resolveCliBinary('codex') || 'codex', args, {
      cwd,
      env,
      timeoutMs: options.timeoutMs || 300000,
      maxOutputBytes: options.maxOutputBytes,
      onLine,
    });

    let finalMessage = '';
    try {
      finalMessage = (await fs.readFile(outputLastMessage, 'utf8')).trim();
    } catch (error) {
      finalMessageReadError = String(error?.code || error?.message || 'final_message_unavailable').slice(0, 200);
    }

    const { events, rawLines } = parseJsonLinesWithRaw(result.output);
    const toolCalls = projectCodexToolCalls(events);
    // No fallback to raw stdout — an absent agent_message (in the file AND
    // in the JSONL events) means there is no answer, full stop.
    if (!finalMessage) finalMessage = extractCodexFinalMessage(events);
    const hasAnswer = Boolean(finalMessage);

    const outcome = classifyCodexOutcome({
      events,
      stderr: result.stderr,
      rawLines,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
    });
    // The runner ALWAYS sets a failureKind when there is no usable
    // answer, even in the (unclassified) edge case of a clean exit with no
    // agent_message and no recognizable error signature.
    const failureKind = outcome.failureKind || (hasAnswer ? null : 'cli_fallback_failed');
    const success = result.success && !failureKind;

    let changedFiles = gitWorkspace ? getChangedFiles(cwd) : [];
    let diff = gitWorkspace ? getDiff(cwd, changedFiles) : '';
    if (!gitWorkspace && workspaceBaseline?.commit) {
      try {
        changedFiles = await workspaceEvidenceStore.listChangedPaths({
          cwd,
          fromCommit: workspaceBaseline.commit,
          timeoutMs: 1000,
        });
        const captured = await workspaceEvidenceStore.captureTurnDiff({
          cwd,
          fromCommit: workspaceBaseline.commit,
          timeoutMs: 1000,
        });
        diff = captured.patch || '';
      } catch {
        changedFiles = [];
        diff = '';
      }
    }

    return normalizeAgentRunResult({
      runnerId: 'codex',
      providerType: 'openai',
      mode,
      success,
      // Never the raw stdout dump — '' when there is no agent_message.
      output: finalMessage,
      stderr: result.timedOut
        ? `${result.stderr}${result.stderr ? '\n' : ''}Timed out after ${options.timeoutMs || 300000}ms`
        : result.stderr,
      sessionId,
      resumeHandle: sessionId,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      signal: result.signal,
      latencyMs: result.latencyMs,
      events,
      toolCalls,
      changedFiles,
      diff,
      hasAnswer,
      // Never leave failureKind null when success is false — classifyCodexOutcome
      // plus the hasAnswer-derived default above already cover every reachable case,
      // but this is the same defensive belt every other runner carries.
      failureKind: success ? null : (failureKind || 'agent_runtime_failed'),
      failureDetail: success ? null : truncateFailureDetailTail(
        `${outcome.detail || ''}\n${result.output}\n${result.stderr}`,
        2048,
      ),
      artifacts: {
        command: 'codex',
        outputFormat: 'jsonl',
        workspaceEvidence: {
          baselineCaptured: gitWorkspace || !!workspaceBaseline?.commit,
          error: workspaceEvidenceError,
        },
        finalMessageReadError,
      },
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = {
  id: 'codex',
  providerType: 'openai',
  kind: 'cli-agent',
  capabilities: {
    modes: ['plan', 'build', 'review', 'analysis'],
    jsonOutput: true,
    streamJson: true,
    resume: true,
    worktree: false,
  },
  buildCodexArgs,
  extractCodexFinalMessage,
  projectCodexToolCalls,
  preflightCodexAuth,
  classifyCodexOutcome,
  runTask,
};

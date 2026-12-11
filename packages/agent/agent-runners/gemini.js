'use strict';

const crypto = require('node:crypto');
const { normalizeAgentMode, normalizeAgentRunResult } = require('./contract');
const {
  runCommand,
  getChangedFiles,
  getDiff,
  parseJsonObject,
} = require('./utils');
const { resolveCliBinary } = require('../llm/cli-binary');
const { buildAgentShellEnv } = require('../coding/agent-shell-env');
const { truncateFailureDetailTail } = require('../coding/failure-kinds');

function buildGeminiArgs(prompt, opts = {}) {
  const args = [];
  if (opts.model) args.push('--model', opts.model);
  args.push('--prompt', prompt);
  args.push('--output-format', opts.outputFormat || 'json');
  if (opts.approvalMode) args.push('--approval-mode', opts.approvalMode);
  if (opts.sandbox === true) args.push('--sandbox');
  if (opts.includeDirectories) {
    const dirs = Array.isArray(opts.includeDirectories)
      ? opts.includeDirectories.join(',')
      : String(opts.includeDirectories);
    args.push('--include-directories', dirs);
  }
  return args;
}

function normalizeGeminiJson(parsed) {
  if (!parsed || typeof parsed !== 'object') return { output: '', usage: null, events: [] };
  const output = typeof parsed.response === 'string' ? parsed.response : '';
  const stats = parsed.stats || null;
  const events = stats ? [{ type: 'gemini.stats', stats }] : [];
  return { output, usage: stats ? { stats } : null, events };
}

async function runTask(options = {}) {
  const prompt = options.prompt || '';
  const cwd = options.cwd || process.cwd();
  const mode = normalizeAgentMode(options.mode);
  const sessionId = options.sessionId || crypto.randomUUID();
  const args = buildGeminiArgs(prompt, options);
  // Route the child
  // env through the same scrub/PATH-prefix helper every other CLI-fallback runner
  // uses instead of handing it a raw, unfiltered process.env.
  const result = await runCommand(resolveCliBinary('gemini') || 'gemini', args, {
    cwd,
    env: buildAgentShellEnv({}, { baseEnv: process.env }),
    timeoutMs: options.timeoutMs || 300000,
    maxOutputBytes: options.maxOutputBytes,
  });

  const parsed = parseJsonObject(result.output);
  const normalized = normalizeGeminiJson(parsed);
  const changedFiles = getChangedFiles(cwd);
  const errorText = parsed?.error?.message
    ? `${result.stderr}${result.stderr ? '\n' : ''}${parsed.error.message}`
    : result.stderr;
  const stderr = result.timedOut
    ? `${errorText}${errorText ? '\n' : ''}Timed out after ${options.timeoutMs || 300000}ms`
    : errorText;
  // `normalized.output` is only ever populated from `parsed.response` — a
  // real gemini answer. There is no `|| result.output` fallback here: raw stdout
  // (unparseable JSON, or a JSON object with no `response` field) must never be
  // reported as the answer.
  const hasAnswer = Boolean(normalized.output);
  // See the matching comment in
  // agent-runners/claude-code.js): success stays exit-code/wrapper-driven, not
  // additionally gated on hasAnswer. Downstream already derives "not delivered"
  // from `result.output` (empty here whenever hasAnswer is false, per
  // above), independent of this runner's own success field.
  const success = result.success && !parsed?.error;
  const failureKind = success ? null : (result.timedOut ? 'cli_fallback_timeout' : 'cli_fallback_failed');
  const failureDetail = success ? null : truncateFailureDetailTail(`${result.output}\n${stderr}`, 2048);

  return normalizeAgentRunResult({
    runnerId: 'gemini',
    providerType: 'google',
    mode,
    success,
    output: normalized.output,
    stderr,
    sessionId,
    resumeHandle: sessionId,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    signal: result.signal,
    latencyMs: result.latencyMs,
    events: normalized.events,
    changedFiles,
    diff: getDiff(cwd, changedFiles),
    usage: normalized.usage,
    failureKind,
    failureDetail,
    hasAnswer,
    artifacts: {
      command: 'gemini',
      outputFormat: options.outputFormat || 'json',
    },
  });
}

module.exports = {
  id: 'gemini',
  providerType: 'google',
  kind: 'cli-agent',
  capabilities: {
    modes: ['plan', 'build', 'review', 'analysis'],
    jsonOutput: true,
    streamJson: true,
    resume: true,
    worktree: true,
  },
  buildGeminiArgs,
  normalizeGeminiJson,
  runTask,
};

'use strict';

/*
 *
 * A GPT Codex lead whose last compaction holds an OpenAI-encrypted `compaction` item cannot carry
 * that ciphertext to a routed target model. The user's decision is that the SOURCE GPT
 * model writes a plaintext handoff summary before the switch.
 *
 * The summary is produced by an EPHEMERAL fork of the source thread, so:
 *   - the user's live source PTY and source thread are never touched (anti-goal: never submit into
 *     the live source session);
 *   - no rollout file is persisted for the fork (measured on Codex 0.163.0: the rollout-file set is
 *     byte-identical before and after);
 *   - the turn is a real model turn on the user's own ChatGPT account (risk: it spends quota and
 *     can take up to HANDOFF_DEADLINE_MS, which is why the caller shows a "compacting" phase).
 *
 * This module owns the child process, the app-server JSON-RPC sequence, and the text validation. It
 * writes nothing anywhere: the returned text travels in memory to lib/native-history-control.js,
 * which injects it into the forked target as one developer message.
 */

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');
// The ONE process-launch/RPC implementation. `allowTurn: true` is what makes the handoff turn legal:
// every fork and readback path keeps the fail-closed `native_fork_emitted_model_turn` guard.
const { createBoundedRpc, terminateChild } = require('./native-history-control');
// (egress): the ephemeral fork's env is constructed here, so the proxy block is
// merged explicitly. `activeEgressEnv()` is {} with no active proxy — the env stays byte-identical.
const { activeEgressEnv } = require('@memda/shared/network/egress-proxy');

// Codex rust-v0.163.0 codex-rs/prompts/templates/compact/prompt.md, verbatim (Apache-2.0; the file
// carries the upstream copyright header). Kept byte-identical on purpose: the source model must be
// asked the same question Codex asks its own compactor, or the summary is a different artifact.
const CODEX_COMPACT_PROMPT = 'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.\n'
  + '\n'
  + 'Include:\n'
  + '- Current progress and key decisions made\n'
  + '- Important context, constraints, or user preferences\n'
  + '- What remains to be done (clear next steps)\n'
  + '- Any critical data, examples, or references needed to continue\n'
  + '\n'
  + 'Be concise, structured, and focused on helping the next LLM seamlessly continue the work.\n';
// The CTM addition: what a provider switch additionally needs that a same-provider compaction
// does not. It is not a tool-using turn -- the fork is read-only and every tool is refused.
const CTM_HANDOFF_ADDITION = '\n\nAlso include, verbatim and complete: every file path you changed or must change, exact error strings and test names still failing, commands that must run next, and the single next action. Do not call tools. Reply with the summary only.';
const HANDOFF_PROMPT = `${CODEX_COMPACT_PROMPT}${CTM_HANDOFF_ADDITION}`;

const HANDOFF_MIN_CHARS = 200;
const HANDOFF_MAX_CHARS = 32_768;
const HANDOFF_DEADLINE_MS = 240_000;
const HANDOFF_APP_SERVER_ARGS = Object.freeze(['app-server', '-c', 'approval_policy="never"',
  '-c', 'sandbox_mode="read-only"']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MARKER_PREFIX = '<ctm_handoff';

/**
 * Ask the SOURCE model for the plaintext handoff that will cover its sealed compaction.
 *
 * @param {{executablePath:string, homeDir:string, codexHome:string, workingDirectory:string, tmpDir?:string|null}} source
 * @param {{sourceThreadId:string, lastTurnId:string}} checkpoint
 * @param {{signal?:AbortSignal, timeoutMs?:number}} [opts]
 * @returns {Promise<{ok:true, text:string, textSha256:string, turnId:string, model:string|null}
 *   | {ok:false, reason:'handoff_fork_failed'|'handoff_turn_failed'|'handoff_empty'|'handoff_too_long'
 *     |'handoff_marker_in_text'|'handoff_timeout'|'transition_cancelled'}>}
 */
async function writeSourceHandoff(source, checkpoint, { signal, timeoutMs } = {}) {
  if (signal?.aborted) return failure('transition_cancelled');
  const sourceThreadId = nonempty(checkpoint?.sourceThreadId);
  const lastTurnId = nonempty(checkpoint?.lastTurnId);
  const executablePath = nonempty(source?.executablePath);
  if (![executablePath, source?.homeDir, source?.codexHome, source?.workingDirectory]
    .every((value) => typeof value === 'string' && path.isAbsolute(value))
      || (source?.tmpDir != null && !path.isAbsolute(source.tmpDir))
      || !UUID_RE.test(sourceThreadId) || !lastTurnId) return failure('handoff_fork_failed');
  const deadlineMs = Number.isSafeInteger(timeoutMs) && timeoutMs > 0
    ? Math.min(timeoutMs, HANDOFF_DEADLINE_MS) : HANDOFF_DEADLINE_MS;
  const state = { turnId: '', completed: null, agentText: '', onComplete: null };
  let stage = 'fork';
  let child = null;
  let rpc = null;
  try {
    child = spawn(executablePath, [...HANDOFF_APP_SERVER_ARGS], { cwd: source.workingDirectory,
      env: handoffEnv(source), stdio: ['pipe', 'pipe', 'pipe'] });
    child.stderr.resume();
    rpc = createBoundedRpc(child, { signal, timeoutMs: deadlineMs, allowTurn: true,
      onNotification: (method, params) => observe(state, method, params) });
    const initialized = await rpc.request('initialize', {
      clientInfo: { name: 'ctm-source-handoff', version: '1' }, capabilities: {},
    });
    if (!initialized || rpc.closed) return failure('handoff_fork_failed');
    await rpc.notify('initialized', {});
    const forked = await rpc.request('thread/fork', { threadId: sourceThreadId, lastTurnId,
      ephemeral: true, excludeTurns: true });
    const ephemeralId = nonempty(forked?.thread?.id || forked?.threadId || forked?.thread_id);
    if (!UUID_RE.test(ephemeralId) || ephemeralId === sourceThreadId) return failure('handoff_fork_failed');
    stage = 'turn';
    const started = await rpc.request('turn/start', { threadId: ephemeralId,
      input: [{ type: 'text', text: HANDOFF_PROMPT }] });
    state.turnId = nonempty(started?.turn?.id || started?.turnId || started?.id);
    if (!state.turnId) return failure('handoff_turn_failed');
    const turn = await waitForTurn(state, signal, deadlineMs);
    if (signal?.aborted) return failure('transition_cancelled');
    if (!turn || turn.timedOut) return failure(turn ? 'handoff_timeout' : 'handoff_turn_failed');
    if (nonempty(turn.status) !== 'completed') return failure('handoff_turn_failed');
    const text = (agentMessageText(turn) || state.agentText).trim();
    if (text.length < HANDOFF_MIN_CHARS) return failure('handoff_empty');
    if (text.length > HANDOFF_MAX_CHARS) return failure('handoff_too_long');
    // The target's own readback looks for this prefix; a summary that already contains one could
    // forge coverage for an unrelated sealed item.
    if (text.includes(MARKER_PREFIX)) return failure('handoff_marker_in_text');
    return { ok: true, text, textSha256: sha256(text), turnId: state.turnId,
      model: nonempty(turn.model || turn.modelId) || null };
  } catch (error) {
    if (signal?.aborted || error?.code === 'transition_cancelled') return failure('transition_cancelled');
    if (error?.code === 'native_rpc_deadline') return failure('handoff_timeout');
    return failure(stage === 'turn' ? 'handoff_turn_failed' : 'handoff_fork_failed');
  } finally {
    // The ephemeral fork must never outlive this call, on any path -- including a refusal or an abort.
    if (rpc) await rpc.close();
    else await terminateChild(child);
  }
}

function handoffEnv(source) {
  const env = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: source.homeDir,
    CODEX_HOME: source.codexHome, LANG: process.env.LANG || 'C',
    CTM_PROCESS_ROLE: 'ctm-source-handoff', ...activeEgressEnv() };
  if (source.tmpDir) env.TMPDIR = source.tmpDir;
  return env;
}

// The single notification sink: turn/completed carries the finished turn (with its items), and
// item/completed is the fallback if a Codex version reports the agent message only there.
function observe(state, method, params) {
  if (method === 'item/completed') {
    const item = params?.item;
    if (nonempty(item?.type) === 'agentMessage' && typeof item.text === 'string'
        && (!state.turnId || nonempty(params?.turnId || item.turn_id) === state.turnId)) {
      state.agentText = item.text;
    }
    return;
  }
  if (method !== 'turn/completed') return;
  const turn = params?.turn;
  if (state.turnId && nonempty(turn?.id) !== state.turnId) return;
  state.completed = isRecord(turn) ? turn : null;
  const settle = state.onComplete;
  state.onComplete = null;
  if (settle) settle(state.completed);
}

function waitForTurn(state, signal, deadlineMs) {
  if (state.completed) return Promise.resolve(state.completed);
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => finish({ timedOut: true }), deadlineMs);
    const onAbort = () => finish(null);
    function finish(value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      state.onComplete = null;
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    }
    state.onComplete = finish;
    signal?.addEventListener('abort', onAbort, { once: true });
    if (state.completed) finish(state.completed);
  });
}

function agentMessageText(turn) {
  if (!Array.isArray(turn?.items)) return '';
  for (let index = turn.items.length - 1; index >= 0; index -= 1) {
    const item = turn.items[index];
    if (nonempty(item?.type) === 'agentMessage' && typeof item.text === 'string') return item.text;
  }
  return '';
}

function failure(reason) { return { ok: false, reason }; }
function sha256(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function nonempty(value) { return typeof value === 'string' && value.trim() ? value.trim() : ''; }
function isRecord(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }

module.exports = { writeSourceHandoff, HANDOFF_PROMPT, HANDOFF_MIN_CHARS, HANDOFF_MAX_CHARS,
  HANDOFF_DEADLINE_MS };

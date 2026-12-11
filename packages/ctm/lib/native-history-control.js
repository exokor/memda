'use strict';

const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const path = require('node:path');
const { codexProxyProviderArgs } = require('./codex-launch-health');
// The app-server child env is constructed here, so the proxy block is
// merged explicitly. `activeEgressEnv()` is {} with no active proxy — the env stays byte-identical.
const { activeEgressEnv } = require('@memda/shared/network/egress-proxy');
// The adapter id and the non-elevated cyber program set come from the one table. The Codex
// version is recorded provenance only: the two validators below refuse a missing/blank
// version string but never compare it against a qualified-version table, range or floor.
const { CODEX_CONTROL_ADAPTER, isNonElevatedCyberAccessProgram } = require('./codex-harness-qualification');

const QUALIFIED_ADAPTER = CODEX_CONTROL_ADAPTER;
const MAX_FRAME_BYTES = 1024 * 1024;
const TURNS_PAGE_LIMIT = 8;
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_TIMEOUT_MS = 30_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POLICY_CONFIG_KEYS = new Set(['approval_policy', 'sandbox_mode', 'sandbox_workspace_write.network_access',
  'sandbox_workspace_write.writable_roots', 'sandbox_workspace_write.allowed_domains',
  'sandbox_workspace_write.exclude_tmpdir_env_var', 'sandbox_workspace_write.exclude_slash_tmp']);
const HANDOFF_SHA_RE = /^[a-f0-9]{64}$/;
// The plaintext
// handoff the source model wrote, verbatim from Codex rust-v0.163.0
// codex-rs/prompts/templates/compact/summary_prefix.md (Apache-2.0, attributed there). It is the
// same preamble Codex puts in front of a native summary, so the target reads it as one.
const SUMMARY_PREFIX = 'Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:';
// The ONE marker grammar the scanner (lib/history-transition-read-op.js HANDOFF_MARKER) and the
// proxy (lib/model-proxy/collaboration-codec.js) both read. The sha binds the summary to exactly
// one sealed compaction item; the model name is what the source model was when it wrote it.
const HANDOFF_MARKER_PREFIX = '<ctm_handoff compaction_sha256="';

function handoffMessage(handoff) {
  if (!isRecord(handoff) || !HANDOFF_SHA_RE.test(String(handoff.compactionSha256 || ''))
      || typeof handoff.text !== 'string' || !handoff.text.trim()
      || !nonempty(handoff.sourceModel)) throw adapterError('native_handoff_inject_failed');
  const body = `${HANDOFF_MARKER_PREFIX}${handoff.compactionSha256}" source_model="${handoff.sourceModel}">\n`
    + SUMMARY_PREFIX + '\n\n' + handoff.text + '\n</ctm_handoff>';
  return { type: 'message', role: 'developer', content: [{ type: 'input_text', text: body }] };
}

function createCodexNativeHistoryControl({ sourceRecipe, targetRecipe } = {}) {
  const source = validateSource(sourceRecipe);
  const target = validateTarget(targetRecipe);
  if (source.cyberAccessProgram !== target.cyberAccessProgram
      || source.approvalPolicy !== target.approvalPolicy
      || !sameSandboxPolicy(source.sandboxPolicy, target.sandboxPolicy)) {
    throw adapterError('native_fork_policy_mismatch');
  }
  return Object.freeze({
    adapterVersion: QUALIFIED_ADAPTER,
    forkCheckpoint: (checkpoint, options = {}) => forkCheckpoint(source, target, checkpoint, options),
  });
}

function validateSource(recipe) {
  if (!isRecord(recipe) || recipe.controlAdapterVersion !== QUALIFIED_ADAPTER
      || !nonempty(recipe.programVersion) || !absolute(recipe.executablePath)
      || !absolute(recipe.codexHome) || !absolute(recipe.homeDir) || !absolute(recipe.workingDirectory)
      || (recipe.tmpDir != null && !absolute(recipe.tmpDir))
      || !validCyberAccessProgram(recipe.cyberAccessProgram)
      || !validApprovalPolicy(recipe.approvalPolicy) || !validSandboxPolicy(recipe.sandboxPolicy)) {
    throw adapterError('native_adapter_unsupported');
  }
  return Object.freeze({ executablePath: recipe.executablePath, codexHome: recipe.codexHome,
    homeDir: recipe.homeDir, workingDirectory: recipe.workingDirectory,
    tmpDir: recipe.tmpDir || null,
    cyberAccessProgram: recipe.cyberAccessProgram, approvalPolicy: recipe.approvalPolicy,
    sandboxPolicy: Object.freeze({ ...recipe.sandboxPolicy }) });
}

function validateTarget(recipe) {
  if (!isRecord(recipe) || recipe.harness !== 'codex-cli' || !nonempty(recipe.harnessVersion)
      || !nonempty(recipe.providerId) || !nonempty(recipe.providerName) || !nonempty(recipe.modelId)
      || !Number.isSafeInteger(recipe.proxyPort) || recipe.proxyPort < 1 || recipe.proxyPort > 65535
      || !validAlias(recipe.alias) || !validEnvKey(recipe.authEnvKey)
      || !validApprovalPolicy(recipe.approvalPolicy)
      || !['read-only', 'workspace-write', 'danger-full-access'].includes(recipe.sandboxMode)
      || !validSandboxPolicy(recipe.sandboxPolicy) || recipe.sandboxPolicy.type !== recipe.sandboxMode
      || !validCyberAccessProgram(recipe.cyberAccessProgram)
      || (recipe.catalogPath !== null && recipe.catalogPath !== undefined && !absolute(recipe.catalogPath))) {
    throw adapterError('target_native_recipe_invalid');
  }
  return Object.freeze({
    providerId: recipe.providerId, providerName: recipe.providerName, proxyPort: recipe.proxyPort,
    alias: recipe.alias, authEnvKey: recipe.authEnvKey, modelId: recipe.modelId,
    approvalPolicy: recipe.approvalPolicy, sandboxMode: recipe.sandboxMode,
    cyberAccessProgram: recipe.cyberAccessProgram, sandboxPolicy: Object.freeze({ ...recipe.sandboxPolicy }),
    catalogPath: recipe.catalogPath || null,
    policyOverrides: validatePolicyOverrides(recipe.policyOverrides),
  });
}

function validatePolicyOverrides(value) {
  if (value === undefined || value === null) return Object.freeze({});
  if (!isRecord(value) || Object.keys(value).some((key) => !POLICY_CONFIG_KEYS.has(key))) throw adapterError('native_policy_override_unqualified');
  const output = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'approval_policy' || key === 'sandbox_mode') {
      if (typeof item !== 'string' || !/^[a-z][a-z-]{1,40}$/.test(item)) throw adapterError('native_policy_override_unqualified');
    } else if (key.endsWith('.network_access') || key.endsWith('.exclude_tmpdir_env_var') || key.endsWith('.exclude_slash_tmp')) {
      if (typeof item !== 'boolean') throw adapterError('native_policy_override_unqualified');
    } else {
      if (!Array.isArray(item) || item.length > 256 || item.some((entry) => typeof entry !== 'string'
          || entry.length > 2048 || (key.endsWith('.writable_roots') && !path.isAbsolute(entry)))) {
        throw adapterError('native_policy_override_unqualified');
      }
    }
    output[key] = item;
  }
  return Object.freeze(output);
}

async function forkCheckpoint(source, target, checkpoint, { signal, timeoutMs = DEFAULT_TIMEOUT_MS, targetAuthToken, handoff } = {}) {
  const sourceThreadId = nonempty(checkpoint?.sourceThreadId);
  const lastTurnId = nonempty(checkpoint?.lastTurnId);
  const sourceGeneration = nonempty(checkpoint?.sourceGeneration);
  if (!UUID_RE.test(sourceThreadId) || !lastTurnId || !sourceGeneration) throw adapterError('source_checkpoint_invalid');
  // The handoff message is validated BEFORE the fork starts, so an unusable summary can never
  // leave a half-created target thread behind.
  const handoffItem = handoff === undefined || handoff === null ? null : handoffMessage(handoff);
  if (signal?.aborted) throw adapterError('transition_cancelled');
  const deadlineMs = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
  const deadlineAt = Date.now() + deadlineMs;
  const args = buildAppServerArgs(target);
  let rpc = null;
  let createdTargetId = '';
  try {
    rpc = startAppServer(source, args, target, signal, remainingMs(deadlineAt), targetAuthToken);
    const initialized = await rpc.request('initialize', {
      clientInfo: { name: 'ctm-history-transition', version: '1' }, capabilities: {},
    });
    if (!initialized || rpc.closed) throw adapterError('native_initialize_failed');
    await rpc.notify('initialized', {});
    // excludeTurns: a full-history fork response is the whole thread in one frame (a live 23 MB
    // rollout hydrates to 5.5 MB); only the new thread id is read from it.
    const result = await rpc.request('thread/fork', {
      threadId: sourceThreadId, lastTurnId, model: target.modelId, ephemeral: false, excludeTurns: true,
    });
    if (signal?.aborted) throw adapterError('transition_cancelled');
    const targetThreadId = nonempty(result?.thread?.id || result?.threadId || result?.thread_id);
    createdTargetId = targetThreadId;
    if (!UUID_RE.test(targetThreadId) || targetThreadId === sourceThreadId) throw adapterError('native_fork_checkpoint_invalid');
    // The covered compaction's plaintext handoff is persisted INTO the forked thread as one
    // developer message. Codex sends the sealed `compaction` item on verbatim; the proxy drops it
    // only when this same request carries the marker, so a failed inject must fail the fork closed.
    if (handoffItem) {
      try { await rpc.request('thread/inject_items', { threadId: targetThreadId, items: [handoffItem] }); }
      catch { throw adapterError('native_handoff_inject_failed'); }
    }
    // Close the creating process before the readback. A new app-server must recover the
    // fork from disk; resuming in the process that created it could pass from cache alone.
    await rpc.close();
    rpc = null;
    const resumed = await coldResume(source, args, target, targetThreadId, lastTurnId, signal, remainingMs(deadlineAt), targetAuthToken);
    if (signal?.aborted) throw adapterError('transition_cancelled');
    const resumedId = nonempty(resumed?.thread?.id || resumed?.threadId || resumed?.thread_id);
    if (resumedId !== targetThreadId || resumed.restoredCheckpoint?.turnId !== lastTurnId
        || resumed.restoredCheckpoint?.status !== 'completed') throw adapterError('native_fork_cold_resume_mismatch');
    return Object.freeze({
      sourceThreadId, sourceGeneration, sourceLastTurnId: lastTurnId, targetThreadId,
      targetCheckpoint: { kind: 'codex-native-thread', id: targetThreadId },
      restoredCheckpoint: resumed.restoredCheckpoint,
      coldResumeVerified: true, adapterVersion: QUALIFIED_ADAPTER,
    });
  } catch (error) {
    const safeError = error?.code ? error : adapterError('native_history_control_failed');
    if (createdTargetId) {
      safeError.nativeForkOwnership = Object.freeze({ sourceThreadId, sourceGeneration,
        targetThreadId: createdTargetId, lastTurnId });
    }
    throw safeError;
  } finally {
    if (rpc) await rpc.close();
  }
}

function startAppServer(source, args, target, signal, timeoutMs, targetAuthToken) {
  if (signal?.aborted) throw adapterError('transition_cancelled');
  const env = buildAppServerEnv(source, target, targetAuthToken);
  const child = spawn(source.executablePath, ['app-server', ...args], {
    cwd: source.workingDirectory, env, stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.resume();
  return createBoundedRpc(child, { signal, timeoutMs });
}

function buildAppServerEnv(source, target, targetAuthToken) {
  const env = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: source.homeDir,
    CODEX_HOME: source.codexHome, LANG: process.env.LANG || 'C',
    CTM_PROCESS_ROLE: 'ctm-native-history-control', ...activeEgressEnv() };
  if (source.tmpDir) env.TMPDIR = source.tmpDir;
  if (targetAuthToken !== undefined) {
    if (typeof targetAuthToken !== 'string' || !targetAuthToken || targetAuthToken.length > 4096
        || !validEnvKey(target?.authEnvKey)) throw adapterError('target_auth_unavailable');
    env[target.authEnvKey] = targetAuthToken;
  }
  return env;
}

async function coldResume(source, args, target, threadId, expectedLastTurnId, signal, timeoutMs, targetAuthToken) {
  const rpc = startAppServer(source, args, target, signal, timeoutMs, targetAuthToken);
  try {
    const initialized = await rpc.request('initialize', {
      clientInfo: { name: 'ctm-history-transition-readback', version: '1' }, capabilities: {},
    });
    if (!initialized || rpc.closed) throw adapterError('native_readback_initialize_failed');
    await rpc.notify('initialized', {});
    const resumed = await rpc.request('thread/resume', { threadId, excludeTurns: true });
    const resumedId = nonempty(resumed?.thread?.id || resumed?.threadId || resumed?.thread_id);
    if (resumedId !== threadId) throw adapterError('native_fork_cold_resume_mismatch');
    const restored = await findTurn(rpc, threadId, expectedLastTurnId);
    if (restored?.status !== 'completed') throw adapterError('native_fork_cold_resume_checkpoint_mismatch');
    return { ...resumed, restoredCheckpoint: { turnId: restored.id, status: restored.status } };
  } finally {
    await rpc.close();
  }
}

// Codex rust-v0.163.0 thread/turns/list, newest first and without items: the fork ends at the
// checkpoint, so it is on the first page, and a page stays ~2 KB however long the thread is
// (measured on a 24-turn thread: 3 pages of 8, largest frame 2,021 B).
async function findTurn(rpc, threadId, turnId) {
  let cursor = null;
  do {
    const page = await rpc.request('thread/turns/list', { threadId, limit: TURNS_PAGE_LIMIT,
      sortDirection: 'desc', itemsView: 'notLoaded', ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(page?.data)) throw adapterError('native_fork_cold_resume_checkpoint_mismatch');
    const turn = page.data.find((item) => item?.id === turnId);
    if (turn) return turn;
    cursor = nonempty(page.nextCursor);
  } while (cursor);
  return null;
}

function buildAppServerArgs(target) {
  const args = codexProxyProviderArgs({
    providerId: target.providerId, name: target.providerName, proxyPort: target.proxyPort,
    alias: target.alias, envKey: target.authEnvKey,
  });
  args.push('-c', `approval_policy=${JSON.stringify(target.approvalPolicy)}`,
    '-c', `sandbox_mode=${JSON.stringify(target.sandboxMode)}`);
  for (const [key, value] of Object.entries(target.policyOverrides || {})) {
    args.push('-c', `${key}=${JSON.stringify(value)}`);
  }
  if (target.catalogPath) args.push('-c', `model_catalog_json=${JSON.stringify(target.catalogPath)}`);
  return args;
}

function createBoundedRpc(child, { signal, timeoutMs, allowTurn = false, onNotification = null }) {
  let buffer = '';
  let closed = false;
  let nextId = 1;
  const decoder = new StringDecoder('utf8');
  const waiters = new Map();
  let failure = null;
  let termination = null;
  let closePromise = null;
  const terminateOnce = () => {
    if (!termination) termination = terminateChild(child);
    return termination;
  };
  const fail = (error) => {
    if (failure) return;
    failure = error;
    for (const waiter of waiters.values()) waiter.reject(error);
    waiters.clear();
  };
  child.stdout.on('data', (chunk) => {
    buffer += decoder.write(chunk);
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      if (Buffer.byteLength(line, 'utf8') > MAX_FRAME_BYTES) {
        fail(adapterError('native_rpc_frame_too_large'));
        void terminateOnce();
        return;
      }
      let message;
      try { message = JSON.parse(line); } catch { fail(adapterError('native_rpc_frame_invalid')); void terminateOnce(); return; }
      if (!isRecord(message) || (message.jsonrpc !== undefined && message.jsonrpc !== '2.0')) {
        fail(adapterError('native_rpc_frame_invalid')); void terminateOnce(); return;
      }
      if (!Object.prototype.hasOwnProperty.call(message, 'id')) {
        if (typeof message.method !== 'string' || !message.method.trim()
            || (message.params !== undefined && !isRecord(message.params))) {
          fail(adapterError('native_rpc_frame_invalid')); void terminateOnce(); return;
        }
        // The ephemeral handoff fork is the ONE caller that runs a model turn on purpose, and it
        // asks for that explicitly. Every fork/readback path keeps the fail-closed guard.
        if (!allowTurn && /^(?:turn|item)\//.test(message.method)) {
          fail(adapterError('native_fork_emitted_model_turn'));
          void terminateOnce();
          return;
        }
        if (onNotification) onNotification(message.method, message.params);
        continue;
      }
      if (!Number.isSafeInteger(message.id) || !waiters.has(message.id)) {
        fail(adapterError('native_rpc_response_id_mismatch'));
        void terminateOnce();
        return;
      }
      const waiter = waiters.get(message.id);
      waiters.delete(message.id);
      const hasResult = Object.prototype.hasOwnProperty.call(message, 'result');
      const hasError = Object.prototype.hasOwnProperty.call(message, 'error');
      if (typeof message.method === 'string' || hasResult === hasError) {
        waiter.reject(adapterError('native_rpc_frame_invalid'));
        fail(adapterError('native_rpc_frame_invalid'));
        void terminateOnce();
      } else if (hasError) waiter.reject(adapterError('native_rpc_request_failed'));
      else waiter.resolve(message.result);
    }
    if (Buffer.byteLength(buffer, 'utf8') > MAX_FRAME_BYTES) {
      fail(adapterError('native_rpc_frame_too_large'));
      void terminateOnce();
      buffer = '';
    }
  });
  child.stdin.on('error', () => { fail(adapterError('native_rpc_write_failed')); void terminateOnce(); });
  child.on('error', () => { fail(adapterError('native_process_spawn_failed')); void terminateOnce(); });
  child.on('close', () => { closed = true; fail(adapterError('native_process_closed')); });
  const onAbort = () => { fail(adapterError('transition_cancelled')); void terminateOnce(); };
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  const deadline = setTimeout(() => { fail(adapterError('native_rpc_deadline')); void terminateOnce(); }, timeoutMs);

  function writeFrame(frame) {
    if (failure || closed || child.stdin.destroyed) return Promise.reject(failure || adapterError('native_process_closed'));
    return new Promise((resolve, reject) => {
      let writeDone = false;
      let drainDone = true;
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        if (error) { settled = true; reject(error); return; }
        if (writeDone && drainDone) { settled = true; resolve(); }
      };
      const onDrain = () => { drainDone = true; finish(); };
      const accepted = child.stdin.write(frame, (error) => {
        if (error) { finish(adapterError('native_rpc_write_failed')); return; }
        writeDone = true;
        finish();
      });
      if (!accepted) {
        drainDone = false;
        child.stdin.once('drain', onDrain);
      }
    });
  }

  function request(method, params) {
    if (failure || closed) return Promise.reject(failure || adapterError('native_process_closed'));
    const id = nextId++;
    if (!Number.isSafeInteger(id)) return Promise.reject(adapterError('native_rpc_id_exhausted'));
    const frame = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
    if (Buffer.byteLength(frame, 'utf8') > MAX_FRAME_BYTES) return Promise.reject(adapterError('native_rpc_frame_too_large'));
    const response = new Promise((resolve, reject) => {
      waiters.set(id, { resolve, reject });
    });
    return Promise.all([writeFrame(frame), response]).then(([, result]) => result, (error) => {
      const waiter = waiters.get(id);
      if (waiter) { waiters.delete(id); waiter.reject(error); }
      throw error;
    });
  }
  function notify(method, params) {
    if (failure || closed) return Promise.reject(failure || adapterError('native_process_closed'));
    const frame = `${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`;
    if (Buffer.byteLength(frame, 'utf8') > MAX_FRAME_BYTES) return Promise.reject(adapterError('native_rpc_frame_too_large'));
    return writeFrame(frame);
  }

  return {
    get closed() { return closed; },
    request,
    notify,
    close() {
      if (!closePromise) closePromise = (async () => {
        clearTimeout(deadline);
        signal?.removeEventListener('abort', onAbort);
        if (!closed && child.exitCode === null && child.signalCode === null) await terminateOnce();
      })();
      return closePromise;
    },
  };
}

async function terminateChild(child) {
  if (child.stdout.destroyed && child.stderr.destroyed && child.stdin.destroyed) return;
  try { child.kill('SIGTERM'); } catch { await waitForClose(child); return; }
  let timer;
  const closedAfterTerm = await Promise.race([
    waitForClose(child).then(() => true),
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), 1000); }),
  ]);
  clearTimeout(timer);
  if (!closedAfterTerm) {
    try { child.kill('SIGKILL'); } catch { await waitForClose(child); return; }
    await waitForClose(child);
  }
}

function waitForClose(child) {
  if (child.stdout.destroyed && child.stderr.destroyed && child.stdin.destroyed) return Promise.resolve();
  return new Promise((resolve) => child.once('close', resolve));
}

function remainingMs(deadlineAt) {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw adapterError('native_rpc_deadline');
  return remaining;
}

function adapterError(code) { const error = new Error(code); error.code = code; return error; }
function absolute(value) { return typeof value === 'string' && path.isAbsolute(value); }
function nonempty(value) { return typeof value === 'string' && value.trim() ? value.trim() : ''; }
function validAlias(value) { return typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(value); }
function validEnvKey(value) { return typeof value === 'string' && /^[A-Z_][A-Z0-9_]{0,63}$/.test(value); }
function validCyberAccessProgram(value) { return isNonElevatedCyberAccessProgram(value); }
function validApprovalPolicy(value) { return ['never', 'on-request', 'on-failure', 'untrusted'].includes(value); }
function validSandboxPolicy(value) {
  return isRecord(value) && ['read-only', 'workspace-write', 'danger-full-access'].includes(value.type)
    && typeof value.networkAccess === 'boolean'
    && (value.writableRootsRevision === null || /^[a-f0-9]{64}$/.test(value.writableRootsRevision))
    && (value.allowedDomainsRevision === null || /^[a-f0-9]{64}$/.test(value.allowedDomainsRevision));
}
function sameSandboxPolicy(a, b) {
  return a?.type === b?.type && a?.networkAccess === b?.networkAccess
    && a?.writableRootsRevision === b?.writableRootsRevision
    && a?.allowedDomainsRevision === b?.allowedDomainsRevision;
}
function isRecord(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }

module.exports = { createCodexNativeHistoryControl, buildAppServerArgs, buildAppServerEnv, QUALIFIED_ADAPTER,
  createBoundedRpc, terminateChild, handoffMessage, SUMMARY_PREFIX, HANDOFF_MARKER_PREFIX };

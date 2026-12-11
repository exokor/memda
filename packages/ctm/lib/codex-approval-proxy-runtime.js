'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createCodexUnixApprovalProxy } = require('./codex-app-server-proxy');
const { issueStructuredShellEvidence } = require('./approval-blocklist-policy');
const leadWorkPolicy = require('./lead-work-policy');
// The repeat suffix, threaded from
// the ONE program-lane marker the session's launch set (lib/lead-session-policy.js).
const { isProgramLaneSpawn } = require('./lead-session-policy');
const leadWorkTracker = require('./lead-work-tracker');
// The live-db write guard's own switch (lib/env-flags.js `CTM_LIVE_DB_WRITE_GUARD`, default ON) and
// the SAME pure predicate the Claude PreToolUse Bash path uses — Codex reuses the one module rather
// than a second copy.
const liveDbWriteGuard = require('./live-db-write-guard');
const { getDataDir } = require('./data-dir');
const { boolFlag } = require('./env-flags');
const LIVE_DB_WRITE_GUARD_FLAG = liveDbWriteGuard.FLAG_NAME;

function isCodexCommand(cmd) {
  return /(^|\/)codex(?:\s|$)/.test(String(cmd || ''));
}

function hasRemoteArg(args) {
  return Array.isArray(args) && args.some(arg => arg === '--remote' || String(arg).startsWith('--remote='));
}

function injectCodexRemoteArgs(args, readiness = {}) {
  if (!readiness.ready || !readiness.socketPath || hasRemoteArg(args)) return args;
  return ['--remote', `unix://${readiness.socketPath}`, ...(Array.isArray(args) ? args : [])];
}

function safeSegment(value) {
  return String(value || 'session').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80) || 'session';
}

// The Codex analog of the Claude PreToolUse lead-work rule. Codex
// has no PostToolUse tool name, so the edit counter is fed at `decideCodexApprovalRequest`
// time (a patch accepted → one edit) and the "this prompt launched a worker" fact comes from
// the tracker's worker_sessions fallback. Returns the deny object or null.
function _leadWorkDeny({ request, sessionRole, sessionId }) {
  if (sessionRole !== 'lead') return null;
  const snapshot = leadWorkTracker.snapshot(sessionId);
  const kind = String(request?.kind || '');
  const cwd = request?.request?.cwd || request?.context?.cwd || '';
  const base = {
    cwd,
    sessionRole,
    // (lane-approvals item 6): a program-lane repeat refusal ends with the
    // `memda_program_report` suffix, not "tell the owner what is blocked".
    isProgramLane: sessionId ? isProgramLaneSpawn(sessionId) : false,
    // The snapshot IS the policy input, including `deniesThisPrompt`.
    ...snapshot,
  };
  if (kind === 'patch') {
    const fileChanges = request?.request?.fileChanges;
    const files = fileChanges && typeof fileChanges === 'object' && !Array.isArray(fileChanges)
      ? Object.keys(fileChanges) : [];
    // Deny when ANY path in the patch is non-exempt and the budget is reached — one
    // non-exempt write past the budget is the pattern the budget exists to stop. Only the FIRST
    // denying path is recorded (one denial per call, never one per path).
    for (const filePath of files) {
      const decision = leadWorkPolicy.decideLeadWork({ ...base, toolName: 'Edit', filePath });
      if (decision.deny) {
        leadWorkTracker.noteDeny(sessionId, decision.denyKey);
        return decision;
      }
    }
    return null;
  }
  const decision = leadWorkPolicy.decideLeadWork({
    ...base,
    toolName: 'Bash',
    command: request?.context?.command || '',
  });
  if (decision.deny) leadWorkTracker.noteDeny(sessionId, decision.denyKey);
  return decision.deny ? decision : null;
}

async function decideCodexApprovalRequest({
  request, approvalAgent, session, sessionId, runtimeBinding = '',
} = {}) {
  const native = request?.request || {};
  const semantic = request?.semanticCommand || {};
  const projectRoot = String(session?.projectRoot || session?.cwd || '');
  const hasRequestIdentity = Boolean(native.rpcId && (native.itemId || native.approvalId));
  const semanticEvidence = issueStructuredShellEvidence({
    command: request?.context?.command || '',
    analysisCommand: semantic.analysisCommand || '',
    cwd: request?.context?.cwd || semantic.cwd || session?.cwd || process.cwd(),
    projectRoot: projectRoot || process.cwd(),
    shellDialect: semantic.shellDialect || 'bash',
    sourceKind: semantic.sourceKind || 'codex_structured_unknown',
    complete: semantic.sourceComplete === true && hasRequestIdentity,
    reasonCode: semantic.reasonCode || (!hasRequestIdentity ? 'structured_request_identity_missing' : ''),
    argv: semantic.argv,
    identity: {
      rpcId: native.rpcId || '', threadId: native.threadId || '', turnId: native.turnId || '',
      itemId: native.itemId || '', approvalId: native.approvalId || '', runtimeBinding,
    },
  });
  const context = {
    ...(request?.context || {}),
    projectRoot,
    toolInput: {
      command: request?.context?.command || '',
      codexRequest: {
        rpcId: native.rpcId || '', threadId: native.threadId || '', turnId: native.turnId || '',
        itemId: native.itemId || '', approvalId: native.approvalId || '', runtimeBinding,
      },
    },
  };
  // Lead-work policy runs BEFORE the cascade: a lead's long command or an over-budget
  // patch is declined outright, and the decline carries the reason. Returning the
  // `{ decision, payload }` shape (already understood by createCodexUnixApprovalProxy) is
  // what threads `payload.rejection` into buildCodexApprovalResponse — no other file changes.
  const sessionRole = session?.id ? (session.agentRole === 'worker' ? 'worker' : 'lead') : 'unknown';
  const leadDeny = _leadWorkDeny({ request, sessionRole, sessionId });
  if (leadDeny) return { decision: 'deny', payload: { rejection: leadDeny.reason } };

  // The live-db write guard (lib/live-db-write-guard.js): the Codex analog of the Claude PreToolUse
  // Bash refusal. A read-write `sqlite3` (or a `node -e` / `python -c` one-liner) that opens a
  // *.db/*.sqlite under the live data dir would checkpoint and unlink its WAL/SHM sidecars on close.
  // A command-execution approval is declined with the read-only-reopen hint and never reaches
  // decideApproval. The switch is boolFlag('CTM_LIVE_DB_WRITE_GUARD', true) — default ON; '0' restores
  // today's behaviour. The `{decision, payload:{rejection}}` shape is the same one the leadDeny return
  // above uses, which createCodexUnixApprovalProxy threads into buildCodexApprovalResponse — no new
  // field.
  if (String(request?.kind || '') === 'command' && boolFlag(LIVE_DB_WRITE_GUARD_FLAG, true)) {
    const liveDbDeny = liveDbWriteGuard.liveDbWriteVerdict({
      command: request?.context?.command || '',
      cwd: request?.context?.cwd || session?.cwd || '',
      liveDataDirs: [getDataDir()],
    });
    if (liveDbDeny.deny) return { decision: 'deny', payload: { rejection: liveDbDeny.reason } };
  }

  const verdict = await approvalAgent.decideApproval(context, session, {
    provider: 'codex',
    sessionId,
    turnId: native.turnId || '',
    callId: native.itemId || '',
    approvalId: native.approvalId || '',
    semanticEvidence,
  });
  if (verdict?.decision === 'allow') {
    const readRevision = approvalAgent.getApprovalBlocklistPolicyRevision;
    const evaluatedRevision = String(verdict.blocklistPolicyRevision || '').trim();
    if (typeof readRevision !== 'function' || !evaluatedRevision) return 'ask';
    try {
      const currentRevision = String(readRevision() || '').trim();
      if (!currentRevision || evaluatedRevision !== currentRevision) return 'ask';
    } catch (error) { return 'ask'; }
    // An accepted patch is this session's self-edit (Codex emits no PostToolUse).
    if (request?.kind === 'patch') leadWorkTracker.noteEdit(sessionId);
    return 'allow';
  }
  if (verdict?.decidedBy === 'blocklist') return 'abort';
  if (verdict?.decision === 'deny') return 'deny';
  return 'ask';
}

async function defaultWaitForSocket(socketPath, child, timeoutMs = 5000) {
  const deadline = Date.now() + Math.max(250, Number(timeoutMs) || 5000);
  let exited = false;
  let exitCode = null;
  let spawnError = null;
  const onExit = code => { exited = true; exitCode = code; };
  const onError = error => { spawnError = error; };
  child?.once?.('exit', onExit);
  child?.once?.('error', onError);
  try {
    while (Date.now() < deadline) {
      if (spawnError) {
        spawnError.code = spawnError.code || 'CTM_CODEX_APP_SERVER_SPAWN_FAILED';
        throw spawnError;
      }
      if (exited) {
        const error = new Error(`Codex app-server exited before socket readiness (code=${exitCode})`);
        error.code = 'CTM_CODEX_APP_SERVER_EXITED';
        throw error;
      }
      try {
        if ((await fs.promises.lstat(socketPath)).isSocket()) return;
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  } finally {
    child?.off?.('exit', onExit);
    child?.off?.('error', onError);
  }
  const error = new Error('Codex app-server socket readiness timed out');
  error.code = 'CTM_CODEX_APP_SERVER_TIMEOUT';
  throw error;
}

async function prepareCodexApprovalProxyRuntime(options = {}) {
  const args = Array.isArray(options.args) ? options.args : [];
  if (options.enabled !== true) return { ready: false, skipped: 'disabled', args };
  if (!isCodexCommand(options.cmd)) return { ready: false, skipped: 'not_codex', args };
  if (hasRemoteArg(args)) return { ready: false, skipped: 'user_remote', args };

  const rawDataDir = String(options.dataDir || '');
  if (!path.isAbsolute(rawDataDir)) throw new Error('Codex approval proxy dataDir must be absolute');
  const dataDir = path.resolve(rawDataDir);
  const segment = `${safeSegment(options.sessionId)}-${Math.max(0, Number(options.generation) || 0)}`;
  const runtimeDir = path.join(dataDir, 'codex-approval-proxy', segment);
  const upstreamSocketPath = path.join(runtimeDir, 'app-server.sock');
  const socketPath = path.join(runtimeDir, 'ctm-proxy.sock');
  await fs.promises.mkdir(runtimeDir, { recursive: true, mode: 0o700 });

  const spawnFn = options.spawnFn || spawn;
  const child = spawnFn(options.cmd, [
    'app-server', '--listen', `unix://${upstreamSocketPath}`,
  ], {
    cwd: options.cwd,
    env: options.env,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  const waitForSocket = options.waitForSocket || defaultWaitForSocket;
  const createProxy = options.createProxy || createCodexUnixApprovalProxy;
  let proxy = null;
  let closed = false;

  async function close() {
    if (closed) return;
    closed = true;
    try { await proxy?.close?.(); } catch (error) { void error; }
    try { if (!child.killed) child.kill('SIGTERM'); } catch (error) { void error; }
  }

  try {
    await waitForSocket(upstreamSocketPath, child, options.readinessTimeoutMs);
    proxy = createProxy({
      socketPath,
      upstreamSocketPath,
      allowedRoot: runtimeDir,
      mode: options.mode,
      decide: options.decide,
      onEvent: options.onEvent,
    });
    await proxy.start();
    return {
      ready: true,
      mode: options.mode === 'canary' ? 'canary' : 'shadow',
      socketPath,
      upstreamSocketPath,
      args: injectCodexRemoteArgs(args, { ready: true, socketPath }),
      child,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

function beginCodexApprovalProxyPreparation(options = {}) {
  if (options.enabled !== true) return null;
  const msg = options.msg || {};
  if (msg._codexApprovalProxyPreparing === true) return msg._codexApprovalProxyPreparation;
  if (msg._codexApprovalProxyPreparationDone === true) return null;
  msg._codexApprovalProxyPreparing = true;
  const getSession = typeof options.getSession === 'function' ? options.getSession : () => null;
  const recordDiagnostic = typeof options.recordDiagnostic === 'function' ? options.recordDiagnostic : () => {};
  const resume = typeof options.resume === 'function' ? options.resume : async () => {};
  const proxyPreparation = prepareCodexApprovalProxyRuntime({
    enabled: true,
    mode: options.mode,
    sessionId: options.sessionId,
    generation: options.generation,
    dataDir: options.dataDir,
    cmd: options.cmd,
    args: options.args,
    cwd: options.cwd,
    env: options.env,
    decide: request => decideCodexApprovalRequest({
      request,
      approvalAgent: options.approvalAgent,
      session: getSession(options.sessionId) || {
        id: options.sessionId, cwd: options.cwd, _providerId: 'codex',
      },
      sessionId: options.sessionId,
      runtimeBinding: `${options.sessionId || ''}:${Math.max(0, Number(options.generation) || 0)}`,
    }),
    onEvent: event => recordDiagnostic(
      options.sessionId, 'codex-approval-proxy', event,
    ),
  }).then(preparedProxy => {
    msg._codexApprovalProxyRuntime = preparedProxy.ready ? preparedProxy : null;
  }).catch(error => {
    msg._codexApprovalProxyRuntime = null;
    options.logger?.warn?.(
      `[codex-approval-proxy] direct-launch fallback for ${String(options.sessionId).slice(0, 8)}: ${error.message}`,
    );
    recordDiagnostic(options.sessionId, 'codex-approval-proxy-unavailable', {
      code: String(error.code || 'proxy_prepare_failed').slice(0, 80),
    });
  }).then(() => {
    msg._codexApprovalProxyPreparing = false;
    msg._codexApprovalProxyPreparationDone = true;
    return resume();
  });
  msg._codexApprovalProxyPreparation = proxyPreparation;
  return proxyPreparation;
}

function bindCodexApprovalProxyToPty(runtime, ptyProcess) {
  if (!runtime || typeof ptyProcess?.onExit !== 'function') return null;
  return ptyProcess.onExit(() => { void runtime.close(); });
}

module.exports = {
  injectCodexRemoteArgs,
  prepareCodexApprovalProxyRuntime,
  beginCodexApprovalProxyPreparation,
  bindCodexApprovalProxyToPty,
  decideCodexApprovalRequest,
};

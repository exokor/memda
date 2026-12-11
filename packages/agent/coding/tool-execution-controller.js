'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { previewInput, previewResult } = require('./tool-execution-preview');
const { normalizeQuestion } = require('../tools/question-manager');
const { normalizeToolCallEvidence } = require('./acceptance-contract');
const { validateDecisionBinding } = require('@memda/shared/permission-kernel');
const { createMemdaActionEnvelope } = require('./permission-action');
const {
  executionScopeFingerprint,
  issueExecutionGrant,
} = require('./execution-grant');
const { classGated } = require('./class-permission-gate');

const FILE_TOOLS = new Set(['read_file', 'write_file', 'edit_file', 'multi_edit', 'apply_patch', 'delete_file']);
const PATH_INPUT_TOOLS = new Set(['read_file', 'write_file', 'edit_file', 'delete_file', 'pdf_info', 'pdf_render_pages', 'pdf_read_pages']);
// The PATH_INPUT_TOOLS that WRITE — an out-of-project-root write by one of these escalates
// for approval (deny→ask→allow); a read outside the root keeps the hard block.
const WRITE_PATH_TOOLS = new Set(['write_file', 'edit_file']);
const PROJECT_ROOT_TOOLS = new Set(['read_file', 'write_file', 'edit_file', 'delete_file', 'apply_patch', 'multi_edit', 'glob', 'grep_files', 'list_directory', 'pdf_info', 'pdf_render_pages', 'pdf_read_pages', 'make_pdf']);
const TOOL_ABORT_GRACE_MS = 250;
const DEFAULT_SHELL_TIMEOUT_MS = 120_000;
const MAX_SHELL_TIMEOUT_MS = 600_000;

// Transient tool-error classification + one in-harness retry.
// CONSERVATIVE on purpose — everything not explicitly matched is 'terminal'
// (never retried). Evaluated at call time (never module top level) so
// tests can flip the env var without reloading the module.
const TERMINAL_CLASSIFICATION = Object.freeze({ transient: false, class: 'terminal' });
const ATTEMPT_WAIT_CODES = Object.freeze({
  approval: 'MEMDA_WAITING_APPROVAL',
  input: 'MEMDA_WAITING_INPUT',
});

function attemptWaitError(kind, waitState) {
  const error = new Error(kind === 'approval' ? 'Waiting for approval' : 'Waiting for user input');
  error.code = ATTEMPT_WAIT_CODES[kind];
  error.attemptWait = true;
  error.waitState = waitState;
  return error;
}

function durableQuestionRequestId(base) {
  const identity = [base.sessionId, base.providerTurnId || base.turnId || base.runtimeTurnId, base.toolCallId]
    .map((value) => String(value || '').trim());
  if (identity.some((value) => !value)) {
    const error = new Error('durable ask_user requires immutable session, provider turn, and tool call correlation');
    error.code = 'GOAL_INTERACTION_CORRELATION_INVALID';
    throw error;
  }
  return `question_${crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 32)}`;
}

const AUTH_REQUIRED_CODES = new Set(['AUTH_REQUIRED', 'REAUTH_REQUIRED', 'URL_ELICITATION_REQUIRED',
  'BROWSER_ORIGIN_GRANT_REQUIRED', 'BROWSER_ACTION_APPROVAL_REQUIRED']);

function isAuthRequiredSignal(value) {
  return Boolean(value && (value.auth_required === true
    || AUTH_REQUIRED_CODES.has(String(value.code || value.error_code || '').toUpperCase())));
}

function externalAuthWaitError(value, base) {
  const toolCallId = String(base.toolCallId || 'tool-call');
  const source = String(value.source || value.provider || 'external_source');
  const supplied = value.completion && typeof value.completion === 'object' ? value.completion : {};
  const operationName = String(supplied.operationName || value.operation_name || base.operationName || '').trim();
  const continuationArgs = {
    ...(base.operationArgs || {}),
    ...(operationName.startsWith('browser.') ? {
      ctmSessionId: String(base.ctmViewSessionId || base.ctmSessionId || base.sessionId || ''),
      contextId: String(value.browser?.contextId || ''),
      pageId: String(value.browser?.pageId || ''),
      navigationEpoch: Number(value.browser?.navigationEpoch),
      leaseGeneration: String(value.browser?.leaseGeneration || ''),
      origin: String(value.origin || ''),
    } : {}),
  };
  if (operationName.startsWith('browser.')) {
    delete continuationArgs.callId;
    delete continuationArgs.providerTurnId;
    delete continuationArgs.toolCallId;
    delete continuationArgs.approvalInteractionId;
  }
  const continuation = base.continuationResolverRegistry?.createBinding?.({
    operationName, args: continuationArgs, providerTurnId: base.providerTurnId || base.turnId,
    toolCallId,
  });
  if (!continuation) {
    const error = new Error(`operation ${operationName} is not registered for durable replay`);
    error.code = 'GOAL_CONTINUATION_OPERATION_NOT_REPLAYABLE';
    throw error;
  }
  const completion = {
    mode: String(supplied.mode || 'manual_retry'), retryOperationRef: continuation.retryOperationRef,
    operationName, argsDigest: continuation.argsDigest,
  };
  for (const field of ['predicate', 'deadlineAt', 'deadlineAtMs']) {
    if (supplied[field] != null) completion[field] = supplied[field];
  }
  const originConsent = String(value.code || '').toUpperCase() === 'BROWSER_ORIGIN_GRANT_REQUIRED';
  const actionApproval = String(value.code || '').toUpperCase() === 'BROWSER_ACTION_APPROVAL_REQUIRED';
  return attemptWaitError(actionApproval ? 'approval' : 'input', {
    kind: actionApproval ? 'approval' : 'input',
    requestId: String(value.request_id || `external-auth:${toolCallId}`),
    detail: {
      interactionKind: actionApproval ? 'approval' : (originConsent ? 'pending_origin_consent' : 'external_auth'),
      source,
      providerTurnId: String(base.providerTurnId || base.turnId || ''),
      toolCallId,
      origin: String(value.origin || ''),
      displayUrl: String(value.display_url || value.displayUrl || ''),
      message: String(value.message || 'Authentication is required to continue.'),
      browser: value.browser && typeof value.browser === 'object' ? value.browser : {},
      completion,
      continuation,
      allowedActions: Array.isArray(value.allowed_actions)
        ? value.allowed_actions : (actionApproval ? ['approve', 'deny', 'cancel']
          : (originConsent ? ['approve', 'cancel'] : ['retry', 'paste', 'upload', 'cancel'])),
    },
  });
}
const TRANSIENT_PERMISSION_RE = /\bEPERM\b|\bEACCES\b|operation not permitted/i;
const TRANSIENT_AUTH_PATH_RE = /\.config[\\/]|token[-_.]?cache|credential/i;
const TRANSIENT_SANDBOX_RE = /\bsandbox\b|\bseatbelt\b/i;
const TRANSIENT_CACHE_PATH_RE = /\bcache\b|\btmp\b|\btemp\b/i;
const TRANSIENT_TIMEOUT_RE = /\bETIMEDOUT\b|\bEAGAIN\b|\bECONNRESET\b/i;
const TRANSIENT_RATE_LIMIT_RE = /\b429\b|rate[-\s]?limit(?:ed|ing)?\b/i;

function isTransientRetryEnabled() {
  return process.env.MEMDA_TOOL_TRANSIENT_RETRY !== '0';
}

// `random` defaults to Math.random — production behaviour is unchanged
// unless a caller injects its own (see ToolExecutionController's
// `retryRandom` option, determinism envelope: the benchmark runner
// seeds this deterministically per (case, trial) so tool-retry jitter never
// makes a reliability run non-reproducible).
function jitteredTransientBackoffMs(random = Math.random) {
  const rand = typeof random === 'function' ? random : Math.random;
  return 750 + Math.floor(rand() * 1250); // 750..2000ms jittered
}

// classifyToolError(err, result) -> { transient, class }.
// SAFETY (HARD): a structured result.sandbox_denial is the EXISTING
// _recoverSandboxDenial path — never classified/retried here regardless
// of message shape. Any result carrying partial stdout/stderr/output means the
// failure happened AFTER an effect from the command itself — never safe to
// blindly re-run, so it is always 'terminal' too, even if the message text
// otherwise looks transient.
function classifyToolError(err, result) {
  if (result && result.sandbox_denial) return TERMINAL_CLASSIFICATION;
  if (hasPartialToolOutput(err) || hasPartialToolOutput(result)) return TERMINAL_CLASSIFICATION;

  const message = String((err && err.message) || (result && result.error) || '').trim();
  if (!message) return TERMINAL_CLASSIFICATION;

  if (TRANSIENT_PERMISSION_RE.test(message) && TRANSIENT_AUTH_PATH_RE.test(message)) {
    return { transient: true, class: 'auth' };
  }
  if (TRANSIENT_SANDBOX_RE.test(message) && TRANSIENT_CACHE_PATH_RE.test(message)) {
    return { transient: true, class: 'sandbox-cache' };
  }
  if (TRANSIENT_TIMEOUT_RE.test(message)) {
    return { transient: true, class: 'timeout' };
  }
  if (TRANSIENT_RATE_LIMIT_RE.test(message)) {
    return { transient: true, class: 'rate-limit' };
  }
  return TERMINAL_CLASSIFICATION;
}

function hasPartialToolOutput(value) {
  if (!value || typeof value !== 'object') return false;
  return isNonEmptyText(value.stdout) || isNonEmptyText(value.stderr) || isNonEmptyText(value.output);
}

function isNonEmptyText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

// API shape: on the retry that resolves the call, the result is
// annotated { transient:true, attempts:2 } — plus recovered:true when the
// retry SUCCEEDED (the model must be able to see a transient wall was hit AND
// already cleared, vs. hit and confirmed still failing).
function annotateTransientRetry(retryResult) {
  const recovered = !retryResult?.error;
  return {
    ...retryResult,
    transient: true,
    attempts: 2,
    ...(recovered ? { recovered: true } : {}),
  };
}

class ToolExecutionController {
  constructor({
    toolRegistry,
    middleware = null,
    permissionService = null,
    questionManager = null,
    events = null,
    lifecycleHooks = null,
    cwd = process.cwd(),
    projectRoot = '',
    sessionId = '',
    instructionSessionId = '',
    provider = '',
    model = '',
    mode = '',
    runtimeMode = '',
    goal = '',
    headless = false,
    benchmark = false,
    handlePermissions = true,
    userHooks = null,
    hookRegistry = null,
    eventSpine = null,
    deferInteractiveWait = false,
    continuationResolverRegistry = null,
    // Test-only seam: overrides the jittered 750-2000ms transient-retry
    // backoff with a fixed delay so tests don't have to eat real wall-clock
    // time. Never set in production — leave undefined for the real jittered
    // wait.
    transientRetryDelayMs = null,
    // Determinism envelope: an injectable RNG for the transient-retry
    // jitter (mirrors opts.retryRandom on the outer coding-orchestrator.js
    // retry backoff). Additive and inert when absent — defaults to
    // Math.random, identical to prior behaviour.
    retryRandom = null,
  } = {}) {
    if (!toolRegistry) throw new Error('toolRegistry is required');
    this.toolRegistry = toolRegistry;
    this.middleware = middleware;
    this.permissionService = permissionService;
    this.userHooks = userHooks;
    this.hookRegistry = hookRegistry;
    this.questionManager = questionManager;
    this.events = events;
    this.lifecycleHooks = lifecycleHooks;
    this.cwd = path.resolve(cwd || process.cwd());
    this.projectRoot = path.resolve(projectRoot || this.cwd);
    this.sessionId = sessionId;
    this.instructionSessionId = instructionSessionId || sessionId;
    this.provider = provider;
    this.model = model;
    this.mode = mode;
    this.runtimeMode = runtimeMode;
    // The coding task / user request — forwarded to the permission layer so CTM's
    // goal-aligned auto-approver can judge by goal-alignment. Best-effort context.
    this.goal = goal || '';
    this.headless = Boolean(headless);
    this.benchmark = Boolean(benchmark);
    this.handlePermissions = handlePermissions !== false;
    this.eventSpine = eventSpine || null;
    this.deferInteractiveWait = deferInteractiveWait === true;
    this.continuationResolverRegistry = continuationResolverRegistry;
    this.sandboxWritableRoots = new Set();
    this.inFlightToolCalls = new Map();
    this.transientRetryDelayMs = Number.isFinite(transientRetryDelayMs) ? transientRetryDelayMs : null;
    this.retryRandom = typeof retryRandom === 'function' ? retryRandom : Math.random;
  }

  _sleep(ms) {
    const delay = this.transientRetryDelayMs != null ? this.transientRetryDelayMs : ms;
    if (!delay) return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, delay));
  }

  execute(call = {}, ctx = {}) {
    const toolCallId = String(call.id || call.toolCallId || call.tool_call_id || '');
    const key = toolCallId || `anonymous:${Date.now()}:${this.inFlightToolCalls.size}`;
    const entry = { id: toolCallId, name: String(call.name || call.tool || ''), forced: false, reason: '' };
    this.inFlightToolCalls.set(key, entry);
    const operation = this._execute(call, ctx, entry);
    const signal = ctx.signal;
    let abortTimer = null;
    let onAbort = null;

    const cleanup = () => {
      if (abortTimer) clearTimeout(abortTimer);
      signal?.removeEventListener?.('abort', onAbort);
      if (this.inFlightToolCalls.get(key) === entry) this.inFlightToolCalls.delete(key);
    };
    if (!signal) return operation.finally(cleanup);

    const forcedSettlement = new Promise((resolve) => {
      onAbort = () => {
        if (abortTimer) return;
        entry.reason = abortReason(signal.reason);
        abortTimer = setTimeout(() => {
          entry.forced = true;
          resolve(this._interruptedResult(call, call.input || {}, call.input || {}, entry.reason));
        }, TOOL_ABORT_GRACE_MS);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener?.('abort', onAbort, { once: true });
    });
    return Promise.race([operation, forcedSettlement]).finally(cleanup);
  }

  getInFlightToolCalls() {
    return [...this.inFlightToolCalls.values()].map(({ id, name }) => ({ id, name }));
  }

  async _execute(call = {}, ctx = {}, settlement = null) {
    const name = String(call.name || call.tool || '');
    const toolCallId = String(call.id || call.toolCallId || call.tool_call_id || '');
    if (!name) throw new Error('tool name is required');
    const base = this._ctx(ctx);
    base.toolCallId = toolCallId;
    base.continuationResolverRegistry = this.continuationResolverRegistry;
    let input = this._normalizeInput(name, call.input || {}, base);
    let finalInput = input;
    let authorization = null;
    let result = null;
    let ok = false;

    await this._emit('tool_requested', {
      toolCallId,
      name,
      input: previewInput(input),
    }, base);

    try {
      let interrupted = this._interruptedAtFence(call, input, finalInput, base, settlement);
      if (interrupted) return interrupted;
      const pathBlock = this._pathBlock(name, input, base);
      if (pathBlock) {
        // Codex deny→ask→allow: a WRITE to a path outside the project root escalates for
        // approval instead of hard-failing. Reads keep the hard block. If the user (or a
        // saved "always" rule) approves, the write proceeds.
        const approved = WRITE_PATH_TOOLS.has(name)
          ? await this._escalateOutsideRoot(name, input, base, toolCallId)
          : false;
        interrupted = this._interruptedAtFence(call, input, finalInput, base, settlement);
        if (interrupted) return interrupted;
        if (!approved) {
          result = { error: `${pathBlock}. To write here, ask the user to approve it (or work inside the project).` };
          await this._emit('tool_blocked', { toolCallId, name, reason: pathBlock }, base);
          return this._result({ call, input, finalInput, result, ok: false, blocked: true });
        }
        // Approved: let the tool resolve this path outside the project root (still
        // HOME-bounded by resolveSafePath). The flag rides finalInput into the tool.
        input.__approvedOutsideRoot = true;
      }

      let permission = null;
      let authorizedFingerprint = '';
      if (this.handlePermissions && toolRequiresPermission(name) && this.permissionService?.authorize) {
        permission = await this._requestPermission(name, input, base, toolCallId);
        interrupted = this._interruptedAtFence(call, input, finalInput, base, settlement);
        if (interrupted) return interrupted;
        authorization = permission;
        if (permission.decision === 'wait') {
          throw attemptWaitError('approval', permission.waitState || {
            kind: 'approval', requestId: null, detail: {},
          });
        }
        if (permission.decision !== 'allow') {
          result = {
            error: `Permission denied: ${permission.reason || permission.message || permission.decision}`,
            ...copyPolicyDenialFields(permission),
            ...destructiveShellAlternative(name, input, permission),
          };
          return this._result({ call, input, finalInput, result, ok: false, denied: true });
        }
        authorizedFingerprint = executionScopeFingerprint({
          tool: name,
          input,
          cwd: base.cwd,
          projectRoot: base.projectRoot,
        });
      }

      // Runtime pre_tool hooks run AFTER the permission gate (hooks cannot
      // bypass permissions) and may deny or rewrite the tool input.
      const hookVerdict = await this._runPreToolHooks(name, input, base);
      interrupted = this._interruptedAtFence(call, input, finalInput, base, settlement);
      if (interrupted) return interrupted;
      if (hookVerdict?.decision === 'deny' || hookVerdict?.decision === 'block') {
        result = { error: `Blocked by user hook: ${hookVerdict.reason || 'pre_tool hook denied'}` };
        await this._emit('tool_blocked', { toolCallId, name, reason: hookVerdict.reason || 'hook deny' }, base);
        return this._result({ call, input, finalInput, result, ok: false, blocked: true });
      }
      if (hookVerdict?.updatedInput) input = hookVerdict.updatedInput;

      finalInput = await this._runMiddleware('tool.before', base.llmCtx, name, input);
      interrupted = this._interruptedAtFence(call, input, finalInput, base, settlement);
      if (interrupted) return interrupted;
      if (!finalInput || typeof finalInput !== 'object') finalInput = input;

      if (authorization?.actionHash) {
        const finalEnvelope = createMemdaActionEnvelope({
          tool: name,
          input: finalInput,
          cwd: base.cwd,
          projectRoot: base.projectRoot,
          sessionId: base.sessionId,
          turnId: base.turnId || '',
          callId: toolCallId,
          approvalId: authorization.approvalId || '',
          env: base.env || {},
        });
        const binding = validateDecisionBinding({
          decision: authorization.decision,
          actionHash: authorization.actionHash,
          expiresAt: authorization.expiresAt ?? null,
        }, finalEnvelope);
        if (!binding.valid) {
          await this._emit('permission_invalidated', {
            toolCallId,
            tool: name,
            reason: binding.reason,
            previousActionHash: authorization.actionHash,
            nextActionHash: finalEnvelope.actionHash,
          }, base);
          interrupted = this._interruptedAtFence(call, input, finalInput, base, settlement);
          if (interrupted) return interrupted;
          const rebound = await this._requestPermission(name, finalInput, base, toolCallId);
          interrupted = this._interruptedAtFence(call, input, finalInput, base, settlement);
          if (interrupted) return interrupted;
          authorization = rebound;
          permission = rebound;
          if (rebound.decision !== 'allow' || (rebound.actionHash && rebound.actionHash !== finalEnvelope.actionHash)) {
            result = { error: `Permission denied after action changed: ${rebound.reason || rebound.message || 'binding mismatch'}` };
            return this._result({ call, input, finalInput, result, ok: false, denied: true });
          }
          authorizedFingerprint = executionScopeFingerprint({
            tool: name,
            input: finalInput,
            cwd: base.cwd,
            projectRoot: base.projectRoot,
          });
        }
      }

      finalInput = this._decorateInput(name, finalInput, base);
      // Re-assert the out-of-root approval so middleware/hooks that rebuilt the input
      // can't silently drop it (which would re-block an approved write at resolveToolPath).
      if (input.__approvedOutsideRoot) finalInput.__approvedOutsideRoot = true;

      if (permission) {
        const finalFingerprint = executionScopeFingerprint({
          tool: name,
          input: finalInput,
          cwd: base.cwd,
          projectRoot: base.projectRoot,
        });
        if (finalFingerprint !== authorizedFingerprint) {
          permission = await this._requestPermission(name, finalInput, base, toolCallId);
          interrupted = this._interruptedAtFence(call, input, finalInput, base, settlement);
          if (interrupted) return interrupted;
          if (permission.decision !== 'allow') {
            result = {
              error: `Permission denied: ${permission.reason || permission.message || permission.decision}`,
              ...copyPolicyDenialFields(permission),
            };
            return this._result({ call, input, finalInput, result, ok: false, denied: true });
          }
        }
      }

      // Grants are spawn-attempt capabilities. The local runner consumes one
      // immediately before launch, so a transient retry must receive a fresh
      // grant derived from the same already-validated permission decision.
      const executionGrantForAttempt = async () => {
        if (!permission) return null;
        const grant = issueExecutionGrant({
          tool: name,
          input: finalInput,
          cwd: base.cwd,
          projectRoot: base.projectRoot,
        }, permission);
        await this._emit('grant_issued', {
          toolCallId, tool: name, grantId: grant.grantId,
          decisionId: grant.decisionId, planHash: grant.planHash,
        }, base);
        return grant;
      };

      interrupted = this._interruptedAtFence(call, input, finalInput, base, settlement);
      if (interrupted) return interrupted;
      await this._emit('tool_started', {
        toolCallId, name, input: previewInput(finalInput),
        decisionId: permission?.decisionId || permission?.decision_id || '',
        planHash: permission?.planHash || permission?.plan_hash || '',
      }, base);
      interrupted = this._interruptedAtFence(call, input, finalInput, base, settlement);
      if (interrupted) return interrupted;
      // Classify + one tool-layer retry for transient failures, BEFORE
      // and independently of the sandbox-denial ask path below (guard — a
      // structured result.sandbox_denial is never classified transient here, see
      // classifyToolError, so it always falls through untouched to :sandbox_denial).
      let alreadyRetriedTransient = false;
      try {
        result = await this._executeTool(name, finalInput, base, await executionGrantForAttempt(), permission?.requireContainment === true);
        if (isAuthRequiredSignal(result)) throw externalAuthWaitError(result,
          { ...base, operationName: name, operationArgs: finalInput });
      } catch (toolErr) {
        // A durable attempt wait is control flow, not a transient tool fault.
        // Retrying it would register the same approval/question twice and leave
        // an orphaned pending timeout after the exchange is released.
        if (toolErr?.attemptWait === true) throw toolErr;
        if (isAuthRequiredSignal(toolErr)) throw externalAuthWaitError(toolErr,
          { ...base, operationName: name, operationArgs: finalInput });
        const classification = isTransientRetryEnabled() ? classifyToolError(toolErr, null) : TERMINAL_CLASSIFICATION;
        if (!classification.transient) throw toolErr;
        alreadyRetriedTransient = true;
        await this._sleep(jitteredTransientBackoffMs(this.retryRandom));
        interrupted = this._interruptedAtFence(call, input, finalInput, base, settlement);
        if (interrupted) return interrupted;
        try {
          const retryResult = await this._executeTool(name, finalInput, base, await executionGrantForAttempt(), permission?.requireContainment === true);
          if (isAuthRequiredSignal(retryResult)) throw externalAuthWaitError(retryResult,
            { ...base, operationName: name, operationArgs: finalInput });
          result = annotateTransientRetry(retryResult);
        } catch (retryErr) {
          if (retryErr?.attemptWait === true) throw retryErr;
          if (isAuthRequiredSignal(retryErr)) throw externalAuthWaitError(retryErr,
            { ...base, operationName: name, operationArgs: finalInput });
          retryErr.__transientRetryAnnotation = { transient: true, attempts: 2, class: classification.class };
          throw retryErr;
        }
      }
      // One retry per tool call, total — a retry that itself came back with a
      // (non-transient-by-definition, since it's already the second attempt)
      // error is NOT retried again here.
      if (!alreadyRetriedTransient && isTransientRetryEnabled() && result?.error && !result.sandbox_denial) {
        const classification = classifyToolError(null, result);
        if (classification.transient) {
          await this._sleep(jitteredTransientBackoffMs(this.retryRandom));
          interrupted = this._interruptedAtFence(call, input, finalInput, base, settlement);
          if (interrupted) return interrupted;
          const retryResult = await this._executeTool(name, finalInput, base, await executionGrantForAttempt(), permission?.requireContainment === true);
          if (isAuthRequiredSignal(retryResult)) throw externalAuthWaitError(retryResult,
            { ...base, operationName: name, operationArgs: finalInput });
          result = annotateTransientRetry(retryResult);
        }
      }
      interrupted = this._interruptedAtFence(call, input, finalInput, base, settlement);
      if (interrupted) return interrupted;
      if (name === 'run_shell' && result?.sandbox_denial) {
        interrupted = this._interruptedAtFence(call, input, finalInput, base, settlement);
        if (interrupted) return interrupted;
        const recovery = await this._recoverSandboxDenial({
          input: finalInput,
          denial: result.sandbox_denial,
          base,
          toolCallId,
        });
        interrupted = this._interruptedAtFence(call, input, finalInput, base, settlement);
        if (interrupted) return interrupted;
        if (recovery) {
          finalInput = recovery.input;
          interrupted = this._interruptedAtFence(call, input, finalInput, base, settlement);
          if (interrupted) return interrupted;
          result = await this._executeTool(name, finalInput, base, recovery.executionGrant);
          if (isAuthRequiredSignal(result)) throw externalAuthWaitError(result,
            { ...base, operationName: name, operationArgs: finalInput });
          interrupted = this._interruptedAtFence(call, input, finalInput, base, settlement);
          if (interrupted) return interrupted;
        }
      }
      result = await this._runMiddleware('tool.after', base.llmCtx, name, finalInput, result) || result;
      interrupted = this._interruptedAtFence(call, input, finalInput, base, settlement);
      if (interrupted) return interrupted;
      ok = !result?.error;
      await this._runPostToolHooks(name, finalInput, result, ok, base);
      interrupted = this._interruptedAtFence(call, input, finalInput, base, settlement);
      if (interrupted) return interrupted;
      this._emitFileEvents(name, finalInput, result, base);
      await this._emit(ok ? 'tool_finished' : 'tool_failed', {
        toolCallId,
        name,
        // Execution-only, content-free workspace evidence for CTM. This emits
        // only after the permission fence and executor have run.
        workspace: {
          cwd: typeof base.cwd === 'string' ? base.cwd : '',
          filePath: typeof finalInput?.file_path === 'string' ? finalInput.file_path : '',
        },
        decisionId: permission?.decisionId || permission?.decision_id || '',
        planHash: permission?.planHash || permission?.plan_hash || '',
        ok,
        result: previewResult(result),
        ...(ok ? {} : {
          error: String(result?.error || 'Tool execution failed'),
          reason: String(result?.error || 'Tool execution failed'),
          ...copyPolicyDenialFields(result),
        }),
      }, base);
      return this._result({ call, input, finalInput, result, ok });
    } catch (err) {
      if (err?.attemptWait === true) throw err;
      if (settlement?.forced) {
        return this._interruptedAtFence(call, input, finalInput, base, settlement);
      }
      if (base.signal?.aborted) {
        const reason = abortReason(base.signal.reason || err);
        result = { error: `[interrupted: ${reason}]`, interrupted: true };
        await this._emit('tool_failed', {
          toolCallId,
          name,
          ok: false,
          error: result.error,
          reason: result.error,
          interrupted: true,
        }, base);
        return this._result({ call, input, finalInput, result, ok: false, error: err, interrupted: true });
      }
      result = {
        error: err.message,
        ...copyPolicyDenialFields(err),
        ...(err.__transientRetryAnnotation || {}),
      };
      await this._emit('tool_failed', {
        toolCallId,
        name,
        ok: false,
        error: err.message,
        reason: err.message,
        ...copyPolicyDenialFields(err),
        ...(err.__transientRetryAnnotation || {}),
      }, base);
      return this._result({ call, input, finalInput, result, ok: false, error: err });
    }
  }

  _ctx(ctx = {}) {
    return {
      sessionId: ctx.sessionId || this.sessionId,
      instructionSessionId: ctx.instructionSessionId || this.instructionSessionId || ctx.sessionId || this.sessionId,
      cwd: path.resolve(ctx.cwd || this.cwd),
      projectRoot: path.resolve(ctx.projectRoot || this.projectRoot || ctx.cwd || this.cwd),
      provider: ctx.provider || this.provider,
      model: ctx.model || this.model,
      mode: ctx.mode || this.mode,
      runtimeMode: ctx.runtimeMode || this.runtimeMode,
      goal: ctx.goal || this.goal,
      turnId: ctx.turnId || '',
      providerTurnId: ctx.providerTurnId || ctx.turnId || '',
      runtimeTurnId: ctx.runtimeTurnId || '',
      goalId: ctx.goalId || '', attemptNo: ctx.attemptNo,
      goalProofContext: ctx.goalProofContext,
      ctmViewSessionId: ctx.ctmViewSessionId || '',
      llmCtx: ctx.llmCtx || {
        sessionId: ctx.sessionId || this.sessionId,
        cwd: ctx.cwd || this.cwd,
        provider: ctx.provider || this.provider,
        model: ctx.model || this.model,
        mode: ctx.mode || this.mode,
        runtimeMode: ctx.runtimeMode || this.runtimeMode,
      },
      interactive: ctx.interactive,
      confineWrites: ctx.confineWrites === true,
      onTodos: ctx.onTodos,
      onPermissionCheck: ctx.onPermissionCheck,
      onPermissionRegistering: ctx.onPermissionRegistering,
      onPermissionAsked: ctx.onPermissionAsked,
      onPermissionResolved: ctx.onPermissionResolved,
      deferInteractiveWait: ctx.deferInteractiveWait === true || this.deferInteractiveWait,
      // Abort signal (user Stop / turn cancel) + progress heartbeat, forwarded to
      // long-running tools (run_shell) so Stop kills the child and a slow command
      // shows live motion. Best-effort; both may be undefined.
      signal: ctx.signal,
      timeoutBudget: ctx.timeoutBudget || null,
      onProgress: ctx.onProgress,
    };
  }

  _interruptedResult(call, input, finalInput, reason) {
    const result = { error: `[interrupted: ${reason || 'aborted'}]`, interrupted: true };
    return this._result({ call, input, finalInput, result, ok: false, interrupted: true });
  }

  _interruptedAtFence(call, input, finalInput, base, settlement) {
    if (!base.signal?.aborted && !settlement?.forced) return null;
    const reason = base.signal?.aborted ? base.signal.reason : settlement?.reason;
    return this._interruptedResult(call, input, finalInput, abortReason(reason));
  }

  _normalizeInput(name, rawInput, base) {
    const input = { ...(rawInput || {}) };
    if (PATH_INPUT_TOOLS.has(name)) {
      if (input.file_path && !path.isAbsolute(input.file_path)) input.file_path = path.join(base.cwd, input.file_path);
      if (!input.file_path && input.path) input.file_path = path.isAbsolute(input.path) ? input.path : path.join(base.cwd, input.path);
    }
    if (name === 'list_directory' && input.directory && !path.isAbsolute(input.directory)) {
      input.directory = path.join(base.cwd, input.directory);
    }
    if (name === 'glob' && !input.directory) input.directory = base.cwd;
    if (name === 'grep_files' && !input.directory) input.directory = base.cwd;
    if (name === 'run_shell') {
      const requestedTimeout = Number(input.timeout_ms) > 0
        ? Number(input.timeout_ms)
        : (Number(process.env.MEMDA_SHELL_TIMEOUT_MS) || DEFAULT_SHELL_TIMEOUT_MS);
      input.timeout_ms = Math.min(requestedTimeout, MAX_SHELL_TIMEOUT_MS);
      input.cwd = input.cwd || base.cwd;
    }
    return input;
  }

  _pathBlock(name, input, base) {
    if (!PATH_INPUT_TOOLS.has(name) || !input.file_path) return '';
    if (isWithinDirectory(input.file_path, base.projectRoot)) return '';
    return `Path ${input.file_path} is outside allowed directory ${base.projectRoot}`;
  }

  // Codex deny→ask→allow: ask the user (via the permission service → CTM Pending tab,
  // or an auto-approver in headless mode) to approve a write outside the project root.
  // Returns true iff approved. Without a permission service it stays denied (the hard
  // block), so the boundary never silently opens.
  async _escalateOutsideRoot(name, input, base, toolCallId) {
    if (!this.handlePermissions || !this.permissionService?.authorize) return false;
    await this._emit('permission_requested', { toolCallId, tool: 'write_outside_root', input: previewInput(input) }, base);
    let decision;
    try {
      decision = await this.permissionService.authorize({
        sessionId: base.sessionId,
        tool: 'write_outside_root',
        input: { file_path: input.file_path, realTool: name },
        cwd: input.cwd || base.cwd,
        projectRoot: base.projectRoot,
        mode: base.mode,
        goal: base.goal || this.goal,
        headless: this.headless || this.benchmark,
        metadata: { toolCallId, outsideRoot: true, realTool: name },
        deferInteractiveWait: base.deferInteractiveWait,
      });
    } catch {
      return false;
    }
    if (decision?.decision === 'wait') {
      throw attemptWaitError('approval', decision.waitState || {
        kind: 'approval', requestId: null, detail: {},
      });
    }
    const allowed = decision?.decision === 'allow';
    await this._emit(allowed ? 'permission_resolved' : 'permission_denied', {
      toolCallId,
      tool: 'write_outside_root',
      decision: decision?.decision || 'deny',
      reason: decision?.reason || decision?.message || '',
      source: decision?.source || '',
    }, base);
    return allowed;
  }

  async _authorizeWithCallbacks(name, input, base, toolCallId) {
    let askedEntry = null;
    let askedCallback = Promise.resolve();
    let timeoutBudgetPaused = false;
    const timeoutBudgetKey = `permission:${toolCallId || name}`;
    const onAsked = (entry) => {
      if (!entry || String(entry.metadata?.toolCallId || '') !== String(toolCallId)) return;
      askedEntry = entry;
      if (!timeoutBudgetPaused && process.env.MEMDA_PERMISSION_PARK_CLOCK_V2_ENFORCE !== '0'
        && typeof base.timeoutBudget?.pause === 'function'
        && base.timeoutBudget.pause(timeoutBudgetKey, { kind: 'approval' })) {
        timeoutBudgetPaused = true;
      }
      if (typeof base.onPermissionAsked === 'function') {
        askedCallback = Promise.resolve(base.onPermissionAsked(entry, { toolCallId, tool: name, input, base })).catch(() => {});
      }
    };
    const onRegistering = (entry) => {
      if (!entry || String(entry.metadata?.toolCallId || '') !== String(toolCallId)) return;
      askedEntry = entry;
      if (!timeoutBudgetPaused && process.env.MEMDA_PERMISSION_PARK_CLOCK_V2_ENFORCE !== '0'
        && typeof base.timeoutBudget?.pause === 'function'
        && base.timeoutBudget.pause(timeoutBudgetKey, { kind: 'approval_registration' })) {
        timeoutBudgetPaused = true;
      }
      if (typeof base.onPermissionRegistering === 'function') base.onPermissionRegistering(entry, { toolCallId, tool: name, input, base });
    };
    const permission = await this.permissionService.authorize({
      sessionId: base.sessionId,
      tool: name,
      input,
      cwd: input.cwd || base.cwd,
      projectRoot: base.projectRoot,
      mode: base.mode,
      goal: base.goal || this.goal,
      headless: this.headless || this.benchmark,
      metadata: {
        toolCallId,
        turnId: base.turnId || '',
        providerTurnId: base.providerTurnId || base.turnId || '',
        runtimeTurnId: base.runtimeTurnId || '',
        ctmViewSessionId: base.ctmViewSessionId || '',
        ctmSessionId: base.ctmViewSessionId || base.sessionId,
      },
      onPermissionDegraded: async (detail) => {
        if (typeof base.onPermissionDegraded === 'function') {
          await base.onPermissionDegraded(detail, { toolCallId, tool: name, input, base });
        }
      },
      onPermissionAsked: onAsked,
      onPermissionRegistering: onRegistering,
      onPermissionResolved: async (entry, result) => {
        await askedCallback;
        if (timeoutBudgetPaused) {
          base.timeoutBudget?.resume?.(timeoutBudgetKey);
          timeoutBudgetPaused = false;
        }
        if (typeof base.onPermissionResolved === 'function') {
          await base.onPermissionResolved(entry || askedEntry, result, { toolCallId, tool: name, input, base });
        }
      },
      deferInteractiveWait: base.deferInteractiveWait,
    });
    return permission;
  }

  async _requestPermission(name, input, base, toolCallId) {
    if (typeof base.onPermissionCheck === 'function') {
      await base.onPermissionCheck({ toolCallId, tool: name, input, base });
    }
    await this._emit('permission_requested', {
      toolCallId,
      tool: name,
      input: previewInput(input),
    }, base);
    const permission = await this._authorizeWithCallbacks(name, input, base, toolCallId);
    if (permission.decision === 'wait') return permission;
    await this._emit(permission.decision === 'allow' ? 'permission_resolved' : 'permission_denied', {
      toolCallId,
      tool: name,
      decision: permission.decision,
      reason: permission.reason || permission.message || '',
      source: permission.source || '',
      permissionContextId: permission.permissionContextId || permission.permission_context_id || '',
      ...copyPolicyDenialFields(permission),
    }, base);
    return permission;
  }

  async _recoverSandboxDenial({ input, denial, base, toolCallId }) {
    if (!this.handlePermissions || !this.permissionService?.authorize) return null;
    const permissionInput = {
      command: input.command || '',
      blocked_path: denial.blocked_path || '',
      writable_roots: denial.writable_roots || [],
      backend: denial.backend || '',
      approval_options: denial.approval_options || [],
    };
    const permission = await this._requestPermission('sandbox_retry', permissionInput, base, toolCallId);
    if (permission?.decision === 'wait') {
      throw attemptWaitError('approval', permission.waitState || {
        kind: 'approval', requestId: null, detail: {},
      });
    }
    if (permission?.decision !== 'allow') return null;
    const action = permission.sandboxAction || permission.action || 'retry_unsandboxed';
    const nextInput = { ...input };
    if (action === 'add_writable_root') {
      const targetRoot = path.dirname(denial.blocked_path || '');
      if (targetRoot) this.sandboxWritableRoots.add(targetRoot);
      nextInput.__sandboxWritableRoots = [...new Set([
        ...(Array.isArray(nextInput.__sandboxWritableRoots) ? nextInput.__sandboxWritableRoots : []),
        ...this.sandboxWritableRoots,
      ].filter(Boolean))];
    } else {
      nextInput.__sandboxMode = 'unsandboxed';
    }
    return {
      input: nextInput,
      executionGrant: issueExecutionGrant({
        tool: 'run_shell',
        input: nextInput,
        cwd: base.cwd,
        projectRoot: base.projectRoot,
      }, permission),
    };
  }

  _decorateInput(name, input, base) {
    const finalInput = { ...(input || {}) };
    // These capabilities are controller-owned. A provider can emit arbitrary
    // JSON beyond the advertised schema, so never let model input opt out of
    // containment or widen roots without the sandbox-retry approval flow.
    delete finalInput.__sandboxMode;
    delete finalInput.__sandboxWritableRoots;
    if (PROJECT_ROOT_TOOLS.has(name)) {
      finalInput.sessionId = base.sessionId;
      finalInput.projectRoot = base.projectRoot;
    }
    if (name === 'read_file') finalInput.instructionSessionId = base.instructionSessionId;
    // Background processes are registered per session for end-of-run cleanup
    if (name === 'run_shell') {
      finalInput.sessionId = base.sessionId;
      if (this.sandboxWritableRoots.size > 0) {
        finalInput.__sandboxWritableRoots = [...this.sandboxWritableRoots];
      }
    }
    return finalInput;
  }

  async _executeTool(name, finalInput, base, executionGrant = null, requireContainment = false) {
    if (name === 'update_todos') {
      if (typeof base.onTodos === 'function') base.onTodos(finalInput.todos || []);
      return { ok: true, todos: finalInput.todos || [] };
    }
    if (name === 'ask_user') {
      const question = normalizeQuestion({
        question: finalInput.question,
        header: finalInput.header,
        options: finalInput.options,
        multiple: finalInput.multiple,
        preview: finalInput.preview,
      });
      if (base.deferInteractiveWait) {
        throw attemptWaitError('input', {
          kind: 'input',
          requestId: durableQuestionRequestId(base),
          detail: {
            interactionKind: 'question', source: 'ask_user',
            providerTurnId: String(base.providerTurnId || base.turnId || ''),
            toolCallId: String(base.toolCallId || ''),
            message: String(question.question || 'User input is required.'),
            allowedActions: ['answer', 'cancel'], question,
          },
        });
      }
      if (base.mode === 'build' && !base.interactive) {
        return { dismissed: true, message: 'Running in non-interactive mode. Please proceed with your best judgment based on the code you have read.' };
      }
      if (!this.questionManager?.ask) return { dismissed: true, message: 'No interactive question manager is available.' };
      const pendingAnswer = this.questionManager.ask(base.sessionId, {
        ...question,
      });
      if (base.deferInteractiveWait) {
        const pending = this.questionManager.list?.(base.sessionId)?.slice(-1)[0] || null;
        throw attemptWaitError('input', {
          kind: 'input',
          requestId: pending?.id || null,
          detail: pending || {},
        });
      }
      const answer = await pendingAnswer;
      return answer ? { answers: answer } : { dismissed: true, message: 'Question timed out or was dismissed' };
    }
    return this.toolRegistry.execute(name, finalInput, {
      sessionId: base.sessionId,
      instructionSessionId: base.instructionSessionId,
      cwd: base.cwd,
      projectRoot: base.projectRoot,
      model: base.model,
      provider: base.provider,
      providerTurnId: base.providerTurnId || base.turnId || '',
      toolCallId: base.toolCallId || '',
      goalId: base.goalId || '', attemptNo: base.attemptNo,
      goalProofContext: base.goalProofContext,
      llmCtx: base.llmCtx,
      lifecycleHooks: this.lifecycleHooks,
      signal: base.signal,
      onProgress: base.onProgress,
      confineWrites: base.confineWrites,
      executionGrant,
      onExecutionGrantEvent: (event) => this._emit(event.type, {
        toolCallId: base.toolCallId || '',
        tool: name,
        ...event,
      }, base),
      requireContainment,
    });
  }

  async _runMiddleware(hook, llmCtx, name, input, result) {
    if (!this.middleware?.run) return result === undefined ? input : result;
    if (hook === 'tool.before') return this.middleware.run(hook, llmCtx, name, input);
    return this.middleware.run(hook, llmCtx, name, input, result);
  }

  async _runPreToolHooks(name, input, base) {
    const payload = {
      tool: name,
      input,
      sessionId: base.sessionId,
      cwd: base.cwd,
      mode: base.mode,
      provider: base.provider,
      model: base.model,
    };
    if (this.hookRegistry?.has?.('pre_tool')) {
      return this.hookRegistry.run('pre_tool', payload);
    }
    if (!this.userHooks?.hasHooks?.('pre_tool')) return null;
    const verdict = await this.userHooks.run('pre_tool', payload);
    if (verdict.decision === 'deny') return { decision: 'deny', reason: verdict.reason || '', updatedInput: verdict.updatedInput };
    return { decision: 'allow', updatedInput: verdict.updatedInput || null };
  }

  async _runPostToolHooks(name, input, result, ok, base) {
    const payload = {
      tool: name,
      input,
      ok,
      result: previewResult(result),
      sessionId: base.sessionId,
      cwd: base.cwd,
      mode: base.mode,
      provider: base.provider,
      model: base.model,
    };
    if (this.hookRegistry?.has?.('post_tool')) {
      await this.hookRegistry.run('post_tool', payload);
      return;
    }
    if (this.userHooks?.hasHooks?.('post_tool')) {
      await this.userHooks.runObserved('post_tool', payload);
    }
  }

  _emitFileEvents(name, finalInput, result, base) {
    if (!this.events?.emit || result?.error) return;
    if (['edit_file', 'write_file', 'multi_edit'].includes(name)) {
      this.events.emit('file.edited', { filePath: finalInput.file_path, sessionId: base.sessionId });
    }
    if (name === 'apply_patch') {
      const patchFiles = [
        ...(result.added || []),
        ...(result.modified || []),
      ];
      for (const filePath of patchFiles) this.events.emit('file.edited', { filePath, sessionId: base.sessionId });
    }
    if (name === 'read_file') {
      this.events.emit('file.read', { filePath: finalInput.file_path, sessionId: base.sessionId });
    }
  }

  async _emit(type, payload, base) {
    const defaults = {
      sessionId: base.sessionId,
      cwd: base.cwd,
      provider: base.provider,
      model: base.model,
      actor: 'tool-execution-controller',
    };
    if (this.eventSpine?.emitEvent) {
      this.eventSpine.emitEvent(type, payload, defaults);
    }
    if (!this.lifecycleHooks?.emit) return null;
    return this.lifecycleHooks.emit(type, payload, defaults);
  }

  _result({ call, input, finalInput, result, ok, blocked = false, denied = false, interrupted = false, error = null }) {
    const evidence = normalizeToolCallEvidence({ name: call.name, input: finalInput || input }, result);
    return {
      ok: ok === true,
      blocked,
      denied,
      interrupted,
      error,
      input,
      finalInput,
      evidenceInput: finalInput || input,
      result,
      evidence,
    };
  }
}

function copyPolicyDenialFields(value) {
  const out = {};
  for (const key of ['code', 'askReason', 'command_head', 'approval_options', 'needs_attention', 'remediation', 'alternatives']) {
    if (value && value[key] !== undefined) out[key] = value[key];
  }
  return out;
}

function destructiveShellAlternative(name, input, permission) {
  if (name !== 'run_shell' || permission?.decision === 'allow') return {};
  const command = String(input?.command || '');
  if (!/(?:^|\s|&&|;|\|)(?:rm|rmdir)(?:\s|$)/.test(command)) return {};
  return {
    remediation: 'Use delete_file for project files; it requests approval and enforces the project boundary.',
    alternatives: [{
      tool: 'delete_file',
      description: 'Delete one file inside the project with approval.',
    }],
  };
}

function abortReason(reason) {
  const raw = reason instanceof Error ? reason.message : String(reason || 'aborted');
  return raw.replace(/[\r\n]+/g, ' ').trim().slice(0, 200) || 'aborted';
}

function toolRequiresPermission(name) {
  // Class network/write always reaches the check; the name list below is OR'd.
  if (classGated(name)) return true;
  return [
    'run_shell',
    'read_file',
    'write_file',
    'delete_file',
    'edit_file',
    'apply_patch',
    'multi_edit',
    'browser_screenshot',
    'open_url',
    'open_app',
    'applescript',
    'claude_code',
    'mail_send',
    'mail_reply',
    'pdf_info',
    'pdf_render_pages',
    'pdf_read_pages',
    'make_pdf',
    'slack_send_message',
    'load_skill',
    'mcp_call',
    'skill',
  ].includes(name) || String(name || '').startsWith('mcp__') || String(name || '').startsWith('skill__');
}


function isWithinDirectory(filePath, directory) {
  const resolvedFile = realpathBestEffort(filePath);
  const resolvedDir = realpathBestEffort(directory);
  return resolvedFile === resolvedDir || resolvedFile.startsWith(resolvedDir + path.sep);
}

function realpathBestEffort(filePath) {
  const resolved = path.resolve(filePath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    if (parent === resolved) return resolved;
    return path.join(realpathBestEffort(parent), path.basename(resolved));
  }
}

module.exports = {
  FILE_TOOLS,
  ToolExecutionController,
  toolRequiresPermission,
  previewInput,
  previewResult,
  classifyToolError,
  isTransientRetryEnabled,
};

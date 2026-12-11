// @a4-section stream-processor/methods-b mode=class (36 members of class StreamProcessor) -- moved verbatim from ../stream-processor.js (V lines 1260-2484) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let Confidence, EventName, FailureClass, TOOL_ABORT_GRACE_MS, attachProjectionFlags,
  buildRuntimeToolResultEnvelope, classifyActionMemoryOutcome, classifyAuthInteractiveError,
  classifyToolFailure, errorSink, extractDiagnostics, extractTypedArtifactDescriptors, interruptionReason,
  isEditTool, isHostCapabilityResult, isShellLikeTool, isSuccessfulTestCommand, issueExecutionGrant,
  lockModeForTool, normalizeToolCall, persistToolResultBeforeProjection, recordPermissionDeniedToolResult,
  reviewExternalActionGateway, snapshotCreatedFileCandidates, throwIfAborted, toolNotOfferedResult,
  toolRequiresPermission, unwrapActionMemoryExecution;
srv.$mirrors({
  Confidence: (v) => { Confidence = v; }, EventName: (v) => { EventName = v; },
  FailureClass: (v) => { FailureClass = v; }, TOOL_ABORT_GRACE_MS: (v) => { TOOL_ABORT_GRACE_MS = v; },
  attachProjectionFlags: (v) => { attachProjectionFlags = v; },
  buildRuntimeToolResultEnvelope: (v) => { buildRuntimeToolResultEnvelope = v; },
  classifyActionMemoryOutcome: (v) => { classifyActionMemoryOutcome = v; },
  classifyAuthInteractiveError: (v) => { classifyAuthInteractiveError = v; },
  classifyToolFailure: (v) => { classifyToolFailure = v; }, errorSink: (v) => { errorSink = v; },
  extractDiagnostics: (v) => { extractDiagnostics = v; },
  extractTypedArtifactDescriptors: (v) => { extractTypedArtifactDescriptors = v; },
  interruptionReason: (v) => { interruptionReason = v; }, isEditTool: (v) => { isEditTool = v; },
  isHostCapabilityResult: (v) => { isHostCapabilityResult = v; },
  isShellLikeTool: (v) => { isShellLikeTool = v; },
  isSuccessfulTestCommand: (v) => { isSuccessfulTestCommand = v; },
  issueExecutionGrant: (v) => { issueExecutionGrant = v; }, lockModeForTool: (v) => { lockModeForTool = v; },
  normalizeToolCall: (v) => { normalizeToolCall = v; },
  persistToolResultBeforeProjection: (v) => { persistToolResultBeforeProjection = v; },
  recordPermissionDeniedToolResult: (v) => { recordPermissionDeniedToolResult = v; },
  reviewExternalActionGateway: (v) => { reviewExternalActionGateway = v; },
  snapshotCreatedFileCandidates: (v) => { snapshotCreatedFileCandidates = v; },
  throwIfAborted: (v) => { throwIfAborted = v; }, toolNotOfferedResult: (v) => { toolNotOfferedResult = v; },
  toolRequiresPermission: (v) => { toolRequiresPermission = v; },
  unwrapActionMemoryExecution: (v) => { unwrapActionMemoryExecution = v; },
});
srv.$members(() => class a4$Members {
// @a4-prelude-end

  // Extracted from _runTool (function-length ratchet, the public
  // repository's tools/function-size-lint.js): the "tool not offered" admission guard, which the
  // function ran twice — once before _prepareToolCall and once after it (that step can
  // rename the call). Returns the error to throw, or null. The caller keeps its own
  // `admissionError` bookkeeping so the catch block's `err === admissionError` identity
  // check is unchanged.
  _toolNotOfferedError(call, state) {
    if (state._offeredToolNames.has(call.name)) return null;
    const result = toolNotOfferedResult(call.name);
    const error = new Error(result.error);
    error.code = result.code;
    error.result = result;
    return error;
  }

  async _runTool(call, state, { sessionId, cwd, tools = [] }) {
    const requestStartedAt = Date.now();
    let toolStartedAt = 0;
    let admissionError = null;
    try {
      await this.lifecycleRecorder?.claimToolTerminalOwnership?.({ callId: call.id, name: call.name });
      throwIfAborted(state.signal);
      admissionError = this._toolNotOfferedError(call, state);
      if (admissionError) throw admissionError;
      call = await this._prepareToolCall(call, state, { sessionId, cwd });
      throwIfAborted(state.signal);
      admissionError = this._toolNotOfferedError(call, state);
      if (admissionError) throw admissionError;
      await this._runtimeItem(sessionId, cwd, {
        threadId: state.threadId,
        turnId: state.turnId,
        itemId: call.id,
        role: 'tool',
        status: 'in_progress',
        name: call.name,
        data: { input: call.input },
      });
      this._emit({
        type: 'tool_call',
        id: call.id,
        toolCallId: call.id,
        tool: call.name,
        name: call.name,
        summary: `Running ${call.name}`,
        input: call.input,
      });
      const gatewayReview = reviewExternalActionGateway({
        toolName: call.name,
        input: call.input,
        availableTools: (Array.isArray(tools) ? tools : []).map((tool) => tool.name),
      });
      if (!gatewayReview.admitted) {
        const result = gatewayReview.result;
        const envelope = buildRuntimeToolResultEnvelope({
          call,
          spec: { name: call.name },
          result,
          startedAt: requestStartedAt,
          endedAt: Date.now(),
          now: this.now,
        });
        if (!this._appendToolResult(state, { toolCallId: call.id, name: call.name, result, envelope })) return;
        await this._runtimeItem(sessionId, cwd, {
          threadId: state.threadId,
          turnId: state.turnId,
          itemId: call.id,
          role: 'tool',
          status: 'completed',
          name: call.name,
          data: { result, envelope },
        });
        await this._record(sessionId, cwd, 'tool', {
          state: 'blocked',
          toolCallId: call.id,
          name: call.name,
          input: call.input,
          result,
          envelope,
        });
        await persistToolResultBeforeProjection(this.lifecycleRecorder, {
          type: 'tool_result',
          id: call.id,
          toolCallId: call.id,
          tool: call.name,
          name: call.name,
          summary: `Blocked ${call.name}`,
          result,
          error: result?.reason || result?.error || '',
        }, { envelope, verdict: 'blocked', error: result?.reason || result?.error }, (event) => this._emit(event));
        this._spine('tool_blocked', {
          toolCallId: call.id,
          name: call.name,
          blocked: true,
          reason: result?.reason || result?.error || '',
        }, state);
        await this._laneEvent({
          name: EventName.TOOL_FINISHED,
          sessionId,
          cwd,
          provider: state.provider,
          model: state.model,
          runId: state.messageId,
          confidence: Confidence.HIGH,
          data: { toolCallId: call.id, name: call.name, blocked: true, reason: result.reason },
        });
        this._recordToolOutcome(call, state, { sessionId, cwd }, classifyActionMemoryOutcome({
          result,
          controller: { ok: false, blocked: true, error: result?.reason || result?.error },
          durationMs: Date.now() - requestStartedAt,
          resultType: 'external_action_gateway',
        }));
        return;
      }
      if (this.snapshotService?.captureToolInput) {
        const snapshot = await this.snapshotService.captureToolInput({
          toolName: call.name,
          input: call.input,
          sessionId,
          cwd,
          messageId: state.messageId,
        });
        if (snapshot) await this._record(sessionId, cwd, 'snapshot', snapshot);
      }
      throwIfAborted(state.signal);
      const permission = await this._authorizeDirectTool(call, state, { sessionId, cwd });
      throwIfAborted(state.signal);
      if (permission?.denied) {
        await this._recordPermissionDeniedToolResult(call, state, { sessionId, cwd, permission, startedAt: Date.now() });
        return;
      }
      throwIfAborted(state.signal);
      const createdFileCandidates = await snapshotCreatedFileCandidates(call, cwd);
      throwIfAborted(state.signal);
      toolStartedAt = Date.now();
      await this._record(sessionId, cwd, 'tool', {
        state: 'running',
        toolCallId: call.id,
        name: call.name,
        input: call.input,
      });
      await this._laneEvent({
        name: EventName.TOOL_STARTED,
        sessionId,
        cwd,
        provider: state.provider,
        model: state.model,
        runId: state.messageId,
        confidence: Confidence.HIGH,
        data: { toolCallId: call.id, name: call.name },
      });
      const permissionCallbacks = this._permissionCallbacks(call, state, { sessionId, cwd });
      const onExecutionGrantEvent = async (event) => {
        const payload = { toolCallId: call.id, tool: call.name, ...event };
        await this._record(sessionId, cwd, 'tool', { state: event.type, name: call.name, ...payload });
        this._emit({ sessionId, ...payload });
      };
      let result = await this.toolExecutor(call, {
        sessionId,
        cwd,
        model: state.model,
        provider: state.provider,
        signal: state.signal,
        timeoutBudget: state.timeoutBudget,
        turnId: state.turnId || state.messageId || '',
        projectRoot: cwd,
        executionGrant: permission?.executionGrant || null,
        onExecutionGrantEvent,
        requireContainment: permission?.permission?.requireContainment === true,
        ...permissionCallbacks,
      });
      const actionMemoryExecution = unwrapActionMemoryExecution(result);
      result = actionMemoryExecution.result;
      if (result?.interrupted === true) {
        const interruptedMessage = result?.result?.error
          || result?.error?.message
          || result?.error
          || '[interrupted: aborted]';
        const interruptedError = new Error(String(interruptedMessage));
        interruptedError.code = 'MEMDA_TOOL_INTERRUPTED';
        throw interruptedError;
      }
      await this._recordDiagnostics(sessionId, cwd, call, result);
      const cleanupCapabilities = !result?.error
        ? createdFileCandidates.map((candidate) => this.runArtifactRegistry?.registerCreatedFile({
          path: candidate.path,
          existedBefore: candidate.existedBefore,
          sessionId,
          turnId: state.turnId || state.messageId,
          projectRoot: cwd,
        })).filter(Boolean)
        : [];
      const typedArtifacts = this._storeTypedArtifacts(result, { sessionId, cwd, call });
      const routed = this._routeToolOutput(result, { sessionId, cwd, call });
      result = routed.result;
      const envelope = buildRuntimeToolResultEnvelope({
        call,
        spec: { name: call.name },
        result,
        startedAt: toolStartedAt || Date.now(),
        endedAt: Date.now(),
        now: this.now,
      });
      if (isEditTool(call.name) && !result?.error) state.hadEdit = true;
      if (isSuccessfulTestCommand(call, result)) state.verified = true;
      if (!this._appendToolResult(state, { toolCallId: call.id, name: call.name, result, envelope })) return;
      if (routed.artifact) {
        await this._record(sessionId, cwd, 'artifact', {
          type: 'tool_output',
          toolCallId: call.id,
          name: call.name,
          artifact: routed.artifact,
        });
      }
      for (const cleanupCapability of cleanupCapabilities) {
        await this._record(sessionId, cwd, 'artifact', {
          type: 'scratch_cleanup_capability',
          toolCallId: call.id,
          name: call.name,
          artifact: cleanupCapability,
        });
      }
      for (const artifact of typedArtifacts) {
        await this._record(sessionId, cwd, 'artifact', {
          type: artifact.kind || 'artifact',
          toolCallId: call.id,
          name: call.name,
          artifact,
        });
      }
      await this._runtimeItem(sessionId, cwd, {
        threadId: state.threadId,
        turnId: state.turnId,
        itemId: call.id,
        role: 'tool',
        status: 'completed',
        name: call.name,
        data: { result, envelope },
      });
      await this._record(sessionId, cwd, 'tool', {
        state: 'completed',
        toolCallId: call.id,
        name: call.name,
        result,
        envelope,
      });
      await persistToolResultBeforeProjection(this.lifecycleRecorder, {
        type: 'tool_result',
        id: call.id,
        toolCallId: call.id,
        tool: call.name,
        name: call.name,
        summary: envelope.ok ? `Completed ${call.name}` : `Failed ${call.name}`,
        result,
        ...(envelope.ok ? {} : { error: envelope.error }),
      }, { envelope, verdict: envelope.ok ? 'succeeded' : 'failed', error: envelope.error }, (event) => this._emit(event));
      // A host-capability failure is RETURNED, never thrown (see
      // chromeCapabilityFailure() in tools/local-tools.js), so it arrives
      // here on the ordinary success path rather than in the catch below.
      // Without this branch the classifier is dead code for the very case it
      // was written for: the run would record "browser_screenshot finished"
      // and lose the fact that the host cannot run it at all.
      const hostCapabilityFailed = isHostCapabilityResult(result) || this._githubHostCapabilityFailed('result', call.name, result);
      await this._laneEvent({
        name: EventName.TOOL_FINISHED,
        sessionId,
        cwd,
        provider: state.provider,
        model: state.model,
        runId: state.messageId,
        confidence: Confidence.HIGH,
        ...(hostCapabilityFailed ? { failureClass: FailureClass.HOST_CAPABILITY } : {}),
        data: { toolCallId: call.id, name: call.name },
      });
      if (hostCapabilityFailed) this._refreshHostCapabilityForTool(call.name);
      this._recordToolOutcome(call, state, { sessionId, cwd }, classifyActionMemoryOutcome({
        result,
        controller: actionMemoryExecution.controller,
        durationMs: toolStartedAt ? Date.now() - toolStartedAt : 0,
        verified: isSuccessfulTestCommand(call, result),
      }));
    } catch (err) {
      // Durable approval/input waits cross the provider/tool exchange as typed
      // control flow. Do not materialize a failed tool result: that would make
      // the turn look complete and cause the orchestrator to run the provider
      // again, registering the same pending request a second time.
      if (err?.attemptWait === true) throw err;
      const interrupted = state.signal?.aborted === true || err?.code === 'MEMDA_TOOL_INTERRUPTED';
      // An auth-shaped error (401/oauth-consent/etc.) is a machine-readable
      // "a human must authorize this" signal, not an ordinary tool failure — the
      // model should be told to stop retrying and move on, never abort the turn.
      // Never classify an interrupted/aborted call: that error text is our own
      // "[interrupted: ...]" wrapper, not the tool's original signal.
      const notOffered = !interrupted && admissionError !== null && err === admissionError;
      const authClassification = interrupted || notOffered
        ? { isAuthInteractive: false, server: null, instructiveMessage: '' }
        : classifyAuthInteractiveError(call.name, err);
      const errorMessage = interrupted
        ? (err?.code === 'MEMDA_TOOL_INTERRUPTED'
          ? err.message
          : `[interrupted: ${interruptionReason(err, state.signal, state.signal)}]`)
        : (authClassification.isAuthInteractive ? authClassification.instructiveMessage : err.message);
      const errorResult = notOffered
        ? err.result
        : { error: errorMessage, ...(interrupted ? { interrupted: true } : {}) };
      const envelope = buildRuntimeToolResultEnvelope({
        call,
        spec: { name: call.name },
        result: errorResult,
        error: err,
        startedAt: toolStartedAt || Date.now(),
        endedAt: Date.now(),
        now: this.now,
      });
      state.toolErrors.push(errorMessage);
      if (!this._appendToolResult(state, {
        toolCallId: call.id,
        name: call.name,
        result: errorResult,
        error: errorMessage,
        interrupted,
        envelope,
      })) return;
      await this._runtimeItem(sessionId, cwd, {
        threadId: state.threadId,
        turnId: state.turnId,
        itemId: call.id,
        role: 'tool',
        status: notOffered ? 'completed' : 'failed',
        name: call.name,
        data: { error: errorMessage, result: errorResult, interrupted, envelope },
      });
      await this._record(sessionId, cwd, 'tool', {
        state: notOffered ? 'blocked' : 'error',
        toolCallId: call.id,
        name: call.name,
        error: errorMessage,
        ...(notOffered ? { result: errorResult, code: errorResult.code, blocked: true } : {}),
        interrupted,
        envelope,
      });
      await persistToolResultBeforeProjection(this.lifecycleRecorder, {
        type: 'tool_result',
        id: call.id,
        toolCallId: call.id,
        tool: call.name,
        name: call.name,
        summary: `${notOffered ? 'Blocked' : 'Failed'} ${call.name}`,
        ...(notOffered ? { result: errorResult, code: errorResult.code, blocked: true } : {}),
        error: errorMessage,
        interrupted,
      }, { envelope, verdict: interrupted ? 'canceled' : (notOffered ? 'blocked' : 'failed'), error: errorMessage }, (event) => this._emit(event));
      await this._laneEvent({
        name: notOffered ? EventName.TOOL_FINISHED : EventName.TOOL_FAILED,
        sessionId,
        cwd,
        provider: state.provider,
        model: state.model,
        runId: state.messageId,
        ...(notOffered ? {} : { failureClass: authClassification.isAuthInteractive
          ? FailureClass.AUTH_INTERACTIVE
          : (this._githubHostCapabilityFailed('thrown', call.name, errorResult, err) ? FailureClass.HOST_CAPABILITY : classifyToolFailure(errorResult, err)) }),
        reason: errorMessage,
        confidence: Confidence.HIGH,
        data: {
          toolCallId: call.id,
          name: call.name,
          error: errorMessage,
          ...(notOffered ? { result: errorResult, code: errorResult.code, blocked: true } : {}),
          interrupted,
          ...(authClassification.isAuthInteractive ? { authServer: authClassification.server } : {}),
        },
      });
      this._recordToolOutcome(call, state, { sessionId, cwd }, classifyActionMemoryOutcome({
        error: err,
        ...(notOffered ? { result: errorResult, resultType: 'tool_not_offered' } : {}),
        durationMs: toolStartedAt ? Date.now() - toolStartedAt : 0,
      }));
    }
  }

  /**
   * The GitHub host-capability seam for ONE tool call. The policy — the six exact tool
   * names, the typed `code`, the fixed four-code list — lives in github/capabilities.js, one
   * classifier for both surfaces; `kind` is 'result' for a RETURNED `{ok:false,error:{code}}` and
   * 'thrown' for a caught error. The thrown kind is reached only after the caller has excluded the
   * not-offered and auth-interactive cases, so it also forces the capability re-probe that makes the
   * gap visible on the next turn (fire-and-forget, exactly as the returned path does at its own
   * refresh site). Fully contained: a classifier that cannot load reports `false` and never breaks
   * the turn.
   */
  _githubHostCapabilityFailed(kind, toolName, result, error) {
    // Cheap pre-filter only: a name that cannot name a GitHub tool never loads the module. The
    // module still owns the EXACT allowlist, so this is an optimization, never the policy.
    if (typeof toolName !== 'string' || !toolName.includes('github')) return false;
    try {
      // eslint-disable-next-line global-require -- lazy: keeps github/capabilities off this module's import path
      const capabilities = require('../github/capabilities');
      if (kind === 'result') return capabilities.hostCapabilityFailedResult(toolName, result, isHostCapabilityResult);
      if (!capabilities.isGithubHostCapabilityFailure(toolName, result, error)) return false;
      this._refreshHostCapabilityForTool(toolName);
      return true;
    } catch (err) {
      // REPORT: a classifier that cannot load must never affect the turn.
      console.error(`[coding] failed to load github capabilities for ${toolName}:`, err && err.stack ? err.stack : err);
      return false;
    }
  }

  /**
   * A tool just reported that this host cannot run it. Force the capability
   * registry to re-probe the gating capability so the gap is visible to the
   * prompt declaration and the acceptance validators on the NEXT turn, rather
   * than staying stale until its TTL expires.
   *
   * Fire-and-forget and fully contained: this must never affect tool
   * execution. Mirrors the same pattern in tools/lsp-client.js.
   */
  _refreshHostCapabilityForTool(toolName) {
    try {
      // eslint-disable-next-line global-require -- lazy: keeps the capability
      // registry off this module's import path, and off any hot path.
      const hostCapabilities = require('./host-capabilities');
      Promise.resolve(hostCapabilities.capabilityForTool(toolName))
        .then((capabilityId) => (capabilityId
          ? hostCapabilities.getCapability(capabilityId, { force: true })
          : null))
        .catch((err) => {
          // REPORT: a failed capability refresh must never affect the turn.
          console.error(`[coding] failed to refresh capability for ${toolName}:`, err && err.stack ? err.stack : err);
        });
    } catch (err) {
      // REPORT: host-capabilities failing to load must not break the turn.
      console.error(`[coding] failed to load host-capabilities for ${toolName}:`, err && err.stack ? err.stack : err);
    }
  }

  _recordToolOutcome(call, state, { sessionId, cwd }, outcome) {
    if (!this.recordToolOutcome) return;
    try {
      const pending = this.recordToolOutcome({
        sessionId,
        toolCallId: call.id,
        tool: call.name,
        input: call.input || {},
        context: { cwd },
        model: { provider: state.provider || this.provider?.type || '', modelId: state.model || this.model || '' },
        outcome,
        timestamp: this.now(),
      });
      // The audit writer is explicitly off the interactive path. A custom
      // callback returning a promise must not accidentally become awaited.
      pending?.catch?.((error) => {
        this._emit({ type: 'action_memory', sessionId, toolCallId: call.id, tool: call.name, error: error.message });
      });
    } catch (error) {
      this._emit({ type: 'action_memory', sessionId, toolCallId: call.id, tool: call.name, error: error.message });
    }
  }

  async _authorizeDirectTool(call, state, { sessionId, cwd }) {
    if (this.toolExecutorHandlesPermissions) return null;
    if (!this.permissionService?.authorize || !toolRequiresPermission(call.name)) return null;
    const callbacks = this._permissionCallbacks(call, state, { sessionId, cwd });
    await callbacks.onPermissionCheck?.({ toolCallId: call.id, tool: call.name, input: call.input });
    let askedEntry = null;
    let askedCallback = Promise.resolve();
    const onAsked = (entry) => {
      if (!entry || String(entry.metadata?.toolCallId || '') !== String(call.id)) return;
      askedEntry = entry;
      askedCallback = Promise.resolve(callbacks.onPermissionAsked?.(entry, {
        toolCallId: call.id,
        tool: call.name,
        input: call.input,
      })).catch((error) => errorSink.report('stream-processor', 'permission-asked-observer', error));
    };
    const permission = await this.permissionService.authorize({
      sessionId,
      tool: call.name,
      input: call.input || {},
      cwd: call.input?.cwd || cwd,
      projectRoot: cwd,
      mode: this.runtimeProfile?.profileId || '',
      goal: this.goal,
      headless: this.headless,
      permissionProfile: this.runtimeProfile?.permissionProfile || '',
      metadata: {
        toolCallId: call.id,
        turnId: state.turnId || state.messageId || '',
        permissionProfile: this.runtimeProfile?.permissionProfile || '',
        runtimeProfile: this.runtimeProfile?.profileId || '',
      },
      onPermissionDegraded: callbacks.onPermissionDegraded,
      onPermissionRegistering: callbacks.onPermissionRegistering,
      onPermissionAsked: onAsked,
      onPermissionResolved: async (entry, result) => {
        await askedCallback;
        await callbacks.onPermissionResolved?.(entry || askedEntry, result || {}, {
          toolCallId: call.id,
          tool: call.name,
          input: call.input,
        });
      },
    });
    if (permission?.decision === 'allow') {
      const grantEnabled = process.env.MEMDA_APPROVAL_GRANT_ALL_LANES !== '0';
      const executionGrant = grantEnabled
        ? issueExecutionGrant({
          tool: call.name,
          input: call.input || {},
          cwd: call.input?.cwd || cwd,
          projectRoot: cwd,
        }, permission)
        : null;
      if (executionGrant) {
        const grantEvent = {
          type: 'grant_issued', toolCallId: call.id, tool: call.name,
          grantId: executionGrant.grantId, decisionId: executionGrant.decisionId,
          planHash: executionGrant.planHash,
        };
        await this._record(sessionId, cwd, 'tool', { state: 'grant_issued', name: call.name, ...grantEvent });
        this._emit({ sessionId, ...grantEvent });
      }
      return { allowed: true, permission, executionGrant };
    }
    return { denied: true, permission: permission || { decision: 'deny', reason: 'Permission denied' } };
  }

  async _recordPermissionDeniedToolResult(call, state, { sessionId, cwd, permission, startedAt }) {
    return recordPermissionDeniedToolResult(this, call, state, { sessionId, cwd, permission, startedAt });
  }

  async _prepareToolCall(call, state, { sessionId, cwd }) {
    if (!this.prepareToolCall) return call;
    try {
      const prepared = await this.prepareToolCall(call, { sessionId, cwd, model: state.model, provider: state.provider });
      const nextCall = normalizeToolCall(prepared?.call || call);
      if (!nextCall.id) nextCall.id = call.id;
      const index = state.toolCalls.findIndex((item) => String(item.id) === String(call.id));
      if (index >= 0) state.toolCalls[index] = nextCall;
      if (prepared?.decision && prepared.decision.action && prepared.decision.action !== 'skip') {
        await this._record(sessionId, cwd, 'tool', {
          state: 'prepared',
          toolCallId: nextCall.id,
          name: nextCall.name,
          input: nextCall.input,
          actionMemory: {
            decision: prepared.decision,
            candidateCount: prepared.candidateCount || 0,
          },
        });
        this._emit({
          type: 'action_memory',
          sessionId,
          toolCallId: nextCall.id,
          tool: nextCall.name,
          decision: prepared.decision,
          candidateCount: prepared.candidateCount || 0,
        });
      }
      return nextCall;
    } catch (err) {
      await this._record(sessionId, cwd, 'tool', {
        state: 'prepare_failed',
        toolCallId: call.id,
        name: call.name,
        error: err.message,
      });
      this._emit({
        type: 'action_memory',
        sessionId,
        toolCallId: call.id,
        tool: call.name,
        error: err.message,
      });
      return call;
    }
  }

  _toolAdmissionGate(state) {
    let gate = this._toolAdmissionGates.get(state);
    if (!gate) {
      gate = { blockers: new Set(), waiters: new Set(), parks: new Map() };
      this._toolAdmissionGates.set(state, gate);
    }
    return gate;
  }

  _closeToolAdmission(state, toolCallId) {
    this._toolAdmissionGate(state).blockers.add(String(toolCallId || 'permission'));
  }

  _openToolAdmission(state, toolCallId) {
    const gate = this._toolAdmissionGate(state);
    gate.blockers.delete(String(toolCallId || 'permission'));
    if (gate.blockers.size) return;
    for (const resolve of gate.waiters) resolve();
    gate.waiters.clear();
  }

  _isToolAdmissionOpen(state, toolCallId = '') {
    const blockers = this._toolAdmissionGate(state).blockers;
    return blockers.size === 0 || (blockers.size === 1 && blockers.has(String(toolCallId || '')));
  }

  async _waitForToolAdmission(state, toolCallId = '') {
    if (this._isToolAdmissionOpen(state, toolCallId)) return;
    const gate = this._toolAdmissionGate(state);
    await new Promise((resolve, reject) => {
      const signal = state.signal;
      const settle = () => {
        gate.waiters.delete(settle);
        signal?.removeEventListener?.('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        gate.waiters.delete(settle);
        reject(signal.reason instanceof Error ? signal.reason : new Error('Tool admission aborted'));
      };
      gate.waiters.add(settle);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener?.('abort', onAbort, { once: true });
    });
  }

  async _dispatchWithLock(call, state, ctx) {
    const mode = lockModeForTool(call.name);
    const key = String(call.id || call.toolCallId || '');
    let release = null;
    while (!release) {
      await this._waitForToolAdmission(state, key);
      const candidate = await this.rwLock.acquire(mode, { signal: state.signal });
      if (this._isToolAdmissionOpen(state, key)) release = candidate;
      else candidate();
    }
    this._toolLocks.set(key, { mode, release, parked: false });
    try {
      return await this._runTool(call, state, ctx);
    } finally {
      const lock = this._toolLocks.get(key);
      if (lock?.release) lock.release();
      this._toolLocks.delete(key);
      await this._publishQuiescentPermissionParks(state);
    }
  }

  async _publishQuiescentPermissionParks(state) {
    const gate = this._toolAdmissionGate(state);
    const advances = [];
    for (const parkId of gate.parks.keys()) advances.push(this._advancePermissionParkIfQuiescent(state, parkId));
    await Promise.allSettled(advances);
  }

  _advancePermissionParkIfQuiescent(state, parkId) {
    const gate = this._toolAdmissionGate(state);
    const park = gate.parks.get(String(parkId));
    if (park?.legacy) {
      const hasStartedTool = [...this._toolLocks.values()].some((lock) => Boolean(lock?.release));
      if (hasStartedTool || park.published) return Promise.resolve(false);
      park.published = true;
      return Promise.resolve().then(() => park.publish());
    }
    if (!park || !park.readyToPublish || park.phase === 'terminal' || park.phase === 'resolving') {
      return park?.publishPromise || Promise.resolve(false);
    }
    const hasStartedTool = [...this._toolLocks.values()].some((lock) => Boolean(lock?.release));
    if (hasStartedTool) return Promise.resolve(false);
    if (park.phase === 'publishing_parked' || park.phase === 'parked') {
      return park.publishPromise || Promise.resolve(park.phase === 'parked');
    }
    const generation = park.generation;
    this._transitionPermissionPark(park, 'publishing_parked');
    park.publishPromise = Promise.resolve()
      .then(() => park.publish())
      .then(() => {
        const current = gate.parks.get(String(parkId));
        if (current === park && current.generation === generation && current.phase === 'publishing_parked') {
          current.parkedPublished = true;
          current.published = true;
          this._transitionPermissionPark(current, 'parked');
          this.permissionParkStats.quiescenceRecoveries += 1;
        }
        return true;
      })
      .catch((error) => {
        const current = gate.parks.get(String(parkId));
        if (current === park && current.generation === generation && current.phase === 'publishing_parked') {
          this._transitionPermissionPark(current, 'draining');
          this.permissionParkStats.publishFailures += 1;
          current.publishError = error?.message || String(error);
          current.publishPromise = null;
          if (!current.retryTimer) {
            current.retryAttempt = Number(current.retryAttempt || 0) + 1;
            const retryMs = Math.min(15_000, 250 * (2 ** Math.min(5, current.retryAttempt - 1)));
            current.retryTimer = setTimeout(() => {
              current.retryTimer = null;
              void this._advancePermissionParkIfQuiescent(state, parkId);
            }, retryMs);
            if (typeof current.retryTimer.unref === 'function') current.retryTimer.unref();
          }
        }
        return false;
      });
    return park.publishPromise;
  }

  _appendToolResult(state, record) {
    const id = String(record?.toolCallId || '');
    if (id && state.settledToolIds.has(id)) return false;
    if (id) state.settledToolIds.add(id);
    state.toolResults.push(record);
    return true;
  }

  _abortTurnTools(state, cause) {
    const controller = state?.toolAbortController;
    if (!controller || controller.signal.aborted) return false;
    const reason = cause instanceof Error
      ? cause
      : new Error(String(cause || 'turn tool execution aborted'));
    controller.abort(reason);
    return true;
  }

  _pauseForActiveTool(state) {
    state.activeToolBudgetCount = Math.max(0, Number(state.activeToolBudgetCount) || 0) + 1;
    if (state.activeToolBudgetCount !== 1) return;
    const key = `tool-active:${state.turnId || state.messageId || 'turn'}`;
    state.activeToolBudgetPaused = state.timeoutBudget?.pause?.(key) === true;
  }

  _resumeAfterActiveTool(state) {
    state.activeToolBudgetCount = Math.max(0, (Number(state.activeToolBudgetCount) || 0) - 1);
    if (state.activeToolBudgetCount !== 0 || !state.activeToolBudgetPaused) return;
    state.activeToolBudgetPaused = false;
    const key = `tool-active:${state.turnId || state.messageId || 'turn'}`;
    state.timeoutBudget?.resume?.(key);
  }

  async _withToolTimeoutBudgetPaused(state, operation) {
    const key = `tool-execution:${state.turnId || state.messageId || 'turn'}`;
    const paused = state.timeoutBudget?.pause?.(key) === true;
    try {
      return await operation();
    } finally {
      if (paused) state.timeoutBudget?.resume?.(key);
    }
  }

  async _awaitInFlightOrAbort(state, ctx) {
    if (!state.inFlight.length) return;
    const signal = state.signal;
    if (!signal) {
      await Promise.all(state.inFlight);
      return;
    }
    let onAbort;
    const aborted = new Promise((resolve) => {
      onAbort = resolve;
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', resolve, { once: true });
    });
    try {
      let settlements = null;
      const outcome = await Promise.race([
        Promise.allSettled(state.inFlight).then((results) => {
          settlements = results;
          return 'settled';
        }),
        aborted.then(() => 'aborted'),
      ]);
      if (outcome === 'aborted' || signal.aborted) {
        const reason = interruptionReason(signal.reason, signal, signal);
        await this._settleInterruptedTools(state, ctx, reason);
        throw signal.reason instanceof Error ? signal.reason : new Error(reason);
      }
      const waitFailure = settlements?.find((entry) => (
        entry.status === 'rejected' && entry.reason?.attemptWait === true
      ));
      if (waitFailure) throw waitFailure.reason;
    } finally {
      signal.removeEventListener?.('abort', onAbort);
    }
  }

  async _settleInterruptedTools(state, { sessionId, cwd }, reason, { bestEffortObservers = false } = {}) {
    const pending = state.toolCalls.filter((call) => !state.settledToolIds.has(String(call.id)));
    if (!pending.length) return;
    if (state.inFlight.length) {
      await Promise.race([
        Promise.allSettled(state.inFlight),
        new Promise((resolve) => setTimeout(resolve, TOOL_ABORT_GRACE_MS)),
      ]);
    }
    for (const call of pending) {
      if (state.settledToolIds.has(String(call.id))) continue;
      this._forceReleaseToolLock(call.id);
      const message = `[interrupted: ${reason}]`;
      const result = { error: message, interrupted: true };
      const envelope = buildRuntimeToolResultEnvelope({
        call,
        spec: { name: call.name },
        result,
        error: new Error(message),
        startedAt: Date.now(),
        endedAt: Date.now(),
        now: this.now,
      });
      if (!this._appendToolResult(state, {
        toolCallId: call.id,
        name: call.name,
        result,
        error: message,
        interrupted: true,
        envelope,
      })) continue;
      state.toolErrors.push(message);
      const observe = bestEffortObservers
        ? (observer) => this._bestEffortObserver(observer)
        : (observer) => observer();
      await observe(() => this._runtimeItem(sessionId, cwd, {
        threadId: state.threadId,
        turnId: state.turnId,
        itemId: call.id,
        role: 'tool',
        status: 'failed',
        name: call.name,
        data: { error: message, interrupted: true, envelope },
      }));
      await observe(() => this._record(sessionId, cwd, 'tool', {
        state: 'error',
        toolCallId: call.id,
        name: call.name,
        error: message,
        interrupted: true,
        envelope,
      }));
      await observe(() => persistToolResultBeforeProjection(this.lifecycleRecorder, {
        type: 'tool_result',
        id: call.id,
        toolCallId: call.id,
        tool: call.name,
        name: call.name,
        summary: `Interrupted ${call.name}`,
        error: message,
        interrupted: true,
      }, { envelope, verdict: 'canceled', error: message }, (event) => this._emit(event)));
      await observe(() => this._laneEvent({
        name: EventName.TOOL_FAILED,
        sessionId,
        cwd,
        provider: state.provider,
        model: state.model,
        runId: state.messageId,
        failureClass: FailureClass.TOOL_RUNTIME,
        reason: message,
        confidence: Confidence.HIGH,
        data: { toolCallId: call.id, name: call.name, error: message, interrupted: true },
      }));
    }
  }

  _forceReleaseToolLock(toolCallId) {
    const key = String(toolCallId || '');
    const lock = this._toolLocks.get(key);
    if (!lock) return false;
    if (lock.release) lock.release();
    lock.release = null;
    this._toolLocks.delete(key);
    return true;
  }

  _releaseToolLockForPermission(toolCallId) {
    const key = String(toolCallId || '');
    const lock = this._toolLocks.get(key);
    if (!lock?.release) return false;
    lock.release();
    lock.release = null;
    lock.parked = true;
    return true;
  }

  async _reacquireToolLockAfterPermission(toolCallId, toolName, signal = null) {
    const key = String(toolCallId || '');
    const lock = this._toolLocks.get(key);
    if (!lock?.parked || lock.release) return false;
    lock.release = await this.rwLock.acquire(lock.mode || lockModeForTool(toolName), { signal });
    lock.parked = false;
    return true;
  }

  _permissionCallbacks(call, state, { sessionId, cwd }) {
    let askedPermId = null;
    let lockReleasedForPermission = false;
    let timeoutBudgetPaused = false;
    const timeoutBudgetKey = `permission:${String(call.id || call.toolCallId || 'unknown')}`;
    const publishPermissionRequest = async (entry, executionPhase) => {
      const budgetSnapshot = state.timeoutBudget?.snapshot?.() || null;
      const clock = budgetSnapshot ? {
        activeElapsedMs: budgetSnapshot.activeElapsedMs,
        approvalWaitMs: budgetSnapshot.approvalWaitMs,
        activeRemainingMs: budgetSnapshot.remainingMs,
        pauseReasons: budgetSnapshot.pauseReasons,
        revision: budgetSnapshot.revision,
      } : null;
      const payload = {
        schemaVersion: Number(entry.schemaVersion || 1),
        permId: entry.id,
        intent: entry.intent || null,
        permissionContextId: entry.permissionContextId || '',
        toolCallId: call.id,
        tool: call.name,
        command: (call.input && call.input.command) || '',
        input: call.input,
        reason: entry.reasonText || entry.metadata?.evaluated?.reason || 'Requires approval',
        reasonCode: entry.reasonCode || '',
        sandboxDenial: entry.metadata?.sandboxDenial || null,
        approvalOptions: Array.isArray(entry.intent?.approvalOptions)
          ? entry.intent.approvalOptions.slice()
          : (Array.isArray(entry.metadata?.approvalOptions) ? entry.metadata.approvalOptions.slice() : []),
        decisionId: entry.metadata?.evaluated?.decision_id || entry.metadata?.evaluated?.decisionId || '',
        planHash: entry.metadata?.actionPlan?.planHash || entry.metadata?.evaluated?.planHash || '',
        parserRevision: entry.metadata?.actionPlan?.parserRevision || '',
        degraded: Boolean(entry.metadata?.evaluated?.degraded),
        degradedReason: entry.metadata?.evaluated?.degradedReason
          || (entry.metadata?.evaluated?.degraded ? entry.metadata?.evaluated?.reason : ''),
        executionPhase,
        turnOpen: true,
        activeExecution: false,
        clock,
      };
      await this._record(sessionId, cwd, 'permission_request', {
        ...payload,
        permission: entry.permission || '',
        patterns: entry.patterns || (entry.pattern ? [entry.pattern] : []),
      });
      this._emit({ type: 'permission_request', sessionId, ...payload,
        args: Array.isArray(call.input && call.input.args) ? call.input.args : [] });
    };
    return {
      onPermissionRegistering: async (entry) => {
        if (!entry || String(entry.metadata?.toolCallId || '') !== String(call.id)) return;
        askedPermId = entry.id;
        if (process.env.MEMDA_PERMISSION_PARK_CLOCK_V2_ENFORCE !== '0'
          && typeof state.timeoutBudget?.pause === 'function'
          && state.timeoutBudget.pause(timeoutBudgetKey, { kind: 'approval_registration', requestId: entry.id })) {
          timeoutBudgetPaused = true;
        }
      },
      onPermissionCheck: async () => {
        await this._record(sessionId, cwd, 'tool', {
          state: 'permission_check',
          toolCallId: call.id,
          name: call.name,
          input: call.input,
        });
      },
      onPermissionDegraded: async (detail = {}) => {
        const payload = {
          toolCallId: call.id,
          tool: call.name,
          reason: detail.reason || 'Permission policy verification is degraded',
          degraded: true,
          elapsedMs: Number(detail.elapsedMs || 0),
        };
        await this._record(sessionId, cwd, 'tool', { state: 'permission_degraded', name: call.name, ...payload });
        this._emit({ type: 'permission_degraded', sessionId, ...payload });
      },
      onPermissionAsked: async (entry) => {
        if (!entry || String(entry.metadata?.toolCallId || '') !== String(call.id)) return;
        askedPermId = entry.id;
        if (process.env.MEMDA_PERMISSION_PARK_CLOCK_V2_ENFORCE !== '0'
          && typeof state.timeoutBudget?.pause === 'function'
          && state.timeoutBudget.pause(timeoutBudgetKey, { kind: 'approval', requestId: entry.id })) {
          timeoutBudgetPaused = true;
        }
        this._closeToolAdmission(state, call.id);
        lockReleasedForPermission = this._releaseToolLockForPermission(call.id);
        const gate = this._toolAdmissionGate(state);
        const hasStartedSibling = [...this._toolLocks.entries()].some(([id, lock]) => (
          id !== String(call.id) && Boolean(lock?.release)
        ));
        const executionPhase = hasStartedSibling ? 'draining_to_park' : 'awaiting_permission';
        const publishWaitingLane = () => this._laneEvent({
          name: EventName.SESSION_WAITING,
          sessionId,
          cwd,
          provider: state.provider,
          model: state.model,
          runId: state.messageId,
          confidence: Confidence.HIGH,
          reason: 'Waiting for your approval',
          data: { toolCallId: call.id, name: call.name, permId: entry.id, waitingFor: 'permission' },
        });
        if (process.env.MEMDA_PERMISSION_PARK_STATE_V2 === '0') {
          await publishWaitingLane();
          await publishPermissionRequest(entry, executionPhase);
          if (hasStartedSibling) gate.parks.set(String(call.id), {
            legacy: true, published: false,
            publish: () => publishPermissionRequest(entry, 'awaiting_permission'),
          });
          return;
        }
        const park = {
          parkId: String(call.id),
          generation: 1,
          phase: 'draining',
          readyToPublish: false,
          parkedPublished: false,
          published: false,
          publishPromise: null,
          publishError: '',
          retryAttempt: 0,
          retryTimer: null,
          publish: () => publishPermissionRequest(entry, 'awaiting_permission'),
        };
        gate.parks.set(String(call.id), park);
        await publishWaitingLane();
        if (hasStartedSibling) await publishPermissionRequest(entry, executionPhase);
        park.readyToPublish = true;
        await this._advancePermissionParkIfQuiescent(state, call.id);
      },
      onPermissionResolved: async (_entry, permission = {}) => {
        const gate = this._toolAdmissionGate(state);
        const park = gate.parks.get(String(call.id));
        if (park) {
          if (park.retryTimer) clearTimeout(park.retryTimer);
          this._transitionPermissionPark(park, 'resolving');
          park.generation += 1;
          if (park.publishPromise) {
            await park.publishPromise.catch((error) => {
              errorSink.report('stream-processor', 'permission-park-publish', error);
            });
          }
          this._transitionPermissionPark(park, 'terminal');
          if (gate.parks.get(String(call.id)) === park) gate.parks.delete(String(call.id));
        }
        try {
          if (lockReleasedForPermission && permission.decision === 'allow') {
            await this._reacquireToolLockAfterPermission(call.id, call.name, state.signal);
          }
        } finally {
          lockReleasedForPermission = false;
          this._openToolAdmission(state, call.id);
          if (timeoutBudgetPaused) {
            state.timeoutBudget?.resume?.(timeoutBudgetKey);
            timeoutBudgetPaused = false;
          }
        }
        await this._record(sessionId, cwd, 'tool', {
          state: permission.decision === 'allow' ? 'permission_allowed' : 'permission_denied',
          toolCallId: call.id,
          name: call.name,
          permissionContextId: permission.permissionContextId || '',
          decision: permission.decision,
          source: permission.source || '',
          reason: permission.reason || permission.message || '',
        });
        const budgetSnapshot = state.timeoutBudget?.snapshot?.() || null;
        const clock = budgetSnapshot ? {
          activeElapsedMs: budgetSnapshot.activeElapsedMs,
          approvalWaitMs: budgetSnapshot.approvalWaitMs,
          activeRemainingMs: budgetSnapshot.remainingMs,
          pauseReasons: budgetSnapshot.pauseReasons,
          revision: budgetSnapshot.revision,
        } : null;
        if (!askedPermId) return;
        await this._record(sessionId, cwd, 'permission_resolved', {
          permId: askedPermId,
          toolCallId: call.id,
          tool: call.name,
          decision: permission.decision,
          source: permission.source || '',
          executionPhase: 'executing',
          turnOpen: true,
          activeExecution: true,
          clock,
        });
        this._emit({
          type: 'permission_resolved',
          sessionId,
          permId: askedPermId,
          toolCallId: call.id,
          tool: call.name,
          decision: permission.decision,
          source: permission.source || '',
          executionPhase: 'executing',
          turnOpen: true,
          activeExecution: true,
          clock,
        });
        await this._laneEvent({
          name: EventName.SESSION_RUNNING,
          sessionId,
          cwd,
          provider: state.provider,
          model: state.model,
          runId: state.messageId,
          confidence: Confidence.HIGH,
          data: { toolCallId: call.id, name: call.name },
        });
      },
    };
  }

  _routeToolOutput(result, { sessionId, call }) {
    if (!this.artifactStore?.routeToolOutput) return { result, artifact: null };
    return this.artifactStore.routeToolOutput(result, {
      sessionId,
      toolCallId: call.id,
      toolName: call.name,
      direction: isShellLikeTool(call.name) ? 'head+tail' : 'head',
      hasTaskTool: true,
    });
  }

  _storeTypedArtifacts(result, { sessionId, call }) {
    const descriptors = extractTypedArtifactDescriptors(result, call);
    if (!descriptors.length) return [];
    const stored = [];
    const seen = new Set();
    for (const descriptor of descriptors) {
      try {
        const artifact = this.artifactStore?.storeArtifact
          ? this.artifactStore.storeArtifact({
            sessionId,
            toolCallId: call.id,
            toolName: call.name,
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
        stored.push(artifact);
      } catch {}
    }
    return stored;
  }

  async _recordDiagnostics(sessionId, cwd, call, result) {
    const diagnostics = extractDiagnostics(result);
    for (const diagnostic of diagnostics) {
      const payload = {
        type: 'diagnostic',
        source: diagnostic.source,
        toolCallId: call.id,
        name: call.name,
        message: diagnostic.message,
        diagnostics: diagnostic.diagnostics,
      };
      if (this.transcript?.appendDiagnostic) {
        await this.transcript.appendDiagnostic(payload, { sessionId, cwd });
      } else {
        await this._record(sessionId, cwd, 'diagnostic', payload);
      }
    }
  }

  async _record(sessionId, cwd, partType, data) {
    const payload = attachProjectionFlags({
      type: 'memda_part',
      provider: 'memda',
      sessionId,
      cwd,
      parentUuid: process.env.MEMDA_HISTORY_REPAIR !== '0'
        ? (this.conversationHeadMessageId || undefined)
        : undefined,
      timestamp: this.now(),
      partType,
      data,
    }, partType);
    if (this.transcript?.appendPart) return this.transcript.appendPart(payload);
    if (this.transcript?.append) return this.transcript.append(payload);
    return null;
  }

  async _runtimeThread(sessionId, cwd, event) {
    return this._runtimePart(sessionId, cwd, 'runtime_thread', event);
  }

  async _runtimeTurn(sessionId, cwd, event) {
    return this._runtimePart(sessionId, cwd, 'runtime_turn', event);
  }

  async _runtimeItem(sessionId, cwd, event) {
    return this._runtimePart(sessionId, cwd, 'runtime_item', event);
  }

  async _runtimeEvent(sessionId, cwd, event) {
    return this._runtimePart(sessionId, cwd, 'runtime_event', event);
  }

  async _runtimePart(sessionId, cwd, partType, event = {}) {
    if (!this.transcript) return null;
    const payload = attachProjectionFlags({
      type: 'memda_part',
      provider: 'memda',
      sessionId,
      cwd,
      parentUuid: process.env.MEMDA_HISTORY_REPAIR !== '0'
        ? (this.conversationHeadMessageId || undefined)
        : undefined,
      timestamp: this.now(),
      partType,
      data: {
        kind: partType.replace(/^runtime_/, ''),
        threadId: event.threadId || sessionId,
        ...event,
      },
    }, partType);
    if (partType === 'runtime_thread' && this.transcript.appendRuntimeThread) return this.transcript.appendRuntimeThread(payload.data, payload);
    if (partType === 'runtime_turn' && this.transcript.appendRuntimeTurn) return this.transcript.appendRuntimeTurn(payload.data, payload);
    if (partType === 'runtime_item' && this.transcript.appendRuntimeItem) return this.transcript.appendRuntimeItem(payload.data, payload);
    if (partType === 'runtime_event' && this.transcript.appendRuntimeEvent) return this.transcript.appendRuntimeEvent(payload.data, payload);
    if (this.transcript.appendPart) return this.transcript.appendPart(payload);
    if (this.transcript.append) return this.transcript.append(payload);
    return null;
  }
// @a4-epilogue-begin
}, {
  proto: [
    '_toolNotOfferedError', '_runTool', '_githubHostCapabilityFailed', '_refreshHostCapabilityForTool',
    '_recordToolOutcome', '_authorizeDirectTool', '_recordPermissionDeniedToolResult', '_prepareToolCall',
    '_toolAdmissionGate', '_closeToolAdmission', '_openToolAdmission', '_isToolAdmissionOpen',
    '_waitForToolAdmission', '_dispatchWithLock', '_publishQuiescentPermissionParks',
    '_advancePermissionParkIfQuiescent', '_appendToolResult', '_abortTurnTools', '_pauseForActiveTool',
    '_resumeAfterActiveTool', '_withToolTimeoutBudgetPaused', '_awaitInFlightOrAbort',
    '_settleInterruptedTools', '_forceReleaseToolLock', '_releaseToolLockForPermission',
    '_reacquireToolLockAfterPermission', '_permissionCallbacks', '_routeToolOutput', '_storeTypedArtifacts',
    '_recordDiagnostics', '_record', '_runtimeThread', '_runtimeTurn', '_runtimeItem', '_runtimeEvent',
    '_runtimePart',
  ],
  static: [],
  after: { proto: ['_laneEvent', '_emit', '_countReasoningVisibility', '_spine'], static: [] },
});
}; // @a4-epilogue-end

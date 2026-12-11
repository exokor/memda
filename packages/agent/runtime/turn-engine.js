'use strict';

const { continuationDecision, createRunLoopControl } = require('./run-loop-control');
const { createTimeoutBudget } = require('./run-budget-controller');

const LOOP_DIRECTIVE = Symbol('turn-engine-loop-directive');
const ownedTimeControls = new WeakSet();
let stepRetries = 0;

function isTurnEngineTimeControl(error) {
  return Boolean(error && typeof error === 'object' && ownedTimeControls.has(error));
}

function getTurnEngineStats() {
  return { memda_step_retries: stepRetries };
}

function recordStepRetry({ reason = '', delayMs = 0, attempt = 0 } = {}) {
  stepRetries += 1;
  try {
    require('../telemetry').track('memda_step_retries', {
      reason,
      delay_ms: delayMs,
      attempt,
    });
  } catch { /* telemetry must never break a turn retry */ }
}

function loopDirective(action, result, reason = null, hasResult = false, extra = {}) {
  return { [LOOP_DIRECTIVE]: true, action, result, reason, hasResult, ...extra };
}

function directiveFor(value) {
  return value && value[LOOP_DIRECTIVE] ? value : null;
}

function directiveFromRecovery(value) {
  const direct = directiveFor(value);
  if (direct) return direct;
  if (!value?.action) return null;
  return loopDirective(
    value.action,
    value.result,
    value.reason || null,
    Object.prototype.hasOwnProperty.call(value, 'result'),
    { delayMs: Math.max(0, Number(value.delayMs) || 0) },
  );
}

function abortError() {
  const err = new Error('Turn loop aborted');
  err.code = 'MEMDA_TURN_ABORTED';
  return err;
}

function timeoutError(kind = 'timeout', timeLimitPhase = null, metadata = null) {
  const err = new Error(kind === 'deadline' ? 'Turn loop deadline reached' : 'Turn step timed out');
  err.code = kind === 'deadline' ? 'MEMDA_TURN_DEADLINE' : 'MEMDA_TURN_TIMEOUT';
  // Error codes and public fields are evidence, not authority: local/provider
  // errors can forge either. Ownership stays module-private in this WeakSet;
  // consumers can ask through isTurnEngineTimeControl() without gaining the
  // ability to mint an engine control.
  ownedTimeControls.add(err);
  if (timeLimitPhase) err.timeLimitPhase = timeLimitPhase;
  if (metadata) err.timeLimit = metadata;
  return err;
}

function waitForRetryDelay(delayMs, signal, sleep = null) {
  const delay = Math.max(0, Number(delayMs) || 0);
  if (signal?.aborted) return Promise.reject(signal.reason || abortError());
  return new Promise((resolve, reject) => {
    let timer = null;
    let settled = false;
    function done() {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }
    function failed(error) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      reject(error);
    }
    function onAbort() {
      failed(signal?.reason || abortError());
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
    if (typeof sleep === 'function') Promise.resolve().then(() => sleep(delay, signal)).then(done, failed);
    else timer = setTimeout(done, delay);
  });
}

class TurnEngine {
  constructor({ processor = null, policy = {}, now = () => Date.now(), sleep = null } = {}) {
    if (processor && typeof processor.runTurn !== 'function') {
      throw new Error('TurnEngine processor must implement runTurn()');
    }
    this.processor = processor;
    this.policy = policy || {};
    this.now = now;
    this.sleep = sleep;
  }

  async runTurn(request = {}, context = {}) {
    if (!this.processor || typeof this.processor.runTurn !== 'function') {
      throw new Error('TurnEngine requires a processor with runTurn()');
    }
    if (typeof this.policy.beforeTurn === 'function') {
      await this.policy.beforeTurn(request, context);
    }
    const startedAt = this.now();
    const result = await this.processor.runTurn(request);
    result.engine = {
      mode: context.mode || this.policy.mode || 'unknown',
      turnIndex: context.turnIndex ?? null,
      latencyMs: Math.max(0, this.now() - startedAt),
    };
    if (typeof this.policy.afterTurn === 'function') {
      await this.policy.afterTurn(result, request, context);
    }
    return result;
  }

  /**
   * The shared outer loop for chat and coding. Each mode supplies its step
   * policy (tools, compaction, finalization), while continuation, stop,
   * cancellation, and time limits stay in one runtime owner.
   *
   * `deadlineMs` is an absolute unix timestamp. `perTurnTimeoutMs` limits a
   * single step. Both are propagated through the step's AbortSignal.
   */
  async runLoop({
    request = {},
    context = {},
    state = {},
    startTurn = 0,
    maxTurns = 1,
    signal = null,
    deadlineMs = Infinity,
    deadlineInFlight = true,
    deadlineIsHard = false,
    deadlinePolicy = null,
    perTurnTimeoutMs = 0, budgetController = null,
    runStep = null,
  } = {}) {
    let activeTurnIndex = startTurn;
    const control = createRunLoopControl({ budgetController, getTurnIndex: () => activeTurnIndex, makeDirective: loopDirective });
    const executeStep = typeof runStep === 'function'
      ? runStep
      : async ({ turnIndex, signal: stepSignal }) => this.runTurn(
        typeof request === 'function' ? request({ turnIndex, state, context }) : request,
        { ...context, turnIndex, signal: stepSignal },
      );
    const limit = () => Math.max(0, Number(typeof maxTurns === 'function' ? maxTurns() : maxTurns) || 0);
    const deadline = Number.isFinite(Number(deadlineMs)) ? Number(deadlineMs) : Infinity;
    const wallDeadline = deadlinePolicy === 'wall' || (deadlinePolicy == null && deadlineIsHard === true);
    const perTurnLimit = Math.max(0, Number(perTurnTimeoutMs) || 0);
    const loopContext = { request, context, state, control, engine: this };
    const results = [];
    let lastResult = null;
    let stopReason = 'max_turns';
    let deadlineExtensionMs = 0;
    let totalBlockedMs = 0;
    let followUpBlocked = null;
    const effectiveDeadline = () => Number.isFinite(deadline)
      ? deadline + (wallDeadline ? 0 : deadlineExtensionMs)
      : Infinity;

    const abort = async () => {
      const error = abortError();
      if (typeof this.policy.onAbort === 'function') {
        await this.policy.onAbort({ ...loopContext, error, turnIndex: startTurn + results.length });
      }
      throw error;
    };
    const recover = async (error, turnIndex, stepAttempt = 0) => {
      const recovery = typeof this.policy.onError === 'function'
        ? await this.policy.onError({ ...loopContext, error, turnIndex, stepAttempt, lastResult })
        : null;
      const directive = directiveFromRecovery(recovery);
      if (!directive) throw error;
      if (directive.hasResult && directive.action !== 'retry_step') {
        lastResult = directive.result;
        results.push(directive.result); budgetController?.recordTurn?.(directive.result);
      }
      stopReason = directive.reason || (directive.action === 'stop' ? 'error' : 'recovered');
      return directive;
    };

    if (signal?.aborted) await abort();
    if (typeof this.policy.beforeLoop === 'function') await this.policy.beforeLoop(loopContext);

    turnLoop: for (let turnIndex = startTurn; turnIndex < limit(); turnIndex += 1) {
      activeTurnIndex = turnIndex;
      if (signal?.aborted) await abort();
      if (this.now() >= effectiveDeadline()) {
        const directive = await recover(timeoutError('deadline', 'pre_step'), turnIndex);
        if (directive.action === 'continue') continue;
        if (directive.action === 'retry_step') stopReason = 'deadline';
        break;
      }

      let retryAttempt = 0;
      stepAttemptLoop: for (;;) {
        if (signal?.aborted) await abort();
        if (this.now() >= effectiveDeadline()) {
          const directive = await recover(timeoutError('deadline', 'pre_step'), turnIndex, retryAttempt);
          if (directive.action === 'retry_step') {
            stopReason = 'deadline';
            break turnLoop;
          }
          if (directive.action === 'continue') continue turnLoop;
          break turnLoop;
        }
        const stepController = new AbortController();
        let externallyAborted = false;
        let timeLimitKind = null;
        let timeLimitError = null;
        let hardDeadlineTimer = null;
        const onExternalAbort = () => {
          externallyAborted = true;
          stepController.abort(signal?.reason || abortError());
        };
        signal?.addEventListener?.('abort', onExternalAbort, { once: true });
        const remaining = effectiveDeadline() - this.now();
        const deadlineTimeoutMs = deadlineInFlight && !wallDeadline && Number.isFinite(remaining)
          ? Math.max(0, remaining)
          : Infinity;
        const timeoutMs = Math.min(
          deadlineTimeoutMs,
          perTurnLimit > 0 ? perTurnLimit : Infinity,
        );
        const deadlineWon = deadlineInFlight && !wallDeadline
          && Number.isFinite(remaining)
          && (perTurnLimit <= 0 || remaining <= perTurnLimit);
        const armRunDeadline = () => {
          if (hardDeadlineTimer) clearTimeout(hardDeadlineTimer);
          hardDeadlineTimer = null;
          if (!deadlineInFlight || !Number.isFinite(remaining)) return;
          if (!wallDeadline && timeoutBudget?.snapshot?.().approvalPaused) return;
          const hardRemaining = effectiveDeadline() - this.now();
          if (hardRemaining <= 0) {
            if (timeLimitKind) return;
            timeLimitKind = 'deadline';
            timeLimitError = timeoutError('deadline', 'in_flight', timeoutBudget?.snapshot?.());
            stepController.abort(timeLimitError);
            return;
          }
          hardDeadlineTimer = setTimeout(armRunDeadline, Math.min(hardRemaining, 2_147_483_647));
          hardDeadlineTimer.unref?.();
        };
        const timeoutBudget = createTimeoutBudget({
          timeoutMs,
          now: this.now,
          onBlocked: (durationMs) => {
            totalBlockedMs += durationMs;
          },
          onApprovalWait: (durationMs) => {
            if (!wallDeadline) deadlineExtensionMs += durationMs;
          },
          onStateChange: () => armRunDeadline(),
          onTimeout: (metadata) => {
            if (timeLimitKind) return;
            timeLimitKind = deadlineWon ? 'deadline' : 'timeout';
            timeLimitError = timeoutError(timeLimitKind, 'in_flight', metadata);
            stepController.abort(timeLimitError);
          },
        });
        armRunDeadline();
        let rawResult;
        let result;
        try {
          rawResult = await executeStep({
            ...loopContext,
            turnIndex,
            signal: stepController.signal,
            deadlineMs: effectiveDeadline(),
            perTurnTimeoutMs: perTurnLimit || null,
            timeoutBudget,
            retryAttempt,
          });
          if (externallyAborted || signal?.aborted) await abort();
          if (timeLimitKind) {
            const timedResult = directiveFor(rawResult)?.result || rawResult;
            if (timedResult?.status === 'error') timeLimitError.turn = timedResult;
            throw timeLimitError;
          }
          const directive = directiveFor(rawResult);
          result = directive ? directive.result : rawResult;
          lastResult = result;
          results.push(result); budgetController?.recordTurn?.(result);
          if (typeof this.policy.afterStep === 'function') {
            await this.policy.afterStep({ ...loopContext, turnIndex, result });
          }
          if (directive?.action === 'stop') {
            stopReason = directive.reason || 'completed';
            break turnLoop;
          }
          if (directive?.action === 'continue') {
            const decision = continuationDecision(budgetController, directive, { turnIndex, turnLimit: limit() });
            if (decision?.blocked) {
              followUpBlocked = decision.blocked;
              stopReason = 'followup_budget_exhausted';
              break turnLoop;
            }
            continue turnLoop;
          }

          const policyDecision = typeof this.policy.shouldContinue === 'function'
            ? await this.policy.shouldContinue({ ...loopContext, turnIndex, result })
            : Boolean(result?.next === 'continue');
          const policyDirective = directiveFor(policyDecision);
          if (policyDirective?.action === 'stop') {
            stopReason = policyDirective.reason || 'policy_stop';
            break turnLoop;
          }
          if (policyDirective?.action === 'continue' || policyDecision === true) continue turnLoop;
          stopReason = 'policy_stop';
          break turnLoop;
        } catch (error) {
          if (externallyAborted || signal?.aborted || error?.code === 'MEMDA_TURN_ABORTED') await abort();
          // Provider SDKs often discard AbortSignal.reason and reject with a
          // generic DOMException AbortError. Once our own watchdog fired, its
          // typed timeout/deadline is authoritative; only an external abort
          // (handled above) may override it.
          const caughtCode = String(error?.code || '');
          const sdkCancellation = error?.name === 'AbortError'
            || ['20', 'ABORT_ERR', 'ERR_ABORTED', 'ERR_CANCELED', 'ERR_CANCELLED'].includes(caughtCode);
          const watchdogCancellation = timeLimitKind && timeLimitError
            && stepController.signal.aborted
            && sdkCancellation;
          if (watchdogCancellation && error?.turn && !timeLimitError.turn) {
            timeLimitError.turn = error.turn;
          }
          const recoveredError = watchdogCancellation ? timeLimitError : error;
          const directive = await recover(recoveredError, turnIndex, retryAttempt);
          if (directive.action === 'retry_step') {
            const retryDelayMs = Math.max(0, Number(directive.delayMs) || 0);
            // The failed request's per-step timer owns only that request. Do
            // not leave it armed during outer backoff; the next attempt gets a
            // fresh timeout budget, while the absolute run deadline continues.
            timeoutBudget.dispose();
            signal?.removeEventListener?.('abort', onExternalAbort);
            const retryWindowMs = effectiveDeadline() - this.now();
            if (Number.isFinite(retryWindowMs) && retryDelayMs >= retryWindowMs) {
              const deadlineDirective = await recover(
                timeoutError('deadline', 'retry_backoff', { requestedDelayMs: retryDelayMs, remainingMs: Math.max(0, retryWindowMs) }),
                turnIndex,
                retryAttempt,
              );
              if (deadlineDirective.action === 'continue') continue turnLoop;
              stopReason = deadlineDirective.reason || 'deadline';
              break turnLoop;
            }
            try {
              await waitForRetryDelay(retryDelayMs, signal, this.sleep);
            } catch (delayError) {
              if (signal?.aborted || delayError?.code === 'MEMDA_TURN_ABORTED') await abort();
              throw delayError;
            }
            recordStepRetry({
              reason: directive.reason || '',
              delayMs: retryDelayMs,
              attempt: retryAttempt + 1,
            });
            budgetController?.recordStepRetry?.();
            retryAttempt += 1;
            continue stepAttemptLoop;
          }
          if (directive.action === 'continue') continue turnLoop;
          break turnLoop;
        } finally {
          if (hardDeadlineTimer) clearTimeout(hardDeadlineTimer); budgetController?.updateTiming?.(timeoutBudget.snapshot());
          timeoutBudget.dispose();
          signal?.removeEventListener?.('abort', onExternalAbort);
        }
      }
    }

    const output = {
      mode: context.mode || this.policy.mode || 'unknown',
      state,
      results,
      lastResult,
      stopReason,
      turnsExecuted: results.length,
      blockedMs: totalBlockedMs, followUpBlocked,
      budgetSnapshot: budgetController?.snapshot?.({ turnsRemaining: Math.max(0, limit() - results.length) }) || null,
    };
    if (typeof this.policy.afterLoop === 'function') await this.policy.afterLoop({ ...loopContext, ...output });
    return output;
  }
}

module.exports = { TurnEngine, getTurnEngineStats, isTurnEngineTimeControl };

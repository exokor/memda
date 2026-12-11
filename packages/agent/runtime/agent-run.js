'use strict';

const crypto = require('node:crypto');

const { createFinalizationResult, createLegacyFinalizationProjection, isAuthenticFinalizationResult } = require('./finalization-result');
const { createRunServices } = require('./run-services');
const { createRunState, snapshotRunState } = require('./run-state');
const { advanceTurn, createTurn } = require('./turn');
const { snapshotAgentRunContext } = require('./agent-run-context');

const AGENT_RUN_MODES = Object.freeze(['legacy-observed', 'typed-authoritative', 'typed-only']);
const TERMINAL_TURN_PHASES = new Set(['completed', 'blocked', 'failed', 'canceled']);

class AgentRun {
  constructor({
    runId = `agent-run-${crypto.randomUUID()}`,
    mode = 'legacy-observed',
    context,
    services = {},
  } = {}) {
    if (!AGENT_RUN_MODES.includes(mode)) throw new Error(`invalid AgentRun mode: ${mode}`);
    this.runId = String(runId);
    this.mode = mode;
    this.context = snapshotAgentRunContext(context || {});
    this.services = createRunServices(services);
    this._state = createRunState();
    this._abortController = new AbortController();
    this.signal = this._abortController.signal;
    this._cancelPromise = null;
  }

  start() {
    if (this._state.status !== 'queued') throw new Error(`AgentRun cannot start from ${this._state.status}`);
    this._state.status = 'running';
    this._state.phase = 'running';
    return this.snapshot();
  }

  beginTurn(input = {}) {
    if (this._state.status !== 'running') throw new Error(`AgentRun cannot begin a turn from ${this._state.status}`);
    if (this._state.activeTurn) throw new Error('AgentRun already owns an active Turn');
    this._state.turnIndex += 1;
    this._state.activeTurn = createTurn({ runId: this.runId, index: this._state.turnIndex, ...input });
    return this._state.activeTurn;
  }

  advanceTurn(phase, patch = {}) {
    if (!this._state.activeTurn) throw new Error('AgentRun has no active Turn');
    const nextTurn = advanceTurn(this._state.activeTurn, phase, patch);
    this._state.activeTurn = TERMINAL_TURN_PHASES.has(phase) ? null : nextTurn;
    return nextTurn;
  }

  registerChild(id) { if (id) this._state.children.add(String(id)); }
  registerConnection(id) { if (id) this._state.connections.add(String(id)); }
  queueWrite() { this._state.queuedWrites += 1; return this._state.queuedWrites; }
  settleWrite() { this._state.queuedWrites = Math.max(0, this._state.queuedWrites - 1); return this._state.queuedWrites; }

  finalize(input = {}) {
    if (this._state.finalization) return this._state.finalization;
    if (this._state.status !== 'running') throw new Error(`AgentRun cannot finalize from ${this._state.status}`);
    if (isAuthenticFinalizationResult(input) && input.runId !== this.runId) throw new Error('FinalizationResult runId does not match AgentRun');
    const legacyProjection = !isAuthenticFinalizationResult(input) && this.mode === 'legacy-observed'
      && input.schemaVersion !== 2 && input.objectiveContract == null;
    const finalization = isAuthenticFinalizationResult(input) ? input : (legacyProjection
      ? createLegacyFinalizationProjection({ ...input, runId: this.runId })
      : createFinalizationResult({ ...input, runId: this.runId }));
    const turnPhase = {
      committed: 'completed',
      blocked: 'blocked',
      failed: 'failed',
      canceled: 'canceled',
    }[finalization.verdict];
    if (this._state.activeTurn) {
      if (this._state.activeTurn.phase === 'created') this.advanceTurn('model-calling');
      if (this._state.activeTurn?.phase === 'model-calling'
        || this._state.activeTurn?.phase === 'tool-dispatch') {
        this.advanceTurn('reviewing');
      }
      if (this._state.activeTurn?.phase === 'reviewing') this.advanceTurn('persisting');
      if (this._state.activeTurn) this.advanceTurn(turnPhase, {
        output: finalization.summary,
        errors: finalization.error ? [finalization.error] : [],
      });
    }
    this._state.status = {
      committed: 'completed',
      blocked: 'blocked',
      failed: 'failed',
      canceled: 'canceled',
    }[finalization.verdict];
    this._state.phase = 'terminal';
    this._state.finalization = finalization;
    return finalization;
  }

  cancel(reason = 'canceled') {
    if (this._state.cancellation) return Promise.resolve(this._state.cancellation);
    if (this._cancelPromise) return this._cancelPromise;
    this._cancelPromise = this._cancel(reason);
    return this._cancelPromise;
  }

  async _cancel(reason) {
    if (!this.signal.aborted) this._abortController.abort(new Error(String(reason)));
    this._state.status = 'canceling';
    this._state.phase = 'canceling';
    const children = [...this._state.children];
    const connections = [...this._state.connections];
    const queuedWrites = this._state.queuedWrites;
    let childrenSettled = 0;
    let connectionsSettled = 0;
    if (children.length && typeof this.services.childProcesses?.cancel !== 'function') {
      throw new Error('AgentRun childProcesses.cancel service is required for owned children');
    }
    if (connections.length && typeof this.services.connections?.close !== 'function') {
      throw new Error('AgentRun connections.close service is required for owned connections');
    }
    if (queuedWrites && typeof this.services.writes?.cancelPending !== 'function') {
      throw new Error('AgentRun writes.cancelPending service is required for queued writes');
    }
    for (const id of children) {
      await this.services.childProcesses?.cancel?.(id, reason);
      childrenSettled += 1;
    }
    for (const id of connections) {
      await this.services.connections?.close?.(id, reason);
      connectionsSettled += 1;
    }
    if (queuedWrites) await this.services.writes?.cancelPending?.(queuedWrites, reason);
    await this.services.finalizer?.cancel?.(reason);
    await this.services.deadlines?.cancel?.(reason);
    this._state.children.clear();
    this._state.connections.clear();
    this._state.queuedWrites = 0;
    this._state.activeTurn = null;
    this._state.status = 'canceled';
    this._state.phase = 'terminal';
    this._state.finalization = createFinalizationResult({ runId: this.runId, verdict: 'canceled', summary: reason });
    this._state.deadline = { verdict: 'canceled' };
    this._state.cancellation = Object.freeze({
      schemaVersion: 1,
      runId: this.runId,
      verdict: 'canceled',
      reason: String(reason),
      children: Object.freeze({ requested: children.length, settled: childrenSettled }),
      connections: Object.freeze({ requested: connections.length, settled: connectionsSettled }),
      queuedWrites: Object.freeze({ requested: queuedWrites, settled: queuedWrites }),
      finalization: this._state.finalization,
      deadline: Object.freeze({ ...this._state.deadline }),
    });
    return this._state.cancellation;
  }

  snapshot() {
    return Object.freeze({
      runId: this.runId,
      mode: this.mode,
      context: this.context,
      state: snapshotRunState(this._state),
    });
  }
}

module.exports = { AGENT_RUN_MODES, AgentRun };

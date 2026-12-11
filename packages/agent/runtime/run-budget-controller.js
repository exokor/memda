'use strict';

const COUNTER_NAMES = Object.freeze([
  'turns',
  'stepRetries',
  'redriveTotal',
  'noProgressRedriveStreak',
  'noProgressRedriveTotal',
  'completionAuditRedrives',
  'todoContinuations',
  'toolCount',
  'noProgressGuardBlockStreak',
  'outputCapRetries',
  'consecutiveStepCeilings',
]);

function nonNegativeInteger(value, label) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new TypeError(`${label} must be a non-negative integer`);
  return number;
}

function freeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const item of Object.values(value)) freeze(item);
  return Object.freeze(value);
}

function createTimeoutBudget({ timeoutMs, now, onTimeout, onBlocked, onApprovalWait = null, onStateChange = null }) {
  const finiteTimeout = Number.isFinite(timeoutMs);
  const startedAt = now();
  let activeSince = startedAt;
  let remainingMs = finiteTimeout ? Math.max(0, timeoutMs) : Infinity;
  let activeMs = 0;
  let blockedMs = 0;
  let pauseStartedAt = null;
  let timer = null;
  let expired = false;
  let disposed = false;
  const pauseKeys = new Set();
  const pauseMetadata = new Map();
  const stateListeners = new Set();
  let approvalWaitMs = 0;
  let revision = 0;

  const notifyStateChange = () => {
    const state = snapshot();
    if (typeof onStateChange === 'function') onStateChange(state);
    for (const listener of stateListeners) listener(state);
  };

  const snapshot = () => {
    const timestamp = now();
    const currentActiveMs = !disposed && !expired && pauseKeys.size === 0 ? Math.max(0, timestamp - activeSince) : 0;
    const currentBlockedMs = pauseStartedAt === null ? 0 : Math.max(0, timestamp - pauseStartedAt);
    const currentApprovalWaitMs = [...pauseMetadata.values()].reduce((total, entry) => (
      entry.kind === 'approval' ? total + Math.max(0, timestamp - entry.startedAt) : total
    ), 0);
    return {
      timeoutMs: finiteTimeout ? timeoutMs : null,
      remainingMs: finiteTimeout ? Math.max(0, remainingMs - currentActiveMs) : null,
      activeMs: activeMs + currentActiveMs,
      activeElapsedMs: activeMs + currentActiveMs,
      blockedMs: blockedMs + currentBlockedMs,
      approvalWaitMs: approvalWaitMs + currentApprovalWaitMs,
      paused: pauseKeys.size > 0,
      approvalPaused: [...pauseMetadata.values()].some((entry) => entry.kind === 'approval'),
      pauseReasons: [...pauseKeys],
      revision,
    };
  };

  const arm = () => {
    if (disposed || expired || !finiteTimeout || pauseKeys.size > 0) return;
    activeSince = now();
    timer = setTimeout(() => {
      if (disposed || expired || pauseKeys.size > 0) return;
      const elapsed = Math.max(0, now() - activeSince);
      activeMs += elapsed;
      remainingMs = Math.max(0, remainingMs - elapsed);
      expired = true;
      timer = null;
      onTimeout(snapshot());
    }, remainingMs);
  };

  arm();
  return {
    pause(key = 'default', metadata = {}) {
      if (disposed || expired || pauseKeys.has(key)) return false;
      pauseKeys.add(key);
      const timestamp = now();
      pauseMetadata.set(key, { kind: String(metadata.kind || ''), startedAt: timestamp });
      revision += 1;
      if (pauseKeys.size > 1) { notifyStateChange(); return true; }
      if (timer) clearTimeout(timer);
      timer = null;
      const elapsed = Math.max(0, timestamp - activeSince);
      activeMs += elapsed;
      if (finiteTimeout) remainingMs = Math.max(0, remainingMs - elapsed);
      pauseStartedAt = timestamp;
      notifyStateChange();
      return true;
    },
    resume(key = 'default') {
      if (disposed || expired || !pauseKeys.has(key)) return false;
      const timestamp = now();
      const pauseEntry = pauseMetadata.get(key);
      if (pauseEntry?.kind === 'approval') {
        const durationMs = Math.max(0, timestamp - pauseEntry.startedAt);
        approvalWaitMs += durationMs;
        if (typeof onApprovalWait === 'function') onApprovalWait(durationMs);
      }
      pauseKeys.delete(key);
      pauseMetadata.delete(key);
      revision += 1;
      if (pauseKeys.size > 0) { notifyStateChange(); return true; }
      const durationMs = Math.max(0, timestamp - pauseStartedAt);
      blockedMs += durationMs;
      pauseStartedAt = null;
      onBlocked(durationMs);
      arm();
      notifyStateChange();
      return true;
    },
    snapshot,
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      stateListeners.add(listener);
      listener(snapshot());
      return () => stateListeners.delete(listener);
    },
    dispose() {
      if (disposed) return;
      if (timer) clearTimeout(timer);
      timer = null;
      disposed = true;
      stateListeners.clear();
    },
  };
}

class RunBudgetController {
  constructor({ limits = {}, deadlineMs = null, now = () => Date.now() } = {}) {
    this.now = now;
    this.revision = 0;
    this.deadlineMs = Number.isFinite(Number(deadlineMs)) ? Number(deadlineMs) : null;
    this.counters = Object.fromEntries(COUNTER_NAMES.map((name) => [name, 0]));
    this.limits = {};
    for (const [name, value] of Object.entries(limits || {})) {
      if (!COUNTER_NAMES.includes(name)) throw new TypeError(`unknown run budget limit: ${name}`);
      this.limits[name] = nonNegativeInteger(value, `limit.${name}`);
    }
    this.timing = { activeMs: 0, blockedMs: 0, approvalWaitMs: 0 };
  }

  _counter(name) {
    if (!COUNTER_NAMES.includes(name)) throw new TypeError(`unknown run budget counter: ${name}`);
    return name;
  }

  get(name) {
    return this.counters[this._counter(name)];
  }

  set(name, value) {
    const key = this._counter(name);
    const next = nonNegativeInteger(value, `counter.${key}`);
    if (this.counters[key] === next) return next;
    this.counters[key] = next;
    this.revision += 1;
    return next;
  }

  increment(name, count = 1) {
    const key = this._counter(name);
    return this.set(key, this.counters[key] + nonNegativeInteger(count, `increment.${key}`));
  }

  reset(name) {
    return this.set(name, 0);
  }

  recordTurn(result = null) {
    this.increment('turns');
    const toolCount = Array.isArray(result?.toolCalls) ? result.toolCalls.length : 0;
    if (toolCount) this.increment('toolCount', toolCount);
    return this.snapshot();
  }

  recordStepRetry() {
    this.increment('stepRetries');
    return this.snapshot();
  }

  updateTiming(input = {}) {
    let changed = false;
    for (const name of Object.keys(this.timing)) {
      const delta = Math.max(0, Number(input[name]) || 0);
      if (delta > 0) {
        this.timing[name] += delta;
        changed = true;
      }
    }
    if (changed) this.revision += 1;
    return this.snapshot();
  }

  snapshot({ turnsRemaining = null, deadlineMs = this.deadlineMs } = {}) {
    const deadline = Number.isFinite(Number(deadlineMs)) ? Number(deadlineMs) : null;
    return freeze({
      schemaVersion: 1,
      revision: this.revision,
      counters: { ...this.counters },
      limits: { ...this.limits },
      turnsRemaining: Number.isFinite(Number(turnsRemaining)) ? Math.max(0, Number(turnsRemaining)) : null,
      deadlineMs: deadline,
      remainingMs: deadline === null ? null : Math.max(0, deadline - this.now()),
      ...this.timing,
    });
  }

  decideFollowUp({ required = false, reason = 'terminal', turnsRemaining = null, remainingWork = [] } = {}) {
    const snapshot = this.snapshot({ turnsRemaining });
    const redriveLimit = this.limits.redriveTotal;
    const exhausted = required && (
      snapshot.turnsRemaining === 0
      || (redriveLimit != null && snapshot.counters.redriveTotal >= redriveLimit)
    );
    return freeze({
      value: Boolean(required && !exhausted),
      reason: String(reason || (required ? 'retry' : 'terminal')),
      budgetSnapshot: snapshot,
      blocked: exhausted ? {
        code: 'RUN_BUDGET_EXHAUSTED',
        reason: String(reason || 'retry'),
        remainingWork: [...new Set((remainingWork || []).map(String).filter(Boolean))],
      } : null,
    });
  }
}

module.exports = { COUNTER_NAMES, RunBudgetController, createTimeoutBudget };

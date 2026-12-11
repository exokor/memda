(function(root, factory) {
  'use strict';
  var registry = root && root.MemdaHistoryRequestRegistry;
  if (typeof module === 'object' && module.exports) {
    registry = require('./memda-history-request-registry');
  }
  var api = factory(registry);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MemdaHistoryOperationController = api;
  if (root && root.window && root.window !== root) {
    root.window.MemdaHistoryOperationController = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function(Registry) {
  'use strict';

  if (!Registry) throw new Error('MemdaHistoryRequestRegistry is required');

  var instanceSeq = 0;
  var TERMINAL_STATUSES = [
    'succeeded', 'failed', 'timed_out', 'cancelled', 'superseded',
  ];

  function finiteNonNegative(value) {
    var number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : 0;
  }

  function frozenOperation(operation) {
    return Registry.snapshotHistoryOperation(operation);
  }

  function createHistoryOperationController(options) {
    options = options || {};
    var sessionId = String(options.sessionId || '');
    var now = typeof options.now === 'function' ? options.now : Date.now;
    var setTimer = typeof options.setTimer === 'function' ? options.setTimer : setTimeout;
    var clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : clearTimeout;
    var onTimeout = typeof options.onTimeout === 'function' ? options.onTimeout : function() {};
    var onTransition = typeof options.onTransition === 'function'
      ? options.onTransition : function() {};
    var instanceId = ++instanceSeq;
    var registry = Registry.createHistoryRegistryState({
      requestSeq: options.requestSeq,
      cycleSeq: options.cycleSeq,
      currentCycleId: options.currentCycleId,
      terminalRetention: options.terminalRetention,
      controllerInstanceId: instanceId,
    });
    var contentEpoch = 0;
    var disposed = false;
    var deadlineByRequestId = new Map();
    var counters = {
      dispatched: 0,
      admitted: 0,
      rejected: 0,
      settled: 0,
      timedOut: 0,
      superseded: 0,
      cancelled: 0,
      observerFailures: 0,
    };

    function requireActive() {
      if (disposed) throw new Error('history operation controller is disposed');
    }

    function clearDeadline(requestId) {
      requestId = finiteNonNegative(requestId);
      if (!deadlineByRequestId.has(requestId)) return false;
      var handle = deadlineByRequestId.get(requestId);
      deadlineByRequestId.delete(requestId);
      clearTimer(handle);
      return true;
    }

    function emitTransition(effect) {
      try {
        onTransition(effect);
      } catch (_) {
        counters.observerFailures += 1;
      }
    }

    function applyTransition(transition) {
      if (!transition || !transition.changed) return transition;
      clearDeadline(transition.operation.requestId);
      counters.settled += 1;
      if (transition.operation.status === 'timed_out') counters.timedOut += 1;
      if (transition.operation.status === 'superseded') counters.superseded += 1;
      if (transition.operation.status === 'cancelled') counters.cancelled += 1;
      emitTransition(Object.freeze({
        operation: frozenOperation(transition.operation),
        releasedLane: transition.releasedLane || null,
        prunedRequestIds: Object.freeze((transition.prunedRequestIds || []).slice()),
      }));
      return transition;
    }

    function transition(requestId, status, reason) {
      return applyTransition(Registry.transitionHistoryOperation(
        registry, requestId, status, reason, now()
      ));
    }

    function clearSuperseded(operations) {
      (operations || []).forEach(function(operation) {
        clearDeadline(operation.requestId);
        counters.superseded += 1;
        counters.settled += 1;
        emitTransition(Object.freeze({
          operation: frozenOperation(operation),
          releasedLane: operation.lane || null,
          prunedRequestIds: Object.freeze([]),
        }));
      });
    }

    function envelopeFor(operation) {
      return Object.freeze({
        historyRequestId: operation.requestId,
        historyContractVersion: operation.contractVersion,
        historyControllerInstanceId: operation.controllerInstanceId,
        historyCycleId: operation.cycleId,
        historyMode: operation.mode,
        historyCursor: operation.cursor,
        requestedGeneration: operation.requestedGeneration,
        requestedOrderingGeneration: operation.requestedOrderingGeneration,
      });
    }

    function dispatch(spec) {
      requireActive();
      spec = Object.assign({}, spec || {}, {
        sessionId: sessionId,
        contentEpoch: contentEpoch,
        startedAt: now(),
      });
      var registration = Registry.registerHistoryOperation(registry, spec);
      clearSuperseded(registration.superseded);
      var operation = registration.operation;
      var timeoutMs = finiteNonNegative(
        spec.timeoutMs == null ? (options.defaultTimeoutMs == null ? 15000 : options.defaultTimeoutMs)
          : spec.timeoutMs
      );
      if (timeoutMs > 0) {
        var handle = setTimer(function() {
          deadlineByRequestId.delete(operation.requestId);
          var result = transition(operation.requestId, 'timed_out', 'deadline');
          if (result.changed) onTimeout(result.operation);
        }, timeoutMs);
        deadlineByRequestId.set(operation.requestId, handle);
      }
      counters.dispatched += 1;
      return Object.freeze({
        operation: frozenOperation(operation),
        envelope: envelopeFor(operation),
        superseded: Object.freeze(registration.superseded.slice()),
      });
    }

    function admit(reply, transport) {
      if (disposed) {
        counters.rejected += 1;
        return { accepted: false, reason: 'controller_disposed', operation: null };
      }
      var admission = Registry.admitHistoryReply(registry, reply, transport);
      if (!admission.accepted) {
        counters.rejected += 1;
        return admission;
      }
      counters.admitted += 1;
      var operation = frozenOperation(admission.operation);
      return {
        accepted: true,
        reason: admission.reason,
        legacy: admission.legacy,
        operation: operation,
        ticket: Object.freeze({
          instanceId: instanceId,
          requestId: operation.requestId,
          cycleId: operation.cycleId,
          contentEpoch: operation.contentEpoch,
        }),
      };
    }

    function settle(ticket, outcome) {
      outcome = outcome || {};
      if (disposed || !ticket || ticket.instanceId !== instanceId) {
        return { changed: false, operation: null, releasedLane: null, prunedRequestIds: [] };
      }
      var operation = registry.requestsById.get(finiteNonNegative(ticket.requestId));
      if (!operation || operation.status !== 'pending'
          || operation.cycleId !== ticket.cycleId
          || operation.contentEpoch !== ticket.contentEpoch) {
        return { changed: false, operation: null, releasedLane: null, prunedRequestIds: [] };
      }
      var status = TERMINAL_STATUSES.indexOf(outcome.status) >= 0
        ? outcome.status : 'succeeded';
      return transition(operation.requestId, status, outcome.reason || null);
    }

    function fail(requestId, reason) {
      if (disposed) return { changed: false, operation: null, releasedLane: null, prunedRequestIds: [] };
      return transition(requestId, 'failed', reason || 'failed');
    }

    function timeout(requestId) {
      if (disposed) return { changed: false, operation: null, releasedLane: null, prunedRequestIds: [] };
      return transition(requestId, 'timed_out', 'deadline');
    }

    function beginCycle(reason) {
      requireActive();
      var result = Registry.beginHistoryCycle(registry, reason, now());
      clearSuperseded(result.superseded);
      return {
        cycleId: result.cycleId,
        superseded: Object.freeze(result.superseded.slice()),
      };
    }

    function beginContentEpoch(reason) {
      requireActive();
      contentEpoch += 1;
      var result = beginCycle(reason || 'content_epoch_changed');
      return Object.freeze({
        contentEpoch: contentEpoch,
        cycleId: result.cycleId,
        superseded: result.superseded,
      });
    }

    function beginTimelineGeneration(timeline) {
      var result = beginCycle('timeline_generation_changed');
      return Object.freeze({
        timeline: Object.freeze(Object.assign({}, timeline || {})),
        cycleId: result.cycleId,
        superseded: result.superseded,
      });
    }

    function isLanePending(lane) {
      var requestId = registry.activeRequestByLane[String(lane || '')];
      var operation = requestId && registry.requestsById.get(requestId);
      return !!operation && operation.status === 'pending';
    }

    function pendingOperations() {
      return Object.freeze(Registry.pendingHistoryOperations(registry).map(frozenOperation));
    }

    function operation(requestId) {
      return frozenOperation(registry.requestsById.get(finiteNonNegative(requestId)));
    }

    function diagnostics() {
      var terminalCount = 0;
      registry.requestsById.forEach(function(item) {
        if (item.status !== 'pending') terminalCount += 1;
      });
      var pendingByLane = {};
      Object.keys(registry.activeRequestByLane).forEach(function(lane) {
        pendingByLane[lane] = isLanePending(lane);
      });
      return Object.freeze({
        instanceId: instanceId,
        requestSeq: registry.requestSeq,
        cycleSeq: registry.cycleSeq,
        currentCycleId: registry.currentCycleId,
        contentEpoch: contentEpoch,
        disposed: disposed,
        pendingCount: pendingOperations().length,
        terminalCount: terminalCount,
        retainedOperationCount: registry.requestsById.size,
        deadlineCount: deadlineByRequestId.size,
        pendingByLane: Object.freeze(pendingByLane),
        evictedTerminalThroughId: registry.evictedTerminalThroughId,
        activeRequestByLane: Object.freeze(Object.assign({}, registry.activeRequestByLane)),
        deadlines: Object.freeze(Array.from(deadlineByRequestId.entries()).map(function(entry) {
          return Object.freeze({ requestId: entry[0], handle: entry[1] });
        })),
        counters: Object.freeze(Object.assign({}, counters, {
          transitions: counters.settled,
          rejectedReplies: counters.rejected,
        })),
      });
    }

    function dispose(reason) {
      if (disposed) return { cancelled: [] };
      disposed = true;
      var cancelled = [];
      Registry.pendingHistoryOperations(registry).forEach(function(item) {
        var result = transition(item.requestId, 'cancelled', reason || 'disposed');
        if (result.changed) cancelled.push(result.operation);
      });
      Array.from(deadlineByRequestId.keys()).forEach(clearDeadline);
      Registry.clearHistoryRegistry(registry);
      return { cancelled: Object.freeze(cancelled) };
    }

    return Object.freeze({
      dispatch: dispatch,
      admit: admit,
      settle: settle,
      fail: fail,
      timeout: timeout,
      beginContentEpoch: beginContentEpoch,
      beginTimelineGeneration: beginTimelineGeneration,
      isLanePending: isLanePending,
      pendingOperations: pendingOperations,
      operation: operation,
      diagnostics: diagnostics,
      dispose: dispose,
    });
  }

  return { createHistoryOperationController: createHistoryOperationController };
});

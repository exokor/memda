(function(root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MemdaHistoryRequestRegistry = api;
  if (root && root.window && root.window !== root) {
    root.window.MemdaHistoryRequestRegistry = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function() {
  'use strict';

  var HISTORY_CONTRACT_VERSION = 3;
  var DEFAULT_TERMINAL_RETENTION = 128;
  var HISTORY_LANES = ['history', 'older', 'newer'];
  var HISTORY_MODES = ['replace', 'prepend', 'append', 'newer', 'around'];
  var HISTORY_TRANSPORTS = ['websocket', 'http'];
  var TERMINAL_STATUSES = [
    'succeeded', 'failed', 'timed_out', 'cancelled', 'superseded',
  ];

  function finiteNonNegative(value) {
    var number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : 0;
  }

  function nullableGeneration(value) {
    if (value == null || value === '') return null;
    return finiteNonNegative(value);
  }

  function nullableString(value) {
    return value == null || value === '' ? null : String(value);
  }

  function enumValue(value, allowed, fallback) {
    value = String(value || '');
    return allowed.indexOf(value) >= 0 ? value : fallback;
  }

  function immutable(target, key, value) {
    Object.defineProperty(target, key, {
      value: value,
      enumerable: true,
      configurable: false,
      writable: false,
    });
  }

  // The controller incarnation is same-realm correlation only: a primitive
  // positive safe integer, captured by value, or the null/unknown sentinel. No
  // coercion — a numeric string, a fraction, NaN, Infinity or an object is not
  // an owner and never becomes one.
  function knownControllerInstanceId(value) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return null;
    return value;
  }

  function createHistoryRegistryState(options) {
    options = options || {};
    var state = {
      requestSeq: finiteNonNegative(options.requestSeq),
      cycleSeq: finiteNonNegative(options.cycleSeq),
      currentCycleId: finiteNonNegative(options.currentCycleId),
      requestsById: new Map(),
      activeRequestByLane: { history: null, older: null, newer: null },
      terminalRetention: Math.max(0, finiteNonNegative(
        options.terminalRetention == null ? DEFAULT_TERMINAL_RETENTION : options.terminalRetention
      )),
      evictedTerminalThroughId: 0,
    };
    immutable(state, 'controllerInstanceId', knownControllerInstanceId(options.controllerInstanceId));
    return state;
  }

  function snapshotHistoryOperation(operation) {
    if (!operation) return null;
    return Object.freeze({
      requestId: operation.requestId,
      cycleId: operation.cycleId,
      controllerInstanceId: operation.controllerInstanceId,
      contentEpoch: operation.contentEpoch,
      contractVersion: operation.contractVersion,
      sessionId: operation.sessionId,
      timelineIdentity: operation.timelineIdentity,
      lane: operation.lane,
      mode: operation.mode,
      transport: operation.transport,
      cursor: operation.cursor,
      requestedGeneration: operation.requestedGeneration,
      requestedOrderingGeneration: operation.requestedOrderingGeneration,
      startedAt: operation.startedAt,
      deadlineKey: operation.deadlineKey,
      status: operation.status,
      completedAt: operation.completedAt,
      terminalReason: operation.terminalReason,
    });
  }

  function releaseHistoryLane(state, operation) {
    if (!state || !operation) return;
    if (state.activeRequestByLane[operation.lane] === operation.requestId) {
      state.activeRequestByLane[operation.lane] = null;
    }
  }

  function pruneHistoryOperations(state) {
    var terminal = [];
    state.requestsById.forEach(function(operation) {
      if (operation.status !== 'pending') terminal.push(operation);
    });
    terminal.sort(function(left, right) {
      return finiteNonNegative(left.completedAt) - finiteNonNegative(right.completedAt)
        || left.requestId - right.requestId;
    });
    var removeCount = Math.max(0, terminal.length - state.terminalRetention);
    var prunedRequestIds = [];
    for (var index = 0; index < removeCount; index += 1) {
      var requestId = terminal[index].requestId;
      state.requestsById.delete(requestId);
      state.evictedTerminalThroughId = Math.max(state.evictedTerminalThroughId, requestId);
      prunedRequestIds.push(requestId);
    }
    return prunedRequestIds;
  }

  function transitionHistoryOperation(state, requestId, status, reason, completedAt) {
    var unchanged = {
      changed: false, operation: null, releasedLane: null, prunedRequestIds: [],
    };
    if (!state) return unchanged;
    requestId = finiteNonNegative(requestId);
    var operation = state.requestsById.get(requestId);
    status = enumValue(status, TERMINAL_STATUSES, 'failed');
    if (!operation || operation.status !== 'pending') return unchanged;
    operation.status = status;
    operation.completedAt = finiteNonNegative(completedAt || Date.now());
    operation.terminalReason = reason == null ? null : String(reason);
    var releasedLane = state.activeRequestByLane[operation.lane] === operation.requestId
      ? operation.lane : null;
    releaseHistoryLane(state, operation);
    var snapshot = snapshotHistoryOperation(operation);
    var prunedRequestIds = pruneHistoryOperations(state);
    return {
      changed: true,
      operation: snapshot,
      releasedLane: releasedLane,
      prunedRequestIds: prunedRequestIds,
    };
  }

  function supersedePendingHistory(state, predicate, reason, completedAt) {
    var ids = [];
    state.requestsById.forEach(function(operation) {
      if (operation.status === 'pending' && predicate(operation)) ids.push(operation.requestId);
    });
    var superseded = [];
    ids.forEach(function(requestId) {
      var transition = transitionHistoryOperation(
        state, requestId, 'superseded', reason, completedAt
      );
      if (transition.changed) superseded.push(transition.operation);
    });
    return superseded;
  }

  function beginHistoryCycle(state, reason, startedAt) {
    if (!state) throw new TypeError('history registry state is required');
    var now = finiteNonNegative(startedAt || Date.now());
    state.cycleSeq += 1;
    state.currentCycleId = state.cycleSeq;
    return {
      cycleId: state.currentCycleId,
      superseded: supersedePendingHistory(state, function(operation) {
        return operation.cycleId !== state.currentCycleId;
      }, reason || 'new_cycle', now),
    };
  }

  function registerHistoryOperation(state, spec) {
    if (!state) throw new TypeError('history registry state is required');
    spec = spec || {};
    var now = finiteNonNegative(spec.startedAt || Date.now());
    var lane = enumValue(spec.lane, HISTORY_LANES, 'history');
    var mode = enumValue(spec.mode, HISTORY_MODES, 'replace');
    var transport = enumValue(spec.transport, HISTORY_TRANSPORTS, 'websocket');
    var startsCycle = spec.newCycle === true || state.currentCycleId <= 0;
    var superseded = [];
    if (startsCycle) {
      superseded = beginHistoryCycle(state, 'new_cycle', now).superseded;
    } else {
      var activeId = state.activeRequestByLane[lane];
      if (activeId) {
        var transition = transitionHistoryOperation(
          state, activeId, 'superseded', 'new_lane_owner', now
        );
        if (transition.changed) superseded.push(transition.operation);
      }
    }

    state.requestSeq += 1;
    var requestId = state.requestSeq;
    var operation = {};
    immutable(operation, 'requestId', requestId);
    immutable(operation, 'cycleId', state.currentCycleId);
    immutable(operation, 'controllerInstanceId', state.controllerInstanceId);
    immutable(operation, 'contentEpoch', finiteNonNegative(spec.contentEpoch));
    immutable(operation, 'contractVersion', HISTORY_CONTRACT_VERSION);
    immutable(operation, 'sessionId', String(spec.sessionId || ''));
    immutable(operation, 'timelineIdentity', nullableString(spec.timelineIdentity));
    immutable(operation, 'lane', lane);
    immutable(operation, 'mode', mode);
    immutable(operation, 'transport', transport);
    immutable(operation, 'cursor', nullableString(spec.cursor));
    immutable(operation, 'requestedGeneration', nullableGeneration(spec.requestedGeneration));
    immutable(operation, 'requestedOrderingGeneration', nullableGeneration(
      spec.requestedOrderingGeneration
    ));
    immutable(operation, 'startedAt', now);
    immutable(operation, 'deadlineKey', 'history:' + requestId);
    operation.status = 'pending';
    operation.completedAt = null;
    operation.terminalReason = null;

    state.requestsById.set(requestId, operation);
    state.activeRequestByLane[lane] = requestId;
    pruneHistoryOperations(state);
    return { operation: operation, superseded: superseded };
  }

  function responseField(reply, directName, nestedName) {
    if (Object.prototype.hasOwnProperty.call(reply, directName)) return reply[directName];
    if (reply.request && Object.prototype.hasOwnProperty.call(reply.request, nestedName || directName)) {
      return reply.request[nestedName || directName];
    }
    return undefined;
  }

  function mismatch(left, right) {
    return String(left == null ? '' : left) !== String(right == null ? '' : right);
  }

  function rejected(reason, operation) {
    return { accepted: false, reason: reason, legacy: false, operation: operation || null };
  }

  function admitHistoryReply(state, reply, transport) {
    reply = reply || {};
    if (!state) return rejected('registry_missing');
    var requestId = finiteNonNegative(reply.historyRequestId);
    if (!requestId) return rejected('request_id_missing');
    var operation = state.requestsById.get(requestId);
    if (!operation) return rejected('request_unknown');
    if (operation.status !== 'pending') {
      if (operation.status === 'superseded') return rejected('request_superseded', operation);
      if (operation.status === 'succeeded') return rejected('request_duplicate', operation);
      return rejected('request_terminal', operation);
    }
    if (state.activeRequestByLane[operation.lane] !== requestId) {
      return rejected('lane_not_owned', operation);
    }
    if (operation.cycleId !== state.currentCycleId) return rejected('cycle_stale', operation);
    if (transport !== undefined && transport !== operation.transport) {
      return rejected('transport_mismatch', operation);
    }
    if (Object.prototype.hasOwnProperty.call(reply, 'historyControllerInstanceId')) {
      var replyControllerInstanceId = reply.historyControllerInstanceId;
      if (!knownControllerInstanceId(operation.controllerInstanceId)
          || !knownControllerInstanceId(replyControllerInstanceId)
          || replyControllerInstanceId !== operation.controllerInstanceId) {
        return rejected('controller_instance_mismatch', operation);
      }
    }
    var sessionId = reply.sessionId == null ? reply.id : reply.sessionId;
    if (sessionId != null && mismatch(sessionId, operation.sessionId)) {
      return rejected('session_mismatch', operation);
    }
    var timelineIdentity = reply.timeline && reply.timeline.identity != null
      ? reply.timeline.identity : reply.timelineIdentity;
    if (operation.timelineIdentity != null && timelineIdentity != null
        && mismatch(timelineIdentity, operation.timelineIdentity)) {
      return rejected('timeline_mismatch', operation);
    }

    var version = finiteNonNegative(reply.historyContractVersion);
    var isV3 = version >= HISTORY_CONTRACT_VERSION;
    var mode = responseField(reply, 'historyMode', 'mode');
    if (mode === undefined) mode = reply.mode;
    var cursor = responseField(reply, 'requestedCursor');
    var generation = responseField(reply, 'requestedGeneration');
    var orderingGeneration = responseField(reply, 'requestedOrderingGeneration');
    var cycleId = responseField(reply, 'historyCycleId');

    if (isV3) {
      if (version !== operation.contractVersion) return rejected('contract_version_mismatch', operation);
      if (cycleId === undefined || finiteNonNegative(cycleId) !== operation.cycleId) {
        return rejected('cycle_mismatch', operation);
      }
      if (mode === undefined || mismatch(mode, operation.mode)) return rejected('mode_mismatch', operation);
      if (cursor === undefined || mismatch(cursor, operation.cursor)) return rejected('cursor_mismatch', operation);
      if (generation === undefined || mismatch(generation, operation.requestedGeneration)) {
        return rejected('generation_mismatch', operation);
      }
      if (orderingGeneration === undefined
          || mismatch(orderingGeneration, operation.requestedOrderingGeneration)) {
        return rejected('ordering_generation_mismatch', operation);
      }
    } else {
      if (mode !== undefined && mismatch(mode, operation.mode)) return rejected('mode_mismatch', operation);
      if (cursor !== undefined && mismatch(cursor, operation.cursor)) return rejected('cursor_mismatch', operation);
      if (generation !== undefined && mismatch(generation, operation.requestedGeneration)) {
        return rejected('generation_mismatch', operation);
      }
      if (orderingGeneration !== undefined
          && mismatch(orderingGeneration, operation.requestedOrderingGeneration)) {
        return rejected('ordering_generation_mismatch', operation);
      }
      if (finiteNonNegative(cycleId) > 0 && finiteNonNegative(cycleId) !== operation.cycleId) {
        return rejected('cycle_mismatch', operation);
      }
    }
    return { accepted: true, reason: isV3 ? 'accepted' : 'legacy_contract', legacy: !isV3, operation: operation };
  }

  function pendingHistoryOperations(state) {
    if (!state) return [];
    return Array.from(state.requestsById.values()).filter(function(operation) {
      return operation.status === 'pending';
    });
  }

  function clearHistoryRegistry(state) {
    if (!state) return;
    state.requestsById.clear();
    state.activeRequestByLane.history = null;
    state.activeRequestByLane.older = null;
    state.activeRequestByLane.newer = null;
  }

  function createRepairRegistryState(options) {
    options = options || {};
    return {
      requestSeq: finiteNonNegative(options.requestSeq),
      activeRequestId: null,
      requestsById: new Map(),
      terminalRetention: Math.max(0, finiteNonNegative(
        options.terminalRetention == null ? DEFAULT_TERMINAL_RETENTION : options.terminalRetention
      )),
    };
  }

  function pruneRepairOperations(state) {
    var terminal = Array.from(state.requestsById.values()).filter(function(operation) {
      return operation.status !== 'pending';
    }).sort(function(left, right) {
      return finiteNonNegative(left.completedAt) - finiteNonNegative(right.completedAt)
        || left.requestId - right.requestId;
    });
    while (terminal.length > state.terminalRetention) {
      state.requestsById.delete(terminal.shift().requestId);
    }
  }

  function completeRepairOperation(state, requestId, status, reason, completedAt) {
    if (!state) return false;
    requestId = finiteNonNegative(requestId);
    var operation = state.requestsById.get(requestId);
    status = enumValue(status, TERMINAL_STATUSES, 'failed');
    if (!operation || operation.status !== 'pending') return false;
    operation.status = status;
    operation.completedAt = finiteNonNegative(completedAt || Date.now());
    operation.terminalReason = reason == null ? null : String(reason);
    if (state.activeRequestId === requestId) state.activeRequestId = null;
    pruneRepairOperations(state);
    return true;
  }

  function registerRepairOperation(state, spec) {
    if (!state) throw new TypeError('repair registry state is required');
    spec = spec || {};
    var now = finiteNonNegative(spec.startedAt || Date.now());
    if (state.activeRequestId) {
      completeRepairOperation(state, state.activeRequestId, 'superseded', 'new_repair_owner', now);
    }
    state.requestSeq += 1;
    var operation = {};
    immutable(operation, 'requestId', state.requestSeq);
    immutable(operation, 'sessionId', String(spec.sessionId || ''));
    immutable(operation, 'requestedGeneration', finiteNonNegative(spec.requestedGeneration));
    immutable(operation, 'startedAt', now);
    immutable(operation, 'deadlineKey', 'history-reproject:' + state.requestSeq);
    operation.status = 'pending';
    operation.completedAt = null;
    operation.terminalReason = null;
    state.requestsById.set(operation.requestId, operation);
    state.activeRequestId = operation.requestId;
    pruneRepairOperations(state);
    return operation;
  }

  function admitRepairReply(state, reply) {
    reply = reply || {};
    if (!state) return rejected('repair_registry_missing');
    var requestId = finiteNonNegative(reply.requestId);
    if (!requestId) return rejected('repair_request_id_missing');
    var operation = state.requestsById.get(requestId);
    if (!operation) return rejected('repair_request_unknown');
    if (operation.status !== 'pending') {
      return rejected(operation.status === 'superseded'
        ? 'repair_request_superseded' : 'repair_request_terminal', operation);
    }
    if (state.activeRequestId !== requestId) return rejected('repair_request_not_active', operation);
    return { accepted: true, reason: 'accepted', legacy: false, operation: operation };
  }

  return {
    HISTORY_CONTRACT_VERSION: HISTORY_CONTRACT_VERSION,
    createHistoryRegistryState: createHistoryRegistryState,
    registerHistoryOperation: registerHistoryOperation,
    beginHistoryCycle: beginHistoryCycle,
    admitHistoryReply: admitHistoryReply,
    transitionHistoryOperation: transitionHistoryOperation,
    snapshotHistoryOperation: snapshotHistoryOperation,
    pendingHistoryOperations: pendingHistoryOperations,
    clearHistoryRegistry: clearHistoryRegistry,
    createRepairRegistryState: createRepairRegistryState,
    registerRepairOperation: registerRepairOperation,
    admitRepairReply: admitRepairReply,
    completeRepairOperation: completeRepairOperation,
  };
});

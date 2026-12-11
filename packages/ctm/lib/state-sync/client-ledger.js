'use strict';

function number(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0;
}

function firstMissingBoundary(row) {
  if (row.deliveredSeq > row.receivedSeq) return 'terminal_delivery_gap';
  if (row.receivedSeq > row.applyStartedSeq) return 'terminal_apply_gap';
  if (row.applyStartedSeq > row.appliedSeq) return 'terminal_apply_gap';
  if (row.appliedSeq > row.ackSentSeq) return 'terminal_ack_send_gap';
  if (row.ackSentSeq > row.ackReceivedSeq) return 'terminal_ack_gap';
  return '';
}

function createClientStateSyncLedger(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const limit = Math.max(1, number(options.limit) || 500);
  const rows = new Map();
  let causalityRepairs = 0;

  function key(event) {
    return `${event.clientId || ''}:${number(event.socketGeneration)}:${event.sessionId || ''}`;
  }

  function rowFor(event) {
    const id = key(event);
    let row = rows.get(id);
    if (!row) {
      row = {
        clientId: String(event.clientId || ''),
        socketGeneration: number(event.socketGeneration),
        sessionId: String(event.sessionId || ''),
        deliveredSeq: 0,
        receivedSeq: 0,
        applyStartedSeq: 0,
        appliedSeq: 0,
        renderedSeq: 0,
        paintedSeq: 0,
        ackSentSeq: 0,
        ackReceivedSeq: 0,
        receiptSeq: 0,
        receiptDisposition: '',
        receiptCounters: Object.create(null),
        bufferedAmount: 0,
        queuedBytes: 0,
        queueDepth: 0,
        outstandingBytes: 0,
        reservedInteractiveBytes: 0,
        frameKind: '',
        frameBytes: 0,
        activeLoafMs: 0,
        appliedRevision: 0,
        inFlight: new Map(),
        lastReceivedAt: 0,
        lastAppliedAt: 0,
        visibility: 'unknown',
        focused: false,
        fenced: false,
        // The client apply
        // supervisor's own snapshot() and its last rejected disposition, mirrored from the
        // sanitized health-beat row (lib/client-health-ingest.js's sanitizeStateSync).
        applySupervisor: null,
        lastRejectDisposition: '',
        causalityRepairs: 0,
        causalityRepairSources: Object.create(null),
        inferred: false,
        inferredFields: [],
        updatedAt: now(),
      };
      rows.set(id, row);
      if (rows.size > limit) rows.delete(rows.keys().next().value);
    }
    return row;
  }

  // Renamed from `normalizeCausality`
  // -- this function does not "normalize" a fact, it INFERS one that was never observed (no
  // Math.max merge of seqs may repair a decision). It remains harmless diagnostics/dashboard
  // plumbing (no behavioural consumer reads its output), but must now say so on the row:
  // `row.inferred = true` and `row.inferredFields` name exactly what was inferred, same arithmetic
  // as before.
  function inferProgress(row, source) {
    if (!row) return null;
    const before = {
      deliveredSeq: row.deliveredSeq,
      receivedSeq: row.receivedSeq,
      applyStartedSeq: row.applyStartedSeq,
      appliedSeq: row.appliedSeq,
      renderedSeq: row.renderedSeq,
      ackSentSeq: row.ackSentSeq,
    };
    const ackReceived = number(row.ackReceivedSeq);
    row.ackSentSeq = Math.max(number(row.ackSentSeq), ackReceived);
    const applied = Math.max(number(row.appliedSeq), number(row.renderedSeq), row.ackSentSeq);
    row.appliedSeq = applied;
    row.renderedSeq = applied;
    row.applyStartedSeq = Math.max(number(row.applyStartedSeq), applied);
    row.receivedSeq = Math.max(number(row.receivedSeq), row.applyStartedSeq);
    row.deliveredSeq = Math.max(number(row.deliveredSeq), row.receivedSeq);
    const repaired = Object.keys(before).filter(field => before[field] !== row[field]);
    if (repaired.length > 0) {
      causalityRepairs += 1;
      row.causalityRepairs += 1;
      row.inferred = true;
      row.inferredFields = repaired;
      const repairSource = String(source || 'unknown').slice(0, 32);
      row.causalityRepairSources[repairSource] = number(row.causalityRepairSources[repairSource]) + 1;
    }
    return row;
  }

  function update(event, fields) {
    if (!event?.clientId || !event?.sessionId) return null;
    const row = rowFor(event);
    for (const [field, value] of Object.entries(fields)) {
      row[field] = [
        'bufferedAmount', 'queuedBytes', 'queueDepth', 'outstandingBytes',
        'reservedInteractiveBytes', 'activeLoafMs',
      ].includes(field)
        ? number(value)
        : Math.max(row[field] || 0, number(value));
    }
    row.updatedAt = now();
    return row;
  }

  function noteDelivered(event) {
    const row = update(event, {
      deliveredSeq: event.seq,
      bufferedAmount: event.bufferedAmount,
      frameBytes: event.frameBytes,
    });
    if (row && event.frameKind) row.frameKind = String(event.frameKind).slice(0, 64);
    if (row) {
      row.inFlight.set(number(event.seq), {
        seq: number(event.seq),
        gridRevision: number(event.gridRevision),
        bytes: number(event.frameBytes),
        kind: String(event.frameKind || '').slice(0, 64),
        sentAt: now(),
      });
      while (row.inFlight.size > 8) row.inFlight.delete(row.inFlight.keys().next().value);
    }
    return row;
  }

  function noteReceived(event) {
    const row = update(event, {
      receivedSeq: event.seq,
      queuedBytes: event.queuedBytes,
      queueDepth: event.queueDepth,
      outstandingBytes: event.outstandingBytes,
      reservedInteractiveBytes: event.reservedInteractiveBytes,
    });
    if (row) row.lastReceivedAt = now();
    return row;
  }

  function noteApplyStarted(event) {
    return update(event, { applyStartedSeq: event.seq });
  }

  function noteApplied(event) {
    const row = update(event, { appliedSeq: event.seq, renderedSeq: event.seq });
    if (row) {
      row.appliedRevision = Math.max(row.appliedRevision, number(event.gridRevision));
      row.lastAppliedAt = now();
      for (const seq of row.inFlight.keys()) if (seq <= number(event.seq)) row.inFlight.delete(seq);
    }
    return row;
  }

  function noteSubscription(event) {
    if (!event?.clientId || !event?.sessionId) return null;
    const row = rowFor(event);
    if (event.visibility) row.visibility = String(event.visibility).slice(0, 24);
    if (Object.hasOwn(event, 'focused')) row.focused = event.focused === true;
    if (Object.hasOwn(event, 'fenced')) row.fenced = event.fenced === true;
    row.updatedAt = now();
    return row;
  }

  function notePainted(event) {
    return update(event, { paintedSeq: event.seq, activeLoafMs: event.activeLoafMs });
  }

  function noteAckReceived(event) {
    const row = update(event, { ackReceivedSeq: event.seq });
    if (!row) return null;
    inferProgress(row, 'ack');
    row.appliedRevision = Math.max(row.appliedRevision, number(event.gridRevision));
    row.lastReceivedAt = now();
    row.lastAppliedAt = now();
    for (const seq of row.inFlight.keys()) if (seq <= number(event.seq)) row.inFlight.delete(seq);
    return row;
  }

  function noteReceipt(event) {
    if (!event?.clientId || !event?.sessionId) return null;
    const row = rowFor(event);
    row.receiptSeq = Math.max(row.receiptSeq || 0, number(event.seq));
    row.receiptDisposition = String(event.disposition || '').slice(0, 64);
    row.receiptCounters[row.receiptDisposition] =
      number(row.receiptCounters[row.receiptDisposition]) + 1;
    row.updatedAt = now();
    return row;
  }

  function mergeClientSnapshot(event) {
    const row = update(event, {
      deliveredSeq: event.deliveredSeq,
      receivedSeq: event.receivedSeq,
      applyStartedSeq: event.applyStartedSeq,
      appliedSeq: event.appliedSeq ?? event.renderedSeq,
      renderedSeq: event.renderedSeq,
      paintedSeq: event.paintedSeq,
      ackSentSeq: event.ackSentSeq,
      ackReceivedSeq: event.ackReceivedSeq,
      bufferedAmount: event.bufferedAmount,
      queuedBytes: event.queuedBytes,
      queueDepth: event.queueDepth,
      outstandingBytes: event.outstandingBytes,
      reservedInteractiveBytes: event.reservedInteractiveBytes,
      activeLoafMs: event.activeLoafMs,
    });
    if (row && event.receiptCounters && typeof event.receiptCounters === 'object') {
      for (const [disposition, count] of Object.entries(event.receiptCounters).slice(0, 8)) {
        row.receiptCounters[String(disposition).slice(0, 64)] =
          Math.max(number(row.receiptCounters[disposition]), number(count));
      }
    }
    // Mirrored verbatim -- the beat's own sanitizer already bounds these
    // (lib/client-health-ingest.js sanitizeApplySupervisor / identifier), so the ledger just
    // stores the latest value rather than re-validating a second time.
    if (row && event.applySupervisor && typeof event.applySupervisor === 'object') {
      row.applySupervisor = { ...event.applySupervisor };
    } else if (row && event.applySupervisor === null) {
      row.applySupervisor = null;
    }
    if (row && typeof event.lastRejectDisposition === 'string') {
      row.lastRejectDisposition = event.lastRejectDisposition.slice(0, 64);
    }
    inferProgress(row, 'snapshot');
    return row;
  }

  function snapshotForClient(clientId, socketGeneration) {
    const sessions = [];
    for (const row of rows.values()) {
      if (row.clientId !== String(clientId || '') || row.socketGeneration !== number(socketGeneration)) continue;
      sessions.push(materialize(row));
    }
    return { clientId: String(clientId || ''), socketGeneration: number(socketGeneration), sessions };
  }

  // `clientId` is now REQUIRED. A
  // session-wide "newest row" mixed rows across viewers and was not a fact about any one of
  // them; every caller must name whose row it wants.
  function latestForSession(sessionId, clientId) {
    const targetClientId = String(clientId || '');
    if (!targetClientId) {
      throw new TypeError('latestForSession requires a non-empty clientId');
    }
    let latest = null;
    for (const row of rows.values()) {
      if (row.sessionId !== String(sessionId || '')) continue;
      if (row.clientId !== targetClientId) continue;
      if (!latest || row.updatedAt > latest.updatedAt) latest = row;
    }
    return latest ? materialize(latest) : null;
  }

  // Read-only lookup of the send time this ledger recorded for ONE in-flight seq, so main
  // can measure the frame's main-side round trip before noteAckReceived forgets the entry. Never
  // creates a row: an unknown delivery or seq is 0 (no evidence).
  function sentAtFor(event) {
    const row = rows.get(key(event || {}));
    if (!row) return 0;
    const entry = row.inFlight.get(number((event || {}).seq));
    return entry ? number(entry.sentAt) : 0;
  }

  function materialize(row) {
    return {
      ...row,
      inFlight: Array.from(row.inFlight.values(), value => ({ ...value })),
      firstMissingBoundary: firstMissingBoundary(row),
    };
  }

  function clearClientSession(clientId, socketGeneration, sessionId) {
    return rows.delete(key({ clientId, socketGeneration, sessionId }));
  }

  function clearSession(sessionId) {
    const target = String(sessionId || '');
    if (!target) return 0;
    let cleared = 0;
    for (const [rowKey, row] of rows) {
      if (row.sessionId !== target) continue;
      rows.delete(rowKey);
      cleared += 1;
    }
    return cleared;
  }

  function clearClient(clientId, socketGeneration) {
    const targetClientId = String(clientId || '');
    const targetGeneration = number(socketGeneration);
    let cleared = 0;
    for (const [rowKey, row] of rows) {
      if (row.clientId !== targetClientId || row.socketGeneration !== targetGeneration) continue;
      rows.delete(rowKey);
      cleared += 1;
    }
    return cleared;
  }

  return {
    noteDelivered,
    noteSubscription,
    noteReceived,
    noteApplyStarted,
    noteApplied,
    notePainted,
    noteAckReceived,
    sentAtFor,
    noteReceipt,
    mergeClientSnapshot,
    snapshotForClient,
    latestForSession,
    clearClientSession,
    clearClient,
    clearSession,
    stats: () => ({ rows: rows.size, causalityRepairs }),
    snapshot: () => Array.from(rows.values(), materialize),
  };
}

module.exports = { createClientStateSyncLedger, firstMissingBoundary };

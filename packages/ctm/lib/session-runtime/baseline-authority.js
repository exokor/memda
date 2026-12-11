'use strict';

const crypto = require('node:crypto');
const { deepFreeze, viewerKey } = require('./aggregate-state');

function text(value, maxLength = 256) {
  return String(value || '').slice(0, maxLength);
}

function integer(value, min = 0) {
  const normalized = Math.floor(Number(value));
  return Number.isSafeInteger(normalized) && normalized >= min ? normalized : min - 1;
}

function sameHistoryIdentity(a, b) {
  return !!a && !!b
    && a.transcriptHwm === b.transcriptHwm
    && a.lineage === b.lineage;
}

function offerToken(event) {
  return crypto.createHash('sha256').update(JSON.stringify([
    'baseline-v1',
    event.sessionId,
    viewerKey(event.clientId, event.socketGeneration),
    event.ownerGeneration,
    event.epoch,
    event.previousHistoryGeneration,
    event.historyGeneration,
    event.processGeneration,
    event.transcriptHwm,
    event.lineage,
    event.seedId,
    event.prefixFp,
    event.cols,
    event.rowHwm,
    event.sourceRowHwm,
    event.disposition,
  ])).digest('hex').slice(0, 32);
}

function createSessionBaselineAuthority({ registry } = {}) {
  if (!registry
      || typeof registry.dispatchSync !== 'function'
      || typeof registry.preview !== 'function'
      || typeof registry.snapshot !== 'function') {
    throw new Error('SessionBaselineAuthority requires a synchronous runtime registry');
  }
  let observations = 0;
  let prepared = 0;
  let offered = 0;
  let accepted = 0;
  let retries = 0;
  let rejected = 0;

  function dispatch(sessionId, event) {
    observations += 1;
    const receipt = registry.dispatchSync(String(sessionId || ''), event);
    if (receipt?.status === 'rejected') rejected += 1;
    return receipt;
  }

  function begin(input = {}) {
    return dispatch(input.sessionId, {
      type: 'activation-started',
      clientId: text(input.client?.clientId, 128),
      socketGeneration: integer(input.client?.socketGeneration, 1),
      ownerGeneration: integer(input.ownerGeneration, 1),
      epoch: integer(input.epoch, 1),
    });
  }

  function prepareOffer(input = {}) {
    const sessionId = text(input.sessionId);
    const state = registry.snapshot(sessionId);
    const identity = {
      transcriptHwm: text(input.transcriptHwm),
      lineage: text(input.lineage),
    };
    const sameHistory = sameHistoryIdentity(state?.history?.identity, identity);
    const previousHistoryGeneration = integer(state?.history?.generation);
    const event = {
      type: 'baseline-offered',
      sessionId,
      clientId: text(input.client?.clientId, 128),
      socketGeneration: integer(input.client?.socketGeneration, 1),
      ownerGeneration: integer(input.ownerGeneration, 1),
      epoch: integer(input.epoch, 1),
      previousHistoryGeneration,
      historyGeneration: sameHistory
        ? previousHistoryGeneration
        : previousHistoryGeneration + 1,
      processGeneration: integer(input.processGeneration),
      transcriptHwm: identity.transcriptHwm,
      lineage: identity.lineage,
      seedId: text(input.seedId),
      prefixFp: text(input.prefixFp),
      cols: integer(input.cols, 1),
      rowHwm: integer(input.rowHwm),
      sourceRowHwm: integer(input.sourceRowHwm),
      disposition: text(input.disposition, 16),
      receiptToken: '',
    };
    event.receiptToken = offerToken(event);
    const preview = registry.preview(sessionId, event);
    if (preview.status === 'rejected') {
      rejected += 1;
      return deepFreeze({
        status: 'rejected',
        violations: [...preview.violations],
      });
    }
    prepared += 1;
    return deepFreeze(event);
  }

  function commitOffer(preparedOffer) {
    if (!preparedOffer || preparedOffer.type !== 'baseline-offered') {
      rejected += 1;
      return deepFreeze({
        status: 'rejected',
        violations: [{ code: 'invalid-prepared-baseline', eventType: 'baseline-offered' }],
      });
    }
    if (preparedOffer.receiptToken !== offerToken(preparedOffer)) {
      rejected += 1;
      return deepFreeze({
        status: 'rejected',
        violations: [{ code: 'baseline-receipt-token-mismatch', eventType: 'baseline-offered' }],
      });
    }
    const receipt = dispatch(preparedOffer.sessionId, { ...preparedOffer });
    if (receipt.status !== 'rejected') offered += 1;
    return receipt;
  }

  function offer(input) {
    const next = prepareOffer(input);
    if (next.status === 'rejected') return next;
    const receipt = commitOffer(next);
    return deepFreeze({ ...receipt, offer: next });
  }

  function accept(input = {}) {
    const receipt = dispatch(input.sessionId, {
      type: 'baseline-accepted',
      clientId: text(input.client?.clientId, 128),
      socketGeneration: integer(input.client?.socketGeneration, 1),
      ownerGeneration: integer(input.ownerGeneration, 1),
      epoch: integer(input.epoch, 1),
      receiptToken: text(input.receiptToken, 64),
      decision: text(input.decision, 32),
    });
    if (receipt.status !== 'rejected') accepted += 1;
    return receipt;
  }

  function requestRetry(input = {}) {
    const receipt = dispatch(input.sessionId, {
      type: 'baseline-retry-requested',
      clientId: text(input.client?.clientId, 128),
      socketGeneration: integer(input.client?.socketGeneration, 1),
      ownerGeneration: integer(input.ownerGeneration, 1),
      epoch: integer(input.epoch, 1),
      receiptToken: text(input.receiptToken, 64),
      reason: text(input.reason, 80),
    });
    if (receipt.status !== 'rejected') retries += 1;
    return receipt;
  }

  function activation(sessionId, client) {
    const row = registry.snapshot(String(sessionId || ''))
      ?.viewers?.[String(client?.clientId || '')] || null;
    if (!row || row.socketGeneration !== Number(client?.socketGeneration || 0)) return null;
    return row.activation;
  }

  function current(sessionId, client) {
    return activation(sessionId, client)?.baseline || null;
  }

  function receiptToken(sessionId, client) {
    return String(current(sessionId, client)?.receiptToken || '');
  }

  function status() {
    return deepFreeze({
      schemaVersion: 1,
      authority: 'aggregate',
      observations,
      prepared,
      offered,
      accepted,
      retries,
      rejected,
    });
  }

  function diagnostics(sessionId) {
    const runtime = typeof registry.diagnostics === 'function'
      ? registry.diagnostics(sessionId)
      : { registry: {}, projection: null };
    return deepFreeze({ ...runtime, baselineAuthority: status() });
  }

  return Object.freeze({
    accept,
    activation,
    begin,
    commitOffer,
    current,
    diagnostics,
    offer,
    prepareOffer,
    receiptToken,
    requestRetry,
    status,
  });
}

module.exports = {
  createSessionBaselineAuthority,
  offerToken,
};

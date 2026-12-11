'use strict';

(function initTerminalGeometryClaim(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TerminalGeometryClaim = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildTerminalGeometryClaim() {
  const MAX_GRID = 1000;
  // 'selection' is the re-arbitration claim _afterWarmSessionSelectionPaint sends when
  // a tab switch lands on a session still latched read-only from a stale generation.
  const INTENTS = new Set(['reconnect', 'activation', 'pointer', 'keyboard', 'split-focus', 'revalidate', 'selection']);

  function positiveInteger(value, max = Number.MAX_SAFE_INTEGER) {
    return Number.isSafeInteger(value) && value > 0 && value <= max ? value : 0;
  }

  function createMeasurementLedger(initial = {}) {
    let socketGeneration = positiveInteger(initial.socketGeneration);
    let nextMeasurementId = 0;
    let proof = null;
    // Where the current proof came
    // from -- '' = no proof, 'fit' = this pane's own fit, 'adopted' = a grid the box sent. A proof
    // this pane's own fit produced outranks a grid the box sent, so recordAdopted must not replace it.
    // Internal only: buildGeometryClaim still stamps every proof with source 'fit'.
    let proofOrigin = '';

    function beginSocket(nextGeneration) {
      const next = positiveInteger(nextGeneration);
      if (!next || next === socketGeneration) return false;
      socketGeneration = next;
      nextMeasurementId = 0;
      proof = null;
      proofOrigin = '';
      return true;
    }

    function invalidate() {
      const changed = proof !== null;
      proof = null;
      proofOrigin = '';
      return changed;
    }

    // The server's identity echo (hello / manifest-ack statuses / any refusal's
    // teach fields) survives a socket-generation bump even though beginSocket() above zeroes
    // nextMeasurementId on that same bump. Two cases:
    //   - taught socketGeneration is strictly NEWER than ours (generations are monotonic,
    //     lib/socket-generation.js): adopt it immediately (so the upcoming beginSocket(nextGen)
    //     call becomes a no-op) and seed nextMeasurementId directly from the taught lease id --
    //     this is the fix for a client restarting at 1 while the server lease already holds 2.
    //   - taught socketGeneration matches ours, OR is OLDER (a late ack from a dead socket --
    //     its generation must never drag the ledger backwards): only ever raise
    //     nextMeasurementId, never lower it, never move socketGeneration back.
    function seedMeasurementLedger(input = {}) {
      const taught = Math.max(0, Number(input.leaseMeasurementId) || 0);
      const taughtGeneration = positiveInteger(input.socketGeneration);
      if (taughtGeneration && taughtGeneration > socketGeneration) {
        socketGeneration = taughtGeneration;
        proof = null;
        proofOrigin = '';
        nextMeasurementId = taught;
        return true;
      }
      if (taught <= nextMeasurementId) return false;
      nextMeasurementId = taught;
      return true;
    }

    function contextMatches(input, candidate) {
      if (!candidate || input?.visible !== true) return false;
      return positiveInteger(input.socketGeneration) === candidate.socketGeneration
        && positiveInteger(input.layoutEpoch) === candidate.layoutEpoch
        && positiveInteger(input.visibilityEpoch) === candidate.visibilityEpoch
        && positiveInteger(input.termCols, MAX_GRID) === candidate.cols
        && positiveInteger(input.termRows, MAX_GRID) === candidate.rows;
    }

    function recordFit(input = {}) {
      const inputSocketGeneration = positiveInteger(input.socketGeneration);
      const layoutEpoch = positiveInteger(input.layoutEpoch);
      const visibilityEpoch = positiveInteger(input.visibilityEpoch);
      const cols = positiveInteger(input.cols, MAX_GRID);
      const rows = positiveInteger(input.rows, MAX_GRID);
      const termCols = positiveInteger(input.termCols, MAX_GRID);
      const termRows = positiveInteger(input.termRows, MAX_GRID);
      const containerWidth = Number(input.containerWidth);
      const containerHeight = Number(input.containerHeight);
      if (!socketGeneration || inputSocketGeneration !== socketGeneration
          || input.visible !== true || !layoutEpoch || !visibilityEpoch
          || !(containerWidth > 0) || !(containerHeight > 0)
          || !cols || !rows || cols !== termCols || rows !== termRows) {
        return null;
      }
      // Both remaining paths return a proof this pane's own fit produced: a minted one, or an
      // existing one whose tuple this fit just confirmed. Either way the proof is fit-origin, so an
      // adopted grid may not replace it. Failing closed above must not stamp an origin.
      proofOrigin = 'fit';
      if (proof
          && proof.socketGeneration === inputSocketGeneration
          && proof.layoutEpoch === layoutEpoch
          && proof.visibilityEpoch === visibilityEpoch
          && proof.cols === cols
          && proof.rows === rows) {
        return proof;
      }
      proof = Object.freeze({
        schemaVersion: 2,
        measurementId: ++nextMeasurementId,
        socketGeneration,
        layoutEpoch,
        visibilityEpoch,
        cols,
        rows,
        source: 'fit',
      });
      return proof;
    }

    // The chokepoint for a grid the BOX sent -- a frame-v2
    // keyframe surface or an activation grid. It may resize xterm (display truth) but it is not
    // this pane's opinion. Once this socket's ledger holds a fit-origin proof, the adopted grid
    // returns that proof unchanged: same object, same measurementId, so runtime-18.js sees
    // measurementChanged === false and sends no terminal-geometry-claim-v2. Minting that claim
    // here is what superseded the viewer's own pending fit claim and flipped the PTY back and forth
    // repeatedly. With no fit-origin proof this is a bootstrap: the adopted grid records a
    // measurement exactly as before, so a cold viewer still registers and claims.
    function recordAdopted(input = {}) {
      const gen = positiveInteger(input.socketGeneration);
      if (proof && proofOrigin === 'fit' && proof.socketGeneration === gen) return proof;
      const before = proof;
      const beforeOrigin = proofOrigin;
      const next = recordFit(input);
      // recordFit stamps 'fit'; an adoption keeps the prior origin when it re-confirms the same proof.
      proofOrigin = next && proof !== before ? 'adopted' : beforeOrigin;
      return next;
    }

    function current(input = {}) {
      return contextMatches(input, proof) ? proof : null;
    }

    return Object.freeze({ beginSocket, invalidate, seedMeasurementLedger, recordFit, recordAdopted, current });
  }

  function validMeasurement(measurement) {
    return !!measurement
      && measurement.schemaVersion === 2
      && positiveInteger(measurement.measurementId) > 0
      && positiveInteger(measurement.socketGeneration) > 0
      && positiveInteger(measurement.layoutEpoch) > 0
      && positiveInteger(measurement.visibilityEpoch) > 0
      && positiveInteger(measurement.cols, MAX_GRID) > 0
      && positiveInteger(measurement.rows, MAX_GRID) > 0
      && measurement.source === 'fit';
  }

  function buildGeometryClaim(input = {}) {
    const id = typeof input.sessionId === 'string' ? input.sessionId.trim().slice(0, 128) : '';
    const intent = typeof input.intent === 'string' ? input.intent : '';
    const measurement = input.measurement;
    if (!id || !INTENTS.has(intent) || !validMeasurement(measurement)) return null;
    const expectedOwnerGeneration = Number.isSafeInteger(input.expectedOwnerGeneration)
      && input.expectedOwnerGeneration >= 0 ? input.expectedOwnerGeneration : 0;
    return Object.freeze({
      type: 'terminal-geometry-claim-v2',
      id,
      socketGeneration: measurement.socketGeneration,
      intent,
      measurement,
      expectedOwnerGeneration,
    });
  }

  function activationTupleMatches(input = {}) {
    const measurement = input.measurement;
    const message = input.message;
    if (!validMeasurement(measurement) || !message || message.geometryProtocolVersion !== 2) return false;
    const grid = message.grid && typeof message.grid === 'object'
      ? message.grid
      : { cols: message.cols, rows: message.rows };
    return positiveInteger(message.socketGeneration) === measurement.socketGeneration
      && positiveInteger(message.ownerGeneration) === positiveInteger(input.ownerGeneration)
      && positiveInteger(message.measurementId) === measurement.measurementId
      && positiveInteger(message.layoutEpoch) === measurement.layoutEpoch
      && positiveInteger(grid.cols, MAX_GRID) === measurement.cols
      && positiveInteger(grid.rows, MAX_GRID) === measurement.rows;
  }

  return Object.freeze({
    activationTupleMatches,
    createMeasurementLedger,
    buildGeometryClaim,
    validMeasurement,
  });
});

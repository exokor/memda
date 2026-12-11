(function(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.SessionGeometryRuntime = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function() {
  'use strict';

  const grid = value => ({
    cols: Math.max(0, Number(value?.cols) || 0),
    rows: Math.max(0, Number(value?.rows) || 0),
  });

  function createSessionGeometryRuntime({ socketGeneration = 0 } = {}) {
    let state = {
      access: 'owner', socketGeneration: Math.max(0, Number(socketGeneration) || 0),
      ownerGeneration: 0, committedGrid: grid(), measurement: null, acceptedMeasurement: null,
      pending: false, queued: false, correctionFence: 0, stabilizer: null,
    };
    const snapshot = () => ({
      ...state, committedGrid: { ...state.committedGrid },
      measurement: state.measurement ? { ...state.measurement } : null,
      acceptedMeasurement: state.acceptedMeasurement ? { ...state.acceptedMeasurement } : null,
    });
    return Object.freeze({
      snapshot,
      setViewerRole(role) { state.access = role === 'secondary' ? 'read-only' : 'owner'; return snapshot(); },
      setAccess(access) {
        state.access = access === 'read-only' ? 'read-only' : (access === 'pending' ? 'pending' : 'owner');
        return snapshot();
      },
      setLease(lease = {}) {
        const socketGeneration = Math.max(0, Number(lease.socketGeneration) || state.socketGeneration);
        if (socketGeneration < state.socketGeneration) return snapshot();
        if (socketGeneration > state.socketGeneration) this.resetSocket(socketGeneration);
        state.ownerGeneration = Math.max(0, Number(lease.ownerGeneration) || 0);
        state.socketGeneration = socketGeneration;
        state.committedGrid = grid(lease.committedGrid);
        return snapshot();
      },
      setMeasurement(measurement) {
        const socketGeneration = Math.max(0, Number(measurement?.socketGeneration) || state.socketGeneration);
        if (socketGeneration < state.socketGeneration) return snapshot();
        if (socketGeneration > state.socketGeneration) this.resetSocket(socketGeneration);
        state.measurement = measurement ? { ...measurement, socketGeneration } : null;
        return snapshot();
      },
      // The latest measurement is refreshed on every resize decision. Only a
      // correlated accepted claim ACK may authorize it to resize the PTY.
      setAcceptedMeasurement(acceptance) {
        const socketGeneration = Math.max(0, Number(acceptance?.socketGeneration) || state.socketGeneration);
        if (socketGeneration < state.socketGeneration) return snapshot();
        if (socketGeneration > state.socketGeneration) this.resetSocket(socketGeneration);
        const measurementId = Math.max(0, Number(acceptance?.measurementId) || 0);
        const ownerGeneration = Math.max(0, Number(acceptance?.ownerGeneration) || 0);
        state.acceptedMeasurement = measurementId > 0 && ownerGeneration > 0
          ? { socketGeneration, measurementId, ownerGeneration, cols: Math.max(0, Number(acceptance?.cols) || 0), rows: Math.max(0, Number(acceptance?.rows) || 0) }
          : null;
        return snapshot();
      },
      setOwnerGeneration(ownerGeneration) {
        state.ownerGeneration = Math.max(0, Number(ownerGeneration) || 0);
        return snapshot();
      },
      setPending(pending) { state.pending = pending === true; return snapshot(); },
      setQueued(queued) { state.queued = queued === true; return snapshot(); },
      setCorrectionFence(fence) { state.correctionFence = Math.max(0, Number(fence) || 0); return snapshot(); },
      setStabilizer(stabilizer) { state.stabilizer = stabilizer || null; return snapshot(); },
      resetSocket(nextSocketGeneration) {
        state = {
          access: 'owner', socketGeneration: Math.max(0, Number(nextSocketGeneration) || 0),
          ownerGeneration: 0, committedGrid: grid(), measurement: null, acceptedMeasurement: null,
          pending: false, queued: false, correctionFence: 0, stabilizer: null,
        };
        return snapshot();
      },
    });
  }

  return { createSessionGeometryRuntime };
});

'use strict';

const { normalizeGeneration } = require('./resume-attempt-state');

function createResumeAttemptTracker(options) {
  const maxFailures = Math.max(1, Number(options && options.maxFailures) || 3);
  const detailChars = Math.max(1, Number(options && options.detailChars) || 2048);
  const states = new Map();

  function get(id, generation) {
    const state = states.get(String(id || '')) || null;
    const expectedGeneration = normalizeGeneration(generation);
    if (state && expectedGeneration && state.generation !== expectedGeneration) return null;
    return state;
  }

  function canAttempt(id) {
    const state = get(id);
    return !state || state.failures < maxFailures;
  }

  function begin(id, info) {
    const key = String(id || '');
    if (!key || !canAttempt(key)) return null;
    const prior = get(key) || { failures: 0 };
    const requestedGeneration = normalizeGeneration(info && info.generation);
    const state = {
      ...prior,
      active: true,
      agentType: String(info && info.agentType || prior.agentType || ''),
      attempt: prior.failures + 1,
      generation: requestedGeneration || normalizeGeneration(prior.generation),
      startedAt: Number(info && info.startedAt) || Date.now(),
      fileSize: Math.max(0, Number(info && info.fileSize) || 0),
      firstByteAt: 0,
      frameAt: 0,
      failed: false,
    };
    states.set(key, state);
    return { ...state };
  }

  function noteFirstByte(id, at, generation) {
    const state = get(id, generation);
    if (!state || !state.active || state.firstByteAt) return state && { ...state };
    state.firstByteAt = Number(at) || Date.now();
    return { ...state };
  }

  function noteFrame(id, at, generation) {
    const state = get(id, generation);
    if (!state || !state.active || state.frameAt) return state && { ...state };
    state.frameAt = Number(at) || Date.now();
    return { ...state };
  }

  function fail(id, info) {
    const key = String(id || '');
    const state = get(key, info && info.generation);
    if (!state) return null;
    const endedAt = Number(info && info.endedAt) || Date.now();
    state.active = false;
    state.failed = true;
    state.failures = Number(state.failures || 0) + 1;
    state.detail = String(info && info.detail || '').slice(-detailChars);
    state.exitCode = info && info.exitCode;
    state.endedAt = endedAt;
    state.durationMs = Math.max(0, endedAt - Number(state.startedAt || endedAt));
    state.blocked = state.failures >= maxFailures;
    return { ...state };
  }

  function ready(id, info) {
    const key = String(id || '');
    const state = get(key, info && info.generation);
    if (!state) return null;
    const result = { ...state, ...(info || {}), active: false, ready: true };
    states.delete(key);
    return result;
  }

  function reset(id) {
    states.delete(String(id || ''));
  }

  function shouldPersistSnapshot(id) {
    const state = get(id);
    return !state || (!state.active && !state.failed);
  }

  return { begin, canAttempt, fail, get, noteFirstByte, noteFrame, ready, reset, shouldPersistSnapshot };
}

module.exports = { createResumeAttemptTracker };

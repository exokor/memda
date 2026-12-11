(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AwayWakeClient = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const STAGES = Object.freeze({ PAINT: 'WAKE_PAINT', ACTIVE: 'WAKE_ACTIVE', STATUS: 'WAKE_STATUS', LAZY: 'WAKE_LAZY' });
  function finiteInt(value) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, Math.floor(number)) : 0;
  }
  function wakeResyncPayload(options) {
    options = options || {};
    const activeSessionId = String(options.activeSessionId || '');
    const input = Array.isArray(options.sessions) ? options.sessions : [];
    const active = input.find(row => String(row && row.id || '') === activeSessionId);
    const ordered = active ? [active, ...input] : input;
    const seen = new Set();
    const sessions = [];
    for (const row of ordered) {
      const id = String(row && row.id || '').slice(0, 160);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      sessions.push({ id, lastSeq: finiteInt(row.lastSeq), epoch: finiteInt(row.epoch) });
      if (sessions.length >= 64) break;
    }
    return { type: 'wake-resync', hiddenForMs: finiteInt(options.hiddenForMs), activeSessionId, sessions };
  }
  function createWakeState(options) {
    options = options || {};
    return { stage: STAGES.PAINT, startedAt: finiteInt(options.at || Date.now()), hiddenForMs: finiteInt(options.hiddenForMs), wakeToInteractiveMs: 0 };
  }
  function renderedFrameCoversManifest(frame, manifestRow, seqLess) {
    if (!frame || !manifestRow || finiteInt(frame.baseSeq) !== 0) return false;
    const frameSeq = finiteInt(frame.seq);
    const manifestSeq = finiteInt(manifestRow.seq);
    if (!frameSeq || !manifestSeq) return true;
    if (typeof seqLess === 'function') return !seqLess(frameSeq, manifestSeq);
    return frameSeq >= manifestSeq;
  }
  function createWakeEpisodeState(options = {}) {
    return {
      pending: !!options.pending,
      awayAt: finiteInt(options.awayAt),
      reason: String(options.reason || '').slice(0, 40),
      generation: finiteInt(options.generation),
      consumedGeneration: finiteInt(options.consumedGeneration),
    };
  }
  function armWakeEpisode(current, options = {}) {
    const state = createWakeEpisodeState(current);
    if (state.pending) return state;
    return {
      ...state,
      pending: true,
      awayAt: finiteInt(options.at || Date.now()),
      reason: String(options.reason || 'away').slice(0, 40),
      generation: state.generation + 1,
    };
  }
  function consumeWakeEpisode(current, options = {}) {
    let state = createWakeEpisodeState(current);
    if (!state.pending && options.force === true) {
      state = armWakeEpisode(state, {
        at: finiteInt(options.at) - finiteInt(options.hiddenForMs),
        reason: options.reason,
      });
    }
    if (!state.pending) return { state, wake: null };
    const at = finiteInt(options.at || Date.now());
    const hiddenForMs = options.hiddenForMs == null
      ? Math.max(0, at - state.awayAt)
      : finiteInt(options.hiddenForMs);
    return {
      state: {
        ...state,
        pending: false,
        consumedGeneration: state.generation,
      },
      wake: {
        generation: state.generation,
        hiddenForMs,
        reason: String(options.reason || state.reason || 'wake').slice(0, 40),
      },
    };
  }
  function advanceWakeState(state, event, at) {
    const next = { ...(state || createWakeState({ at })) };
    if (next.stage === STAGES.PAINT && event === 'painted') next.stage = STAGES.ACTIVE;
    else if (next.stage === STAGES.ACTIVE && event === 'active-ready') {
      next.stage = STAGES.STATUS;
      next.wakeToInteractiveMs = Math.max(0, finiteInt(at || Date.now()) - finiteInt(next.startedAt));
    } else if (next.stage === STAGES.STATUS && event === 'status-applied') next.stage = STAGES.LAZY;
    return next;
  }
  const WAKE_DIGEST_CAP = 512;
  function normalizeWakeDigest(digest) {
    digest = digest || {};
    const source = Array.isArray(digest.events) ? digest.events : [];
    const overflowed = source.length > WAKE_DIGEST_CAP;
    return {
      events: source.slice(0, WAKE_DIGEST_CAP),
      fullResync: !!digest.fullResync || overflowed,
      bulkDirty: !!digest.bulkDirty,
    };
  }
  return {
    STAGES,
    wakeResyncPayload,
    createWakeState,
    renderedFrameCoversManifest,
    createWakeEpisodeState,
    armWakeEpisode,
    consumeWakeEpisode,
    advanceWakeState,
    normalizeWakeDigest,
  };
});

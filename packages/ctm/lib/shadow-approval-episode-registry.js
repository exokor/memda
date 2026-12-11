'use strict';
const { isReleasableTerminal } = require('./approval-preflight-evidence');

function _clean(value, max) {
  return String(value || '').trim().slice(0, max);
}

function createShadowApprovalEpisodeRegistry(deps = {}) {
  if (typeof deps.createId !== 'function') throw new TypeError('createId is required');
  if (typeof deps.persistRequested !== 'function') throw new TypeError('persistRequested is required');
  if (typeof deps.persistResolved !== 'function') throw new TypeError('persistResolved is required');

  const episodes = new Map();
  const report = typeof deps.onError === 'function' ? deps.onError : () => {};

  function current(sessionId) {
    return episodes.get(_clean(sessionId, 160)) || null;
  }

  function begin(input = {}) {
    const sessionId = _clean(input.sessionId, 160);
    const fingerprint = _clean(input.fingerprint, 300);
    const providerId = _clean(input.providerId || 'unknown', 80) || 'unknown';
    if (!sessionId || !fingerprint) throw new TypeError('sessionId and fingerprint are required');

    const prior = episodes.get(sessionId) || null;
    if (prior && !prior.settled && !prior.requestError && prior.fingerprint === fingerprint) {
      prior.observationCount += 1;
      prior.lastObservedAtMs = Date.now();
      return { episode: prior, created: false, superseded: null };
    }

    const approvalId = _clean(deps.createId({ sessionId, fingerprint, providerId }), 220);
    if (!approvalId) throw new Error('createId returned an empty approval id');
    const requestInput = input.request && typeof input.request === 'object'
      ? { ...input.request, approvalId, ctmSessionId: sessionId }
      : { approvalId, ctmSessionId: sessionId, adapter: providerId };
    const now = Date.now();
    const episode = {
      approvalId,
      sessionId,
      fingerprint,
      providerId,
      createdAtMs: now,
      lastObservedAtMs: now,
      observationCount: 1,
      settling: false,
      settled: false,
      settlePromise: null,
      requestError: null,
      requestReady: null,
    };
    episode.requestReady = Promise.resolve()
      .then(() => deps.persistRequested(requestInput))
      .then(
        result => ({ ok: true, result }),
        error => {
          episode.requestError = error instanceof Error ? error : new Error(String(error || 'request persistence failed'));
          return { ok: false, error: episode.requestError };
        },
      );
    episodes.set(sessionId, episode);
    return { episode, created: true, superseded: prior && !prior.settled ? prior : null };
  }

  function settleEpisode(episode, patch = {}) {
    if (!episode) return Promise.resolve({ ok: false, error: 'approval_episode_missing' });
    if (episode.settlePromise) return episode.settlePromise;
    if (episode.settled) {
      return Promise.resolve({ ok: true, state: 'already_settled', approvalId: episode.approvalId });
    }

    episode.settling = true;
    const settlePromise = (async () => {
      const requested = await episode.requestReady;
      if (!requested.ok) {
        report(requested.error, {
          phase: 'request', sessionId: episode.sessionId, approvalId: episode.approvalId,
        });
        return { ok: false, error: 'request_persistence_failed', approvalId: episode.approvalId };
      }
      try {
        const outcome = await deps.persistResolved(episode.approvalId, {
          ...patch,
          ctmSessionId: episode.sessionId,
          adapter: patch.adapter || episode.providerId,
        });
        if (!outcome?.record && outcome?.error !== 'approval_not_pending') {
          return { ok: false, error: outcome?.error || 'resolution_persistence_failed', approvalId: episode.approvalId };
        }
        episode.settled = true;
        if (episodes.get(episode.sessionId) === episode) episodes.delete(episode.sessionId);
        return { ok: true, approvalId: episode.approvalId, outcome };
      } catch (error) {
        report(error, {
          phase: 'resolve', sessionId: episode.sessionId, approvalId: episode.approvalId,
        });
        return { ok: false, error: 'resolution_persistence_failed', approvalId: episode.approvalId };
      }
    })().finally(() => {
      episode.settling = false;
      if (!episode.settled) episode.settlePromise = null;
    });
    episode.settlePromise = settlePromise;
    return settlePromise;
  }

  function settle(sessionId, patch = {}) {
    return settleEpisode(current(sessionId), patch);
  }

  function remove(sessionId) {
    return episodes.delete(_clean(sessionId, 160));
  }

  function releaseTerminal(episode, terminal) {
    if (!episode || current(episode.sessionId) !== episode || episode.settling || episode.settled
        || !isReleasableTerminal(terminal) || terminal.approvalId !== episode.approvalId
        || terminal.ctmSessionId !== episode.sessionId || terminal.provider !== episode.providerId
        || terminal.providerRequestIds?.length !== 1 || terminal.providerRequestIds[0] !== episode.fingerprint) return false;
    // The broker already persisted the terminal attempt. Do not resolve or
    // overwrite that row; the next normal detection owns a fresh approval ID.
    episodes.delete(episode.sessionId);
    return true;
  }

  return Object.freeze({ begin, current, remove, settle, settleEpisode, releaseTerminal });
}

module.exports = { createShadowApprovalEpisodeRegistry };

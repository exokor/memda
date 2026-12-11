'use strict';

// One lifecycle-owned background round, driven by the existing client's hint tick. No interval,
// transcript reads or model call on the configuration/status path.
const { applyJudgeAnswer, JUDGE_QUESTIONS } = require('./task-grouping');
// The ONE model-id rule.
const { isValidOverrideModel } = require('../model-id-rule');
const PROBE_INTERVAL_MS = 5000;
const STATUS_TIMEOUT_MS = 2000;
const DECISION_TIMEOUT_MS = 5000;
const ROUND_LIMIT = 25;
const BACKOFF_MS = 60000;
// The route detail a status probe may echo: a provider row id, the resolved model id and the
// maker policy. Validated here (the ONE place) so the coordinator snapshot and the
// /api/usage/task-grouping/status reader cannot disagree about what is safe to publish.
const ROUTE_PROVIDER_ID_RE = /^[A-Za-z0-9._:@+-]{1,160}$/;
const ROUTE_POLICIES = new Set(['auto', 'direct', 'portkey']);
function routeDetail(json) {
  return {
    provider_id: typeof json?.provider_id === 'string' && ROUTE_PROVIDER_ID_RE.test(json.provider_id) ? json.provider_id : null,
    // The ONE model-id rule (it also refuses a leading dash, which the forked rule admitted).
    model_id: typeof json?.model_id === 'string' && isValidOverrideModel(json.model_id) ? json.model_id : null,
    policy: ROUTE_POLICIES.has(json?.policy) ? json.policy : null,
  };
}
function createTaskCoordinator({ requestJson, taskOperation, now = Date.now } = {}) {
  if (typeof requestJson !== 'function' || typeof taskOperation !== 'function') throw new TypeError('coordinator dependencies required');
  let stopped = false;
  let lastProbe = -Infinity;
  let probeFlight = null;
  let roundFlight = null;
  let current = { status: 'checking', configured: null, route: null,
    provider_id: null, model_id: null, policy: null, error_code: null, pending: 0, ready: 0 };
  const controllers = new Set();
  const inFlight = new Set();
  const deferredUntil = new Map();
  const failures = new Map();
  const snapshot = () => ({ ...current });

  async function boundedRequest(path, options, timeoutMs) {
    const controller = new AbortController();
    controllers.add(controller);
    let timer;
    let onAbort;
    const abort = new Promise((_, reject) => {
      onAbort = () => reject(Object.assign(new Error('request aborted'), { code: stopped ? 'STOPPED' : 'TIMEOUT' }));
      controller.signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => controller.abort(), timeoutMs);
    });
    try {
      return await Promise.race([Promise.resolve().then(() => requestJson(path, { ...options, signal: controller.signal })), abort]);
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', onAbort);
      controllers.delete(controller);
    }
  }

  function status({ refresh = false } = {}) {
    // Explicit refresh has the same minimum interval as an automatic probe. It never calls decide.
    void refresh;
    if (stopped) return Promise.resolve(snapshot());
    if (probeFlight) return probeFlight;
    if (now() - lastProbe < PROBE_INTERVAL_MS) return Promise.resolve(snapshot());
    lastProbe = now();
    current = { ...current, status: 'checking' };
    probeFlight = (async () => {
      try {
        const result = await boundedRequest('/api/decisions/status', { method: 'GET' }, STATUS_TIMEOUT_MS);
        if (stopped) return snapshot();
        if (result.status !== 200 || typeof result.json?.configured !== 'boolean') throw Object.assign(new Error('status unavailable'), { code: 'STATUS_UNAVAILABLE' });
        const configured = result.json.configured;
        current = { ...current, configured, route: ['direct', 'portkey'].includes(result.json.route) ? result.json.route : null,
          ...routeDetail(result.json),
          status: configured ? (failures.size ? 'upstream-error' : current.pending > 0 ? 'pending' : 'ready') : 'unconfigured', error_code: configured && failures.size ? failures.values().next().value : null };
      } catch (error) {
        // HANDLE: status failures remain visible and never masquerade as missing configuration.
        if (!stopped) current = { ...current, status: 'upstream-error', configured: null, route: null,
          provider_id: null, model_id: null, policy: null,
          error_code: error.code === 'TIMEOUT' ? 'STATUS_TIMEOUT' : 'STATUS_UNAVAILABLE' };
      } finally { probeFlight = null; }
      return snapshot();
    })();
    return probeFlight;
  }

  async function saveFailure(item, errorCode) {
    try {
      if (!stopped) await taskOperation('judgment', { ctm_session_id: item.ctm_session_id,
        turn_key: item.turn_key, fingerprint: item.fingerprint, error_code: errorCode, observed_at: now() });
    } catch (error) {
      // HANDLE: a superseded/missing turn needs no error write; other failures remain pending.
      if (!stopped && error.status !== 409 && error.status !== 404) current.error_code = 'PERSISTENCE_UNAVAILABLE';
    }
  }

  function tick() {
    if (stopped) return Promise.resolve(snapshot());
    if (roundFlight) return roundFlight;
    roundFlight = (async () => {
      const configuration = await status();
      if (stopped || configuration.configured !== true) return snapshot();
      let pending;
      try { pending = await taskOperation('pending', { limit: ROUND_LIMIT }); }
      catch {
        // HANDLE: writer unavailable; no model request can proceed without persisted work.
        if (!stopped) current = { ...current, status: 'upstream-error', error_code: 'PERSISTENCE_UNAVAILABLE' };
        return snapshot();
      }
      if (stopped) return snapshot();
      const items = (Array.isArray(pending) ? pending : []).slice(0, ROUND_LIMIT);
      current.pending = Math.max(items.length, failures.size);
      current.status = current.pending ? 'pending' : 'ready';
      for (const item of items) {
        if (stopped) break;
        if (!item || typeof item.fingerprint !== 'string' || typeof item.state !== 'string' || item.state.length > 2400) continue;
        const key = JSON.stringify([item.ctm_session_id, item.turn_key, item.fingerprint]);
        if (inFlight.has(key) || (deferredUntil.get(key) || 0) > now()) continue;
        const identity = JSON.stringify([item.ctm_session_id, item.turn_key]);
        for (const oldKey of failures.keys()) if (oldKey !== key && JSON.stringify(JSON.parse(oldKey).slice(0, 2)) === identity) failures.delete(oldKey);
        inFlight.add(key);
        try {
          const result = await boundedRequest('/api/decisions', { method: 'POST', body: {
            model: 'jev', state: item.state, questions: JUDGE_QUESTIONS, feature: 'usage-task-grouping',
          } }, DECISION_TIMEOUT_MS);
          if (stopped) break;
          const answer = applyJudgeAnswer(result.json?.answers?.relation);
          const model = result.json?.model;
          if (result.status !== 200 || !answer.valid || typeof model !== 'string' || !/^[A-Za-z0-9._:/@+-]{1,160}$/.test(model)) {
            const code = result.status === 200 ? 'INVALID_DECISION' : 'DECISION_UPSTREAM';
            current.error_code = code; failures.set(key, code);
            deferredUntil.set(key, now() + BACKOFF_MS);
            await saveFailure(item, code);
            continue;
          }
          const saved = await taskOperation('judgment', { ctm_session_id: item.ctm_session_id,
            turn_key: item.turn_key, fingerprint: item.fingerprint, relation: answer.judge_label,
            probability: answer.judge_probability, model, observed_at: now() });
          if (stopped) break;
          if (saved?.accepted === true) { failures.delete(key); current.error_code = failures.size ? failures.values().next().value : null; current.ready += 1; current.pending = Math.max(0, current.pending - 1); }
          deferredUntil.set(key, Infinity); // no second paid request for the same completed context
        } catch (error) {
          // HANDLE: stale 409 is a completed obsolete context, never a paid retry.
          if (stopped) break;
          if (error.status === 409) { failures.delete(key); current.error_code = failures.size ? failures.values().next().value : null; deferredUntil.set(key, Infinity); current.pending = Math.max(0, current.pending - 1); }
          else {
            const code = error.code === 'TIMEOUT' ? 'DECISION_TIMEOUT' : 'DECISION_UNAVAILABLE';
            current.error_code = code; failures.set(key, code); deferredUntil.set(key, now() + BACKOFF_MS);
            await saveFailure(item, code);
          }
        } finally { inFlight.delete(key); }
      }
      while (deferredUntil.size > 4096) { const key = deferredUntil.keys().next().value; deferredUntil.delete(key); failures.delete(key); }
      current.pending = Math.max(current.pending, failures.size);
      if (failures.size) current.error_code = failures.values().next().value;
      if (!stopped) current.status = current.error_code ? 'upstream-error' : current.pending > 0 ? 'pending' : 'ready';
      return snapshot();
    })().finally(() => { roundFlight = null; });
    return roundFlight;
  }
  function stop() { stopped = true; for (const controller of controllers) controller.abort(); inFlight.clear(); deferredUntil.clear(); failures.clear(); }
  return { tick, status, stop };
}
module.exports = { createTaskCoordinator, routeDetail };

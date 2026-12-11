'use strict';
const S = require('../state');



function classify(err) {
  try {
    return S.classifyProviderError(err)?.type || 'unknown';
  } catch {
    return 'unknown';
  }
}

function isTransientClass(cls) { return S.TRANSIENT_CLASSES.has(cls); }
function shouldFallThroughClass(cls) { return S.FALLTHROUGH_CLASSES.has(cls); }
function defaultDelay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function noEligibleProvidersError(chain) {
  const labels = (Array.isArray(chain) ? chain : [])
    .map((candidate) => candidate?.label || candidate?.type || candidate?.id)
    .filter(Boolean);
  const detail = labels.length ? ` Skipped routes: ${labels.join(', ')}.` : '';
  // buildDefaultProviderChain attaches the refused non-CLI links to the
  // chain array as a non-enumerable `.excluded`. Surface them so the 503 explains
  // WHY every fallback link was dropped, not just that none qualified.
  const excluded = Array.isArray(chain && chain.excluded) ? chain.excluded : [];
  const excludedDetail = excluded.length
    ? ` Excluded links: ${excluded
      .map((entry) => `${entry?.provider_id ?? 'unknown'}/${entry?.model_id ?? '(no model)'} (${entry?.reason ?? 'unknown'})`)
      .join(', ')}.`
    : '';
  const err = new Error(`No configured AI provider/model route is currently eligible. Waiting for health recovery probes or Setup changes.${detail}${excludedDetail}`);
  err.status = 503;
  err.code = 'AI_PROVIDER_UNAVAILABLE_LOCAL';
  err.suppressProviderHealthRecord = true;
  if (excluded.length) err.excluded = excluded.slice();
  try {
    err.providerError = S.classifyProviderError(err, {
      type: 'provider_unavailable_local',
      provider: chain?.[0]?.type || chain?.[0]?.id || null,
      model: chain?.[0]?.model || null,
      providerId: chain?.[0]?.id || null,
    });
  } catch {
    /* expected: classifyProviderError is a pure enrichment step that can throw on a malformed
       chain entry; `err` keeps its status 503 / AI_PROVIDER_UNAVAILABLE_LOCAL code and message,
       which is everything the caller needs — it just arrives without the optional
       `err.providerError` classification block. Rethrowing here would replace the real
       "no eligible provider" error with a classifier bug. */
  }
  return err;
}

// "no eligible provider route" is a STATE,
// not an error. Every resilient call records whether its chain had an eligible candidate; the state is
// process-wide (all resilient clients share it, so a transition fires once however many clients exist)
// and a change is reported to the caller's onRouteStateChange hook exactly once per transition.
// The AI_PROVIDER_UNAVAILABLE_LOCAL throw is unchanged — this only adds the state beside it.
const NO_ELIGIBLE_ROUTE_CODE = 'AI_PROVIDER_UNAVAILABLE_LOCAL';
let _routeEligibility = { state: 'eligible', skipped: [], since: new Date().toISOString() };

function _chainLabels(chain) {
  return (Array.isArray(chain) ? chain : [])
    .map((candidate) => candidate?.label || candidate?.type || candidate?.id)
    .filter(Boolean)
    .map(String);
}

function routeEligibilityState() {
  return { ..._routeEligibility, skipped: _routeEligibility.skipped.slice() };
}

// Records one call outcome. Returns the transition ({ ...newState, previous }) or null when the state
// did not change. A repeat of the same state keeps `since` (when the condition began).
function recordRouteEligibility(state, skipped = []) {
  const next = state === 'none_eligible' ? 'none_eligible' : 'eligible';
  if (_routeEligibility.state === next) {
    if (next === 'none_eligible') _routeEligibility.skipped = skipped.slice();
    return null;
  }
  const previous = _routeEligibility.state;
  _routeEligibility = { state: next, skipped: next === 'none_eligible' ? skipped.slice() : [], since: new Date().toISOString() };
  return { ...routeEligibilityState(), previous };
}

function _resetRouteEligibilityForTesting() {
  _routeEligibility = { state: 'eligible', skipped: [], since: new Date().toISOString() };
}

// A scheduled loop (think / reflect) that hit "no eligible route" returns this skip result instead of
// failing: the scheduler's skip vocabulary (lib/scheduler-skip.js) — neither a success nor a
// failure, and no trackError. Returns null for any other error.
function noEligibleRouteSkip(err) {
  if (!err || err.code !== NO_ELIGIBLE_ROUTE_CODE) return null;
  return { skipped: 'no_eligible_provider_route' };
}

// A request that was CANCELLED (caller aborted, or an AbortError) is not a provider-health
// signal — the caller no longer wants a result. classifyProviderError() lumps "aborted" into
// 'timeout' (transient), which would otherwise make us retry + fall through the whole chain
// (re-aborting on each, since they share the aborted signal) and falsely report "every
// provider unreachable". So aborts must propagate immediately: no retry, no fallthrough, no
// health-failure, no notice.
function isAbortError(err, opts) {
  if (opts && opts.signal && opts.signal.aborted) return true;
  if (!err) return false;
  if (err.name === 'AbortError' || err.code === 'ABORT_ERR') return true;
  return false;
}

// Is a CLI binary (claude / codex) on PATH? Memoized — presence doesn't change
// within a process. Injectable spawn/platform for tests.
function isCliBinaryAvailable(bin, opts = {}) {
  if (!opts.spawn) return require('../../../lib/credential-snapshot').isCliAvailable(bin);
  const { spawn, platform = process.platform, cache = new Map() } = opts;
  if (cache.has(bin)) return cache.get(bin);
  let ok = false;
  try {
    const probe = platform === 'win32' ? 'where' : 'which';
    const result = spawn(probe, [bin], { stdio: 'ignore', timeout: 3000 });
    ok = !!result && result.status === 0;
  } catch {
    ok = false;
  }
  cache.set(bin, ok);
  return ok;
}

/**
 * Wrap an ordered chain of candidates into a single resilient client.
 *
 * @param {Array<{id:string,type:string,label?:string,client:object}>} chain
 *   Ordered candidates (index 0 = the user's default). Each `client` is a
 *   normal provider client (chat / chatStream / capabilities / type).
 * @param {object} deps
 * @param {object} [deps.health]      ProviderHealth instance (trackCall used).
 * @param {Function} [deps.isDown]    (id,candidate,opts) => bool — skip providers/models already down.
 * @param {Function} [deps.onFallback] ({from,to,error}) => void — fired once when
 *   a non-primary candidate ends up serving the call.
 * @param {Function} [deps.onCandidateOk] ({provider,model}) => void — fired when any
 *   candidate succeeds.
 * @param {Function} [deps.onCandidateFailure] ({provider,model,error,type,attempt}) => void —
 *   fired for each real provider attempt that fails.
 * @param {Function} [deps.onExhausted] ({chain,error}) => void — every candidate failed.
 * @param {Function} [deps.onRouteStateChange] ({state,skipped,since,previous,error}) => void
 *   fired once per process-wide route-eligibility transition (eligible <-> none_eligible).
 * @param {number} [deps.maxRetries=2] Per-candidate transient retries.
 * @param {number} [deps.baseDelayMs=400] Backoff base (exponential).
 * @param {Function} [deps.sleep] Injectable delay (tests).
 */
function makeResilientClient(chain, deps = {}) {
  if (!Array.isArray(chain) || chain.length === 0) {
    throw new Error('makeResilientClient: chain must be a non-empty array');
  }
  const health = deps.health || null;
  const isDown = typeof deps.isDown === 'function' ? deps.isDown : () => false;
  const maxRetries = Number.isInteger(deps.maxRetries) ? deps.maxRetries : 2;
  const baseDelayMs = Number.isFinite(deps.baseDelayMs) ? deps.baseDelayMs : 400;
  const onFallback = typeof deps.onFallback === 'function' ? deps.onFallback : () => {};
  const onPrimaryOk = typeof deps.onPrimaryOk === 'function' ? deps.onPrimaryOk : () => {};
  const onCandidateOk = typeof deps.onCandidateOk === 'function' ? deps.onCandidateOk : () => {};
  const onCandidateFailure = typeof deps.onCandidateFailure === 'function' ? deps.onCandidateFailure : () => {};
  const onExhausted = typeof deps.onExhausted === 'function' ? deps.onExhausted : () => {};
  const onRouteStateChange = typeof deps.onRouteStateChange === 'function' ? deps.onRouteStateChange : () => {};
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : defaultDelay;
  const primary = chain[0];

  // Record this call's route eligibility; tell the caller only on a transition. The hook is a
  // side channel (telemetry + a service alert) and must never change the call's own outcome.
  function noteRouteEligibility(cands, error) {
    const change = cands.length
      ? recordRouteEligibility('eligible')
      : recordRouteEligibility('none_eligible', _chainLabels(chain));
    if (!change) return;
    try {
      onRouteStateChange({ ...change, error: error || null });
    } catch (hookErr) {
      require('../../../lib/error-sink').report('llm', 'route-state-change-hook', hookErr);
    }
  }

  function track(id, ok, err) {
    try {
      if (health && typeof health.trackCall === 'function') health.trackCall(id, ok, err);
    } catch {
      /* expected: health.trackCall is telemetry-only bookkeeping (success/failure counters and
         circuit state) injected via deps; a throwing or partially-stubbed health module must not
         convert a SUCCESSFUL provider call into a failure, nor mask the provider error already
         being handled at the call site. The caller sees the real provider result either way —
         only this call's health counter is missed. */
    }
  }

  // The caller's opts.model belongs to the PRIMARY provider. When we fall through
  // to a different provider it must use ITS own default model, not the primary's
  // (e.g. don't hand "deepseek-chat" to the claude CLI). The primary keeps the
  // caller's model verbatim.
  function optsForCandidate(cand, opts) {
    if (cand.id === primary.id) return opts;
    const next = { ...opts };
    if (cand.model) next.model = cand.model;
    else delete next.model;
    return next;
  }

  // Active candidates for this call: drop providers health marked 'down', and —
  // when the call needs tool calls — drop providers that can't do tools (e.g. the
  // claude-cli tail, capabilities.tools === false), leaving those to the coding
  // orchestrator's own CLI fallback. Returning empty is intentional: a circuit-open
  // model must only be retried through its explicit recovery-probe path.
  function activeChain(opts = {}) {
    const wantsTools = Array.isArray(opts.tools) && opts.tools.length > 0;
    let cands = chain.filter((c) => !isDown(c.id, c, optsForCandidate(c, opts)));
    if (wantsTools) {
      const toolCapable = cands.filter((c) => c.client?.capabilities?.tools !== false);
      if (toolCapable.length) cands = toolCapable;
    }
    return cands;
  }

  // Stamp which candidate row produced/threw this error — mirrors the
  // success-path annotation below so a caller reading the thrown
  // error (e.g. coding-orchestrator's health record) can attribute the
  // failure to the actual provider row, not the adapter's literal.
  function annotateErrWithCandidate(err, cand) {
    if (err && typeof err === 'object') {
      err.providerId = cand.id || null;
      err.providerType = cand.type || null;
    }
    return err;
  }

  // Run one candidate with transient retries. Returns {ok, res} or {ok:false, err, cls}.
  async function runCandidate(cand, callOpts, invoke) {
    let lastErr;
    let lastCls = 'unknown';
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const res = await invoke(cand.client, callOpts);
        track(cand.id, true);
        onCandidateOk({ provider: cand, model: callOpts?.model || cand.model || null });
        return { ok: true, res };
      } catch (err) {
        // Caller cancelled — propagate at once (no retry/fallthrough/health-failure).
        if (isAbortError(err, callOpts)) throw err;
        annotateErrWithCandidate(err, cand);
        const cls = classify(err);
        lastErr = err;
        lastCls = cls;
        track(cand.id, false, err);
        const willRetry = isTransientClass(cls) && attempt < maxRetries;
        onCandidateFailure({
          provider: cand,
          model: callOpts?.model || cand.model || null,
          error: err,
          type: cls,
          attempt,
          willRetry,
          willFallThrough: !willRetry && shouldFallThroughClass(cls),
        });
        if (willRetry) {
          await sleep(baseDelayMs * (2 ** attempt));
          continue;
        }
        return { ok: false, err, cls };
      }
    }
    return { ok: false, err: lastErr, cls: lastCls };
  }

  async function callWithFallback(opts, invoke) {
    const cands = activeChain(opts);
    if (!cands.length) {
      const err = noEligibleProvidersError(chain);
      noteRouteEligibility(cands, err);
      onExhausted({ chain: cands, skippedChain: chain, error: err, noEligible: true });
      throw err;
    }
    noteRouteEligibility(cands);
    let lastErr;
    for (let i = 0; i < cands.length; i++) {
      const cand = cands[i];
      const out = await runCandidate(cand, optsForCandidate(cand, opts), invoke);
      if (out.ok) {
        if (cand.id !== primary.id) onFallback({ from: primary, to: cand, error: lastErr });
        else onPrimaryOk({ provider: cand });
        // Stamp the row that actually served so callers (chat.js,
        // background-completion-api.js) can ledger/attribute against it
        // instead of the adapter's literal `response.provider`, which can
        // legitimately differ from the candidate that served (e.g. a
        // Portkey gateway target answering for a different provider type).
        if (out.res && typeof out.res === 'object') {
          out.res.providerId = cand.id || null;
          out.res.providerType = cand.type || null;
        }
        return out.res;
      }
      lastErr = out.err;
      // A genuine request error (not connectivity/auth) shouldn't be masked by
      // retrying a different provider — surface it.
      if (!shouldFallThroughClass(out.cls)) throw out.err;
    }
    onExhausted({ chain: cands, error: lastErr });
    throw lastErr || new Error('All default providers were unavailable');
  }

  async function* streamWithFallback(opts) {
    const cands = activeChain(opts);
    if (!cands.length) {
      const err = noEligibleProvidersError(chain);
      noteRouteEligibility(cands, err);
      onExhausted({ chain: cands, skippedChain: chain, error: err, noEligible: true });
      throw err;
    }
    noteRouteEligibility(cands);
    let lastErr;
    for (let i = 0; i < cands.length; i++) {
      const cand = cands[i];
      const callOpts = optsForCandidate(cand, opts);
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        let started = false;
        try {
          for await (const chunk of cand.client.chatStream(callOpts)) {
            if (!started) {
              started = true;
              track(cand.id, true);
              onCandidateOk({ provider: cand, model: callOpts?.model || cand.model || null });
              if (cand.id !== primary.id) onFallback({ from: primary, to: cand, error: lastErr });
              else onPrimaryOk({ provider: cand });
            }
            yield chunk;
          }
          return; // stream completed
        } catch (err) {
          // Caller cancelled — propagate at once (no retry/fallthrough/health-failure).
          if (isAbortError(err, callOpts)) throw err;
          const cls = classify(err);
          track(cand.id, false, err);
          const willRetry = isTransientClass(cls) && attempt < maxRetries;
          onCandidateFailure({
            provider: cand,
            model: callOpts?.model || cand.model || null,
            error: err,
            type: cls,
            attempt,
            willRetry,
            willFallThrough: !willRetry && shouldFallThroughClass(cls),
          });
          // Mid-stream we can't switch providers without re-emitting — propagate.
          if (started) throw err;
          lastErr = err;
          if (willRetry) {
            await sleep(baseDelayMs * (2 ** attempt));
            continue; // retry same candidate
          }
          if (!shouldFallThroughClass(cls)) throw err;
          break; // move to next candidate
        }
      }
    }
    onExhausted({ chain: cands, error: lastErr });
    throw lastErr || new Error('All default providers were unavailable');
  }

  const wrapper = {
    type: primary.client.type,
    capabilities: primary.client.capabilities,
    _resilientChain: chain,
  };
  if (typeof primary.client.chat === 'function') {
    wrapper.chat = (opts = {}) => callWithFallback(opts, (client, callOpts) => client.chat(callOpts));
  }
  wrapper.chatStream = async function* chatStream(opts = {}) {
    yield* streamWithFallback(opts);
  };

  // Pass through any other provider methods/props (token counting, model lists,
  // etc.) to the primary client so the wrapper is a drop-in replacement.
  return new Proxy(wrapper, {
    get(target, prop) {
      if (prop in target) return target[prop];
      const value = primary.client[prop];
      return typeof value === 'function' ? value.bind(primary.client) : value;
    },
  });
}
exports.classify = classify;
exports.isTransientClass = isTransientClass;
exports.shouldFallThroughClass = shouldFallThroughClass;
exports.defaultDelay = defaultDelay;
exports.noEligibleProvidersError = noEligibleProvidersError;
exports.isAbortError = isAbortError;
exports.isCliBinaryAvailable = isCliBinaryAvailable;
exports.makeResilientClient = makeResilientClient;
exports.routeEligibilityState = routeEligibilityState;
exports.recordRouteEligibility = recordRouteEligibility;
exports.noEligibleRouteSkip = noEligibleRouteSkip;
exports.NO_ELIGIBLE_ROUTE_CODE = NO_ELIGIBLE_ROUTE_CODE;
exports._resetRouteEligibilityForTesting = _resetRouteEligibilityForTesting;

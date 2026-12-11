'use strict';

// the
// restore path's half of the native-ADOPTION-failure contract.
//
// `adoptLeadRouteForSession` keeps its own contract and
// reports WHY through an out-parameter, `actual.onAdoptFailure`, carried on the caller's `actual`
// recipe object. A `null` adoption for a session whose durable `session_lead_token` row EXISTS is not
// "this session never had a lead route" — it is a lead whose certificate the proxy refused after a
// crashed restart (a revoked token, reported as `{ok:false, reason:'admin_rejected'}`). The restore
// path has to say so instead of reporting the session healthy.
//
// This lives in its own module because lib/session-create/lead-route-launch.js sits exactly AT its
// file-size ceiling (lint/file-size.config.json + file-size-freeze.json), so the launcher can only
// spend one line on the wiring.
//
// Nothing here reaches the proxy, the store or the filesystem, and nothing here prints a token, a
// fingerprint, a settings path or any other caller text: the failure object is the bounded
// `{stage, reason, cause}` triple `_emitNativeAdoptionFailure` already builds.

const DIAGNOSTIC_KIND = 'lead-route-adopt-failed';

// The same bounded triple `_emitNativeAdoptionFailure` logs — copied field by field, so a later
// mutation of the caller's object (or an extra property on it) can never reach the recorder.
function _boundedFailure(failure) {
  return { stage: failure.stage, reason: failure.reason, cause: failure.cause };
}

// Invoke the caller's out-parameter with the failure the launcher just emitted. It is a PURE
// OBSERVER — it never changes the adoption result (still `null`), and it never rejects.
function notifyAdoptFailure(actual, failure) {
  const notify = actual && typeof actual.onAdoptFailure === 'function' ? actual.onAdoptFailure : null;
  if (!notify) return failure;
  try {
    notify(failure);
  } catch (error) {
    // REPORT: — a throwing out-parameter is the caller's own bug and must never turn a failed
    // adoption into a rejected one (the boot path relies on `null`). The message is truncated: it is a
    // callback's own text, so it is reported, never trusted and never re-published.
    process.stderr.write(`[lead-route] adopt failure callback threw: ${String(error && error.message || error).slice(0, 200)}\n`);
  }
  return failure;
}

// The recorder the restore path installs on its recipe copy. `calls` counts every invocation,
// while the flag keeps only the
// FIRST failure: one adoption emits at most one, and a coalesced verification can only ever hand the
// same verdict to every claimant.
function createRecorder() {
  const state = { calls: 0, failure: null };
  return {
    state,
    onAdoptFailure(failure) {
      state.calls += 1;
      if (!state.failure && failure && typeof failure === 'object') state.failure = _boundedFailure(failure);
    },
  };
}

// Pass a COPY of the recipe — the caller's object (and every other consumer of it, e.g. the
// transition journal and the subagent-pick adoption beside it) keeps its exact current shape. The copy
// is built from the FULL property descriptors, never a spread: `actualLeadRouteOwner` defines the
// `isCurrentOwner` eligibility fence as a NON-enumerable property, and a spread would silently drop it,
// turning every restored native lead into a `host_owner_not_current` refusal.
function withAdoptFailure(actualRecipe, recorder) {
  if (!actualRecipe || typeof actualRecipe !== 'object' || !recorder || typeof recorder.onAdoptFailure !== 'function') {
    return actualRecipe;
  }
  const copy = Object.create(Object.getPrototypeOf(actualRecipe), Object.getOwnPropertyDescriptors(actualRecipe));
  Object.defineProperty(copy, 'onAdoptFailure', {
    value: (failure) => recorder.onAdoptFailure(failure),
    enumerable: true, writable: true, configurable: true,
  });
  return copy;
}

// one-call entry point for the restore path: the RECIPE the launcher is given and the recorder
// that observes it travel together. `_adoptStartupTaskSession` is itself at its function-size ceiling
// (lint/function-size-baseline.json), so its own new lines have to live inside a nested scope — this
// keeps the wiring there to a single declarator on an existing line.
function beginAdoption(actualRecipe) {
  const recorder = createRecorder();
  return { recipe: withAdoptFailure(actualRecipe, recorder), recorder };
}

// `null` adoption + a fired callback == the durable row existed and the proxy refused its
// token. Flag the session and record exactly one
// diagnostic. The HOST adoption is untouched: the terminal stays live, nothing is parked or killed.
function markAdoptFailed({ session, sessionId, adopted, recorder, recordDiagnostic, now = Date.now() } = {}) {
  if (adopted || !recorder || !recorder.state || !recorder.state.failure) return null;
  const failure = recorder.state.failure;
  // Only a PROXY-stage refusal is the authority saying this owner is dead (the 409 tombstone, a
  // listener refusal). A settings-stage failure never reached the proxy, so the running process may still
  // hold a live owner there; it is reported on stderr as before and never flags a relaunch.
  // A ROUTE-stage refusal is the same verdict for a routed lead — its
  // token was never re-registered in the supervisor, so its very next request gets a fatal
  // `401 token missing`. It is dead exactly like a proxy-refused native owner and must flag a relaunch.
  if (failure.stage !== 'proxy' && failure.stage !== 'route') return null;
  const flag = { at: now, stage: failure.stage, reason: failure.reason, cause: failure.cause };
  if (session && typeof session === 'object') session._leadRouteAdoptFailed = flag;
  if (typeof recordDiagnostic === 'function') {
    recordDiagnostic(sessionId, DIAGNOSTIC_KIND, { stage: flag.stage, reason: flag.reason, cause: flag.cause });
  }
  return flag;
}

// The resume line. An UNFLAGGED session keeps the exact resume line, byte for byte; a
// flagged one names the dead lead and the bounded cause beside it.
function resumeLine({ sessionId, reattachMs, failure } = {}) {
  const head = `  [resume] sessionId=${String(sessionId ?? '').slice(0, 8)} outcome=adopted`;
  return failure
    ? `${head} lead=dead cause=${failure.cause} reattachMs=${reattachMs}`
    : `${head} reattachMs=${reattachMs}`;
}

module.exports = {
  DIAGNOSTIC_KIND, notifyAdoptFailure, createRecorder, withAdoptFailure, beginAdoption, markAdoptFailed, resumeLine,
};

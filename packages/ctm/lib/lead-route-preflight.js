'use strict';

//
// A routed Lead switch used to validate only that the route resolves and the model is in the
// catalog, then parked the running session and relaunched it — learning on the FIRST turn that the
// route cannot run the model (a proxy log line reporting the model not invocable). This module runs the
// proxy's EXISTING one-message generation probe against (route, model) while the switch is still
// being validated, before any park, and refuses the switch on a non-retryable verdict.
//
// The readiness steps mirror lib/session-create/worker-continuation.js's probeWorkerRoute (health
// wait, route push, then the probe) because that is the one proven order: a freshly-(re)started
// proxy has an empty route table, so the route push has to precede the probe.
//
// Fail-open by construction: a transport failure, a timeout, a retryable verdict, an
// admin-channel error, a thrown probe or an unready proxy all return `{ refusal: null }` and the
// switch proceeds exactly as today — the existing first-turn path still guards it.
//
// Dependency-injected, like the other *-runtime factories: nothing is looked up by name at module
// load, so requiring this module stays inert and a test can supply its own stubs.

const { normalizeUpstreamOutcome, SAFE_MESSAGES } = require('./model-proxy/upstream-outcome');
const { READINESS_BUDGET_MS } = require('./session-create/proxy-route-readiness');

const PROBE_TIMEOUT_MS = 30_000;
// One bounded diagnostic vocabulary: every string a diagnostic carries is capped here, so a
// provider-supplied value can never grow the diagnostic sink.
const DIAGNOSTIC_TEXT_MAX = 120;
const REPORT_ERROR_MAX = 200;
const PICK_ANOTHER = ' Pick another route or model.';

// The switch's reason vocabulary. Every non-retryable kind maps to a reason; only an access
// denial gets its own (the user's fix differs: ask the account owner, not "try a different id").
const REFUSAL_REASONS = Object.freeze({
  model_access_denied: 'target_model_access_denied',
  model_not_invocable: 'target_model_not_invocable',
  model_not_found: 'target_model_not_invocable',
});

// Refuse ONLY on a kind that proves the pair cannot run the model. Every other kind --
// `invalid_prompt` above all -- is refused by nothing, because the probe's own fixed 16-token
// request can be what the upstream disliked; the live first turn is the authority for those.
const REFUSING_KINDS = new Set(Object.keys(REFUSAL_REASONS));

function _bound(value) {
  return String(value == null ? '' : value).slice(0, DIAGNOSTIC_TEXT_MAX);
}

function createLeadRoutePreflight({ getSupervisor, getReadiness, report, diagnostic, now = Date.now } = {}) {
  // The report is FIRE-AND-FORGET by contract: it is a health hint for the picker, never an
  // input to the switch. It is never awaited, a synchronous throw is swallowed the same way as a
  // rejection, and a failure is DIAGNOSED (REPORT disposition) rather than raised.
  function reportHealth(sessionId, body) {
    if (typeof report !== 'function') return;
    const failed = (error) => {
      try {
        if (typeof diagnostic !== 'function') return;
        diagnostic(sessionId, 'lead-route-health-report-failed', {
          message: String((error && error.message) || error).slice(0, REPORT_ERROR_MAX),
        });
      } catch { /* expected: a diagnostic sink failure must never change the switch outcome */ }
    };
    let pending;
    try {
      pending = report(body);
    } catch (error) {
      failed(error);
      return;
    }
    if (pending && typeof pending.then === 'function') Promise.resolve(pending).catch(failed);
  }

  // Exactly ONE diagnostic per invocation, with a bounded vocabulary.
  function recordDiagnostic(sessionId, detail) {
    try {
      if (typeof diagnostic !== 'function') return;
      diagnostic(sessionId, 'lead-route-preflight', {
        route_id: _bound(detail.routeId),
        model: _bound(detail.modelId),
        ok: detail.ok === true,
        kind: detail.kind == null ? null : _bound(detail.kind),
        // Which wire the verdict is about -- a verdict on the wrong wire is not a
        // verdict, and the one line has to say which one it was taken on.
        wire: detail.wire == null ? null : _bound(detail.wire),
        http_status: Number.isInteger(detail.httpStatus) ? detail.httpStatus : null,
        probe_ms: Number.isFinite(detail.probeMs) ? Math.max(0, Math.round(detail.probeMs)) : null,
        ...(detail.skipped ? { skipped: _bound(detail.skipped) } : {}),
      });
    } catch { /* expected: a diagnostic sink failure must never change the switch outcome */ }
  }

  // A skipped preflight is not a verdict: the switch proceeds and the skip is diagnosed so the
  // missing evidence is visible (the same disposition the delegate path gives an unready proxy).
  function skip(sessionId, routeId, modelId, skipped) {
    recordDiagnostic(sessionId, { routeId, modelId, ok: false, skipped, probeMs: null });
    return { refusal: null };
  }

  return async function preflight({ routeId, modelId, sessionId, signal, face } = {}) {
    // 1. The proxy supervisor is the only process that can run the probe (it holds the route's
    //    credentials and CA). A host without one has no probe to run and no verdict to give.
    let supervisor = null;
    try {
      supervisor = typeof getSupervisor === 'function' ? getSupervisor() : null;
    } catch { return { refusal: null }; /* expected: an unreadable supervisor is no probe */ }
    if (!supervisor || typeof supervisor.probeRouteGeneration !== 'function') return { refusal: null };

    // 2/3. The same readiness order the delegate path uses: healthy proxy, then route push.
    try {
      if (typeof supervisor.isRunning === 'function' && !supervisor.isRunning()) {
        const started = supervisor.start();
        if (!started || started.ok === false) return skip(sessionId, routeId, modelId, 'proxy_unready');
      }
      const readiness = typeof getReadiness === 'function' ? getReadiness() : null;
      await readiness.waitForProxyHealth(READINESS_BUDGET_MS, signal);
      await readiness.pushRoutesIfNeeded(routeId, signal);
    } catch { return skip(sessionId, routeId, modelId, 'proxy_unready'); }

    // 4. The probe itself, honouring the request's own cancellation.
    const startedAt = now();
    let result;
    try {
      result = await supervisor.probeRouteGeneration(routeId, { model: modelId, timeoutMs: PROBE_TIMEOUT_MS, face });
    } catch { return skip(sessionId, routeId, modelId, 'probe_threw'); }
    const probeMs = now() - startedAt;
    const httpStatus = Number.isInteger(result && result.http_status) ? result.http_status : null;
    const succeeded = !!(result && result.generation_succeeded === true);
    const outcome = (result && result.failure && result.failure.upstream_outcome) || null;
    const kind = outcome ? outcome.kind : null;
    const wire = (result && typeof result.probe_wire === 'string') ? result.probe_wire : null;
    const diagnostic = { routeId, modelId, ok: succeeded, kind, wire, httpStatus, probeMs };
    // A verdict is only wire-independent when the route offers exactly one wire -- on a
    // multi-wire route the same pair can be invocable on the wire the probe dialled and dead on the
    // one another harness uses, so this switch keeps the refusal local and reports nothing.
    const reportable = !!result && result.route_wire_count === 1;

    // A superseded request is the caller's to refuse: this path never reports and never refuses on its
    // own. The probe DID run and DID produce a verdict, so the one diagnostic is still recorded:
    // "always record ONE diagnostic" — the verdict is evidence even when nothing acts on it.
    if (signal && signal.aborted) {
      recordDiagnostic(sessionId, diagnostic);
      return { refusal: null };
    }

    if (succeeded) {
      if (reportable) reportHealth(sessionId, { route_id: routeId, model: modelId, ok: true, outcome: null, http_status: httpStatus });
      recordDiagnostic(sessionId, diagnostic);
      return { refusal: null };
    }

    if (kind && REFUSING_KINDS.has(kind)) {
      // Only a kind that proves the pair cannot run the model refuses. A non-retryable
      // `invalid_prompt` (the probe's own 16-token shape, an upstream that dislikes it) does NOT:
      // it falls through to the proceed path below.
      if (reportable) {
        // The pair-class verdict is recorded with the status and the kind, exactly as
        // before -- but only when it holds for every harness the route serves.
        reportHealth(sessionId, { route_id: routeId, model: modelId, ok: false, outcome: _bound(kind), http_status: httpStatus });
      }
      recordDiagnostic(sessionId, diagnostic);
      return {
        refusal: {
          ok: false,
          reason: REFUSAL_REASONS[kind],
          message: (SAFE_MESSAGES[kind] || SAFE_MESSAGES.invalid_prompt) + PICK_ANOTHER,
        },
      };
    }

    // Retryable, no upstream outcome, `http_status: null`, an HTTP-level admin error
    // ({error:'route_unknown'}), or a non-retryable kind that only indicts the probe's own request:
    // no report (a probe is not a load signal) and no refusal.
    recordDiagnostic(sessionId, diagnostic);
    return { refusal: null };
  };
}

module.exports = { createLeadRoutePreflight };

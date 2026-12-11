'use strict';

// The TRANSPORT
// completion owner and the bounded telemetry-label reader for the MCP dispatcher.
//
// WHY IT EXISTS. mcp-server.js is a frozen-ceiling file and bin/memda-mcp-stdio.js is near its own
// cap, so the two NEW feature expressions they need live here instead of inside them:
//
//   * createToolCallCompletion — ONE closure per tools/call invocation. There is a single
//     completion call site per invocation (started clock once, a completed guard set BEFORE the
//     observation/record), so a formatter/output-envelope throw AFTER a successful tool execution
//     reaches only the catch/error completion and can never also record the earlier success. A
//     telemetry (observation or counter) failure leaves the caller's exact response envelope
//     untouched and never emits the exception text.
//   * requestContext — reads the bounded process-derived telemetry labels off an HTTP request,
//     invoking the caller-door bearer check EXACTLY ONCE and returning that same verdict as
//     `bearerOk` so the existing caller door behaves identically.
//
// TELEMETRY IS NOT AUTHORITY. These labels are closed-vocabulary assertions about the TRANSPORT,
// not client attestation and not scope/caller credentials. They never grant memory access, are
// honoured only over a bearer-authenticated loopback request, and are NEVER read from a tools/call
// argument. An absent, untrusted, forged or unrecognised label collapses to `unknown`.

const {
  normalizeClient, normalizeSurface, observeToolResult,
} = require('./mcp-usage-observation');
const { leadAgentFromClientInfo } = require('./helper-rules/cell-state');
const { isLoopbackRequest } = require('@memda/shared/request-provenance');

// The two bounded transport telemetry headers. Any other header name is not read.
const TELEMETRY_CLIENT_HEADER = 'x-memda-memory-client';
const TELEMETRY_SURFACE_HEADER = 'x-memda-memory-surface';

/**
 * A monotonic millisecond clock (never a wall clock, never a verdict): performance.now() where the
 * runtime provides it, else hrtime. The daemon's perf-log line keeps its own Date.now() start; this
 * only feeds the duration recorded by the completion owner.
 */
function monotonicNow() {
  if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') {
    return performance.now();
  }
  return Number(process.hrtime.bigint()) / 1e6;
}

// One telemetry header value, or null. A non-string (an array, a number, an object) is not a label,
// and Node folds duplicate headers into one comma-joined string — so a comma also means "this is not
// a single value". Either way the caller below records `unknown`.
function _telemetryHeader(req, name) {
  const headers = req && req.headers;
  if (!headers || typeof headers !== 'object') return null;
  const value = headers[name];
  if (typeof value !== 'string' || value === '' || value.includes(',')) return null;
  return value;
}

/**
 * The bounded telemetry view of ONE HTTP request, plus the caller-door bearer verdict.
 *
 * `verifyBearer(req)` is invoked EXACTLY ONCE and its boolean result is returned VERBATIM as
 * `bearerOk`, so the caller door keeps the same decision it always made. A fixed telemetry label is
 * honoured only when BOTH hold: the runtime bearer is valid AND the shared
 * `isLoopbackRequest(req)` proof passes (which already vetoes reverse-reach links, plugin ingress,
 * proxy-forwarding markers and non-loopback/malformed browser origins). In every other case both
 * labels are `unknown`. Values are then collapsed through the closed vocabularies, so an
 * unrecognised string is `unknown` too and no caller can mint a new metric dimension.
 */
function requestContext(req, verifyBearer) {
  const bearerOk = typeof verifyBearer === 'function' ? verifyBearer(req) === true : false;
  let client = 'unknown';
  let surface = 'unknown';
  if (bearerOk && isLoopbackRequest(req)) {
    client = normalizeClient(_telemetryHeader(req, TELEMETRY_CLIENT_HEADER));
    surface = normalizeSurface(_telemetryHeader(req, TELEMETRY_SURFACE_HEADER));
  }
  return { bearerOk, memoryTelemetry: { client, surface } };
}

/**
 * The completion owner for ONE tools/call invocation.
 *
 * Call it ONLY at the final response-envelope return of that invocation:
 *   const complete = createToolCallCompletion({ tool, context, recordToolCall });
 *   ... return complete(rawResult, envelope, { thrown: false, unknownTool: false }); ...
 * It returns the EXACT `responseEnvelope` reference it was handed, so it can wrap a return
 * expression without changing the response.
 *
 * `context.memoryTelemetry` is the internally stamped transport view (requestContext); when absent
 * (e.g. the stdio-embedded transport) both labels are `unknown`. `rawResult` is the tool's own
 * result, never the formatted envelope: a formatter that throws after a successful execution means
 * the success return never ran, so the catch branch's `thrown: true` is the FIRST completion this
 * invocation makes — and the guard makes any later one a no-op.
 *
 * `ok` is the LEGACY transport verdict and is decided by the FLAGS first, never by truthiness: a
 * `thrown`/`unknownTool` completion is a transport failure even when a non-null `rawResult` is
 * passed, while a typed domain refusal (or an `isError` result) WITHOUT a throw stays an RPC success —
 * RPC success and semantic success are separate facts.
 */
function createToolCallCompletion({ tool, context = null, recordToolCall, now = monotonicNow } = {}) {
  const startedAt = now();
  const telemetry = context && typeof context === 'object' ? context.memoryTelemetry : null;
  let completed = false;
  return function complete(rawResult, responseEnvelope, { thrown = false, unknownTool = false } = {}) {
    if (completed) return responseEnvelope;
    completed = true;
    try {
      // The REQUESTED tool name rides along. The observer never reads the call's
      // arguments or payload text, but it must know WHICH result-count policy applies to a
      // coverage-bearing read result — the name is a registered descriptor label, never caller input.
      const observation = observeToolResult(rawResult, { thrown, unknownTool, tool });
      const elapsed = Math.round(Number(now() - startedAt));
      recordToolCall({
        tool,
        client: normalizeClient(telemetry && telemetry.client),
        surface: normalizeSurface(telemetry && telemetry.surface),
        ms: Number.isFinite(elapsed) && elapsed > 0 ? elapsed : 0,
        ok: thrown !== true && unknownTool !== true && rawResult !== null,
        outcome: observation.outcome,
        reason: observation.reason,
      });
    } catch {
      // expected: telemetry is an observation of a call the caller already has an answer for — a
      // recorder/observation failure must never change that answer, so it is swallowed here and the
      // exception text is never surfaced.
    }
    return responseEnvelope;
  };
}

// ── Proxy-side label ownership ──────────────────────────────────────────────────────────────────
// The stdio transport cannot fit this logic in its own file (a per-file line ratchet), so the OWNER
// lives here: the caller is a one-line call each, and the labels are bounded process-derived facts.
//
// The client family comes from the MCP `initialize` clientInfo (the EXISTING family mapper in
// lib/helper-rules/cell-state.js) with the harness's own environment as the fallback — NEVER from a
// tools/call argument, so a caller cannot nominate its own label. The surface of a direct stdio
// call is the fixed `explicit`.

// The stdio process's own initialize clientInfo, captured once, when the client introduces itself.
let _clientInfo = null;

// The bounded client family of a clientInfo (or null when it is not a recognised family), using the
// EXISTING mapper for the two families it knows and a bounded name match for the rest. An
// unrecognised name is null — the caller records `unknown`, never a fabricated family.
function clientFamilyFromClientInfo(clientInfo) {
  const name = clientInfo && typeof clientInfo.name === 'string' ? clientInfo.name.trim().toLowerCase() : '';
  if (!name) return null;
  const lead = leadAgentFromClientInfo({ name });
  if (lead === 'codex' && name.includes('codex')) return 'codex';
  if (lead === 'claude' && name.includes('claude')) return 'claude';
  for (const family of ['gemini', 'cursor', 'opencode', 'dsh']) {
    if (name.includes(family)) return family;
  }
  return null;
}

// Remember the process's own initialize clientInfo (once; the first introduction wins, so a later
// message cannot relabel the transport). Accepts one message or a batch.
function rememberClientInfo(message) {
  if (_clientInfo) return;
  for (const item of (Array.isArray(message) ? message : [message])) {
    if (!item || typeof item !== 'object' || item.method !== 'initialize') continue;
    const info = item.params && item.params.clientInfo;
    if (!info || typeof info !== 'object' || typeof info.name !== 'string' || !info.name) continue;
    _clientInfo = info;
    return;
  }
}

/**
 * The stdio transport's OWN bounded telemetry labels, built from process-derived facts only: the
 * initialize clientInfo (when the client introduced itself) and the harness's environment. Never a
 * tools/call argument, so a caller cannot forge a label; an unproven fact stays `unknown`.
 */
function proxyTelemetryHeaders({ env = process.env } = {}) {
  let client = clientFamilyFromClientInfo(_clientInfo);
  if (!client) {
    if (env && env.CLAUDECODE) client = 'claude';
    else if (env && env.CODEX_THREAD_ID) client = 'codex';
  }
  return {
    'X-Memda-Memory-Client': client || 'unknown',
    'X-Memda-Memory-Surface': 'explicit',
  };
}

module.exports = {
  TELEMETRY_CLIENT_HEADER,
  TELEMETRY_SURFACE_HEADER,
  clientFamilyFromClientInfo,
  createToolCallCompletion,
  monotonicNow,
  proxyTelemetryHeaders,
  rememberClientInfo,
  requestContext,
};

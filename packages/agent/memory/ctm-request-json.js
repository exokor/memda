'use strict';

// Pure client helpers for the ctm-context-client parts, extracted verbatim from
// `ctm-context-client/parts/02-program-lane.js` (file-size extraction) and re-exported by that
// part. Both are pure -- no free `S`, no timers, no I/O -- so `requestJson`, which does own an abort
// timer, stays in the part, at the part's original ownership locator
// (`ctm-context-client/parts/02-program-lane.js:setTimeout#1`) in release/ownership-registry.json.

// Re-shapes a raw requestJson() throw (the part's own; it sets `err.status`/`err.body`) into an
// Error whose `.message` is exactly `<ctm error code>: <detail>` -- the shape mcp-server.js's
// existing tools/call catch-all wrapper (`Error: ${err.message}`) turns into the
// `Error: <code>: <detail>` text, with no bespoke per-tool error formatting.
function _wrapCtmDelegateError(err) {
  const body = err && err.body;
  // Delegate, worker-status, and dedicated worker-resume errors are normalized while
  // retaining the parsed safe CTM body for callers that need its structured code/status.
  const code = body && (body.error || body.reason || body.code);
  if (body && code) {
    const detail = String(body.detail || body.message || '').trim();
    const wrapped = new Error(detail ? `${code}: ${detail}` : String(code));
    wrapped.code = String(code);
    wrapped.detail = detail;
    wrapped.status = err.status;
    // resumeWorker needs the raw parsed body (its {ok:false, code, message,
    // retryable?} shape from submitPromptToSession) to relay it verbatim instead of
    // throwing -- keep it on the wrapped error alongside the derived message/code.
    wrapped.body = body;
    return wrapped;
  }
  return err;
}

// Reconstructs the flat worker-registry row shape `listWorkerRoutes` has always returned from the
// grouped `by_provider` projection (see the note in parts/02-program-lane.js). Pure: the
// payload and its own locals only.
function expandWorkerRegistry(payload) {
  const byProvider = (payload && payload.by_provider) || {};
  const rows = [];
  for (const providerId of Object.keys(byProvider)) {
    for (const entry of byProvider[providerId]) {
      // A 3-tuple carries this row's identity_id as its
      // third element (model-registry-worker-projection.js); absent for a
      // row that has no identity yet -- consumers treat '' as "ungrouped".
      const [modelId, displayName, identityId] = Array.isArray(entry) ? entry : [entry, null, null];
      rows.push({
        id: `${providerId}:${modelId}`,
        provider_id: providerId,
        model_id: modelId,
        display_name: displayName || modelId,
        identity_id: identityId || '',
        enabled: true,
      });
    }
  }
  return rows;
}

module.exports = { _wrapCtmDelegateError, expandWorkerRegistry };

'use strict';

// The
// preview SPLIT.
//
// Today one block in api-reviews.js both resolves the target and renders the answer, and it renders
// with the origin of whatever machine ran it. A box-owned document therefore cannot be previewed from
// the hub: the hub may hold a different file at the same path, and it is the hub's origin the
// browser can reach, not the box's. So the work divides in two:
//
//   `planPreview` — the RESOLUTION half (api-reviews.js:734-758 in the earlier layout): authorize the project,
//                    consult the scratchpad, resolve the file, require HTML, mint a preview scope.
//                    Returns a PLAIN JSON-SERIALIZABLE plan, so the box can answer it over the new
//                    `GET /api/reviews/file-preview-scope` route and the hub can render it locally.
//   `renderPreview` — the RENDER half: writes the bytes and headers the route writes today, using
//                    THIS request's origin (`previewNamespace(req, scope.id)`), which is what makes
//                    the hub's shell CSP name the HUB. `machine` is threaded into the chooser links
//                    so a box-owned document's next click routes back to the same box.
//
// This module never reads a local file for a remote target and never falls back — a caller
// either renders the plan it was handed or refuses.
//
// Dependency note: only lib/file-preview.js is required (a leaf of this family), so api-reviews.js and
// lib/review-owner-route.js can both depend on this module with no load-order edge.

const {
  resolutionStatusCode, resolvedIdentity, sendStaticResponse,
  previewErrorHtml, previewResolutionHtml, previewNamespace, previewShellHtml,
} = require('./file-preview');

// The local route's HTML failures (resolution + scope errors) share this policy.
const PREVIEW_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'self'";

/** api-reviews.js's `jsonResponse`, byte-for-byte: the JSON body and its two headers. */
function jsonResponse(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
  return true;
}

/**
 * The resolution half of the preview route.
 *
 * @param {string|null} project
 * @param {string|null} requestedPath
 * @param {string} sessionId
 * @param {{isAuthorizedReviewProject: Function, scratchpadIdentity: Function, resolveReviewFile: Function,
 *          createPreviewScope: Function}} deps
 * @returns {Promise<{kind:'invalid'|'denied'|'incomplete'|'unsupported', status:number, payload:object}
 *   | {kind:'resolution', status:number, result:object, project:string, requestedPath:string}
 *   | {kind:'scope-error', status:number, reason:string}
 *   | {kind:'shell', scope:{id:string, relPath:string}, identity:object}>}
 */
async function planPreview(project, requestedPath, sessionId, deps = {}) {
  const d = deps || {};
  if (!project || !requestedPath) {
    return { kind: 'invalid', status: 400, payload: { status: 'invalid', reason: 'project and path required' } };
  }
  if (!await d.isAuthorizedReviewProject(project, sessionId)) {
    return { kind: 'denied', status: 403, payload: { status: 'denied', reason: 'Invalid project path' } };
  }
  let result = d.scratchpadIdentity(requestedPath);
  try {
    if (!result) result = await d.resolveReviewFile(project, requestedPath, { sessionId });
  } catch (error) {
    // The route answered this through `reviewRouteError` (503 + `status:'incomplete'`); the plan
    // carries the same payload so the local bytes do not change with the split.
    const plan = {
      kind: 'incomplete',
      status: 503,
      payload: {
        status: 'incomplete',
        retryable: true,
        error: String(error?.message || error || 'Internal server error'),
        code: String(error?.code || 'route_error'),
      },
    };
    // The LOCAL route answers with the original error through reviewRouteError (its special cases:
    // request-control deferral, sqlite_busy Retry-After, the route-error sink). Non-enumerable, so a
    // box's JSON plan never carries it.
    Object.defineProperty(plan, 'cause', { value: error, enumerable: false });
    return plan;
  }
  if (result.status !== 'resolved') {
    // Rendered as the chooser/error page (HTML), which is why the plan carries the raw resolution.
    return { kind: 'resolution', status: resolutionStatusCode(result.status), result, project, requestedPath };
  }
  if (!/\.html?$/i.test(result.relPath)) {
    return { kind: 'unsupported', status: 400, payload: { status: 'unsupported', reason: 'preview requires HTML' } };
  }
  const scope = await d.createPreviewScope(result.root, result.canonicalPath, { granted: Boolean(result.grant) });
  if (scope.status !== 'ok') {
    return { kind: 'scope-error', status: resolutionStatusCode(scope.status), reason: scope.reason || scope.status };
  }
  return { kind: 'shell', scope: { id: scope.id, relPath: scope.relPath }, identity: resolvedIdentity(result) };
}

/**
 * Writes the answer for a plan, with THIS request's origin.
 *
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {object} plan             from `planPreview` (possibly JSON round-tripped off a box)
 * @param {{embed?: boolean, machine?: string}} [options]
 * @returns {true} always — the request was answered here.
 */
function renderPreview(req, res, plan, { embed = false, machine = '' } = {}) {
  if (!plan || typeof plan !== 'object') return jsonResponse(res, 500, { status: 'incomplete', retryable: true });
  if (plan.kind === 'shell') {
    const namespace = previewNamespace(req, plan.scope.id);
    sendStaticResponse(res, 200, previewShellHtml(plan.scope, plan.identity, { embed: !!embed }), 'text/html; charset=utf-8',
      `default-src 'none'; style-src 'unsafe-inline'; frame-src ${namespace}; script-src 'nonce-${plan.scope.id}'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-same-origin allow-scripts`);
    return true;
  }
  if (plan.kind === 'resolution') {
    sendStaticResponse(res, plan.status,
      previewResolutionHtml(plan.result, plan.project, plan.requestedPath, { machine }), 'text/html; charset=utf-8',
      PREVIEW_PAGE_CSP);
    return true;
  }
  if (plan.kind === 'scope-error') {
    sendStaticResponse(res, plan.status,
      previewErrorHtml('Preview unavailable', plan.reason), 'text/html; charset=utf-8', PREVIEW_PAGE_CSP);
    return true;
  }
  return jsonResponse(res, plan.status, plan.payload);
}

/** The box's answer to `GET /api/reviews/file-preview-scope`: the plan itself, 200 and JSON. */
function sendPlanJson(res, plan) {
  return jsonResponse(res, 200, plan);
}

module.exports = { planPreview, renderPreview, sendPlanJson, jsonResponse, PREVIEW_PAGE_CSP };

'use strict';

// The one decision that keeps a
// review-refusal 400 away from a NATIVE Claude lead.
//
// WHY. A native lead (token binding purpose `native-claude-passthrough`) with a routed subagent pick
// has its worker-alias request (the `WORKER_MODEL_ALIAS` literal, which lives only in
// lead-worker-picks.js) swapped onto the pick's route in oauth-proxy.js. When that route is
// chat-translate it cannot carry the client's own `safeguards`/`dangerous-tool-use-*` review request,
// so the block answers the registry 400. Claude Code 2.1.337 then latches server-side review OFF
// for the whole lead session (probe bin/probe-refusal-scope.js: lead_lost_review, session_latch_logged),
// and the lead refuses writes that need the check. The decline stops relying on that private client behaviour:
// the swap is DECLINED for exactly this request and it is served on the lead's own native path, where
// the review request is forwarded verbatim.
//
// This is a pure leaf: every input is a fact the call site already resolved, both helpers are injected
// (defaults are the real modules), and the predicate never throws. It is deliberately narrow -- a
// translated ROUTED lead keeps today's 400 (it launches with CLAUDE_CODE_AUTO_MODE_SERVER=0, so it does
// not ask), and a pick onto a passthrough (Anthropic-format) route still swaps because that transport
// can carry the review request.
//
// The declined request is served on the LEAD's OWN native model, so `lastLeadModel` must name one: the
// native Anthropic upstream does not know CTM's worker alias, and a lead with no remembered model has
// nothing to be served on. With no such model the predicate answers false and the existing swap (and
// its 400) is untouched.

const { selectUpstream: defaultSelectUpstream } = require('./routes');
const { serverReviewAsked: defaultServerReviewAsked } = require('./auto-mode-review');

const NATIVE_LEAD_PURPOSE = 'native-claude-passthrough';
const REVIEW_SWAP_DECLINE_REASON = 'server_review_needs_native';

/**
 * Should the pick-sourced worker swap be declined because this native lead's request asks for the
 * server-side review and the pick's route can only answer it with the review-refusal 400?
 *
 * True iff ALL of:
 *   * `leadBinding.purpose === 'native-claude-passthrough'`;
 *   * `workerSwap.swapped === true` and `workerSwap.source === 'pick'`;
 *   * `lastLeadModel` is a non-empty string -- there is a real native model to serve the request on
 *     (lead-worker-picks#lastLeadModel);
 *   * the resolved pick route is chat-translate for the Anthropic face
 *     (`selectUpstream(target, 'anthropic', model)?.mode === 'chat-translate'`);
 *   * the request itself asked for the review (`serverReviewAsked(body, headers) === true`).
 *
 * Null-safe and never throws: any missing or malformed input, or a helper that fails, answers `false`
 * and leaves the existing swap behaviour in place.
 *
 * @param {object} [opts]
 * @param {object|null} [opts.leadBinding] the token's lead binding projection (tokens.leadTokenBinding)
 * @param {object|null} [opts.workerSwap] the resolveWorkerAlias answer
 * @param {string|null} [opts.lastLeadModel] the lead's remembered native model (lead-worker-picks#lastLeadModel)
 * @param {object|null} [opts.target] the pick's resolved route (`routes.getRoute(workerSwap.alias)`)
 * @param {string} [opts.model] the pick's wire model id (`workerSwap.model`)
 * @param {unknown} [opts.body] the parsed request body
 * @param {unknown} [opts.headers] the caller's request headers
 * @param {Function} [opts.selectUpstream] injected transport decision (default routes.selectUpstream)
 * @param {Function} [opts.serverReviewAsked] injected review predicate (default auto-mode-review's)
 * @returns {boolean}
 */
function shouldDeclineSwapForReview(opts = {}) {
  try {
    // Destructure INSIDE the guard: an explicit `null` argument must answer false, never throw.
    const {
      leadBinding = null,
      workerSwap = null,
      lastLeadModel = null,
      target = null,
      model = null,
      body = null,
      headers = null,
      selectUpstream = defaultSelectUpstream,
      serverReviewAsked = defaultServerReviewAsked,
    } = opts || {};
    if (!leadBinding || leadBinding.purpose !== NATIVE_LEAD_PURPOSE) return false;
    if (!workerSwap || workerSwap.swapped !== true || workerSwap.source !== 'pick') return false;
    // Nothing to serve the request on: the native upstream would be handed CTM's own worker alias.
    if (typeof lastLeadModel !== 'string' || lastLeadModel === '') return false;
    const select = typeof selectUpstream === 'function' ? selectUpstream : defaultSelectUpstream;
    const asked = typeof serverReviewAsked === 'function' ? serverReviewAsked : defaultServerReviewAsked;
    const upstream = select(target, 'anthropic', model);
    if (!upstream || upstream.mode !== 'chat-translate') return false;
    return asked(body, headers) === true;
  } catch {
    // expected: the predicate is null-safe by contract; a caller value that makes an injected helper
    // throw must never turn a review-asking request into a proxy error -- decline NOTHING and let the
    // existing swap behaviour run.
    return false;
  }
}

/**
 * Run the decline decision at the call site and, when it holds, serve the request on the
 * lead's OWN remembered native model. The caller passes the facts it already resolved; the ONLY face
 * with the review request is the Anthropic one, so anything else is a no-op. Returns
 * `{ swapDeclined, rawBody }` -- `rawBody` is the rewritten body (a Buffer) when the swap was declined,
 * null otherwise, so the caller can assign it with one line. Mutates `parsedBody.model` and
 * `telemetry.workerSwapDeclined`, and writes the ONE `swap_declined` stderr line, exactly as the inline
 * block did before. `routes` / `leadWorkerPicks` are the real modules (injected for testability).
 *
 * @param {object} opts
 * @param {boolean} opts.nativeInterceptable the request is on the intercepted native endpoint
 * @param {boolean} opts.isAnthropicFace the request went through the Anthropic face
 * @param {object|null} opts.leadBinding the token's lead binding projection
 * @param {object|null} opts.workerSwap the resolveWorkerAlias answer
 * @param {string} opts.token the caller's token
 * @param {object} opts.parsedBody the parsed request body (mutated)
 * @param {object} opts.headers the caller's request headers
 * @param {object} opts.telemetry the request telemetry record (mutated)
 * @param {object} opts.routes the routes module (`getRoute`)
 * @param {object} opts.leadWorkerPicks the lead-worker-picks module (`lastLeadModel`, WORKER_MODEL_ALIAS)
 * @returns {{ swapDeclined: boolean, rawBody: Buffer|null }}
 */
function applyReviewSwapDecline({
  nativeInterceptable, isAnthropicFace, leadBinding, workerSwap, token, parsedBody, headers, telemetry, routes, leadWorkerPicks,
}) {
  if (!nativeInterceptable || !isAnthropicFace) return { swapDeclined: false, rawBody: null };
  const nativeLeadModel = leadWorkerPicks.lastLeadModel(token);
  const swapDeclined = shouldDeclineSwapForReview({
    leadBinding,
    workerSwap,
    lastLeadModel: nativeLeadModel,
    target: routes.getRoute(workerSwap.alias),
    model: workerSwap.model,
    body: parsedBody,
    headers,
  });
  if (!swapDeclined) return { swapDeclined: false, rawBody: null };
  // `swapped === true` means `parsedBody.model === WORKER_MODEL_ALIAS`, so the body is a real object
  // here. Rewriting it keeps the lead's review request (the headers) and sends a model the native
  // origin knows; every other field is untouched.
  parsedBody.model = nativeLeadModel;
  telemetry.workerSwapDeclined = REVIEW_SWAP_DECLINE_REASON;
  process.stderr.write(`[lead-worker-picks] swap_declined session=${leadBinding && leadBinding.ctmSessionId ? String(leadBinding.ctmSessionId).slice(0, 8) : '-'} reason=${REVIEW_SWAP_DECLINE_REASON}\n`);
  return { swapDeclined: true, rawBody: Buffer.from(JSON.stringify(parsedBody)) };
}

module.exports = {
  shouldDeclineSwapForReview,
  applyReviewSwapDecline,
  REVIEW_SWAP_DECLINE_REASON,
  NATIVE_LEAD_PURPOSE,
};

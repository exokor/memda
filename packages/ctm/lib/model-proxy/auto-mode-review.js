'use strict';

// The two protocol-boundary decisions the installed Claude client's server-side
// auto-mode review needs, kept as one cohesive, side-effect-free leaf.
//
//  * The client asks for server-side review with an own top-level `safeguards`
//    field and/or a `dangerous-tool-use-` beta token. A route CTM is translating
//    to a chat wire cannot carry that, so it negotiates honestly instead of
//    silently dropping it and letting the request reach an upstream that cannot run
//    the review. The wording of that 400 is MEASURED: a message
//    NAMING safeguards/dangerous-tool-use makes the client latch server review OFF
//    for its whole SESSION (a subagent refusal poisons the lead process), while the
//    registry's wording (lib/model-proxy/refusal-scope.js) is scoped to that one
//    CONVERSATION. Never name those tokens here -- see refusal-scope.js.
//    Native (passthrough) routes keep the original request untouched.
//  * A caller-provided `anthropic-beta` and the route's configured `anthropic-beta`
//    must be UNIONED, never replaced: a configured route could otherwise
//    overwrite the client's dangerous-tool-use / future extension tokens.
//
// Neither helper reads configuration, model names, headers of other names or the
// nested `classifier_context`: the request capability and the transport the caller
// already resolved are the only inputs.
//
// Adds the two bounded OBSERVATION primitives:
//
//  * reviewDiagnostic()/logReviewDiagnostic(): ONE finite line per review-requested
//    generation, built only from fixed enum labels, so no prompt, context, token, route,
//    model, verdict or raw error text can reach it. "results=present" means a field was
//    OBSERVED on the wire -- never that a tool is allowed or denied, that a server-side
//    review ran, or that anything was billed differently.
//  * BoundedJsonObservation: a presence-only side copy of a JSON response body whose cap
//    is checked BEFORE a chunk is retained. A chunk that does not fit is never held and
//    immediately drops everything already held, so a crossing chunk can never be parsed
//    and the observation stays "unobserved" instead of turning into a false negative.
//
// Adds the REQUEST-side half of the
// same line: `class=` (what kind of Claude Code request this was, read from the client's own headers, so
// a lead that keeps sending subagent-class requests is visible) and the three fields later changes fill
// (`review=`, `refusal=`, `scope=`). It also names the native-lead lane (`path=native-lead`) and the one
// predicate deciding whether a request asked for the server-side review at all (`serverReviewAsked`).

const { refusalEntry, refusalResponse } = require('./refusal-scope');

const BETA_HEADER = 'anthropic-beta';

function _isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Presence of the feature request, as the client itself states it: an own,
 * top-level `safeguards` property of a non-array object body. Only presence is
 * meaningful — null, an empty array and a populated object are all the client
 * asking for the same server-side review. Nested uses of the word (a tool result,
 * a message content block) are not this feature and are never inspected.
 * @param {unknown} body
 * @returns {boolean}
 */
function reviewRequested(body) {
  return _isPlainObject(body) && Object.hasOwn(body, 'safeguards');
}

/**
 * The honest negotiation for a translated route: `mode` is the transport
 * routes.selectUpstream already selected for this exact request, so only
 * 'chat-translate' (the mode that cannot represent the field) refuses. The
 * wording is the registry's conversation-scoped refusal (refusal-scope.js),
 * never a literal here -- a 400 that names the review tokens makes the client
 * latch server review off for its whole session.
 * @param {unknown} body
 * @param {string|null|undefined} mode
 * @param {unknown} headers
 * @returns {{status:number, body:{type:string, error:{type:string, message:string}}}|null}
 */
function unsupportedSafeguards(body, mode, headers) {
  if (mode !== 'chat-translate' || !serverReviewAsked(body, headers)) return null;
  return refusalResponse(refusalEntry('claude-code', 'server-review'));
}

// One header map contributes only its `anthropic-beta` values (any spelling),
// each value comma-split, whitespace-trimmed, empty parts dropped.
function _betaTokens(source) {
  if (!_isPlainObject(source)) return [];
  const tokens = [];
  for (const [name, value] of Object.entries(source)) {
    if (name.toLowerCase() !== BETA_HEADER) continue;
    for (const entry of Array.isArray(value) ? value : [value]) {
      if (typeof entry !== 'string') continue;
      for (const part of entry.split(',')) {
        const token = part.trim();
        if (token) tokens.push(token);
      }
    }
  }
  return tokens;
}

// One header value by case-insensitive name, or `undefined`. Node lower-cases incoming header names,
// but a caller-built map may spell them any way, so the lookup never relies on that.
function _headerValue(source, name) {
  if (!_isPlainObject(source)) return undefined;
  for (const [key, value] of Object.entries(source)) {
    if (key.toLowerCase() === name) return value;
  }
  return undefined;
}

/**
 * The request class the CLIENT stated for itself, read only from the two headers Claude Code sets:
 * `x-claude-code-request-class` (present only when the gateway hint headers are on) and
 * `x-claude-code-agent-id` (always non-empty on a subagent request).
 *
 * Closed by construction: the stated class is returned only when it is EXACTLY a member of
 * REQUEST_CLASSES, an agent-id-bearing request with no valid stated class is 'subagent', and anything
 * else -- an unrecognized class, a whitespace-only agent id, a non-object header map -- is 'unknown'.
 * No caller-supplied string is ever returned or interpolated.
 * @param {unknown} headers
 * @returns {string} one of REQUEST_CLASSES, or 'unknown'
 */
function requestClassFromHeaders(headers) {
  const stated = _headerValue(headers, REQUEST_CLASS_HEADER);
  if (_label(stated, REQUEST_CLASSES, null) !== null) return stated;
  const agentId = _headerValue(headers, AGENT_ID_HEADER);
  if (typeof agentId === 'string' && agentId.trim() !== '') return REQUEST_CLASS_SUBAGENT;
  return REVIEW_LABEL_UNKNOWN;
}

/**
 * Did this very request ask for the SERVER-SIDE review? Two client-side spellings mean the same thing
 * and both are answered from this one predicate: the own top-level `safeguards` field (`reviewRequested`)
 * and an `anthropic-beta` token in the `dangerous-tool-use-` family (`_betaTokens`). The nested,
 * unrelated uses of the word -- a tool result, a message content block -- are not this feature.
 * @param {unknown} body
 * @param {unknown} headers
 * @returns {boolean}
 */
function serverReviewAsked(body, headers) {
  return reviewRequested(body) || _betaTokens(headers).some((token) => token.startsWith(DANGEROUS_TOOL_USE_BETA_PREFIX));
}

/**
 * Union the beta tokens of every source map, in CALL ORDER, then keep any beta token the
 * destination already carries that no source named (appended last, so an unnamed caller's
 * tokens are never silently dropped). The first occurrence of each exact token wins, so
 * token order is stable; only `anthropic-beta` is touched and the result is written once
 * under the canonical lower-case name — duplicate case spellings of the same header never
 * reach the upstream.
 *
 * Wire token order is therefore a call-site contract: pass the maps in the order their
 * tokens should appear. The routed passthrough passes caller then configured route (so
 * `Object.assign`'s replacement of the caller's copy cannot reorder them); a resolver that
 * must keep the tokens already on `headers` ahead of a flag it adds passes `headers`
 * itself first, then the flag map.
 * @param {object} headers mutated in place
 * @param {...object} sources header maps, in the order their tokens should appear
 * @returns {object} headers
 */
function mergeAnthropicBetas(headers, ...sources) {
  if (!_isPlainObject(headers)) return headers;
  const tokens = [];
  const seen = new Set();
  const collect = (source) => {
    for (const token of _betaTokens(source)) {
      if (seen.has(token)) continue;
      seen.add(token);
      tokens.push(token);
    }
  };
  for (const source of sources) collect(source);
  collect(headers); // destination-only tokens survive, after every named source
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase() === BETA_HEADER) delete headers[name];
  }
  if (tokens.length) headers[BETA_HEADER] = tokens.join(',');
  return headers;
}

// ── Bounded observation ─
// The observation vocabulary is CLOSED. Every value below is normalized through these
// lists before it can reach the log line, so an unknown/fallback/hostile value degrades to
// a fixed label instead of being interpolated.
const REVIEW_PATH_KINDS = ['legacy', 'routed', 'native-lead'];
const REVIEW_TRANSPORTS = ['native', 'translated'];
const REVIEW_RESULTS = ['present', 'absent', 'unobserved', 'unsupported'];
const REVIEW_COMPLETIONS = ['complete', 'incomplete', 'unobserved'];
// The REQUEST-SIDE labels. A
// request class is what the Claude client itself stated (its own `x-claude-code-request-class`
// header, sent only when the gateway hint headers are on), never something inferred from a body; an
// agent-id-bearing request with no stated class is a subagent, and everything else is `unknown`.
const REQUEST_CLASSES = ['main', 'subagent', 'workflow', 'compaction', 'auxiliary', 'side_reply'];
const REQUEST_CLASS_SUBAGENT = 'subagent';
const REQUEST_CLASS_HEADER = 'x-claude-code-request-class';
const AGENT_ID_HEADER = 'x-claude-code-agent-id';
// The prefix of the `anthropic-beta` token the client sends when it wants the server-side review on
// its own request (the same capability the own top-level `safeguards` field asks for).
const DANGEROUS_TOOL_USE_BETA_PREFIX = 'dangerous-tool-use-';
const REVIEW_DECISIONS = ['requested', 'not_requested'];
const REVIEW_REFUSALS = ['conversation', 'none'];
const REVIEW_SCOPES = ['verified', 'unverified', 'unknown', 'none'];
const REVIEW_LABEL_UNKNOWN = 'unknown';
const REVIEW_LABEL_UNOBSERVED = 'unobserved';
// Same bound as the routed native usage side copy (anthropic-face.js): one
// observation buffer per relayed response, never a buffer proportional to the body.
const MAX_OBSERVED_JSON_BYTES = 4 * 1024 * 1024;

function _label(value, allowed, fallback) {
  return typeof value === 'string' && allowed.includes(value) ? value : fallback;
}

// 0 is the "no HTTP response was ever produced" status (client disconnect / fetch
// failure); anything that is not an integer in 0..599 is reported as 0, never echoed.
function _boundedStatus(status) {
  return Number.isInteger(status) && status >= 0 && status <= 599 ? status : 0;
}

/**
 * The one finite diagnostic line for a review-requested generation.
 *
 *   results    present     an own `safeguard_results` field was observed on the wire
 *              absent      a complete, successful response carried no such field
 *              unobserved  partial/malformed/oversized/interrupted/errored/not-seen
 *                          evidence -- never a presence or absence claim the observation
 *                          cannot support
 *              unsupported this transport cannot carry the server-side review
 *   completion complete    the whole response was observed to its terminal frame
 *              incomplete  a partial/interrupted/failed observation
 *              unobserved  nothing was observed at all
 *
 * A result is only ever present/absent together with completion=complete: the two axes are
 * one claim about the observation, never a claim about a tool decision or a billing effect.
 *
 * The four REQUEST-side labels append after `completion=`, always, in this fixed order:
 *
 *   class     the client's own stated request class (see requestClassFromHeaders); 'unknown' when it
 *             stated none, or stated one outside the closed set
 *   review    'requested' the request itself asked for the server-side review (own `safeguards`
 *             field, or a `dangerous-tool-use-` beta token); 'not_requested' otherwise. The default
 *             is 'requested', so a caller that reports a review cycle without saying cannot
 *             under-report one.
 *   refusal   'conversation' a conversation-scoped refusal was applied; 'none' otherwise
 *   scope     'verified' | 'unverified' | 'unknown' | 'none' -- the scope a later change fills
 *
 * Like every other field these are normalized through closed lists: a caller-supplied string is never
 * echoed, only ever replaced by the documented default.
 *
 * @param {{pathKind?:string,transport?:string,status?:number,results?:string,completion?:string,
 *   requestClass?:string,review?:string,refusal?:string,scope?:string}} fields
 * @returns {string} a string built only from the fixed labels above
 */
function reviewDiagnostic({ pathKind, transport, status, results, completion, requestClass, review, refusal, scope } = {}) {
  return `[model-proxy] auto_review path=${_label(pathKind, REVIEW_PATH_KINDS, REVIEW_LABEL_UNKNOWN)}`
    + ` transport=${_label(transport, REVIEW_TRANSPORTS, REVIEW_LABEL_UNKNOWN)}`
    + ` status=${_boundedStatus(status)}`
    + ` results=${_label(results, REVIEW_RESULTS, REVIEW_LABEL_UNOBSERVED)}`
    + ` completion=${_label(completion, REVIEW_COMPLETIONS, REVIEW_LABEL_UNOBSERVED)}`
    + ` class=${_label(requestClass, REQUEST_CLASSES, REVIEW_LABEL_UNKNOWN)}`
    + ` review=${_label(review, REVIEW_DECISIONS, 'requested')}`
    + ` refusal=${_label(refusal, REVIEW_REFUSALS, 'none')}`
    + ` scope=${_label(scope, REVIEW_SCOPES, 'none')}`;
}

/**
 * Emit the diagnostic exactly once. Callers own "exactly once per review-requested
 * generation"; this function owns "exactly one console.log call".
 * @param {object} fields see reviewDiagnostic
 */
function logReviewDiagnostic(fields) {
  console.log(reviewDiagnostic(fields));
}

/**
 * Presence of a review result, as the wire states it: an own `safeguard_results` property.
 * Only presence is meaningful -- null, [] and a populated array are all the same
 * observation. The field is never parsed, validated, copied or altered, and absence of
 * presence is never read as a verdict.
 * @param {unknown} value
 * @returns {boolean}
 */
function hasSafeguardResults(value) {
  return _isPlainObject(value) && Object.hasOwn(value, 'safeguard_results');
}

/**
 * Byte length of a chunk WITHOUT copying it, for the types the relay actually forwards
 * (`Buffer`, any `TypedArray`/`DataView`, `ArrayBuffer`, `string`). Anything else returns -1,
 * which makes `BoundedJsonObservation.push` fall back to measuring its own copy -- correct,
 * just not allocation-free, for an input this relay never produces.
 * @param {unknown} chunk
 * @returns {number} the byte length, or -1 when the type is unknown
 */
function _observedByteLength(chunk) {
  if (typeof chunk === 'string') return Buffer.byteLength(chunk);
  if (Buffer.isBuffer(chunk) || ArrayBuffer.isView(chunk) || chunk instanceof ArrayBuffer) return chunk.byteLength;
  return -1;
}

/**
 * Bounded, presence-only side copy of a JSON response body.
 *
 * The cap is checked BEFORE a chunk is retained AND BEFORE it is copied: the length is measured
 * on the caller's own bytes, so an over-cap body (the exact case this bound exists for) is never
 * allocated even once, and the bytes already held are dropped at once. An over-cap body can
 * therefore never be parsed from a partial prefix, which is how a truncated copy would look
 * complete. Retained bytes are always a copy, so the observation never aliases a forwarded chunk.
 */
class BoundedJsonObservation {
  constructor({ maxBytes = MAX_OBSERVED_JSON_BYTES } = {}) {
    this.maxBytes = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : MAX_OBSERVED_JSON_BYTES;
    this.chunks = [];
    this.bytes = 0;
    this.sawBytes = false;
    this.overflow = false;
  }

  /**
   * Retain a copy of one forwarded chunk, or refuse the whole observation.
   * @param {Buffer|Uint8Array|string} chunk
   */
  push(chunk) {
    if (this.overflow || chunk === null || chunk === undefined) return;
    const length = _observedByteLength(chunk);
    if (length === 0) return;
    if (length > 0) {
      // Measured first, copied only if it fits: the oversized chunk itself is never allocated.
      this.sawBytes = true;
      if (this.bytes + length > this.maxBytes) {
        this.overflow = true;
        this.chunks = [];
        this.bytes = 0;
        return;
      }
      this.chunks.push(Buffer.from(chunk)); // a copy: never aliases the forwarded chunk
      this.bytes += length;
      return;
    }
    // Unknown type: measure the copy itself, then apply the same cap rule.
    const piece = Buffer.from(chunk);
    if (piece.length === 0) return;
    this.sawBytes = true;
    if (this.bytes + piece.length > this.maxBytes) {
      this.overflow = true;
      this.chunks = [];
      this.bytes = 0;
      return;
    }
    this.chunks.push(piece);
    this.bytes += piece.length;
  }

  /** @returns {Buffer} the retained bytes; empty once overflow dropped them */
  buffer() {
    return Buffer.concat(this.chunks);
  }
}

/**
 * Presence-only verdict for a JSON body observation, in the same vocabulary as the SSE
 * observer's finishObservation(). Anything short of a complete, parseable observation is
 * "unobserved" -- never "present" and never "absent".
 * @param {{sawBytes?:boolean,overflow?:boolean,interrupted?:boolean,parseFailed?:boolean,parsed?:unknown}} state
 * @returns {{results:string,completion:string}}
 */
function jsonObservationVerdict({ sawBytes = false, overflow = false, interrupted = false, parseFailed = false, parsed } = {}) {
  const complete = sawBytes && !overflow && !interrupted && !parseFailed;
  return {
    results: complete ? (hasSafeguardResults(parsed) ? 'present' : 'absent') : REVIEW_LABEL_UNOBSERVED,
    completion: complete ? 'complete' : (sawBytes ? 'incomplete' : REVIEW_LABEL_UNOBSERVED),
  };
}

/**
 * Presence and completion describe the OBSERVATION, not the request's success: a negative
 * observation is only meaningful for a response the upstream actually answered with 2xx,
 * so an error/refusal response can never be reported as "absent".
 * @param {{results:string,completion:string}} verdict
 * @param {number} status
 * @returns {{results:string,completion:string}}
 */
function reviewVerdictForStatus(verdict, status) {
  if (!verdict || verdict.results !== 'absent') return verdict;
  if (Number.isInteger(status) && status >= 200 && status < 300) return verdict;
  return { results: REVIEW_LABEL_UNOBSERVED, completion: verdict.completion };
}

/**
 * A client that went away before its response finished can never yield a complete
 * observation, however the upstream ends. `res.write` on a response whose connection is
 * gone is not guaranteed to throw, so the relay OBSERVES the closure instead of relying on
 * a write failure -- an upstream that then reaches its normal EOF must still finalize as
 * interrupted rather than complete.
 *
 * Both listeners are installed once and removed by `stop()`; `interrupted()` additionally
 * consults the live stream state, so a caller that has not yet seen the event still cannot
 * claim completion for a response it already knows is gone.
 * @param {{once?:Function,removeListener?:Function,aborted?:boolean}|null|undefined} req
 * @param {{once?:Function,removeListener?:Function,destroyed?:boolean,writableEnded?:boolean}|null|undefined} res
 * @returns {{closed:()=>boolean,interrupted:()=>boolean,stop:()=>void}}
 */
function trackDownstreamClose(req, res) {
  let closed = false;
  const onAborted = () => { closed = true; };
  // A 'close' AFTER this response finished is the ordinary end of a keep-alive exchange,
  // not a premature closure: only an unfinished response counts.
  const onResponseClose = () => { if (!res || !res.writableEnded) closed = true; };
  if (req && typeof req.once === 'function') req.once('aborted', onAborted);
  if (res && typeof res.once === 'function') res.once('close', onResponseClose);
  return {
    closed: () => closed,
    interrupted: () => closed || Boolean(res && res.destroyed === true) || Boolean(req && req.aborted === true),
    stop: () => {
      if (req && typeof req.removeListener === 'function') req.removeListener('aborted', onAborted);
      if (res && typeof res.removeListener === 'function') res.removeListener('close', onResponseClose);
    },
  };
}

module.exports = {
  reviewRequested,
  serverReviewAsked,
  requestClassFromHeaders,
  REQUEST_CLASSES,
  unsupportedSafeguards,
  mergeAnthropicBetas,
  MAX_OBSERVED_JSON_BYTES,
  reviewDiagnostic,
  logReviewDiagnostic,
  hasSafeguardResults,
  BoundedJsonObservation,
  jsonObservationVerdict,
  reviewVerdictForStatus,
  trackDownstreamClose,
};

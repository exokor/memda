'use strict';

// Keep provider supplied prose out of client error messages and logs. Provider
// bodies may contain credentials, private prompt text, or internal URLs.
const SAFE_MESSAGES = Object.freeze({
  invalid_prompt: 'The request is invalid for this model.',
  context_length_exceeded: 'The request exceeds this model’s context limit.',
  insufficient_quota: 'The provider account has insufficient quota.',
  rate_limit_exceeded: 'The provider is rate limiting requests.',
  server_is_overloaded: 'The provider is temporarily overloaded.',
  server_error: 'The provider could not complete the request.',
  model_not_invocable: 'This route cannot invoke this model id; it needs the model’s inference-profile id.',
  model_access_denied: 'The route’s provider account denies access to this model.',
  model_not_found: 'This route does not serve this model id.',
  // The ONE plain-language line a
  // region-blocked 403 renders. It rides on the outcome's own `message`/`error.message`, which every
  // client-facing envelope site already reads, so no envelope site has to know about the hint and the
  // error type (`permission_error`) and the 403 status are untouched.
  provider_region_blocked: 'The model provider refused this request (HTTP 403). This usually means the provider is not available from your network\'s region; a VPN or proxy that exits in a supported region fixes it.',
});

// A provider 403 can be the PROVIDER's own region/availability refusal, relayed
// by native-claude-forwarder.js and folded to `model_access_denied` below -- not one of CTM's own local
// auth walls. A 403 whose prose names that refusal gains a machine-readable `hint` so one client line can
// name the likely cause. The prose that matched is never copied out (upstream-outcome.js:3-4 stands), and
// a region-less 403 or any other classification is byte-for-byte unchanged -- the key is simply absent.
const PROVIDER_REGION_BLOCK = /not available in your (country|region)|unsupported_country|not supported in your (country|region)|country where (it|this service|the service)('| i)s not supported|(country|region) (is )?not supported|geo[-_ ]?restrict|(country|region)[-_ ]?blocked/i;

const SAFE_CODE = /^[A-Za-z0-9_.-]{1,64}$/;
const SAFE_PROVIDER_CODES = new Set([
  'invalid_prompt', 'invalid_request', 'invalid_request_error', 'model_not_found',
  'context_length_exceeded', 'insufficient_quota', 'rate_limit_exceeded',
  'server_is_overloaded', 'overloaded_error', 'server_error', 'internal_error',
  'model_not_invocable', 'model_access_denied',
]);

function _stringCode(value) {
  if (typeof value === 'string' && SAFE_CODE.test(value)) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value).slice(0, 32);
  return null;
}

function _providerError(body) {
  if (!body || typeof body !== 'object') return null;
  const error = body.error;
  return error && typeof error === 'object' && !Array.isArray(error) ? error : null;
}

// Classification and the overflow-numbers reader must fold the SAME prose, or a body whose error
// lives at the top level (older vLLM / SGLang OpenAI-compatible servers: `{object, message, type, code}`)
// extracts its numbers but never classifies. `_providerError` wins when present; otherwise the body
// itself qualifies only when its `message` is a string. A numeric 5xx excludes that top-level fallback:
// a gateway relays its own failure prose ("Invalid response from provider"), and the generic `/invalid/`
// line would fold it into a non-retryable `invalid_prompt`, masking a retryable upstream fault the
// client should back off and retry.
function _errorSource(body, status) {
  const error = _providerError(body);
  if (error) return error;
  if (Number.isInteger(status) && status >= 500) return null;
  return body && typeof body === 'object' && typeof body.message === 'string' ? body : null;
}

// The one provider refusal that earns a hint. `folded` is the same code+message fold `_classify` uses,
// so the two cannot disagree about what the provider said. Only the fixed literal ever leaves here, and
// only for a numeric 403 already classified `model_access_denied` (the status is never changed).
function _regionBlockHint(status, code, message) {
  if (status !== 403) return null;
  const folded = `${code || ''} ${message || ''}`.toLowerCase();
  return PROVIDER_REGION_BLOCK.test(folded) ? 'provider_region_blocked' : null;
}

function _classify(code, status, message) {
  const folded = `${code || ''} ${message || ''}`.toLowerCase();
  // The overflow prose below includes the loose phrase "too many tokens",
  // which a genuine rate-limit message also uses, so a 429 is never an overflow -- but a 429 that names
  // exhausted quota IS a quota error, so the 429 guard skips only the overflow line, not the quota line.
  // The CLI's own overflow phrasing ("prompt is too long" / "input is too long") folds into the same line.
  const overflowProse = /context[_ -]?length|maximum context|too many tokens|prompt is too long|input is too long/.test(folded);
  if (overflowProse && status !== 429) return 'context_length_exceeded';
  if (/insufficient[_ -]?quota|quota[_ -]?exceeded|billing/.test(folded)) return 'insufficient_quota';
  // The trailing `|| status === 429` returns here so a 429 with no recognisable prose is
  // still a rate limit.
  if (/rate[_ -]?limit|too many requests/.test(folded) || status === 429) return 'rate_limit_exceeded';
  if (/overloaded|capacity[_ -]?exceeded/.test(folded)) return 'server_is_overloaded';
  // A permission denial does not clear
  // on retry, and a 400/422 naming on-demand/inference-profile is a route/model-id mismatch, not a bad
  // prompt. Both run after the four message-driven classes above (a 429 naming "inference profile" stays
  // rate_limit_exceeded) and before the generic invalid/4xx line. The provider's own prose is never copied.
  if (status === 401 || status === 403 || code === '401' || code === '403') return 'model_access_denied';
  if (/on-demand throughput|inference profile/.test(folded) && (status === 400 || status === 422 || code === '400' || code === '422')) return 'model_not_invocable';
  // A 404, or a 400/422 whose prose says the model ID ITSELF is unknown or
  // unreachable from this account, is the same verdict the document above describes — the route does
  // not serve this model id — and the switch has to name it truthfully instead of "the request is
  // invalid". Both run after the four message-driven classes and the two route/model-id lines, and
  // before the generic invalid/4xx line (which would otherwise swallow a 404 as invalid_prompt).
  if (status === 404 || code === '404') return 'model_not_found';
  if ((status === 400 || status === 422 || code === '400' || code === '422')
    && /model identifier is invalid|model[_ -]?not[_ -]?found|not found or your project does not have access/.test(folded)) return 'model_not_found';
  if (/invalid|model[_ -]?not[_ -]?found|history/.test(folded) || ['400', '404', '422'].includes(code) || [400, 404, 422].includes(status)) return 'invalid_prompt';
  return 'server_error';
}

function normalizeUpstreamOutcome({ body, status = null, interrupted = false, kind } = {}) {
  const numericStatus = Number.isInteger(status) ? status : null;
  const errorSource = _errorSource(body, numericStatus);
  const rawCode = _stringCode(errorSource && (errorSource.code ?? errorSource.type));
  const diagnosticCode = rawCode && (/^\d{1,5}$/.test(rawCode) || SAFE_PROVIDER_CODES.has(rawCode)) ? rawCode : null;
  const rawMessage = typeof (errorSource && errorSource.message) === 'string' ? errorSource.message.slice(0, 1024) : '';
  const classification = kind || (interrupted ? 'server_error' : _classify(rawCode, numericStatus, rawMessage));
  // Only the access-denied classification can carry the region hint, so no other kind's shape
  // (or status) can move. The key is present only when the provider prose named a region refusal.
  const hint = classification === 'model_access_denied' ? _regionBlockHint(numericStatus, rawCode, rawMessage) : null;
  const retryable = classification === 'rate_limit_exceeded'
    || classification === 'server_is_overloaded'
    || classification === 'server_error';
  // The region refusal answers with its own plain-language sentence. Every envelope site
  // already renders `message` (anthropic-face.js:539, responses-face.js:235, chat-upstream's SSE frames)
  // or spreads `error` (chat-response-translators.js:37), so no site needs a change. Every other
  // classification keeps its existing sentence. An overflow renders the CLI's own
  // sentence HERE -- the SSE parser's failures, `fail()`, both faces and the non-stream paths all read
  // this one field -- instead of the generic context-length line (which the CLI does not match on).
  // Only a non-5xx (or null status) overflow renders that literal. A 5xx whose prose happens to
  // match the overflow pattern is an upstream fault, so handing the CLI the overflow sentence would make
  // it start compaction on a provider outage; such a status keeps the generic safe sentence instead.
  const overflowLiteral = classification === 'context_length_exceeded'
    && (numericStatus === null || numericStatus < 500);
  const message = overflowLiteral
    ? anthropicOverflowMessage(overflowNumbers(body))
    : (hint ? SAFE_MESSAGES[hint] : (SAFE_MESSAGES[classification] || SAFE_MESSAGES.server_error));
  return {
    kind: classification,
    upstreamStatus: numericStatus,
    upstreamCode: diagnosticCode,
    retryable,
    ...(hint ? { hint } : {}),
    message,
    error: {
      type: classification,
      code: classification,
      message,
    },
  };
}

// ── The overflow contract ────────────────────────
// ONE implementation of the CLI's own overflow sentence, exported here and imported by every face
// that renders an overflow (the doc sketches it in anthropic-face.js/chat-upstream.js; placement
// deviation reported). `requested`/`limit` are the provider's extracted integers, or null.
function anthropicOverflowMessage({ requested, limit } = {}) {
  return (Number.isSafeInteger(requested) && Number.isSafeInteger(limit))
    ? `prompt is too long: ${requested} tokens > ${limit} maximum`
    : 'prompt is too long';
}

// Provider bodies may carry credentials (file header doctrine), so secret-shaped runs are removed
// BEFORE matching: an unanchored \d{3,9} must never lift digits out of a key into the client sentence.
const SECRET_RUN = /\b(?:sk|pk|rk|api)[-_][A-Za-z0-9_-]{6,}/gi;
// A URL is stripped the same way, so a URL's digits can never be read as one of the two counts
// (`131072 tokens (see https://x/1234567)` used to yield limit 1234567).
const URL_RUN = /https?:\/\/\S+/gi;
// The doc's pair regex (both captures 3..9 digits). Thousands separators are dropped first so
// "131,072 tokens ... 140,000 tokens" parses as (131072, 140000) rather than (140, 72).
const OVERFLOW_PAIR = /(\d{3,9})\s*(?:input\s*)?tokens?[^0-9]{1,40}?(\d{3,9})/;

// The prose to fold: `_errorSource` (the provider error object, else a top-level `{message, code, type}`
// body) -- the SAME source `normalizeUpstreamOutcome` classifies from. Folded exactly like
// `_classify` folds code+message.
function _overflowProse(body) {
  const source = _errorSource(body);
  if (!source) return '';
  const code = source.code ?? source.type;
  const codeText = typeof code === 'string' || typeof code === 'number' ? String(code) : '';
  const message = typeof source.message === 'string' ? source.message : '';
  return `${codeText} ${message}`.toLowerCase();
}

function _safeCount(value) {
  return Number.isSafeInteger(value) && value <= 1e9;
}

/**
 * The two integers in a provider overflow body, or `{requested: null, limit: null}`.
 * Never returns null itself and never copies provider prose. Deviation from the "first pair"
 * reading: an overflow is `requested > limit` by definition, so the larger capture is
 * `requested` -- an already-Anthropic-ordered body (`... 140000 tokens > 131072 maximum`) would
 * otherwise come out with its operands swapped.
 * @param {object|null} body parsed provider error JSON
 * @returns {object} the extracted pair; each member is `number|null`
 */
function overflowNumbers(body) {
  const prose = _overflowProse(body).replace(SECRET_RUN, '').replace(URL_RUN, '').replace(/(?<=\d),(?=\d)/g, '');
  const match = OVERFLOW_PAIR.exec(prose);
  if (!match) return { requested: null, limit: null };
  const first = Number(match[1]);
  const second = Number(match[2]);
  if (!_safeCount(first) || !_safeCount(second)) return { requested: null, limit: null };
  return { requested: Math.max(first, second), limit: Math.min(first, second) };
}

// The former `overflowedOutcome` stream-path wrap is gone -- `normalizeUpstreamOutcome`
// itself renders the CLI's own sentence for `context_length_exceeded`, so every consumer is already
// correct and no call site needs to re-wrap the outcome.
module.exports = { normalizeUpstreamOutcome, SAFE_MESSAGES, overflowNumbers, anthropicOverflowMessage };

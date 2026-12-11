'use strict';
const S = require('../state');
const pcomputeRetryable = require('./01-compute-retryable');
const MAX_RAW_MESSAGE_CHARS = 2000;

// An
// api-key / auth-token token counts as evidence of a credential fault ONLY when
// an error-ish word sits beside it. `lower` is the whole redacted body
// (collectStrings, :44-66), so a JSON FIELD NAME such as `"api_key"` — or a
// bare mention inside a 500 or a connection error — must not be enough to label
// the failure an auth fault. The alternatives named (`api[_ -]?key`,
// `authToken`, and `invalid[_ -]?(api[_ -]?)?key`, whose `api` group is
// optional) may therefore never stand alone.
const AUTH_ERROR_WORD = '(?:invalid|missing|expired|rejected|revoked|incorrect|malformed|bad|unauthori[sz]ed|not[\\s_-]*(?:found|valid|set|provided|accepted|recognized|recognised))';
const AUTH_CREDENTIAL = '(?:x[\\s_-]*api[\\s_-]*key|api[\\s_-]*key|auth[\\s_-]*token|authtoken|access[\\s_-]*token)';
const AUTH_PROSE_RE = new RegExp(
  [
    // "invalid api key", "missing api_key", "expired auth token", ...
    `${AUTH_ERROR_WORD}[\\s_-]*(?:value[\\s_-]*)?${AUTH_CREDENTIAL}`,
    // "api key not found", "api key is invalid", "auth token missing", ...
    `${AUTH_CREDENTIAL}[\\s_-]*(?:is[\\s_-]*|was[\\s_-]*|has[\\s_-]*been[\\s_-]*|not[\\s_-]*)?${AUTH_ERROR_WORD}`,
    // Unchanged alternatives: these are already phrase-specific, not bare names.
    'unauthori[sz]ed',
    'forbidden',
    'authentication',
    'could not resolve authentication method',
    'expected either apikey or authtoken',
    'oauth token not found',
    'claude auth login',
    'anthropic_api_key',
    'token refresh failed',
    'permission denied',
  ].join('|'),
  'i',
);

// The transport classes, named once so the prose-auth rule below can decline to
// preempt them and the branches further down can reuse the same predicates.
const CONNECT_PHASE_RE = /und_err_connect_timeout|connecttimeouterror|connect timeout|ehostunreach|enetunreach|ehostdown/i;
const TIMEOUT_RE = /timeout|timed out|etimedout|aborterror|aborted/i;
const UNAVAILABLE_RE = /overloaded|service unavailable|temporarily unavailable|unavailable/i;
const NETWORK_RE = /fetch failed|network|eai_again|enotfound|econnreset|socket hang up|connection refused|econnrefused/i;

function hasTransportEvidence(lower) {
  return CONNECT_PHASE_RE.test(lower)
    || TIMEOUT_RE.test(lower)
    || UNAVAILABLE_RE.test(lower)
    || NETWORK_RE.test(lower);
}

// Which predicate decided the auth bucket — the HTTP status or the
// (tightened) prose pattern. `null` for every non-auth type. Persisted verbatim
// by recordProviderFailureAlert (03-record-provider.js), so the store can tell a
// real 401 from a body that merely contained the word "api key".
function authSignalFor(type, status) {
  if (type === 'auth_forbidden') return 'status';
  if (type === 'auth_error') return status === 401 ? 'status' : 'prose';
  return null;
}



function providerLabel(provider) {
  const key = String(provider || '').toLowerCase();
  return S.PROVIDER_LABELS[key] || provider || 'AI provider';
}

function redactSecrets(value) {
  return String(value || '')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, 'sk-...redacted')
    .replace(/\bya29\.[A-Za-z0-9._-]{12,}\b/g, 'ya29...redacted')
    .replace(/\bAIza[A-Za-z0-9_-]{20,}\b/g, 'AIza...redacted')
    // Aligned with coding/failure-kinds.js FAILURE_DETAIL_REDACTIONS (security
    // follow-up): Slack/GitHub/AWS/JWT shapes.
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, 'xox...redacted')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, 'gh...redacted')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, 'AKIA...redacted')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, 'eyJ...redacted')
    .replace(/(api[_-]?key["'\s:=]+)[^"',\s]+/gi, '$1...redacted')
    // `Authorization` needs its own rule BEFORE the generic one. An auth header's
    // value is `<scheme> <credential>`, and the generic `[^\s,;]+` below stops at
    // the space — so it redacted the SCHEME and left the secret in place
    // ("Authorization: [REDACTED] <the actual bearer token>"). Worse, it is the
    // first layer of a three-layer chain: session-journal.js:148-150 runs this,
    // then redactSecretText, then its own `authorization:\s*(basic|bearer)` rule
    // — and both later layers key off the scheme keyword this one had just
    // overwritten, so all three failed together. Consume the optional scheme AND
    // the credential; a bare value with no scheme still matches the tail.
    .replace(/\b(authorization)(\s*[:=]\s*)(?:(?:basic|bearer|digest|negotiate|token|dpop|hoba|mutual|scram-sha-1|scram-sha-256|vapid|aws4-hmac-sha256)\s+)?[^\s,;]+/gi, '$1$2[REDACTED]')
    .replace(/\b(token|secret|password)(\s*[:=]\s*)[^\s,;]+/gi, '$1$2[REDACTED]')
    .slice(0, MAX_RAW_MESSAGE_CHARS);
}

function tryJson(value) {
  if (!value || typeof value !== 'string') return null;
  try { return JSON.parse(value); } catch { return null; }
}

function collectStrings(value, out = []) {
  if (value == null) return out;
  if (typeof value === 'string') {
    out.push(value);
    const parsed = tryJson(value);
    if (parsed) collectStrings(parsed, out);
    return out;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    out.push(String(value));
    return out;
  }
  if (Array.isArray(value)) {
    value.forEach((item) => collectStrings(item, out));
    return out;
  }
  if (typeof value === 'object') {
    for (const key of ['message', 'error', 'type', 'code', 'status', 'statusCode', 'details', 'body']) {
      if (Object.prototype.hasOwnProperty.call(value, key)) collectStrings(value[key], out);
    }
  }
  return out;
}

function extractStatus(err) {
  const candidates = [
    err?.status,
    err?.statusCode,
    err?.response?.status,
    err?.response?.statusCode,
    err?.error?.status,
    err?.error?.statusCode,
  ];
  for (const candidate of candidates) {
    const n = Number(candidate);
    if (Number.isFinite(n) && n >= 100 && n < 600) return n;
  }
  const message = String(err?.message || err || '');
  const m = message.match(/\b(?:api error|http|status)\s*[:#]?\s*(\d{3})\b/i);
  return m ? Number(m[1]) : null;
}

function extractRetryAfter(err) {
  const headers = err?.headers || err?.response?.headers;
  if (!headers) return null;
  const get = typeof headers.get === 'function'
    ? (name) => headers.get(name)
    : (name) => headers[name] || headers[name.toLowerCase()];
  const retryAfterMs = get('retry-after-ms');
  if (retryAfterMs && !Number.isNaN(Number(retryAfterMs))) return `${Math.round(Number(retryAfterMs) / 1000)}s`;
  const retryAfter = get('retry-after');
  if (!retryAfter) return null;
  const seconds = Number(retryAfter);
  if (!Number.isNaN(seconds)) return `${Math.round(seconds)}s`;
  const date = Date.parse(retryAfter);
  if (!Number.isNaN(date)) {
    const delta = Math.max(0, date - Date.now());
    return `${Math.ceil(delta / 1000)}s`;
  }
  return String(retryAfter).slice(0, 80);
}

function extractRetryAfterMs(err) {
  const directValue = err?.retryAfterMs ?? err?.retry_after_ms;
  const direct = Number(directValue);
  if (directValue != null && Number.isFinite(direct) && direct >= 0) return direct;
  const headers = err?.headers || err?.response?.headers;
  if (!headers) return null;
  const get = typeof headers.get === 'function'
    ? (name) => headers.get(name)
    : (name) => headers[name] ?? headers[name.toLowerCase()];
  const rawMs = get('retry-after-ms');
  if (rawMs != null && Number.isFinite(Number(rawMs))) return Math.max(0, Number(rawMs));
  const raw = get('retry-after');
  if (raw == null) return null;
  if (Number.isFinite(Number(raw))) return Math.max(0, Number(raw) * 1000);
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

// The gateway's own JSON body carries a `provider` field naming which
// upstream integration actually answered — distinct from `context.provider`,
// the type the CALLER asserted when it selected a route. Checked in order:
// a parsed body object (err.body / err.error — the OpenAI SDK's APIError
// exposes the parsed response body as `.error`; verify this against the SDK
// in use if the shape ever changes), the fetch-style `err.response.data`,
// then a JSON object embedded in `err.message` (SSE/CLI transports that only
// carry the raw text). Never throws; returns a lowercase string or null.
// Only a non-empty STRING `provider` field counts — an object/array/number
// there is a malformed body, not a provider name, and `String({})` would
// otherwise silently manufacture the literal "[object object]".
function _stringProviderField(value) {
  if (!value || typeof value !== 'object') return null;
  const provider = value.provider;
  return typeof provider === 'string' && provider.trim() ? provider.trim().toLowerCase() : null;
}

function upstreamProviderFromError(err) {
  if (!err) return null;
  const candidates = [err.body, err.error, err.response?.data];
  for (const candidate of candidates) {
    const fromObject = _stringProviderField(candidate);
    if (fromObject) return fromObject;
    if (typeof candidate === 'string') {
      const fromParsed = _stringProviderField(tryJson(candidate));
      if (fromParsed) return fromParsed;
    }
  }
  const fromMessage = _stringProviderField(typeof err.message === 'string' ? tryJson(err.message) : null);
  if (fromMessage) return fromMessage;
  return null;
}

function buildRawMessage(err) {
  const pieces = [];
  collectStrings(err?.responseBody, pieces);
  collectStrings(err?.body, pieces);
  collectStrings(err?.error, pieces);
  collectStrings(err?.cause, pieces);
  collectStrings(err?.message || err, pieces);
  const unique = [...new Set(pieces.map((part) => String(part || '').trim()).filter(Boolean))];
  return redactSecrets(unique.join('\n'));
}

// status/errorType/provider are optional constraints on a signature: when the
// signature specifies one AND the caller was able to extract a value for it,
// they must agree. When the caller could not extract a value (e.g. the
// SSE-frame path only ever hands us the message text), the constraint is
// treated as satisfied rather than as a mismatch — the message match alone is
// enough.
function matchProviderErrorSignature({ status, errorType, provider, message } = {}) {
  const text = String(message || '');
  if (!text) return null;
  for (const sig of S.PROVIDER_ERROR_SIGNATURES) {
    if (!sig.match.test(text)) continue;
    if (sig.status != null && status != null && sig.status !== status) continue;
    if (sig.errorType != null && errorType != null && sig.errorType !== errorType) continue;
    if (sig.provider != null && provider != null && String(sig.provider).toLowerCase() !== String(provider).toLowerCase()) continue;
    return sig;
  }
  return null;
}

// Best-effort provider error-type extraction, used only as an optional
// signature-matching constraint (never required — see matchProviderErrorSignature).
// Checks structured fields first, then falls back to scanning the already-collected,
// already-lowercased raw text for a JSON `"type":"..."` pair, preferring a value
// other than the SSE envelope's own `"type":"error"`.
function extractErrorType(err, lower) {
  const direct = [
    err?.errorType,
    err?.providerError?.errorType,
    err?.error?.type,
    err?.responseBody?.error?.type,
    err?.body?.error?.type,
    err?.cause?.error?.type,
    // An SSE frame may be envelope-only ({type:'error', message}) with no nested
    // error object, in which case the adapter carries the envelope itself — so
    // err.error.type is the literal 'error'. That is the WIRE event kind, not a
    // provider error type, and accepting it would MISMATCH (and therefore block)
    // any signature constrained on a real errorType, silently reintroducing the
    // fall-through this whole design exists to remove. Skip it and let the text
    // scan below, or no errorType at all, decide.
  ].find((v) => v && String(v) !== 'error');
  if (direct) return String(direct);
  if (lower) {
    const matches = [...String(lower).matchAll(/"type"\s*:\s*"([a-z0-9_-]+)"/gi)];
    const nonEnvelope = matches.find((m) => m[1] !== 'error');
    if (nonEnvelope) return nonEnvelope[1];
    if (matches[0]) return matches[0][1];
  }
  return null;
}

function classifyType(status, lower, opts = {}) {
  // The two
  // LOCAL refusals the turn path raises before any network call are decided by
  // the error's own code, ahead of every prose rule — a missing credential or an
  // identity no route serves must never be re-read as the generic 401
  // "rejected the configured credential" misdiagnosis this module removes.
  const refusalCode = String(opts.code || '').toUpperCase();
  if (refusalCode === 'PROVIDER_CREDENTIAL_MISSING') return 'credential_missing';
  if (refusalCode === 'MODEL_NO_SERVABLE_ROUTE') return 'model_no_servable_route';
  const signature = matchProviderErrorSignature({
    status,
    errorType: opts.errorType,
    provider: opts.provider,
    message: lower,
  });
  if (signature) return signature.type;
  if (/insufficient[_ -]?(quota|balance|funds)|quota exceeded|quota_exceeded|resource[_ -]?exhausted|billing|credit|prepayment credits are depleted/i.test(lower)) return 'quota_exceeded';
  if (status === 429 || /rate[_ -]?limit|too many requests|too_many_requests|rate_limit/i.test(lower)) return 'rate_limited';
  if ((status === 403 || /forbidden/i.test(lower)) && /portkey/.test(lower)) return 'route_forbidden';
  // A tool NAME the provider refuses to accept is always a Memda harness bug:
  // we chose that string, so no retry, credential change or provider switch can
  // help. It classified as the generic 'provider_rejected' bucket, which told the user
  // "the AI provider
  // rejected the request" and pointed them at Setup — blaming the provider for
  // our own malformed catalog. Checked before the model_unavailable rules
  // below, whose invalid_request_error prose regex can otherwise swallow it.
  if (/\btools(?:\.\d+|\[\d+\])[\s\S]{0,80}\bname\b[\s\S]{0,120}(?:should match|must match|does not match|pattern|invalid)/i.test(lower)) {
    return 'tool_schema';
  }
  // Split the auth bucket at the standard's seam. A 401 is the
  // provider rejecting the configured credential. A 403 is NOT a credential
  // fault — RFC 9110 section 15.5.4: "authenticating or re-authenticating makes no
  // difference", the failure is tied to application logic — so it gets its own
  // type, whose copy never tells the user to update their API key.
  if (status === 401) return 'auth_error';
  if (status === 403) return 'auth_forbidden';
  // The prose auth rule must NOT preempt a transport failure
  // that merely mentions an auth word — a connection error whose text contains
  // "unauthorized" is still 'network'. Prose auth is the last resort, consulted
  // only when the body carries no transport evidence at all.
  if (!hasTransportEvidence(lower) && AUTH_PROSE_RE.test(lower)) return 'auth_error';
  if (
    status === 404
    || /model .*not found|not_found_error|model_not_found|does not exist|unknown model/i.test(lower)
    || /(?:model|mode)[\s\S]{0,80}(?:not available|not supported|unavailable|unsupported|invalid|unknown|does not exist)/i.test(lower)
    || /invalid_request_error[\s\S]{0,80}(?:model|mode)|(?:model|mode)[\s\S]{0,80}invalid_request_error/i.test(lower)
  ) return 'model_unavailable';
  if (/context length exceeded|context_length_exceeded|maximum context|token limit/i.test(lower)) return 'context_window';
  // Anthropic (and providers with the same contract) 400s when an assistant
  // tool_use block isn't answered by a tool_result in the immediately
  // following message. This is always a Memda harness bug in how the
  // message array was assembled, never a provider/credential problem — so it
  // needs its own actionable message instead of falling through to the
  // generic 400 "provider_rejected" bucket, which has no messageForType case.
  if (
    /tool_use[\s\S]{0,240}(?:without[\s\S]{0,80}tool_result|corresponding[\s\S]{0,40}tool_result)/i.test(lower)
    || /tool_result[\s\S]{0,240}(?:without[\s\S]{0,80}tool_use|missing[\s\S]{0,80}tool_use|corresponding[\s\S]{0,40}tool_use)/i.test(lower)
  ) return 'tool_pairing';
  // Connect-phase failures mean the endpoint was never reached (DNS, routing,
  // VPN-only gateways). They must classify as 'network' even though undici
  // spells them "Connect Timeout Error" — the generic 'timeout' advice
  // ("switch provider/model") is wrong when nothing ever connected.
  if (CONNECT_PHASE_RE.test(lower)) return 'network';
  if (status === 408 || TIMEOUT_RE.test(lower)) return 'timeout';
  if (status === 529 || status === 503 || UNAVAILABLE_RE.test(lower)) return 'provider_unavailable';
  if (NETWORK_RE.test(lower)) return 'network';
  if (status && status >= 500) return 'provider_unavailable';
  if (status && status >= 400) {
    // Nothing in the signature table or the prose regexes above matched — log
    // just enough to extend PROVIDER_ERROR_SIGNATURES next time, never the
    // full payload (it may carry account/workspace details). Deliberately not
    // wrapped in try/catch: every value below is a primitive or null, so
    // JSON.stringify cannot throw, and a new empty catch here would push this
    // file further past its silent-catch ceiling.
    console.warn(
      '[provider-error] unmatched 4xx classified as provider_rejected:',
      JSON.stringify({ status, errorType: opts.errorType || null, messageHead: String(lower || '').slice(0, 120) }),
    );
    return 'provider_rejected';
  }
  return 'provider_error';
}

function messageForType(type, context = {}) {
  const rawLower = String(context.rawMessage || '').toLowerCase();
  switch (type) {
    case 'rate_limited':
      return {
        title: 'AI provider rate limited',
        body: 'The provider rejected the request because it is rate limited. Wait and retry, or switch provider/model in Setup.',
      };
    case 'quota_exceeded':
      if (/no resource package|please recharge/.test(rawLower)) {
        return {
          title: 'AI provider resource package missing',
          body: 'The provider rejected the API request because this key has no available API resource package or balance. Recharge the API account/resource package or switch provider/model in Setup.',
        };
      }
      return {
        title: 'AI provider quota exhausted',
        body: 'The provider rejected the request because the account quota or credits are exhausted. Update billing or switch provider/model in Setup.',
      };
    case 'auth_error':
      return {
        title: 'AI provider authentication failed',
        body: 'The provider rejected the configured credential. Update the API key/token in Setup, then retry.',
      };
    // A 403 is a policy/authority refusal, not a credential fault.
    // RFC 9110 section 15.5.4: re-authenticating makes no difference — so this copy
    // must never tell the user to update the API key.
    case 'auth_forbidden':
      return {
        title: 'AI provider refused the request',
        body: 'The provider refused this request by policy or authority (HTTP 403). Re-authenticating will not change it — check the account, workspace, or route permissions, or switch provider/model in Setup.',
      };
    // The two refusals raised LOCALLY, before any request — a
    // vendor with no key on this machine, or an identity no route serves. They
    // must never be re-worded as "rejected the configured credential" (that is
    // the exact production misdiagnosis this module removes).
    case 'credential_missing':
      return {
        title: 'No API key for this provider',
        body: `No API key for ${context.providerName || 'this provider'} on this machine. Pick a gateway route for this model or add a key in Setup.`,
      };
    case 'model_no_servable_route':
      return {
        title: 'No route serves this model',
        body: context.rawMessage || 'No route on this machine serves this model. Pick another model, or add a key in Setup.',
      };
    case 'route_forbidden':
      return {
        title: 'AI route is forbidden',
        body: 'The configured gateway route rejected this provider/model. Check the Portkey route, workspace access, or switch provider/model in Setup.',
      };
    case 'model_unavailable':
      return {
        title: 'AI model unavailable',
        body: 'The selected model is not available from the configured provider. Change the model in this session\'s model chip, or in Setup, then retry.',
      };
    case 'context_window':
      return {
        title: 'AI request exceeded context',
        body: 'The provider rejected the request because the conversation or attachments exceed the model context window. Shorten the prompt or switch to a larger-context model.',
      };
    case 'timeout':
      return {
        title: 'AI provider timed out',
        body: 'The provider did not answer before the timeout. Retry, or switch provider/model if this keeps happening.',
      };
    case 'provider_deadline':
      return {
        title: 'AI provider request deadline reached',
        body: 'The provider did not complete the request before Memda\'s request deadline. Continue the run to try again, or switch provider/model if this repeats.',
      };
    case 'network':
      return {
        title: 'AI provider network error',
        body: 'Memda could not reach the provider endpoint. Check connectivity (VPN if the endpoint is internal), the base URL, or local provider status, then retry.',
      };
    case 'provider_unavailable':
      return {
        title: 'AI provider unavailable',
        body: 'The provider is currently unavailable or overloaded. Retry later, or switch provider/model in Setup.',
      };
    case 'provider_unavailable_local':
      return {
        title: 'No AI provider available',
        body: 'Providers are configured, but every provider is currently marked unhealthy. Check Setup or wait for health checks to recover.',
      };
    case 'tool_schema': {
      // The provider names only an ordinal. annotateProviderToolOrdinal (see
      // llm/tool-name-codec.js) resolves it against the catalog we sent; when
      // that succeeded, say WHICH tool, because the ordinal alone leaves the
      // failure undiagnosable.
      const named = context.toolName
        ? ` The rejected tool is "${context.toolName}".`
        : ' The offending tool could not be resolved from the request.';
      return {
        title: 'Memda sent a tool the provider refused',
        body: 'Memda built a tool catalog the provider rejected as malformed — this is a Memda harness bug, not a provider or credential problem, and retrying the same request will not help.'
          + `${named} Report it with the tool name.`,
      };
    }
    case 'tool_pairing':
      return {
        title: 'AI request had an invalid tool sequence',
        body: 'Memda assembled an invalid tool_use/tool_result sequence before sending it to the provider — this is a Memda harness bug, not a provider or credential problem. Retry the request; if it keeps happening, report it.',
      };
    case 'provider_rejected':
      // Raw provider JSON must NOT be concatenated into the primary sentence —
      // it is still available on the `rawMessage` field for the disclosure UI.
      // This is the last-resort bucket; the body must always name a next
      // action instead of dead-ending on "will not help".
      return {
        title: 'AI provider rejected the request',
        body: 'The provider rejected the request as invalid and retrying the same request will not help. '
            + 'Review the raw provider error, then adjust the request or switch provider/model in Setup.',
      };
    default:
      return {
        title: 'AI provider failed',
        body: 'Memda could not get a response from the configured provider. Review the raw provider error, then retry or switch provider/model in Setup.',
      };
  }
}

function classifyProviderError(err, context = {}) {
  const causeChain = [];
  const seenCauses = new Set();
  let cause = err;
  while (cause && causeChain.length < 3 && !seenCauses.has(cause)) {
    seenCauses.add(cause);
    const message = redactSecrets(String(cause.message || cause)).replace(/\s+/g, ' ').trim();
    if (message) causeChain.push(message.slice(0, 120));
    cause = cause.cause;
  }
  let endpointHost = '';
  try {
    const endpoint = context.baseUrl || context.endpoint
      || err?.baseUrl || err?.endpoint
      || err?.providerError?.baseUrl || err?.providerError?.endpoint || '';
    if (endpoint) endpointHost = new URL(String(endpoint)).host.slice(0, 255);
  } catch { /* expected: endpointHost stays '', which is already how this function represents "no endpoint host available" when context/err carries no endpoint at all — an unparseable URL degrades to the same state */ }
  if (err?.providerError && typeof err.providerError === 'object') {
    const existing = err.providerError;
    const status = existing.status ?? extractStatus(err) ?? extractStatus(err?.cause);
    const retryAfterMs = existing.retryAfterMs ?? extractRetryAfterMs(err);
    const channelCode = String(existing.channelCode || (err?.code === 'AI_PROVIDER_ERROR' ? '' : err?.code) || '');
    const channelName = String(existing.channelName || err?.name || '');
    const existingAuthSignal = existing.auth_signal ?? authSignalFor(existing.type, status);
    return {
      ...existing,
      status,
      retryAfterMs,
      channelCode,
      channelName,
      endpointHost: String(existing.endpointHost || endpointHost || ''),
      causeChain: Array.isArray(existing.causeChain) ? existing.causeChain.slice(0, 3) : causeChain,
      auth_signal: existingAuthSignal,
      retryable: existing.retryable ?? pcomputeRetryable.computeRetryable(existing.type, status, { authSignal: existingAuthSignal }),
    };
  }
  const status = extractStatus(err) ?? extractStatus(err?.cause);
  const rawMessage = buildRawMessage(err);
  const lower = rawMessage.toLowerCase();
  const channelCode = String(err?.code || '');
  const provider = context.provider || err?.provider || err?.providerType || null;
  const model = context.model || err?.model || null;
  const errorType = extractErrorType(err, lower);
  const signature = matchProviderErrorSignature({ status, errorType, provider, message: lower });
  let inferredType = classifyType(status, lower, { errorType, provider, code: channelCode });
  if (channelCode === 'MEMDA_REQUEST_DEADLINE') inferredType = 'provider_deadline';
  else if (['MEMDA_STREAM_STALL', 'MEMDA_STREAM_IDLE', 'MEMDA_REQUEST_TIMEOUT', 'MEMDA_TURN_TIMEOUT'].includes(channelCode)) {
    inferredType = 'timeout';
  }
  const type = context.type || inferredType;
  // Record which predicate decided the auth bucket, for the store to read.
  const authSignal = authSignalFor(type, status);
  // NOTE: the outer `code` field is the pre-existing `AI_PROVIDER_ERROR`
  // discriminator (coding-orchestrator.js and callers key off it) — it is
  // NOT the signature's code, so the new per-signature identifier lives on
  // `signatureCode` instead of overwriting it. `signature.type === type`
  // guards against a caller-supplied `context.type` overriding the signature
  // match: the custom title/body/remediation only apply when the signature
  // actually decided the final type.
  const matched = signature && signature.type === type ? signature : null;
  // Set by annotateProviderToolOrdinal at the provider boundary. Read off the
  // error rather than re-parsed here: only the client knows the tool array that
  // was actually on the wire, and the ordinal is meaningless without it.
  const toolName = typeof err?.providerToolName === 'string' ? err.providerToolName : null;
  const toolOrdinal = Number.isInteger(err?.providerToolOrdinal) ? err.providerToolOrdinal : null;
  const toolDetail = typeof err?.providerToolDetail === 'string' ? err.providerToolDetail : '';
  const signatureCode = matched ? matched.code : '';
  const remediation = matched ? { label: matched.actionLabel, url: matched.actionUrl } : null;
  // `providerName` is resolved before the copy so the two refusal types
  // (credential_missing / model_no_servable_route) can name the provider in
  // their body; `model_no_servable_route` echoes the error's own message instead.
  const providerName = providerLabel(provider);
  const copy = matched
    ? {
      title: matched.title,
      body: matched.body.split('${model}').join(model || 'This model'),
    }
    : messageForType(type, { rawMessage, toolName, providerName });
  const providerId = context.providerId || err?.providerId || err?.provider_id || null;
  const registryId = context.registryId || err?.registryId || err?.registry_id || null;
  const routeLabel = context.routeLabel || err?.routeLabel || err?.route_label || null;
  const connectionKind = context.connectionKind || err?.connectionKind || err?.connection_kind || null;
  const modelSuffix = model ? ` (${model})` : '';
  const retryAfter = extractRetryAfter(err);
  const retryAfterMs = extractRetryAfterMs(err);
  const retrySuffix = retryAfter ? ` Retry after ${retryAfter}.` : '';
  // The upstream body's own "provider" field is ground truth for WHICH
  // integration actually answered — a mismatch vs the asserted `context.provider`
  // means the gateway routed the request to the wrong integration (e.g. an
  // OpenAI-typed row served by the Anthropic integration behind Portkey). Route
  // ids (context.providerId) are the only identifier the caller has for "behind
  // which route" — routeLabel is the human label when one is known.
  const upstream_provider = upstreamProviderFromError(err);
  const route_id = context.providerId || null;
  const mismatchRouteLabel = context.routeLabel || route_id;
  const upstreamMismatch = !!upstream_provider && upstream_provider !== String(context.provider || '').toLowerCase();
  const mismatchModelClause = model ? `, which has no model ${model}` : '';
  const userMessage = upstreamMismatch
    ? `${providerName}${modelSuffix}: the gateway sent this request to ${upstream_provider}${mismatchModelClause}. Check the Portkey integration behind route ${mismatchRouteLabel}.`
    : `${providerName}${modelSuffix}: ${copy.body}${retrySuffix}`;
  return {
    code: 'AI_PROVIDER_ERROR',
    signatureCode,
    remediation,
    channelCode,
    channelName: String(err?.name || ''),
    type,
    auth_signal: authSignal,
    severity: type === 'context_window' ? 'warning' : 'error',
    title: copy.title,
    message: copy.body,
    userMessage,
    upstream_provider,
    route_id,
    rawMessage,
    status,
    provider,
    providerId,
    registryId,
    routeLabel,
    connectionKind,
    model,
    retryAfter,
    retryAfterMs,
    endpointHost,
    causeChain,
    toolName,
    toolOrdinal,
    toolDetail,
    retryable: pcomputeRetryable.computeRetryable(type, status, { authSignal }),
    actionLabel: 'Open Setup',
    actionUrl: '/setup.html',
    createdAt: new Date().toISOString(),
  };
}

function decorateProviderError(err, context = {}) {
  const original = err instanceof Error ? err : new Error(String(err || 'AI provider failed'));
  const providerError = classifyProviderError(original, context);
  const base = new Error(original.message || providerError.userMessage || 'AI provider failed');
  base.name = original.name || base.name;
  if (original.stack) base.stack = original.stack;
  base.providerError = providerError;
  base.code = 'AI_PROVIDER_ERROR';
  if (providerError.status || original.status) base.status = providerError.status || original.status;
  try { base.cause = original; } catch { /* expected: base is returned on the next line either way, fully populated with name/stack/providerError/code/status — a failed cause assignment (e.g. a non-configurable inherited cause accessor) only means the returned error is missing the extra .cause link, not any of its primary fields */ }
  return base;
}

function unavailableProviderError(providers = [], context = {}) {
  const details = providers
    .map((provider) => {
      const label = provider.providerType || provider.providerId || 'provider';
      return `${label}: ${provider.lastError || provider.status || 'unhealthy'}`;
    })
    .join('\n');
  const err = new Error(details || 'No configured AI provider is currently available');
  err.status = 503;
  return decorateProviderError(err, {
    ...context,
    type: 'provider_unavailable_local',
    provider: context.provider || providers[0]?.providerType || null,
  });
}

function toApiPayload(err, context = {}) {
  const providerError = classifyProviderError(err, context);
  return {
    error: providerError.title,
    message: providerError.userMessage,
    code: 'AI_PROVIDER_ERROR',
    providerError,
  };
}
exports.providerLabel = providerLabel;
exports.redactSecrets = redactSecrets;
exports.tryJson = tryJson;
exports.collectStrings = collectStrings;
exports.extractStatus = extractStatus;
exports.extractRetryAfter = extractRetryAfter;
exports.extractRetryAfterMs = extractRetryAfterMs;
exports._stringProviderField = _stringProviderField;
exports.upstreamProviderFromError = upstreamProviderFromError;
exports.buildRawMessage = buildRawMessage;
exports.matchProviderErrorSignature = matchProviderErrorSignature;
exports.extractErrorType = extractErrorType;
exports.classifyType = classifyType;
exports.messageForType = messageForType;
exports.classifyProviderError = classifyProviderError;
exports.decorateProviderError = decorateProviderError;
exports.unavailableProviderError = unavailableProviderError;
exports.toApiPayload = toApiPayload;

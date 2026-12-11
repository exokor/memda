'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  classifyProviderError,
  classifyProviderErrorChannel,
  decorateProviderError,
  redactSecrets,
  toApiPayload,
  upstreamProviderFromError,
  PROVIDER_ERROR_CHANNELS,
  PROVIDER_ERROR_SIGNATURES,
} = require('../llm/provider-error');
// Needs the two other places a type must be mapped, directly.
const { computeRetryable } = require('../llm/provider-error/parts/01-compute-retryable');
const { IMMEDIATE_CIRCUIT_ERROR_TYPES } = require('../llm/provider-health-state');

test('classifyProviderError identifies rate limit failures with raw diagnostics', () => {
  const err = new Error('API error 429: {"error":{"type":"too_many_requests","message":"rate limit exceeded"}}');
  err.status = 429;
  err.responseBody = '{"error":{"type":"too_many_requests","message":"rate limit exceeded"}}';

  const issue = classifyProviderError(err, { provider: 'deepseek', model: 'deepseek-v4-pro' });

  assert.equal(issue.code, 'AI_PROVIDER_ERROR');
  assert.equal(issue.type, 'rate_limited');
  assert.equal(issue.provider, 'deepseek');
  assert.equal(issue.model, 'deepseek-v4-pro');
  assert.match(issue.title, /rate limited/i);
  assert.match(issue.userMessage, /DeepSeek/);
  assert.match(issue.rawMessage, /too_many_requests/);
});

test('classifyProviderError separates quota failures from generic 429', () => {
  const err = new Error('API error 429: insufficient_quota: prepayment credits are depleted');
  err.status = 429;

  const issue = classifyProviderError(err, { provider: 'openai', model: 'gpt-5.4-mini' });

  assert.equal(issue.type, 'quota_exceeded');
  assert.match(issue.title, /quota/i);
});

test('classifyProviderError treats a depleted balance as quota_exceeded, not a generic 402', () => {
  const err = new Error('402 Insufficient Balance');
  err.status = 402;

  const issue = classifyProviderError(err, { provider: 'deepseek', model: 'deepseek-v4-flash' });

  assert.equal(issue.type, 'quota_exceeded');
  assert.match(issue.title, /quota/i);
});

test('classifyProviderError explains Z.AI missing resource packages distinctly from usage quota', () => {
  const err = new Error('Insufficient balance or no resource package. Please recharge.');
  err.status = 429;

  const issue = classifyProviderError(err, { provider: 'zai', model: 'glm-5.2' });

  assert.equal(issue.type, 'quota_exceeded');
  assert.match(issue.title, /resource package/i);
  assert.match(issue.userMessage, /API resource package|balance/i);
  assert.match(issue.userMessage, /Recharge the API account/);
});

test('classifyProviderError treats aborted provider calls as timeouts', () => {
  const issue = classifyProviderError(new Error('provider request aborted'), {
    provider: 'deepseek',
    model: 'deepseek-v4-flash',
  });

  assert.equal(issue.type, 'timeout');
  assert.match(issue.title, /timed out/i);
});

test('classifyProviderError treats an undici connect-timeout as network (endpoint unreachable), not timeout', () => {
  // Real shape thrown by global fetch when the TCP connect never completes
  // (e.g. a corp/VPN-only gateway from outside the VPN): TypeError "fetch
  // failed" with an undici ConnectTimeoutError cause. The "timeout" word in
  // the cause must NOT win over the connect-phase evidence — the provider was
  // never reached, so "switch provider/model" advice is wrong and
  // "check connectivity/VPN/base URL" is right.
  const cause = new Error('Connect Timeout Error (attempted addresses: 192.0.2.1:443, timeout: 10000ms)');
  cause.name = 'ConnectTimeoutError';
  cause.code = 'UND_ERR_CONNECT_TIMEOUT';
  const err = new TypeError('fetch failed');
  err.cause = cause;

  const issue = classifyProviderError(err, { provider: 'anthropic', model: 'claude-opus-4-8' });

  assert.equal(issue.type, 'network');
  assert.match(issue.title, /network/i);
  assert.match(issue.userMessage, /reach the provider endpoint/i);
});

test('classifyProviderError keeps host-unreachable connect failures as network', () => {
  const err = new TypeError('fetch failed');
  err.cause = Object.assign(new Error('connect EHOSTUNREACH 192.0.2.3:443'), { code: 'EHOSTUNREACH' });

  const issue = classifyProviderError(err, { provider: 'anthropic', model: 'claude-opus-4-8' });

  assert.equal(issue.type, 'network');
});

test('decorateProviderError and toApiPayload preserve provider metadata', () => {
  const err = new Error('401 invalid_api_key sk-test-secret-secret');
  err.status = 401;
  const decorated = decorateProviderError(err, { provider: 'anthropic', model: 'claude-haiku' });
  const payload = toApiPayload(decorated);

  assert.equal(decorated.code, 'AI_PROVIDER_ERROR');
  assert.equal(payload.code, 'AI_PROVIDER_ERROR');
  assert.equal(payload.providerError.type, 'auth_error');
  assert.equal(payload.providerError.status, 401);
  assert.match(payload.message, /Anthropic/);
  assert.doesNotMatch(payload.providerError.rawMessage, /sk-test-secret-secret/);
});

test('decorateProviderError handles SDK errors with getter-only code properties', () => {
  const err = new Error('API error 429: rate_limit_exceeded');
  err.status = 429;
  Object.defineProperty(err, 'code', {
    get() { return 'rate_limit_exceeded'; },
  });

  const decorated = decorateProviderError(err, { provider: 'deepseek', model: 'deepseek-v4-pro' });

  assert.equal(err.code, 'rate_limit_exceeded');
  assert.equal(decorated.code, 'AI_PROVIDER_ERROR');
  assert.equal(decorated.providerError.type, 'rate_limited');
  assert.equal(decorated.providerError.provider, 'deepseek');
  assert.equal(decorated.providerError.model, 'deepseek-v4-pro');
  assert.equal(decorated.cause, err);
});

test('decorateProviderError preserves timeout metadata from read-only abort code properties', () => {
  const err = new Error('This operation was aborted');
  Object.defineProperty(err, 'code', {
    get() { return 'ABORT_ERR'; },
    configurable: true,
  });

  const decorated = decorateProviderError(err, { provider: 'deepseek', model: 'deepseek-v4-pro' });
  const payload = toApiPayload(decorated);

  assert.equal(err.code, 'ABORT_ERR');
  assert.equal(decorated.code, 'AI_PROVIDER_ERROR');
  assert.equal(decorated.cause, err);
  assert.equal(payload.code, 'AI_PROVIDER_ERROR');
  assert.equal(payload.providerError.type, 'timeout');
  assert.match(payload.message, /DeepSeek/);
});

test('classifyProviderError treats unresolved SDK credentials as auth errors', () => {
  const issue = classifyProviderError(
    new Error('Could not resolve authentication method. Expected either apiKey or authToken to be set.'),
    { provider: 'anthropic', model: 'claude-sonnet' },
  );

  assert.equal(issue.type, 'auth_error');
  assert.match(issue.title, /authentication/i);
});

test('classifyProviderError treats Portkey forbidden as route authorization, not provider auth', () => {
  const err = new Error('403 Portkey Error: Forbidden!. Error Code: 033');
  err.status = 403;

  const issue = classifyProviderError(err, {
    provider: 'openrouter',
    model: '@openai/gpt-5.4',
    routeLabel: 'OpenRouter via Portkey catalog',
  });

  assert.equal(issue.type, 'route_forbidden');
  assert.match(issue.title, /route/i);
  assert.match(issue.message, /gateway route/i);
  assert.equal(issue.routeLabel, 'OpenRouter via Portkey catalog');
});

test('classifyProviderError treats invalid configured model modes as model_unavailable', () => {
  const err = new Error('400 invalid_request_error: The gpt-5.3-codex mode is not available for this account');
  err.status = 400;

  const issue = classifyProviderError(err, { provider: 'codex-cli', model: 'gpt-5.3-codex' });

  assert.equal(issue.type, 'model_unavailable');
  assert.equal(issue.provider, 'codex-cli');
  assert.equal(issue.model, 'gpt-5.3-codex');
  assert.match(issue.userMessage, /model chip/);
  assert.match(issue.userMessage, /codex-cli/);
  assert.match(issue.userMessage, /gpt-5\.3-codex/);
});

test('classifyProviderError treats Codex CLI ChatGPT unsupported-model text as model_unavailable', () => {
  const err = new Error("400 invalid_request_error: The 'gpt-5.3-codex' model is not supported when using Codex with a ChatGPT account.");
  err.status = 400;

  const issue = classifyProviderError(err, { provider: 'codex-cli', model: 'gpt-5.3-codex' });

  assert.equal(issue.type, 'model_unavailable');
  assert.equal(issue.provider, 'codex-cli');
  assert.equal(issue.model, 'gpt-5.3-codex');
});

test('classifyProviderError classifies an Anthropic unpaired tool_use/tool_result 400 as tool_pairing with an actionable message, not the generic fallback', () => {
  const err = new Error(
    'anthropic error: messages.6: `tool_use` ids were found without `tool_result` blocks immediately '
    + 'after: toolu_01AbCdEfGh. Each `tool_use` block must have a corresponding `tool_result` block in '
    + 'the next message.',
  );
  err.status = 400;

  const issue = classifyProviderError(err, { provider: 'anthropic', model: 'claude-opus-4-7' });

  assert.equal(issue.type, 'tool_pairing');
  assert.notEqual(issue.type, 'provider_rejected');
  assert.match(issue.title, /invalid tool sequence/i);
  assert.doesNotMatch(issue.message, /could not get a response/i);
  assert.match(issue.message, /harness bug/i);
  assert.match(issue.userMessage, /Anthropic/);
});

test('Anthropic allowed-tag diagnostics are provider rejection, not tool pairing', () => {
  const err = new Error(
    "messages.13.content.0: Input tag 'reasoning' found using 'type' does not match any of the expected tags: "
    + "'text', 'image', 'document', 'search_result', 'thinking', 'redacted_thinking', 'tool_use', 'tool_result'",
  );
  err.status = 400;

  const issue = classifyProviderError(err, { provider: 'anthropic', model: 'claude-opus-5' });

  assert.equal(issue.type, 'provider_rejected');
  assert.notEqual(issue.type, 'tool_pairing');
});

test('generic provider rejection explains that an unchanged retry will not help, and names a next action instead of dead-ending with raw JSON', () => {
  const err = new Error('400 invalid_request_error: messages.2.bad_field is invalid');
  err.status = 400;
  const issue = classifyProviderError(err, { provider: 'anthropic', model: 'claude-opus-5' });

  assert.equal(issue.type, 'provider_rejected');
  assert.match(issue.title, /rejected/i);
  assert.match(issue.userMessage, /Retrying the same request will not help/i);
  // Raw provider JSON must not be concatenated into the user-facing sentence —
  // it stays available on rawMessage for the disclosure UI, and the body must
  // instead name a next action.
  assert.doesNotMatch(issue.userMessage, /bad_field/i);
  assert.match(issue.rawMessage, /bad_field/i);
  assert.match(issue.userMessage, /switch provider\/model in Setup/i);
});

test('classifyProviderError names the upstream integration the gateway actually used, not the asserted route type', () => {
  // A row typed OpenAI was answered by the Anthropic integration behind the
  // gateway — the JSON body says which provider actually served, and it
  // disagrees with context.provider ('openai').
  const err = new Error('anthropic error: model: gpt-5.6-sol');
  err.status = 404;
  err.body = {
    error: { message: 'anthropic error: model: gpt-5.6-sol', type: 'not_found_error', param: null, code: null },
    provider: 'anthropic',
  };

  const issue = classifyProviderError(err, { provider: 'openai', providerId: 'openai-x', model: 'gpt-5.6-sol' });

  assert.equal(issue.type, 'model_unavailable');
  assert.equal(issue.upstream_provider, 'anthropic');
  assert.equal(issue.route_id, 'openai-x');
  assert.match(issue.userMessage, /anthropic/i);
  assert.match(issue.userMessage, /openai-x/);
  assert.doesNotMatch(issue.userMessage, /selected model is not available/i);
});

test('upstreamProviderFromError reads body.provider, error.provider, response.data.provider, or JSON in message', () => {
  assert.equal(upstreamProviderFromError({ body: { provider: 'Anthropic' } }), 'anthropic');
  assert.equal(upstreamProviderFromError({ error: { provider: 'DeepSeek' } }), 'deepseek');
  assert.equal(upstreamProviderFromError({ response: { data: { provider: 'OpenAI' } } }), 'openai');
  assert.equal(upstreamProviderFromError({ message: '{"provider":"zai"}' }), 'zai');
  assert.equal(upstreamProviderFromError({ message: 'no json here' }), null);
  assert.equal(upstreamProviderFromError(null), null);
});

test('upstreamProviderFromError never coerces a non-string provider field into a name', () => {
  assert.equal(upstreamProviderFromError({ body: { provider: {} } }), null);
  assert.equal(upstreamProviderFromError({ body: { provider: [] } }), null);
  assert.equal(upstreamProviderFromError({ body: { provider: 42 } }), null);
  assert.equal(upstreamProviderFromError({ body: { provider: '' } }), null);
});

test('the userMessage omits the model clause when no model is known', () => {
  const err = new Error('anthropic error');
  err.status = 404;
  err.body = { error: { message: 'anthropic error' }, provider: 'anthropic' };

  const issue = classifyProviderError(err, { provider: 'openai', providerId: 'openai-x' });

  assert.equal(issue.upstream_provider, 'anthropic');
  assert.match(issue.userMessage, /the gateway sent this request to anthropic\. Check the Portkey integration behind route openai-x\./);
  assert.doesNotMatch(issue.userMessage, /which has no model/);
});

test('classifyProviderError keeps the existing message when the upstream provider matches the asserted route', () => {
  const err = new Error('model not found');
  err.status = 404;
  err.body = { error: { message: 'model not found' }, provider: 'openai' };

  const issue = classifyProviderError(err, { provider: 'openai', providerId: 'openai-x', model: 'gpt-5.6-sol' });

  assert.equal(issue.upstream_provider, 'openai');
  assert.match(issue.userMessage, /selected model is not available/i);
});

test('redactSecrets removes common API key forms from raw details', () => {
  const raw = 'api_key=sk-ant-api03-abcdefghijklmnopqrstuvwxyz ya29.ABCDEFGHIJKLMNOPQRSTUVWXYZ AIzaabcdefghijklmnopqrstuvwxyz';
  const redacted = redactSecrets(raw);

  assert.doesNotMatch(redacted, /abcdefghijklmnopqrstuvwxyz/);
  assert.match(redacted, /redacted/);
});

const { fallbackErrorDetail } = require('../llm/provider-error');

test('fallbackErrorDetail surfaces a concise, status-prefixed provider reason', () => {
  // A gateway route misconfigured to a provider that does not serve the model.
  const err = { status: 404, responseBody: { error: { message: 'anthropic error: model: deepseek-v4-flash', type: 'not_found_error' }, provider: 'anthropic' } };
  const d = fallbackErrorDetail(err);
  assert.match(d, /404/);
  assert.match(d, /deepseek-v4-flash/);
  assert.match(d, /anthropic/);
  assert.ok(d.length <= 200);
});

test('fallbackErrorDetail handles a plain Error message + a network error', () => {
  assert.match(fallbackErrorDetail(new Error('ECONNREFUSED 127.0.0.1:443')), /ECONNREFUSED/);
  assert.equal(fallbackErrorDetail(null), '');
  assert.equal(fallbackErrorDetail(undefined), '');
});

test('fallbackErrorDetail redacts credentials', () => {
  const d = fallbackErrorDetail({ message: 'auth failed for api_key=sk-abcdef0123456789abcdef token leaked' });
  assert.doesNotMatch(d, /sk-abcdef0123456789/);
  assert.match(d, /redacted/);
});

// ---------------------------------------------------------------------------
// The provider-error classifier stops over-labelling auth failures.
// ---------------------------------------------------------------------------

test('a 401 is auth_error with auth_signal status, and its copy still names the credential', () => {
  const err = new Error('401 invalid_api_key: the configured key was rejected');
  err.status = 401;

  const issue = classifyProviderError(err, { provider: 'anthropic', model: 'claude-sonnet' });

  assert.equal(issue.type, 'auth_error');
  assert.equal(issue.auth_signal, 'status');
  assert.equal(issue.retryable, false);
  assert.match(issue.title, /authentication/i);
  assert.match(issue.message, /Update the API key\/token in Setup/);
  assert.equal(classifyProviderErrorChannel(issue), PROVIDER_ERROR_CHANNELS.FATAL_CONFIG);
  // A status-decided 401 keeps the immediate trip it had before
  // this change. The rule exempts only the PROSE guess, not a confirmed 401.
  assert.ok(IMMEDIATE_CIRCUIT_ERROR_TYPES.has(issue.type),
    'a 401 must trip the pair circuit on one occurrence');
});

test('a 403 is auth_forbidden and its copy never tells the user to update the API key', () => {
  const err = new Error('403 Forbidden: this workspace is not permitted to call this model');
  err.status = 403;

  const issue = classifyProviderError(err, { provider: 'openai', model: 'gpt-5.4-mini' });

  assert.equal(issue.type, 'auth_forbidden');
  assert.equal(issue.auth_signal, 'status');
  assert.equal(issue.retryable, false);
  assert.notEqual(issue.type, 'auth_error');
  // RFC 9110: re-authenticating makes no difference for a 403.
  assert.doesNotMatch(issue.message, /API key|token in Setup|credential/i);
  assert.match(issue.message, /policy|permission|authority/i);
  assert.equal(classifyProviderErrorChannel(issue), PROVIDER_ERROR_CHANNELS.FATAL_CONFIG);
  assert.ok(IMMEDIATE_CIRCUIT_ERROR_TYPES.has('auth_forbidden'));
});

test('a Portkey 403 keeps its more specific route_forbidden classification', () => {
  const err = new Error('403 Portkey Error: Forbidden!. Error Code: 033');
  err.status = 403;
  const issue = classifyProviderError(err, { provider: 'openrouter', model: '@openai/gpt-5.4' });
  assert.equal(issue.type, 'route_forbidden');
});

test('a 500 whose body only mentions "api_key" as a field name is not auth_error', () => {
  const err = new Error('500 Internal Server Error');
  err.status = 500;
  // The redactor rewrites the field VALUE but keeps the field NAME, so `lower`
  // still contains `api_key` — which the old bare-name regex matched.
  err.body = '{"error":{"message":"upstream exploded"},"api_key":"sk-abcdef0123456789abcdef"}';

  const issue = classifyProviderError(err, { provider: 'openai', model: 'gpt-5.4-mini' });

  assert.notEqual(issue.type, 'auth_error');
  assert.equal(issue.type, 'provider_unavailable');
  assert.equal(issue.auth_signal, null);
  assert.match(issue.rawMessage, /api_key/);
});

test('a 429 whose body says "authentication" is still rate_limited', () => {
  const err = new Error('429 too many requests: authentication throttled');
  err.status = 429;

  const issue = classifyProviderError(err, { provider: 'openai', model: 'gpt-5.4-mini' });

  assert.equal(issue.type, 'rate_limited');
  assert.notEqual(issue.type, 'auth_error');
});

test('a connection error whose text contains "unauthorized" is still network', () => {
  const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443: unauthorized'), { code: 'ECONNREFUSED' });
  const err = new TypeError('fetch failed');
  err.cause = cause;

  const issue = classifyProviderError(err, { provider: 'anthropic', model: 'claude-opus-5' });

  assert.equal(issue.type, 'network');
  assert.notEqual(issue.type, 'auth_error');
  assert.match(issue.rawMessage, /unauthorized/);
});

test('a prose-only auth_error is retryable, not FATAL_CONFIG, and does not trip the circuit immediately', () => {
  const issue = classifyProviderError(
    new Error('Could not resolve authentication method. Expected either apiKey or authToken to be set.'),
    { provider: 'anthropic', model: 'claude-sonnet' },
  );

  assert.equal(issue.type, 'auth_error');
  assert.equal(issue.auth_signal, 'prose');
  assert.equal(issue.retryable, true);
  assert.equal(classifyProviderErrorChannel(issue), PROVIDER_ERROR_CHANNELS.RETRYABLE_INFRA);
  // `auth_error` is back in the immediate set (so a 401 keeps its trip) —
  // the prose signal is what excludes this classification from the immediate
  // trip, and that is asserted behaviourally in the test below.
  assert.ok(IMMEDIATE_CIRCUIT_ERROR_TYPES.has(issue.type));
});

test('auth_signal decides the immediate circuit trip end-to-end, and a missing signal keeps the trip', () => {
  const { recordProviderFailureAlert } = require('../llm/provider-error');
  const { getProviderModelCircuit } = require('../llm/provider-health-state');
  const { isImmediateCircuitFailure } = require('../llm/provider-health-state/parts/01-public-model');
  const fakeBrain = () => {
    const kv = new Map();
    return {
      kv,
      getKv: (k) => (kv.has(k) ? kv.get(k) : null),
      setKv: (k, v) => { kv.set(k, v); return true; },
    };
  };
  const MODEL = 'claude-sonnet';
  const keyOf = (brain) => Object.keys(JSON.parse(brain.getKv('provider_health_status') || '{}'))[0];

  // The predicate itself: only an EXPLICIT 'prose' is exempt.
  assert.equal(isImmediateCircuitFailure({ error_type: 'auth_error', auth_signal: 'status' }), true);
  assert.equal(isImmediateCircuitFailure({ error_type: 'auth_error', auth_signal: 'prose' }), false);
  assert.equal(isImmediateCircuitFailure({ error_type: 'auth_forbidden', auth_signal: 'status' }), true);
  assert.equal(isImmediateCircuitFailure({ error_type: 'auth_error' }), true,
    'a missing / legacy signal must keep the immediate trip — absence must never read as "prose"');
  assert.equal(isImmediateCircuitFailure({ error_type: 'auth_error', auth_signal: 'PROSE' }), false,
    'the signal is normalised, so casing cannot re-create the bug');

  // A genuine 401 opens the pair circuit on ONE occurrence, through the real
  // path (recordProviderFailureAlert -> recordProviderHealthStatus -> circuit).
  const authBrain = fakeBrain();
  const e401 = new Error('401 invalid_api_key: the configured key was rejected');
  e401.status = 401;
  recordProviderFailureAlert(classifyProviderError(e401, { provider: 'anthropic', model: MODEL }), authBrain);
  assert.equal(keyOf(authBrain), `anthropic:${MODEL}`);
  const authCircuit = getProviderModelCircuit('anthropic', MODEL, { brain: authBrain });
  assert.ok(authCircuit, 'one 401 must open the circuit');
  assert.equal(authCircuit.error_type, 'auth_error');
  assert.equal(authCircuit.trigger, 'immediate_failure');

  // A prose-only auth match is a guess, so one occurrence must NOT open it.
  const proseBrain = fakeBrain();
  const proseIssue = () => classifyProviderError(
    new Error('Could not resolve authentication method. Expected either apiKey or authToken to be set.'),
    { provider: 'anthropic', model: MODEL },
  );
  recordProviderFailureAlert(proseIssue(), proseBrain);
  assert.equal(getProviderModelCircuit('anthropic', MODEL, { brain: proseBrain }), null,
    'one prose-only auth failure must not open the circuit');
  // ...and the signal round-trips through the stored row + the 03-record-provider wiring.
  const statusRow = JSON.parse(proseBrain.getKv('provider_health_status'))[keyOf(proseBrain)];
  assert.equal(statusRow.error_type, 'auth_error');
  assert.equal(statusRow.auth_signal, 'prose', 'auth_signal must be persisted by recordProviderFailureAlert');

  // Repeated prose-only failures still open it — by the ordinary consecutive
  // threshold, not by the immediate trip.
  recordProviderFailureAlert(proseIssue(), proseBrain);
  recordProviderFailureAlert(proseIssue(), proseBrain);
  const proseCircuit = getProviderModelCircuit('anthropic', MODEL, { brain: proseBrain });
  assert.ok(proseCircuit, 'repeated prose-only auth failures still open the circuit by threshold');
  assert.equal(proseCircuit.trigger, 'consecutive_failures');
});

test('every type classifyType can return is mapped in computeRetryable, the channel map and the circuit set', () => {
  // Derive the closed vocabulary from the classifier's own source (the same
  // read-slice technique as provider-error-classification.test.js) plus
  // the signature table, so a NEW return in classifyType cannot slip through
  // without being mapped in all three places below.
  const src = fs.readFileSync(path.join(__dirname, '..', 'llm', 'provider-error', 'parts', '02-extract-retry.js'), 'utf8');
  const start = src.indexOf('function classifyType(');
  const end = src.indexOf('\nfunction messageForType(', start);
  assert.ok(start >= 0 && end > start, 'classifyType source slice not found');
  const types = new Set([...src.slice(start, end).matchAll(/return '([a-z0-9_]+)'/g)].map((m) => m[1]));
  for (const sig of PROVIDER_ERROR_SIGNATURES) types.add(sig.type);
  assert.ok(types.size >= 15, `expected the classifyType vocabulary, got ${types.size}`);

  const FATAL = PROVIDER_ERROR_CHANNELS.FATAL_CONFIG;
  const INFRA = PROVIDER_ERROR_CHANNELS.RETRYABLE_INFRA;
  const INVALID = PROVIDER_ERROR_CHANNELS.INVALID_REQUEST;
  const OVERFLOW = PROVIDER_ERROR_CHANNELS.OVERFLOW;
  // type -> { retryable (statusless), channel, immediateCircuit }
  const MAPPING = {
    auth_error: { retryable: false, channel: FATAL, immediateCircuit: true },
    auth_forbidden: { retryable: false, channel: FATAL, immediateCircuit: true },
    context_window: { retryable: false, channel: OVERFLOW, immediateCircuit: false },
    credential_missing: { retryable: false, channel: FATAL, immediateCircuit: false },
    invalid_request: { retryable: false, channel: INVALID, immediateCircuit: false },
    model_no_servable_route: { retryable: false, channel: FATAL, immediateCircuit: false },
    model_unavailable: { retryable: false, channel: FATAL, immediateCircuit: true },
    network: { retryable: true, channel: INFRA, immediateCircuit: false },
    provider_error: { retryable: false, channel: INFRA, immediateCircuit: false },
    provider_rejected: { retryable: false, channel: INVALID, immediateCircuit: false },
    provider_unavailable: { retryable: true, channel: INFRA, immediateCircuit: false },
    quota_exceeded: { retryable: false, channel: FATAL, immediateCircuit: true },
    rate_limited: { retryable: true, channel: INFRA, immediateCircuit: false },
    route_forbidden: { retryable: false, channel: FATAL, immediateCircuit: false },
    timeout: { retryable: true, channel: INFRA, immediateCircuit: false },
    tool_pairing: { retryable: false, channel: INVALID, immediateCircuit: false },
    tool_schema: { retryable: false, channel: INVALID, immediateCircuit: false },
  };

  for (const type of types) {
    const mapped = MAPPING[type];
    assert.ok(mapped, `"${type}" is returned by classifyType but has no mapping — map it in computeRetryable, the channel map and the circuit set, then add it here`);
    assert.equal(typeof computeRetryable(type, null), 'boolean', `${type} retryable must be defined`);
    assert.equal(computeRetryable(type, null), mapped.retryable, `${type} retryable`);
    assert.equal(classifyProviderErrorChannel({ providerError: { type } }), mapped.channel, `${type} channel`);
    assert.equal(IMMEDIATE_CIRCUIT_ERROR_TYPES.has(type), mapped.immediateCircuit, `${type} immediate-circuit`);
  }
  for (const type of Object.keys(MAPPING)) {
    assert.ok(types.has(type), `mapping has a stale "${type}" that classifyType can no longer return`);
  }
  // The prose-only auth signal is the one place retryability depends on
  // how the type was decided, not on the type alone.
  assert.equal(computeRetryable('auth_error', undefined, { authSignal: 'prose' }), true);
  assert.equal(computeRetryable('auth_error', 401, { authSignal: 'status' }), false);
});

test('the re-typed 403 stays in every provider-error vocabulary it used to occupy as auth_error', () => {
  // A 403 used to be typed `auth_error` and therefore COUNTED in each
  // hand-maintained vocabulary below. Re-typing it `auth_forbidden` must not
  // silently drop it out of any of them: that would be a behaviour change
  // nobody asked for (this is a re-labelling, not a credit change).
  //
  // HONEST SCOPE NOTE: these are seven hand-maintained lists in five modules
  // and NOTHING in the product derives them from the classifier, so this test
  // is the only thing that keeps a re-typed error from silently losing its
  // credit. It is a source-level guard (the same read-and-extract technique the
  // meta-test above uses) because every one of these symbols is
  // module-private. If you are reading this because a future re-typing broke it:
  // the fix is to add the new type to the list named in the failure message,
  // not to relax this test.
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const quoted = (body) => new Set([...body.matchAll(/['"]([a-z0-9_]+)['"]/g)].map((m) => m[1]));

  // `new Set([ 'a', 'b' ])` vocabularies.
  const setSites = [
    ['coding/provider-failure-types.js', 'CODING_PROVIDER_HEALTH_FAILURE_TYPES'],
    ['coding/provider-failure-types.js', 'CLI_RECOVERABLE_PROVIDER_ERROR_TYPES'],
    ['llm/client/init/01.js', 'DEFAULT_PROVIDER_HEALTH_FAILURE_TYPES'],
    ['llm/provider-backpressure.js', 'BACKPRESSURE_ERROR_TYPES'],
    ['llm/default-fallback/init/01.js', 'FALLTHROUGH_CLASSES'],
  ];
  for (const [rel, name] of setSites) {
    const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    const decl = src.indexOf(name);
    assert.ok(decl >= 0, `${name} not found in ${rel}`);
    const open = src.indexOf('new Set([', decl);
    assert.ok(open > decl, `${name} is not initialised from a Set literal in ${rel}`);
    const close = src.indexOf(']);', open);
    assert.ok(close > open, `${name} Set literal does not terminate in ${rel}`);
    const tokens = quoted(strip(src.slice(open + 'new Set(['.length, close)));
    assert.ok(tokens.size >= 5, `${name} parsed as only ${tokens.size} entries — the guard needs updating`);
    assert.ok(tokens.has('auth_error'), `${name} must keep auth_error`);
    assert.ok(tokens.has('auth_forbidden'), `${name} must also carry auth_forbidden (a 403 was auth_error here)`);
  }

  // Drift guard for the three vocabularies that hold EXACTLY the same eight
  // "provider failure" types (health x2, default fallback).
  // Nothing derives them from each other, so a future type added to one and
  // forgotten in the others is the same silent-miss class.
  // If a deliberate divergence is ever wanted, replace this with whichever pair
  // is genuinely the same concept — do not delete it silently.
  // The fourth, BACKPRESSURE_ERROR_TYPES, deliberately diverges by exactly one type:
  // "no eligible provider
  // route" (provider_unavailable_local) backs off low-priority jobs, but it is NOT a
  // provider health failure and NOT a fall-through class. It is pinned below as
  // the eight plus that one type.
  const sameEight = [
    ['coding/provider-failure-types.js', 'CODING_PROVIDER_HEALTH_FAILURE_TYPES'],
    ['llm/client/init/01.js', 'DEFAULT_PROVIDER_HEALTH_FAILURE_TYPES'],
    ['llm/default-fallback/init/01.js', 'FALLTHROUGH_CLASSES'],
  ];
  const readSet = ([rel, name]) => {
    const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    const d = src.indexOf(name);
    const o = src.indexOf('new Set([', d);
    return quoted(strip(src.slice(o + 'new Set(['.length, src.indexOf(']);', o))));
  };
  const [first, ...rest] = sameEight.map(readSet);
  for (let i = 0; i < rest.length; i++) {
    const other = rest[i];
    assert.equal(other.size, first.size, `${sameEight[i + 1][1]} and ${sameEight[0][1]} have diverged in size`);
    assert.deepEqual([...other].sort(), [...first].sort(),
      `${sameEight[i + 1][1]} and ${sameEight[0][1]} must hold the same provider-failure types`);
  }
  const backpressure = readSet(['llm/provider-backpressure.js', 'BACKPRESSURE_ERROR_TYPES']);
  assert.deepEqual([...backpressure].sort(), [...first, 'provider_unavailable_local'].sort(),
    'BACKPRESSURE_ERROR_TYPES must hold the eight provider-failure types plus provider_unavailable_local');

  // `Object.freeze({ type: {...} })` vocabularies — read the KEYS.
  const objectSites = [
    ['coding/goal/continuation-policy.js', 'PROVIDER_ERROR_TYPE_TO_BLOCKER'],
  ];
  for (const [rel, name] of objectSites) {
    const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    const decl = src.indexOf(`const ${name} = `);
    assert.ok(decl >= 0, `${name} not found in ${rel}`);
    const open = src.indexOf('{', src.indexOf('Object.freeze(', decl));
    const close = src.indexOf('\n});', open);
    assert.ok(open > decl && close > open, `${name} object literal does not parse in ${rel}`);
    const keys = new Set([...strip(src.slice(open + 1, close)).matchAll(/^\s*([a-z0-9_]+):/gm)].map((m) => m[1]));
    assert.ok(keys.size >= 10, `${name} parsed as only ${keys.size} keys — the guard needs updating`);
    assert.ok(keys.has('auth_error'), `${name} must keep auth_error`);
    assert.ok(keys.has('auth_forbidden'), `${name} must also carry auth_forbidden (a 403 was auth_error here)`);
  }

  // `isAuthError`'s type comparison in skills/skill-planner.js.
  {
    const rel = 'skills/skill-planner.js';
    const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    const start = src.indexOf('function isAuthError(');
    assert.ok(start >= 0, `isAuthError not found in ${rel}`);
    const body = strip(src.slice(start, src.indexOf('\nfunction ', start + 1)));
    assert.ok(/['"]auth_error['"]/.test(body), `isAuthError must keep its auth_error type check (${rel})`);
    assert.ok(/['"]auth_forbidden['"]/.test(body), `isAuthError must also recognise auth_forbidden (a 403 was auth_error here)`);
  }
});

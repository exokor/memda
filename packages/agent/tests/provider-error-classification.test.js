'use strict';

// Signature table + punctuation-free classifier.
//
// Root cause under test: `classifyType`'s old model_unavailable regexes used
// `[^.\n]*`, which cannot cross the full stop that ends Anthropic's sentence
// ("...data retention enabled.") before reaching `"type":"invalid_request_error"`.
// That sent a permanent 400 (data retention not enabled on the workspace) down the
// worst-case `provider_rejected` fallback: no fail-over, no circuit memory, and
// raw provider JSON leaking into the user-facing message.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  classifyProviderError,
  classifyProviderErrorChannel,
  matchProviderErrorSignature,
  PROVIDER_ERROR_SIGNATURES,
} = require('../llm/provider-error');

// Synthetic fixtures: same SHAPE as a real gateway response (the JSON envelope the classifier
// parses), with invented wording. No real provider response is copied here.
const DATA_RETENTION_RAW_JSON = '{"error":{"message":"anthropic error: in order to access this model, the '
  + 'workspace must have data retention enabled.","type":"invalid_request_error","param":null,'
  + '"code":null},"provider":"anthropic"}';
const DATA_RETENTION_PROSE = 'anthropic error: in order to access this model, the workspace must have data '
  + 'retention enabled.';
const CONSOLE_WORKSPACES_URL = 'https://console.anthropic.com/settings/workspaces';

// A synthetic alias-suffixed model id reaching the provider as the literal wire string.
const ALIAS_SUFFIX_404_RAW_JSON = '{"error":{"message":"anthropic error: model: example-model@default",'
  + '"type":"not_found_error","param":null,"code":null},"provider":"anthropic"}';

const TRANSIENT_RETRYABLE_TYPES = new Set(['network', 'timeout', 'provider_unavailable', 'rate_limited']);

function suppressWarn(fn) {
  const original = console.warn;
  console.warn = () => {};
  try { return fn(); } finally { console.warn = original; }
}

// ---------------------------------------------------------------------------
// 1. Fixture table: the seeded signature, plus the four near-miss shapes that
//    defeated the old `[^.\n]*` regexes.
// ---------------------------------------------------------------------------

test('PROVIDER_ERROR_SIGNATURES seeds the data-retention entry and the alias-suffix entry', () => {
  // Added MODEL_ROUTE_ALIAS_SUFFIX, and
  // TOOL_TURN_REASONING_UNSUPPORTED — update this count deliberately if a
  // future change adds another signature.
  assert.equal(PROVIDER_ERROR_SIGNATURES.length, 3);
  const sig = PROVIDER_ERROR_SIGNATURES[0];
  assert.equal(sig.code, 'MODEL_REQUIRES_DATA_RETENTION');
  assert.equal(sig.type, 'model_unavailable');
  assert.equal(sig.permanent, true);
  assert.equal(sig.actionUrl, CONSOLE_WORKSPACES_URL);

  const aliasSig = PROVIDER_ERROR_SIGNATURES.find((s) => s.code === 'MODEL_ROUTE_ALIAS_SUFFIX');
  assert.ok(aliasSig, 'MODEL_ROUTE_ALIAS_SUFFIX signature must be present');
  assert.equal(aliasSig.type, 'model_unavailable');
  assert.equal(aliasSig.permanent, true);
  assert.equal(aliasSig.status, 404);
  assert.equal(aliasSig.errorType, 'not_found_error');
});

// The alias-suffix payload classifies to MODEL_ROUTE_ALIAS_SUFFIX
// with a registry-repair message, not "pick another model".
test('the live alias-suffix 404 payload classifies to MODEL_ROUTE_ALIAS_SUFFIX with a registry-repair message', () => {
  const err = new Error(ALIAS_SUFFIX_404_RAW_JSON);
  err.status = 404;
  const issue = classifyProviderError(err, { provider: 'anthropic', model: 'example-model@default' });

  assert.equal(issue.type, 'model_unavailable');
  assert.equal(issue.signatureCode, 'MODEL_ROUTE_ALIAS_SUFFIX');
  assert.equal(issue.retryable, false);
  assert.match(issue.userMessage, /registry/i);
  assert.doesNotMatch(issue.userMessage, /pick another model/i);
  assert.doesNotMatch(issue.userMessage, /\{/);
});

const fixtures = [
  {
    name: 'JSON+prose two-line raw message (synthetic: the shape buildRawMessage produces for a 400)',
    build: () => {
      const err = new Error(DATA_RETENTION_RAW_JSON);
      err.status = 400;
      return err;
    },
  },
  {
    name: 'prose only (no JSON envelope)',
    build: () => {
      const err = new Error(DATA_RETENTION_PROSE);
      err.status = 400;
      return err;
    },
  },
  {
    name: 'status present, errorType present via structured error.type field',
    build: () => {
      const err = new Error(DATA_RETENTION_PROSE);
      err.status = 400;
      err.error = { type: 'invalid_request_error' };
      return err;
    },
  },
  {
    name: 'status ABSENT (SSE-frame path: only the message is available)',
    build: () => new Error(DATA_RETENTION_PROSE),
  },
  {
    name: 'errorType ABSENT (no structured field, no "type" in text)',
    build: () => {
      const err = new Error('In order to access this model, your organization or workspace must have data retention enabled.');
      err.status = 400;
      return err;
    },
  },
];

for (const fixture of fixtures) {
  test(`data-retention signature matches: ${fixture.name}`, () => {
    const issue = suppressWarn(() => classifyProviderError(fixture.build(), { provider: 'anthropic', model: 'claude-fable-5' }));
    assert.equal(issue.type, 'model_unavailable', `type for: ${fixture.name}`);
    assert.equal(issue.signatureCode, 'MODEL_REQUIRES_DATA_RETENTION', `signatureCode for: ${fixture.name}`);
    assert.ok(issue.remediation, `remediation for: ${fixture.name}`);
    assert.equal(issue.remediation.url, CONSOLE_WORKSPACES_URL, `remediation.url for: ${fixture.name}`);
  });
}

// The exact reproduced payload classifies as model_unavailable / MODEL_REQUIRES_DATA_RETENTION.
test('the exact reproduced Anthropic payload classifies as model_unavailable/MODEL_REQUIRES_DATA_RETENTION', () => {
  const err = new Error(DATA_RETENTION_RAW_JSON);
  err.status = 400;
  const issue = classifyProviderError(err, { provider: 'anthropic', model: 'claude-fable-5' });

  assert.equal(issue.type, 'model_unavailable');
  assert.equal(issue.signatureCode, 'MODEL_REQUIRES_DATA_RETENTION');
});

// userMessage names the model and the Console fix, and contains no "{".
test('userMessage names the model and the Console fix, with no raw JSON leakage', () => {
  const err = new Error(DATA_RETENTION_RAW_JSON);
  err.status = 400;
  const issue = classifyProviderError(err, { provider: 'anthropic', model: 'claude-fable-5' });

  assert.match(issue.userMessage, /claude-fable-5/);
  assert.match(issue.userMessage, /Console/);
  assert.doesNotMatch(issue.userMessage, /\{/);
});

test('unknown model still reads correctly (falls back to "This model")', () => {
  const err = new Error(DATA_RETENTION_RAW_JSON);
  err.status = 400;
  const issue = classifyProviderError(err, { provider: 'anthropic' });

  assert.match(issue.userMessage, /This model requires 30-day data retention/);
  assert.doesNotMatch(issue.userMessage, /\{/);
  assert.doesNotMatch(issue.userMessage, /\$\{model\}/);
});

// remediation.url is the Console workspaces URL.
test('remediation.url is the Console workspaces URL', () => {
  const err = new Error(DATA_RETENTION_RAW_JSON);
  err.status = 400;
  const issue = classifyProviderError(err, { provider: 'anthropic', model: 'claude-fable-5' });

  assert.deepEqual(issue.remediation, {
    label: 'Open Anthropic Console',
    url: CONSOLE_WORKSPACES_URL,
  });
});

// Regression guard for a wire shape that once slipped past the matcher.
//
// normalizeAnthropicStream does `detail = event.error && typeof event.error === 'object'
// ? event.error : event`, so an envelope-only frame ({type:'error', message}) makes the
// carried body the ENVELOPE, whose own `type` is the literal string 'error'. Before
// extractErrorType learned to skip that value, it was handed to the signature matcher as
// the provider errorType, mismatched the signature's `invalid_request_error` constraint,
// and blocked the match — dropping the payload straight back into provider_rejected, the
// exact fall-through this change removes. Every wire shape must classify the same.
test('every SSE wire shape of the data-retention 400 classifies identically', () => {
  const message = 'anthropic error: In order to access this model, your organization or '
    + 'workspace must have data retention enabled.';
  const nested = { type: 'invalid_request_error', message };
  const envelope = { type: 'error', status: 400, message };

  const shapes = {
    'nested error object': Object.assign(new Error(message), {
      code: 'invalid_request_error', status: 400, responseBody: nested, error: nested,
    }),
    'envelope-only frame': Object.assign(new Error(message), {
      code: 'error', status: 400, responseBody: envelope, error: envelope,
    }),
    'prose with status': Object.assign(new Error(message), { status: 400 }),
    'prose, no status': new Error(message),
  };

  for (const [name, err] of Object.entries(shapes)) {
    const issue = classifyProviderError(err, { provider: 'anthropic', model: 'claude-fable-5' });
    assert.equal(issue.type, 'model_unavailable', `${name} must classify as model_unavailable`);
    assert.equal(issue.signatureCode, 'MODEL_REQUIRES_DATA_RETENTION', `${name} must match the signature`);
    assert.equal(issue.retryable, false, `${name} must not be retryable`);
  }
});

// ---------------------------------------------------------------------------
// 1b. The two refusals raised LOCALLY, before any request, are their own
//     non-retryable types with their own user-facing copy — never the generic
//     401 "rejected the configured credential" text.
// ---------------------------------------------------------------------------
test('provider_credential_missing classifies non-retryable as credential_missing, never "rejected the configured credential"', () => {
  const err = new Error('No API key for DeepSeek on this machine. Pick a gateway route for this model or add a key in Setup.');
  err.code = 'PROVIDER_CREDENTIAL_MISSING';
  err.provider = 'deepseek';

  const issue = classifyProviderError(err, { provider: 'deepseek' });
  assert.equal(issue.type, 'credential_missing');
  assert.equal(issue.retryable, false);
  assert.match(issue.userMessage, /No API key for DeepSeek on this machine\./);
  assert.match(issue.userMessage, /Pick a gateway route for this model or add a key in Setup\./);
  assert.doesNotMatch(issue.userMessage, /rejected the configured credential/);
  // The orchestration-level channel is terminal config, so the retry loop never
  // re-sends and never circuit-breaks the route (nothing is wrong with it).
  assert.equal(classifyProviderErrorChannel(err), 'fatal_config');
});

test('model_no_servable_route classifies non-retryable and echoes the error\'s own message', () => {
  const identityMessage = 'No route on this machine serves deepseek/deepseek-v4.1-flash: DeepSeek has no API key here '
    + 'and no gateway lists it. Pick another model, or add a key in Setup.';
  const err = new Error(identityMessage);
  err.code = 'MODEL_NO_SERVABLE_ROUTE';
  err.provider = 'deepseek';

  const issue = classifyProviderError(err, { provider: 'deepseek' });
  assert.equal(issue.type, 'model_no_servable_route');
  assert.equal(issue.retryable, false);
  assert.match(issue.userMessage, /No route on this machine serves deepseek\/deepseek-v4\.1-flash/);
  assert.doesNotMatch(issue.userMessage, /rejected the configured credential/);
  assert.equal(classifyProviderErrorChannel(err), 'fatal_config');
});

test('matchProviderErrorSignature: status/errorType/provider mismatches correctly reject an otherwise-matching message', () => {
  const base = { status: 400, errorType: 'invalid_request_error', provider: 'anthropic', message: DATA_RETENTION_PROSE.toLowerCase() };
  assert.ok(matchProviderErrorSignature(base), 'sanity: base matches');
  assert.equal(matchProviderErrorSignature({ ...base, status: 401 }), null, 'wrong status rejects');
  assert.equal(matchProviderErrorSignature({ ...base, errorType: 'not_found_error' }), null, 'wrong errorType rejects');
  assert.equal(matchProviderErrorSignature({ ...base, provider: 'openai' }), null, 'wrong provider rejects');
  // Absent (not present) constraints must not reject the match.
  assert.ok(matchProviderErrorSignature({ ...base, status: null }), 'absent status still matches');
  assert.ok(matchProviderErrorSignature({ ...base, errorType: null }), 'absent errorType still matches');
  assert.ok(matchProviderErrorSignature({ ...base, provider: null }), 'absent provider still matches');
});

// ---------------------------------------------------------------------------
// 2. Source-contract test: classifyType's source must not contain a
//    punctuation-blocking character class anywhere. Sliced directly out of the
//    file with indexOf, never a bounded regex run over the whole file.
// ---------------------------------------------------------------------------

test('classifyType source contains no [^.\\n] or [^.] character class', () => {
  const filePath = path.join(__dirname, '..', 'llm', 'provider-error.js');
  const src = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(filePath));

  const start = src.indexOf('function classifyType(');
  assert.notEqual(start, -1, 'classifyType function not found in provider-error.js');
  const end = src.indexOf('\nfunction messageForType(', start);
  assert.notEqual(end, -1, 'messageForType function (marks end of classifyType) not found after classifyType');

  const fnSource = src.slice(start, end);
  assert.ok(fnSource.length > 200, 'sliced source looks too short to be classifyType');
  assert.ok(!fnSource.includes('[^.\\n]'), 'classifyType source must not contain [^.\\n]');
  assert.ok(!fnSource.includes('[^.]'), 'classifyType source must not contain [^.]');
});

// ---------------------------------------------------------------------------
// 3. Abuse test: ~200 adversarial payloads. No throw, no catastrophic
//    backtracking, and nothing unclassifiable defaults to retryable. A
//    backtracking classifier would not finish these payloads, so the file
//    timeout is the hang guard and the per-payload assertions are the proof;
//    the elapsed number the old `elapsedMs < 15000` bound compared prints in
//    tests-slow/slo-bench.test.js.
// ---------------------------------------------------------------------------

test('abuse: ~200 adversarial payloads never throw and never default an unclassified error to retryable', () => {
  const bigProse = `${'x'.repeat(1024 * 1024)} model invalid`; // ~1 MiB, no punctuation
  const deepNested = (() => {
    let obj = { message: 'deep model invalid_request_error' };
    for (let i = 0; i < 500; i += 1) obj = { child: obj };
    return JSON.stringify(obj);
  })();

  const baseMessages = [
    '',
    ' ',
    '.'.repeat(500),
    'model'.repeat(1000),
    'invalid_request_error'.repeat(500),
    bigProse,
    deepNested,
    '"type":"invalid_request_error"'.repeat(50),
    '日本語のエラーメッセージ：モデルが利用できません。',
    '  control chars model invalid',
    `in order to access this model${'.'.repeat(1000)}data retention`,
    JSON.stringify({ error: { message: 'x'.repeat(10000), type: 'invalid_request_error' } }),
    '{"error":{"message":"in order to access this model' + '\\n'.repeat(200) + 'data retention enabled.","type":"invalid_request_error"}}',
    'model'.repeat(50) + '.' + 'invalid_request_error'.repeat(50),
  ];

  const statuses = [undefined, null, 0, 100, 200, 400, 401, 403, 404, 429, 500, 503, 529, 999, -1, NaN];

  const payloads = [];
  for (const msg of baseMessages) {
    for (const status of statuses) {
      payloads.push({ msg, status });
    }
  }
  assert.ok(payloads.length >= 200, `expected >=200 adversarial payloads, got ${payloads.length}`);

  for (const { msg, status } of payloads) {
    const err = new Error(msg);
    if (status !== undefined) err.status = status;

    let issue;
    assert.doesNotThrow(() => {
      issue = suppressWarn(() => classifyProviderError(err, { provider: 'anthropic', model: 'claude-fable-5' }));
    }, `classifyProviderError threw for status=${status} msg(head)=${String(msg).slice(0, 40)}`);

    assert.equal(typeof issue.type, 'string');
    assert.ok(issue.type.length > 0);

    const hasRetryEvidence = issue.status === 408 || issue.status === 429 || (issue.status != null && issue.status >= 500);
    if (!TRANSIENT_RETRYABLE_TYPES.has(issue.type) && !hasRetryEvidence) {
      assert.equal(issue.retryable, false, `unclassified/non-transient error must default to non-retryable (status=${status}, type=${issue.type})`);
    }
  }
});

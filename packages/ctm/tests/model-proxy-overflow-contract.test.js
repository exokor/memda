'use strict';
// The overflow contract.
//
// Pure unit-level: no network, no port binding (the two faces are driven with their
// `callChatUpstream` seam stubbed, exactly as tests/model-proxy-translate.05.test.js does).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const chatUpstream = require('../lib/model-proxy/chat-upstream');
const anthropicFace = require('../lib/model-proxy/anthropic-face');
const responsesFace = require('../lib/model-proxy/responses-face');
const routesMod = require('../lib/model-proxy/routes');
const {
  normalizeUpstreamOutcome, overflowNumbers, anthropicOverflowMessage, SAFE_MESSAGES,
} = require('../lib/model-proxy/upstream-outcome');

// The regex copied from the CLI binary.
const CLI_TEMPLATE = /^prompt is too long: \d+ tokens > \d+ maximum$/;

function makeRoute() {
  return routesMod.buildRoute({
    id: 'overflow-contract',
    upstream_apis: ['openai-chat'],
    base_url: 'http://127.0.0.1:1/v1',
    headers: {},
    max_output_tokens: 8192,
    reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
  });
}

function makeRes() {
  const chunks = [];
  return {
    statusCode: null,
    headers: null,
    body: '',
    ended: false,
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
    write(chunk) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); },
    end(chunk) {
      if (chunk) this.write(chunk);
      this.body = Buffer.concat(chunks).toString('utf8');
      this.ended = true;
    },
  };
}

function jsonBody(obj) {
  return { async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(obj), 'utf8'); } };
}

async function driveAnthropic(errorBody, status = 413, extraHeaders = {}) {
  const original = chatUpstream.callChatUpstream;
  chatUpstream.callChatUpstream = async () => ({ status, headers: { 'content-type': 'application/json', ...extraHeaders }, body: jsonBody(errorBody) });
  try {
    const res = makeRes();
    const body = { model: 'claude-x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] };
    await anthropicFace.handle({ method: 'POST', url: '/r/overflow-contract/v1/messages', headers: {} }, res, {
      route: makeRoute(),
      pathSuffix: '/v1/messages',
      body,
      rawBody: Buffer.from(JSON.stringify(body)),
      signal: undefined,
      onAbort: undefined,
      resolveOauthToken: undefined,
      telemetry: null,
    });
    return res;
  } finally {
    chatUpstream.callChatUpstream = original;
  }
}

async function driveResponses(errorBody, status = 413, extraHeaders = {}) {
  const original = chatUpstream.callChatUpstream;
  chatUpstream.callChatUpstream = async () => ({ status, headers: { 'content-type': 'application/json', ...extraHeaders }, body: jsonBody(errorBody) });
  try {
    const res = makeRes();
    const body = { model: 'codex-x', stream: false, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] };
    await responsesFace.handle({ method: 'POST', url: '/r/overflow-contract/v1/responses', headers: {} }, res, {
      route: makeRoute(),
      pathSuffix: '/v1/responses',
      body,
      rawBody: Buffer.from(JSON.stringify(body)),
      signal: undefined,
      onAbort: undefined,
      telemetry: null,
    });
    return res;
  } finally {
    chatUpstream.callChatUpstream = original;
  }
}

const OVERFLOW_BODY = "This model's maximum context length is 131072 tokens. However, you requested 140000 tokens";
const OVERFLOW_MESSAGE = 'prompt is too long: 140000 tokens > 131072 maximum';

describe('overflowNumbers + anthropicOverflowMessage', () => {
  it('the body extracts (140000, 131072) and renders the exact sentence', () => {
    const body = { error: { code: 'context_length_exceeded', message: OVERFLOW_BODY } };
    assert.deepEqual(overflowNumbers(body), { requested: 140000, limit: 131072 });
    assert.equal(anthropicOverflowMessage(overflowNumbers(body)), OVERFLOW_MESSAGE);
  });

  it('end to end: a 413 overflow reaches the Anthropic client as HTTP 400 invalid_request_error', async () => {
    const res = await driveAnthropic({ error: { code: 'context_length_exceeded', message: OVERFLOW_BODY } }, 413);
    assert.equal(res.statusCode, 400, 'the provider 413 is rewritten to 400');
    const envelope = JSON.parse(res.body);
    assert.equal(envelope.type, 'error');
    assert.equal(envelope.error.type, 'invalid_request_error');
    assert.equal(envelope.error.message, OVERFLOW_MESSAGE);
    assert.equal(res.body.includes('maximum context length'), false, 'no provider prose reaches the client');
  });

  it('a 422 overflow is rewritten to 400 too; a non-overflow keeps the upstream status', async () => {
    const overflow = await driveAnthropic({ error: { code: 'context_length_exceeded', message: OVERFLOW_BODY } }, 422);
    assert.equal(overflow.statusCode, 400);
    const plain = await driveAnthropic({ error: { code: 'invalid_request_error', message: 'the request is invalid' } }, 422);
    assert.equal(plain.statusCode, 422, 'a non-overflow 422 keeps its upstream status');
    assert.equal(JSON.parse(plain.body).error.type, 'invalid_request_error');
  });

  it('orientation: an already-Anthropic-ordered body keeps requested > limit', () => {
    // Deviation from the doc's "first pair" reading: the larger capture is `requested` by definition.
    const body = { error: { message: 'prompt is too long: 140000 tokens > 131072 maximum' } };
    assert.deepEqual(overflowNumbers(body), { requested: 140000, limit: 131072 });
    assert.equal(anthropicOverflowMessage(overflowNumbers(body)), OVERFLOW_MESSAGE);
    // ...and the reversed body maps the same way.
    const reversed = { error: { message: '131072 tokens <= 140000 tokens requested' } };
    assert.deepEqual(overflowNumbers(reversed), { requested: 140000, limit: 131072 });
  });

  it('thousands separators are dropped before matching', () => {
    const body = { error: { message: 'maximum context length is 131,072 tokens, you requested 140,000 tokens' } };
    assert.deepEqual(overflowNumbers(body), { requested: 140000, limit: 131072 });
    assert.equal(anthropicOverflowMessage(overflowNumbers(body)), OVERFLOW_MESSAGE);
  });

  it('a top-level {message, code} body still yields the pair (numbers-only fallback)', () => {
    const body = { message: 'prompt is too long: 200000 tokens > 131072 maximum', code: 'context_length_exceeded' };
    assert.deepEqual(overflowNumbers(body), { requested: 200000, limit: 131072 });
  });

  it('a "prompt is too long" body now classifies as context_length_exceeded', () => {
    assert.equal(normalizeUpstreamOutcome({ body: { error: { message: 'prompt is too long: 140000 tokens > 131072 maximum' } } }).kind, 'context_length_exceeded');
    assert.equal(normalizeUpstreamOutcome({ body: { error: { message: 'input is too long for this model' } } }).kind, 'context_length_exceeded');
    // A phrase the classifier already matched is unaffected.
    assert.equal(normalizeUpstreamOutcome({ body: { error: { code: 'context_length_exceeded', message: 'too many tokens' } } }).kind, 'context_length_exceeded');
  });

  it('a TOP-LEVEL {object, message, type, code} overflow body classifies (and is rewritten) as an overflow', async () => {
    // Older vLLM/SGLang OpenAI-compatible servers put the prose at the top level, not under `error`.
    // normalizeUpstreamOutcome must read the SAME prose source _overflowProse does, or the numbers
    // extract but the body never classifies and no site rewrites it.
    const body = { object: 'error', message: OVERFLOW_BODY, type: 'BadRequestError', code: 400 };
    const outcome = normalizeUpstreamOutcome({ body, status: 400 });
    assert.equal(outcome.kind, 'context_length_exceeded');
    assert.equal(outcome.message, OVERFLOW_MESSAGE);
    // End to end: a 422 carrying that top-level prose is still rewritten to 400 with the harness sentence.
    const res = await driveAnthropic(body, 422);
    assert.equal(res.statusCode, 400, 'the top-level overflow is rewritten to 400 like the nested shape');
    assert.equal(JSON.parse(res.body).error.message, OVERFLOW_MESSAGE);
  });

  it('a 429 whose prose says "too many tokens" is a rate limit, never an overflow rewritten to 400', async () => {
    assert.equal(
      normalizeUpstreamOutcome({ body: { error: { code: 'rate_limit_exceeded', message: 'too many tokens' } }, status: 429 }).kind,
      'rate_limit_exceeded',
    );
    const res = await driveAnthropic({ error: { code: 'rate_limit_exceeded', message: 'too many tokens' } }, 429);
    assert.equal(res.statusCode, 429, 'the 429 status is NOT rewritten to 400');
    assert.equal(JSON.parse(res.body).error.type, 'rate_limit_error');
  });

  it('a 5xx that happens to match overflow prose keeps its upstream status (never forced to 400)', async () => {
    const res = await driveAnthropic({ error: { code: 'server_error', message: 'too many tokens' } }, 503);
    assert.equal(res.statusCode, 503, 'a 5xx is never forced to 400');
  });

  it('a 5xx matching overflow prose keeps the safe sentence, never the CLI overflow literal', async () => {
    // The literal is rendered only for a non-5xx (or null) status: a 5xx is an upstream fault, and
    // handing the client the overflow sentence would make it start compaction on a provider outage.
    const outcome = normalizeUpstreamOutcome({ status: 503, body: { error: { code: 'server_error', message: 'too many tokens' } } });
    assert.equal(outcome.kind, 'context_length_exceeded');
    assert.equal(outcome.message, SAFE_MESSAGES.context_length_exceeded);
    const res = await driveAnthropic({ error: { code: 'server_error', message: 'too many tokens' } }, 503);
    assert.equal(JSON.parse(res.body).error.message, SAFE_MESSAGES.context_length_exceeded);
  });

  it('the SSE-parser path (null status) still renders the CLI overflow literal', () => {
    // A null status is the 200 SSE stream carrying an error frame -- not a 5xx -- so it must keep the
    // sentence the CLI matches on.
    const outcome = normalizeUpstreamOutcome({ body: { error: { code: 'context_length_exceeded', message: OVERFLOW_BODY } } });
    assert.equal(outcome.message, OVERFLOW_MESSAGE);
  });

  it('a URL between the two counts is stripped, so its digits are never the limit', () => {
    // overflowNumbers strips secret-shaped runs but not URLs, so a URL carved into `131072 tokens (see
    // https://x/1234567)` used to lift 1234567 out as the limit. Only digits leave the function, so this
    // is a wrong number, never a prose leak.
    const body = { error: { code: 'context_length_exceeded', message: 'maximum context length is 131072 tokens (see https://x/1234567) and you requested 140000 tokens' } };
    assert.deepEqual(overflowNumbers(body), { requested: 140000, limit: 131072 });
    assert.equal(anthropicOverflowMessage(overflowNumbers(body)), OVERFLOW_MESSAGE);
  });

  it('a 429 carrying insufficient_quota prose is a quota error, never a rate limit', async () => {
    // The 429 guard was made unconditional, so an OpenAI-style quota exhaustion (HTTP 429 with
    // `code: insufficient_quota`) was reported retryable -- telling the client to back off and retry a
    // condition retrying can never clear. The 429 guard must skip ONLY the overflow line.
    const outcome = normalizeUpstreamOutcome({ status: 429, body: { error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } } });
    assert.equal(outcome.kind, 'insufficient_quota');
    assert.equal(outcome.retryable, false);
    assert.equal(outcome.error.type, 'insufficient_quota');

    const res = await driveAnthropic({ error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } }, 429);
    assert.equal(res.statusCode, 429, 'the 429 status is kept');
    assert.equal(JSON.parse(res.body).error.type, 'billing_error', 'the client sees billing_error, not rate_limit_error');
  });

  it('the other three behaviours the restructure must preserve', () => {
    // A 429 whose prose mentions the loose phrase "too many tokens" is still a rate limit.
    const rate = normalizeUpstreamOutcome({ status: 429, body: { error: { code: 'rate_limit_exceeded', message: 'too many tokens' } } });
    assert.equal(rate.kind, 'rate_limit_exceeded');
    assert.equal(rate.retryable, true);
    // A non-429 overflow is still context_length_exceeded.
    assert.equal(normalizeUpstreamOutcome({ status: 400, body: { error: { message: 'maximum context length exceeded' } } }).kind, 'context_length_exceeded');
    // A 429 with no recognisable prose is still a rate limit.
    assert.equal(normalizeUpstreamOutcome({ status: 429, body: { error: { message: 'slow down please' } } }).kind, 'rate_limit_exceeded');
  });

  it('a top-level {message} 5xx body is not consulted, so a gateway 502/503/500 stays a retryable server_error', () => {
    // The top-level fallback (older vLLM/SGLang bodies) classifies prose a nested `error` never
    // carried. A gateway 5xx relays its own failure prose, and "Invalid response from provider" matched
    // the generic `/invalid/` line -- turning a retryable upstream fault into a non-retryable
    // invalid_prompt. A numeric 5xx therefore never reads the top-level body.
    for (const status of [500, 502, 503]) {
      const outcome = normalizeUpstreamOutcome({ body: { message: 'Invalid response from provider' }, status });
      assert.equal(outcome.kind, 'server_error', `status ${status} classifies server_error`);
      assert.equal(outcome.retryable, true, `status ${status} is retryable`);
    }
  });

  it('a sub-500 top-level overflow body still classifies and renders the harness literal', () => {
    const outcome = normalizeUpstreamOutcome({ status: 400, body: { message: OVERFLOW_MESSAGE } });
    assert.equal(outcome.kind, 'context_length_exceeded');
    assert.equal(outcome.message, anthropicOverflowMessage(overflowNumbers({ message: OVERFLOW_MESSAGE })));
    assert.equal(outcome.message, OVERFLOW_MESSAGE);
  });

  it('a null-status top-level overflow body still classifies', () => {
    const outcome = normalizeUpstreamOutcome({ body: { message: OVERFLOW_MESSAGE } });
    assert.equal(outcome.kind, 'context_length_exceeded');
    assert.equal(outcome.message, OVERFLOW_MESSAGE);
  });

  it('an unparseable / number-less body yields the bare sentence, and never throws', () => {
    const bare = 'prompt is too long';
    for (const body of [{ error: { code: 'context_length_exceeded', message: 'prompt is too long, no counts here' } }, { error: {} }, {}, null, undefined, 'a string', 42]) {
      assert.deepEqual(overflowNumbers(body), { requested: null, limit: null }, `overflowNumbers(${JSON.stringify(body)})`);
      assert.equal(anthropicOverflowMessage(overflowNumbers(body)), bare);
    }
    assert.equal(anthropicOverflowMessage(), bare);
    assert.equal(anthropicOverflowMessage({}), bare);
    assert.equal(anthropicOverflowMessage({ requested: null, limit: null }), bare);
    assert.equal(anthropicOverflowMessage({ requested: 5, limit: null }), bare);
  });

  it('200 seeded bodies with planted keys/URLs never leak a substring of the body', () => {
    // Deterministic 32-bit LCG (Numerical Recipes constants): a failure reproduces exactly.
    let seed = 0x51f3ab1;
    const nextInt = (n) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return n <= 0 ? 0 : seed % n;
    };
    const alphaNum = (len) => {
      const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
      let out = '';
      for (let i = 0; i < len; i += 1) out += chars[nextInt(chars.length)];
      return out;
    };
    const withCommas = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

    for (let i = 0; i < 200; i += 1) {
      const n1 = 100000 + nextInt(900000);
      const n2 = 100000 + nextInt(900000);
      // The key always carries a long digit run; some rows plant it BETWEEN the two numbers, which is
      // exactly where an unredacted \d{3,9} would lift digits out of the key.
      const secret = `sk-live-${alphaNum(2)}${100000000 + nextInt(899999999)}${alphaNum(4)}`;
      const url = `https://example.invalid/${alphaNum(6)}${nextInt(9999)}${alphaNum(3)}`;
      assert.ok(/\d{6,}/.test(secret), 'the planted key carries a digit run');
      const between = i % 2 === 0;
      const message = between
        ? `maximum context length is ${withCommas(n1)} tokens, key ${secret}; you requested ${withCommas(n2)} tokens (${url})`
        : `you requested ${withCommas(n1)} tokens; the limit is ${withCommas(n2)} tokens (key ${secret} url ${url})`;
      const body = { error: { code: 'context_length_exceeded', message } };

      const nums = overflowNumbers(body);
      // The extracted integers are the planted pair (order-normalised), not a default.
      assert.deepEqual(nums, { requested: Math.max(n1, n2), limit: Math.min(n1, n2) }, `row #${i} numbers`);
      // The message is exactly the template filled with those integers...
      const msg = anthropicOverflowMessage(nums);
      assert.equal(msg, `prompt is too long: ${nums.requested} tokens > ${nums.limit} maximum`, `row #${i} template`);
      assert.equal(CLI_TEMPLATE.test(msg), true, `row #${i} CLI regex`);
      // ...and carries no planted secret or URL (nor any other substring of the body).
      assert.equal(msg.includes(secret), false, `row #${i} leaked the key`);
      assert.equal(msg.includes(url), false, `row #${i} leaked the URL`);
    }
  });

  it('the emitted sentence matches the CLI regex', () => {
    assert.equal(CLI_TEMPLATE.test(anthropicOverflowMessage(overflowNumbers({ error: { message: OVERFLOW_BODY } }))), true);
    assert.equal(CLI_TEMPLATE.test(anthropicOverflowMessage({ requested: 1, limit: 2 })), true);
  });

  it('the Anthropic SSE error frame carries the same sentence (stream error path)', () => {
    const transformer = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'claude-x', route: makeRoute() });
    const frames = transformer.onChunk({ error: { code: 'context_length_exceeded', message: OVERFLOW_BODY } });
    const errorFrame = JSON.parse(frames.at(-1).match(/^data: (.*)$/m)[1]);
    assert.equal(errorFrame.type, 'error');
    assert.equal(errorFrame.error.type, 'invalid_request_error');
    assert.equal(errorFrame.error.message, OVERFLOW_MESSAGE);
  });

  it('the REAL production path (SseEventParser -> event.failure -> transformer.fail()) carries the sentence', async () => {
    // The earlier wrap lived in ChatDeltaToAnthropicSse.onChunk, which the SSE overflow path never
    // calls -- relayChatStream hands the parser's `event.failure` straight to transformer.fail(). Driving
    // relayChatStream (not onChunk by hand) is what exposes the gap; the fix is in normalizeUpstreamOutcome.
    const sse = `event: error\ndata: ${JSON.stringify({ error: { code: 'context_length_exceeded', message: OVERFLOW_BODY } })}\n\n`;
    const written = [];
    const res = { write(chunk) { written.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)); } };
    const transformer = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'claude-x', route: makeRoute() });
    const result = await anthropicFace.relayChatStream({
      body: { async *[Symbol.asyncIterator]() { yield Buffer.from(sse, 'utf8'); } },
      transformer,
      res,
    });
    assert.equal(result.streamError, true, 'the SSE error frame is a stream failure');
    const frames = written.join('').split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
    const errorFrame = frames.find((frame) => frame.type === 'error');
    assert.ok(errorFrame, 'an error frame reached the client');
    assert.equal(errorFrame.error.type, 'invalid_request_error');
    assert.equal(errorFrame.error.message, OVERFLOW_MESSAGE, 'the harness literal, not the generic context-length sentence');
  });

  it('a non-stream Anthropic 200 response whose body is an overflow error carries the sentence', () => {
    const translated = chatUpstream.chatResponseToAnthropic(
      { error: { code: 'context_length_exceeded', message: OVERFLOW_BODY } },
      { model: 'claude-x', route: makeRoute() },
    );
    assert.deepEqual(translated, { type: 'error', error: { type: 'invalid_request_error', message: OVERFLOW_MESSAGE } });
    // A non-overflow error keeps the fixed safe sentence.
    const other = chatUpstream.chatResponseToAnthropic({ error: { code: 'server_error', message: 'boom' } }, { model: 'm', route: makeRoute() });
    assert.equal(other.error.message, SAFE_MESSAGES.server_error);
  });

  it('the Responses face reports error.code === context_length_exceeded on stream and non-stream', () => {
    const body = { error: { code: 'context_length_exceeded', message: OVERFLOW_BODY } };
    const nonStream = chatUpstream.chatResponseToResponses(body, { model: 'codex-x', route: makeRoute() });
    assert.equal(nonStream.status, 'failed');
    assert.equal(nonStream.error.code, 'context_length_exceeded');

    const transformer = new chatUpstream.ChatDeltaToResponsesSse({ model: 'codex-x', route: makeRoute() });
    const frames = transformer.onChunk(body);
    const failedFrame = JSON.parse(frames.at(-1).match(/^data: (.*)$/m)[1]);
    assert.equal(failedFrame.type, 'response.failed');
    assert.equal(failedFrame.response.error.code, 'context_length_exceeded');
  });

  it('end to end: the Responses face emits the code through handle() for a 413 overflow body', async () => {
    const res = await driveResponses({ error: { code: 'context_length_exceeded', message: OVERFLOW_BODY } }, 413);
    // The Responses translate face keeps the upstream status; only the code is the pinned contract.
    assert.equal(res.statusCode, 413);
    const envelope = JSON.parse(res.body);
    assert.equal(envelope.error.code, 'context_length_exceeded');
    assert.equal(envelope.error.type, 'context_length_exceeded');
  });
});

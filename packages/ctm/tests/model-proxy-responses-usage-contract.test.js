'use strict';
// The streaming Responses face must
// emit GROSS usage -- `input_tokens` INCLUDES cache reads, exactly as the
// non-stream translation does and exactly as the OpenAI Responses convention
// says. Codex decides auto-compaction on `total_tokens`, so emitting the
// Anthropic NET figure there made it see ~1% of the real context.
//
// The transformer's own `usage` getter stays Anthropic NET: the request budget
// and the telemetry log line read it (the `expectPricedRecord` assertion in
// tests-integration/model-proxy-usage-stream.test.js).
//
// Pure unit-level: no network, no port binding.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const chatUpstream = require('../lib/model-proxy/chat-upstream');
const { createChatResponseTranslators } = require('../lib/model-proxy/chat-response-translators');
const { normalizeUpstreamOutcome } = require('../lib/model-proxy/upstream-outcome');
const responsesFace = require('../lib/model-proxy/responses-face');
const routesMod = require('../lib/model-proxy/routes');

const MODEL_PROXY_DIR = path.join(__dirname, '..', 'lib', 'model-proxy');

function makeRoute(overrides) {
  return Object.assign(
    {
      alias: 'test-route',
      upstreamApis: ['openai-chat'],
      baseUrl: 'http://127.0.0.1:1/v1',
      headers: {},
      caPem: null,
      maxOutputTokens: 16384,
      reasoningField: 'reasoning',
      reasoningParams: { low: {}, medium: {}, xhigh: {}, off: {} },
    },
    overrides,
  );
}

function dataOf(frame) {
  return JSON.parse(frame.match(/^data: (.*)$/m)[1]);
}

/**
 * Drive the streaming Responses transformer over the chunk sequence: a
 * content delta, the stop finish_reason, then the trailing usage-only chunk
 * (choices: []) that real upstreams send last -- and finally end() (or fail()).
 * @returns {{transformer:object, frames:string[]}}
 */
function driveStream(usage, { fail = false } = {}) {
  const transformer = new chatUpstream.ChatDeltaToResponsesSse({ model: 'codex-x', route: makeRoute() });
  const frames = [];
  frames.push(...transformer.onChunk({ choices: [{ delta: { content: 'ok' } }] }));
  frames.push(...transformer.onChunk({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
  frames.push(...transformer.onChunk({ choices: [], usage }));
  frames.push(...(fail ? transformer.fail({}) : transformer.end()));
  return { transformer, frames };
}

/** The terminal (response.completed / response.incomplete / response.failed) frame. */
function terminalOf(frames, eventName) {
  const frame = frames.find((f) => f.includes(`\nevent: ${eventName}\n`) || f.includes(`event: ${eventName}\n`));
  assert.ok(frame, `a ${eventName} frame was emitted`);
  return dataOf(frame).response;
}

// chat-response-translators.js's own chatResponseToResponses, wired here with the
// deps its factory needs. chat-upstream.js wires the same function with the real
// production deps (`createChatResponseTranslators({...})` at its section,
// chat-response-translators.js lines ~105-117 hold the usage arithmetic under
// test). Both are asserted below, so a divergence between the stand-ins and the
// production wiring shows up as a failure rather than as silent agreement.
const REFERENCE_TERMINALS = { stop: 'completed', tool_calls: 'completed', length: 'incomplete', content_filter: 'incomplete' };
const referenceTranslators = createChatResponseTranslators({
  normalizeUpstreamOutcome,
  firstString: (obj, fields) => (fields || []).map((f) => obj?.[f]).find((v) => typeof v === 'string' && v.length > 0) ?? null,
  reasoningFieldsFor: () => [],
  randId: (prefix) => `${prefix}_contract`,
  customToolInputFromArgs: (args) => args,
  responsesTerminalFor: (finish) => (Object.hasOwn(REFERENCE_TERMINALS, finish) ? { status: REFERENCE_TERMINALS[finish] } : { status: 'stream_interrupted' }),
});

/** The non-stream translation of one chat/completions JSON, both wirings. */
function nonStreamUsages(chatJson) {
  return {
    translators: referenceTranslators.chatResponseToResponses(chatJson, { model: 'codex-x', route: makeRoute() }).usage,
    chatUpstream: chatUpstream.chatResponseToResponses(chatJson, { model: 'codex-x', route: makeRoute() }).usage,
  };
}

function chatJsonWithUsage(usage, finishReason = 'stop') {
  return {
    id: 'chatcmpl-contract',
    model: 'm',
    choices: [{ finish_reason: finishReason, message: { role: 'assistant', content: 'ok' } }],
    usage,
  };
}

describe('Responses-face usage contract: streaming emits GROSS input_tokens', () => {
  it('response.completed usage is gross and equals the non-stream translation', () => {
    const usage = { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 900 } };
    // output_tokens_details.reasoning_tokens is 0 here (this usage carries no
    // completion_tokens_details); it rides both the streaming and the non-stream Responses usage.
    const expected = { input_tokens: 1000, input_tokens_details: { cached_tokens: 900 }, output_tokens: 50, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1050 };

    const { transformer, frames } = driveStream(usage);
    const completed = terminalOf(frames, 'response.completed');
    assert.deepEqual(completed.usage, expected);

    // The non-stream path already emitted exactly this (chat-response-translators.js
    // chatResponseToResponses, input_tokens = usage.prompt_tokens) -- under both wirings.
    const nonStream = nonStreamUsages(chatJsonWithUsage(usage));
    assert.deepEqual(nonStream.translators, expected);
    assert.deepEqual(nonStream.chatUpstream, expected);
    assert.deepEqual(completed.usage, nonStream.chatUpstream);

    // ...while the transformer's own getter stays Anthropic NET: the request budget
    // and the telemetry log line read this, not the emitted frame.
    assert.deepEqual(transformer.usage, {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 900,
      cache_creation_input_tokens: 0,
    });
  });

  it('response.failed usage is gross too', () => {
    const usage = { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 900 } };
    const { transformer, frames } = driveStream(usage, { fail: true });
    const failed = terminalOf(frames, 'response.failed');
    assert.equal(failed.status, 'failed');
    assert.deepEqual(failed.usage, {
      input_tokens: 1000, input_tokens_details: { cached_tokens: 900 }, output_tokens: 50, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1050,
    });
    assert.deepEqual(transformer.usage, {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 900,
      cache_creation_input_tokens: 0,
    });
  });

  it('500 seeded pseudo-random triples agree stream vs non-stream, and satisfy the gross invariants', () => {
    // Deterministic 32-bit LCG (Numerical Recipes constants) -- no Math.random, so a
    // failure reproduces exactly.
    let seed = 0x2f6e2b1;
    const nextInt = (n) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return n <= 0 ? 0 : seed % n;
    };

    for (let i = 0; i < 500; i += 1) {
      const prompt = nextInt(200000);
      const cached = nextInt(prompt + 1); // cached <= prompt
      const completion = nextInt(4096);
      const usage = { prompt_tokens: prompt, completion_tokens: completion, prompt_tokens_details: { cached_tokens: cached } };

      const { transformer, frames } = driveStream(usage);
      const streamUsage = terminalOf(frames, 'response.completed').usage;

      // 1. The stream emits exactly what the non-stream translation emits.
      const nonStream = nonStreamUsages(chatJsonWithUsage(usage));
      assert.deepEqual(streamUsage, nonStream.translators, `triple #${i} ${JSON.stringify(usage)}: stream vs translators`);
      assert.deepEqual(streamUsage, nonStream.chatUpstream, `triple #${i} ${JSON.stringify(usage)}: stream vs chat-upstream`);
      // 2. Gross invariants.
      assert.ok(streamUsage.input_tokens >= streamUsage.input_tokens_details.cached_tokens, `triple #${i}: input >= cached`);
      assert.equal(streamUsage.total_tokens, streamUsage.input_tokens + streamUsage.output_tokens, `triple #${i}: total`);
      // 3. The getter is still NET.
      assert.equal(transformer.usage.input_tokens, prompt - cached, `triple #${i}: getter net input`);
      assert.equal(transformer.usage.cache_read_input_tokens, cached, `triple #${i}: getter cache read`);
      assert.equal(transformer.usage.output_tokens, completion, `triple #${i}: getter output`);
    }
  });

  it('the non-stream invalid-JSON fallback usage carries output_tokens_details.reasoning_tokens: 0', async () => {
    // output_tokens_details is 0 when upstream omits it -- every Responses usage shape must carry it,
    // including the responses-face.js non-stream fallback for an unparseable upstream body.
    const route = routesMod.buildRoute({
      id: 'responses-usage-f6',
      upstream_apis: ['openai-chat'],
      base_url: 'http://127.0.0.1:1/v1',
      headers: {},
      max_output_tokens: 8192,
      reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
    });
    const original = chatUpstream.callChatUpstream;
    chatUpstream.callChatUpstream = async () => ({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: { async *[Symbol.asyncIterator]() { yield Buffer.from('not json at all', 'utf8'); } },
    });
    try {
      let status = null;
      let payload = '';
      const res = { writeHead(code) { status = code; }, write() {}, end(chunk) { payload += chunk ? String(chunk) : ''; } };
      const body = { model: 'codex-x', stream: false, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] };
      await responsesFace.handle({ method: 'POST', url: '/r/responses-usage-f6/v1/responses', headers: {} }, res, {
        route, pathSuffix: '/v1/responses', body, rawBody: Buffer.from(JSON.stringify(body)),
        signal: undefined, onAbort: undefined, telemetry: null,
      });
      assert.equal(status, 200);
      const parsed = JSON.parse(payload);
      assert.equal(parsed.status, 'failed');
      assert.deepEqual(parsed.usage, {
        input_tokens: 0,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 0,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 0,
      });
    } finally {
      chatUpstream.callChatUpstream = original;
    }
  });

  it('every lib/model-proxy file that emits Responses usage is on the explicit allow-list', () => {
    // Files that legitimately carry the literal `input_tokens_details` today:
    //  - chat-response-translators.js: the non-stream (and failed) Responses usage;
    //  - chat-upstream.js: the streaming Responses face (responsesUsageFromNet);
    //  - responses-face.js: the passthrough/netting helper + the empty failed usage;
    //  - responses-sse-telemetry.js: the observer that reads the emitted usage.
    // A new emitter must be added here (and to the stream-vs-non-stream contract
    // assertions above), otherwise the two faces can silently drift apart again.
    const ALLOW_LIST = [
      'chat-response-translators.js',
      'chat-upstream.js',
      'responses-face.js',
      'responses-sse-telemetry.js',
    ];

    const files = fs.readdirSync(MODEL_PROXY_DIR).filter((f) => f.endsWith('.js')).sort();
    assert.ok(files.length > 10, 'the model-proxy directory was actually enumerated');
    const emitters = files.filter((f) => fs.readFileSync(path.join(MODEL_PROXY_DIR, f), 'utf8').includes('input_tokens_details'));
    assert.deepEqual(
      emitters,
      ALLOW_LIST,
      'a lib/model-proxy file emitting Responses usage appeared or disappeared: add it to this contract test '
        + '(tests/model-proxy-responses-usage-contract.test.js) and decide whether it must emit GROSS input_tokens',
    );
  });
});

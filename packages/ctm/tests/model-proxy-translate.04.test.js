'use strict';
// Translation fixture suite for both client faces. Assertions are on the exact
// upstream chat/completions body and the exact SSE event sequence, using
// invented fixtures under tests/fixtures/model-proxy/.
//
// Pure unit-level: no real network/port binding here (the query-string-routing /
// unknown-path-404 dispatcher scenario needs a real listening proxy, so it lives
// separately in tests-e2e/model-proxy-routing.test.js).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const chatUpstream = require('../lib/model-proxy/chat-upstream');
const routesMod = require('../lib/model-proxy/routes');
const { AnthropicSseTelemetry } = require('../lib/model-proxy/sse-telemetry');
const { MAX_FRAME_CHARS } = require('../lib/model-proxy/sse-telemetry');
const { ResponsesSseTelemetry, MAX_FRAME_CHARS: MAX_RESPONSES_FRAME_CHARS } = require('../lib/model-proxy/responses-sse-telemetry');
const { recordTranslatedNonstreamTelemetry } = require('../lib/model-proxy/responses-face');
const anthropicFace = require('../lib/model-proxy/anthropic-face');
const { recordPassthroughEffort, mapNativeEffort } = anthropicFace;
// The
// pure negotiation/beta leaf and the extracted identity binding validator.
const autoModeReview = require('../lib/model-proxy/auto-mode-review');
const refusalScope = require('../lib/model-proxy/refusal-scope');
const workerTokens = require('../lib/model-proxy/tokens');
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
      reasoningParams: {
        low: { reasoning_effort: 'low' },
        medium: { reasoning_effort: 'medium' },
        xhigh: { reasoning_effort: 'xhigh' },
        off: {},
      },
    },
    overrides,
  );
}
// ──────
// Bounded-observation contracts: one finite diagnostic vocabulary, a bounded presence-only
// side copy, and the observer's explicit finalization. Presence is never a verdict. The
// dispatcher half (real bytes, exactly-once emission per cycle, gated chunk delivery,
// legacy OAuth) lives in tests-integration/model-proxy-usage-stream.test.js and
// tests-integration/model-proxy-face-selection.test.js.
// Every line now carries four
// additional REQUEST-side labels after `completion=`. A call that names none of them renders exactly
// these documented defaults.
const DIAGNOSTIC_DEFAULT_SUFFIX = ' class=unknown review=requested refusal=none scope=none';
describe('passive Anthropic SSE telemetry', () => {
  it('handles split frames and trailing usage while retaining only counts and protocol metadata', () => {
    const observer = new AnthropicSseTelemetry();
    const telemetry = {};
    const wire = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":3,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t","name":"f","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"secret output"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":4}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    for (let i = 0; i < wire.length; i += 17) observer.push(wire.slice(i, i + 17));
    observer.applyTo(telemetry);
    assert.deepEqual(telemetry, {
      usage: { input_tokens: 3, output_tokens: 4 }, stop: 'tool_use', completedToolCalls: 1,
      visibleTextBytes: Buffer.byteLength('secret output'), streamIntegrity: 'complete',
    });
    assert.equal(JSON.stringify(telemetry).includes('secret output'), false);
  });

  it('counts complete tool blocks only when the terminal stop reason is tool_use', () => {
    const frames = (stop) => [
      'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"t","name":"f","input":{}}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
      `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"${stop}"}}\n\n`,
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    const toolUse = new AnthropicSseTelemetry();
    toolUse.push(frames('tool_use'));
    assert.equal(toolUse.completedToolCalls, 1);
    const maxTokens = new AnthropicSseTelemetry();
    maxTokens.push(frames('max_tokens'));
    assert.equal(maxTokens.completedToolCalls, 0);
  });

  it('keeps oversized multi-line frames bounded and requires message_delta before message_stop', () => {
    const observer = new AnthropicSseTelemetry();
    observer.push(`event: message_delta\ndata: ${'x'.repeat(MAX_FRAME_CHARS)}\ndata: ${'y'.repeat(MAX_FRAME_CHARS)}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`);
    assert.equal(observer.data.length, 0);
    assert.equal(observer.streamIntegrity, 'stream_interrupted');

    const noDelta = new AnthropicSseTelemetry();
    noDelta.push('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    assert.equal(noDelta.streamIntegrity, 'stream_interrupted');
  });

  it('drains many complete frames before applying the per-frame bound and never recovers after an error', () => {
    const observer = new AnthropicSseTelemetry();
    const frame = `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'x'.repeat(40000) } })}\n\n`;
    observer.push(frame + frame);
    assert.equal(observer.upstreamOutcome, null);
    assert.equal(observer.visibleTextBytes, 80000);

    observer.push('event: error\ndata: {"type":"error","error":{"type":"api_error","message":"private"}}\n\n');
    observer.push('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n');
    observer.push('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    const telemetry = {};
    observer.applyTo(telemetry);
    assert.equal(telemetry.streamIntegrity, 'stream_interrupted');
    assert.equal(telemetry.stop, 'stream_interrupted');
    assert.equal(telemetry.upstreamOutcome.kind, 'server_error');
    assert.equal(JSON.stringify(telemetry).includes('private'), false);
  });
});
describe('native Anthropic passthrough effort telemetry', () => {
  it('maps the exact profile effort to its native provider parameter without rewriting the task or cap', () => {
    const body = { model: 'external-model', max_tokens: 2048, messages: [{ role: 'user', content: 'task' }], output_config: { effort: 'low' } };
    const capability = { effort_params: { low: { reasoning_effort: 'low' }, high: { reasoning_effort: 'high' } } };
    const mapped = mapNativeEffort(body, capability);
    assert.equal(mapped.reasoning_effort, 'low');
    assert.equal(mapped.max_tokens, 2048);
    assert.equal(mapped.model, body.model);
    assert.equal(mapped.messages, body.messages);
    assert.equal(Object.hasOwn(body, 'reasoning_effort'), false);
    const telemetry = {};
    recordPassthroughEffort(telemetry, mapped);
    assert.deepEqual(telemetry, { effort: 'low', providerEffort: 'low' });
    assert.equal(mapNativeEffort(body, null), body);
    assert.throws(() => mapNativeEffort(body, { effort_params: { low: { model: 'different-model' } } }), /unsupported/);
  });

  it('records only the validated effort value observed in the request body', () => {
    const telemetry = {};
    recordPassthroughEffort(telemetry, {
      output_config: { effort: 'low' },
      system: 'private prompt',
      messages: [{ content: 'private message' }],
      tools: [{ input_schema: { secret: 'tool args' } }],
    });
    assert.deepEqual(telemetry, { effort: 'low' });
    assert.equal(JSON.stringify(telemetry).includes('private'), false);
    assert.equal(JSON.stringify(telemetry).includes('tool args'), false);

    for (const effort of [undefined, 'max', 2, { value: 'low' }]) {
      const missingOrInvalid = {};
      recordPassthroughEffort(missingOrInvalid, { output_config: { effort } });
      assert.deepEqual(missingOrInvalid, { effort: '-' });
    }
  });
});
describe('passive Codex Responses telemetry', () => {
  it('guards malformed translated responses and only records complete terminal tool actions', () => {
    const malformed = {};
    recordTranslatedNonstreamTelemetry({ status: 'completed', output: [{ type: 'message' }] }, malformed);
    assert.equal(malformed.streamIntegrity, 'invalid_response');
    assert.equal(malformed.stop, 'stream_interrupted');
    assert.equal(malformed.completedToolCalls, 0);

    const complete = {};
    recordTranslatedNonstreamTelemetry({ status: 'completed', output: [{ type: 'function_call', status: 'completed' }], usage: { output_tokens: 2 } }, complete);
    assert.equal(complete.streamIntegrity, 'complete');
    assert.equal(complete.stop, 'tool_use');
    assert.equal(complete.completedToolCalls, 1);

    const interrupted = {};
    recordTranslatedNonstreamTelemetry({ status: 'failed', output: [{ type: 'function_call', status: 'completed' }] }, interrupted);
    assert.equal(interrupted.streamIntegrity, 'stream_interrupted');
    assert.equal(interrupted.completedToolCalls, 0);
  });

  it('observes split event fragments and trailing usage without retaining output text', () => {
    const observer = new ResponsesSseTelemetry();
    const telemetry = {};
    const wire = [
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"private answer"}\n\n',
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"type":"function_call","status":"completed"}}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":8,"output_tokens":5},"output":[{"type":"function_call","status":"completed"}]}}\n\n',
    ].join('');
    for (let i = 0; i < wire.length; i += 11) observer.push(wire.slice(i, i + 11));
    observer.applyTo(telemetry);
    assert.equal(telemetry.usage.output_tokens, 5);
    assert.equal(telemetry.stop, 'tool_use');
    assert.equal(telemetry.completedToolCalls, 1);
    assert.equal(telemetry.visibleTextBytes, Buffer.byteLength('private answer'));
    assert.equal(telemetry.streamIntegrity, 'complete');
    assert.equal(JSON.stringify(telemetry).includes('private answer'), false);
  });

  it('does not classify a stream without response.completed as success', () => {
    const observer = new ResponsesSseTelemetry();
    const telemetry = {};
    observer.push('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"secret"}\n\n');
    observer.applyTo(telemetry);
    assert.equal(telemetry.stop, 'stream_interrupted');
    assert.equal(telemetry.streamIntegrity, 'stream_interrupted');
    assert.equal(telemetry.completedToolCalls, 0);
    assert.equal(JSON.stringify(telemetry).includes('secret'), false);
  });

  it('bounds oversized frames and maps non-stream terminal outcome and usage', () => {
    const oversized = new ResponsesSseTelemetry();
    oversized.push(`event: response.completed\ndata: ${'x'.repeat(MAX_RESPONSES_FRAME_CHARS + 2)}\n\n`);
    assert.equal(oversized.data.length, 0);
    const complete = new ResponsesSseTelemetry();
    const telemetry = {};
    complete.applyResponse({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage: { output_tokens: 12 } }, telemetry);
    assert.equal(telemetry.stop, 'max_tokens');
    assert.equal(telemetry.streamIntegrity, 'complete');
    assert.equal(telemetry.usage.output_tokens, 12);
  });

  it('drains many complete Responses frames before bounding and failure stays irreversible', () => {
    const observer = new ResponsesSseTelemetry();
    const text = 'x'.repeat(40000);
    const frame = `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\n`;
    observer.push(frame + frame);
    assert.equal(observer.upstreamOutcome, null);
    observer.push('event: error\ndata: {"error":{"code":"server_is_overloaded","message":"private"}}\n\n');
    observer.push('event: response.completed\ndata: {"type":"response.completed","response":{"id":"r","status":"completed","output":[],"usage":{}}}\n\n');
    const telemetry = {};
    observer.applyTo(telemetry);
    assert.equal(telemetry.streamIntegrity, 'stream_interrupted');
    assert.equal(telemetry.stop, 'stream_interrupted');
    assert.equal(telemetry.upstreamOutcome.kind, 'server_is_overloaded');
    assert.equal(JSON.stringify(telemetry).includes('private'), false);
  });
});
describe('effectiveOutputCap', () => {
  const { effectiveOutputCap } = require('../lib/model-proxy/output-cap');
  it('capability beats fact beats route beats the printed fallback', () => {
    assert.deepEqual(effectiveOutputCap({ capabilityMaxOutput: 32768, factMaxOutput: 128000, routeConfiguredMaxOutput: 8192 }), { cap: 32768, source: 'capability' });
    assert.deepEqual(effectiveOutputCap({ factMaxOutput: 128000, routeConfiguredMaxOutput: null }), { cap: 128000, source: 'fact' });
    assert.deepEqual(effectiveOutputCap({ routeConfiguredMaxOutput: 8192 }), { cap: 8192, source: 'route' });
    assert.deepEqual(effectiveOutputCap({}), { cap: 64000, source: 'policy' });
    assert.deepEqual(effectiveOutputCap({ policyMaxOutput: 32000 }), { cap: 32000, source: 'policy' });
    assert.deepEqual(effectiveOutputCap({ capabilityMaxOutput: 0, factMaxOutput: -1, routeConfiguredMaxOutput: 1.5 }), { cap: 64000, source: 'policy' });
  });
  it('a fact-less route forwards a 40000-token request upstream untouched (no 16384 fallback)', () => {
    const route = routesMod.buildRoute({ id: 'r4', type: 'openai-compatible', base_url: 'http://127.0.0.1:1/v1', upstream_apis: ['openai-chat'], headers: {}, reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} } });
    const { chatBody } = chatUpstream.anthropicMessagesToChat({ model: 'm', max_tokens: 40000, messages: [{ role: 'user', content: 'hi' }] }, route);
    assert.equal(chatBody.max_tokens, 40000);
  });
  it('buildRoute tells a configured cap from nothing configured', () => {
    const base = { id: 'r3', type: 'openai-compatible', base_url: 'http://127.0.0.1:1/v1', upstream_apis: ['openai-chat'], headers: {}, reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} } };
    assert.equal(routesMod.buildRoute(base).maxOutputTokensConfigured, null);
    assert.equal(routesMod.buildRoute({ ...base, max_output_tokens: 8192 }).maxOutputTokensConfigured, 8192);
  });
});
// ── relay upstream liveness as Anthropic pings ──────
// The chat-translate SSE read loop (relayChatStream) is the ONLY place that may
// emit `event: ping`, and only in response to a real upstream chunk that
// produced no client frame (gateway SSE comment lines, unknown delta fields,
// empty deltas). No timers: if upstream sends nothing, the CLI sees nothing.

describe('relayChatStream ping frames', () => {
  const { relayChatStream, PING_FRAME, LIVENESS_RELAY_MS } = require('../lib/model-proxy/anthropic-face');

  /** Collects every written frame; doubles as a minimal `res`. */
  const fakeRes = () => {
    const frames = [];
    return {
      frames,
      writableEnded: false,
      write(frame) { frames.push(frame); return true; },
      end() { this.writableEnded = true; },
    };
  };

  /** An async iterable of Buffers, one per entry, without touching the network. */
  const bodyOf = (parts) => ({
    async *[Symbol.asyncIterator]() {
      for (const part of parts) yield Buffer.from(part, 'utf8');
    },
  });

  // A chat delta that starts the message (message_start + thinking block).
  // reasoningField: 'reasoning_content' so the delta maps to a thinking block
  // on the same makeRoute() shape the rest of this file uses.
  const liveRoute = () => makeRoute({ reasoningField: 'reasoning_content' });
  const reasoningChunk = 'data: {"choices":[{"delta":{"reasoning_content":"think"}}]}\n\n';
  const keepaliveComment = ': keepalive\n\n';
  const doneChunk = 'data: [DONE]\n\n';

  it('constants: PING_FRAME is a well-formed Anthropic ping and LIVENESS_RELAY_MS is 15000', () => {
    assert.equal(PING_FRAME, 'event: ping\ndata: {"type":"ping"}\n\n');
    assert.equal(LIVENESS_RELAY_MS, 15000);
  });

  it('reasoning delta then 4 keepalive comments 6 s apart -> exactly one ping, at the third comment', async () => {
    let clock = 1_000;
    const now = () => clock;
    const res = fakeRes();
    const transformer = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'claude-x', route: liveRoute() });
    const parts = [];
    parts.push({ s: reasoningChunk, advance: 0 });
    // 4 comment chunks, each 6 s after the previous.
    for (let i = 1; i <= 4; i++) parts.push({ s: keepaliveComment, advance: 6_000 });
    parts.push({ s: doneChunk, advance: 0 });

    const body = {
      async *[Symbol.asyncIterator]() {
        for (const part of parts) {
          clock += part.advance;
          yield Buffer.from(part.s, 'utf8');
        }
      },
    };

    await relayChatStream({ body, transformer, res, now });

    const pingCount = res.frames.filter((f) => f === PING_FRAME).length;
    assert.equal(pingCount, 1, `expected exactly 1 ping frame, got ${pingCount} in ${JSON.stringify(res.frames.map((f) => f.split('\n')[0]))}`);

    // The ping replaces nothing: the data delta's frames are all still there,
    // in order, and the ping sits after them (18 s >= LIVENESS_RELAY_MS after
    // the last write; the 6 s and 12 s comments stayed silent, the 24 s one
    // re-armed nothing because it is still within 15 s of the ping).
    const events = res.frames.map((f) => f.match(/^event: (\S+)/m)?.[1]);
    assert.deepEqual(events, ['message_start', 'content_block_start', 'content_block_delta', 'ping']);
    assert.equal(transformer.started, true);

    // An empty body still relays nothing and reports no [DONE].
    const empty = await relayChatStream({ body: bodyOf([]), transformer: new chatUpstream.ChatDeltaToAnthropicSse({ model: 'm', route: liveRoute() }), res: fakeRes(), now });
    assert.deepEqual(empty, { sawDone: false, streamError: false });
  });

  it('one data chunk then 60 s of silence before the body ends -> 0 pings', async () => {
    let clock = 1_000;
    const res = fakeRes();
    const transformer = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'claude-x', route: liveRoute() });
    // One frame-producing chunk, then the async iterable ends 60 s later
    // WITHOUT yielding anything in between: no chunk, no ping.
    const body = {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(reasoningChunk, 'utf8');
        clock += 60_000; // silence is not observable; the loop must not notice
      },
    };
    const { sawDone, streamError } = await relayChatStream({ body, transformer, res, now: () => clock });
    assert.equal(res.frames.filter((f) => f === PING_FRAME).length, 0);
    assert.equal(sawDone, false);
    assert.equal(streamError, false);
  });

  it('comment chunks before any data chunk (message not started) -> 0 pings, even 60 s apart; frame-producing chunks never ping', async () => {
    let clock = 1_000;
    const now = () => clock;
    const res = fakeRes();
    const transformer = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'claude-x', route: liveRoute() });
    const parts = [];
    for (let i = 0; i < 3; i++) parts.push({ s: keepaliveComment, advance: 60_000 });
    // ... then a data delta 60 s later: it produces frames, so no ping for it.
    parts.push({ s: reasoningChunk, advance: 60_000 });
    parts.push({ s: doneChunk, advance: 0 });

    const body = {
      async *[Symbol.asyncIterator]() {
        for (const part of parts) {
          clock += part.advance;
          yield Buffer.from(part.s, 'utf8');
        }
      },
    };

    await relayChatStream({ body, transformer, res, now });
    const pings = res.frames.filter((f) => f === PING_FRAME);
    assert.equal(pings.length, 0, `expected 0 pings before message_start, got ${pings.length}`);
    const events = res.frames.map((f) => f.match(/^event: (\S+)/m)?.[1]);
    assert.deepEqual(events, ['message_start', 'content_block_start', 'content_block_delta']);
    assert.equal(transformer.started, true); // started only by the data chunk
  });

  it('the loop owns no timers — no setInterval( and no new setTimeout( in anthropic-face.js', () => {
    const facePath = path.join(__dirname, '..', 'lib', 'model-proxy', 'anthropic-face.js');
    const src = fs.readFileSync(facePath, 'utf8');
    assert.equal(src.includes('setInterval('), false, 'setInterval( must not appear in anthropic-face.js');
    // Baseline before 0 setTimeout( occurrences.
    assert.equal((src.match(/\bsetTimeout\(/g) || []).length, 0, 'setTimeout( count must stay at the pre-change baseline of 0');
  });

  it('pings never touch telemetry counters (usage, completedToolCalls, visibleTextBytes, deltaKeys)', async () => {
    let clock = 1_000;
    const now = () => clock;
    const res = fakeRes();
    const transformer = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'claude-x', route: liveRoute() });
    const toolChunk = 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"Bash","arguments":"{\\"cmd\\":\\"ls\\"}"}}]}}]}\n\n';
    const textChunk = 'data: {"choices":[{"delta":{"content":"hi"}}],"usage":{"prompt_tokens":3,"completion_tokens":4}}\n\n';
    const parts = [
      { s: reasoningChunk, advance: 0 },
      { s: keepaliveComment, advance: 15_000 }, // would ping
      { s: keepaliveComment, advance: 15_000 },
      { s: textChunk, advance: 15_000 },
      { s: toolChunk, advance: 0 },
      { s: 'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n', advance: 0 },
      { s: doneChunk, advance: 0 },
    ];
    const body = {
      async *[Symbol.asyncIterator]() {
        for (const part of parts) {
          clock += part.advance;
          yield Buffer.from(part.s, 'utf8');
        }
      },
    };
    await relayChatStream({ body, transformer, res, now });
    for (const f of transformer.end()) res.write(f);

    const pingCount = res.frames.filter((f) => f === PING_FRAME).length;
    assert.ok(pingCount >= 1, 'expected at least one ping to be exercised');
    // Telemetry comes only from real deltas, never from PING_FRAME.
    assert.deepEqual(transformer.usage, { input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
    assert.equal(transformer.visibleTextBytes, Buffer.byteLength('hi'));
    assert.deepEqual(transformer.deltaKeys, ['content', 'reasoning_content', 'tool_calls']);
    assert.equal(transformer.completedToolCalls, 1); // set by end(), from finish_reason tool_calls
    const pingData = PING_FRAME.match(/^data: (.*)$/m)[1];
    assert.equal(pingData, '{"type":"ping"}'); // carries no usage/counter payload
  });

  it('relayChatStream returns sawDone for a [DONE] chunk and reports a body error as streamError', async () => {
    const okRes = fakeRes();
    const okTransformer = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'm', route: liveRoute() });
    const ok = await relayChatStream({ body: bodyOf([reasoningChunk, doneChunk]), transformer: okTransformer, res: okRes, now: Date.now });
    assert.equal(ok.sawDone, true);
    assert.equal(ok.streamError, false);

    const errRes = fakeRes();
    const errTransformer = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'm', route: liveRoute() });
    const errBody = {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(reasoningChunk, 'utf8');
        throw new Error('client disconnected mid-stream');
      },
    };
    const err = await relayChatStream({ body: errBody, transformer: errTransformer, res: errRes, now: Date.now });
    assert.equal(err.streamError, true);
    assert.equal(err.sawDone, false);
  });
});
// ──────
// The negotiation and beta-union contracts are pure leaf behaviour: presence detection,
// the exact fixed 400 envelope, transport gating, and the header union. The dispatcher
// half (zero provider calls, one-request retry, real bytes) lives in
// tests-integration/model-proxy-face-selection.test.js.
describe('auto-mode review negotiation — pure leaf', () => {
  it('reviewRequested() is own top-level presence only — never a nested copy of the word', () => {
    // Presence: every value the client can put in the field, including the degenerate ones.
    assert.equal(autoModeReview.reviewRequested({ safeguards: null }), true);
    assert.equal(autoModeReview.reviewRequested({ safeguards: [] }), true);
    assert.equal(autoModeReview.reviewRequested({ safeguards: {} }), true);
    assert.equal(autoModeReview.reviewRequested({ safeguards: { mode: 'server' } }), true);
    // Own property with an undefined value is still an own property.
    assert.equal(autoModeReview.reviewRequested({ safeguards: undefined }), true);
    // Absence and non-request shapes.
    assert.equal(autoModeReview.reviewRequested({}), false);
    assert.equal(autoModeReview.reviewRequested(null), false);
    assert.equal(autoModeReview.reviewRequested(undefined), false);
    assert.equal(autoModeReview.reviewRequested('safeguards'), false);
    assert.equal(autoModeReview.reviewRequested([{ safeguards: {} }]), false);
    // Nested text/keys are a different feature and are never inspected.
    assert.equal(autoModeReview.reviewRequested({ messages: [{ role: 'user', content: [{ type: 'text', text: 'safeguards: server review' }] }] }), false);
    assert.equal(autoModeReview.reviewRequested({ classifier_context: { safeguards: { mode: 'server' } } }), false);
    assert.equal(autoModeReview.reviewRequested({ system: 'safeguards' }), false);
  });

  it('unsupportedSafeguards() refuses only the translated transport, with the exact fixed 400', () => {
    const body = { model: 'x', messages: [], safeguards: { mode: 'server' } };
    const refusal = autoModeReview.unsupportedSafeguards(body, 'chat-translate');
    assert.deepEqual(refusal, {
      status: 400,
      body: {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: refusalScope.REVIEW_UNAVAILABLE_MESSAGE,
        },
      },
    });
    assert.equal(refusalScope.refusalEntry('claude-code', 'server-review').message, refusal.body.error.message);
    // Native passthrough, count/unknown selections and a missing selection never negotiate.
    for (const mode of ['passthrough', undefined, null, '', 'responses', 'anthropic']) {
      assert.equal(autoModeReview.unsupportedSafeguards(body, mode), null, `mode ${String(mode)}`);
    }
    // A beta-only request (no `safeguards` field) is refused the same way on chat-translate.
    const betaOnly = { model: 'x', messages: [] };
    assert.deepEqual(autoModeReview.unsupportedSafeguards(betaOnly, 'chat-translate', { 'anthropic-beta': 'dangerous-tool-use-2026-09-03' }), {
      status: 400,
      body: {
        type: 'error',
        error: { type: 'invalid_request_error', message: refusalScope.REVIEW_UNAVAILABLE_MESSAGE },
      },
    });
    assert.equal(autoModeReview.unsupportedSafeguards(betaOnly, 'passthrough', { 'anthropic-beta': 'dangerous-tool-use-2026-09-03' }), null);
    // And a request that did not ask for review is never refused, on any transport.
    assert.equal(autoModeReview.unsupportedSafeguards({ model: 'x' }, 'chat-translate'), null);
    assert.equal(autoModeReview.unsupportedSafeguards(null, 'chat-translate'), null);
  });
});
describe('anthropic-beta union', () => {
  it('unions source maps in call order by header name in any case, trims and drops empty parts, and dedupes exact tokens', () => {
    // The routed call-site shape: caller map first, configured route map second, on a
    // destination Object.assign has already filled from both (mixed-case spellings).
    const headers = {
      'anthropic-beta': 'client-a, client-b',
      'Anthropic-Beta': ' route-a ,, client-a , ',
      authorization: 'Bearer caller',
    };
    autoModeReview.mergeAnthropicBetas(headers, { 'anthropic-beta': 'client-a, client-b' }, { 'Anthropic-Beta': 'route-a,client-a' });
    assert.equal(headers['anthropic-beta'], 'client-a,client-b,route-a');
    assert.deepEqual(Object.keys(headers).filter((key) => key.toLowerCase() === 'anthropic-beta'), ['anthropic-beta']);
    assert.deepEqual(headers, { authorization: 'Bearer caller', 'anthropic-beta': 'client-a,client-b,route-a' });
  });

  it('caller tokens keep their order when the destination already holds the configured route beta', () => {
    // Exactly the state _passthrough hands the helper: the configured route beta landed on
    // the destination (its spelling won Object.assign), and the caller's own copy is only in
    // the caller map. Caller-first order must survive that replacement.
    const headers = { 'anthropic-beta': 'configured-route-beta,client-beta-1', 'x-portkey-api-key': 'pk-test' };
    autoModeReview.mergeAnthropicBetas(headers, { 'anthropic-beta': 'client-beta-1, client-beta-2' }, { 'Anthropic-Beta': 'configured-route-beta,client-beta-1' });
    assert.equal(headers['anthropic-beta'], 'client-beta-1,client-beta-2,configured-route-beta');
    assert.equal(new Set(headers['anthropic-beta'].split(',')).size, 3, 'each token appears exactly once');
    assert.equal(headers['x-portkey-api-key'], 'pk-test');
  });

  it('collapses duplicate case spellings into one canonical lower-case key and leaves other headers alone', () => {
    const headers = { 'Anthropic-Beta': 'x', 'ANTHROPIC-BETA': 'y', 'x-portkey-api-key': 'pk-test' };
    autoModeReview.mergeAnthropicBetas(headers);
    assert.deepEqual(headers, { 'x-portkey-api-key': 'pk-test', 'anthropic-beta': 'x,y' });

    // Array-valued header, single token, and a source with no beta at all.
    const arrayValued = {};
    autoModeReview.mergeAnthropicBetas(arrayValued, { 'anthropic-beta': ['a,b', 'c'] });
    assert.deepEqual(arrayValued, { 'anthropic-beta': 'a,b,c' });

    // Nothing to merge must not invent an empty beta header.
    const untouched = { authorization: 'Bearer t' };
    autoModeReview.mergeAnthropicBetas(untouched, { 'x-api-key': 'k' });
    assert.deepEqual(untouched, { authorization: 'Bearer t' });

    // A destination token no source named is kept, after every named source.
    const destinationOnly = { 'anthropic-beta': 'preexisting-token' };
    autoModeReview.mergeAnthropicBetas(destinationOnly, { 'anthropic-beta': 'named-token' });
    assert.equal(destinationOnly['anthropic-beta'], 'named-token,preexisting-token');
  });

  it('the OAuth singleton is added exactly once and is matched as an exact token, never a substring', () => {
    // Resolver/legacy shape: the map already on the wire is named first, the flag is appended.
    const headers = { 'anthropic-beta': 'client-a' };
    autoModeReview.mergeAnthropicBetas(headers, headers, { 'anthropic-beta': 'oauth-2025-04-20' });
    assert.equal(headers['anthropic-beta'], 'client-a,oauth-2025-04-20');
    // Idempotent: the resolver's own merge cannot double the flag.
    autoModeReview.mergeAnthropicBetas(headers, headers, { 'anthropic-beta': 'oauth-2025-04-20' });
    assert.equal(headers['anthropic-beta'], 'client-a,oauth-2025-04-20');
    // A token that merely CONTAINS the flag name is a different beta and must survive.
    const fuzzy = { 'anthropic-beta': 'oauth-2025-04-20-preview' };
    autoModeReview.mergeAnthropicBetas(fuzzy, fuzzy, { 'anthropic-beta': 'oauth-2025-04-20' });
    assert.equal(fuzzy['anthropic-beta'], 'oauth-2025-04-20-preview,oauth-2025-04-20');
  });
});
describe('tokens.validateRequestBinding — side-effect-free identity check', () => {
  const budgetPolicy = {
    revision: 'auto-mode-wp0-v1',
    maxProviderRequests: 4,
    maxOutputTokensTotal: 4096,
    maxOutputTokensPerRequest: 512,
    maxConsecutiveTruncationsNoAction: 2,
    deadlineMs: 60000,
  };
  const mintBudgeted = (session) => workerTokens.mintWorkerToken({
    ctmSessionId: session, aliases: ['r'], ttlMs: 60000,
    generation: 1, modelId: 'm1', routeId: 'r', harness: 'claude-code', policy: budgetPolicy,
  });

  it('accepts an unknown/exempt token; refuses a conflicting explicit identity with the admission code and reserves nothing', async (t) => {
    t.after(() => workerTokens.resetTokens());
    // No entry, and a token with no budget: both are exempt, exactly as admitRequest returns.
    assert.deepEqual(workerTokens.validateRequestBinding(`ctmw_${'0'.repeat(32)}`, { modelId: 'anything' }), { accepted: true });
    const exempt = workerTokens.mintWorkerToken({ ctmSessionId: 'binding-exempt', aliases: ['r'], ttlMs: 60000 });
    assert.deepEqual(workerTokens.validateRequestBinding(exempt, { routeId: 'other', modelId: 'other', harness: 'codex-cli' }), { accepted: true });

    const token = mintBudgeted('binding-budget');
    // Its own identity is accepted.
    assert.deepEqual(workerTokens.validateRequestBinding(token, { routeId: 'r', modelId: 'm1', harness: 'claude-code' }), { accepted: true });
    // A conflicting model/route/harness is refused with the code admission has always used.
    assert.deepEqual(workerTokens.validateRequestBinding(token, { routeId: 'r', modelId: 'm2', harness: 'claude-code' }), { accepted: false, code: 'worker_token_binding_mismatch' });
    assert.deepEqual(workerTokens.validateRequestBinding(token, { routeId: 'other', modelId: 'm1', harness: 'claude-code' }), { accepted: false, code: 'worker_token_binding_mismatch' });
    assert.deepEqual(workerTokens.validateRequestBinding(token, { routeId: 'r', modelId: 'm1', harness: 'codex-cli' }), { accepted: false, code: 'worker_token_binding_mismatch' });
    // The extracted validator is behaviour-identical to admission (same code, no reservation).
    assert.deepEqual(await workerTokens.admitRequest(token, { routeId: 'r', modelId: 'm2', harness: 'claude-code', endpoint: 'generation' }), { accepted: false, code: 'worker_token_binding_mismatch' });
    assert.equal(workerTokens.budgetSnapshot(token).requestCount, 0);
    assert.equal(workerTokens.budgetSnapshot(token).reservedOutputTokens, 0);
    // A matching admit still reserves -- the validation call itself never does.
    const admitted = await workerTokens.admitRequest(token, { routeId: 'r', modelId: 'm1', harness: 'claude-code', endpoint: 'generation', requestedMaxOutput: 128 });
    assert.equal(admitted.accepted, true);
    assert.equal(workerTokens.budgetSnapshot(token).requestCount, 1);
    assert.ok(workerTokens.budgetSnapshot(token).reservedOutputTokens > 0);
  });
});
describe('review diagnostic — one finite line, closed vocabulary', () => {
  it('renders the fixed line and normalizes every value outside the closed sets', () => {
    assert.equal(
      autoModeReview.reviewDiagnostic({ pathKind: 'routed', transport: 'native', status: 200, results: 'present', completion: 'complete' }),
      '[model-proxy] auto_review path=routed transport=native status=200 results=present completion=complete'
        + DIAGNOSTIC_DEFAULT_SUFFIX,
    );
    assert.equal(
      autoModeReview.reviewDiagnostic({ pathKind: 'legacy', transport: 'translated', status: 400, results: 'unsupported', completion: 'incomplete' }),
      '[model-proxy] auto_review path=legacy transport=translated status=400 results=unsupported completion=incomplete'
        + DIAGNOSTIC_DEFAULT_SUFFIX,
    );
    // Every closed-set combination renders verbatim...
    for (const pathKind of ['legacy', 'routed', 'native-lead']) {
      for (const transport of ['native', 'translated']) {
        for (const results of ['present', 'absent', 'unobserved', 'unsupported']) {
          for (const completion of ['complete', 'incomplete', 'unobserved']) {
            for (const requestClass of autoModeReview.REQUEST_CLASSES) {
              assert.equal(
                autoModeReview.reviewDiagnostic({ pathKind, transport, status: 599, results, completion, requestClass, review: 'not_requested', refusal: 'conversation', scope: 'verified' }),
                `[model-proxy] auto_review path=${pathKind} transport=${transport} status=599 results=${results} completion=${completion}`
                  + ` class=${requestClass} review=not_requested refusal=conversation scope=verified`,
              );
            }
          }
        }
      }
    }
    // ...and nothing else is ever interpolated, however it is spelled.
    const hostile = 'upstream_error: sk-ant-' + 'oat-SENTINEL "<script>"';
    for (const fields of [
      { pathKind: hostile, transport: hostile, status: hostile, results: 'DENIED', completion: hostile, requestClass: hostile, review: hostile, refusal: hostile, scope: hostile },
      { pathKind: undefined, transport: null, status: 600, results: [], completion: {}, requestClass: null, review: [], refusal: {}, scope: 0 },
      { pathKind: 7, transport: true, status: -1, results: 'allowed', completion: 'denied', requestClass: true, review: 1, refusal: [], scope: {} },
      { pathKind: {}, transport: [], status: 1.5, results: {}, completion: 'COMPLETE', requestClass: [], review: {}, refusal: 7, scope: true },
    ]) {
      const line = autoModeReview.reviewDiagnostic(fields);
      assert.equal(line, '[model-proxy] auto_review path=unknown transport=unknown status=0 results=unobserved completion=unobserved'
        + DIAGNOSTIC_DEFAULT_SUFFIX);
      assert.equal(line.includes(hostile), false);
    }
    // Missing/empty input degrades to the same fixed labels, never to a raw value.
    assert.equal(
      autoModeReview.reviewDiagnostic(),
      '[model-proxy] auto_review path=unknown transport=unknown status=0 results=unobserved completion=unobserved'
        + DIAGNOSTIC_DEFAULT_SUFFIX,
    );
    assert.equal(
      autoModeReview.reviewDiagnostic({ status: NaN }),
      '[model-proxy] auto_review path=unknown transport=unknown status=0 results=unobserved completion=unobserved'
        + DIAGNOSTIC_DEFAULT_SUFFIX,
    );
  });

  it('never claims a tool verdict, a review outcome or a billing effect, in any combination', () => {
    for (const pathKind of ['legacy', 'routed', 'native-lead', 'unknown']) {
      for (const transport of ['native', 'translated', 'unknown']) {
        for (const results of ['present', 'absent', 'unobserved', 'unsupported']) {
          for (const completion of ['complete', 'incomplete', 'unobserved']) {
            // A strict anchor: status digits only, and exactly the nine fixed labels.
            assert.match(
              autoModeReview.reviewDiagnostic({ pathKind, transport, status: 0, results, completion }),
              /^\[model-proxy\] auto_review path=(legacy|routed|native-lead|unknown) transport=(native|translated|unknown) status=\d{1,3} results=(present|absent|unobserved|unsupported) completion=(complete|incomplete|unobserved) class=(main|subagent|workflow|compaction|auxiliary|side_reply|unknown) review=(requested|not_requested) refusal=(conversation|none) scope=(verified|unverified|unknown|none)$/,
            );
          }
        }
      }
    }
    const line = autoModeReview.reviewDiagnostic({ pathKind: 'routed', transport: 'native', status: 200, results: 'present', completion: 'complete' });
    assert.doesNotMatch(line, /allow|deny|denied|verdict|billing|billed|free|classifier_context|safeguard_results/i);
  });

  it('emits exactly one console.log line per call and returns nothing else', () => {
    const original = console.log;
    const lines = [];
    console.log = (...args) => { lines.push(args.join(' ')); };
    let returned;
    try {
      returned = autoModeReview.logReviewDiagnostic({ pathKind: 'routed', transport: 'translated', status: 400, results: 'unsupported', completion: 'complete' });
    } finally {
      console.log = original;
    }
    assert.equal(returned, undefined);
    assert.deepEqual(lines, ['[model-proxy] auto_review path=routed transport=translated status=400 results=unsupported completion=complete'
      + DIAGNOSTIC_DEFAULT_SUFFIX]);
  });
});
describe('bounded JSON observation', () => {
  it('retains up to the cap, refuses the crossing chunk outright and drops everything already held', () => {
    const bounded = new autoModeReview.BoundedJsonObservation({ maxBytes: 8 });
    bounded.push(Buffer.from('1234'));
    assert.equal(bounded.bytes, 4);
    assert.equal(bounded.sawBytes, true);
    assert.equal(bounded.overflow, false);
    bounded.push(Buffer.from('5678')); // exactly at the cap: still retained
    assert.equal(bounded.bytes, 8);
    assert.equal(bounded.overflow, false);
    assert.equal(bounded.buffer().toString('utf8'), '12345678');
    bounded.push(Buffer.from('90')); // one byte past the remaining capacity: never retained
    assert.equal(bounded.overflow, true, 'the crossing chunk must be refused, not truncated');
    assert.equal(bounded.bytes, 0, 'everything already held is dropped at once');
    assert.equal(bounded.chunks.length, 0);
    assert.equal(bounded.buffer().length, 0, 'no partial prefix survives to be parsed as a complete body');
    bounded.push(Buffer.from('more'));
    assert.equal(bounded.bytes, 0, 'an overflowing observation stays empty');
  });

  it('uses the routed native 4MiB bound by default and sees a copy of the bytes it is given', () => {
    assert.equal(autoModeReview.MAX_OBSERVED_JSON_BYTES, 4 * 1024 * 1024);
    assert.equal(new autoModeReview.BoundedJsonObservation().maxBytes, autoModeReview.MAX_OBSERVED_JSON_BYTES);
    // An invalid cap falls back to the shared bound rather than becoming unbounded.
    assert.equal(new autoModeReview.BoundedJsonObservation({ maxBytes: 0 }).maxBytes, autoModeReview.MAX_OBSERVED_JSON_BYTES);
    assert.equal(new autoModeReview.BoundedJsonObservation({ maxBytes: 1.5 }).maxBytes, autoModeReview.MAX_OBSERVED_JSON_BYTES);

    const bounded = new autoModeReview.BoundedJsonObservation({ maxBytes: 16 });
    const wire = Buffer.from('{"a":1}');
    bounded.push(wire);
    wire.fill('x'); // the observation must not alias the forwarded chunk
    assert.equal(bounded.buffer().toString('utf8'), '{"a":1}');
    const empty = new autoModeReview.BoundedJsonObservation({ maxBytes: 16 });
    empty.push(Buffer.alloc(0));
    assert.equal(empty.sawBytes, false, 'an empty chunk is not evidence of a body');
    assert.equal(empty.overflow, false);
  });

  it('makes a presence verdict from an own safeguard_results field only, and never absent from weak evidence', () => {
    const present = { results: 'present', completion: 'complete' };
    assert.deepEqual(autoModeReview.jsonObservationVerdict({ sawBytes: true, parsed: { safeguard_results: null } }), present);
    assert.deepEqual(autoModeReview.jsonObservationVerdict({ sawBytes: true, parsed: { safeguard_results: [] } }), present);
    assert.deepEqual(autoModeReview.jsonObservationVerdict({ sawBytes: true, parsed: { safeguard_results: [{ type: 'auto_mode', allowed: true }] } }), present);
    // A nested/renamed field is a different thing, and never presence.
    assert.deepEqual(autoModeReview.jsonObservationVerdict({ sawBytes: true, parsed: { message: { safeguard_results: null } } }), { results: 'absent', completion: 'complete' });
    assert.deepEqual(autoModeReview.jsonObservationVerdict({ sawBytes: true, parsed: { id: 'msg_1', usage: { input_tokens: 1 } } }), { results: 'absent', completion: 'complete' });
    // Malformed / oversized / interrupted / never-seen evidence is unobserved, never absent.
    for (const state of [
      { sawBytes: true, parseFailed: true },
      { sawBytes: true, overflow: true },
      { sawBytes: true, interrupted: true },
      { sawBytes: false },
    ]) {
      assert.deepEqual(
        autoModeReview.jsonObservationVerdict(state),
        { results: 'unobserved', completion: state.sawBytes ? 'incomplete' : 'unobserved' },
        JSON.stringify(state),
      );
    }
    // A partial observation is unobserved even when a result field was on the wire --
    // results and completion are one claim about the observation, so present/absent always
    // implies completion=complete.
    assert.deepEqual(autoModeReview.jsonObservationVerdict({ sawBytes: true, interrupted: true, parsed: { safeguard_results: null } }), { results: 'unobserved', completion: 'incomplete' });
    assert.deepEqual(autoModeReview.jsonObservationVerdict({ sawBytes: true, parseFailed: true, parsed: { safeguard_results: null } }), { results: 'unobserved', completion: 'incomplete' });
    for (const verdict of [
      autoModeReview.jsonObservationVerdict({ sawBytes: true, parsed: { safeguard_results: null } }),
      autoModeReview.jsonObservationVerdict({ sawBytes: true, parsed: {} }),
      autoModeReview.jsonObservationVerdict({ sawBytes: true, overflow: true }),
      autoModeReview.jsonObservationVerdict({}),
    ]) {
      if (verdict.results !== 'unobserved') assert.equal(verdict.completion, 'complete', JSON.stringify(verdict));
    }

    assert.equal(autoModeReview.hasSafeguardResults({ safeguard_results: null }), true);
    assert.equal(autoModeReview.hasSafeguardResults({ safeguard_results: undefined }), true);
    assert.equal(autoModeReview.hasSafeguardResults({}), false);
    assert.equal(autoModeReview.hasSafeguardResults(null), false);
    assert.equal(autoModeReview.hasSafeguardResults([{ safeguard_results: null }]), false, 'an array is not the result envelope');
    assert.equal(autoModeReview.hasSafeguardResults('safeguard_results'), false);
  });

  it('keeps a negative observation for a successful response only', () => {
    const absent = { results: 'absent', completion: 'complete' };
    assert.deepEqual(autoModeReview.reviewVerdictForStatus(absent, 200), absent);
    assert.deepEqual(autoModeReview.reviewVerdictForStatus(absent, 299), absent);
    for (const status of [400, 401, 403, 429, 500, 502, 0, undefined, NaN]) {
      assert.deepEqual(autoModeReview.reviewVerdictForStatus(absent, status), { results: 'unobserved', completion: 'complete' }, `status ${String(status)}`);
    }
    const present = { results: 'present', completion: 'complete' };
    assert.equal(autoModeReview.reviewVerdictForStatus(present, 400), present);
    const partial = { results: 'unobserved', completion: 'incomplete' };
    assert.equal(autoModeReview.reviewVerdictForStatus(partial, 200), partial);
  });
});

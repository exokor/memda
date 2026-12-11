'use strict';
// Translation fixture suite for both client faces. Assertions are on the exact
// upstream chat/completions body and the exact SSE event sequence, using
// invented fixtures under tests/fixtures/model-proxy/ (the captured originals were removed by the privacy scrub).
//
// Pure unit-level: no real network/port binding here (the query-string-routing /
// unknown-path-404 dispatcher scenario needs a real listening proxy, so it lives
// separately in tests-e2e/model-proxy-routing.test.js).

const { describe, it } = require('node:test');
const { EventEmitter } = require('node:events');
const assert = require('node:assert/strict');
const chatUpstream = require('../lib/model-proxy/chat-upstream');
const { AnthropicSseTelemetry } = require('../lib/model-proxy/sse-telemetry');
const { MAX_FRAME_CHARS } = require('../lib/model-proxy/sse-telemetry');
const anthropicFace = require('../lib/model-proxy/anthropic-face');
const { normalizeUpstreamOutcome, SAFE_MESSAGES } = require('../lib/model-proxy/upstream-outcome');
// Unit-asserts the telemetry log line, which lives behind the proxy entrypoint.
const proxy = require('../oauth-proxy');
// The
// pure negotiation/beta leaf and the extracted identity binding validator.
const autoModeReview = require('../lib/model-proxy/auto-mode-review');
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
describe('SSE observation finalization', () => {
  const frames = (options = {}) => [
    `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_wp1', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 3, output_tokens: 0 }, ...(options.messageSafeguards ? { safeguard_results: null } : {}) } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_wp1', name: 'Bash', input: {} } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'héllo 🌍' } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: options.stop || 'tool_use', ...(options.deltaSafeguards ? { safeguard_results: [{ type: 'auto_mode', allowed: null }] } : {}) }, usage: { output_tokens: 4 } })}\n\n`,
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join('');

  it('a review-only delta never erases an earlier terminal stop and never invents one', () => {
    const observer = new AnthropicSseTelemetry();
    // The installed client's non-destructive merge: terminal tool_use delta, then a
    // review-only delta carrying no stop_reason at all, then message_stop.
    observer.push(frames());
    observer.push('event: message_delta\ndata: {"type":"message_delta","delta":{"safeguard_results":[{"type":"auto_mode","allowed":true}]}}\n\n');
    const telemetry = {};
    observer.applyTo(telemetry);
    assert.equal(telemetry.stop, 'tool_use', 'the review-only delta must not clear the remembered stop');
    assert.equal(telemetry.completedToolCalls, 1);
    assert.equal(telemetry.streamIntegrity, 'complete');
    assert.equal(observer.safeguardResultsPresent, true);
    assert.deepEqual(observer.finishObservation(), { results: 'present', completion: 'complete' });

    // Safeguards alone never invent a terminal stop: no stop_reason anywhere stays interrupted.
    const reviewOnly = new AnthropicSseTelemetry();
    reviewOnly.push('event: message_delta\ndata: {"type":"message_delta","delta":{"safeguard_results":null}}\n\n');
    reviewOnly.push('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    const reviewOnlyTelemetry = {};
    reviewOnly.applyTo(reviewOnlyTelemetry);
    assert.equal(reviewOnlyTelemetry.stop, undefined);
    assert.equal(reviewOnlyTelemetry.streamIntegrity, 'stream_interrupted');
    assert.equal(reviewOnly.safeguardResultsPresent, true, 'the presence itself was still recorded');
    assert.deepEqual(reviewOnly.finishObservation(), { results: 'unobserved', completion: 'incomplete' });
  });

  it('reports presence plus completion only for a clean terminal stream, with no verdict text retained', () => {
    const clean = new AnthropicSseTelemetry();
    clean.push(frames({ deltaSafeguards: true }));
    assert.deepEqual(clean.finishObservation(), { results: 'present', completion: 'complete' });
    // Presence is a boolean, never the observed value: nothing to re-read or interpret.
    assert.equal(typeof clean.safeguardResultsPresent, 'boolean');
    assert.equal(JSON.stringify(clean).includes('allowed'), false);

    const absent = new AnthropicSseTelemetry();
    absent.push(frames());
    assert.deepEqual(absent.finishObservation(), { results: 'absent', completion: 'complete' });

    // The extension field: presence on the message_start message object counts too.
    const onMessage = new AnthropicSseTelemetry();
    onMessage.push(frames({ messageSafeguards: true }));
    assert.equal(onMessage.safeguardResultsPresent, true);
    assert.deepEqual(onMessage.finishObservation(), { results: 'present', completion: 'complete' });

    // A message_start message with a merely nested copy of the name is not presence.
    const nested = new AnthropicSseTelemetry();
    nested.push('event: message_start\ndata: {"type":"message_start","message":{"id":"m","metadata":{"safeguard_results":null}}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n');
    assert.equal(nested.safeguardResultsPresent, false);
    assert.deepEqual(nested.finishObservation(), { results: 'absent', completion: 'complete' });
  });

  it('a partial tail, an undelivered frame, a malformed frame and an oversized frame are all unobserved/incomplete', () => {
    const trailing = new AnthropicSseTelemetry();
    trailing.push(frames());
    trailing.push('event: message_delta\ndata: {"type":"mess');
    assert.equal(trailing.streamIntegrity, 'complete', 'the valid terminal frame pair was observed');
    assert.deepEqual(trailing.finishObservation(), { results: 'unobserved', completion: 'incomplete' });

    const undelivered = new AnthropicSseTelemetry();
    undelivered.push('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n');
    assert.deepEqual(undelivered.finishObservation(), { results: 'unobserved', completion: 'incomplete' });

    const malformed = new AnthropicSseTelemetry();
    malformed.push('event: message_delta\ndata: {broken}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n');
    assert.equal(malformed.failed, true);
    assert.deepEqual(malformed.finishObservation(), { results: 'unobserved', completion: 'incomplete' });

    const oversized = new AnthropicSseTelemetry();
    oversized.push(`event: message_delta\ndata: ${'x'.repeat(MAX_FRAME_CHARS + 1)}\n\n`);
    assert.equal(oversized.failed, true);
    assert.deepEqual(oversized.finishObservation(), { results: 'unobserved', completion: 'incomplete' });

    // Nothing was ever observed: completion is unknown, not "incomplete".
    assert.deepEqual(new AnthropicSseTelemetry().finishObservation(), { results: 'unobserved', completion: 'unobserved' });
  });

  it('an interrupted relay never reports complete/present/absent (a partial observation is unobserved)', () => {
    const interrupted = new AnthropicSseTelemetry();
    interrupted.push(frames());
    const verdict = interrupted.finishObservation({ interrupted: true });
    assert.deepEqual(verdict, { results: 'unobserved', completion: 'incomplete' });

    const interruptedWithPresence = new AnthropicSseTelemetry();
    interruptedWithPresence.push(frames({ deltaSafeguards: true }));
    assert.equal(interruptedWithPresence.safeguardResultsPresent, true);
    assert.deepEqual(interruptedWithPresence.finishObservation({ interrupted: true }), { results: 'unobserved', completion: 'incomplete' });

    // Even a full terminal pair plus a later interruption cannot claim a result.
    const terminalThenInterrupted = new AnthropicSseTelemetry();
    terminalThenInterrupted.push(frames({ deltaSafeguards: true }));
    assert.equal(terminalThenInterrupted.streamIntegrity, 'complete');
    assert.equal(terminalThenInterrupted.finishObservation({ interrupted: true }).completion, 'incomplete');
    assert.notEqual(terminalThenInterrupted.finishObservation({ interrupted: true }).results, 'absent');

    // The two axes are one claim about the observation: present/absent implies the response
    // was observed to its terminal frame, and the same stream degrades to unobserved when
    // the caller reports an interruption.
    const cleanObserver = new AnthropicSseTelemetry();
    cleanObserver.push(frames({ deltaSafeguards: true }));
    assert.deepEqual(cleanObserver.finishObservation(), { results: 'present', completion: 'complete' });
    assert.deepEqual(cleanObserver.finishObservation({ interrupted: true }), { results: 'unobserved', completion: 'incomplete' });
  });

  it('split Unicode, one-byte partitions and the caller decoder flush keep the same verdict', () => {
    const wire = Buffer.from(frames({ deltaSafeguards: true }), 'utf8');
    const decoder = new TextDecoder();
    const oneByte = new AnthropicSseTelemetry({ trackToolState: false });
    for (const byte of wire) oneByte.push(decoder.decode(Uint8Array.of(byte), { stream: true }));
    oneByte.push(decoder.decode());
    assert.equal(oneByte.responseId, 'msg_wp1');
    assert.equal(oneByte.visibleTextBytes, Buffer.byteLength('héllo 🌍'));
    assert.equal(oneByte.usage.input_tokens, 3);
    assert.equal(oneByte.usage.output_tokens, 4);
    assert.deepEqual(oneByte.finishObservation(), { results: 'present', completion: 'complete' });

    // A body that ends mid-character: the flush decodes the truncated sequence and the
    // observation stays incomplete -- a valid terminal frame cannot rescue lost bytes.
    const eofDecoder = new TextDecoder();
    const eof = new AnthropicSseTelemetry();
    eof.push(eofDecoder.decode(wire, { stream: true }));
    eof.push(eofDecoder.decode(Buffer.from('🌍', 'utf8').subarray(0, 2), { stream: true }));
    const flush = eofDecoder.decode();
    assert.ok(flush.length > 0, 'the flush reports the truncated character');
    eof.push(flush);
    assert.deepEqual(eof.finishObservation(), { results: 'unobserved', completion: 'incomplete' });
  });

  it('the presence-only legacy mode never retains unmatched tool indices', () => {
    const presenceOnly = new AnthropicSseTelemetry({ trackToolState: false });
    for (let i = 0; i < 64; i++) {
      presenceOnly.push(`event: content_block_start\ndata: {"type":"content_block_start","index":${i},"content_block":{"type":"tool_use","id":"t${i}","name":"f","input":{}}}\n\n`);
    }
    assert.equal(presenceOnly.openTools.size, 0, 'unmatched tool starts must not accumulate');
    assert.equal(presenceOnly.completedToolCalls, 0);
    assert.equal(presenceOnly.completedToolBlocks, 0);

    const tracked = new AnthropicSseTelemetry();
    tracked.push('event: content_block_start\ndata: {"type":"content_block_start","index":7,"content_block":{"type":"tool_use","id":"t","name":"f","input":{}}}\n\n');
    assert.equal(tracked.openTools.size, 1, 'the routed budget observer keeps its existing accounting');
    assert.equal(new AnthropicSseTelemetry().trackToolState, true, 'the default is unchanged');
  });

  it('the presence-only legacy mode retains no usage keys at all (512 distinct keys, 512 frames)', () => {
    // The legacy relay observes a provider response it did not author: an upstream-chosen
    // usage object is an unbounded key set, and retaining it would grow with the stream.
    // `trackToolState:false, trackUsage:false` is the presence-only contract -- exactly what
    // oauth-proxy.js passes -- so nothing but the one boolean presence bit is kept.
    const presenceOnly = new AnthropicSseTelemetry({ trackToolState: false, trackUsage: false });
    const FRAMES = 512;
    for (let i = 0; i < FRAMES; i++) {
      presenceOnly.push(`event: message_start\ndata: {"type":"message_start","message":{"id":"m${i}","usage":{"injected_key_${i}":${i}}}}\n\n`);
      presenceOnly.push(`event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","safeguard_results":null},"usage":{"delta_key_${i}":${i}}}\n\n`);
      presenceOnly.push(`event: content_block_start\ndata: {"type":"content_block_start","index":${i},"content_block":{"type":"tool_use","id":"t${i}","name":"f","input":{}}}\n\n`);
    }
    presenceOnly.push('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    // The observer's own initialization is `null` (unchanged): presence-only mode leaves it
    // exactly as constructed, and retains no key at all.
    assert.equal(presenceOnly.usage, null, 'no provider usage object is retained in presence-only mode');
    assert.equal(Object.keys(presenceOnly.usage || {}).length, 0, `${FRAMES} distinct keys must retain nothing`);
    assert.equal(presenceOnly.openTools.size, 0, `${FRAMES} unmatched tool starts must retain nothing`);
    assert.equal(JSON.stringify(presenceOnly).includes('injected_key_'), false, 'no retained field carries provider-controlled naming');
    // The one thing this mode is FOR: presence, plus a clean completion verdict.
    assert.equal(presenceOnly.safeguardResultsPresent, true);
    assert.deepEqual(presenceOnly.finishObservation(), { results: 'present', completion: 'complete' });

    // The routed budget observer is untouched: its usage accounting still works, and the
    // defaults are what every existing caller gets.
    const routed = new AnthropicSseTelemetry();
    assert.equal(routed.trackUsage, true);
    assert.equal(routed.trackToolState, true);
    routed.push('event: message_start\ndata: {"type":"message_start","message":{"id":"m","usage":{"input_tokens":3}}}\n\n');
    routed.push('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n');
    routed.push('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    assert.deepEqual(routed.usage, { input_tokens: 3, output_tokens: 4 }, 'routed usage accounting is unchanged');

    // The two switches are independent: tool indices still work with usage retention off.
    const toolsOnly = new AnthropicSseTelemetry({ trackUsage: false });
    toolsOnly.push('event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"t","name":"f","input":{}}}\n\n');
    assert.equal(toolsOnly.openTools.size, 1);
    assert.equal(toolsOnly.usage, null);
  });

  it('the downstream-close tracker distinguishes a premature close from an ordinary response end', () => {
    const pair = () => {
      const req = new EventEmitter();
      Object.assign(req, { aborted: false });
      const res = new EventEmitter();
      Object.assign(res, { writableEnded: false, destroyed: false });
      return { req, res };
    };

    // A live response is not interrupted...
    const live = pair();
    const liveTracker = autoModeReview.trackDownstreamClose(live.req, live.res);
    assert.equal(liveTracker.closed(), false);
    assert.equal(liveTracker.interrupted(), false);
    // ...even when the client later closes a FINISHED response: that is the ordinary end of
    // the exchange, not a premature closure.
    live.res.writableEnded = true;
    live.res.emit('close');
    assert.equal(liveTracker.closed(), false);
    assert.equal(liveTracker.interrupted(), false);
    liveTracker.stop();

    // A response that closes before it finished is premature, and never complete.
    const cut = pair();
    const cutTracker = autoModeReview.trackDownstreamClose(cut.req, cut.res);
    cut.res.emit('close');
    assert.equal(cutTracker.closed(), true);
    assert.equal(cutTracker.interrupted(), true);
    cutTracker.stop();

    // The live stream state is consulted too: an aborted request or a destroyed response is
    // interrupted even if this caller never saw the event itself.
    const aborted = pair();
    const abortedTracker = autoModeReview.trackDownstreamClose(aborted.req, aborted.res);
    aborted.req.aborted = true;
    assert.equal(abortedTracker.interrupted(), true);
    abortedTracker.stop();
    const destroyed = pair();
    const destroyedTracker = autoModeReview.trackDownstreamClose(destroyed.req, destroyed.res);
    destroyed.res.destroyed = true;
    assert.equal(destroyedTracker.interrupted(), true);
    destroyedTracker.stop();

    // stop() removes both listeners, so a long-lived request/response pair cannot accumulate
    // them (the repo's own listener-leak rule).
    const cleaned = pair();
    const cleanedTracker = autoModeReview.trackDownstreamClose(cleaned.req, cleaned.res);
    assert.equal(cleaned.req.listenerCount('aborted'), 1);
    assert.equal(cleaned.res.listenerCount('close'), 1);
    cleanedTracker.stop();
    assert.equal(cleaned.req.listenerCount('aborted'), 0);
    assert.equal(cleaned.res.listenerCount('close'), 0);
    cleaned.res.emit('close');
    assert.equal(cleanedTracker.closed(), false, 'a stopped tracker no longer observes closures');
  });
});
// The routed native relay finalizes EXACTLY ONCE on every exit, including a rejected
// token resolver and a throwing abort callback -- and it rethrows the ORIGINAL error untouched
// rather than swallowing or rewriting it. Pure: the resolver rejects and the already-aborted
// signal fails before any dial, so no port and no network are involved.
describe('native relay finalization on callback failure', () => {
  const nativeRoute = () => ({
    alias: 'wp1-callback', baseUrl: 'http://127.0.0.1:1/v1', headers: {}, upstreamApis: ['anthropic-messages'], caPem: null,
  });

  function relayPair({ url = '/r/wp1-callback/v1/messages' } = {}) {
    const req = new EventEmitter();
    Object.assign(req, { method: 'POST', url, headers: { 'content-type': 'application/json' }, aborted: false });
    const res = new EventEmitter();
    Object.assign(res, {
      headersSent: false, writableEnded: false, destroyed: false, status: null, body: '',
      writeHead(status) { this.status = status; this.headersSent = true; return this; },
      write(chunk) { this.body += String(chunk); return true; },
      end(chunk) { if (chunk !== undefined) this.body += String(chunk); this.writableEnded = true; },
    });
    return { req, res };
  }

  function reviewContext(overrides = {}) {
    const body = { model: 'x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }], safeguards: { option: 'server' } };
    return {
      route: nativeRoute(),
      pathSuffix: '/v1/messages',
      body,
      rawBody: Buffer.from(JSON.stringify(body)),
      signal: undefined,
      onAbort: undefined,
      resolveOauthToken: undefined,
      telemetry: null,
      ...overrides,
    };
  }

  async function withConsoleLines(fn) {
    const original = console.log;
    const lines = [];
    console.log = (...args) => { lines.push(args.join(' ')); };
    try {
      await fn(lines);
    } finally {
      console.log = original;
    }
    return lines;
  }

  it('logs exactly one unobserved diagnostic when the token resolver rejects, and rethrows that same error', async () => {
    const { req, res } = relayPair();
    const tokenError = new Error('wp1-token-resolver-sentinel-4b21');
    const lines = await withConsoleLines(async () => {
      await assert.rejects(
        () => anthropicFace.handle(req, res, reviewContext({
          route: { ...nativeRoute(), authMode: 'oauth' },
          resolveOauthToken: async () => { throw tokenError; },
        })),
        (err) => {
          assert.equal(err, tokenError, 'the original auth error propagates unchanged (same object, not a rewrap)');
          return true;
        },
      );
    });
    assert.deepEqual(lines, [
      '[model-proxy] auto_review path=routed transport=native status=0 results=unobserved completion=unobserved'
        + DIAGNOSTIC_DEFAULT_SUFFIX,
    ]);
    assert.equal(lines.join('\n').includes('wp1-token-resolver-sentinel-4b21'), false, 'no raw error text reaches the line');
    assert.equal(res.headersSent, false, 'a failed observation writes no response of its own');
  });

  it('logs exactly one unobserved diagnostic when the abort callback throws, and rethrows that same error', async () => {
    const { req, res } = relayPair();
    const abortError = new Error('wp1-abort-callback-sentinel-77c0');
    // An already-aborted signal makes upstreamRequest reject with AbortError before dialing,
    // so the relay's abort branch runs onAbort() -- the throwing callback under test.
    const controller = new AbortController();
    controller.abort();
    const lines = await withConsoleLines(async () => {
      await assert.rejects(
        () => anthropicFace.handle(req, res, reviewContext({
          signal: controller.signal,
          onAbort: () => { throw abortError; },
        })),
        (err) => {
          assert.equal(err, abortError, 'the original callback error propagates unchanged');
          return true;
        },
      );
    });
    assert.deepEqual(lines, [
      '[model-proxy] auto_review path=routed transport=native status=0 results=unobserved completion=unobserved'
        + DIAGNOSTIC_DEFAULT_SUFFIX,
    ]);
    assert.equal(lines.join('\n').includes('wp1-abort-callback-sentinel-77c0'), false, 'no raw error text reaches the line');
  });

  it('logs nothing at all when the same callbacks fail on a request that never asked for review', async () => {
    const plain = { model: 'x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] };
    const lines = await withConsoleLines(async () => {
      const first = relayPair();
      await assert.rejects(
        () => anthropicFace.handle(first.req, first.res, reviewContext({
          body: plain,
          rawBody: Buffer.from(JSON.stringify(plain)),
          route: { ...nativeRoute(), authMode: 'oauth' },
          resolveOauthToken: async () => { throw new Error('wp1-nonreview-token-sentinel'); },
        })),
        () => true,
      );
      const second = relayPair();
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(
        () => anthropicFace.handle(second.req, second.res, reviewContext({
          body: plain,
          rawBody: Buffer.from(JSON.stringify(plain)),
          signal: controller.signal,
          onAbort: () => { throw new Error('wp1-nonreview-abort-sentinel'); },
        })),
        () => true,
      );
    });
    assert.deepEqual(lines, [], 'no review presence was established, so no line is emitted');
  });

});
// The observation bound must be enforced by MEASUREMENT, before the bytes are copied.
// An over-cap chunk is the exact case the bound exists for, so it must never be allocated even
// once (an upstream can make that chunk arbitrarily large).
describe('bounded JSON observation refuses oversized chunks before copying them', () => {
  it('measures Buffer/Uint8Array/string lengths without copying, and copies only what fits', (t) => {
    const fromSpy = t.mock.method(Buffer, 'from');
    const bounded = new autoModeReview.BoundedJsonObservation({ maxBytes: 8 });
    const before = fromSpy.mock.callCount();

    // A chunk that does not fit is refused by measurement: no copy is ever made for it, and the
    // bytes already held are dropped at once.
    bounded.push(Buffer.alloc(4, 0x61)); // 4 bytes: fits, retained
    assert.equal(fromSpy.mock.callCount(), before + 1, 'a fitting chunk is copied exactly once');
    const afterFitting = fromSpy.mock.callCount();
    bounded.push(Buffer.alloc(1024 * 1024, 0x78)); // 1 MiB, far past the remaining 4 bytes
    assert.equal(fromSpy.mock.callCount(), afterFitting, 'an oversized chunk is never copied');
    assert.equal(bounded.overflow, true);
    assert.equal(bounded.bytes, 0);
    assert.equal(bounded.chunks.length, 0);
    assert.equal(bounded.buffer().length, 0, 'no partial prefix survives to be parsed as a body');

    // Once over, nothing more is observed at all -- also without copying.
    const afterOverflow = fromSpy.mock.callCount();
    bounded.push(Buffer.alloc(4, 0x61));
    assert.equal(fromSpy.mock.callCount(), afterOverflow);
    assert.equal(bounded.bytes, 0);

    // A string and a Uint8Array view are measured the same way (no fixture copy counts).
    const stringBounded = new autoModeReview.BoundedJsonObservation({ maxBytes: 4 });
    const beforeString = fromSpy.mock.callCount();
    stringBounded.push('x'.repeat(5)); // 5 bytes > 4: refused by measurement
    assert.equal(fromSpy.mock.callCount(), beforeString, 'an oversized string is never copied either');
    assert.equal(stringBounded.overflow, true);
    const view = new Uint8Array(9);
    view.fill(0x79);
    const beforeView = fromSpy.mock.callCount();
    stringBounded.push(view);
    assert.equal(fromSpy.mock.callCount(), beforeView, 'an oversized view is never copied');

    // Immutability is preserved for what IS retained: the copy never aliases the caller's bytes.
    const source = Buffer.from('{"a":1}');
    const fresh = new autoModeReview.BoundedJsonObservation({ maxBytes: 16 });
    fresh.push(source);
    source.fill(0x7a);
    assert.equal(fresh.buffer().toString('utf8'), '{"a":1}');
  });
});
// The legacy relay's post-body lifecycle (oauth-proxy.js `_relayLegacyObserved`) is
// the ONE owner of the exactly-once diagnostic and of the watcher cleanup -- including when the
// response itself fails (`writeHead`/`end`) after review presence was already established. Pure:
// the upstream is an injected `fetch`, so no port and no network are involved.
describe('legacy post-body lifecycle finalization', () => {
  const JSON_HEADERS = { entries: () => [['content-type', 'application/json']], get: (name) => (name === 'content-type' ? 'application/json' : null) };

  function legacyPair() {
    const req = new EventEmitter();
    Object.assign(req, { aborted: false });
    const res = new EventEmitter();
    Object.assign(res, {
      headersSent: false, writableEnded: false, destroyed: false, status: null, body: '',
      writeHead(status) { this.status = status; this.headersSent = true; return this; },
      write(chunk) { this.body += String(chunk); return true; },
      end(chunk) { if (chunk !== undefined) this.body += String(chunk); this.writableEnded = true; },
    });
    return { req, res };
  }

  async function withConsoleLines(fn) {
    const original = console.log;
    const lines = [];
    console.log = (...args) => { lines.push(args.join(' ')); };
    try {
      await fn(lines);
    } finally {
      console.log = original;
    }
    return lines;
  }

  async function withInjectedFetch(response, fn) {
    const originalFetch = global.fetch;
    global.fetch = async () => response;
    try {
      return await fn();
    } finally {
      global.fetch = originalFetch;
    }
  }

  const call = (req, res) => proxy._relayLegacyObserved(req, res, {
    upstreamUrl: 'https://api.anthropic.com/v1/messages',
    fetchOpts: { method: 'POST', headers: {} },
    reviewRequestedHere: true,
  });

  // A deterministic in-process response body reader -- the same `getReader()` contract the relay
  // consumes from fetch, with no port and no network.
  function readableBody(text) {
    const bytes = Buffer.from(text, 'utf8');
    return {
      getReader() {
        let sent = false;
        return {
          async read() {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: bytes };
          },
        };
      },
    };
  }

  it('rethrows a writeHead failure after exactly one unobserved line, with no watcher left behind', async () => {
    const { req, res } = legacyPair();
    const writeHeadError = new Error('wp1-writehead-sentinel-2c7d');
    res.writeHead = () => { throw writeHeadError; };
    const lines = await withInjectedFetch({ status: 200, headers: JSON_HEADERS, body: readableBody('{"id":"msg_legacy_unit"}') }, () =>
      withConsoleLines(async () => {
        await assert.rejects(
          () => call(req, res),
          (err) => {
            assert.equal(err, writeHeadError, 'the original failure propagates unchanged');
            return true;
          },
        );
      }));
    // No response was produced at all, so the status is 0 and nothing is claimed.
    assert.deepEqual(lines, [
      '[model-proxy] auto_review path=legacy transport=native status=0 results=unobserved completion=unobserved'
        + DIAGNOSTIC_DEFAULT_SUFFIX,
    ]);
    assert.equal(lines.join('\n').includes('wp1-writehead-sentinel-2c7d'), false, 'no raw error text reaches the line');
    assert.equal(req.listenerCount('aborted'), 0, 'the request watcher is removed in finally');
    assert.equal(res.listenerCount('close'), 0, 'the response watcher is removed in finally');
  });

  it('rethrows an end failure after exactly one unobserved line, even though the whole body was observed', async () => {
    const { req, res } = legacyPair();
    const endError = new Error('wp1-legacy-end-sentinel-5e42');
    res.end = () => { throw endError; };
    // The body IS a complete, parseable JSON response -- absent/complete would be the verdict if
    // the response had finished. The end failure must publish the fixed fallback instead.
    const lines = await withInjectedFetch({ status: 201, headers: JSON_HEADERS, body: readableBody('{"id":"msg_legacy_unit","usage":{"input_tokens":1}}') }, () =>
      withConsoleLines(async () => {
        await assert.rejects(
          () => call(req, res),
          (err) => {
            assert.equal(err, endError, 'the original end error propagates unchanged');
            return true;
          },
        );
      }));
    assert.equal(res.status, 201, 'the status was already on the wire');
    assert.deepEqual(lines, [
      '[model-proxy] auto_review path=legacy transport=native status=201 results=unobserved completion=unobserved'
        + DIAGNOSTIC_DEFAULT_SUFFIX,
    ], 'a response that never finished is never reported as a complete observation');
    assert.equal(lines.join('\n').includes('wp1-legacy-end-sentinel-5e42'), false, 'no raw error text reaches the line');
    assert.equal(req.listenerCount('aborted'), 0);
    assert.equal(res.listenerCount('close'), 0);
  });

  it('still publishes exactly the observed verdict on the normal path, and cleans up', async () => {
    const { req, res } = legacyPair();
    const lines = await withInjectedFetch({ status: 200, headers: JSON_HEADERS, body: readableBody('{"id":"msg_legacy_unit","usage":{"input_tokens":1}}') }, () =>
      withConsoleLines(() => call(req, res)));
    assert.deepEqual(lines, [
      '[model-proxy] auto_review path=legacy transport=native status=200 results=absent completion=complete'
        + DIAGNOSTIC_DEFAULT_SUFFIX,
    ], 'a complete 2xx JSON body with no result field is an honest absence');
    assert.equal(res.writableEnded, true);
    assert.equal(JSON.parse(res.body).id, 'msg_legacy_unit', 'the bytes still reach the client');
    assert.equal(req.listenerCount('aborted'), 0);
    assert.equal(res.listenerCount('close'), 0);
  });
});
// ──────
// Two truthful refusal classes. A 401/403 (or a provider code of '401'/'403') is a permission denial that
// does not clear on retry; a 400/422 naming on-demand throughput / an inference profile is a route-vs-model-id
// mismatch, not a bad prompt. Both are non-retryable, both answer with a SAFE_MESSAGES string, and the
// provider's own prose never leaves the process.
describe('truthful proxy refusal classes', () => {
  // Verbatim shapes observed at the Bedrock gateway. Provider ids are
  // anonymised on purpose -- never a real portkey-int-* slug in a fixture.
  const IAM_403_MESSAGE = 'bedrock error: Model access is denied due to IAM user or service role is not authorized to perform the required AWS Marketplace actions (aws-marketplace:ViewSubscriptions, aws-marketplace:Subscribe) for this account';
  const ON_DEMAND_400_MESSAGE = 'bedrock error: Invocation of model ID <anonymised-model-id> with on-demand throughput isn’t supported. Retry your request with the ID or ARN of an inference profile that contains this model.';

  const CLASS_CASES = [
    { name: '403 IAM/Marketplace denial', args: { status: 403, body: { error: { code: '403', message: IAM_403_MESSAGE } } }, kind: 'model_access_denied', status: 403, upstreamCode: '403' },
    { name: '401 unauthorized', args: { status: 401, body: { error: { code: '401', message: 'unauthorized' } } }, kind: 'model_access_denied', status: 401, upstreamCode: '401' },
    { name: 'code-only 403 with no numeric status', args: { status: null, body: { error: { code: '403' } } }, kind: 'model_access_denied', status: null, upstreamCode: '403' },
    { name: '400 on-demand throughput refusal', args: { status: 400, body: { error: { code: '400', message: ON_DEMAND_400_MESSAGE } } }, kind: 'model_not_invocable', status: 400, upstreamCode: '400' },
    { name: '422 inference-profile refusal, no provider code', args: { status: 422, body: { error: { message: ON_DEMAND_400_MESSAGE } } }, kind: 'model_not_invocable', status: 422, upstreamCode: null },
  ];

  it('classifies both observed gateway answers non-retryably and never copies their prose', () => {
    for (const testCase of CLASS_CASES) {
      const outcome = normalizeUpstreamOutcome(testCase.args);
      assert.equal(outcome.kind, testCase.kind, testCase.name);
      assert.equal(outcome.upstreamStatus, testCase.status, testCase.name);
      assert.equal(outcome.upstreamCode, testCase.upstreamCode, testCase.name);
      assert.equal(outcome.retryable, false, `${testCase.name}: a denial or a route/model-id mismatch must not be retried`);
      assert.equal(outcome.message, SAFE_MESSAGES[testCase.kind], testCase.name);
      assert.equal(typeof outcome.message, 'string');
      assert.equal(outcome.error.type, testCase.kind, testCase.name);
      assert.equal(outcome.error.code, testCase.kind, testCase.name);
      assert.equal(outcome.error.message, outcome.message, testCase.name);
    }
  });

  it('keeps the safe strings free of provider prose (no IAM, no inference profile, no raw message)', () => {
    for (const testCase of CLASS_CASES) {
      const serialized = JSON.stringify(normalizeUpstreamOutcome(testCase.args));
      assert.equal(serialized.includes('IAM'), false, testCase.name);
      assert.equal(serialized.includes('inference profile'), false, testCase.name);
      assert.equal(serialized.includes('aws-marketplace'), false, testCase.name);
      assert.equal(serialized.includes('bedrock error'), false, testCase.name);
    }
    assert.equal(SAFE_MESSAGES.model_access_denied, 'The route’s provider account denies access to this model.');
    assert.equal(SAFE_MESSAGES.model_not_invocable, 'This route cannot invoke this model id; it needs the model’s inference-profile id.');
  });

  it('keeps the pre-existing classes and their ordering intact', () => {
    // A plain 400 with no on-demand/inference-profile wording is still a bad request.
    const plainInvalid = normalizeUpstreamOutcome({ status: 400, body: { error: { message: 'invalid request' } } });
    assert.equal(plainInvalid.kind, 'invalid_prompt');
    assert.equal(plainInvalid.retryable, false);
    // Ordering: the rate-limit line runs first, so a 429 whose prose mentions an inference profile stays a limit.
    const rateLimited = normalizeUpstreamOutcome({ status: 429, body: { error: { message: `slow down, your inference profile is throttled: ${ON_DEMAND_400_MESSAGE}` } } });
    assert.equal(rateLimited.kind, 'rate_limit_exceeded');
    assert.equal(rateLimited.retryable, true);
    // ...and the context/quota/overload lines still win over the two new ones.
    assert.equal(normalizeUpstreamOutcome({ status: 400, body: { error: { message: 'maximum context length exceeded' } } }).kind, 'context_length_exceeded');
    assert.equal(normalizeUpstreamOutcome({ status: 403, body: { error: { message: 'insufficient_quota: billing' } } }).kind, 'insufficient_quota');
    assert.equal(normalizeUpstreamOutcome({ status: 403, body: { error: { message: 'capacity exceeded' } } }).kind, 'server_is_overloaded');
    // The 404 line was SPLIT OUT as its own non-retryable kind, so it is no
    // longer `invalid_prompt` -- "no such model" is a property of the route, not of the prompt.
    assert.equal(normalizeUpstreamOutcome({ status: 404, body: { error: { message: 'no such model' } } }).kind, 'model_not_found');
    assert.equal(normalizeUpstreamOutcome({ status: 500, body: { error: { message: 'internal' } } }).kind, 'server_error');
  });

  it('maps both new kinds on the translator and keeps its HTTP status truthful (400 / 403)', async () => {
    // The chat-translate / responses translator's own mapping.
    const denied = chatUpstream.chatResponseToAnthropic({ error: { code: '403', message: IAM_403_MESSAGE } }, { model: 'm', route: makeRoute() });
    assert.deepEqual(denied, { type: 'error', error: { type: 'permission_error', message: SAFE_MESSAGES.model_access_denied } });
    const notInvocable = chatUpstream.chatResponseToAnthropic({ error: { code: '400', message: ON_DEMAND_400_MESSAGE } }, { model: 'm', route: makeRoute() });
    assert.deepEqual(notInvocable, { type: 'error', error: { type: 'invalid_request_error', message: SAFE_MESSAGES.model_not_invocable } });

    // The same mapping on the streaming transformer: an SSE error frame, never prose.
    const transformer = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'm', route: makeRoute() });
    const frames = transformer.fail(normalizeUpstreamOutcome({ status: 403, body: { error: { code: '403', message: IAM_403_MESSAGE } } }));
    const frame = frames.at(-1);
    assert.equal(frame.match(/^event: (\S+)/m)[1], 'error');
    assert.equal(JSON.parse(frame.match(/^data: (.+)$/m)[1]).error.type, 'permission_error');
    assert.equal(frame.includes('IAM'), false);

    // ...and end to end through the real Anthropic face: the upstream status is the client's status.
    const faceCases = [
      { status: 403, body: { error: { code: '403', message: IAM_403_MESSAGE } }, type: 'permission_error', message: SAFE_MESSAGES.model_access_denied },
      { status: 400, body: { error: { code: '400', message: ON_DEMAND_400_MESSAGE } }, type: 'invalid_request_error', message: SAFE_MESSAGES.model_not_invocable },
    ];
    for (const faceCase of faceCases) {
      const original = chatUpstream.callChatUpstream;
      chatUpstream.callChatUpstream = async () => ({ status: faceCase.status, headers: {}, body: asyncJsonBody(faceCase.body) });
      try {
        const { req, res } = facePair();
        const body = { model: 'x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] };
        await anthropicFace.handle(req, res, {
          route: makeRoute(),
          pathSuffix: '/v1/messages',
          body,
          rawBody: Buffer.from(JSON.stringify(body)),
          signal: undefined,
          onAbort: undefined,
          resolveOauthToken: undefined,
          telemetry: null,
        });
        assert.equal(res.status, faceCase.status, `HTTP ${faceCase.status} must reach the client unchanged`);
        const envelope = JSON.parse(res.body);
        assert.equal(envelope.error.type, faceCase.type);
        assert.equal(envelope.error.message, faceCase.message);
        assert.equal(res.body.includes('IAM'), false);
        assert.equal(res.body.includes('inference profile'), false);
      } finally {
        chatUpstream.callChatUpstream = original;
      }
    }
  });

  function facePair() {
    const req = new EventEmitter();
    Object.assign(req, { method: 'POST', url: '/r/test-route/v1/messages', headers: { 'content-type': 'application/json' }, aborted: false });
    const res = new EventEmitter();
    Object.assign(res, {
      headersSent: false, writableEnded: false, destroyed: false, status: null, body: '',
      writeHead(status) { this.status = status; this.headersSent = true; return this; },
      write(chunk) { this.body += String(chunk); return true; },
      end(chunk) { if (chunk !== undefined) this.body += String(chunk); this.writableEnded = true; },
    });
    return { req, res };
  }

  function asyncJsonBody(obj) {
    return { async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(obj), 'utf8'); } };
  }
});
describe('one classifier names "this route does not serve this model id"', () => {
  // Verbatim provider shapes from a Portkey sweep. Ids are anonymised.
  const ON_DEMAND = 'Invocation of model ID <anonymised-model-id> with on-demand throughput isn’t supported. Retry your request with the ID or ARN of an inference profile that contains this model.';
  const VERTEX_404 = 'Publisher model projects/p/locations/l/publishers/google/models/gemini-x was not found or your project does not have access to it.';

  const CASES = [
    { name: 'Anthropic 404 not_found_error', args: { status: 404, body: { error: { type: 'not_found_error', message: 'model: claude-1' } } }, kind: 'model_not_found', status: 404, code: null, retryable: false },
    { name: 'Bedrock 400 "model identifier is invalid"', args: { status: 400, body: { error: { message: 'The provided model identifier is invalid.' } } }, kind: 'model_not_found', status: 400, code: null, retryable: false },
    { name: 'Fireworks 400 "Model not found"', args: { status: 400, body: { error: { message: 'Model not found, inaccessible, and/or not deployed' } } }, kind: 'model_not_found', status: 400, code: null, retryable: false },
    { name: 'Vertex 404 "was not found or your project does not have access"', args: { status: 404, body: { error: { message: VERTEX_404 } } }, kind: 'model_not_found', status: 404, code: null, retryable: false },
    { name: 'Bedrock 400 on-demand/inference-profile refusal', args: { status: 400, body: { error: { code: '400', message: ON_DEMAND } } }, kind: 'model_not_invocable', status: 400, code: '400', retryable: false },
    { name: '403 denial', args: { status: 403, body: { error: { message: 'forbidden' } } }, kind: 'model_access_denied', status: 403, code: null, retryable: false },
    { name: 'probe-shaped 400 (max_tokens unsupported)', args: { status: 400, body: { error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead." } } }, kind: 'invalid_prompt', status: 400, code: null, retryable: false },
    { name: '429', args: { status: 429, body: { error: { message: 'slow down' } } }, kind: 'rate_limit_exceeded', status: 429, code: null, retryable: true },
  ];

  it('classifies each observed upstream answer with its own non-retryable kind', () => {
    for (const testCase of CASES) {
      const outcome = normalizeUpstreamOutcome(testCase.args);
      assert.equal(outcome.kind, testCase.kind, testCase.name);
      assert.equal(outcome.upstreamStatus, testCase.status, testCase.name);
      assert.equal(outcome.upstreamCode, testCase.code, testCase.name);
      assert.equal(outcome.retryable, testCase.retryable, testCase.name);
      assert.equal(outcome.message, SAFE_MESSAGES[testCase.kind], testCase.name);
      assert.equal(outcome.error.type, testCase.kind, testCase.name);
    }
    assert.equal(SAFE_MESSAGES.model_not_found, 'This route does not serve this model id.');
    // ...and never copies provider prose into the safe sentence.
    for (const testCase of CASES) {
      const serialized = JSON.stringify(normalizeUpstreamOutcome(testCase.args));
      assert.equal(serialized.includes('anonymised-model-id'), false, testCase.name);
      assert.equal(serialized.includes('Publisher model'), false, testCase.name);
      assert.equal(serialized.includes('max_completion_tokens'), false, testCase.name);
    }
  });

  it('keeps the client-visible type and HTTP status of an upstream 404 exactly as before', async () => {
    // BEFORE this change: a 404 classified as `invalid_prompt`,
    // whose mapping is `invalid_request_error`, written with the upstream status (404). The translator
    // envelope below is the one the pre-change code produced for a 404-coded body; only the message
    // sentence may differ.
    const translated = chatUpstream.chatResponseToAnthropic({ error: { code: 404, message: 'model: claude-1' } }, { model: 'm', route: makeRoute() });
    assert.deepEqual(translated, { type: 'error', error: { type: 'invalid_request_error', message: SAFE_MESSAGES.model_not_found } });
    // The streaming transformer's error frame: same type as the pre-change `invalid_prompt` produced.
    const transformer = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'm', route: makeRoute() });
    const frames = transformer.fail(normalizeUpstreamOutcome({ status: 404, body: { error: { type: 'not_found_error', message: 'model: claude-1' } } }));
    const frame = frames.at(-1);
    assert.equal(frame.match(/^event: (\S+)/m)[1], 'error');
    assert.equal(JSON.parse(frame.match(/^data: (.+)$/m)[1]).error.type, 'invalid_request_error');
    assert.equal(frame.includes('model: claude-1'), false);

    // End to end through the real Anthropic face: the upstream 404 is still the client's status and
    // the type is still `invalid_request_error`.
    const original = chatUpstream.callChatUpstream;
    chatUpstream.callChatUpstream = async () => ({ status: 404, headers: {}, body: (async function* () { yield Buffer.from(JSON.stringify({ error: { type: 'not_found_error', message: 'model: claude-1' } }), 'utf8'); })() });
    try {
      const req = new EventEmitter();
      Object.assign(req, { method: 'POST', url: '/r/test-route/v1/messages', headers: { 'content-type': 'application/json' }, aborted: false });
      const res = new EventEmitter();
      Object.assign(res, {
        headersSent: false, writableEnded: false, destroyed: false, status: null, body: '',
        writeHead(status) { this.status = status; this.headersSent = true; return this; },
        write(chunk) { this.body += String(chunk); return true; },
        end(chunk) { if (chunk !== undefined) this.body += String(chunk); this.writableEnded = true; },
      });
      const body = { model: 'x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] };
      await anthropicFace.handle(req, res, {
        route: makeRoute(),
        pathSuffix: '/v1/messages',
        body,
        rawBody: Buffer.from(JSON.stringify(body)),
        signal: undefined,
        onAbort: undefined,
        resolveOauthToken: undefined,
        telemetry: null,
      });
      assert.equal(res.status, 404, 'the upstream status reaches the client unchanged');
      const envelope = JSON.parse(res.body);
      assert.equal(envelope.error.type, 'invalid_request_error');
      assert.equal(envelope.error.message, SAFE_MESSAGES.model_not_found);
      assert.equal(res.body.includes('not_found_error'), false);
    } finally {
      chatUpstream.callChatUpstream = original;
    }
  });
});
// ── A provider region refusal carries a hint ──
// A provider 403 is its own region refusal, relayed verbatim by native-claude-forwarder.js and
// folded to `model_access_denied`. A 403 whose prose names that refusal now carries `hint:'provider_region_blocked'`;
// the provider prose is never copied, no status code changes, and a region-less 403 / any other outcome is
// byte-for-byte unchanged (the key is simply absent).
describe('a provider region refusal carries a hint', () => {
  // Made-up region prose in the shapes a gateway relays. The exact wording is not copied anywhere.
  const REGION_PROSE = 'This service is not available in your country, and your region is not supported for this account.';
  const UNSUPPORTED_COUNTRY_PROSE = 'error: unsupported_country — request refused by the upstream edge.';

  it('a 403 whose prose names a region refusal gains model_access_denied plus the hint, and copies no prose', () => {
    const outcome = normalizeUpstreamOutcome({ status: 403, body: { error: { code: '403', message: REGION_PROSE } } });
    assert.equal(outcome.kind, 'model_access_denied');
    assert.equal(outcome.upstreamStatus, 403);
    assert.equal(outcome.upstreamCode, '403');
    assert.equal(outcome.hint, 'provider_region_blocked');
    assert.equal(outcome.retryable, false, 'a region refusal does not clear on retry');
    // Both fields every envelope site renders carry the one plain-language line, not the denial sentence.
    assert.equal(outcome.message, SAFE_MESSAGES.provider_region_blocked);
    assert.equal(outcome.error.message, SAFE_MESSAGES.provider_region_blocked);
    assert.equal(outcome.error.type, 'model_access_denied', 'the outcome type is unchanged; the face maps it to permission_error');
    // The provider's own prose never leaves the process, hint or no hint (upstream-outcome.js:3-4).
    const serialized = JSON.stringify(outcome);
    assert.equal(serialized.includes('not available in your country'), false);
    assert.equal(serialized.includes('not supported for this account'), false);
    assert.equal(serialized.includes('refused by the upstream edge'), false);
  });

  it('matches the other region-refusal spellings a gateway relays (unsupported_country, country/region wordings)', () => {
    for (const prose of [
      UNSUPPORTED_COUNTRY_PROSE,
      'Access to this model is geo-restricted for your location.',
      'Your request is not supported in your region.',
      'country_blocked: this endpoint rejects traffic from this country.',
    ]) {
      const outcome = normalizeUpstreamOutcome({ status: 403, body: { error: { message: prose } } });
      assert.equal(outcome.kind, 'model_access_denied', prose);
      assert.equal(outcome.hint, 'provider_region_blocked', prose);
      assert.equal(JSON.stringify(outcome).includes(prose), false, `${prose}: prose is never copied`);
    }
  });

  it('a region-less 403 is byte-for-byte unchanged and carries no hint key', () => {
    const forbidden = normalizeUpstreamOutcome({ status: 403, body: { error: { code: '403', message: 'forbidden' } } });
    assert.deepEqual(forbidden, {
      kind: 'model_access_denied',
      upstreamStatus: 403,
      upstreamCode: '403',
      retryable: false,
      message: SAFE_MESSAGES.model_access_denied,
      error: { type: 'model_access_denied', code: 'model_access_denied', message: SAFE_MESSAGES.model_access_denied },
    });
    assert.equal(Object.hasOwn(forbidden, 'hint'), false);
    // The hint needs the numeric 403: a code-only 403 with the same prose is untouched.
    const codeOnly = normalizeUpstreamOutcome({ status: null, body: { error: { code: '403', message: REGION_PROSE } } });
    assert.equal(codeOnly.kind, 'model_access_denied');
    assert.equal(codeOnly.upstreamStatus, null);
    assert.equal(Object.hasOwn(codeOnly, 'hint'), false);
  });

  it('every other classification stays exactly as it was, hint or no hint', () => {
    // A 401 is a denial too, but it is not a provider region refusal.
    const unauthorized = normalizeUpstreamOutcome({ status: 401, body: { error: { code: '401', message: REGION_PROSE } } });
    assert.equal(unauthorized.kind, 'model_access_denied');
    assert.equal(Object.hasOwn(unauthorized, 'hint'), false);
    // The four message-driven classes run first, so a 403 they claim never reaches the access-denied line.
    const quota = normalizeUpstreamOutcome({ status: 403, body: { error: { message: `insufficient_quota: billing; ${UNSUPPORTED_COUNTRY_PROSE}` } } });
    assert.equal(quota.kind, 'insufficient_quota');
    assert.equal(Object.hasOwn(quota, 'hint'), false);
    const overloaded = normalizeUpstreamOutcome({ status: 403, body: { error: { message: `capacity exceeded; ${REGION_PROSE}` } } });
    assert.equal(overloaded.kind, 'server_is_overloaded');
    assert.equal(Object.hasOwn(overloaded, 'hint'), false);
    // An interrupt (client gone / aborted) is a server_error, never a denial, so still no hint.
    const interrupted = normalizeUpstreamOutcome({ status: 403, interrupted: true, body: { error: { message: REGION_PROSE } } });
    assert.equal(interrupted.kind, 'server_error');
    assert.equal(Object.hasOwn(interrupted, 'hint'), false);
  });

  it('the sentence is the fixed text, byte for byte', () => {
    assert.equal(SAFE_MESSAGES.provider_region_blocked,
      "The model provider refused this request (HTTP 403). This usually means the provider is not available from your network's region; a VPN or proxy that exits in a supported region fixes it.");
  });

  it('a plain 403 keeps the pre-existing denial sentence (no status code or type moves)', () => {
    const plain = normalizeUpstreamOutcome({ status: 403, body: { error: { code: '403', message: 'forbidden' } } });
    assert.equal(plain.kind, 'model_access_denied');
    assert.equal(plain.upstreamStatus, 403);
    assert.equal(plain.message, SAFE_MESSAGES.model_access_denied);
    assert.equal(plain.error.message, SAFE_MESSAGES.model_access_denied);
    // A status-less caller (the chat translator's own normalize call) cannot see a region refusal, so its
    // envelope keeps today's sentence verbatim -- the hint is driven by the numeric 403 alone.
    const translated = chatUpstream.chatResponseToAnthropic({ error: { code: '403', message: REGION_PROSE } }, { model: 'm', route: makeRoute() });
    assert.deepEqual(translated, { type: 'error', error: { type: 'permission_error', message: SAFE_MESSAGES.model_access_denied } });
  });

  it('the envelope a client receives for a region 403 carries the sentence, with type permission_error and status 403', async () => {
    // End to end through the real Anthropic face: its non-2xx branch (anthropic-face.js:539) writes
    // `errorEnvelope(anthropicErrorType(outcome.kind), outcome.message)`.
    const original = chatUpstream.callChatUpstream;
    chatUpstream.callChatUpstream = async () => ({ status: 403, headers: {}, body: asyncJsonBody({ error: { code: '403', message: REGION_PROSE } }) });
    try {
      const { req, res } = apiFacePair();
      const body = { model: 'x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] };
      await anthropicFace.handle(req, res, {
        route: makeRoute(),
        pathSuffix: '/v1/messages',
        body,
        rawBody: Buffer.from(JSON.stringify(body)),
        signal: undefined,
        onAbort: undefined,
        resolveOauthToken: undefined,
        telemetry: null,
      });
      assert.equal(res.status, 403, 'the upstream status reaches the client unchanged');
      const envelope = JSON.parse(res.body);
      assert.equal(envelope.error.type, 'permission_error');
      assert.equal(envelope.error.message, SAFE_MESSAGES.provider_region_blocked);
      assert.equal(res.body.includes('not available in your country'), false, 'no provider prose reaches the client');
    } finally {
      chatUpstream.callChatUpstream = original;
    }
  });

  it('the streaming error frames read the same sentence (message and error-spread envelopes)', () => {
    const outcome = normalizeUpstreamOutcome({ status: 403, body: { error: { code: '403', message: REGION_PROSE } } });
    // Anthropic SSE frame: chat-upstream.js reads `failure.message`.
    const anthropicFrames = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'm', route: makeRoute() }).fail(outcome);
    const anthropicFrame = JSON.parse(anthropicFrames.at(-1).match(/^data: (.+)$/m)[1]);
    assert.equal(anthropicFrame.error.type, 'permission_error');
    assert.equal(anthropicFrame.error.message, SAFE_MESSAGES.provider_region_blocked);
    // Responses SSE frame: `error: { ...failure.error }` -- the same spread the non-stream responses
    // translator uses (chat-response-translators.js:37), so that shape is covered too.
    const responsesFrames = new chatUpstream.ChatDeltaToResponsesSse({ model: 'm', route: makeRoute() }).fail(outcome);
    const responsesFrame = JSON.parse(responsesFrames.at(-1).match(/^data: (.+)$/m)[1]);
    assert.equal(responsesFrame.response.error.message, SAFE_MESSAGES.provider_region_blocked);
    assert.equal(responsesFrame.response.error.type, 'model_access_denied', 'the responses face keeps its pre-existing raw kind as the type');
    assert.equal(JSON.stringify(responsesFrame).includes('not available in your country'), false);
  });

  // A response pair shaped exactly like the face's own contract, so the non-2xx branch can be driven
  // without a port or a network.
  function apiFacePair() {
    const req = new EventEmitter();
    Object.assign(req, { method: 'POST', url: '/r/test-route/v1/messages', headers: { 'content-type': 'application/json' }, aborted: false });
    const res = new EventEmitter();
    Object.assign(res, {
      headersSent: false, writableEnded: false, destroyed: false, status: null, body: '',
      writeHead(status) { this.status = status; this.headersSent = true; return this; },
      write(chunk) { this.body += String(chunk); return true; },
      end(chunk) { if (chunk !== undefined) this.body += String(chunk); this.writableEnded = true; },
    });
    return { req, res };
  }

  function asyncJsonBody(obj) {
    return { async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(obj), 'utf8'); } };
  }
});

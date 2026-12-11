'use strict';

// The proxy omits a Codex `compaction` item EXACTLY when its plaintext handoff replacement travels
// in the same request.
//
// The handoff path injects one developer message carrying a plaintext summary and
// naming the ciphertext it replaces by SHA-256:
//
//   <ctm_handoff compaction_sha256="<64 lowercase hex>" source_model="<model>">
//   …summary…
//   </ctm_handoff>
//
// Codex keeps sending the ORIGINAL `compaction` item (verbatim ciphertext) earlier
// in `input`, so the pairing is "a compaction item with a matching developer marker
// at a LATER index". A compaction item without that pairing is history this route
// cannot read: it stays in place, and chat-translate still refuses it (fail-closed).
//
// Pure unit-level: no port, no clock, no fixture server. The integration-style
// cases drive lib/model-proxy/responses-face.js `handle()` for BOTH modes with the
// dialers stubbed (the chat translator's `callChatUpstream` seam, and the shared
// `upstreamRequest` the passthrough relay dials), so no request leaves the process.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');

const codec = require('../lib/model-proxy/collaboration-codec');
const chatUpstream = require('../lib/model-proxy/chat-upstream');
const routesMod = require('../lib/model-proxy/routes');
// responses-face calls its upstream dialer THROUGH the module
// (`upstreamHttp.upstreamRequest(...)`), so this stub takes effect regardless of
// require order -- it still has to be installed on the cached exports before the
// first request, which the assignment below guarantees.
const upstreamHttp = require('../lib/model-proxy/upstream-http');
const originalUpstreamRequest = upstreamHttp.upstreamRequest;
const passthroughCalls = [];
const passthroughDialStub = async (options) => {
  passthroughCalls.push(options);
  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: Readable.from([Buffer.from('{"ok":true}', 'utf8')]),
  };
};
upstreamHttp.upstreamRequest = passthroughDialStub;
const responsesFace = require('../lib/model-proxy/responses-face');

const CIPHERTEXT = 'gAAAAabc';
const OTHER_CIPHERTEXT = 'gAAAAzzz';
const SUMMARY = 'The earlier turn asked for a rename; I applied it and ran the tests.';

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function markerText(ciphertext, model = 'gpt-5-codex') {
  return `<ctm_handoff compaction_sha256="${sha256Hex(ciphertext)}" source_model="${model}">\n${SUMMARY}\n</ctm_handoff>`;
}

function userMessage(text) {
  return { type: 'message', role: 'user', content: [{ type: 'input_text', text }] };
}

function assistantMessage(text) {
  return { type: 'message', role: 'assistant', content: [{ type: 'input_text', text }] };
}

/** The injected handoff message: a DEVELOPER message whose FIRST part starts with the marker. */
function handoffMarker(ciphertext = CIPHERTEXT) {
  return { type: 'message', role: 'developer', content: [{ type: 'input_text', text: markerText(ciphertext) }] };
}

function compactionItem(ciphertext = CIPHERTEXT) {
  return { type: 'compaction', id: 'cmp_0123456789', encrypted_content: ciphertext };
}

/** The measured Codex shape: the compaction item, then the marker, later in `input`. */
function handedOffBody() {
  return {
    model: 'codex/chat',
    input: [userMessage('rename the module'), compactionItem(), assistantMessage('done'), handoffMarker(), userMessage('now bump the version')],
  };
}

// In EVERY case the caller's body must come back deep-equal to the snapshot
// taken before the call -- this module never mutates what it is handed.
function assertCallerBodyUntouched(body, run) {
  const snapshot = structuredClone(body);
  const result = run();
  assert.deepEqual(body, snapshot, 'caller body must be deep-equal to its pre-call snapshot');
  return result;
}

describe('dropHandedOffCompactions — paired compaction items', () => {
  it('omits the compaction item whose marker follows it, keeps the marker, preserves order, counts 1', () => {
    const body = handedOffBody();
    const live = body.input.slice(); // the caller's own item objects, by reference
    const result = assertCallerBodyUntouched(body, () => codec.dropHandedOffCompactions(body));

    assert.equal(result.ok, true);
    assert.equal(result.droppedHandedOffCompactions, 1);
    assert.notEqual(result.body, body, 'a drop yields a COPY of the body object');
    assert.notEqual(result.body.input, body.input, 'a drop yields a COPY of the input array');
    assert.equal(result.body.input.length, 4);
    assert.equal(result.body.input.some((item) => item.type === 'compaction'), false);
    // The marker message is kept, and every surviving item keeps its relative order.
    assert.deepEqual(result.body.input, [live[0], live[2], live[3], live[4]]);
    assert.equal(result.body.input[2], live[3], 'the marker message survives by identity');
    assert.equal(result.body.model, 'codex/chat', 'every other body field is preserved');
  });

  it('the rewritten body passes the chat-translate preflight', () => {
    const body = handedOffBody();
    const dropped = codec.dropHandedOffCompactions(body);
    const preflight = codec.validateCollaborationInput(dropped.body);
    assert.equal(preflight.ok, true);
    assert.equal(preflight.value.items.some((item) => item.type === 'compaction'), false);
  });

  it('drops only the PAIRED item when two compaction items carry different ciphertexts', () => {
    const body = {
      model: 'codex/chat',
      input: [
        { type: 'compaction', id: 'cmp_a', encrypted_content: CIPHERTEXT },
        handoffMarker(CIPHERTEXT),
        { type: 'compaction', id: 'cmp_b', encrypted_content: OTHER_CIPHERTEXT },
        userMessage('go on'),
      ],
    };
    const result = assertCallerBodyUntouched(body, () => codec.dropHandedOffCompactions(body));
    assert.equal(result.droppedHandedOffCompactions, 1);
    assert.deepEqual(result.body.input.map((item) => item.id || item.role), ['developer', 'cmp_b', 'user']);
  });

  it('drops every covered item when each has its own marker', () => {
    const body = {
      model: 'codex/chat',
      input: [
        { type: 'compaction', id: 'cmp_a', encrypted_content: CIPHERTEXT },
        handoffMarker(CIPHERTEXT),
        { type: 'compaction', id: 'cmp_b', encrypted_content: OTHER_CIPHERTEXT },
        handoffMarker(OTHER_CIPHERTEXT),
        userMessage('go on'),
      ],
    };
    const result = assertCallerBodyUntouched(body, () => codec.dropHandedOffCompactions(body));
    assert.equal(result.droppedHandedOffCompactions, 2);
    assert.deepEqual(result.body.input.map((item) => item.id || item.role), ['developer', 'developer', 'user']);
  });

  it('a marker that names the ciphertext of a plain string does not cover a compaction item (sha256 is utf8)', () => {
    const body = {
      model: 'codex/chat',
      input: [compactionItem(), { type: 'message', role: 'developer', content: [{ type: 'input_text', text: markerText(`${CIPHERTEXT} `) }] }],
    };
    const result = assertCallerBodyUntouched(body, () => codec.dropHandedOffCompactions(body));
    assert.equal(result.droppedHandedOffCompactions, 0);
  });
});

describe('dropHandedOffCompactions — near misses keep the item', () => {
  // Each of these must be a no-op that returns the SAME body reference.
  const cases = {
    'the marker names a different ciphertext': () => ({
      model: 'codex/chat',
      input: [compactionItem(), handoffMarker(OTHER_CIPHERTEXT), userMessage('go on')],
    }),
    'the marker message comes BEFORE the compaction item': () => ({
      model: 'codex/chat',
      input: [handoffMarker(), compactionItem(), userMessage('go on')],
    }),
    'the marker lives in a role:"user" message': () => ({
      model: 'codex/chat',
      input: [compactionItem(), { type: 'message', role: 'user', content: [{ type: 'input_text', text: markerText(CIPHERTEXT) }] }],
    }),
    'the marker text is not at the start of the first part (leading space)': () => ({
      model: 'codex/chat',
      input: [compactionItem(), { type: 'message', role: 'developer', content: [{ type: 'input_text', text: ` ${markerText(CIPHERTEXT)}` }] }],
    }),
    'the marker sits in the SECOND content part': () => ({
      model: 'codex/chat',
      input: [compactionItem(), { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'preamble' }, { type: 'input_text', text: markerText(CIPHERTEXT) }] }],
    }),
    'the first part is not input_text': () => ({
      model: 'codex/chat',
      input: [compactionItem(), { type: 'message', role: 'developer', content: [{ type: 'output_text', text: markerText(CIPHERTEXT) }] }],
    }),
    'the developer content is a bare string (no parts)': () => ({
      model: 'codex/chat',
      input: [compactionItem(), { type: 'message', role: 'developer', content: markerText(CIPHERTEXT) }],
    }),
    'the developer content array is empty': () => ({
      model: 'codex/chat',
      input: [compactionItem(), { type: 'message', role: 'developer', content: [] }],
    }),
    'the compaction item has an EMPTY encrypted_content': () => ({
      model: 'codex/chat',
      input: [compactionItem(''), handoffMarker(''), userMessage('go on')],
    }),
    'the compaction item has NO encrypted_content field': () => ({
      model: 'codex/chat',
      input: [{ type: 'compaction', id: 'cmp_a' }, handoffMarker(), userMessage('go on')],
    }),
    'the compaction item has a NON-STRING encrypted_content': () => ({
      model: 'codex/chat',
      input: [{ type: 'compaction', id: 'cmp_a', encrypted_content: 42 }, handoffMarker(), userMessage('go on')],
    }),
    'the compaction is the LAST item and every marker precedes it': () => ({
      model: 'codex/chat',
      input: [userMessage('go on'), handoffMarker(), compactionItem()],
    }),
  };

  for (const [name, build] of Object.entries(cases)) {
    it(`${name} — same body reference, 0 dropped`, () => {
      const body = build();
      const result = assertCallerBodyUntouched(body, () => codec.dropHandedOffCompactions(body));
      assert.equal(result.ok, true);
      assert.equal(result.droppedHandedOffCompactions, 0);
      assert.equal(result.body, body, 'nothing dropped => the caller body object itself is returned');
      assert.equal(result.body.input, body.input, 'nothing dropped => the caller array is returned untouched');
      assert.equal(result.body.input.length, build().input.length, 'no item is removed');
    });
  }

  it('the wrong-sha body is still refused by the preflight, with itemType "compaction"', () => {
    const body = {
      model: 'codex/chat',
      input: [compactionItem(), handoffMarker(OTHER_CIPHERTEXT), userMessage('go on')],
    };
    const result = codec.dropHandedOffCompactions(body);
    assert.equal(result.droppedHandedOffCompactions, 0);
    const preflight = codec.validateCollaborationInput(result.body);
    assert.equal(preflight.ok, false);
    assert.equal(preflight.error.itemType, 'compaction');
    assert.equal(preflight.error.field, 'type');
    assert.equal(preflight.error.itemIndex, 0);
  });

  it('a body with no `input` array (or a non-object body) is a safe no-op', () => {
    for (const body of [{ model: 'x' }, { model: 'x', input: 'a bare string turn' }, null, undefined, 'nope', 7, [1, 2]]) {
      const result = codec.dropHandedOffCompactions(body);
      assert.equal(result.ok, true);
      assert.equal(result.droppedHandedOffCompactions, 0);
      assert.equal(result.body, body);
    }
  });

  it('an empty-string `input` and a string input carrying a marker never drop anything', () => {
    const stringInput = { model: 'x', input: markerText(CIPHERTEXT) };
    const result = assertCallerBodyUntouched(stringInput, () => codec.dropHandedOffCompactions(stringInput));
    assert.equal(result.droppedHandedOffCompactions, 0);
    assert.equal(result.body, stringInput);
    assert.equal(codec.dropHandedOffCompactions({ model: 'x', input: '' }).droppedHandedOffCompactions, 0);
  });

  it('a covered body is never mutated, even nested', () => {
    const body = handedOffBody();
    const snapshot = structuredClone(body);
    const result = codec.dropHandedOffCompactions(body);
    assert.equal(result.droppedHandedOffCompactions, 1);
    assert.deepEqual(body, snapshot);
    // The dropped item object itself survives untouched in the caller's array.
    assert.equal(body.input[1].encrypted_content, CIPHERTEXT);
    assert.equal(result.body.input.includes(body.input[1]), false);
  });
});

// ── The proxy path ───────────────────────────────────────────────
//
// `handle()` resolves the route, rewrites the body ONCE (dropping covered
// compaction items), then hands the rewritten ctx to the chat-translate path. The
// only thing stubbed is the upstream dialer, so the request is proven end-to-end
// inside the process -- including that the ciphertext never reaches the chat body.

function makeChatTranslateRoute() {
  return routesMod.buildRoute({
    id: 'handoff-test',
    upstream_apis: ['openai-chat'],
    base_url: 'http://127.0.0.1:1/v1',
    headers: {},
    max_output_tokens: 8192,
    reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
  });
}

function makePassthroughRoute() {
  return routesMod.buildRoute({
    id: 'handoff-test-native',
    upstream_apis: ['openai-responses'],
    base_url: 'http://127.0.0.1:1/v1',
    headers: {},
    max_output_tokens: 8192,
    reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
  });
}

const CHAT_COMPLETION = {
  id: 'chatcmpl-stub',
  object: 'chat.completion',
  created: 0,
  model: 'stub-model',
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
};

function makeRes() {
  const chunks = [];
  const res = {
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
  return res;
}

/**
 * The ONE place the proxy writes its drop line is process.stderr; capture it for the
 * duration of the awaited request only (restored in `finally`, so a failing
 * assertion can never leave the stream patched).
 */
async function driveWithCapturedStderr(run) {
  const original = process.stderr.write;
  let captured = '';
  process.stderr.write = (chunk) => {
    captured += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  };
  try {
    await run();
  } finally {
    process.stderr.write = original;
  }
  return captured;
}

/**
 * process.stderr is a
 * PROCESS-GLOBAL stream and the bundled runner executes several files in one process, so a
 * sibling file can land its own asynchronous output inside this capture — the observed case is
 * `(node:N) ExperimentalWarning: SQLite is an experimental feature` from a file that opens a DB.
 * Assert on this subject's own lines only, by its `[model-proxy]` prefix; the array length still
 * carries the "exactly one drop line" meaning.
 */
function modelProxyLines(captured) {
  return String(captured).split('\n').filter((line) => line.startsWith('[model-proxy]'));
}

describe('responses-face.handle — handed-off compaction on the chat-translate path', () => {
  let originalCallChatUpstream;
  let calls;

  before(() => {
    originalCallChatUpstream = chatUpstream.callChatUpstream;
    chatUpstream.callChatUpstream = async (route, chatBody) => {
      calls.push({ route, chatBody });
      return {
        status: 200,
        headers: {},
        body: Readable.from([Buffer.from(JSON.stringify(CHAT_COMPLETION), 'utf8')]),
      };
    };
  });

  after(() => {
    chatUpstream.callChatUpstream = originalCallChatUpstream;
    upstreamHttp.upstreamRequest = originalUpstreamRequest;
  });

  function reset() { calls = []; }

  async function drive(body, { route = makeChatTranslateRoute(), reqHeaders = {}, noise = '' } = {}) {
    const req = { method: 'POST', headers: reqHeaders };
    const res = makeRes();
    const ctx = {
      route,
      pathSuffix: '/v1/responses',
      body,
      rawBody: Buffer.from(JSON.stringify(body)),
      telemetry: null,
    };
    const stderr = await driveWithCapturedStderr(() => {
      // `noise` stands in for a bundled sibling file writing to the shared stream mid-capture.
      if (noise) process.stderr.write(noise);
      return responsesFace.handle(req, res, ctx);
    });
    return { res, stderr, rawBody: ctx.rawBody };
  }

  it('a paired compaction never reaches the upstream chat body, and the summary does', async () => {
    reset();
    const body = handedOffBody();
    const snapshot = structuredClone(body);
    const { res, stderr } = await drive(body);

    assert.equal(res.statusCode, 200);
    assert.equal(calls.length, 1, 'exactly one upstream call');
    const sent = JSON.stringify(calls[0].chatBody);
    assert.equal(sent.includes(CIPHERTEXT), false, 'the compaction ciphertext must not be forwarded upstream');
    assert.equal(calls[0].chatBody.messages.some((message) => message.role === 'user' && String(message.content).includes(CIPHERTEXT)), false);
    assert.ok(sent.includes(SUMMARY), 'the plaintext handoff summary is what the upstream reads');
    assert.deepEqual(modelProxyLines(stderr), ['[model-proxy] dropped 1 handed-off compaction item(s)'], 'exactly one log line, once');
    assert.deepEqual(body, snapshot, 'the caller body is never mutated');
  });

  it('a foreign line on the shared stderr stream is not mistaken for a drop line', async () => {
    reset();
    const { res, stderr } = await drive(handedOffBody(), { noise: '(node:1) ExperimentalWarning: x\n' });
    assert.equal(res.statusCode, 200);
    // The bundle case this reproduces: a sibling file's async warning lands in the capture, so the
    // assertion has to be scoped to this subject's own prefix.
    assert.ok(String(stderr).includes('ExperimentalWarning'), 'the noise really reached the capture');
    assert.deepEqual(modelProxyLines(stderr), ['[model-proxy] dropped 1 handed-off compaction item(s)']);
  });

  it('the upstream body carries the marker as a user turn between the surviving turns, in order', async () => {
    reset();
    const { res } = await drive(handedOffBody());
    assert.equal(res.statusCode, 200);
    const roles = calls[0].chatBody.messages.map((message) => message.role);
    assert.deepEqual(roles, ['user', 'assistant', 'user', 'user']);
    assert.equal(calls[0].chatBody.messages[0].content, 'rename the module');
    assert.equal(calls[0].chatBody.messages[3].content, 'now bump the version');
    assert.ok(calls[0].chatBody.messages[2].content.startsWith('<ctm_handoff compaction_sha256="'));
  });

  it('an UNCOVERED compaction is still refused by the preflight (unchanged behaviour), with no upstream call', async () => {
    reset();
    const body = { model: 'codex/chat', input: [compactionItem(), handoffMarker(OTHER_CIPHERTEXT), userMessage('go on')] };
    const { res, stderr } = await drive(body);
    assert.equal(res.statusCode, 400);
    assert.equal(calls.length, 0, 'the refusal happens before any upstream request');
    assert.deepEqual(modelProxyLines(stderr), [], 'nothing is dropped, so nothing is logged');
    const parsed = JSON.parse(res.body);
    assert.equal(parsed.error.type, 'invalid_request_error');
  });

  it('a body with no compaction item is untouched and logs nothing', async () => {
    reset();
    const body = { model: 'codex/chat', input: [userMessage('hi')] };
    const { res, stderr } = await drive(body);
    assert.equal(res.statusCode, 200);
    assert.equal(calls.length, 1);
    assert.deepEqual(modelProxyLines(stderr), []);
    assert.deepEqual(calls[0].chatBody.messages, [{ role: 'user', content: 'hi' }]);
  });

  it('the passthrough face relays the REWRITTEN rawBody, and the caller content-length is not forwarded', async () => {
    passthroughCalls.length = 0;
    const body = handedOffBody();
    const snapshot = structuredClone(body);
    const originalRaw = Buffer.from(JSON.stringify(body));
    const verified = codec.dropHandedOffCompactions(body);
    const { res, stderr } = await drive(body, {
      route: makePassthroughRoute(),
      reqHeaders: { 'content-type': 'application/json', 'content-length': String(originalRaw.length) },
    });

    assert.equal(res.statusCode, 200);
    assert.equal(passthroughCalls.length, 1, 'exactly one upstream dial');
    const dial = passthroughCalls[0];
    // The dialed body is the DROPPED body, byte-for-byte (same JSON.stringify order).
    assert.ok(Buffer.isBuffer(dial.body), 'passthrough sends the raw buffer');
    assert.equal(dial.body.toString('utf8'), JSON.stringify(verified.body));
    assert.equal(dial.body.toString('utf8').includes(CIPHERTEXT), false, 'the ciphertext never reaches the upstream');
    assert.equal(JSON.parse(dial.body.toString('utf8')).input.some((item) => item.type === 'compaction'), false);
    assert.ok(dial.body.length < originalRaw.length, 'the rewritten body is shorter than the one Codex sent');
    // content-length is in the caller-header denylist, so it is never copied: the
    // length on the wire is whatever the new buffer yields (Node derives it).
    assert.equal(Object.keys(dial.headers).some((name) => name.toLowerCase() === 'content-length'), false);
    assert.deepEqual(modelProxyLines(stderr), ['[model-proxy] dropped 1 handed-off compaction item(s)']);
    assert.deepEqual(body, snapshot, 'the caller body is never mutated');
  });

  it('passthrough with an UNCOVERED compaction forwards it verbatim (unchanged behaviour)', async () => {
    passthroughCalls.length = 0;
    const body = { model: 'codex/native', input: [compactionItem(), handoffMarker(OTHER_CIPHERTEXT), userMessage('go on')] };
    const { res, stderr } = await drive(body, { route: makePassthroughRoute() });
    assert.equal(res.statusCode, 200);
    assert.equal(passthroughCalls.length, 1);
    assert.equal(passthroughCalls[0].body.toString('utf8'), JSON.stringify(body), 'nothing was dropped, so the bytes are the caller’s own');
    assert.deepEqual(modelProxyLines(stderr), [], 'no drop line without a drop');
  });

  // The release-mode bundle red this guards. In a bundle a sibling file
  // (`tests/model-proxy-face-parity-contract.test.js`) requires responses-face FIRST,
  // while the REAL dialer is bound, so the passthrough relay dialed
  // http://127.0.0.1:1/v1 -> ECONNREFUSED -> 502. Loading responses-face with the
  // module held as an object (`upstreamHttp.upstreamRequest(...)` at call time) makes
  // a stub installed AFTER the load take effect, whatever the require order.
  it('a passthrough dialer stub installed AFTER responses-face was loaded still takes effect', async () => {
    const facePath = require.resolve('../lib/model-proxy/responses-face');
    const cached = require.cache[facePath];
    delete require.cache[facePath];
    // Load the module while the REAL dialer is bound (the bundle load-order case).
    upstreamHttp.upstreamRequest = originalUpstreamRequest;
    let freshFace;
    try {
      freshFace = require('../lib/model-proxy/responses-face');
    } finally {
      delete require.cache[facePath];
      if (cached) require.cache[facePath] = cached; // leave the shared instance untouched for siblings
    }
    // Now patch the module export AFTER the load -- the seam the fix adds.
    upstreamHttp.upstreamRequest = passthroughDialStub;
    passthroughCalls.length = 0;
    const body = { model: 'codex/native', input: [userMessage('hi')] };
    const res = makeRes();
    const ctx = {
      route: makePassthroughRoute(),
      pathSuffix: '/v1/responses',
      body,
      rawBody: Buffer.from(JSON.stringify(body)),
      telemetry: null,
    };
    await freshFace.handle({ method: 'POST', headers: { 'content-type': 'application/json' } }, res, ctx);
    assert.equal(res.statusCode, 200, 'the dialer must be resolved through its module at call time, not captured at load');
    assert.equal(passthroughCalls.length, 1, 'exactly one dial, through the stub');
  });
});

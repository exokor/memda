'use strict';

// The REQUEST-side half of the one
// model-proxy diagnostic line.
//
//   * Pure leaf contracts over lib/model-proxy/auto-mode-review.js: the client's
//     own request class, the four new fields (and their documented defaults), and the one predicate that
//     decides whether a request asked for the server-side review at all.
//   * Drives the REAL routing pipeline's native-lead branch in-process: exactly the call the mTLS
//     listener makes once it has proved the peer certificate and resolved the live owner
//     (`handleRequest(req, res, trusted, ctx)`), with the injected `nativeUpstreamRequest` dialer the
//     native-lead tests use. NO port is bound, no TLS handshake runs, no certificate is generated and no
//     `claude` process is started — the request and response objects are in-memory streams.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { Readable, Writable } = require('node:stream');

const proxy = require('../oauth-proxy');
const tokens = require('../lib/model-proxy/tokens');
const routes = require('../lib/model-proxy/routes');
const nativeForwarder = require('../lib/model-proxy/native-claude-forwarder');
const autoModeReview = require('../lib/model-proxy/auto-mode-review');

// The line every call with no request-side fields must render: the five fields, then the four
// labels at their documented defaults.
const OLD_FIVE = 'path=routed transport=native status=200 results=present completion=complete';
const DEFAULT_SUFFIX = ' class=unknown review=requested refusal=none scope=none';

describe('request-side labels on the one diagnostic line', () => {
  it('the request class comes from the client headers, closed and never echoed', () => {
    for (const stated of ['main', 'subagent', 'workflow', 'compaction', 'auxiliary', 'side_reply']) {
      assert.equal(autoModeReview.requestClassFromHeaders({ 'x-claude-code-request-class': stated }), stated);
    }
    assert.deepEqual(autoModeReview.REQUEST_CLASSES,
      ['main', 'subagent', 'workflow', 'compaction', 'auxiliary', 'side_reply'],
      'the exported closed set is the header vocabulary itself');

    // An agent-id-bearing request with no stated class is a subagent, whatever else is missing.
    assert.equal(autoModeReview.requestClassFromHeaders({ 'x-claude-code-agent-id': 'abc' }), 'subagent');
    assert.equal(autoModeReview.requestClassFromHeaders({ 'x-claude-code-agent-id': '  abc  ' }), 'subagent');

    // Nothing stated, nothing to infer.
    assert.equal(autoModeReview.requestClassFromHeaders({}), 'unknown');
    assert.equal(autoModeReview.requestClassFromHeaders(), 'unknown');
    assert.equal(autoModeReview.requestClassFromHeaders(null), 'unknown');
    assert.equal(autoModeReview.requestClassFromHeaders('x-claude-code-agent-id: abc'), 'unknown');
    assert.equal(autoModeReview.requestClassFromHeaders(['subagent']), 'unknown');
    assert.equal(autoModeReview.requestClassFromHeaders({ 'x-claude-code-agent-id': '' }), 'unknown');
    assert.equal(autoModeReview.requestClassFromHeaders({ 'x-claude-code-agent-id': '   ' }), 'unknown');
    assert.equal(autoModeReview.requestClassFromHeaders({ 'x-claude-code-agent-id': 7 }), 'unknown');

    // A stated class outside the closed set is NEVER returned, however it is spelled.
    for (const evil of ['evil value', 'SUBAGENT', 'main ', ' main', 'subagent,main', '']) {
      assert.equal(autoModeReview.requestClassFromHeaders({ 'x-claude-code-request-class': evil }), 'unknown', evil);
    }
    assert.equal(
      autoModeReview.requestClassFromHeaders({ 'x-claude-code-request-class': ['main'] }),
      'unknown',
      'an array value is not a stated class',
    );

    // Case-insensitive header names, in either direction.
    assert.equal(autoModeReview.requestClassFromHeaders({ 'X-Claude-Code-Request-Class': 'workflow' }), 'workflow');
    assert.equal(autoModeReview.requestClassFromHeaders({ 'X-Claude-Code-Agent-Id': 'abc' }), 'subagent');
    // A stated class wins over an agent id: the client was explicit.
    assert.equal(
      autoModeReview.requestClassFromHeaders({ 'x-claude-code-request-class': 'main', 'x-claude-code-agent-id': 'abc' }),
      'main',
    );
  });

  it('serverReviewAsked is the own safeguards field OR a dangerous-tool-use beta token', () => {
    // The own top-level field, present in any form at all -- null and [] included.
    assert.equal(autoModeReview.serverReviewAsked({ safeguards: {} }, {}), true);
    assert.equal(autoModeReview.serverReviewAsked({ safeguards: null }, {}), true);
    assert.equal(autoModeReview.serverReviewAsked({ safeguards: [] }, {}), true);
    // Beta-only spelling.
    assert.equal(autoModeReview.serverReviewAsked({}, { 'Anthropic-Beta': 'foo, dangerous-tool-use-2026-09-03' }), true);
    assert.equal(autoModeReview.serverReviewAsked({ messages: [] }, { 'anthropic-beta': 'dangerous-tool-use-2026-09-03' }), true);
    // Nested/other uses of the word are not this feature, and neither is a lookalike beta token.
    assert.equal(autoModeReview.serverReviewAsked({ messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }], safeguards: {} }] }, {}), false);
    assert.equal(autoModeReview.serverReviewAsked({ messages: [{ role: 'user', content: { safeguards: null } }] }, {}), false);
    assert.equal(autoModeReview.serverReviewAsked({}, { 'anthropic-beta': 'not-dangerous-tool-use-2026-09-03' }), false);
    assert.equal(autoModeReview.serverReviewAsked({}, { 'anthropic-beta': 'oauth-2025-04-20' }), false);
    // No body, no headers (and no usable input at all).
    assert.equal(autoModeReview.serverReviewAsked({}, {}), false);
    assert.equal(autoModeReview.serverReviewAsked(null, null), false);
    assert.equal(autoModeReview.serverReviewAsked(undefined, undefined), false);
  });

  it('the four new fields render in order, with the documented defaults for missing/invalid input', () => {
    assert.equal(
      autoModeReview.reviewDiagnostic({ pathKind: 'routed', transport: 'native', status: 200, results: 'present', completion: 'complete' }),
      `[model-proxy] auto_review ${OLD_FIVE}${DEFAULT_SUFFIX}`,
      'an existing five-field call keeps its line and gains the default suffix',
    );
    assert.equal(
      autoModeReview.reviewDiagnostic({
        pathKind: 'native-lead', transport: 'native', status: 200, results: 'unobserved', completion: 'unobserved',
        requestClass: 'subagent', review: 'not_requested', refusal: 'conversation', scope: 'verified',
      }),
      '[model-proxy] auto_review path=native-lead transport=native status=200 results=unobserved completion=unobserved'
        + ' class=subagent review=not_requested refusal=conversation scope=verified',
    );
    for (const scope of ['verified', 'unverified', 'unknown', 'none']) {
      assert.equal(autoModeReview.reviewDiagnostic({ scope }).endsWith(` scope=${scope}`), true, scope);
    }

    // Field ORDER is part of the contract: each label sits after the one before it.
    const line = autoModeReview.reviewDiagnostic({
      pathKind: 'routed', transport: 'native', status: 200, results: 'present', completion: 'complete',
      requestClass: 'main', review: 'requested', refusal: 'conversation', scope: 'unverified',
    });
    const order = ['path=', 'transport=', 'status=', 'results=', 'completion=', 'class=', 'review=', 'refusal=', 'scope='];
    let cursor = -1;
    for (const field of order) {
      const at = line.indexOf(field, cursor + 1);
      assert.ok(at > cursor, `${field} must appear after the previous field in: ${line}`);
      cursor = at;
    }

    // Invalid values degrade to the documented default, never to a caller-supplied string.
    for (const requestClass of ['MAIN', 'main ', '', 7, null, [], {}, undefined]) {
      assert.match(autoModeReview.reviewDiagnostic({ requestClass }), / class=unknown review=/);
    }
    for (const review of ['REQUESTED', 'yes', '', 1, null, [], {}, undefined]) {
      assert.match(autoModeReview.reviewDiagnostic({ review }), / review=requested refusal=/);
    }
    for (const refusal of ['CONVERSATION', 'scope', '', 1, null, [], {}, undefined]) {
      assert.match(autoModeReview.reviewDiagnostic({ refusal }), / refusal=none scope=/);
    }
    for (const scope of ['VERIFIED', 'all', '', 1, null, [], {}, undefined]) {
      assert.match(autoModeReview.reviewDiagnostic({ scope }), / scope=none$/);
    }
  });
});

// ── The native-lead lane, in-process, through the real pipeline ─────────────────────────────
describe('one native-lead diagnostic per generation POST', () => {
  const LEAD_TOKEN = `ctml_${'5a'.repeat(16)}`;
  const LEAD_THREAD = 'native-lead-latch-thread-1';
  const MESSAGES_URL = `/r/${routes.ANTHROPIC_OAUTH_ALIAS}/v1/messages`;
  const COUNT_TOKENS_URL = `${MESSAGES_URL}/count_tokens`;

  const owner = (overrides = {}) => ({
    token: LEAD_TOKEN,
    ctmSessionId: 'native-lead-latch-session',
    aliases: [routes.ANTHROPIC_OAUTH_ALIAS],
    bindings: [],
    processGeneration: 1,
    purpose: 'native-claude-passthrough',
    delegateScope: true,
    harness: 'claude-code',
    providerThreadId: LEAD_THREAD,
    nativeTransport: 'mtls-v1',
    nativeCertFingerprint: 'd'.repeat(64),
    nativeSettingsRef: '1f'.repeat(16),
    ...overrides,
  });

  // An in-memory `IncomingMessage`: the body is already known, so nothing is read from a socket.
  function fakeRequest({ url, method = 'POST', headers = {}, body = '' }) {
    const req = new http.IncomingMessage(new net.Socket());
    req.url = url;
    req.method = method;
    req.headers = headers;
    req.push(Buffer.from(body));
    req.push(null);
    return req;
  }

  // An in-memory `ServerResponse`: a Writable the relay can pipeline into, carrying the two facts the
  // pipeline reads back (`headersSent`, `writableEnded`) plus the status it wrote.
  function fakeResponse() {
    const chunks = [];
    const res = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(Buffer.from(chunk));
        callback();
      },
    });
    res.headersSent = false;
    res.writeHead = function writeHead(status, headers) {
      this.statusCode = status;
      this.headersSent = true;
      this.egressHeaders = headers;
      return this;
    };
    res.body = () => Buffer.concat(chunks).toString('utf8');
    return res;
  }

  // The injected dialer the native-lead tests use: it asserts the fixed origin on every call and then
  // answers from memory, so the lane is exercised without a network or a second server.
  function recordingDialer(seen) {
    return async ({ url, rawPath, method, headers, body }) => {
      seen.push({ url, rawPath, method, headers, body: body ? Buffer.from(body) : Buffer.alloc(0) });
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: Readable.from([Buffer.from(JSON.stringify({ type: 'message', id: 'msg_wp0_latch', role: 'assistant', content: [] }))]),
      };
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
  }

  // The listener's post-authorization call, verbatim: the alias is fixed and the caller's raw suffix
  // travels with it. `trusted` is what the certificate proof produces; everything after it is the
  // SHARED pipeline.
  function drive(ctx, { url, suffix, headers, body }) {
    const req = fakeRequest({ url, headers, body: JSON.stringify(body) });
    const res = fakeResponse();
    return proxy
      .handleRequest(req, res, { native: true, token: LEAD_TOKEN, binding: tokens.leadTokenBinding(LEAD_TOKEN), suffix, query: '' }, ctx)
      .then(() => res);
  }

  const nativeLeadLines = (lines) => lines.filter((line) => line.includes('path=native-lead'));

  beforeEach(() => {
    tokens.resetTokens();
    tokens.registerLeadToken(owner());
  });

  afterEach(() => {
    tokens.resetTokens();
  });

  it('emits exactly one line per generation POST, review=requested only for the request that asked', async () => {
    const seen = [];
    const ctx = { nativeUpstreamRequest: recordingDialer(seen) };
    const withSafeguards = { model: 'claude-sonnet-5-5', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }], safeguards: { option: 'server' } };
    const withoutSafeguards = { model: 'claude-sonnet-5-5', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] };
    const betaOnly = { model: 'claude-sonnet-5-5', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] };

    await withConsoleLines(async (lines) => {
      const first = await drive(ctx, { url: MESSAGES_URL, suffix: '/v1/messages', headers: { 'content-type': 'application/json' }, body: withSafeguards });
      const second = await drive(ctx, { url: MESSAGES_URL, suffix: '/v1/messages', headers: { 'content-type': 'application/json' }, body: withoutSafeguards });
      const third = await drive(ctx, {
        url: MESSAGES_URL,
        suffix: '/v1/messages',
        headers: { 'content-type': 'application/json', 'anthropic-beta': 'oauth-2025-04-20, dangerous-tool-use-2026-09-03' },
        body: betaOnly,
      });
      // The lane really ran: each request reached the injected dialer at the FIXED origin and its
      // response was relayed back.
      assert.deepEqual([first.statusCode, second.statusCode, third.statusCode], [200, 200, 200]);
      assert.equal(seen.length, 3);
      for (const dial of seen) assert.equal(dial.url, nativeForwarder.NATIVE_UPSTREAM_ORIGIN);
      assert.deepEqual(JSON.parse(seen[0].body.toString('utf8')).safeguards, { option: 'server' }, 'the field is forwarded untouched');

      assert.deepEqual(nativeLeadLines(lines), [
        '[model-proxy] auto_review path=native-lead transport=native status=200 results=unobserved completion=unobserved'
          + ' class=unknown review=requested refusal=none scope=none',
        '[model-proxy] auto_review path=native-lead transport=native status=200 results=unobserved completion=unobserved'
          + ' class=unknown review=not_requested refusal=none scope=none',
        '[model-proxy] auto_review path=native-lead transport=native status=200 results=unobserved completion=unobserved'
          + ' class=unknown review=requested refusal=none scope=none',
      ]);
    });
  });

  it('reports the client-stated request class and emits nothing for count_tokens', async () => {
    const seen = [];
    const ctx = { nativeUpstreamRequest: recordingDialer(seen) };
    const body = { model: 'claude-sonnet-5-5', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] };

    await withConsoleLines(async (lines) => {
      const subagent = await drive(ctx, {
        url: MESSAGES_URL,
        suffix: '/v1/messages',
        headers: { 'content-type': 'application/json', 'x-claude-code-request-class': 'subagent', 'x-claude-code-agent-id': 'agent-1' },
        body,
      });
      assert.equal(subagent.statusCode, 200);

      const counted = await drive(ctx, {
        url: COUNT_TOKENS_URL,
        suffix: '/v1/messages/count_tokens',
        headers: { 'content-type': 'application/json', 'x-claude-code-request-class': 'main' },
        body: { ...body, safeguards: {} },
      });
      // The count_tokens request still travelled the lane (it reached the dialer) and STILL logged
      // nothing: the line is for a generation, not for every call.
      assert.equal(counted.statusCode, 200);
      assert.equal(seen.length, 2);
      assert.deepEqual(nativeLeadLines(lines), [
        '[model-proxy] auto_review path=native-lead transport=native status=200 results=unobserved completion=unobserved'
          + ' class=subagent review=not_requested refusal=none scope=none',
      ]);
    });
  });
});

'use strict';
// The two-face parity fixture table: at least 12 rows, the parity identity, and
// the rule that only `retry-after` is relayed from upstream on the translate faces.
//
// Pure unit-level: no network, no port binding. The two faces are driven through their
// `callChatUpstream` seam with the headers/body a real upstream would return.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const chatUpstream = require('../lib/model-proxy/chat-upstream');
const anthropicFace = require('../lib/model-proxy/anthropic-face');
const responsesFace = require('../lib/model-proxy/responses-face');
const routesMod = require('../lib/model-proxy/routes');

const TABLE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'model-proxy', 'face-parity.json'), 'utf8'));
const USAGE_ROWS = TABLE.rows.filter((row) => row.kind === 'usage');
const ERROR_ROWS = TABLE.rows.filter((row) => row.kind === 'error');

function makeRoute() {
  return routesMod.buildRoute({
    id: 'face-parity',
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
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
    write(chunk) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); },
    end(chunk) {
      if (chunk) this.write(chunk);
      this.body = Buffer.concat(chunks).toString('utf8');
    },
  };
}

function jsonBody(obj) {
  return { async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(obj), 'utf8'); } };
}

function chatJsonFor(row) {
  return {
    id: `chatcmpl-${row.id}`,
    model: 'x',
    choices: [{ finish_reason: row.finishReason, message: { role: 'assistant', content: row.content } }],
    usage: row.chatUsage,
  };
}

function framesOf(transformer, row, { usageOnly = true } = {}) {
  const frames = [];
  frames.push(...transformer.onChunk({ choices: [{ delta: { content: row.content } }] }));
  frames.push(...transformer.onChunk({ choices: [{ delta: {}, finish_reason: row.finishReason }] }));
  if (usageOnly) frames.push(...transformer.onChunk({ choices: [], usage: row.chatUsage }));
  frames.push(...transformer.end());
  return frames;
}

function dataOf(frame) {
  return JSON.parse(frame.match(/^data: (.*)$/m)[1]);
}

function terminalResponse(frames) {
  const terminal = frames.filter((f) => /response\.(completed|incomplete|failed)/.test(f));
  return dataOf(terminal.at(-1)).response;
}

async function driveAnthropicError(row, upstreamHeaders) {
  const original = chatUpstream.callChatUpstream;
  chatUpstream.callChatUpstream = async () => ({ status: row.status, headers: upstreamHeaders, body: jsonBody(row.errorBody) });
  try {
    const res = makeRes();
    const body = { model: 'claude-x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] };
    await anthropicFace.handle({ method: 'POST', url: '/r/face-parity/v1/messages', headers: {} }, res, {
      route: makeRoute(), pathSuffix: '/v1/messages', body, rawBody: Buffer.from(JSON.stringify(body)),
      signal: undefined, onAbort: undefined, resolveOauthToken: undefined, telemetry: null,
    });
    return res;
  } finally {
    chatUpstream.callChatUpstream = original;
  }
}

async function driveResponsesError(row, upstreamHeaders) {
  const original = chatUpstream.callChatUpstream;
  chatUpstream.callChatUpstream = async () => ({ status: row.status, headers: upstreamHeaders, body: jsonBody(row.errorBody) });
  try {
    const res = makeRes();
    const body = { model: 'codex-x', stream: false, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] };
    await responsesFace.handle({ method: 'POST', url: '/r/face-parity/v1/responses', headers: {} }, res, {
      route: makeRoute(), pathSuffix: '/v1/responses', body, rawBody: Buffer.from(JSON.stringify(body)),
      signal: undefined, onAbort: undefined, telemetry: null,
    });
    return res;
  } finally {
    chatUpstream.callChatUpstream = original;
  }
}

describe('two-face parity table', () => {
  it('the table has at least 12 rows and covers every required case', () => {
    assert.ok(TABLE.rows.length >= 12, `expected >= 12 rows, got ${TABLE.rows.length}`);
    const ids = TABLE.rows.map((row) => row.id);
    for (const required of [
      'cache-hit', 'no-cache', 'reasoning-present', 'reasoning-absent',
      '429-delta-seconds', '429-http-date', '429-retry-after-zero', '503-retry-after',
      'overflow', 'content-filter', 'tool-calls', 'length',
    ]) {
      assert.ok(ids.includes(required), `the table is missing the required row "${required}"`);
    }
    // Every usage row states both exact outputs; every error row states its exact expectation.
    for (const row of USAGE_ROWS) {
      assert.ok(row.anthropicUsage && row.responsesUsage, `usage row ${row.id} must state both outputs`);
    }
    for (const row of ERROR_ROWS) {
      assert.ok(row.expect, `error row ${row.id} must state its expectation`);
    }
  });

  it('each usage row translates to the exact Anthropic and Responses output (all four paths)', () => {
    for (const row of USAGE_ROWS) {
      const chatJson = chatJsonFor(row);

      // Non-stream Anthropic.
      const anthropicNonStream = chatUpstream.chatResponseToAnthropic(chatJson, { model: 'x', route: makeRoute() });
      assert.deepEqual(anthropicNonStream.usage, row.anthropicUsage, `${row.id}: non-stream Anthropic usage`);

      // Streaming Anthropic: the transformer's cumulative usage getter is the authoritative figure
      // (the same object message_delta emits). content_filter is the one finish_reason the Anthropic
      // face renders as a stream_interrupted error frame instead of message_delta (existing behaviour,
      // unchanged here); the non-stream path above still carries its usage.
      const anthropicTransformer = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'x', route: makeRoute() });
      const anthropicFrames = framesOf(anthropicTransformer, row);
      assert.deepEqual(anthropicTransformer.usage, row.anthropicUsage, `${row.id}: stream Anthropic getter usage`);
      const messageDelta = anthropicFrames.find((f) => f.includes('message_delta'));
      if (messageDelta) {
        assert.deepEqual(dataOf(messageDelta).usage, row.anthropicUsage, `${row.id}: stream Anthropic message_delta usage`);
      }

      // Non-stream Responses.
      const responsesNonStream = chatUpstream.chatResponseToResponses(chatJson, { model: 'x', route: makeRoute() });
      assert.deepEqual(responsesNonStream.usage, row.responsesUsage, `${row.id}: non-stream Responses usage`);

      // Streaming Responses.
      const responsesFrames = framesOf(new chatUpstream.ChatDeltaToResponsesSse({ model: 'x', route: makeRoute() }), row);
      const terminal = terminalResponse(responsesFrames);
      assert.equal(terminal.status, row.responsesStatus, `${row.id}: stream Responses status`);
      assert.deepEqual(terminal.usage, row.responsesUsage, `${row.id}: stream Responses usage`);
      assert.deepEqual(responsesNonStream.usage, terminal.usage, `${row.id}: stream vs non-stream Responses`);
    }
  });

  it('the parity identity holds for every usage row (Anth input + cache_read + cache_creation === Responses input)', () => {
    for (const row of USAGE_ROWS) {
      const anth = row.anthropicUsage;
      const resp = row.responsesUsage;
      assert.equal(
        anth.input_tokens + anth.cache_read_input_tokens + anth.cache_creation_input_tokens,
        resp.input_tokens,
        `${row.id}: parity identity`,
      );
    }
  });

  it('the streaming Anthropic message_start usage carries the two cache keys from the first frame', () => {
    const transformer = new chatUpstream.ChatDeltaToAnthropicSse({ model: 'x', route: makeRoute() });
    const frames = transformer.onChunk({ choices: [{ delta: { content: 'hi' } }] });
    const start = dataOf(frames.find((f) => f.includes('message_start')));
    assert.deepEqual(start.message.usage, {
      input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
    });
  });

  it('the error rows drive both faces to their exact status, type and relayed header', async () => {
    for (const row of ERROR_ROWS) {
      const upstreamHeaders = { 'content-type': 'application/json' };
      let httpDate;
      if (row.retryAfterHttpDateOffsetSeconds !== undefined) {
        httpDate = new Date(Date.now() + row.retryAfterHttpDateOffsetSeconds * 1000).toUTCString();
        upstreamHeaders['retry-after'] = httpDate;
      } else if (row.retryAfter !== undefined) {
        upstreamHeaders['retry-after'] = row.retryAfter;
      }

      const anthropicRes = await driveAnthropicError(row, upstreamHeaders);
      assert.equal(anthropicRes.statusCode, row.expect.anthropicStatus, `${row.id}: Anthropic status`);
      assert.equal(JSON.parse(anthropicRes.body).error.type, row.expect.anthropicType, `${row.id}: Anthropic type`);
      if (row.expect.anthropicMessage) {
        assert.equal(JSON.parse(anthropicRes.body).error.message, row.expect.anthropicMessage, `${row.id}: Anthropic message`);
      }
      if (row.expect.retryAfterHeader !== undefined) {
        assert.equal(anthropicRes.headers['retry-after'], row.expect.retryAfterHeader, `${row.id}: Anthropic retry-after`);
      }
      if (row.expect.retryAfterHeaderMinSeconds !== undefined) {
        const seconds = Number(anthropicRes.headers['retry-after']);
        assert.ok(Number.isInteger(seconds)
          && seconds >= row.expect.retryAfterHeaderMinSeconds
          && seconds <= row.expect.retryAfterHeaderMaxSeconds,
        `${row.id}: Anthropic retry-after ${anthropicRes.headers['retry-after']} out of [${row.expect.retryAfterHeaderMinSeconds}, ${row.expect.retryAfterHeaderMaxSeconds}]`);
      }

      const responsesRes = await driveResponsesError(row, upstreamHeaders);
      assert.equal(responsesRes.statusCode, row.expect.responsesStatus, `${row.id}: Responses status`);
      assert.equal(JSON.parse(responsesRes.body).error.code, row.expect.responsesCode, `${row.id}: Responses code`);
      if (row.expect.retryAfterHeader !== undefined) {
        assert.equal(responsesRes.headers['retry-after'], row.expect.retryAfterHeader, `${row.id}: Responses retry-after`);
      }
      if (row.expect.retryAfterHeaderMinSeconds !== undefined) {
        const seconds = Number(responsesRes.headers['retry-after']);
        assert.ok(Number.isInteger(seconds)
          && seconds >= row.expect.retryAfterHeaderMinSeconds
          && seconds <= row.expect.retryAfterHeaderMaxSeconds,
        `${row.id}: Responses retry-after ${responsesRes.headers['retry-after']} out of range`);
      }
    }
  });

  it('the translate faces relay NO upstream header other than retry-after', async () => {
    // Every upstream header a real provider might send; only `retry-after` may reach the client.
    const upstreamHeaders = {
      'content-type': 'application/json',
      'retry-after': '7',
      'x-upstream-secret': 'leak-me',
      'set-cookie': 'session=abc',
      'x-ratelimit-limit': '100',
      'x-ratelimit-remaining': '0',
      connection: 'keep-alive',
      'transfer-encoding': 'chunked',
      'content-encoding': 'gzip',
    };
    const row = { status: 429, errorBody: { error: { code: 'rate_limit_exceeded', message: 'slow down' } } };

    const anthropicRes = await driveAnthropicError(row, upstreamHeaders);
    const anthropicNames = Object.keys(anthropicRes.headers).map((n) => n.toLowerCase()).sort();
    // content-type + CTM's own request-id (absent with no telemetry) + the one relayed header.
    assert.deepEqual(anthropicNames, ['content-type', 'retry-after'], 'Anthropic translate face relays only retry-after');
    for (const leaked of ['x-upstream-secret', 'set-cookie', 'x-ratelimit-limit', 'x-ratelimit-remaining', 'connection', 'transfer-encoding', 'content-encoding']) {
      assert.equal(Object.prototype.hasOwnProperty.call(anthropicRes.headers, leaked), false, `Anthropic face leaked ${leaked}`);
    }

    const responsesRes = await driveResponsesError(row, upstreamHeaders);
    const responsesNames = Object.keys(responsesRes.headers).map((n) => n.toLowerCase()).sort();
    assert.deepEqual(responsesNames, ['content-type', 'retry-after'], 'Responses translate face relays only retry-after');
    for (const leaked of ['x-upstream-secret', 'set-cookie', 'x-ratelimit-limit', 'x-ratelimit-remaining', 'connection', 'transfer-encoding', 'content-encoding']) {
      assert.equal(Object.prototype.hasOwnProperty.call(responsesRes.headers, leaked), false, `Responses face leaked ${leaked}`);
    }
  });

  it('only an UNPARSEABLE retry-after relays no header at all', async () => {
    const row = { status: 429, errorBody: { error: { code: 'rate_limit_exceeded', message: 'slow down' } } };
    // The header is omitted only when parsing yields null ("parseable -> relay"). A non-numeric,
    // non-date value is unparseable; a past HTTP-date is parseable and now relays 0 (asserted below).
    const anthropicRes = await driveAnthropicError(row, { 'content-type': 'application/json', 'retry-after': 'later' });
    assert.equal(Object.prototype.hasOwnProperty.call(anthropicRes.headers, 'retry-after'), false);
    const responsesRes = await driveResponsesError(row, { 'content-type': 'application/json', 'retry-after': 'later' });
    assert.equal(Object.prototype.hasOwnProperty.call(responsesRes.headers, 'retry-after'), false);
  });

  it('a parseable zero (an explicit "0" or a past HTTP-date) relays retry-after: 0 on both faces', async () => {
    const row = { status: 429, errorBody: { error: { code: 'rate_limit_exceeded', message: 'slow down' } } };
    for (const value of ['0', new Date(Date.now() - 60000).toUTCString()]) {
      const anthropicRes = await driveAnthropicError(row, { 'content-type': 'application/json', 'retry-after': value });
      assert.equal(anthropicRes.headers['retry-after'], '0', `Anthropic face relays 0 for ${JSON.stringify(value)}`);
      const responsesRes = await driveResponsesError(row, { 'content-type': 'application/json', 'retry-after': value });
      assert.equal(responsesRes.headers['retry-after'], '0', `Responses face relays 0 for ${JSON.stringify(value)}`);
    }
  });
});

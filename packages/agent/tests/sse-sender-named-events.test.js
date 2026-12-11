'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createSseSender, SSE_INLINE_MAX_BYTES } = require('../lib/sse-sender');

function captureSender(options) {
  const frames = [];
  const send = createSseSender({
    writableEnded: false,
    destroyed: false,
    write(frame) {
      frames.push(String(frame));
      return true;
    },
  }, options);
  return { frames, send };
}

test('shared sender preserves named SSE event framing', () => {
  const frames = [];
  const send = createSseSender({
    writableEnded: false,
    destroyed: false,
    write(frame) {
      frames.push(String(frame));
      return true;
    },
  });
  assert.equal(send({ ok: true }, { event: 'auth_flow' }), true);
  assert.deepEqual(frames, ['event: auth_flow\ndata: {"ok":true}\n\n']);
});

test('browser protocol preserves an oversized named event as one native SSE frame', () => {
  const { frames, send } = captureSender({ chunking: false });
  const event = { status: 'complete', result: 'x'.repeat(SSE_INLINE_MAX_BYTES + 1) };
  assert.equal(send(event, { event: 'run-complete' }), true);
  assert.deepEqual(frames, [`event: run-complete\ndata: ${JSON.stringify(event)}\n\n`]);
  assert.doesNotMatch(frames[0], /"type":"chunk"/);
});

test('browser protocol preserves an oversized default event as one native SSE frame', () => {
  const { frames, send } = captureSender({ chunking: false });
  const event = { phase: 'transcribing', detail: 'y'.repeat(SSE_INLINE_MAX_BYTES + 1) };
  assert.equal(send(event), true);
  assert.deepEqual(frames, [`data: ${JSON.stringify(event)}\n\n`]);
  assert.doesNotMatch(frames[0], /"type":"chunk"/);
});

test('shared sender rejects unsafe SSE event names without writing', () => {
  const frames = [];
  const send = createSseSender({
    writableEnded: false,
    destroyed: false,
    write(frame) {
      frames.push(String(frame));
      return true;
    },
  }, { reportFailures: false });
  assert.equal(send({ ok: true }, { event: 'bad\nevent' }), false);
  assert.deepEqual(frames, []);
});

test('browser endpoints use native frames while CTM and chat endpoints retain chunking', () => {
  const chat = fs.readFileSync(path.join(__dirname, '..', 'http', 'chat-api.js'), 'utf8');
  const coding = fs.readFileSync(path.join(__dirname, '..', 'lib', 'coding-turn-sse.js'), 'utf8');

  // The gws accounts/stream route (and its sendAccountEvent) moved verbatim to http/gws-api.js.
  const gws = fs.readFileSync(path.join(__dirname, '..', 'http', 'gws-api.js'), 'utf8');
  assert.match(gws, /const sendAccountEvent = createSseSender\(res, \{ chunking: false \}\)/);
  // The eval/stream route and its sendEvalEvent went with http/eval-api.js —
  // the Eval UI was its only consumer, so there is no eval SSE sender left to guard.
  // The coding/progress route (and its sendProgressEvent) moved verbatim to http/coding-api.js.
  const codingApi = fs.readFileSync(path.join(__dirname, '..', 'http', 'coding-api.js'), 'utf8');
  assert.match(codingApi, /const sendProgressEvent = createSseSender\(res, \{ chunking: false \}\)/);
  // The provider/ollama-setup route (and its sendSetupEvent) moved verbatim to http/provider-api.js.
  const providerApi = fs.readFileSync(path.join(__dirname, '..', 'http', 'provider-api.js'), 'utf8');
  assert.match(providerApi, /const sendSetupEvent = createSseSender\(res, \{ chunking: false \}\)/);
  // The listening/transcribe-progress SSE endpoint went with
  // http/listening-api.js — the Listening UI was its only consumer, so there is
  // no listening SSE sender left to guard.
  assert.match(chat, /const sendStreamEvent = wantsStream \? createSseSender\(res\) : null/);
  assert.match(coding, /const sendEvent = createSseSender\(res, \{\s*reportFailures: false/);
});

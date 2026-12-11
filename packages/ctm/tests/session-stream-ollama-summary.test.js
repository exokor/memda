'use strict';

// The
// last-ditch Ollama summary must never pick an arbitrary installed model. On a
// host whose only chat model is a 24B (`devstral-small-2:24b`) the old
// `|| chatNames[0]` fallback rented ~21 GB of VRAM for a 60-token tooltip
// summary. The model is now either pinned by
// CTM_BACKGROUND_LLM_FALLBACK_MODEL or taken from the small-model preference
// list; with neither, no `/api/chat` request is made.
//
// `fetch` is stubbed for every test (no network). `process.env` is set and
// restored inside each test — never at module top level. No real sleeps.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { SessionStream } = require('../lib/session-stream');

const PIN_FLAG = 'CTM_BACKGROUND_LLM_FALLBACK_MODEL';

// Returns { fetchStub, calls } where `calls` records every fetch(url, opts) so a
// test can assert whether `/api/chat` was reached.
function stubFetch(tags, chatBody = { message: { content: 'the summary' } }) {
  const calls = [];
  const fetchStub = async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    if (String(url).endsWith('/api/tags')) {
      return { ok: true, json: async () => ({ models: tags.map((name) => ({ name })) }) };
    }
    if (String(url).endsWith('/api/chat')) {
      return { ok: true, json: async () => chatBody };
    }
    return { ok: false, json: async () => ({}) };
  };
  return { fetchStub, calls };
}

function chatCalls(calls) {
  return calls.filter((c) => c.url.endsWith('/api/chat'));
}

function withFetch(t, fetchStub) {
  const orig = global.fetch;
  global.fetch = fetchStub;
  t.after(() => { global.fetch = orig; });
}

function withEnv(t, name, value) {
  const had = Object.prototype.hasOwnProperty.call(process.env, name);
  const prev = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (had) process.env[name] = prev;
    else delete process.env[name];
  });
}

test('a lone 24B model with no pin is skipped — no /api/chat, null returned', async (t) => {
  const { fetchStub, calls } = stubFetch(['devstral-small-2:24b']);
  withFetch(t, fetchStub);
  delete process.env[PIN_FLAG];

  const stream = new SessionStream();
  const result = await stream._tryOllamaSummary('Latest prompt: do the thing', 'summarize');

  assert.equal(result, null, 'no model chosen → null (same shape as Ollama unreachable)');
  assert.equal(chatCalls(calls).length, 0, 'no /api/chat request was made');
  // The tags probe still ran — we only skip the chat call.
  assert.equal(calls.some((c) => c.url.endsWith('/api/tags')), true);
});

test('a preferred small model present is chosen', async (t) => {
  const { fetchStub, calls } = stubFetch(['devstral-small-2:24b', 'gemma3:4b']);
  withFetch(t, fetchStub);
  delete process.env[PIN_FLAG];

  const stream = new SessionStream();
  const result = await stream._tryOllamaSummary('Latest prompt: do the thing', 'summarize');

  assert.ok(result, 'a summary was produced');
  assert.equal(result.model, 'ollama:gemma3:4b');
  const chat = chatCalls(calls);
  assert.equal(chat.length, 1, 'exactly one /api/chat request');
  assert.equal(JSON.parse(chat[0].opts.body).model, 'gemma3:4b');
});

test('CTM_BACKGROUND_LLM_FALLBACK_MODEL pins the model used', async (t) => {
  const { fetchStub, calls } = stubFetch(['devstral-small-2:24b']);
  withFetch(t, fetchStub);
  withEnv(t, PIN_FLAG, 'devstral-small-2');

  const stream = new SessionStream();
  const result = await stream._tryOllamaSummary('Latest prompt: do the thing', 'summarize');

  assert.ok(result, 'a summary was produced from the pinned model');
  assert.equal(result.model, 'ollama:devstral-small-2:24b');
  const chat = chatCalls(calls);
  assert.equal(chat.length, 1, 'exactly one /api/chat request');
  assert.equal(JSON.parse(chat[0].opts.body).model, 'devstral-small-2:24b');
});

test('an exact tag: a pin equal to the full tag is honoured', async (t) => {
  const { fetchStub, calls } = stubFetch(['devstral-small-2:24b']);
  withFetch(t, fetchStub);
  withEnv(t, PIN_FLAG, 'devstral-small-2:24b');

  const stream = new SessionStream();
  const result = await stream._tryOllamaSummary('Latest prompt: do the thing', 'summarize');

  assert.ok(result);
  assert.equal(result.model, 'ollama:devstral-small-2:24b');
  assert.equal(JSON.parse(chatCalls(calls)[0].opts.body).model, 'devstral-small-2:24b');
});

test('a pin that is not installed makes no request (no arbitrary fallback)', async (t) => {
  const { fetchStub, calls } = stubFetch(['gemma3:4b']);
  withFetch(t, fetchStub);
  withEnv(t, PIN_FLAG, 'devstral-small-2');

  const stream = new SessionStream();
  const result = await stream._tryOllamaSummary('Latest prompt: do the thing', 'summarize');

  assert.equal(result, null, 'pinned model absent → null, never a different installed model');
  assert.equal(chatCalls(calls).length, 0);
});

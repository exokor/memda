'use strict';

// Surface-redesign: `POST /api/memda/dictation/refine` is
// the ONLY server call the surviving composer dictation makes. It moved out of
// http/listening-api.js into http/chat-api.js, and the post-processor moved
// verbatim from packages/agent/listening/refine.js to packages/agent/lib/dictation-refine.js.
//
//   - `{text, lang?, context?}` -> `{text}` (no `data` envelope — the client
//     reads `result.text` directly);
//   - empty / whitespace-only text is echoed back with NO model call;
//   - an LLM failure degrades to the raw text rather than erroring.
//
// The model role is stubbed on the `llm/model-roles` module object BEFORE the
// refine module is first required: lib/dictation-refine.js destructures
// `completeForRole` at load time (exactly like the module it replaces did), so
// the stub has to be installed first — hence the require-cache eviction.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const modelRoles = require('../llm/model-roles');
const { handleMemdaChatApi } = require('../http/chat-api');
const memdaApi = require('../api-memda.js');

const REFINE_PATH = '/api/memda/dictation/refine';

let originalCompleteForRole;
let calls;

function makeRes(resolve) {
  const chunks = [];
  return {
    statusCode: 200,
    writeHead(code) { this.statusCode = code; },
    write(chunk) { if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); },
    end(chunk) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      const text = Buffer.concat(chunks).toString('utf8');
      resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null });
    },
  };
}

function makeReq(method, body) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  req.socket = { remoteAddress: '127.0.0.1' };
  return req;
}

// The route, driven through the shipped chat-api handler (the module that now owns it).
function call(method, pathname, body) {
  return new Promise((resolve) => {
    const handled = handleMemdaChatApi(makeReq(method, body), makeRes(resolve), new URL(`http://localhost${pathname}`), {
      brain: null,
      ensureBrainInit: () => true,
    });
    if (!handled) resolve({ status: 404, body: null });
  });
}

// The same path through the real /api/memda dispatcher, so the 404 covers the
// deleted listening family rather than one handler's silence.
function callApi(method, pathname, body) {
  return new Promise((resolve) => {
    const handled = memdaApi.handleMemdaApi(makeReq(method, body), makeRes(resolve), new URL(`http://localhost${pathname}`));
    if (handled === false) resolve({ status: 404, body: null });
  });
}

describe('dictation refine route', () => {
  before(() => {
    originalCompleteForRole = modelRoles.completeForRole;
  });

  after(() => {
    modelRoles.completeForRole = originalCompleteForRole;
    delete require.cache[require.resolve('../lib/dictation-refine')];
  });

  beforeEach(() => {
    calls = [];
    modelRoles.completeForRole = async (options) => {
      calls.push(options);
      return { content: 'Hello, world.' };
    };
    delete require.cache[require.resolve('../lib/dictation-refine')];
  });

  it('returns {text} with the refined text and passes the role task through', async () => {
    const result = await call('POST', REFINE_PATH, { text: 'hello world', lang: 'en-US' });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { text: 'Hello, world.' });
    assert.equal(calls.length, 1, 'exactly one model call');
    assert.equal(calls[0].task, 'dictation-refine');
    assert.equal(calls[0].temperature, 0);
    assert.match(calls[0].messages[0].content, /hello world/);
  });

  it('returns empty text unchanged without a model call', async () => {
    const result = await call('POST', REFINE_PATH, { text: '' });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { text: '' });
    assert.equal(calls.length, 0, 'no model call for empty text');
  });

  it('returns whitespace-only text unchanged without a model call', async () => {
    const result = await call('POST', REFINE_PATH, { text: '   \n ' });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { text: '   \n ' });
    assert.equal(calls.length, 0, 'no model call for whitespace-only text');
  });

  it('degrades to the raw text when the model call fails', async () => {
    modelRoles.completeForRole = async () => { throw new Error('API rate limit'); };
    delete require.cache[require.resolve('../lib/dictation-refine')];
    const result = await call('POST', REFINE_PATH, { text: 'hello world' });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { text: 'hello world' });
  });

  it('answers 404 for the deleted listening routes through the real dispatcher', async () => {
    const recordings = await callApi('GET', '/api/memda/listening/recordings');
    assert.equal(recordings.status, 404, '/api/memda/listening/* is gone');
    assert.deepEqual(recordings.body, { error: 'Not found' });
    const start = await callApi('POST', '/api/memda/listening/start', {});
    assert.equal(start.status, 404, 'the whole /api/memda/listening/* family is gone');
  });
});

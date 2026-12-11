'use strict';

// The in-app Ollama
// setup route (`POST /api/memda/provider/ollama-setup`, SSE) is the caller that decides whether the
// `curl | sh` install step may run. It must read the request body's `confirmCommand` and hand it to
// installOllama, and it must surface a refusal as an SSE event carrying both `code` and `command`
// so the UI can show the exact command and ask before anything is downloaded or executed.
//
// These tests drive the real route with `../llm/ollama-setup` and `../llm/provider-detector`
// replaced by recording stubs, so no installer, curl or shell ever runs.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');

const { handleProviderApi } = require('../http/provider-api');

const OLLAMA_SETUP = require.resolve('../llm/ollama-setup');
const PROVIDER_DETECTOR = require.resolve('../llm/provider-detector');
const PROVIDER_AVAILABILITY = require.resolve('../llm/provider-availability');

const INSTALL_COMMAND = 'curl -fsSL https://ollama.com/install.sh | sh';
// Spelled in two parts: a single literal carrying the provider API prefix is what
// tools/layout-literal-lint.js reads as a repository path.
const MEMDA_BASE = '/api/memda';
const URL_PATH = MEMDA_BASE + '/provider/ollama-setup';

// ── fakes ────────────────────────────────────────────────────────────────

function fakeRequest(bodyText) {
  const req = Readable.from([Buffer.from(bodyText, 'utf8')]);
  req.method = 'POST';
  return req;
}

class FakeResponse extends EventEmitter {
  constructor() {
    super();
    this.statusCode = 0;
    this.headers = null;
    this.writable = true;
    this.writableEnded = false;
    this.destroyed = false;
    this.chunks = [];
    this.done = new Promise((resolve) => { this._resolveDone = resolve; });
  }
  writeHead(statusCode, headers) { this.statusCode = statusCode; this.headers = headers; }
  write(chunk) { this.chunks.push(String(chunk)); return true; }
  end(chunk) {
    if (chunk) this.chunks.push(String(chunk));
    this.writableEnded = true;
    this.writable = false;
    this._resolveDone();
  }
  get body() { return this.chunks.join(''); }
  events() {
    const out = [];
    for (const line of this.body.split('\n')) {
      if (line.indexOf('data: ') !== 0) continue;
      try { out.push(JSON.parse(line.slice(6))); } catch { /* non-JSON frame — not an event */ }
    }
    return out;
  }
}

// Stub a module by resolved path, restoring the previous cache entry afterwards.
function stubModule(resolved, exports) {
  const previous = require.cache[resolved];
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
  return () => {
    if (previous) require.cache[resolved] = previous;
    else delete require.cache[resolved];
  };
}

// installOllama's contract, reproduced with a recorder: refuse (code + command) unless the caller
// confirms the exact command; the route never gets past installOllama in the refusal cases.
function installOllamaStub(calls) {
  return async (emitProgress, options = {}) => {
    calls.push({ emitProgress, options });
    if (options.confirmCommand !== INSTALL_COMMAND) {
      const refusal = new Error(`Installing Ollama requires confirming this exact command: ${INSTALL_COMMAND}`);
      refusal.code = 'install_confirm_required';
      refusal.command = INSTALL_COMMAND;
      throw refusal;
    }
    if (emitProgress) emitProgress({ step: 'install', status: 'running', message: 'Installing Ollama...' });
    return { ok: true };
  };
}

async function runRoute(bodyText) {
  const res = new FakeResponse();
  handleProviderApi(fakeRequest(bodyText), res, new URL(`http://localhost${URL_PATH}`), {
    brain: {},
    readBrain: async () => [],
    writeBrain: async () => {},
    chooseDetectedProviderInstanceFromQueryService: async () => null,
    SETUP_PROVIDER_NAMES: {},
  });
  await res.done;
  return res;
}

// ── suite ────────────────────────────────────────────────────────────────

describe('POST ' + URL_PATH + ' passes the confirmation through', () => {
  let restoreOllama;
  let restoreDetector;
  let restoreAvailability;
  let calls;

  before(() => {
    calls = [];
    restoreOllama = stubModule(OLLAMA_SETUP, {
      installOllama: installOllamaStub(calls),
      startOllamaServer: async () => { throw new Error('startOllamaServer must not run in this test'); },
      pullModel: async () => { throw new Error('pullModel must not run in this test'); },
      ensureOllamaEmbeddingModel: async () => { throw new Error('ensureOllamaEmbeddingModel must not run in this test'); },
      registerOllamaProvider: () => { throw new Error('registerOllamaProvider must not run in this test'); },
    });
    restoreDetector = stubModule(PROVIDER_DETECTOR, {
      // Not installed → the route asks installOllama (the gated step). Already running, and no
      // recommended model → the route stops right after install, before pull/embeddings.
      detectOllamaStatus: async () => ({ installed: false, running: true, models: [] }),
      recommendOllamaModel: async () => null,
    });
    restoreAvailability = stubModule(PROVIDER_AVAILABILITY, {
      default: { registerProvider() {}, recordSuccess() {} },
    });
  });

  after(() => {
    restoreOllama();
    restoreDetector();
    restoreAvailability();
  });

  it('reads the JSON body before the stream and refuses with code + command when nothing is confirmed', async () => {
    calls.length = 0;
    const res = await runRoute(JSON.stringify({}));

    assert.equal(res.statusCode, 200, 'the SSE stream still opens (the refusal is an event)');
    assert.equal(res.headers['Content-Type'], 'text/event-stream');
    assert.equal(calls.length, 1, 'installOllama is called exactly once');
    assert.deepEqual(calls[0].options, { confirmCommand: '' }, 'no confirmation is forwarded as an empty string');

    const events = res.events();
    const refused = events.find((e) => e.code === 'install_confirm_required');
    assert.ok(refused, `the refusal event must carry the code: ${JSON.stringify(events)}`);
    assert.equal(refused.status, 'failed');
    assert.equal(refused.command, INSTALL_COMMAND, 'the refusal carries the exact command for the UI');
    assert.ok(refused.message.includes(INSTALL_COMMAND), 'the message names the command too');
  });

  it('treats a missing body as no confirmation (never an accidental install)', async () => {
    calls.length = 0;
    const res = await runRoute('');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.confirmCommand, '');
    assert.ok(res.events().some((e) => e.code === 'install_confirm_required'));
  });

  it('refuses a wrong confirmation rather than passing it to the installer', async () => {
    calls.length = 0;
    const res = await runRoute(JSON.stringify({ confirmCommand: 'brew install ollama' }));
    assert.equal(calls[0].options.confirmCommand, 'brew install ollama');
    assert.ok(res.events().some((e) => e.code === 'install_confirm_required'));
  });

  it('forwards the exact confirmed command and does not emit a refusal', async () => {
    calls.length = 0;
    const res = await runRoute(JSON.stringify({ confirmCommand: INSTALL_COMMAND }));

    assert.deepEqual(calls[0].options, { confirmCommand: INSTALL_COMMAND });
    assert.equal(res.events().some((e) => e.code === 'install_confirm_required'), false);
    assert.ok(res.events().some((e) => e.step === 'install' && e.status === 'running'), 'the install step is announced');
  });

  it('bounds the body read: an oversized payload is not buffered into a confirmation', async () => {
    calls.length = 0;
    const res = await runRoute(JSON.stringify({ confirmCommand: INSTALL_COMMAND, pad: 'x'.repeat(70 * 1024) }));

    assert.equal(res.statusCode, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.confirmCommand, '', 'an over-limit body can never become the confirmation');
    assert.ok(res.events().some((e) => e.code === 'install_confirm_required'));
  });
});

'use strict';
//
// Regression suite for /api/memda/chat attachment passthrough.
// The API validates attachment payloads, gates them against provider
// capabilities, then forwards parsed attachment blocks to chat.chat().

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

describe('Memda chat attachment passthrough (GAP)', () => {
  let testDir;
  let brain;
  let api;
  let readDb;
  let chatModule;
  let providerAvailability;
  let originalChat;
  let originalMemdaProvider;
  let chatCalls;

  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-attach-'));
    process.env.MEMDA_DATA_DIR = testDir;

    delete require.cache[require.resolve('../brain')];
    delete require.cache[require.resolve('../api-memda')];
    delete require.cache[require.resolve('../chat')];

    brain = require('../brain');
    try { brain.closeDb(); } catch {}
    brain.initDb(path.join(testDir, 'test-brain.db'));
    originalMemdaProvider = process.env.MEMDA_PROVIDER;
    process.env.MEMDA_PROVIDER = 'anthropic';

    const Database = require('better-sqlite3');
    readDb = new Database(path.join(testDir, 'test-brain.db'), { readonly: true });

    api = require('../api-memda');
    api._setReadDb(readDb);
    api._setBrain(brain);

    chatModule = require('../chat');
    providerAvailability = require('../llm/provider-availability').default;
    providerAvailability.clear();
    providerAvailability.registerProvider({ providerId: 'anthropic-test', providerType: 'anthropic' });
    providerAvailability.recordSuccess('anthropic-test');
    originalChat = chatModule.chat;
    chatCalls = [];
    // Spy: capture every (message, opts) the API forwards into chat.chat()
    // and return a canned reply so we don't hit a real LLM.
    chatModule.chat = async function spyChat(message, opts) {
      chatCalls.push({ message, opts });
      return { reply: 'spy-reply', model: 'spy-model', toolCalls: [] };
    };
  });

  after(() => {
    if (chatModule && originalChat) chatModule.chat = originalChat;
    if (providerAvailability) providerAvailability.clear();
    if (readDb) { try { readDb.close(); } catch {} }
    try { brain.closeDb(); } catch {}
    if (originalMemdaProvider == null) delete process.env.MEMDA_PROVIDER;
    else process.env.MEMDA_PROVIDER = originalMemdaProvider;
    delete process.env.MEMDA_DATA_DIR;
    if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
  });

  // Mirrors the JSON-POST helper the other memda HTTP integration tests use —
  // drives a JSON POST through handleMemdaApi and resolves with the response.
  // (Its original home, listening-api.test.js, was deleted with the Listening
  // product.)
  function jsonPost(urlPath, body) {
    return new Promise((resolve) => {
      const url = new URL('http://localhost' + urlPath);
      const chunks = body ? [Buffer.from(JSON.stringify(body))] : [];
      let dataHandler, endHandler;
      const req = {
        method: 'POST',
        url: url.pathname + url.search,
        headers: { 'content-type': 'application/json' },
        on(event, handler) {
          if (event === 'data') dataHandler = handler;
          if (event === 'end') endHandler = handler;
          return req;
        },
        destroy() {},
      };
      let status, raw = '';
      const res = {
        writeHead(s) { status = s; },
        end(d) {
          raw = d || '';
          try { resolve({ status, body: JSON.parse(raw) }); }
          catch { resolve({ status, body: raw }); }
        },
      };
      const handled = api.handleMemdaApi(req, res, url);
      if (!handled) { resolve({ status: 404, body: { error: 'not handled' } }); return; }
      setImmediate(() => {
        for (const c of chunks) if (dataHandler) dataHandler(c);
        if (endHandler) endHandler();
      });
    });
  }

  // Tiny valid PNG (1×1 red pixel) as a data URL. Real frontend posts
  // base64-encoded data URLs the same shape.
  const TINY_PNG_DATA_URL =
    'data:image/png;base64,' +
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';

  it('forwards a single image attachment to chat.chat() in opts.attachments', async () => {
    chatCalls.length = 0;
    const resp = await jsonPost('/api/memda/chat', {
      message: 'what is in this picture?',
      channel: 'ctm',
      session_id: 'gap-test-1',
      attachments: [
        { type: 'image', name: 'red-pixel.png', data: TINY_PNG_DATA_URL },
      ],
    });
    assert.equal(resp.status, 200, `expected 200, got ${resp.status}: ${JSON.stringify(resp.body)}`);
    assert.equal(chatCalls.length, 1, 'chat.chat() should be called exactly once');
    const opts = chatCalls[0].opts;
    assert.ok(Array.isArray(opts.attachments), 'opts.attachments should be a forwarded array');
    assert.equal(opts.attachments.length, 1);
    assert.equal(opts.attachments[0].type, 'image');
    assert.equal(opts.attachments[0].name, 'red-pixel.png');
    // After validation, the API forwards parsed shapes (mediaType + base64),
    // not the raw data URL. The original data URL gets unwrapped at the
    // chat-api layer before passing to chat.chat().
    assert.equal(opts.attachments[0].mediaType, 'image/png');
    assert.ok(opts.attachments[0].base64 && opts.attachments[0].base64.length > 0);
  });

  it('forwards multiple image attachments preserving order', async () => {
    chatCalls.length = 0;
    await jsonPost('/api/memda/chat', {
      message: 'compare these',
      channel: 'ctm',
      session_id: 'gap-test-multi',
      attachments: [
        { type: 'image', name: 'a.png', data: TINY_PNG_DATA_URL },
        { type: 'image', name: 'b.png', data: TINY_PNG_DATA_URL },
      ],
    });
    const opts = chatCalls[0]?.opts || {};
    assert.equal((opts.attachments || []).length, 2);
    assert.equal(opts.attachments[0].name, 'a.png');
    assert.equal(opts.attachments[1].name, 'b.png');
  });

  it('rejects attachment types other than image/pdf/audio at validation time', async () => {
    chatCalls.length = 0;
    const resp = await jsonPost('/api/memda/chat', {
      message: 'see file',
      channel: 'ctm',
      session_id: 'gap-test-bad-type',
      attachments: [{ type: 'video', name: 'clip.mp4', data: 'data:video/mp4;base64,AAAA' }],
    });
    // Validator returns UNSUPPORTED_MEDIA_TYPE → 415. The video must NOT
    // reach chat.chat() — Anthropic vision API would reject it with a
    // worse error.
    assert.ok(resp.status === 400 || resp.status === 415,
      `expected 4xx for unsupported type, got ${resp.status}`);
    assert.equal(chatCalls.length, 0, 'chat.chat should not be invoked for invalid type');
  });

  it('rejects oversized image attachments (> 5MB binary)', async () => {
    // Per-image cap is 5MB binary = 5 * 1024 * 1024 = 5,242,880 bytes.
    // Use 7.5MB of base64 ('A' chars) which decodes to ~5.625MB binary —
    // safely over the cap.
    chatCalls.length = 0;
    const huge = 'data:image/png;base64,' + 'A'.repeat(7_500_000);
    const resp = await jsonPost('/api/memda/chat', {
      message: 'big',
      channel: 'ctm',
      session_id: 'gap-test-huge',
      attachments: [{ type: 'image', name: 'huge.png', data: huge }],
    });
    assert.ok(resp.status === 400 || resp.status === 413,
      `expected 4xx for oversized image, got ${resp.status}: ${JSON.stringify(resp.body)}`);
    assert.equal(chatCalls.length, 0, 'chat.chat should not be invoked for oversized attachment');
  });

  it('audio attachments reach the capability gate instead of validator rejection', async () => {
    // Audio attachments are accepted at the validator. Whether they
    // reach chat.chat() depends on the capability resolver:
    //   - active provider is OpenAI / Gemini → 200, opts.attachments has audio
    //   - active provider is Anthropic with audio-capable alternatives →
    //     412 MODEL_CAPABILITY_MISSING + alternatives
    //   - no audio-capable provider configured → 415 NO_CAPABLE_PROVIDER
    // This suite registers only Anthropic as the active provider, so the
    // deterministic outcome here is 415. The broader assertion remains
    // tolerant to keep the test valid if the harness adds an audio-capable
    // provider later.
    chatCalls.length = 0;
    const resp = await jsonPost('/api/memda/chat', {
      message: 'transcribe this',
      channel: 'ctm',
      session_id: 'gap-test-audio',
      attachments: [{
        type: 'audio',
        name: 'note.mp3',
        data: 'data:audio/mp3;base64,AAAA',
      }],
    });
    // Possible 200/412/415 outcomes:
    //   200 — current provider supports audio → passed through
    //   412 — current provider lacks audio AND alternatives exist
    //   415 — no audio-capable provider configured (the hermetic test
    //         runner deletes API keys, so providerAvailability has no
    //         registered audio-capable providers)
    // The test pins the structural change: audio is no longer rejected
    // by the validator at 400 UNSUPPORTED_MEDIA_TYPE — it now reaches
    // the capability gate.
    assert.ok(
      resp.status === 200 || resp.status === 412 || resp.status === 415,
      `audio should be accepted (200), gated (412), or rejected for missing provider (415), got ${resp.status}`
    );
    if (resp.status === 415) {
      assert.equal(resp.body.code, 'NO_CAPABLE_PROVIDER',
        'when no provider supports audio, the error code must be NO_CAPABLE_PROVIDER (not UNSUPPORTED_MEDIA_TYPE)');
    }
    if (resp.status === 200) {
      const opts = chatCalls[0]?.opts || {};
      const types = (opts.attachments || []).map(a => a.type);
      assert.ok(types.includes('audio'), 'audio should reach chat.chat as opts.attachments');
    }
  });

  // The pre-fix canary that pinned the silent-drop bug has become a
  // regular regression suite for image+pdf+audio attachments.
});

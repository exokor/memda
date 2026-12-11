'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { BrowserUseAdapter, MAX_CREDENTIALLESS_STATIC_REQUESTS } = require('../lib/browser-use-adapter');

function requestFixture({ url, resourceType = 'stylesheet', method = 'GET', headers = {}, frame = {} } = {}) {
  const calls = [];
  return {
    calls,
    url: () => url,
    resourceType: () => resourceType,
    method: () => method,
    headers: () => ({ ...headers }),
    isNavigationRequest: () => resourceType === 'document',
    frame: () => frame,
    continue: async (overrides) => { calls.push(['continue', overrides]); },
    abort: async (reason) => { calls.push(['abort', reason]); },
  };
}

async function installFence() {
  let listener;
  const mainFrame = {};
  const page = {
    setRequestInterception: async () => {},
    on(name, callback) { if (name === 'request') listener = callback; },
    mainFrame: () => mainFrame,
  };
  const adapter = new BrowserUseAdapter({ logger: { warn() {} } });
  const handle = { page, allowedOrigins: new Set(['https://docs.example.test']), blockedOrigin: '' };
  await adapter._installRequestFence(handle);
  return { listener, handle };
}

test('request fence admits only bounded credentialless cross-origin static resources', async () => {
  const { listener, handle } = await installFence();
  const stylesheet = requestFixture({
    url: 'https://cdn.example.test/app.css',
    headers: { cookie: 'session=secret', authorization: 'Bearer secret', accept: 'text/css', referer: 'https://docs.example.test/' },
  });
  await listener(stylesheet);
  assert.equal(stylesheet.calls[0][0], 'continue');
  assert.deepEqual(stylesheet.calls[0][1].headers, { accept: 'text/css', referer: 'https://docs.example.test/' });

  for (const resourceType of ['document', 'script', 'xhr', 'fetch', 'websocket', 'eventsource']) {
    const dynamic = requestFixture({ url: 'https://cdn.example.test/resource', resourceType });
    await listener(dynamic);
    assert.deepEqual(dynamic.calls, [['abort', 'blockedbyclient']], `${resourceType} must remain blocked`);
  }

  for (let index = 1; index < MAX_CREDENTIALLESS_STATIC_REQUESTS; index += 1) {
    await listener(requestFixture({ url: `https://cdn.example.test/static-${index}.png`, resourceType: 'image' }));
  }
  const overLimit = requestFixture({ url: 'https://cdn.example.test/over-limit.woff2', resourceType: 'font' });
  await listener(overLimit);
  assert.deepEqual(overLimit.calls, [['abort', 'blockedbyclient']]);

  const document = requestFixture({ url: 'https://docs.example.test/next', resourceType: 'document',
    frame: handle.page.mainFrame() });
  await listener(document);
  const nextDocumentStatic = requestFixture({ url: 'https://cdn.example.test/next.css' });
  await listener(nextDocumentStatic);
  assert.equal(nextDocumentStatic.calls[0][0], 'continue', 'a fresh same-origin document gets a fresh bounded budget');
});

test('screenshots are privacy-suppressed because same-document mutation cannot be loader-fenced', async () => {
  const adapter = new BrowserUseAdapter({ logger: { warn() {} } });
  adapter._documentGeneration = async () => 'frame:loader';
  let screenshotCalls = 0;
  const handle = {
    disconnected: false,
    blockedOrigin: '',
    browser: { connected: true },
    page: {
      isClosed: () => false,
      url: () => 'https://docs.example.test/safe',
      evaluate: async () => ({ snapshot: {
        title: 'Safe before mutation', facts: [{ kind: 'text', text: 'public' }],
        hasSensitiveControls: false, hasEnteredValues: false, inspectionIncomplete: false,
      }, elements: [] }),
      screenshot: async () => { screenshotCalls += 1; return Buffer.from('could-contain-late-secret'); },
    },
  };
  const observed = await adapter.observe(handle, { allowedOrigin: 'https://docs.example.test', screenshot: true });
  assert.deepEqual(observed.screenshot, { captured: false, reason: 'same_document_privacy_unprovable' });
  assert.equal(screenshotCalls, 0);
});

'use strict';

// A rendering spec for
// the Memda chat provider banner. /api/memda/provider/status now carries routesEligible; when it
// is false (every configured route skipped by health policy) the existing "none are available"
// banner and its Open Setup button show, even though anyAvailable is true and setupAction is
// 'ready' — the case that used to render no banner at all.
//
// The shipped renderProviderBanner / checkProviderStatus are lifted from the client source and run
// in a vm against a minimal document, so the assertion is on the HTML the real function writes.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice.js');

const SOURCE = readLogicalSource(path.join(__dirname, '..', 'public', 'js', 'memda', 'parts', '01-functions.js'));

function fakeDocument() {
  const container = { inserted: [], insertAdjacentHTML(where, html) { this.inserted.push({ where, html }); } };
  return {
    container,
    getElementById: () => null,
    querySelector: (selector) => (selector === '.memda-chat-container' ? container : null),
  };
}

function renderBanner(status) {
  const document = fakeDocument();
  const S = {
    _providerStatus: status,
    currentView: 'chat',
    esc: (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
  };
  const context = vm.createContext({ document, S, _rerenderChatPane() {} });
  vm.runInContext(`${extractFunctionSource(SOURCE, 'renderProviderBanner').text}\nrenderProviderBanner();`, context);
  return document.container.inserted.map((entry) => entry.html).join('');
}

const READY = { configured: true, anyAvailable: true, setupAction: 'ready', detected: [] };

test('routesEligible === false shows the none-available banner with Open Setup', () => {
  const html = renderBanner({ ...READY, routesEligible: false });
  assert.match(html, /id="memda-provider-banner"/);
  assert.match(html, /AI providers are configured, but none are available right now\./);
  assert.match(html, /<button class="memda-btn primary" onclick="navTo\('setup'\)">Open Setup<\/button>/);
});

test('routesEligible true (or absent, an older Memda) with setupAction ready renders no banner', () => {
  assert.equal(renderBanner({ ...READY, routesEligible: true }), '');
  assert.equal(renderBanner({ ...READY }), '');
});

test('anyAvailable === false still renders the same banner (unchanged)', () => {
  const html = renderBanner({ configured: true, anyAvailable: false, setupAction: 'configure', routesEligible: true });
  assert.match(html, /none are available right now/);
  assert.match(html, />Open Setup</);
});

test('checkProviderStatus remembers the provider issue when routesEligible is false', async () => {
  const remembered = [];
  const S = {
    _providerPollActive: false,
    api: async () => ({ ...READY, routesEligible: false, providers: [] }),
    currentView: 'other',
  };
  const context = vm.createContext({
    S,
    _rememberProviderIssue: (issue) => remembered.push(issue),
    _rerenderChatPane() {},
    renderProviderBanner() {},
    setTimeout() {},
    clearTimeout() {},
  });
  vm.runInContext(`${extractFunctionSource(SOURCE, 'checkProviderStatus').text}\nthis.checkProviderStatus = checkProviderStatus;`, context);
  context.checkProviderStatus(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(remembered.length, 1);
  assert.equal(remembered[0].type, 'provider_unavailable_local');
  assert.equal(remembered[0].actionUrl, '/setup.html');
});

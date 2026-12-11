'use strict';

// The Full Disk Access banner's "Don't show again" is keyed per TCC
// identity fingerprint (`ctm_fda_banner_dismissed_v2:<fp>`), never the old identity-blind v1 key.
//
// Why: macOS charges an FDA grant to the responsible process's code identity. A "Don't show again"
// clicked under one identity (e.g. a bare `node` exec) used to silence the banner for EVERY later
// identity too — including the Memda.app identity the owner actually has to grant after a rebuild.
// Keying the dismissal by
// the service identity fingerprint from /api/capabilities fixes that; a v1 key is no longer read.
//
// The banner functions are lifted out of the REAL public/index.html by name (extractFunctionSource)
// and run in a vm over a minimal DOM stub, so a later edit elsewhere in the 40k-line client cannot
// silently shift them out from under the test. Pattern: tests/fda-banner-target.test.js.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const PROJECT_ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'index.html'), 'utf8');

// The same function set tests/fda-banner-target.test.js extracts: every reachable member of the
// FDA banner block. `_fdaBannerDismissedKey` lives in the module-state slice below, so it is
// defined by BANNER_SOURCE without being listed here. `_fdaBannerKey` is a top-level
// function `_applyFdaBannerState` calls, so it must be lifted out too.
const BANNER_FUNCTIONS = [
  '_escFda', '_fdaBannerTargets', '_fdaBannerMessage', '_applyFdaBannerState', '_fdaBannerKey',
  '_fetchFdaState', 'checkFdaCapability', 'refreshFdaBanner', 'showFdaBanner', 'hideFdaBanner',
  'grantFdaAccess',
];

// Sliced between the module-state declaration and the first function of the block — this range now
// also carries `_fdaBannerDismissedKey`, the per-identity key builder.
function bannerModuleState() {
  const start = HTML.indexOf('let _fdaCapabilityChecked');
  const end = HTML.indexOf('async function _fetchFdaState');
  assert.ok(start >= 0 && end > start, 'the FDA banner module state must stay between its markers');
  return HTML.slice(start, end);
}

const BANNER_SOURCE = [
  bannerModuleState(),
  ...BANNER_FUNCTIONS.map((name) => extractFunctionSource(HTML, name, { kind: 'function' }).text),
  `this.__fda = { ${BANNER_FUNCTIONS.join(', ')} };`,
].join('\n');

// ---- minimal DOM (only what the dismissal path touches) -----------------------------------

const TAG_RE = /<([a-zA-Z][\w-]*)\b([^>]*)>/g;

function parseTags(html) {
  const found = [];
  TAG_RE.lastIndex = 0;
  let match;
  while ((match = TAG_RE.exec(html))) {
    const name = match[1].toLowerCase();
    if (name === 'br') continue;
    const attrs = match[2] || '';
    const classes = /\bclass="([^"]*)"/.exec(attrs);
    const id = /\bid="([^"]*)"/.exec(attrs);
    const close = html.indexOf(`</${name}>`, TAG_RE.lastIndex);
    found.push({
      name,
      classes: classes ? classes[1].split(/\s+/).filter(Boolean) : [],
      id: id ? id[1] : '',
      text: close >= 0 ? html.slice(TAG_RE.lastIndex, close) : '',
    });
  }
  return found;
}

function makeElement(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    id: '',
    className: '',
    textContent: '',
    _html: '',
    _childCache: new Map(),
    _listeners: Object.create(null),
    _parent: null,
    children: [],
    addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); },
    remove() {
      if (this._parent) {
        const index = this._parent.children.indexOf(this);
        if (index >= 0) this._parent.children.splice(index, 1);
      }
    },
    click() { return Promise.all((this._listeners.click || []).map((fn) => fn())); },
    querySelector(selector) {
      assert.ok(selector.startsWith('.'), `stub querySelector only supports class selectors, got ${selector}`);
      if (!this._childCache.has(selector)) {
        const want = selector.slice(1);
        const hit = parseTags(this._html).find((tagInfo) => tagInfo.classes.includes(want));
        if (!hit) return null;
        const child = makeElement(hit.name);
        child.className = hit.classes.join(' ');
        child.id = hit.id;
        child.textContent = hit.text;
        this._childCache.set(selector, child);
      }
      return this._childCache.get(selector) || null;
    },
  };
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._html; },
    set(value) { el._html = String(value); el._childCache = new Map(); },
  });
  return el;
}

function makeDocument() {
  const body = {
    children: [],
    appendChild(el) { el._parent = body; body.children.push(el); },
  };
  return {
    body,
    createElement: (tag) => makeElement(tag),
    getElementById(id) {
      const stack = [...body.children];
      while (stack.length) {
        const el = stack.shift();
        if (el.id === id) return el;
        stack.push(...(el.children || []));
      }
      return null;
    },
  };
}

function makeHarness({ cap, storage = new Map() } = {}) {
  const fetchCalls = [];
  const document = makeDocument();
  const jsonResponse = (payload) => ({ ok: true, json: async () => payload });
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    state: { token: 'tok' },
    document,
    window: { addEventListener() {} },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => { storage.set(key, String(value)); },
    },
    fetch: async (url) => {
      fetchCalls.push({ url: String(url) });
      if (String(url).startsWith('/api/memda/gws/accounts')) return jsonResponse({ macosNative: { messages: { dbPresent: true, fullDiskAccess: true } } });
      return jsonResponse(cap);
    },
    toast: () => null,
    svcAction: () => Promise.resolve(),
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(BANNER_SOURCE, context);
  return {
    ...context.__fda, context, storage, fetchCalls, document,
    banner: () => document.getElementById('fda-capability-banner'),
  };
}

const FP_TARGET = { kind: 'app', path: '/x/Memda.app', displayName: 'Memda', exists: true };
const CAP_DENIED = {
  platform: 'darwin', fdaGranted: false, needsAttention: true, networkSessionCount: 1,
  accessDenials: [], fdaTargets: [FP_TARGET], identityFingerprint: 'fp1',
};

describe('FDA banner dismissal is keyed per identity', () => {
  test('a legacy v1 dismissal does not suppress the banner', async () => {
    const storage = new Map([['ctm_fda_banner_dismissed_v1', '1']]);
    const h = makeHarness({ cap: CAP_DENIED, storage });
    await h.checkFdaCapability();
    assert.ok(h.banner(), 'the v1 key is no longer read, so the banner must still be raised');
  });

  test('a v2 dismissal suppresses only its own fingerprint', async () => {
    const sameFp = new Map([['ctm_fda_banner_dismissed_v2:fp1', '1']]);
    const hSame = makeHarness({ cap: CAP_DENIED, storage: sameFp });
    await hSame.checkFdaCapability();
    assert.equal(hSame.banner(), null, 'the same fingerprint ⇒ suppressed');

    const otherFp = new Map([['ctm_fda_banner_dismissed_v2:fp2', '1']]);
    const hOther = makeHarness({ cap: CAP_DENIED, storage: otherFp });
    await hOther.checkFdaCapability();
    assert.ok(hOther.banner(), 'a different identity must ask again');
  });

  test('“Don’t show again” writes ctm_fda_banner_dismissed_v2:<fp> and hides', async () => {
    const h = makeHarness({ cap: CAP_DENIED });
    await h.checkFdaCapability();
    const banner = h.banner();
    assert.ok(banner, 'a denied box raises the banner');
    await banner.querySelector('.fda-banner-never').click();
    assert.equal(h.storage.get('ctm_fda_banner_dismissed_v2:fp1'), '1', 'the per-identity v2 key is written');
    assert.equal(h.storage.has('ctm_fda_banner_dismissed_v1'), false, 'the v1 key is never written');
    assert.equal(h.banner(), null, 'clicking it hides the banner');
  });

  test('a payload with no fingerprint falls back to the shared “none” key', async () => {
    const cap = { ...CAP_DENIED, identityFingerprint: null };
    const dismissed = new Map([['ctm_fda_banner_dismissed_v2:none', '1']]);
    const hDismissed = makeHarness({ cap, storage: dismissed });
    await hDismissed.checkFdaCapability();
    assert.equal(hDismissed.banner(), null, 'the none-fingerprint dismissal suppresses the banner');

    const hFresh = makeHarness({ cap });
    await hFresh.checkFdaCapability();
    const banner = hFresh.banner();
    assert.ok(banner, 'with no stored dismissal the banner is raised');
    await banner.querySelector('.fda-banner-never').click();
    assert.equal(hFresh.storage.get('ctm_fda_banner_dismissed_v2:none'), '1');
  });
});

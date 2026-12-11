'use strict';

// The Full Disk Access banner must name the EXACT exec the grant is charged to, never a fixed
// "Coding Task Manager" (on the measured box that app exists nowhere: Memda reads Messages as
// ~/.memda/notarized-node/bin/node). It re-checks on window focus and on a "Check again" click
// (no new client timer — release/ownership-registry.json keys timers by ordinal), and offers
// "Restart Memda" only on the split verdict (CTM's probe granted, Memda's Messages probe
// still denied).
//
// The banner functions are lifted out of the REAL public/index.html by name (extractFunctionSource)
// and run in a vm over a minimal DOM stub, so the wording, the in-place re-render and the
// listener cardinality cannot silently regress. Pattern: tests/stale-banner-over-choice.test.js.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
// The server-side coverage lives in this file too (the tests/ file-count ratchet is at its
// ceiling, so no new test file): the stale-grant helper is driven through the real server part with
// an injected state — no listener, no DB (its `../state` is a plain object).
const S = require('../server/state');
const capmod = require('../server/parts/50-api-capabilities');
const { getDataDir } = require('../lib/data-dir');

const PROJECT_ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'index.html'), 'utf8');

// Measured on this worktree (unchanged by the edit) with
//   grep -o 'setTimeout(' public/index.html | wc -l   -> 131
//   grep -o 'setInterval(' public/index.html | wc -l  -> 9
// A later commit then moved index.html's last inline script (one setTimeout( call) into
// public/js/index/init-01.js, so the index.html count is 130 from that commit on; a move
// out is not a new timer, and this pin still refuses any timer added to index.html.
// Hard-coded rather than recomputed with `git show` so a unit-tier test spawns no child
// process (the tier-placement lint classifies a child_process reader as e2e).
// 130 -> 129: the echo-removal change deleted the
// local-echo overlay block, which held exactly one `setTimeout(` call. A removal is not a new
// timer, so the pin moves down with it and still refuses any timer ADDED to index.html.
// 128 -> 129: the narration-stale watchdog (pinned by restore-failed-presentation-fix-round-2.test.js) added
// exactly one `setTimeout(` -- `_armNarrationStaleWatchdog`, the cover-less carrier for a
// stranded retry narration. It is a legitimate product timer, not a new polling seam: it is
// registered in release/ownership-registry.json as a recovery-timer row (capabilityId
// sessions.lifecycle, migrated toward lib/kernel/deadline-registry.js), which is exactly how this
// repo admits a client timer.
// 129 -> 128: moving that watchdog (with `_narrationStaleVerdict` / `_runStaleNarrationSelfHeal`)
// out of public/index.html into the classic script public/js/restore-narration-watchdog.js, because
// index.html was over its file-size freeze. A move out is not a new timer, so the pin RETURNS to the
// pre-watchdog value (128) and the registry row now locates the timer in the new file. The pin still
// refuses any timer ADDED to index.html (a 129th `setTimeout(` fails).
const HEAD_SET_TIMEOUT_COUNT = 128;
const HEAD_SET_INTERVAL_COUNT = 9;

// Extracted by NAME (not by line range): a later edit elsewhere in the 40k-line client cannot
// silently shift these out from under the test.
const BANNER_FUNCTIONS = [
  '_escFda', '_fdaBannerTargets', '_fdaBannerMessage', '_fdaBannerKey', '_applyFdaBannerState',
  '_fetchFdaState', 'checkFdaCapability', 'refreshFdaBanner', 'showFdaBanner', 'hideFdaBanner',
  'grantFdaAccess',
];

// The module state the functions close over (_fdaCapabilityChecked, _fdaFocusHandlerBound,
// _fdaBannerAfterGrant, _fdaBannerOpts, FDA_BANNER_DISMISSED_PREF), sliced between its own
// declaration line and the first function of the block.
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

// ---- minimal DOM --------------------------------------------------------------------------
// Only what the banner touches: createElement / getElementById / body.appendChild, and per
// element innerHTML (with a cache so a second querySelector returns the SAME node — the code
// binds its click handlers through querySelector, and the test has to click those very nodes),
// querySelector (class selectors only, parsed out of innerHTML), addEventListener, remove,
// textContent.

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
    // Async handlers (grantFdaAccess / refreshFdaBanner) are awaited by the caller.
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

// ---- harness ------------------------------------------------------------------------------

function makeHarness({ cap, messages, openFda = { ok: true, hostname: 'box' } } = {}) {
  const state = { cap, messages, openFda };
  const fetchCalls = [];
  const toasts = [];
  const svcCalls = [];
  const focusHandlers = [];
  const storage = new Map();
  const document = makeDocument();
  const jsonResponse = (payload) => ({ ok: true, json: async () => payload });
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    state: { token: 'tok' },
    document,
    window: { addEventListener: (type, fn) => { if (type === 'focus') focusHandlers.push(fn); } },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => { storage.set(key, String(value)); },
    },
    fetch: async (url, opts) => {
      fetchCalls.push({ url: String(url), opts: opts || null });
      const target = String(url);
      if (target.startsWith('/api/capabilities/open-fda')) return jsonResponse(state.openFda);
      if (target.startsWith('/api/memda/gws/accounts')) return jsonResponse({ macosNative: { messages: state.messages } });
      return jsonResponse(state.cap);
    },
    toast: (message, opts) => { toasts.push({ message: String(message), opts: opts || {} }); return null; },
    svcAction: (...args) => { svcCalls.push(args); return Promise.resolve(); },
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(BANNER_SOURCE, context);
  return {
    ...context.__fda, context, state, fetchCalls, toasts, svcCalls, focusHandlers, document, sandbox,
    banner: () => document.getElementById('fda-capability-banner'),
  };
}

// The window focus listener is fire-and-forget (it returns nothing), so settle its promise
// chain on an I/O-free macrotask boundary rather than a numeric sleep.
const flush = () => new Promise((resolve) => setImmediate(resolve));

const NODE_TARGET = {
  kind: 'binary', path: '/h/.memda/notarized-node/bin/node', displayName: 'node', exists: true,
};
const MESSAGES_DENIED = { dbPresent: true, fullDiskAccess: false, fdaTarget: NODE_TARGET };
// CTM's own probe is happy (fdaGranted true ⇒ needsAttention false); only Memda's Messages
// probe is denied — the split verdict.
const CAP_GRANTED = {
  platform: 'darwin', fdaGranted: true, needsAttention: false, networkSessionCount: 0,
  accessDenials: [], fdaTargets: [NODE_TARGET],
};
const CAP_DENIED = { ...CAP_GRANTED, fdaGranted: false };

describe('FDA banner names the real target', () => {
  test('the Messages case names messages.fdaTarget.path, adds the “node” caveat, never “Coding Task Manager”', async () => {
    const h = makeHarness({ cap: CAP_DENIED, messages: MESSAGES_DENIED });
    await h.checkFdaCapability();
    const banner = h.banner();
    assert.ok(banner, 'a denied Messages probe must raise the banner');
    assert.ok(banner.innerHTML.includes('<code>/h/.memda/notarized-node/bin/node</code>'),
      `the banner must name the exact exec: ${banner.innerHTML}`);
    assert.ok(banner.innerHTML.includes('<strong>Grant Full Disk Access once</strong> to <code>/h/.memda/notarized-node/bin/node</code> so Memda can read your Messages history.'));
    assert.ok(banner.innerHTML.includes('System Settings lists it as “node”; another “node” row does not count.'));
    assert.ok(!banner.innerHTML.includes('Coding Task Manager'),
      'the banner must never name a bundle that does not exist on the box');
  });

  test('a path containing markup is HTML-escaped', async () => {
    const target = { kind: 'binary', path: '/h/x<b>y/node', displayName: 'node', exists: true };
    const h = makeHarness({
      cap: { ...CAP_DENIED, fdaTargets: [target] },
      messages: { ...MESSAGES_DENIED, fdaTarget: target },
    });
    await h.checkFdaCapability();
    const banner = h.banner();
    assert.ok(banner.innerHTML.includes('<code>/h/x&lt;b&gt;y/node</code>'), banner.innerHTML);
    assert.ok(!banner.innerHTML.includes('<b>y/node'), 'the raw markup must never reach the banner');
  });

  test('the CTM network-volume case names every cap.fdaTargets path', async () => {
    const second = { kind: 'binary', path: '/a/bin/node', displayName: 'node', exists: true };
    const h = makeHarness({
      cap: { ...CAP_DENIED, needsAttention: true, networkSessionCount: 3, fdaTargets: [NODE_TARGET, second] },
      messages: { dbPresent: true, fullDiskAccess: true, fdaTarget: NODE_TARGET },
    });
    await h.checkFdaCapability();
    const banner = h.banner();
    assert.ok(banner.innerHTML.includes('<code>/h/.memda/notarized-node/bin/node and /a/bin/node</code>'), banner.innerHTML);
    assert.ok(banner.innerHTML.includes('CTM has 3 sessions on a network/Dropbox volume'));
    assert.ok(!banner.innerHTML.includes('Coding Task Manager'));
  });
});

describe('FDA banner re-checks in place', () => {
  test('a successful grant keeps one banner, adds Check again, toasts the hostname, and binds ONE focus listener', async () => {
    const h = makeHarness({ cap: CAP_DENIED, messages: MESSAGES_DENIED });
    await h.checkFdaCapability();
    const banner = h.banner();
    await banner.querySelector('.fda-banner-grant').click();

    assert.equal(h.banner(), banner, 'the grant must not stack a second banner');
    assert.ok(banner.querySelector('.fda-banner-check'), 'after a grant the banner offers Check again');
    assert.equal(banner.querySelector('.fda-banner-grant').textContent, 'Open Settings again');
    assert.ok(h.toasts.some((t) => t.message === 'Full Disk Access opened on box: add the highlighted file, turn it on, then click Check again.'),
      JSON.stringify(h.toasts));

    const afterFirstGrant = h.fetchCalls.length;
    await banner.querySelector('.fda-banner-grant').click(); // second attempt
    assert.equal(h.focusHandlers.length, 1, 'the focus listener is registered exactly once per page');
    assert.equal(h.fetchCalls.length, afterFirstGrant + 1, 'a second grant attempt only re-opens Settings');
  });

  test('the focus handler re-runs both GETs; when Messages turns granted the banner goes away with one toast', async () => {
    const h = makeHarness({ cap: CAP_DENIED, messages: MESSAGES_DENIED });
    await h.checkFdaCapability();
    const banner = h.banner();
    await banner.querySelector('.fda-banner-grant').click();
    const beforeFocus = h.fetchCalls.length;
    h.focusHandlers[0]();
    await flush();
    assert.equal(h.fetchCalls.length, beforeFocus + 2, 'focus re-runs /api/capabilities and the Memda accounts probe');
    assert.equal(h.banner(), banner, 'still needed ⇒ the banner stays, updated in place');

    h.state.messages = { ...MESSAGES_DENIED, fullDiskAccess: true };
    const toastsBefore = h.toasts.length;
    h.focusHandlers[0]();
    await flush();
    assert.equal(h.banner(), null, 'nothing left to fix ⇒ the banner hides');
    assert.equal(h.toasts.length, toastsBefore + 1, 'exactly one confirmation toast');
    assert.equal(h.toasts[h.toasts.length - 1].message, 'Full Disk Access granted. Memda can read Messages now.');
    assert.equal(h.toasts.filter((t) => t.message.includes('Full Disk Access granted')).length, 1);

    const afterClear = h.fetchCalls.length;
    h.focusHandlers[0]();
    await flush();
    assert.equal(h.fetchCalls.length, afterClear, 'with no banner up the focus handler does nothing');
  });

  test('“Check again” re-runs the GETs without any timer', async () => {
    const h = makeHarness({ cap: CAP_DENIED, messages: MESSAGES_DENIED });
    await h.checkFdaCapability();
    const banner = h.banner();
    await banner.querySelector('.fda-banner-grant').click();
    const before = h.fetchCalls.length;
    await banner.querySelector('.fda-banner-check').click();
    assert.equal(h.fetchCalls.length, before + 2);
    assert.equal(h.banner(), banner);
  });
});

describe('FDA split verdict', () => {
  test('Restart Memda appears only on the split verdict and restarts only on click', async () => {
    const h = makeHarness({ cap: CAP_GRANTED, messages: MESSAGES_DENIED });
    await h.checkFdaCapability();
    const banner = h.banner();
    assert.ok(banner, 'Memda still cannot read Messages ⇒ the banner is up');
    const restart = banner.querySelector('.fda-banner-restart-memda');
    assert.ok(restart, 'CTM granted + Memda denied must offer Restart Memda');
    assert.deepEqual(h.svcCalls, [], 'rendering alone must never restart a service');

    await restart.click();
    // The call site runs in the vm realm, so compare primitives rather than vm-realm objects.
    assert.deepEqual(h.svcCalls.map(([service, action, opts]) => [service, action, opts.confirmed]),
      [['memda', 'restart', true]]);
    assert.equal(h.svcCalls.length, 1, 'exactly one restart per click');
  });

  test('no restart affordance when both probes agree', async () => {
    const h = makeHarness({ cap: CAP_DENIED, messages: MESSAGES_DENIED });
    await h.checkFdaCapability();
    assert.equal(h.banner().querySelector('.fda-banner-restart-memda'), null);
    assert.deepEqual(h.svcCalls, []);
  });
});

describe('FDA banner names the stale old-path grant', () => {
  const STALE = { path: '/h/.ctm/notarized-node/bin/node', reason: 'migrated-home', target: '/h/.memda/notarized-node/bin/node' };
  const CAP_STALE = { ...CAP_DENIED, fdaStaleGrants: [STALE] };

  test('a stale grant replaces the generic caveat and names the OLD path and the live row', async () => {
    const h = makeHarness({ cap: CAP_STALE, messages: MESSAGES_DENIED });
    await h.checkFdaCapability();
    const banner = h.banner();
    assert.ok(banner, 'a denied Messages probe must still raise the banner');
    assert.ok(banner.innerHTML.includes(
      'Your earlier grant is on <code>/h/.ctm/notarized-node/bin/node</code>, which macOS treats as a different program. Turn on the “node” row that is off (or add <code>/h/.memda/notarized-node/bin/node</code>).'),
      `the banner must name the old path and the live row: ${banner.innerHTML}`);
    assert.ok(!banner.innerHTML.includes('another “node” row does not count'),
      'the generic caveat is replaced, never appended beside the specific one');
  });

  test('with no stale grant the generic “node” caveat is unchanged', async () => {
    const h = makeHarness({ cap: CAP_DENIED, messages: MESSAGES_DENIED });
    await h.checkFdaCapability();
    const banner = h.banner();
    assert.ok(banner.innerHTML.includes('System Settings lists it as “node”; another “node” row does not count.'));
    assert.ok(!banner.innerHTML.includes('Your earlier grant is on'), 'no stale sentence without a stale grant');
  });

  test('a stale path containing markup is escaped, never revealed raw', async () => {
    const h = makeHarness({
      cap: { ...CAP_DENIED, fdaStaleGrants: [{ path: '/h/.ctm/x<b>y/node', reason: 'migrated-home', target: '/h/.memda/x<b>y/node' }] },
      messages: {
        dbPresent: true, fullDiskAccess: false,
        fdaTarget: { kind: 'binary', path: '/h/.memda/x<b>y/node', displayName: 'node', exists: true },
      },
    });
    await h.checkFdaCapability();
    const banner = h.banner();
    assert.ok(banner.innerHTML.includes('<code>/h/.ctm/x&lt;b&gt;y/node</code>'), banner.innerHTML);
    assert.ok(!banner.innerHTML.includes('/h/.ctm/x<b>y/node'), 'raw markup must never reach the banner');
  });
});

describe('no new client timer', () => {
  test('the setTimeout( / setInterval( counts in public/index.html equal the pinned counts', () => {
    const count = (source, token) => (source.match(new RegExp(token.replace('(', '\\('), 'g')) || []).length;
    // release/ownership-registry.json keys client timers by ordinal (public/index.html:setTimeout#N),
    // so a new one would renumber every later row — the re-check is focus/click driven instead.
    assert.equal(count(HTML, 'setTimeout('), HEAD_SET_TIMEOUT_COUNT, 'no setTimeout( may be added');
    assert.equal(count(HTML, 'setInterval('), HEAD_SET_INTERVAL_COUNT, 'no setInterval( may be added');
    assert.ok(count(HTML, 'setTimeout(') > 0, 'the capture itself must find the file');
  });
});

// ---- stale grants ----
//
// `/api/capabilities` gains `fdaStaleGrants`: the OLD-home counterpart of each live FDA target, taken
// from the migration stamp `<home>/migrated-from.json` `"from"`. macOS keys a bare executable's FDA
// grant to its PATH, so a grant made under the old home (`~/.ctm`) no longer applies
// once the runtime moves to the new home (`~/.memda`) — the banner can then name the row that does
// not count instead of saying "another node row does not count" (a dead end; System Settings shows no
// paths).
//
// The server part is required directly (it loads in ~200 ms, binds no listener and opens no DB — its
// `../state` is a plain object). `_computeCapabilities` is driven with an injected state, and the
// stamp reader is exercised through `_fdaStaleGrantsNow`, so no real migration and no real home is
// needed. Nothing here reads a request or a client-supplied path — the only inputs are the
// running execs and the on-disk stamp.

const HOME = '/h/.memda';
const OLD_HOME = '/h/.ctm';
const LIVE_TARGET = { kind: 'binary', path: '/h/.memda/notarized-node/bin/node', displayName: 'node', exists: true };

// The minimum `S` surface `_computeCapabilities` touches, with no OS probes and no session rows.
function stubState(overrides = {}) {
  S.macCaps = {
    fullDiskAccessGranted: () => true,
    isPathOnNonLocalVolume: () => false,
    fdaGuidance: ({ targets }) => ({ targets, bundlePath: (targets[0] || {}).path || '', settingsUrl: '', hint: '' }),
  };
  S.dbModule = { listStartupTasks: () => [] };
  S.fdaTargetForExec = () => null;
  S.memdaSupervisor = { memdaExecPath: () => null };
  S._accessDenials = new Map();
  S.ACCESS_DENIAL_TTL_MS = 60000;
  Object.assign(S, overrides);
}

test('/api/capabilities fdaGranted is false when chat.db is EPERM, TCC.db absent', async () => {
  // Drive the REAL fullDiskAccessGranted through the injected macCaps seam: TCC.db does not exist
  // on Darwin 27, so only the shared registry's chat.db entry can prove the denial. The verdict must
  // reach _computeCapabilities unchanged (false, never null/true).
  const realFda = require('../lib/macos-capabilities').fullDiskAccessGranted;
  const TCC = '/h/Library/Application Support/com.apple.TCC/TCC.db';
  const CHAT = '/h/Library/Messages/chat.db';
  stubState({
    macCaps: {
      fullDiskAccessGranted: () => realFda({
        platform: 'darwin',
        probePaths: [TCC, CHAT],
        existsSync: (p) => p === CHAT,
        accessSync: () => { const e = new Error('denied'); e.code = 'EPERM'; throw e; },
      }),
      isPathOnNonLocalVolume: () => false,
      fdaGuidance: ({ targets }) => ({ targets, bundlePath: (targets[0] || {}).path || '', settingsUrl: '', hint: '' }),
    },
  });
  const cap = await capmod._computeCapabilities();
  assert.equal(cap.fdaGranted, false);
  assert.equal(cap.needsAttention, false, 'no network session and no observed denial ⇒ no nag');
});

test('_computeCapabilities includes fdaStaleGrants and it is always an array', async () => {
  stubState();
  const cap = await capmod._computeCapabilities();
  assert.ok(Array.isArray(cap.fdaStaleGrants), 'fdaStaleGrants must always be present as an array');
  assert.deepEqual(cap.fdaStaleGrants, [], 'no live target under the real home ⇒ nothing stale');
  // The other public fields are untouched (only one field is added).
  assert.ok(Object.prototype.hasOwnProperty.call(cap, 'fdaTargets'));
  assert.ok(Object.prototype.hasOwnProperty.call(cap, 'hint'));
});

test('_fdaStaleGrantsNow reads the stamp `from` and names the old-home counterpart', async () => {
  const stale = await capmod._fdaStaleGrantsNow({
    targets: [LIVE_TARGET],
    home: HOME,
    readFile: () => JSON.stringify({ schema: 1, from: OLD_HOME }),
    existsSync: (p) => p === '/h/.ctm/notarized-node/bin/node',
  });
  assert.deepEqual(stale, [{ path: '/h/.ctm/notarized-node/bin/node', reason: 'migrated-home', target: '/h/.memda/notarized-node/bin/node' }]);
});

test('an unreadable / malformed / from-less stamp yields [] and never throws', async () => {
  const readers = [
    () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
    () => '{ not json',
    () => JSON.stringify({ schema: 1 }),
    () => JSON.stringify({ from: 42 }),
    () => JSON.stringify({ from: '' }),
    () => JSON.stringify(null),
  ];
  for (const readFile of readers) {
    const out = await capmod._fdaStaleGrantsNow({ targets: [LIVE_TARGET], home: HOME, readFile, existsSync: () => true });
    assert.ok(Array.isArray(out), 'always an array');
    assert.deepEqual(out, [], `reader ${readFile} must degrade to []`);
  }
});

test('the stamp is read from <home>/migrated-from.json', async () => {
  const seen = [];
  const from = await capmod._readMigratedFrom(HOME, (p) => { seen.push(p); return JSON.stringify({ from: OLD_HOME }); });
  assert.equal(from, OLD_HOME);
  assert.deepEqual(seen, [path.join(HOME, 'migrated-from.json')]);
  assert.equal(await capmod._readMigratedFrom(HOME, () => 'nope'), '', 'unparseable JSON ⇒ no migration known');
});

test('_memdaHomeDir follows the canonical data-dir resolver (never hard-codes ".memda")', () => {
  const prev = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = '/tmp/fda-home-probe/data';
  try {
    assert.equal(capmod._memdaHomeDir(), '/tmp/fda-home-probe', 'home is dirname(data dir)');
  } finally {
    if (prev === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prev;
  }
  assert.equal(capmod._memdaHomeDir(), path.dirname(getDataDir()));
});

test('_computeCapabilities surfaces a stale grant end-to-end from a real stamp file', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fda-stale-home-'));
  const oldHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fda-old-home-'));
  try {
    const rel = path.normalize('notarized-node/bin/node');
    fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
    fs.writeFileSync(path.join(home, rel), '');
    fs.mkdirSync(path.dirname(path.join(oldHome, rel)), { recursive: true });
    fs.writeFileSync(path.join(oldHome, rel), '');
    fs.writeFileSync(path.join(home, 'migrated-from.json'), JSON.stringify({ schema: 1, from: oldHome }));

    const prev = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = path.join(home, 'data');
    try {
      const live = { kind: 'binary', path: path.join(home, rel), displayName: 'node', exists: true };
      stubState({ fdaTargetForExec: () => live, memdaSupervisor: { memdaExecPath: () => 'memda' } });
      const cap = await capmod._computeCapabilities();
      assert.deepEqual(cap.fdaStaleGrants, [{ path: path.join(oldHome, rel), reason: 'migrated-home', target: path.join(home, rel) }]);
    } finally {
      if (prev === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prev;
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(oldHome, { recursive: true, force: true });
  }
});

// ---- The capabilities payload takes its identity from the service ----
//
// With a bundle identity injected (the service resolves MEMDA_APP_BUNDLE, which launcher.c
// exports on a Memda.app box), /api/capabilities must name Memda.app — never the node exec TCC does
// not charge. `identityFingerprint` (the client key) rides the same identity; a v1 dismissal no
// longer suppresses the banner. Driven through the REAL fdaGuidance so the hint wording is pinned.

const BUNDLE_IDENTITY = {
  kind: 'bundle', clientId: 'com.memda.app', path: '/x/Memda.app', teamId: null, tier: 3, fingerprint: 'fp1',
};

async function withPermissionsService(service, fn) {
  const prev = S.permissionsService;
  S.permissionsService = service;
  try {
    return await fn();
  } finally {
    // live-data-adoption-ok: restores this test's own injected stub, never an inherited data dir.
    S.permissionsService = prev;
  }
}

// `_computeCapabilities` resolves the permissions identity ONLY on darwin (`platform === 'darwin'`
// ? _permissionsIdentity() : null — the payload is intentionally null off macOS). The
// assertions below pin that darwin payload, so they run under a stubbed darwin platform (the same
// `Object.defineProperty(process, 'platform', …)` seam tests/macos-permissions-service.test.js uses);
// on a Linux runner the gate would otherwise return null and the assertion would be meaningless.
async function withPlatform(value, fn) {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value, configurable: true });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, 'platform', desc);
  }
}

test('a bundle identity makes fdaTargets name Memda.app, and the hint never says "node"', async () => {
  const { fdaGuidance } = require('../lib/macos-capabilities');
  stubState({
    macCaps: { fullDiskAccessGranted: () => false, isPathOnNonLocalVolume: () => false, fdaGuidance },
    // A bundle identity must never reach the execPath resolution.
    fdaTargetForExec: () => { throw new Error('execPath fallthrough for a bundle identity'); },
  });
  await withPlatform('darwin', () => withPermissionsService({ identity: () => BUNDLE_IDENTITY }, async () => {
    const cap = await capmod._computeCapabilities();
    assert.deepEqual(cap.fdaTargets, [{ kind: 'app', path: '/x/Memda.app', displayName: 'Memda', exists: true }]);
    assert.equal(cap.identityFingerprint, 'fp1');
    assert.ok(cap.hint.includes('/x/Memda.app'), cap.hint);
    assert.ok(!cap.hint.includes('node'), `the hint must not name node for an app target: ${cap.hint}`);
    assert.ok(cap.hint.includes('click +') && cap.hint.includes('drag-and-drop no longer works'), cap.hint);
  }));
});

test('without a bundle identity the payload is unchanged (exec-path targets, no fingerprint key leak)', async () => {
  stubState();
  await withPlatform('darwin', () => withPermissionsService({ identity: () => ({ kind: 'path', path: '/h/.memda/notarized-node/bin/node', fingerprint: 'fpX' }) }, async () => {
    const cap = await capmod._computeCapabilities();
    // stubState's fdaTargetForExec returns null ⇒ the exec-path loop yields nothing (today's output).
    assert.deepEqual(cap.fdaTargets, []);
    assert.ok(Object.prototype.hasOwnProperty.call(cap, 'accessDenials'), 'accessDenials stays for client compatibility');
    assert.equal(cap.identityFingerprint, 'fpX');
  }));
});

test('a permissions service whose identity() throws degrades to the exec-path targets, never throws', async () => {
  stubState({
    macCaps: { fullDiskAccessGranted: () => false, isPathOnNonLocalVolume: () => false, fdaGuidance: ({ targets }) => ({ targets, bundlePath: '', settingsUrl: '', hint: '' }) },
  });
  await withPermissionsService({ identity: () => { throw new Error('boom'); } }, async () => {
    const cap = await capmod._computeCapabilities();
    assert.deepEqual(cap.fdaTargets, []);
    assert.equal(cap.identityFingerprint, null);
  });
});

test('a missing permissions service yields a null fingerprint and does not throw', async () => {
  stubState({
    macCaps: { fullDiskAccessGranted: () => false, isPathOnNonLocalVolume: () => false, fdaGuidance: ({ targets }) => ({ targets, bundlePath: '', settingsUrl: '', hint: '' }) },
  });
  const prev = S.permissionsService;
  delete S.permissionsService;
  try {
    const cap = await capmod._computeCapabilities();
    assert.equal(cap.identityFingerprint, null);
    assert.deepEqual(cap.fdaTargets, []);
  } finally {
    // live-data-adoption-ok: restores this test's own injected stub (see withPermissionsService).
    S.permissionsService = prev;
  }
});

test('the dead access-denial recorder is gone from the server part', () => {
  // Built at runtime so this test file itself never contains the literal `grep -rn` would hunt for.
  const deadName = ['_record', 'AccessDenial'].join('');
  const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '50-api-capabilities.js'), 'utf8');
  assert.ok(!source.includes(deadName), 'the deleted recorder must not be referenced anywhere');
});

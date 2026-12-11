'use strict';

// Terminal clean copy warms the reply cache ONLY for the viewed session.
//
// The defect: at sessions-list render / reconnect, `createTerminal` installs clean copy for EVERY
// warm-live session, and `installTerminalCleanCopy` warmed the reply cache unconditionally -- one
// `_fetchConversationPage({ fresh: true })` per session (123 reads in ~5 s with 123 sessions), which
// fills Chrome's 6-connection pool and starves the identity check. The fix gates the install warm on
// the VIEWED session (`root.CTMViewedSessionId`) and adds `terminalWarmReplySource`, which
// `activateTab` calls when a session becomes viewed.
//
// Every test below loads the SHIPPING wire in a classic-script sandbox with a COUNTING
// `_fetchConversationPage` stub (the observation point) and no DOM. The one meta-check (run the
// body against the unmodified wire) is recorded in the report, not encoded here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CleanCopy = require('../public/js/terminal/clean-copy.js');

const WIRE_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'clean-copy-wire.js'), 'utf8');
const INDEX_HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

// The conversation-page v4 shape `_fetchConversationPage` resolves: one `answer` entry carrying the
// reply's own text (lib/conversation-page-v4.js), enough to fill the cache with one reply.
function pageWithReply(key, text) {
  return {
    contractVersion: 4,
    status: 'ok',
    turns: [{ turnId: 'turn-1', entries: [{ kind: 'answer', stableKeys: [key], text }] }],
  };
}

// A classic-script sandbox: the globals the wire reads, the viewed-session global the gate reads, and
// a counting fetch stub. `document`/`marked`/`DOMPurify` stay absent -- the wire already guards them.
function loadCopyWire(extra) {
  const ctx = {
    console,
    TerminalCleanCopy: CleanCopy,
    CtmClientPlatform: { copyText: () => Promise.resolve({ ok: true }) },
    showToast: () => {},
    localStorage: { value: '1', getItem() { return this.value; }, setItem(_k, v) { this.value = String(v); } },
    fetchCalls: [],
    _fetchConversationPage(sessionId, opts) {
      ctx.fetchCalls.push({ sessionId: String(sessionId), fresh: !!(opts && opts.fresh) });
      return Promise.resolve(pageWithReply('k-' + sessionId, 'reply for ' + sessionId));
    },
  };
  Object.assign(ctx, extra || {});
  vm.createContext(ctx);
  vm.runInContext(WIRE_SRC, ctx, { filename: 'clean-copy-wire.js' });
  return ctx;
}

function fakeContainer() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    removeEventListener(type, fn) { const list = listeners.get(type) || []; const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1); },
  };
}

// The install and the warm gate only need a truthy term/container; neither reads the buffer here.
function fakeTerm() {
  return {
    cols: 80,
    buffer: { active: { cols: 80, getLine: () => null } },
    onSelectionChange: () => ({ dispose() {} }),
  };
}

const install = (wire, id) => wire.installTerminalCleanCopy(fakeTerm(), fakeContainer(), id);

// ------------------------------------------------------------------------------------------------
// The install warm is gated on the VIEWED session
// ------------------------------------------------------------------------------------------------

test('50 installs with CTMViewedSessionId = s7 warm exactly one session -- s7, fresh', () => {
  const wire = loadCopyWire({ CTMViewedSessionId: 's7' });
  for (let i = 0; i < 50; i++) install(wire, 's' + i);
  assert.equal(wire.fetchCalls.length, 1, `exactly one warm read across 50 installs, got ${wire.fetchCalls.length}`);
  assert.deepEqual(wire.fetchCalls[0], { sessionId: 's7', fresh: true });
});

test('50 installs with no viewed session warm nothing', () => {
  for (const viewed of ['', undefined, null]) {
    const wire = loadCopyWire({ CTMViewedSessionId: viewed });
    for (let i = 0; i < 50; i++) install(wire, 's' + i);
    assert.equal(wire.fetchCalls.length, 0, `CTMViewedSessionId=${JSON.stringify(viewed)}: no warm read at install`);
  }
});

test('a non-viewed session is never warmed by its install, even ordered after the viewed one', () => {
  const wire = loadCopyWire({ CTMViewedSessionId: 's7' });
  for (const id of ['s0', 's3', 's49']) install(wire, id);
  install(wire, 's7');
  assert.equal(wire.fetchCalls.length, 1);
  assert.equal(wire.fetchCalls[0].sessionId, 's7', 'only the viewed session is warmed');
});

// ------------------------------------------------------------------------------------------------
// terminalWarmReplySource -- single-flight, TTL, and the no-op cases
// ------------------------------------------------------------------------------------------------

test('terminalWarmReplySource warms once, single-flights while in flight, and honours the TTL', async () => {
  const wire = loadCopyWire({ CTMViewedSessionId: '' });
  install(wire, 's3');
  assert.equal(wire.fetchCalls.length, 0, 'install with no viewed session warms nothing');

  const p1 = wire.terminalWarmReplySource('s3');
  assert.equal(typeof p1.then, 'function', 'returns the single-flight refresh promise');
  assert.equal(wire.fetchCalls.length, 1);

  const p2 = wire.terminalWarmReplySource('s3');
  assert.equal(wire.fetchCalls.length, 1, 'a second call while in flight adds no fetch (single-flight)');

  await p1;
  await p2;
  assert.equal(wire.fetchCalls.length, 1, 'the fill itself is the only read');

  const p3 = wire.terminalWarmReplySource('s3');
  assert.equal(p3, null, 'a cache filled within the TTL needs no warm');
  assert.equal(wire.fetchCalls.length, 1);
});

test('terminalWarmReplySource returns null for an uninstalled/empty id, and never throws', () => {
  const wire = loadCopyWire({ CTMViewedSessionId: '' });
  install(wire, 's3');
  assert.equal(wire.terminalWarmReplySource('never-installed'), null, 'an uninstalled id returns null');
  assert.equal(wire.terminalWarmReplySource(''), null, 'an empty id returns null');
  assert.equal(wire.terminalWarmReplySource(undefined), null, 'a missing id returns null');
  assert.equal(wire.terminalWarmReplySource(null), null, 'a null id returns null');
  assert.equal(wire.fetchCalls.length, 0, 'none of the no-op calls fetched');
  assert.doesNotThrow(() => wire.terminalWarmReplySource('never-installed'));
});

test('terminalWarmReplySource is a no-op with clean copy disabled', () => {
  const wire = loadCopyWire({ CTMViewedSessionId: '' });
  wire.localStorage.value = '0';
  install(wire, 's3');
  assert.equal(wire.terminalWarmReplySource('s3'), null, 'pref OFF: nothing to warm');
  assert.equal(wire.fetchCalls.length, 0);
});

// ------------------------------------------------------------------------------------------------
// index.html activateTab warms the newly viewed session
// ------------------------------------------------------------------------------------------------

test('index.html activateTab warms the newly viewed session through window.terminalWarmReplySource', () => {
  const start = INDEX_HTML.indexOf('function activateTab(id) {');
  assert.ok(start > 0, 'activateTab is defined in index.html');
  const body = INDEX_HTML.slice(start, INDEX_HTML.indexOf('\n}', start));
  assert.match(body, /window\.terminalWarmReplySource\(id\)/,
    'activateTab warms the selected session through window.terminalWarmReplySource(id)');
  assert.match(body, /typeof window\.terminalWarmReplySource === 'function'/,
    'the call is guarded by a typeof check, as the neighbouring session-scoped wiring is');
  assert.ok(body.indexOf('_prefetchContinuousForSession(id, ') < body.indexOf('terminalWarmReplySource(id)'),
    'the warm is appended after the continuous-history prefetch');
});

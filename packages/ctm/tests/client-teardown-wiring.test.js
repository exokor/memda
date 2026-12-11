'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');

// Client teardown
// wiring for session-keyed client-side caches that previously had no eviction path —
// _cachedSnapshot release sweep, _resetPrimingState wired into session close,
// _messageFingerprintSeen hashed keys, _promptScanCache expiry, split leaves counted
// against the hot-cache limit.
//
// Static-assertion style, matching tests/terminal-activation-v2-wiring.test.js: these
// tests read the shipped source and assert the wiring is textually present rather than
// driving a browser. The suite requires every guard here to be demonstrated FAILING with its
// wiring line removed — see the report for the one-off `git show HEAD:...` proof that each
// pattern is absent in the pre-change tree and present in the post-change tree.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
// The require/require.resolve calls below
// use `__dirname, '..'` directly (instead of the `root` variable) so the static require
// graph can resolve them -- identical absolute path, no behaviour change.
const html = readDashboardClientSource(path.join(__dirname, '..'));
const streamViewSrc = fs.readFileSync(path.join(root, 'public', 'js', 'stream-view.js'), 'utf8');

function block(source, startAnchor, endAnchor) {
  const start = source.indexOf(startAnchor);
  const end = source.indexOf(endAnchor, start + startAnchor.length);
  assert.ok(start >= 0, `missing start anchor: ${startAnchor}`);
  const functionMatch = /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)(?:\s*\(|$)/.exec(startAnchor);
  if (end <= start && functionMatch) {
    return extractFunctionSource(source, functionMatch[1], { kind: 'function' }).text;
  }
  assert.ok(end > start, `missing end anchor: ${endAnchor}`);
  return source.slice(start, end);
}

// Hashed _messageFingerprintSeen keys

test('C3: the fingerprint key is built from a hash function, not the raw message text', () => {
  const fn = block(streamViewSrc, 'function _conversationEventFingerprint', '\nfunction _conversationMessageFingerprintSet');
  assert.match(fn, /_ctmStreamViewStringHash\(text\)/, 'fingerprint must hash the text component instead of embedding it raw');
  assert.doesNotMatch(fn, /\[role, String\(ts\), text\]/, 'must not join the raw text into the key');
});

test('C3: fingerprint keys do not grow with message text length', () => {
  if (typeof globalThis.window === 'undefined') globalThis.window = globalThis;
  require(path.resolve(__dirname, '..', 'public/js/message-renderer.js'));
  delete require.cache[require.resolve(path.resolve(__dirname, '..', 'public/js/stream-view.js'))];
  const SV = require(path.resolve(__dirname, '..', 'public/js/stream-view.js'));

  const sid = 'sess-c3-' + Date.now();
  const short = { type: 'user', id: 'p:short', role: 'user', timestamp: '2026-08-14T10:00:00.000Z', data: { type: 'user', text: 'hi' } };
  const long = { type: 'user', id: 'p:long', role: 'user', timestamp: '2026-08-14T10:00:01.000Z', data: { type: 'user', text: 'x'.repeat(50000) } };

  SV._markConversationEventSeen(sid, short);
  SV._markConversationEventSeen(sid, long);

  const seen = SV._streamState._messageFingerprintSeen.get(sid);
  assert.ok(seen, 'fingerprint set must exist for the session');
  const lengths = Array.from(seen).map((k) => String(k).length);
  const maxLen = Math.max(...lengths);
  // A hashed key stays small and bounded regardless of the source message's length; the
  // raw-text key this replaces would have scaled linearly with the 50,000-char message.
  assert.ok(maxLen < 200, `expected bounded key length, got ${maxLen}`);
});

test('C3: dedup semantics are preserved (same role+ts+text -> same fingerprint; different text -> different fingerprint)', () => {
  if (typeof globalThis.window === 'undefined') globalThis.window = globalThis;
  delete require.cache[require.resolve(path.resolve(__dirname, '..', 'public/js/stream-view.js'))];
  const SV = require(path.resolve(__dirname, '..', 'public/js/stream-view.js'));

  const a = { type: 'user', role: 'user', timestamp: '2026-08-14T11:00:00.000Z', data: { type: 'user', text: 'same text' } };
  const b = { type: 'user', role: 'user', timestamp: '2026-08-14T11:00:00.000Z', data: { type: 'user', text: 'same text' } };
  const c = { type: 'user', role: 'user', timestamp: '2026-08-14T11:00:00.000Z', data: { type: 'user', text: 'different text' } };
  assert.equal(SV._conversationEventFingerprint(a), SV._conversationEventFingerprint(b));
  assert.notEqual(SV._conversationEventFingerprint(a), SV._conversationEventFingerprint(c));
});

// --- terminal-history-viewport exit() API sanity ---------------------------------------

test('history-viewport module exposes a safe no-op exit(sessionId) for sessions with no controller', () => {
  const THV = require(path.resolve(__dirname, '..', 'public/js/terminal-history-viewport.js'));
  assert.equal(typeof THV.exit, 'function');
  assert.equal(THV.exit('no-such-session'), false);
});

// Two retry timers (nack-fence keyframe-NACK re-request, projection-rebuild retry) were
// retired on surface teardown; both mechanisms themselves are now deleted, so the orphaned comment documenting
// that teardown site is removed with them.

// --- a pane resize must not kill the prompt-jump chip's own ResizeObserver --------

test('prompt-jump: a resize-triggered miss keeps the observer and re-probes once after layout settles', () => {
  const vm = require('node:vm');
  const names = ['_conversationPromptJumpHost', '_observeConversationPromptJumpGeometry', '_conversationPromptJumpLayer',
    '_hideConversationPromptJump', '_positionConversationPromptJump', '_updateConversationPromptJump',
    '_scheduleConversationPromptJumpUpdate'];
  const source = names.map((n) => extractFunctionSource(streamViewSrc, n, { kind: 'function' }).text).join('\n');

  const classes = new Set();
  const layer = {
    style: {},
    _targetTurn: null,
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, on) => { if (on) classes.add(c); else classes.delete(c); },
      contains: (c) => classes.has(c),
    },
    setAttribute() {},
    querySelector: () => null,
  };
  const rect = { top: 0, left: 0, width: 580, height: 400 };
  const host = { querySelector: () => layer, getBoundingClientRect: () => rect };
  const container = { dataset: { sessionId: 's1' }, isConnected: true, closest: () => host, getBoundingClientRect: () => rect };
  const rafs = [];
  const observers = [];
  const answers = [];
  const turn = {};
  const ctx = vm.createContext({
    requestAnimationFrame: (cb) => rafs.push(cb),
    ResizeObserver: class {
      constructor(cb) { this.cb = cb; this.disconnected = 0; observers.push(this); }
      observe() {}
      disconnect() { this.disconnected += 1; }
    },
    _conversationViewIsVisible: () => true,
    _conversationPromptTurnAtReadingEdge: () => answers.shift() ?? null,
    _conversationPromptJumpPreview: () => 'p',
  });
  vm.runInContext(`${source}\nthis.api = { update: _updateConversationPromptJump, schedule: _scheduleConversationPromptJumpUpdate };`, ctx);
  const flush = () => { const batch = rafs.splice(0); batch.forEach((cb) => cb()); };

  answers.push(turn);
  ctx.api.update('s1', container);
  assert.equal(classes.has('visible'), true, 'chip visible after a hit');
  assert.equal(observers.length, 1);
  assert.ok(container._promptJumpResizeObserver, 'observer attached');

  // The pane resizes: first post-resize probe misses (placeholder geometry), the settled one hits.
  answers.push(null, turn);
  observers[0].cb();
  flush();
  assert.equal(classes.has('visible'), false, 'a transient miss hides the chip');
  assert.ok(container._promptJumpResizeObserver, 'the view-lifetime observer survives a resize miss');
  assert.equal(observers[0].disconnected, 0, 'observer was not disconnected');
  assert.equal(rafs.length, 1, 'exactly one settle follow-up is scheduled');
  flush();
  assert.equal(classes.has('visible'), true, 'the settle probe brings the chip back');
  assert.equal(rafs.length, 0, 'the settle probe does not chain');
});

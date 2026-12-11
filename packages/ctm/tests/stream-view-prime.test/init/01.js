'use strict';
const S = require('../state');
const pmakeElement = require('../parts/01-make-element');
const assert = require('node:assert');
const path = require('path');


// Regression test for the "Conversation tab shows only Assistant messages"
// bug.
//
// The old code only fell back to HTTP when the WS ring buffer was empty.
// For active sessions the ring holds recent events (one assistant turn)
// but has rotated out the triggering user prompt — so the view rendered
// a user-less conversation. The fix: always prime from HTTP, layer
// stream-events on top as deltas with parentUuid dedup.
// @test-inputs: ../../../public/css/app.css
{ const __split_t = require('node:test'); S.test = __split_t.test; S.describe = __split_t.describe; S.before = __split_t.before; S.after = __split_t.after; S.beforeEach = __split_t.beforeEach; }

{ const __split_t = require('../../../../../tools/wait-for'); S.sharedWaitFor = __split_t.waitFor; }

{ const __split_t = require('node:crypto'); S.webcrypto = __split_t.webcrypto; }
S.RootPrivateStateRuntime = require('../../../public/js/root-private-state-runtime');
S.PrivateStateScope = require('../../../public/js/private-state-scope');

// MR._cardElFromHtml (public/js/message-renderer.js)
// hydrates a trusted, self-generated HTML string via
// `document.createElement('template').content.firstElementChild`. It is now
// exercised by the Conversation DOM path (createConversationTurn's body
// population), so this fake DOM needs a real (if minimal) HTML->node parser
// for <template> — our own card renderers only ever emit well-formed,
// non-self-closing-except-void-tag markup, so a small stack-based tokenizer
// covers every real call site without pulling in jsdom.
S._VOID_TAGS = new Set(['br', 'img', 'input', 'hr', 'meta', 'link', 'source']);

S.fakeDocument = {
  body: null,
  readyState: 'complete',
  createElement: pmakeElement.createElement,
  querySelector(sel) { return S.fakeDocument.body ? S.fakeDocument.body.querySelector(sel) : null; },
  querySelectorAll(sel) {
    if (!S.fakeDocument.body) return [];
    if (sel === '.conversation-view[data-session-id][data-syncing="1"]') {
      const out = [];
      const walk = (node) => {
        if (node.classList?.contains('conversation-view')
            && node.dataset?.sessionId && node.dataset?.syncing === '1') out.push(node);
        for (const child of node.children || []) walk(child);
      };
      walk(S.fakeDocument.body);
      return out;
    }
    const one = S.fakeDocument.body.querySelector(sel);
    return one ? [one] : [];
  },
  getElementById(id) { return S.fakeDocument.body ? pmakeElement._findDescendant(S.fakeDocument.body, c => c.id === id) : null; },
  addEventListener() {},
  removeEventListener() {},
  hidden: false,
  visibilityState: 'visible',
};
S.fakeDocument.body = pmakeElement.makeElement('body');

globalThis.document = S.fakeDocument;
// The real page is a secure context, and CtmClientPlatform.copyText takes the async
// Clipboard API only there; without this the copy-path test's stubbed navigator.clipboard.writeText
// is never reached and the writer falls through to the execCommand fallback.
globalThis.isSecureContext = true;
// The page loads js/agent-command.js before stream-view.js; mirror it.
globalThis.window = { document: S.fakeDocument, innerWidth: 1200, innerHeight: 800, CtmAgentCommand: require('../../../public/js/agent-command') };
globalThis.SessionPhase = require('../../../public/js/session-phase');
S.qosApi = require('../../../public/js/browser-qos');
S.createBrowserQosScheduler = S.qosApi.createBrowserQosScheduler;
S.qosApi.createBrowserQosScheduler = (options) => {
  const harness = globalThis.__rootStreamQosHarness;
  return S.createBrowserQosScheduler(harness ? {
    ...options,
    budgetMs: 1,
    now: () => harness.now++,
    defer: callback => harness.tasks.push(callback),
  } : options);
};
globalThis.CSS = { escape: s => String(s).replace(/"/g, '\\"') };

// Fetch shim — tests install per-case handlers on this.
//
// The Conversation tab requests contract v4 (whole turns). Most cases here were written against
// the v3/legacy flat-message shapes; `toV4Body` re-shapes any such body (a message array,
// `{messages}`, a v2/v3 envelope) into the v4 page the client now consumes, so a case still says
// "these rows come back" and the rows fold into turns exactly as the server would. A degraded
// (`result.transient`) envelope and a real v4 body pass through untouched.
S._fetchImpl = () => Promise.reject(new Error('no fetch handler'));

S.legacyParentText = new Map();

globalThis.fetch = async (...args) => {
  const resp = await S._fetchImpl(...args);
  if (!resp || typeof resp.json !== 'function' || !String(args[0] || '').includes('conversationContract=4')) return resp;
  return { ...resp, json: async () => pmakeElement.toV4Body(await resp.json()) };
};

// Stub the helpers message-renderer.js depends on (escHtml, marked, DOMPurify).
// The renderer falls back gracefully when marked/DOMPurify are missing, but
// expects a global escHtml. Shim a minimal one for node tests.
if (typeof globalThis.escHtml !== 'function') {
  globalThis.escHtml = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Load message-renderer first — stream-view.js wrappers call MR.* under the hood.
// The renderer's copy path reads the shared CtmClientPlatform global (index.html loads it by
// tag first). A plain static require, like every other harness that loads this module
// (tests/client-fs-path.test.js, tests/memda-chat-conversation.test.js): a literal specifier is a
// resolved edge, not a forwarded dynamic site, so the family's declared forwarded-holder census
// (init/07.js EXPECTED_COUNTS) is untouched. The module keeps no per-run state, so no cache eviction.
globalThis.CtmClientPlatform = require('../../../public/js/core/client-platform.js');
S.rendererPath = path.resolve(S.__dirname, '../public/js/message-renderer.js');
delete S.__require.cache[S.rendererPath];
S.MR = S.__require(S.rendererPath);

// Shared client module the hover card calls (UMD: also sets globalThis.BackgroundWork).
S.backgroundWorkPath = path.resolve(S.__dirname, '../public/js/background-work.js');
delete S.__require.cache[S.backgroundWorkPath];
globalThis.BackgroundWork = S.__require(S.backgroundWorkPath);

// Now require the SUT.
S.streamViewPath = path.resolve(S.__dirname, '../public/js/stream-view.js');
// Nuke require cache so a fresh copy picks up shimmed globals each run.
delete S.__require.cache[S.streamViewPath];
S.SV = S.__require(S.streamViewPath);

// When the captured row is gone the restore corrects by the MEASURED
// scrollHeight delta — never by assigning the pre-prepend absolute scrollTop
// (that is exactly how an older-page insert used to teleport the reader).
S.test('a vanished anchor row is corrected by the scrollHeight delta, never by absolute scrollTop', () => {
  const container = pmakeElement.makeElement('div');
  container.scrollTop = 400;
  container.scrollHeight = 5000;
  const detached = pmakeElement.makeElement('div');
  detached.isConnected = false;

  S.SV._restoreConversationScrollAnchor(container, {
    followBottom: false,
    scrollTop: 10,
    scrollHeight: 4000,
    element: detached,
    messageId: 'stable-row',
    topOffset: 40,
  });

  assert.strictEqual(container.scrollTop, 1400, '400 + (5000 - 4000), not the captured 10');
});

// The SAME captured anchor is restored many times for one
// projection (per chunked-reconcile yield, in the reconcile's finally, after
// the window render, after the older page lands). The correction must be
// idempotent — the scrollHeight-delta branch has a FIXED baseline, so applying
// it per call would over-scroll by N x delta.
S.test('restoring the same anchor 5x after one prepend moves scrollTop by exactly delta, once', () => {
  const container = pmakeElement.makeElement('div');
  container.scrollTop = 400;
  container.scrollHeight = 5000;
  const detached = pmakeElement.makeElement('div');
  detached.isConnected = false;
  const anchor = {
    followBottom: false,
    scrollTop: 10,
    scrollHeight: 4000,
    element: detached,
    messageId: null,
    turnKey: null,
    topOffset: 40,
    applied: false,
  };

  for (let i = 0; i < 5; i += 1) S.SV._restoreConversationScrollAnchor(container, anchor);

  assert.strictEqual(container.scrollTop, 1400, '400 + 1000 once, not 400 + 5 x 1000');
  assert.strictEqual(anchor.applied, true);
});

// ...and growth BELOW the anchor is not growth above it. A live append must
// move the row the user is reading by zero.
S.test('an append BELOW the anchor row moves scrollTop by 0', () => {
  const row = pmakeElement.makeElement('div');
  row.dataset.messageId = 'reading-row';
  row.getBoundingClientRect = () => ({ top: 140, height: 20, bottom: 160 });
  const container = pmakeElement.makeElement('div');
  container.scrollTop = 900;
  container.scrollHeight = 4000;
  container.getBoundingClientRect = () => ({ top: 100, height: 300, bottom: 400 });
  container.appendChild(row);
  const anchor = {
    followBottom: false,
    scrollTop: 900,
    scrollHeight: 4000,
    element: row,
    messageId: 'reading-row',
    turnKey: null,
    topOffset: 40,
    applied: false,
  };

  // Something is appended after the anchor: the scroller grows, the anchor
  // row's own position does not change.
  container.scrollHeight = 6000;
  S.SV._restoreConversationScrollAnchor(container, anchor);
  S.SV._restoreConversationScrollAnchor(container, anchor);

  assert.strictEqual(container.scrollTop, 900);
});

// A keyed reconcile REPLACES the anchor's DOM node. The restore must re-find
// the row by its stable identity and converge on the captured offset, not fall
// through to the height delta.
S.test('a replaced anchor row is re-found by message id and converges on the captured offset', () => {
  const replacement = pmakeElement.makeElement('div');
  replacement.dataset.messageId = 'stable-row';
  replacement.getBoundingClientRect = () => ({ top: 170, height: 20, bottom: 190 });
  const container = pmakeElement.makeElement('div');
  container.scrollTop = 400;
  container.scrollHeight = 9000;
  container.getBoundingClientRect = () => ({ top: 100, height: 300, bottom: 400 });
  container.appendChild(replacement);
  const detached = pmakeElement.makeElement('div');
  detached.isConnected = false;
  const anchor = {
    followBottom: false,
    scrollTop: 400,
    scrollHeight: 4000,
    element: detached,
    messageId: 'stable-row',
    turnKey: null,
    topOffset: 40,
    applied: false,
  };

  S.SV._restoreConversationScrollAnchor(container, anchor);
  assert.strictEqual(container.scrollTop, 430, '(170 - 100) - 40 = 30 of drift corrected');
  assert.strictEqual(anchor.applied, false, 'the height-delta last resort was not used');

  // Idempotent: the row is now at the captured offset, so a second restore is
  // a no-op (the 5000px of unrelated growth is NOT re-applied).
  replacement.getBoundingClientRect = () => ({ top: 140, height: 20, bottom: 160 });
  S.SV._restoreConversationScrollAnchor(container, anchor);
  assert.strictEqual(container.scrollTop, 430);
});

// A still-connected row that is already AT its captured offset is a fixed
// point: the correction is zero, and the 1000px of unrelated scrollHeight
// growth is never applied.
S.test('a still-connected anchor row at its captured offset is left exactly where it is', () => {
  const row = pmakeElement.makeElement('div');
  row.getBoundingClientRect = () => ({ top: 140, height: 20, bottom: 160 });
  const container = pmakeElement.makeElement('div');
  container.scrollTop = 1360;
  container.scrollHeight = 5000;
  container.getBoundingClientRect = () => ({ top: 100, height: 300, bottom: 400 });
  container.appendChild(row);

  S.SV._restoreConversationScrollAnchor(container, {
    followBottom: false,
    scrollTop: 400,
    scrollHeight: 4000,
    element: row,
    messageId: 'browser-anchored-row',
    turnKey: null,
    topOffset: 40,
    applied: false,
  });

  assert.strictEqual(container.scrollTop, 1360);
});

// The `loadingOnly` guard is DELETED. It existed only
// because the loading skeleton lived inside the scroller and could overflow it
// before the first row landed. The skeleton is chrome now, so an in-flight
// prime leaves the scroller empty — there is simply no row to anchor on, and
// the restore is a no-op rather than a spacer-height correction.
S.test('an in-flight prime captures no content anchor and the restore leaves scrollTop alone', () => {
  const container = pmakeElement.makeElement('div');
  container.className = 'conversation-view';
  container.dataset.primePhase = 'fetching';
  container.clientHeight = 758;
  container.scrollHeight = 994;
  container.scrollTop = 120;
  container._ctmConversationStructure = { turnList: pmakeElement.makeElement('div') };

  const anchor = S.SV._captureConversationScrollAnchor(container);
  assert.strictEqual(anchor.element, null);

  container.scrollHeight = 2000;
  S.SV._restoreConversationScrollAnchor(container, anchor);
  assert.strictEqual(container.scrollTop, 120);
});

S.test('provider message conversion preserves canonical cross-page history order', () => {
  const [event] = S.SV._messagesToEvents([{
    id: 'ordered-row',
    role: 'user',
    text: 'ordered prompt',
    historyIndex: 417,
    timestamp: '2026-08-09T12:00:00.000Z',
  }], 'ordered-session');
  assert.equal(event.id, 'ordered-row');
  assert.equal(event.historyIndex, 417);
});

// the row's server-stamped `kind` (lib/conversation-page-v3.js's _rowToMessage)
// must survive _messagesToEvents and land on the rendered row's dataset, since
// openFinalAnswerInConversation locates the newest final answer by identity
// ([data-kind="assistant_final"]), never by text.
S.test('_messagesToEvents carries the row kind onto the event for all four seen kinds', () => {
  const kinds = ['user_prompt', 'assistant_final', 'assistant_progress_summary', 'assistant_context_summary'];
  for (const kind of kinds) {
    const [event] = S.SV._messagesToEvents([{
      id: `row-${kind}`,
      role: kind === 'user_prompt' ? 'user' : 'assistant',
      kind,
      text: `text for ${kind}`,
      timestamp: '2026-09-16T00:00:00.000Z',
    }], 'kind-session');
    assert.equal(event.kind, kind, `expected evt.kind for ${kind}`);
  }
});

S.test('_messagesToEvents omits kind when the row has none (back-compat with unstamped rows)', () => {
  const [event] = S.SV._messagesToEvents([{
    id: 'no-kind-row',
    role: 'user',
    text: 'legacy row without a kind field',
    timestamp: '2026-09-16T00:00:00.000Z',
  }], 'kind-session');
  assert.equal(event.kind, undefined);
});

S.test('_assignConversationRowId stamps data-kind on the plain-row branch', () => {
  const el = pmakeElement.makeElement('div');
  S.SV._assignConversationRowId(el, { id: 'row-1', kind: 'assistant_final', data: {} });
  assert.equal(el.dataset.kind, 'assistant_final');
  assert.equal(el.dataset.messageId, 'row-1');
});

S.test('_assignConversationRowId stamps data-kind on the last row of a thought/tool group', () => {
  const group = pmakeElement.makeElement('div');
  group.className = 'conv-tool-group';
  const items = pmakeElement.makeElement('div');
  items.className = 'thought-group-items';
  const row = pmakeElement.makeElement('div');
  items.appendChild(row);
  group.appendChild(items);
  S.SV._assignConversationRowId(group, { id: 'row-2', kind: 'assistant_context_summary', data: {} });
  assert.equal(row.dataset.kind, 'assistant_context_summary');
  assert.equal(row.dataset.messageId, 'row-2');
});

S.test('_assignConversationRowId does not overwrite an already-stamped data-kind', () => {
  const el = pmakeElement.makeElement('div');
  el.dataset.kind = 'user_prompt';
  S.SV._assignConversationRowId(el, { id: 'row-3', kind: 'assistant_final', data: {} });
  assert.equal(el.dataset.kind, 'user_prompt');
});

S.test('_newestFinalAnswerRow returns the last [data-kind="assistant_final"] row in DOM order', () => {
  const container = pmakeElement.makeElement('div');
  container.querySelectorAll = function(selector) {
    return this.children.filter((c) => selector === '[data-kind="assistant_final"]'
      ? c.dataset.kind === 'assistant_final'
      : false);
  };
  const first = pmakeElement.makeElement('div');
  first.dataset.kind = 'assistant_final';
  first.dataset.messageId = 'first-final';
  const middle = pmakeElement.makeElement('div');
  middle.dataset.kind = 'user_prompt';
  const last = pmakeElement.makeElement('div');
  last.dataset.kind = 'assistant_final';
  last.dataset.messageId = 'last-final';
  container.appendChild(first);
  container.appendChild(middle);
  container.appendChild(last);

  const row = S.SV._newestFinalAnswerRow(container);
  assert.equal(row.dataset.messageId, 'last-final');
});

S.test('_newestFinalAnswerRow returns null when there is no assistant_final row', () => {
  const container = pmakeElement.makeElement('div');
  container.querySelectorAll = function() { return []; };
  assert.equal(S.SV._newestFinalAnswerRow(container), null);
});
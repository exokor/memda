'use strict';
// @test-inputs: ../public/js/memda/composer-autosize.js ../public/js/memda/chat-conversation.js
// @test-inputs: ../public/index.html ../public/m/index.html ../public/m/sw.js ../public/m/app.css
// @test-inputs: ../public/css/memda.css ../server/init/12.js
//
// Two halves:
//   * the new module `public/js/memda/composer-autosize.js`, driven against a minimal shim — `fit()`
//     sizes to `scrollHeight` under the CSS `max-height` and clamps to it above, install is
//     idempotent per window, and only the composer textarea is refit;
//   * STATIC wiring — both shipped pages load the script, the phone also precaches it, both
//     `server/init/12.js` shell lists name it, the composer placeholder is the phone-correct copy,
//     and the phone stylesheet raises only `#memda-content`'s composer to 16 px.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The project directory name comes from the tree's own layout resolver, never a
// spelled layout literal (tools/layout-literal-lint.js) — the export renames it.
const { projectDirs } = require('../../../tools/lib-repo-layout');
const CTM_DIR = projectDirs().ctm;

const ROOT = path.join(__dirname, '..');
const MODULE_PATH = require.resolve('../public/js/memda/composer-autosize.js');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const CONVERSATION_JS = read('public/js/memda/chat-conversation.js');
const M_INDEX_HTML = read('public/m/index.html');
const INDEX_HTML = read('public/index.html');
const SW_JS = read('public/m/sw.js');
const APP_CSS = read('public/m/app.css');
const MEMDA_CSS = read('public/css/memda.css');
const INIT_12_JS = read('server/init/12.js');

// A fresh load per test: the module keeps a per-window install flag, so reloading it with the same
// fake window is exactly what the idempotency test needs.
function loadModule() {
  delete require.cache[MODULE_PATH];
  return require('../public/js/memda/composer-autosize.js');
}

// ── Minimal DOM shim ────────────────────────────────────────────────────────
// Only what the module touches: `style`, `scrollHeight`, `matches`, `closest`, and the document's
// `addEventListener` / `getElementById`. `classList` is expressed through `className` + `matches`.

function makeElement(classes, options) {
  const opts = options || {};
  const el = {
    className: classes || '',
    style: {},
    scrollHeight: opts.scrollHeight === undefined ? 0 : opts.scrollHeight,
    parentNode: null,
    get classes() { return String(el.className).split(/\s+/).filter(Boolean); },
    matches(selector) { return el.classes.includes(String(selector).replace(/^\./, '')); },
    closest(selector) {
      let node = el;
      while (node) {
        if (typeof node.matches === 'function' && node.matches(selector)) return node;
        node = node.parentNode;
      }
      return null;
    },
  };
  return el;
}

function makeDocument(elements) {
  const listeners = [];
  return {
    listeners,
    addEventListener(type, fn, capture) { listeners.push({ type, fn, capture: capture === true }); },
    removeEventListener() {},
    getElementById(id) { return (elements && elements[id]) || null; },
  };
}

function makeWindow(doc) {
  const win = { document: doc };
  win.getComputedStyle = (el) => ({
    maxHeight: el && el.__maxHeight !== undefined ? el.__maxHeight : '120px',
  });
  return win;
}

// The module source, for the "it schedules nothing" assertion. Read through the same helper as the
// other files so a rename is a single-line change.
const MODULE_SRC = read('public/js/memda/composer-autosize.js');

// ── fit() ───────────────────────────────────────────────────────────────────

test('fit() sizes the textarea to its content when that is under the CSS max-height', () => {
  const mod = loadModule();
  const textarea = makeElement('memda-chat-input', { scrollHeight: 60 });
  mod.fit(textarea);
  assert.equal(textarea.style.height, '60px', 'height is the content height');
  assert.equal(textarea.style.overflowY, 'hidden', 'no scrollbar while under the max');
});

test('fit() clamps to the CSS max-height (120px fallback) and scrolls above it', () => {
  const mod = loadModule();
  const textarea = makeElement('memda-chat-input', { scrollHeight: 400 });
  mod.fit(textarea);
  assert.equal(textarea.style.height, '120px', 'five-plus lines stop at the 120px max');
  assert.equal(textarea.style.overflowY, 'auto', 'the box scrolls once it is clamped');
});

test('fit() honours an explicit max-height and survives a missing element/style', () => {
  const textarea = makeElement('memda-chat-input', { scrollHeight: 400 });
  textarea.__maxHeight = '80px';
  globalThis.window = makeWindow(makeDocument());
  let mod;
  try {
    mod = loadModule();
    mod.fit(textarea);
    assert.equal(textarea.style.height, '80px');
  } finally {
    delete globalThis.window;
  }
  assert.doesNotThrow(() => mod.fit(null));
  assert.doesNotThrow(() => mod.fit({}));
});

// ── install() ───────────────────────────────────────────────────────────────

test('install() registers the four document listeners exactly once per window', () => {
  const doc = makeDocument();
  const win = makeWindow(doc);
  globalThis.window = win;
  try {
    const mod = loadModule();
    assert.deepEqual(
      doc.listeners.map((l) => l.type).sort(),
      ['click', 'focusin', 'input', 'keydown'],
      'input, focusin, keydown and click are mounted',
    );
    // The send refits must run AFTER the conversation's own handlers (which clear the value before
    // the event reaches `document`), so they are BUBBLE-phase; the value-driven ones capture.
    const phase = Object.fromEntries(doc.listeners.map((l) => [l.type, l.capture]));
    assert.deepEqual(
      phase,
      { input: true, focusin: true, keydown: false, click: false },
      'input/focusin capture; keydown/click bubble (so the send has already cleared value)',
    );
    assert.equal(win.__memdaComposerAutosizeInstalled, true, 'the per-window install flag is set');

    loadModule(); // a second <script> evaluation against the same window
    assert.equal(doc.listeners.length, 4, 're-evaluating the script adds no listeners');
    assert.equal(mod.install(), false, 'an explicit second install is a no-op');
    assert.equal(doc.listeners.length, 4);
  } finally {
    delete globalThis.window;
  }
});

// ── listeners ───────────────────────────────────────────────────────────────

test('the input listener refits the composer and ignores every other target', () => {
  const doc = makeDocument();
  const win = makeWindow(doc);
  globalThis.window = win;
  try {
    loadModule();
    const input = makeElement('memda-chat-input', { scrollHeight: 55 });
    const other = makeElement('other-field', { scrollHeight: 300 });
    const listener = doc.listeners.find((l) => l.type === 'input');
    listener.fn({ target: other });
    assert.equal(other.style.height, undefined, 'a non-composer target is never resized');
    listener.fn({ target: input });
    assert.equal(input.style.height, '55px');
  } finally {
    delete globalThis.window;
  }
});

test('a Send click refits the composer synchronously, after the send path cleared the value', () => {
  const input = makeElement('memda-chat-input', { scrollHeight: 120 });
  input.value = 'one\ntwo\nthree\nfour\nfive';
  const send = makeElement('memda-chat-send');
  const doc = makeDocument({ 'memda-chat-input': input });
  const win = makeWindow(doc);
  globalThis.window = win;
  try {
    loadModule();
    const click = doc.listeners.find((l) => l.type === 'click');
    assert.equal(click.capture, false, 'the click listener is bubble-phase, so the pane handler runs first');
    click.fn({ target: makeElement('nothing') });
    assert.equal(input.style.height, undefined, 'a click outside Send does not resize the composer');

    // The pane's own delegated click handler is a DESCENDANT of document, so in the bubble phase it
    // runs first and empties the box exactly as MD._sendChat does (chat-conversation.js:1852).
    input.value = '';
    input.scrollHeight = 22;
    click.fn({ target: send });
    assert.equal(input.style.height, '22px', 'the box shrinks to one line in the same task, not a frame later');
    assert.equal(input.style.overflowY, 'hidden', 'one line needs no scrollbar');
  } finally {
    delete globalThis.window;
  }
});

test('Enter without Shift refits synchronously; Shift+Enter and IME composition do not', () => {
  const input = makeElement('memda-chat-input', { scrollHeight: 90 });
  const doc = makeDocument();
  const win = makeWindow(doc);
  globalThis.window = win;
  try {
    loadModule();
    const keydown = doc.listeners.find((l) => l.type === 'keydown');
    assert.equal(keydown.capture, false, 'the keydown listener is bubble-phase, so the textarea handler runs first');
    keydown.fn({ target: input, key: 'Enter', shiftKey: true });
    assert.equal(input.style.height, undefined, 'Shift+Enter is a newline, not a send');
    keydown.fn({ target: input, key: 'Enter', isComposing: true });
    assert.equal(input.style.height, undefined, 'an IME Enter composes (mirrors CtmClientPlatform.isImeComposing)');
    keydown.fn({ target: input, key: 'a' });
    assert.equal(input.style.height, undefined, 'a plain key does not resize');
    keydown.fn({ target: makeElement('other-field', { scrollHeight: 300 }), key: 'Enter' });
    assert.equal(input.style.height, undefined, 'a non-composer target is ignored');
    keydown.fn({ target: input, key: 'Enter' });
    assert.equal(input.style.height, '90px', 'Enter-to-send refits in the same task');
  } finally {
    delete globalThis.window;
  }
});

test('the module loads with no window at all (the module-load smoke runs it in Node)', () => {
  assert.equal(typeof globalThis.window, 'undefined');
  assert.doesNotThrow(() => loadModule());
});

test('the module schedules nothing: no animation-frame request, no timer', () => {
  // The refits must be synchronous. A frame request would leave the box tall for a paint after Send;
  // a setTimeout/setInterval would also add a recovery-timer surface to tools/stabilization-lint.js.
  assert.equal(
    /\brequestAnimationFrame\b|cancelAnimationFrame/.test(MODULE_SRC),
    false,
    'no requestAnimationFrame (or its cancel) anywhere in the module',
  );
  assert.equal(/\bsetTimeout\b|\bsetInterval\b/.test(MODULE_SRC), false, 'no timer is created');
});

// ── static wiring ───────────────────────────────────────────────────────────

test('both shipped pages load composer-autosize.js right after the conversation', () => {
  const tag = '/js/memda/composer-autosize.js';
  assert.ok(M_INDEX_HTML.includes(tag), 'public/m/index.html loads it');
  assert.ok(INDEX_HTML.includes(tag), 'public/index.html loads it');
  // On the phone it comes after chat-conversation.js, whose markup it fits.
  assert.ok(
    M_INDEX_HTML.indexOf('/js/memda/chat-conversation.js') < M_INDEX_HTML.indexOf(tag),
    'public/m/index.html loads it after the conversation',
  );
  assert.ok(
    INDEX_HTML.indexOf('/js/memda/chat-conversation.js') < INDEX_HTML.indexOf(tag),
    'public/index.html loads it after the conversation',
  );
  // The desktop page is line-frozen, so the tag rides the conversation's own line.
  assert.ok(
    INDEX_HTML.includes('js/memda/chat-conversation.js?v=__CTM_ASSET_EPOCH__"></script><script src="/js/memda/composer-autosize.js?v=__CTM_ASSET_EPOCH__">'),
    'the desktop tag is appended to the chat-conversation line',
  );
});

test('the phone service worker precaches the new script at its versioned URL', () => {
  assert.ok(
    SW_JS.includes("'/js/memda/composer-autosize.js?v=__CTM_MOBILE_ASSET__'"),
    'public/m/sw.js shells the new script',
  );
});

test('both server/init/12.js shell lists name the new script exactly once each', () => {
  const line = `'${CTM_DIR}/public/js/memda/composer-autosize.js'`;
  const count = INIT_12_JS.split(line).length - 1;
  assert.equal(count, 2, 'DESKTOP_SHELL_FILES and MOBILE_SHELL_FILES both name it');
});

test('the composer placeholder is the phone-correct copy and the desktop chord is gone', () => {
  assert.ok(
    CONVERSATION_JS.includes('placeholder="Message Memda…"'),
    'the placeholder is "Message Memda…"',
  );
  assert.equal(
    CONVERSATION_JS.includes('paste images with Ctrl+V'),
    false,
    'the desktop paste chord no longer rides the placeholder',
  );
  assert.ok(
    CONVERSATION_JS.includes('title="Attach a file — or paste or drop an image"'),
    'the paste/drop hint moved to the attach control title',
  );
});

test('the phone raises only #memda-content\'s composer to 16px; the shared sheet is untouched', () => {
  assert.match(
    APP_CSS,
    /#memda-content \.memda-chat-input\s*\{[^}]*font-size:\s*16px/,
    'public/m/app.css sets 16px for the phone composer',
  );
  assert.match(
    MEMDA_CSS,
    /\.memda-chat-input\s*\{[^}]*font-size:\s*13px/,
    'the shared desktop rule keeps its 13px',
  );
  assert.equal(
    /\.memda-chat-input\s*\{[^}]*font-size:\s*16px/.test(MEMDA_CSS),
    false,
    'the shared sheet is not raised (desktop unchanged)',
  );
});

test('the phone gives attach, mic and Send 44x44 targets and bottom-aligns the row', () => {
  assert.match(
    APP_CSS,
    /#memda-content \.memda-chat-input-row\s*\{[^}]*align-items:\s*flex-end/,
    'the row bottom-aligns its items',
  );
  const targets = /#memda-content \.md-attach-btn,\s*#memda-content \.memda-dictation-mic,\s*#memda-content \.memda-chat-send\s*\{([^}]*)\}/.exec(APP_CSS);
  assert.ok(targets, 'the three controls share one 44px rule');
  assert.match(targets[1], /min-width:\s*44px/, 'minimum width 44px');
  assert.match(targets[1], /min-height:\s*44px/, 'minimum height 44px');
});

test('chat-conversation.js stays line-frozen at 2171 lines', () => {
  const lines = CONVERSATION_JS.replace(/\n$/, '').split('\n').length;
  assert.equal(lines, 2171, 'the shared conversation is line-frozen');
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');

test('provider-neutral primitives expose the complete shared Memda interaction grammar', () => {
  const primitives = require('../public/js/agent-ui-primitives');
  for (const name of ['createHeader', 'createTurn', 'createActivity', 'createTool', 'createWorkState', 'createApprovalCard', 'createQueue',
    'updateWorkState', 'createComposer', 'createFinalAnswer', 'createArtifact', 'updateArtifact', 'setAsyncButtonState']) {
    assert.equal(typeof primitives[name], 'function', name);
  }
  assert.equal(primitives.componentVersion, 1);
});

test('the Memda surface consumes the shared primitive module', () => {
  const memda = fs.readFileSync(path.join(root, 'public/js/memda-session.js'), 'utf8');
  for (const method of ['createHeader', 'createTurn', 'createActivity', 'createTool', 'createWorkState', 'createComposer', 'createApprovalCard', 'createQueue', 'createFinalAnswer']) {
    assert.match(memda, new RegExp('(?:AgentUIPrimitives|sharedPrimitives)\\.' + method));
  }
  assert.match(memda, /sharedRenderer === false/);
});

test('Memda coding tool, approval, diff, and queue cards have one renderer path', () => {
  const memda = fs.readFileSync(path.join(root, 'public/js/memda-session.js'), 'utf8');
  const primitives = fs.readFileSync(path.join(root, 'public/js/agent-ui-primitives.js'), 'utf8');
  const toolSection = memda.slice(memda.indexOf('function renderToolCard'), memda.indexOf('function displayToolName'));
  const approvalSection = memda.slice(memda.indexOf('function renderPermissionCard'), memda.indexOf('function markPermissionCardResolved'));
  const queueSection = memda.slice(memda.indexOf('function renderQueuePreview'), memda.indexOf('function handleQueueState'));
  const createToolSection = primitives.slice(primitives.indexOf('function createTool'), primitives.indexOf('function createHeader'));

  assert.match(toolSection, /renderConversationEvent/);
  assert.doesNotMatch(toolSection, /renderToolCardHtmlFromTc|_cardElFromHtml/);
  assert.match(toolSection, /sharedPrimitives\.createTool/);
  assert.doesNotMatch(createToolSection, /contentNode/, 'the tool primitive owns its renderer path instead of adopting foreign DOM');
  assert.doesNotMatch(toolSection, /renderToolDetail|memda-tool-header/);
  assert.match(approvalSection, /sharedPrimitives\.createApprovalCard/);
  assert.match(approvalSection, /memda-perm-actions/);
  assert.doesNotMatch(approvalSection, /innerHTML|perm-allow-once/);
  assert.doesNotMatch(primitives, /agent-ui-approval-actions memda-perm-actions/,
    'provider-specific permission classes stay at the Memda call site');
  assert.match(queueSection, /sharedPrimitives\.createQueue/);
  assert.doesNotMatch(queueSection, /memda-queue-status-label|document\.createElement/);
  assert.doesNotMatch(memda, /function renderPendingQueueBubbles|memda-msg-pending|function renderTurnDiffCard/);
});

test('shared primitives never use raw HTML injection', () => {
  const source = fs.readFileSync(path.join(root, 'public/js/agent-ui-primitives.js'), 'utf8');
  assert.doesNotMatch(source, /\.innerHTML\s*=|insertAdjacentHTML|outerHTML\s*=/);
});

test('shared queue preserves authoritative provider waiting status', () => {
  const source = fs.readFileSync(path.join(root, 'public/js/agent-ui-primitives.js'), 'utf8');
  assert.match(source, /queue\.waitingMessage/);
  assert.match(source, /agent-ui-queue-status/);
  assert.match(source, /aria-live/);
});

test('shared approval cards accept provider-defined recovery actions', () => {
  const source = fs.readFileSync(path.join(root, 'public/js/agent-ui-primitives.js'), 'utf8');
  assert.match(source, /approval\.actions/);
  assert.match(source, /action\.label/);
  assert.match(source, /action\.action/);
});

test('legacy Memda soft interject preserves authenticated transport', () => {
  const source = fs.readFileSync(path.join(root, 'public/js/memda-session.js'), 'utf8');
  const start = source.indexOf("fetch('/api/memda/coding/steer'");
  assert.notEqual(start, -1);
  assert.match(source.slice(start, start + 360), /Authorization["']?\s*:/);
});

test('shared primitive styles cover touch, reduced motion, contrast, and responsive layouts', () => {
  const css = fs.readFileSync(path.join(root, 'public/css/agent-ui-primitives.css'), 'utf8');
  for (const selector of ['.agent-ui-header', '.agent-ui-work', '.agent-ui-approval', '.agent-ui-queue',
    '.agent-ui-composer', '.agent-ui-final-answer', '.agent-ui-artifact']) assert.match(css, new RegExp(selector.replace('.', '\\.')));
  assert.match(css, /min-height:\s*44px/);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /prefers-contrast/);
  assert.match(css, /max-width:\s*720px/);
  assert.doesNotMatch(css, /^\.agent-ui-/m, 'shared primitives must not style similarly named UI outside Agent Web or Memda');
});

test('the shared composer never shrinks out of its own box', () => {
  const css = fs.readFileSync(path.join(root, 'public/css/agent-ui-primitives.css'), 'utf8');
  // `.agent-ui-composer` is a direct flex item of the session column and clips
  // its own content (`overflow:hidden`, which also zeroes its automatic minimum
  // size). Its sibling message pane is `flex:1 1 auto` — a CONTENT-sized flex
  // base — so without `flex-shrink:0` flexbox hands the composer a share of the
  // deficit proportional to how tall the transcript is: measured 107px -> 15px
  // on a 6000px transcript, cropping the toolbar and the input out of view.
  // Match the declaration body only — a comment above the rule must not be able
  // to satisfy the assertion.
  const bodies = [...css.matchAll(/\.agent-ui-composer\s*\{([^}]*)\}/g)].map((m) => m[1]);
  assert.ok(bodies.length >= 1, 'expected the session-column composer rule');
  for (const body of bodies) {
    assert.match(body, /overflow:\s*hidden/);
    assert.match(body, /flex-shrink:\s*0/,
      'composer must be shrink-proof or a long transcript crops it');
  }
});

// ============================================================================
// The client-platform seams the shared
// primitives and the Memda / phone composers now go through.
//
// public/js/core/client-platform.js is a classic script the page loads by tag
// before every one of these files, so `CtmClientPlatform` is a global at the
// call sites; requiring it here installs the same global under Node.
// ============================================================================
const CtmClientPlatform = require('../public/js/core/client-platform.js');
const MAC_ENV = { navigator: { userAgentData: { platform: 'macOS' } } };
const WINDOWS_ENV = { navigator: { userAgentData: { platform: 'Windows' } } };

// A minimal document for the primitives' createXxx builders (they only need
// createElement + addEventListener + appendChild).
function createPrimitiveDocument() {
  function node(tag) {
    return {
      tagName: String(tag || 'div').toUpperCase(),
      ownerDocument: null, children: [], _listeners: {},
      className: '', textContent: '', type: '', title: '', hidden: false,
      value: '', rows: 0, placeholder: '', accept: '', multiple: false,
      dataset: {}, files: [], style: {},
      setAttribute() {}, getAttribute() { return null; },
      appendChild(child) { this.children.push(child); return child; },
      insertBefore(child) { this.children.push(child); return child; },
      remove() {}, focus() {}, click() {},
      querySelector() { return null; }, querySelectorAll() { return []; },
      addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); },
      removeEventListener(type, fn) { this._listeners[type] = (this._listeners[type] || []).filter((f) => f !== fn); },
      classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} },
    };
  }
  return { createElement: (tag) => node(tag) };
}

function enterEvent(overrides) {
  const event = Object.assign({ key: 'Enter', shiftKey: false }, overrides);
  event.prevented = 0;
  event.preventDefault = () => { event.prevented += 1; };
  return event;
}

test('the shared composer Enter goes through CtmClientPlatform.isImeComposing', () => {
  const primitives = require('../public/js/agent-ui-primitives');
  const submitted = [];
  const composer = primitives.createComposer({
    document: createPrimitiveDocument(),
    onSubmit: (mode, value) => submitted.push({ mode, value }),
  });
  composer.input.value = 'compose me';
  const onKeydown = composer.input._listeners.keydown[0];
  assert.equal(typeof onKeydown, 'function', 'the composer binds its own keydown handler');

  for (const event of [enterEvent({ isComposing: true }), enterEvent({ keyCode: 229 })]) {
    onKeydown(event);
    assert.equal(event.prevented, 0, 'an IME Enter must not preventDefault');
  }
  assert.deepEqual(submitted, [], 'an IME Enter must not submit');

  // Negative control: the guard, not something incidental, is what stops the send — with
  // the predicate forced false the very same event submits.
  const realPredicate = CtmClientPlatform.isImeComposing;
  CtmClientPlatform.isImeComposing = () => false;
  try {
    onKeydown(enterEvent({ isComposing: true }));
  } finally {
    CtmClientPlatform.isImeComposing = realPredicate;
  }
  assert.deepEqual(submitted, [{ mode: 'send', value: 'compose me' }],
    'unguarded, an isComposing Enter submits — so the guard is load-bearing');
  submitted.length = 0;

  const plain = enterEvent({});
  onKeydown(plain);
  assert.equal(plain.prevented, 1, 'a plain Enter suppresses the newline');
  assert.deepEqual(submitted, [{ mode: 'send', value: 'compose me' }], 'a plain Enter still submits');
});

test('the final-answer Copy button writes through CtmClientPlatform.copyText', () => {
  const primitives = require('../public/js/agent-ui-primitives');
  const written = [];
  const prior = CtmClientPlatform.copyText;
  CtmClientPlatform.copyText = (text) => { written.push(text); return Promise.resolve({ ok: true, method: 'async' }); };
  try {
    const card = primitives.createFinalAnswer('the answer', { document: createPrimitiveDocument() });
    const copy = card.children[0].children[1];
    assert.equal(copy._listeners.click.length, 1, 'the Copy button binds a click handler');
    copy._listeners.click[0]();
    assert.deepEqual(written, ['the answer'], 'the copy goes through the one clipboard writer');
  } finally {
    CtmClientPlatform.copyText = prior;
  }
});

test('the memda-session composer guard is the first statement of its Enter branch', () => {
  const source = fs.readFileSync(path.join(root, 'public/js/memda-session.js'), 'utf8');
  const marker = "if (e.key === 'Enter' && !e.shiftKey) {";
  const at = source.indexOf(marker);
  assert.ok(at > 0, 'the memda-session composer still has its Enter branch');
  assert.equal(source.indexOf(marker, at + 1), -1, 'exactly one Enter branch');
  assert.equal(firstCodeLine(source, source.indexOf('{', at) + 1),
    'if (CtmClientPlatform.isImeComposing(e)) return;',
    'the IME guard is the first statement of the Enter handling, before preventDefault/send');
});

test('the phone composer guard is the statement right after the skill-picker check', () => {
  const source = fs.readFileSync(path.join(root, 'public/m/app.js'), 'utf8');
  const at = source.indexOf('function handleComposerKeydown(event) {');
  assert.ok(at > 0, 'the phone composer handler exists');
  const lines = codeLines(source, source.indexOf('{', at) + 1, 4);
  assert.deepEqual(lines, [
    'const input = isComposerEditor(event.currentTarget) ? event.currentTarget : event.target;',
    'if (handleMobileSkillKeydown(event, input)) return;',
    'if (CtmClientPlatform.isImeComposing(event)) return;',
    "if (event.key !== 'Enter') return;",
  ], 'the IME guard runs after the skill picker and before anything is submitted');
});

test('the stream-view and prompts label sites build their chord with CtmClientPlatform.chordLabel', () => {
  // The values a Mac client must keep (byte-identical to the pre-change text) and what
  // every other client sees instead.
  assert.equal(CtmClientPlatform.chordLabel('Mod+Shift+V', MAC_ENV), '⌘⇧V');
  assert.equal(CtmClientPlatform.chordLabel('Mod+Shift+V', WINDOWS_ENV), 'Ctrl+Shift+V');
  assert.equal(CtmClientPlatform.chordLabel('Mod+K', MAC_ENV), '⌘K');
  assert.equal(CtmClientPlatform.chordLabel('Mod+K', WINDOWS_ENV), 'Ctrl+K');
  assert.equal(CtmClientPlatform.chordLabel('Mod+Enter', WINDOWS_ENV), 'Ctrl+Enter');
  assert.equal(CtmClientPlatform.chordLabel('Alt+Enter', WINDOWS_ENV), 'Alt+Enter');

  const streamView = fs.readFileSync(path.join(root, 'public/js/stream-view.js'), 'utf8');
  assert.match(streamView, /chordLabel\('Mod\+Shift\+V'\)/, 'stream-view builds the view-toggle chord');
  assert.equal((streamView.match(/Show (?:terminal output|structured conversation) \(\$\{viewChord\}\)/g) || []).length, 2,
    'both view-toggle titles interpolate the built chord');
  assert.doesNotMatch(streamView, /Show (?:terminal output|structured conversation) \(⌘/, 'no baked-in Mac glyph');

  const prompts = fs.readFileSync(path.join(root, 'public/js/prompts.js'), 'utf8');
  for (const spec of ['Mod+K', 'Mod+Enter', 'Alt+Enter']) {
    assert.match(prompts, new RegExp("chordLabel\\('" + spec.replace(/\+/g, '\\+') + "'\\)"), `prompts.js builds ${spec}`);
  }
  assert.doesNotMatch(prompts, /\(⌘K\)|\(⌘↵\)|\(⌥↵\)/, 'no baked-in Mac chord in prompts.js source');
});

test('the review chat toggle and the phone paste chord come from the platform module', () => {
  const reviews = fs.readFileSync(path.join(root, 'public/js/reviews.js'), 'utf8');
  assert.match(reviews, /chordLabel\('Mod\+Shift\+C'\)/, 'reviews.js builds its chat-toggle chord');
  const toggle = reviews.slice(reviews.indexOf('function _chatToggleHTML()'), reviews.indexOf('function _chatToggleHTML()') + 700);
  assert.doesNotMatch(toggle, /Cmd\+Shift\+C/, 'the chat-toggle label no longer spells the chord itself');

  const chat = fs.readFileSync(path.join(root, 'public/js/memda/chat-conversation.js'), 'utf8');
  assert.match(chat, /CtmClientPlatform\.clientOs\(\)/, 'the screenshot tip branches on the client OS');
  assert.match(chat, /Win\+Shift\+S/, 'Windows gets the Windows screenshot chord');
  assert.match(chat, /Cmd\+Shift\+4/, 'the Mac tip is unchanged');

  const memda = fs.readFileSync(path.join(root, 'public/js/memda-session.js'), 'utf8');
  assert.match(memda, /return CtmClientPlatform\.isMacClient\(\);/, 'isMacCtrlVPasteShortcut delegates to the platform module');
  assert.match(memda, /var sendChord = CtmClientPlatform\.chordLabel\('Mod'\);/);
});

// The first non-comment, non-blank line of `source` from `offset`.
function firstCodeLine(source, offset) {
  return codeLines(source, offset, 1)[0];
}

// The first `count` code lines (comments and blanks dropped) from `offset`.
function codeLines(source, offset, count) {
  const out = [];
  for (const line of source.slice(offset).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) continue;
    out.push(trimmed);
    if (out.length === count) break;
  }
  return out;
}

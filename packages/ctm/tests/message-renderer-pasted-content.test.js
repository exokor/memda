'use strict';
// @test-inputs: ../public/js/mobile-markdown-fallback.js ../public/js/vendor/dompurify-3.4.17.min.js
// The Conversation user card passes its text through public/js/pasted-content.js
// first, so a Claude paste renders as a literal fenced `text` block: newlines kept, no wrapper
// tag, no markdown interpretation inside. The same text on an ASSISTANT row must render exactly
// as it did before the helper existed (assistant/markdown paths never call the helper).
//
// The shim has no `marked`, so MR.formatMsgText falls through to _formatFallbackMarkdown: a
// fenced block becomes one <pre><code> whose text is the body lines joined by '\n'.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

if (typeof globalThis.escHtml !== 'function') {
  globalThis.escHtml = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const { installDocument } = require('./helpers/mr-dom-shim');
installDocument();

// The page loads the helper as a plain <script> (public/index.html); in Node it is the same
// global the renderer resolves the bareword `PastedContent` against.
globalThis.PastedContent = require('../public/js/pasted-content.js');

delete require.cache[require.resolve('../public/js/message-renderer.js')];
const MR = require('../public/js/message-renderer.js');

const FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'pasted-content', 'sample-paste.txt'), 'utf8');
const PASTE_BODY_LINES = globalThis.PastedContent.segments(FIXTURE).find((s) => s.kind === 'paste').text.split('\n');

function textBodyHtml(row) {
  assert.ok(row && typeof row.querySelector === 'function', 'renderConversationEvent returned a card');
  const el = row.querySelector('.msg-text');
  assert.ok(el, 'card exposes a .msg-text body');
  return el.innerHTML;
}

test('Conv user card: a sample paste renders as a literal fenced block, wrapper gone, lines kept', () => {
  const row = MR.renderConversationEvent({
    type: 'user',
    data: { type: 'user', text: FIXTURE, parentUuid: 'p1' },
    timestamp: '2026-10-31T00:00:00.000Z',
  });
  const html = textBodyHtml(row);
  assert.ok(!html.includes('pasted_content'), `no wrapper tag may reach the rendered HTML: ${html.slice(0, 200)}`);
  assert.ok(html.includes('<pre><code>'), 'the paste renders as a fenced code block');
  assert.ok(html.includes('</code></pre>'), 'the fenced block is closed');
  const codeHtml = html.slice(html.indexOf('<pre><code>') + '<pre><code>'.length, html.indexOf('</code></pre>'));
  const codeLines = codeHtml.split('\n');
  assert.equal(codeLines.length, PASTE_BODY_LINES.length,
    `the paste's ${PASTE_BODY_LINES.length} lines stay separate lines`);
  // First/last body lines are HTML-escaping-free, so they compare verbatim.
  assert.equal(codeLines[0], PASTE_BODY_LINES[0]);
  assert.equal(codeLines[codeLines.length - 1], PASTE_BODY_LINES[PASTE_BODY_LINES.length - 1]);
  assert.ok(html.includes('is your approach safe?'), 'the typed text after the paste is still shown');
});

test('Conv assistant card: the same text renders exactly as it did before PastedContent existed', () => {
  const evt = {
    type: 'assistant',
    data: { type: 'assistant', text: FIXTURE, parentUuid: 'a1' },
    timestamp: '2026-10-31T00:00:00.000Z',
  };
  const withHelper = textBodyHtml(MR.renderConversationEvent(evt));
  const saved = globalThis.PastedContent;
  let withoutHelper;
  try {
    delete globalThis.PastedContent;
    withoutHelper = textBodyHtml(MR.renderConversationEvent(evt));
  } finally {
    globalThis.PastedContent = saved;
  }
  assert.equal(withHelper, withoutHelper, 'assistant rendering must not depend on PastedContent');
});

// Bug 1 (phone transcript rendering): a numbered reply `1. foo\n\n2. bar` — items separated by a
// blank line (a LOOSE list) — rendered as "1." then "1.". This shim has no `marked`, so
// formatMsgText takes this very _formatFallbackMarkdown/_collectFallbackList path: the list used to
// end at the blank line (two one-item <ol>s) and never emitted `start`, so `<ol>` renumbered both
// items from 1. CommonMark keeps the SOURCE number of the first item and treats a single blank line
// between items as one loose list; these cases pin that.
test('fallback ordered lists: a loose list stays ONE <ol>, so 1. a / 2. b renders 1. and 2.', () => {
  assert.equal(MR.formatMsgText('1. a\n\n2. b'), '<ol><li>a</li><li>b</li></ol>', 'one list, items in order');
});

test('fallback ordered lists: a paragraph between items starts a new list from the item number', () => {
  assert.equal(MR.formatMsgText('1. a\n\nSome paragraph\n\n2. b'),
    '<ol><li>a</li></ol>\n<p>Some paragraph</p>\n<ol start="2" style="counter-reset: mobile-list 1"><li>b</li></ol>');
});

test('fallback ordered lists: a list that starts at 3 keeps start="3"', () => {
  assert.equal(MR.formatMsgText('3. x'), '<ol start="3" style="counter-reset: mobile-list 2"><li>x</li></ol>');
  assert.ok(!MR.formatMsgText('1. x').includes('start='), 'a list that starts at 1 carries no start attribute');
});

// ---- folded from mobile-markdown-fallback.test.js (test-file-count ceiling): block-scoped so its names stay local ----
{
// Bug 1 (phone transcript rendering): the phone PWA ships no bundled `marked`, so
// public/m/index.html loads public/js/mobile-markdown-fallback.js, which installs
// `window.marked = { parse: parseMarkdown }` (plus a DOMPurify/hljs stand-in when the real ones are
// absent). MR.formatMsgText resolves `marked` to THIS parser, so it is what draws the phone's
// Full-log / By-prompt assistant bubble. The ordered-list branch ended an `<ol>` at the first blank
// line and never emitted `start`, so `1. foo\n\n2. bar` printed "1." twice and `3. x` printed "1.".
//
// The module is a browser IIFE with no exports, so — exactly as public/m/index.html loads it — the
// source is run in a vm realm whose `window` is ours, and the installed API is read back off it.
// The read text is executed (vm.runInContext), never merely grepped.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'mobile-markdown-fallback.js'), 'utf8');
const DOMPURIFY_VENDOR = path.join(__dirname, '..', 'public', 'js', 'vendor', 'dompurify-3.4.17.min.js');

// A template element just real enough for the module's OWN sanitiser: `content.querySelectorAll`
// returns nothing, so sanitize() walks no nodes and returns the template's HTML unchanged. The real
// phone loads the vendored DOMPurify instead (pinned by the allow-list test below).
function templateDocument() {
  return {
    createElement: (tag) => {
      const node = {
        tagName: String(tag || '').toUpperCase(),
        content: { querySelectorAll: () => [] },
        set innerHTML(value) { this._html = String(value == null ? '' : value); },
        get innerHTML() { return this._html || ''; },
      };
      node._html = '';
      return node;
    },
  };
}

function loadPhoneMarkdown() {
  const window = {};
  const sandbox = { window, document: templateDocument(), console };
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'public/js/mobile-markdown-fallback.js' });
  return window;
}

test('the module installs the phone marked / DOMPurify / hljs globals', () => {
  const window = loadPhoneMarkdown();
  assert.equal(typeof window.marked?.parse, 'function', 'window.marked.parse is installed');
  assert.equal(window.__CTM_LOCAL_MARKDOWN_FALLBACK__, true);
  assert.equal(typeof window.DOMPurify.sanitize, 'function');
  assert.equal(typeof window.hljs.highlight, 'function');
});

test('a loose ordered list is ONE <ol>, so 1. a / 2. b renders 1. and 2.', () => {
  const { marked } = loadPhoneMarkdown();
  assert.equal(marked.parse('1. a\n\n2. b'), '<ol><li>a</li><li>b</li></ol>');
  assert.equal(marked.parse('1. foo\n\n2. bar'), '<ol><li>foo</li><li>bar</li></ol>');
});

test('a list that starts at N keeps start="N" (CommonMark)', () => {
  const { marked } = loadPhoneMarkdown();
  assert.equal(marked.parse('3. x'), '<ol start="3" style="counter-reset: mobile-list 2"><li>x</li></ol>');
  assert.equal(marked.parse('1. x'), '<ol><li>x</li></ol>', 'a list that starts at 1 carries no start attribute');
});

test('a paragraph between two numbered items splits the list, and the second keeps its number', () => {
  const { marked } = loadPhoneMarkdown();
  assert.equal(marked.parse('1. a\n\nSome paragraph\n\n2. b'),
    '<ol><li>a</li></ol>\n<p>Some paragraph</p>\n<ol start="2" style="counter-reset: mobile-list 1"><li>b</li></ol>');
});

test('the fallback sanitiser keeps the list start attribute', () => {
  const window = loadPhoneMarkdown();
  const html = window.DOMPurify.sanitize(window.marked.parse('3. x'));
  assert.ok(html.includes('<ol start="3" style="counter-reset: mobile-list 2">'), html);
});

test('the real vendored DOMPurify 3.4.17 keep-list names `start`, so the phone keeps it too', () => {
  const vendor = fs.readFileSync(DOMPURIFY_VENDOR, 'utf8');
  // The attribute allow-list is one dot-joined template literal; `start` must stay a token in it.
  const lists = [...vendor.matchAll(/`([a-z0-9.-]+)`\.split\(`\.`\)/g)].map((match) => match[1].split('.'));
  const attrList = lists.find((tokens) => tokens.includes('spellcheck') && tokens.includes('srclang'));
  assert.ok(attrList, 'the vendored DOMPurify still carries its dot-joined attribute allow-list');
  assert.ok(attrList.includes('start'), 'DOMPurify 3.4.17 keeps `start` on <ol>');
  // The phone draws list numbers with the app.css `mobile-list` counter, seeded by an inline style.
  assert.ok(attrList.includes('style'), 'DOMPurify 3.4.17 keeps `style` (the counter seed)');
});
}

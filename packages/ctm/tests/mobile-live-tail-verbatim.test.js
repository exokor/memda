'use strict';

// @test-inputs: ../public/m/app.js ../public/m/live-tail-copy.js ../public/js/message-renderer.js ../public/js/terminal/clean-copy.js golden/clean-copy/synthetic-command.ansi ../public/js/message-renderer/

// The phone's Live-terminal panel renders the
// terminal TAIL through the chat markdown formatter (`public/m/app.js` `window.MR.formatMsgText`
// at the normal-mode body and the two conversation-mode response bodies). Terminal rows are not
// markdown: a captured command `ls -lhT /var/log/app/current/*/*.log /srv/app/state/*.json
// /srv/app/archive/2026/*/*.gz` rendered as `current//.log … state/*.json … archive/2026//*.gz` —
// the `*…*` pairs became <em> and the asterisks vanished, so (a) the screen was wrong / a copy gave
// a wrong command, and (b) the rows were shorter than painted, so the copy listener left a
// newline mid-command.
//
// Approach: `public/m/app.js` is a browser IIFE with no exports, so the render functions (and their
// transitive helpers) are sliced out with tests/helpers/source-slice.js and run in a vm realm — the
// harness tests/mobile-session-message-card.test.js already uses for this file. The realm's
// `window.MR.formatMsgText` is the REAL phone formatter (public/js/message-renderer.js), so the
// pre-fix tree renders the mangled rows and this test is genuinely RED; after the bodies go
// through `terminalRowsToHtml` and are verbatim. The rendered HTML is then parsed with the
// mr-dom-shim and driven through the REAL copy listener (public/m/live-tail-copy.js), so both halves
// are the shipped code.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource } = require('./helpers/source-slice');
const { installDocument, parseHtmlFragment } = require('./helpers/mr-dom-shim');
const LiveTailCopy = require('../public/m/live-tail-copy.js');
const CleanCopy = require('../public/js/terminal/clean-copy.js');

const ROOT = path.join(__dirname, '..');
const APP_PATH = path.join(ROOT, 'public', 'm', 'app.js');
const APP_SOURCE = fs.readFileSync(APP_PATH, 'utf8');
const FIXTURE = fs.readFileSync(path.join(ROOT, 'tests', 'golden', 'clean-copy', 'synthetic-command.ansi'), 'utf8');

// The page's own escaper (public/m/index.html installs public/js/core/01-util.js#escHtml).
if (typeof globalThis.escHtml !== 'function') {
  globalThis.escHtml = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
// The real phone formatter. The /m/ page loads DOMPurify but NOT `marked`, so its formatMsgText
// falls through to the fallback markdown renderer that turns `*x*` into <em> — the defect.
installDocument();
const MR = require('../public/js/message-renderer.js');

const STRIP_ANSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;

// The server hands the phone rows as an array (server/parts/28-terminal-tail.js
// `_normalizeTerminalTailRows`: ANSI stripped, nbsp -> space, trailing whitespace trimmed), which is
// what `state.detail.liveTail.rows` holds and what cleanTerminalTail() consumes.
function fixtureRows() {
  return FIXTURE.replace(STRIP_ANSI, '').replace(/\r/g, '').split('\n')
    .map((line) => ({ text: line.replace(/ /g, ' ').replace(/\s+$/g, ''), wrapped: false, wrapKnown: false }));
}
const ROWS = fixtureRows();
const TAIL = { text: ROWS.map((row) => row.text).join('\n'), rows: ROWS, timestamp: 0 };

// The 3 wrapped command rows, exactly as the tail painted them (each prefixed by the 2-space
// Ink indent). Derived from the fixture so the expected copy moves with it.
const CMD_START = ROWS.findIndex((row) => row.text.startsWith('  cd /srv/app; while'));
assert.ok(CMD_START >= 0, 'the fixture still carries the command rows');
const CMD_ROWS = ROWS.slice(CMD_START, CMD_START + 3).map((row) => row.text);
const EXPECTED_ONE_LINE = CMD_ROWS.map((row) => row.replace(/^\s{2}/, '')).join(' ');

// All the debounced chat-markdown transforms that must NOT fire in a terminal body.
const MARKDOWN_FORBIDDEN = ['<em>', '</em>', '<strong>', '</strong>', '<code>', '</code>', '<h1>', '<h2>', '<h3>', '<a '];

// --- render half: app.js render functions, sliced verbatim into a vm realm -------------------------
const SLICE_FUNCTIONS = [
  'esc', 'stripAnsi', 'compactPreview', 'normalizeLiveTerminalRows', 'terminalRowsToHtml',
  'cleanLiveTerminalRows', 'isTerminalDividerLine', 'stripTerminalEdgeDecorations',
  'isTerminalCompletionFooterLine', 'isTerminalNonContentLine', 'terminalRowsText', 'cleanTerminalTail',
  'renderLiveTailRow', 'renderLiveTerminalTurn', 'renderLiveTerminalResponse',
];

function loadRenderRealm() {
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    window: { escHtml: globalThis.escHtml, MR: { formatMsgText: (text) => MR.formatMsgText(text) } },
    state: { activeSession: { agent: 'Claude' } },
    // Everything renderLiveTailRow / renderLiveTerminalTurn reach for beyond the sliced helpers.
    visibleLiveTerminalChoiceForTail: () => null,
    shouldHideLiveTailForDurableTranscript: () => false,
    terminalTailCoveredByMessages: () => false,
    messageTime: () => '',
    mobileLiveTurnKey: () => 'k',
    isTimelineTurnExpanded: () => false,
    sessionDeliveryPromptLabel: () => '',
    sessionPeerBodyHtml: () => '',
  };
  vm.createContext(sandbox);
  for (const name of SLICE_FUNCTIONS) {
    vm.runInContext(extractFunctionSource(APP_SOURCE, name, { kind: 'function', sourcePath: APP_PATH }).text, sandbox, { filename: name });
  }
  return sandbox;
}

// The frame always carries the joined `text` alongside `rows` (public/m/app.js updateLiveTail,
// renderLiveTailRow's own `if (!tail?.text) return ''` guard reads it); mirror that for inline rows.
function tailFromRows(rows) {
  return { text: rows.map((row) => row.text).join('\n'), rows, timestamp: 0 };
}

function renderNormalTailHtml(tail = TAIL) {
  const sandbox = loadRenderRealm();
  sandbox.tail = tail;
  return vm.runInContext('renderLiveTailRow(tail, { mode: "normal" })', sandbox);
}

function renderConversationTurnHtml(turn) {
  const sandbox = loadRenderRealm();
  sandbox.turn = turn;
  return vm.runInContext('renderLiveTerminalTurn(turn, tail, 0, 1)', Object.assign(sandbox, { tail: TAIL }));
}

function renderConversationResponseHtml(turn) {
  const sandbox = loadRenderRealm();
  sandbox.turn = turn;
  return vm.runInContext('renderLiveTerminalResponse(turn, tail, 0, 1)', Object.assign(sandbox, { tail: TAIL }));
}

// --- DOM half: the rendered HTML parsed to nodes, then the REAL copy listener ----------------------

// parseHtmlFragment() gives every node a `parentNode`; the copy listener walks `parentElement`.
function setParents(nodes, parent) {
  for (const node of nodes) {
    node.parentNode = parent;
    node.parentElement = parent;
    setParents(node.children || [], node);
  }
}

function bodyNodeOf(html, className) {
  const nodes = parseHtmlFragment(html);
  setParents(nodes, null);
  const stack = [...nodes];
  while (stack.length) {
    const node = stack.shift();
    if (node.nodeType === 1 && String(node.className || '').split(/\s+/).includes(className)) return node;
    for (const child of node.children || []) stack.push(child);
  }
  return null;
}

function collectTextNodes(node, out = []) {
  for (const child of node.children || []) {
    if (child.nodeType === 3) out.push(child);
    else collectTextNodes(child, out);
  }
  return out;
}

function findParagraph(body, needle) {
  const stack = [...(body.children || [])];
  while (stack.length) {
    const node = stack.shift();
    if (node.nodeType === 1 && String(node.tagName || '').toUpperCase() === 'P'
      && String(node.textContent || '').includes(needle)) return node;
    for (const child of node.children || []) stack.push(child);
  }
  return null;
}

// Drives the REAL listener over a selection that opens on `fromNode`'s first character and closes on
// `toNode`'s last. `cols` is what the phone read off the frame (window.CTMLiveTailCols).
function copyOverNodes(body, fromNode, toNode, cols) {
  const savedCols = globalThis.CTMLiveTailCols;
  const savedClean = globalThis.TerminalCleanCopy;
  globalThis.TerminalCleanCopy = CleanCopy;
  globalThis.CTMLiveTailCols = cols;
  try {
    const range = {
      startContainer: fromNode,
      startOffset: 0,
      endContainer: toNode,
      endOffset: toNode.textContent.length,
      commonAncestorContainer: body,
      collapsed: false,
    };
    const listeners = [];
    const doc = {
      getSelection: () => ({ isCollapsed: false, rangeCount: 1, getRangeAt: () => range }),
      addEventListener: (type, fn) => { if (type === 'copy') listeners.push(fn); },
      removeEventListener: () => {},
    };
    const uninstall = LiveTailCopy.installLiveTailCopy(doc);
    const calls = { setData: [], preventDefault: 0 };
    const event = {
      clipboardData: { setData: (type, value) => calls.setData.push([type, value]) },
      preventDefault: () => { calls.preventDefault += 1; },
    };
    for (const fn of listeners) fn(event);
    uninstall();
    return calls;
  } finally {
    globalThis.CTMLiveTailCols = savedCols;
    globalThis.TerminalCleanCopy = savedClean;
  }
}

function copyCommandRows(body, cols) {
  const paragraph = findParagraph(body, 'cd /srv/app; while');
  assert.ok(paragraph, 'the command rows are one paragraph in the rendered body');
  const texts = collectTextNodes(paragraph);
  assert.equal(texts.length, 3, 'the command paragraph holds the 3 wrapped rows');
  return copyOverNodes(body, texts[0], texts[texts.length - 1], cols);
}

function assertNoMarkdown(html) {
  for (const marker of MARKDOWN_FORBIDDEN) {
    assert.ok(!html.includes(marker), `the terminal body must not emit ${marker}: ${html.slice(0, 240)}`);
  }
}

// ------------------------------------------------------------------------------------------------
// The normal-mode tail body is verbatim, and its copy rejoins to one line.
// ------------------------------------------------------------------------------------------------
test('the normal-mode tail body keeps the globs verbatim (no <em>/<strong>)', () => {
  const html = renderNormalTailHtml();
  assert.match(html, /<div class="msg-text message-body live-tail-text terminal-tail-body">/);
  assert.ok(html.includes('/var/log/app/current/*/*.log'), 'the first glob survives');
  assert.ok(html.includes('/srv/app/state/*.json'), 'the second glob survives');
  assert.ok(html.includes('/srv/app/archive/2026/*/*.gz'), 'the third glob survives');
  assertNoMarkdown(html);
});

test('a copy of the 3 command rows is ONE line at cols 202 and at cols 184', () => {
  const body = bodyNodeOf(renderNormalTailHtml(), 'terminal-tail-body');
  assert.ok(body, 'the rendered body is present');

  const at202 = copyCommandRows(body, 202);
  assert.equal(at202.preventDefault, 1, 'the listener handles the copy');
  assert.deepEqual(at202.setData, [['text/plain', EXPECTED_ONE_LINE]]);
  assert.equal(EXPECTED_ONE_LINE.indexOf('\n'), -1, 'the expected command is one line');

  const at184 = copyCommandRows(body, 184);
  assert.equal(at184.preventDefault, 1, 'the listener handles the copy at the reflowed width too');
  assert.deepEqual(at184.setData, [['text/plain', EXPECTED_ONE_LINE]]);
  assert.equal(at184.setData[0][1].indexOf('\n'), -1, 'no newline survives at cols 184');
});

// ------------------------------------------------------------------------------------------------
// The conversation-mode response bodies are the same raw terminal rows.
// ------------------------------------------------------------------------------------------------
test('a conversation assistant turn (.live-tail-text) is verbatim', () => {
  const html = renderConversationTurnHtml({ role: 'assistant', text: CMD_ROWS.join('\n') });
  assert.match(html, /<div class="message-body live-tail-text">/);
  assert.ok(html.includes('/var/log/app/current/*/*.log') && html.includes('/srv/app/state/*.json') && html.includes('/srv/app/archive/2026/*/*.gz'));
  assertNoMarkdown(html);

  const body = bodyNodeOf(html, 'live-tail-text');
  const copy = copyCommandRows(body, 202);
  assert.deepEqual(copy.setData, [['text/plain', EXPECTED_ONE_LINE]]);
});

test('renderLiveTerminalResponse (.live-tail-text) is verbatim', () => {
  const html = renderConversationResponseHtml({ role: 'assistant', text: CMD_ROWS.join('\n') });
  assert.match(html, /<div class="msg-text live-tail-text">/);
  assert.ok(html.includes('/var/log/app/current/*/*.log') && html.includes('/srv/app/state/*.json') && html.includes('/srv/app/archive/2026/*/*.gz'));
  assertNoMarkdown(html);

  const body = bodyNodeOf(html, 'live-tail-text');
  const copy = copyCommandRows(body, 202);
  assert.equal(copy.preventDefault, 1);
  assert.equal(copy.setData[0][1], EXPECTED_ONE_LINE);
});

// ------------------------------------------------------------------------------------------------
// Unlisted shapes — probe beyond the fixture.
// ------------------------------------------------------------------------------------------------
test('unlisted: backticks, underscores, `#` and `[x](y)` are literal chars, not markup', () => {
  const html = renderNormalTailHtml(tailFromRows([
    { text: '  run `npm test` on src/my_file.js # comment', wrapped: false, wrapKnown: true },
    { text: '  see [docs](http://example.com) and a_b_c', wrapped: false, wrapKnown: true },
  ]));
  assert.ok(html.includes('`npm test`'), 'backticks kept literally');
  assert.ok(html.includes('src/my_file.js'), 'underscores kept');
  assert.ok(html.includes('# comment'), 'the hash is not a heading');
  assert.ok(html.includes('[docs](http://example.com)'), 'the link source is not turned into an <a>');
  assertNoMarkdown(html);
});

test('unlisted: HTML metacharacters in a row are escaped, never emitted raw', () => {
  const html = renderNormalTailHtml(tailFromRows([
    { text: '  echo "<script>alert(1)</script>" && a < b', wrapped: false, wrapKnown: true },
  ]));
  assert.ok(!html.includes('<script>'), 'no raw script tag');
  assert.ok(html.includes('&lt;script&gt;'), 'the tag is escaped');
  assert.ok(html.includes('&amp;&amp;'), 'the ampersand is escaped');
  assertNoMarkdown(html);
});

test('unlisted: a blank row separates runs, and a genuine newline between short rows is kept', () => {
  const html = renderNormalTailHtml(tailFromRows([
    { text: 'first command line', wrapped: false, wrapKnown: true },
    { text: 'second command line', wrapped: false, wrapKnown: true },
    { text: '', wrapped: false, wrapKnown: true },
    { text: 'a separate paragraph', wrapped: false, wrapKnown: true },
  ]));
  const body = bodyNodeOf(html, 'terminal-tail-body');
  const paragraphs = (body.children || []).filter((node) => node.nodeType === 1);
  assert.equal(paragraphs.length, 2, 'one <p> per blank-line-separated run');

  // Copying only the two short rows on a 202-column tail keeps them on two lines (they are not wrapped).
  const texts = collectTextNodes(paragraphs[0]);
  const copy = copyOverNodes(body, texts[0], texts[texts.length - 1], 202);
  assert.equal(copy.setData[0][1], 'first command line\nsecond command line');
});

test('unlisted: a tail reflowed at 184 columns still rejoins to the one-line command', () => {
  // The server re-paints the tail at the session width; a genuine reflow splits the 443-char command
  // into more rows, and the listener (edge = cols - 1 = 183) must rejoin them.
  const reflowed = wrapAt(EXPECTED_ONE_LINE, 184).map((text) => ({ text, wrapped: false, wrapKnown: true }));
  const body = bodyNodeOf(renderNormalTailHtml(tailFromRows(reflowed)), 'terminal-tail-body');
  const texts = collectTextNodes(body);
  const copy = copyOverNodes(body, texts[0], texts[texts.length - 1], 184);
  assert.equal(copy.preventDefault, 1);
  assert.equal(copy.setData[0][1], EXPECTED_ONE_LINE);
  assert.equal(copy.setData[0][1].indexOf('\n'), -1, '0 newlines at 184 columns');
});

test('unlisted: a prompt body (the already-verbatim user path) is unchanged', () => {
  const html = renderConversationTurnHtml({ role: 'user', text: 'ls -lhT */*.db' });
  assert.match(html, /<div class="message-body live-terminal-prompt-text">/);
  assert.ok(html.includes('ls -lhT */*.db'), 'the prompt keeps its glob');
  assertNoMarkdown(html);
});

// Greedy terminal wrap (as a TUI paints it): fill to `width`, break at the last space, strip it.
function wrapAt(text, width) {
  const rows = [];
  let rest = String(text);
  while (rest.length > width) {
    let cut = rest.lastIndexOf(' ', width);
    if (cut <= 0) cut = width;
    rows.push(rest.slice(0, cut));
    rest = rest.slice(cut + 1);
  }
  if (rest) rows.push(rest);
  return rows;
}

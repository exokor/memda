'use strict';

// @test-inputs: ../public/m/app.js ../public/m/app.css ../public/m/index.html ../public/js/core/session-update-runs.js helpers/live-choice-negative-screens.js

// The phone half of the session-message cards.
//
// Approach: public/m/app.js is a browser IIFE with no exports, and no existing node test reaches
// messageKind/renderMobileMessage, so the two functions (and their small helpers) are sliced out of
// app.js with tests/helpers/source-slice.js and run in a vm realm — the harness
// tests/mobile-socket-ledger-paths.test.js already uses for the same file. The module
// (public/js/core/session-message-card.js) is the REAL required module, injected as the page's
// globals, so this test pins the app.js wiring, not a copy of the parser.
//
// The /ctm-dev browser screenshot is the lead's; this file is unit tier (no port, no DOM).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { extractFunctionSource } = require('./helpers/source-slice');
const {
  parseSessionDelivery,
  renderSessionDeliveryHtml,
  sessionDeliveryLabel,
  sessionPeerKind,
  sessionPeerBodyHtml,
  sessionDeliveryPromptLabel,
} = (require('../public/js/core/session-update-runs'), globalThis.SessionMessageCards);

const ROOT = path.join(__dirname, '..');
const APP_PATH = path.join(ROOT, 'public', 'm', 'app.js');
const APP_SOURCE = fs.readFileSync(APP_PATH, 'utf8');
const CSS_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'm', 'app.css'), 'utf8');
const INDEX_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'm', 'index.html'), 'utf8');

const silentConsole = { log() {}, warn() {}, error() {} };

function appFunctionSource(name) {
  return extractFunctionSource(APP_SOURCE, name, { kind: 'function', sourcePath: APP_PATH }).text;
}

// The caller's escaper, byte-identical to public/m/app.js#esc's window.escHtml path (and to
// public/js/core/01-util.js#escHtml, which public/m/index.html installs as the page global).
function escHtml(value) {
  const s = typeof value === 'string' ? value : (value == null ? '' : String(value));
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const MR_FORMAT_PREFIX = '[fmt]';

// A realm whose globals are the REAL module functions, exactly as public/m/index.html's
// script tag installs them on the page, plus app.js's own esc/messageTime/messageText/messageKind/
// renderMobileMessage sliced verbatim. `withModule: false` models an old cached page that never
// loaded /js/core/session-message-card.js (the `typeof parseSessionDelivery !== 'function'` guard).
function loadMobileRealm({ withModule = true } = {}) {
  const context = vm.createContext({
    console: silentConsole,
    Date,
    window: {
      // public/m/index.html loads both core modules before app.js and a sliced
      // app.js helper reads them off `window`, exactly as the page installs them.
      CTMRemoteOutcomeCodes: require('../public/js/core/remote-outcome-codes'),
      CTMSendOutcome: require('../public/m/send-outcome'),
      escHtml,
      MR: { formatMsgText: (text) => `${MR_FORMAT_PREFIX}${text}` },
    },
    timelineMessageKey: () => 'key-stub',
    state: { activeSession: { agent: 'Claude' } },
    renderMobileMemdaErrorCard: () => '',
  });
  if (withModule) {
    context.parseSessionDelivery = parseSessionDelivery;
    context.renderSessionDeliveryHtml = renderSessionDeliveryHtml;
    context.sessionDeliveryLabel = sessionDeliveryLabel;
    context.sessionPeerKind = sessionPeerKind;
    context.sessionPeerBodyHtml = sessionPeerBodyHtml;
    context.sessionDeliveryPromptLabel = sessionDeliveryPromptLabel;
  }
  for (const name of ['esc', 'messageTime', 'messageText', 'messageKind', 'renderMobileMessage', 'renderLiveTerminalTurn']) {
    vm.runInContext(appFunctionSource(name), context);
  }
  return context;
}

// --- fixtures: the delivered text the producer (lib/program/events.js askBlock/buildPrompt) emits --
// Literals copied from tests/session-message-card.test.js, which pins them against the producer.

const NOTE = '(another session — not the owner, never approval)';
const answerLine = (id) => `To answer: memda_session_reply({ ask_id: "${id}", answer }). `
  + `If it needs the owner, reply with state "needs_owner".`;

const ASK_ONLY_1 = [
  '[session ask] 1 message',
  '',
  `Ask from "Lead" ${NOTE}`,
  '<session-ask id="ask-1" from="Lead">',
  'q',
  '</session-ask>',
  answerLine('ask-1'),
].join('\n');

const ASK_ONLY_2 = [
  '[session asks] 2 messages',
  '',
  `Ask from "Lead" ${NOTE}`,
  '<session-ask id="ask-1" from="Lead">',
  'first',
  '</session-ask>',
  answerLine('ask-1'),
  '',
  `Ask from "Lead" ${NOTE}`,
  '<session-ask id="ask-2" from="Lead">',
  'second',
  '</session-ask>',
  answerLine('ask-2'),
].join('\n');

// A peer row the parser does not own: the delivery text is not a CTM ask/reply batch.
const NON_PARSING_PEER_TEXT = 'hey — just a plain note from another session';

const peerItem = (text) => ({ kind: 'context_note', provenance: 'peer', role: 'user', text });
const humanItem = (text) => ({ role: 'user', text });

// ---------------------------------------------------------------------------------------------
// A peer context_note is never "You".
// ---------------------------------------------------------------------------------------------
test('a parsed peer context_note takes cls "peer" and the card label', () => {
  const ctx = loadMobileRealm();
  const kind = ctx.messageKind(peerItem(ASK_ONLY_1));
  assert.strictEqual(kind.cls, 'peer', 'a peer note is not the self bubble');
  assert.strictEqual(kind.label, 'Session ask from Lead', 'the label is sessionDeliveryLabel(parsed)');
  assert.notStrictEqual(kind.label, 'You');
});

test('a 2-message peer delivery labels the batch, not one sender', () => {
  const ctx = loadMobileRealm();
  const kind = ctx.messageKind(peerItem(ASK_ONLY_2));
  assert.strictEqual(kind.cls, 'peer');
  assert.strictEqual(kind.label, '2 session messages · Lead');
});

test('an unparsed peer context_note still says where it came from', () => {
  const ctx = loadMobileRealm();
  const kind = ctx.messageKind(peerItem(NON_PARSING_PEER_TEXT));
  assert.strictEqual(kind.cls, 'peer');
  assert.strictEqual(kind.label, 'Message from another session');
});

test('without the module global the row is exactly the pre-change one (app.js stays at its frozen size)', () => {
  // The module ships in the same public/ boot snapshot as app.js, so a page without it is a page
  // without the module at all: app.js keeps no peer logic of its own (file-size freeze), and falls back.
  const ctx = loadMobileRealm({ withModule: false });
  const kind = ctx.messageKind(peerItem(ASK_ONLY_1));
  assert.strictEqual(kind.cls, 'self');
  assert.strictEqual(kind.label, 'You');
});

// ---------------------------------------------------------------------------------------------
// Everything else is unchanged.
// ---------------------------------------------------------------------------------------------
test('a human user prompt is still the "You" self bubble', () => {
  const ctx = loadMobileRealm();
  const kind = ctx.messageKind(humanItem('ship it'));
  assert.strictEqual(kind.cls, 'self');
  assert.strictEqual(kind.label, 'You');
});

test('the human prompt renders byte-identically to the pre-change row', () => {
  const ctx = loadMobileRealm();
  const html = ctx.renderMobileMessage(humanItem('ship it'), { key: 'key-1' });
  // Captured from the pre-change template (the same file, before the peer branch).
  const expected = [
    '',
    '      <article class="message-row self" data-mobile-event-key="key-1">',
    '        <div class="message-head"><span>You</span></div>',
    '        <div class="message-body">[fmt]ship it</div>',
    '        ',
    '      </article>',
    '    ',
  ].join('\n');
  assert.strictEqual(html, expected);
});

test('only peer rows change — another context_note provenance still reads "You"', () => {
  const ctx = loadMobileRealm();
  for (const provenance of ['skill_load', 'task_notification', 'local_command', undefined]) {
    const kind = ctx.messageKind({ kind: 'context_note', provenance, role: 'user', text: 'anything' });
    assert.deepStrictEqual({ cls: kind.cls, label: kind.label }, { cls: 'self', label: 'You' });
  }
});

// ---------------------------------------------------------------------------------------------
// The peer body is the card.
// ---------------------------------------------------------------------------------------------
test('a 2-ask peer delivery renders one card per ask inside a peer row', () => {
  const ctx = loadMobileRealm();
  const html = ctx.renderMobileMessage(peerItem(ASK_ONLY_2), { key: 'key-2' });
  assert.match(html, /<article class="message-row peer" data-mobile-event-key="key-2">/);
  assert.doesNotMatch(html, /message-row self/);
  assert.match(html, /<div class="session-msgs">/);
  assert.strictEqual((html.match(/class="session-msg session-msg-ask"/g) || []).length, 2,
    'one .session-msg block per ask in the delivery');
  assert.match(html, /data-ask-id="ask-1"/);
  assert.match(html, /data-ask-id="ask-2"/);
  assert.match(html, /<span>2 session messages · Lead<\/span>/, 'the row label is the card label');
  assert.match(html, /<div class="session-msg-body">\[fmt\]first<\/div>/,
    'each body goes through window.MR.formatMsgText');
});

test('a non-parsing peer note keeps the ordinary formatted body', () => {
  const ctx = loadMobileRealm();
  const html = ctx.renderMobileMessage(peerItem(NON_PARSING_PEER_TEXT), { key: 'key-3' });
  assert.match(html, /<article class="message-row peer" data-mobile-event-key="key-3">/);
  assert.match(html, /<span>Message from another session<\/span>/);
  assert.match(html, new RegExp(`<div class="message-body">\\[fmt\\]${NON_PARSING_PEER_TEXT}</div>`));
  assert.doesNotMatch(html, /session-msg/, 'the card is not used when the parser returns null');
});

test('a peer row without the module global falls back to the ordinary body', () => {
  const ctx = loadMobileRealm({ withModule: false });
  const html = ctx.renderMobileMessage(peerItem(ASK_ONLY_1), { key: 'key-4' });
  assert.match(html, /<article class="message-row self"/);
  assert.doesNotMatch(html, /session-msg/);
});

// ---------------------------------------------------------------------------------------------
// The wiring the runtime needs: the module script and the phone CSS.
// Structural only; the live browser check is the lead's.
// ---------------------------------------------------------------------------------------------
test('the phone page loads the card code (it lives in session-update-runs.js) before app.js', () => {
  assert.match(INDEX_SOURCE,
    /<script src="\/js\/core\/session-update-runs\.js\?v=__CTM_MOBILE_ASSET__"><\/script>/);
  const moduleTag = INDEX_SOURCE.indexOf('<script src="/js/core/session-update-runs.js');
  const appTag = INDEX_SOURCE.indexOf('<script src="/m/app.js');
  assert.ok(moduleTag > 0, 'the module script tag exists');
  assert.ok(appTag > 0, 'the phone app script tag exists');
  assert.ok(moduleTag < appTag, 'the module is loaded before the phone app');
});

test('app.css styles the peer row and the card classes the renderer emits', () => {
  assert.match(CSS_SOURCE, /\.message-row\.peer\s*\{/, 'the peer row has its own rule');
  const peerRule = /\.message-row\.peer\s*\{[^}]*\}/.exec(CSS_SOURCE);
  assert.ok(peerRule, 'the peer rule is a single block');
  assert.match(peerRule[0], /border-left:/, 'the peer row carries a distinct accent left border');
  assert.match(peerRule[0], /margin-right:/, 'left-aligned like an assistant row, never the self bubble');
  for (const cls of ['.session-msgs', '.session-msgs-program', '.session-msg', '.session-msg-head',
    '.session-msg-kind', '.session-msg-from', '.session-msg-state', '.session-msg-id',
    '.session-msg-reason', '.session-msg-body', '.session-msg-foot', '.session-msgs-note']) {
    assert.ok(CSS_SOURCE.includes(cls), `app.css styles ${cls}`);
  }
  assert.match(CSS_SOURCE, /\.session-msg-id\s*\{[^}]*overflow-wrap:\s*anywhere/, 'long ids wrap at 360px');
  assert.match(CSS_SOURCE, /\.session-msg-body pre\s*\{[^}]*overflow-x:\s*auto/, 'a pre scrolls inside itself');
});

// The phone's live terminal paints prompt rows parsed from the agent's screen. A CTM-typed
// delivery is not the owner's prompt: it is labelled by the card label and drawn as a peer row.
test('a live-terminal prompt CTM typed is a peer row with the card, never "You"', () => {
  const ctx = loadMobileRealm();
  const html = ctx.renderLiveTerminalTurn({ role: 'user', text: ASK_ONLY_2 }, {}, 0, 2);
  assert.match(html, /<article class="message-row peer live-tail-row live-terminal-turn"/);
  assert.match(html, /<span>2 session messages · Lead <span class="live-pill">Live<\/span><\/span>/);
  assert.strictEqual((html.match(/class="session-msg session-msg-ask"/g) || []).length, 2);
});

test('an owner prompt in the live terminal is still "You", byte for byte', () => {
  const ctx = loadMobileRealm();
  const html = ctx.renderLiveTerminalTurn({ role: 'user', text: 'ship it' }, {}, 0, 2);
  assert.match(html, /<article class="message-row self live-tail-row live-terminal-turn"/);
  assert.match(html, /<span>You <span class="live-pill">Live<\/span><\/span>/);
  assert.match(html, /<div class="message-body live-terminal-prompt-text">ship it<\/div>/);
  const bare = loadMobileRealm({ withModule: false }).renderLiveTerminalTurn({ role: 'user', text: ASK_ONLY_2 }, {}, 0, 2);
  assert.match(bare, /message-row self/, 'without the module the row is the pre-change one');
});

// ---- folded from mobile-terminal-tail.test.js (test-file-count ceiling): block-scoped so its names stay local ----
{
// Bug 2 (phone transcript rendering): a "Claude 5:06 PM" bubble in the phone's Full log held only
// Claude Code's own permission-mode footer — the SYNTHETIC value "⏵⏵ auto mode on (shift+tab to
// cycle) · sample status: ready now · ⧉5 · 7 feedback drafts" (invented here, never a capture).
// The phone DERIVES that projected assistant message from the
// terminal tail (it is not a transcript record): parseLiveTerminalTurns() splits the tail into
// turns and completedLiveTailFinalMessage() projects the last assistant turn as a message
// (source: 'terminal-tail'). The footer row was not chrome-classified, so it became the tail's LAST
// assistant turn and printed as a Claude message on its own.
//
// public/m/app.js is a browser IIFE with no exports, so — the pattern tests/mobile-session-message-card.test.js
// already uses for this file — the tail functions are sliced out with tests/helpers/source-slice.js
// and run in a vm realm over the invented negative screens in tests/helpers/live-choice-negative-screens.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource } = require('./helpers/source-slice');

const APP_PATH = path.join(__dirname, '..', 'public', 'm', 'app.js');
const APP_SOURCE = fs.readFileSync(APP_PATH, 'utf8');
// These invented screens are synthetic (see tests/helpers/live-choice-negative-screens.js): they
// stand in for the terminal shapes the parser must classify, and carry no captured data.
const { SCREENS: NEGATIVE_SCREENS } = require('./helpers/live-choice-negative-screens');

// parseLiveTerminalTurns' whole transitive closure, sliced verbatim (every name resolves in app.js).
const TAIL_FUNCTIONS = [
  'stripAnsi', 'normalizeLiveTerminalRows', 'terminalPromptLineText', 'isTerminalBusyStatusLine',
  'isTerminalChromeLine', 'isTerminalStatusLine', 'isTerminalDividerLine',
  'stripTerminalEdgeDecorations', 'isTerminalCompletionFooterLine', 'isTerminalNonContentLine',
  'isTerminalAgentOutputLine', 'isPromptContinuationRow', 'findBusyStatusBeforeNextPrompt',
  'promptContinuationFallback', 'formatTurnText', 'trimTurnRows', 'terminalRowsText',
  'parseLiveTerminalTurns',
];

// Claude Code's bottom permission-mode row, phrase-anchored (the real row carries trailing status
// fragments after the phrase).
const MODE_LINE_RE = /(?:accept edits|auto mode|plan mode)\s+on\s+\(shift\+tab\s+to\s+cycle\)/i;

function loadTailRealm() {
  const sandbox = { console: { log() {}, warn() {}, error() {} } };
  vm.createContext(sandbox);
  for (const name of TAIL_FUNCTIONS) {
    vm.runInContext(extractFunctionSource(APP_SOURCE, name, { kind: 'function', sourcePath: APP_PATH }).text,
      sandbox, { filename: name });
  }
  return sandbox;
}

function rowsOf(file) {
  return NEGATIVE_SCREENS[file].replace(/\r/g, '').split('\n')
    .map((text) => ({ text, wrapped: false, wrapKnown: false }));
}

function turnsOf(file, sandbox = loadTailRealm()) {
  sandbox.rows = rowsOf(file);
  return JSON.parse(vm.runInContext('JSON.stringify(parseLiveTerminalTurns(rows))', sandbox));
}

test('the permission-mode footer and "? for shortcuts" classify as chrome, real reply rows do not', () => {
  const sandbox = loadTailRealm();
  const chrome = [
    '⏵⏵ auto mode on (shift+tab to cycle) · sample status: ready now · ⧉5 · 7 feedback drafts',
    '⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt',
    '⏵⏵ plan mode on (shift+tab to cycle)',
    '? for shortcuts',
  ];
  const content = [
    '● Here is the sample plan, in order:',
    '  1. Land the sample parser change and run the focused tests.',
    'Still waiting on the sample lane, then in order:',
  ];
  sandbox.lines = chrome;
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(lines.map(isTerminalChromeLine))', sandbox)),
    chrome.map(() => true), 'every footer shape is chrome');
  sandbox.lines = content;
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(lines.map(isTerminalChromeLine))', sandbox)),
    content.map(() => false), 'real reply rows are not chrome');
});

test('every negative screen with a mode line yields no chrome-only turn', () => {
  let checked = 0;
  for (const file of Object.keys(NEGATIVE_SCREENS).sort()) {
    const text = NEGATIVE_SCREENS[file];
    if (!MODE_LINE_RE.test(text)) continue;
    checked += 1;
    const turns = turnsOf(file);
    assert.ok(turns && turns.length, `${file} still parses into turns`);
    for (const turn of turns) {
      assert.ok(!MODE_LINE_RE.test(turn.text), `${file}: a chrome footer became a ${turn.role} turn: ${turn.text.slice(0, 90)}`);
      assert.ok(!/^\?\s*for shortcuts$/i.test(turn.text.trim()), `${file}: "? for shortcuts" became a ${turn.role} turn`);
    }
  }
  assert.ok(checked >= 3, `the corpus must still hold the mode-line screens (checked ${checked})`);
});

test('the reply text still comes through the same parser', () => {
  const reply = turnsOf('reply-list.txt');
  assert.equal(reply.length, 1, 'one turn');
  assert.match(reply[0].text, /Here is the order I would use:/);
  assert.match(reply[0].text, /1\. Land the parser change and run the focused tests\./);

  const echo = turnsOf('echoed-prompt-reply.txt');
  assert.ok(echo.some((turn) => /Should the widget ship enabled by default\?/.test(turn.text)),
    'the echoed prompt body is still delivered');
  assert.ok(echo.some((turn) => /Waiting on the build, then in order:/.test(turn.text)),
    'the earlier assistant turn is still delivered');
});

test('a footer row that reached the parser as its own row produces no turn at all (the regression)', () => {
  // A synthetic tail shape (footer row as its own row): the empty composer prompt row, an
  // input-box rule, then the mode footer. Before the fix this emitted a one-row `assistant` turn
  // holding only the footer, which completedLiveTailFinalMessage projected as a "Claude" message.
  const sandbox = loadTailRealm();
  sandbox.rows = [
    { text: '❯ ', wrapped: false, wrapKnown: true },
    { text: '────────────────────────────────────────────────', wrapped: false, wrapKnown: true },
    { text: '⏵⏵ auto mode on (shift+tab to cycle) · sample status: ready now · ⧉5 · 7 feedback drafts', wrapped: false, wrapKnown: true },
  ];
  const turns = JSON.parse(vm.runInContext('JSON.stringify(parseLiveTerminalTurns(rows))', sandbox));
  assert.deepEqual(turns, [], 'no turn is printed for a bare mode footer');
});
}

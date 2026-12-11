'use strict';

// A turn's own durable terminal record must outrank the bare
// "Waiting for Memda response…" / "No response yet" defaults,
// and a failed turn's trailing assistant text must never be promoted to a
// "Final answer" card. This file covers both the pure decision
// logic (turnTerminalPresentation / turnResponseSummary /
// projectAssistantResponseParts — no DOM needed, same pattern as
// tests/memda-turn-summary.test.js) and the DOM wiring (renderMemdaTurn's
// empty-state branch, renderTurnAnswerMessage's answer-vs-panel branch —
// same minimal element() stub pattern as tests/memda-goal-strip.test.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { loadMemdaSessionDependencies } = require('./helpers/load-memda-session-dependencies');

function loadPure() {
  const source = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const noop = new Proxy(function () {}, { get: () => noop, apply: () => noop });
  const sandbox = {
    window: { MR: { classifyMessage: () => 'normal' } }, document: new Proxy({}, { get: () => noop }),
    navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    send: () => true, state: { sessions: new Map() }, escHtml: String,
    DOMPurify: { sanitize: String }, console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  loadMemdaSessionDependencies(sandbox);
  vm.runInNewContext(source, sandbox);
  return sandbox.window.MemdaSession;
}

function element(tag = 'div') {
  const node = {
    tagName: tag.toUpperCase(),
    nodeType: 1,
    children: [],
    dataset: {},
    style: {},
    hidden: false,
    className: '',
    textContent: '',
    _innerHTML: '',
    attributes: {},
    listeners: {},
    parentNode: null,
    get childNodes() { return this.children; },
    get firstChild() { return this.children[0] || null; },
    get innerHTML() { return this._innerHTML; },
    set innerHTML(value) { this._innerHTML = String(value == null ? '' : value); },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    insertBefore(newNode, refNode) {
      const idx = refNode ? this.children.indexOf(refNode) : -1;
      if (idx < 0) this.children.push(newNode); else this.children.splice(idx, 0, newNode);
      newNode.parentNode = this;
      return newNode;
    },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name] != null ? this.attributes[name] : null; },
    addEventListener(name, fn) { this.listeners[name] = fn; },
    click() { if (this.listeners.click) this.listeners.click({ preventDefault() {}, stopPropagation() {} }); },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
    querySelectorAll(selector) {
      const wantClass = selector.charAt(0) === '.' ? selector.slice(1) : null;
      const wantTag = wantClass ? null : selector.toUpperCase();
      const matches = [];
      const walk = (current) => (current.children || []).forEach((child) => {
        const classes = String(child.className || '').split(/\s+/);
        if ((wantClass && classes.includes(wantClass)) || (wantTag && child.tagName === wantTag)) matches.push(child);
        walk(child);
      });
      walk(this);
      return matches;
    },
    closest() { return null; },
  };
  node.classList = {
    add(...names) {
      const set = new Set(String(node.className || '').split(/\s+/).filter(Boolean));
      names.forEach((n) => set.add(n));
      node.className = Array.from(set).join(' ');
    },
    contains(name) { return String(node.className || '').split(/\s+/).includes(name); },
  };
  return node;
}

function loadDomHarness() {
  const elements = new Map();
  const state = { sessions: new Map(), token: 'ui-token' };
  const sandbox = {
    window: {
      MR: { formatMsgText: (text) => String(text || '') },
      CTM_AGENT_UI_FLAGS: { sharedRenderer: false },
    },
    document: {
      createElement: element,
      createDocumentFragment: () => element(),
      getElementById: (id) => elements.get(id) || null,
      addEventListener() {},
      body: element(),
    },
    navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    Date,
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    send: () => true,
    state,
    escHtml: String,
    DOMPurify: { sanitize: String },
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/memda-history-request-registry.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/memda-history-operation-controller.js'), 'utf8'), context);
  // turnResponseSummary now calls sessionRuntimeHelpers().turnTerminalOf --
  // load the same runtime-helpers script the pure-decision harness above gets via
  // loadMemdaSessionDependencies, or MemdaSessionRuntimeHelpers is undefined here.
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/memda-session-runtime-helpers.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8'), context);
  return { WS: sandbox.window.MemdaSession, state, elements };
}

// ---------- pure decision logic ----------

test('turnTerminalPresentation finds a terminal record on a response row (last one wins)', () => {
  const WS = loadPure();
  const turn = {
    kind: 'prompt',
    responses: [
      { message: { role: 'assistant', metadata: {} } },
      { message: { role: 'assistant', liveActivity: true, metadata: { terminal: { status: 'failed', reason: 'provider_error' } } } },
    ],
  };
  const presentation = WS._turnTerminalPresentationForTest(turn);
  assert.ok(presentation, 'expected a presentation for a turn whose last response carries a terminal record');
  assert.equal(presentation.family, 'failed');
});

test('turnTerminalPresentation falls back to the PROMPT message when the turn produced zero response rows', () => {
  // _attachMemdaTurnTerminal (lib/memda-ctm-history.js)
  // attaches terminal onto "whichever message the fold most recently produced" —
  // for a turn that never produced a single response row, that's the turn's own
  // prompt message.
  const WS = loadPure();
  const turn = {
    kind: 'prompt',
    prompt: { message: { role: 'user', metadata: { terminal: { status: 'failed', reason: 'provider_deadline' } } } },
    responses: [],
  };
  const presentation = WS._turnTerminalPresentationForTest(turn);
  assert.ok(presentation, 'zero-response turn with a terminal record on its prompt must still resolve a presentation');
  assert.equal(presentation.family, 'failed');
});

test('turnTerminalPresentation returns null with no terminal record anywhere in the turn', () => {
  const WS = loadPure();
  assert.equal(WS._turnTerminalPresentationForTest({ kind: 'prompt', responses: [] }), null);
  assert.equal(WS._turnTerminalPresentationForTest({
    kind: 'prompt',
    prompt: { message: { role: 'user', metadata: {} } },
    responses: [{ message: { role: 'assistant', metadata: {} } }],
  }), null);
});

test('turnResponseSummary: a failed terminal turn with zero responses never says "No response yet"', () => {
  const WS = loadPure();
  const turn = {
    kind: 'prompt',
    prompt: { message: { role: 'user', metadata: { terminal: { status: 'failed', reason: 'provider_error' } } } },
    responses: [],
  };
  const summary = WS._turnResponseSummaryForTest(turn, 'session-1');
  assert.doesNotMatch(summary, /No response yet/);
  assert.match(summary, /⛔/);
  // A `failed` terminal reads "Run failed", not "Run interrupted".
  assert.match(summary, /Run failed/);
});

test('turnResponseSummary: a terminal found only by turnId (not on '
  + 'turn.responses/turn.prompt) still renders in the header, matching the body '
  + '(sessionRuntimeHelpers().turnTerminalOf)', () => {
  const WS = loadPure();
  const promptUuid = 'prompt-uuid-1';
  const turn = {
    kind: 'prompt',
    prompt: { message: { role: 'user', uuid: promptUuid, metadata: {} } },
    responses: [],
  };
  // The terminal lives on a row ELSEWHERE in the transcript, tagged with metadata.turnId —
  // exactly the shape the legacy turn.responses/turn.prompt scan (turnTerminalPresentation)
  // never found, which is why the header used to say "No response yet" next to a Failed card
  // in the body.
  const messages = [{ role: 'assistant', metadata: { turnId: promptUuid, terminal: { status: 'failed', reason: 'provider_error' } } }];
  const summary = WS._turnResponseSummaryForTest(turn, 'session-1', { messages });
  assert.doesNotMatch(summary, /No response yet/);
  assert.match(summary, /⛔/);
  assert.match(summary, /Run failed/);
});

test('turnResponseSummary: an empty turn with no terminal record still says "No response recorded" '
  + '(regression guard; renamed from "No response yet" for header/body parity)', () => {
  const WS = loadPure();
  const turn = { kind: 'prompt', prompt: { message: { role: 'user', metadata: {} } }, responses: [] };
  assert.equal(WS._turnResponseSummaryForTest(turn, 'session-1'), 'No response recorded');
});

test('turnResponseSummary: unchanged for a normal turn with real responses (parity at the summary level)', () => {
  const WS = loadPure();
  const responses = [
    { message: { role: 'assistant', content: 'answer', toolCalls: [] } },
  ];
  assert.equal(WS._turnResponseSummaryForTest({ kind: 'prompt', responses }, 'session-1'), '1 answer');
});

// turnResponseSummary used to count EVERY assistant row with text as an
// answer, so a v2 turn with a real final answer plus its own turn-owned reasoning rows
// (kind: assistant_reasoning, rendered separately inside the turn's Thinking disclosure,
// never as a card) reported "2 answers" instead of "1 answer". Rows whose
// v2KindRenderer is 'turn-reasoning'/'turn-terminal' are neither answers, notes, nor
// visible responses -- they must be skipped entirely.
test('turnResponseSummary: a turn with a real final answer plus turn-owned '
  + 'reasoning rows reports "1 answer", not "2 answers"', () => {
  const WS = loadPure();
  const responses = [
    { message: { role: 'assistant', kind: 'assistant_reasoning', content: 'thinking about it' } },
    { message: { role: 'assistant', kind: 'assistant_reasoning', content: 'still thinking' } },
    { message: { role: 'assistant', kind: 'assistant_final', content: 'the final answer' } },
  ];
  const summary = WS._turnResponseSummaryForTest({ kind: 'prompt', responses }, 'session-1');
  assert.equal(summary, '1 answer', `expected exactly "1 answer" for prompt + 2 reasoning + final, got "${summary}"`);
});

test('projectAssistantResponseParts: default behavior (no terminal arg) is unchanged — trailing text still promotes to answer', () => {
  const WS = loadPure();
  const msg = { role: 'assistant', content: 'Here is the answer.' };
  const parts = WS._projectAssistantResponsePartsForTest(msg, null);
  assert.equal(parts.answer, 'Here is the answer.');
  assert.equal(parts.narration, '');
  assert.equal(parts.lastNarration, false);
});

test('projectAssistantResponseParts: a failed terminal keeps trailing text out of `answer`', () => {
  const WS = loadPure();
  const msg = { role: 'assistant', content: "I'm opening that consent page now…" };
  const terminal = { status: 'failed', reason: 'provider_error', failureDetail: 'Timed out waiting on the browser.' };
  const parts = WS._projectAssistantResponsePartsForTest(msg, null, { terminal });
  assert.equal(parts.answer, '', 'a failed turn must never promote trailing text to answer');
  assert.equal(parts.narration, "I'm opening that consent page now…");
  assert.equal(parts.lastNarration, true);
});

test('projectAssistantResponseParts: pre-split server projection (metadata.memdaResponseParts) also gets the failed-turn treatment', () => {
  const WS = loadPure();
  const msg = { role: 'assistant', metadata: { memdaResponseParts: { answer: 'Final answer text', narration: '' } } };
  const terminal = { status: 'failed', reason: 'provider_error' };
  const parts = WS._projectAssistantResponsePartsForTest(msg, null, { terminal });
  assert.equal(parts.answer, '');
  assert.equal(parts.narration, 'Final answer text');
  assert.equal(parts.lastNarration, true);
});

test('projectAssistantResponseParts: a completed terminal (or none) leaves the server projection untouched', () => {
  const WS = loadPure();
  const msg = { role: 'assistant', metadata: { memdaResponseParts: { answer: 'Final answer text', narration: '' } } };
  const parts = WS._projectAssistantResponsePartsForTest(msg, null, { terminal: { status: 'completed' } });
  assert.equal(parts.answer, 'Final answer text');
  assert.equal(parts.lastNarration, false);
});

test('projectAssistantResponseParts: finalAnswerAuthor "harness" on a failed turn gets the same no-answer-card treatment', () => {
  const WS = loadPure();
  const msg = { role: 'assistant', content: 'Synthesized closing note.' };
  const terminal = { status: 'failed', reason: 'agent_runtime_failed', finalAnswerAuthor: 'harness' };
  const parts = WS._projectAssistantResponsePartsForTest(msg, null, { terminal });
  assert.equal(parts.answer, '');
  assert.equal(parts.lastNarration, true);
});

// ---------- DOM wiring ----------

test('renderMemdaTurn empty-state: terminal precedence replaces "Waiting for Memda response…"', () => {
  const { WS } = loadDomHarness();
  const messagesArea = element();
  const turn = {
    kind: 'prompt',
    prompt: {
      message: { role: 'user', content: 'go do the thing', metadata: { terminal: { status: 'failed', reason: 'provider_error' } } },
      messageIndex: 0,
    },
    responses: [],
    isLatestPrompt: true,
  };
  WS._renderMemdaTurnForTest(messagesArea, 'session-1', turn, 0, { messages: [] });
  const section = messagesArea.querySelector('.memda-turn');
  assert.ok(section, 'expected a rendered turn section');
  const empty = section.querySelector('.memda-turn-empty');
  assert.ok(empty, 'expected the empty-state node');
  assert.doesNotMatch(empty.textContent, /Waiting for Memda response…/);
  assert.match(empty.textContent, /⛔/);
  // "Run failed", not "Run interrupted".
  assert.match(empty.textContent, /Run failed/);
  assert.ok(empty.classList.contains('memda-terminal-failed'));
});

test('renderMemdaTurn empty-state: no terminal record still shows "Waiting for Memda response…" (regression guard)', () => {
  const { WS } = loadDomHarness();
  const messagesArea = element();
  const turn = {
    kind: 'prompt',
    prompt: { message: { role: 'user', content: 'go do the thing', metadata: {} }, messageIndex: 0 },
    responses: [],
    isLatestPrompt: true,
  };
  // The header/body parity change surfaced a latent gap in this fixture: the body's own "Waiting…"
  // branch is `turn.isLatestPrompt && ws.isGenerating` (renderMemdaTurn) -- omitting
  // isGenerating here always fell through to "No response recorded" once loadDomHarness
  // actually loaded MemdaSessionRuntimeHelpers (previously this test never reached the
  // assertion at all -- it threw "MemdaSessionRuntimeHelpers must load before this
  // operation", masking the gap). isGenerating:true is what "regression guard" means here.
  WS._renderMemdaTurnForTest(messagesArea, 'session-1', turn, 0, { messages: [], isGenerating: true });
  const empty = messagesArea.querySelector('.memda-turn-empty');
  assert.equal(empty.textContent, 'Waiting for Memda response…');
});

test('renderMemdaTurn empty-state: no terminal record and not generating shows "No response '
  + 'recorded" (header/body word-choice parity)', () => {
  const { WS } = loadDomHarness();
  const messagesArea = element();
  const turn = {
    kind: 'prompt',
    prompt: { message: { role: 'user', content: 'go do the thing', metadata: {} }, messageIndex: 0 },
    responses: [],
    isLatestPrompt: true,
  };
  WS._renderMemdaTurnForTest(messagesArea, 'session-1', turn, 0, { messages: [], isGenerating: false });
  const empty = messagesArea.querySelector('.memda-turn-empty');
  assert.equal(empty.textContent, 'No response recorded');
});

test('renderTurnAnswerMessage: a failed turn renders the ⛔ panel with the narration + failureDetail, never a Final answer card', () => {
  const { WS } = loadDomHarness();
  const container = element();
  const msg = {
    role: 'assistant',
    timestamp: 1000,
    metadata: {
      terminal: {
        status: 'failed',
        reason: 'provider_error',
        failureDetail: 'Anthropic dropped the connection mid-stream.',
      },
      memdaResponseParts: { answer: "I'm opening that consent page now…", narration: '' },
    },
  };
  WS._renderTurnAnswerMessageForTest(container, msg, 0, 'session-1');
  const wrap = container.querySelector('.memda-turn-answer');
  assert.ok(wrap, 'expected the turn-answer wrapper to render');
  assert.equal(wrap.querySelector('.memda-final-answer-card'), null, 'a failed turn must not render a Final answer card');
  const panel = wrap.querySelector('.memda-terminal-failed');
  assert.ok(panel, 'expected the ⛔ failed-turn panel');
  // "Run failed", not "Run interrupted".
  assert.match(panel.querySelector('.memda-live-activity-title').textContent, /Run failed/);
  assert.equal(panel.querySelector('.memda-live-focus-label').textContent, 'Last narration before failure');
  assert.match(panel.querySelector('.memda-live-focus-body').querySelector('.memda-msg-body').innerHTML, /I'm opening that consent page now…/);
  assert.match(panel.querySelector('.memda-live-activity-footer').textContent, /dropped the connection mid-stream/);
});

test('renderTurnAnswerMessage: a completed turn with a real answer renders exactly as before', () => {
  const { WS } = loadDomHarness();
  const container = element();
  const msg = {
    role: 'assistant',
    timestamp: 2000,
    metadata: {
      memdaResponseParts: { answer: 'The fix landed in commit abc123.', narration: '' },
    },
  };
  WS._renderTurnAnswerMessageForTest(container, msg, 0, 'session-1');
  const wrap = container.querySelector('.memda-turn-answer');
  const card = wrap.querySelector('.memda-final-answer-card');
  assert.ok(card, 'a completed turn with a real answer must still render the Final answer card');
  assert.match(card.querySelector('.memda-final-answer-body').innerHTML, /The fix landed in commit abc123\./);
  assert.equal(wrap.querySelector('.memda-terminal-failed'), null);
});

// ---------- v2 text-lane kind dispatch ----------
// A v2-lane `assistant_reasoning` row is turn-owned (renderer slot 'turn-reasoning') —
// per-row it renders NOTHING (the turn-level disclosure, covered elsewhere in this suite,
// is what actually shows it). A v2 turn-terminal notice now carries metadata.terminal
// directly (lib/memda-v2-row-presentation.js) instead of a client-parsed text prefix.

test('a v2-lane assistant_reasoning row renders nothing per-row (the turn owns its reasoning disclosure)', () => {
  const { WS } = loadDomHarness();
  const container = element();
  container.classList.add('memda-turn-response-body');
  const msg = {
    role: 'assistant',
    kind: 'assistant_reasoning',
    content: 'fixture reasoning delta text',
    timestamp: '2026-09-24T00:00:00.000Z',
  };
  WS._renderMessageForTest(container, msg, 0, 'session-1');
  assert.equal(container.querySelectorAll('.memda-reasoning-block').length, 0, 'a per-row reasoning render must not happen');
  assert.equal(container.querySelector('.memda-turn-answer'), null, 'a reasoning row must not fall through to the answer wrapper');
});

test('a v2-lane turn_terminal notice (metadata.terminal shape) renders the same failed-turn panel as a legacy row', () => {
  const { WS } = loadDomHarness();
  const container = element();
  const msg = {
    role: 'assistant',
    kind: 'assistant_progress_summary',
    metadata: { terminal: { status: 'failed', message: 'boom — provider exploded' } },
    text: 'boom — provider exploded',
    timestamp: 3000,
  };
  WS._renderTurnAnswerMessageForTest(container, msg, 0, 'session-1');
  const wrap = container.querySelector('.memda-turn-answer');
  assert.ok(wrap, 'expected the turn-answer wrapper to render');
  const panel = wrap.querySelector('.memda-terminal-failed');
  assert.ok(panel, 'expected the failed-turn panel for a v2-lane terminal notice');
  assert.equal(wrap.querySelector('.memda-final-answer-card'), null, 'a failed turn must not render a Final answer card');
});

// ---------- turn card: reasoning disclosure and column measure ----------

test('across the 8 v2 kinds, only assistant_final ever yields a .memda-final-answer-card', () => {
  const kinds = ['user_prompt', 'context_note', 'assistant_final', 'assistant_progress', 'assistant_reasoning', 'reasoning_hidden', 'assistant_progress_summary', 'assistant_context_summary'];
  kinds.forEach((kind) => {
    const { WS } = loadDomHarness();
    const container = element();
    container.classList.add('memda-turn-response-body');
    // Shape mirrors normalizeHistoryMessage's output: `content` set, `text` absent.
    const msg = { role: 'assistant', kind, content: 'some text', timestamp: 1000 };
    if (kind === 'assistant_progress_summary') msg.metadata = { terminal: { status: 'failed', message: 'boom' } };
    WS._renderMessageForTest(container, msg, 0, 'session-1');
    const hasCard = container.querySelectorAll('.memda-final-answer-card').length > 0;
    assert.equal(hasCard, kind === 'assistant_final', `kind=${kind} .memda-final-answer-card presence mismatch`);
  });
});

test('a normalised assistant_progress row renders as a collapsed narration disclosure, never a card', () => {
  const { WS } = loadDomHarness();
  const container = element();
  container.classList.add('memda-turn-response-body');
  // Shape mirrors normalizeHistoryMessage's output: `content` set, `text` absent.
  const msg = { role: 'assistant', kind: 'assistant_progress', content: 'Checking the runtime code first.', timestamp: 1000 };
  WS._renderMessageForTest(container, msg, 0, 'session-1');
  assert.equal(container.querySelector('.memda-final-answer-card'), null, 'a narration-kind row must never render a Final answer card');
  const narration = container.querySelector('.memda-final-narration');
  assert.ok(narration, 'expected the collapsed narration disclosure (renderFinalNarrationDetails)');
  assert.match(narration.querySelector('.memda-final-narration-body').innerHTML, /Checking the runtime code first\./);
});

test('a normalised assistant_context_summary row also renders as a collapsed narration disclosure, never a card', () => {
  const { WS } = loadDomHarness();
  const container = element();
  container.classList.add('memda-turn-response-body');
  const msg = { role: 'assistant', kind: 'assistant_context_summary', content: 'Checking the runtime code first.', timestamp: 1000 };
  WS._renderMessageForTest(container, msg, 0, 'session-1');
  assert.equal(container.querySelector('.memda-final-answer-card'), null, 'a narration-kind row must never render a Final answer card');
  const narration = container.querySelector('.memda-final-narration');
  assert.ok(narration, 'expected the collapsed narration disclosure (renderFinalNarrationDetails)');
  assert.match(narration.querySelector('.memda-final-narration-body').innerHTML, /Checking the runtime code first\./);
});

test('a normalised assistant_final row renders its body text; a normalised assistant_reasoning row renders nothing per-row, never a card', () => {
  const { WS } = loadDomHarness();
  const finalContainer = element();
  finalContainer.classList.add('memda-turn-response-body');
  WS._renderMessageForTest(finalContainer, { role: 'assistant', kind: 'assistant_final', content: 'delivered answer text', timestamp: 1000 }, 0, 'session-1');
  const card = finalContainer.querySelector('.memda-final-answer-card');
  assert.ok(card, 'assistant_final must render a Final answer card');
  assert.match(card.querySelector('.memda-final-answer-body').innerHTML, /delivered answer text/);

  const reasoningContainer = element();
  reasoningContainer.classList.add('memda-turn-response-body');
  WS._renderMessageForTest(reasoningContainer, { role: 'assistant', kind: 'assistant_reasoning', content: 'reasoning text', timestamp: 1000 }, 0, 'session-1');
  assert.equal(reasoningContainer.querySelectorAll('.memda-reasoning-block').length, 0);
  assert.equal(reasoningContainer.querySelector('.memda-final-answer-card'), null);
  assert.equal(reasoningContainer.querySelector('.memda-turn-answer'), null);
});

function reasoningResponse(content, timestamp, messageIndex, metaExtra) {
  return { message: Object.assign({ role: 'assistant', kind: 'assistant_reasoning', content, timestamp }, metaExtra ? { metadata: metaExtra } : {}), messageIndex };
}
function finalResponse(content, timestamp, messageIndex) {
  return { message: { role: 'assistant', kind: 'assistant_final', content, timestamp }, messageIndex };
}
function terminalResponse(status, message, messageIndex) {
  return { message: { role: 'assistant', kind: 'assistant_progress_summary', metadata: { terminal: { status, message } }, timestamp: 0 }, messageIndex };
}
function buildTurn(responses, opts) {
  return Object.assign({
    kind: 'prompt',
    prompt: { message: { role: 'user', uuid: 'T-fixture', content: 'do the thing', metadata: { turnId: 'T-fixture' } }, messageIndex: -1 },
    responses,
    isLatestPrompt: false,
  }, opts || {});
}

test('a turn with 5 reasoning rows + a final renders ONE .memda-turn-thinking, first child after the header, labeled "Thought for 1m 00s · 5 sections"; closed when not the latest prompt', () => {
  const { WS } = loadDomHarness();
  const messagesArea = element();
  const turn = buildTurn([
    reasoningResponse('first thought', '2026-09-23T13:22:15.956Z', 0),
    reasoningResponse('second thought', '2026-09-23T13:22:24.172Z', 1),
    reasoningResponse('third thought', '2026-09-23T13:22:39.836Z', 2),
    reasoningResponse('fourth thought', '2026-09-23T13:22:50.867Z', 3),
    reasoningResponse('fifth thought', '2026-09-23T13:22:57.417Z', 4),
    finalResponse('the final answer', '2026-09-23T13:23:15.653Z', 5),
  ], { isLatestPrompt: false });
  WS._renderMemdaTurnForTest(messagesArea, 'session-1', turn, 0, { messages: [], isGenerating: false });
  const cards = messagesArea.querySelectorAll('.memda-final-answer-card');
  assert.equal(cards.length, 1);
  const thinkingNodes = messagesArea.querySelectorAll('.memda-turn-thinking');
  assert.equal(thinkingNodes.length, 1, 'expected exactly one turn-thinking disclosure');
  assert.equal(cards[0].children[1], thinkingNodes[0], 'the disclosure must be the first child after the header');
  assert.equal(thinkingNodes[0].querySelector('.memda-turn-thinking-label').textContent, 'Thought for 1m 00s · 5 sections');
  assert.equal(thinkingNodes[0].open, false, 'not the latest prompt -> closed');
});

test('2 readable + 2 redacted reasoning rows coalesce into one redacted line, and the labels never leak raw text', () => {
  const { WS } = loadDomHarness();
  const messagesArea = element();
  const turn = buildTurn([
    reasoningResponse('alpha reasoning', '2026-09-24T00:00:00.000Z', 0),
    reasoningResponse('', '2026-09-24T00:00:05.000Z', 1, { reasoning: { redacted: true } }),
    reasoningResponse('beta reasoning', '2026-09-24T00:00:10.000Z', 2),
    reasoningResponse('', '2026-09-24T00:00:15.000Z', 3, { reasoning: { redacted: true } }),
    finalResponse('final text', '2026-09-24T00:00:20.000Z', 4),
  ]);
  WS._renderMemdaTurnForTest(messagesArea, 'session-1', turn, 0, { messages: [], isGenerating: false });
  const thinking = messagesArea.querySelector('.memda-turn-thinking');
  assert.ok(thinking);
  // Inside the turn's ONE Thinking disclosure the outer summary already labels the
  // block, so a header-less segment (both rows here) renders flat — a
  // .memda-reasoning-block-body node, not a details+summary .memda-reasoning-block pair
  // (that pairing duplicated the reasoning text: outer label + inner <summary>).
  assert.equal(thinking.querySelectorAll('.memda-reasoning-block').length, 0, 'header-less rows never get an inner details/summary in flat mode');
  assert.equal(thinking.querySelectorAll('.memda-reasoning-block-body').length, 2);
  const redacted = thinking.querySelectorAll('.memda-turn-thinking-redacted');
  assert.equal(redacted.length, 1);
  assert.equal(redacted[0].textContent, '2 sections withheld by the provider');
  function collectAllText(node) {
    let out = String(node.textContent || '') + String(node._innerHTML || '');
    (node.children || []).forEach((child) => { out += collectAllText(child); });
    return out;
  }
  const allText = collectAllText(messagesArea);
  assert.doesNotMatch(allText, /Reasoning redacted/);
  assert.doesNotMatch(allText, /\[Reasoning\]/);
});

test('an all-redacted turn renders no disclosure; the card header gets "thinking hidden" instead', () => {
  const { WS } = loadDomHarness();
  const messagesArea = element();
  const turn = buildTurn([
    reasoningResponse('', '2026-09-24T00:00:00.000Z', 0, { reasoning: { redacted: true } }),
    reasoningResponse('', '2026-09-24T00:00:05.000Z', 1, { reasoning: { redacted: true } }),
    finalResponse('final text', '2026-09-24T00:00:10.000Z', 2),
  ]);
  WS._renderMemdaTurnForTest(messagesArea, 'session-1', turn, 0, { messages: [], isGenerating: false });
  assert.equal(messagesArea.querySelector('.memda-turn-thinking'), null);
  const meta = messagesArea.querySelector('.memda-answer-card-meta');
  assert.ok(meta, 'expected a .memda-answer-card-meta on the header');
  assert.equal(meta.textContent, 'thinking hidden');
});

test('a failed turn with no final renders the failed panel with the disclosure as its first child after the header, no standalone card', () => {
  const { WS } = loadDomHarness();
  const messagesArea = element();
  const turn = buildTurn([
    reasoningResponse('why it failed', '2026-09-24T00:00:00.000Z', 0),
    terminalResponse('failed', 'Brain query service unavailable', 1),
  ]);
  WS._renderMemdaTurnForTest(messagesArea, 'session-1', turn, 0, { messages: [], isGenerating: false });
  assert.equal(messagesArea.querySelector('.memda-final-answer-card'), null, 'no final -> no Final answer card');
  const panel = messagesArea.querySelector('.memda-terminal-failed');
  assert.ok(panel, 'expected the failed-turn panel');
  const thinking = panel.querySelector('.memda-turn-thinking');
  assert.ok(thinking, 'expected the disclosure inside the failed panel');
  assert.equal(panel.children[1], thinking, 'the disclosure must be the first child after the header');
  assert.match(panel.querySelector('.memda-live-activity-title').textContent, /failed/i);
  assert.equal(messagesArea.querySelectorAll('.memda-terminal-failed').length, 1, 'no separate standalone card/bubble for the terminal row');
});

test('the latest-prompt turn\'s disclosure is open; an older turn\'s is not', () => {
  const { WS } = loadDomHarness();
  const responses = [
    reasoningResponse('thought', '2026-09-24T00:00:00.000Z', 0),
    finalResponse('final text', '2026-09-24T00:00:05.000Z', 1),
  ];
  const latestArea = element();
  WS._renderMemdaTurnForTest(latestArea, 'session-1', buildTurn(responses, { isLatestPrompt: true }), 0, { messages: [], isGenerating: false });
  assert.equal(latestArea.querySelector('.memda-turn-thinking').open, true);

  const olderArea = element();
  WS._renderMemdaTurnForTest(olderArea, 'session-1', buildTurn(responses, { isLatestPrompt: false }), 0, { messages: [], isGenerating: false });
  assert.equal(olderArea.querySelector('.memda-turn-thinking').open, false);
});

test('a turn with a final AND a failed turn-terminal row shows the badge + terminal detail on the ONE card', () => {
  const { WS } = loadDomHarness();
  const messagesArea = element();
  const turn = buildTurn([
    reasoningResponse('thought', '2026-09-24T00:00:00.000Z', 0),
    terminalResponse('failed', 'provider dropped mid-stream', 1),
    finalResponse('final text', '2026-09-24T00:00:05.000Z', 2),
  ]);
  WS._renderMemdaTurnForTest(messagesArea, 'session-1', turn, 0, { messages: [], isGenerating: false });
  const cards = messagesArea.querySelectorAll('.memda-final-answer-card');
  assert.equal(cards.length, 1, 'only one card');
  const badge = cards[0].querySelector('.memda-answer-card-badge');
  assert.ok(badge, 'expected a status badge on the header');
  assert.equal(badge.textContent, 'failed');
  const detail = cards[0].querySelector('.memda-turn-terminal-detail');
  assert.ok(detail, 'expected a terminal detail line');
  assert.equal(detail.textContent, 'provider dropped mid-stream');
});

test('a turn with TWO assistant_final rows renders exactly one .memda-turn-thinking, on the LAST final\'s card, and the badge on that same card only', () => {
  const { WS } = loadDomHarness();
  const messagesArea = element();
  const turn = buildTurn([
    reasoningResponse('thought', '2026-09-24T00:00:00.000Z', 0),
    terminalResponse('failed', 'provider dropped mid-stream', 1),
    finalResponse('first final', '2026-09-24T00:00:05.000Z', 2),
    finalResponse('second (last) final', '2026-09-24T00:00:10.000Z', 3),
  ]);
  WS._renderMemdaTurnForTest(messagesArea, 'session-1', turn, 0, { messages: [], isGenerating: false });
  const cards = messagesArea.querySelectorAll('.memda-final-answer-card');
  assert.equal(cards.length, 2, 'both final rows still render their own card');
  const thinkingNodes = messagesArea.querySelectorAll('.memda-turn-thinking');
  assert.equal(thinkingNodes.length, 1, 'exactly one disclosure across the whole turn, not one per final row');
  assert.equal(cards[0].querySelector('.memda-turn-thinking'), null, 'the first (non-last) final card must not host the disclosure');
  assert.equal(cards[1].querySelector('.memda-turn-thinking'), thinkingNodes[0], 'the disclosure belongs to the LAST final (part.final)');
  assert.equal(cards[0].querySelector('.memda-answer-card-badge'), null, 'the first (non-last) final card must not get the badge');
  const badges = messagesArea.querySelectorAll('.memda-answer-card-badge');
  assert.equal(badges.length, 1, 'the badge is applied to exactly one card');
  assert.equal(cards[1].querySelector('.memda-answer-card-badge'), badges[0], 'the badge belongs to the LAST final\'s card');
});

// Wall-clock timing is not asserted here (the test-hygiene rules forbid
// Date.now()/performance.now()-based assertions — flaky under host load);
// this test covers the DOM-shape/bound half of the 500-row budget. The full suite run
// (127 assertions incl. this file) completes in well under 1.5s per turn.
test('500 reasoning rows across 3 turns (200 redacted) render exactly 3 disclosures with bounded DOM', () => {
  const { WS } = loadDomHarness();
  const rowsPerTurn = [167, 167, 166];
  const redactedPerTurn = [67, 67, 66]; // sums to 500 rows, 200 redacted
  for (let t = 0; t < 3; t++) {
    const messagesArea = element();
    const responses = [];
    for (let i = 0; i < rowsPerTurn[t]; i++) {
      const ts = `2026-09-24T00:00:${String(i % 60).padStart(2, '0')}.000Z`;
      responses.push(i < redactedPerTurn[t]
        ? reasoningResponse('', ts, i, { reasoning: { redacted: true } })
        : reasoningResponse('note ' + i, ts, i));
    }
    responses.push(finalResponse('final ' + t, '2026-09-24T00:01:00.000Z', rowsPerTurn[t]));
    WS._renderMemdaTurnForTest(messagesArea, 'session-1', buildTurn(responses), 0, { messages: [], isGenerating: false });
    const thinking = messagesArea.querySelector('.memda-turn-thinking');
    assert.ok(thinking, `turn ${t} expected a disclosure`);
    // Header-less segments ('note N', no '**Header**') render flat inside a turn's
    // ONE disclosure — .memda-reasoning-block-body, not the details+summary
    // .memda-reasoning-block pair (that pairing duplicated the text: outer label + inner
    // <summary>).
    const readableSections = thinking.querySelectorAll('.memda-reasoning-block-body').length;
    assert.equal(thinking.querySelectorAll('.memda-reasoning-block').length, 0, 'header-less rows never get an inner details/summary in flat mode');
    assert.equal(readableSections, rowsPerTurn[t] - redactedPerTurn[t]);
    const totalNodes = (function count(node) {
      return 1 + (node.children || []).reduce((sum, child) => sum + count(child), 0);
    })(thinking);
    assert.ok(totalNodes <= 3 * readableSections + 8, `turn ${t}: ${totalNodes} nodes exceeds bound for ${readableSections} sections`);
  }
});

// ---------------------------------------------------------------------------
// Turn column CSS
//
// `.memda-turn` owns the readable measure (`max-width:
// var(--memda-turn-measure, 84ch); margin-inline: auto;`); `.memda-final-answer-body`
// and every other turn-scoped selector must not re-centre or re-measure
// themselves. This brace-parses public/css/memda-session.css (no DOM, no
// server) and pins the CSS-only half of the column rule; the browser-geometry
// half is covered by a render harness, not this file.
// ---------------------------------------------------------------------------

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
}

function lineAt(css, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (css.charCodeAt(i) === 10) line++;
  }
  return line;
}

// Brace-parses a (comment-stripped) CSS string into a flat list of
// { selector, body, braceIndex } rules. Recurses into @media bodies (their
// rules count as top-level rules for our purposes); @keyframes bodies are
// opaque and skipped entirely (their "selectors" are percentages/from/to,
// not CSS selectors, and would otherwise confuse the parser).
function parseCssRules(css) {
  const rules = [];

  function walk(text, baseOffset) {
    let pos = 0;
    while (pos < text.length) {
      const openIdx = text.indexOf('{', pos);
      if (openIdx === -1) break;
      const header = text.slice(pos, openIdx).trim();
      if (/^@media\b/.test(header)) {
        const closeIdx = findMatchingBrace(text, openIdx);
        walk(text.slice(openIdx + 1, closeIdx), baseOffset + openIdx + 1);
        pos = closeIdx + 1;
      } else if (/^@keyframes\b/.test(header) || /^@-webkit-keyframes\b/.test(header)) {
        const closeIdx = findMatchingBrace(text, openIdx);
        pos = closeIdx + 1;
      } else {
        // A plain rule's declaration body never contains a nested '{' in
        // this file, so its close is the next '}'.
        const closeIdx = text.indexOf('}', openIdx + 1);
        const body = text.slice(openIdx + 1, closeIdx === -1 ? text.length : closeIdx);
        if (header) {
          rules.push({ selector: header, body, braceIndex: baseOffset + openIdx });
        }
        pos = (closeIdx === -1 ? text.length : closeIdx + 1);
      }
    }
  }

  function findMatchingBrace(text, openIdx) {
    let depth = 0;
    for (let i = openIdx; i < text.length; i++) {
      if (text[i] === '{') depth++;
      else if (text[i] === '}') {
        depth--;
        if (depth === 0) return i;
      }
    }
    return text.length;
  }

  walk(css, 0);
  return rules;
}

// Parses a rule body into { property, value } declarations (top-level only;
// declaration bodies here never nest).
function parseDeclarations(body) {
  return body.split(';').map((chunk) => {
    const colon = chunk.indexOf(':');
    if (colon === -1) return null;
    return { property: chunk.slice(0, colon).trim(), value: chunk.slice(colon + 1).trim() };
  }).filter(Boolean);
}

function loadMemdaTurnCss() {
  const raw = fs.readFileSync(path.join(__dirname, '../public/css/memda-session.css'), 'utf8');
  const css = stripCssComments(raw);
  return { css, rules: parseCssRules(css) };
}

test('exactly one rule with selector exactly ".memda-turn" declares max-width via var(--memda-turn-measure...) and margin-inline: auto', () => {
  const { rules } = loadMemdaTurnCss();
  const matches = rules.filter((r) => r.selector.trim() === '.memda-turn');
  assert.equal(matches.length, 1, `expected exactly one ".memda-turn" rule, found ${matches.length}`);
  const decls = parseDeclarations(matches[0].body);
  const maxWidth = decls.find((d) => d.property === 'max-width');
  assert.ok(maxWidth, '.memda-turn must declare max-width');
  assert.ok(
    maxWidth.value.includes('var(--memda-turn-measure'),
    `.memda-turn max-width must use var(--memda-turn-measure...), got: ${maxWidth.value}`
  );
  const marginInline = decls.find((d) => d.property === 'margin-inline');
  assert.ok(marginInline, '.memda-turn must declare margin-inline');
  assert.match(marginInline.value.replace(/\s+/g, ' ').trim(), /^auto$/, `.memda-turn margin-inline must be auto, got: ${marginInline.value}`);
});

test('no turn-scoped selector (other than the ".memda-turn" column rule itself) re-centres itself', () => {
  const { css, rules } = loadMemdaTurnCss();
  const targets = ['.memda-final-answer-body', '.memda-turn-thinking', '.memda-turn-response-body', '.memda-turn-prompt'];
  const violations = [];
  for (const rule of rules) {
    const selector = rule.selector;
    const isExactTurn = selector.trim() === '.memda-turn';
    if (isExactTurn) continue;
    const matchesTarget = targets.some((t) => selector.includes(t));
    const matchesTurnFamily = selector.includes('.memda-turn');
    if (!matchesTarget && !matchesTurnFamily) continue;
    const decls = parseDeclarations(rule.body);
    for (const { property, value } of decls) {
      const v = value.replace(/\s+/g, ' ').trim();
      if (property === 'text-align' && v === 'center') {
        violations.push({ selector, property, value, line: lineAt(css, rule.braceIndex) });
      } else if (property === 'margin-inline' && v === 'auto') {
        violations.push({ selector, property, value, line: lineAt(css, rule.braceIndex) });
      } else if (property === 'margin' && /^0\s+auto$/.test(v)) {
        violations.push({ selector, property, value, line: lineAt(css, rule.braceIndex) });
      }
    }
  }
  if (violations.length) {
    const detail = violations.map((v) => `${v.selector} { ${v.property}: ${v.value} } (line ${v.line})`).join('\n');
    assert.fail(`turn-scoped selectors must not re-centre themselves:\n${detail}`);
  }
});

test('none of the in-scope turn/answer-body/measure selectors declare a ch-based max-width except ".memda-turn" itself', () => {
  // Scoped to the selectors this rule is actually about: the three other
  // independent measures that duplicated the
  // turn's column measure (.memda-live-focus, .memda-activity-narration,
  // .memda-live-activity-list .memda-activity-reasoning), plus the
  // turn-scoped family. This intentionally does NOT sweep the whole file —
  // unrelated pre-existing rules such as .memda-external-interaction-detail's
  // own 78ch measure are out of scope and
  // must not be touched by this rule.
  const { css, rules } = loadMemdaTurnCss();
  const namedMeasureSelectors = ['.memda-live-focus', '.memda-activity-narration', '.memda-activity-reasoning'];
  const turnFamily = ['.memda-final-answer-body', '.memda-turn-thinking', '.memda-turn-response-body', '.memda-turn-prompt'];
  const violations = [];
  for (const rule of rules) {
    const selector = rule.selector;
    if (selector.trim() === '.memda-turn') continue;
    const inScope = namedMeasureSelectors.some((t) => selector.includes(t))
      || turnFamily.some((t) => selector.includes(t))
      || selector.includes('.memda-turn');
    if (!inScope) continue;
    const decls = parseDeclarations(rule.body);
    for (const { property, value } of decls) {
      if (property !== 'max-width') continue;
      const v = value.replace(/\s*!important\s*$/, '').trim();
      if (/ch$/.test(v)) {
        violations.push({ selector, property, value, line: lineAt(css, rule.braceIndex) });
      }
    }
  }
  if (violations.length) {
    const detail = violations.map((v) => `${v.selector} { ${v.property}: ${v.value} } (line ${v.line})`).join('\n');
    assert.fail(`only ".memda-turn" may pin a ch-based max-width among the named measures:\n${detail}`);
  }
});

test('the two dead card selectors are gone from the file', () => {
  const { css } = loadMemdaTurnCss();
  assert.ok(!css.includes('.memda-final-summary-card'), '.memda-final-summary-card must not appear anywhere');
  assert.ok(!css.includes('.memda-summary-missing-card'), '.memda-summary-missing-card must not appear anywhere');
});

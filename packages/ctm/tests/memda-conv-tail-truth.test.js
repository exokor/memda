'use strict';

// The last-sent memda prompt used to render TWICE — one
// "No response yet" ghost card and one carrying the real responses — because (a)
// historyMessageIdentity keyed historyRowUuid before uuid, splitting an optimistic row
// from its later durable twin, (b) mergeHistoryRowsByIdentity let any identity-less row
// bypass dedupe unconditionally, and (c) groupMemdaMessagesIntoTurns gave every
// clientOutboxGhost row its own turn card even once a durable twin existed.
//
// memda-session.js has no DOM test harness and its functions are closure-bound inside
// the window.MemdaSession IIFE, so — following the precedent in
// tests/memda-history-older-pagination.test.js — we slice the named function bodies out
// of the real source by textual bounds and instantiate them with `new Function` in a
// sandbox. This runs the ACTUAL production source, not a re-implementation.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const runtimeHelpers = require('../public/js/memda-session-runtime-helpers');

const source = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');

function functionBody(name, nextName) {
  const start = source.indexOf(`  function ${name}(`);
  const end = source.indexOf(`  function ${nextName}(`, start + 1);
  assert.notEqual(start, -1, `${name} must exist`);
  assert.notEqual(end, -1, `${nextName} must follow ${name}`);
  return source.slice(start, end);
}

// flagOn === undefined -> CTM_CONV_TAIL_TRUTH_CLIENT is `undefined` inside the sandbox,
// which is falsy, so passing false or leaving it undefined both exercise the flag-off
// (pre-fix) body. Tests below pass explicit true/false for clarity.
function buildMergeSandbox(flagOn) {
  const identitySrc = functionBody('historyMessageIdentity', 'historyMessageOrderValue');
  const orderSrc = functionBody('historyMessageOrderValue', 'mergeHistoryRowsByIdentity');
  const mergeSrc = functionBody('mergeHistoryRowsByIdentity', 'mergeLoadedHistoryRange');
  const factory = new Function(
    'CTM_CONV_TAIL_TRUTH_CLIENT',
    'sessionRuntimeHelpers',
    `${identitySrc}\n${orderSrc}\n${mergeSrc}\nreturn { historyMessageIdentity: historyMessageIdentity, mergeHistoryRowsByIdentity: mergeHistoryRowsByIdentity };`
  );
  return factory(flagOn === true, () => runtimeHelpers);
}

function buildGroupSandbox(flagOn) {
  const isPromptSrc = functionBody('isMemdaPromptMessage', 'prependOwningPromptPreviewForRender');
  // groupMemdaMessagesIntoTurns now
  // depends on turnIdentityOf + ctmConvOrderAuthorityClientEnabled — slice/inject them so
  // this sandbox keeps exercising the REAL grouping body. Identity pairing stays ON here
  // (production default); these fixtures carry no turnId/parent chains, so grouping falls
  // back to the positional path the cases assert. Grouping also needs
  // durableTranscriptOrderKeyOf (sliced) and sessionRuntimeHelpers().isDurableTranscriptRow
  // (injected, same pattern as buildMergeSandbox) for the durable-keyless-row check.
  const identityHelperSrc = functionBody('turnIdentityOf', 'groupMemdaMessagesIntoTurns');
  const durableKeySrc = functionBody('durableTranscriptOrderKeyOf', 'transcriptOrderValue');
  const groupSrc = functionBody('groupMemdaMessagesIntoTurns', 'promptOutboxTimestamp');
  const factory = new Function(
    'CTM_CONV_TAIL_TRUTH_CLIENT',
    'ctmConvOrderAuthorityClientEnabled',
    'sessionRuntimeHelpers',
    `${isPromptSrc}\n${identityHelperSrc}\n${durableKeySrc}\n${groupSrc}\nreturn { groupMemdaMessagesIntoTurns: groupMemdaMessagesIntoTurns };`
  );
  return factory(flagOn === true, function() { return true; }, () => runtimeHelpers);
}

test('one turn projection invokes renderMemdaTurn exactly once per render iteration', () => {
  const renderSource = functionBody('renderMessagesIncrementally', 'activateSession');
  const renderOneStart = renderSource.indexOf('var renderOne = function()');
  const renderOneEnd = renderSource.indexOf('\n    };', renderOneStart);
  assert.notEqual(renderOneStart, -1, 'renderOne closure must exist');
  assert.notEqual(renderOneEnd, -1, 'renderOne closure must have a stable boundary');
  const renderOneSource = renderSource.slice(renderOneStart, renderOneEnd);
  const calls = renderOneSource.match(
    /renderMemdaTurn\(messagesArea, id, turns\[index\], index, ws\);/g,
  ) || [];
  assert.equal(calls.length, 1, 'one projected turn must create one visible turn card');
});

// ---- HistoryMessageIdentity + mergeHistoryRowsByIdentity ----

test('case 1: optimistic row (uuid only) + history row (same uuid + historyRowUuid) merge to ONE (flag on)', () => {
  const { historyMessageIdentity, mergeHistoryRowsByIdentity } = buildMergeSandbox(true);
  const optimistic = { role: 'user', uuid: 'umsg-abc', content: 'ship it', timestamp: 100 };
  const durable = { role: 'user', uuid: 'umsg-abc', historyRowUuid: 'hr-1', content: 'ship it', timestamp: 100 };

  assert.equal(historyMessageIdentity(optimistic), historyMessageIdentity(durable),
    'uuid must win over historyRowUuid so the optimistic and durable rows share identity');

  const merged = mergeHistoryRowsByIdentity([optimistic], [durable]);
  assert.equal(merged.length, 1, 'optimistic + durable twin must collapse to one row');
  assert.equal(merged[0].historyRowUuid, 'hr-1', 'the durable (incoming/authoritative) row wins the merge');
});

test('case 1 fails WITHOUT the fix: flag off reproduces the historyRowUuid-first split (proof of failure without fix)', () => {
  const { historyMessageIdentity, mergeHistoryRowsByIdentity } = buildMergeSandbox(false);
  const optimistic = { role: 'user', uuid: 'umsg-abc', content: 'ship it', timestamp: 100 };
  const durable = { role: 'user', uuid: 'umsg-abc', historyRowUuid: 'hr-1', content: 'ship it', timestamp: 100 };

  assert.notEqual(historyMessageIdentity(optimistic), historyMessageIdentity(durable),
    'pre-fix precedent: historyRowUuid comes first, so the two identities genuinely differ');

  const merged = mergeHistoryRowsByIdentity([optimistic], [durable]);
  assert.equal(merged.length, 2, 'pre-fix behavior: the optimistic row and its durable twin both survive (the live defect)');
});

test('case 2a: two identity-less identical rows do not duplicate (anonymous bypass closed)', () => {
  const { mergeHistoryRowsByIdentity } = buildMergeSandbox(true);
  const a = { role: 'assistant', content: 'hello', timestamp: 200 };
  const b = { role: 'assistant', content: 'hello', timestamp: 200 };
  const merged = mergeHistoryRowsByIdentity([a], [b]);
  assert.equal(merged.length, 1, 'exact role+content+timestamp triple match must dedupe two anonymous rows');
});

test('case 2c: a UUID-backed echo adopts an exact legacy anonymous prompt instead of duplicating it', () => {
  const { mergeHistoryRowsByIdentity } = buildMergeSandbox(true);
  const legacy = { role: 'user', content: 'Verify the shell script', timestamp: 200 };
  const identified = {
    role: 'user', uuid: 'umsg-identified', content: 'Verify the shell script', timestamp: 200,
  };
  const merged = mergeHistoryRowsByIdentity([legacy], [identified]);
  assert.equal(merged.length, 1, 'one logical prompt must survive the legacy-to-UUID identity upgrade');
  assert.equal(merged[0].uuid, 'umsg-identified', 'the stronger UUID-backed identity must win');
});

test('case 2b: two identity-less DIFFERENT rows both render (no fuzzy over-merge)', () => {
  const { mergeHistoryRowsByIdentity } = buildMergeSandbox(true);
  const a = { role: 'assistant', content: 'hello', timestamp: 200 };
  const b = { role: 'assistant', content: 'goodbye', timestamp: 201 };
  const merged = mergeHistoryRowsByIdentity([a], [b]);
  assert.equal(merged.length, 2, 'genuinely different anonymous rows must both survive');
});

test('anonymous bypass closed only under the flag: flag off reproduces the unconditional-append bug', () => {
  const { mergeHistoryRowsByIdentity } = buildMergeSandbox(false);
  const a = { role: 'assistant', content: 'hello', timestamp: 200 };
  const b = { role: 'assistant', content: 'hello', timestamp: 200 };
  const merged = mergeHistoryRowsByIdentity([a], [b]);
  assert.equal(merged.length, 2, 'pre-fix: identity-less rows always both survive, even exact duplicates');
});

// ---- groupMemdaMessagesIntoTurns ----

test('case 3: ghost + durable twin at group time -> exactly one turn card, responses attached, no "No response yet"', () => {
  const { groupMemdaMessagesIntoTurns } = buildGroupSandbox(true);
  const messages = [
    { role: 'user', uuid: 'umsg-live', content: 'do the thing', clientOutboxGhost: true, timestamp: 1 },
    { role: 'user', uuid: 'umsg-live', content: 'do the thing', timestamp: 1 },
    { role: 'assistant', content: 'done', timestamp: 2 },
  ];
  const turns = groupMemdaMessagesIntoTurns(messages);
  const promptTurns = turns.filter(t => t.kind === 'prompt');
  assert.equal(promptTurns.length, 1, 'the ghost twin must not spawn a second turn card');
  assert.equal(promptTurns[0].prompt.message.clientOutboxGhost, undefined, 'the surviving turn is the durable (non-ghost) row');
  assert.equal(promptTurns[0].responses.length, 1, 'responses must attach to the surviving durable turn');
});

test('case 4: genuinely-unsent prompt (no durable twin) still renders with pending state', () => {
  const { groupMemdaMessagesIntoTurns } = buildGroupSandbox(true);
  const messages = [
    { role: 'user', uuid: 'umsg-unsent', content: 'not sent yet', clientOutboxGhost: true, timestamp: 1 },
  ];
  const turns = groupMemdaMessagesIntoTurns(messages);
  const promptTurns = turns.filter(t => t.kind === 'prompt');
  assert.equal(promptTurns.length, 1, 'a genuinely-unsent ghost has no durable twin and must still render');
  assert.equal(promptTurns[0].prompt.message.clientOutboxGhost, true);
  assert.equal(promptTurns[0].responses.length, 0);
});

test('flag off reproduces the ghost/durable twin card (case 3 fails without the fix)', () => {
  const { groupMemdaMessagesIntoTurns } = buildGroupSandbox(false);
  const messages = [
    { role: 'user', uuid: 'umsg-live', content: 'do the thing', clientOutboxGhost: true, timestamp: 1 },
    { role: 'user', uuid: 'umsg-live', content: 'do the thing', timestamp: 1 },
    { role: 'assistant', content: 'done', timestamp: 2 },
  ];
  const turns = groupMemdaMessagesIntoTurns(messages);
  const promptTurns = turns.filter(t => t.kind === 'prompt');
  assert.equal(promptTurns.length, 2, 'pre-fix: the ghost gets its own "No response yet" turn beside the real one');
});

// ---- Visible reasoning
// ("Thinking") blocks. runtimeHelpers.renderThinkingBlocks/splitReasoningHeader/
// buildThinkingFragment are plain functions in memda-session-runtime-helpers.js
// (required directly above, not sliced) that only touch the bare `document`
// global, so a tiny hand-rolled DOM shim on `global.document` is enough to run
// the REAL production functions here — no jsdom in this project (see
// tests/memda-streaming-render-bounds.test.js's header note).
//
// NOTE ON NAMING: the class name '.memda-thinking' already belongs
// to the pre-existing "Memda is thinking…" loading-dots indicator (see
// createThinking()/removeThinking() in memda-session.js, ~10 call sites that
// removeThinking(messagesArea) wholesale on nearly every stream event) — reusing
// it for these blocks would make removeThinking() delete them mid-stream. These blocks
// use '.memda-reasoning-block' / '.memda-reasoning-block-header' /
// '.memda-reasoning-block-body' / '.memda-reasoning-state' instead; see
// public/css/memda-session.css for the rationale comment.

function makeThinkingDom() {
  function makeNode(tag) {
    return {
      tagName: tag,
      className: '',
      textContent: '',
      open: false,
      children: [],
      appendChild(node) { this.children.push(node); return node; },
      get childNodes() { return this.children; },
      classList: { add() {} },
    };
  }
  return {
    createElement: makeNode,
    createDocumentFragment() {
      return {
        children: [],
        appendChild(node) { this.children.push(node); return node; },
        get childNodes() { return this.children; },
      };
    },
    createTextNode(text) { return { nodeType: 3, textContent: text }; },
  };
}

function withThinkingDom(fn) {
  const prior = global.document;
  global.document = makeThinkingDom();
  try { return fn(); } finally { global.document = prior; }
}

test('splitReasoningHeader: a leading **Header** line becomes the header, the rest is the body verbatim', () => {
  const { header, body } = runtimeHelpers.splitReasoningHeader('**Plan**\nfirst line\nrest');
  assert.equal(header, 'Plan');
  assert.equal(body, 'first line\nrest');
});

test('splitReasoningHeader: no wrapped-in-** first line -> header is empty, the whole text is the body', () => {
  const { header, body } = runtimeHelpers.splitReasoningHeader('just some reasoning text\nmore');
  assert.equal(header, '');
  assert.equal(body, 'just some reasoning text\nmore');
});

test('renderThinkingBlocks: one .memda-reasoning-block per reasoning segment, in order', () => withThinkingDom(() => {
  const segments = Array.from({ length: 5 }, (_, i) => ({ kind: 'reasoning', sectionId: 's' + i, text: '**Step ' + i + '**\nbody ' + i }));
  const frag = runtimeHelpers.renderThinkingBlocks(segments, { expanded: true, renderBody: (text) => ({ classList: { add() {} }, text }) });
  assert.equal(frag.childNodes.length, 5, 'one block per segment');
  frag.childNodes.forEach((node, i) => {
    assert.equal(node.className, 'memda-reasoning-block');
    assert.equal(node.children[0].textContent, 'Step ' + i, 'header comes from splitReasoningHeader');
  });
}));

test('renderThinkingBlocks: expanded controls details.open — latest turn expanded, older collapsed', () => withThinkingDom(() => {
  const segments = [{ kind: 'reasoning', sectionId: 's0', text: 'no header here' }];
  const renderBody = (text) => ({ classList: { add() {} }, text });
  const latest = runtimeHelpers.renderThinkingBlocks(segments, { expanded: true, renderBody });
  const older = runtimeHelpers.renderThinkingBlocks(segments, { expanded: false, renderBody });
  assert.equal(latest.childNodes[0].open, true, 'the latest turn\'s block is expanded');
  assert.equal(older.childNodes[0].open, false, 'an older completed turn\'s block is collapsed');
}));

test('renderThinkingBlocks: a segment whose text is unchanged is served from cache (renderBody not called again)', () => withThinkingDom(() => {
  let calls = 0;
  const renderBody = (text) => { calls += 1; return { classList: { add() {} }, text }; };
  const cache = {};
  const segments = [{ kind: 'reasoning', sectionId: 's0', text: 'first pass' }];
  runtimeHelpers.renderThinkingBlocks(segments, { expanded: true, cache, renderBody });
  assert.equal(calls, 1, 'first render calls renderBody once');
  runtimeHelpers.renderThinkingBlocks(segments, { expanded: true, cache, renderBody });
  assert.equal(calls, 1, 'an unchanged segment is served from cache, not re-rendered (incident #5)');
  segments[0].text = 'first pass, now longer';
  runtimeHelpers.renderThinkingBlocks(segments, { expanded: true, cache, renderBody });
  assert.equal(calls, 2, 'only a segment whose text actually changed is re-rendered');
}));

test('buildThinkingFragment: reasoning disabled/unsupported/redacted with no reasoning text renders ONE state line, nothing else', () => withThinkingDom(() => {
  const reasoningStateCopy = (s) => (s && s.availability === 'disabled' ? 'Reasoning is off for this session' : '');
  const withState = runtimeHelpers.buildThinkingFragment([{ kind: 'reasoning_state', availability: 'disabled' }], { reasoningStateCopy });
  assert.equal(withState.className, 'memda-reasoning-state');
  assert.equal(withState.textContent, 'Reasoning is off for this session');
}));

test('buildThinkingFragment: no reasoning text and no state renders nothing', () => withThinkingDom(() => {
  const reasoningStateCopy = () => '';
  assert.equal(runtimeHelpers.buildThinkingFragment([], { reasoningStateCopy }), null);
  assert.equal(runtimeHelpers.buildThinkingFragment([{ kind: 'narration', text: 'progress only' }], { reasoningStateCopy }), null);
}));

// ---------- Turn thinking disclosure ----------

test('buildTurnThinkingDisclosure: readable rows render as ONE <details class="memda-turn-thinking"> with the derived label; redacted rows coalesce into one line', () => withThinkingDom(() => {
  const partition = {
    reasoning: [
      { text: 'alpha', redacted: false, timestamp: 0 },
      { text: '', redacted: true, timestamp: 1000 },
      { text: 'beta', redacted: false, timestamp: 2000 },
    ],
  };
  const renderBody = (text) => ({ classList: { add() {} }, text });
  const node = runtimeHelpers.buildTurnThinkingDisclosure(partition, { expanded: true, finalTimestamp: 5000, renderBody });
  assert.equal(node.className, 'memda-turn-thinking');
  assert.equal(node.open, true);
  const summary = node.children[0];
  assert.equal(summary.className, 'memda-turn-thinking-summary');
  assert.equal(summary.children[0].textContent, 'Thought for 5s · 2 sections');
  const body = node.children[1];
  assert.equal(body.className, 'memda-turn-thinking-body');
  const redactedLine = body.children.find((c) => c.className === 'memda-turn-thinking-redacted');
  assert.ok(redactedLine, 'expected a coalesced redacted line');
  assert.equal(redactedLine.textContent, '1 section withheld by the provider');
}));

test('buildTurnThinkingDisclosure returns null with no reasoning rows, or when every row is redacted', () => withThinkingDom(() => {
  assert.equal(runtimeHelpers.buildTurnThinkingDisclosure({ reasoning: [] }, {}), null);
  assert.equal(runtimeHelpers.buildTurnThinkingDisclosure({ reasoning: [{ text: '', redacted: true }] }, {}), null);
}));

// Inside the turn's ONE Thinking disclosure the outer summary already
// labels the block ("Thought for Ns"), so a header-less segment must not ALSO get its
// own inner <summary> repeating the same first line -- that duplicated the reasoning
// text twice in the same disclosure. renderThinkingBlocks({
// flat: true }) — which buildTurnThinkingDisclosure now always passes — collapses a
// header-less segment to a single `.memda-reasoning-block-body` node instead of a
// details+summary pair; an explicit '**Header**' segment is unaffected.
test('renderThinkingBlocks: flat mode collapses a header-less segment to ONE body node (no '
  + 'inner <summary> duplicating the text); an explicit **Header** segment keeps its summary', () => withThinkingDom(() => {
  const renderBody = (text) => ({ classList: { add() {} }, text });
  const flatFrag = runtimeHelpers.renderThinkingBlocks(
    [{ kind: 'reasoning', sectionId: 'flat-0', text: 'single line reasoning, no header' }],
    { expanded: true, flat: true, renderBody },
  );
  assert.equal(flatFrag.childNodes.length, 1);
  const flatNode = flatFrag.childNodes[0];
  assert.equal(flatNode.className, 'memda-reasoning-block-body', 'header-less + flat -> ONE body node, no <details>/<summary>');
  assert.equal(flatNode.children.length, 1, 'exactly the one body payload child — no separate summary child');
  assert.notEqual(flatNode.children[0].className, 'memda-reasoning-block-header', 'the single child is the body, never a summary/header');
  assert.equal(flatNode.tagName, 'div');

  const headerFrag = runtimeHelpers.renderThinkingBlocks(
    [{ kind: 'reasoning', sectionId: 'flat-1', text: '**Plan**\nthe body text' }],
    { expanded: true, flat: true, renderBody },
  );
  const headerNode = headerFrag.childNodes[0];
  assert.equal(headerNode.className, 'memda-reasoning-block', 'an explicit **Header** segment still gets details+summary even in flat mode');
  assert.equal(headerNode.children.length, 2, 'summary + body — the header case is unaffected by flat mode');
  assert.equal(headerNode.children[0].textContent, 'Plan');
}));

// (via buildTurnThinkingDisclosure, the real call site): the same header-less
// reasoning text must appear exactly once inside the disclosure body, not twice
// (outer label is separate; this asserts the INNER structure has no duplicate node).
test('buildTurnThinkingDisclosure: a header-less reasoning row renders its text exactly once inside the body (regression guard)', () => withThinkingDom(() => {
  const partition = { reasoning: [{ text: 'check the destination before answering', redacted: false, timestamp: 0 }] };
  const renderBody = (text) => ({ classList: { add() {} }, text });
  const node = runtimeHelpers.buildTurnThinkingDisclosure(partition, { expanded: true, finalTimestamp: 100, renderBody });
  const body = node.children[1];
  // body.children[0] is the DocumentFragment renderThinkingBlocks returned (this mock's
  // appendChild does not flatten a fragment's children into the parent) -- walk its
  // childNodes to reach the actual per-segment node(s).
  const blockNodes = body.children[0].childNodes;
  assert.equal(blockNodes.length, 1, 'exactly one reasoning-block node for one reasoning row');
  assert.equal(blockNodes[0].className, 'memda-reasoning-block-body', 'flat mode: a body node, never a <details>/<summary> pair');
  assert.equal(blockNodes[0].children.length, 1, 'the flat body node has exactly its one payload child — no separate summary/header child');
  assert.notEqual(blockNodes[0].children[0].className, 'memda-reasoning-block-header', 'no inner summary/header duplicating the text');
}));

test('applyLiveThinkingHost: mounts the same details.memda-turn-thinking shell, open, labeled "Thinking" while streaming', () => withThinkingDom(() => {
  const host = { children: [], querySelector() { return null; }, insertBefore(node) { this.children.push(node); return node; } };
  const frag = { appendChild() {} };
  const wrap = runtimeHelpers.applyLiveThinkingHost(host, 'sess-1', frag, null);
  assert.equal(wrap.className, 'memda-turn-thinking');
  assert.equal(wrap.id, 'memda-reasoning-blocks-sess-1');
  assert.equal(wrap.open, true);
  assert.equal(wrap.children[0].children[0].textContent, 'Thinking');
}));

// A sent prompt used to show twice because the v2 store serves the user row under its turn id, not the
// client's umsg-<uuid>. The server's `sent` status now carries that turn id; the client keeps it on the row
// (durableTurnId) and identity prefers it.
test('durableTurnId: the optimistic row and the stored row (uuid = turn id) merge to ONE, the stored row wins', () => {
  const { historyMessageIdentity, mergeHistoryRowsByIdentity } = buildMergeSandbox(true);
  const turnId = 'a'.repeat(64);
  const optimistic = { role: 'user', uuid: 'umsg-x', durableTurnId: turnId, content: 'ship it', timestamp: 100 };
  const stored = { role: 'user', uuid: turnId, historyRowUuid: 'hr-9', content: 'ship it', timestamp: 100 };
  assert.equal(historyMessageIdentity(optimistic), turnId);
  assert.equal(historyMessageIdentity(stored), turnId);
  const merged = mergeHistoryRowsByIdentity([optimistic], [stored], { historyMessageIdentity, tailTruth: true });
  assert.equal(merged.length, 1);
  assert.equal(merged[0].historyRowUuid, 'hr-9', 'the stored row is authoritative');
  assert.equal(merged[0].uuid, 'umsg-x', 'the client id stays so the turn\'s live rows remain attached');
  assert.equal(merged[0].durableTurnId, turnId);
  const withoutStamp = mergeHistoryRowsByIdentity(
    [{ role: 'user', uuid: 'umsg-x', content: 'ship it', timestamp: 100 }], [stored],
    { historyMessageIdentity, tailTruth: true },
  );
  assert.equal(withoutStamp.length, 2, 'without durableTurnId nothing pairs them, as before');
});

test('durableTurnId: reconcileOutboxAgainstHistory retires a ghost and its outbox entry, including after a reload', () => {
  const PromptOutbox = require('../public/js/prompt-outbox');
  const values = new Map();
  const storage = {
    getItem: (k) => (values.has(k) ? values.get(k) : null),
    setItem: (k, v) => values.set(k, String(v)),
    removeItem: (k) => values.delete(k),
  };
  const outbox = PromptOutbox.createPromptOutbox({ storage, setTimer: () => 0, clearTimer: () => {} });
  const turnId = 'b'.repeat(64);
  outbox.append('s1', 'ship it', [], { clientMessageId: 'umsg-x' });
  assert.equal(outbox.ack('s1', 'umsg-x', { status: 'sent', signal: 'durable_row', turnId }), true);
  assert.equal(outbox.list('s1')[0].durableTurnId, turnId, 'the outbox entry persists the stored identity');

  // After a reload: a fresh outbox over the same storage re-creates the ghost row from the entry.
  const reloaded = PromptOutbox.createPromptOutbox({ storage, setTimer: () => 0, clearTimer: () => {} });
  const ws = { messages: [], messageCount: 0 };
  const sourceFor = functionBody('reconcileOutboxAgainstHistory', 'renderPromptOutboxEntries');
  const reconcile = new Function(
    'getState', 'promptOutbox', 'send', 'CTM_CONV_TAIL_TRUTH_CLIENT', 'window', 'sessionRuntimeHelpers',
    `${sourceFor}\nreturn reconcileOutboxAgainstHistory;`,
  )(() => ws, () => reloaded, () => {}, true, {}, () => runtimeHelpers);
  const entry = reloaded.list('s1')[0];
  ws.messages.push({
    role: 'user', uuid: entry.clientMessageId, durableTurnId: entry.durableTurnId, content: 'ship it', clientOutboxGhost: true,
  });
  // Stored history row not loaded yet: the ghost stays.
  assert.deepEqual(reconcile('s1').acked, []);
  assert.equal(ws.messages.length, 1);
  // The stored row arrives under the turn id.
  ws.messages.push({ role: 'user', uuid: turnId, historyRowUuid: 'hr-9', content: 'ship it' });
  const result = reconcile('s1');
  assert.deepEqual(result.acked, ['umsg-x']);
  assert.equal(ws.messages.length, 1);
  assert.equal(ws.messages[0].historyRowUuid, 'hr-9');
  assert.deepEqual(reloaded.list('s1'), []);
});

test('durableTurnId: an optimistic row and an already-loaded stored row become one stored row that keeps the client id', () => {
  const PromptOutbox = require('../public/js/prompt-outbox');
  const values = new Map();
  const storage = {
    getItem: (k) => (values.has(k) ? values.get(k) : null),
    setItem: (k, v) => values.set(k, String(v)),
    removeItem: (k) => values.delete(k),
  };
  const outbox = PromptOutbox.createPromptOutbox({ storage, setTimer: () => 0, clearTimer: () => {} });
  const turnId = 'c'.repeat(64);
  outbox.append('s1', 'ship it', [], { clientMessageId: 'umsg-y' });
  outbox.ack('s1', 'umsg-y', { status: 'sent', signal: 'durable_row', turnId });
  const ws = {
    messages: [
      { role: 'user', uuid: 'umsg-y', content: 'ship it' },
      { role: 'user', uuid: turnId, historyRowUuid: 'hr-1', content: 'ship it' },
    ],
    messageCount: 2,
  };
  const sourceFor = functionBody('reconcileOutboxAgainstHistory', 'renderPromptOutboxEntries');
  const reconcile = new Function(
    'getState', 'promptOutbox', 'send', 'CTM_CONV_TAIL_TRUTH_CLIENT', 'window', 'sessionRuntimeHelpers',
    `${sourceFor}\nreturn reconcileOutboxAgainstHistory;`,
  )(() => ws, () => outbox, () => {}, true, {}, () => runtimeHelpers);
  reconcile('s1');
  assert.equal(ws.messages.length, 1);
  assert.equal(ws.messages[0].historyRowUuid, 'hr-1', 'the stored row remains');
  assert.equal(ws.messages[0].uuid, 'umsg-y', 'it carries the client id so the live rows stay attached');
  assert.deepEqual(outbox.list('s1'), [], 'and the outbox entry is retired');
});

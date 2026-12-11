'use strict';

// A response attaches to
// its prompt by turnId / ownerMessageUuid / parentUuid chain, never "whatever prompt happens to
// be positionally last"; the open turn is tracked by prompt uuid, never by a tail scan; the
// just-upserted echo row is located by uuid, never by ws.messages[length-1]; per-prompt collapse
// keys prefer uuid over historyIndex over messageIndex.
//
// Every mechanism below is proven RED (today's / kill-switch-OFF behavior reproduces the bug)
// and then GREEN (kill-switch ON — window.CTM_CONV_ORDER_AUTHORITY_CLIENT, no new flag minted)
// in the SAME test, by flipping the flag live —
// ctmConvOrderAuthorityClientEnabled() reads window.CTM_CONV_ORDER_AUTHORITY_CLIENT fresh on
// every call, so no reload is needed between the two phases.

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const { loadMemdaSessionDependencies } = require('./helpers/load-memda-session-dependencies');

function loadMemdaSession() {
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const state = { sessions: new Map(), activeTab: null };
  const sandbox = {
    window: { confirm: () => true, CTM_MEMDA_HISTORY_HTTP_FALLBACK: false, CTM_CONV_ORDER_AUTHORITY_CLIENT: true },
    document: { getElementById: () => null },
    navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    send: () => {},
    state,
    escHtml: (s) => s,
    DOMPurify: { sanitize: (s) => s },
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  loadMemdaSessionDependencies(sandbox);
  vm.runInNewContext(code, sandbox);
  return { WS: sandbox.window.MemdaSession, state, window: sandbox.window };
}

function seedSession(state, id) {
  state.sessions.set(id, { id, meta: { type: 'memda' } });
}

function setFlag(window, on) {
  window.CTM_CONV_ORDER_AUTHORITY_CLIENT = on;
}

// ---------------------------------------------------------------------------
// groupMemdaMessagesIntoTurns pairs by identity, not position.
// ---------------------------------------------------------------------------

test('(RED-then-GREEN): a response carrying metadata.ownerMessageUuid of prompt A, '
  + 'array-adjacent to prompt B, attaches to A', () => {
  const { WS, window } = loadMemdaSession();
  const messages = [
    { role: 'user', uuid: 'prompt-a', content: 'Prompt A' },
    { role: 'user', uuid: 'prompt-b', content: 'Prompt B' },
    {
      role: 'assistant', uuid: 'resp-a', content: 'Answer for A',
      metadata: { ownerMessageUuid: 'prompt-a' },
    },
  ];

  // RED: flag OFF restores the pre-change positional attach — the response binds to
  // whichever prompt is "current" at its array position (prompt B), not its real owner.
  setFlag(window, false);
  const redTurns = WS._groupMemdaMessagesIntoTurnsForTest(messages);
  assert.equal(redTurns.length, 2, 'RED: sanity — two prompt turns');
  assert.equal(redTurns[0].responses.length, 0, 'RED (bug): prompt A gets no response');
  assert.equal(redTurns[1].responses.length, 1, 'RED (bug): response misattributed to prompt B');
  assert.equal(redTurns[1].responses[0].message.uuid, 'resp-a');

  // GREEN: flag ON — identity wins, response attaches to its real owner prompt A.
  setFlag(window, true);
  const greenTurns = WS._groupMemdaMessagesIntoTurnsForTest(messages);
  assert.equal(greenTurns[0].responses.length, 1, 'GREEN: response attaches to its real owner, prompt A');
  assert.equal(greenTurns[0].responses[0].message.uuid, 'resp-a');
  assert.equal(greenTurns[1].responses.length, 0, 'GREEN: prompt B correctly has no response');
});

test('metadata.turnId also resolves identity and wins over position', () => {
  const { WS, window } = loadMemdaSession();
  setFlag(window, true);
  const messages = [
    { role: 'user', uuid: 'prompt-a', content: 'Prompt A' },
    { role: 'user', uuid: 'prompt-b', content: 'Prompt B' },
    { role: 'assistant', uuid: 'resp-a', content: 'Answer for A', metadata: { turnId: 'prompt-a' } },
  ];
  const turns = WS._groupMemdaMessagesIntoTurnsForTest(messages);
  assert.equal(turns[0].responses.length, 1);
  assert.equal(turns[1].responses.length, 0);
});

test('parentUuid/displayParentUuid chain walk resolves through an '
  + 'intermediate assistant row to the nearest user prompt', () => {
  const { WS, window } = loadMemdaSession();
  setFlag(window, true);
  const messages = [
    { role: 'user', uuid: 'prompt-a', content: 'A' },
    { role: 'user', uuid: 'prompt-b', content: 'B' },
    { role: 'assistant', uuid: 'resp-a-1', content: 'first hop', parentUuid: 'prompt-a' },
    { role: 'assistant', uuid: 'resp-a-2', content: 'second hop', displayParentUuid: 'resp-a-1' },
  ];
  const turns = WS._groupMemdaMessagesIntoTurnsForTest(messages);
  assert.equal(turns[0].responses.length, 2, 'both hops resolve to prompt A via the chain walk');
  assert.equal(turns[1].responses.length, 0);
});

test('turnIdentityOf: precedence (turnId > ownerMessageUuid > chain walk) and an unresolvable '
  + 'chain/cycle returns null rather than a wrong guess', () => {
  const { WS } = loadMemdaSession();
  assert.equal(WS._turnIdentityOfForTest({ metadata: { turnId: 'x', ownerMessageUuid: 'y' } }, []), 'x');
  assert.equal(WS._turnIdentityOfForTest({ metadata: { ownerMessageUuid: 'y' } }, []), 'y');
  assert.equal(WS._turnIdentityOfForTest({ parentUuid: 'missing-from-list' }, [{ uuid: 'a', role: 'user' }]), null);
  assert.equal(WS._turnIdentityOfForTest({}, []), null);
  // cycle guard: a -> b -> a must not infinite-loop, and must resolve to null (neither is a prompt)
  const cyclic = [
    { role: 'assistant', uuid: 'a', parentUuid: 'b' },
    { role: 'assistant', uuid: 'b', parentUuid: 'a' },
  ];
  assert.equal(WS._turnIdentityOfForTest(cyclic[0], cyclic), null);
});

test('(intact, GREEN): legacy identity-less rows produce IDENTICAL grouping to the '
  + 'flag-off positional path', () => {
  const { WS, window } = loadMemdaSession();
  const messages = [
    { role: 'system', content: 'setup activity before any prompt' },
    { role: 'user', content: 'Prompt with no uuid at all (legacy row)' },
    { role: 'assistant', content: 'Answer with no identity metadata' },
    { role: 'user', uuid: 'p2', content: 'Second prompt' },
    { role: 'assistant', content: 'Second answer, also identity-less' },
  ];

  setFlag(window, false);
  const offTurns = WS._groupMemdaMessagesIntoTurnsForTest(messages);
  setFlag(window, true);
  const onTurns = WS._groupMemdaMessagesIntoTurnsForTest(messages);

  // JSON.stringify, not assert.deepEqual: cross-realm (vm sandbox) Array/Object
  // prototypes make deepStrictEqual's prototype check unreliable here.
  assert.equal(
    JSON.stringify(onTurns),
    JSON.stringify(offTurns),
    'identity pairing must not change output for identity-less rows'
  );
});

// ---------------------------------------------------------------------------
// The open turn is tracked by prompt uuid, never by tail scan.
// ---------------------------------------------------------------------------

test('(RED-then-GREEN): a stale open-turn identity must not re-graft dead partial '
  + 'content from an already-ended turn onto a fresh durable page', () => {
  const { WS, state, window } = loadMemdaSession();
  const id = 'm3-session';
  seedSession(state, id);
  const ws = WS.getState(id);
  WS._setGeneratingForTest(id, true);
  ws.messages = [
    { role: 'user', uuid: 'old-prompt', content: 'OLD PROMPT (already durably unanswered)' },
    // No uuid: never made it durable — a leftover live-rendered partial from a turn that
    // has already ended, still sitting in ws.messages because nothing has re-rendered yet.
    // role !== 'assistant' on purpose: the legacy tail scan (hasOpenUserTurn /
    // captureLiveTurnState's own fallback loop) breaks the instant it sees a trailing
    // 'assistant' row, so an assistant-role tail row wouldn't even reach the RED bug path.
    { role: 'system', content: 'stale partial answer from a turn that already ended' },
  ];
  // The client's own record of the CURRENTLY open turn points at a NEWER prompt that this
  // page (and ws.messages) doesn't even contain yet — the exact incident shape.
  ws._openTurnPromptUuid = 'newer-prompt-not-yet-in-any-page';
  ws._currentAssistant = { toolCalls: [{ id: 't1', name: 'bash', status: 'working' }] };

  function freshDurablePage() {
    return [{ role: 'user', uuid: 'old-prompt', content: 'OLD PROMPT (already durably unanswered)', historyIndex: 4 }];
  }

  // RED: flag OFF — hasOpenUserTurn/captureLiveTurnState fall back to the tail scan,
  // find the trailing (stale) user row, and mergeCapturedOpenTurn re-grafts its dead
  // partial content onto the freshly-arrived durable page.
  setFlag(window, false);
  const redCaptured = WS._captureLiveTurnStateForTest(id, ws);
  assert.ok(redCaptured, 'RED: legacy tail scan captures a "live turn" despite the identity mismatch');
  const redMerged = WS._mergeCapturedOpenTurnForTest(freshDurablePage(), redCaptured);
  assert.ok(
    redMerged.some((m) => m.content === 'stale partial answer from a turn that already ended'),
    "RED (today's bug): the dead turn's stale partial content gets re-grafted onto the fresh page"
  );

  // GREEN: flag ON — identity governs. The recorded open-turn uuid is absent from
  // ws.messages, so captureLiveTurnState captures NOTHING (no tail-scan fallback while
  // the flag is on), and the fresh page is left exactly as delivered.
  setFlag(window, true);
  const greenCaptured = WS._captureLiveTurnStateForTest(id, ws);
  assert.equal(greenCaptured, null, 'GREEN: identity mismatch must capture NOTHING');
  const greenMerged = WS._mergeCapturedOpenTurnForTest(freshDurablePage(), greenCaptured);
  assert.ok(
    !greenMerged.some((m) => m.content === 'stale partial answer from a turn that already ended'),
    'GREEN: the fresh page stays exactly as delivered — no stale re-graft'
  );
});

test('identity absence must not be masked by a '
  + 'trailing user row', () => {
  const { WS, state, window } = loadMemdaSession();
  const id = 'm3-hasopen-session';
  seedSession(state, id);
  const ws = WS.getState(id);
  ws.messages = [{ role: 'user', uuid: 'old-prompt', content: 'stale unanswered prompt' }];
  ws._openTurnPromptUuid = 'a-different-prompt-not-in-messages';

  setFlag(window, false);
  assert.equal(WS._hasOpenUserTurnForTest(ws), true, 'RED: tail scan reports open regardless of identity');

  setFlag(window, true);
  assert.equal(WS._hasOpenUserTurnForTest(ws), false, 'GREEN: identity mismatch reports NOT open');

  // And the positive case: identity present in the list reports open.
  ws._openTurnPromptUuid = 'old-prompt';
  assert.equal(WS._hasOpenUserTurnForTest(ws), true, 'GREEN: identity match reports open');
});

test('a completed response retains the tracked open prompt as its activity owner while history temporarily clears messages', () => {
  const { WS, state } = loadMemdaSession();
  const id = 'completed-owner-history-race';
  seedSession(state, id);
  const ws = WS.getState(id);
  ws.messages = [];
  ws._openTurnPromptUuid = 'prompt-open-during-history-replace';

  assert.equal(
    WS._latestUserMessageUuidForTest(ws),
    'prompt-open-during-history-replace',
    'the stable open-turn identity must survive a transient empty history array',
  );
});

// ---------------------------------------------------------------------------
// handleUser locates the just-upserted row by uuid, not [length-1].
// ---------------------------------------------------------------------------

function m6Scenario() {
  const { WS, state, window } = loadMemdaSession();
  const id = 'm6-session';
  seedSession(state, id);
  const ws = WS.getState(id);
  ws.messages = [
    { role: 'user', uuid: 'echo-uuid', content: 'optimistic text before the echo lands' },
    // Pushed AFTER the optimistic bubble by something else entirely (e.g. a live activity
    // row for an unrelated, still-open turn) — this is what [length-1] wrongly grabs.
    { role: 'assistant', uuid: 'unrelated-tail-row', content: 'unrelated content pushed after the optimistic bubble' },
  ];
  ws.auditMessages = ws.messages.slice();
  return { WS, state, window, id, ws };
}

test('(RED): handleUser stamps the lifecycle "live" record onto whatever row is '
  + '[length-1], not the actual echoed uuid, when the echo lands mid-list', () => {
  const { WS, window, id, ws } = m6Scenario();
  setFlag(window, false);
  WS.handleUser({ id, content: 'Hello from server echo', messageUuid: 'echo-uuid', timestamp: Date.now() });
  const history = ws.historyLifecycle;
  assert.ok(history, 'sanity: handleUser must have created the lifecycle store');
  const echoMeta = history.canonical.itemMetaById['echo-uuid'];
  const tailMeta = history.canonical.itemMetaById['unrelated-tail-row'];
  assert.ok(tailMeta && tailMeta.source === 'live', "RED (today's bug): the WRONG (tail) row got the live stamp");
  assert.ok(!echoMeta || echoMeta.source !== 'live', 'RED (bug): the actual echoed row was NOT correctly stamped');
});

test('(GREEN): handleUser stamps the lifecycle "live" record onto the actual echoed '
  + 'uuid, located by ws.messages.find, when the echo lands mid-list', () => {
  const { WS, window, id, ws } = m6Scenario();
  setFlag(window, true);
  WS.handleUser({ id, content: 'Hello from server echo', messageUuid: 'echo-uuid', timestamp: Date.now() });
  const history = ws.historyLifecycle;
  const echoMeta = history.canonical.itemMetaById['echo-uuid'];
  const tailMeta = history.canonical.itemMetaById['unrelated-tail-row'];
  assert.ok(echoMeta && echoMeta.source === 'live', 'GREEN: the actual echoed row gets the live stamp');
  assert.ok(!tailMeta || tailMeta.source !== 'live', 'GREEN: the unrelated tail row is untouched by this call');
});

// ---------------------------------------------------------------------------
// Collapse keys prefer uuid over historyIndex over messageIndex.
// ---------------------------------------------------------------------------

test('(RED-then-GREEN): promptCollapseKeyCandidates prefers uuid over historyIndex when '
  + 'the flag is on, and preserves the exact pre-change order when it is off', () => {
  const { WS, window } = loadMemdaSession();
  const msg = { uuid: 'prompt-uuid', historyIndex: 7 };

  // Compared via JSON.stringify, not assert.deepEqual: the array returned crosses the vm
  // sandbox boundary, so it has a different (cross-realm) Array prototype than this
  // context's Array — deepStrictEqual's prototype check would spuriously fail even when
  // the contents are identical.
  setFlag(window, false);
  assert.equal(
    JSON.stringify(WS._promptCollapseKeyCandidatesForTest(msg, 3)),
    JSON.stringify(['h7', 'uprompt-uuid', 'i3']),
    'RED/legacy order unchanged: historyIndex before uuid before messageIndex'
  );

  setFlag(window, true);
  assert.equal(
    JSON.stringify(WS._promptCollapseKeyCandidatesForTest(msg, 3)),
    JSON.stringify(['uprompt-uuid', 'h7', 'i3']),
    'GREEN: uuid now wins over historyIndex, messageIndex stays last'
  );
});

// ---------------------------------------------------------------------------
// The client attaches by identity, never by position, when identity exists; a
// durable keyless row (no turnId, no ownerMessageUuid, no resolvable parent chain) must render
// unattributed at its own position rather than positionally attach to whichever prompt turn
// happens to be "current"; terminal state resolves by turnId (turnTerminalOf), and the
// "Waiting…" placeholder is only ever the latest prompt turn while generating
// (emptyTurnPresentation).
// ---------------------------------------------------------------------------

test('(already GREEN, locking existing coverage): a response with metadata.turnId set to '
  + "an earlier prompt's uuid still lands in that prompt's turn even when positioned after a "
  + 'later prompt in the array', () => {
  const { WS, window } = loadMemdaSession();
  setFlag(window, true);
  const messages = [
    { role: 'user', uuid: 'umsg-A', content: 'Prompt A' },
    { role: 'user', uuid: 'umsg-B', content: 'Prompt B' },
    { role: 'assistant', uuid: 'answer-A', content: 'Answer for A', metadata: { turnId: 'umsg-A' } },
  ];
  const turns = WS._groupMemdaMessagesIntoTurnsForTest(messages);
  const turnA = turns.find((t) => t.prompt && t.prompt.message.uuid === 'umsg-A');
  const turnB = turns.find((t) => t.prompt && t.prompt.message.uuid === 'umsg-B');
  assert.equal(turnA.responses.length, 1);
  assert.equal(turnA.responses[0].message.uuid, 'answer-A');
  assert.equal(turnB.responses.length, 0);
});

test('(RED): a durable keyless row (historyRowUuid set, no turnId/ownerMessageUuid/parent) '
  + "positioned after prompt B must NOT attach positionally to B's turn (today it does, via "
  + 'the `if (!targetTurn) targetTurn = current;` positional fallback)', () => {
  const { WS, window } = loadMemdaSession();
  setFlag(window, true);
  const messages = [
    { role: 'user', uuid: 'umsg-A', content: 'Prompt A' },
    { role: 'assistant', uuid: 'answer-A', content: 'Answer for A', metadata: { turnId: 'umsg-A' } },
    { role: 'user', uuid: 'umsg-B', content: 'Prompt B' },
    {
      role: 'assistant', uuid: 'durable-keyless', historyRowUuid: 'durable-keyless',
      content: 'a durable row with no resolvable identity',
    },
  ];
  const turns = WS._groupMemdaMessagesIntoTurnsForTest(messages);
  const turnA = turns.find((t) => t.prompt && t.prompt.message.uuid === 'umsg-A');
  const turnB = turns.find((t) => t.prompt && t.prompt.message.uuid === 'umsg-B');
  assert.ok(turnA && turnB, 'sanity: both prompt turns must exist');
  assert.ok(
    !turnB.responses.some((r) => r.message.uuid === 'durable-keyless'),
    "RED: a durable keyless row must not attach positionally to prompt B's turn (not yet "
    + 'implemented — the row currently lands in whichever turn is "current" at its array position)',
  );
  assert.ok(
    !turnA.responses.some((r) => r.message.uuid === 'durable-keyless'),
    'sanity: the durable keyless row must not be misattributed to prompt A either',
  );
});

test('(RED): turnTerminalOf and emptyTurnPresentation are exported test hooks (added in '
  + 'a later change) — not yet present on MemdaSession', () => {
  const { WS } = loadMemdaSession();
  assert.equal(typeof WS._turnTerminalOfForTest, 'function',
    'turnTerminalOf is not yet exported from public/js/memda-session.js (API spec)');
  assert.equal(typeof WS._emptyTurnPresentationForTest, 'function',
    'emptyTurnPresentation is not yet exported from public/js/memda-session.js (API spec)');
});

test('(RED): emptyTurnPresentation resolves a turn\'s terminal by turnId, renders '
  + '{kind:"waiting"} only for the latest prompt while generating, and {kind:"no-response"} '
  + 'for any other empty turn with no terminal', () => {
  const { WS } = loadMemdaSession();
  // These calls throw today (WS._emptyTurnPresentationForTest is undefined, not yet
  // implemented) — the "not a function" TypeError is the RED signal requires.
  // Compared via JSON.parse(JSON.stringify(...)), not assert.deepEqual directly —
  // the returned object is built inside the vm-sandboxed MemdaSession, so it has a different
  // (cross-realm) Object.prototype than this file's literals; assert/strict's deepEqual is
  // deepStrictEqual, which checks prototypes and would spuriously fail on structurally-identical
  // objects (same pattern as above).
  const terminalRowWithTurnIdA = { role: 'system', metadata: { turnId: 'umsg-A', terminal: { status: 'failed' } } };
  const failedTurn = { prompt: { message: { uuid: 'umsg-A' } }, responses: [], isLatestPrompt: false };
  assert.deepEqual(
    JSON.parse(JSON.stringify(WS._emptyTurnPresentationForTest(failedTurn, { isGenerating: true, messages: [terminalRowWithTurnIdA] }))),
    { kind: 'terminal', status: 'failed' },
  );

  const waitingTurn = { prompt: { message: { uuid: 'umsg-B' } }, responses: [], isLatestPrompt: true };
  assert.deepEqual(
    JSON.parse(JSON.stringify(WS._emptyTurnPresentationForTest(waitingTurn, { isGenerating: true, messages: [] }))),
    { kind: 'waiting' },
  );

  const noResponseTurn = { prompt: { message: { uuid: 'umsg-C' } }, responses: [], isLatestPrompt: false };
  assert.deepEqual(
    JSON.parse(JSON.stringify(WS._emptyTurnPresentationForTest(noResponseTurn, { isGenerating: false, messages: [] }))),
    { kind: 'no-response' },
  );
});

'use strict';

// RED repro for the bug where a live-pushed assistant response renders ABOVE an older prompt
// after a history gap-repair page arrives:
//
//   - Live rows are pushed with NO historyIndex (memda-session.js handleResponse, the
//     assistantMsg construction ~:16221-16243).
//   - handleResponse registers that live item into the lifecycle canonical store via
//     applyHistoryLifecycleEvent (~:16267-16269), which funnels into mergeHistoryLifecycleItems
//     (~:2368) — the SAME function a durable history page's items go through.
//   - mergeHistoryLifecycleItems's canonical sort (~:2405-2413) is historyIndex-ONLY: the
//     comparator returns 0 when either side lacks historyIndex, so Array#sort's stability
//     guarantee keeps a index-less live item wherever it was inserted relative to anything it
//     ties with — including a later-arriving durable page item that legitimately belongs before
//     it in real order but was pushed into orderedIds AFTER the live item.
//   - History pages arriving in mode 'append'/'newer'/'around' (the "Retry missing range" gap
//     repair lane; routing at handleHistory ~:17204, applied via handleHistoryAppend ~:16656)
//     get their items appended to orderedIds after whatever's already there, so they can never
//     sort above a preceding index-less live row.
//   - handleHistoryAppend then rebuilds ws.messages straight from this canonical order
//     (ws._durableHistoryRows = historyLifecycleCanonicalItems(...); ws.messages =
//     ws.auditMessages.slice()), so the inversion becomes the rendered transcript order, and
//     groupMemdaMessagesIntoTurns (~:5500-5560) attaches a response to whichever prompt is
//     "current" at that position in the (already-inverted) list — the older prompt's real
//     answer gets attributed to a NEWER prompt's turn, and the older prompt renders with an
//     empty responses array ("Waiting for Memda response…").
//
// This test drives the REAL production functions end-to-end for the ordering-critical path:
//   - MemdaSession.handleHistory (the real top-level history message handler, real transport
//     admission / HistoryOperationController plumbing, real mergeHistoryLifecycleItems sort)
//     for both the initial durable seed and the later 'around'-mode gap-repair page.
//   - MemdaSession._groupMemdaMessagesIntoTurnsForTest (== the real groupMemdaMessagesIntoTurns)
//     for the turn-attachment assertion.
//
// DEVIATION from a literal handleResponse call (documented here): handleResponse
// requires a mounted `document.getElementById('memda-messages-' + id)` DOM node — if that's
// missing it early-returns via `requestHistory(...); return;` and performs NO push and NO
// canonical registration at all. Building a fake DOM sufficient to survive handleResponse's full
// downstream render pipeline (rerenderMemdaMessages -> renderMessagesIncrementally, tool-card
// rendering, scroll-guard machinery, etc.) is unrelated to the ordering bug under test and would
// make this repro fragile for the wrong reasons. Instead this test calls
// MemdaSession._applyHistoryLifecycleEventForTest — the exact function handleResponse calls
// (unmodified, same file, same code) to register a live-pushed item (no historyIndex) into the
// session's lifecycle canonical store — with the same argument shape handleResponse's call site
// uses (item, timelineIdentity: history.key.timelineIdentity, generation: history.coverage.generation).
// This exercises the real mergeHistoryLifecycleItems sort that IS the mechanism, without dragging
// in unrelated DOM rendering plumbing. See tests/memda-history-regression-guard.test.js and
// tests/memda-dead-buttons-incident-replay.test.js for the precedent of using real exported
// _*ForTest hooks / vm-loaded production functions rather than a reimplementation.

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const { loadMemdaSessionDependencies } = require('./helpers/load-memda-session-dependencies');
const runtimeHelpers = require('../public/js/memda-session-runtime-helpers');

// Same vm-load + HistoryOperationController auto-dispatch wrapper as
// tests/memda-history-regression-guard.test.js's loadMemdaSession, so handleHistory's real
// transport-admission path (requestId/cycleId/lane/generation matching) is satisfied rather
// than reimplemented or bypassed.
function loadMemdaSession(fetchImpl, sendImpl) {
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const state = { sessions: new Map(), activeTab: null };
  const sandbox = {
    window: { confirm: () => true, CTM_MEMDA_HISTORY_HTTP_FALLBACK: false },
    document: { getElementById: () => null },
    navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
    fetch: fetchImpl || (() => Promise.resolve({ ok: true, json: () => Promise.resolve({}) })),
    send: sendImpl || (() => {}),
    state,
    escHtml: (s) => s,
    DOMPurify: { sanitize: (s) => s },
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  loadMemdaSessionDependencies(sandbox);
  vm.runInNewContext(code, sandbox);
  const WS = sandbox.window.MemdaSession;
  const deliverOwnedHistory = WS.handleHistory;
  WS.handleHistory = (payload) => {
    const ws = WS.getState(payload.id);
    const requestId = Number(payload.historyRequestId || 0);
    const mode = String(payload.mode || 'replace');
    const existing = ws.historyOperationController.operation(requestId);
    if (requestId > 0 && (!existing || existing.status !== 'pending')) {
      const operation = ws.historyOperationController.dispatch({
        mode,
        lane: mode === 'prepend' ? 'older' : (mode === 'newer' || mode === 'append' ? 'newer' : 'history'),
        transport: 'websocket',
        timelineIdentity: ws.historyLifecycle?.key?.timelineIdentity || null,
        cursor: payload.request?.requestedCursor
          ?? payload.before ?? payload.afterCursor ?? payload.historyWatermark ?? payload.around ?? null,
        requestedGeneration: Number(payload.request?.requestedGeneration
          ?? payload.projectionEpoch ?? ws._historyProjectionEpoch ?? 0),
        requestedOrderingGeneration: Number(payload.request?.requestedOrderingGeneration
          ?? payload.orderingEpoch ?? ws._historyOrderingEpoch ?? 0),
        newCycle: mode === 'replace' || mode === 'around',
        timeoutMs: 0,
      }).operation;
      payload.historyRequestId = operation.requestId;
      payload.historyContractVersion = operation.contractVersion;
      payload.historyCycleId = operation.cycleId;
      payload.historyMode = operation.mode;
      payload.requestedGeneration = operation.requestedGeneration;
      payload.requestedOrderingGeneration = operation.requestedOrderingGeneration;
      payload.requestedCursor = operation.cursor;
    }
    return deliverOwnedHistory(payload);
  };
  return { WS, state };
}

function seedSession(state, id) {
  state.sessions.set(id, { id, meta: { type: 'memda' } });
}

function durableRow(role, content, uuid, historyIndex) {
  return {
    role,
    content,
    uuid,
    historyRowUuid: uuid,
    historyIndex,
    messageIndex: historyIndex,
    orderKey: '0:' + String(historyIndex).padStart(8, '0'),
    timestamp: historyIndex + 1,
  };
}

test('(RED, must fail today): gap-repair page for an older prompt sorts BEFORE a live '
  + 'row lacking historyIndex, and the turn grouping attaches the older prompt its real '
  + 'response', { todo: false }, () => {
  const { WS, state } = loadMemdaSession();
  const SESSION_ID = 'order-inversion-session';
  seedSession(state, SESSION_ID);

  // 1) Seed six durable, already-lifecycle-known rows — two settled Q&A turns, then an OLDER
  // prompt (historyIndex 4) whose real durable answer (historyIndex 5) is MISSING from the
  // window (the "missing range" the retry pill repairs), then a NEWER prompt (historyIndex 6)
  // submitted after that answer. The gap answer sits BETWEEN the two prompts: an earlier revision
  // of this test put the gap answer at an index GREATER than the newer prompt, which mis-models the
  // durable order — the missing answer really sits BETWEEN the two prompts (5 < 6), which is what makes
  // positional turn attachment correct once the ORDER is correct. Still RED pre-fix: with
  // the kill switch (window.CTM_CONV_ORDER_AUTHORITY_CLIENT = '0', the pre-fix comparator) the
  // index-less live row ties with everything and the gap-repair row lands below it.
  WS.handleHistory({
    id: SESSION_ID,
    historyRequestId: 1,
    messages: [
      durableRow('user', 'seed prompt 0', 'seed-0', 0),
      durableRow('assistant', 'seed answer 0', 'seed-1', 1),
      durableRow('user', 'seed prompt 1', 'seed-2', 2),
      durableRow('assistant', 'seed answer 1', 'seed-3', 3),
      durableRow('user', 'OLDER PROMPT (awaiting its real answer)', 'older-prompt', 4),
      durableRow('user', 'NEWER PROMPT (submitted after the older prompt was answered)', 'newer-prompt', 6),
    ],
    total: 7,
  });

  const ws = WS.getState(SESSION_ID);
  assert.ok(ws.historyLifecycle, 'seeding must have created the lifecycle canonical store');
  assert.equal(ws.messages.length, 6, 'sanity: all six seeded rows are visible before the live push');

  // 2) LIVE assistant push — no historyIndex, exactly the item shape handleResponse builds
  // (memda-session.js ~:16221-16243) and registers via applyHistoryLifecycleEvent
  // (~:16267-16269). This is the REAL production function, called with the real argument
  // shape handleResponse's own call site uses.
  const liveItem = {
    role: 'assistant',
    content: 'LIVE answer (streamed for the newer prompt, not yet durable)',
    model: '',
    latency_ms: 0,
    timestamp: Date.now(),
    toolCalls: [],
    uuid: 'live-answer-newer',
  };
  const liveApply = WS._applyHistoryLifecycleEventForTest(ws.historyLifecycle, {
    item: liveItem,
    timelineIdentity: ws.historyLifecycle.key.timelineIdentity,
    generation: ws.historyLifecycle.coverage.generation,
  });
  assert.equal(liveApply.applied, true, 'the live push must be accepted into the canonical store');

  // 3) The gap-repair page: an 'around'-mode history reply carrying the durable row that was
  // missing from the seeded window — historyIndex 5, the OLDER prompt's real answer, whose
  // durable position is BETWEEN the two prompts.
  WS.handleHistory({
    id: SESSION_ID,
    historyRequestId: 2,
    mode: 'around',
    messages: [
      durableRow('assistant', 'GAP-REPAIR: the real answer for the older prompt', 'gap-repair-answer-older', 5),
    ],
    total: 7,
    hasMore: false,
    hasMoreNewer: false,
  });

  const finalWs = WS.getState(SESSION_ID);
  const uuids = finalWs.messages.map((m) => m.uuid);
  const gapIdx = uuids.indexOf('gap-repair-answer-older');
  const liveIdx = uuids.indexOf('live-answer-newer');
  assert.notEqual(gapIdx, -1, 'the gap-repair row must be present in the rendered transcript');
  assert.notEqual(liveIdx, -1, 'the live row must be present in the rendered transcript');

  // (a) Monotonic-by-durable-order: a page proving a definite durable position (historyIndex 6)
  // for the older prompt's real answer must sort BEFORE a row that has no durable position at
  // all (the live push). Today it does not — mergeHistoryLifecycleItems's comparator ties on
  // the index-less live row and Array#sort's stability keeps the live row in the insertion
  // order it already had (before the gap-repair page even arrived).
  assert.ok(gapIdx < liveIdx,
    `(a): the gap-repair row (index ${gapIdx}) must sort BEFORE the live row (index ${liveIdx}) `
    + 'in the final transcript order — got the inversion the mechanism describes');

  // (b) Turn grouping: the older prompt's turn must have the gap-repair answer as its response
  // (not an empty responses array, and not misattributed to the newer prompt's turn).
  const turns = WS._groupMemdaMessagesIntoTurnsForTest(finalWs.messages);
  const olderTurn = turns.find((t) => t.prompt && t.prompt.message && t.prompt.message.uuid === 'older-prompt');
  const newerTurn = turns.find((t) => t.prompt && t.prompt.message && t.prompt.message.uuid === 'newer-prompt');
  assert.ok(olderTurn, 'the older prompt must still start its own turn');
  assert.ok(newerTurn, 'the newer prompt must still start its own turn');

  const olderTurnHasGapAnswer = olderTurn.responses.some((r) => r.message && r.message.uuid === 'gap-repair-answer-older');
  const newerTurnHasGapAnswer = newerTurn.responses.some((r) => r.message && r.message.uuid === 'gap-repair-answer-older');

  assert.ok(olderTurnHasGapAnswer,
    '(b): the OLDER prompt\'s turn must contain its own real (gap-repaired) answer as a '
    + 'response — got responses='
    + JSON.stringify(olderTurn.responses.map((r) => r.message && r.message.uuid)));
  assert.ok(!newerTurnHasGapAnswer,
    '(b): the older prompt\'s real answer must NOT be misattributed to the newer prompt\'s '
    + 'turn — got responses='
    + JSON.stringify(newerTurn.responses.map((r) => r.message && r.message.uuid)));
});

// ---------------------------------------------------------------------------
// A row is durable for compareTranscriptOrder if it has a '0:' orderKey, a finite
// historyIndex, OR a historyRowUuid. Today isDurableTranscriptRow does not exist —
// durableTranscriptOrderKeyOf only checks orderKey and compareTranscriptOrder only checks
// orderKey/historyIndex, so a page row whose only durability evidence is historyRowUuid is
// treated exactly like a keyless row: both branches (aDurable/bDurable) come back false and
// the comparator falls through to `return 0` (a tie) against a live-stamped row, instead of
// sorting the durable row first.
// ---------------------------------------------------------------------------

test('(RED): a keyless durable page row (historyRowUuid only, no orderKey/historyIndex) '
  + 'must sort BEFORE a live-stamped row, never tie with it', () => {
  const { WS } = loadMemdaSession();
  const a = { role: 'assistant', uuid: 'x', historyRowUuid: 'x', content: 'durable page row' };
  const b = { role: 'assistant', uuid: 'x', historyRowUuid: 'x', content: 'durable page row' };
  WS._stampLiveTranscriptRowForTest(null, b);
  assert.ok(Number.isFinite(b._liveArrivalSeq), 'sanity: b must have received a live-arrival stamp');

  assert.ok(WS.compareTranscriptOrder(a, b) < 0,
    'RED: a durable keyless row (historyRowUuid) must sort BEFORE a live-stamped row — '
    + `got compareTranscriptOrder(a, b) = ${WS.compareTranscriptOrder(a, b)} (today: a tie, 0)`);
  assert.ok(WS.compareTranscriptOrder(b, a) > 0,
    'RED: the live-stamped row must sort AFTER the durable keyless row in the reverse comparison');
});

// Comparator consistency: a row can be BOTH durable (historyRowUuid) AND
// live-stamped (a durable echo upserted onto a live row) — "durable" must exclude live-stamped
// rows or the guards above break and cmp(a,b)/cmp(b,a) can both return the same sign (an
// inconsistent, engine-dependent sort, the MDN Array#sort comparator pitfall).
test('compareTranscriptOrder stays a consistent (antisymmetric) comparator for two rows that '
  + 'are BOTH durable (historyRowUuid) and live-stamped', () => {
  const { WS } = loadMemdaSession();
  const x = { role: 'assistant', uuid: 'x', historyRowUuid: 'x', content: 'x' };
  const y = { role: 'assistant', uuid: 'y', historyRowUuid: 'y', content: 'y' };
  WS._stampLiveTranscriptRowForTest(null, x);
  WS._stampLiveTranscriptRowForTest(null, y);
  assert.ok(x._liveArrivalSeq < y._liveArrivalSeq, 'sanity: x arrived before y');
  assert.ok(WS.compareTranscriptOrder(x, y) < 0, 'both durable+live: falls to the live-vs-live ordinal tier, x first');
  assert.ok(WS.compareTranscriptOrder(y, x) > 0, 'both durable+live: reverse comparison is consistent');

  const pairs = [[x, y], [{ historyRowUuid: 'p' }, { _liveArrivalSeq: 1 }], [{}, {}]];
  pairs.forEach(([p, q]) => {
    const forward = Math.sign(WS.compareTranscriptOrder(p, q));
    const reverse = Math.sign(WS.compareTranscriptOrder(q, p));
    assert.ok(forward + reverse === 0,
      `compareTranscriptOrder must be antisymmetric for ${JSON.stringify(p)} vs ${JSON.stringify(q)} — `
      + `got sign(cmp(p,q))=${forward}, sign(cmp(q,p))=${reverse}`);
  });
});

// ---------------------------------------------------------------------------
// mergeHistoryRowsByIdentity
// must compare `kind` rank BEFORE falling back to insertion ordinal. Today (public/js/memda-
// session-runtime-helpers.js:349-396) the sort comparator is:
//
//   if (left.kind === right.kind) { compare value }
//   return a.ordinal - b.ordinal;
//
// — when `left.kind !== right.kind` it falls straight to the ordinal difference, ignoring rank
// entirely. Folded in here (test-file-count ceiling) rather than kept as its own
// file: this pure-function rank defect in memda-session-runtime-helpers.js needs none of the
// MemdaSession vm-load + handleHistory harness above — a direct require of the module (same
// require() used by tests/memda-conv-tail-truth.test.js and
// tests/memda-history-window-state.test.js) exercises the exact same production code.
// ---------------------------------------------------------------------------

function mergeRankIdentityOf(message) {
  return message && message.uuid ? String(message.uuid) : null;
}

test('(RED): mergeHistoryRowsByIdentity ranks by kind before falling back to insertion '
  + 'ordinal — a kind-2 (messageIndex) row inserted AFTER a kind-3 (ordinal-only) row must '
  + 'still sort by rank, not insertion order', () => {
  // rowA: kind 3 (ordinal-only, the weakest ordering evidence) — arrives first (existing).
  // rowB: kind 2 (messageIndex-backed, stronger ordering evidence) — arrives second (incoming).
  const rowA = { uuid: 'a', content: 'ordinal-only row (kind 3)' };
  const rowB = { uuid: 'b', content: 'messageIndex-backed row (kind 2), merged in AFTER rowA' };
  const kindByUuid = { a: 3, b: 2 };
  const valueByUuid = { a: 0, b: 5 };

  const merged = runtimeHelpers.mergeHistoryRowsByIdentity([rowA], [rowB], {
    historyMessageIdentity: mergeRankIdentityOf,
    historyMessageOrderValue: (message, fallbackOrdinal) => ({
      kind: kindByUuid[message.uuid],
      value: valueByUuid[message.uuid] != null ? valueByUuid[message.uuid] : fallbackOrdinal,
    }),
  });

  assert.equal(merged.length, 2, 'sanity: both identity-distinct rows must survive the merge');
  assert.equal(merged[0].uuid, 'b',
    'RED: the lower-kind (more authoritative) row must sort first even though it was merged in '
    + `AFTER the higher-kind row — got order [${merged.map((m) => m.uuid).join(', ')}]`);
  assert.equal(merged[1].uuid, 'a');
});

'use strict';

// Conversation-view: buildConversationPageV3
// pages a v2-only session on TURN boundaries, never splitting a human turn across a page, and
// a non-human user row (context_note) is context belonging to the turn it follows, never a
// turn start of its own.

const assert = require('node:assert/strict');
const test = require('node:test');

const { withClonedDb } = require('./helpers/temp-db');
const { buildConversationPageV3 } = require('../lib/conversation-page-v3');
const { isTurnStart } = require('../lib/session-messages-page');
const { ensureConversationStoreV2, commitConversationBatchV2 } = require('../lib/conversation-store-v2');

const SID = 'sess-turn-paging';

// Builds: 2 'setup' rows (turn_id='setup', before the first prompt), then 3 human turns, each
// with a human user_prompt, an interleaved context_note (peer, then task_notification, then
// peer again), assistant_reasoning, assistant_progress, assistant_final, and an
// progress -- ~40 rows total.
function seedFixture(db) {
  ensureConversationStoreV2(db);
  const items = [];
  let pos = 0;
  const nextPos = () => `pos-${String(pos++).padStart(6, '0')}`;
  const push = (spec) => items.push({
    stableKey: `item-${items.length}`,
    sessionId: SID,
    turnId: spec.turnId,
    kind: spec.kind,
    provenance: spec.provenance ?? '',
    text: spec.text,
    provider: 'claude',
    model: null,
    createdAtMs: 1_700_000_000_000 + items.length,
    positionKey: nextPos(),
  });

  // Setup group (2 rows, before the first human prompt).
  push({ turnId: 'setup', kind: 'context_note', provenance: 'harness_context', text: 'setup note 1' });
  push({ turnId: 'setup', kind: 'assistant_progress_summary', text: 'setup summary' });

  // 3 human turns, each ~13 rows (interleaved context_note/reasoning/progress/
  // final, plus filler progress rows) so maxSourceRows below (10) is smaller than the whole
  // fixture but never smaller than a single turn's own row count -- a turn is never forced to
  // split, so the "no page starts inside a turn" invariant can hold exactly, while still forcing
  // several pages (~39 rows total across 3 turns + 2 setup rows).
  const peerProvenances = ['peer', 'task_notification', 'peer'];
  for (let turn = 0; turn < 3; turn += 1) {
    const turnId = `turn-${turn}`;
    push({ turnId, kind: 'user_prompt', provenance: 'human', text: `human prompt ${turn}` });
    push({ turnId, kind: 'context_note', provenance: peerProvenances[turn], text: `context note ${turn}` });
    push({ turnId, kind: 'assistant_reasoning', text: `reasoning ${turn}` });
    push({ turnId, kind: 'assistant_progress', text: `progress ${turn}` });
    push({ turnId, kind: 'assistant_progress', text: `progress again ${turn}` });
    for (let filler = 0; filler < 7; filler += 1) {
      push({
        turnId,
        kind: filler % 2 === 0 ? 'assistant_progress' : 'context_note',
        provenance: filler % 2 === 0 ? '' : 'peer',
        text: `filler ${turn}-${filler}`,
      });
    }
    push({ turnId, kind: 'assistant_final', text: `final answer ${turn}` });
  }

  commitConversationBatchV2(db, {
    items,
    cursor: {
      sourceId: `claude:${SID}`, provider: 'claude', sourceFingerprint: `fp-${SID}`,
      byteOffset: items.length, sourceSize: items.length, parserVersion: 2,
    },
    nowMs: 1_700_000_100_000,
  });
  return items;
}

test('paging with a small maxSourceRows never starts a page inside a turn, and the whole session is delivered across pages', async () => {
  await withClonedDb(async (db) => {
    const items = seedFixture(db);

    // Walk pages, newest-first via mode:'turns', small maxSourceRows to force several pages.
    // Per the physical-row-budget mechanism (tests-integration/conversation-page-v3.test.js
    // "v3 physical row budget returns an exact residual continuation, never a silent slice"),
    // fetching the newest maxSourceRows+1 rows can legitimately land mid-turn -- even on the
    // very first page, before any cursor exists -- when a turn's start lies further back than
    // the window. That is never delivered as a silent/unflagged boundary: whenever a page's
    // first record is not a turn start (or the setup group), page.turnContinuation.partial is
    // true and page.residualCursor reaches the missing earlier part of that same turn. So
    // "never starts a page inside a turn" is the honesty invariant below, not a claim
    // that a window can never land mid-turn; the walk itself follows residualCursor (to finish
    // a flagged-partial turn) ahead of olderCursor (to move to the next fresh window) so every
    // row is still delivered exactly once.
    let cursor = null;
    let direction = 'range';
    const seenStableKeys = [];
    let guard = 0;
    for (;;) {
      guard += 1;
      assert.ok(guard < 50, 'must not spin forever');
      const page = buildConversationPageV3(db, {
        sessionId: SID, mode: 'turns', direction, cursor, limit: 3, maxSourceRows: 15,
      });
      assert.equal(page.result.status, 'ready');
      if (page.records.length) {
        const first = page.records[0];
        const firstIsSetup = first.turnId === 'setup';
        const firstIsTurnStart = isTurnStart(first);
        const flaggedPartial = page.page.turnContinuation && page.page.turnContinuation.partial === true;
        assert.ok(firstIsSetup || firstIsTurnStart || flaggedPartial,
          `an unflagged page must start on a turn boundary or the setup group, got turnId=${first.turnId} kind=${first.kind}`);
      }
      for (const record of page.records) seenStableKeys.push(record.stableKey);
      if (page.page.residualCursor) {
        cursor = page.page.residualCursor;
        direction = 'older';
        continue;
      }
      if (!page.page.olderCursor) break;
      cursor = page.page.olderCursor;
      direction = 'older';
    }
    // Every item delivered exactly once, oldest-to-newest walk covers the whole store.
    const expectedStableKeys = items.map((item) => item.stableKey);
    assert.deepEqual(
      [...seenStableKeys].sort(),
      [...expectedStableKeys].sort(),
      'every seeded row (setup + all 3 turns) is delivered across pages, no dup/drop',
    );
  });
});

// The loose test above proves an HONESTY invariant (a page that starts
// mid-turn is always flagged via turnContinuation.partial and its shed rows are reachable
// through residualCursor). The strict claim -- no page starts inside a turn -- holds only when
// _turnWindow's own ">turnLimit" slice (lib/conversation-page-v3.js _turnWindow) does the
// trimming, because that slice cuts at a turn start. When the fetched window holds fewer than
// turnLimit+1 turn starts, _turnWindow returns it unchanged and the PHYSICAL row-budget trim
// (maxSourceRows) sheds rows from the leading edge instead; in the older/range walk that
// leading slice is mid-turn, so the page starts inside a turn, partial is true and the
// residualCursor reaches exactly the shed rows. That trim is pre-existing and out of scope here.
// Concretely: limit:1 with maxSourceRows spanning two 13-row turns (2*13-1 = 25, so the
// sourceLimit = 26 window always holds >= 2 turn starts) makes _turnWindow do the cut, so the
// literal invariant holds on every page; limit:3 with maxSourceRows 13..41 does not, and a
// first-record-is-a-turn-start assertion at limit:3 would pin a false invariant.
test('(strict): with maxSourceRows large enough relative to the per-page turn budget, every page starts cleanly and is never flagged partial', async () => {
  await withClonedDb(async (db) => {
    const items = seedFixture(db);
    let cursor = null;
    let direction = 'range';
    const seenStableKeys = [];
    let guard = 0;
    for (;;) {
      guard += 1;
      assert.ok(guard < 50, 'must not spin forever');
      const page = buildConversationPageV3(db, {
        sessionId: SID, mode: 'turns', direction, cursor, limit: 1, maxSourceRows: 25,
      });
      assert.equal(page.result.status, 'ready');
      assert.equal(page.page.residualCursor, null, 'no page should need the residual escape hatch');
      assert.ok(
        !page.page.turnContinuation || page.page.turnContinuation.partial !== true,
        'no page should be flagged partial when maxSourceRows comfortably covers the turn budget',
      );
      if (page.records.length) {
        const first = page.records[0];
        const firstIsSetup = first.turnId === 'setup';
        assert.ok(firstIsSetup || isTurnStart(first),
          `every page must start on a turn boundary or the setup group, got turnId=${first.turnId} kind=${first.kind}`);
      }
      for (const record of page.records) seenStableKeys.push(record.stableKey);
      if (!page.page.olderCursor) break;
      cursor = page.page.olderCursor;
      direction = 'older';
    }
    const expectedStableKeys = items.map((item) => item.stableKey);
    assert.deepEqual(
      [...seenStableKeys].sort(),
      [...expectedStableKeys].sort(),
      'every seeded row is still delivered exactly once with the strict (never-flagged) walk',
    );
  });
});

test('no context_note record is ever a turn start; every record carries provenance and kind; context_note maps to role user', async () => {
  await withClonedDb(async (db) => {
    seedFixture(db);
    const page = buildConversationPageV3(db, {
      sessionId: SID, mode: 'messages', direction: 'range', limit: 200, maxSourceRows: 200,
    });
    assert.equal(page.result.status, 'ready');
    assert.ok(page.records.length > 30, 'sanity: most/all of the ~40-row fixture is on this page');

    const contextNoteRecords = page.records.filter((record) => record.kind === 'context_note');
    assert.ok(contextNoteRecords.length >= 4, 'sanity: several context_note rows are present');
    for (const record of contextNoteRecords) {
      assert.equal(isTurnStart(record), false, `context_note (provenance=${record.provenance}) must never start a turn`);
      assert.equal(record.role, 'user', 'a context_note row is still role:user');
    }

    // The turn-boundary records are EXACTLY the 3 human user_prompt rows.
    const turnStartKeys = page.records.filter((record) => isTurnStart(record)).map((record) => record.stableKey);
    const humanPromptKeys = page.records
      .filter((record) => record.kind === 'user_prompt' && record.provenance === 'human')
      .map((record) => record.stableKey);
    assert.deepEqual(turnStartKeys.sort(), humanPromptKeys.sort());
    assert.equal(turnStartKeys.length, 3);

    // Every record carries provenance and kind (added-only fields; provenance may be '').
    for (const record of page.records) {
      assert.equal(typeof record.kind, 'string');
      assert.notEqual(record.kind, '');
      assert.equal(typeof record.provenance, 'string');
    }
  });
});

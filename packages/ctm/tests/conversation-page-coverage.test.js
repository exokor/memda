'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const fs = require('node:fs');
const path = require('node:path');

const projection = require('../lib/session-messages-projection');
const { addConversationPageCursors } = require('../lib/conversation-page-cursor');

const messages = [
  { role: 'user', text: 'prompt', timestamp: '2026-08-08T10:00:00Z', parentUuid: 'p1', historyIndex: 10 },
  { role: 'assistant', text: 'response', timestamp: '2026-08-08T10:00:01Z', parentUuid: 'a1', historyIndex: 11 },
];

test('newest paginated response declares bounded latest-turn coverage', () => {
  const response = projection.buildPaginatedPageResponse({
    baseMessages: messages,
    pageMeta: { total: 100, offset: 0, next_offset: 2, has_more: true, page_kind: 'turns' },
    extra: { settled: true, readiness: { reason: 'complete' } },
  });
  assert.deepEqual(response.coverage, {
    kind: 'latest-turns',
    level: 'tail',
    complete: false,
    authoritative: true,
    generation: 0,
    orderingGeneration: 0,
    lowerBound: { messageId: response.messages[0].id, messageIndex: 10 },
    upperBound: { messageId: response.messages[1].id, messageIndex: 11 },
    rangeCursor: null,
    olderCursor: null,
    newerCursor: null,
    gaps: [],
    catchingUp: false,
    lag: null,
  });
});

test('offset response declares older-page coverage and a one-page conversation is complete', () => {
  const older = projection.buildPaginatedPageResponse({
    baseMessages: messages,
    pageMeta: { total: 100, offset: 20, next_offset: 22, has_more: true, page_kind: 'turns' },
    extra: { settled: true, readiness: { reason: 'complete' } },
  });
  const complete = projection.buildPaginatedPageResponse({
    baseMessages: messages,
    pageMeta: { total: 2, offset: 0, next_offset: 2, has_more: false, page_kind: 'turns' },
    extra: { settled: true, readiness: { reason: 'complete' } },
  });
  assert.equal(older.coverage.kind, 'older-before');
  assert.equal(older.coverage.complete, false);
  assert.equal(complete.coverage.kind, 'complete');
  assert.equal(complete.coverage.level, 'complete');
  assert.equal(complete.coverage.complete, true);
});

test('partial or unsettled sources cannot declare authoritative complete coverage', () => {
  const response = projection.buildPaginatedPageResponse({
    baseMessages: [],
    pageMeta: { total: 0, offset: 0, next_offset: 0, has_more: false, page_kind: 'turns' },
    extra: {
      settled: false,
      readiness: { reason: 'partial_window', rowCount: 0 },
      catchingUp: true,
    },
  });

  assert.equal(response.coverage.authoritative, false);
  assert.equal(response.coverage.complete, false);
  // A partial-window/catching-up page carries no synthesized gap — it is a tail,
  // not a gap. `authoritative:false` alone still blocks the empty-state gate.
  assert.equal(response.coverage.level, 'tail');
  assert.deepEqual(response.coverage.gaps, []);
  assert.equal(response.timeline.freshness, 'catching_up');
  assert.equal(response.result.status, 'degraded');
});

test('coverage carries cursor and generation ownership', () => {
  const response = projection.buildPaginatedPageResponse({
    baseMessages: messages,
    pageMeta: {
      total: 100,
      offset: 0,
      next_offset: 2,
      has_more: true,
      olderCursor: 'older-2',
      newerCursor: 'newer-2',
      rangeCursor: 'range-2',
      projectionEpoch: 9,
    },
    publicIdentity: { timelineId: 'timeline-1' },
    extra: { settled: true, readiness: { reason: 'complete' } },
  });

  assert.equal(response.coverage.generation, 9);
  assert.equal(response.coverage.rangeCursor, 'range-2');
  assert.equal(response.coverage.olderCursor, 'older-2');
  assert.equal(response.coverage.newerCursor, 'newer-2');
  assert.deepEqual(response.timeline.identity, { timelineId: 'timeline-1' });
  assert.equal(response.timeline.generation, 9);
});

test('source readiness must positively establish authoritative coverage', () => {
  const unproven = projection.conversationPageCoverage({
    offset: 0,
    has_more: false,
  }, []);
  const proven = projection.conversationPageCoverage({
    offset: 0,
    has_more: false,
    settled: true,
    readiness: { reason: 'complete' },
  }, []);

  assert.equal(unproven.authoritative, false);
  assert.equal(unproven.complete, false);
  // A bare/unproven page carries no evidence of a missing range, so it is a tail, not a gap.
  assert.equal(unproven.level, 'tail');
  assert.deepEqual(unproven.gaps, []);
  assert.equal(proven.authoritative, true);
  assert.equal(proven.complete, true);
});

// A lag-only catch-up page carries no synthesized gap. RED at base: this produced
// `level:'gapped'` with a synthesized `{ reason: 'rows_behind', ... }` entry.
test('a lag-only catch-up page is a tail, not a synthesized gap', () => {
  const twenty = Array.from({ length: 20 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `m${i}`,
    historyIndex: i,
  }));
  const coverage = projection.conversationPageCoverage({
    offset: 0,
    has_more: true,
    olderCursor: 'c1',
    settled: false,
    stale: true,
    catchingUp: true,
    degraded: false,
    readiness: { reason: 'rows_behind' },
    lag: { bytes: 4096, seconds: 3 },
  }, twenty);

  assert.equal(coverage.level, 'tail');
  assert.equal(coverage.authoritative, false);
  assert.equal(coverage.complete, false);
  assert.equal(coverage.catchingUp, true);
  assert.deepEqual(coverage.lag, { bytes: 4096, seconds: 3 });
  assert.deepEqual(coverage.gaps, []);
});

// A real residual entry produced by conversation-page-cursor.js carries
// `evidence: 'residual_range'` and keeps its rangeCursor intact.
test('a real residual-range gap is gapped and carries evidence', () => {
  const page = addConversationPageCursors({
    turn_count: 10,
    total: 30,
    residual_ranges: [{
      lowerBound: { messageId: 'm-5' },
      upperBound: { messageId: 'm-9' },
      estimatedTurnCount: 5,
      offset: 5,
      size: 5,
    }],
  }, {
    sessionId: 'session-1', identity: 'timeline-1', generation: 1, mode: 'turns', offset: 0,
  });
  const coverage = projection.conversationPageCoverage(page, messages);

  assert.equal(coverage.level, 'gapped');
  assert.equal(coverage.gaps.length, 1);
  assert.equal(coverage.gaps[0].evidence, 'residual_range');
  assert.ok(coverage.gaps[0].rangeCursor, 'residual gap keeps its rangeCursor');
  assert.deepEqual(coverage.gaps[0].lowerBound, { messageId: 'm-5' });
  assert.deepEqual(coverage.gaps[0].upperBound, { messageId: 'm-9' });
});

// A source-unavailable page with zero messages is the ONE remaining synthesis
// case — no repair (no cursors on that branch).
test('source_unavailable with zero messages synthesizes exactly one evidence-stamped gap', () => {
  const coverage = projection.conversationPageCoverage({
    offset: 0,
    has_more: false,
    readiness: { reason: 'source_unavailable' },
  }, []);

  assert.equal(coverage.level, 'gapped');
  assert.equal(coverage.gaps.length, 1);
  assert.deepEqual(coverage.gaps[0], {
    evidence: 'source_unavailable',
    reason: 'source_unavailable',
    lowerBound: null,
    upperBound: null,
  });
  assert.equal(coverage.gaps[0].repair, undefined);
});

// Settled + stale is a tail with no gap named 'complete'.
test("settled + stale never synthesizes a gap named 'complete'", () => {
  const coverage = projection.conversationPageCoverage({
    offset: 0,
    has_more: false,
    settled: true,
    stale: true,
  }, messages);

  assert.equal(coverage.level, 'tail');
  assert.equal(coverage.authoritative, false);
  assert.deepEqual(coverage.gaps, []);
});

// Source pin — every `gaps.push(` inside conversationPageCoverage must be guarded by
// `readinessReason === 'source_unavailable'` in the same `if`. Fails loudly if the function is
// renamed/moved so this pin cannot silently pass on a missing function.
test('source pin — every gaps.push in conversationPageCoverage is source_unavailable-gated', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '../lib/session-messages-projection.js'), 'utf8',
  );
  const start = source.indexOf('function conversationPageCoverage(');
  assert.ok(start >= 0, 'conversationPageCoverage function not found in source');
  const end = source.indexOf('\nfunction ', start + 1);
  const body = source.slice(start, end >= 0 ? end : undefined);

  const pushMatches = body.match(/gaps\.push\(/g) || [];
  assert.ok(pushMatches.length > 0, 'expected at least one gaps.push( in conversationPageCoverage');

  // Every push site sits inside a guard testing readinessReason === 'source_unavailable'
  // that has not yet been closed by the time the push executes.
  let cursor = 0;
  for (const _match of pushMatches) {
    const pushIndex = body.indexOf('gaps.push(', cursor);
    const guardSlice = body.slice(0, pushIndex);
    const lastIf = guardSlice.lastIndexOf('if (');
    assert.ok(lastIf >= 0, 'gaps.push( found with no enclosing if-guard');
    const guardCondition = guardSlice.slice(lastIf);
    assert.ok(
      guardCondition.includes("readinessReason === 'source_unavailable'"),
      `gaps.push( guard does not test readinessReason === 'source_unavailable': ${guardCondition}`,
    );
    cursor = pushIndex + 'gaps.push('.length;
  }
});

// A bare page with no flags at all is a tail, not a gap.
test('a bare page is a tail with no gaps', () => {
  const coverage = projection.conversationPageCoverage({ offset: 0, has_more: false }, []);
  assert.equal(coverage.level, 'tail');
  assert.equal(coverage.authoritative, false);
  assert.equal(coverage.complete, false);
  assert.deepEqual(coverage.gaps, []);
});

// The fresh-lane catch-up page is the very page `result.transient` was
// written for, and it always carries `readiness.reason === 'rows_behind'`. RED at base: the
// emit guard also required `!readinessReason`, so `transient` was never on the wire.
test('a fresh-lane catch-up page is degraded-but-transient on the wire', () => {
  const twenty = Array.from({ length: 20 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `m${i}`,
    historyIndex: i,
  }));
  const page = {
    offset: 0,
    has_more: true,
    olderCursor: 'c1',
    settled: false,
    stale: true,
    catchingUp: true,
    degraded: false,
    readiness: { reason: 'rows_behind' },
    lag: { bytes: 4096, seconds: 3 },
    messages: twenty,
  };
  const coverage = projection.conversationPageCoverage(page, twenty);
  const envelope = projection.conversationLifecycleEnvelope({ ...page, coverage });

  assert.equal(envelope.result.status, 'degraded');
  assert.equal(envelope.result.transient, true);
  assert.equal(envelope.result.reason, 'rows_behind');
  assert.equal(envelope.timeline.freshness, 'catching_up');
});

// Mirror: a STALE-LANE page (a real miss, `degraded:true`) echoes catchingUp but must
// never be marked transient — the client keys the catch-up state off that discriminator.
test('a stale-lane page that echoes catchingUp is never transient', () => {
  const twenty = Array.from({ length: 20 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `m${i}`,
    historyIndex: i,
  }));
  const page = {
    offset: 0,
    has_more: true,
    olderCursor: 'c1',
    settled: false,
    stale: true,
    catchingUp: true,
    degraded: true,
    degradedReason: 'freshness_gate',
    readiness: { reason: 'rows_behind' },
    lag: { bytes: 4096, seconds: 3 },
    messages: twenty,
  };
  const coverage = projection.conversationPageCoverage(page, twenty);
  const envelope = projection.conversationLifecycleEnvelope({ ...page, coverage });

  assert.equal(envelope.result.status, 'degraded');
  assert.equal(Object.prototype.hasOwnProperty.call(envelope.result, 'transient'), false);
  assert.equal(envelope.result.reason, 'rows_behind');
});

// The transient/'rows_behind' spread used to be UNCONDITIONAL whenever
// catchingUp && !degraded, overwriting any OTHER readiness reason a catching-up page might
// legitimately carry. RED at base: 'catching_up' and 'partial_window' both came back as
// 'rows_behind'.
function catchingUpPage(readinessReason) {
  const twenty = Array.from({ length: 20 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant', text: `m${i}`, historyIndex: i,
  }));
  return {
    offset: 0, has_more: true, olderCursor: 'c1',
    settled: false, stale: true, catchingUp: true, degraded: false,
    readiness: { reason: readinessReason },
    messages: twenty,
  };
}

test("a catching-up page with readiness.reason 'catching_up' keeps that reason", () => {
  const page = catchingUpPage('catching_up');
  const coverage = projection.conversationPageCoverage(page, page.messages);
  const envelope = projection.conversationLifecycleEnvelope({ ...page, coverage });
  assert.equal(envelope.result.reason, 'catching_up');
});

test("a catching-up page with readiness.reason 'partial_window' keeps that reason", () => {
  const page = catchingUpPage('partial_window');
  const coverage = projection.conversationPageCoverage(page, page.messages);
  const envelope = projection.conversationLifecycleEnvelope({ ...page, coverage });
  assert.equal(envelope.result.reason, 'partial_window');
});

test("readiness.reason 'cursor_expired' is kept and marked transient", () => {
  const page = {
    offset: 0, has_more: false, settled: false, stale: false, catchingUp: false, degraded: false,
    readiness: { reason: 'cursor_expired' },
    messages: [],
  };
  const coverage = projection.conversationPageCoverage(page, page.messages);
  const envelope = projection.conversationLifecycleEnvelope({ ...page, coverage });
  assert.equal(envelope.result.reason, 'cursor_expired');
  assert.equal(envelope.result.transient, true);
});

test("a rows_behind catching-up page still gets transient:true/reason:'rows_behind' (unchanged)", () => {
  const page = catchingUpPage('rows_behind');
  const coverage = projection.conversationPageCoverage(page, page.messages);
  const envelope = projection.conversationLifecycleEnvelope({ ...page, coverage });
  assert.equal(envelope.result.reason, 'rows_behind');
  assert.equal(envelope.result.transient, true);
});

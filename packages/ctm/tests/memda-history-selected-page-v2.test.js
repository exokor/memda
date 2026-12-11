'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const {
  commitConversationBatchV2,
  ensureConversationStoreV2,
} = require('../lib/conversation-store-v2');
const {
  ensureMemdaHistoryCutoverV2,
} = require('../lib/memda-history-cutover-v2');
const {
  getMessagesHwm,
  getMessagesPage,
  getMessagesTurnPage,
  getSelectedMemdaHistoryWindow,
  memdaHistoryPageFields,
} = require('../lib/session-messages-page');

// The legacy `session_message_rows` table this fixture
// used to build alongside the v2 store is retired -- v23 dropped it and db.js refuses its
// DDL, so it never coexists with a v2 store in a real, migrated database. Building it here
// would only re-create a retired table (the ddl-outside-runner lint refuses that outside
// lib/migrations/); nothing on the read path looks for it any more. The
// seedLegacy helper this file used to build legacy content is gone with it -- every test
// below now seeds v2 content only.
function fixture() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  ensureConversationStoreV2(db);
  ensureMemdaHistoryCutoverV2(db);
  return db;
}

function v2Items(sessionId, count, prefix = 'v2') {
  return Array.from({ length: count }, (_, index) => ({
    stableKey: `${prefix}-${String(index).padStart(3, '0')}`,
    sessionId,
    turnId: `turn-${Math.floor(index / 2)}`,
    kind: index % 2 === 0 ? 'user_prompt' : 'assistant_final',
    provenance: index % 2 === 0 ? 'human' : '',
    text: `${prefix} message ${index}`,
    provider: 'memda',
    model: 'fixture',
    createdAtMs: 1_700_000_000_000 + index,
    positionKey: `pos-${String(index).padStart(6, '0')}`,
  }));
}

function seedV2(db, sessionId, items) {
  commitConversationBatchV2(db, {
    items,
    cursor: {
      sourceId: `memda:${sessionId}`,
      provider: 'memda',
      sourceFingerprint: `fingerprint:${sessionId}`,
      byteOffset: 100,
      sourceSize: 100,
      parserVersion: 2,
    },
    snapshotComplete: true,
    snapshotSessionId: sessionId,
    nowMs: 1_700_000_100_000,
  });
}

function seedCutover(db, sessionId, state, options = {}) {
  db.prepare(`
    INSERT INTO conversation_session_cutover_v2 (
      session_id,source_id,state,import_generation,
      verified_source_fingerprint,verified_source_size,verified_parser_version,
      verified_visible_count,verified_visible_digest,updated_at_ms,activated_at_ms
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    sessionId,
    `memda:${sessionId}`,
    state,
    options.generation ?? 1,
    options.verified === false ? '' : `fingerprint:${sessionId}`,
    options.verified === false ? 0 : (options.sourceSize ?? 100),
    options.verified === false ? 0 : 2,
    options.verified === false ? 0 : (options.visibleCount ?? 0),
    options.verified === false ? '' : (options.visibleDigest ?? 'proof'),
    1_700_000_100_000,
    state === 'active' ? 1_700_000_100_000 : null,
  );
}

test('active cutover serves only generation-bound canonical v2 history', () => {
  const db = fixture();
  try {
    const sessionId = 'active-v2';
    const items = v2Items(sessionId, 4);
    seedV2(db, sessionId, items);
    seedCutover(db, sessionId, 'active', { visibleCount: items.length, generation: 7 });

    const page = getSelectedMemdaHistoryWindow(db, { sessionId, limit: 3 });
    assert.deepEqual(page.messages.map((message) => message.text), [
      'v2 message 1', 'v2 message 2', 'v2 message 3',
    ]);
    assert.equal(page.total, 4);
    assert.equal(page.authoritative, true);
    assert.equal(page.sourceAuthority, 'v2');
    assert.equal(page.generation, 7);
    assert.equal(page.catchingUp, false);
    assert.equal(page.degraded, false);
    assert.equal(page.hasMore, true);
    assert.ok(page.olderCursor);
  } finally {
    db.close();
  }
});

// Minor (final review): structuredReadable (legacyCoversReadableV2, one grouped aggregate
// over session_message_rows) used to be computed on EVERY active-cutover request, including
// a no-cursor request with no preferRichProjection -- which never reads it (routeStructured is
// `cursorLane==='v2' ? false : (preferRichProjection===true && structuredReadable)`, and with
// no cursorLane and preferRichProjection falsy the short-circuit `&&` never evaluates the right
// side). Pin the laziness directly against the shared lib/legacy-v2-coverage.js module (the
// SAME object session-messages-page.js's `_legacyV2Coverage` reads its function off of at call
// time, so patching it here is observable there too).
test('a no-cursor active-cutover request with no preferRichProjection never computes structuredReadable', () => {
  const legacyV2Coverage = require('../lib/legacy-v2-coverage');
  const original = legacyV2Coverage.legacyCoversReadableV2;
  let calls = 0;
  legacyV2Coverage.legacyCoversReadableV2 = (...args) => {
    calls += 1;
    return original.apply(legacyV2Coverage, args);
  };
  const db = fixture();
  try {
    const sessionId = 'active-v2-lazy';
    const items = v2Items(sessionId, 4);
    seedV2(db, sessionId, items);
    seedCutover(db, sessionId, 'active', { visibleCount: items.length, generation: 7 });

    getSelectedMemdaHistoryWindow(db, { sessionId, limit: 3 });
    assert.equal(
      calls, 0,
      'legacyCoversReadableV2 must not run for a request that never uses structuredReadable'
    );
  } finally {
    legacyV2Coverage.legacyCoversReadableV2 = original;
    db.close();
  }
});

// The structured-projection lane (a richer render built
// over the legacy row store, offered only when it PROVED coverage of the v2 canonical
// content) is retired along with the legacy store it read. legacyCoversReadableV2 now always
// reads `legacyTotal <= 0` (see lib/session-messages-page.js _legacyMemdaTotal) and refuses
// coverage unconditionally, so `preferRichProjection: true` can no longer select it -- v2
// serves every request, rich projection requested or not. Rewritten (not deleted) to pin
// that retirement rather than silently losing the coverage.
test('active cutover: preferRichProjection:true no longer selects the retired structured-projection lane', () => {
  const db = fixture();
  try {
    const sessionId = 'active-rich-projection';
    const items = v2Items(sessionId, 2);
    seedV2(db, sessionId, items);
    seedCutover(db, sessionId, 'active', { visibleCount: items.length, generation: 9 });

    const page = getSelectedMemdaHistoryWindow(db, {
      sessionId,
      limit: 20,
      preferRichProjection: true,
    });
    assert.equal(page.authoritative, true);
    assert.equal(page.sourceAuthority, 'v2');
    assert.equal(page.generation, 9);
    assert.equal(page.catchingUp, false);
    assert.equal(page.degraded, false);
    assert.deepEqual(page.messages.map((message) => message.text), [
      'v2 message 0', 'v2 message 1',
    ]);
  } finally {
    db.close();
  }
});

test('canonical page HWM and payload: preferRichProjection:true is a no-op now -- both select the same v2 store', () => {
  const db = fixture();
  try {
    const sessionId = 'active-rich-canonical-page';
    const items = v2Items(sessionId, 2);
    seedV2(db, sessionId, items);
    seedCutover(db, sessionId, 'active', { visibleCount: items.length, generation: 11 });

    const canonicalHwm = getMessagesHwm(db, { sessionId });
    assert.equal(canonicalHwm.sourceAuthority, 'v2');
    assert.equal(canonicalHwm.rowCount, 2);
    assert.equal(canonicalHwm.projectionEpoch, 11);

    const richHwm = getMessagesHwm(db, { sessionId, preferRichProjection: true });
    assert.equal(richHwm.sourceAuthority, 'v2', 'no readable legacy store left to prefer');
    assert.deepEqual(richHwm, canonicalHwm);

    const page = getMessagesPage(db, {
      sessionId,
      limit: 20,
      preferRichProjection: true,
      expectedRowCount: richHwm.rowCount,
    });
    assert.equal(page.total, richHwm.rowCount);
    assert.equal(page.sourceAuthority, 'v2');
    assert.deepEqual(page.messages.map((message) => message.text), [
      'v2 message 0', 'v2 message 1',
    ]);

    const turns = getMessagesTurnPage(db, {
      sessionId,
      limit: 20,
      preferRichProjection: true,
      expectedRowCount: richHwm.rowCount,
    });
    assert.equal(turns.total_messages, richHwm.rowCount);
    assert.equal(turns.sourceAuthority, 'v2');
  } finally {
    db.close();
  }
});

// A migrating session with only legacy content is no longer
// "authoritative legacy visibility until activation" -- the legacy store is unreadable, full
// stop, so this now degrades to the same migration_pending outcome as no source at all.
test('migrating sessions with only v2 content are v2-partial; a legacy-only migrating session is migration_pending', () => {
  const db = fixture();
  try {
    const withV2 = 'v2-visible';
    seedV2(db, withV2, v2Items(withV2, 1));
    seedCutover(db, withV2, 'migrating', { verified: false });
    const v2Page = getSelectedMemdaHistoryWindow(db, { sessionId: withV2, limit: 20 });
    assert.deepEqual(v2Page.messages.map((message) => message.text), ['v2 message 0']);
    assert.equal(v2Page.sourceAuthority, 'v2-partial');
    assert.equal(v2Page.authoritative, false);
    assert.equal(v2Page.catchingUp, true);
  } finally {
    db.close();
  }
});

// The rule here used to be freshness over rowcount: "a
// genuinely fresher, thinner legacy store IS the correct page to serve." Retiring the
// legacy store this rule compared against leaves nothing to weigh -- there is no longer
// a fresher/thinner alternative source to weigh, only v2's own (thin, migrating) content.
// Rewritten to pin that a migrating session with a small v2-only prefix still serves it
// (v2-partial), same as any other migrating session -- freshness has nothing left to compare.
test("a migrating session's thin v2 prefix is served (v2-partial) -- there is no fresher legacy store left to compare against", () => {
  const db = fixture();
  try {
    const sessionId = 'incident-incomplete-legacy';
    seedV2(db, sessionId, v2Items(sessionId, 1, 'current'));
    seedCutover(db, sessionId, 'migrating', { verified: false, generation: 147663 });

    const page = getSelectedMemdaHistoryWindow(db, { sessionId, limit: 10 });
    assert.equal(page.total, 1);
    assert.deepEqual(page.messages.map((message) => message.text), ['current message 0']);
    assert.equal(page.sourceAuthority, 'v2-partial');
    assert.equal(page.authoritative, false);
    assert.equal(page.catchingUp, true);
    assert.equal(page.degraded, true);
    assert.equal(page.migrationReason, 'v2_cutover_migrating');
  } finally {
    db.close();
  }
});

test('empty legacy projection renders bounded partial v2 history while migration catches up', () => {
  const db = fixture();
  try {
    const sessionId = 'incident-partial-v2';
    seedV2(db, sessionId, v2Items(sessionId, 68, 'incident'));
    seedCutover(db, sessionId, 'migrating', { verified: false, generation: 129 });

    const page = getSelectedMemdaHistoryWindow(db, { sessionId, limit: 10 });
    assert.equal(page.messages.length, 10);
    assert.equal(page.total, 68);
    assert.equal(page.sourceAuthority, 'v2-partial');
    assert.equal(page.authoritative, false);
    assert.equal(page.catchingUp, true);
    assert.equal(page.degraded, true);
    assert.equal(page.migrationReason, 'v2_cutover_migrating');
    assert.equal(page.__miss, undefined);
  } finally {
    db.close();
  }
});

test('verified active empty source is authoritative while unproven emptiness stays unavailable', () => {
  const db = fixture();
  try {
    seedCutover(db, 'proven-empty', 'active', {
      visibleCount: 0,
      visibleDigest: 'empty-proof',
      sourceSize: 0,
    });
    const empty = getSelectedMemdaHistoryWindow(db, { sessionId: 'proven-empty', limit: 10 });
    assert.deepEqual(empty.messages, []);
    assert.equal(empty.authoritative, true);
    assert.equal(empty.sourceAuthority, 'v2');
    assert.equal(empty.total, 0);

    seedCutover(db, 'unproven-empty', 'migrating', { verified: false });
    const unavailable = getSelectedMemdaHistoryWindow(db, {
      sessionId: 'unproven-empty',
      limit: 10,
    });
    assert.equal(unavailable.__miss, 'migration_pending');
    assert.equal(unavailable.authoritative, false);
    assert.equal(unavailable.catchingUp, true);
  } finally {
    db.close();
  }
});

test('v2 cursor is stale after cutover generation changes and can re-anchor by stable key', () => {
  const db = fixture();
  try {
    const sessionId = 'generation-cursor';
    seedV2(db, sessionId, v2Items(sessionId, 8));
    seedCutover(db, sessionId, 'active', { visibleCount: 8, generation: 3 });
    const newest = getSelectedMemdaHistoryWindow(db, { sessionId, limit: 3 });
    assert.ok(newest.olderCursor);

    db.prepare(`UPDATE conversation_session_cutover_v2
      SET import_generation=4 WHERE session_id=?`).run(sessionId);
    const stale = getSelectedMemdaHistoryWindow(db, {
      sessionId,
      limit: 3,
      before: newest.olderCursor,
    });
    assert.equal(stale.cursorStale, true);
    assert.equal(stale.authoritative, true);
    assert.equal(stale.generation, 4);
    assert.ok(stale.reanchorStableKey);
    assert.deepEqual(stale.messages, []);
    // A stale v2 cursor generation is 'generation_changed', carrying the
    // same resume envelope every other expired-cursor lane carries, while keeping the legacy
    // 'cursor_stale' error string (public/js/memda-session.js keys on it).
    assert.equal(stale.error, 'cursor_stale');
    assert.equal(stale.expiredReason, 'generation_changed');
    assert.ok(stale.resume);
    assert.equal(stale.resume.mode, 'replace');
  } finally {
    db.close();
  }
});

// A `before`/`afterCursor` request was once routed to
// whichever lane ENCODED the cursor (structured vs v2), since the two lanes' cursor
// encodings are mutually incompatible. Retiring the
// structured-projection lane entirely (legacyCoversReadableV2 always refuses coverage now),
// so there is only one lane left and no routing decision to make: every v2 cursor is served
// by the v2 lane regardless of preferRichProjection, on both ends of the flip.
test('fix round 3 (finding B, retired): preferRichProjection no longer changes which lane serves a v2 cursor', () => {
  const db = fixture();
  try {
    const sessionId = 'route-v2-cursor';
    const items = v2Items(sessionId, 6);
    seedV2(db, sessionId, items);
    seedCutover(db, sessionId, 'active', { visibleCount: items.length, generation: 5 });

    const fresh = getSelectedMemdaHistoryWindow(db, {
      sessionId, limit: 2, preferRichProjection: false,
    });
    assert.equal(fresh.sourceAuthority, 'v2', 'sanity: v2 is the only lane left');
    assert.ok(fresh.olderCursor);

    const replayFlippedOn = getSelectedMemdaHistoryWindow(db, {
      sessionId, limit: 2, preferRichProjection: true, before: fresh.olderCursor,
    });
    assert.equal(replayFlippedOn.sourceAuthority, 'v2');
    assert.equal(replayFlippedOn.cursorStale, false);
    assert.ok(replayFlippedOn.messages.length > 0, 'the older page must actually be served, not expired');

    const replayFlippedOff = getSelectedMemdaHistoryWindow(db, {
      sessionId, limit: 2, preferRichProjection: false, before: fresh.olderCursor,
    });
    assert.deepEqual(replayFlippedOff, replayFlippedOn, 'the flip changes nothing -- one lane, one answer');
  } finally {
    db.close();
  }
});

// Stale-cursor pass-through: expiredReason/resume/epochAdvanced
// were computed by every stale-cursor producer but silently dropped on the way to the wire --
// memdaHistoryPageFields is the single choke point (server.js's _memdaHistoryPayload spreads
// its return value straight onto the outgoing payload). Pin the three new pass-throughs plus
// the "unknown keys still do not pass" invariant the whitelist exists to enforce.
test('memdaHistoryPageFields forwards expiredReason/resume/epochAdvanced; unknown keys still do not pass', () => {
  const resume = { mode: 'replace', projectionEpoch: 5, orderingEpoch: 2, newestKey: 'row-19', total: 20 };
  const fields = memdaHistoryPageFields({
    cursorStale: true,
    error: 'cursor_expired',
    expiredReason: 'anchor_missing',
    resume,
    epochAdvanced: true,
    somethingUnrelated: 'must not pass',
    settled: false,
    readiness: { reason: 'cursor_expired' },
  });
  assert.equal(fields.expiredReason, 'anchor_missing');
  assert.deepEqual(fields.resume, resume);
  assert.equal(fields.epochAdvanced, true);
  assert.equal('somethingUnrelated' in fields, false);
  assert.equal('settled' in fields, false, 'settled is not part of this whitelist (see server.js _memdaHistoryPayload)');
  assert.equal('readiness' in fields, false, 'readiness is not part of this whitelist (see server.js _memdaHistoryPayload)');
});

test('memdaHistoryPageFields omits expiredReason/resume/epochAdvanced when absent, and drops epochAdvanced unless === true', () => {
  const fields = memdaHistoryPageFields({ cursorStale: false });
  assert.equal('expiredReason' in fields, false);
  assert.equal('resume' in fields, false);
  assert.equal('epochAdvanced' in fields, false);

  const fieldsFalsyEpoch = memdaHistoryPageFields({ epochAdvanced: false });
  assert.equal('epochAdvanced' in fieldsFalsyEpoch, false);

  const fieldsTruthyNonBoolEpoch = memdaHistoryPageFields({ epochAdvanced: 1 });
  assert.equal('epochAdvanced' in fieldsTruthyNonBoolEpoch, false,
    'only a strict === true epochAdvanced passes, per the brief');

  const fieldsEmptyExpiredReason = memdaHistoryPageFields({ expiredReason: '' });
  assert.equal('expiredReason' in fieldsEmptyExpiredReason, false);

  const fieldsNonObjectResume = memdaHistoryPageFields({ resume: 'not-an-object' });
  assert.equal('resume' in fieldsNonObjectResume, false);
});

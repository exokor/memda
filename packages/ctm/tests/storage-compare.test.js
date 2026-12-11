'use strict';

const test = require('node:test');
const assert = require('node:assert');

// Hermetic: the comparator is pure (no DB, no Postgres). These lock the
// equality-class semantics the ShadowBackend relies on.
const { compare, opContext, OP_META, unitNormalize, promotionVerdict } = require('@memda/shared/storage');

test('exact: deep equality on values', () => {
  assert.strictEqual(compare('exact', { a: 1, b: [2, 3] }, { a: 1, b: [2, 3] }).ok, true);
  assert.strictEqual(compare('exact', 'v1', 'v1').ok, true);
  assert.strictEqual(compare('exact', { a: 1 }, { a: 2 }).ok, false);
});

test('set: same multiset of identities, order ignored', () => {
  const A = [{ id: 1 }, { id: 2 }, { id: 3 }];
  const B = [{ id: 3 }, { id: 1 }, { id: 2 }];
  assert.strictEqual(compare('set', A, B, { idKey: 'id' }).ok, true, 'reordered set matches');
  assert.strictEqual(compare('set', A, [{ id: 1 }, { id: 2 }], { idKey: 'id' }).ok, false, 'different length');
  assert.strictEqual(compare('set', A, [{ id: 1 }, { id: 2 }, { id: 9 }], { idKey: 'id' }).ok, false, 'different member');
});

test('rank: top-K identity overlap with threshold', () => {
  const A = [{ id: 1 }, { id: 3 }];
  const B = [{ id: 3 }, { id: 1 }]; // same ids, bm25 vs ts_rank order differs
  assert.strictEqual(compare('rank', A, B, { idKey: 'id' }).ok, true, 'reordered top-K still matches');

  // 1/2 overlap = 0.5 < default 0.9 → mismatch
  const v = compare('rank', [{ id: 1 }, { id: 2 }], [{ id: 1 }, { id: 9 }], { idKey: 'id' });
  assert.strictEqual(v.ok, false);
  assert.ok(/overlap/.test(v.reason));

  // both empty = match (a no-hit query on both engines)
  assert.strictEqual(compare('rank', [], [], { idKey: 'id' }).ok, true);
});

test('rank/set: cross-engine id type coercion (BIGINT string vs number)', () => {
  // node-pg returns BIGINT as a string; SQLite as a number. Same logical ids.
  const sqliteRows = [{ id: 1 }, { id: 3 }];
  const pgRows = [{ id: '1' }, { id: '3' }];
  assert.strictEqual(compare('rank', sqliteRows, pgRows, { idKey: 'id' }).ok, true);
  assert.strictEqual(compare('set', sqliteRows, pgRows, { idKey: 'id' }).ok, true);
});

test('exact: canonicalizes Date and BigInt against JSON control copies', () => {
  const primary = { id: 'row-1', n: 12n, at: new Date('2026-01-01T00:00:00.000Z') };
  const control = JSON.parse(JSON.stringify(primary, (_key, value) => (typeof value === 'bigint' ? value.toString() : value)));
  assert.strictEqual(compare('exact', primary, control).ok, true);
});

test('vector: top-K recall by id (int8 vs fp16 tolerated)', () => {
  const A = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const B = [{ id: 'b' }, { id: 'a' }, { id: 'c' }]; // same ids, quantization reorders
  assert.strictEqual(compare('vector', A, B, { idKey: 'id' }).ok, true, 'reordered top-K recall holds');
  // one of three differs → 2/3 recall < default 0.9 → mismatch
  assert.strictEqual(compare('vector', A, [{ id: 'a' }, { id: 'b' }, { id: 'z' }], { idKey: 'id' }).ok, false);
  // both empty (no candidates) → match
  assert.strictEqual(compare('vector', [], [], { idKey: 'id' }).ok, true);
});

test('unitNormalize produces a unit vector (matches sqlite-vec unit quantization)', () => {
  const u = unitNormalize([3, 4]);
  assert.ok(Math.abs(u[0] - 0.6) < 1e-9 && Math.abs(u[1] - 0.8) < 1e-9);
  const mag = Math.sqrt(u.reduce((s, x) => s + x * x, 0));
  assert.ok(Math.abs(mag - 1) < 1e-9, 'magnitude is 1');
  assert.deepStrictEqual(unitNormalize([0, 0]), [0, 0], 'zero vector stays zero (no NaN)');
});

test('OP_META wires searchSimilarMemories as vector/id', () => {
  assert.deepStrictEqual(OP_META.searchSimilarMemories, { kind: 'read', equality: 'vector', idKey: 'id' });
  assert.strictEqual(opContext('searchSimilarMemories').equality, 'vector');
});

test('promotionVerdict: ready only on enough evidence + clean parity', () => {
  // clean + enough comparisons → ready
  assert.strictEqual(promotionVerdict({ compares: 100, mismatches: 0 }, { minCompares: 50 }).ready, true);
  // too few comparisons → not ready (one-way door, default conservative)
  const few = promotionVerdict({ compares: 10, mismatches: 0 }, { minCompares: 50 });
  assert.strictEqual(few.ready, false);
  assert.ok(/need 50/.test(few.reason));
  // any mismatch under zero-tolerance → not ready
  assert.strictEqual(promotionVerdict({ compares: 100, mismatches: 1 }, { minCompares: 10, maxMismatchRate: 0 }).ready, false);
  // secondary write errors block promotion
  assert.strictEqual(promotionVerdict({ compares: 100, mismatches: 0, writeErrors: 2 }, { minCompares: 10 }).ready, false);
  // row drift blocks promotion even when sampled parity is clean
  const drift = promotionVerdict(
    { compares: 100, mismatches: 0, writeErrors: 0 },
    { minCompares: 10, rowDrift: [{ table: 'memda.memories.active', delta: 1 }] },
  );
  assert.strictEqual(drift.ready, false);
  assert.match(drift.reason, /row drift/);
  // empty stats are never ready
  assert.strictEqual(promotionVerdict(undefined).ready, false);
});

test('unknown equality class falls back to exact', () => {
  assert.strictEqual(compare('bogus', { a: 1 }, { a: 1 }).ok, true);
  assert.strictEqual(compare('bogus', { a: 1 }, { a: 2 }).ok, false);
});

test('OP_META wires ftsSearchPrompts as rank/id and opContext carries idKey', () => {
  assert.deepStrictEqual(OP_META.ftsSearchPrompts, { kind: 'read', equality: 'rank', idKey: 'id' });
  const ctx = opContext('ftsSearchPrompts');
  assert.strictEqual(ctx.equality, 'rank');
  assert.strictEqual(ctx.idKey, 'id');
  // exact ops have no idKey
  assert.strictEqual(opContext('getSetting').idKey, undefined);
});

test('full-shadow metadata classifies every added durable and host-local storage operation', () => {
  // Stage 1 of the DB-domain split (ctm-mainloop-dblock-once-for-all-design)
  // added a `domain` tag to every CTM write op, these five included — all core
  // (session/ownership/sync control-plane tables). See lib/db-domains.js.
  for (const op of ['applySyncEntries', 'applySyncSnapshot', 'transferSessionOwnership', 'reapGhostSessions', 'reconcileSyncOutbox']) {
    assert.deepStrictEqual(OP_META[op], { kind: 'write', equality: 'exact', requiresPg: true, domain: 'core' });
  }
  assert.equal(Object.hasOwn(OP_META, 'installMainThreadMutationBridge'), false);
  for (const op of [
    'runDbOwnerMutationAction', 'seedRowCursorRegistry', 'configureResponderMode',
  ]) {
    assert.deepStrictEqual(OP_META[op], { kind: 'sqlite-only', equality: 'exact' });
  }
  // (db-writer-interactive-isolation table): the three
  // lease ops moved out of the shared loop above. Their PG classification is unchanged
  // (sqlite-only/host-local — lib/resource-lease.js), but they all write resource_leases,
  // which lib/db-domains.js classifies core, so they now carry the routing tag too. Without
  // it they fell through lib/dal.js's resolveDomain() to the BASE (firehose) writer.
  for (const op of ['acquireLease', 'renewLease', 'transferLease']) {
    assert.deepStrictEqual(OP_META[op],
      { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['resource_leases'] });
  }
});

test('canonical transcript materialization has explicit SQLite/Postgres parity operations', () => {
  const { PG_HANDLERS } = require('@memda/shared/storage/pg-backend');
  assert.deepStrictEqual(OP_META.materializeConversationTranscript,
    { kind: 'write', equality: 'exact', requiresPg: true });
  assert.deepStrictEqual(OP_META.getConversationMaterialization,
    { kind: 'read', equality: 'exact', requiresPg: true });
  assert.deepStrictEqual(OP_META.resolveConversationItemBySourceMessage,
    { kind: 'read', equality: 'exact', requiresPg: true });
  assert.equal(typeof PG_HANDLERS.materializeConversationTranscript, 'function');
  assert.equal(typeof PG_HANDLERS.getConversationMaterialization, 'function');
  assert.equal(typeof PG_HANDLERS.resolveConversationItemBySourceMessage, 'function');
});

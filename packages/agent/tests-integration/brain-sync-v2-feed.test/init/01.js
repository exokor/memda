'use strict';
const S = require('../state');
const psettle = require('../parts/01-settle');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const INST_A = 'inst-a';
const INST_H = 'inst-h';
const INST_B = 'inst-b';
const WP2A_LOCAL = 'inst-local';



// The v2 change feed and the one-transaction apply.
//
// Acceptance: relay (A → H → B, echo-free), stale-vs-LWW, tombstones,
// Memory identity conflict, batch atomicity, 409 until the clock seed is
// done, convergence digest, tombstone pruning bounded by member vectors, plus the
// route auth and the kill switch.
//
// Every brain here is a temp file (tests/helpers/temp-brain-db cloneDb), never the real
// ~/.memda brain and never a live port. process.env is never touched — the routes read an
// INJECTED env (deps.env), which is what sync-api's flag reader accepts.

{ const __split_t = require('node:test'); S.describe = __split_t.describe; S.it = __split_t.it; S.before = __split_t.before; S.after = __split_t.after; }




{ const __split_t = require('node:events'); S.EventEmitter = __split_t.EventEmitter; }


S.brain = require('../../../brain.js');
{ const __split_t = require('../../../tests/helpers/temp-brain-db'); S.cloneDb = __split_t.cloneDb; }
{ const __split_t = require('../../../../../tools/wait-for'); S.waitFor = __split_t.waitFor; }
S.sync = require('../../../http/sync-api');
S.store = require('../../../brain/brain-sync-store');
S.v2 = require('../../../brain/brain-sync-v2');
// The join half of the sticky-home contract (a plain storage module — no boot, no HTTP).
// The join snapshot itself is driven by brain.createConsistentSnapshot, so the join-pair helper below opens
// the home as the process singleton for exactly as long as the snapshot takes.
S.brainJoin = require('../../../brain/brain-join');
// A bearer alone is exactly what CTM's generic proxy attaches on behalf of a remote caller, so
// every v2 leaf now also demands the internal-caller proof; the harness computes it the way a
// direct token holder does.
const v2Proof = require('@memda/shared/internal-caller-proof');
const v2Headers = (extra = {}, token = 'local-token') => ({
  authorization: `Bearer ${token}`,
  [v2Proof.INTERNAL_CALLER_PROOF_HEADER]: v2Proof.internalCallerProof(token),
  ...extra,
});






S.testDir = undefined;
S.templatePath = null;
S.seq = 0;
S.open = [];

S.describe('brain sync v2 feed', () => {
  S.before(() => {
    S.testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-sync-v2-feed-'));
  });

  S.after(async () => {
    S.sync._setSyncBrainForTests(null);
    S.sync._setOwnerClientForTests(null);
    for (const db of S.open.splice(0)) {
      try { db.close(); } catch { /* expected: a test may already have closed it */ }
    }
    try { S.brain.closeDb(true); } catch { /* expected: no brain was initDb'd, or already closed */ }
    await psettle.settle();
    fs.rmSync(S.testDir, { recursive: true, force: true });
  });

  S.it('relays the same 100 rows A → H → B, keeping origin inst-a, with no echo back', async () => {
    await psettle.withBrains(async ({ a, h, b }) => {
      psettle.writeAll(a, 'a', 25);
      assert.deepEqual(psettle.counts(a), { memories: 25, knowledge: 25, entities: 25, people: 25 });

      const first = psettle.pumpFeed(a, h, { sourceInstanceId: INST_A, limit: 40 });
      assert.ok(first.pages >= 3, `a bounded page means several calls, saw ${first.pages}`);
      assert.equal(first.applied, 100);

      const second = psettle.pumpFeed(h, b, { sourceInstanceId: INST_H });
      assert.equal(second.applied, 100, 'the hub relays without owning the rows');

      assert.deepEqual(psettle.counts(b), { memories: 25, knowledge: 25, entities: 25, people: 25 });
      for (const table of ['memories', 'knowledge', 'entities', 'people']) {
        const origins = b.prepare(`SELECT DISTINCT origin_instance_id AS o FROM brain_row_clock WHERE table_name = ?`).all(table).map((row) => row.o);
        assert.deepEqual(origins, [INST_A], `${table} must keep the original origin on the hub relay`);
      }
      // …and A's vector now covers what H holds, so the same page is empty going back.
      const aVector = S.v2.readVector(a).vector;
      assert.equal(aVector[INST_A] > 0, true, 'A holds its own origin');
      assert.equal(S.v2.changesSince(h, { since: aVector }).entries.length, 0, 'nothing new travels back to A');

      // Re-offering the same page is a skip, never a second write (the clock decides).
      const reoffer = S.v2.applyChanges(h, { sourceInstanceId: INST_A, entries: S.v2.changesSince(h, { since: {} }).entries });
      assert.equal(reoffer.applied, 0);
      assert.equal(reoffer.skipped, 100);
      // The echo guard proper: an entry this host itself originated is never taken back.
      const echo = S.v2.applyChanges(h, {
        sourceInstanceId: INST_H,
        entries: [{
          table: 'entities', rowId: 'e-echo', origin: INST_H, originSeq: 999, updatedAt: '2026-04-04T00:00:00.000Z', deleted: 0,
          payload: { id: 'e-echo', canonical_name: 'Echo', entity_type: 'person', updated_at: '2026-04-04T00:00:00.000Z' },
        }],
      });
      assert.deepEqual({ applied: echo.applied, skipped: echo.skipped }, { applied: 0, skipped: 1 });
      assert.equal(h.prepare("SELECT count(*) AS c FROM entities WHERE id = 'e-echo'").get().c, 0);
    });
  });

  S.it('skips a stale same-origin entry and records a losing cross-origin update', async () => {
    await psettle.withBrains(async ({ h }) => {
      assert.deepEqual(S.v2.readVector(h).vector, {});
      const payload = { id: 'e-1', canonical_name: 'First', entity_type: 'person', updated_at: '2026-05-05T00:00:00.000Z' };
      const first = S.v2.applyChanges(h, {
        sourceInstanceId: INST_A,
        entries: [{ table: 'entities', rowId: 'e-1', origin: INST_A, originSeq: 10, updatedAt: '2026-05-05T00:00:00.000Z', deleted: 0, payload }],
      });
      assert.deepEqual({ applied: first.applied, conflicts: first.conflicts }, { applied: 1, conflicts: 0 });
      assert.equal(h.prepare("SELECT canonical_name AS n FROM entities WHERE id = 'e-1'").get().n, 'First');

      // Same origin, lower seq: stale, whatever the timestamp says.
      const stale = S.v2.applyChanges(h, {
        sourceInstanceId: INST_A,
        entries: [{ table: 'entities', rowId: 'e-1', origin: INST_A, originSeq: 5, updatedAt: '2026-09-09T00:00:00.000Z', deleted: 0, payload: { ...payload, canonical_name: 'Stale' } }],
      });
      assert.deepEqual({ applied: stale.applied, skipped: stale.skipped, conflicts: stale.conflicts }, { applied: 0, skipped: 1, conflicts: 0 });
      assert.equal(h.prepare("SELECT canonical_name AS n FROM entities WHERE id = 'e-1'").get().n, 'First');

      // A different origin with an older wall clock loses LWW and is recorded.
      const lost = S.v2.applyChanges(h, {
        sourceInstanceId: 'inst-c',
        entries: [{ table: 'entities', rowId: 'e-1', origin: 'inst-c', originSeq: 1, updatedAt: '2026-01-01T00:00:00.000Z', deleted: 0, payload: { ...payload, canonical_name: 'Loser' } }],
      });
      assert.deepEqual({ applied: lost.applied, skipped: lost.skipped, conflicts: lost.conflicts }, { applied: 0, skipped: 1, conflicts: 1 });
      assert.equal(h.prepare("SELECT canonical_name AS n FROM entities WHERE id = 'e-1'").get().n, 'First');
      const conflicts = h.prepare('SELECT reason, table_name, row_id, origin_instance_id FROM brain_sync_conflicts').all();
      assert.deepEqual(conflicts, [{ reason: 'lww_lost', table_name: 'entities', row_id: 'e-1', origin_instance_id: 'inst-c' }]);
    });
  });

  S.it('a delete becomes a tombstone that travels A → H → B', async () => {
    await psettle.withBrains(async ({ a, h, b }) => {
      psettle.writeAll(a, 'a', 2);
      psettle.pumpFeed(a, h, { sourceInstanceId: INST_A });
      psettle.pumpFeed(h, b, { sourceInstanceId: INST_H });

      a.prepare("DELETE FROM entities WHERE id = 'a-ent-0'").run();
      const tombstone = psettle.clockOf(a, 'entities', 'a-ent-0');
      assert.equal(Number(tombstone.deleted), 1, 'A holds a tombstone');
      assert.ok(Number(tombstone.origin_seq) > 0);

      psettle.pumpFeed(a, h, { sourceInstanceId: INST_A });
      psettle.pumpFeed(h, b, { sourceInstanceId: INST_H });

      for (const db of [a, h, b]) {
        assert.equal(db.prepare("SELECT count(*) AS c FROM entities WHERE id = 'a-ent-0'").get().c, 0, 'the row is gone everywhere');
        const clock = psettle.clockOf(db, 'entities', 'a-ent-0');
        assert.equal(Number(clock.deleted), 1, 'the tombstone is on every host');
        assert.equal(clock.origin_instance_id, INST_A);
      }
      assert.equal(psettle.counts(b).entities, 1, 'the surviving row is untouched');
    });
  });

  S.it('refuses an incoming memory whose (source, source_id) lives under another id', async () => {
    await psettle.withBrains(async ({ b }) => {
      psettle.insertMemory(b, 'mem-local', { source: 'imessage', source_id: 'guid-x' });
      const incoming = S.v2.applyChanges(b, {
        sourceInstanceId: INST_A,
        entries: [{
          table: 'memories', rowId: 'mem-other', origin: INST_A, originSeq: 3, updatedAt: '2026-02-02T00:00:00.000Z', deleted: 0,
          payload: { id: 'mem-other', source: 'imessage', source_id: 'guid-x', memory_type: 'fact', content: 'forked', timestamp: '2026-02-02T00:00:00.000Z' },
        }],
      });
      assert.deepEqual({ applied: incoming.applied, skipped: incoming.skipped, conflicts: incoming.conflicts }, { applied: 0, skipped: 1, conflicts: 1 });
      assert.equal(b.prepare("SELECT count(*) AS c FROM memories WHERE id = 'mem-other'").get().c, 0, 'the fork is not inserted');
      assert.equal(b.prepare("SELECT count(*) AS c FROM memories WHERE id = 'mem-local'").get().c, 1);
      const conflict = b.prepare('SELECT reason, table_name, row_id FROM brain_sync_conflicts').get();
      assert.deepEqual(conflict, { reason: 'memory_identity_conflict', table_name: 'memories', row_id: 'mem-other' });
    });
  });

  S.it('a throw in the middle of a page rolls the whole page back', async () => {
    await psettle.withBrains(async ({ h }) => {
      const entry = (index, bad = false) => ({
        table: 'entities', rowId: `e-${index}`, origin: INST_A, originSeq: index, updatedAt: '2026-03-03T00:00:00.000Z', deleted: 0,
        // A nested object is not a bindable SQLite value: entry 3 makes the INSERT itself throw.
        payload: { id: `e-${index}`, canonical_name: bad ? { nested: true } : `E${index}`, entity_type: 'person', updated_at: '2026-03-03T00:00:00.000Z' },
      });
      assert.throws(
        () => S.v2.applyChanges(h, { sourceInstanceId: INST_A, entries: [entry(1), entry(2), entry(3, true), entry(4)] }),
        /Too few parameter values|only bind numbers|SQLite3/i,
      );
      assert.equal(h.prepare('SELECT count(*) AS c FROM entities').get().c, 0, 'no row from the failed page survives');
      assert.deepEqual(S.v2.readVector(h).vector, {}, 'the vector did not move');
      assert.equal(h.prepare('SELECT count(*) AS c FROM brain_row_clock').get().c, 0, 'no clock row either');
      // …and the sentinel was dropped on the way out, so the next local write is still captured.
      assert.equal(h.prepare("SELECT count(*) AS c FROM pragma_table_list WHERE name = 'brain_sync_applying'").get().c, 0);
      psettle.insertEntity(h, 'local-1');
      assert.ok(psettle.clockOf(h, 'entities', 'local-1'), 'a local write after the failure is captured again');
    });
  });

  S.it('/changes answers 409 clock_seed_pending until the clock seed walk is done', async () => {
    await psettle.withBrains(async ({ a }) => {
      psettle.writeAll(a, 'a', 1);
      S.sync._setOwnerClientForTests(null);
      S.sync._setSyncBrainForTests({ getDb: () => a });
      const env = { MEMDA_API_TOKEN: 'local-token' };
      const headers = v2Headers();

      const pending = await psettle.callRoute({ method: 'POST', url: '/api/memda/sync/v2/changes', headers, body: {}, env });
      assert.equal(pending.status, 409);
      assert.deepEqual(pending.json, { ok: false, error: 'clock_seed_pending' });

      a.prepare(`INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(S.store.CLOCK_SEED_KEY, JSON.stringify({ table: 'memories', after: null, done: true }));

      const live = await psettle.callRoute({ method: 'POST', url: '/api/memda/sync/v2/changes', headers, body: { limit: 10 }, env });
      assert.equal(live.status, 200);
      assert.equal(live.json.entries.length, 4, 'one row per replicated table');
      assert.equal(live.json.more, false);
      assert.equal(live.json.entries[0].origin, INST_A);
    });
  });

  S.it('the digest matches on A, H and B after convergence and moves on one unsynced write', async () => {
    await psettle.withBrains(async ({ a, h, b }) => {
      psettle.writeAll(a, 'a', 5);
      psettle.pumpFeed(a, h, { sourceInstanceId: INST_A });
      psettle.pumpFeed(h, b, { sourceInstanceId: INST_H });

      for (const table of ['memories', 'knowledge', 'entities', 'people']) {
        const digestA = S.v2.digest(a, { table });
        assert.equal(digestA.count, 5);
        assert.equal(digestA.buckets.length, 256);
        assert.deepEqual(S.v2.digest(h, { table }), digestA, `${table} must agree on the hub`);
        assert.deepEqual(S.v2.digest(b, { table }), digestA, `${table} must agree on the far side`);
      }

      psettle.insertMemory(a, 'a-mem-extra');
      assert.notDeepEqual(S.v2.digest(a, { table: 'memories' }).buckets, S.v2.digest(h, { table: 'memories' }).buckets,
        'an unsynced write must move the digest');
      assert.equal(S.v2.digest(a, { table: 'entities' }).count, 5, 'other tables are unaffected');
    });
  });

  S.it('a tombstone survives until every fresh member vector covers it', async () => {
    await psettle.withBrains(async ({ h }) => {
      // Nothing recorded: nothing is pruned (a node that just joined must not eat its history).
      psettle.insertEntity(h, 'e-1');
      h.prepare("DELETE FROM entities WHERE id = 'e-1'").run();
      assert.equal(S.v2.pruneTombstones(h, {}).pruned, 0, 'no member vectors means no pruning');

      const hubSeq = Number(psettle.clockOf(h, 'entities', 'e-1').origin_seq);
      assert.ok(hubSeq > 0);
      // Two members: the lagging one's floor is what holds the tombstone.
      S.v2.recordMemberVector(h, { memberInstanceId: INST_B, vector: { [INST_H]: hubSeq } });
      S.v2.recordMemberVector(h, { memberInstanceId: 'inst-c', vector: { [INST_H]: hubSeq - 1 } });
      const held = S.v2.pruneTombstones(h, {});
      assert.equal(held.pruned, 0, 'the lagging member keeps the tombstone');
      assert.ok(psettle.clockOf(h, 'entities', 'e-1'), 'the tombstone is still here');

      S.v2.recordMemberVector(h, { memberInstanceId: 'inst-c', vector: { [INST_H]: hubSeq } });
      assert.equal(S.v2.pruneTombstones(h, {}).pruned, 1);
      assert.equal(psettle.clockOf(h, 'entities', 'e-1'), undefined, 'every member has passed it');
    });
  });

  S.it('a member silent for longer than the rejoin window loses its veto', async () => {
    await psettle.withBrains(async ({ h }) => {
      psettle.insertEntity(h, 'e-2');
      h.prepare("DELETE FROM entities WHERE id = 'e-2'").run();
      const hubSeq = Number(psettle.clockOf(h, 'entities', 'e-2').origin_seq);
      S.v2.recordMemberVector(h, { memberInstanceId: INST_B, vector: { [INST_H]: 0 } });
      // Backdate the report past MEMBER_REJOIN_AFTER_DAYS (30) — the member must re-join.
      h.prepare('UPDATE brain_member_vv SET reported_at = ?').run(new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString());
      assert.equal(S.v2.pruneTombstones(h, {}).pruned, 0, 'an expired report is not even a veto to consult…');
      S.v2.recordMemberVector(h, { memberInstanceId: INST_B, vector: { [INST_H]: hubSeq } });
      assert.equal(S.v2.pruneTombstones(h, {}).pruned, 1);
    });
  });

  S.it('a considered skip advances the vector, so the same conflict is never re-offered', async () => {
    await psettle.withBrains(async ({ b }) => {
      psettle.insertMemory(b, 'mem-local', { source: 'imessage', source_id: 'guid-y' });
      const entry = {
        table: 'memories', rowId: 'mem-other', origin: INST_A, originSeq: 7, updatedAt: '2026-02-02T00:00:00.000Z', deleted: 0,
        payload: { id: 'mem-other', source: 'imessage', source_id: 'guid-y', memory_type: 'fact', content: 'forked', timestamp: '2026-02-02T00:00:00.000Z' },
      };
      const first = S.v2.applyChanges(b, { sourceInstanceId: INST_A, entries: [entry] });
      assert.equal(first.vector[INST_A], 7, 'the skipped entry is SEEN: vector[origin] moves past it');
      const second = S.v2.applyChanges(b, { sourceInstanceId: INST_A, entries: [entry] });
      assert.equal(second.conflicts, 0, 'a re-offer is a stale same-origin skip, not a second conflict row');
      assert.equal(b.prepare('SELECT count(*) AS c FROM brain_sync_conflicts').get().c, 1);
    });
  });

  S.it('host-local memory bookkeeping is reset on insert and ignored by the digest', async () => {
    await psettle.withBrains(async ({ a, h }) => {
      psettle.insertMemory(a, 'mem-stamped');
      a.prepare("UPDATE memories SET embed_failed_count = 3, access_count = 9, last_accessed = '2026-03-03T00:00:00Z', extraction_attempts = 2 WHERE id = 'mem-stamped'").run();
      psettle.pumpFeed(a, h, { sourceInstanceId: INST_A });
      const row = h.prepare("SELECT embed_failed_count, access_count, last_accessed, extraction_attempts, extraction_status FROM memories WHERE id = 'mem-stamped'").get();
      assert.deepEqual(row, { embed_failed_count: 0, access_count: 0, last_accessed: null, extraction_attempts: 0, extraction_status: 'replicated' });
      // A recall on one machine (unwatched read stamps) must not break convergence.
      h.prepare("UPDATE memories SET access_count = 42, last_accessed = '2026-04-04T00:00:00Z' WHERE id = 'mem-stamped'").run();
      assert.deepEqual(S.v2.digest(a, { table: 'memories' }).buckets, S.v2.digest(h, { table: 'memories' }).buckets);
    });
  });

  S.it('more stays true when the budget ran out before a later origin was reached', async () => {
    await psettle.withBrains(async ({ a, b, h }) => {
      psettle.insertEntity(a, 'ent-from-a');
      psettle.insertEntity(b, 'ent-from-b');
      psettle.pumpFeed(a, h, { sourceInstanceId: INST_A });
      psettle.pumpFeed(b, h, { sourceInstanceId: INST_B });
      psettle.insertEntity(h, 'ent-from-h'); // H's own origin sorts after inst-b
      // Budget 1: inst-a fills it; inst-b is already caught up (the old code probed only it and
      // answered more=false); inst-h still holds a row.
      const caughtUp = S.v2.readVector(h).vector[INST_B];
      const page = S.v2.changesSince(h, { since: { [INST_B]: caughtUp }, limit: 1 });
      assert.deepEqual(page.entries.map((entry) => entry.origin), [INST_A]);
      assert.equal(page.more, true, 'inst-h still has a row past this page');
    });
  });

  S.it('an apply that names a home marks this brain a member; a node never marks itself', async () => {
    await psettle.withBrains(async ({ a, b }) => {
      psettle.insertEntity(a, 'ent-x');
      const page = S.v2.changesSince(a, { since: {} });
      S.v2.applyChanges(b, { sourceInstanceId: INST_A, entries: page.entries, memberOf: INST_A });
      assert.deepEqual(
        (({ role, homeInstanceId }) => ({ role, homeInstanceId }))(S.v2.readMembership(b)),
        { role: 'member', homeInstanceId: INST_A },
      );
      S.v2.applyChanges(a, { sourceInstanceId: INST_B, entries: [], memberOf: INST_A });
      assert.equal(S.v2.readMembership(a), null, 'memberOf equal to the local id is ignored');
    });
  });

  S.it('auth: loopback + the local token only, and the kill switch turns every v2 route off', async () => {
    await psettle.withBrains(async ({ a }) => {
      psettle.writeAll(a, 'a', 1);
      S.sync._setOwnerClientForTests(null);
      S.sync._setSyncBrainForTests({ getDb: () => a });
      const env = { MEMDA_API_TOKEN: 'local-token' };
      const headers = v2Headers();

      const offBox = await psettle.callRoute({ method: 'GET', url: '/api/memda/sync/v2/vector', headers, env, remoteAddress: '10.0.0.7' });
      assert.equal(offBox.status, 403);
      assert.equal(offBox.json.error, 'loopback_required');

      const noBearer = await psettle.callRoute({ method: 'GET', url: '/api/memda/sync/v2/vector', env });
      assert.equal(noBearer.status, 401);
      assert.equal(noBearer.json.error, 'memda_token_required');

      const wrongBearer = await psettle.callRoute({ method: 'GET', url: '/api/memda/sync/v2/vector', headers: { authorization: 'Bearer nope' }, env });
      assert.equal(wrongBearer.status, 403);
      assert.equal(wrongBearer.json.error, 'memda_token_invalid');

      const unconfigured = await psettle.callRoute({ method: 'GET', url: '/api/memda/sync/v2/vector', headers, env: {} });
      assert.equal(unconfigured.status, 503);
      assert.equal(unconfigured.json.error, 'memda_token_unconfigured');

      const disabled = await psettle.callRoute({ method: 'GET', url: '/api/memda/sync/v2/vector', headers, env: { ...env, CTM_SYNC_BRAIN_ENABLED: '0' } });
      assert.equal(disabled.status, 503);
      assert.equal(disabled.json.error, 'brain_sync_disabled');
      for (const [method, url] of [['POST', '/api/memda/sync/v2/changes'], ['POST', '/api/memda/sync/v2/apply'], ['GET', '/api/memda/sync/v2/digest?table=memories']]) {
        const route = await psettle.callRoute({ method, url, headers, body: {}, env: { ...env, CTM_SYNC_BRAIN_ENABLED: '0' } });
        assert.equal(route.status, 503, `${url} must be off too`);
      }

      const vector = await psettle.callRoute({ method: 'GET', url: '/api/memda/sync/v2/vector', headers, env });
      assert.equal(vector.status, 200);
      assert.equal(vector.json.instanceId, INST_A);
      assert.equal(vector.json.clockSeedDone, false);

      const digest = await psettle.callRoute({ method: 'GET', url: '/api/memda/sync/v2/digest?table=not_a_table', headers, env });
      assert.equal(digest.status, 400);

      // A v2 path is ours; the retired v1 path and a stranger path are not.
      assert.equal(S.sync.handlesSyncPath('/api/memda/sync/v2/apply'), true);
      assert.equal(S.sync.handlesSyncPath('/api/memda/sync/outbox'), false);
      assert.equal(S.sync.handlesSyncPath('/api/memda/sync/v3/nope'), false);
      const notOurs = S.sync.handleSyncApi(psettle.fakeReq({ url: '/api/memda/nope' }), psettle.fakeRes(), new URL('http://127.0.0.1/api/memda/nope'), { env: {} });
      assert.equal(notOurs, false);
    });
  });
});

// ------------------------------------------------------------------------------------------------
// The OPTIONAL own-origin selector on every read/apply entry point, and the
// sticky memory home. The implementation lands in a later generation; the contract pinned here:
//
//   readVector(db, options) / changesSince(db, options)
//     options omitted or {}                   -> the unchanged fullfeed (legacy)
//     { scope: 'local-origin' }               -> this DB's own origin only
//     { originInstanceId: '<1..160 chars>' }  -> exactly that origin
//     both / unknown scope / '' / null / non-string / > 160 chars / a non-object options
//                                             -> coded BRAIN_SYNC_INVALID_ORIGIN_SELECTOR, 400
//                                                (never truncated into a valid id, never a silent
//                                                 fullfeed fallback, refused BEFORE any mutation)
//   A selector naming an origin this DB has never seen is a VALID id that selects an EMPTY vector
//   `{}` — absent is not invalid. `instanceId` in the response is always the LOCAL identity.
//   A sparse read is index-backed: it must never enumerate brain_vv / brain_row_clock and filter
//   afterwards. That is observed with a prepare-wrapper statement counter (never elapsed time).
//   applyChanges(db, { responseOriginInstanceId }) answers an ACK vector carrying at most that
//   origin; legacy keeps the full vector; success/error/sequence semantics are unchanged (a
//   deliberately considered entry — stale, rejected, conflicted — still advances the vector).
//   memberOf is a compare-and-set on the durable home: a DIFFERENT existing non-empty home refuses
//   with BRAIN_MEMORY_HOME_CONFLICT / 409 memory_home_conflict before ANY entry is applied.
//
// Every brain here is a byte copy of the template under os.tmpdir(); nothing is written
// in-tree, no sleep is used, and no verdict is a duration.

S.wp2aRoot = null;
S.wp2aTemplate = null;
S.wp2aOpen = [];
S.wp2aSeq = 0;


S.WP2A_REMOTES = [['inst-r1', 3], ['inst-r2', 2], ['inst-r3', 1]];

S.describe('the optional own-origin selector (brain feed)', () => {
  S.before(() => {
    S.wp2aRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-sync-v2-scope-'));
    S.wp2aTemplate = null; // this describe's own template; the previous describe's dir is gone
  });

  S.after(async () => {
    S.sync._setSyncBrainForTests(null);
    S.sync._setOwnerClientForTests(null);
    for (const db of S.wp2aOpen.splice(0)) {
      try { db.close(); } catch { /* expected: a test may already have closed it */ }
    }
    try { S.brain.closeDb(true); } catch { /* expected: no brain was initDb'd, or already closed */ }
    await psettle.settle();
    if (S.wp2aRoot) fs.rmSync(S.wp2aRoot, { recursive: true, force: true });
  });

  S.it('omitting the selector keeps the fullfeed byte-for-byte', () => {
    const db = psettle.scopedFixture();
    const full = S.v2.readVector(db);
    assert.deepEqual(S.v2.readVector(db, {}), full, 'options {} is the legacy call shape');
    assert.deepEqual(S.v2.readVector(db, undefined), full, 'options undefined is the legacy call shape');
    assert.deepEqual(Object.keys(full.vector).sort(), [WP2A_LOCAL, 'inst-r1', 'inst-r2', 'inst-r3']);
    const page = S.v2.changesSince(db, { since: {} });
    assert.equal(page.entries.length, 8, 'the legacy page is every origin (2 local + 3 + 2 + 1)');
    assert.deepEqual(S.v2.changesSince(db, { since: {} }), page);
  });

  S.it("scope 'local-origin' selects only this DB's own origin, and the response keeps the local identity", () => {
    const db = psettle.scopedFixture();
    const full = S.v2.readVector(db);
    const scoped = S.v2.readVector(db, { scope: 'local-origin' });
    assert.deepEqual(Object.keys(scoped.vector), [WP2A_LOCAL], 'exactly one origin, and it is ours');
    assert.equal(scoped.vector[WP2A_LOCAL], full.vector[WP2A_LOCAL]);
    assert.equal(scoped.instanceId, WP2A_LOCAL, 'instanceId stays the LOCAL identity');
    assert.equal(scoped.clockSeedDone, full.clockSeedDone);
    // A local identity that differs from the CTM identity is still what this DB reports: the
    // selector is resolved from the SERVING db, never from an ambient id.
    const other = psettle.wp2aBrain(`scoped-other-${S.wp2aSeq += 1}.db`, 'inst-local-2');
    psettle.insertEntity(other, 'other-ent-1');
    assert.deepEqual(Object.keys(S.v2.readVector(other, { scope: 'local-origin' }).vector), ['inst-local-2']);
  });

  S.it('originInstanceId selects exactly that origin; an absent (but valid) origin selects {}', () => {
    const db = psettle.scopedFixture();
    const full = S.v2.readVector(db);
    const two = S.v2.readVector(db, { originInstanceId: 'inst-r2' });
    assert.deepEqual(Object.keys(two.vector), ['inst-r2']);
    assert.equal(two.vector['inst-r2'], full.vector['inst-r2']);
    assert.equal(two.instanceId, WP2A_LOCAL);
    const absent = S.v2.readVector(db, { originInstanceId: 'inst-never-seen' });
    assert.deepEqual(absent.vector, {}, 'absent is a valid id with an empty vector, not a refusal');
    assert.equal(absent.instanceId, WP2A_LOCAL);
  });

  S.it('every invalid selector spelling is coded 400 — never truncated, never a fullfeed fallback', () => {
    const db = psettle.scopedFixture();
    const invalid = [
      { scope: 'bogus' },
      { scope: '' },
      { scope: null },
      { scope: 5 },
      { scope: true },
      { originInstanceId: '' },
      { originInstanceId: null },
      { originInstanceId: 42 },
      { originInstanceId: 'x'.repeat(161) },
      { scope: 'local-origin', originInstanceId: 'inst-r1' },
      { scope: 'local-origin', originInstanceId: '' },
    ];
    for (const options of invalid) {
      psettle.assertInvalidSelectorRefusal(() => S.v2.readVector(db, options), `readVector(${JSON.stringify(options)})`);
      psettle.assertInvalidSelectorRefusal(() => S.v2.changesSince(db, options), `changesSince(${JSON.stringify(options)})`);
    }
    // A non-object options object is not the legacy shape either: destructuring it would hide the
    // bad type and answer a full vector.
    psettle.assertInvalidSelectorRefusal(() => S.v2.readVector(db, 'local-origin'), 'readVector(string options)');
    psettle.assertInvalidSelectorRefusal(() => S.v2.changesSince(db, []), 'changesSince(array options)');
    // The neighbour of the boundary is still valid: exactly 160 characters is an id.
    assert.doesNotThrow(() => S.v2.readVector(db, { originInstanceId: 'y'.repeat(160) }));
  });

  S.it('a sparse read is index-backed: nothing enumerates brain_vv or brain_row_clock to filter', () => {
    const db = psettle.scopedFixture();
    let scopedVector = null;
    let scopedPage = null;
    const sql = psettle.preparedSql(db, () => {
      scopedVector = S.v2.readVector(db, { scope: 'local-origin' });
      scopedPage = S.v2.changesSince(db, { scope: 'local-origin', since: {} });
    });
    assert.equal(Object.keys(scopedVector.vector).length, 1, 'a selector answers at most ONE origin');
    assert.equal(scopedPage.entries.length, 2, 'only this origin\'s rows');
    assert.ok(sql.some((text) => /from\s+brain_vv/i.test(text)), 'the selector still reads the vv table');
    for (const text of sql) {
      assert.ok(
        !/from\s+brain_vv/i.test(text) || /where/i.test(text),
        `a sparse read prepared a full brain_vv enumeration (select-then-filter): ${text}`,
      );
      assert.ok(
        !/from\s+brain_row_clock/i.test(text) || /origin_instance_id/i.test(text),
        `a sparse read prepared an unfiltered brain_row_clock scan: ${text}`,
      );
    }
  });

  S.it('sparse paging keeps the fullfeed ordering, tombstones and `more` for that origin', () => {
    const db = psettle.scopedFixture();
    // A tombstone inside a FOREIGN origin's stream: it is the origin's own page that carries the
    // delete (a local delete would re-stamp the clock row under the local origin — the existing
    // capture contract, and not what this test is about).
    S.v2.applyChanges(db, {
      sourceInstanceId: 'inst-r1',
      entries: [{
        table: 'entities', rowId: 'inst-r1-ent-2', origin: 'inst-r1', originSeq: 4,
        updatedAt: '2026-06-07T00:00:00.000Z', deleted: 1, payload: null,
      }],
    });
    const tombstone = psettle.clockOf(db, 'entities', 'inst-r1-ent-2');
    assert.equal(Number(tombstone.deleted), 1, 'fixture: r1 holds a tombstone');
    assert.equal(tombstone.origin_instance_id, 'inst-r1');

    const full = S.v2.changesSince(db, { since: {} });
    const scoped = S.v2.changesSince(db, { originInstanceId: 'inst-r1', since: {} });
    assert.deepEqual(
      scoped.entries.map((entry) => entry.rowId),
      ['inst-r1-ent-1', 'inst-r1-ent-3', 'inst-r1-ent-2'],
      'ascending origin_seq, exactly this origin',
    );
    const inFull = JSON.parse(JSON.stringify(full.entries.filter((entry) => entry.origin === 'inst-r1')));
    assert.deepEqual(scoped.entries, inFull, 'a sparse page is the fullfeed page\'s own rows');
    assert.deepEqual(
      scoped.entries.filter((entry) => entry.deleted === 1).map((entry) => entry.rowId),
      ['inst-r1-ent-2'],
      'the tombstone travels in the sparse page',
    );
    assert.equal(scoped.more, false);
    // Foreign rows are never relabelled as ours in a sparse page.
    const localOnly = S.v2.changesSince(db, { scope: 'local-origin', since: {} });
    assert.deepEqual([...new Set(localOnly.entries.map((entry) => entry.origin))], [WP2A_LOCAL]);

    // Bounded page: one row, and `more` still true because this origin holds two more.
    const first = S.v2.changesSince(db, { originInstanceId: 'inst-r1', since: {}, limit: 1 });
    assert.equal(first.entries.length, 1);
    assert.equal(first.more, true, 'the same origin holds a row past the page');
    const next = S.v2.changesSince(db, { originInstanceId: 'inst-r1', since: { 'inst-r1': first.entries[0].originSeq } });
    assert.deepEqual(next.entries.map((entry) => entry.rowId), ['inst-r1-ent-3', 'inst-r1-ent-2']);
  });

  S.it('applyChanges ACKs at most the selected origin while every other counter is unchanged', () => {
    const scopedDb = psettle.scopedFixture('ack-scoped.db');
    const legacyDb = psettle.scopedFixture('ack-legacy.db');
    const page = [psettle.remoteEntityEntry('inst-r7', 1, 'inst-r7-ent-1')];

    const legacy = S.v2.applyChanges(legacyDb, { sourceInstanceId: 'inst-r7', entries: page });
    assert.ok(Object.keys(legacy.vector).length > 1, 'the legacy ACK is the full vector');

    const scoped = S.v2.applyChanges(scopedDb, { sourceInstanceId: 'inst-r7', entries: page, responseOriginInstanceId: 'inst-r7' });
    assert.deepEqual(Object.keys(scoped.vector), ['inst-r7'], 'the ACK carries at most the selected origin');
    assert.equal(scoped.vector['inst-r7'], S.v2.readVector(scopedDb).vector['inst-r7'], 'the ACK value is the committed vector value');
    for (const key of ['ok', 'applied', 'skipped', 'rejected', 'conflicts', 'hostLocalSkipped', 'vectorsInserted', 'vectorsExisting']) {
      assert.deepEqual(scoped[key], legacy[key], `${key} is unchanged by the ACK selector`);
    }
    // The ACK is read from the same committed handle: a subsequent scoped read reports it.
    assert.deepEqual(S.v2.readVector(scopedDb, { originInstanceId: 'inst-r7' }).vector, scoped.vector);
  });

  S.it('a refused selector (apply) mutates nothing, and a considered entry still advances the vector', () => {
    const db = psettle.scopedFixture();
    const stateBefore = psettle.mutationFingerprint(db);
    const entry = psettle.remoteEntityEntry('inst-r8', 1, 'inst-r8-ent-1');
    for (const bad of ['', null, 42, 'x'.repeat(161)]) {
      psettle.assertInvalidSelectorRefusal(
        () => S.v2.applyChanges(db, { sourceInstanceId: 'inst-r8', entries: [entry], responseOriginInstanceId: bad }),
        `applyChanges responseOriginInstanceId ${JSON.stringify(bad)}`,
      );
    }
    assert.equal(psettle.mutationFingerprint(db), stateBefore, 'validation happens before any page mutation');
  });

  S.it('deliberate consideration keeps its contract under the scoped ACK', () => {
    const db = psettle.scopedFixture();
    psettle.insertMemory(db, 'mem-local', { source: 'imessage', source_id: 'guid-local' });
    const considered = S.v2.applyChanges(db, {
      sourceInstanceId: 'inst-r8',
      entries: [{
        table: 'memories', rowId: 'mem-other', origin: 'inst-r8', originSeq: 5, updatedAt: '2026-02-02T00:00:00.000Z', deleted: 0,
        payload: { id: 'mem-other', source: 'imessage', source_id: 'guid-local', memory_type: 'fact', content: 'forked', timestamp: '2026-02-02T00:00:00.000Z' },
      }],
      responseOriginInstanceId: 'inst-r8',
    });
    assert.equal(considered.conflicts, 1);
    assert.equal(considered.applied, 0);
    assert.deepEqual(considered.vector, { 'inst-r8': 5 }, 'the considered entry advanced the vector');
  });
});
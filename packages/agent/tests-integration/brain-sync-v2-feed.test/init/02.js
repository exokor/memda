'use strict';
const S = require('../state');
const psettle = require('../parts/01-settle');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WP2A_LOCAL = 'inst-local';
// A bearer alone is exactly what CTM's generic proxy attaches on behalf of a remote caller, so
// every v2 leaf now also demands the internal-caller proof; the harness computes it the way a
// direct token holder does.
const v2Proof = require('@memda/shared/internal-caller-proof');
const v2Headers = (extra = {}, token = 'local-token') => ({
  authorization: `Bearer ${token}`,
  [v2Proof.INTERNAL_CALLER_PROOF_HEADER]: v2Proof.internalCallerProof(token),
  ...extra,
});



S.describe('the sticky memory home (brain feed)', () => {
  S.before(() => {
    S.wp2aRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-sync-v2-home-'));
    S.wp2aTemplate = null;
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

  S.it('exports assertMemoryHome: same home idempotent, a different home is BRAIN_MEMORY_HOME_CONFLICT/409', () => {
    const db = psettle.wp2aBrain(`home-guard-${S.wp2aSeq += 1}.db`, WP2A_LOCAL);
    const assertMemoryHome = S.v2.assertMemoryHome;
    assert.equal(typeof assertMemoryHome, 'function', 'brain-sync-v2 exports the memory-home guard');
    // VALIDATION ONLY: a new claim is accepted and writes NOTHING — pinning is markMembership's
    // job, and a guard that wrote here would turn any caller's check into a membership mutation.
    assert.doesNotThrow(() => assertMemoryHome(db, 'hub-a'), 'a new claim is accepted');
    assert.equal(S.v2.readMembership(db), null, 'assertMemoryHome never writes the initial pin');
    S.v2.markMembership(db, { homeInstanceId: 'hub-a' });
    assert.deepEqual(psettle.membershipHome(db), 'hub-a', 'markMembership is what pins the home');
    assert.doesNotThrow(() => assertMemoryHome(db, 'hub-a'), 'the same home is idempotent');
    assert.doesNotThrow(() => assertMemoryHome(db, 'hub-a'), 'the same home is idempotent');
    psettle.assertHomeConflictRefusal(() => assertMemoryHome(db, 'hub-b'), 'assertMemoryHome(hub-b)');
    assert.deepEqual(psettle.membershipHome(db), 'hub-a', 'a refusal never rewrites the home');
    // A node never marks itself, and the local id is a no-op that does NOT erase the recorded home.
    assert.doesNotThrow(() => assertMemoryHome(db, WP2A_LOCAL));
    assert.doesNotThrow(() => assertMemoryHome(db, ''));
    assert.deepEqual(psettle.membershipHome(db), 'hub-a');
  });

  S.it('an initial pin is allowed, and a page from another hub cannot replace the home', () => {
    const db = psettle.scopedFixture('home-two-hubs.db');
    S.v2.applyChanges(db, { sourceInstanceId: 'hub-a', entries: [], memberOf: 'hub-a' });
    assert.deepEqual(psettle.membershipHome(db), 'hub-a');
    // Idempotent same-home round after a real page.
    const sameRound = S.v2.applyChanges(db, { sourceInstanceId: 'hub-a', entries: [psettle.remoteEntityEntry('hub-a', 1, 'hub-a-ent-1')], memberOf: 'hub-a' });
    assert.equal(sameRound.applied, 1);
    assert.deepEqual(psettle.membershipHome(db), 'hub-a');

    // Hub B tries to claim this box: refused BEFORE any entry is applied.
    const stateBefore = psettle.mutationFingerprint(db);
    psettle.assertHomeConflictRefusal(() => S.v2.applyChanges(db, {
      sourceInstanceId: 'hub-b', entries: [psettle.remoteEntityEntry('hub-b', 1, 'hub-b-ent-1')], memberOf: 'hub-b',
    }), 'applyChanges(memberOf hub-b)');
    assert.equal(psettle.mutationFingerprint(db), stateBefore, 'a home conflict changes no row, vector or membership');
    assert.equal(db.prepare("SELECT count(*) AS c FROM entities WHERE id = 'hub-b-ent-1'").get().c, 0);

    // Hub A still round-trips, and a page with NO home header keeps the current home.
    const aAgain = S.v2.applyChanges(db, { sourceInstanceId: 'hub-a', entries: [psettle.remoteEntityEntry('hub-a', 2, 'hub-a-ent-2')], memberOf: 'hub-a' });
    assert.equal(aAgain.applied, 1);
    S.v2.applyChanges(db, { sourceInstanceId: 'hub-a', entries: [psettle.remoteEntityEntry('hub-a', 3, 'hub-a-ent-3')] });
    assert.deepEqual(psettle.membershipHome(db), 'hub-a', 'no home header never erases the home');
  });

  S.it('the Memda HTTP apply route maps the coded home conflict to 409', async () => {
    const db = psettle.scopedFixture('home-route.db');
    S.v2.applyChanges(db, { sourceInstanceId: 'hub-a', entries: [], memberOf: 'hub-a' });
    S.sync._setOwnerClientForTests(null);
    S.sync._setSyncBrainForTests({ getDb: () => db });
    const env = { MEMDA_API_TOKEN: 'local-token' };
    const headers = v2Headers({ 'x-ctm-memory-sync-home': 'hub-b' });

    const refused = await psettle.callRoute({
      method: 'POST', url: '/api/memda/sync/v2/apply', headers, env,
      body: { sourceInstanceId: 'hub-b', entries: [psettle.remoteEntityEntry('hub-b', 1, 'hub-b-ent-1')] },
    });
    assert.equal(refused.status, 409, refused.raw);
    assert.match(String(refused.json.error || ''), /memory_home_conflict$/, `error: ${refused.json.error}`);
    assert.equal(db.prepare("SELECT count(*) AS c FROM entities WHERE id = 'hub-b-ent-1'").get().c, 0);
    assert.deepEqual(psettle.membershipHome(db), 'hub-a');

    const accepted = await psettle.callRoute({
      method: 'POST', url: '/api/memda/sync/v2/apply',
      headers: { ...headers, 'x-ctm-memory-sync-home': 'hub-a' }, env,
      body: { sourceInstanceId: 'hub-a', entries: [psettle.remoteEntityEntry('hub-a', 1, 'hub-a-ent-1')] },
    });
    assert.equal(accepted.status, 200, accepted.raw);
    assert.equal(accepted.json.applied, 1);
  });

  S.it('GET /vector carries the selector, and a bad one is refused before the owner is read', async () => {
    const db = psettle.scopedFixture('home-route-vector.db');
    S.sync._setOwnerClientForTests(null);
    let ownerReads = 0;
    S.sync._setSyncBrainForTests({ getDb: () => { ownerReads += 1; return db; } });
    const env = { MEMDA_API_TOKEN: 'local-token' };
    const headers = v2Headers();

    const scoped = await psettle.callRoute({ method: 'GET', url: '/api/memda/sync/v2/vector?scope=local-origin', headers, env });
    assert.equal(scoped.status, 200, scoped.raw);
    assert.deepEqual(Object.keys(scoped.json.vector), [WP2A_LOCAL]);
    assert.equal(scoped.json.instanceId, WP2A_LOCAL);
    assert.equal(ownerReads, 1);

    const byId = await psettle.callRoute({ method: 'GET', url: '/api/memda/sync/v2/vector?originInstanceId=inst-r1', headers, env });
    assert.equal(byId.status, 200, byId.raw);
    assert.deepEqual(Object.keys(byId.json.vector), ['inst-r1']);
    assert.equal(ownerReads, 2);

    const invalidQueries = [
      'scope=bogus',
      'scope=',
      'originInstanceId=',
      `originInstanceId=${'x'.repeat(161)}`,
      'scope=local-origin&originInstanceId=inst-r1',
      'scope=local-origin&scope=local-origin',
    ];
    for (const query of invalidQueries) {
      const refused = await psettle.callRoute({ method: 'GET', url: `/api/memda/sync/v2/vector?${query}`, headers, env });
      assert.equal(refused.status, 400, `${query}: ${refused.raw}`);
      assert.match(String(refused.json.error || ''), /invalid_origin_selector$/i, `${query}: error ${refused.json.error}`);
    }
    assert.equal(ownerReads, 2, 'every invalid selector was refused BEFORE the owner read');
  });

  S.it('POST /changes and /apply carry their selectors to the owner seam', async () => {
    const db = psettle.scopedFixture('home-route-post.db');
    // The /changes route keeps its clock-seed guard (a 409 until the walk is done), so finish the
    // fixture's real seed walk BEFORE dialling — the guard itself is untouched production behavior.
    psettle.seedClocks(db);
    S.sync._setOwnerClientForTests(null);
    S.sync._setSyncBrainForTests({ getDb: () => db });
    const env = { MEMDA_API_TOKEN: 'local-token' };
    const headers = v2Headers();

    const changes = await psettle.callRoute({
      method: 'POST', url: '/api/memda/sync/v2/changes', headers, env,
      body: { since: {}, scope: 'local-origin' },
    });
    assert.equal(changes.status, 200, changes.raw);
    assert.deepEqual([...new Set(changes.json.entries.map((entry) => entry.origin))], [WP2A_LOCAL]);

    const badChanges = await psettle.callRoute({
      method: 'POST', url: '/api/memda/sync/v2/changes', headers, env, body: { since: {}, scope: 'nope' },
    });
    assert.equal(badChanges.status, 400, badChanges.raw);
    assert.match(String(badChanges.json.error || ''), /invalid_origin_selector$/i);

    const apply = await psettle.callRoute({
      method: 'POST', url: '/api/memda/sync/v2/apply', headers, env,
      body: { sourceInstanceId: 'inst-r9', entries: [psettle.remoteEntityEntry('inst-r9', 1, 'inst-r9-ent-1')], responseOriginInstanceId: 'inst-r9' },
    });
    assert.equal(apply.status, 200, apply.raw);
    assert.deepEqual(Object.keys(apply.json.vector), ['inst-r9'], 'the ACK carries at most the selected origin');

    const badApply = await psettle.callRoute({
      method: 'POST', url: '/api/memda/sync/v2/apply', headers, env,
      body: { sourceInstanceId: 'inst-r9', entries: [], responseOriginInstanceId: 7 },
    });
    assert.equal(badApply.status, 400, badApply.raw);
    assert.match(String(badApply.json.error || ''), /invalid_origin_selector$/i);

    // The boundary neighbour of the ACK selector is a valid id: it simply selects an origin this
    // brain has never seen, so the ACK is empty rather than a refusal.
    const boundary = await psettle.callRoute({
      method: 'POST', url: '/api/memda/sync/v2/apply', headers, env,
      body: { sourceInstanceId: 'inst-rB', entries: [], responseOriginInstanceId: 'y'.repeat(160) },
    });
    assert.equal(boundary.status, 200, boundary.raw);
    assert.deepEqual(boundary.json.vector, {});
  });

  // The owner seam itself: sync-api's in-process fallback (the path brain-owner-worker's
  // CUSTOM_BRAIN_CALLS entries delegate to) must forward the options to the storage module.
  S.it('callLocalBrain forwards the selector for vector, changes and apply', async () => {
    const db = psettle.scopedFixture('calllocal.db');
    S.sync._setOwnerClientForTests(null);
    S.sync._setSyncBrainForTests({ getDb: () => db });

    const scoped = await S.sync.callLocalBrain('brainSyncV2Vector', [{ scope: 'local-origin' }]);
    assert.deepEqual(Object.keys(scoped.vector), [WP2A_LOCAL], 'the vector options reached storage');
    assert.equal(scoped.instanceId, WP2A_LOCAL);
    const byId = await S.sync.callLocalBrain('brainSyncV2Vector', [{ originInstanceId: 'inst-r2' }]);
    assert.deepEqual(Object.keys(byId.vector), ['inst-r2']);
    const legacy = await S.sync.callLocalBrain('brainSyncV2Vector', []);
    assert.ok(Object.keys(legacy.vector).length > 1, 'no options keeps the fullfeed');

    const page = await S.sync.callLocalBrain('brainSyncV2Changes', [{ since: {}, scope: 'local-origin' }]);
    assert.deepEqual([...new Set(page.entries.map((entry) => entry.origin))], [WP2A_LOCAL]);

    const applied = await S.sync.callLocalBrain('brainSyncV2Apply', [{
      sourceInstanceId: 'inst-rA', entries: [psettle.remoteEntityEntry('inst-rA', 1, 'inst-rA-ent-1')], responseOriginInstanceId: 'inst-rA',
    }]);
    assert.deepEqual(Object.keys(applied.vector), ['inst-rA'], 'the ACK selector reached storage');

    await assert.rejects(
      () => S.sync.callLocalBrain('brainSyncV2Vector', [{ scope: 'bogus' }]),
      (err) => /INVALID_ORIGIN_SELECTOR$/i.test(String(err.code || '')),
      'an invalid selector is refused at the owner seam too',
    );
  });

  // The JOIN boundary of the same compare-and-set — the claim is checked before the
  // join record, the inbox sweep and every import write, and the import page re-reads the CURRENT
  // membership before it writes (a long join can outlive a re-home).
  S.it('the join refuses a different home before the join record exists, and the same joinId cannot bypass it', async () => {
    const { root, member, snapshot, copy } = await psettle.wp2aJoinPair('claim');
    const start = (homeInstanceId) => psettle.startJoinImport(member, root, {
      joinId: snapshot.joinId, path: copy, sha256: snapshot.sha256, homeInstanceId,
    });
    try {
      // A start that fails on its own terms (here: a path outside the inbox) must not claim the
      // home either — the join's guard validates, it never writes.
      assert.equal(S.v2.readMembership(member), null, 'fixture: this box has no home yet');
      assert.throws(
        () => psettle.startJoinImport(member, root, {
          joinId: 'not-an-inbox-file', path: path.join(root, 'outside.db'), sha256: '', homeInstanceId: 'hub-a',
        }),
        (err) => err.code === 'JOIN_PATH_INVALID',
        'a path outside the inbox is refused',
      );
      assert.equal(S.v2.readMembership(member), null, 'a failed start claimed no home');

      S.v2.markMembership(member, { homeInstanceId: 'hub-a' });
      assert.equal(S.brainJoin.readJoinRecord(member), null, 'fixture: no join has started');

      psettle.assertHomeConflictRefusal(() => start('hub-b'), 'startJoinImport(hub-b)');
      assert.equal(S.brainJoin.readJoinRecord(member), null, 'a refused home writes no join record');
      assert.equal(S.brainJoin.joinStatus(member).state, 'none', 'and no join state');
      assert.equal(psettle.counts(member).entities + psettle.counts(member).memories, 0, 'and imports nothing');

      // The SAME home is the existing path (accepted), and its idempotent re-entry is preserved.
      assert.equal(start('hub-a').state, 'verifying');
      assert.equal(start('hub-a').state, 'verifying', 'the same joinId + same home is idempotent');

      // …while the same joinId with a different home is still refused.
      psettle.assertHomeConflictRefusal(() => start('hub-b'), 'startJoinImport(hub-b) on an existing joinId');
      assert.equal(S.brainJoin.readJoinRecord(member).homeInstanceId, 'hub-a', 'the record still names the accepted home');
    } finally {
      await psettle.settle();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  S.it('an import page re-checks the current membership and writes nothing after a mid-join re-home', async () => {
    const { root, member, snapshot, copy } = await psettle.wp2aJoinPair('midjoin');
    try {
      S.v2.markMembership(member, { homeInstanceId: 'hub-a' });
      psettle.startJoinImport(member, root, {
        joinId: snapshot.joinId, path: copy, sha256: snapshot.sha256, homeInstanceId: 'hub-a',
      });
      // The box is re-homed while the join is in flight.
      psettle.setMembershipRaw(member, 'hub-b');
      const stateBefore = psettle.counts(member);

      let status = S.brainJoin.joinStatus(member);
      let steps = 0;
      while (!['done', 'failed', 'none'].includes(status.state) && steps < 50) {
        await S.brainJoin.joinImportStep(member, { limit: 40 });
        steps += 1;
        status = S.brainJoin.joinStatus(member);
      }
      assert.equal(status.state, 'failed', `the join must not complete: ${JSON.stringify(status)}`);
      assert.match(String(status.error || ''), /memory_home_conflict/, `error: ${status.error}`);
      assert.deepEqual(psettle.counts(member), stateBefore, 'no page row was written after the conflict');
      assert.equal(status.imported.entities + status.imported.memories + status.imported.knowledge + status.imported.people, 0);
      assert.equal(S.v2.readMembership(member).homeInstanceId, 'hub-b', 'the refusal never rewrites the home');
    } finally {
      await psettle.settle();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // Authority boundary (same owned paths): a memory-home claim is an IDENTITY. The raw value
  // is validated — never trimmed or truncated into a valid id — so an oversized claim can no longer
  // silently become the PREFIX of the recorded home and pass the compare-and-set.
  S.it('a malformed home claim is refused at storage with no row, vector or membership change', () => {
    const db = psettle.scopedFixture('home-invalid.db');
    const home = 'a'.repeat(160); // the boundary itself is a valid claim
    S.v2.markMembership(db, { homeInstanceId: home });
    assert.equal(psettle.membershipHome(db), home);
    const stateBefore = psettle.mutationFingerprint(db);
    const invalid = [
      `${home}b`, // 161 chars — the prefix-normalization bug: it must NOT be read as `home`
      ` ${home}`,
      `${home} `,
      ' hub-a ',
      42,
      {},
      [],
      true,
    ];
    for (const raw of invalid) {
      const calls = [
        ['assertMemoryHome', () => S.v2.assertMemoryHome(db, raw)],
        ['markMembership', () => S.v2.markMembership(db, { homeInstanceId: raw })],
        ['applyChanges.memberOf', () => S.v2.applyChanges(db, {
          sourceInstanceId: 'hub-b', entries: [psettle.remoteEntityEntry('hub-b', 1, 'hub-b-ent-1')], memberOf: raw,
        })],
      ];
      for (const [label, call] of calls) {
        let error = null;
        try { call(); } catch (err) { error = err; }
        assert.ok(error, `${label} must refuse ${JSON.stringify(raw)}`);
        assert.match(String(error.code || ''), /BRAIN_MEMORY_HOME_INVALID$/i, `${label} ${JSON.stringify(raw)}: ${error.code}`);
        assert.equal(error.status, 400, `${label} ${JSON.stringify(raw)}: status`);
      }
    }
    assert.equal(psettle.mutationFingerprint(db), stateBefore, 'an invalid claim changed no row, vector or membership');
    assert.equal(psettle.membershipHome(db), home, 'the recorded home is untouched');
    assert.equal(db.prepare("SELECT count(*) AS c FROM entities WHERE id = 'hub-b-ent-1'").get().c, 0);

    // The boundary neighbour is valid, and the legacy shapes are no-claims that never erase a home.
    assert.doesNotThrow(() => S.v2.assertMemoryHome(db, home));
    assert.equal(S.v2.parseMemoryHome(home), home);
    for (const legacy of [undefined, null, '']) {
      assert.equal(S.v2.parseMemoryHome(legacy), null, `${JSON.stringify(legacy)} is the legacy no-claim`);
      assert.doesNotThrow(() => S.v2.assertMemoryHome(db, legacy));
      assert.doesNotThrow(() => S.v2.markMembership(db, { homeInstanceId: legacy }));
    }
    assert.deepEqual(psettle.membershipHome(db), home, 'a no-claim never erases the recorded home');
    assert.doesNotThrow(() => S.v2.assertMemoryHome(db, WP2A_LOCAL), 'a node never marks itself');
    assert.doesNotThrow(() => S.v2.markMembership(db, { homeInstanceId: WP2A_LOCAL }));
    assert.deepEqual(psettle.membershipHome(db), home);
  });

  S.it('a persisted home conflicts even when the record has no role field', () => {
    const db = psettle.scopedFixture('home-roleless.db');
    psettle.writeMembershipRecord(db, { homeInstanceId: 'hub-a' }); // legacy/malformed: no role
    assert.equal(psettle.membershipHome(db), 'hub-a');
    psettle.assertHomeConflictRefusal(() => S.v2.assertMemoryHome(db, 'hub-b'), 'assertMemoryHome(hub-b)');
    psettle.assertHomeConflictRefusal(
      () => S.v2.applyChanges(db, { sourceInstanceId: 'hub-b', entries: [], memberOf: 'hub-b' }),
      'applyChanges(memberOf hub-b)',
    );
    assert.equal(psettle.membershipHome(db), 'hub-a', 'the malformed record is not repaired by overwriting its home');
  });

  S.it('a join refuses a malformed home claim before any record or file work', async () => {
    const { root, member, snapshot, copy, inbox } = await psettle.wp2aJoinPair('invalidhome');
    try {
      // An older inbox file the sweep would reclaim if the claim check came after the file work.
      const stale = path.join(inbox, 'join-older.db');
      fs.writeFileSync(stale, 'stale');
      const past = new Date(Date.now() - 60 * 60 * 1000);
      fs.utimesSync(stale, past, past);

      let error = null;
      try {
        psettle.startJoinImport(member, root, {
          joinId: snapshot.joinId, path: copy, sha256: snapshot.sha256, homeInstanceId: 'h'.repeat(161),
        });
      } catch (err) { error = err; }
      assert.ok(error, 'an oversized claim must be refused');
      assert.match(String(error.code || ''), /BRAIN_MEMORY_HOME_INVALID$/i, `code: ${error.code}`);
      assert.equal(error.status, 400);
      assert.equal(S.brainJoin.readJoinRecord(member), null, 'no join record was written');
      assert.equal(S.brainJoin.joinStatus(member).state, 'none');
      assert.ok(fs.existsSync(stale), 'the inbox sweep never ran');
      assert.ok(fs.existsSync(copy), 'the join file was not touched');
      assert.equal(S.v2.readMembership(member), null, 'no home was claimed');
    } finally {
      await psettle.settle();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  S.it('the Memda apply route refuses a malformed home header before the body and the owner', async () => {
    const db = psettle.scopedFixture('home-route-bad-header.db');
    S.sync._setOwnerClientForTests(null);
    let ownerReads = 0;
    S.sync._setSyncBrainForTests({ getDb: () => { ownerReads += 1; return db; } });
    const env = { MEMDA_API_TOKEN: 'local-token' };
    const base = v2Headers();
    const stateBefore = psettle.mutationFingerprint(db);

    for (const badHeader of ['', ' hub-a ', 'a'.repeat(161)]) {
      const refused = await psettle.callRoute({
        method: 'POST', url: '/api/memda/sync/v2/apply', env,
        headers: { ...base, 'x-ctm-memory-sync-home': badHeader },
        body: { sourceInstanceId: 'hub-b', entries: [psettle.remoteEntityEntry('hub-b', 1, 'hub-b-ent-1')] },
      });
      assert.equal(refused.status, 400, `${JSON.stringify(badHeader)}: ${refused.raw}`);
      assert.match(String(refused.json.error || ''), /memory_home_invalid$/i, `${JSON.stringify(badHeader)}: ${refused.json.error}`);
    }
    assert.equal(ownerReads, 0, 'a malformed header never reached the owner');
    assert.equal(psettle.mutationFingerprint(db), stateBefore, 'and mutated nothing');

    // An omitted header makes no claim; a valid one applies normally.
    const omitted = await psettle.callRoute({
      method: 'POST', url: '/api/memda/sync/v2/apply', env, headers: base,
      body: { sourceInstanceId: 'hub-b', entries: [psettle.remoteEntityEntry('hub-b', 1, 'hub-b-ent-1')] },
    });
    assert.equal(omitted.status, 200, omitted.raw);
    assert.equal(S.v2.readMembership(db), null, 'no header means no claim');
    const claimed = await psettle.callRoute({
      method: 'POST', url: '/api/memda/sync/v2/apply', env,
      headers: { ...base, 'x-ctm-memory-sync-home': 'hub-a' },
      body: { sourceInstanceId: 'hub-b', entries: [psettle.remoteEntityEntry('hub-b', 2, 'hub-b-ent-2')] },
    });
    assert.equal(claimed.status, 200, claimed.raw);
    assert.equal(psettle.membershipHome(db), 'hub-a');
  });

  S.it('the join-import home aliases are validated, never a falsy fallback for an invalid value', async () => {
    const db = psettle.scopedFixture('join-alias.db');
    S.sync._setOwnerClientForTests(null);
    let ownerReads = 0;
    S.sync._setSyncBrainForTests({ getDb: () => { ownerReads += 1; return db; } });
    const env = { MEMDA_API_TOKEN: 'local-token' };
    const headers = v2Headers();

    const conflict = await psettle.callRoute({
      method: 'POST', url: '/api/memda/sync/v2/join/import', env, headers,
      body: { joinId: 'j1', path: '', homeInstanceId: 'hub-a', home_instance_id: 'hub-b' },
    });
    assert.equal(conflict.status, 400, conflict.raw);
    assert.match(String(conflict.json.error || ''), /memory_home_invalid$/i);
    assert.equal(ownerReads, 0, 'a refused alias pair never reached the owner');

    // The raw option builder: each alias alone is honoured, no alias is the legacy no-claim, and a
    // present-but-invalid value is refused rather than replaced by the other spelling.
    assert.equal(S.sync._joinImportOptions({ homeInstanceId: 'hub-a' }, {}).homeInstanceId, 'hub-a');
    assert.equal(S.sync._joinImportOptions({ home_instance_id: 'hub-a' }, {}).homeInstanceId, 'hub-a');
    assert.equal(S.sync._joinImportOptions({}, {}).homeInstanceId, '', 'no alias means no claim');
    for (const body of [
      { homeInstanceId: ' hub-a ', home_instance_id: 'hub-a' },
      { homeInstanceId: '', home_instance_id: 'hub-a' },
      { homeInstanceId: 'h'.repeat(161) },
      { home_instance_id: 42 },
    ]) {
      assert.throws(
        () => S.sync._joinImportOptions(body, {}),
        (err) => /BRAIN_MEMORY_HOME_INVALID$/i.test(String(err.code || '')),
        `${JSON.stringify(body)} must be refused`,
      );
    }
    assert.equal(ownerReads, 0, 'the builder never dials the owner');
  });

  // ---------------------------------------------------------------------------------------------
  // The OPTIONAL constant-size MEMBERSHIP observation on the
  // vector read. A caller that does not ask for it gets the byte-identical legacy object; a caller
  // that does gets one extra `{homeInstanceId, role}` field read through the SAME
  // brain-sync-membership.readMembership on the same owner handle. A RECORDED home that is present
  // and non-empty but unusable is a NAMED refusal, never normalized to `null` — reporting "no home"
  // while a home is recorded is exactly how a caller would be licensed to claim it.
  //
  // The STORAGE-level half of this contract (the vector keys, the absent/foreign/malformed record
  // and the non-boolean option) lives beside the apply-constraints fixture in
  // brain-sync-v2-apply-constraints.test.js, whose rawBrain() clone is the same bare brain handle.
  // What stays HERE is the HTTP half: the route's query parsing/dial-through and the owner seam.
  // ---------------------------------------------------------------------------------------------
  S.it('GET /vector forwards includeMembership=1/0 to the owner and refuses anything else before it', async () => {
    const db = psettle.scopedFixture('membership-route.db');
    S.v2.markMembership(db, { homeInstanceId: 'hub-remote' });
    S.sync._setOwnerClientForTests(null);
    let ownerReads = 0;
    S.sync._setSyncBrainForTests({ getDb: () => { ownerReads += 1; return db; } });
    const env = { MEMDA_API_TOKEN: 'local-token' };
    const headers = v2Headers();

    const on = await psettle.callRoute({ method: 'GET', url: '/api/memda/sync/v2/vector?includeMembership=1', headers, env });
    assert.equal(on.status, 200, on.raw);
    assert.deepEqual(on.json.membership, { homeInstanceId: 'hub-remote', role: 'member', homeRevision: 0 });
    assert.equal(ownerReads, 1);

    const off = await psettle.callRoute({ method: 'GET', url: '/api/memda/sync/v2/vector?includeMembership=0', headers, env });
    assert.equal(off.status, 200, off.raw);
    assert.equal(Object.prototype.hasOwnProperty.call(off.json, 'membership'), false, 'the legacy keys are unchanged');
    assert.equal(ownerReads, 2);

    // The frozen selector still rides the same query, and both reach the owner in one call.
    const combined = await psettle.callRoute({
      method: 'GET', url: '/api/memda/sync/v2/vector?scope=local-origin&includeMembership=1', headers, env,
    });
    assert.equal(combined.status, 200, combined.raw);
    assert.deepEqual(Object.keys(combined.json.vector), [WP2A_LOCAL]);
    assert.equal(combined.json.membership.homeInstanceId, 'hub-remote');
    assert.equal(ownerReads, 3);

    for (const query of [
      'includeMembership=yes', 'includeMembership=true', 'includeMembership=', 'includeMembership=2',
      'includeMembership=1&includeMembership=1', 'includeMembership',
    ]) {
      const refused = await psettle.callRoute({ method: 'GET', url: `/api/memda/sync/v2/vector?${query}`, headers, env });
      assert.equal(refused.status, 400, `${query}: ${refused.raw}`);
      assert.match(String(refused.json.error || ''), /invalid_include_membership$/i, `${query}: ${refused.json.error}`);
    }
    assert.equal(ownerReads, 3, 'every invalid spelling was refused BEFORE the owner read');
  });

  // The route must FORWARD the held-vector and embedding-model opt-ins. Before this,
  // _v2VectorSelector read only the selector keys and includeMembership, so the coordinator
  // switch's `includeHeldVector=1` was silently dropped over real HTTP and its drain check kept
  // comparing the unreachable seq high-water.
  S.it('GET /vector forwards includeHeldVector and includeEmbeddingModel, and refuses bad spellings before the owner', async () => {
    const db = psettle.scopedFixture('held-vector-route.db');
    S.sync._setOwnerClientForTests(null);
    let ownerReads = 0;
    S.sync._setSyncBrainForTests({ getDb: () => { ownerReads += 1; return db; } });
    const env = { MEMDA_API_TOKEN: 'local-token' };
    const headers = v2Headers();
    const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

    const all = await psettle.callRoute({
      method: 'GET', url: '/api/memda/sync/v2/vector?includeMembership=1&includeEmbeddingModel=1&includeHeldVector=1', headers, env,
    });
    assert.equal(all.status, 200, all.raw);
    assert.equal(has(all.json, 'heldVector'), true, 'includeHeldVector=1 reaches storage');
    assert.equal(typeof all.json.heldVector, 'object');
    assert.equal(has(all.json, 'embeddingModel'), true, 'includeEmbeddingModel=1 reaches storage');
    assert.equal(has(all.json, 'membership'), true);

    const off = await psettle.callRoute({
      method: 'GET', url: '/api/memda/sync/v2/vector?includeHeldVector=0&includeEmbeddingModel=0', headers, env,
    });
    assert.equal(off.status, 200, off.raw);
    assert.equal(has(off.json, 'heldVector'), false, 'the legacy keys are unchanged');
    assert.equal(has(off.json, 'embeddingModel'), false);
    assert.equal(ownerReads, 2);

    for (const [query, code] of [
      ['includeHeldVector=yes', /invalid_include_held_vector$/i],
      ['includeHeldVector=1&includeHeldVector=1', /invalid_include_held_vector$/i],
      ['includeHeldVector', /invalid_include_held_vector$/i],
      ['includeEmbeddingModel=true', /invalid_include_embedding_model$/i],
    ]) {
      const refused = await psettle.callRoute({ method: 'GET', url: `/api/memda/sync/v2/vector?${query}`, headers, env });
      assert.equal(refused.status, 400, `${query}: ${refused.raw}`);
      assert.match(String(refused.json.error || ''), code, `${query}: ${refused.json.error}`);
    }
    assert.equal(ownerReads, 2, 'every invalid spelling was refused BEFORE the owner read');
  });

  S.it('callLocalBrain forwards includeMembership to storage, and the legacy call stays legacy', async () => {
    const db = psettle.scopedFixture('membership-calllocal.db');
    S.v2.markMembership(db, { homeInstanceId: 'hub-remote' });
    S.sync._setOwnerClientForTests(null);
    S.sync._setSyncBrainForTests({ getDb: () => db });

    const observed = await S.sync.callLocalBrain('brainSyncV2Vector', [{ includeMembership: true }]);
    assert.deepEqual(observed.membership, { homeInstanceId: 'hub-remote', role: 'member', homeRevision: 0 });
    const legacy = await S.sync.callLocalBrain('brainSyncV2Vector', []);
    assert.equal(Object.prototype.hasOwnProperty.call(legacy, 'membership'), false, 'no options keeps the legacy keys');
    await assert.rejects(
      () => S.sync.callLocalBrain('brainSyncV2Vector', [{ includeMembership: 'yes' }]),
      (err) => /BRAIN_SYNC_INVALID_INCLUDE_MEMBERSHIP$/i.test(String(err.code || '')),
      'a wrong-typed observation is refused at the owner seam too',
    );
  });
});
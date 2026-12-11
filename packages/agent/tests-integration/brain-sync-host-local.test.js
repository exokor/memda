'use strict';

// `skill_reference` memories are host-local: one row per skill installed on THIS machine. They are
// never captured, never applied, never hashed into the digest and never taken
// from a join snapshot. The live incident this closes: each member's
// syncSkillReferences deleted the HUB's replicated skill_reference rows, the capture trigger stamped
// those deletes as the member's own tombstones, and the tombstones shipped back and deleted the
// hub's own skill index — 186 + 241 pending, forever.
//
// insert/update/delete of a skill_reference memory stamps nothing; a slack row still does.
// A live host-local entry is never applied and never stamped, vector still advances.
// A tombstone is judged by THIS host's row: host-local survives, slack still deletes.
// hub/member pair, one feed round both ways: the hub keeps its skill index, the member's slack
//       change arrives, both digests are equal with different skill sets.
// A join import takes no host-local memory and copies none of their clock rows.
// The live backlog page: 3 skill tombstones + the knowledge pair -> memories survive,
//       both knowledge rows die, hostLocalSkipped === 3, vector reaches the page max.
// Five alternating rounds with a per-round member sweep: zero skill clock rows, digests equal.
// (The boot step installs the new triggers on a pre-existing brain and is a no-op on a re-run.)
//
// Every brain here is a temp file (tests/helpers/temp-brain-db cloneDb), never the real
// ~/.memda brain and never a live port. process.env is never touched.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const brain = require('../brain.js');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const store = require('../brain/brain-sync-store');
const v2 = require('../brain/brain-sync-v2');
const join = require('../brain/brain-join');
const { applyBrainSyncSchemaV3 } = require('../brain/brain-sync-v2-schema');

const INST_HUB = 'inst-hub';
const INST_MEMBER = 'inst-member';
const ORIGIN = 'inst-origin';
// Beats the capture trigger's strftime('%Y-%m-%dT%H:%M:%fZ','now') clock, so a page entry wins the
// LWW comparison against a row seeded by hand.
const WIN = '2099-01-01T00:00:00.000Z';
const SEEN = '2026-01-01T00:00:00.000Z';
// The one host-local source — never spelled here as a literal, so the test cannot drift from
// the constant the production rules read.
const SKILL = store.HOST_LOCAL_MEMORY_SOURCES[0];

let testDir;
let templatePath = null;
const open = [];

// The write-audit JSONL stream is opened lazily on the first write and closed by closeDb(), whose own
// audit.close() is fire-and-forget — yield a few turns before removing a directory.
async function settle() {
  for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

// One byte copy of a pre-migrated brain per identity, opened on its OWN handle (foreign_keys = ON,
// exactly as brain.js opens the live connection) — several brains are live at once here.
function openBrain(name, instanceId) {
  const target = path.join(testDir, name);
  fs.copyFileSync(templatePath, target);
  const db = new Database(target);
  db.pragma('foreign_keys = ON');
  setIdentity(db, instanceId);
  clearReplicated(db);
  open.push(db);
  return db;
}

// The capture triggers read brain_local_identity; the store reads kv (then owner). Point both at the
// identity under test BEFORE any row is written.
function setIdentity(db, instanceId) {
  db.prepare(`INSERT INTO brain_local_identity (id, instance_id) VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET instance_id = excluded.instance_id`).run(instanceId);
  db.prepare(`INSERT INTO kv_store (key, value, updated_at) VALUES ('brain_instance_identity', ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(JSON.stringify({ instanceId }));
  db.prepare("DELETE FROM owner WHERE key = 'instance_id'").run();
}

function clearReplicated(db) {
  // The template is schema-only, but a reset makes the fixture independent of that promise.
  for (const table of ['memories', 'knowledge', 'entities', 'people', 'brain_row_clock',
    'brain_member_vv', 'brain_sync_conflicts', 'brain_vv', 'brain_local_seq']) {
    db.prepare(`DELETE FROM "${table}"`).run();
  }
}

function insertMemory(db, id, { source = 'note', sourceId = null } = {}) {
  db.prepare(`INSERT INTO memories (id, source, source_id, memory_type, content, timestamp)
    VALUES (?, ?, ?, 'fact', ?, '2026-01-01T00:00:00.000Z')`).run(id, source, sourceId, `content ${id}`);
}

function insertKnowledge(db, id, supersededBy = null) {
  db.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, first_seen, last_confirmed, superseded_by)
    VALUES (?, 'work', ?, 'p', ?, ?, ?, ?)`)
    .run(id, `subject-${id}`, `object-${id}`, SEEN, SEEN, supersededBy);
}

function insertEntity(db, id) {
  db.prepare("INSERT INTO entities (id, canonical_name, entity_type, updated_at) VALUES (?, ?, 'person', ?)").run(id, id, SEEN);
}

const skillId = (name) => `skill_ref:claude:${name}`;
const memoryExists = (db, id) => Boolean(db.prepare('SELECT 1 FROM memories WHERE id = ?').get(id));
const localSeq = (db) => Number((db.prepare('SELECT next_seq FROM brain_local_seq WHERE id = 1').get() || {}).next_seq) || 0;
const memoryClockCount = (db) => db.prepare("SELECT count(*) AS c FROM brain_row_clock WHERE table_name = 'memories'").get().c;
// A skill row's clock row is what a member's sweep used to mint and ship — it must stay 0.
const skillClockCount = (db) => db.prepare("SELECT count(*) AS c FROM brain_row_clock WHERE table_name = 'memories' AND row_id LIKE 'skill_ref:%'").get().c;

function tomb(table, rowId, originSeq, origin = ORIGIN) {
  return { table, rowId, origin, originSeq, updatedAt: WIN, deleted: 1 };
}

function seededClocks(db) {
  let calls = 0;
  while (!store.clockSeedState(db).done && calls < 500) {
    store.seedClockPage(db, { limit: 2000 });
    calls += 1;
  }
  assert.equal(store.clockSeedState(db).done, true, 'the clock seed walk must finish in the fixture');
}

// A pull loop in the shape the hub uses: page, apply, advance the local cursor by what was RECEIVED
// (not by what was applied — a skipped row is still behind us).
function roundTrip(from, to, sourceInstanceId) {
  const since = {};
  const totals = { applied: 0, skipped: 0, conflicts: 0, hostLocalSkipped: 0, pages: 0 };
  for (;;) {
    const page = v2.changesSince(from, { since, limit: 500 });
    if (page.entries.length) {
      const result = v2.applyChanges(to, { sourceInstanceId, entries: page.entries });
      totals.applied += result.applied;
      totals.skipped += result.skipped;
      totals.conflicts += result.conflicts;
      totals.hostLocalSkipped += result.hostLocalSkipped;
    }
    for (const entry of page.entries) since[entry.origin] = Math.max(since[entry.origin] || 0, entry.originSeq);
    totals.pages += 1;
    if (!page.more) break;
    assert.ok(totals.pages < 100, 'the feed must drain');
  }
  return totals;
}

describe('brain sync host-local memories', () => {
  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-host-local-'));
    cloneDb(testDir, { name: 'template.db' });
    brain.closeDb(true);
    templatePath = path.join(testDir, 'template.db');
  });

  after(async () => {
    for (const db of open.splice(0)) {
      try { db.close(); } catch { /* expected: a test may already have closed it */ }
    }
    try { brain.closeDb(true); } catch { /* expected: no brain was initDb'd, or already closed */ }
    await settle();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('insert/update/delete of a skill_reference memory stamps no clock and no seq', () => {
    const db = openBrain('case-a.db', INST_HUB);
    const trigger = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'brain_outbox_memories_ai'").get();
    assert.match(String(trigger.sql), /NEW\.source NOT IN \('skill_reference'\)/, 'the fixture must carry the memories trigger');

    const seq0 = localSeq(db);
    insertMemory(db, skillId('x'), { source: SKILL, sourceId: skillId('x') });
    db.prepare("UPDATE memories SET content = 'changed' WHERE id = ?").run(skillId('x'));
    db.prepare('DELETE FROM memories WHERE id = ?').run(skillId('x'));
    assert.equal(memoryClockCount(db), 0, 'a host-local row is never captured');
    assert.equal(localSeq(db), seq0, 'and consumes no sequence');

    // The same three operations on a non-host-local source still replicate.
    insertMemory(db, 'm-slack', { source: 'slack', sourceId: 'slack-1' });
    assert.equal(memoryClockCount(db), 1);
    const seqAfterInsert = localSeq(db);
    assert.ok(seqAfterInsert > seq0, 'the insert minted a seq');
    db.prepare("UPDATE memories SET content = 'changed-2' WHERE id = 'm-slack'").run();
    assert.equal(memoryClockCount(db), 1, 'the update reuses the same clock row');
    const seqAfterUpdate = localSeq(db);
    assert.ok(seqAfterUpdate > seqAfterInsert, 'the update minted a seq');
    db.prepare('DELETE FROM memories WHERE id = ?').run('m-slack');
    assert.equal(memoryClockCount(db), 1, 'the tombstone replaces the clock row');
    assert.ok(localSeq(db) > seqAfterUpdate, 'the delete minted a seq');
    assert.equal(db.prepare("SELECT deleted FROM brain_row_clock WHERE table_name = 'memories' AND row_id = 'm-slack'").get().deleted, 1);
  });

  it('a live host-local entry writes nothing, bumps the vector and counts hostLocalSkipped', () => {
    const db = openBrain('case-b.db', INST_HUB);
    const result = v2.applyChanges(db, {
      sourceInstanceId: ORIGIN,
      entries: [{
        table: 'memories', rowId: skillId('a'), origin: ORIGIN, originSeq: 5, updatedAt: WIN, deleted: 0,
        payload: { id: skillId('a'), source: SKILL, source_id: skillId('a'), memory_type: 'fact', content: 'x', timestamp: SEEN },
      }],
    });

    assert.equal(result.ok, true);
    assert.equal(result.applied, 0, 'no row is adopted');
    assert.equal(result.skipped, 1);
    assert.equal(result.hostLocalSkipped, 1);
    assert.equal(result.conflicts, 0, 'a host-local skip is not a conflict');
    assert.equal(memoryExists(db, skillId('a')), false);
    assert.equal(memoryClockCount(db), 0, 'no clock row is stamped for a skipped entry');
    assert.equal(result.vector[ORIGIN], 5, 'the vector still advances past it');
  });

  it('a tombstone is judged by this host\'s own row', () => {
    const db = openBrain('case-c.db', INST_HUB);
    insertMemory(db, skillId('a'), { source: SKILL, sourceId: skillId('a') });
    insertMemory(db, 'm-slack', { source: 'slack', sourceId: 'slack-1' });

    const result = v2.applyChanges(db, {
      sourceInstanceId: ORIGIN,
      entries: [tomb('memories', skillId('a'), 5), tomb('memories', 'm-slack', 6)],
    });

    assert.equal(result.ok, true);
    assert.equal(result.hostLocalSkipped, 1);
    assert.equal(result.applied, 1);
    assert.equal(result.conflicts, 0);
    assert.equal(memoryExists(db, skillId('a')), true, 'the host-local row survives the peer tombstone');
    assert.equal(memoryExists(db, 'm-slack'), false, 'a non-host-local row still deletes');
    assert.equal(result.vector[ORIGIN], 6, 'the vector reaches the page maximum');
    // The skipped tombstone stamped nothing; the applied one did.
    assert.equal(db.prepare("SELECT count(*) AS c FROM brain_row_clock WHERE table_name = 'memories' AND row_id = ?").get(skillId('a')).c, 0);
    assert.equal(db.prepare("SELECT deleted FROM brain_row_clock WHERE table_name = 'memories' AND row_id = 'm-slack'").get().deleted, 1);
  });

  it('a member sweep cannot delete the hub\'s skill index, and the digests still match', () => {
    const hub = openBrain('case-d-hub.db', INST_HUB);
    const member = openBrain('case-d-member.db', INST_MEMBER);
    insertMemory(hub, skillId('a'), { source: SKILL, sourceId: skillId('a') });
    insertMemory(hub, skillId('b'), { source: SKILL, sourceId: skillId('b') });
    // The member had replicated copies of both and keeps only the skill it has
    // installed — exactly what syncSkillReferences does with a plain DELETE through the write path.
    insertMemory(member, skillId('a'), { source: SKILL, sourceId: skillId('a') });
    insertMemory(member, skillId('b'), { source: SKILL, sourceId: skillId('b') });
    member.prepare('DELETE FROM memories WHERE source = ? AND id <> ?').run(SKILL, skillId('a'));
    insertMemory(member, 'm-slack-1', { source: 'slack', sourceId: 'slack-1' });

    const hubToMember = roundTrip(hub, member, INST_HUB);
    const memberToHub = roundTrip(member, hub, INST_MEMBER);

    assert.equal(hubToMember.applied, 0, 'the hub ships no skill change at all');
    assert.equal(memberToHub.hostLocalSkipped, 0, 'the member ships no skill change either');
    assert.equal(memberToHub.applied, 1, 'the member\'s slack change reaches the hub');
    assert.equal(memoryExists(hub, skillId('b')), true, 'the hub keeps its own index row');
    assert.equal(memoryExists(member, skillId('a')), true);
    assert.equal(memoryExists(member, skillId('b')), false, 'the member local sweep still removed its own copy');
    assert.equal(memoryExists(hub, 'm-slack-1'), true);
    assert.equal(skillClockCount(hub), 0);
    assert.equal(skillClockCount(member), 0);
    assert.deepEqual(v2.digest(hub, { table: 'memories' }), v2.digest(member, { table: 'memories' }),
      'different skill sets, equal digest');
  });

  it('five alternating rounds with a per-round sweep keep skill clocks at zero', () => {
    const hub = openBrain('case-g-hub.db', INST_HUB);
    const member = openBrain('case-g-member.db', INST_MEMBER);
    insertMemory(hub, skillId('a'), { source: SKILL, sourceId: skillId('a') });
    insertMemory(member, skillId('a'), { source: SKILL, sourceId: skillId('a') });
    insertMemory(member, 'm-member-slack', { source: 'slack', sourceId: 'slack-member' });

    for (let round = 1; round <= 5; round += 1) {
      const id = skillId(`hub-${round}`);
      insertMemory(hub, id, { source: SKILL, sourceId: id });
      insertMemory(member, id, { source: SKILL, sourceId: id }); // as if the hub's index had replicated here
      member.prepare('DELETE FROM memories WHERE source = ? AND id <> ?').run(SKILL, skillId('a')); // the sweep
      roundTrip(hub, member, INST_HUB);
      roundTrip(member, hub, INST_MEMBER);
      assert.equal(skillClockCount(hub), 0, `round ${round}: the hub must hold no skill clock row`);
      assert.equal(skillClockCount(member), 0, `round ${round}: the member must hold no skill clock row`);
      assert.deepEqual(v2.digest(hub, { table: 'memories' }), v2.digest(member, { table: 'memories' }),
        `round ${round}: digests stay equal`);
    }

    assert.equal(memoryExists(hub, skillId('hub-5')), true, 'the hub keeps every skill row');
    assert.equal(memoryExists(member, skillId('hub-5')), false, 'the member keeps only its installed skill');
    assert.equal(memoryExists(member, skillId('a')), true);
  });

  it('the live backlog page leaves the hub\'s memories and deletes both knowledge rows', () => {
    const hub = openBrain('case-f.db', INST_HUB);
    const stale = [skillId('x'), skillId('y'), skillId('z')];
    for (const id of stale) insertMemory(hub, id, { source: SKILL, sourceId: id });
    insertKnowledge(hub, 'dcf6380a');
    insertKnowledge(hub, '1aaf3dd1', 'dcf6380a'); // the successor points at the row the page deletes first
    // The page's own ordering is what is under test; the fixture's local capture clocks are cleared.
    hub.prepare('DELETE FROM brain_row_clock').run();
    hub.prepare('DELETE FROM brain_vv').run();

    const entries = [
      ...stale.map((id, index) => tomb('memories', id, 10 + index)),
      tomb('knowledge', 'dcf6380a', 20),
      tomb('knowledge', '1aaf3dd1', 21),
    ];
    const result = v2.applyChanges(hub, { sourceInstanceId: ORIGIN, entries });

    assert.equal(result.ok, true);
    assert.equal(result.hostLocalSkipped, 3, 'the three memory tombstones are host-local skips');
    assert.equal(result.applied, 2, 'both knowledge tombstones apply');
    assert.equal(result.rejected, 0);
    for (const id of stale) assert.equal(memoryExists(hub, id), true, `${id} survives`);
    assert.equal(hub.prepare('SELECT count(*) AS c FROM knowledge').get().c, 0, 'both knowledge rows are deleted');
    assert.deepEqual(hub.prepare('PRAGMA foreign_key_check(knowledge)').all(), []);
    assert.equal(result.vector[ORIGIN], 21, 'the vector reaches the page maximum');
    assert.equal(skillClockCount(hub), 0);
  });

  it('a join import takes neither a host-local memory nor its clock row', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-host-local-join-'));
    try {
      // The home IS the brain singleton: createJoinSnapshot backs up brain.getDb() through
      // brain.createConsistentSnapshot, so this is the one initDb() call site for this fixture.
      const home = cloneDb(dir, { name: 'home.db' });
      setIdentity(home, INST_HUB);
      clearReplicated(home);
      insertMemory(home, 'h-skill', { source: SKILL, sourceId: 'skill_ref:claude:only-on-hub' });
      insertMemory(home, 'h-imessage', { source: 'imessage', sourceId: 'guid-1' });
      insertKnowledge(home, 'h-kn');
      insertEntity(home, 'h-ent');
      seededClocks(home); // createJoinSnapshot refuses a home whose seed walk is unfinished

      const snapshot = await join.createJoinSnapshot({ db: home, brainDir: dir });
      brain.closeDb(true);

      const memberPath = path.join(dir, 'member.db');
      fs.copyFileSync(templatePath, memberPath);
      const member = new Database(memberPath);
      member.pragma('foreign_keys = ON');
      setIdentity(member, INST_MEMBER);
      clearReplicated(member);
      open.push(member);

      const inbox = path.join(dir, 'sync-inbox');
      fs.mkdirSync(inbox, { recursive: true });
      const copy = path.join(inbox, `join-${snapshot.joinId}.db`);
      fs.copyFileSync(snapshot.path, copy);
      join.startJoinImport(member, {
        joinId: snapshot.joinId, path: copy, sha256: snapshot.sha256,
        homeInstanceId: INST_HUB, brainDir: dir, dataDir: dir,
      });
      let status = join.joinStatus(member);
      let steps = 0;
      while (!['done', 'failed', 'none'].includes(status.state) && steps < 1000) {
        await join.joinImportStep(member, { limit: 40 });
        status = join.joinStatus(member);
        steps += 1;
      }
      assert.equal(status.state, 'done', `the join must finish (steps=${steps})`);

      assert.equal(member.prepare('SELECT count(*) AS c FROM memories WHERE source = ?').get(SKILL).c, 0,
        'no host-local memory is imported');
      assert.equal(member.prepare("SELECT count(*) AS c FROM brain_row_clock WHERE table_name = 'memories' AND row_id = 'h-skill'").get().c, 0,
        'and none of its clock rows are copied');
      assert.equal(memoryExists(member, 'h-imessage'), true, 'other memories import as before');
      assert.equal(member.prepare("SELECT count(*) AS c FROM brain_row_clock WHERE table_name = 'memories' AND row_id = 'h-imessage'").get().c, 1,
        'and their clock rows come with them');
      assert.equal(Boolean(member.prepare('SELECT 1 FROM knowledge WHERE id = ?').get('h-kn')), true);
      assert.equal(Boolean(member.prepare('SELECT 1 FROM entities WHERE id = ?').get('h-ent')), true);
    } finally {
      try { brain.closeDb(true); } catch { /* expected: best-effort teardown */ }
      await settle();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('brain sync host-local memories — the boot step installs the new triggers', () => {
  function tmpDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  }

  function triggerSql(d, name) {
    return String(d.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name)?.sql || '');
  }

  function schemaDump(d) {
    return d.prepare('SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name').all()
      .map((row) => ({ ...row, sql: String(row.sql).replace(/\s+/g, ' ').trim() }));
  }

  it('a pre-existing memories trigger is replaced, and a second boot changes nothing', () => {
    const dir = tmpDir('memda-brain-host-local-boot-');
    try {
      cloneDb(dir);
      const d = brain.getDb();
      // Model a pre-existing v2 brain: the memories triggers exist with the v2 body but the OLD WHEN.
      for (const suffix of ['ai', 'au', 'ad']) d.exec(`DROP TRIGGER brain_outbox_memories_${suffix}`);
      d.exec(`CREATE TRIGGER brain_outbox_memories_ai AFTER INSERT ON memories
        WHEN NOT EXISTS (SELECT 1 FROM pragma_table_list WHERE name = 'brain_sync_applying')
        BEGIN INSERT INTO brain_local_seq (id, next_seq) VALUES (1, 1) ON CONFLICT(id) DO UPDATE SET next_seq = next_seq + 1; END`);
      assert.doesNotMatch(triggerSql(d, 'brain_outbox_memories_ai'), /source NOT IN/);

      assert.doesNotThrow(() => applyBrainSyncSchemaV3(d));
      assert.match(triggerSql(d, 'brain_outbox_memories_ai'), /NEW\.source NOT IN \('skill_reference'\)/,
        'the boot step must install the host-local exclusion');
      assert.match(triggerSql(d, 'brain_outbox_memories_ad'), /OLD\.source NOT IN \('skill_reference'\)/);

      const afterFirst = schemaDump(d);
      assert.doesNotThrow(() => applyBrainSyncSchemaV3(d), 'a second boot must not throw');
      assert.deepEqual(schemaDump(d), afterFirst, 'the schema must be byte-identical after a re-run');
    } finally {
      try { brain.closeDb(true); } catch { /* expected: best-effort teardown */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a fresh brain already carries the exclusion and its insert stamps no clock', () => {
    const dir = tmpDir('memda-brain-host-local-fresh-');
    try {
      cloneDb(dir);
      const d = brain.getDb();
      assert.match(triggerSql(d, 'brain_outbox_memories_ai'), /NEW\.source NOT IN \('skill_reference'\)/);
      d.prepare(`INSERT INTO memories (id, source, source_id, memory_type, content, timestamp)
        VALUES ('fresh-skill', ?, NULL, 'fact', 'c', ?)`).run(SKILL, SEEN);
      assert.equal(memoryClockCount(d), 0);
      assert.equal(localSeq(d), 0);
    } finally {
      try { brain.closeDb(true); } catch { /* expected: best-effort teardown */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

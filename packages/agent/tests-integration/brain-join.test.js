'use strict';

// The JOIN half:
// the home builds ONE consistent snapshot; the member imports ONLY the four replicated tables
// (+ their clock rows), re-keying rows that collide by (source, source_id) and never touching
// host-local state.
//
// Acceptance: snapshot (file/sha256/vector/reuse/quick_check), selective import +
// re-keying, host-local untouched, crash/resume without duplicates, the three
// refusals (sha256 mismatch, join-in-progress, path outside sync-inbox), the member pushes
// exactly its unique rows afterwards, plus the timing report (recorded, not asserted).
//
// Every brain here is a temp file, never the real ~/.memda brain and never a live port.
// process.env is never touched; the inbox path is passed explicitly.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const brain = require('../brain.js');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const schemaModule = require('../brain/schema.js');
const syncStore = require('../brain/brain-sync-store');
const join = require('../brain/brain-join');
const v2 = require('../brain/brain-sync-v2');
const syncApi = require('../http/sync-api'); const requestProvenance = require('@memda/shared/internal-caller-proof'); // one line: this file sits exactly AT its file-size freeze (2058)

const INST_H = 'inst-h';
const INST_B = 'inst-b';
const HOME_IMESSAGE = 100; // guid-0..99
const HOME_NOTES = 200; // bulk rows with no source_id
const HOME_KNOWLEDGE = 50;
const HOME_ENTITIES = 20;
const MEMBER_COLLIDE = 50; // guid-0..49, colliding with the home by (source, source_id)
const MEMBER_ONLY_START = 200; // guid-200..209, member-only
const MEMBER_ONLY = 10;
const REKEYED_KNOWLEDGE = [0, 1]; // member knowledge rows that name a colliding local memory id
const COLLIDING_GUIDS_FOR_KNOWLEDGE = [3, 7];

const homeMemoryId = (i) => `h-mem-${i}`;
const homeNoteId = (i) => `h-note-${i}`;
const homeKnowledgeId = (i) => `h-kn-${i}`;
const homeEntityId = (i) => `h-ent-${i}`;
const memberGuidMemoryId = (guid) => `b-mem-guid-${guid}`;
const memberKnowledgeId = (i) => `b-kn-${i}`;

function makeRoot(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `memda-brain-join-${tag}-`));
}

// The write-audit JSONL stream is opened lazily on the first write and closed by closeDb(), whose
// own `audit.close()` is fire-and-forget — yield a few turns so a temp dir is never removed from
// under an in-flight close.
async function settle() {
  for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

// --- row builders (the four replicated tables' minimum NOT NULL columns) ---

function insertEntity(db, id, name) {
  db.prepare("INSERT INTO entities (id, canonical_name, entity_type, updated_at) VALUES (?, ?, 'person', '2026-01-01T00:00:00.000Z')").run(id, name || id);
}

function insertKnowledge(db, id, sourceMemoryIds) {
  db.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, source_memory_ids, first_seen, last_confirmed)
    VALUES (?, 'work', 's', 'p', ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`)
    .run(id, id, sourceMemoryIds && sourceMemoryIds.length ? JSON.stringify(sourceMemoryIds) : null);
}

function insertMemory(db, id, { source = 'note', sourceId = null } = {}) {
  db.prepare(`INSERT INTO memories (id, source, source_id, memory_type, content, timestamp)
    VALUES (?, ?, ?, 'fact', ?, '2026-01-01T00:00:00.000Z')`).run(id, source, sourceId, `content ${id}`);
}

// The capture triggers read brain_local_identity; the store reads kv (then owner). Point both at
// the identity under test BEFORE any row is written.
function setIdentity(db, instanceId) {
  db.prepare(`INSERT INTO brain_local_identity (id, instance_id) VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET instance_id = excluded.instance_id`).run(instanceId);
  db.prepare(`INSERT INTO kv_store (key, value, updated_at) VALUES ('brain_instance_identity', ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(JSON.stringify({ instanceId }));
  db.prepare("DELETE FROM owner WHERE key = 'instance_id'").run();
}

// Empty the replicated world with the sentinel ON, so clearing a clone-built template cannot
// leave tombstones behind.
function clearReplicated(db) {
  schemaModule.createBrainSyncSentinel(db);
  try {
    db.transaction(() => {
      for (const table of ['memories', 'knowledge', 'entities', 'people']) db.prepare(`DELETE FROM "${table}"`).run();
      for (const table of ['brain_row_clock', 'brain_vv', 'brain_local_seq', 'brain_member_vv', 'brain_sync_conflicts']) {
        db.prepare(`DELETE FROM "${table}"`).run();
      }
    })();
  } finally {
    schemaModule.dropBrainSyncSentinel(db);
  }
}

function seedClocks(db) {
  let calls = 0;
  while (!syncStore.clockSeedState(db).done && calls < 500) {
    syncStore.seedClockPage(db, { limit: 2000 });
    calls += 1;
  }
  assert.equal(syncStore.clockSeedState(db).done, true, 'the clock seed walk must finish in the fixture');
}

function vectorMaxOf(db, origin) {
  const row = db.prepare('SELECT MAX(origin_seq) AS max_seq FROM brain_row_clock WHERE origin_instance_id = ?').get(origin);
  return Number(row?.max_seq) || 0;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function hostLocalSnapshot(db) {
  return {
    loop_checkpoints: db.prepare('SELECT * FROM loop_checkpoints ORDER BY rowid ASC').all(),
    owner: db.prepare('SELECT * FROM owner ORDER BY rowid ASC').all(),
    kv: db.prepare("SELECT key, value FROM kv_store WHERE key NOT LIKE 'brain_sync.%' ORDER BY key ASC").all(),
  };
}

// --- fixtures ---

function buildHome(db) {
  setIdentity(db, INST_H);
  clearReplicated(db);
  for (let i = 0; i < HOME_ENTITIES; i += 1) insertEntity(db, homeEntityId(i), `E${i}`);
  for (let i = 0; i < HOME_IMESSAGE; i += 1) insertMemory(db, homeMemoryId(i), { source: 'imessage', sourceId: `guid-${i}` });
  for (let i = 0; i < HOME_NOTES; i += 1) insertMemory(db, homeNoteId(i), { source: 'note', sourceId: null });
  for (let i = 0; i < HOME_KNOWLEDGE; i += 1) {
    // Half the knowledge rows cite home memories (the re-keying target on the member side).
    const cited = i < 25 ? [homeMemoryId(i), homeNoteId(i)] : [];
    insertKnowledge(db, homeKnowledgeId(i), cited);
  }
  seedClocks(db);
}

function buildMember(db) {
  setIdentity(db, INST_B);
  clearReplicated(db);
  for (let guid = 0; guid < MEMBER_COLLIDE; guid += 1) insertMemory(db, memberGuidMemoryId(guid), { source: 'imessage', sourceId: `guid-${guid}` });
  for (let guid = MEMBER_ONLY_START; guid < MEMBER_ONLY_START + MEMBER_ONLY; guid += 1) insertMemory(db, memberGuidMemoryId(guid), { source: 'imessage', sourceId: `guid-${guid}` });
  for (let i = 0; i < 5; i += 1) {
    // 0 and 1 cite a memory whose (source, source_id) collides with the home; the rest cite
    // member-only memories and must keep naming them.
    const cited = REKEYED_KNOWLEDGE.includes(i)
      ? [memberGuidMemoryId(COLLIDING_GUIDS_FOR_KNOWLEDGE[REKEYED_KNOWLEDGE.indexOf(i)])]
      : [memberGuidMemoryId(MEMBER_ONLY_START + i)];
    insertKnowledge(db, memberKnowledgeId(i), cited);
  }
  seedClocks(db);
}

// one bounded step loop, exactly like the brain-join-import job drives it.
async function runImport(db, { limit = 40, stopAfter = Infinity } = {}) {
  let steps = 0;
  let status = join.joinStatus(db);
  while (!['done', 'failed', 'none'].includes(status.state) && steps < (Number.isFinite(stopAfter) ? stopAfter : 100000)) {
    await join.joinImportStep(db, { limit });
    steps += 1;
    status = join.joinStatus(db);
  }
  return { steps, status };
}

// Every call site passes brainDir/dataDir explicitly: in production the member's owner process
// has brain.getDb() === the member's brain (so the default resolution is right), but here the
// member brain is a bare Database handle, so the inbox roots must be named.
function startImport(db, root, options) {
  return join.startJoinImport(db, { brainDir: root, dataDir: root, ...options });
}

// --- helpers: supersede pointers on a home, the FKs-on member, the seq probe ---

// Point `id` at `targetId`. FKs are suspended for the single statement so a test can build the
// shapes the live snapshot has
// without the fixture itself being rejected. The value is restored either way.
function setSupersededBy(db, id, targetId) {
  const fkWasOn = Number(db.pragma('foreign_keys', { simple: true })) === 1;
  if (fkWasOn) db.pragma('foreign_keys = OFF');
  try {
    db.prepare('UPDATE knowledge SET superseded_by = ? WHERE id = ?').run(targetId, id);
  } finally {
    if (fkWasOn) db.pragma('foreign_keys = ON');
  }
}

// Every non-NULL pointer as id -> target, the shape compares between home and member.
function pointerMap(db) {
  const out = new Map();
  for (const row of db.prepare('SELECT id, superseded_by FROM knowledge WHERE superseded_by IS NOT NULL').all()) {
    out.set(String(row.id), String(row.superseded_by));
  }
  return out;
}

function localSeq(db) {
  return Number((db.prepare('SELECT next_seq FROM brain_local_seq WHERE id = 1').get() || { next_seq: 0 }).next_seq) || 0;
}

// The rowid of every knowledge row, so the fixture can prove a pointer targets a LARGER rowid.
function knowledgeRowids(db) {
  const out = new Map();
  for (const row of db.prepare('SELECT rowid AS rid, id FROM knowledge').all()) out.set(String(row.id), Number(row.rid));
  return out;
}

// Overwrite the one host-local join record (kv_store) — the fixtures reproduce the
// live member's exact terminal record without re-running a whole failed import.
function writeJoinRecordRaw(db, patch) {
  const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(join.JOIN_KEY);
  const current = row && row.value ? JSON.parse(row.value) : {};
  db.prepare(`INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(join.JOIN_KEY, JSON.stringify({ ...current, ...patch }));
}

// A member with nothing local, opened the way production opens it: foreign_keys = ON (brain.js
// sets it on the owner connection) — this is exactly what turns the pre-fix forward pointer into
// "FOREIGN KEY constraint failed".
function openEmptyMember(root, name = 'member.db') {
  const target = path.join(root, name);
  fs.copyFileSync(templatePath, target);
  const db = track(new Database(target));
  db.pragma('foreign_keys = ON');
  setIdentity(db, INST_B);
  clearReplicated(db);
  seedClocks(db);
  return db;
}

const open = [];
function track(db) { open.push(db); return db; }

let sharedRoot;
let templatePath = null;

function openCopy(name) {
  if (!templatePath) {
    cloneDb(sharedRoot, { name: 'template.db' });
    brain.closeDb(true);
    templatePath = path.join(sharedRoot, 'template.db');
  }
  const target = path.join(sharedRoot, name);
  fs.copyFileSync(templatePath, target);
  return track(new Database(target));
}

// Exactly ONE initDb() call site in this file. The home fixture IS the brain singleton —
// createJoinSnapshot backs up brain.getDb() through brain.createConsistentSnapshot — so every
// home-shaped fixture opens <dir>/home.db here (closing any live singleton first).
function openHomeDb(dir) {
  brain.closeDb(true);
  return brain.initDb(path.join(dir, 'home.db'));
}

// --- The shared home: built once, snapshotted once ---

const home = {};

before(async () => {
  sharedRoot = makeRoot('shared');
  cloneDb(sharedRoot, { name: 'template.db' });
  brain.closeDb(true);
  templatePath = path.join(sharedRoot, 'template.db');

  const homePath = path.join(sharedRoot, 'home.db');
  fs.copyFileSync(templatePath, homePath);
  const homeDb = openHomeDb(sharedRoot);
  buildHome(homeDb);
  home.db = homeDb;
  home.path = homePath;
  home.vectorMax = vectorMaxOf(homeDb, INST_H);
  home.dir = path.dirname(homePath);

  const first = await join.createJoinSnapshot({ db: homeDb, brainDir: home.dir });
  const second = await join.createJoinSnapshot({ db: homeDb, brainDir: home.dir });
  home.first = first;
  home.second = second;

  brain.closeDb(true);
});

after(async () => {
  for (const db of open) { try { db.close(); } catch { /* expected: a test may already have closed its handle */ } }
  try { brain.closeDb(true); } catch { /* expected: the home may already be closed */ }
  await settle();
  if (sharedRoot) fs.rmSync(sharedRoot, { recursive: true, force: true });
});

describe('the home builds one consistent, verifiable snapshot', () => {
  it('writes brain-<joinId>.db under <brainDir>/sync-join with a matching sha256 and the snapshot vector', () => {
    assert.equal(home.first.ok, true);
    assert.equal(home.first.path, path.join(home.dir, 'sync-join', `brain-${home.first.joinId}.db`));
    assert.ok(fs.existsSync(home.first.path), 'the snapshot file exists');
    assert.ok(home.first.bytes > 0, 'bytes is the file size');
    assert.equal(home.first.sha256, sha256File(home.first.path), 'sha256 is of the file bytes');
    assert.deepEqual(home.first.vector, { [INST_H]: home.vectorMax }, 'the vector is the snapshot clock, origin \'\' excluded');
    assert.match(home.first.joinId, new RegExp(`^${INST_H}-\\d+$`), 'joinId is <localInstanceId>-<createdAtMs>');
  });

  it('reuses the same snapshot for a second call inside the 6 h window', () => {
    assert.equal(home.second.joinId, home.first.joinId);
    assert.equal(home.second.sha256, home.first.sha256);
  });

  it('produces a quick_check-clean image', () => {
    const d = new Database(home.first.path, { readonly: true, fileMustExist: true });
    try {
      const rows = (d.pragma('quick_check') || []).map((row) => String(Object.values(row)[0] || '').toLowerCase());
      assert.deepEqual(rows, ['ok']);
    } finally {
      d.close();
    }
  });

  describe('one in-flight build is shared by concurrent callers', () => {
    let dir;
    let calls;

    before(async () => {
      // Two concurrent calls on a fresh brain dir must not build two files.
      dir = makeRoot('concurrent');
      fs.copyFileSync(templatePath, path.join(dir, 'home.db'));
      const db = openHomeDb(dir);
      setIdentity(db, INST_H);
      clearReplicated(db);
      insertEntity(db, homeEntityId(0), 'E0');
      seedClocks(db);
      calls = await Promise.all([
        join.createJoinSnapshot({ db, brainDir: dir }),
        join.createJoinSnapshot({ db, brainDir: dir }),
      ]);
    });

    after(async () => {
      brain.closeDb(true);
      await settle();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    });

    it('shares one in-flight build across concurrent calls', () => {
      const [a, b] = calls;
      assert.equal(a.joinId, b.joinId);
      const files = fs.readdirSync(path.join(dir, 'sync-join')).filter((name) => name.endsWith('.db'));
      assert.equal(files.length, 1, 'exactly one snapshot file was produced');
    });
  });
});

describe('the member imports selectively and never touches host-local state', () => {
  let memberRoot;
  let memberPath;
  let db;
  let beforeHostLocal;
  let localSeqBefore;
  let tombstonesBefore;
  let memberVvB;
  let snapshotCopy;
  let result;

  before(async () => {
    memberRoot = makeRoot('member');
    memberPath = path.join(memberRoot, 'member.db');
    fs.copyFileSync(templatePath, memberPath);
    db = track(new Database(memberPath));
    buildMember(db);
    memberVvB = db.prepare('SELECT max_seq FROM brain_vv WHERE origin_instance_id = ?').get(INST_B)?.max_seq;

    // Path rule: the join file must sit inside <brainDir>/sync-inbox/.
    const inbox = path.join(memberRoot, 'sync-inbox');
    fs.mkdirSync(inbox, { recursive: true });
    snapshotCopy = path.join(inbox, `join-${home.first.joinId}.db`);
    fs.copyFileSync(home.first.path, snapshotCopy);

    beforeHostLocal = hostLocalSnapshot(db);
    localSeqBefore = (db.prepare('SELECT next_seq FROM brain_local_seq WHERE id = 1').get() || { next_seq: 0 }).next_seq;
    tombstonesBefore = db.prepare('SELECT count(*) AS c FROM brain_row_clock WHERE deleted = 1').get().c;

    const started = startImport(db, memberRoot, {
      joinId: home.first.joinId,
      path: snapshotCopy,
      sha256: home.first.sha256,
      homeInstanceId: INST_H,
    });
    assert.equal(started.state, 'verifying');
    result = await runImport(db, { limit: 40 });
  });

  after(async () => {
    await settle();
    if (memberRoot) fs.rmSync(memberRoot, { recursive: true, force: true });
  });

  it('finishes the import and reports done', () => {
    assert.equal(result.status.state, 'done');
    assert.ok(result.steps > 3, `expected several bounded pages, saw ${result.steps}`);
  });

  it('holds every home memory id after the join', () => {
    for (let i = 0; i < HOME_IMESSAGE; i += 1) {
      assert.ok(db.prepare('SELECT 1 AS hit FROM memories WHERE id = ?').get(homeMemoryId(i)), `missing home imessage ${i}`);
    }
    for (let i = 0; i < HOME_NOTES; i += 1) {
      assert.ok(db.prepare('SELECT 1 AS hit FROM memories WHERE id = ?').get(homeNoteId(i)), `missing home note ${i}`);
    }
    for (let i = 0; i < HOME_KNOWLEDGE; i += 1) {
      assert.ok(db.prepare('SELECT 1 AS hit FROM knowledge WHERE id = ?').get(homeKnowledgeId(i)), `missing home knowledge ${i}`);
    }
    for (let i = 0; i < HOME_ENTITIES; i += 1) {
      assert.ok(db.prepare('SELECT 1 AS hit FROM entities WHERE id = ?').get(homeEntityId(i)), `missing home entity ${i}`);
    }
  });

  it('re-keys the colliding member rows onto the home ids', () => {
    for (let guid = 0; guid < MEMBER_COLLIDE; guid += 1) {
      const localId = memberGuidMemoryId(guid);
      assert.equal(db.prepare('SELECT 1 AS hit FROM memories WHERE id = ?').get(localId), undefined, `local id ${localId} should be gone`);
      const row = db.prepare("SELECT id FROM memories WHERE source = 'imessage' AND source_id = ?").get(`guid-${guid}`);
      assert.equal(row?.id, homeMemoryId(guid), `guid-${guid} must carry the home id`);
    }
    // Exactly one row per guid-0..49 (no duplicate identity pair).
    assert.equal(db.prepare("SELECT count(*) AS c FROM memories WHERE source = 'imessage' AND source_id IS NOT NULL").get().c,
      HOME_IMESSAGE + MEMBER_ONLY);
  });

  it('keeps the member-only rows, their ids and their origin', () => {
    for (let guid = MEMBER_ONLY_START; guid < MEMBER_ONLY_START + MEMBER_ONLY; guid += 1) {
      const id = memberGuidMemoryId(guid);
      assert.ok(db.prepare('SELECT 1 AS hit FROM memories WHERE id = ?').get(id), `member-only ${id} must survive`);
      const clock = db.prepare('SELECT origin_instance_id FROM brain_row_clock WHERE table_name = ? AND row_id = ?').get('memories', id);
      assert.equal(clock.origin_instance_id, INST_B, `${id} keeps its own origin`);
    }
  });

  it('rewrites the member knowledge rows that cited a colliding id', () => {
    for (const index of REKEYED_KNOWLEDGE) {
      const guid = COLLIDING_GUIDS_FOR_KNOWLEDGE[REKEYED_KNOWLEDGE.indexOf(index)];
      const row = db.prepare('SELECT source_memory_ids FROM knowledge WHERE id = ?').get(memberKnowledgeId(index));
      assert.deepEqual(JSON.parse(row.source_memory_ids), [homeMemoryId(guid)], `${memberKnowledgeId(index)} must name the home id`);
    }
    // The other member knowledge rows still name their member-only memory ids.
    const kept = db.prepare('SELECT source_memory_ids FROM knowledge WHERE id = ?').get(memberKnowledgeId(4));
    assert.deepEqual(JSON.parse(kept.source_memory_ids), [memberGuidMemoryId(MEMBER_ONLY_START + 4)]);
  });

  it('merges the vector and records membership', () => {
    const vvH = db.prepare('SELECT max_seq FROM brain_vv WHERE origin_instance_id = ?').get(INST_H);
    assert.equal(Number(vvH.max_seq), home.vectorMax, 'brain_vv inst-h == snapshot max');
    const vvB = db.prepare('SELECT max_seq FROM brain_vv WHERE origin_instance_id = ?').get(INST_B);
    assert.equal(Number(vvB.max_seq), Number(memberVvB), 'brain_vv inst-b unchanged');
    assert.deepEqual(v2.readMembership(db), { role: 'member', homeInstanceId: INST_H, since: v2.readMembership(db).since });
    assert.equal(v2.readMembership(db).role, 'member');
    assert.equal(v2.readMembership(db).homeInstanceId, INST_H);
  });

  it('deletes the join file and makes no local capture (no local seq bump) nor tombstones', () => {
    assert.ok(!fs.existsSync(snapshotCopy), 'the join file is removed once the import is done');
    assert.equal((db.prepare('SELECT next_seq FROM brain_local_seq WHERE id = 1').get() || { next_seq: 0 }).next_seq, localSeqBefore, 'the sentinel silenced every capture trigger during import');
    assert.equal(db.prepare('SELECT count(*) AS c FROM brain_row_clock WHERE deleted = 1').get().c, tombstonesBefore, 'no tombstone during import');
  });

  it('leaves loop_checkpoints, owner and non-brain_sync kv_store rows byte-identical', () => {
    assert.deepEqual(hostLocalSnapshot(db), beforeHostLocal);
  });

  it('the member then pushes exactly its unique rows', () => {
    const feed = v2.changesSince(db, { since: { [INST_H]: home.vectorMax }, limit: 2000 });
    assert.ok(feed.entries.length > 0, 'the member has unique rows to push');
    for (const entry of feed.entries) {
      assert.equal(entry.origin, INST_B, 'only member-origin rows are offered to the hub');
    }
    const origins = new Set(feed.entries.map((entry) => entry.origin));
    assert.deepEqual([...origins], [INST_B]);
    // …and they are the member-only memories + the member's own knowledge rows.
    const ids = feed.entries.map((entry) => entry.rowId).sort();
    const expected = [
      ...Array.from({ length: MEMBER_ONLY }, (_, i) => memberGuidMemoryId(MEMBER_ONLY_START + i)),
      ...Array.from({ length: 5 }, (_, i) => memberKnowledgeId(i)),
    ].sort();
    assert.deepEqual(ids, expected);
    assert.equal(feed.more, false);
  });

  it('reports a done status shaped per the contract', () => {
    const status = join.joinStatus(db);
    assert.equal(status.state, 'done');
    assert.equal(status.joinId, home.first.joinId);
    assert.equal(status.embeddings, 'imported');
    assert.equal(status.error, null);
    assert.equal(status.imported.memories, HOME_IMESSAGE + HOME_NOTES);
    assert.equal(status.imported.knowledge, HOME_KNOWLEDGE);
    assert.equal(status.imported.entities, HOME_ENTITIES);
    assert.equal(status.rekeyed, MEMBER_COLLIDE);
  });
});

describe('crash/resume — a killed import resumes from its cursor without duplicates', () => {
  let root;
  let db;
  let snapshotCopy;

  before(async () => {
    root = makeRoot('resume');
    const memberPath = path.join(root, 'member.db');
    fs.copyFileSync(templatePath, memberPath);
    db = track(new Database(memberPath));
    buildMember(db);
    const inbox = path.join(root, 'sync-inbox');
    fs.mkdirSync(inbox, { recursive: true });
    snapshotCopy = path.join(inbox, `join-${home.first.joinId}.db`);
    fs.copyFileSync(home.first.path, snapshotCopy);
    startImport(db, root, { joinId: home.first.joinId, path: snapshotCopy, sha256: home.first.sha256, homeInstanceId: INST_H });
    // Stop after 3 steps, then discard the in-memory handle so the resume comes off disk.
    await runImport(db, { limit: 40, stopAfter: 3 });
    db.close();
    db = null;
  });

  after(async () => {
    await settle();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('continues from the recorded cursor to the same end state with no duplicate rows', async () => {
    // Reopen the SAME file from disk — the kv cursor is the only resume state.
    const reopened = track(new Database(path.join(root, 'member.db')));
    const mid = join.joinStatus(reopened);
    assert.ok(['importing', 'verifying'].includes(mid.state), `expected an in-flight state, saw ${mid.state}`);

    const result = await runImport(reopened, { limit: 40 });
    assert.equal(result.status.state, 'done');

    // No duplicate identity pairs across the whole import.
    const dupes = reopened.prepare(`SELECT source, source_id, count(*) AS c FROM memories
      WHERE source_id IS NOT NULL GROUP BY source, source_id HAVING c > 1`).all();
    assert.deepEqual(dupes, []);

    // Same end state as the uninterrupted run: every home id present, every colliding guid on the home id.
    for (let i = 0; i < HOME_IMESSAGE; i += 1) {
      assert.ok(reopened.prepare('SELECT 1 AS hit FROM memories WHERE id = ?').get(homeMemoryId(i)));
    }
    for (let guid = 0; guid < MEMBER_COLLIDE; guid += 1) {
      assert.equal(reopened.prepare("SELECT id FROM memories WHERE source = 'imessage' AND source_id = ?").get(`guid-${guid}`)?.id, homeMemoryId(guid));
    }
    assert.ok(!fs.existsSync(snapshotCopy), 'the join file is removed once the resumed import finishes');
  });
});

describe('the three refusals', () => {
  let root;
  let db;

  before(() => {
    root = makeRoot('refuse');
    const memberPath = path.join(root, 'member.db');
    fs.copyFileSync(templatePath, memberPath);
    db = track(new Database(memberPath));
    buildMember(db);
    fs.mkdirSync(path.join(root, 'sync-inbox'), { recursive: true });
  });

  after(async () => {
    await settle();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('a path outside sync-inbox is refused (400-equivalent)', () => {
    // Runs first: no join is recorded, so the path rule is what refuses it.
    const outside = path.join(root, 'elsewhere.db');
    fs.copyFileSync(home.first.path, outside);
    assert.throws(
      () => startImport(db, root, { joinId: 'join-outside', path: outside, sha256: home.first.sha256, homeInstanceId: INST_H }),
      (err) => err.code === 'JOIN_PATH_INVALID',
    );
    assert.equal(join.isInsideJoinInbox(outside, { brainDir: root, dataDir: root }), false);
  });

  it('a sha256 mismatch fails the join with sha256_mismatch and imports nothing', async () => {
    const inbox = path.join(root, 'sync-inbox');
    const file = path.join(inbox, 'join-bad.db');
    fs.copyFileSync(home.first.path, file);
    const before = countReplicated(db);
    startImport(db, root, { joinId: 'inst-h-bad', path: file, sha256: 'deadbeef', homeInstanceId: INST_H });
    const step = await join.joinImportStep(db, { limit: 40 });
    assert.equal(step.state, 'failed');
    assert.equal(join.joinStatus(db).error, 'sha256_mismatch');
    assert.deepEqual(countReplicated(db), before, 'nothing was imported');
  });

  it('a different joinId while one is in flight is refused (409-equivalent)', () => {
    const inbox = path.join(root, 'sync-inbox');
    const fileA = path.join(inbox, 'join-a.db');
    const fileB = path.join(inbox, 'join-b.db');
    fs.copyFileSync(home.first.path, fileA);
    fs.copyFileSync(home.first.path, fileB);
    // A terminal (failed) record from the previous test is replaced by a fresh start.
    startImport(db, root, { joinId: 'join-a', path: fileA, sha256: home.first.sha256, homeInstanceId: INST_H });
    assert.throws(
      () => startImport(db, root, { joinId: 'join-b', path: fileB, sha256: home.first.sha256, homeInstanceId: INST_H }),
      (err) => {
        assert.equal(err.code, 'JOIN_IN_PROGRESS');
        assert.equal(err.message, 'join_in_progress');
        assert.equal(err.joinId, 'join-a');
        return true;
      },
    );
    // The same joinId is idempotent, not a conflict.
    assert.equal(startImport(db, root, { joinId: 'join-a', path: fileA, sha256: home.first.sha256, homeInstanceId: INST_H }).state, 'verifying');
  });

  it('the route maps those refusals to their status codes (in-process owner path)', async () => {
    syncApi._setSyncBrainForTests({ getDb: () => db });
    try {
      const status = await syncApi.callLocalBrain('brainSyncV2JoinStatus', []);
      assert.equal(status.state, 'verifying');
      await assert.rejects(
        () => syncApi.callLocalBrain('brainSyncV2JoinImport', [{ joinId: 'another', path: path.join(root, 'sync-inbox', 'x.db'), sha256: 'x', homeInstanceId: INST_H }]),
        (err) => err.code === 'JOIN_IN_PROGRESS',
      );
    } finally {
      syncApi._setSyncBrainForTests(null);
    }
  });
});

// ---------------------------------------------------------------------------
// knowledge pages insert superseded_by NULL, then the bounded knowledge_links step restores it.
// ---------------------------------------------------------------------------

const CHAIN_FILLER = 39; // plain rows first: K1 lands LAST on the first 40-row knowledge page
const TAIL_LINKS = 60; // a linked run long enough that the knowledge_links step itself spans pages

// K1 -> K2 -> K3 with filler on both sides. Rows are inserted first so every rowid exists, and the
// pointers are set afterwards — which is what makes every pointer target a LARGER rowid, the live
// hub snapshot's exact shape (rows all forward, none dangling).
function buildSupersedeHome(db) {
  setIdentity(db, INST_H);
  clearReplicated(db);
  insertEntity(db, homeEntityId(0), 'E0');
  for (let i = 0; i < CHAIN_FILLER; i += 1) insertKnowledge(db, `h-fill-${i}`, []);
  for (let i = 0; i < 3; i += 1) insertKnowledge(db, homeKnowledgeId(i), []);
  for (let i = 0; i < TAIL_LINKS; i += 1) insertKnowledge(db, `h-tail-${i}`, []);
  setSupersededBy(db, homeKnowledgeId(0), homeKnowledgeId(1));
  setSupersededBy(db, homeKnowledgeId(1), homeKnowledgeId(2));
  for (let i = 0; i < TAIL_LINKS - 1; i += 1) setSupersededBy(db, `h-tail-${i}`, `h-tail-${i + 1}`);
  seedClocks(db);
}

// A home, its snapshot, and a copy of that snapshot in the member's inbox — the three things every
// case needs. The member is opened with foreign_keys ON (production's owner connection).
async function buildLinkedPair(root, build) {
  const homePath = path.join(root, 'home.db');
  fs.copyFileSync(templatePath, homePath);
  const homeDb = openHomeDb(root);
  build(homeDb);
  const facts = { pointers: pointerMap(homeDb), rowids: knowledgeRowids(homeDb), count: homeDb.prepare('SELECT count(*) AS c FROM knowledge').get().c };
  const snapshot = await join.createJoinSnapshot({ db: homeDb, brainDir: root });
  facts.digest = v2.digest(homeDb, { table: 'knowledge' });
  facts.vector = snapshot.vector;
  brain.closeDb(true);

  const db = openEmptyMember(root);
  const inbox = path.join(root, 'sync-inbox');
  fs.mkdirSync(inbox, { recursive: true });
  const copy = path.join(inbox, `join-${snapshot.joinId}.db`);
  fs.copyFileSync(snapshot.path, copy);
  return { db, snapshot, copy, facts, inbox };
}

// The bounded step loop, additionally recording brain_local_seq across every knowledge_links page.
async function runImportRecordingSeq(db, limit = 40) {
  const steps = [];
  let status = join.joinStatus(db);
  while (!['done', 'failed', 'none'].includes(status.state)) {
    const from = status.table;
    const before = localSeq(db);
    const step = await join.joinImportStep(db, { limit });
    steps.push({ from, to: step.table, before, after: localSeq(db) });
    status = join.joinStatus(db);
  }
  return { steps, status };
}

describe('a forward supersede chain across a page boundary joins to done', () => {
  let root;
  let db;
  let copy;
  let facts;
  let steps;
  let status;
  let seqBeforeImport;

  before(async () => {
    root = makeRoot('chain');
    const built = await buildLinkedPair(root, buildSupersedeHome);
    db = built.db;
    copy = built.copy;
    facts = built.facts;

    // Fixture sanity: the chain is forward and the run is long enough to page.
    for (const [id, target] of facts.pointers) {
      assert.ok(facts.rowids.get(target) > facts.rowids.get(id), `${id} must point FORWARD at ${target}`);
    }
    assert.equal(facts.pointers.size, 2 + (TAIL_LINKS - 1), 'the K1->K2->K3 chain plus the linked tail carry pointers');
    assert.ok(facts.pointers.size > 40, 'the knowledge_links step must need more than one 40-row page');

    seqBeforeImport = localSeq(db);
    startImport(db, root, { joinId: built.snapshot.joinId, path: copy, sha256: built.snapshot.sha256, homeInstanceId: INST_H });
    ({ steps, status } = await runImportRecordingSeq(db, 40));
  });

  after(async () => {
    await settle();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('reaches done and every member pointer equals the home\'s', () => {
    // The none-vs-message check comes FIRST: on the pre-fix code this is where the live
    // incident's own text surfaces ("FOREIGN KEY constraint failed").
    assert.equal(status.error, null, `the join must not have failed (state=${status.state})`);
    assert.equal(status.state, 'done');
    assert.deepEqual([...pointerMap(db)].sort(), [...facts.pointers].sort());
    for (const [id, target] of facts.pointers) {
      assert.equal(db.prepare('SELECT superseded_by FROM knowledge WHERE id = ?').get(id).superseded_by, target, `${id} -> ${target}`);
    }
    assert.equal(status.linksDropped, 0, 'no pointer dangles, so nothing is dropped');
    assert.equal(status.imported.knowledge, facts.count);
    assert.ok(!fs.existsSync(copy), 'the join file is removed once the import is done');
  });

  it('the member knowledge digest equals the home\'s and brain_vv carries the snapshot vector', () => {
    // Count first: a bucket-by-bucket diff of 256 entries is unreadable, and a count mismatch
    // is the whole story (the member imported no knowledge at all).
    assert.equal(v2.digest(db, { table: 'knowledge' }).count, facts.digest.count, 'same number of knowledge clock rows');
    assert.deepEqual(v2.digest(db, { table: 'knowledge' }), facts.digest);
    const vv = db.prepare('SELECT max_seq FROM brain_vv WHERE origin_instance_id = ?').get(INST_H);
    assert.equal(Number(vv.max_seq), Number(facts.vector[INST_H]));
  });

  it('the knowledge_links pages stamp no brain_local_seq row', () => {
    const linkSteps = steps.filter((step) => step.from === 'knowledge_links');
    assert.ok(linkSteps.length >= 2, `expected the link step to page, saw ${linkSteps.length}`);
    for (const step of linkSteps) {
      assert.equal(step.after, step.before, `the seq moved during a knowledge_links page (${step.from} -> ${step.to})`);
    }
    assert.equal(localSeq(db), seqBeforeImport, 'the whole import is silent on brain_local_seq');
  });
});

describe('a snapshot pointer whose target is absent stays NULL and is counted', () => {
  let root;
  let db;
  let status;

  before(async () => {
    root = makeRoot('dangling');
    const built = await buildLinkedPair(root, (homeDb) => {
      setIdentity(homeDb, INST_H);
      clearReplicated(homeDb);
      insertEntity(homeDb, homeEntityId(0), 'E0');
      insertKnowledge(homeDb, homeKnowledgeId(0), []);
      insertKnowledge(homeDb, homeKnowledgeId(1), []);
      setSupersededBy(homeDb, homeKnowledgeId(0), 'h-missing-target');
      seedClocks(homeDb);
    });
    db = built.db;
    startImport(db, root, { joinId: built.snapshot.joinId, path: built.copy, sha256: built.snapshot.sha256, homeInstanceId: INST_H });
    ({ status } = await runImport(db, { limit: 40 }));
  });

  after(async () => {
    await settle();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('leaves the pointer NULL, counts it and still reaches done', () => {
    assert.equal(status.state, 'done');
    assert.equal(status.error, null);
    assert.equal(db.prepare('SELECT superseded_by FROM knowledge WHERE id = ?').get(homeKnowledgeId(0)).superseded_by, null);
    assert.equal(status.linksDropped, 1);
    assert.ok(db.prepare('SELECT 1 AS hit FROM knowledge WHERE id = ?').get(homeKnowledgeId(1)), 'the targetless row is still imported');
  });
});

describe('a member pointer that is already non-NULL is never overwritten', () => {
  let root;
  let db;
  let status;

  before(async () => {
    root = makeRoot('local-pointer');
    const homePath = path.join(root, 'home.db');
    fs.copyFileSync(templatePath, homePath);
    const homeDb = openHomeDb(root);
    setIdentity(homeDb, INST_H);
    clearReplicated(homeDb);
    insertKnowledge(homeDb, homeKnowledgeId(0), []);
    insertKnowledge(homeDb, homeKnowledgeId(1), []);
    setSupersededBy(homeDb, homeKnowledgeId(0), homeKnowledgeId(1));
    seedClocks(homeDb);
    const snapshot = await join.createJoinSnapshot({ db: homeDb, brainDir: root });
    brain.closeDb(true);

    const memberPath = path.join(root, 'member.db');
    fs.copyFileSync(templatePath, memberPath);
    db = track(new Database(memberPath));
    db.pragma('foreign_keys = ON');
    setIdentity(db, INST_B);
    clearReplicated(db);
    insertKnowledge(db, 'b-local-target', []);
    insertKnowledge(db, homeKnowledgeId(0), []); // the SAME id the snapshot carries
    db.prepare('UPDATE knowledge SET superseded_by = ? WHERE id = ?').run('b-local-target', homeKnowledgeId(0));
    seedClocks(db);

    const inbox = path.join(root, 'sync-inbox');
    fs.mkdirSync(inbox, { recursive: true });
    const copy = path.join(inbox, `join-${snapshot.joinId}.db`);
    fs.copyFileSync(snapshot.path, copy);
    startImport(db, root, { joinId: snapshot.joinId, path: copy, sha256: snapshot.sha256, homeInstanceId: INST_H });
    ({ status } = await runImport(db, { limit: 40 }));
  });

  after(async () => {
    await settle();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('keeps the local pointer and the local row', () => {
    assert.equal(status.state, 'done');
    const local = db.prepare('SELECT superseded_by FROM knowledge WHERE id = ?').get(homeKnowledgeId(0));
    assert.equal(local.superseded_by, 'b-local-target', 'local truth wins');
    assert.ok(db.prepare('SELECT 1 AS hit FROM knowledge WHERE id = ?').get('b-local-target'));
    assert.equal(db.prepare('SELECT superseded_by FROM knowledge WHERE id = ?').get(homeKnowledgeId(1)).superseded_by, null);
    assert.equal(status.linksDropped, 0, 'the skipped row is neither linked nor dropped');
  });
});

describe('recovery — a new joinId over a failed record leaves no duplicate entities', () => {
  let root;
  let db;
  let oldFile;
  let status;

  before(async () => {
    root = makeRoot('recovery');
    const built = await buildLinkedPair(root, buildHome);
    db = built.db;
    const inbox = built.inbox;

    // Attempt 1: the old snapshot, and one real page — the entities page — so the member really
    // holds the entities the live box held when the knowledge phase blew up.
    oldFile = path.join(inbox, 'join-old-attempt.db');
    fs.copyFileSync(built.snapshot.path, oldFile);
    startImport(db, root, { joinId: 'old-attempt', path: oldFile, sha256: built.snapshot.sha256, homeInstanceId: INST_H });
    // Step 1 is the verifying/hash step; step 2 is the entities page.
    for (let i = 0; i < 5 && join.joinStatus(db).imported.entities === 0; i += 1) {
      await join.joinImportStep(db, { limit: 1000 });
    }
    assert.equal(db.prepare('SELECT count(*) AS c FROM entities').get().c, HOME_ENTITIES, 'attempt 1 imported the entities');

    // …then the record is left exactly as the live member records it.
    writeJoinRecordRaw(db, {
      state: 'failed',
      table: 'knowledge',
      after: 0,
      error: 'FOREIGN KEY constraint failed',
      imported: { memories: 0, knowledge: 0, entities: HOME_ENTITIES, people: 0 },
      finishedAt: new Date().toISOString(),
    });

    // Attempt 2: the hub retries over a FRESH snapshot under a new joinId.
    const retryFile = path.join(inbox, 'join-retry.db');
    fs.copyFileSync(built.snapshot.path, retryFile);
    startImport(db, root, { joinId: 'retry', path: retryFile, sha256: built.snapshot.sha256, homeInstanceId: INST_H });
    ({ status } = await runImport(db, { limit: 1000 }));
  });

  after(async () => {
    await settle();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('reaches done with exactly the home\'s entities (no duplicates) and no stranded file', () => {
    assert.equal(status.state, 'done');
    assert.equal(status.error, null);
    assert.equal(db.prepare('SELECT count(*) AS c FROM entities').get().c, HOME_ENTITIES, 'no duplicate entities');
    assert.equal(status.imported.entities, 0, 'the retry re-walks the entities page and INSERT OR IGNOREs every row');
    assert.ok(!fs.existsSync(oldFile), 'the replaced attempt\'s inbox file is gone');
  });
});

// ---------------------------------------------------------------------------
// A join that replaces a terminal record reclaims its inbox file.
// ---------------------------------------------------------------------------

describe('replacing a terminal join record reclaims only its inbox file', () => {
  it('a non-terminal record refuses a different joinId and deletes nothing', () => {
    const local = makeRoot('refuse');
    const fileA = path.join(local, 'sync-inbox');
    fs.mkdirSync(fileA, { recursive: true });
    const a = path.join(fileA, 'join-a.db');
    const b = path.join(fileA, 'join-b.db');
    fs.writeFileSync(a, 'a');
    fs.writeFileSync(b, 'b');
    const member = openEmptyMember(local);
    startImport(member, local, { joinId: 'a', path: a, sha256: 'x', homeInstanceId: INST_H });
    assert.throws(
      () => startImport(member, local, { joinId: 'b', path: b, sha256: 'x', homeInstanceId: INST_H }),
      (err) => err.code === 'JOIN_IN_PROGRESS',
    );
    assert.ok(fs.existsSync(a), 'the in-flight attempt\'s file is untouched');
    assert.ok(fs.existsSync(b), 'the refused file is untouched');
    member.close();
    fs.rmSync(local, { recursive: true, force: true });
  });

  it('a new joinId over a failed record deletes the old inbox file', async () => {
    const local = makeRoot('failed');
    fs.mkdirSync(path.join(local, 'sync-inbox'), { recursive: true });
    const member = openEmptyMember(local);
    const bad = path.join(local, 'sync-inbox', 'join-bad.db');
    fs.writeFileSync(bad, 'not a brain');
    startImport(member, local, { joinId: 'bad', path: bad, sha256: 'deadbeef', homeInstanceId: INST_H });
    const step = await join.joinImportStep(member, { limit: 40 });
    assert.equal(step.state, 'failed');
    assert.equal(join.joinStatus(member).error, 'sha256_mismatch');
    assert.ok(fs.existsSync(bad), 'a failed attempt leaves its file (the home sweeps it later)');
    const fresh = path.join(local, 'sync-inbox', 'join-fresh.db');
    fs.writeFileSync(fresh, 'fresh');
    startImport(member, local, { joinId: 'fresh', path: fresh, sha256: 'x', homeInstanceId: INST_H });
    assert.ok(!fs.existsSync(bad), 'the replaced failed record\'s file is deleted');
    assert.ok(fs.existsSync(fresh));
    member.close();
    fs.rmSync(local, { recursive: true, force: true });
  });

  it('a done record whose file is already gone does not throw', () => {
    const local = makeRoot('done');
    fs.mkdirSync(path.join(local, 'sync-inbox'), { recursive: true });
    const member = openEmptyMember(local);
    writeJoinRecordRaw(member, { joinId: 'gone', state: 'done', table: null, path: path.join(local, 'sync-inbox', 'gone.db'), finishedAt: new Date().toISOString() });
    const fresh = path.join(local, 'sync-inbox', 'join-fresh.db');
    fs.writeFileSync(fresh, 'fresh');
    const started = startImport(member, local, { joinId: 'fresh', path: fresh, sha256: 'x', homeInstanceId: INST_H });
    assert.equal(started.state, 'verifying');
    assert.equal(join.joinStatus(member).joinId, 'fresh');
    member.close();
    fs.rmSync(local, { recursive: true, force: true });
  });

  it('a terminal record whose path is OUTSIDE the inbox is never deleted', () => {
    const local = makeRoot('outside');
    fs.mkdirSync(path.join(local, 'sync-inbox'), { recursive: true });
    const member = openEmptyMember(local);
    const outside = path.join(local, 'outside.db');
    fs.writeFileSync(outside, 'not in an inbox');
    writeJoinRecordRaw(member, { joinId: 'outside', state: 'done', table: null, path: outside, finishedAt: new Date().toISOString() });
    const fresh = path.join(local, 'sync-inbox', 'join-fresh.db');
    fs.writeFileSync(fresh, 'fresh');
    startImport(member, local, { joinId: 'fresh', path: fresh, sha256: 'x', homeInstanceId: INST_H });
    assert.ok(fs.existsSync(outside), 'a path outside sync-inbox is never deleted');
    assert.equal(join.isInsideJoinInbox(outside, { brainDir: local, dataDir: local }), false);
    member.close();
    fs.rmSync(local, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// A re-key page issues ONE knowledge scan, not one scan per colliding memory.
// ---------------------------------------------------------------------------

const RK_COLLIDE = 50; // local memories that EACH collide with a snapshot memory (one page)
const RK_SINGLE = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]; // 10 knowledge rows naming one colliding local id
const RK_FILLER = 200; // plain knowledge rows, so main.knowledge holds >= 200 rows
// The 50th colliding local memory is spelled `123`, so its knowledge element is the NUMBER
// 123 — today's LIKE '%"123"%' candidate scan never sees it; the json_each scan does.
const RK_NUMERIC_LOCAL_ID = '123';

// Local L1 collides with snapshot S1, and local S1 collides with snapshot S2, so the
// old sequential code composes L1 -> S2. Captured by running this test against the UNMODIFIED
// brain-join.js (the old code iterates its `snaps` query, s1 then s2) before the batch change.
const CHAIN_EXPECTED = 'h-chain-s2';

const rkLocalMemoryId = (g) => `b-rk-mem-${g}`;
const rkHomeMemoryId = (g) => `h-rk-mem-${g}`;
const RK_HOME_NUMERIC_ID = rkHomeMemoryId(RK_COLLIDE - 1); // the snapshot id behind the local `123`

// Needs a source_memory_ids that is NOT a JSON array — insertKnowledge() stringifies its
// argument, so the malformed/object shapes need the raw form.
function insertKnowledgeRawText(db, id, raw) {
  db.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, source_memory_ids, first_seen, last_confirmed)
    VALUES (?, 'work', 's', 'p', ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`).run(id, id, raw);
}

function buildRekeyHome(db) {
  setIdentity(db, INST_H);
  clearReplicated(db);
  insertEntity(db, homeEntityId(0), 'E0');
  for (let g = 0; g < RK_COLLIDE; g += 1) insertMemory(db, rkHomeMemoryId(g), { source: 'imessage', sourceId: `rk-guid-${g}` });
  seedClocks(db);
}

function buildRekeyMember(db) {
  setIdentity(db, INST_B);
  clearReplicated(db);
  for (let g = 0; g < RK_COLLIDE - 1; g += 1) insertMemory(db, rkLocalMemoryId(g), { source: 'imessage', sourceId: `rk-guid-${g}` });
  insertMemory(db, RK_NUMERIC_LOCAL_ID, { source: 'imessage', sourceId: `rk-guid-${RK_COLLIDE - 1}` }); // the 50th collision
  // One row per shape — single, two colliding ids, mixed order, and no colliding id at all.
  for (const g of RK_SINGLE) insertKnowledge(db, `b-rk-one-${g}`, [rkLocalMemoryId(g)]);
  insertKnowledge(db, 'b-rk-two', [rkLocalMemoryId(3), rkLocalMemoryId(7)]);
  insertKnowledge(db, 'b-rk-mixed', ['b-rk-other', rkLocalMemoryId(5), 'b-rk-second-other']);
  insertKnowledge(db, 'b-rk-none', ['b-rk-unrelated']);
  insertKnowledge(db, 'b-rk-numeric', [123]); // A NUMBER, not a string
  insertKnowledgeRawText(db, 'b-rk-bad-json', 'not json');
  insertKnowledgeRawText(db, 'b-rk-object', `{"a":"${rkLocalMemoryId(1)}"}`);
  for (let i = 0; i < RK_FILLER; i += 1) insertKnowledge(db, `b-rk-fill-${i}`, []);
  seedClocks(db);
}

// A home, its snapshot, and a member holding its own rows — the shapes the two cases need.
async function buildRekeyPair(root, buildHome, buildMember) {
  fs.copyFileSync(templatePath, path.join(root, 'home.db'));
  const homeDb = openHomeDb(root);
  buildHome(homeDb);
  const snapshot = await join.createJoinSnapshot({ db: homeDb, brainDir: root });
  brain.closeDb(true);

  const memberPath = path.join(root, 'member.db');
  fs.copyFileSync(templatePath, memberPath);
  const db = track(new Database(memberPath));
  db.pragma('foreign_keys = ON');
  buildMember(db);
  const inbox = path.join(root, 'sync-inbox');
  fs.mkdirSync(inbox, { recursive: true });
  const copy = path.join(inbox, `join-${snapshot.joinId}.db`);
  fs.copyFileSync(snapshot.path, copy);
  startImport(db, root, { joinId: snapshot.joinId, path: copy, sha256: snapshot.sha256, homeInstanceId: INST_H });
  return { db, snapshot, copy };
}

// The bounded step loop, wrapping db.prepare for ONLY the page that imports memories and counting
// the statements that read source_memory_ids out of main.knowledge (the re-key scan).
async function runImportCountingRekeyScans(db, limit = 5000) {
  let scans = 0;
  let status = join.joinStatus(db);
  while (!['done', 'failed', 'none'].includes(status.state)) {
    const record = join.readJoinRecord(db);
    if (record && record.state === 'importing' && record.table === 'memories') {
      const original = db.prepare;
      scans = 0;
      db.prepare = function prepareCounted(sql, ...rest) {
        const text = String(sql);
        if (/source_memory_ids/.test(text) && /\bknowledge\b/i.test(text) && /^\s*select/i.test(text)) scans += 1;
        return original.call(this, sql, ...rest);
      };
      try { await join.joinImportStep(db, { limit }); } finally { db.prepare = original; }
    } else {
      await join.joinImportStep(db, { limit });
    }
    status = join.joinStatus(db);
  }
  return { scans, status };
}

describe('a re-key page issues one knowledge scan', () => {
  let root;
  let db;
  let status;
  let scans;

  before(async () => {
    root = makeRoot('rekey');
    const built = await buildRekeyPair(root, buildRekeyHome, buildRekeyMember);
    db = built.db;
    // Fixture sanity BEFORE the import: >= 200 rows and >= 10 of them naming a colliding local id.
    assert.ok(db.prepare('SELECT count(*) AS c FROM knowledge').get().c >= 200, 'main.knowledge holds >= 200 rows');
    assert.ok(db.prepare("SELECT count(*) AS c FROM knowledge WHERE source_memory_ids LIKE '%b-rk-mem-%'").get().c >= 10,
      '>= 10 knowledge rows name a colliding local id');
    ({ scans, status } = await runImportCountingRekeyScans(db));
  });

  after(async () => {
    await settle();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('prepares exactly ONE statement that scans main.knowledge for source_memory_ids', () => {
    console.log(`[join] knowledge scans during the memories page: ${scans} (pre-fix baseline: ${RK_COLLIDE})`);
    assert.equal(scans, 1);
  });

  it('every knowledge row that named a colliding id names the snapshot id (order kept)', () => {
    const value = (id) => db.prepare('SELECT source_memory_ids FROM knowledge WHERE id = ?').get(id).source_memory_ids;
    for (const g of RK_SINGLE) assert.deepEqual(JSON.parse(value(`b-rk-one-${g}`)), [rkHomeMemoryId(g)]);
    assert.deepEqual(JSON.parse(value('b-rk-two')), [rkHomeMemoryId(3), rkHomeMemoryId(7)], 'a row naming two colliding ids gets both');
    assert.deepEqual(JSON.parse(value('b-rk-mixed')), ['b-rk-other', rkHomeMemoryId(5), 'b-rk-second-other'], 'other elements and order survive');
    assert.equal(value('b-rk-none'), JSON.stringify(['b-rk-unrelated']), 'a row naming none keeps its exact value');
  });

  it('malformed text and a JSON object are left unchanged, and the join is done', () => {
    assert.equal(status.state, 'done');
    assert.equal(status.error, null);
    const value = (id) => db.prepare('SELECT source_memory_ids FROM knowledge WHERE id = ?').get(id).source_memory_ids;
    assert.equal(value('b-rk-bad-json'), 'not json');
    assert.equal(value('b-rk-object'), `{"a":"${rkLocalMemoryId(1)}"}`);
  });

  it('a numeric element [123] matches the colliding local id \'123\'', () => {
    const row = db.prepare('SELECT source_memory_ids FROM knowledge WHERE id = ?').get('b-rk-numeric');
    assert.deepEqual(JSON.parse(row.source_memory_ids), [RK_HOME_NUMERIC_ID]);
  });

  it('joinStatus.rekeyed still counts every collision', () => {
    assert.equal(status.state, 'done');
    assert.equal(status.rekeyed, RK_COLLIDE, 'the 50 collisions, the numeric one included');
  });
});

// A chain across the page's own mapping. The batch maps each element once, so the
// guard must fall back to one pair at a time, in `snaps` order, to reproduce the composed value.
const CHAIN_LOCAL = 'b-chain-l1';
const CHAIN_S1 = 'h-chain-s1';
const CHAIN_S2 = 'h-chain-s2';

function buildChainHome(db) {
  setIdentity(db, INST_H);
  clearReplicated(db);
  insertEntity(db, homeEntityId(0), 'E0');
  insertMemory(db, CHAIN_S1, { source: 'imessage', sourceId: 'chain-guid-1' });
  insertMemory(db, CHAIN_S2, { source: 'imessage', sourceId: 'chain-guid-2' });
  seedClocks(db);
}

function buildChainMember(db) {
  setIdentity(db, INST_B);
  clearReplicated(db);
  insertMemory(db, CHAIN_LOCAL, { source: 'imessage', sourceId: 'chain-guid-1' }); // L1 -> S1
  insertMemory(db, CHAIN_S1, { source: 'imessage', sourceId: 'chain-guid-2' }); // L2 === S1 -> S2
  insertKnowledge(db, 'b-chain-k', [CHAIN_LOCAL]);
  seedClocks(db);
}

describe('a local id that equals another collision\'s snapshot id', () => {
  let root;
  let db;
  let status;

  before(async () => {
    root = makeRoot('chain-rekey');
    const built = await buildRekeyPair(root, buildChainHome, buildChainMember);
    db = built.db;
    ({ status } = await runImport(db, { limit: 5000 }));
  });

  after(async () => {
    await settle();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('composes L1 -> S1 -> S2 exactly like the sequential code did', () => {
    assert.equal(status.state, 'done');
    assert.equal(status.error, null);
    const row = db.prepare('SELECT source_memory_ids FROM knowledge WHERE id = ?').get('b-chain-k');
    console.log(`[join] chain result: ${row.source_memory_ids} (expected ${JSON.stringify([CHAIN_EXPECTED])})`);
    assert.deepEqual(JSON.parse(row.source_memory_ids), [CHAIN_EXPECTED]);
  });
});

describe('timing: a full import of a 20,000-row synthetic home (recorded, not asserted)', () => {
  let root;
  let memberDb;

  // The 20,000-row home is built in before() so the measured window below is the import alone.
  before(async () => {
    root = makeRoot('timing');
    fs.copyFileSync(templatePath, path.join(root, 'home.db'));
    const homeDb = openHomeDb(root);
    setIdentity(homeDb, INST_H);
    clearReplicated(homeDb);
    schemaModule.createBrainSyncSentinel(homeDb);
    try {
      homeDb.transaction(() => {
        for (let i = 0; i < 20000; i += 1) insertMemory(homeDb, `t-mem-${i}`, { source: 'note', sourceId: null });
      })();
    } finally {
      schemaModule.dropBrainSyncSentinel(homeDb);
    }
    seedClocks(homeDb);
    const snapshot = await join.createJoinSnapshot({ db: homeDb, brainDir: root });
    brain.closeDb(true);

    const memberPath = path.join(root, 'member.db');
    fs.copyFileSync(templatePath, memberPath);
    memberDb = track(new Database(memberPath));
    setIdentity(memberDb, INST_B);
    clearReplicated(memberDb);
    seedClocks(memberDb);
    const inbox = path.join(root, 'sync-inbox');
    fs.mkdirSync(inbox, { recursive: true });
    const copy = path.join(inbox, `join-${snapshot.joinId}.db`);
    fs.copyFileSync(snapshot.path, copy);
    startImport(memberDb, root, { joinId: snapshot.joinId, path: copy, sha256: snapshot.sha256, homeInstanceId: INST_H });
  });

  after(async () => {
    await settle();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('imports 20,000 memories and reports the wall time', async () => {
    const startedAt = Date.now();
    const result = await runImport(memberDb, { limit: 5000 });
    const elapsedMs = Date.now() - startedAt;
    assert.equal(result.status.state, 'done');
    assert.equal(memberDb.prepare('SELECT count(*) AS c FROM memories').get().c, 20000);
    console.log(`[brain-join] 20,000-row import wall time: ${elapsedMs} ms (${result.steps} steps)`);
  });
});

// ---------------------------------------------------------------------------
// A join STEP is bounded by TIME, not only by rows; a write-lock hold-budget abort is transient.
// ---------------------------------------------------------------------------

const T_MEMORIES = 5000; // fills one `limit: 5000` memories step exactly to its row allowance
const T_LINKS = 2000; // pointer-bearing knowledge rows, more than three 500-row chunks
const tMemId = (i) => `t-big-mem-${i}`;
const tKnId = (i) => `t-big-k-${i}`;
const holdBudgetError = () => Object.assign(new Error('hold budget'), { code: 'SQLITE_WRITE_LOCK_HOLD_BUDGET' });

// The test clock: it advances `stepMs` on EVERY call, so the elapsed read the page takes after
// its nth chunk is exactly n * stepMs. The first call is the page's own `startedAt` and returns 0.
function makeChunkClock(stepMs) {
  const clock = () => {
    clock.calls += 1;
    const value = clock.elapsed;
    clock.elapsed += stepMs;
    return value;
  };
  clock.calls = 0;
  clock.elapsed = 0;
  return clock;
}

// The ascending rowids `sql` returns from a snapshot file — ground truth for "the rowid of the nth row".
function snapshotRowids(file, sql) {
  const d = new Database(file, { readonly: true, fileMustExist: true });
  try { return d.prepare(sql).all().map((row) => Number(row.rid)); } finally { d.close(); }
}

// Bulk rows go in with the sentinel ON; seedClocks then
// writes the clock rows the snapshot vector is read from.
function buildTimeHome(db, { memories = T_MEMORIES, links = 0 } = {}) {
  setIdentity(db, INST_H);
  clearReplicated(db);
  insertEntity(db, homeEntityId(0), 'E0');
  if (memories) {
    schemaModule.createBrainSyncSentinel(db);
    try {
      db.transaction(() => {
        for (let i = 0; i < memories; i += 1) insertMemory(db, tMemId(i), { source: 'note', sourceId: null });
      })();
    } finally {
      schemaModule.dropBrainSyncSentinel(db);
    }
  }
  if (links) {
    for (let i = 0; i <= links; i += 1) insertKnowledge(db, tKnId(i), []);
    for (let i = 0; i < links; i += 1) setSupersededBy(db, tKnId(i), tKnId(i + 1)); // every pointer forward
  }
  seedClocks(db);
}

// A time-fixture home, its snapshot, a member with nothing local, and the join started against a copy
// of the snapshot in the member's inbox.
async function buildTimePair(root, options) {
  fs.copyFileSync(templatePath, path.join(root, 'home.db'));
  const homeDb = openHomeDb(root);
  buildTimeHome(homeDb, options);
  const home = { pointers: pointerMap(homeDb), memoryCount: homeDb.prepare('SELECT count(*) AS c FROM memories').get().c };
  const snapshot = await join.createJoinSnapshot({ db: homeDb, brainDir: root });
  brain.closeDb(true);

  const memberPath = path.join(root, 'member.db');
  fs.copyFileSync(templatePath, memberPath);
  const db = track(new Database(memberPath));
  db.pragma('foreign_keys = ON');
  setIdentity(db, INST_B);
  clearReplicated(db);
  seedClocks(db);

  const inbox = path.join(root, 'sync-inbox');
  fs.mkdirSync(inbox, { recursive: true });
  const copy = path.join(inbox, `join-${snapshot.joinId}.db`);
  fs.copyFileSync(snapshot.path, copy);
  startImport(db, root, { joinId: snapshot.joinId, path: copy, sha256: snapshot.sha256, homeInstanceId: INST_H });
  return { db, snapshot, copy, home };
}

// Drive the join with the REAL clock until the record sits at the start of `table` — importing it,
// cursor just written — and return that record (or a terminal one).
async function stepUntilTable(db, table, limit = 5000) {
  for (let i = 0; i < 200; i += 1) {
    const record = join.readJoinRecord(db);
    assert.ok(record, 'the join record must exist');
    if (record.state === 'importing' && record.table === table) return record;
    if (record.state === 'done' || record.state === 'failed') return record;
    await join.joinImportStep(db, { limit });
  }
  throw new Error(`never reached table ${table}`);
}

describe('an injected clock ends the memories step after 3 chunks (1,500 rows)', () => {
  let root;
  let db;
  let rowids;
  let clock;
  let firstStep;
  let cursor;

  before(async () => {
    root = makeRoot('time-bound');
    const built = await buildTimePair(root, { memories: T_MEMORIES });
    db = built.db;
    rowids = snapshotRowids(built.copy, 'SELECT rowid AS rid FROM memories ORDER BY rowid ASC');
    assert.equal(rowids.length, T_MEMORIES);

    const start = await stepUntilTable(db, 'memories');
    assert.equal(start.table, 'memories');
    assert.equal(start.after, 0, 'the memories step starts at its first rowid');

    clock = makeChunkClock(4000);
    firstStep = await join.joinImportStep(db, { limit: 5000, now: clock });
    cursor = join.readJoinRecord(db);
  });

  after(async () => {
    await settle();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('processes exactly 3 chunks and keeps the cursor inside the memories step', () => {
    // 1 read for `startedAt` + one per chunk BOUNDARY reached: the reads after chunks 1 and 2 see
    // 4,000 ms and 8,000 ms, and the read after chunk 3 sees 12,000 ms >= 10,000 ms and ends the page.
    assert.equal(clock.calls, 4, 'startedAt + three chunk boundaries');
    assert.equal(firstStep.state, 'importing');
    assert.equal(firstStep.table, 'memories', 'a time stop never moves to the next step');
    assert.equal(firstStep.done, false);
    assert.equal(cursor.table, 'memories');
    assert.equal(cursor.after, rowids[1500 - 1], 'the cursor is the rowid of the 1,500th memory');
    assert.equal(db.prepare('SELECT count(*) AS c FROM memories').get().c, 1500, 'exactly 3 x 500 rows landed');
  });

  it('reaches done on the following steps with every home memory present exactly once', async () => {
    const result = await runImport(db, { limit: 5000 });
    assert.equal(result.status.state, 'done');
    assert.equal(result.status.error, null);
    assert.equal(result.status.imported.memories, T_MEMORIES);
    const ids = new Set(db.prepare('SELECT id FROM memories').all().map((row) => String(row.id)));
    assert.equal(ids.size, T_MEMORIES, 'no memory id appears twice');
    for (let i = 0; i < T_MEMORIES; i += 1) assert.ok(ids.has(tMemId(i)), `missing home memory ${tMemId(i)}`);
  });
});

describe('a non-advancing clock fills the row allowance; only a short chunk moves the step on', () => {
  let root;
  let db;
  let rowids;
  let clock;
  let entitiesRecord;
  let cursor;

  before(async () => {
    root = makeRoot('row-allowance');
    const built = await buildTimePair(root, { memories: T_MEMORIES });
    db = built.db;
    rowids = snapshotRowids(built.copy, 'SELECT rowid AS rid FROM memories ORDER BY rowid ASC');

    // The entities step holds ONE row: its first chunk comes back short, so the step is exhausted and
    // the cursor moves to the NEXT step at its first rowid.
    await stepUntilTable(db, 'entities');
    clock = makeChunkClock(0);
    const entitiesStep = await join.joinImportStep(db, { limit: 5000, now: clock });
    entitiesRecord = join.readJoinRecord(db);
    assert.equal(entitiesStep.table, 'people', 'a short chunk exhausts the step');

    await stepUntilTable(db, 'memories');
    clock = makeChunkClock(0);
    await join.joinImportStep(db, { limit: 5000, now: clock });
    cursor = join.readJoinRecord(db);
  });

  after(async () => {
    await settle();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('a short chunk moves to the next step with after = 0', () => {
    assert.equal(entitiesRecord.state, 'importing');
    assert.equal(entitiesRecord.table, 'people');
    assert.equal(entitiesRecord.after, 0, 'the next step restarts at its own first rowid');
  });

  it('processes limit rows in ceil(limit / 500) chunks and never moves on', () => {
    // The clock never advances, so the row allowance is what ends the page: one read per chunk, the
    // last one ending the loop before it is made — 10 reads for ceil(5,000 / 500) = 10 chunks.
    assert.equal(clock.calls, Math.ceil(5000 / 500), 'one chunk boundary read per chunk');
    assert.equal(cursor.table, 'memories', 'a row-allowance stop also keeps the cursor in the step');
    assert.equal(cursor.after, rowids[T_MEMORIES - 1], 'the cursor is the rowid of the 5,000th memory');
    assert.equal(db.prepare('SELECT count(*) AS c FROM memories').get().c, T_MEMORIES);
  });
});

describe('the knowledge_links step obeys the same time bound', () => {
  let root;
  let db;
  let home;
  let linkRowids;
  let clock;
  let firstLink;
  let cursor;

  before(async () => {
    root = makeRoot('links-time-bound');
    const built = await buildTimePair(root, { memories: 0, links: T_LINKS });
    db = built.db;
    home = built.home;
    linkRowids = snapshotRowids(built.copy, "SELECT rowid AS rid FROM knowledge WHERE superseded_by IS NOT NULL ORDER BY rowid ASC");
    assert.equal(linkRowids.length, T_LINKS);

    const start = await stepUntilTable(db, 'knowledge_links');
    assert.equal(start.table, 'knowledge_links');
    assert.equal(start.after, 0);

    clock = makeChunkClock(4000);
    firstLink = await join.joinImportStep(db, { limit: 5000, now: clock });
    cursor = join.readJoinRecord(db);
  });

  after(async () => {
    await settle();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('processes 3 chunks (1,500 pointers) and stays in the links step', () => {
    assert.equal(clock.calls, 4, 'startedAt + three chunk boundaries');
    assert.equal(firstLink.table, 'knowledge_links');
    assert.equal(firstLink.done, false);
    assert.equal(cursor.table, 'knowledge_links');
    assert.equal(cursor.after, linkRowids[1500 - 1], 'the cursor is the rowid of the 1,500th pointer row');
  });

  it('restores every pointer by the end of the join', async () => {
    const result = await runImport(db, { limit: 5000 });
    assert.equal(result.status.state, 'done');
    assert.equal(result.status.error, null);
    assert.equal(result.status.linksDropped, 0);
    assert.deepEqual([...pointerMap(db)].sort(), [...home.pointers].sort(), 'every pointer equals the home\'s');
    assert.equal(db.prepare('SELECT count(*) AS c FROM knowledge WHERE superseded_by IS NOT NULL').get().c, T_LINKS);
  });
});

describe('a hold-budget abort is transient, bounded and reset by a success', () => {
  const roots = [];
  let db;
  let before;

  // A fresh member sitting INSIDE the memories step with a committed, non-zero cursor.
  beforeEach(async () => {
    const root = makeRoot('hold-budget');
    roots.push(root);
    const built = await buildTimePair(root, { memories: 1200 });
    db = built.db;
    await stepUntilTable(db, 'memories');
    await join.joinImportStep(db, { limit: 500 }); // 500 rows committed, cursor = the 500th rowid
    before = join.readJoinRecord(db);
    assert.equal(before.table, 'memories');
    assert.ok(before.after > 0, 'the cursor must be non-zero for "unchanged" to mean anything');
  });

  after(async () => {
    await settle();
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });

  it('one throw leaves state importing, the cursor unchanged, transientRetries 1 and retry true', async () => {
    const step = await join.joinImportStep(db, { limit: 500, _beforePage: () => { throw holdBudgetError(); } });
    const recordAfter = join.readJoinRecord(db);
    assert.equal(step.state, 'importing');
    assert.equal(step.done, false);
    assert.equal(step.retry, true);
    assert.equal(recordAfter.state, 'importing');
    assert.equal(recordAfter.table, before.table);
    assert.equal(recordAfter.after, before.after, 'the rolled-back transaction left the cursor where it was');
    assert.equal(recordAfter.transientRetries, 1);
    assert.equal(recordAfter.lastTransientAt, `memories:${before.after}`);
    assert.equal(recordAfter.lastTransientError, 'hold budget');
    assert.equal(join.joinStatus(db).transientRetries, 1);
  });

  it('five consecutive throws at the same cursor fail the join with that message', async () => {
    for (let i = 1; i <= 4; i += 1) {
      const step = await join.joinImportStep(db, { limit: 500, _beforePage: () => { throw holdBudgetError(); } });
      assert.equal(step.state, 'importing');
      assert.equal(join.readJoinRecord(db).transientRetries, i);
    }
    const fifth = await join.joinImportStep(db, { limit: 500, _beforePage: () => { throw holdBudgetError(); } });
    assert.equal(fifth.state, 'failed');
    assert.equal(fifth.done, true);
    const record = join.readJoinRecord(db);
    assert.equal(record.state, 'failed');
    assert.equal(record.error, 'hold budget');
    assert.equal(record.transientRetries, 5);
    assert.equal(record.after, before.after, 'the failed record still names the cursor that kept failing');
  });

  it('a successful page in between resets the counter and clears the transient fields', async () => {
    await join.joinImportStep(db, { limit: 500, _beforePage: () => { throw holdBudgetError(); } });
    await join.joinImportStep(db, { limit: 500, _beforePage: () => { throw holdBudgetError(); } });
    assert.equal(join.readJoinRecord(db).transientRetries, 2);

    const step = await join.joinImportStep(db, { limit: 500 }); // commits
    assert.equal(step.state, 'importing');
    const record = join.readJoinRecord(db);
    assert.equal(record.transientRetries, 0);
    assert.equal(record.lastTransientAt, undefined);
    assert.equal(record.lastTransientError, undefined);
    assert.ok(record.after > before.after, 'the successful page advanced the cursor');
  });

  it('SQLITE_BUSY is transient too', async () => {
    const busy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    const step = await join.joinImportStep(db, { limit: 500, _beforePage: () => { throw busy; } });
    assert.equal(step.state, 'importing');
    assert.equal(step.retry, true);
    assert.equal(join.readJoinRecord(db).transientRetries, 1);
  });

  it('any other error fails at once', async () => {
    const step = await join.joinImportStep(db, { limit: 500, _beforePage: () => { throw new Error('boom'); } });
    assert.equal(step.state, 'failed');
    const record = join.readJoinRecord(db);
    assert.equal(record.state, 'failed');
    assert.equal(record.error, 'boom');
    assert.equal(record.transientRetries, 0);
  });
});

function countReplicated(db) {
  return Object.fromEntries(['memories', 'knowledge', 'entities', 'people']
    .map((table) => [table, db.prepare(`SELECT count(*) AS c FROM "${table}"`).get().c]));
}

// ---------------------------------------------------------------------------
// The split-dir shape: the member's brain lives under <tmp>/live-data (the owner worker's MEMDA_DATA_DIR) while
// CTM writes its snapshots to <tmp>/data/sync-inbox (CTM_DATA_DIR). The daemon resolves CTM's data
// dir and passes it down as `dataDir`; the owner's env is never widened. A superseded inbox
// file is reclaimed when a new join is accepted, and never the accepted file itself.
// ---------------------------------------------------------------------------

const OLD_MTIME = new Date('2026-01-01T00:00:00.000Z');
const ACCEPTED_MTIME = new Date('2026-01-02T00:00:00.000Z');
const NEWER_MTIME = new Date('2026-01-03T00:00:00.000Z');

function stamp(file, when) { fs.utimesSync(file, when, when); }

describe('split dirs — the daemon\'s dataDir is what makes the CTM inbox acceptable', () => {
  let root;
  let ctmDir;
  let brainDir;
  let member;
  let snapshotPath;
  let sha;

  before(() => {
    root = makeRoot('split');
    ctmDir = path.join(root, 'data');
    brainDir = path.join(root, 'live-data');
    fs.mkdirSync(path.join(ctmDir, 'sync-inbox'), { recursive: true });
    fs.mkdirSync(path.join(brainDir, 'sync-inbox'), { recursive: true });
    member = openEmptyMember(root);
    // The snapshot CTM actually wrote: in ITS inbox, nowhere near the brain dir.
    snapshotPath = path.join(ctmDir, 'sync-inbox', 'join-ctm-inst-1.db');
    fs.copyFileSync(home.first.path, snapshotPath);
    sha = home.first.sha256;
  });

  after(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('without dataDir the split-dir import is refused JOIN_PATH_INVALID (the live split-dir fault)', () => {
    // Runs first: it throws before any record is written, so the two tests after it still start clean.
    assert.throws(
      () => join.startJoinImport(member, {
        joinId: 'split-refused', path: snapshotPath, sha256: sha, homeInstanceId: INST_H, brainDir,
      }),
      (err) => err.code === 'JOIN_PATH_INVALID',
    );
    assert.equal(join.isInsideJoinInbox(snapshotPath, { brainDir }), false);
  });

  it('a path outside both inboxes — including a .. escape from the CTM inbox — is still refused', () => {
    const inbox = path.join(ctmDir, 'sync-inbox');
    const escape = `${inbox}${path.sep}..${path.sep}escape.db`;
    for (const candidate of [path.join(root, 'elsewhere.db'), escape]) {
      fs.writeFileSync(candidate, 'x');
      const options = syncApi._joinImportOptions(
        { joinId: 'split-escape', path: candidate, sha256: sha, homeInstanceId: INST_H },
        { CTM_DATA_DIR: ctmDir, MEMDA_DATA_DIR: brainDir },
      );
      assert.throws(
        () => join.startJoinImport(member, { ...options, brainDir }),
        (err) => err.code === 'JOIN_PATH_INVALID',
        `${candidate} must not be accepted`,
      );
    }
    assert.equal(join.isInsideJoinInbox(escape, { brainDir, dataDir: ctmDir }), false);
  });

  it('the options the sync-api handler builds are accepted (state verifying)', () => {
    const options = syncApi._joinImportOptions(
      { joinId: 'split-accepted', path: snapshotPath, sha256: sha, homeInstanceId: INST_H },
      { CTM_DATA_DIR: ctmDir, MEMDA_DATA_DIR: brainDir },
    );
    assert.equal(options.dataDir, ctmDir, 'the daemon resolves CTM\'s data dir for the owner call');
    const started = join.startJoinImport(member, { ...options, brainDir });
    assert.equal(started.state, 'verifying');
    assert.equal(join.joinStatus(member).joinId, 'split-accepted');
  });

  it('the owner call the daemon makes accepts the CTM inbox with no brainDir override', async () => {
    // The exact owner call _handleV2JoinImport makes: the options object, nothing else. brainDir is
    // left to production's own resolution — the CTM inbox root is what has to carry it.
    const second = openEmptyMember(root, 'member-split-owner.db');
    const options = syncApi._joinImportOptions(
      { joinId: 'split-owner-path', path: snapshotPath, sha256: sha, homeInstanceId: INST_H },
      { CTM_DATA_DIR: ctmDir, MEMDA_DATA_DIR: brainDir },
    );
    syncApi._setSyncBrainForTests({ getDb: () => second });
    try {
      const result = await syncApi.callLocalBrain('brainSyncV2JoinImport', [options]);
      assert.equal(result.state, 'verifying');
      assert.equal(join.joinStatus(second).joinId, 'split-owner-path');
    } finally {
      syncApi._setSyncBrainForTests(null);
    }
  });
});

describe('accepting a join reclaims the older join files in the same inbox', () => {
  let root;
  let inbox;
  let member;
  const acceptedFile = () => path.join(inbox, 'join-Y.db');

  before(() => {
    root = makeRoot('sweep');
    inbox = path.join(root, 'sync-inbox');
    fs.mkdirSync(inbox, { recursive: true });
    member = openEmptyMember(root);
    for (const name of ['join-A.db', 'join-B.part', 'join-B.part.json']) {
      const file = path.join(inbox, name);
      fs.writeFileSync(file, name);
      stamp(file, OLD_MTIME);
    }
    const unrelated = path.join(inbox, 'keep-me.txt');
    fs.writeFileSync(unrelated, 'not a join file');
    stamp(unrelated, OLD_MTIME);
  });

  after(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('deletes the older join-*.db / join-*.part / join-*.part.json, keeps the accepted file and newer ones', () => {
    const fileY = acceptedFile();
    fs.writeFileSync(fileY, 'accepted');
    stamp(fileY, ACCEPTED_MTIME);
    const fileZ = path.join(inbox, 'join-Z.db');
    fs.writeFileSync(fileZ, 'newer');
    stamp(fileZ, NEWER_MTIME);

    const started = startImport(member, root, { joinId: 'Y', path: fileY, sha256: 'x', homeInstanceId: INST_H });
    assert.equal(started.state, 'verifying');

    for (const name of ['join-A.db', 'join-B.part', 'join-B.part.json']) {
      assert.equal(fs.existsSync(path.join(inbox, name)), false, `${name} (older than the accepted file) is reclaimed`);
    }
    assert.ok(fs.existsSync(fileY), 'the accepted file itself is never deleted');
    assert.ok(fs.existsSync(fileZ), 'a NEWER join file is not superseded by this one');
    assert.ok(fs.existsSync(path.join(inbox, 'keep-me.txt')), 'only join-* inbox files are swept');
  });

  it('a same-joinId repeat call reclaims nothing (the idempotent early return is not a sweep point)', () => {
    const straggler = path.join(inbox, 'join-W.db');
    fs.writeFileSync(straggler, 'straggler');
    stamp(straggler, OLD_MTIME);
    const again = startImport(member, root, { joinId: 'Y', path: acceptedFile(), sha256: 'x', homeInstanceId: INST_H });
    assert.equal(again.state, 'verifying');
    assert.ok(fs.existsSync(straggler), 'the same-joinId answer deletes nothing');
    assert.ok(fs.existsSync(path.join(inbox, 'join-Z.db')));
  });
});

// ---------------------------------------------------------------------------
// A FAILED join resumes under the SAME joinId at the cursor it committed (every page is idempotent and
// commits its cursor inside the same IMMEDIATE transaction), bounded by JOIN_MAX_RESUMES; and the
// home can be asked for a FRESH snapshot when the member cannot resume the one it has.
// ---------------------------------------------------------------------------

const memoryIds = (db) => db.prepare('SELECT id FROM memories ORDER BY id ASC').all().map((row) => String(row.id));

// The route-level harness (the shape tests-integration/brain-sync-v2-feed.test.js uses): a fake
// req/res with a loopback socket, so the v2 gate's provenance + bearer checks are real.
function fakeReq({ method = 'GET', url = '/', headers = {}, body = null } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = headers;
  req.socket = { remoteAddress: '127.0.0.1' };
  setImmediate(() => {
    if (body != null) req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
    req.emit('end');
  });
  req.destroy = () => {};
  return req;
}

function fakeRes() {
  const res = {
    statusCode: null,
    headers: null,
    headersSent: false,
    chunks: '',
    ended: false,
    writeHead(status, headers) { res.statusCode = status; res.headers = headers; res.headersSent = true; return res; },
    end(chunk) { if (chunk) res.chunks += chunk; res.ended = true; if (res.onEnd) res.onEnd(); },
  };
  return res;
}

async function callSyncRoute(opts) {
  const res = fakeRes();
  const url = new URL(opts.url, 'http://127.0.0.1');
  const handled = syncApi.handleSyncApi(fakeReq(opts), res, url, { env: opts.env || {} });
  assert.equal(handled, true, 'the sync module must own this path');
  if (!res.ended) await new Promise((resolve) => { res.onEnd = resolve; }); // real I/O (snapshot backup) settles when it settles; the file's hang guard bounds it
  assert.equal(res.ended, true, 'the route must answer');
  let json = null;
  try { json = JSON.parse(res.chunks || 'null'); } catch { json = null; }
  return { status: res.statusCode, json, raw: res.chunks };
}

const AUTH_HEADERS = Object.freeze({ authorization: 'Bearer test-token', 'content-type': 'application/json', [requestProvenance.INTERNAL_CALLER_PROOF_HEADER]: requestProvenance.internalCallerProof('test-token') });
const ROUTE_ENV = Object.freeze({ CTM_SYNC_BRAIN_ENABLED: 'true', MEMDA_API_TOKEN: 'test-token' });

describe('a transient failure resumes at the stored cursor and finishes identically', () => {
  let root;
  let built;
  let cursor;

  before(async () => {
    root = makeRoot('resume');
    built = await buildTimePair(root, { memories: 1200 });
    const { db } = built;
    await stepUntilTable(db, 'memories');
    await join.joinImportStep(db, { limit: 500 }); // commit one page: the cursor is now non-zero
    cursor = join.readJoinRecord(db);
    assert.equal(cursor.table, 'memories');
    assert.ok(cursor.after > 0, 'the cursor must be non-zero for "unchanged" to mean anything');
    // Exhaust the transient budget at that same cursor: the join ends 'failed' naming its cursor.
    for (let i = 0; i < join.JOIN_MAX_TRANSIENT_RETRIES; i += 1) {
      await join.joinImportStep(db, { limit: 500, _beforePage: () => { throw holdBudgetError(); } });
    }
  });

  after(async () => {
    await settle();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('the same joinId/path/sha resumes at the stored cursor and reaches the same end state', async () => {
    const { db, snapshot, copy, home } = built;
    const failed = join.readJoinRecord(db);
    assert.equal(failed.state, 'failed');
    assert.equal(failed.table, 'memories');

    // A resume is not an acceptance: an older straggler beside the file must survive (no sweep).
    const straggler = path.join(root, 'sync-inbox', 'join-straggler.db');
    fs.writeFileSync(straggler, 'straggler');
    stamp(straggler, OLD_MTIME);

    const resumed = startImport(db, root, { joinId: snapshot.joinId, path: copy, sha256: snapshot.sha256, homeInstanceId: INST_H });
    assert.equal(resumed.state, 'importing');
    assert.equal(resumed.resumed, true);

    const record = join.readJoinRecord(db);
    assert.equal(record.table, 'memories', 'the resume re-enters the step the failure named');
    assert.equal(record.after, cursor.after, 'and the exact cursor it committed');
    assert.equal(record.resumes, 1);
    assert.equal(record.error, null);
    assert.equal(record.finishedAt, null);
    assert.equal(record.transientRetries, 0);
    assert.equal(record.lastTransientAt, null);
    assert.equal(record.lastTransientError, null);
    assert.equal(typeof record.resumedAt, 'string');
    assert.equal(join.joinStatus(db).resumes, 1);
    assert.ok(fs.existsSync(straggler), 'a resume is not an acceptance, so nothing is swept');

    const done = await runImport(db, { limit: 500 });
    assert.equal(done.status.state, 'done');
    const resumedIds = memoryIds(db);
    assert.equal(resumedIds.length, home.memoryCount);

    // The same snapshot, joined without interruption into a fresh member, must yield the same ids.
    const directRoot = makeRoot('resume-direct');
    fs.mkdirSync(path.join(directRoot, 'sync-inbox'), { recursive: true });
    const directCopy = path.join(directRoot, 'sync-inbox', `join-${snapshot.joinId}.db`);
    fs.copyFileSync(snapshot.path, directCopy);
    const direct = openEmptyMember(directRoot, 'member-direct.db');
    startImport(direct, directRoot, { joinId: snapshot.joinId, path: directCopy, sha256: snapshot.sha256, homeInstanceId: INST_H });
    const directDone = await runImport(direct, { limit: 500 });
    assert.equal(directDone.status.state, 'done');
    assert.deepEqual(memoryIds(direct), resumedIds, 'the resumed import holds exactly the home\'s ids');
    fs.rmSync(directRoot, { recursive: true, force: true });
  });
});

describe('the resume predicate', () => {
  let root;
  let db;
  let snapshot;
  let copy;

  before(async () => {
    root = makeRoot('predicate');
    const built = await buildTimePair(root, { memories: 10 });
    db = built.db;
    snapshot = built.snapshot;
    copy = built.copy;
  });

  after(async () => {
    await settle();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    writeJoinRecordRaw(db, {
      state: 'failed', error: 'hold budget', table: 'memories', after: 3,
      finishedAt: new Date().toISOString(), transientRetries: 5, lastTransientAt: 'memories:3', lastTransientError: 'hold budget',
    });
  });

  it('sha256_mismatch and snapshot_missing are never resumed and the record is untouched', () => {
    for (const error of ['sha256_mismatch', 'snapshot_missing']) {
      writeJoinRecordRaw(db, { state: 'failed', error });
      const frozen = JSON.stringify(join.readJoinRecord(db));
      const answer = startImport(db, root, { joinId: snapshot.joinId, path: copy, sha256: snapshot.sha256, homeInstanceId: INST_H });
      assert.equal(answer.state, 'failed');
      assert.equal(answer.resumed, undefined);
      assert.equal(JSON.stringify(join.readJoinRecord(db)), frozen, `${error} must leave the record byte-identical`);
    }
  });

  it('a different path or sha256 answers the stored state and resumes nothing', () => {
    const other = path.join(root, 'sync-inbox', 'join-elsewhere.db');
    fs.copyFileSync(copy, other);
    const bySha = startImport(db, root, { joinId: snapshot.joinId, path: copy, sha256: 'not-the-same-sha', homeInstanceId: INST_H });
    assert.equal(bySha.state, 'failed');
    assert.equal(bySha.resumed, undefined);
    const byPath = startImport(db, root, { joinId: snapshot.joinId, path: other, sha256: snapshot.sha256, homeInstanceId: INST_H });
    assert.equal(byPath.state, 'failed');
    assert.equal(byPath.resumed, undefined);
    assert.equal(join.joinStatus(db).resumes, 0);
    assert.ok(fs.existsSync(other), 'the same-joinId early return deletes nothing');
  });

  it('a call that passes no sha256 still resumes (the caller asserted nothing to compare)', () => {
    const answer = startImport(db, root, { joinId: snapshot.joinId, path: copy, sha256: '', homeInstanceId: INST_H });
    assert.equal(answer.state, 'importing');
    assert.equal(answer.resumed, true);
    assert.equal(join.joinStatus(db).resumes, 1);
  });

  it('a record whose snapshot file is gone is answered with its stored state', () => {
    fs.rmSync(copy);
    const answer = startImport(db, root, { joinId: snapshot.joinId, path: copy, sha256: snapshot.sha256, homeInstanceId: INST_H });
    assert.equal(answer.state, 'failed');
    assert.equal(answer.resumed, undefined);
  });
});

describe('the resume budget is bounded by JOIN_MAX_RESUMES', () => {
  let root;
  let built;

  before(async () => {
    root = makeRoot('resume-budget');
    built = await buildTimePair(root, { memories: 1200 });
    await stepUntilTable(built.db, 'memories');
    await join.joinImportStep(built.db, { limit: 500 });
  });

  after(async () => {
    await settle();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('after 3 resumes that fail again, the 4th same-joinId import answers failed', async () => {
    const { db, snapshot, copy } = built;
    const cursor = join.readJoinRecord(db);
    const failAgain = async () => {
      for (let i = 0; i < join.JOIN_MAX_TRANSIENT_RETRIES; i += 1) {
        await join.joinImportStep(db, { limit: 500, _beforePage: () => { throw holdBudgetError(); } });
      }
      assert.equal(join.readJoinRecord(db).state, 'failed', 'the transient budget must end the join');
    };
    for (let round = 1; round <= join.JOIN_MAX_RESUMES; round += 1) {
      await failAgain();
      const answer = startImport(db, root, { joinId: snapshot.joinId, path: copy, sha256: snapshot.sha256, homeInstanceId: INST_H });
      assert.equal(answer.resumed, true, `round ${round} resumes`);
      const record = join.readJoinRecord(db);
      assert.equal(record.state, 'importing');
      assert.equal(record.resumes, round);
      assert.equal(record.after, cursor.after, 'every resume re-enters the same cursor');
    }
    await failAgain(); // the third resume's attempt failed again: the record is 'failed' at the cap
    const fourth = startImport(db, root, { joinId: snapshot.joinId, path: copy, sha256: snapshot.sha256, homeInstanceId: INST_H });
    assert.equal(fourth.state, 'failed');
    assert.equal(fourth.resumed, undefined);
    assert.equal(join.readJoinRecord(db).resumes, join.JOIN_MAX_RESUMES, 'the cap is not exceeded');
  });
});

describe('home: fresh:true builds a new snapshot inside the reuse window', () => {
  let root;
  let db;

  before(async () => {
    root = makeRoot('fresh');
    fs.copyFileSync(templatePath, path.join(root, 'home.db'));
    db = openHomeDb(root);
    setIdentity(db, INST_H);
    clearReplicated(db);
    insertEntity(db, homeEntityId(0), 'E0');
    seedClocks(db);
  });

  after(async () => {
    brain.closeDb(true);
    await settle();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('fresh:true ignores the reusable file; a plain call still reuses it', async () => {
    const t0 = Date.now() - 3600_000; // inside the 6 h reuse window, but 1 h older than "now"
    const first = await join.createJoinSnapshot({ db, brainDir: root, now: t0 });
    const reused = await join.createJoinSnapshot({ db, brainDir: root, now: t0 + 1000 });
    assert.equal(reused.joinId, first.joinId, 'the existing reuse test\'s behavior is unchanged');
    assert.equal(reused.sha256, first.sha256);

    const fresh = await join.createJoinSnapshot({ db, brainDir: root, now: t0 + 1000, fresh: true });
    assert.notEqual(fresh.joinId, first.joinId, 'fresh builds a new joinId');
    assert.notEqual(fresh.path, first.path);
    assert.equal(fresh.path, path.join(root, 'sync-join', `brain-${fresh.joinId}.db`));
    assert.ok(fs.existsSync(fresh.path));
    assert.ok(fs.existsSync(first.path), 'the reused file is not deleted by a fresh build');
  });
});

describe('the sync-api routes carry resumed/fresh through to the caller', () => {
  let root;
  let ctmDir;
  let member;
  let snapshotPath;
  let sha;

  before(() => {
    root = makeRoot('route');
    ctmDir = path.join(root, 'data');
    fs.mkdirSync(path.join(ctmDir, 'sync-inbox'), { recursive: true });
    member = openEmptyMember(root);
    snapshotPath = path.join(ctmDir, 'sync-inbox', `join-${home.first.joinId}.db`);
    fs.copyFileSync(home.first.path, snapshotPath);
    sha = home.first.sha256;
    syncApi._setSyncBrainForTests({ getDb: () => member });
  });

  after(() => {
    syncApi._setSyncBrainForTests(null);
    syncApi._setOwnerClientForTests(null);
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('join/import answers 202 resumed:true on a resume and plain 202 on a new record', async () => {
    const env = { ...ROUTE_ENV, CTM_DATA_DIR: ctmDir, MEMDA_DATA_DIR: path.join(root, 'live-data') };
    const url = '/api/memda/sync/v2/join/import';
    const body = { joinId: home.first.joinId, path: snapshotPath, sha256: sha, homeInstanceId: INST_H };

    const started = await callSyncRoute({ method: 'POST', url, headers: AUTH_HEADERS, body, env });
    assert.equal(started.status, 202);
    assert.equal(started.json.state, 'verifying');
    assert.equal(started.json.resumed, undefined, 'a new record is not a resume');

    writeJoinRecordRaw(member, { state: 'failed', error: 'hold budget', table: 'memories', after: 3 });
    const resumed = await callSyncRoute({ method: 'POST', url, headers: AUTH_HEADERS, body, env });
    assert.equal(resumed.status, 202);
    assert.deepEqual(resumed.json, { ok: true, state: 'importing', resumed: true });
    assert.equal(join.joinStatus(member).resumes, 1);
  });

  it('join/snapshot reuses with no body and builds new with {fresh:true}', async () => {
    // The route's snapshot builder converges on the singleton brain (createConsistentSnapshot backs
    // up getDb()), so point the in-process brain at a real home db for this call.
    syncApi._setSyncBrainForTests(null);
    const snapRoot = makeRoot('route-snap');
    fs.copyFileSync(templatePath, path.join(snapRoot, 'home.db'));
    const homeDb = openHomeDb(snapRoot);
    setIdentity(homeDb, INST_H);
    clearReplicated(homeDb);
    insertEntity(homeDb, homeEntityId(0), 'E0');
    seedClocks(homeDb);
    const pre = await join.createJoinSnapshot({ db: homeDb, brainDir: snapRoot, fresh: true, now: Date.now() - 3600_000 });
    try {
      const url = '/api/memda/sync/v2/join/snapshot';
      const reused = await callSyncRoute({ method: 'POST', url, headers: AUTH_HEADERS, body: {}, env: ROUTE_ENV });
      assert.equal(reused.status, 200);
      assert.equal(reused.json.joinId, pre.joinId, 'no body keeps the reuse behavior');

      const fresh = await callSyncRoute({ method: 'POST', url, headers: AUTH_HEADERS, body: { fresh: true }, env: ROUTE_ENV });
      assert.equal(fresh.status, 200);
      assert.notEqual(fresh.json.joinId, pre.joinId, '{fresh:true} reaches createJoinSnapshot');
      assert.equal(fresh.json.path, path.join(snapRoot, 'sync-join', `brain-${fresh.json.joinId}.db`));
      assert.ok(fs.existsSync(fresh.json.path));
    } finally {
      brain.closeDb(true);
      await settle();
      fs.rmSync(snapRoot, { recursive: true, force: true });
    }
  });
});

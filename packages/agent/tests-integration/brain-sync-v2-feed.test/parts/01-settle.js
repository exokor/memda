'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const INST_A = 'inst-a';
const INST_H = 'inst-h';
const INST_B = 'inst-b';
const TEMPLATE = 'template.db';
const WP2A_LOCAL = 'inst-local';



// The write-audit JSONL stream is opened lazily on the first write and closed by closeDb(),
// whose own audit.close() is fire-and-forget — yield a few turns before removing the directory.
async function settle() {
  for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

// One byte copy of a pre-migrated brain per identity, opened on its OWN handle: three brains are
// live at once, which brain.initDb()'s single singleton handle cannot express.
function openBrain(name, instanceId) {
  if (!S.templatePath) {
    S.cloneDb(S.testDir, { name: TEMPLATE });
    S.brain.closeDb(true);
    S.templatePath = path.join(S.testDir, TEMPLATE);
  }
  const target = path.join(S.testDir, name);
  fs.copyFileSync(S.templatePath, target);
  const db = new Database(target);
  db.prepare(`INSERT INTO brain_local_identity (id, instance_id) VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET instance_id = excluded.instance_id`).run(instanceId);
  db.prepare(`INSERT INTO kv_store (key, value, updated_at) VALUES ('brain_instance_identity', ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(JSON.stringify({ instanceId }));
  db.prepare("DELETE FROM owner WHERE key = 'instance_id'").run();
  // The template is schema-only, but a reset makes the fixture independent of that promise.
  for (const table of ['memories', 'knowledge', 'entities', 'people', 'brain_row_clock',
    'brain_member_vv', 'brain_sync_conflicts', 'brain_vv', 'brain_local_seq']) {
    db.prepare(`DELETE FROM "${table}"`).run();
  }
  S.open.push(db);
  return db;
}

function withBrains(run) {
  S.seq += 1;
  const a = openBrain(`a-${S.seq}.db`, INST_A);
  const h = openBrain(`h-${S.seq}.db`, INST_H);
  const b = openBrain(`b-${S.seq}.db`, INST_B);
  return run({ a, h, b });
}

function insertEntity(db, id, name = id) {
  db.prepare("INSERT INTO entities (id, canonical_name, entity_type, updated_at) VALUES (?, ?, 'person', '2026-01-01T00:00:00.000Z')").run(id, name);
}
function insertPerson(db, id) {
  db.prepare('INSERT INTO people (id, name) VALUES (?, ?)').run(id, id);
}
function insertKnowledge(db, id) {
  db.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, first_seen, last_confirmed)
    VALUES (?, 'work', 's', 'p', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`).run(id, id);
}
function insertMemory(db, id, extra = {}) {
  db.prepare(`INSERT INTO memories (id, source, source_id, memory_type, content, timestamp)
    VALUES (?, ?, ?, 'fact', ?, '2026-01-01T00:00:00.000Z')`)
    .run(id, extra.source || 'test', extra.source_id || null, `content ${id}`);
}

function clockOf(db, table, rowId) {
  return db.prepare('SELECT * FROM brain_row_clock WHERE table_name = ? AND row_id = ?').get(table, rowId);
}

function counts(db) {
  return Object.fromEntries(['memories', 'knowledge', 'entities', 'people']
    .map((table) => [table, db.prepare(`SELECT count(*) AS c FROM "${table}"`).get().c]));
}

function writeAll(db, prefix, perTable = 25) {
  for (let i = 0; i < perTable; i += 1) {
    insertEntity(db, `${prefix}-ent-${i}`);
    insertPerson(db, `${prefix}-person-${i}`);
    insertKnowledge(db, `${prefix}-kn-${i}`);
    insertMemory(db, `${prefix}-mem-${i}`);
  }
}

// A pull loop in the shape the hub uses: page, apply, advance the local vector by
// what was RECEIVED (not by what was applied — a skipped row is still behind us).
function pumpFeed(from, to, { sourceInstanceId, limit = 500 } = {}) {
  const since = {};
  let applied = 0;
  let skipped = 0;
  let conflicts = 0;
  let pages = 0;
  for (;;) {
    const page = S.v2.changesSince(from, { since, limit });
    if (page.entries.length) {
      const result = S.v2.applyChanges(to, { sourceInstanceId, entries: page.entries });
      applied += result.applied;
      skipped += result.skipped;
      conflicts += result.conflicts;
    }
    for (const entry of page.entries) since[entry.origin] = Math.max(since[entry.origin] || 0, entry.originSeq);
    pages += 1;
    if (!page.more) break;
    assert.ok(pages < 100, 'the feed must drain');
  }
  return { applied, skipped, conflicts, pages, since };
}

// The route-level harness: a fake req/res exactly as tests-integration/brain-sync.test.js drives
// the v1 routes, plus the loopback socket a v2 route demands.
function fakeReq({ method = 'GET', url = '/', headers = {}, body = null, remoteAddress = '127.0.0.1' } = {}) {
  const req = new S.EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = headers;
  req.socket = { remoteAddress };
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
    writeHead(status, headers) {
      res.statusCode = status;
      res.headers = headers;
      res.headersSent = true;
      return res;
    },
    end(chunk) {
      if (chunk) res.chunks += chunk;
      res.ended = true;
    },
  };
  return res;
}

async function callRoute(opts) {
  const res = fakeRes();
  const url = new URL(opts.url || '/', 'http://127.0.0.1');
  const handled = S.sync.handleSyncApi(fakeReq(opts), res, url, { env: opts.env || {} });
  assert.equal(handled, true, 'the sync module must own this path');
  await S.waitFor(() => res.ended === true, { label: 'sync v2 route response' });
  let json = null;
  try { json = JSON.parse(res.chunks || 'null'); } catch { json = null; }
  return { status: res.statusCode, json, raw: res.chunks };
}

function wp2aEnsureTemplate() {
  if (!S.wp2aTemplate) {
    S.cloneDb(S.wp2aRoot, { name: TEMPLATE });
    S.brain.closeDb(true);
    S.wp2aTemplate = path.join(S.wp2aRoot, TEMPLATE);
  }
  return S.wp2aTemplate;
}

// The capture triggers read brain_local_identity; the store reads kv (then owner). Point both at
// the identity under test BEFORE any row is written.
function setLocalIdentity(db, instanceId) {
  db.prepare(`INSERT INTO brain_local_identity (id, instance_id) VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET instance_id = excluded.instance_id`).run(instanceId);
  db.prepare(`INSERT INTO kv_store (key, value, updated_at) VALUES ('brain_instance_identity', ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(JSON.stringify({ instanceId }));
  db.prepare("DELETE FROM owner WHERE key = 'instance_id'").run();
}

// The template is schema-only, but a reset makes the fixture independent of that promise.
function clearReplicatedRows(db) {
  for (const table of ['memories', 'knowledge', 'entities', 'people', 'brain_row_clock',
    'brain_member_vv', 'brain_sync_conflicts', 'brain_vv', 'brain_local_seq']) {
    db.prepare(`DELETE FROM "${table}"`).run();
  }
}

function seedClocks(db) {
  let calls = 0;
  while (!S.store.clockSeedState(db).done && calls < 500) {
    S.store.seedClockPage(db, { limit: 2000 });
    calls += 1;
  }
  assert.equal(S.store.clockSeedState(db).done, true, 'the clock seed walk must finish in the fixture');
}

function wp2aBrain(name, instanceId) {
  const template = wp2aEnsureTemplate();
  const target = path.join(S.wp2aRoot, name);
  fs.copyFileSync(template, target);
  const db = new Database(target);
  setLocalIdentity(db, instanceId);
  clearReplicatedRows(db);
  S.wp2aOpen.push(db);
  return db;
}

// A home with a real snapshot (opened as the process singleton, because createJoinSnapshot backs
// up brain.getDb()) plus a member holding that snapshot in its OWN sync-inbox — the join fixture
// the two home cases drive through brain-join's own entry points.
async function wp2aJoinPair(tag) {
  const template = wp2aEnsureTemplate();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `memda-wp2a-join-${tag}-`));
  const homePath = path.join(root, 'home.db');
  fs.copyFileSync(template, homePath);
  S.brain.closeDb(true);
  const home = S.brain.initDb(homePath);
  setLocalIdentity(home, 'inst-home');
  clearReplicatedRows(home);
  insertEntity(home, 'h-ent-1', 'HE1');
  insertEntity(home, 'h-ent-2', 'HE2');
  insertMemory(home, 'h-mem-1');
  seedClocks(home);
  const snapshot = await S.brainJoin.createJoinSnapshot({ db: home, brainDir: root });
  S.brain.closeDb(true);

  const memberPath = path.join(root, 'member.db');
  fs.copyFileSync(template, memberPath);
  const member = new Database(memberPath);
  member.pragma('foreign_keys = ON');
  setLocalIdentity(member, 'inst-member');
  clearReplicatedRows(member);
  seedClocks(member);
  S.wp2aOpen.push(member);

  const inbox = path.join(root, 'sync-inbox');
  fs.mkdirSync(inbox, { recursive: true });
  const copy = path.join(inbox, `join-${snapshot.joinId}.db`);
  fs.copyFileSync(snapshot.path, copy);
  return { root, home, member, snapshot, copy, inbox };
}

// Every call passes brainDir/dataDir explicitly: production's owner process resolves them from
// brain.getDb(), but these fixtures are bare Database handles, so the inbox roots must be named.
function startJoinImport(member, root, options) {
  return S.brainJoin.startJoinImport(member, { brainDir: root, dataDir: root, ...options });
}

// A raw re-home: the DECISION is the writer's, and `markMembership` refuses it — this fixture
// reproduces the one thing the page guard must survive, an external change mid-join.
function setMembershipRaw(db, homeInstanceId) {
  writeMembershipRecord(db, { role: 'member', homeInstanceId, since: new Date().toISOString() });
}

// The one membership kv row written verbatim — the fixture that reproduces a legacy/malformed
// record (e.g. a home with no `role`) without going through markMembership.
function writeMembershipRecord(db, value) {
  db.prepare(`INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(S.v2.MEMBERSHIP_KEY, JSON.stringify(value));
}

function remoteEntityEntry(origin, entrySeq, id) {
  return {
    table: 'entities', rowId: id, origin, originSeq: entrySeq, updatedAt: '2026-06-06T00:00:00.000Z', deleted: 0,
    payload: { id, canonical_name: `E-${id}`, entity_type: 'person', updated_at: '2026-06-06T00:00:00.000Z' },
  };
}

// One local origin (its own writes) plus several foreign origins (applied pages) — the shape a
// hub's brain has after relaying from many boxes.
function scopedFixture(name = `scoped-${S.wp2aSeq += 1}.db`) {
  const db = wp2aBrain(name, WP2A_LOCAL);
  insertEntity(db, 'local-ent-1');
  insertEntity(db, 'local-ent-2');
  for (const [origin, count] of S.WP2A_REMOTES) {
    const entries = [];
    for (let entrySeq = 1; entrySeq <= count; entrySeq += 1) entries.push(remoteEntityEntry(origin, entrySeq, `${origin}-ent-${entrySeq}`));
    S.v2.applyChanges(db, { sourceInstanceId: origin, entries });
  }
  return db;
}

// The coded refusal, whichever layer raised it: the name is pinned, the prefix belongs to the owner.
function assertInvalidSelectorRefusal(fn, label) {
  let error = null;
  try { fn(); } catch (err) { error = err; }
  assert.ok(error, `${label}: an invalid origin selector must be refused, never silently defaulted`);
  assert.match(String(error.code || ''), /INVALID_ORIGIN_SELECTOR$/i, `${label}: coded refusal, saw code ${error.code}`);
  const status = error.status === undefined ? error.statusCode : error.status;
  assert.equal(status, 400, `${label}: the coded selector refusal is a 400`);
}

function assertHomeConflictRefusal(fn, label) {
  let error = null;
  try { fn(); } catch (err) { error = err; }
  assert.ok(error, `${label}: a conflicting memory home must be refused`);
  assert.equal(error.code, 'BRAIN_MEMORY_HOME_CONFLICT', `${label}: code`);
  const status = error.status === undefined ? error.statusCode : error.status;
  assert.equal(status, 409, `${label}: status`);
}

// Every statement this run PREPARED, in order — a work counter, never a clock.
function preparedSql(db, run) {
  const original = db.prepare;
  const seen = [];
  db.prepare = function prepareCounted(sql, ...rest) {
    seen.push(String(sql));
    return original.call(this, sql, ...rest);
  };
  try { run(); } finally { db.prepare = original; }
  return seen;
}

function mutationFingerprint(db) {
  return JSON.stringify({
    rows: counts(db),
    vector: S.v2.readVector(db).vector,
    clock: db.prepare('SELECT count(*) AS c FROM brain_row_clock').get().c,
    conflicts: db.prepare('SELECT count(*) AS c FROM brain_sync_conflicts').get().c,
    membership: S.v2.readMembership(db),
  });
}

function membershipHome(db) {
  const membership = S.v2.readMembership(db);
  return membership ? membership.homeInstanceId : null;
}
exports.settle = settle;
exports.openBrain = openBrain;
exports.withBrains = withBrains;
exports.insertEntity = insertEntity;
exports.insertPerson = insertPerson;
exports.insertKnowledge = insertKnowledge;
exports.insertMemory = insertMemory;
exports.clockOf = clockOf;
exports.counts = counts;
exports.writeAll = writeAll;
exports.pumpFeed = pumpFeed;
exports.fakeReq = fakeReq;
exports.fakeRes = fakeRes;
exports.callRoute = callRoute;
exports.wp2aEnsureTemplate = wp2aEnsureTemplate;
exports.setLocalIdentity = setLocalIdentity;
exports.clearReplicatedRows = clearReplicatedRows;
exports.seedClocks = seedClocks;
exports.wp2aBrain = wp2aBrain;
exports.wp2aJoinPair = wp2aJoinPair;
exports.startJoinImport = startJoinImport;
exports.setMembershipRaw = setMembershipRaw;
exports.writeMembershipRecord = writeMembershipRecord;
exports.remoteEntityEntry = remoteEntityEntry;
exports.scopedFixture = scopedFixture;
exports.assertInvalidSelectorRefusal = assertInvalidSelectorRefusal;
exports.assertHomeConflictRefusal = assertHomeConflictRefusal;
exports.preparedSql = preparedSql;
exports.mutationFingerprint = mutationFingerprint;
exports.membershipHome = membershipHome;

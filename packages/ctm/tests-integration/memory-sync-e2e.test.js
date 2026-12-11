'use strict';

// The END-TO-END
// proof that has never run: the REAL Memda half (brain/brain-sync-v2.js, brain/brain-join.js)
// under the REAL CTM half (lib/memory-sync.js runBrainMemberRound, lib/memory-join.js,
// lib/api/memory-sync-routes.js) for a hub + two members.
//
//   hub  'inst-h'  — 3,000 memories (1,000 iMessage by guid), 400 knowledge, 100 entities
//   m1   'inst-m1' — 300 iMessage (250 colliding guids, 50 unique) + 20 knowledge (5 naming a
//                    colliding local id)
//   m2   'inst-m2' — 40 unique claude-memory rows
//
// Asserted: both members walk the join state machine (join_import -> join_done -> synced), the
// snapshot import re-keys m1's colliding rows onto the hub ids, m1's 50 unique rows and m2's 40
// rows end up on all three nodes with their original origins (m2's reached m1 THROUGH the hub),
// the four-table convergence digest is identical on all three nodes, brain_sync_conflicts carries
// zero memory_identity_conflict rows, membership is set on the members and null on the hub, rows
// the HUB writes while m1 is still joining arrive by the normal feed, and the steady state
// (new m2 rows, an archived_at update, hub deletes) reconverges with the tombstone rule
// observed end to end.
//
// HOW IT IS WIRED (no sockets, no fixed ports — without a listener):
//   * three REAL Memda brains on temp files. The hub IS the brain singleton (brain.initDb) because
//     brain-join.createJoinSnapshot backs up brain.getDb() through brain.createConsistentSnapshot —
//     exactly as packages/agent/tests-integration/brain-join.test.js does. The two members are bare
//     better-sqlite3 handles opened on clones of the same pre-migrated template.
//   * the hub's `memda.requestJson` dispatches the /api/memda/sync/v2/* loopback paths to the real
//     store functions (brain-sync-v2.js, brain-join.js) on the hub db — the same calls the thin
//     http/sync-api.js v2 handlers make, without a listener. The in-process seam
//     (sync-api._setSyncBrainForTests) is NOT used: it is module-global and three nodes would have
//     to share one override, so the handlers' CALL SHAPE is mirrored here instead (see makeHubMemda
//     / makeMemberMemda below; the difference from sync-api.js is noted line by line).
//   * a fake `fetchImpl` routes <memberUrl>/api/sync/brain/v2/* into the REAL member front handlers
//     (lib/api/memory-sync-routes.js) through dispatchApi, with that member's temp data dir and its
//     own fake Memda injected per call (memorySyncApi.configure is module state, so it is re-pointed
//     at the member being dialled before every dispatch — the hub dials one member at a time).
//   * the member's own Memda (makeMemberMemda) runs the brain-join-import job: it drives
//     join.joinImportStep to completion when the hub polls the join status. Production does the same
//     from the 2 s `brain-join-import` scheduler job; here it is deterministic (poll #2).
//   * a real HTTP server lowercases incoming header names; makeReq does the same, so
//     memory-sync-routes' `req.headers['x-ctm-memory-sync-home']` lookup is
//     exercised faithfully.
//
// process.env is never touched (deps.env is an injected {}) and no temp dir is hardcoded.
// Every brain is a temp file, no live port, all temp dirs removed in after().

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const Database = require('better-sqlite3');

const brain = require('@memda/agent/brain.js');
const { ensureTemplate } = require('@memda/agent/tests/helpers/temp-brain-db');
const schemaModule = require('@memda/agent/brain/schema.js');
const store = require('@memda/agent/brain/brain-sync-store');
const v2 = require('@memda/agent/brain/brain-sync-v2');
const join = require('@memda/agent/brain/brain-join');
const { dispatchApi } = require('../lib/api-router');
const memorySyncApi = require('../lib/api/memory-sync-routes');
const { runBrainMemberRound, _resetMemorySyncStateForTests } = require('../lib/memory-sync');
const { memberJoinProgress, _resetMemberJoinStateForTests } = require('../lib/memory-join');

const HUB = 'inst-h';
const M1 = 'inst-m1';
const M2 = 'inst-m2';
// The CTM identity the HUB dials WITH. Deliberately NOT the Memda brain home `HUB`
// ('inst-h') — a CTM responsibility/source id is a machine identity, a different namespace from the
// opaque brain home the `X-CTM-Memory-Sync-Home` claim carries. Each member CTM's own target-owned
// configuration assigns `memory-home` to THIS id (see hubCallerResponsibilities), and every dial
// carries it as the AUTHENTICATED caller. Nothing is ever read from a header or a body.
const HUB_CTM = 'hub-ctm-controller';
const M1_URL = 'http://member-1.test';
const M2_URL = 'http://member-2.test';

const HUB_IMESSAGE = 1000; // guid-0..999
const HUB_NOTES = 2000;
const HUB_KNOWLEDGE = 400;
// One superseded knowledge PAIR on the hub, its pointer aimed at a LATER rowid —
// every pointer forward. Before the ordering fix,
// this single pair made the whole join fail with FOREIGN KEY constraint failed.
const HUB_SUPERSEDE = 2;
const HUB_ENTITIES = 100;
const LIVE_DURING_JOIN = 50; // hub rows written while m1 is mid-transfer
const M1_COLLIDE = 250; // guid-0..249, colliding with the hub by (source, source_id)
const M1_UNIQUE_START = 1000; // guid-1000..1049, member-only
const M1_UNIQUE = 50;
const M1_KNOWLEDGE = 20;
const M1_KNOWLEDGE_REKEYED = 5;
const REKEY_GUIDS = [3, 9, 17, 61, 130];
const M2_MEMORIES = 40;

const DIGEST_TABLES = Object.freeze(['memories', 'knowledge', 'entities', 'people']);
const GUID = (i) => `guid-${i}`;

const hubGuidId = (i) => `h-im-${i}`;
const hubNoteId = (i) => `h-note-${i}`;
const hubLiveId = (i) => `h-live-${i}`;
const hubKnowledgeId = (i) => `h-kn-${i}`;
const hubSuperId = (i) => `h-kn-super-${i}`;
const hubEntityId = (i) => `h-ent-${i}`;
const m1MemoryId = (guid) => `m1-im-${guid}`;
const m1KnowledgeId = (i) => `m1-kn-${i}`;
const m2MemoryId = (i) => `m2-mem-${i}`;

// ------------------------------------------------------------------------------------------------
// Temp roots / handles

let root = null;
let templatePath = null;
const openDbs = [];
const state = {}; // the three nodes, their memdas and the recorded phase results

function makeRoot(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ctm-memory-sync-e2e-${tag}-`));
}

// The brain singleton's write-audit JSONL is closed fire-and-forget by closeDb(); yield a few turns
// so a temp dir is never removed from under an in-flight close.
async function settle() {
  for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

// ------------------------------------------------------------------------------------------------
// Row builders (the four replicated tables' minimum NOT NULL columns) — same shape as
// packages/agent/tests-integration/brain-join.test.js.

function insertMemory(db, id, { source = 'note', sourceId = null } = {}) {
  db.prepare(`INSERT INTO memories (id, source, source_id, memory_type, content, timestamp)
    VALUES (?, ?, ?, 'fact', ?, '2026-01-01T00:00:00.000Z')`).run(id, source, sourceId, `content ${id}`);
}

function insertKnowledge(db, id, sourceMemoryIds) {
  db.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, source_memory_ids, first_seen, last_confirmed)
    VALUES (?, 'work', 's', 'p', ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`)
    .run(id, id, sourceMemoryIds && sourceMemoryIds.length ? JSON.stringify(sourceMemoryIds) : null);
}

function insertEntity(db, id, name) {
  db.prepare("INSERT INTO entities (id, canonical_name, entity_type, updated_at) VALUES (?, ?, 'person', '2026-01-01T00:00:00.000Z')").run(id, name || id);
}

// The capture triggers read brain_local_identity; the store reads kv_store (then owner). Point all
// three at the identity under test BEFORE the fixture writes a row.
function setIdentity(db, instanceId) {
  db.prepare(`INSERT INTO brain_local_identity (id, instance_id) VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET instance_id = excluded.instance_id`).run(instanceId);
  db.prepare(`INSERT INTO kv_store (key, value, updated_at) VALUES ('brain_instance_identity', ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(JSON.stringify({ instanceId }));
  db.prepare("DELETE FROM owner WHERE key = 'instance_id'").run();
}

// Empty the replicated world with the sentinel ON, so a template's own rows leave no tombstones.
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

// The clock walk, driven to completion exactly as the scheduler job does.
function seedClocks(db, tag) {
  let calls = 0;
  while (!store.clockSeedState(db).done && calls < 500) {
    store.seedClockPage(db, { limit: 2000 });
    calls += 1;
  }
  assert.equal(store.clockSeedState(db).done, true, `the clock seed walk must finish for ${tag}`);
}

function openMemberBrain(dir, name, instanceId) {
  const target = path.join(dir, name);
  fs.copyFileSync(templatePath, target);
  // The template is published read-only; copyFileSync carries the mode over.
  fs.chmodSync(target, 0o600);
  const db = new Database(target);
  // Production's owner connection has foreign_keys = ON (brain.js initDb). The fixture must match
  // it: the member's join import is exactly where knowledge.superseded_by -> knowledge(id) bites
  // and a bare better-sqlite3 handle defaults the pragma OFF — which is how this file
  // stayed green while the live join failed.
  db.pragma('foreign_keys = ON');
  setIdentity(db, instanceId);
  clearReplicated(db);
  seedClocks(db, instanceId);
  openDbs.push(db);
  return db;
}

// ------------------------------------------------------------------------------------------------
// Fixtures

function buildHub(db) {
  for (let i = 0; i < HUB_ENTITIES; i += 1) insertEntity(db, hubEntityId(i), `E${i}`);
  for (let i = 0; i < HUB_IMESSAGE; i += 1) insertMemory(db, hubGuidId(i), { source: 'imessage', sourceId: GUID(i) });
  for (let i = 0; i < HUB_NOTES; i += 1) insertMemory(db, hubNoteId(i), { source: 'note', sourceId: null });
  for (let i = 0; i < HUB_KNOWLEDGE; i += 1) {
    // Half the hub knowledge rows cite hub memories (the re-keying targets on the member side).
    const cited = i < HUB_KNOWLEDGE / 2 ? [hubGuidId(i), hubNoteId(i)] : [];
    insertKnowledge(db, hubKnowledgeId(i), cited);
  }
  // The superseded pair. Both rows exist before the pointer is set, so the pointer targets
  // the LATER rowid and the hub's own FK stays satisfied (the member is the one that used to break).
  insertKnowledge(db, hubSuperId(0), []);
  insertKnowledge(db, hubSuperId(1), []);
  db.prepare('UPDATE knowledge SET superseded_by = ? WHERE id = ?').run(hubSuperId(1), hubSuperId(0));
  seedClocks(db, HUB);
}

function buildMemberOne(db) {
  for (let guid = 0; guid < M1_COLLIDE; guid += 1) insertMemory(db, m1MemoryId(guid), { source: 'imessage', sourceId: GUID(guid) });
  for (let guid = M1_UNIQUE_START; guid < M1_UNIQUE_START + M1_UNIQUE; guid += 1) insertMemory(db, m1MemoryId(guid), { source: 'imessage', sourceId: GUID(guid) });
  for (let i = 0; i < M1_KNOWLEDGE; i += 1) {
    // The first five cite a memory whose (source, source_id) collides with the hub; the rest cite
    // member-only memories and must keep naming them after the join.
    const cited = i < M1_KNOWLEDGE_REKEYED
      ? [m1MemoryId(REKEY_GUIDS[i])]
      : [m1MemoryId(M1_UNIQUE_START + i)];
    insertKnowledge(db, m1KnowledgeId(i), cited);
  }
  seedClocks(db, M1);
}

function buildMemberTwo(db) {
  for (let i = 0; i < M2_MEMORIES; i += 1) insertMemory(db, m2MemoryId(i), { source: 'claude-memory', sourceId: `m2-note-${i}` });
  seedClocks(db, M2);
}

// ------------------------------------------------------------------------------------------------
// The hub's own Memda (loopback in production). Every case mirrors the matching v2 handler body in
// packages/agent/http/sync-api.js; the only difference is that the storage call is made directly instead of
// through callLocalBrain (no owner process and no listener in a test).

function makeHubMemda({ db, brainDir, onPrune }) {
  const calls = [];
  return {
    calls,
    async requestJson(pathname, options = {}) {
      const url = new URL(pathname, 'http://127.0.0.1');
      const body = options.body || null;
      calls.push({ path: url.pathname, method: options.method || 'GET', body });
      const reply = (status, json) => ({ status, headers: {}, body: JSON.stringify(json), json });
      switch (url.pathname) {
        case '/api/memda/sync/v2/vector':
          return reply(200, { ok: true, ...v2.readVector(db) });
        case '/api/memda/sync/v2/changes': {
          const page = v2.changesSince(db, { since: body?.since, limit: body?.limit });
          // sync-api _handleV2Changes: a node whose clock walk is unfinished answers 409.
          if (page.clockSeedDone === false) return reply(409, { ok: false, error: 'clock_seed_pending' });
          return reply(200, { ok: true, entries: page.entries, more: page.more });
        }
        case '/api/memda/sync/v2/apply':
          // sync-api _handleV2Apply, with NO memberOf: this is the hub applying a member's page
          // locally (a home never marks itself a member).
          return reply(200, { ok: true, ...v2.applyChanges(db, { sourceInstanceId: body?.sourceInstanceId, entries: body?.entries || [] }) });
        case '/api/memda/sync/v2/member-vector':
          return reply(200, { ok: true, ...v2.recordMemberVector(db, { memberInstanceId: body?.memberInstanceId, vector: body?.vector }) });
        case '/api/memda/sync/v2/prune-tombstones':
          // The hub's end-of-round maintenance step (memory-sync.js _runRound). `onPrune` is a
          // read-only instrument: it samples every node BEFORE the prune runs, which is the exact
          // instant the round decided the world had converged.
          if (typeof onPrune === 'function') onPrune();
          return reply(200, { ok: true, ...v2.pruneTombstones(db, { rejoinAfterDays: body?.rejoinAfterDays }) });
        case '/api/memda/sync/v2/join/snapshot': {
          // sync-api _handleV2JoinSnapshot -> brain-join.createJoinSnapshot (the home's consistent
          // image, written under <brainDir>/sync-join, backed by brain.createConsistentSnapshot).
          try {
            return reply(200, { ok: true, ...(await join.createJoinSnapshot({ db, brainDir })) });
          } catch (err) {
            if (err?.code === 'JOIN_CLOCK_SEED_PENDING') return reply(409, { ok: false, error: 'clock_seed_pending' });
            throw err;
          }
        }
        default:
          return reply(404, { ok: false, error: 'not_found' });
      }
    },
  };
}

// ------------------------------------------------------------------------------------------------
// The member's own Memda. Same mirroring contract as makeHubMemda; the join routes carry the
// member's own dirs (in production startJoinImport resolves them itself through MEMDA_DATA_DIR /
// the brain path — a temp-dir test must name them, the same seam brain-join.test.js uses).

function makeMemberMemda({ db, brainDir, dataDir, finishImportOnPoll }) {
  const calls = [];
  let statusPolls = 0;
  const node = {
    calls,
    importRuns: 0,
    async requestJson(pathname, options = {}) {
      const url = new URL(pathname, 'http://127.0.0.1');
      const body = options.body || null;
      calls.push({ path: url.pathname, method: options.method || 'GET', body, headers: options.headers || {} });
      const reply = (status, json) => ({ status, headers: {}, body: JSON.stringify(json), json });
      switch (url.pathname) {
        case '/api/memda/sync/v2/vector':
          return reply(200, { ok: true, ...v2.readVector(db) });
        case '/api/memda/sync/v2/changes': {
          const page = v2.changesSince(db, { since: body?.since, limit: body?.limit });
          if (page.clockSeedDone === false) return reply(409, { ok: false, error: 'clock_seed_pending' });
          return reply(200, { ok: true, entries: page.entries, more: page.more });
        }
        case '/api/memda/sync/v2/apply': {
          // The calling home names itself in X-CTM-Memory-Sync-Home (the member CTM front
          // forwards it verbatim — lib/api/memory-sync-routes.js _handleApply).
          const home = headerOf(options.headers, 'x-ctm-memory-sync-home');
          return reply(200, { ok: true, ...v2.applyChanges(db, { sourceInstanceId: body?.sourceInstanceId, entries: body?.entries || [], ...(home ? { memberOf: home } : {}) }) });
        }
        case '/api/memda/sync/v2/join/import': {
          // sync-api _handleV2JoinImport: record only; the import job drives the pages.
          try {
            const started = join.startJoinImport(db, {
              joinId: body?.joinId, path: body?.path, sha256: body?.sha256, homeInstanceId: body?.homeInstanceId, brainDir, dataDir,
            });
            return reply(202, { ok: true, state: started.state });
          } catch (err) {
            if (err?.code === 'JOIN_IN_PROGRESS') return reply(409, { ok: false, error: 'join_in_progress', joinId: err.joinId || null });
            return reply(400, { ok: false, error: err?.message || String(err) });
          }
        }
        case '/api/memda/sync/v2/join/status': {
          statusPolls += 1;
          // The `brain-join-import` scheduler job (production: every 2 s). The hub's join tick asks
          // for the status; the job's pages run right here, so the poll the hub reads is the state
          // the job left behind.
          if (statusPolls >= finishImportOnPoll) {
            let guard = 0;
            for (;;) {
              const step = await join.joinImportStep(db, { limit: 5000 });
              if (step.done) break;
              guard += 1;
              assert.ok(guard < 100, 'the member import must finish in bounded pages');
            }
            node.importRuns += 1;
          }
          return reply(200, { ok: true, ...join.joinStatus(db) });
        }
        case '/api/memda/sync/v2/digest':
          return reply(200, { ok: true, ...v2.digest(db, { table: url.searchParams.get('table') || 'memories' }) });
        default:
          return reply(404, { ok: false, error: 'not_found' });
      }
    },
  };
  return node;
}

// ------------------------------------------------------------------------------------------------
// The CTM side of the dial.

function headerOf(headers, name) {
  if (!headers) return '';
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === wanted) return String(value);
  return '';
}

function makeReq({ method = 'GET', headers = {}, chunks = [] } = {}) {
  const req = new EventEmitter();
  req.method = method;
  // A real HTTP server lowercases incoming header names; do the same so the front routes' own
  // lowercase lookups (req.headers['x-ctm-memory-sync-home']) are exercised faithfully.
  req.headers = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  req.socket = { remoteAddress: '127.0.0.1' };
  setImmediate(() => {
    for (const chunk of chunks) req.emit('data', Buffer.from(chunk));
    req.emit('end');
  });
  req.destroy = () => {};
  return req;
}

function makeRes() {
  const res = { status: null, body: null, raw: '', ended: false, headers: {} };
  // The real http.ServerResponse keeps headers set earlier and merges them into the writeHead
  // call — the brand gate stamps X-CTM-Storage-Brand with setHeader() and the handler then writeHead()s.
  res.setHeader = (key, value) => { res.headers[String(key).toLowerCase()] = value; return res; };
  res.writeHead = (status, responseHeaders) => { res.status = status; res.headers = { ...res.headers, ...(responseHeaders || {}) }; return res; };
  res.end = (chunk) => {
    if (chunk) res.raw += chunk;
    res.ended = true;
    try { res.body = JSON.parse(res.raw || 'null'); } catch { res.body = null; }
  };
  return res;
}

function readJsonRequestBody(req, { limitBytes } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (limitBytes && total > limitBytes) { reject(new Error('request_body_too_large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString() || 'null')); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

function sendJsonResponse(res, status, payload) {
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

/**
 * The MEMBER (target) CTM's assigned responsibilities, exactly as its owner configured them:
 * `memory-home` names the hub CTM controller (HUB_CTM), the authenticated caller on every dial the
 * hub makes below. `fleet-updates` is unassigned. Fixture configuration — never derived from the
 * incoming `X-CTM-Memory-Sync-Home` header or from a body field.
 */
function hubCallerResponsibilities() {
  return {
    'memory-home': { name: 'memory-home', assigneeInstanceId: HUB_CTM, revision: 1, updatedAt: 1 },
    'fleet-updates': null,
  };
}

/**
 * The authenticated caller context every member dial carries: the pool-bearer shape the real auth
 * wall resolves for a paired machine (source 'machine-pool'), whose identity is the hub CTM
 * controller. Production stamps this in lib/auth-context.js; the harness supplies the same shape
 * directly, so no authority is ever inferred from a request header.
 */
function hubCallerAuth() {
  return { authenticated: true, source: 'machine-pool', peerInstanceId: HUB_CTM, scopes: new Set(['sync', 'peer-control']) };
}

// The hub's dial of a member CTM: dispatch through the REAL route table, with the member being
// dialled re-pointed into memory-sync-routes' module-level deps first (the hub dials one member at
// a time, so a single configure slot is enough). `node.dbModule` (when present) is the
// member's settings seam, and every reply carries the member's `X-CTM-Storage-Brand` exactly as the
// real CTM front does — the dialling side refuses a reply that does not.
function makeHubFetch(byOrigin) {
  return async (url, options = {}) => {
    const parsed = new URL(url);
    const node = byOrigin[parsed.origin];
    if (!node) return { status: 0, headers: {}, json: async () => null };
    memorySyncApi.configure({
      dataDir: node.ctmDir, memdaClient: node.memda, readJsonRequestBody, sendJsonResponse,
      // The member CTM fences its claim-bearing apply and its join writes on ITS OWN assigned
      // `memory-home` being the AUTHENTICATED caller (the hub CTM controller).
      responsibilities: hubCallerResponsibilities(),
      ...(node.dbModule ? { dbModule: node.dbModule } : {}),
    });
    const payload = options.body == null ? null : String(options.body);
    const req = makeReq({ method: options.method || 'GET', headers: options.headers || {}, chunks: payload ? [payload] : [] });
    // The hub always dials a member front as this known caller — supplied by the fixture, not
    // by any incoming header.
    req.ctmAuth = hubCallerAuth();
    const res = makeRes();
    const handled = await dispatchApi(req, res, new URL(parsed.pathname + parsed.search, 'http://127.0.0.1'));
    if (!handled) return { status: 404, headers: {}, json: async () => ({ ok: false, error: 'not_found' }) };
    return { status: res.status, headers: res.headers, json: async () => res.body };
  };
}

// The production chunk reader, plus the injection: on the FIRST chunk read the hub writes
// LIVE_DURING_JOIN rows into its own brain — after the snapshot was taken, while member-1 is still
// in the join_transfer phase. Those rows can only reach member-1 through the ordinary feed.
async function readChunkFromFile(filePath, offset, length) {
  const handle = await fsp.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    assert.equal(bytesRead, length, 'the test readChunk must read the whole chunk');
    return buffer;
  } finally {
    await handle.close();
  }
}

function makeInjectingReadChunk(hubDb) {
  let injected = false;
  return {
    get injected() { return injected; },
    async read(filePath, offset, length) {
      if (!injected) {
        injected = true;
        state.injectedDuringJoinPhase = (memberJoinProgress(M1) || {}).phase || 'none';
        for (let i = 0; i < LIVE_DURING_JOIN; i += 1) insertMemory(hubDb, hubLiveId(i), { source: 'note', sourceId: null });
      }
      return readChunkFromFile(filePath, offset, length);
    },
  };
}

// ------------------------------------------------------------------------------------------------
// Driving

function machineRow(instanceId, url) {
  return { instanceId, url, urls: [url], enabled: 1, health: 'reachable', lastSeenAt: 1 };
}

function runRound(extra = {}) {
  return runBrainMemberRound({
    db: { listMachineRows: () => [machineRow(M1, M1_URL), machineRow(M2, M2_URL)] },
    fetchImpl: state.hubFetch,
    memda: state.hubMemda,
    env: {},
    selfInstanceId: HUB,
    peerHeadersFor: () => ({}),
    chunksPerTick: 64,
    readChunk: (filePath, offset, length, ctx) => state.readChunk.read(filePath, offset, length, ctx),
    ...extra,
  });
}

// Rounds until two CONSECUTIVE rounds move nothing and every member is 'synced' (the join states
// are progress, not quiet). Bounded, so a non-converging wire fails loudly instead of hanging.
async function runUntilQuiet({ maxRounds = 60 } = {}) {
  const rounds = [];
  let quiet = 0;
  for (let index = 0; index < maxRounds && quiet < 2; index += 1) {
    const result = await runRound();
    const moved = (result.members || []).reduce((sum, m) => sum + (Number(m.pulled) || 0) + (Number(m.pushed) || 0), 0);
    rounds.push({ ...result, moved });
    state.joinStates[M1].push((result.members || []).find((m) => m.instanceId === M1)?.state);
    state.joinStates[M2].push((result.members || []).find((m) => m.instanceId === M2)?.state);
    state.pruned += Number(result.pruned) || 0;
    if (moved === 0 && result.members.length > 0 && result.members.every((m) => m.state === 'synced')) quiet += 1;
    else quiet = 0;
  }
  return rounds;
}

function countRows(db, table) {
  return Number(db.prepare(`SELECT count(*) AS c FROM "${table}"`).get().c) || 0;
}

function digestsOf(db) {
  const out = {};
  for (const table of DIGEST_TABLES) out[table] = v2.digest(db, { table });
  return out;
}

function tombstoneIds(db, table) {
  return db.prepare('SELECT row_id FROM brain_row_clock WHERE table_name = ? AND deleted = 1 ORDER BY row_id ASC').all(table)
    .map((row) => String(row.row_id));
}

function conflictReasons(db) {
  return db.prepare('SELECT reason, count(*) AS c FROM brain_sync_conflicts GROUP BY reason ORDER BY reason ASC').all();
}

// ------------------------------------------------------------------------------------------------

let bootTimeError = null;

before(async () => {
  root = makeRoot('e2e');
  templatePath = ensureTemplate({});

  // --- the hub IS the brain singleton (createJoinSnapshot backs up brain.getDb()) ---
  const hubDir = path.join(root, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  const hubPath = path.join(hubDir, 'memda-brain.db');
  fs.copyFileSync(templatePath, hubPath);
  fs.chmodSync(hubPath, 0o600);
  brain.closeDb(true);
  const hubDb = brain.initDb(hubPath);
  setIdentity(hubDb, HUB);
  clearReplicated(hubDb);
  buildHub(hubDb);

  // --- the two members: bare handles on their own clones ---
  const m1Dir = path.join(root, 'member-1');
  const m2Dir = path.join(root, 'member-2');
  fs.mkdirSync(m1Dir, { recursive: true });
  fs.mkdirSync(m2Dir, { recursive: true });
  const m1Db = openMemberBrain(m1Dir, 'memda-brain.db', M1);
  buildMemberOne(m1Db);
  const m2Db = openMemberBrain(m2Dir, 'memda-brain.db', M2);
  buildMemberTwo(m2Db);

  _resetMemorySyncStateForTests();
  _resetMemberJoinStateForTests();
  memorySyncApi.register();

  state.hubDb = hubDb;
  state.m1Db = m1Db;
  state.m2Db = m2Db;
  state.joinStates = { [M1]: [], [M2]: [] };
  state.pruned = 0;
  // Sample every node at each end-of-round prune call (see makeHubMemda's onPrune).
  state.pruneCaptures = [];
  const nodesByName = () => ({ [HUB]: hubDb, [M1]: m1Db, [M2]: m2Db });
  state.hubMemda = makeHubMemda({
    db: hubDb,
    brainDir: hubDir,
    onPrune: () => {
      const nodes = nodesByName();
      state.pruneCaptures.push({
        at: new Date().toISOString(),
        digests: Object.fromEntries(Object.entries(nodes).map(([name, node]) => [name, digestsOf(node)])),
        entityTombstones: Object.fromEntries(Object.entries(nodes).map(([name, node]) => [name, tombstoneIds(node, 'entities')])),
      });
    },
  });
  state.readChunk = makeInjectingReadChunk(hubDb);
  const m1Memda = makeMemberMemda({ db: m1Db, brainDir: m1Dir, dataDir: m1Dir, finishImportOnPoll: 2 });
  const m2Memda = makeMemberMemda({ db: m2Db, brainDir: m2Dir, dataDir: m2Dir, finishImportOnPoll: 2 });
  state.m1Memda = m1Memda;
  state.m2Memda = m2Memda;
  state.hubFetch = makeHubFetch({
    [M1_URL]: { ctmDir: m1Dir, memda: m1Memda },
    [M2_URL]: { ctmDir: m2Dir, memda: m2Memda },
  });

  const startedAt = Date.now();
  try {
    state.rounds = await runUntilQuiet();
  } catch (err) {
    bootTimeError = err;
    throw err;
  }
  state.joinMs = Date.now() - startedAt;
  state.finalDigests = { [HUB]: digestsOf(hubDb), [M1]: digestsOf(m1Db), [M2]: digestsOf(m2Db) };
  console.log(`[memory-sync-e2e] join + convergence: ${state.rounds.length} rounds, ${state.joinMs} ms; pruned=${state.pruned}`);
  console.log(`[memory-sync-e2e] member states: m1=${JSON.stringify(state.joinStates[M1])} m2=${JSON.stringify(state.joinStates[M2])}`);
});

after(async () => {
  try { brain.closeDb(true); } catch { /* expected: the hub singleton may already be closed */ }
  for (const db of openDbs.splice(0)) {
    try { db.close(); } catch { /* expected: a test may already have closed its handle */ }
  }
  await settle();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('e2e: a real join + the star feed on hub + 2 members', () => {
  it('booted without a wire error', () => {
    assert.equal(bootTimeError, null);
  });

  it('every member walked the join state machine (join_import -> join_done) and then synced', () => {
    for (const member of [M1, M2]) {
      const seen = state.joinStates[member];
      assert.ok(seen.includes('join_import'), `${member} must report join_import: ${JSON.stringify(seen)}`);
      assert.ok(seen.includes('join_done'), `${member} must report join_done: ${JSON.stringify(seen)}`);
      assert.equal(seen[seen.indexOf('join_done') + 1], 'synced', `${member} must be synced on the round right after join_done: ${JSON.stringify(seen)}`);
      assert.equal(seen[seen.length - 1], 'synced', `${member} must end synced: ${JSON.stringify(seen)}`);
      assert.ok(!seen.includes('join_failed'), `${member} must never report join_failed`);
    }
    // The member brains themselves recorded a finished import.
    assert.equal(join.joinStatus(state.m1Db).state, 'done');
    assert.equal(join.joinStatus(state.m2Db).state, 'done');
    assert.equal(state.m1Memda.importRuns, 1, 'the import job ran once for member-1');
    assert.equal(state.m2Memda.importRuns, 1, 'the import job ran once for member-2');
  });

  it('the four-table convergence digest is IDENTICAL on the hub and both members', () => {
    const expected = { memories: HUB_IMESSAGE + HUB_NOTES + LIVE_DURING_JOIN + M1_UNIQUE + M2_MEMORIES, knowledge: HUB_KNOWLEDGE + HUB_SUPERSEDE + M1_KNOWLEDGE, entities: HUB_ENTITIES, people: 0 };
    for (const table of DIGEST_TABLES) {
      const hubDigest = state.finalDigests[HUB][table];
      assert.equal(hubDigest.count, expected[table], `${table}: hub digest count`);
      for (const member of [M1, M2]) {
        assert.equal(state.finalDigests[member][table].count, expected[table], `${table}: ${member} digest count`);
        assert.deepEqual(state.finalDigests[member][table].buckets, hubDigest.buckets, `${table}: ${member} digest must equal the hub's`);
      }
    }
    assert.deepEqual({ memories: countRows(state.hubDb, 'memories'), knowledge: countRows(state.hubDb, 'knowledge'), entities: countRows(state.hubDb, 'entities'), people: countRows(state.hubDb, 'people') }, expected);
  });

  it('the hub\'s superseded knowledge pair arrives on both members with its pointer', () => {
    const hubPointer = state.hubDb.prepare('SELECT superseded_by FROM knowledge WHERE id = ?').get(hubSuperId(0));
    assert.equal(hubPointer.superseded_by, hubSuperId(1), 'the hub row points FORWARD at the later row');
    const hubRowid = state.hubDb.prepare('SELECT rowid AS rid FROM knowledge WHERE id = ?').get(hubSuperId(0)).rid;
    const targetRowid = state.hubDb.prepare('SELECT rowid AS rid FROM knowledge WHERE id = ?').get(hubSuperId(1)).rid;
    assert.ok(targetRowid > hubRowid, 'the target has the larger rowid (the live snapshot\'s shape)');
    for (const [name, db] of [[M1, state.m1Db], [M2, state.m2Db]]) {
      assert.equal(db.prepare('SELECT superseded_by FROM knowledge WHERE id = ?').get(hubSuperId(0)).superseded_by, hubSuperId(1),
        `${name} must carry the hub pointer after the join`);
    }
  });

  it('member-1\'s colliding guids carry the hub ids (re-keyed by the import)', () => {
    for (let guid = 0; guid < M1_COLLIDE; guid += 1) {
      assert.equal(state.m1Db.prepare('SELECT 1 AS hit FROM memories WHERE id = ?').get(m1MemoryId(guid)), undefined,
        `the local id ${m1MemoryId(guid)} must be gone after the re-key`);
      const row = state.m1Db.prepare("SELECT id FROM memories WHERE source = 'imessage' AND source_id = ?").get(GUID(guid));
      assert.equal(row?.id, hubGuidId(guid), `${GUID(guid)} must carry the hub id on member-1`);
    }
    // …and exactly one row per guid-0..1049 (no duplicate identity pair anywhere).
    const dupes = state.m1Db.prepare(`SELECT source, source_id, count(*) AS c FROM memories WHERE source_id IS NOT NULL GROUP BY source, source_id HAVING c > 1`).all();
    assert.deepEqual(dupes, []);
    // The knowledge rows that cited a colliding local id now name the hub id.
    for (let i = 0; i < M1_KNOWLEDGE_REKEYED; i += 1) {
      const row = state.m1Db.prepare('SELECT source_memory_ids FROM knowledge WHERE id = ?').get(m1KnowledgeId(i));
      assert.deepEqual(JSON.parse(row.source_memory_ids), [hubGuidId(REKEY_GUIDS[i])], `${m1KnowledgeId(i)} must name the hub id`);
    }
    // The member-only citations were left alone.
    const kept = state.m1Db.prepare('SELECT source_memory_ids FROM knowledge WHERE id = ?').get(m1KnowledgeId(M1_KNOWLEDGE_REKEYED));
    assert.deepEqual(JSON.parse(kept.source_memory_ids), [m1MemoryId(M1_UNIQUE_START + M1_KNOWLEDGE_REKEYED)]);
  });

  it('member-1\'s unique rows and member-2\'s rows exist on all three nodes with their original origins', () => {
    for (let guid = M1_UNIQUE_START; guid < M1_UNIQUE_START + M1_UNIQUE; guid += 1) {
      const id = m1MemoryId(guid);
      for (const [name, db] of [[HUB, state.hubDb], [M1, state.m1Db], [M2, state.m2Db]]) {
        assert.ok(db.prepare('SELECT 1 AS hit FROM memories WHERE id = ?').get(id), `${name} must hold ${id}`);
        const clock = db.prepare('SELECT origin_instance_id FROM brain_row_clock WHERE table_name = ? AND row_id = ?').get('memories', id);
        assert.equal(clock.origin_instance_id, M1, `${id} must keep origin ${M1} on ${name}`);
      }
    }
    for (let i = 0; i < M2_MEMORIES; i += 1) {
      const id = m2MemoryId(i);
      for (const [name, db] of [[HUB, state.hubDb], [M1, state.m1Db], [M2, state.m2Db]]) {
        assert.ok(db.prepare('SELECT 1 AS hit FROM memories WHERE id = ?').get(id), `${name} must hold ${id}`);
        const clock = db.prepare('SELECT origin_instance_id FROM brain_row_clock WHERE table_name = ? AND row_id = ?').get('memories', id);
        assert.equal(clock.origin_instance_id, M2, `${id} must keep origin ${M2} on ${name}`);
      }
      // member-2's rows reached member-1 THROUGH the hub: no box↔box link exists, so the
      // origin on member-1 is still member-2's and the clock is the one the hub relayed.
      const onHub = state.hubDb.prepare('SELECT origin_seq FROM brain_row_clock WHERE table_name = ? AND row_id = ?').get('memories', id);
      const onM1 = state.m1Db.prepare('SELECT origin_seq FROM brain_row_clock WHERE table_name = ? AND row_id = ?').get('memories', id);
      assert.equal(Number(onM1.origin_seq), Number(onHub.origin_seq), `${id} must arrive on member-1 with the hub-relayed clock`);
    }
    // member-1's own knowledge rows reached the far side too.
    for (let i = 0; i < M1_KNOWLEDGE; i += 1) {
      assert.ok(state.hubDb.prepare('SELECT 1 AS hit FROM knowledge WHERE id = ?').get(m1KnowledgeId(i)), `the hub must hold ${m1KnowledgeId(i)}`);
      assert.ok(state.m2Db.prepare('SELECT 1 AS hit FROM knowledge WHERE id = ?').get(m1KnowledgeId(i)), `member-2 must hold ${m1KnowledgeId(i)}`);
    }
  });

  it('brain_sync_conflicts carries zero memory_identity_conflict rows on every node', () => {
    for (const [name, db] of [[HUB, state.hubDb], [M1, state.m1Db], [M2, state.m2Db]]) {
      const conflicts = conflictReasons(db);
      assert.equal(conflicts.filter((row) => row.reason === 'memory_identity_conflict').length, 0, `${name}: ${JSON.stringify(conflicts)}`);
    }
  });

  it('readMembership is set on both members and null on the hub', () => {
    for (const [name, db] of [[M1, state.m1Db], [M2, state.m2Db]]) {
      const membership = v2.readMembership(db);
      assert.equal(membership?.role, 'member', `${name} must be a member`);
      assert.equal(membership?.homeInstanceId, HUB, `${name}'s home is the hub`);
    }
    assert.equal(v2.readMembership(state.hubDb), null, 'the hub never marks itself a member');
  });

  it('rows the hub wrote while member-1 was still joining arrive by the normal feed', () => {
    assert.equal(state.readChunk.injected, true, 'the transfer-time write must have happened');
    assert.equal(state.injectedDuringJoinPhase, 'transfer', `the hub wrote during member-1's join_transfer phase, saw ${state.injectedDuringJoinPhase}`);
    // They are NOT in the snapshot the member imported (the snapshot predates them)…
    const snapshotDir = path.join(root, 'hub', 'sync-join');
    assert.ok(fs.existsSync(snapshotDir), 'the home kept its sync-join directory');
    for (let i = 0; i < LIVE_DURING_JOIN; i += 1) {
      assert.ok(state.m1Db.prepare('SELECT 1 AS hit FROM memories WHERE id = ?').get(hubLiveId(i)), `member-1 must hold ${hubLiveId(i)}`);
      const clock = state.m1Db.prepare('SELECT origin_instance_id FROM brain_row_clock WHERE table_name = ? AND row_id = ?').get('memories', hubLiveId(i));
      assert.equal(clock.origin_instance_id, HUB, `${hubLiveId(i)} must keep origin ${HUB}`);
      assert.ok(state.m2Db.prepare('SELECT 1 AS hit FROM memories WHERE id = ?').get(hubLiveId(i)), `member-2 must hold ${hubLiveId(i)} too`);
    }
  });

  it('reports the round count and wall time for the join + convergence', () => {
    assert.ok(state.rounds.length > 0 && state.rounds.length <= 60, `bounded rounds, saw ${state.rounds.length}`);
    assert.equal(state.finalDigests[HUB].memories.count, HUB_IMESSAGE + HUB_NOTES + LIVE_DURING_JOIN + M1_UNIQUE + M2_MEMORIES);
    console.log(`[memory-sync-e2e] ${state.rounds.length} rounds, ${state.joinMs} ms, hub tombstones pruned=${state.pruned}`);
  });
});

describe('e2e: steady state and the tombstone rule', () => {
  const steady = { archiveIds: [], deletedEntityIds: [], extraDeletedIds: [], rounds: [], pruned: 0, captureIndex: 0, capture: null };

  before(async () => {
    // 10 new rows on member-2, 5 hub memories archived, 3 hub entities deleted.
    for (let i = 0; i < 10; i += 1) insertMemory(state.m2Db, `m2-steady-${i}`, { source: 'claude-memory', sourceId: `m2-steady-${i}` });
    steady.archiveIds = [0, 1, 2, 3, 4].map(hubGuidId);
    for (const id of steady.archiveIds) {
      state.hubDb.prepare('UPDATE memories SET archived_at = ? WHERE id = ?').run('2026-10-31T12:00:00.000Z', id);
    }
    steady.deletedEntityIds = [0, 1, 2].map(hubEntityId);
    for (const id of steady.deletedEntityIds) state.hubDb.prepare('DELETE FROM entities WHERE id = ?').run(id);

    // The FIRST pruned round of this describe is the one that carried every steady-state change.
    steady.captureIndex = state.pruneCaptures.length;
    const before = state.pruned;
    steady.rounds = await runUntilQuiet();
    steady.pruned = state.pruned - before;
    steady.capture = state.pruneCaptures[steady.captureIndex] || null;
    steady.digests = { [HUB]: digestsOf(state.hubDb), [M1]: digestsOf(state.m1Db), [M2]: digestsOf(state.m2Db) };
    console.log(`[memory-sync-e2e] steady state: ${steady.rounds.length} rounds, hub pruned=${steady.pruned}; prune captures=${state.pruneCaptures.length}`);
  });

  // The write and the archive converge completely: content, origin and watch column are on all
  // three nodes, and the digest agrees on every table nothing was deleted in.
  it('the write and the archive converge: new rows, origin and archived_at on all three nodes', () => {
    assert.equal(countRows(state.hubDb, 'memories'), HUB_IMESSAGE + HUB_NOTES + LIVE_DURING_JOIN + M1_UNIQUE + M2_MEMORIES + 10);
    assert.equal(countRows(state.hubDb, 'entities'), HUB_ENTITIES - steady.deletedEntityIds.length);
    // The new member-2 rows are everywhere, with member-2's origin.
    for (let i = 0; i < 10; i += 1) {
      for (const [name, db] of [[HUB, state.hubDb], [M1, state.m1Db], [M2, state.m2Db]]) {
        const clock = db.prepare('SELECT origin_instance_id FROM brain_row_clock WHERE table_name = ? AND row_id = ?').get('memories', `m2-steady-${i}`);
        assert.equal(clock?.origin_instance_id, M2, `m2-steady-${i} must be on ${name} with origin ${M2}`);
      }
    }
    // …and the archive propagated as a watch-column update.
    for (const id of steady.archiveIds) {
      for (const [name, db] of [[HUB, state.hubDb], [M1, state.m1Db], [M2, state.m2Db]]) {
        assert.equal(db.prepare('SELECT archived_at FROM memories WHERE id = ?').get(id)?.archived_at, '2026-10-31T12:00:00.000Z', `${id} archived_at on ${name}`);
      }
    }
    // Digest equality on all four tables (live rows; tombstone pruning is per-node bookkeeping).
    for (const table of ['memories', 'knowledge', 'entities', 'people']) {
      for (const member of [M1, M2]) {
        assert.deepEqual(steady.digests[member][table].buckets, steady.digests[HUB][table].buckets, `${table}: ${member} digest must equal the hub's`);
      }
    }
  });

  // Held at the instant the hub decided the world had converged, then the maintenance prune
  // took the hub's copy of the tombstones away. Both halves are asserted here so the divergence
  // cannot be mistaken for a propagation failure.
  it('the three entity deletes are tombstones on every node before the hub prunes its own', () => {
    assert.ok(steady.capture, 'the hub ran its end-of-round prune at least once');
    // (1) At the round's own convergence point the tombstone was on all three nodes and the
    //     `entities` digest was identical everywhere — the feed DID carry the deletes.
    for (const id of steady.deletedEntityIds) {
      for (const name of [HUB, M1, M2]) {
        assert.ok(steady.capture.entityTombstones[name].includes(id), `${name} must hold the tombstone for ${id} at the convergence point`);
      }
    }
    for (const member of [M1, M2]) {
      assert.deepEqual(steady.capture.digests[member].entities.buckets, steady.capture.digests[HUB].entities.buckets,
        `${member}: the entities digest was identical to the hub's before the hub pruned`);
    }
    // (2) …then the hub's own prune removed its copies, while the members keep theirs.
    for (const id of steady.deletedEntityIds) {
      for (const [name, db] of [[HUB, state.hubDb], [M1, state.m1Db], [M2, state.m2Db]]) {
        assert.equal(db.prepare('SELECT 1 AS hit FROM entities WHERE id = ?').get(id), undefined, `${id} must be gone on ${name}`);
      }
      for (const [name, db] of [[M1, state.m1Db], [M2, state.m2Db]]) {
        const clock = db.prepare('SELECT deleted, origin_instance_id FROM brain_row_clock WHERE table_name = ? AND row_id = ?').get('entities', id);
        assert.equal(Number(clock?.deleted), 1, `${name} must hold the tombstone for ${id}`);
        assert.equal(clock.origin_instance_id, HUB, `the tombstone for ${id} keeps the hub origin on ${name}`);
      }
    }
    assert.ok(steady.pruned >= steady.deletedEntityIds.length, `the hub pruned its tombstones, pruned=${steady.pruned}`);
    assert.deepEqual(tombstoneIds(state.hubDb, 'entities').filter((id) => steady.deletedEntityIds.includes(id)), [], 'the hub no longer holds those tombstones');
  });

  // ----------------------------------------------------------------------------------------------
  // REPORTED PRODUCT DEFECT (not fixed here).
  //
  // `runBrainMemberRound` (lib/memory-sync.js:530) calls the hub's `prune-tombstones` at the end of
  // EVERY round in which all members ended 'synced'. `pruneTombstones` (packages/agent/brain/brain-sync-v2.js:476)
  // then DELETEs the hub's own tombstone clock rows; nothing ever prunes a member's. `digest`
  // (packages/agent/brain/brain-sync-v2.js:520) folds `brain_row_clock` INCLUDING `deleted = 1` rows, so from
  // the first delete onward the hub's digest can never equal its members' — which is exactly the
  // failure condition of `bin/memory-sync-verify.js` ("any member's digest differs from the
  // hub's after quiescence") and contradicts the stated invariant ("identical on every member: … rows + tombstones").
  // This test pins the divergence so a fix is visible; it does not assert that it is correct.
  it('after the hub prunes its own tombstones: the four-table digest is identical on all three nodes', () => {
    // (Was a pinned defect: the digest hashed tombstones, so the hub's own prune made it differ. The
    // digest now covers live rows only — a missed delete still shows as an extra live row.)
    for (const table of ['memories', 'knowledge', 'entities', 'people']) {
      const hub = v2.digest(state.hubDb, { table });
      for (const [name, db] of [[M1, state.m1Db], [M2, state.m2Db]]) {
        assert.deepEqual(v2.digest(db, { table }).buckets, hub.buckets, `${table}: ${name} digest must equal the hub's after the prune`);
      }
    }
  });

  it('a member prunes its own tombstones by age (no member vectors on a member)', () => {
    const farFuture = Date.now() + 40 * 24 * 60 * 60 * 1000;
    const res = v2.pruneTombstones(state.m1Db, { now: farFuture });
    assert.equal(res.mode, 'age');
    assert.ok(res.pruned >= steady.deletedEntityIds.length, 'the member drops tombstones older than the rejoin window');
  });

  it('pruneTombstones holds a fresh tombstone back until both member vectors cover it', async () => {
    // Three fresh hub tombstones, written AFTER the last round — no member has reported them.
    for (let i = 0; i < 3; i += 1) insertEntity(state.hubDb, `h-tomb-${i}`, `T${i}`);
    steady.extraDeletedIds = [0, 1, 2].map((i) => `h-tomb-${i}`);
    for (const id of steady.extraDeletedIds) state.hubDb.prepare('DELETE FROM entities WHERE id = ?').run(id);

    assert.deepEqual(v2.pruneTombstones(state.hubDb, {}), { ok: true, pruned: 0 }, 'a tombstone no member has passed is held');
    assert.deepEqual(tombstoneIds(state.hubDb, 'entities').filter((id) => steady.extraDeletedIds.includes(id)).sort(), [...steady.extraDeletedIds].sort(), 'the tombstones are still here');

    // One round: the hub pushes them, both members report a covering vector, the round prunes.
    const round = await runRound();
    assert.equal(round.pruned, steady.extraDeletedIds.length, `the round's own prune call removes exactly the covered tombstones, pruned=${round.pruned}`);
    assert.deepEqual(tombstoneIds(state.hubDb, 'entities').filter((id) => steady.extraDeletedIds.includes(id)), [], 'the hub tombstones are gone once every member covers them');
    for (const [name, db] of [[M1, state.m1Db], [M2, state.m2Db]]) {
      assert.deepEqual(tombstoneIds(db, 'entities').filter((id) => steady.extraDeletedIds.includes(id)).sort(), [...steady.extraDeletedIds].sort(), `${name} still holds them`);
    }
    // Idempotent: nothing left to prune.
    assert.deepEqual(v2.pruneTombstones(state.hubDb, {}), { ok: true, pruned: 0 });
  });
});

// ------------------------------------------------------------------------------------------------
// The STORAGE-BRAND
// HANDSHAKE between two instances, over the real route tables of both path families.
//
// Two fixtures, each with its OWN settings seam, data dir, Memda stub and conversation store, dial
// each other exactly as the fleet does: A holds the build brand (settings.storage_brand unset), B
// holds 'other-brand'. Every route of the brain family, the join family and the conversation family
// must refuse the foreign brand with 409 storage_brand_mismatch BEFORE any body read, any file write
// or any forward — and must carry its own brand on the response either way. With the brands equal
// the same exchanges answer 200 and the fleet still converges (the describe above is the convergence
// proof; its member route tables answer with the build brand, so it runs through this gate).

const brandMod = require('@memda/shared/storage-brand');
const conversationSyncApi = require('../lib/api/conversation-sync-routes');
const conversationStore = require('../lib/conversation-store-v2');
const conversationSync = require('../lib/conversation-sync');

const BRAND_HEADER = brandMod.STORAGE_BRAND_HEADER.toLowerCase();
const OWNER_ACTIONS = {
  conversationSyncVector: (store, opts) => conversationSync.ownerVector(store, opts),
  conversationSyncChanges: (store, opts) => conversationSync.ownerChanges(store, opts),
  conversationSyncApply: (store, opts) => conversationSync.ownerApply(store, opts),
};

function makeConversationStore(instanceId) {
  const conv = new Database(':memory:');
  conv.exec(`
    CREATE TABLE instance_identity (instance_id TEXT PRIMARY KEY, created_at TEXT, host_fingerprint TEXT, source TEXT);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
    CREATE TABLE conversation_projection_deletes_v2 (
      delete_id     INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id    TEXT NOT NULL,
      stable_key    TEXT,
      deleted_at_ms INTEGER NOT NULL,
      published_at_ms INTEGER
    ) STRICT;
  `);
  conv.prepare('INSERT INTO instance_identity(instance_id, created_at, host_fingerprint, source) VALUES (?,?,?,?)')
    .run(instanceId, new Date().toISOString(), 'fp', 'test');
  conversationStore.ensureConversationStoreV2(conv);
  openDbs.push(conv);
  return conv;
}

// One instance fixture. `brand` is MUTABLE: it is what this instance's settings seam answers with,
// so a test can migrate the instance to another brand mid-flight (null == settings.storage_brand unset
// == the build brand).
function makeBrandInstance({ instanceId, brand, dir }) {
  fs.mkdirSync(dir, { recursive: true });
  const node = {
    instanceId,
    brand,
    dir,
    vector: { [instanceId]: 7 },
    conversationDb: makeConversationStore(instanceId),
    memda: {
      calls: [],
      async requestJson(pathname) {
        node.memda.calls.push(pathname);
        const reply = (status, json) => ({ status, headers: {}, body: JSON.stringify(json), json });
        if (pathname.startsWith('/api/memda/sync/v2/vector')) return reply(200, { ok: true, instanceId, vector: node.vector, clockSeedDone: true });
        if (pathname.startsWith('/api/memda/sync/v2/changes')) return reply(200, { ok: true, entries: [], more: false });
        if (pathname.startsWith('/api/memda/sync/v2/apply')) return reply(200, { ok: true, applied: 0, skipped: 0, conflicts: 0, vector: node.vector });
        if (pathname.startsWith('/api/memda/sync/v2/join/status')) return reply(200, { ok: true, state: 'done' });
        return reply(404, { ok: false, error: 'not_found' });
      },
    },
  };
  node.dbModule = {
    getSetting: (key, fallback) => (key === brandMod.STORAGE_BRAND_SETTING ? node.brand : fallback),
  };
  return node;
}

// `from` is the CALLER (its brand goes on the request); `noBrand` sends no brand header at all.
async function dial(target, pathname, { from = target, method = 'GET', body, headers = {}, noBrand = false } = {}) {
  memorySyncApi.configure({ dataDir: target.dir, memdaClient: target.memda, readJsonRequestBody, sendJsonResponse, dbModule: target.dbModule });
  conversationSyncApi.configure({
    dbModule: target.dbModule,
    readJsonRequestBody,
    sendJsonResponse,
    seedPageLimit: 5,
    runMutation: (action, args) => OWNER_ACTIONS[action](target.conversationDb, args[0]),
  });
  const callerBrand = from.brand || brandMod.STORAGE_BRAND;
  const allHeaders = noBrand ? { ...headers } : { [brandMod.STORAGE_BRAND_HEADER]: callerBrand, ...headers };
  const req = makeReq({ method, headers: allHeaders, chunks: body === undefined ? [] : [JSON.stringify(body)] });
  const res = makeRes();
  const handled = await dispatchApi(req, res, new URL(pathname, 'http://127.0.0.1'));
  assert.equal(handled, true, `${method} ${pathname} is registered`);
  return { status: res.status, body: res.body, brand: res.headers[BRAND_HEADER] ?? null };
}

describe('the storage-brand handshake between two instances', () => {
  let brandRoot = null;
  let A = null; // settings.storage_brand UNSET -> the build brand
  let B = null; // settings.storage_brand = 'other-brand'

  before(() => {
    brandRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memory-sync-brand-'));
    A = makeBrandInstance({ instanceId: 'inst-a', brand: null, dir: path.join(brandRoot, 'a') });
    B = makeBrandInstance({ instanceId: 'inst-b', brand: 'other-brand', dir: path.join(brandRoot, 'b') });
    // The brain/join family is registered by the file's own before(); the conversation feed is not
    // used by the convergence fixture above, so its three routes are registered here, once.
    conversationSyncApi.register();
  });

  after(async () => {
    await settle();
    if (brandRoot) fs.rmSync(brandRoot, { recursive: true, force: true });
  });

  it('A dialling B is refused on the brain AND the conversation feed, with mine/theirs and B\'s brand on the 409', async () => {
    for (const pathname of ['/api/sync/brain/v2/vector', '/api/sync/conversation/v2/vector']) {
      const res = await dial(B, pathname, { from: A });
      assert.equal(res.status, 409, `${pathname}: ${JSON.stringify(res.body)}`);
      assert.deepEqual(res.body, { ok: false, error: 'storage_brand_mismatch', mine: 'other-brand', theirs: brandMod.STORAGE_BRAND }, pathname);
      assert.equal(res.brand, 'other-brand', `${pathname} answers with the brand it holds`);
    }
  });

  it('B dialling A is refused the other way round; a request with no brand at all reports theirs:null', async () => {
    for (const pathname of ['/api/sync/brain/v2/vector', '/api/sync/conversation/v2/vector']) {
      const res = await dial(A, pathname, { from: B });
      assert.equal(res.status, 409, `${pathname}: ${JSON.stringify(res.body)}`);
      assert.deepEqual(res.body, { ok: false, error: 'storage_brand_mismatch', mine: brandMod.STORAGE_BRAND, theirs: 'other-brand' }, pathname);
      assert.equal(res.brand, brandMod.STORAGE_BRAND, `${pathname} answers with the brand it holds`);

      const bare = await dial(A, pathname, { noBrand: true });
      assert.equal(bare.status, 409, `${pathname}: ${JSON.stringify(bare.body)}`);
      assert.deepEqual(bare.body, { ok: false, error: 'storage_brand_mismatch', mine: brandMod.STORAGE_BRAND, theirs: null }, pathname);
    }
  });

  it('a foreign-brand peer writes nothing — no forward, no file, no conversation row', async () => {
    const rowCount = (node) => node.conversationDb.prepare('SELECT COUNT(*) AS n FROM conversation_item_clock').get().n;
    for (const [target, from] of [[B, A], [A, B]]) {
      const before = { a: rowCount(A), b: rowCount(B), memdas: A.memda.calls.length + B.memda.calls.length };
      const posted = await dial(target, '/api/sync/conversation/v2/apply', {
        from, method: 'POST', body: { sourceInstanceId: from.instanceId, entries: [{ origin: from.instanceId, originSeq: 1, item: { stableKey: 'k1' } }] },
      });
      assert.equal(posted.status, 409, JSON.stringify(posted.body));
      const chunked = await dial(target, '/api/sync/brain/v2/join/chunk', {
        from,
        method: 'POST',
        body: { joinId: 'join-brand', index: 0, total: 1, chunkBytes: 1, fileBytes: 1, fileSha256: 'a'.repeat(64), dataBase64: 'eA==' },
      });
      assert.equal(chunked.status, 409, JSON.stringify(chunked.body));
      assert.equal(rowCount(A), before.a, 'A wrote no conversation row');
      assert.equal(rowCount(B), before.b, 'B wrote no conversation row');
      assert.equal(A.memda.calls.length + B.memda.calls.length, before.memdas, 'nothing was forwarded to any Memda');
      assert.equal(fs.existsSync(path.join(target.dir, 'sync-inbox')), false, 'no sync-inbox was created on the refusing node');
    }
  });

  it('with both instances on the same brand the same exchanges answer 200 and the reply carries the brand', async () => {
    try {
      A.brand = brandMod.STORAGE_BRAND;
      B.brand = brandMod.STORAGE_BRAND;
      const brain = await dial(B, '/api/sync/brain/v2/vector', { from: A });
      assert.equal(brain.status, 200, JSON.stringify(brain.body));
      assert.equal(brain.brand, brandMod.STORAGE_BRAND);
      assert.deepEqual(brain.body.vector, B.vector, 'B\'s own vector came back');

      const conversation = await dial(B, '/api/sync/conversation/v2/vector', { from: A });
      assert.equal(conversation.status, 200, JSON.stringify(conversation.body));
      assert.equal(conversation.brand, brandMod.STORAGE_BRAND);
      assert.equal(conversation.body.instanceId, 'inst-b');

      // ...and the reverse direction, so neither side is the only one that accepts a same-brand dial.
      const back = await dial(A, '/api/sync/brain/v2/vector', { from: B });
      assert.equal(back.status, 200, JSON.stringify(back.body));
      assert.equal(back.brand, brandMod.STORAGE_BRAND);
      assert.deepEqual(back.body.vector, A.vector);
    } finally {
      A.brand = null;
      B.brand = 'other-brand';
    }
  });

  it('the converged fleet keeps syncing through the handshake (a whole round, no brand_mismatch)', async () => {
    const round = await runRound();
    assert.deepEqual(round.members.map((m) => m.state), ['synced', 'synced'],
      `a same-brand fleet must sync, not refuse: ${JSON.stringify(round.members)}`);
    assert.equal(round.pruned, 0, 'nothing was left to prune');
  });
});

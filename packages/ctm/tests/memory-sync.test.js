'use strict';

// The hub's
// v2 brain replica round, driven against REAL v2 stores (packages/agent/brain/brain-sync-v2.js over temp
// better-sqlite3 brains).
//
// Every brain is a temp file (packages/agent/tests/helpers/temp-brain-db), never the real ~/.memda
// brain and never a live port. process.env is never touched — the flag and the credentials are
// passed as explicit deps, exactly as runBrainMemberRound accepts them.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { ensureTemplate } = require('@memda/agent/tests/helpers/temp-brain-db');
const v2 = require('@memda/agent/brain/brain-sync-v2');
const store = require('@memda/agent/brain/brain-sync-store');
const { syncMemberBrainOnce, syncMemberConversationOnce, runBrainMemberRound, memorySyncStatus, _resetMemorySyncStateForTests } = require('../lib/memory-sync');
const { _resetMemberJoinStateForTests } = require('../lib/memory-join');
const conversationStore = require('../lib/conversation-store-v2');
const conversationSync = require('../lib/conversation-sync');
const brandMod = require('@memda/shared/storage-brand');
const { STORAGE_BRAND, STORAGE_BRAND_HEADER } = brandMod;
const { registerMemorySyncCustodyContracts } = require('./helpers/agent-memory-sync-custody-contracts');

const HUB = 'hub-inst';
const M1 = 'member-1';
const M2 = 'member-2';

let testDir = null;
let templatePath = null;
const openDbs = [];

function openBrain(name, instanceId) {
  if (!templatePath) {
    templatePath = ensureTemplate({});
  }
  const target = path.join(testDir, name);
  fs.copyFileSync(templatePath, target);
  // The template cache publishes the file 0444 (read-only); copyFileSync carries that mode over, so
  // the clone must be made writable before SQLite can open it for write.
  fs.chmodSync(target, 0o600);
  const db = new Database(target);
  db.pragma('journal_mode = WAL');
  db.prepare(`INSERT INTO brain_local_identity (id, instance_id) VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET instance_id = excluded.instance_id`).run(instanceId);
  db.prepare(`INSERT INTO kv_store (key, value, updated_at) VALUES ('brain_instance_identity', ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(JSON.stringify({ instanceId }));
  db.prepare("DELETE FROM owner WHERE key = 'instance_id'").run();
  for (const table of ['memories', 'knowledge', 'entities', 'people', 'brain_row_clock',
    'brain_member_vv', 'brain_sync_conflicts', 'brain_vv', 'brain_local_seq']) {
    db.prepare(`DELETE FROM "${table}"`).run();
  }
  // The clock walk is over for a fixture (the 409 gate is exercised separately).
  db.prepare(`INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(store.CLOCK_SEED_KEY, JSON.stringify({ table: 'memories', after: null, done: true }));
  openDbs.push(db);
  return db;
}

// A v2 store wrapper: the real module, plus the counters the acceptance checks read.
function makeStore(db, instanceId, opts = {}) {
  return {
    db,
    instanceId,
    disabled: !!opts.disabled,
    counters: { applyCalls: 0, pruneCalls: 0 },
    readVector: () => v2.readVector(db),
    changesSince: (o) => v2.changesSince(db, o),
    apply: (payload) => {
      const result = v2.applyChanges(db, payload);
      return { count: Number(result.applied) || 0, result };
    },
    recordMemberVector: (payload) => v2.recordMemberVector(db, payload),
    prune: (o) => v2.pruneTombstones(db, o),
  };
}

function insertEntity(db, id, name = id) {
  db.prepare("INSERT INTO entities (id, canonical_name, entity_type, updated_at) VALUES (?, ?, 'person', '2026-01-01T00:00:00.000Z')").run(id, name);
}
function entityNames(db) {
  return db.prepare('SELECT id FROM entities ORDER BY id ASC').all().map((r) => r.id);
}
// Make a fresh member look "already joined": its vector already names the hub origin.
function markJoined(db, hubId) {
  db.prepare('INSERT INTO brain_vv (origin_instance_id, max_seq) VALUES (?, 0) ON CONFLICT(origin_instance_id) DO NOTHING').run(hubId);
}
function markSeedPending(db) {
  db.prepare(`INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(store.CLOCK_SEED_KEY, JSON.stringify({ table: 'entities', after: null, done: false }));
}

// The hub's join snapshot. One tiny file per test process, its real sha256 — the transfer
// leg hashes what it reads, so a bogus digest would (correctly) fail the member's whole-file check.
let joinSnapshot = null;
function ensureJoinSnapshot() {
  if (!joinSnapshot) {
    const bytes = Buffer.from('join-snapshot-payload\n', 'utf8');
    const file = path.join(testDir, 'hub-join-snapshot.db');
    fs.writeFileSync(file, bytes, { mode: 0o600 });
    joinSnapshot = { path: file, bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), vector: { [HUB]: 7 } };
  }
  return joinSnapshot;
}

// A fake fetchImpl: every `<memberUrl>/api/sync/brain/v2/*` request is served by that member's store.
// Adds the member's own join front routes, assembled in memory exactly as the real ones
// assemble on disk (tests/memory-join.test.js drives the REAL handlers). Adds the member's own
// conversation routes (`options.conversation`: origin -> bare CTM store) — the hub speaks to a
// member's CTM directly for transcription history, so there is no Memda proxy on this leg.
function makeFetch(membersByOrigin, options = {}) {
  const calls = [];
  const conversation = options.conversation instanceof Map ? options.conversation : new Map();
  const joins = new Map();
  const joinOf = (origin) => {
    if (!joins.has(origin)) joins.set(origin, { received: new Set(), chunks: new Map(), complete: false, path: null, importCalls: 0, status: options.importState || 'importing' });
    return joins.get(origin);
  };
  const fetchImpl = async (url, opts = {}) => {
    const parsed = new URL(url);
    const st = membersByOrigin.get(parsed.origin);
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ origin: parsed.origin, path: parsed.pathname, method: opts.method || 'GET', body, headers: opts.headers || {} });
    // A member stamps its storage brand on every reply (`options.brands`: origin -> brand,
    // null = a build that sends none) and, with `options.enforceBrand`, refuses a foreign request
    // brand with 409 storage_brand_mismatch exactly as the serving gate does.
    const memberBrand = options.brands instanceof Map && options.brands.has(parsed.origin) ? options.brands.get(parsed.origin) : STORAGE_BRAND;
    const reply = (status, json) => ({ ok: status < 400, status, headers: new Headers(memberBrand ? { [STORAGE_BRAND_HEADER]: memberBrand } : {}), json: async () => json });
    const reqBrand = (opts.headers || {})[STORAGE_BRAND_HEADER] || null;
    if (options.enforceBrand && reqBrand !== memberBrand) {
      return reply(409, { ok: false, error: 'storage_brand_mismatch', mine: memberBrand, theirs: reqBrand });
    }
    // Force one named member route to answer a chosen status/body, so the error-shape
    // checks below can exercise a reply the normal fakes never produce (a 500, a JSON body with no
    // `error`, a body that is not JSON at all — `json: undefined`).
    const fault = options.faults && options.faults[parsed.pathname];
    if (fault) {
      const f = typeof fault === 'function' ? fault({ origin: parsed.origin, pathname: parsed.pathname, method: opts.method || 'GET', body }) : fault;
      return reply(f.status, f.json);
    }
    if (parsed.pathname.startsWith('/api/sync/conversation/v2/')) {
      const cstore = conversation.get(parsed.origin);
      if (!cstore) throw new Error(`unreachable: ${parsed.origin}`);
      // The real route advances this node's clock seed one bounded page per call (never at boot);
      // the stub does the same so the round's 409-style seed gate is exercised, not bypassed.
      conversationStore.seedConversationClockPage(cstore, {});
      switch (parsed.pathname) {
        case '/api/sync/conversation/v2/vector':
          return reply(200, { ok: true, ...conversationSync.readConversationVector(cstore) });
        case '/api/sync/conversation/v2/changes': {
          const page = conversationSync.conversationChangesSince(cstore, { since: body?.since, limit: body?.limit });
          // The real route ships the negotiation flag it read the page under.
          return reply(200, {
            ok: true, entries: page.entries, more: page.more, seedDone: page.seedDone, origin_schema: page.origin_schema,
          });
        }
        case '/api/sync/conversation/v2/apply': {
          // The REAL member route derives the custody context from the principal its auth
          // middleware resolved out of the credential this request actually carried — simulated here
          // from the same headers (`X-CTM-Sync-Peer` + a non-empty bearer), never from the JSON body.
          const peerId = String((opts.headers || {})['X-CTM-Sync-Peer'] || '').trim();
          const bearer = /^bearer\s+\S+$/i.test(String((opts.headers || {}).Authorization || '').trim());
          const context = peerId && bearer ? { kind: 'paired-ctm-service', peer_instance_id: peerId } : null;
          const result = conversationSync.applyConversationChanges(cstore, {
            sourceInstanceId: body?.sourceInstanceId,
            entries: body?.entries || [],
            context,
            originSchema: body?.origin_schema,
          });
          return reply(200, { ok: true, applied: result.applied, skipped: result.skipped, vector: result.vector });
        }
        default:
          return reply(404, { ok: false, error: 'not_found' });
      }
    }
    if (!st) throw new Error(`unreachable: ${parsed.origin}`);
    if (st.disabled) return reply(503, { ok: false, error: 'brain_sync_disabled' });
    switch (parsed.pathname) {
      case '/api/sync/brain/v2/vector':
        return reply(200, { ok: true, ...st.readVector() });
      case '/api/sync/brain/v2/changes': {
        const page = st.changesSince({ since: body?.since, limit: body?.limit });
        if (page.clockSeedDone === false) return reply(409, { ok: false, error: 'clock_seed_pending' });
        return reply(200, { ok: true, entries: page.entries, more: page.more });
      }
      case '/api/sync/brain/v2/apply': {
        st.counters.applyCalls += 1;
        const memberOf = (opts.headers || {})['X-CTM-Memory-Sync-Home'] || '';
        const { result } = st.apply({ sourceInstanceId: body?.sourceInstanceId, entries: body?.entries || [], ...(memberOf ? { memberOf } : {}) });
        return reply(200, { ok: true, ...result });
      }
      case '/api/sync/brain/v2/join/transfer': {
        const j = joinOf(parsed.origin);
        return reply(200, {
          ok: true, joinId: parsed.searchParams.get('joinId'), total: j.total || 0,
          received: Array.from(j.received).sort((a, b) => a - b), complete: j.complete, path: j.path,
        });
      }
      case '/api/sync/brain/v2/join/chunk': {
        const j = joinOf(parsed.origin);
        const data = Buffer.from(String(body?.dataBase64 || ''), 'base64');
        if (options.corruptChunk !== true) j.chunks.set(body.index, data);
        j.received.add(body.index);
        j.total = body.total;
        if (j.received.size >= body.total) {
          const assembled = Buffer.concat(Array.from({ length: body.total }, (_, i) => j.chunks.get(i) || Buffer.alloc(0)));
          const actual = crypto.createHash('sha256').update(assembled).digest('hex');
          if (actual !== body.fileSha256) {
            j.received.clear(); j.chunks.clear();
            return reply(422, { ok: false, error: 'sha256_mismatch' });
          }
          j.complete = true;
          j.path = `/member-inbox/join-${body.joinId}.db`;
          return reply(200, { ok: true, complete: true, path: j.path });
        }
        return reply(200, { ok: true, received: body.index, complete: false });
      }
      case '/api/sync/brain/v2/join/import': {
        const j = joinOf(parsed.origin);
        j.importCalls += 1;
        return reply(202, { ok: true, state: j.status });
      }
      case '/api/sync/brain/v2/join/status': {
        const j = joinOf(parsed.origin);
        return reply(200, { ok: true, joinId: parsed.searchParams.get('joinId'), state: j.status, table: 'memories', imported: 0, rekeyed: 0, error: j.status === 'failed' ? 'import exploded' : null });
      }
      default:
        return reply(404, { ok: false, error: 'not_found' });
    }
  };
  return { fetchImpl, calls, joins };
}

// A fake local Memda client, in the shape lib/memda-client.js's requestJson resolves.
function makeMemda(st, options = {}) {
  const calls = [];
  return {
    calls,
    async requestJson(pathname, opts = {}) {
      const parsed = new URL(pathname, 'http://127.0.0.1');
      const body = opts.body || null;
      calls.push({ path: parsed.pathname, method: opts.method || 'GET', body, query: parsed.searchParams.get('table') });
      const reply = (status, json) => ({ status, headers: {}, body: JSON.stringify(json), json });
      // The local-Memda twin of makeFetch's `faults` seam.
      const fault = options.faults && options.faults[parsed.pathname];
      if (fault) {
        const f = typeof fault === 'function' ? fault({ pathname: parsed.pathname, method: opts.method || 'GET', body }) : fault;
        return reply(f.status, f.json);
      }
      if (st.disabled) return reply(503, { ok: false, error: 'brain_sync_disabled' });
      switch (parsed.pathname) {
        case '/api/memda/sync/v2/vector':
          return reply(200, { ok: true, ...st.readVector() });
        case '/api/memda/sync/v2/changes': {
          const page = st.changesSince({ since: body?.since, limit: body?.limit });
          if (page.clockSeedDone === false) return reply(409, { ok: false, error: 'clock_seed_pending' });
          return reply(200, { ok: true, entries: page.entries, more: page.more });
        }
        case '/api/memda/sync/v2/apply': {
          st.counters.applyCalls += 1;
          const { result } = st.apply({ sourceInstanceId: body?.sourceInstanceId, entries: body?.entries || [] });
          return reply(200, { ok: true, ...result });
        }
        case '/api/memda/sync/v2/member-vector':
          return reply(200, { ok: true, ...st.recordMemberVector(body || {}) });
        case '/api/memda/sync/v2/prune-tombstones':
          st.counters.pruneCalls += 1;
          return reply(200, { ok: true, ...st.prune({}) });
        case '/api/memda/sync/v2/join/snapshot': {
          if (options.seedPending === true) return reply(409, { ok: false, error: 'clock_seed_pending' });
          const snap = ensureJoinSnapshot();
          return reply(200, { ok: true, joinId: options.joinId || 'join-hub-1', path: snap.path, bytes: snap.bytes, sha256: snap.sha256, vector: snap.vector, createdAt: new Date().toISOString() });
        }
        default:
          return reply(404, { ok: false, error: 'not_found' });
      }
    },
  };
}

function machineRow(instanceId, url, extra = {}) {
  return { instanceId, url, urls: [url], enabled: 1, health: 'reachable', ...extra };
}

// --- The conversation half of the round -------------------------------------
// A bare in-memory CTM store: the same `:memory:` fixture tests-integration/conversation-sync.test.js
// uses, reached through the round's injected db MODULE via getDb() — exactly the path production
// takes (server.js hands the worker `db-owner-client`, whose proxy exposes getDb()).
function makeCtmStore(instanceId) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE instance_identity (instance_id TEXT PRIMARY KEY, created_at TEXT, host_fingerprint TEXT, source TEXT);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
    -- Migration v36's delete feed: CTM's own outbound Memda log, created by the ladder rather than
    -- by ensureConversationStoreV2, so the bare fixture must declare it.
    CREATE TABLE conversation_projection_deletes_v2 (
      delete_id     INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id    TEXT NOT NULL,
      stable_key    TEXT,
      deleted_at_ms INTEGER NOT NULL,
      published_at_ms INTEGER
    ) STRICT;
  `);
  db.prepare('INSERT INTO instance_identity(instance_id, created_at, host_fingerprint, source) VALUES (?,?,?,?)')
    .run(instanceId, new Date().toISOString(), 'fp', 'test');
  conversationStore.ensureConversationStoreV2(db);
  openDbs.push(db);
  return db;
}

function ctmItem({ sessionId, turnId, positionKey, text }) {
  const stableKey = crypto.createHash('sha256')
    .update(JSON.stringify([sessionId, turnId, positionKey, 'user_prompt', text])).digest('hex');
  return {
    stableKey, sessionId, turnId, kind: 'user_prompt', text, provenance: 'human', provider: 'claude',
    model: null, createdAtMs: 1_700_000_000_000, positionKey,
  };
}

function commitCtmItem(db, item, sourceId) {
  const size = 1_000_001;
  conversationStore.commitConversationBatchV2(db, {
    items: [item],
    cursor: { sourceId, provider: 'claude', sourceFingerprint: 'fp', byteOffset: size, sourceSize: size, parserVersion: 1 },
  });
}

function ctmTexts(db) {
  return db.prepare('SELECT text FROM conversation_text_items_v2 ORDER BY item_id ASC').all().map((r) => r.text);
}

function ctmRowCount(db) {
  return db.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n;
}

// ONE genuine owner proof on a member store — a real journal row through the real
// writer, a real binding out of the shared binder (a genuine process-local seal), committed through
// the real store with `originBindings`. Nothing here hand-writes proof JSON.
const CUSTODY_TEXT = 'member custody prompt';
const CUSTODY_ANSWER = 'member custody answer';
const CUSTODY_KEY = 'sk-member-custody';
const CUSTODY_ANSWER_KEY = 'sk-member-answer';
const CUSTODY_SESSION = 'sess-custody';
const CUSTODY_FINGERPRINT = 'e'.repeat(64);

function commitGenuineOwnerProof(db) {
  const { bindPromptOrigins, encodeSourceFence } = require('@memda/shared/agent-memory-source-binding');
  const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
  const { recordPromptOrigin } = require('../lib/prompt-origin-store');
  const { ensurePromptOriginSchema } = require('../lib/migrations/v62-prompt-origin');
  ensurePromptOriginSchema({ getDb: () => db });
  const promptEnd = CUSTODY_TEXT.length;
  const journalRow = recordPromptOrigin(db, {
    origin_id: 'o-member-custody', ctm_session_id: CUSTODY_SESSION, provider_session_id: 'prov-1',
    process_generation: 1, actor: 'owner', source: 'owner_ui', text_sha256: sourceTextSha256(CUSTODY_TEXT),
    source_cursor: encodeSourceFence({
      v: 1, unit: 'byte', source_id: 'src-1', source_fingerprint: CUSTODY_FINGERPRINT, position: 0,
    }),
    coverage_epoch: 'epoch-member', matched_stable_key: CUSTODY_KEY, created_at_ms: 9,
  });
  const bound = bindPromptOrigins({
    items: [
      {
        stable_key: CUSTODY_KEY, kind: 'user_prompt', text: CUSTODY_TEXT,
        source_position_start: 0, source_position_end: promptEnd,
      },
      {
        stable_key: CUSTODY_ANSWER_KEY, kind: 'assistant_final', text: CUSTODY_ANSWER,
        source_position_start: promptEnd, source_position_end: promptEnd + CUSTODY_ANSWER.length,
      },
    ],
    origins: [journalRow], window_complete: true, window_start: 0,
    window_end: promptEnd + CUSTODY_ANSWER.length, position_unit: 'byte',
    source_id: 'src-1', source_fingerprint: CUSTODY_FINGERPRINT,
    ctm_session_id: CUSTODY_SESSION, provider_session_id: 'prov-1',
  });
  assert.equal(bound.state, 'ok', `the fixture window was refused: ${bound.reason}`);
  const size = 2_000_001;
  conversationStore.commitConversationBatchV2(db, {
    items: [
      {
        stableKey: CUSTODY_KEY, sessionId: CUSTODY_SESSION, turnId: 'turn-custody', kind: 'user_prompt',
        text: CUSTODY_TEXT, provenance: 'human', provider: 'claude', model: null,
        createdAtMs: 1_700_000_000_000, positionKey: '0001',
      },
      {
        stableKey: CUSTODY_ANSWER_KEY, sessionId: CUSTODY_SESSION, turnId: 'turn-custody', kind: 'assistant_final',
        text: CUSTODY_ANSWER, provenance: '', provider: 'claude', model: null,
        createdAtMs: 1_700_000_000_001, positionKey: '0002',
      },
    ],
    cursor: { sourceId: `js:session:${CUSTODY_SESSION}`, provider: 'claude', sourceFingerprint: 'fp', byteOffset: size, sourceSize: size, parserVersion: 1 },
    originBindings: bound.entries,
  });
}

// The round's injected db MODULE: machine rows for the candidate filter, getDb() for the store.
function ctmDbModule(rows, handle) {
  return { listMachineRows: () => rows, getDb: () => handle };
}

test.before(() => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memory-sync-'));
});

test.after(() => {
  for (const db of openDbs) { try { db.close(); } catch { /* expected: already closed */ } }
  if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
});

test.beforeEach(() => { _resetMemorySyncStateForTests(); _resetMemberJoinStateForTests(); });

test('a member row reaches the hub and a hub row reaches the member in one round', async () => {
  const hubDb = openBrain('hub-a.db', HUB);
  const mDb = openBrain('m1-a.db', M1);
  const hub = makeStore(hubDb, HUB);
  const member = makeStore(mDb, M1);
  markJoined(mDb, HUB);

  insertEntity(mDb, 'from-member');
  insertEntity(hubDb, 'from-hub');

  const { fetchImpl } = makeFetch(new Map([['http://member-1.test', member]]));
  const memda = makeMemda(hub);

  const result = await runBrainMemberRound({
    db: { listMachineRows: () => [machineRow(M1, 'http://member-1.test')] },
    fetchImpl, memda, env: {}, selfInstanceId: HUB,
  });

  assert.deepEqual(result.members.map((m) => m.state), ['synced']);
  assert.deepEqual(entityNames(hubDb), ['from-hub', 'from-member']);
  assert.deepEqual(entityNames(mDb), ['from-hub', 'from-member']);
  assert.ok(result.members[0].pulled >= 1, 'the member row was pulled');
  assert.ok(result.members[0].pushed >= 1, 'the hub row was pushed');
  // The push named the hub as home, so the member is durably marked (and the hub is not).
  assert.equal(v2.readMembership(mDb)?.homeInstanceId, HUB);
  assert.equal(v2.readMembership(hubDb), null);
});

test('syncMemberBrainOnce reports synced with the row counts', async () => {
  const hubDb = openBrain('hub-a2.db', HUB);
  const mDb = openBrain('m1-a2.db', M1);
  const hub = makeStore(hubDb, HUB);
  const member = makeStore(mDb, M1);
  markJoined(mDb, HUB);
  insertEntity(mDb, 'only-on-member');

  const { fetchImpl } = makeFetch(new Map([['http://member-1.test', member]]));
  const res = await syncMemberBrainOnce({ instanceId: M1, urls: ['http://member-1.test'] }, {
    fetchImpl, memda: makeMemda(hub), env: {},
  });

  assert.equal(res.state, 'synced');
  assert.equal(res.pulled, 1);
  assert.deepEqual(entityNames(hubDb), ['only-on-member']);
});

test('a row born on member-1 reaches member-2 through the hub (no direct link)', async () => {
  const hubDb = openBrain('hub-b.db', HUB);
  const m1Db = openBrain('m1-b.db', M1);
  const m2Db = openBrain('m2-b.db', M2);
  const hub = makeStore(hubDb, HUB);
  const m1 = makeStore(m1Db, M1);
  const m2 = makeStore(m2Db, M2);
  markJoined(m1Db, HUB);
  markJoined(m2Db, HUB);
  insertEntity(m1Db, 'born-on-m1');

  const { fetchImpl, calls } = makeFetch(new Map([
    ['http://member-1.test', m1],
    ['http://member-2.test', m2],
  ]));
  const memda = makeMemda(hub);
  const db = { listMachineRows: () => [machineRow(M1, 'http://member-1.test'), machineRow(M2, 'http://member-2.test')] };

  await runBrainMemberRound({ db, fetchImpl, memda, env: {}, selfInstanceId: HUB });
  await runBrainMemberRound({ db, fetchImpl, memda, env: {}, selfInstanceId: HUB });

  assert.deepEqual(entityNames(m2Db), ['born-on-m1'], 'member-2 received the row without ever dialling member-1');
  assert.deepEqual(entityNames(hubDb), ['born-on-m1']);
  // There is no hub<->member-1 or member-2<->member-1 direct link: every row URL is one of the two
  // member origins the hub owns, never member-1 dialled from member-2's side.
  assert.ok(calls.every((c) => c.origin === 'http://member-1.test' || c.origin === 'http://member-2.test'));
});

test('a never-joined member starts the join instead of a feed exchange (no apply traffic)', async () => {
  const hubDb = openBrain('hub-c.db', HUB);
  const mDb = openBrain('m1-c.db', M1);
  const hub = makeStore(hubDb, HUB);
  const member = makeStore(mDb, M1);
  // The hub holds rows (its vector is non-empty) but the member's vector never names the hub origin.
  insertEntity(hubDb, 'hub-only');
  insertEntity(mDb, 'member-legacy');

  const { fetchImpl } = makeFetch(new Map([['http://member-1.test', member]]));
  const memda = makeMemda(hub);

  const result = await runBrainMemberRound({
    db: { listMachineRows: () => [machineRow(M1, 'http://member-1.test')] },
    fetchImpl, memda, env: {}, selfInstanceId: HUB,
  });

  // The idle 'join_required' is gone — the member advances through the join state machine
  // (the whole one-chunk snapshot lands and the import is posted in this same tick).
  assert.deepEqual(result.members.map((m) => m.state), ['join_import']);
  assert.equal(member.counters.applyCalls, 0, 'no feed apply on the member');
  assert.equal(hub.counters.applyCalls, 0, 'no feed apply on the hub');
  assert.equal(result.pruned, 0, 'prune never runs when a member did not sync');
  assert.ok(memda.calls.some((c) => c.path === '/api/memda/sync/v2/join/snapshot'), 'the hub took its own snapshot');
  assert.deepEqual(entityNames(mDb), ['member-legacy'], 'the legacy row was not flooded at the hub');
});

test('the join completes (status done -> join_done) and the join stops re-posting the import', async () => {
  const hubDb = openBrain('hub-c2.db', HUB);
  const mDb = openBrain('m1-c2.db', M1);
  const hub = makeStore(hubDb, HUB);
  const member = makeStore(mDb, M1);
  insertEntity(hubDb, 'hub-only');

  const { fetchImpl, joins } = makeFetch(new Map([['http://member-1.test', member]]), { importState: 'importing' });
  const memda = makeMemda(hub);
  const db = { listMachineRows: () => [machineRow(M1, 'http://member-1.test')] };

  const round1 = await runBrainMemberRound({ db, fetchImpl, memda, env: {}, selfInstanceId: HUB });
  assert.deepEqual(round1.members.map((m) => m.state), ['join_import']);
  assert.equal(joins.get('http://member-1.test').importCalls, 1, 'the import was posted once');

  // The member finishes importing: the next tick reads 'done' and the join is over.
  joins.get('http://member-1.test').status = 'done';
  const round2 = await runBrainMemberRound({ db, fetchImpl, memda, env: {}, selfInstanceId: HUB });
  assert.deepEqual(round2.members.map((m) => m.state), ['join_done']);
  assert.equal(joins.get('http://member-1.test').importCalls, 1, 'the import was NOT re-posted once done');
  assert.equal(memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/snapshot').length, 1, 'the snapshot is taken once per join');
  assert.equal(hub.counters.pruneCalls, 0, 'a member that never synced this round still blocks the prune');
});

test('a join whose member reports failed is retried only after the 1 h backoff', async () => {
  const hubDb = openBrain('hub-c3.db', HUB);
  const mDb = openBrain('m1-c3.db', M1);
  const hub = makeStore(hubDb, HUB);
  const member = makeStore(mDb, M1);
  insertEntity(hubDb, 'hub-only');

  const { fetchImpl, joins } = makeFetch(new Map([['http://member-1.test', member]]), { importState: 'failed' });
  const memda = makeMemda(hub);
  const db = { listMachineRows: () => [machineRow(M1, 'http://member-1.test')] };
  let clock = 1_000_000;
  const now = () => clock;

  const round1 = await runBrainMemberRound({ db, fetchImpl, memda, env: {}, selfInstanceId: HUB, now });
  assert.deepEqual(round1.members.map((m) => m.state), ['join_failed']);
  // A 202 import reply with state 'failed' is terminal at once.
  assert.equal(round1.members[0].detail.error, 'member_join_not_resumable');
  const snapshotsAfterFail = memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/snapshot').length;

  // Inside the backoff window: reported as failed, no second snapshot, no second import.
  clock += 60_000;
  const round2 = await runBrainMemberRound({ db, fetchImpl, memda, env: {}, selfInstanceId: HUB, now });
  assert.deepEqual(round2.members.map((m) => m.state), ['join_failed']);
  assert.equal(memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/snapshot').length, snapshotsAfterFail);

  // Past the window the join restarts from step 1.
  clock += 60 * 60 * 1000;
  joins.get('http://member-1.test').status = 'done';
  const round3 = await runBrainMemberRound({ db, fetchImpl, memda, env: {}, selfInstanceId: HUB, now });
  assert.deepEqual(round3.members.map((m) => m.state), ['join_done']);
  assert.ok(memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/snapshot').length > snapshotsAfterFail, 'the join restarted from step 1');
});

test('CTM_SYNC_BRAIN_ENABLED=0 in the injected env stops the round with no traffic', async () => {
  const hubDb = openBrain('hub-d1.db', HUB);
  const mDb = openBrain('m1-d1.db', M1);
  const hub = makeStore(hubDb, HUB);
  const member = makeStore(mDb, M1);
  markJoined(mDb, HUB);

  const { fetchImpl, calls } = makeFetch(new Map([['http://member-1.test', member]]));
  const memda = makeMemda(hub);

  const result = await runBrainMemberRound({
    db: { listMachineRows: () => [machineRow(M1, 'http://member-1.test')] },
    fetchImpl, memda, env: { CTM_SYNC_BRAIN_ENABLED: '0' }, selfInstanceId: HUB,
  });

  assert.equal(result.disabled, true);
  assert.deepEqual(result.members, []);
  assert.equal(calls.length, 0, 'no member fetch');
  assert.equal(memda.calls.length, 0, 'no local Memda call');
});

test('a member Memda answering 503 brain_sync_disabled reports disabled', async () => {
  const hubDb = openBrain('hub-d2.db', HUB);
  const mDb = openBrain('m1-d2.db', M1);
  const hub = makeStore(hubDb, HUB);
  const member = makeStore(mDb, M1, { disabled: true });
  markJoined(mDb, HUB);

  const { fetchImpl } = makeFetch(new Map([['http://member-1.test', member]]));
  const res = await syncMemberBrainOnce({ instanceId: M1, urls: ['http://member-1.test'] }, {
    fetchImpl, memda: makeMemda(hub), env: {},
  });
  assert.equal(res.state, 'disabled');
  assert.equal(res.ok, false);
});

test('a local Memda answering 503 brain_sync_disabled reports disabled', async () => {
  const hubDb = openBrain('hub-d3.db', HUB);
  const mDb = openBrain('m1-d3.db', M1);
  const hub = makeStore(hubDb, HUB, { disabled: true });
  const member = makeStore(mDb, M1);
  markJoined(mDb, HUB);

  const { fetchImpl } = makeFetch(new Map([['http://member-1.test', member]]));
  const res = await syncMemberBrainOnce({ instanceId: M1, urls: ['http://member-1.test'] }, {
    fetchImpl, memda: makeMemda(hub), env: {},
  });
  assert.equal(res.state, 'disabled');
});

test('an unreachable member backs off and does not stop the next member being synced', async () => {
  const hubDb = openBrain('hub-e.db', HUB);
  const goodDb = openBrain('m2-e.db', M2);
  const hub = makeStore(hubDb, HUB);
  const good = makeStore(goodDb, M2);
  markJoined(goodDb, HUB);
  insertEntity(goodDb, 'on-good');

  // member-1 is NOT in the map: every dial to it throws (unreachable).
  const { fetchImpl, calls } = makeFetch(new Map([['http://member-2.test', good]]));
  const memda = makeMemda(hub);
  const db = { listMachineRows: () => [machineRow(M1, 'http://member-1.test'), machineRow(M2, 'http://member-2.test')] };

  const round1 = await runBrainMemberRound({ db, fetchImpl, memda, env: {}, selfInstanceId: HUB });
  assert.deepEqual(round1.members.map((m) => [m.instanceId, m.state]), [[M1, 'unreachable'], [M2, 'synced']]);
  assert.deepEqual(entityNames(hubDb), ['on-good'], 'the reachable member synced in the same round');
  const afterRound1 = calls.filter((c) => c.origin === 'http://member-1.test').length;
  assert.ok(afterRound1 > 0);

  // The second round: member-1 is inside its backoff window -> not dialled again; member-2 still syncs.
  const round2 = await runBrainMemberRound({ db, fetchImpl, memda, env: {}, selfInstanceId: HUB });
  assert.equal(round2.members[0].instanceId, M1);
  assert.equal(round2.members[0].backoff, true);
  assert.deepEqual(round2.members[1], { instanceId: M2, state: 'synced', pulled: 0, pushed: 0 });
  assert.equal(calls.filter((c) => c.origin === 'http://member-1.test').length, afterRound1, 'the failed member was not re-dialled inside its backoff window');
  assert.deepEqual(memorySyncStatus().members.map((m) => m.instanceId), [M1, M2]);
});

test('a pending clock seed on either side reports seed_pending with no feed traffic', async () => {
  const hubDb = openBrain('hub-f.db', HUB);
  const mDb = openBrain('m1-f.db', M1);
  const hub = makeStore(hubDb, HUB);
  const member = makeStore(mDb, M1);
  markJoined(mDb, HUB);
  markSeedPending(mDb);

  const { fetchImpl, calls } = makeFetch(new Map([['http://member-1.test', member]]));
  const res = await syncMemberBrainOnce({ instanceId: M1, urls: ['http://member-1.test'] }, {
    fetchImpl, memda: makeMemda(hub), env: {},
  });
  assert.equal(res.state, 'seed_pending');
  assert.ok(calls.every((c) => c.path === '/api/sync/brain/v2/vector'), 'only the vector probe ran');

  // ...and the local side pending.
  const mDb2 = openBrain('m1-f2.db', M1);
  const member2 = makeStore(mDb2, M1);
  markJoined(mDb2, HUB);
  const hubDb2 = openBrain('hub-f2.db', HUB);
  markSeedPending(hubDb2);
  const res2 = await syncMemberBrainOnce({ instanceId: M1, urls: ['http://member-1.test'] }, {
    fetchImpl: makeFetch(new Map([['http://member-1.test', member2]])).fetchImpl,
    memda: makeMemda(makeStore(hubDb2, HUB)), env: {},
  });
  assert.equal(res2.state, 'seed_pending');
});

test('a second round that starts while one is still running joins it instead of dialling', async () => {
  const hubDb = openBrain('hub-h.db', HUB);
  const m1Db = openBrain('m1-h.db', M1);
  const hub = makeStore(hubDb, HUB);
  const m1 = makeStore(m1Db, M1);
  markJoined(m1Db, HUB);

  const { fetchImpl } = makeFetch(new Map([['http://member-1.test', m1]]));
  const db = { listMachineRows: () => [machineRow(M1, 'http://member-1.test')] };

  // The in-flight guard is claimed SYNCHRONOUSLY, so the second call — issued before the first has
  // had a chance to settle — reports the running round instead of dialling the member again.
  const first = runBrainMemberRound({ db, fetchImpl, memda: makeMemda(hub), env: {}, selfInstanceId: HUB });
  const second = await runBrainMemberRound({ db, fetchImpl, memda: makeMemda(hub), env: {}, selfInstanceId: HUB });
  assert.deepEqual(second, { ok: true, skipped: 'in_flight', members: [], pruned: 0 });

  // …and the first round still finishes its own exchange.
  const done = await first;
  assert.deepEqual(done.members.map((m) => m.state), ['synced']);
});

test('prune-tombstones runs only when every reachable member synced', async () => {
  const hubDb = openBrain('hub-g.db', HUB);
  const m1Db = openBrain('m1-g.db', M1);
  const m2Db = openBrain('m2-g.db', M2);
  const hub = makeStore(hubDb, HUB);
  const m1 = makeStore(m1Db, M1);
  const m2 = makeStore(m2Db, M2);
  markJoined(m1Db, HUB);
  markJoined(m2Db, HUB);

  const { fetchImpl } = makeFetch(new Map([['http://member-1.test', m1], ['http://member-2.test', m2]]));
  const memda = makeMemda(hub);
  const db = { listMachineRows: () => [machineRow(M1, 'http://member-1.test'), machineRow(M2, 'http://member-2.test')] };

  await runBrainMemberRound({ db, fetchImpl, memda, env: {}, selfInstanceId: HUB });
  assert.equal(hub.counters.pruneCalls, 1, 'all members synced -> prune once');

  // One member down this round -> no prune.
  const dbOneDown = { listMachineRows: () => [machineRow(M1, 'http://member-1.test'), machineRow(M2, 'http://member-2.test')] };
  const downFetch = makeFetch(new Map([['http://member-1.test', m1]])).fetchImpl;
  _resetMemorySyncStateForTests();
  hub.counters.pruneCalls = 0;
  const round = await runBrainMemberRound({ db: dbOneDown, fetchImpl: downFetch, memda, env: {}, selfInstanceId: HUB });
  assert.deepEqual(round.members.map((m) => m.state), ['synced', 'unreachable']);
  assert.equal(hub.counters.pruneCalls, 0, 'a member that did not sync blocks the prune');
});

test('the conversation leg runs after the brain leg and both directions converge in one round', async () => {
  const hubDb = openBrain('hub-conv1.db', HUB);
  const mDb = openBrain('m1-conv1.db', M1);
  const hub = makeStore(hubDb, HUB);
  const member = makeStore(mDb, M1);
  markJoined(mDb, HUB);
  insertEntity(hubDb, 'hub-entity');

  const hubCtm = makeCtmStore(HUB);
  const memberCtm = makeCtmStore(M1);
  commitCtmItem(memberCtm, ctmItem({ sessionId: 'sess-m', turnId: 't1', positionKey: '0001', text: 'member transcript line' }), 'js:session:sess-m');
  commitCtmItem(hubCtm, ctmItem({ sessionId: 'sess-h', turnId: 't1', positionKey: '0001', text: 'hub transcript line' }), 'js:session:sess-h');

  const { fetchImpl, calls } = makeFetch(
    new Map([['http://member-1.test', member]]),
    { conversation: new Map([['http://member-1.test', memberCtm]]) },
  );
  const result = await runBrainMemberRound({
    db: ctmDbModule([machineRow(M1, 'http://member-1.test')], hubCtm),
    fetchImpl, memda: makeMemda(hub), env: {}, selfInstanceId: HUB,
  });

  const m = result.members[0];
  assert.equal(m.state, 'synced', 'the brain leg still reports synced');
  assert.deepEqual(m.conversation, { ok: true, state: 'synced', pulled: 1, pushed: 1 });
  assert.deepEqual(ctmTexts(hubCtm), ['hub transcript line', 'member transcript line'], 'the member line was pulled to the hub');
  assert.deepEqual(ctmTexts(memberCtm), ['member transcript line', 'hub transcript line'], 'the hub line was pushed to the member');
  assert.deepEqual(entityNames(mDb), ['hub-entity'], 'the brain leg landed in the same round');
  // Ordering: every brain dial precedes the first conversation dial.
  const firstConversation = calls.findIndex((c) => c.path.startsWith('/api/sync/conversation/v2/'));
  const lastBrain = calls.reduce((acc, c, i) => (c.path.startsWith('/api/sync/brain/v2/') ? i : acc), -1);
  assert.ok(firstConversation > lastBrain, `conversation dials come after the brain dials (${firstConversation} > ${lastBrain})`);
});

test('CTM_SYNC_CONVERSATION_ENABLED=0 stops the conversation leg and leaves the brain leg alone', async () => {
  const hubDb = openBrain('hub-conv2.db', HUB);
  const mDb = openBrain('m1-conv2.db', M1);
  const hub = makeStore(hubDb, HUB);
  const member = makeStore(mDb, M1);
  markJoined(mDb, HUB);
  insertEntity(hubDb, 'hub-entity');

  const hubCtm = makeCtmStore(HUB);
  const memberCtm = makeCtmStore(M1);
  commitCtmItem(memberCtm, ctmItem({ sessionId: 'sess-m', turnId: 't1', positionKey: '0001', text: 'not synced' }), 'js:session:sess-m');

  const { fetchImpl, calls } = makeFetch(
    new Map([['http://member-1.test', member]]),
    { conversation: new Map([['http://member-1.test', memberCtm]]) },
  );
  const result = await runBrainMemberRound({
    db: ctmDbModule([machineRow(M1, 'http://member-1.test')], hubCtm),
    fetchImpl, memda: makeMemda(hub), env: { CTM_SYNC_CONVERSATION_ENABLED: '0' }, selfInstanceId: HUB,
  });

  const m = result.members[0];
  assert.equal(m.state, 'synced', 'the brain leg is a separate switch');
  assert.deepEqual(m.conversation, { ok: true, state: 'disabled', pulled: 0, pushed: 0 });
  assert.equal(ctmRowCount(hubCtm), 0, 'no conversation traffic at all');
  assert.ok(calls.every((c) => !c.path.startsWith('/api/sync/conversation/v2/')), 'no conversation dial was made');
  assert.ok(calls.some((c) => c.path.startsWith('/api/sync/brain/v2/')), 'the brain leg still ran');
  assert.deepEqual(entityNames(mDb), ['hub-entity']);
});

test('a member whose conversation endpoints are unreachable still syncs its brain leg', async () => {
  const hubDb = openBrain('hub-conv3.db', HUB);
  const mDb = openBrain('m1-conv3.db', M1);
  const hub = makeStore(hubDb, HUB);
  const member = makeStore(mDb, M1);
  markJoined(mDb, HUB);
  insertEntity(hubDb, 'hub-entity');

  const hubCtm = makeCtmStore(HUB);
  // No conversation store for the member origin: every conversation dial throws (unreachable).
  const { fetchImpl } = makeFetch(new Map([['http://member-1.test', member]]), { conversation: new Map() });
  const result = await runBrainMemberRound({
    db: ctmDbModule([machineRow(M1, 'http://member-1.test')], hubCtm),
    fetchImpl, memda: makeMemda(hub), env: {}, selfInstanceId: HUB,
  });

  const m = result.members[0];
  assert.equal(m.state, 'synced', 'a broken conversation leg never turns a green brain leg red');
  assert.equal(m.conversation.state, 'unreachable');
  assert.equal(m.conversation.ok, false);
  assert.equal(result.ok, true, 'the round verdict ignores the conversation verdict');
  assert.deepEqual(entityNames(mDb), ['hub-entity'], 'the brain leg landed');
});

// --- A non-2xx reply keeps the answering side's own error text ---------------
// A non-2xx reply carries the answering side's own error text in its JSON body, which used to be
// discarded. Every `*_http_<status>` site in
// lib/memory-sync.js now appends `:<reply.json.error, cut to 160>` when the reply carries one.

test('a local apply 500 keeps the reply error text after the status', async () => {
  const hubDb = openBrain('hub-apply-500.db', HUB);
  const mDb = openBrain('m1-apply-500.db', M1);
  const member = makeStore(mDb, M1);
  markJoined(mDb, HUB);
  insertEntity(mDb, 'member-row'); // the pull leg has one entry to apply locally

  const { fetchImpl } = makeFetch(new Map([['http://member-1.test', member]]));
  const memda = makeMemda(makeStore(hubDb, HUB), {
    faults: { '/api/memda/sync/v2/apply': { status: 500, json: { ok: false, error: 'FOREIGN KEY constraint failed' } } },
  });

  const res = await syncMemberBrainOnce({ instanceId: M1, urls: ['http://member-1.test'] }, { fetchImpl, memda, env: {} });

  assert.equal(res.state, 'error');
  assert.equal(res.error, 'local_apply_http_500:FOREIGN KEY constraint failed');
});

test('a 300-char reply error is cut to 160 chars after the colon', async () => {
  const hubDb = openBrain('hub-cut-160.db', HUB);
  const mDb = openBrain('m1-cut-160.db', M1);
  const member = makeStore(mDb, M1);
  markJoined(mDb, HUB);
  insertEntity(mDb, 'member-row');

  const { fetchImpl } = makeFetch(new Map([['http://member-1.test', member]]));
  const memda = makeMemda(makeStore(hubDb, HUB), {
    faults: { '/api/memda/sync/v2/apply': { status: 500, json: { ok: false, error: 'x'.repeat(300) } } },
  });

  const res = await syncMemberBrainOnce({ instanceId: M1, urls: ['http://member-1.test'] }, { fetchImpl, memda, env: {} });

  assert.equal(res.error, `local_apply_http_500:${'x'.repeat(160)}`);
  assert.equal(res.error.length, 'local_apply_http_500:'.length + 160, 'exactly 160 chars of detail');
});

test('a reply with no error text stays the bare status (no dangling colon)', async () => {
  const hubDb = openBrain('hub-bare-status.db', HUB);
  const mDb = openBrain('m1-bare-status.db', M1);
  const member = makeStore(mDb, M1);
  markJoined(mDb, HUB);
  insertEntity(mDb, 'member-row');

  const { fetchImpl } = makeFetch(new Map([['http://member-1.test', member]]));

  // A JSON body with no `error` key.
  const noErrorField = await syncMemberBrainOnce({ instanceId: M1, urls: ['http://member-1.test'] }, {
    fetchImpl,
    memda: makeMemda(makeStore(hubDb, HUB), { faults: { '/api/memda/sync/v2/apply': { status: 500, json: { ok: false } } } }),
    env: {},
  });
  assert.equal(noErrorField.state, 'error');
  assert.equal(noErrorField.error, 'local_apply_http_500');

  // No JSON body at all (`json: undefined` — a non-JSON answer degrades the same way).
  const noJson = await syncMemberBrainOnce({ instanceId: M1, urls: ['http://member-1.test'] }, {
    fetchImpl,
    memda: makeMemda(makeStore(hubDb, HUB), { faults: { '/api/memda/sync/v2/apply': { status: 500, json: undefined } } }),
    env: {},
  });
  assert.equal(noJson.state, 'error');
  assert.equal(noJson.error, 'local_apply_http_500');
});

test('the brain pull/push sites carry the reply error text', async () => {
  const hubDb = openBrain('hub-brain-err.db', HUB);
  const mDb = openBrain('m1-brain-err.db', M1);
  const member = makeStore(mDb, M1);
  markJoined(mDb, HUB);

  // 1. the member's /changes refuses, before any local apply.
  const memberFault = makeFetch(new Map([['http://member-1.test', member]]), {
    faults: { '/api/sync/brain/v2/changes': { status: 500, json: { ok: false, error: 'member changes exploded' } } },
  });
  const pullFail = await syncMemberBrainOnce({ instanceId: M1, urls: ['http://member-1.test'] }, {
    fetchImpl: memberFault.fetchImpl, memda: makeMemda(makeStore(hubDb, HUB)), env: {},
  });
  assert.equal(pullFail.state, 'error');
  assert.equal(pullFail.error, 'member_changes_http_500:member changes exploded');

  // 2. the LOCAL Memda's /changes refuses on the push leg.
  const { fetchImpl } = makeFetch(new Map([['http://member-1.test', member]]));
  const memda = makeMemda(makeStore(hubDb, HUB), {
    faults: { '/api/memda/sync/v2/changes': { status: 500, json: { ok: false, error: 'local changes exploded' } } },
  });
  const pushFail = await syncMemberBrainOnce({ instanceId: M1, urls: ['http://member-1.test'] }, { fetchImpl, memda, env: {} });
  assert.equal(pushFail.state, 'error');
  assert.equal(pushFail.error, 'local_changes_http_500:local changes exploded');
});

test('the brain member-apply and local member-vector sites carry the reply error text', async () => {
  const hubDb = openBrain('hub-apply-vec-err.db', HUB);
  const mDb = openBrain('m1-apply-vec-err.db', M1);
  const member = makeStore(mDb, M1);
  markJoined(mDb, HUB);
  insertEntity(hubDb, 'hub-row'); // the push leg has one entry for the member

  // 1. the member's /apply refuses.
  const memberFault = makeFetch(new Map([['http://member-1.test', member]]), {
    faults: { '/api/sync/brain/v2/apply': { status: 500, json: { ok: false, error: 'member apply exploded' } } },
  });
  const pushFail = await syncMemberBrainOnce({ instanceId: M1, urls: ['http://member-1.test'] }, {
    fetchImpl: memberFault.fetchImpl, memda: makeMemda(makeStore(hubDb, HUB)), env: {},
  });
  assert.equal(pushFail.state, 'error');
  assert.equal(pushFail.error, 'member_apply_http_500:member apply exploded');

  // 2. step 6: the local Memda's /member-vector refuses (both feeds empty this time).
  const emptyMember = openBrain('m1-apply-vec-err2.db', M1);
  markJoined(emptyMember, HUB);
  const { fetchImpl } = makeFetch(new Map([['http://member-1.test', makeStore(emptyMember, M1)]]));
  const memda = makeMemda(makeStore(openBrain('hub-apply-vec-err2.db', HUB), HUB), {
    faults: { '/api/memda/sync/v2/member-vector': { status: 500, json: { ok: false, error: 'member vector exploded' } } },
  });
  const vectorFail = await syncMemberBrainOnce({ instanceId: M1, urls: ['http://member-1.test'] }, { fetchImpl, memda, env: {} });
  assert.equal(vectorFail.state, 'error');
  assert.equal(vectorFail.error, 'local_member_vector_http_500:member vector exploded');
});

test('the conversation member_vector site carries the reply error text', async () => {
  const hubCtm = makeCtmStore(HUB);
  const mDb = openBrain('m1-conv-vector-err.db', M1);

  const { fetchImpl } = makeFetch(new Map([['http://member-1.test', makeStore(mDb, M1)]]), {
    conversation: new Map([['http://member-1.test', makeCtmStore(M1)]]),
    faults: { '/api/sync/conversation/v2/vector': { status: 500, json: { ok: false, error: 'conversation vector exploded' } } },
  });
  const res = await syncMemberConversationOnce({ instanceId: M1, urls: ['http://member-1.test'] }, { db: hubCtm, fetchImpl, env: {} });

  assert.equal(res.state, 'error');
  assert.equal(res.error, 'member_vector_http_500:conversation vector exploded');
});

test('the conversation changes and apply sites carry the reply error text', async () => {
  const hubCtm = makeCtmStore(HUB);
  const mDb = openBrain('m1-conv-changes-apply-err.db', M1);
  const member = makeStore(mDb, M1);
  const memberCtm = makeCtmStore(M1);

  // 1. the member's conversation /changes refuses on the pull leg.
  const changesFault = makeFetch(new Map([['http://member-1.test', member]]), {
    conversation: new Map([['http://member-1.test', memberCtm]]),
    faults: { '/api/sync/conversation/v2/changes': { status: 500, json: { ok: false, error: 'conversation changes exploded' } } },
  });
  const pullFail = await syncMemberConversationOnce({ instanceId: M1, urls: ['http://member-1.test'] }, {
    db: hubCtm, fetchImpl: changesFault.fetchImpl, env: {},
  });
  assert.equal(pullFail.state, 'error');
  assert.equal(pullFail.error, 'member_changes_http_500:conversation changes exploded');

  // 2. the member's conversation /apply refuses on the push leg (the hub has one local item).
  commitCtmItem(hubCtm, ctmItem({ sessionId: 'sess-h', turnId: 't1', positionKey: '0001', text: 'hub line' }), 'js:session:sess-h');
  const applyFault = makeFetch(new Map([['http://member-1.test', member]]), {
    conversation: new Map([['http://member-1.test', memberCtm]]),
    faults: { '/api/sync/conversation/v2/apply': { status: 500, json: { ok: false, error: 'conversation apply exploded' } } },
  });
  const pushFail = await syncMemberConversationOnce({ instanceId: M1, urls: ['http://member-1.test'] }, {
    db: hubCtm, fetchImpl: applyFault.fetchImpl, env: {},
  });
  assert.equal(pushFail.state, 'error');
  assert.equal(pushFail.error, 'member_apply_http_500:conversation apply exploded');
});


// ------------------------------------------------------------------------------------------------
// Fleet brand handshake.

test('every brain, join and conversation dial carries X-CTM-Storage-Brand (settings.storage_brand, default the build brand)', async () => {
  const hubDb = openBrain('hub-brand-h.db', HUB);
  const mDb = openBrain('m1-brand-h.db', M1);
  const hub = makeStore(hubDb, HUB);
  const member = makeStore(mDb, M1);
  insertEntity(hubDb, 'hub-only'); // never joined -> the join family is dialled too
  const { fetchImpl, calls } = makeFetch(new Map([['http://member-1.test', member]]));
  await runBrainMemberRound({
    db: { listMachineRows: () => [machineRow(M1, 'http://member-1.test')] },
    fetchImpl, memda: makeMemda(hub), env: {}, selfInstanceId: HUB,
  });
  assert.ok(calls.some((c) => c.path.includes('/join/')), 'the join family was dialled');
  assert.ok(calls.length > 0 && calls.every((c) => c.headers[STORAGE_BRAND_HEADER] === STORAGE_BRAND), 'every dial names the build brand');

  // settings.storage_brand wins over the build default, through the db module's getSetting.
  _resetMemorySyncStateForTests(); _resetMemberJoinStateForTests();
  const { fetchImpl: f2, calls: c2 } = makeFetch(new Map([['http://member-1.test', member]]), { brands: new Map([['http://member-1.test', 'otherbrand']]) });
  await runBrainMemberRound({
    db: { listMachineRows: () => [machineRow(M1, 'http://member-1.test')], getSetting: (k, d) => (k === 'storage_brand' ? 'otherbrand' : d) },
    fetchImpl: f2, memda: makeMemda(hub), env: {}, selfInstanceId: HUB,
  });
  assert.ok(c2.length > 0 && c2.every((c) => c.headers[STORAGE_BRAND_HEADER] === 'otherbrand'));
});

test('a member that refuses our brand (409 storage_brand_mismatch) is brand_mismatch, nothing is applied', async () => {
  const hubDb = openBrain('hub-brand-r.db', HUB);
  const mDb = openBrain('m1-brand-r.db', M1);
  const hub = makeStore(hubDb, HUB);
  const member = makeStore(mDb, M1);
  markJoined(mDb, HUB);
  insertEntity(hubDb, 'from-hub');
  insertEntity(mDb, 'from-member');
  const { fetchImpl } = makeFetch(new Map([['http://member-1.test', member]]), { brands: new Map([['http://member-1.test', 'otherbrand']]), enforceBrand: true });
  const res = await syncMemberBrainOnce({ instanceId: M1, urls: ['http://member-1.test'] }, { fetchImpl, memda: makeMemda(hub), env: {} });
  assert.equal(res.state, 'brand_mismatch');
  assert.equal(res.ok, false);
  assert.equal(res.error, 'storage_brand_mismatch');
  assert.deepEqual(res.detail, { mine: STORAGE_BRAND, theirs: 'otherbrand' });
  assert.equal(member.counters.applyCalls, 0);
  assert.deepEqual(entityNames(hubDb), ['from-hub']);
  assert.deepEqual(entityNames(mDb), ['from-member']);
});

test('a reply with another brand (or none) is refused on the dialling side before any apply', async () => {
  for (const theirs of ['otherbrand', null]) {
    const hubDb = openBrain(`hub-brand-x-${theirs}.db`, HUB);
    const mDb = openBrain(`m1-brand-x-${theirs}.db`, M1);
    const hub = makeStore(hubDb, HUB);
    const member = makeStore(mDb, M1);
    markJoined(mDb, HUB);
    insertEntity(mDb, 'from-member');
    const { fetchImpl, calls } = makeFetch(new Map([['http://member-1.test', member]]), { brands: new Map([['http://member-1.test', theirs]]) });
    const memda = makeMemda(hub);
    const res = await syncMemberBrainOnce({ instanceId: M1, urls: ['http://member-1.test'] }, { fetchImpl, memda, env: {} });
    assert.equal(res.state, 'brand_mismatch', `theirs=${theirs}`);
    assert.deepEqual(res.detail, { mine: STORAGE_BRAND, theirs });
    assert.deepEqual(calls.map((c) => c.path), ['/api/sync/brain/v2/vector'], 'stopped at the first reply');
    assert.ok(!memda.calls.some((c) => c.path === '/api/memda/sync/v2/apply'), 'nothing reached the local apply');
  }
});

test('a never-joined member on another brand is refused on the join family without a join_failed record', async () => {
  const hubDb = openBrain('hub-brand-j.db', HUB);
  const mDb = openBrain('m1-brand-j.db', M1);
  const hub = makeStore(hubDb, HUB);
  const member = makeStore(mDb, M1);
  insertEntity(hubDb, 'hub-only');
  // The vector reply carries our brand; only the join routes refuse (a member mid-migration).
  const fake = makeFetch(new Map([['http://member-1.test', member]]));
  const fetchImpl = async (url, opts) => (new URL(url).pathname.includes('/join/')
    ? { status: 409, headers: new Headers({ [STORAGE_BRAND_HEADER]: 'otherbrand' }), json: async () => ({ ok: false, error: 'storage_brand_mismatch', mine: 'otherbrand', theirs: STORAGE_BRAND }) }
    : fake.fetchImpl(url, opts));
  const res = await syncMemberBrainOnce({ instanceId: M1, urls: ['http://member-1.test'] }, { fetchImpl, memda: makeMemda(hub), env: {} });
  assert.equal(res.state, 'brand_mismatch');
  assert.deepEqual(res.detail, { mine: STORAGE_BRAND, theirs: 'otherbrand' });
  const { memberJoinProgress } = require('../lib/memory-join');
  assert.notEqual((memberJoinProgress(M1) || {}).phase, 'failed', 'a brand refusal is not a failed join');
});

test('the conversation leg refuses a foreign-brand member too (both a 409 and a foreign reply brand)', async () => {
  for (const enforceBrand of [true, false]) {
    const hubCtm = makeCtmStore(HUB);
    const memberCtm = makeCtmStore(M1);
    const { fetchImpl, calls } = makeFetch(new Map(), {
      conversation: new Map([['http://member-1.test', memberCtm]]),
      brands: new Map([['http://member-1.test', 'otherbrand']]),
      enforceBrand,
    });
    const res = await syncMemberConversationOnce({ instanceId: M1, urls: ['http://member-1.test'] }, { db: hubCtm, fetchImpl, env: {} });
    assert.equal(res.state, 'brand_mismatch', `enforceBrand=${enforceBrand}`);
    assert.deepEqual(res.detail, { mine: STORAGE_BRAND, theirs: 'otherbrand' });
    assert.equal(calls[0].headers[STORAGE_BRAND_HEADER], STORAGE_BRAND);
    assert.deepEqual(calls.map((c) => c.path), ['/api/sync/conversation/v2/vector'], 'no changes/apply after the refusal');
  }
});

test('the round logs a brand mismatch once per peer, backs off 15 min, and resumes when brands agree', async () => {
  const hubDb = openBrain('hub-brand-b.db', HUB);
  const mDb = openBrain('m1-brand-b.db', M1);
  const hub = makeStore(hubDb, HUB);
  const member = makeStore(mDb, M1);
  markJoined(mDb, HUB);
  insertEntity(mDb, 'from-member');
  const brands = new Map([['http://member-1.test', 'otherbrand']]);
  const { fetchImpl, calls } = makeFetch(new Map([['http://member-1.test', member]]), { brands, enforceBrand: true });
  const memda = makeMemda(hub);
  const db = { listMachineRows: () => [machineRow(M1, 'http://member-1.test')] };
  const logs = [];
  let t = Date.parse('2026-11-03T00:00:00Z');
  const round = () => runBrainMemberRound({ db, fetchImpl, memda, env: {}, selfInstanceId: HUB, now: () => t, log: (l) => logs.push(l) });

  const r1 = await round();
  assert.deepEqual(r1.members.map((m) => m.state), ['brand_mismatch']);
  assert.equal(r1.ok, false);
  assert.equal(r1.members[0].conversation, undefined, 'no conversation store here, and no second refused dial');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /storage brand mismatch/);
  assert.equal(r1.pruned, 0);

  const dialsAfter1 = calls.length;
  t += 14 * 60 * 1000;
  const r2 = await round();
  assert.equal(r2.members[0].backoff, true, 'inside the 15 min window the peer is not dialled');
  assert.equal(r2.members[0].state, 'brand_mismatch');
  // The backoff entry keeps naming the disagreeing brands, so the
  // sync-status route shows { mine, theirs } for the whole window, not only the once-per-peer log line.
  assert.deepEqual(r2.members[0].detail, { mine: STORAGE_BRAND, theirs: 'otherbrand' }, 'the backoff entry carries the refusal detail');
  assert.equal(calls.length, dialsAfter1);

  t += 2 * 60 * 1000;
  const r3 = await round();
  assert.equal(r3.members[0].state, 'brand_mismatch');
  assert.ok(calls.length > dialsAfter1, 'after 15 min the peer is asked again');
  assert.equal(logs.length, 1, 'the same mismatch is logged once, not per retry');

  brands.set('http://member-1.test', STORAGE_BRAND); // the member migrated to our brand
  t += brandMod && require('../lib/memory-sync').BRAND_MISMATCH_BACKOFF_MS;
  const r4 = await round();
  assert.deepEqual(r4.members.map((m) => m.state), ['synced']);
  assert.deepEqual(entityNames(hubDb), ['from-member']);
});

test('storage-brand helpers — the serving gate, the reply judge and the identity map seam', () => {
  const sent = [];
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; } };
  const sendJson = (r, status, body) => sent.push({ status, body });
  assert.equal(brandMod.enforceStorageBrand({ headers: { 'x-ctm-storage-brand': STORAGE_BRAND } }, res, { mine: STORAGE_BRAND, sendJson }), true);
  assert.equal(res.headers[STORAGE_BRAND_HEADER], STORAGE_BRAND, 'the response is stamped');
  assert.equal(sent.length, 0);
  assert.equal(brandMod.enforceStorageBrand({ headers: { 'x-ctm-storage-brand': 'otherbrand' } }, res, { mine: STORAGE_BRAND, sendJson }), false);
  assert.deepEqual(sent[0], { status: 409, body: { ok: false, error: 'storage_brand_mismatch', mine: STORAGE_BRAND, theirs: 'otherbrand' } });
  assert.equal(brandMod.enforceStorageBrand({ headers: {} }, res, { mine: STORAGE_BRAND, sendJson }), false, 'no brand is refused');
  assert.equal(sent[1].body.theirs, null);

  assert.equal(brandMod.resolveStorageBrand(undefined), STORAGE_BRAND);
  assert.equal(brandMod.resolveStorageBrand({ storage_brand: 'otherbrand' }), 'otherbrand');
  assert.equal(brandMod.resolveStorageBrand({ getSetting: () => { throw new Error('locked'); } }), STORAGE_BRAND);
  assert.equal(brandMod.resolveStorageBrand({ getSetting: () => 'Bad Brand!' }), STORAGE_BRAND, 'an invalid setting falls back');

  assert.equal(brandMod.replyStorageBrandMismatch(STORAGE_BRAND, { status: 0 }), null, 'a transport fault is not a brand verdict');
  assert.deepEqual(brandMod.replyStorageBrandMismatch(STORAGE_BRAND, { status: 409, json: { error: 'storage_brand_mismatch', mine: 'otherbrand', theirs: STORAGE_BRAND } }),
    { ok: false, error: 'storage_brand_mismatch', mine: STORAGE_BRAND, theirs: 'otherbrand' });

  // Identity in this build; the cutover maps one brand prefix to another, pure and total.
  assert.equal(brandMod.rebrandOriginId(`${STORAGE_BRAND}-abc`), `${STORAGE_BRAND}-abc`);
  assert.equal(brandMod.rebrandOriginId('alpha-abc', 'alpha', 'beta'), 'beta-abc');
  assert.equal(brandMod.rebrandOriginId('hub-inst', 'alpha', 'beta'), 'hub-inst');
  // The token-start rule (the migrator's identityPrefix): `<from>-` is rewritten only where it
  // starts a token, anywhere in the id — so a namespaced key, an embedded look-alike and a doubled
  // hyphen each behave exactly as the migrator's map does.
  assert.equal(brandMod.rebrandOriginId('memda-abc', 'memda', 'memda'), 'memda-abc');
  assert.equal(brandMod.rebrandOriginId('hub:memda-abc', 'memda', 'memda'), 'hub:memda-abc');
  assert.equal(brandMod.rebrandOriginId('xmemda-abc', 'memda', 'memda'), 'xmemda-abc', 'an embedded look-alike is untouched');
  assert.equal(brandMod.rebrandOriginId('memda--abc', 'memda', 'memda'), 'memda--abc', 'the prefix must be followed by a name character');
  assert.equal(brandMod.rebrandOriginId('memda-abc', 'memda', 'memda'), 'memda-abc', 'from === to is the identity');
  assert.deepEqual(brandMod.rebrandVector({ 'alpha-a': 3, 'beta-a': 5, x: 1 }, 'alpha', 'beta'), { 'beta-a': 5, x: 1 });
});

// ---------------------------------------------------------------------------------------------
// Multi-hub peer-traffic accounting: the pure counter the multi-hub control plane reads.
//
// Counter identity is peer + domain + direction; `jsonBytes` counts APPLICATION bytes only
// (transport framing is deliberately not measured — `transportBytes` is null). The peer map is
// bounded by a fixed finite policy and eviction never loses a total: evicted counters land in one
// overflow row. No timers, no IO, no logs — `now` is injected and the tests fake it.
// ---------------------------------------------------------------------------------------------

const {
  createPeerTrafficAccounting,
  getProcessAccounting,
  noteProcessTraffic,
  snapshotProcessTraffic,
  resetProcessTrafficForTests,
  DEFAULT_MAX_PEERS,
} = require('../lib/peer-traffic-accounting');

function fixedClock(start = 1_000) {
  let value = start;
  return { now: () => value, advance: (ms) => { value += ms; return value; } };
}

test('accounting: counters are keyed by peer+domain+direction and totals stay additive', () => {
  const clock = fixedClock();
  const accounting = createPeerTrafficAccounting({ now: clock.now });

  accounting.note({ peerId: 'box-a', domain: 'control', direction: 'sent', jsonBytes: 100, frames: 3 });
  accounting.note({ peerId: 'box-a', domain: 'control', direction: 'sent', jsonBytes: 25, frames: 1, kind: 'full' });
  accounting.note({ peerId: 'box-a', domain: 'ctm-replica', direction: 'received', jsonBytes: 7, frames: 2, kind: 'delta' });
  accounting.note({ peerId: 'box-b', domain: 'health', direction: 'sent' });
  clock.advance(50);

  const snapshot = accounting.snapshot();
  assert.equal(snapshot.startedAt, 1_000);
  assert.equal(snapshot.observedAt, 1_050, 'observedAt comes from the injected clock');
  assert.equal(snapshot.scope, 'this-process');
  assert.equal(snapshot.coverage, 'partial');
  assert.equal(snapshot.transportBytes, null, 'framing bytes are deliberately not measured');
  assert.deepEqual(snapshot.peers.map((p) => p.peerId), ['box-a', 'box-b'], 'insertion order, oldest first');

  const [a, b] = snapshot.peers;
  assert.equal(a.jsonBytes, 132, 'application bytes only');
  assert.equal(a.frames, 6);
  assert.deepEqual(a.kinds, { data: 3, full: 1, delta: 2, checkpoint: 0, elided: 0, resync: 0 }, 'per-kind frame counts');
  assert.equal(a.kinds.data + a.kinds.full + a.kinds.delta + a.kinds.checkpoint + a.kinds.elided + a.kinds.resync, a.frames, 'every frame has exactly one kind');
  assert.equal(a.byDomain.control.sent.jsonBytes, 125);
  assert.equal(a.byDomain.control.sent.frames, 4);
  assert.equal(a.byDomain.control.received.jsonBytes, 0, 'a direction that was never noted is materialised as zero');
  assert.equal(a.byDomain.control.received.frames, 0);
  assert.equal(a.byDomain['ctm-replica'].received.jsonBytes, 7);
  assert.equal(b.jsonBytes, 0);
  assert.equal(b.frames, 1, 'frames default to 1');
  assert.deepEqual(Object.keys(b.byDomain), ['health']);
  assert.deepEqual(snapshot.overflow, { peers: 0, jsonBytes: 0, frames: 0, kinds: { data: 0, full: 0, delta: 0, checkpoint: 0, elided: 0, resync: 0 } });
});

test('accounting: a snapshot is a copy — a caller cannot mutate backing state', () => {
  const accounting = createPeerTrafficAccounting({ now: () => 5 });
  accounting.note({ peerId: 'box-a', domain: 'terminal', direction: 'received', jsonBytes: 10, kind: 'checkpoint' });

  const first = accounting.snapshot();
  first.peers[0].jsonBytes = 9_999;
  first.peers[0].kinds.checkpoint = 9_999;
  first.peers[0].byDomain.terminal.received.frames = 9_999;
  first.peers.push({ peerId: 'injected' });
  first.overflow.jsonBytes = 9_999;
  first.overflow.kinds.elided = 9_999;

  const second = accounting.snapshot();
  assert.equal(second.peers.length, 1);
  assert.equal(second.peers[0].jsonBytes, 10);
  assert.equal(second.peers[0].kinds.checkpoint, 1);
  assert.equal(second.peers[0].byDomain.terminal.received.frames, 1);
  assert.equal(second.overflow.jsonBytes, 0);
  assert.equal(second.overflow.kinds.elided, 0);
  assert.notEqual(second, first);
});

test('accounting: every closed vocabulary value is accepted and every invalid note is refused unmutated', () => {
  const accounting = createPeerTrafficAccounting({ now: () => 0 });
  const domains = ['control', 'health', 'catalog', 'terminal', 'history', 'assets', 'ctm-replica', 'brain-replica', 'conversation-replica', 'join'];
  const kinds = ['data', 'full', 'delta', 'checkpoint', 'elided', 'resync'];
  for (const domain of domains) {
    for (const direction of ['sent', 'received']) {
      for (const kind of kinds) accounting.note({ peerId: 'box-a', domain, direction, jsonBytes: 1, kind });
    }
  }
  const after = accounting.snapshot();
  assert.equal(after.peers[0].jsonBytes, domains.length * 2 * kinds.length);
  assert.equal(after.peers[0].frames, domains.length * 2 * kinds.length);
  assert.equal(Object.keys(after.peers[0].byDomain).length, domains.length);

  const refusals = [
    ['unknown domain', { peerId: 'box-a', domain: 'gossip', direction: 'sent' }],
    ['unknown direction', { peerId: 'box-a', domain: 'control', direction: 'both' }],
    ['unknown kind', { peerId: 'box-a', domain: 'control', direction: 'sent', kind: 'gossip' }],
    ['empty peerId', { peerId: '', domain: 'control', direction: 'sent' }],
    ['whitespace peerId', { peerId: '   ', domain: 'control', direction: 'sent' }],
    ['non-string peerId', { peerId: 7, domain: 'control', direction: 'sent' }],
    ['overlong peerId', { peerId: 'x'.repeat(400), domain: 'control', direction: 'sent' }],
    ['negative bytes', { peerId: 'box-a', domain: 'control', direction: 'sent', jsonBytes: -1 }],
    ['nonfinite bytes', { peerId: 'box-a', domain: 'control', direction: 'sent', jsonBytes: Infinity }],
    ['NaN bytes', { peerId: 'box-a', domain: 'control', direction: 'sent', jsonBytes: Number.NaN }],
    ['string bytes', { peerId: 'box-a', domain: 'control', direction: 'sent', jsonBytes: '12' }],
    ['negative frames', { peerId: 'box-a', domain: 'control', direction: 'sent', frames: -1 }],
    ['nonfinite frames', { peerId: 'box-a', domain: 'control', direction: 'sent', frames: Number.POSITIVE_INFINITY }],
    ['absent note argument', undefined],
  ];
  for (const [label, entry] of refusals) {
    assert.throws(() => accounting.note(entry), TypeError, `${label} is a TypeError`);
  }
  assert.deepEqual(accounting.snapshot(), after, 'no refused note mutated any counter');
  assert.throws(() => createPeerTrafficAccounting({ maxPeers: 0 }), TypeError, 'the peer cap is a fixed finite policy');
  assert.throws(() => createPeerTrafficAccounting({ maxPeers: Number.POSITIVE_INFINITY }), TypeError);
});

test('accounting: the peer map is bounded and eviction folds the oldest peer into one overflow row', () => {
  const accounting = createPeerTrafficAccounting({ now: () => 0, maxPeers: 2 });
  accounting.note({ peerId: 'p-1', domain: 'control', direction: 'sent', jsonBytes: 10, frames: 2, kind: 'full' });
  accounting.note({ peerId: 'p-2', domain: 'control', direction: 'sent', jsonBytes: 20, frames: 1 });
  accounting.note({ peerId: 'p-1', domain: 'health', direction: 'received', jsonBytes: 5, frames: 1, kind: 'delta' });
  accounting.note({ peerId: 'p-3', domain: 'control', direction: 'sent', jsonBytes: 30, frames: 4 });

  const snapshot = accounting.snapshot();
  assert.deepEqual(snapshot.peers.map((p) => p.peerId), ['p-2', 'p-3'], 'the oldest-inserted peer was evicted, not the most recently touched');
  assert.equal(snapshot.overflow.peers, 1, 'one overflow row, not one row per evicted peer');
  assert.equal(snapshot.overflow.jsonBytes, 15, 'the evicted totals survive in the overflow row');
  assert.equal(snapshot.overflow.frames, 3);
  assert.deepEqual(snapshot.overflow.kinds, { data: 0, full: 2, delta: 1, checkpoint: 0, elided: 0, resync: 0 });

  const noted = snapshot.peers.reduce((acc, p) => ({
    jsonBytes: acc.jsonBytes + p.jsonBytes,
    frames: acc.frames + p.frames,
    kinds: Object.fromEntries(Object.entries(acc.kinds).map(([k, v]) => [k, v + p.kinds[k]])),
  }), { jsonBytes: 0, frames: 0, kinds: { data: 0, full: 0, delta: 0, checkpoint: 0, elided: 0, resync: 0 } });
  assert.equal(noted.jsonBytes + snapshot.overflow.jsonBytes, 65, 'peers + overflow = every byte noted');
  assert.equal(noted.frames + snapshot.overflow.frames, 8, 'peers + overflow = every frame noted');
  assert.deepEqual(Object.fromEntries(Object.entries(noted.kinds).map(([k, v]) => [k, v + snapshot.overflow.kinds[k]])),
    { data: 5, full: 2, delta: 1, checkpoint: 0, elided: 0, resync: 0 }, 'per-kind totals are conserved too');

  // A peer that returns after eviction is a NEW peer: it evicts the current oldest and its old
  // counters stay in overflow (totals are never resurrected or double-counted).
  accounting.note({ peerId: 'p-1', domain: 'control', direction: 'sent', jsonBytes: 1 });
  const after = accounting.snapshot();
  assert.deepEqual(after.peers.map((p) => p.peerId), ['p-3', 'p-1'], 'the re-appearing peer is inserted as the newest');
  assert.equal(after.overflow.peers, 2);
  assert.equal(after.overflow.jsonBytes, 15 + 20, 'the second eviction is added, never lost');
  assert.equal(after.peers.length, 2, 'the cap holds no matter how many peers appear');
});

test('accounting: reset clears every counter and restarts the window', () => {
  const clock = fixedClock(100);
  const accounting = createPeerTrafficAccounting({ now: clock.now, maxPeers: 1 });
  accounting.note({ peerId: 'p-1', domain: 'assets', direction: 'sent', jsonBytes: 4 });
  accounting.note({ peerId: 'p-2', domain: 'assets', direction: 'sent', jsonBytes: 6 });
  assert.equal(accounting.snapshot().overflow.peers, 1);

  clock.advance(10);
  accounting.reset();
  const snapshot = accounting.snapshot();
  assert.equal(snapshot.startedAt, 110, 'reset moves the window start');
  assert.equal(snapshot.observedAt, 110);
  assert.deepEqual(snapshot.peers, []);
  assert.deepEqual(snapshot.overflow, { peers: 0, jsonBytes: 0, frames: 0, kinds: { data: 0, full: 0, delta: 0, checkpoint: 0, elided: 0, resync: 0 } });
  assert.equal(snapshot.transportBytes, null);
  assert.deepEqual(createPeerTrafficAccounting({ maxPeers: 3 }).snapshot().peers, [], 'a fresh counter starts empty');
});

// The process-wide singleton: ONE lazily-created counter that any module can note into without being
// handed an instance. It is never replaced (a reset empties it in place, so held references stay
// valid) and the `*ProcessTraffic` wrappers are transport-safe — a malformed note is a dropped
// diagnostic, never a throw into a sender's hot path and never a partial mutation.
test('accounting: the process counter is ONE stable lazy instance, reset in place, never fatal', () => {
  resetProcessTrafficForTests();
  const first = getProcessAccounting();
  assert.equal(getProcessAccounting(), first, 'ONE lazy instance, stable across calls');
  assert.equal(snapshotProcessTraffic().peers.length, 0, 'a fresh process counter starts empty');
  assert.equal(snapshotProcessTraffic().scope, 'this-process');
  assert.equal(snapshotProcessTraffic().transportBytes, null, 'transport framing bytes stay unmeasured');

  assert.equal(noteProcessTraffic({ peerId: 'box-a', domain: 'control', direction: 'sent', jsonBytes: 12, frames: 2 }), true);
  const snapshot = snapshotProcessTraffic();
  assert.equal(snapshot.peers[0].peerId, 'box-a');
  assert.equal(snapshot.peers[0].jsonBytes, 12);
  assert.equal(snapshot.coverage, 'partial', 'never claims a complete coverage it does not have');

  snapshot.peers[0].jsonBytes = 9_999;
  snapshot.peers[0].kinds.data = 9_999;
  assert.equal(snapshotProcessTraffic().peers[0].jsonBytes, 12, 'a snapshot is a copy');
  assert.equal(snapshotProcessTraffic().peers[0].kinds.data, 2);

  // A bad note is a diagnostic, not a transport failure, and it mutates nothing.
  assert.equal(noteProcessTraffic({ peerId: 'box-a', domain: 'gossip', direction: 'sent' }), false, 'an unknown domain is refused safely');
  assert.equal(noteProcessTraffic({ peerId: '', domain: 'control', direction: 'sent' }), false, 'an empty peer id is refused safely');
  assert.equal(noteProcessTraffic(undefined), false, 'an absent entry is refused safely');
  assert.equal(snapshotProcessTraffic().peers[0].jsonBytes, 12, 'no refused note changed the counter');

  const same = resetProcessTrafficForTests();
  assert.equal(same, first, 'reset returns the SAME object — the instance is never replaced');
  assert.equal(getProcessAccounting(), first, 'and the module still hands out that same identity');
  assert.deepEqual(snapshotProcessTraffic().peers, []);
  assert.equal(snapshotProcessTraffic().overflow.peers, 0);
});

test('accounting: the process counter conserves every total into overflow at its own default bound', () => {
  resetProcessTrafficForTests();
  const bound = DEFAULT_MAX_PEERS;
  const noted = bound + 3;
  for (let i = 0; i < noted; i += 1) {
    noteProcessTraffic({ peerId: `p-${i}`, domain: 'control', direction: 'sent', jsonBytes: 2, frames: 1 });
  }
  const snapshot = snapshotProcessTraffic();
  assert.equal(snapshot.peers.length, bound, 'the default peer cap holds');
  assert.equal(snapshot.overflow.peers, noted - bound, 'evicted peers fold into ONE overflow row');
  const peerBytes = snapshot.peers.reduce((total, peer) => total + peer.jsonBytes, 0);
  const peerFrames = snapshot.peers.reduce((total, peer) => total + peer.frames, 0);
  assert.equal(peerBytes + snapshot.overflow.jsonBytes, noted * 2, 'every noted byte is conserved');
  assert.equal(peerFrames + snapshot.overflow.frames, noted, 'every noted frame is conserved');
  assert.equal(snapshot.transportBytes, null, 'conservation is over APPLICATION bytes only');
  resetProcessTrafficForTests();
});

// ---------------------------------------------------------------------------------------------
// The bulk feed
// round is scoped to the ADMITTED BULK set (at most the one standby). An EMPTY scope does ZERO work
// — no remote request, no local Memda call, no conversation mutation, no prune — and an omitted
// selector keeps the existing explicit-demand round contract.
// ---------------------------------------------------------------------------------------------

test('explicit [] bulk scope over a whole reachable roster does ZERO work (no remote, no Memda, no prune)', async () => {
  const hubDb = openBrain('hub-bulk-empty.db', HUB);
  const mDb = openBrain('m1-bulk-empty.db', M1);
  const hub = makeStore(hubDb, HUB);
  const member = makeStore(mDb, M1);
  markJoined(mDb, HUB);
  insertEntity(mDb, 'from-member-bulk');

  const { fetchImpl, calls } = makeFetch(new Map([['http://member-1.test', member]]));
  const memda = makeMemda(hub);
  const ctm = makeCtmStore('ctm-bulk-empty');
  const beforeCtm = ctmRowCount(ctm);

  const result = await runBrainMemberRound({
    db: { listMachineRows: () => [machineRow(M1, 'http://member-1.test')], getDb: () => ctm },
    fetchImpl, memda, env: {}, selfInstanceId: HUB,
    bulkTargetIds: [], // PRESENT and empty: never "all"
  });

  assert.deepEqual(result.members, [], 'no member was attempted');
  assert.equal(result.pruned, 0);
  assert.deepEqual(calls, [], 'zero remote requests');
  assert.deepEqual(memda.calls, [], 'the hub never even resolved/dialled its own Memda');
  assert.equal(member.counters.applyCalls, 0);
  assert.equal(hub.counters.pruneCalls, 0, 'no prune without a synced member');
  assert.equal(ctmRowCount(ctm), beforeCtm, 'no conversation mutation');
  assert.deepEqual(entityNames(hubDb), [], 'and nothing was pulled into the hub brain');
});

test('a configured bulk scope contacts ONLY the admitted id, and an omitted scope keeps explicit demand', async () => {
  const hubDb = openBrain('hub-bulk-scoped.db', HUB);
  const m1Db = openBrain('m1-bulk-scoped.db', M1);
  const m2Db = openBrain('m2-bulk-scoped.db', M2);
  const hub = makeStore(hubDb, HUB);
  const m1 = makeStore(m1Db, M1);
  const m2 = makeStore(m2Db, M2);
  markJoined(m1Db, HUB);
  markJoined(m2Db, HUB);

  const members = new Map([['http://member-1.test', m1], ['http://member-2.test', m2]]);
  const rows = [machineRow(M1, 'http://member-1.test'), machineRow(M2, 'http://member-2.test')];

  const scoped = makeFetch(members);
  await runBrainMemberRound({
    db: { listMachineRows: () => rows },
    fetchImpl: scoped.fetchImpl, memda: makeMemda(hub), env: {}, selfInstanceId: HUB,
    bulkTargetIds: [M1],
    isBulkTarget: (id) => id === M1,
  });
  const origins = new Set(scoped.calls.map((c) => c.origin));
  assert.deepEqual([...origins], ['http://member-1.test'], 'only the admitted bulk target is dialled');

  _resetMemorySyncStateForTests();
  _resetMemberJoinStateForTests();

  // An OMITTED selector is the existing standalone/explicit-demand contract: every paired reachable
  // member is a candidate (this is what the direct diagnostic callers rely on).
  const unscoped = makeFetch(members);
  await runBrainMemberRound({
    db: { listMachineRows: () => rows },
    fetchImpl: unscoped.fetchImpl, memda: makeMemda(hub), env: {}, selfInstanceId: HUB,
  });
  const allOrigins = new Set(unscoped.calls.map((c) => c.origin));
  assert.deepEqual([...allOrigins].sort(), ['http://member-1.test', 'http://member-2.test']);
});

test('a revocation DURING the round stops the next member exchange and is reported by name', async () => {
  const hubDb = openBrain('hub-bulk-revoke.db', HUB);
  const m1Db = openBrain('m1-bulk-revoke.db', M1);
  const m2Db = openBrain('m2-bulk-revoke.db', M2);
  const hub = makeStore(hubDb, HUB);
  const m1 = makeStore(m1Db, M1);
  const m2 = makeStore(m2Db, M2);
  markJoined(m1Db, HUB);
  markJoined(m2Db, HUB);

  const members = new Map([['http://member-1.test', m1], ['http://member-2.test', m2]]);
  const base = makeFetch(members);
  let revoked = false;
  // The revocation lands inside the FIRST member's exchange — i.e. after the round's scope was
  // resolved, so only the per-member recheck can stop the second dispatch.
  const fetchImpl = async (url, opts) => {
    const response = await base.fetchImpl(url, opts);
    if (String(url).includes('/api/sync/brain/v2/vector')) revoked = true;
    return response;
  };

  const result = await runBrainMemberRound({
    db: { listMachineRows: () => [machineRow(M1, 'http://member-1.test'), machineRow(M2, 'http://member-2.test')] },
    fetchImpl, memda: makeMemda(hub), env: {}, selfInstanceId: HUB,
    bulkTargetIds: [M1, M2],
    isBulkTarget: () => !revoked,
  });

  const states = result.members.map((m) => [m.instanceId, m.state]);
  assert.deepEqual(states, [[M1, 'synced'], [M2, 'population_not_admitted']], JSON.stringify(result.members));
  assert.equal(base.calls.some((c) => c.origin === 'http://member-2.test'), false, 'the revoked member was never dialled');
  assert.equal(m2.counters.applyCalls, 0);
});

// Helper: the private-pull custody case, on THIS file's runner wiring and real fixtures.
registerMemorySyncCustodyContracts({ test, assert, HUB, M1, makeCtmStore, commitGenuineOwnerProof, CUSTODY_KEY, commitCtmItem, ctmItem, makeFetch, ctmRowCount, syncMemberConversationOnce });

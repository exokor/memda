'use strict';

// The conversation leg's WINDOW
// EXCLUSION, split out of tests/memory-sync.test.js. That file reached the 1500-line cap
// (lint/file-size.config.json) when these cases landed — the same reason its predecessor,
// tests/memory-sync-brain-dial-status.test.js, exists — so the block moved here rather than
// compacting the host.
//
// The DIAL and the ROUND under test are the real ones (lib/memory-sync.js, runBrainMemberRound);
// only the two ENDS they dial are stand-ins.
//
// This file may NOT reach into the sibling project. The host's brain fixtures require its files by
// literal path, which tools/layout-literal-lint.js counts as new `path-contains` sites for this file
// (its baseline is per (file, rule) and "shrink only"), and resolving that directory from
// packages/shared/repo-root.js / tools/lib-repo-layout.js instead is a tools/dynamic-require-lint.js failure whose
// only repair is a declaration in the ratchet tests/dynamic-requires.json. Both repairs are
// ratchet edits, so neither is available here.
//
// So the member's brain is modelled as the WIRE SURFACE the dial actually reads — `clockSeedDone` /
// `instanceId` / `vector` / `entries` / `more` / `applied` — exactly as its sibling
// tests/memory-sync-brain-dial-status.test.js models the same dial, with the shapes taken from the
// real v2 routes (`/api/sync/brain/v2/*`, `/api/memda/sync/v2/*`). The conversation leg is NOT
// faked: it runs against a real CTM store (lib/conversation-store-v2.js, lib/conversation-sync.js —
// both in this project), because the exclusion is the conversation leg's own reply.
//
// process.env is never touched — flags and credentials are passed as explicit deps, exactly as
// runBrainMemberRound accepts them. H-4: in-memory only, no filesystem, no port, no child process.

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { runBrainMemberRound, memorySyncStatus, memorySyncMemberState, _resetMemorySyncStateForTests } = require('../lib/memory-sync');
const { _resetMemberJoinStateForTests } = require('../lib/memory-join');
const conversationStore = require('../lib/conversation-store-v2');
const { STORAGE_BRAND, STORAGE_BRAND_HEADER } = require('@memda/shared/storage-brand');

const HUB = 'hub-inst';
const M1 = 'member-1';
const MEMBER_URL = 'http://member-1.test';
// 2026-01-01T00:00:00.000Z — the `updated_at` a row clock carries; this dial never reads it.
const ROW_UPDATED_AT = '2026-01-01T00:00:00.000Z';

/**
 * One end's brain, reduced to what the dial reads off the wire: the version vector it reports, the
 * rows it still owes a peer, and the rows it has taken from one. The three methods mirror the real
 * store's `readVector` / `changesSince` / `apply` — the sibling project's brain-sync-v2.js — as the
 * sibling brain-dial test models the same dial.
 *
 * `vector` names every origin this end has heard from: a member whose vector names the hub origin is
 * ALREADY JOINED, which is what keeps the round out of lib/memory-join.js's snapshot branch.
 */
function makeBrain(instanceId, opts = {}) {
  return {
    instanceId,
    vector: { ...(opts.vector || {}) },
    rows: (opts.rows || []).slice(),
    taken: [],
    counters: { applyCalls: 0, pruneCalls: 0 },
    readVector() {
      return { ok: true, instanceId: this.instanceId, vector: { ...this.vector }, clockSeedDone: true };
    },
    // One page, then empty: the dial's own loop stops on `more !== true`.
    changesSince() {
      const entries = this.rows;
      this.rows = [];
      return { ok: true, entries, more: false, clockSeedDone: true };
    },
    // The route's own reply: `applied` is the count the caller adds to `pulled`, `vector` the new
    // pull cursor (lib/memory-sync.js:422-423).
    apply(body) {
      this.counters.applyCalls += 1;
      const entries = Array.isArray(body && body.entries) ? body.entries : [];
      const ids = entries.map((entry) => String(entry && (entry.rowId || entry.row_id)));
      this.taken.push(...ids);
      if (body && body.sourceInstanceId) {
        const origin = String(body.sourceInstanceId);
        this.vector = { ...this.vector, [origin]: (Number(this.vector[origin]) || 0) + ids.length };
      }
      return { ok: true, applied: ids.length, vector: { ...this.vector } };
    },
  };
}

// The member's HTTP face: every `<memberUrl>/api/sync/brain/v2/*` request is served by that member's
// brain. An origin with no brain is a transport fault (`unreachable`, status 0), exactly as the real
// dial's own catch reports it.
function makeFetch(brainsByOrigin) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const parsed = new URL(url);
    const brain = brainsByOrigin.get(parsed.origin);
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ origin: parsed.origin, path: parsed.pathname, method: opts.method || 'GET', body, headers: opts.headers || {} });
    // A member stamps its storage brand on EVERY reply, exactly as the real serving gate does.
    // A 2xx without it is read as a refusal, so this is not decoration (packages/shared/storage-brand.js).
    const reply = (status, json) => ({ ok: status < 400, status, headers: new Headers({ [STORAGE_BRAND_HEADER]: STORAGE_BRAND }), json: async () => json });
    if (!brain) throw new Error(`unreachable: ${parsed.origin}`);
    switch (parsed.pathname) {
      case '/api/sync/brain/v2/vector':
        return reply(200, brain.readVector());
      case '/api/sync/brain/v2/changes': {
        const page = brain.changesSince({ since: body?.since, limit: body?.limit });
        if (page.clockSeedDone === false) return reply(409, { ok: false, error: 'clock_seed_pending' });
        return reply(200, { ok: true, entries: page.entries, more: page.more });
      }
      case '/api/sync/brain/v2/apply': {
        // The hub names itself as the member's home on the push leg; the dial's own header is
        // forwarded, exactly as the real route reads it.
        const memberOf = (opts.headers || {})['X-CTM-Memory-Sync-Home'] || '';
        return reply(200, brain.apply({ sourceInstanceId: body?.sourceInstanceId, entries: body?.entries || [], ...(memberOf ? { memberOf } : {}) }));
      }
      default:
        return reply(404, { ok: false, error: 'not_found' });
    }
  };
  return { fetchImpl, calls };
}

// The hub's LOCAL Memda face, in the shape lib/memda-client.js's requestJson resolves.
function makeMemda(brain) {
  const calls = [];
  return {
    calls,
    async requestJson(pathname, opts = {}) {
      const parsed = new URL(pathname, 'http://127.0.0.1');
      const body = opts.body || null;
      calls.push({ path: parsed.pathname, method: opts.method || 'GET', body });
      const reply = (status, json) => ({ status, headers: {}, body: JSON.stringify(json), json });
      switch (parsed.pathname) {
        case '/api/memda/sync/v2/vector':
          return reply(200, brain.readVector());
        case '/api/memda/sync/v2/changes':
          return reply(200, brain.changesSince({ since: body?.since, limit: body?.limit }));
        case '/api/memda/sync/v2/apply':
          return reply(200, brain.apply(body || {}));
        // The round's last step tells the hub's own Memda what the member reported.
        case '/api/memda/sync/v2/member-vector':
          brain.memberVector = body;
          return reply(200, { ok: true });
        case '/api/memda/sync/v2/prune-tombstones':
          brain.counters.pruneCalls += 1;
          return reply(200, { ok: true, pruned: 0 });
        default:
          return reply(404, { ok: false, error: 'not_found' });
      }
    },
  };
}

function machineRow(instanceId, url, extra = {}) {
  return { instanceId, url, urls: [url], enabled: 1, health: 'reachable', ...extra };
}

const openDbs = [];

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

// The round's injected db MODULE: machine rows for the candidate filter, getDb() for the store.
function ctmDbModule(rows, handle) {
  return { listMachineRows: () => rows, getDb: () => handle };
}

test.after(() => {
  for (const db of openDbs) { try { db.close(); } catch { /* expected: already closed */ } }
});

test.beforeEach(() => { _resetMemorySyncStateForTests(); _resetMemberJoinStateForTests(); });

// ------------------------------------------------------------------------------------------------
// The conversation leg is
// EXCLUDED from a brand window (lib/api/conversation-sync-routes.js answers the window's peers
// `conversation_leg_excluded_from_window` instead of `storage_brand_mismatch`). The dialler must read
// that as a KNOWN, non-retrying, non-failing state — not a brand mismatch (so the member is never
// parked by the 15-minute brand backoff and memory sync to the same peer keeps running), not
// unreachable, not an error — and the round must not read as failed.
//
// The refusing gate stamps its OWN brand on that 409, so the exclusion text alone is not enough: the
// dial has to ask for the exclusion BEFORE the generic brand judge, or the reply is swallowed as an
// ordinary storage_brand_mismatch (see packages/shared/storage-brand.js's reply truth table).

/** The gate's exclusion 409, stamped with the PEER's own brand exactly as the real gate stamps it. */
function exclusionReply(peerBrand, mineBrand) {
  return {
    ok: false,
    status: 409,
    headers: new Headers({ [STORAGE_BRAND_HEADER]: peerBrand }),
    json: async () => ({ ok: false, error: 'conversation_leg_excluded_from_window', mine: peerBrand, theirs: mineBrand }),
  };
}

test('an open-window peer is excluded on the conversation leg, not failed, not parked, and memory still syncs', async () => {
  // The hub owns one origin of its own; the member is ALREADY JOINED (its vector names the hub
  // origin) and owes exactly one row — so this round is the ordinary feed, not a join snapshot.
  const hub = makeBrain(HUB, { vector: { [HUB]: 0 } });
  const member = makeBrain(M1, {
    vector: { [HUB]: 0, [M1]: 1 },
    rows: [{ table: 'entities', rowId: 'from-member', origin: M1, originSeq: 1, updatedAt: ROW_UPDATED_AT, deleted: 0, payload: { id: 'from-member' } }],
  });
  const hubCtm = makeCtmStore(HUB);
  const peerBrand = 'otherbrand';
  // Only the conversation dials are excluded; every brain dial answers normally, with OUR brand.
  const base = makeFetch(new Map([[MEMBER_URL, member]]));
  const convDials = [];
  const fetchImpl = async (url, opts) => {
    if (String(url).includes('/api/sync/conversation/')) { convDials.push(String(url)); return exclusionReply(peerBrand, STORAGE_BRAND); }
    return base.fetchImpl(url, opts);
  };

  const memda = makeMemda(hub);
  const logs = [];
  let t = Date.parse('2026-11-16T00:00:00Z');
  const round = () => runBrainMemberRound({
    db: ctmDbModule([machineRow(M1, MEMBER_URL)], hubCtm),
    fetchImpl, memda, env: {}, selfInstanceId: HUB, now: () => t, log: (l) => logs.push(String(l)),
  });

  const r1 = await round();
  const m = r1.members[0];
  // 1. the state, carrying the brand pair the refusal named.
  assert.equal(m.conversation.state, 'excluded_window');
  assert.equal(m.conversation.error, 'conversation_leg_excluded_from_window');
  assert.deepEqual(m.conversation.detail, { mine: STORAGE_BRAND, theirs: peerBrand });
  // 2. memory sync to the SAME peer ran and applied, in the SAME round (the required assertion).
  assert.equal(m.state, 'synced');
  assert.ok(base.calls.some((c) => c.path === '/api/sync/brain/v2/vector'), 'the memory leg was dialled in the excluded round');
  assert.deepEqual(hub.taken, ['from-member'], 'the brain leg still pulled and applied the member row, in the same round');
  // 3. no failure, no unreachable alert, no brand-mismatch log line, no retry inside the round.
  assert.equal(r1.ok, true, 'an exclusion is not a failed round');
  assert.equal(m.backoff, undefined, 'the member was not parked');
  assert.deepEqual(logs, [], 'the exclusion is not logged as a brand mismatch');
  assert.equal(convDials.length, 1, 'one conversation dial, no retry storm');
  // ...and the fleet-wide PRUNE gate (`members.every(m => m.state === 'synced')`) still fires: the
  // exclusion rides in the member's `conversation` sub-object, so it can never suppress the prune.
  assert.equal(hub.counters.pruneCalls, 1, 'the round still pruned tombstones');
  // 4. it is REPORTED as the known state (the Machines row reads this accessor), and by the round.
  assert.deepEqual(memorySyncMemberState(M1), { state: 'excluded_window' });
  assert.equal(memorySyncStatus().members[0].conversation.state, 'excluded_window');
  // 5. nothing was parked: the next round dials the peer again, one dial per round, never a storm.
  const brainBefore = base.calls.length;
  t += 60_000;
  const r2 = await round();
  assert.ok(base.calls.length > brainBefore, 'the next round dialled the excluded peer again');
  assert.equal(r2.members[0].conversation.state, 'excluded_window');
  assert.equal(r2.ok, true, 'still not a failed round');
  assert.equal(convDials.length, 2, 'one dial per round, never a retry storm');
});

// ── byte-identity: an ORDINARY brand refusal is unchanged by the per-leg map ─────────────────
// A single-leg refusal must behave the same as before when no window is named. An ordinary
// `storage_brand_mismatch` on the CONVERSATION leg still parks the WHOLE member for 15
// minutes exactly as before — the per-leg map writes the park entry for BOTH legs, so keying by leg
// did NOT weaken today's behaviour. Only the exclusion is the new, single-leg, non-parking case.
test('byte-identity: an ordinary brand refusal on the conversation leg still parks the whole member', async () => {
  const hub = makeBrain(HUB, { vector: { [HUB]: 0 } });
  const member = makeBrain(M1, {
    vector: { [HUB]: 0, [M1]: 1 },
    rows: [{ table: 'entities', rowId: 'from-member', origin: M1, originSeq: 1, updatedAt: ROW_UPDATED_AT, deleted: 0, payload: { id: 'from-member' } }],
  });
  const hubCtm = makeCtmStore(HUB);
  const peerBrand = 'otherbrand';
  const base = makeFetch(new Map([[MEMBER_URL, member]]));
  const convDials = [];
  const fetchImpl = async (url, opts) => {
    if (String(url).includes('/api/sync/conversation/')) {
      convDials.push(String(url));
      return { status: 409, headers: new Headers({ [STORAGE_BRAND_HEADER]: peerBrand }), json: async () => ({ ok: false, error: 'storage_brand_mismatch', mine: peerBrand, theirs: STORAGE_BRAND }) };
    }
    return base.fetchImpl(url, opts);
  };
  const memda = makeMemda(hub);
  let t = Date.parse('2026-11-16T00:00:00Z');
  const round = () => runBrainMemberRound({
    db: ctmDbModule([machineRow(M1, MEMBER_URL)], hubCtm),
    fetchImpl, memda, env: {}, selfInstanceId: HUB, now: () => t, log: () => {},
  });

  const r1 = await round();
  assert.equal(r1.members[0].conversation.state, 'brand_mismatch', 'the refusal is named, not excluded');
  assert.equal(convDials.length, 1, 'one conversation dial, no retry inside the round');
  // The WHOLE member is parked: the next round dials NEITHER leg, exactly as before the change.
  const dials = base.calls.length + convDials.length;
  t += 60_000;
  const r2 = await round();
  assert.equal(r2.members[0].backoff, true, 'an ordinary refusal parks the whole member (both legs), as today');
  assert.equal(r2.members[0].state, 'brand_mismatch');
  assert.deepEqual(r2.members[0].detail, { mine: STORAGE_BRAND, theirs: peerBrand });
  assert.equal(base.calls.length + convDials.length, dials, 'nothing was dialled inside the 15 min window');
  assert.deepEqual(memorySyncMemberState(M1), { state: 'brand_mismatch' });
});

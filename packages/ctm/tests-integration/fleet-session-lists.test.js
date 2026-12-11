'use strict';

// The fleet
// session-LIST fan-out on two REAL CTM processes linked hub -> box over the real HTTP + CONTROL link
// (tests/helpers/remote-pair — the same pairing tests-integration/cross-machine-session-context.test.js
// drives). Every assertion here is end-to-end: a real hub, a real box, the real signed forward.
//
// Topology is ONE hub + ONE box. tests/helpers/remote-pair.js `configureRemotePair()` binds
// module-level singletons (`hubWsUrl`, `boxInstanceId`), so a second pairing is not supported without
// editing that helper — which this change does not own (a helper change would be a STOP-and-report).
//
// What the seed models: the hub owns H1/H2; the box owns B1 and holds COPIES of the hub's H1
// and of an H9 the hub never had — the 3,775 copies from box A that must never be re-attributed to the
// hub, never crowd out the box's own row, and never appear twice.
//
// The Recent catalog is published off-thread, so freshness is waited for with ../../../tools/wait-for
// (never a fixed sleep). Every latency figure is a diagnostic, never an assertion.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const {
  HUB_TAG, BOX_TAG, configureRemotePair, hostEnv, api, readInstanceId,
} = require('../tests/helpers/remote-pair');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
const LIST = '/api/recent-sessions?limit=200';
const SEARCH = '/api/sessions/search?q=fleetneedle&limit=50';
const CONVERSATIONS = '/api/conversations?limit=100';

// Ids are UUID-shaped, matching the real rows these stand in for.
const H1 = 'aaaaaaaa-0000-4000-8000-000000000011';
const H2 = 'aaaaaaaa-0000-4000-8000-000000000012';
const B1 = 'bbbbbbbb-0000-4000-8000-000000000021';
const H9 = 'cccccccc-0000-4000-8000-000000000099';
const NEEDLE = 'fleetneedle';

// The Recent catalog is published off-thread on a 60 s default TTL (server.js _RECENT_SESSIONS_CACHE_TTL,
// parseCacheTtl defaultMs 60_000 / minPositiveMs 10_000). A 10 s TTL is the shortest legal value that
// makes each host rebuild + republish promptly, so the waitFor polls below converge in seconds instead of
// a minute. (Not a TM-6 site: the value is a string and the key is upper-case, not the lint's
// `<lower>Timeout|Deadline|Ttl|GraceMs: <number>` shape.)
// Host load shedding off: these servers assert functional route contracts, and on a loaded test host
// (load > cores) shedding pauses the batch read-pool class, so the answer would be a deferral, not the contract.
const FRESH_RECENT_ENV = { CTM_RECENT_SESSIONS_CACHE_TTL_MS: '10000', CTM_LOAD_SHED: '0' };

/**
 * One session in a running host's own files: identity in ctm_sessions (core.db, or task-manager.db
 * pre-split) plus the canonical agent_sessions row that makes it visible.
 *
 * Both owner columns are probed with PRAGMA (db.js `_safeAlterAddColumn` adds them, the v1 DDL does
 * not), and the agent row exists because lib/recent-session-visibility.js `hasCanonicalBacking`
 * requires one of: an existing jsonl_path, an agent_sessions row with project_path/first_message,
 * file_size > 2048 or user_msg_count > 0. A bare ctm_sessions row is filtered out of Recent.
 */
function seedSession(dataDir, { sessionId, agentSessionId, title, ownerInstanceId }) {
  for (const name of ['core.db', 'task-manager.db']) {
    const file = path.join(dataDir, name);
    if (!fs.existsSync(file)) continue;
    const db = new Database(file, { timeout: 5000 });
    try {
      const tableExists = (table) => Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table),
      );
      const columnsOf = (table) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
      const insert = (table, values) => {
        const columns = columnsOf(table);
        const keys = Object.keys(values).filter((key) => columns.has(key));
        db.prepare(`INSERT OR REPLACE INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
          .run(...keys.map((key) => values[key]));
      };

      if (tableExists('ctm_sessions')) {
        insert('ctm_sessions', {
          id: sessionId,
          provider: 'claude',
          project_path: '/repo',
          cwd: '/repo',
          title,
          created_at: '2026-11-01 01:00:00',
          updated_at: '2026-11-01 01:10:00',
          execution_host_instance_id: ownerInstanceId,
          current_owner_instance_id: ownerInstanceId,
        });
      }
      if (tableExists('agent_sessions')) {
        insert('agent_sessions', {
          agent_session_id: agentSessionId,
          ctm_session_id: sessionId,
          provider: 'claude',
          project_path: '/repo',
          jsonl_path: '',
          title,
          first_message: `${NEEDLE} first message`,
          file_size: 4096,
          user_msg_count: 1,
          modified_at: '2026-11-01T01:10:00Z',
          created_at: '2026-11-01 01:00:00',
          updated_at: '2026-11-01 01:10:00',
        });
      }
    } finally {
      db.close();
    }
  }
}

const rowId = (row) => String((row && (row.sessionId || row.id)) || '');

async function fetchRows(server, pathname) {
  const res = await api(server, 'GET', pathname);
  const rows = res.status === 200 && Array.isArray(res.body && res.body.sessions) ? res.body.sessions : null;
  return { res, rows };
}

/** Poll a host's OWN Recent list until it lists every id — the catalog is built off-thread. */
function waitForRecentIds(server, ids, label) {
  return waitFor(async () => {
    const { rows } = await fetchRows(server, LIST);
    if (!rows) return false;
    const seen = new Set(rows.map(rowId));
    return ids.every((id) => seen.has(id)) ? rows : false;
  }, { timeoutMs: HANG_GUARD_MS, intervalMs: 250, label });
}

// ---------------------------------------------------------------------------------------------
// The PRECONDITION: the box's PUBLISHED catalog carries the owner (`|self`) variant.
//
// buildRecentSessionCatalogVariantBundle emits 2 variants per limit shape without the owner dimension
// and 4 with it (lib/recent-session-catalog-response.js `buildRecentSessionCatalogVariantBundle`), over
// the 5 frozen common limits (server/init/06.js `_RECENT_CATALOG_COMMON_LIMITS`), so the published
// count is 10 while the owner dimension is absent and 20 once it exists. The dimension is emitted only
// when the build saw a readable owner lineage AND a foreign-owned row (lib/recent-session-catalog-response.js
// `hasForeignRow`). An EMPTY lineage (identity not readable yet) fails OPEN: no `|self` key is built and
// an owner=self request silently falls back to the all-variant (server/parts/20-api-session.js:179-181,
// pinned by tests/recent-catalog-owner-filter.test.js:205-212). `ownerLocalIds` is read lazily at build
// time from the box's own instance-identity lineage (server/parts/17-schedule-recent.js:147-148,
// `getInstanceIdentity({required:false})?.lineage`), so a bundle published before the box's lineage
// existed answers owner=self with the box's COPIES of the hub's rows — the recurring
// `ids.has(H1) true !== false`.
//
// Wait on the PRECONDITION -- that the box CAN answer owner=self -- never on the assertion itself
// (that H1/H9 are absent, which is what the owner-variant test reads).
const RECENT_CATALOG_OWNER_VARIANT_COUNT = 20;

/** Poll until the box's published Recent catalog exposes the owner (`|self`) variant. */
function waitForOwnedRecentCatalog(server) {
  return waitFor(async () => {
    // A LIST request past the cache TTL schedules the sessions rebuild whose completion advances the
    // catalog generation and republishes the bundle from the CURRENT lineage
    // (server/parts/17-schedule-recent.js `_scheduleRecentSessionsRebuild` -> `_advanceRecentCatalogGeneration`,
    // server/parts/20-api-session.js `apiRecentSessions`).
    await fetchRows(server, LIST);
    const res = await api(server, 'GET', '/api/diagnostics/perf-summary');
    const published = res.status === 200 && res.body && res.body.recentCatalog;
    return !!published && Number(published.variants) >= RECENT_CATALOG_OWNER_VARIANT_COUNT;
  }, { timeoutMs: HANG_GUARD_MS, intervalMs: 250, label: 'the box\'s published Recent catalog carries the owner (|self) variant' });
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function entryFor(body, machineId) {
  return (Array.isArray(body && body.machines) ? body.machines : [])
    .find((entry) => String(entry.machine_id || '') === String(machineId));
}

let tmpRoot = '';
let hub = null;
let box = null;
let hubInstanceId = '';
let boxInstanceId = '';

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fleet-session-lists-'));
  const hubDir = path.join(tmpRoot, 'hub');
  const boxDir = path.join(tmpRoot, 'box');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(boxDir, { recursive: true });
  box = await startServer({ dataDir: boxDir, env: { ...hostEnv(BOX_TAG), ...FRESH_RECENT_ENV }, readyTimeoutMs: HANG_GUARD_MS });
  hub = await startServer({ dataDir: hubDir, env: { ...hostEnv(HUB_TAG), ...FRESH_RECENT_ENV }, readyTimeoutMs: HANG_GUARD_MS });
  boxInstanceId = await readInstanceId(box);
  hubInstanceId = await readInstanceId(hub);
  configureRemotePair({ hangGuardMs: HANG_GUARD_MS, wsUrl: `ws://127.0.0.1:${hub.port}`, boxInstanceId });
  const registered = await api(hub, 'POST', '/api/machines', { url: box.url, displayName: 'Test Box' });
  assert.equal(registered.status, 200, `POST /api/machines: ${registered.status} ${registered.text.slice(0, 400)}`);

  seedSession(hubDir, { sessionId: H1, agentSessionId: `${H1}-agent`, title: `${NEEDLE} hub one`, ownerInstanceId: hubInstanceId });
  seedSession(hubDir, { sessionId: H2, agentSessionId: `${H2}-agent`, title: `${NEEDLE} hub two`, ownerInstanceId: hubInstanceId });
  seedSession(boxDir, { sessionId: B1, agentSessionId: `${B1}-agent`, title: `${NEEDLE} box one`, ownerInstanceId: boxInstanceId });
  seedSession(boxDir, { sessionId: H1, agentSessionId: `${H1}-copy-agent`, title: `${NEEDLE} hub one`, ownerInstanceId: hubInstanceId });
  seedSession(boxDir, { sessionId: H9, agentSessionId: `${H9}-copy-agent`, title: `${NEEDLE} hub nine`, ownerInstanceId: hubInstanceId });

  await waitForRecentIds(hub, [H1, H2], 'the hub\'s own Recent catalog lists H1/H2');
  await waitForRecentIds(box, [B1, H1, H9], 'the box\'s own Recent catalog lists B1/H1/H9');
  // The all-variant above can be satisfied by a bundle published before the box's lineage existed; the
  // owner=self answer the test reads needs the `|self` variant, so wait for that PRECONDITION too.
  await waitForOwnedRecentCatalog(box);
});

after(async () => {
  // Tolerates an already-stopped box (the box-down test stops it): server-fixture stop() is idempotent.
  for (const srv of [hub, box]) {
    try { if (srv) await srv.stop(); } catch { /* expected: already stopped */ }
  }
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('Recent: the hub merges the box row (stamped) and drops the box copies of its own', async () => {
  const res = await api(hub, 'GET', `${LIST}&scope=fleet`);
  assert.equal(res.status, 200, res.text.slice(0, 400));
  const rows = res.body.sessions;
  assert.ok(Array.isArray(rows), JSON.stringify(res.body).slice(0, 400));
  const byId = new Map(rows.map((row) => [rowId(row), row]));

  assert.ok(byId.has(H1) && byId.has(H2), `hub rows present: ${JSON.stringify([...byId.keys()])}`);
  assert.ok(byId.has(B1), `box row present: ${JSON.stringify([...byId.keys()])}`);
  assert.equal(rows.filter((row) => rowId(row) === H1).length, 1, 'exactly ONE H1 (the hub\'s own)');
  assert.equal(byId.has(H9), false, 'H9 is owned by this hub but absent locally — never resurrected from a box copy');

  assert.equal(byId.get(H1).machine, undefined, 'a local row carries no machine stamp');
  assert.equal(byId.get(H2).machine, undefined, 'a local row carries no machine stamp');
  assert.equal(byId.get(B1).machine, boxInstanceId, 'provenance stamp names the box');
  assert.equal(byId.get(B1).machineName, 'Test Box');

  assert.ok(Array.isArray(res.body.machines), `envelope carries machines: ${JSON.stringify(res.body.machines)}`);
  assert.equal(res.body.machines[0].machine_id, hubInstanceId, 'self is first');
  assert.equal(res.body.machines[0].status, 'ok');
  const boxEntry = entryFor(res.body, boxInstanceId);
  assert.ok(boxEntry, `the box is named: ${JSON.stringify(res.body.machines)}`);
  assert.equal(boxEntry.status, 'ok');
  assert.equal(res.body.partial, false, `no member failed: ${JSON.stringify(res.body.machines)}`);
});

test('search: a fleet search finds the box hit stamped, never H9, one H1', async () => {
  const res = await api(hub, 'GET', `${SEARCH}&scope=fleet`);
  assert.equal(res.status, 200, res.text.slice(0, 400));
  const results = res.body.results;
  assert.ok(Array.isArray(results), JSON.stringify(res.body).slice(0, 400));
  const byId = new Map(results.map((row) => [rowId(row), row]));

  assert.ok(byId.has(B1), `box hit present: ${JSON.stringify([...byId.keys()])}`);
  assert.ok(byId.has(H1), `hub hit present: ${JSON.stringify([...byId.keys()])}`);
  assert.equal(byId.get(B1).machine, boxInstanceId, `box hit is stamped: ${JSON.stringify(byId.get(B1).machine)}`);
  assert.equal(byId.get(B1).machineName, 'Test Box');
  assert.equal(byId.get(H1).machine, undefined, 'the hub\'s own hit carries no machine stamp');
  assert.equal(results.filter((row) => rowId(row) === H1).length, 1, 'exactly ONE H1');
  assert.equal(byId.has(H9), false, 'H9 is a copy of a hub session the hub does not have — never listed');

  const boxEntry = entryFor(res.body, boxInstanceId);
  assert.ok(boxEntry, `the box is named: ${JSON.stringify(res.body.machines)}`);
  assert.equal(boxEntry.status, 'ok');
});

test('owner filter: the box answers owner=self with its own row only', async () => {
  const res = await api(box, 'GET', `${LIST}&owner=self`);
  assert.equal(res.status, 200, res.text.slice(0, 400));
  const ids = new Set((res.body.sessions || []).map(rowId));
  assert.ok(ids.has(B1), `the box's own row survives owner=self: ${JSON.stringify([...ids])}`);
  assert.equal(ids.has(H1), false, 'a copy of a HUB session is not the box\'s own');
  assert.equal(ids.has(H9), false, 'a copy of an unknown hub session is not the box\'s own');
});

test('Conversations: the fleet answer is the documented object shape with a live box', async () => {
  // The list is read-pool backed: a 503 `{deferred,retry}` is its documented "retry shortly" answer on a
  // busy host, never the contract under test -- wait it out (the WAIT is not the assertion).
  const res = await waitFor(async () => {
    const answer = await api(hub, 'GET', `${CONVERSATIONS}&scope=fleet`);
    return answer.status === 503 || answer.status === 202 ? false : answer;
  }, { timeoutMs: HANG_GUARD_MS, intervalMs: 250, label: 'the hub\'s fleet Conversations answer settles past a read-pool deferral' });
  assert.equal(res.status, 200, res.text.slice(0, 400));
  assert.ok(Array.isArray(res.body.conversations), `exception shape: ${JSON.stringify(res.body).slice(0, 300)}`);
  assert.ok(Array.isArray(res.body.machines), JSON.stringify(res.body.machines));
  assert.equal(typeof res.body.partial, 'boolean');
  const boxEntry = entryFor(res.body, boxInstanceId);
  assert.ok(boxEntry, `the box is named: ${JSON.stringify(res.body.machines)}`);
  assert.equal(boxEntry.status, 'ok');
  assert.equal(res.body.partial, false, `no member failed: ${JSON.stringify(res.body.machines)}`);
});

test('Standup: a fleet deep search either names the box hit or reports the disabled contract', async (t) => {
  const res = await api(hub, 'GET', `/api/sessions/standup/search?q=${NEEDLE}&scope=fleet`);
  assert.equal(res.status, 200, res.text.slice(0, 400));
  if (res.body.disabled === true) {
    // The deep-search flag is OFF in this env (lib/standup-search-adapter.js isStandupDeepSearchEnabled):
    // the documented degraded contract, asserted rather than skipped over.
    t.diagnostic('standup deep search disabled in this env: CTM_OVERVIEW_DEEP_SEARCH=0');
    assert.deepEqual(res.body.active, []);
    assert.deepEqual(res.body.history, []);
    return;
  }
  const history = Array.isArray(res.body.history) ? res.body.history : [];
  const boxHit = history.find((row) => rowId(row) === B1);
  assert.ok(boxHit, `box hit in standup history: ${JSON.stringify({ history: history.map(rowId), machines: res.body.machines })}`);
  assert.equal(boxHit.machine, boxInstanceId, 'the history row is stamped with its machine');
  assert.equal(history.some((row) => rowId(row) === H9), false, 'never H9');
});

test('causal timing: with the box up, the fleet Recent box entry is ok (latency diagnostic only)', async (t) => {
  const latencies = [];
  for (let i = 0; i < 10; i += 1) {
    const startedAt = Date.now();
    const res = await api(hub, 'GET', `${LIST}&scope=fleet`);
    latencies.push(Date.now() - startedAt);
    const boxEntry = entryFor(res.body, boxInstanceId);
    assert.equal(res.status, 200, res.text.slice(0, 300));
    assert.ok(boxEntry, `the box is named: ${JSON.stringify(res.body.machines)}`);
    assert.equal(boxEntry.status, 'ok', 'the box answered before FLEET_LIST_MEMBER_DEADLINE_MS — never a late/absent member');
  }
  t.diagnostic(`latency fleet-recent: p50=${percentile(latencies, 50)}ms p95=${percentile(latencies, 95)}ms max=${Math.max(...latencies)}ms`);
});

// LAST on purpose: this test stops the box, and the box-down contract needs a last-good copy that an
// earlier successful fleet call already filled. after() tolerates the stop.
test('box down: the hub stays 2xx, names the box stale with as_of, and still serves its own rows', async () => {
  const warm = await api(hub, 'GET', `${LIST}&scope=fleet`);
  assert.equal(warm.status, 200);
  assert.equal(entryFor(warm.body, boxInstanceId).status, 'ok', 'the last-good copy is filled while the box is up');

  await box.stop();

  const recent = await api(hub, 'GET', `${LIST}&scope=fleet`);
  assert.equal(recent.status, 200, recent.text.slice(0, 400));
  const boxEntry = entryFor(recent.body, boxInstanceId);
  assert.ok(boxEntry, `the box is still named: ${JSON.stringify(recent.body.machines)}`);
  assert.equal(boxEntry.status, 'stale', `stale-if-error: ${JSON.stringify(boxEntry)}`);
  assert.ok(Number(boxEntry.as_of) > 0, `as_of is the last-good timestamp: ${JSON.stringify(boxEntry)}`);
  assert.equal(recent.body.partial, true);
  const staleRow = (recent.body.sessions || []).find((row) => rowId(row) === B1);
  assert.ok(staleRow, `the last-good box row is still listed: ${JSON.stringify((recent.body.sessions || []).map(rowId))}`);
  assert.equal(staleRow.stale, true, 'marks a re-served row stale');
  assert.ok((recent.body.sessions || []).some((row) => rowId(row) === H1), 'the hub still serves H1');
  assert.ok((recent.body.sessions || []).some((row) => rowId(row) === H2), 'the hub still serves H2');

  const search = await api(hub, 'GET', `${SEARCH}&scope=fleet`);
  assert.equal(search.status, 200, search.text.slice(0, 400));
  const searchEntry = entryFor(search.body, boxInstanceId);
  assert.ok(searchEntry, `the box is still named in search: ${JSON.stringify(search.body.machines)}`);
  assert.notEqual(searchEntry.status, 'ok', `search is never cached, so the box reports its failure: ${JSON.stringify(searchEntry)}`);
  assert.ok((search.body.results || []).some((row) => rowId(row) === H1), 'the hub still serves its own search hits');
  assert.ok((search.body.results || []).some((row) => rowId(row) === H2), 'the hub still serves its own search hits');
});

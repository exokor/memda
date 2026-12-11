'use strict';

// The incident replay on two
// REAL CTM processes linked hub -> box over the real HTTP + CONTROL link (tests/helpers/remote-pair,
// the same pairing tests-integration/hub-bridge-two-instance.test.js uses). Each step names the
// incident it replays. Latency of the three cross-machine legs is reported as test
// diagnostics, never asserted.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');
const { computeHostFingerprint } = require('@memda/shared/host-identity');

const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const { commitConversationBatchV2, ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
const {
  HUB_TAG, BOX_TAG, configureRemotePair, hostEnv, api, readInstanceId, createOnBox, liveCreateFrame,
} = require('../tests/helpers/remote-pair');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
const HUB_SID = 'aaaaaaaa-1111-2222-3333-444444444444';
const BOX_SID = 'bbbbbbbb-1111-2222-3333-444444444444';
const CALLER_SID = 'cccccccc-1111-2222-3333-444444444444';
const NOWHERE_SID = 'dddddddd-1111-2222-3333-444444444444';
const ROTATING_BOX_TAG = 'ctm-box-b';
const linkFor = (id) => `http://localhost:3456/index.html#session=${id}`;
// The hub sweeps its machines registry on this interval (floor 1000 ms). The rotation proof
// depends on the hub's OWN probe loop observing the rotated id — no test-side timer drives it.
const HUB_SWEEP_ENV = { CTM_SYNC_POLL_INTERVAL_MS: '1000' };
// The shared fixture's KIND_OPTOUT names two flags the product no longer reads
// (CTM_SYNC_SETTINGS_ENABLED / CTM_SYNC_SESSIONS_ENABLED are test-only), so a fast hub sweep would
// also replicate the hub's `ctm_sessions` to the box as `peer-sync:` REPLICA rows. The control-link proof measures the
// hub_link RELAY, so the INDEPENDENT replication path is switched off (lib/memory-sync.js
// `_conversationSyncEnabled` -> CTM_SYNC_CONVERSATION_ENABLED, default on): without this the box
// answers from a local replica instead of relaying to the hub.
const NO_REPLICA_ENV = { CTM_SYNC_CONVERSATION_ENABLED: '0' };

/** One session in a running host's own files: identity in core (or base pre-flip), text in firehose. */
function seedSession(dataDir, { sessionId, title, texts }) {
  for (const name of ['core.db', 'task-manager.db']) {
    const file = path.join(dataDir, name);
    if (!fs.existsSync(file)) continue;
    const db = new Database(file, { timeout: 5000 });
    try {
      const has = (t) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t));
      if (has('ctm_sessions')) {
        db.prepare('INSERT OR REPLACE INTO ctm_sessions (id, provider, project_path, cwd, title, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
          .run(sessionId, 'claude', '/repo', '/repo', title, '2026-11-01 01:00:00', '2026-11-01 01:10:00');
      }
      if (has('conversation_text_items_v2')) {
        ensureConversationStoreV2(db);
        const base = Date.parse('2026-11-01T01:00:00Z');
        const items = [];
        texts.forEach((text, i) => {
          // Every turn also carries the empty reasoning placeholder real Claude transcripts produce.
          items.push({ stableKey: `${sessionId}-h${i}`, sessionId, turnId: `t${i}`, kind: 'reasoning_hidden', text: '', provider: 'claude', model: 'm', createdAtMs: base + i * 1000, positionKey: String(i * 2).padStart(8, '0') });
          items.push({
            stableKey: `${sessionId}-${i}`, sessionId, turnId: `t${i}`,
            kind: i % 2 ? 'assistant_final' : 'user_prompt', provenance: i % 2 ? undefined : 'human',
            text, provider: 'claude', model: i % 2 ? 'm' : null,
            createdAtMs: base + i * 1000 + 500, positionKey: String(i * 2 + 1).padStart(8, '0'),
          });
        });
        commitConversationBatchV2(db, {
          items,
          cursor: { sourceId: `claude:${sessionId}`, provider: 'claude', sourceFingerprint: 'wp6', byteOffset: items.length, sourceSize: items.length, parserVersion: 2 },
        });
      }
    } finally {
      db.close();
    }
  }
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

let tmpRoot = '';
let hubDir = '';
let boxDir = '';
let rotatingDir = '';
let hub = null;
let box = null;
let rotating = null;
let hubInstanceId = '';
let boxInstanceId = '';
let rotatingInstanceId = '';
let caller = '';

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cross-machine-context-'));
  hubDir = path.join(tmpRoot, 'hub');
  boxDir = path.join(tmpRoot, 'box');
  rotatingDir = path.join(tmpRoot, 'box-rotating');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(boxDir, { recursive: true });
  fs.mkdirSync(rotatingDir, { recursive: true });
  box = await startServer({ dataDir: boxDir, env: { ...hostEnv(BOX_TAG), ...NO_REPLICA_ENV }, readyTimeoutMs: HANG_GUARD_MS });
  rotating = await startServer({ dataDir: rotatingDir, env: { ...hostEnv(ROTATING_BOX_TAG), ...NO_REPLICA_ENV }, readyTimeoutMs: HANG_GUARD_MS });
  hub = await startServer({ dataDir: hubDir, env: { ...hostEnv(HUB_TAG), ...HUB_SWEEP_ENV, ...NO_REPLICA_ENV }, readyTimeoutMs: HANG_GUARD_MS });
  boxInstanceId = await readInstanceId(box);
  rotatingInstanceId = await readInstanceId(rotating);
  hubInstanceId = await readInstanceId(hub);
  configureRemotePair({ hangGuardMs: HANG_GUARD_MS, wsUrl: `ws://127.0.0.1:${hub.port}`, boxInstanceId });
  const registered = await api(hub, 'POST', '/api/machines', { url: box.url, displayName: 'Test Box' });
  assert.equal(registered.status, 200, `POST /api/machines: ${registered.status} ${registered.text.slice(0, 400)}`);
  // The rotating box: pinned by URL only, so the hub owns a registry row for it but no demand ever
  // opens a CONTROL link (a live link would let the link-quality branch mask identity_changed).
  const registeredRotating = await api(hub, 'POST', '/api/machines', { url: rotating.url, displayName: 'Test Box Rotating' });
  assert.equal(registeredRotating.status, 200, `POST /api/machines (rotating): ${registeredRotating.status} ${registeredRotating.text.slice(0, 400)}`);
  assert.equal(registeredRotating.body.machine.instanceId, rotatingInstanceId, 'the pin is the rotating box manifest id');

  // Thirty turns on the hub so a 5-turn page has a next page (the remote-paging check).
  const hubTexts = Array.from({ length: 30 }, (_, i) => (i === 7 ? 'hubonlyneedle parser fix on the hub' : `hub turn ${i} on the plan`));
  seedSession(hubDir, { sessionId: HUB_SID, title: 'Hub session title', texts: hubTexts });
  seedSession(boxDir, { sessionId: BOX_SID, title: 'Box session title', texts: ['boxonlyneedle question', 'box answer about the follow-ups'] });
});

after(async () => {
  for (const srv of [rotating, box, hub]) {
    try { if (srv) await srv.stop(); } catch { /* expected: already stopped */ }
  }
  rotating = null; box = null; hub = null;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// The box -> hub CONTROL link is an on-demand socket that can be down for a moment between two
// tests (reconnect window, load-induced stall). `POST /api/hub-bridge/call` is ONE-SHOT: in that
// window it answers `hub_unreachable` and the test is red. Every box -> hub test therefore waits
// on the real condition -- the status endpoint reporting this box's link connected -- before it
// calls, exactly as the setup test does (and as hub-bridge-two-instance already does).
function waitForBoxHubLink() {
  return waitFor(async () => {
    const res = await api(box, 'GET', '/api/hub-bridge/status');
    return res.status === 200 && res.body.role === 'box' && res.body.hubs.length === 1
      && res.body.hubs[0].connected === true
      ? res.body
      : false;
  }, { label: 'the box reports exactly its one hub CONTROL link, connected' });
}

/** The registry rows a running host serves. */
async function machineRows(server) {
  const res = await api(server, 'GET', '/api/machines');
  assert.equal(res.status, 200, `GET /api/machines on ${server.url}: ${res.status} ${res.text.slice(0, 300)}`);
  return Array.isArray(res.body && res.body.machines) ? res.body.machines : [];
}

/** This host's persisted pool membership (`machine-pool.json`), or null when it has no pool. */
function poolMembers(dataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dataDir, 'machine-pool.json'), 'utf8'));
    return Array.isArray(parsed.members) ? parsed.members : parsed;
  } catch {
    return null;
  }
}

test('setup: a box session created through the hub is the caller for every box -> hub call', async (t) => {
  const created = await createOnBox(t, liveCreateFrame({ id: CALLER_SID }), 'the box created the caller session');
  assert.equal(created.frame.type, 'created', JSON.stringify(created.frame));
  caller = created.frame.id;

  // The create reply precedes the hub's asynchronous CONTROL-link handshake. Wait for the
  // box to register that link before any box -> hub assertion (as in hub-bridge-two-instance).
  const status = await waitForBoxHubLink();
  // The hello names the hub's own minted id, so a link to some other (e.g. stale) hub cannot pass.
  const hubInstanceId = await readInstanceId(hub);
  assert.equal(status.hubs[0].hubInstanceId, hubInstanceId, 'the hub-bridge-hello named the hub\'s minted instance id');
});

test('hub side: the hub reads a BOX-owned session from a #session= link, forwarded to its owner with its title', async () => {
  const r = await api(hub, 'GET', `/api/ctm/session-memory/context?ref=${encodeURIComponent(linkFor(BOX_SID))}&turn_limit=5`);
  assert.equal(r.status, 200, r.text.slice(0, 400));
  const session = r.body.sessions[0];
  assert.equal(session.ctm_session_id, BOX_SID);
  assert.equal(r.body.location.machine_id, boxInstanceId, `answered by the owner: ${JSON.stringify(r.body.location)}`);
  assert.equal(r.body.location.source, 'owner');
  assert.equal(session.title, 'Box session title', 'the forwarded summary carries the title');
});

test('a box caller reads a HUB session through session.context, titled and paged', async () => {
  await waitForBoxHubLink();
  const first = await api(box, 'POST', '/api/hub-bridge/call', { callerSessionId: caller, op: 'session.context', args: { ref: linkFor(HUB_SID), turn_limit: 5 } });
  assert.equal(first.body.ok, true, JSON.stringify(first.body.error));
  const page1 = first.body.result;
  assert.equal(page1.sessions[0].ctm_session_id, HUB_SID);
  assert.equal(page1.sessions[0].title, 'Hub session title');
  assert.equal(page1.location.source, 'local', 'the hub owns it');
  assert.ok(page1.next_cursor, 'a 30-turn session has a next page');

  // Paging a remote session: the cursor rides the same op back to the owner that signed it.
  const second = await api(box, 'POST', '/api/hub-bridge/call', { callerSessionId: caller, op: 'session.context', args: { ref: HUB_SID, turn_limit: 5, cursor: page1.next_cursor } });
  assert.equal(second.body.ok, true, JSON.stringify(second.body.error));
  const seen = new Set(page1.messages.map((m) => m.stable_key));
  assert.ok(second.body.result.messages.length > 0, 'page 2 has messages');
  assert.equal(second.body.result.messages.filter((m) => seen.has(m.stable_key)).length, 0, 'page 2 does not repeat page 1');
});

test('session.read returns no empty reasoning placeholders and names the answering machine', async () => {
  await waitForBoxHubLink();
  const r = await api(box, 'POST', '/api/hub-bridge/call', { callerSessionId: caller, op: 'session.read', args: { ref: HUB_SID, max_messages: 40 } });
  assert.equal(r.body.ok, true, JSON.stringify(r.body.error));
  const { messages, session } = r.body.result;
  assert.ok(messages.length > 0);
  assert.ok(messages.every((m) => m.kind !== 'reasoning_hidden' && (m.omitted || m.text !== '')), 'no text:"" placeholders');
  assert.ok(session.machine && session.machine !== 'hub', `machine is a real name: ${session.machine}`);
});

test('a box asking the hub about its OWN session gets session_on_caller, not "lives on <itself>"', async () => {
  await waitForBoxHubLink();
  const r = await api(box, 'POST', '/api/hub-bridge/call', { callerSessionId: caller, op: 'session.read', args: { ref: caller } });
  assert.equal(r.body.ok, false);
  assert.equal(r.body.error.code, 'session_on_caller', JSON.stringify(r.body.error));
});

test('pool search — the hub finds box-only text tagged with the box; the box finds hub-only text via session.search', async () => {
  const fromHub = await api(hub, 'GET', '/api/ctm/session-memory/search?q=boxonlyneedle&limit=5');
  const boxRow = (fromHub.body.results || []).find((row) => row.session_id === BOX_SID);
  assert.ok(boxRow, `machines: ${JSON.stringify(fromHub.body.machines)}`);
  assert.equal(boxRow.machine_id, boxInstanceId);
  assert.ok(fromHub.body.machines.some((m) => m.machine_id === boxInstanceId && m.status === 'ok'));

  await waitForBoxHubLink();
  const fromBox = await api(box, 'POST', '/api/hub-bridge/call', { callerSessionId: caller, op: 'session.search', args: { query: 'hubonlyneedle', limit: 5 } });
  assert.equal(fromBox.body.ok, true, JSON.stringify(fromBox.body.error));
  assert.ok((fromBox.body.result.results || []).some((row) => row.session_id === HUB_SID));
});

test('box side: the box enumerates its own hub as a link-only member — never a silent empty envelope', async () => {
  await waitForBoxHubLink();
  // A ref that exists NOWHERE on the pool: the box's local read misses, so it fans out and the miss
  // envelope's `searched[]` exposes the enumeration. (For the HUB's OWN session the box now HITS the
  // hub over the relay — the control-link proof below — and a hit carries no `searched[]`.) The revised rule:
  // the box's own hub is a live CONTROL link, so the fan-out enumerates it even though the box holds
  // no registry row / pool membership for it. The incident was the SILENT empty envelope: the
  // hub appeared in NO leg at all.
  const r = await api(box, 'GET', `/api/ctm/session-memory/context?ref=${encodeURIComponent(linkFor(NOWHERE_SID))}&turn_limit=5`);
  assert.equal(r.status, 200);
  const searched = Array.isArray(r.body.searched) ? r.body.searched : [];
  const hubEntry = searched.find((entry) => entry && entry.machine_id === hubInstanceId);
  assert.ok(hubEntry, `the searched[] names the hub-link member: ${JSON.stringify(searched)}`);
  assert.equal(hubEntry.via, 'hub_link', `the entry names its leg: ${JSON.stringify(hubEntry)}`);
});

test('latency (diagnostic only): forwarded read, bridge read, pool search', async (t) => {
  const lat = { forward: [], bridge: [], search: [] };
  await waitForBoxHubLink();
  for (let i = 0; i < 10; i += 1) {
    let t0 = Date.now();
    await api(hub, 'GET', `/api/ctm/session-memory/context?session_id=${BOX_SID}&turn_limit=5`);
    lat.forward.push(Date.now() - t0);
    t0 = Date.now();
    await api(box, 'POST', '/api/hub-bridge/call', { callerSessionId: caller, op: 'session.context', args: { ref: HUB_SID, turn_limit: 5 } });
    lat.bridge.push(Date.now() - t0);
    t0 = Date.now();
    await api(hub, 'GET', '/api/ctm/session-memory/search?q=parser&limit=10');
    lat.search.push(Date.now() - t0);
  }
  for (const [leg, values] of Object.entries(lat)) {
    t.diagnostic(`latency ${leg}: p50=${percentile(values, 50)}ms p95=${percentile(values, 95)}ms max=${Math.max(...values)}ms`);
  }
});

// =============================================================================================
// Real-instance proof: the two halves of this change, on real processes.
//
// The control-link proof: the box B holds NO registry row and NO pool
//   membership for its hub H, yet H's CONTROL link to B is up — so B enumerates H as a link-only
//   member (a hub's OWN identity is trusted by its authenticated peer-control socket, no pool check),
//   relays to it, and reports `via:'hub_link'`. This is the incident shape: the hub dials the box,
//   so only the BOX holds the inbound link and its registry/pool never learned H. (The earlier
//   pairing recipe did not fit: `/api/machines/pair` installs H as BOTH a pool member AND a registry
//   row, which the registry-row dedupe then dials over the plain HTTP lane — so the proof reuses the
//   fixture's pin-only topology, where B genuinely never learns H.)
// The rotation proof: a machine whose instance id ROTATES between two boots on
//   the SAME port and data dir stops being a bare `skipped` row: the hub's own sweep records
//   `healthDetail:'identity_changed'` + `peer.observedInstanceId`, and the hub's context-anywhere
//   names the reason (and the id that answered) on the skipped `searched[]` entry.
// =============================================================================================

test('a hub-only session is reachable from the box over the live hub CONTROL link', async (t) => {
  const status = await waitForBoxHubLink();
  assert.equal(status.hubs[0].hubInstanceId, hubInstanceId, 'the link is the hub that dialled');

  // The incident precondition, measured: B knows H ONLY as a live link — no registry row, no pool
  // membership. The box's own data dir is the source of the pool fact (the test owns that dir).
  const boxRows = await machineRows(box);
  assert.equal(boxRows.some((r) => r.instanceId === hubInstanceId), false,
    `the box holds no registry row for the hub: ${JSON.stringify(boxRows.map((r) => r.instanceId))}`);
  const boxPool = poolMembers(boxDir) || [];
  assert.equal(boxPool.includes(hubInstanceId), false,
    `the box's pool does not name the hub: ${JSON.stringify(boxPool)}`);

  // REPORTED, never asserted: the EXACT relay call the lane makes
  // (lib/session-context-locator.js `productionRelayForward` -> lib/hub-bridge-box.js `call`, which
  // passes NO caller session) and the hub's own verbatim reply. It is the evidence this test's
  // hit-assertion below turns on.
  const raw = await api(box, 'POST', '/api/hub-bridge/call', { op: 'session.context', machine: hubInstanceId, args: { ref: HUB_SID } });
  t.diagnostic(`relay verdict: http=${raw.status} body=${String(raw.text || JSON.stringify(raw.body)).slice(0, 400)}`);

  const hit = await api(box, 'GET', `/api/ctm/session-memory/context?session_id=${HUB_SID}&turn_limit=5`);
  assert.equal(hit.status, 200, hit.text.slice(0, 400));
  // FIXED (2026-12-05): `session.context` / `session.search` are registered
  // `machineScoped:true` in lib/hub-bridge-ops.js `registerSessionOps`, so lib/hub-bridge.js
  // `handleRequest` no longer demands a caller session mirrored from the box. The relay frame
  // (callerSessionId: '') is admitted and the hub answers the read. A HIT is identified by
  // `sessions[]` + `location` — NOT a `found` flag (a hit is not a miss envelope; the route contract
  // pins `found === undefined`, tests-integration/ctm-session-context-api.01.test.js:707).
  assert.notEqual(hit.body.found, false, `the hub-only session was found from the box (a hit is not a miss envelope): ${hit.text.slice(0, 600)}`);
  assert.ok(Array.isArray(hit.body.sessions) && hit.body.sessions.length > 0, `sessions present: ${hit.text.slice(0, 600)}`);
  assert.equal(hit.body.sessions[0].ctm_session_id, HUB_SID);
  assert.equal(hit.body.location.machine_id, hubInstanceId, 'the hub answered');
  assert.equal(hit.body.location.source, 'owner', 'the answer came from the owner over the relay');

  // A session id that exists nowhere: the miss envelope carries the `searched[]` entry for every
  // member, and the hub's entry names the relay leg (`via:'hub_link'`).
  const miss = await api(box, 'GET', `/api/ctm/session-memory/context?session_id=${NOWHERE_SID}`);
  assert.equal(miss.status, 200, miss.text.slice(0, 400));
  const searched = Array.isArray(miss.body.searched) ? miss.body.searched : [];
  const hubEntry = searched.find((entry) => entry && entry.machine_id === hubInstanceId);
  assert.ok(hubEntry, `the searched[] names the hub-link member: ${JSON.stringify(searched)}`);
  assert.equal(hubEntry.via, 'hub_link', `the entry names its leg: ${JSON.stringify(hubEntry)}`);
});

test('a rotated box id reads identity_changed on the hub, naming the new id', async (t) => {
  const oldId = rotatingInstanceId;
  const newId = `${oldId}-rotated`;

  // Stop the rotating box and bring it back on the SAME data dir and port with a DIFFERENT instance
  // id — the production shape of a rebuilt/re-minted CTM: same url, new identity.

  // The instance id is persisted by host fingerprint (packages/shared/host-identity.js
  // `ensureHostIdentity`: the `instance-id.json` file plus the core `instance_identity` row both
  // survive a same-host reboot), so CTM_INSTANCE_ID alone is IGNORED when the stored identity still
  // matches (the earlier assumption was wrong — measured here, not assumed). To re-mint we leave a
  // mismatching identity FILE in the data dir (`identity_file_fingerprint_changed`); the env id is
  // then the fresh-mint fallback `mintInstanceId` returns verbatim.
  const rotatingPort = rotating.port;
  await rotating.stop();
  fs.writeFileSync(path.join(rotatingDir, 'instance-id.json'), JSON.stringify({
    instanceId: oldId,
    createdAt: new Date().toISOString(),
    hostFingerprint: computeHostFingerprint({ hostname: 'rebuilt-box-not-this-host', port: String(rotatingPort), dbPath: rotatingDir }),
    source: 'generated',
  }));
  rotating = await startServer({
    dataDir: rotatingDir,
    env: { ...hostEnv(ROTATING_BOX_TAG), ...NO_REPLICA_ENV, CTM_INSTANCE_ID: newId },
    port: rotatingPort,
    readyTimeoutMs: HANG_GUARD_MS,
  });
  const observed = await readInstanceId(rotating);
  assert.equal(observed, newId, 'the restarted box reports the new id');

  // The hub's OWN sweep dials the old row's url, meets the new manifest id and must name it.
  const row = await waitFor(async () => {
    const rows = await machineRows(hub);
    const found = rows.find((entry) => entry.instanceId === oldId);
    return found && found.healthDetail === 'identity_changed' ? found : false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 60_000), intervalMs: 250, label: 'the hub reads the rotated box identity_changed' });
  // identity_changed is a DETAIL; health follows the grace walk (unknown, then unreachable), so
  // the claim is only that the rotated row is no longer read as reachable.
  assert.notEqual(row.health, 'reachable', `the rotated row is not dialable: ${JSON.stringify(row)}`);
  // REPORTED, never asserted: the registry row the HUB process serves, i.e.
  // what its own `machineRows()` reader produced from `machines.peer_json` after the sweep.
  t.diagnostic(`rotated row: ${JSON.stringify(row).slice(0, 500)}`);

  // The hub's own context-anywhere for a session that exists nowhere: the skipped entry for the old
  // id names the reason AND the id that answered. FIXED (2026-12-05): the REGISTRY
  // READER now carries the stamp — `recordMachineProbe` (db/parts/14-record-sync.js:813)
  // json_patches `peer.{observedInstanceId, observedAt}` into `machines.peer_json`, and
  // `db/parts/08-migrate-to-2.js` `_machinePeer()` reads both back additively (a stamp-only row with
  // no valid memberKey included), so lib/session-context-locator.js `skipReasonOf` names `observed`.
  const miss = await api(hub, 'GET', `/api/ctm/session-memory/context?session_id=${NOWHERE_SID}`);
  assert.equal(miss.status, 200, miss.text.slice(0, 400));
  const searched = Array.isArray(miss.body.searched) ? miss.body.searched : [];
  const entry = searched.find((item) => item && item.machine_id === oldId);
  assert.ok(entry, `the searched[] names the rotated row: ${JSON.stringify(searched)}`);
  assert.equal(entry.status, 'skipped', `the rotated row is skipped: ${JSON.stringify(entry)}`);
  assert.equal(entry.reason, 'identity_changed', `the skipped entry names its reason: ${JSON.stringify(entry)}`);
  assert.equal(entry.observed_instance_id, newId, `the reason names the id that answered: ${JSON.stringify(entry)}`);
});

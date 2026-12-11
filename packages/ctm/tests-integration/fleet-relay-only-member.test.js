'use strict';

// EVERY hub reads EVERY pool member's sessions — including a member reachable ONLY over the relay.
//
// Topology. TWO real CTM servers, A and B (tests/helpers/server-fixture.js `startServer`), each with
// its own data dir and its own minted Ed25519 member key, joined into ONE pool by writing the SAME
// `machine-pool.json` into both data dirs before boot (the same fixture shape as
// tests-integration/box-peer-direct.test.js). B holds a row for A (so it can prove A's signature),
// and A's row for B is RELAY-ONLY: `url`/`urls` empty, `peer.memberKey` pinned and
// `peer.relayOrigins` pointing at an in-test HTTPS terminator that forwards to B and STRIPS every
// `x-ctm-*` header — the shape the relay terminator produces (`plugins/relay/src/client.js`
// `PROXY_HEADER_RE`/`forwardHeaders`).
//
// What it proves:
//  A's `GET /api/recent-sessions?scope=fleet` lists B's session rows with
//                   `status: 'ok'` over that relay-only row, through the signed peer lane
//                   (`lib/fleet-session-lists.js` `forwardFleetLeg` → lib/hub-bridge-peer.js), and the
//                   request the terminator saw is a signed `POST /api/hub-bridge/peer` still carrying
//                   the pool bearer.
//   control 1       the SAME topology with NO peer key on the row is `unreachable`: that is the shape
//                   every relay-only member had before this change (nothing was ever read from it, so
//  it holds no copy to hide behind).
//   control 2       with the terminator STOPPED the member is not `ok` — only the rows the lane did
//  read come back, as `stale`.
//   control 3       the lane every fleet fan-out used BEFORE this change (lib/remote-machine-proxy.js
//                   `forwardMachineHttp`) can only answer `machine_url_missing` for B's row — i.e.
//                   before the change this member's sessions were NOT readable at all.
//
// THE TWO FIXTURE DEPARTURES, stated up front (a test cannot boot the real relay plugin):
//   1. The terminator runs IN THIS PROCESS as an HTTPS server. It strips the relay's header set and
//  keeps `authorization` (the real terminator does NOT strip it — that is why the refusal is
//      by ingress SOCKET MARK, lib/auth-context.js `resolveSyncPeerToken`, not by a missing header).
//      The one thing it cannot reproduce is that mark: B here sees a plain loopback connection, so the
//  refusal is not exercised — what is exercised is the LANE (a relay-origin address, no
//      `x-ctm-*` header, a real signature). Its RESPONSE side is faithful for a reason that matters:
//      CTM gzips a large JSON API body, and the real terminator forwards `content-encoding`
//      (`plugins/relay/src/client.js` `responseHeaders` drops only HOP_BY_HOP), so a fixture that
//      dropped it would make the sender read gzip bytes as a broken reply.
//   2. Because B's own auth would otherwise take the loopback shortcut, B is booted with the
//      sanctioned seam `CTM_AUTH_TRUST_TEST_REMOTE_HEADER=1` and the terminator marks the forwarded
//      request `x-ctm-test-remote: 1`, so B resolves it exactly as a REMOTE pool-bearer peer call
//      (scopes sync + peer-control) — the production resolution for a request arriving off-box.

// @test-inputs: ../lib/fleet-session-lists.js ../lib/fleet-session-list-routes.js ../lib/hub-bridge-peer.js ../lib/api/hub-bridge-peer.js ../lib/remote-machine-proxy.js ../lib/member-dial-candidates.js ../lib/peer-transport.js ../tests/helpers/server-fixture.js ../tests/helpers/remote-pair.js

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const { api } = require('../tests/helpers/remote-pair');
const fleet = require('../lib/fleet-session-lists');
const routes = require('../lib/fleet-session-list-routes');

const HANG_GUARD_MS = hangGuardMsFor(__filename);

// `ctmpool1_<poolId>.<secret>` — one shared secret, written into both data dirs before boot.
const POOL_ID = 'relaybox2345';
const POOL_TOKEN = `ctmpool1_${POOL_ID}.${crypto.randomBytes(32).toString('base64url')}`;
const TAG_A = 'ctm-member-a-3456';
const TAG_B = 'ctm-member-b-3456';
const DISPLAY_A = 'relay hub a';
const DISPLAY_B = 'relay member b';
// A third member that exists only as a ROW on A (no box is booted for it): relay-only, no peer key.
const KEYLESS_ID = 'ctm-member-c-3456';
const KEYLESS_NAME = 'keyless relay member c';
// A session that exists ONLY on B: a fleet row naming it can only have come from B.
const SESSION_B = 'b8b8b8b8-1111-4222-8333-44445555bb08';
const AGENT_SESSION_B = 'b8b8b8b8-9999-4222-8333-44445555bb09';
// The relay terminator's stripped set — `plugins/relay/src/client.js` PROXY_HEADER_RE. Note what is
// NOT here: `authorization`, `content-digest`, `signature`, `signature-input`.
const RELAY_STRIPPED_RE = /^(x-ctm-|x-forwarded-|x-real-ip$|forwarded$|cf-connecting-ip$|true-client-ip$|x-original-host$|x-ms-original-host$)/i;
// The response side of the same terminator: `HOP_BY_HOP` + `UPGRADE_HEADERS`
// (`plugins/relay/src/client.js` responseHeaders). `content-encoding` is deliberately NOT here.
const RESPONSE_DROPPED_RE = /^(keep-alive$|transfer-encoding$|connection$|upgrade$)/i;
// The sweep is quieted on A so the row's `health` is exactly what this test writes (the probe lane
// itself is covered by tests/fleet-peer-lane.test.js, which injects the lane).
const QUIET = Object.freeze({ CTM_SYNC_POLL_INTERVAL_MS: '600000' });

let tmpRoot = '';
let dirA = '';
let dirB = '';
let serverA = null;
let serverB = null;
let idA = '';
let idB = '';
let keyA = '';
let keyB = '';
let relay = null;

/** One host's manifest identity: its minted instance id and the member key it advertises. */
async function manifestIdentity(server) {
  const res = await api(server, 'GET', '/api/instance/manifest');
  assert.equal(res.status, 200, `GET /api/instance/manifest: ${res.status} ${res.text.slice(0, 300)}`);
  const instanceId = String((res.body && res.body.instanceId) || '');
  const memberKey = String((res.body && res.body.peer && res.body.peer.memberKey) || '');
  assert.ok(instanceId, `the manifest names the host's minted id: ${res.text.slice(0, 300)}`);
  assert.ok(memberKey, `the manifest advertises peer.memberKey: ${res.text.slice(0, 300)}`);
  return { instanceId, memberKey };
}

/** As tests/helpers/remote-pair.js `api()`, plus explicit headers — how a peer bearer is presented. */
function apiWithHeaders(server, method, pathname, body, headers) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(`${server.url}${pathname}`, {
      method,
      agent: false,
      headers: { ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* expected: a non-JSON error body */ }
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on('error', reject);
    req.end(payload || undefined);
  });
}

/** One real roster push carrying a member's own manifest `peer` block (see box-peer-direct). */
async function pushRoster(server, members) {
  const res = await apiWithHeaders(server, 'POST', '/api/pool/roster', { version: { revision: 1 }, members }, {
    Authorization: `Bearer ${POOL_TOKEN}`,
    'X-CTM-Sync-Peer': `${TAG_A}-push`,
  });
  assert.equal(res.status, 200, `POST /api/pool/roster: ${res.status} ${res.text.slice(0, 400)}`);
  assert.equal(res.body.applied, true, `the roster push applied: ${res.text.slice(0, 400)}`);
  return res.body;
}

/** ONE booted box's own database file, found by TABLE (the reader box-peer-direct uses). */
function boxDbFor(dataDir, table, { readonly = false } = {}) {
  for (const name of ['core.db', 'task-manager.db']) {
    const file = path.join(dataDir, name);
    if (!fs.existsSync(file)) continue;
    const db = new Database(file, { readonly, timeout: 5000 });
    const has = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    if (has) return db;
    db.close();
  }
  return null;
}

/**
 * One session on ONE box: the `ctm_sessions` row AND its `agent_sessions` row. The second is what
 * makes the session canonical-backed (lib/recent-session-visibility.js `hasCanonicalBacking`: a
 * provider row with a non-empty project path / a > 2048-byte source), i.e. what keeps it in the
 * Recent catalog at all — a DB-only tab row with no provider row is filtered out on purpose.
 */
function seedSession(dataDir, id, agentSessionId, title) {
  const db = boxDbFor(dataDir, 'ctm_sessions');
  assert.ok(db, `a ctm_sessions table exists in ${dataDir}`);
  try {
    db.prepare('INSERT OR REPLACE INTO ctm_sessions (id, provider, project_path, cwd, title, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
      .run(id, 'claude', tmpRoot, tmpRoot, title, '2026-11-01 01:00:00', '2026-11-01 02:00:00');
    db.prepare(`INSERT OR REPLACE INTO agent_sessions
        (agent_session_id, ctm_session_id, provider, project_path, jsonl_path, first_message, file_size, user_msg_count, modified_at, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(agentSessionId, id, 'claude', tmpRoot, path.join(tmpRoot, 'member-b.jsonl'),
        'first message on B', 4096, 3, '2026-11-01T02:00:00Z', '2026-11-01T01:00:00Z', '2026-11-01T02:00:00Z');
  } finally {
    db.close();
  }
}

/** A's registry row for B, made RELAY-ONLY: no url, no LAN pin, the key + the terminator origin. */
function makeRowRelayOnly(dataDir, instanceId, memberKey, relayOrigin) {
  const db = boxDbFor(dataDir, 'machines');
  assert.ok(db, `a machines table exists in ${dataDir}`);
  try {
    const changed = db.prepare(
      "UPDATE machines SET url = '', urls_json = '[]', lan_tls_json = '{}', peer_json = ?, health = 'reachable', health_detail = '', last_seen_at = ? WHERE instance_id = ?",
    ).run(JSON.stringify({ memberKey, relayOrigins: [relayOrigin] }), Date.now(), instanceId).changes;
    assert.equal(changed, 1, `the row for ${instanceId} was made relay-only`);
  } finally {
    db.close();
  }
}

/**
 * A registry row for a THIRD member that is reachable only over the relay, with NO peer key: the shape
 * every relay-only member had before this change. This hub has never read it, so it holds no copy and
 * the member's own answer is what the envelope reports (no `stale` to hide behind).
 */
function insertKeylessRelayRow(dataDir, instanceId, displayName, relayOrigin) {
  const db = boxDbFor(dataDir, 'machines');
  assert.ok(db, `a machines table exists in ${dataDir}`);
  try {
    db.prepare(`INSERT OR REPLACE INTO machines
        (instance_id, display_name, url, memda_url, enabled, health, health_detail, last_seen_at, created_at, updated_at, urls_json, lan_tls_json, peer_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(instanceId, displayName, '', '', 1, 'reachable', '', Date.now(),
        '2026-11-01 00:00:00', '2026-11-01 00:00:00', '[]', '{}', JSON.stringify({ relayOrigins: [relayOrigin] }));
  } finally {
    db.close();
  }
}

function deleteMachineRow(dataDir, instanceId) {
  const db = boxDbFor(dataDir, 'machines');
  assert.ok(db, `a machines table exists in ${dataDir}`);
  try {
    db.prepare('DELETE FROM machines WHERE instance_id = ?').run(instanceId);
  } finally {
    db.close();
  }
}

/** A's registry row for B as the fleet route sees it (through the production row reader). */
function rowForB(dataDir, instanceId) {
  const db = boxDbFor(dataDir, 'machines', { readonly: true });
  assert.ok(db, `a machines table exists in ${dataDir}`);
  try {
    const row = db.prepare('SELECT * FROM machines WHERE instance_id = ?').get(instanceId);
    assert.ok(row, `A keeps a row for ${instanceId}`);
    return {
      ...row,
      urls: JSON.parse(row.urls_json || '[]'),
      lanTls: JSON.parse(row.lan_tls_json || '{}'),
      peer: JSON.parse(row.peer_json || '{}'),
    };
  } finally {
    db.close();
  }
}

/**
 * Throwaway TLS material, under os.tmpdir() and never in-tree, mirroring the sanctioned openssl
 * fixture in tests/helpers/ftp-proxy-fixture.js / tests-integration/model-proxy-tls.test.js.
 */
function testTlsMaterial() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-relay-tls-'));
  const caKey = path.join(dir, 'ca.key');
  const caCrt = path.join(dir, 'ca.crt');
  const serverKey = path.join(dir, 'server.key');
  const serverCsr = path.join(dir, 'server.csr');
  const serverCrt = path.join(dir, 'server.crt');
  const extFile = path.join(dir, 'server.ext');
  execFileSync('openssl', ['genrsa', '-out', caKey, '2048'], { stdio: 'ignore' });
  execFileSync('openssl', ['req', '-x509', '-new', '-nodes', '-key', caKey, '-sha256', '-days', '2',
    '-subj', '/CN=CTM relay terminator fixture CA', '-out', caCrt], { stdio: 'ignore' });
  execFileSync('openssl', ['genrsa', '-out', serverKey, '2048'], { stdio: 'ignore' });
  execFileSync('openssl', ['req', '-new', '-key', serverKey, '-subj', '/CN=localhost', '-out', serverCsr], { stdio: 'ignore' });
  fs.writeFileSync(extFile, 'subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1\n');
  execFileSync('openssl', ['x509', '-req', '-in', serverCsr, '-CA', caCrt, '-CAkey', caKey, '-CAcreateserial',
    '-out', serverCrt, '-days', '2', '-sha256', '-extfile', extFile], { stdio: 'ignore' });
  return {
    dir,
    caPath: caCrt,
    key: fs.readFileSync(serverKey, 'utf8'),
    cert: fs.readFileSync(serverCrt, 'utf8'),
  };
}

/**
 * The relay TERMINATOR: an HTTPS origin that forwards every request to B over plain HTTP, stripping
 * the relay's header set. Deliberately NOT a path-specific stub — whatever the sender dialled is what
 * B receives, minus those headers.
 */
function createRelayTerminator({ key, cert, targetPort }) {
  const observed = [];
  const server = https.createServer({ key, cert }, (req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const headers = {};
      let authorizationSeen = false;
      for (const [name, value] of Object.entries(req.headers)) {
        if (name === 'authorization') authorizationSeen = true;
        if (RELAY_STRIPPED_RE.test(name)) continue;
        if (name === 'host' || name === 'connection' || name === 'content-length' || name === 'transfer-encoding') continue;
        headers[name] = value;
      }
      // The one addition (fixture departure 2): B resolves the forwarded request as REMOTE.
      headers['x-ctm-test-remote'] = '1';
      // What the test asserts on: the route that was dialled, whether the bearer survived, and which
      // op the frame carried (a fleet leg is `fleet.list`, never a bare ping).
      observed.push({
        method: req.method,
        url: String(req.url || ''),
        authorizationSeen,
        op: (/\"op\":\"([^\"]+)\"/.exec(body.toString('utf8')) || [])[1] || '',
      });
      const upstream = http.request({
        host: '127.0.0.1',
        port: targetPort,
        method: req.method,
        path: req.url,
        headers: { ...headers, 'content-length': body.length },
      }, (up) => {
        const out = [];
        up.on('data', (chunk) => out.push(chunk));
        up.on('end', () => {
          const payload = Buffer.concat(out);
          // The response is forwarded the way the REAL terminator forwards it: every upstream header
          // but the hop-by-hop set (plugins/relay/src/client.js `responseHeaders`). Keeping
          // `content-encoding` is load-bearing — CTM gzips a large JSON API body, and the sender's
          // fetch is what decodes it.
          const outHeaders = {};
          for (const [name, value] of Object.entries(up.headers)) {
            if (RESPONSE_DROPPED_RE.test(name)) continue;
            outHeaders[name] = value;
          }
          outHeaders['content-length'] = String(payload.length);
          res.writeHead(up.statusCode || 502, outHeaders);
          res.end(payload);
        });
      });
      upstream.on('error', (error) => {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'relay_upstream_error', message: String((error && error.message) || error) }));
      });
      upstream.end(body);
    });
  });
  const fixture = {
    observed,
    origin: '',
    listening: false,
    async listen(port) {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port === undefined ? 0 : port, resolve);
      });
      fixture.listening = true;
      fixture.origin = `https://localhost:${server.address().port}`;
      return fixture;
    },
    async close() {
      if (!fixture.listening) return;
      await new Promise((resolve) => server.close(resolve));
      fixture.listening = false;
    },
  };
  return fixture;
}

/** A's fleet list, over A's real loopback surface (the route the browser calls). */
function fleetListOnA(param = 'scope=fleet&limit=200') {
  return api(serverA, 'GET', `/api/recent-sessions?${param}`);
}

/** The `machines` entry an envelope reports for one member. */
function entryFor(body, instanceId) {
  return ((body && body.machines) || []).find((entry) => entry.machine_id === instanceId);
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-relay-member-'));
  dirA = path.join(tmpRoot, 'box-a');
  dirB = path.join(tmpRoot, 'box-b');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  const poolFile = JSON.stringify({
    version: 1,
    token: POOL_TOKEN,
    previous: null,
    roster: { revision: 0, updatedAt: 0, by: '' },
    members: [],
  }, null, 2);

  const tls = testTlsMaterial();

  for (const dir of [dirA, dirB]) fs.writeFileSync(path.join(dir, 'machine-pool.json'), poolFile, { mode: 0o600 });
  serverA = await startServer({
    dataDir: dirA,
    env: { CTM_INSTANCE_TAG: TAG_A, NODE_EXTRA_CA_CERTS: tls.caPath, ...QUIET },
    readyTimeoutMs: HANG_GUARD_MS,
  });
  serverB = await startServer({
    dataDir: dirB,
    env: { CTM_INSTANCE_TAG: TAG_B, CTM_AUTH_TRUST_TEST_REMOTE_HEADER: '1', ...QUIET },
    readyTimeoutMs: HANG_GUARD_MS,
  });

  const identityA = await manifestIdentity(serverA);
  const identityB = await manifestIdentity(serverB);
  idA = identityA.instanceId;
  idB = identityB.instanceId;
  keyA = identityA.memberKey;
  keyB = identityB.memberKey;
  assert.notEqual(idA, idB, 'the two hosts are distinct machines');

  // The target's default trust is what admits a caller the callee has never exchanged a link
  // with (`always` is the two-instance fixture's shape for a pool member).
  for (const server of [serverA, serverB]) {
    const trust = await api(server, 'PUT', '/api/hub-bridge/trust', { default: 'always' });
    assert.equal(trust.status, 200, `PUT /api/hub-bridge/trust: ${trust.status} ${trust.text.slice(0, 400)}`);
  }

  // B learns A (its row + key) — that is what lets B verify the caller's signature. A learns B the
  // same way and is then rewritten to RELAY-ONLY.
  await pushRoster(serverB, [{ instanceId: idA, displayName: DISPLAY_A, url: `http://0.0.0.0:${serverA.port}`, urls: [], peer: { memberKey: keyA, relayOrigins: [] } }]);
  await pushRoster(serverA, [{ instanceId: idB, displayName: DISPLAY_B, url: `http://0.0.0.0:${serverB.port}`, urls: [], peer: { memberKey: keyB, relayOrigins: [] } }]);

  relay = await createRelayTerminator({ key: tls.key, cert: tls.cert, targetPort: serverB.port });
  await relay.listen();
  makeRowRelayOnly(dirA, idB, keyB, relay.origin);
  seedSession(dirB, SESSION_B, AGENT_SESSION_B, 'session that exists only on B');

  // B must publish its seeded session before A's fleet leg can carry it home.
  await waitFor(async () => {
    const res = await api(serverB, 'GET', '/api/recent-sessions?limit=200');
    const rows = (res.body && res.body.sessions) || [];
    return res.status === 200 && rows.some((row) => String(row.sessionId || row.id) === SESSION_B) ? res : false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 30_000), intervalMs: 250, label: 'B publishes its seeded session' });
  // A's own catalog must be answerable too (its local leg is merged, not stubbed).
  await waitFor(async () => {
    const res = await api(serverA, 'GET', '/api/recent-sessions?limit=200');
    return res.status === 200 && Array.isArray(res.body && res.body.sessions) ? res : false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 30_000), intervalMs: 250, label: 'A answers its own Recent catalog' });
});

after(async () => {
  if (relay) {
    try {
      await relay.close();
    } catch {
      // expected: the control test may already have stopped it
    }
  }
  relay = null;
  for (const server of [serverB, serverA]) {
    if (!server) continue;
    try {
      await server.stop();
    } catch {
      // expected: a fixture server that already exited is fine
    }
  }
  serverA = null;
  serverB = null;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('A lists B\'s sessions with status ok over a relay-only row (no LAN address, only peer.relayOrigins)', async () => {
  const row = rowForB(dirA, idB);
  assert.equal(String(row.url || ''), '', 'the row has NO direct address');
  assert.deepEqual(row.urls, [], 'the row has no dial list');
  assert.equal(String(row.peer.memberKey || ''), keyB, 'the row pins B\'s member key');
  assert.deepEqual(row.peer.relayOrigins, [relay.origin], 'the row\'s only address is the relay terminator');

  const res = await fleetListOnA();
  assert.equal(res.status, 200, `GET /api/recent-sessions?scope=fleet: ${res.status} ${res.text.slice(0, 400)}`);

  const entry = entryFor(res.body, idB);
  assert.ok(entry, `the envelope reports a row for B: ${res.text.slice(0, 600)}`);
  assert.equal(entry.status, 'ok', `B was read over the signed lane: ${JSON.stringify(entry)}`);
  assert.ok(entry.count >= 1, `B's own session count came home: ${JSON.stringify(entry)}`);
  assert.ok(
    (res.body.sessions || []).some((session) => String(session.sessionId || session.id) === SESSION_B),
    `B's session row is in the merged list: ${JSON.stringify((res.body.sessions || []).map((s) => s.sessionId || s.id))}`,
  );
  assert.equal(res.body.partial, false, `no member was reported partial: ${res.text.slice(0, 400)}`);

  // The lane really went through the terminator, on the peer route, carrying the op — and it kept the
  // pool bearer (the real terminator keeps `authorization`; it strips `x-ctm-*`, which is why
  // refusal is by ingress socket mark and not by a missing header).
  const hits = relay.observed.filter((entryObserved) => entryObserved.method === 'POST'
    && entryObserved.url === '/api/hub-bridge/peer'
    && entryObserved.op === 'fleet.list');
  assert.ok(hits.length >= 1, `the terminator saw a fleet.list over the peer route: ${JSON.stringify(relay.observed)}`);
  assert.ok(hits.every((hit) => hit.authorizationSeen === true), 'the pool bearer rides through the terminator (it is not stripped)');

  // The probe/re-point rule must not have rewritten the row: A still holds no direct address.
  assert.equal(String(rowForB(dirA, idB).url || ''), '', 'the row was not re-pointed at the relay origin');
});

test('control: a relay-only row with NO peer key is `unreachable` — the pre-change shape', async () => {
  // The fan-out branches on exactly ONE thing: whether the row pins a `peer.memberKey`. The row below
  // is reachable ONLY over the relay terminator (no url, no LAN pin) and pins no key, i.e. exactly the
  // shape EVERY relay-only member had before this change. The LAST control proves which lane then runs —
  // today's pool-header leg, which has no address to dial. Nothing has ever been read from this member,
  // so it holds no copy and the member's own answer is what the envelope reports.
  insertKeylessRelayRow(dirA, KEYLESS_ID, KEYLESS_NAME, relay.origin);
  try {
    const res = await waitFor(async () => {
      const attempt = await fleetListOnA();
      const entry = entryFor(attempt.body, KEYLESS_ID);
      return entry && entry.status === 'unreachable' ? attempt : false;
    }, { timeoutMs: Math.min(HANG_GUARD_MS, 20_000), intervalMs: 250, label: 'a keyless relay-only row is unreachable' });
    const entry = entryFor(res.body, KEYLESS_ID);
    assert.equal(entry.status, 'unreachable', `a keyless relay-only row is a failed dial: ${JSON.stringify(entry)}`);
    assert.equal(entry.count, 0, 'no rows from a member the old lane cannot dial');
    assert.equal(res.body.partial, true, `an unreachable member makes the answer partial: ${res.text.slice(0, 400)}`);
    // ... and B — the same shape WITH the key — is still read in the very same answer.
    assert.equal(entryFor(res.body, idB).status, 'ok', 'the keyed relay-only member is read in the same fleet list');
  } finally {
    deleteMachineRow(dirA, KEYLESS_ID);
  }
});

test('control: with the terminator down the member is never `ok` — only the cached rows stay', async () => {
  // Before this change nothing could ever be read from this row, so it had nothing to re-serve and
  // the member could only answer `unreachable`. Now the lane really read it (the test above), so a
  // dead terminator re-serves what was read — `stale`, with the rows that came home over the lane.
  await relay.close();
  try {
    const res = await fleetListOnA();
    assert.equal(res.status, 200, `GET /api/recent-sessions?scope=fleet: ${res.status} ${res.text.slice(0, 400)}`);
    const entry = entryFor(res.body, idB);
    assert.ok(entry, `the envelope still reports B: ${res.text.slice(0, 600)}`);
    assert.notEqual(entry.status, 'ok', `a dead relay origin is not a live read: ${JSON.stringify(entry)}`);
    assert.equal(entry.status, 'stale', `re-serves the rows the lane did read: ${JSON.stringify(entry)}`);
    assert.ok(entry.as_of > 0, `the re-served rows name when they were read: ${JSON.stringify(entry)}`);
    assert.equal(res.body.partial, true);
  } finally {
    await relay.listen();
  }
});

test('control: the pre-change lane (pool-header HTTP) can never read this row', async () => {
  const row = rowForB(dirA, idB);
  // The leg every fleet fan-out used before this change, called exactly as lib/fleet-session-lists.js
  // called it: forwardMachineHttp over the row.
  const { forwardMachineHttp } = require('../lib/remote-machine-proxy');
  const leg = await forwardMachineHttp({
    machine: row,
    pathname: '/api/recent-sessions',
    search: '?owner=self&limit=200',
    method: 'GET',
    deps: { env: { CTM_POOL_TOKEN: POOL_TOKEN } },
  });
  assert.equal(leg.ok, false, `a relay-only row has no url to dial: ${JSON.stringify(leg)}`);
  assert.equal(leg.code, 'machine_unreachable');
  assert.equal(leg.error, 'machine_url_missing');
  // and that failure is the fleet's `unreachable`, i.e. before this change this member's sessions were
  // not listable at all.
  const parsed = fleet.parseListLeg(leg, routes.recentSessionsSpec);
  assert.deepEqual(parsed, { error: true, status: 'unreachable' });
});

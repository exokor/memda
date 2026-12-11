'use strict';

// THE ACCESS HUB LEARNS A BOX'S IDENTITY BY READING THE COORDINATOR'S DIRECTORY — AND CAN THEN DIAL IT.
//
// THE DEFECT THIS PINS (observed live). An access hub is a member that learns the pool
// only by reading the coordinator's directory page. That page used to carry
// `{instanceId, displayName, urls, rev}`: the pin (`lanTls`, with the `spki` key hash) and the `peer`
// block (`memberKey`, `relayOrigins`) were dropped by `projectRow`, so every dial the hub made to a
// colleague's LAN url refused `machine_tls_pin_missing` and the signed peer lane could not be used at
// all. Nothing was wrong with the hub's own store — the facts never crossed the wire.
//
// THE THREE BOXES, AND WHAT IS REAL IN EACH.
//
//   C  the COORDINATOR. Its row table is a fixture (`makeTable` below: a `machines`-shaped map with the
//      same "a write without `lanTls`/`peer` keeps the stored value" guard the real columns carry), and
//      the ladder's carrier is injected — the ONE substitution that stands in for the socket, exactly
//      as `tests-integration/population-directory.test/parts/01-make-rows.js` does for this same
//      surface. Everything the two lanes run is the product's own code: the announcement is C's REAL
//      receiver core (`receiveMemberAnnouncement`, the function the HTTP route calls with the id it
//      authenticated) and the page is C's REAL `GET` route handler over the REAL directory core — the
//      same `projectRow`, byte budget, ETag and peer-caller wall production runs.
//   M  the MEMBER. A REAL TLS listener (`lib/lan-listener.js startLanListeners`, loopback bind, OS port,
//      the LAN leaf). It announces itself to C over a REAL socket with the record
//      `lib/population-self-record.js selfRecord` mints — pin, `spki` and `peer` block included.
//   H  the ACCESS HUB. The REAL `lib/population-roster-sync.js` over the REAL directory ladder, with the
//      REAL store (`db/parts/14-record-sync.js` via `db.js`) in a cloned temp database. Its read-back is
//      what has to carry the identity, and its stored row is read back through the product's own reader
//      (`db.listMachineRows()`).
//
// The dial half uses the row H actually stored, over a REAL socket: `lib/peer-transport.js peerFetch`
// from H to M's LAN url, under the pin the read-back taught H, with a wrong-pin control. The
// transport's own TEST SEAM (`isLanHost`) makes this fixture's LOOPBACK listener stand in for M's
// private LAN address — the same seam `tests/peer-transport.test.js` uses, because
// `packages/shared/network/external-network-guard.js` refuses any non-loopback dial in a test process. The
// second test exercises the peer wall over a REAL socket as well, so the credential rule is proven on
// real HTTP framing and not only through the injected carrier.
//
// All loopback spellings that are not a real fixture url are assembled at runtime; every other literal
// is a fake id, a fake token, or an RFC 5737 / RFC 6761 documentation address.
//
// @test-inputs: ../lib/population-directory.js ../lib/population-directory-rows.js ../lib/population-roster-sync.js ../lib/population-self-record.js ../lib/api/population-directory.js ../lib/peer-transport.js ../lib/lan-listener.js ../db/parts/14-record-sync.js ../tests/helpers/temp-db.js

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const directory = require('../lib/population-directory');
const directoryApi = require('../lib/api/population-directory');
const rosterSyncModule = require('../lib/population-roster-sync');
const selfRecordModule = require('../lib/population-self-record');
const peerTransport = require('../lib/peer-transport');
const lanListener = require('../lib/lan-listener');
const db = require('../db');
const { withClonedDb } = require('../tests/helpers/temp-db');
const { pickPortNumber } = require('../tests/helpers/server-fixture');

const LOOPBACK = [127, 0, 0, 1].join('.');
// An invented RFC 1918 address: the listener's own policy keeps only 10/8, 172.16/12 and 192.168/16
// (`isPrivateLanIPv4` in lib/lan-shared.js), so a TEST-NET address here would yield no listener at all.
const LAN_TEN = [192, 168, 9, 5].join('.');
const WILDCARD_MASK = [255, 255, 255, 0].join('.');
const PEER_CONTROL_SCOPE = 'peer-control';

const C_ID = 'hub-ident-c';                       // the coordinator
const M_ID = 'hub-ident-m';                       // the member enforcing its own LAN leaf
const H_ID = 'hub-ident-h';                       // the access hub that learns the pool by reading
const C_DIAL_URL = 'https://192.0.2.70:3466';     // C's advertised, dialable, non-loopback address
const M_DIAL_URL = 'https://192.0.2.71:3466';     // ...and M's
const H_DIAL_URL = 'https://192.0.2.72:3466';     // ...and H's
const RELAY_ORIGIN = 'https://relay-a.example.test';
const POOL_TOKEN = 'ctmpool1_hubident2b.fixture-token';   // a FAKE pool bearer, never a real secret
const ASSIGNMENT = { poolId: 'hubident2b', authorityId: 'owner-2b', revision: 1, coordinatorIds: [C_ID] };
const OTHER_SPKI = 'ff'.repeat(32);
// A real Ed25519 SPKI public key: the store refuses anything else, so a literal would prove nothing.
const MEMBER_KEY = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

// The TEST SEAM: this fixture's listener answers on loopback, so the transport is told that
// loopback IS the private LAN address under test. Production passes no predicate at all.
const LAN_SEAM = (hostname) => hostname === LOOPBACK;

const configuration = () => ({ configured: true, revision: 1, assignment: ASSIGNMENT, updatedAt: 1 });

let tmpRoot = '';
let cServer = null;
let cUrl = '';
let mListener = null;
let mOrigin = '';
let mPin = null;
const running = [];

/** C's `machines`-shaped row table — the one row-store substitution (see the header). */
function makeTable(initial = []) {
  const rows = initial.map((row) => ({ ...row }));
  return {
    rows,
    listMachineRows: () => rows,
    upsertMachineRow: async (row) => {
      const found = rows.find((entry) => entry.instanceId === row.instanceId);
      const target = found || { instanceId: row.instanceId, displayName: '', url: '', urls: [], enabled: 1, health: 'unknown', lastSeenAt: 0 };
      if (row.displayName !== undefined) target.displayName = row.displayName;
      if (row.url !== undefined) target.url = row.url;
      if (row.urls !== undefined) target.urls = [...row.urls];
      // The same "a write without it keeps the stored value" guard the real columns carry — an absent
      // lanTls/peer/recordRev is never written back as null or erased.
      if (row.lanTls !== undefined) target.lanTls = row.lanTls;
      if (row.peer !== undefined) target.peer = row.peer;
      if (Number.isSafeInteger(row.recordRev) && row.recordRev > 0) target.recordRev = row.recordRev;
      if (!found) rows.push(target);
      return 1;
    },
  };
}

function makePool(members) {
  const state = { members: [...members], revision: 1 };
  return {
    state,
    isMember: (id) => state.members.includes(String(id)),
    addMember: async (id) => { if (!state.members.includes(String(id))) state.members.push(String(id)); },
    rosterVersion: () => ({ revision: state.revision, updatedAt: 10, by: C_ID }),
    bumpRoster: async () => { state.revision += 1; return { revision: state.revision, updatedAt: 10, by: C_ID }; },
    isCurrent: (bearer) => bearer === POOL_TOKEN,
  };
}

/** The response object shape the two route handlers write into (`writeHead`/`setHeader`/`end`). */
function makeRouteRes() {
  const state = { status: 0, payload: null, headers: {}, ended: false };
  return {
    state,
    res: {
      writeHead: (status, headers) => { state.status = status; Object.assign(state.headers, headers || {}); },
      setHeader: (name, value) => { state.headers[name] = value; },
      end: (raw) => { state.ended = true; if (raw !== undefined) state.payload = JSON.parse(raw); },
    },
  };
}

// C learned both members' ADDRESSES at join time — exactly the state the live defect was about: the
// rows exist, the urls are known, and the identity (pin, member key) never arrived.
const cTable = makeTable([
  { instanceId: M_ID, displayName: 'Member M', url: M_DIAL_URL, urls: [M_DIAL_URL], enabled: 1 },
  { instanceId: H_ID, displayName: 'Access Hub H', url: H_DIAL_URL, urls: [H_DIAL_URL], enabled: 1 },
]);
const cPool = makePool([C_ID, M_ID, H_ID]);

/** C's configuration of the shared directory core — installed only while C is serving a lane call. */
function cConfig() {
  return {
    configuration,
    listRows: () => cTable.rows,
    isPoolMember: (id) => cPool.isMember(id),
    selfInstanceId: () => C_ID,
    selfMember: () => ({ instanceId: C_ID, urls: [C_DIAL_URL] }),
    now: () => 1,
  };
}

/** H's configuration — the ambient one: H is the box under test, C only ever borrows the module. */
function hConfig() {
  return {
    configuration,
    listRows: () => db.listMachineRows(),
    isPoolMember: (id) => cPool.isMember(id),
    selfInstanceId: () => H_ID,
    selfMember: () => ({ instanceId: H_ID, urls: [H_DIAL_URL] }),
    now: () => 1,
  };
}

/** Run one lane call AS C, restoring H's view of the module afterwards. */
async function asC(fn) {
  directory.configure(cConfig());
  try {
    return await fn();
  } finally {
    directory.configure(hConfig());
  }
}

// WHICH BOX IS DIALLING. The transport below is the ladder's carrier — the seam that stands in for the
// socket — so it reads the caller from here rather than from a request object.
const box = { dialling: H_ID };

/**
 * The ladder carrier, in the shape `_announceOverLadder` / `_readPageOverLadder` call: `postMember`
 * takes the announcement to the target's receiver core, `getDirectory` takes a page request to the
 * target's real GET route. The target is resolved from the dialled row url — never from a caller
 * field — and every lane call runs as the box that dialled (the identity the HTTP route would read
 * from `req.ctmAuth.peerInstanceId`).
 */
const transport = {
  async postMember({ baseUrl, body }) {
    if (urlOwner(baseUrl) !== C_ID) return { ok: false, status: 0, body: null, code: 'directory_transport_failed' };
    const caller = box.dialling;
    return asC(async () => {
      const answer = await directoryApi.receiveMemberAnnouncement(caller, body, {});
      return answer.ok === true
        ? { ok: true, status: 200, body: { ok: true, code: answer.code, directoryState: answer.directoryState } }
        : { ok: false, status: 0, body: null, code: String(answer.code || 'directory_member_invalid') };
    });
  },
  async getDirectory({ baseUrl, query, headers }) {
    if (urlOwner(baseUrl) !== C_ID) return { ok: false, status: 0, body: null, code: 'directory_transport_failed' };
    const caller = box.dialling;
    // Node's HTTP server lowercases header names before the route sees them; the fixture does the same
    // so the route reads `req.headers['if-none-match']`, never a client-side spelling.
    const reqHeaders = {};
    for (const [name, value] of Object.entries(headers || {})) reqHeaders[String(name).toLowerCase()] = String(value);
    return asC(async () => {
      const res = makeRouteRes();
      await directoryApi.handleDirectoryGet({
        headers: reqHeaders,
        // The peer chip the pool bearer mints: a machine read is held to the member route's own
        // standard on the target (current secret + a known enabled pool-member row for the caller).
        ctmAuth: { authenticated: true, scopes: new Set([PEER_CONTROL_SCOPE]), peerInstanceId: caller },
      }, res.res, new URL(`http://localhost${directory.DIRECTORY_PATH}${query || ''}`));
      const status = Number(res.state.status) || 0;
      return { ok: status === 200 || status === 304, status, etag: res.state.headers.ETag, body: res.state.payload };
    });
  },
};

/** Which box a dialled row url belongs to ('' when the fixture has no listener for it). */
function urlOwner(baseUrl) {
  return String(baseUrl || '') === C_DIAL_URL ? C_ID : '';
}

/** One real HTTP call to C — the wall test uses this so the credential rule is proven on real framing. */
function callC({ method, pathname, body = undefined, peerId, bearer = POOL_TOKEN }) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(`${cUrl}${pathname}`, {
      method,
      agent: false,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        ...(peerId ? { 'X-CTM-Sync-Peer': peerId } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* expected: a non-JSON refusal body */ }
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on('error', reject);
    req.end(payload || undefined);
  });
}

/**
 * The principal the REAL auth context mints for one inbound request (`lib/auth-context.js
 * resolveAuth`): a request that PRESENTED a bearer is the pool peer principal — `authenticated: true`,
 * the peer scopes (the pool bearer's only scopes are `sync` + `peer-control`), and the peer id taken
 * from the peer chip on the CREDENTIAL, never from the bounded body. A request with no credential is
 * the ordinary local principal: no scopes, no peer id.
 */
function serveAsC(req, res) {
  const url = new URL(req.url, `http://${LOOPBACK}`);
  const presented = /^Bearer\s+\S+/i.test(String(req.headers.authorization || ''));
  req.ctmAuth = {
    authenticated: presented,
    scopes: presented ? new Set([PEER_CONTROL_SCOPE]) : new Set(),
    peerInstanceId: presented ? String(req.headers['x-ctm-sync-peer'] || '') : '',
  };
  void asC(async () => {
    try {
      if (req.method === 'GET' && url.pathname === directory.DIRECTORY_PATH) {
        return await directoryApi.handleDirectoryGet(req, res, url);
      }
      if (req.method === 'POST' && url.pathname === directory.DIRECTORY_MEMBER_PATH) {
        return await directoryApi.handleDirectoryMemberPost(req, res);
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end('{"ok":false,"code":"not_found"}');
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, code: String((error && error.code) || 'fixture_failure') }));
    }
  });
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lan-identity-access-hub-'));
  // C — the two dependencies the ROUTE module owns (its own `_deps`, separate from the core's): the
  // pool it authenticates a peer against, the store its receiver writes, and the own-roster entry.
  directoryApi.configure({
    pool: () => cPool,
    db: cTable,
    registry: { noteRegistryChanged() {} },
    peerHeaders: () => ({}),
    selfMember: () => ({ instanceId: C_ID, urls: [C_DIAL_URL] }),
  });
  directory.configure(hConfig());
  // C — a real socket, for the peer-wall test below (the read-back test drives C in process).
  const port = await pickPortNumber();
  cUrl = `http://${LOOPBACK}:${port}`;
  cServer = http.createServer((req, res) => { serveAsC(req, res); });
  await new Promise((resolve, reject) => {
    cServer.once('error', reject);
    cServer.listen(port, LOOPBACK, resolve);
  });
  // M — the member's own LAN leaf, served by the product's own listener.
  mListener = await lanListener.startLanListeners({
    dataDir: tmpRoot,
    primaryPort: 0,
    port: 0,
    bindHost: LOOPBACK,
    networkInterfaces: { en0: [{ address: LAN_TEN, netmask: WILDCARD_MASK, family: 'IPv4', internal: false }] },
    handler: (req, res) => {
      const body = JSON.stringify({
        instanceId: M_ID,
        manifest: { instanceId: M_ID, displayName: 'Member M', lanTls: mPin, peer: { memberKey: MEMBER_KEY, relayOrigins: [RELAY_ORIGIN] } },
      });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    },
    hasPool: () => true,
    logger: { info() {}, warn() {} },
  });
  running.push(mListener);
  const leaf = mListener.listeners[0];
  assert.ok(leaf && leaf.port > 0, 'fixture: the LAN listener bound an OS-assigned port');
  mOrigin = `https://${LOOPBACK}:${leaf.port}`;
  // The pin M publishes for its own leaf — the listener's OWN fingerprint and SPKI hash, read off the
  // leaf the library just minted (never re-derived by hand here).
  mPin = { fingerprint: leaf.fingerprint, spki: leaf.spki, urls: [mOrigin] };
  assert.match(mPin.spki, /^[0-9a-f]{64}$/, 'fixture: the listener reports a 64-hex SPKI hash');
});

after(async () => {
  for (const handle of running) {
    try { await handle.stop(); } catch { /* expected: a fixture already stopped */ }
  }
  if (cServer) {
    try { await new Promise((resolve) => cServer.close(resolve)); } catch { /* expected: already closed */ }
    cServer = null;
  }
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

/* ================================================================================================
 * The read-back, and the dial it finally makes possible
 * ============================================================================================== */

test('one roster read-back teaches H M\'s pin (with spki) and member key, and H can then dial M', async () => {
  await withClonedDb(async () => {
    // H's store holds C's row — the pool-mate address H learned at join — and nothing about M yet.
    db.upsertMachineRow({ instanceId: C_ID, displayName: 'Coordinator C', url: C_DIAL_URL, urls: [C_DIAL_URL], enabled: 1 });
    assert.equal(db.listMachineRows().some((row) => row.instanceId === M_ID), false, 'H holds no row for M yet');

    // ---- M announces itself to C over a REAL socket, with its own manifest record ----------------
    const mRecord = selfRecordModule.selfRecord({
      instanceId: () => M_ID,
      displayName: () => 'Member M',
      selfUrls: () => [M_DIAL_URL],
      lanTls: () => mPin,
      peerBlock: () => ({ memberKey: MEMBER_KEY, relayOrigins: [RELAY_ORIGIN] }),
      revStore: { get: () => null, set: () => {} },
    });
    const announced = await callC({
      method: 'POST',
      pathname: directory.DIRECTORY_MEMBER_PATH,
      peerId: M_ID,
      body: directory.buildAnnouncement({ assignment: ASSIGNMENT, targetInstanceId: C_ID, member: mRecord }),
    });
    assert.equal(announced.status, 200, `C accepted M's announcement: ${announced.status} ${announced.text.slice(0, 300)}`);
    const cRow = cTable.rows.find((row) => row.instanceId === M_ID);
    assert.ok(cRow, 'C now holds a row for M');
    assert.equal(cRow.lanTls.spki, mPin.spki, 'C stored the spki the announcement carried');
    assert.equal(cRow.peer.memberKey, MEMBER_KEY, 'and the member key');

    // ---- H's roster read-back, over the real ladder -------------------------------------------------
    directory.configure(hConfig());
    const sync = rosterSyncModule.createRosterSync({
      configuration,
      selfInstanceId: () => H_ID,
      selfRecord: () => selfRecordModule.selfRecord({
        instanceId: () => H_ID,
        displayName: () => 'Access Hub H',
        selfUrls: () => [H_DIAL_URL],
        revStore: { get: () => null, set: () => {} },
      }),
      peerHeaders: () => ({ Authorization: `Bearer ${POOL_TOKEN}`, 'X-CTM-Sync-Peer': H_ID }),
      transport,
      db,
      pool: cPool,
      noteRegistryChanged: () => {},
      now: () => 1000,
    });

    box.dialling = H_ID;
    const tick = await sync.tick();
    assert.equal(tick.role, 'member', JSON.stringify(tick));
    assert.equal(tick.readStatus, 200, `H read C's page back: ${JSON.stringify(tick)}`);
    assert.ok(tick.applied >= 1, `H applied the learned rows: ${JSON.stringify(tick)}`);

    // ---- the assertion this whole file exists for -------------------------------------------
    const stored = db.listMachineRows().find((row) => row.instanceId === M_ID);
    assert.ok(stored, 'H stored a row for M');
    assert.deepEqual(stored.lanTls, mPin, "M's pin crossed the read-back WITH its spki");
    assert.ok(stored.peer, 'and the peer block crossed with it');
    assert.equal(stored.peer.memberKey, MEMBER_KEY, "M's member key is in H's store");
    assert.deepEqual(stored.peer.relayOrigins, [RELAY_ORIGIN], 'as are its relay origins');
    assert.deepEqual(stored.urls, [M_DIAL_URL], 'H kept M\'s dialable address (a loopback forward is not it)');

    // ---- and the dial that was previously impossible, over a REAL TLS socket -----------------------
    const dialUrl = `${mOrigin}/api/sync/manifest`;
    const res = await peerTransport.peerFetch(dialUrl, {}, { row: stored, isLanHost: LAN_SEAM });
    assert.equal(res.status, 200, 'H dialled M over the pin it learned from the directory');
    const manifest = await res.json();
    assert.equal(manifest.manifest.instanceId, M_ID, 'and reached M itself');
    assert.equal(manifest.manifest.lanTls.spki, mPin.spki, 'the leaf M presents is the leaf H pinned');

    // CONTROL: a row whose spki is NOT M's leaf is refused by name — the dial above succeeded because
    // the pin matched, not because the transport dials anything it is handed.
    const wrongPin = { ...stored, lanTls: { ...stored.lanTls, spki: OTHER_SPKI } };
    await assert.rejects(
      () => peerTransport.peerFetch(dialUrl, {}, { row: wrongPin, isLanHost: LAN_SEAM }),
      (error) => {
        assert.equal(error.code, 'machine_tls_pin_mismatch');
        return true;
      },
      'a pin that is not M\'s leaf is refused machine_tls_pin_mismatch',
    );
  });
});

/* ================================================================================================
 * The peer wall, on real HTTP framing
 * ============================================================================================== */

test('the peer wall is read off the CREDENTIAL, never off the request body', async () => {
  // No credential at all: the ordinary local principal. The route's own PEER wall does not fire (the
  // router's own wall is a separate layer and is not what this test is about), so the page is served —
  // the read is not refused merely because a caller arrived.
  const local = await callC({ method: 'GET', pathname: `${directory.DIRECTORY_PATH}?limit=50`, bearer: null });
  assert.equal(local.status, 200, `a credential-less local read is not refused by the peer wall: ${local.status} ${local.text.slice(0, 200)}`);
  assert.ok(Array.isArray(local.body.members), 'and it really is the page');

  // A PEER caller with a rotated secret is refused BY NAME, before a single row is served.
  const stale = await callC({
    method: 'GET',
    pathname: `${directory.DIRECTORY_PATH}?limit=50`,
    peerId: M_ID,
    bearer: 'ctmpool1_hubident2b.rotated-token',
  });
  assert.equal(stale.status, 403, `a peer caller with a stale secret is refused: ${stale.status} ${stale.text.slice(0, 200)}`);
  assert.equal(stale.body.code, 'directory_secret_stale');

  // A peer bearer with NO peer chip names no source, and the peer wall refuses it — a body/query
  // "actor" could never stand in for the credential this route reads.
  const chipless = await callC({ method: 'GET', pathname: `${directory.DIRECTORY_PATH}?limit=50&instanceId=${M_ID}` });
  assert.equal(chipless.status, 403, `a peer bearer with no peer chip is refused: ${chipless.status} ${chipless.text.slice(0, 200)}`);
  assert.equal(chipless.body.code, 'directory_peer_required');
});

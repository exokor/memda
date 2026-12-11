'use strict';

// @test-inputs: ../lib/peer-tunnel.js ../lib/peer-identity.js ../lib/peer-transport.js ../lib/hub-bridge.js ../lib/hub-bridge-box.js ../lib/hub-bridge-peer.js ../lib/api/hub-bridge.js ../lib/api/hub-bridge-peer.js ../lib/hub-bridge-access.js ../lib/hub-bridge-ttl-grants.js ../lib/owner-asks.js ../lib/owner-asks-decide.js ../lib/api/owner-asks.js ../tests/helpers/server-fixture.js ../tests/helpers/remote-pair.js ../tests/helpers/owner-session-wire.js ../tests/helpers/microsoft-owner-wire-fixture.js ../tests/helpers/peer-proof-fixture.js ../lib/peer-transport/

// The via-side
// byte tunnel.
//
// The rig is REAL: a real `ws` no-server upgrade on a leased port, a real TCP echo server standing in
// for a target's LAN TLS listener, real Ed25519 sign/verify through lib/peer-identity.js. Only the
// network's far side (`netConnect`), the registry and the caller-key lookup are injected, exactly as
// needed. No `listen(0)` probe: ports come from `pickPortNumber()`.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { PassThrough } = require('node:stream');

const WebSocket = require('ws');
const { WebSocketServer } = require('ws');

const peerTunnel = require('../lib/peer-tunnel');
const { verifyRequest, signatureBase } = require('../lib/peer-identity');
const { hangGuardMsFor } = require('../../../tools/wait-for');
const { startServer, pickPortNumber } = require('../tests/helpers/server-fixture');
const { api } = require('../tests/helpers/remote-pair');
// The fetch-metadata owner principal (lib/program/owner-auth.js `ownerAuthOf`) was removed,
// so the inbox click below logs a REAL Microsoft owner session in — `owner-session-wire` drives
// the fixture hub's own enrollment/bind/login routes; `pinCoordinator` seeds the actor binding.
const { createMicrosoftOwnerWireFixture } = require('../tests/helpers/microsoft-owner-wire-fixture');
const { ownerWireHubEnv, loginOwnerWire } = require('../tests/helpers/owner-session-wire');
const { pinCoordinator } = require('../tests/helpers/peer-proof-fixture');

const SELF_ID = 'ctm-self-aaaa';
const MEMBER_ID = 'ctm-member-bbbb';

// ONE Ed25519 identity for the file: the public half is what `keyFor` resolves, the private half signs
// the upgrade exactly as lib/peer-identity.js signRequest would.
const { publicKey: MEMBER_PUBLIC, privateKey: MEMBER_PRIVATE } = crypto.generateKeyPairSync('ed25519');
const MEMBER_PUBLIC_B64 = MEMBER_PUBLIC.export({ format: 'der', type: 'spki' }).toString('base64');

/** Sign a GET upgrade over the path EXACTLY as sent (query included), empty body. */
function signUpgrade(path, { keyid = SELF_ID, created, nonce, method = 'GET' } = {}) {
  const at = created === undefined ? Math.floor(Date.now() / 1000) : created;
  const n = nonce || crypto.randomBytes(12).toString('base64url');
  const digest = `sha-256=:${crypto.createHash('sha256').update(Buffer.alloc(0)).digest('base64')}:`;
  const base = signatureBase({ method, path, contentDigest: digest, created: at, nonce: n, keyid });
  const signature = crypto.sign(null, Buffer.from(base, 'utf8'), MEMBER_PRIVATE).toString('base64');
  return {
    'content-digest': digest,
    'signature-input': `peer=("@method" "@path" "content-digest");created=${at};nonce="${n}";keyid="${keyid}";alg="ed25519"`,
    signature: `peer=:${signature}:`,
  };
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    try {
      server.close(() => resolve());
    } catch {
      resolve(); // expected: an already-closed fixture server is done
    }
  });
}

/** A real TCP echo server — the stand-in for a target's own LAN TLS listener. */
async function startEcho() {
  const port = await pickPortNumber();
  const server = net.createServer((socket) => {
    socket.on('error', () => {}); // expected: a client that vanished mid-echo owns no error path
    socket.pipe(socket);
  });
  await listen(server, port);
  return { server, port };
}

/** The default registry: MEMBER_ID has a pinned LAN origin; nothing else resolves. */
function defaultMachineRow(id) {
  return id === MEMBER_ID
    ? { instanceId: MEMBER_ID, enabled: 1, lanTls: { urls: ['https://192.0.2.31:3466'] } }
    : null;
}

/** A fake TCP socket that connects (or errors) on the next tick, for address/refusal assertions. */
function fakeTcp({ connect = true, error = null } = {}) {
  const tcp = new PassThrough();
  setImmediate(() => {
    if (error) tcp.emit('error', error);
    else if (connect) tcp.emit('connect');
  });
  return tcp;
}

/** Start the tunnel route on a leased port with an injected dependency set. */
async function startTunnelServer(deps, fallthrough) {
  const port = await pickPortNumber();
  const server = http.createServer((req, res) => {
    res.writeHead(426);
    res.end();
  });
  server.on('upgrade', peerTunnel.wrapUpgradeHandler(fallthrough || ((req, socket) => socket.destroy()), deps));
  await listen(server, port);
  return { server, port };
}

/**
 * The whole rig: an echo target, a tunnel server wired to the injected deps, and a recording
 * `netConnect`. `netConnectImpl` decides what the TCP side does (default: a real connect to the
 * echo target — the rig's `netConnect` records the address either way).
 */
async function makeRig({ netConnectImpl = null, machineRow = defaultMachineRow, selfInstanceId = () => SELF_ID, lanListeners = null, depsExtra = {}, fallthrough = null } = {}) {
  const echo = await startEcho();
  const calls = [];
  const listeners = lanListeners || (() => [{ ip: '127.0.0.1', port: echo.port }]);
  const deps = {
    verifyRequest,
    // keyid-aware, exactly like the production caller-row lookup: a keyid that names no current
    // member resolves no key (and never falls back to one).
    keyFor: (keyid) => (keyid === SELF_ID || keyid === MEMBER_ID ? MEMBER_PUBLIC_B64 : ''),
    selfInstanceId,
    lanListeners: listeners,
    machineRow,
    netConnect: (port, host) => {
      calls.push({ port, host });
      return netConnectImpl ? netConnectImpl(port, host) : net.connect(port, host);
    },
    logger: { info: () => {}, warn: () => {} },
    now: () => Date.now(),
    ...depsExtra,
  };
  const tunnel = await startTunnelServer(deps, fallthrough);
  const clients = [];
  return {
    echo,
    tunnel,
    deps,
    calls,
    url: (path) => `ws://127.0.0.1:${tunnel.port}${path}`,
    client(path, headers, options = {}) {
      const ws = new WebSocket(`ws://127.0.0.1:${tunnel.port}${path}`, { headers, ...options });
      clients.push(ws);
      return ws;
    },
    async close() {
      peerTunnel._resetForTests();
      for (const ws of clients) {
        try {
          ws.terminate();
        } catch {
          // expected: an already-dead client is nothing to terminate
        }
      }
      await closeServer(tunnel.server);
      await closeServer(echo.server);
    },
  };
}

/** Resolve the plain-HTTP refusal a client sees before the WebSocket opens. */
function refusal(ws) {
  return new Promise((resolve, reject) => {
    ws.on('unexpected-response', (req, res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    ws.on('open', () => reject(new Error('expected a refusal, but the upgrade completed')));
    ws.on('error', (error) => {
      // `ws` reports the abnormal close of a pre-upgrade refusal as ECONNRESET once the body is read.
      if (error && error.code === 'ECONNRESET') return;
      reject(error);
    });
  });
}

// ---------------------------------------------------------------------------------------------

test('a signed self-target upgrade splices bytes both ways (64 KiB round trip)', async () => {
  const rig = await makeRig();
  try {
    const path = `${peerTunnel.TUNNEL_PATH}?target=${SELF_ID}`;
    const ws = rig.client(path, signUpgrade(path));
    await once(ws, 'open');
    assert.deepEqual(rig.calls, [{ port: rig.echo.port, host: '127.0.0.1' }], 'the self target dialled its own LAN listener');
    const payload = crypto.randomBytes(64 * 1024);
    ws.send(payload);
    const received = await new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      ws.on('message', (data) => {
        const buf = Buffer.from(data);
        chunks.push(buf);
        size += buf.length;
        if (size >= payload.length) resolve(Buffer.concat(chunks));
      });
      ws.on('error', reject);
    });
    assert.equal(received.length, payload.length, 'the full payload came back');
    assert.ok(received.equals(payload), 'the round trip is byte-identical');
  } finally {
    await rig.close();
  }
});

test('a member target connects to its pinned LAN host:port from its row', async () => {
  const row = { instanceId: MEMBER_ID, enabled: 1, lanTls: { urls: ['https://192.0.2.31:3466'] }, url: 'https://192.0.2.31:3466' };
  const rig = await makeRig({ machineRow: (id) => (id === MEMBER_ID ? row : null), netConnectImpl: () => fakeTcp() });
  try {
    const path = `${peerTunnel.TUNNEL_PATH}?target=${MEMBER_ID}`;
    const ws = rig.client(path, signUpgrade(path));
    await once(ws, 'open');
    assert.deepEqual(rig.calls, [{ port: 3466, host: '192.0.2.31' }], 'connects to the row pinned LAN origin');
  } finally {
    await rig.close();
  }
});

test('unsigned / bad signature / stale created / unknown key / replayed nonce -> 401, no connect', async () => {
  const rig = await makeRig({ netConnectImpl: () => fakeTcp() });
  try {
    const path = `${peerTunnel.TUNNEL_PATH}?target=${MEMBER_ID}`;

    // 1. Unsigned: no headers at all.
    const unsigned = await refusal(rig.client(path, {}));
    assert.equal(unsigned.status, 401);
    assert.equal(JSON.parse(unsigned.body).error, 'tunnel_unauthorized');
    assert.equal(JSON.parse(unsigned.body).code, 'peer_sig_missing');

    // 2. A bad signature over an otherwise well-formed request.
    const good = signUpgrade(path);
    const badSig = { ...good, signature: `peer=:${Buffer.alloc(64).toString('base64')}:` };
    const bad = await refusal(rig.client(path, badSig));
    assert.equal(bad.status, 401);
    assert.equal(JSON.parse(bad.body).code, 'peer_sig_invalid');

    // 3. A `created` outside the skew window.
    const stale = await refusal(rig.client(path, signUpgrade(path, { created: Math.floor(Date.now() / 1000) - 600 })));
    assert.equal(stale.status, 401);
    assert.equal(JSON.parse(stale.body).code, 'peer_sig_stale');

    // 4. A keyid the caller-row lookup cannot resolve.
    const unknown = await refusal(rig.client(path, signUpgrade(path, { keyid: 'ctm-not-a-member' })));
    assert.equal(unknown.status, 401);
    assert.equal(JSON.parse(unknown.body).code, 'peer_sig_unknown_key');

    assert.equal(rig.calls.length, 0, 'no refused request ever reached netConnect');

    // 5. A replayed nonce: the SAME signed headers are valid once, refused the second time.
    const headers = signUpgrade(path, { nonce: 'replay-nonce-1', created: Math.floor(Date.now() / 1000) });
    const first = rig.client(path, headers);
    await once(first, 'open');
    assert.equal(rig.calls.length, 1, 'the first use connects');
    const replay = await refusal(rig.client(path, headers));
    assert.equal(replay.status, 401);
    assert.equal(JSON.parse(replay.body).code, 'peer_sig_replay');
    assert.equal(rig.calls.length, 1, 'the replayed nonce never reaches netConnect');
  } finally {
    await rig.close();
  }
});

test('unknown / disabled / non-LAN / unknown-self / raw-host targets -> 404, no connect (no SSRF)', async () => {
  const rows = {
    [MEMBER_ID]: { instanceId: MEMBER_ID, enabled: 1, lanTls: { urls: ['https://192.0.2.31:3466'] } },
    'ctm-disabled': { instanceId: 'ctm-disabled', enabled: 0, lanTls: { urls: ['https://192.0.2.40:3466'] } },
    'ctm-public': { instanceId: 'ctm-public', enabled: 1, url: 'https://cmt.example.com:3456' },
  };
  const rig = await makeRig({ machineRow: (id) => rows[id] || null, netConnectImpl: () => fakeTcp() });
  try {
    for (const target of ['ctm-unknown', 'ctm-disabled', 'ctm-public', '192.0.2.31:3466', '', 'ctm-self-unknown']) {
      const path = `${peerTunnel.TUNNEL_PATH}?target=${encodeURIComponent(target)}`;
      const ref = await refusal(rig.client(path, signUpgrade(path)));
      assert.equal(ref.status, 404, `${target || '<empty>'} is not a dialable target`);
      assert.equal(JSON.parse(ref.body).error, 'tunnel_target_unknown', target);
    }
    assert.equal(rig.calls.length, 0, 'no target resolved to a host:port, so netConnect was never called');
  } finally {
    await rig.close();
  }
});

test('a failing target connect -> 502 before the upgrade (unexpected response, not an open socket)', async () => {
  const rig = await makeRig({ netConnectImpl: () => fakeTcp({ error: new Error('ECONNREFUSED') }) });
  try {
    const path = `${peerTunnel.TUNNEL_PATH}?target=${MEMBER_ID}`;
    const ref = await refusal(rig.client(path, signUpgrade(path)));
    assert.equal(ref.status, 502);
    assert.equal(JSON.parse(ref.body).error, 'tunnel_target_unreachable');
    assert.equal(rig.calls.length, 1, 'the connect was attempted and refused');
  } finally {
    await rig.close();
  }
});

test('a target connect that never completes hits the real 5 s deadline and refuses 502', async () => {
  const rig = await makeRig({
    netConnectImpl: () => fakeTcp({ connect: false }),
  });
  try {
    const path = `${peerTunnel.TUNNEL_PATH}?target=${MEMBER_ID}`;
    const ref = await refusal(rig.client(path, signUpgrade(path)));
    assert.equal(ref.status, 502);
    assert.equal(JSON.parse(ref.body).error, 'tunnel_target_unreachable');
  } finally {
    await rig.close();
  }
});

test('the 33rd concurrent tunnel from one caller -> 429 tunnel_busy', async () => {
  const rig = await makeRig({ netConnectImpl: () => fakeTcp() });
  try {
    const path = `${peerTunnel.TUNNEL_PATH}?target=${MEMBER_ID}`;
    const opened = [];
    for (let i = 0; i < peerTunnel.MAX_TUNNELS_PER_CALLER; i += 1) {
      const ws = rig.client(path, signUpgrade(path));
      opened.push(ws);
      await once(ws, 'open');
    }
    assert.equal(rig.calls.length, peerTunnel.MAX_TUNNELS_PER_CALLER, 'each of the 32 acquired a tunnel');
    const ref = await refusal(rig.client(path, signUpgrade(path)));
    assert.equal(ref.status, 429);
    assert.equal(JSON.parse(ref.body).error, 'tunnel_busy');
    assert.equal(rig.calls.length, peerTunnel.MAX_TUNNELS_PER_CALLER, 'the 33rd never reached netConnect');
    for (const ws of opened) ws.close();
  } finally {
    await rig.close();
  }
});

test('a non-tunnel upgrade (/ws) still reaches the wrapped handler unchanged', async () => {
  const wss = new WebSocketServer({ noServer: true });
  let reached = 0;
  const fallthrough = (req, socket, head) => {
    reached += 1;
    wss.handleUpgrade(req, socket, head, (ws) => ws.send('hello-from-ws'));
  };
  const rig = await makeRig({ fallthrough, netConnectImpl: () => fakeTcp() });
  try {
    const ws = rig.client('/ws', {});
    const [data] = await once(ws, 'message');
    assert.equal(String(data), 'hello-from-ws', 'the /ws router answered');
    assert.equal(reached, 1, 'the non-tunnel upgrade was delegated exactly once');
    assert.equal(rig.calls.length, 0, 'no tunnel target was dialled');
  } finally {
    await rig.close();
  }
});

// Regression: the refusal was write() + destroy(), and on an in-process
// stream (the relay client's ingress) destroy() dropped the queued bytes, so the caller saw headers with a
// content-length and no body. A socket whose writes complete asynchronously must still receive all of it.
test('a refusal reaches a socket whose writes complete asynchronously, body included', async () => {
  const { Duplex } = require('node:stream');
  let received = '';
  const socket = new Duplex({
    read() {},
    write(chunk, _enc, done) {
      setImmediate(() => { received += chunk.toString('utf8'); done(); });
    },
  });
  const req = { method: 'GET', url: `${peerTunnel.TUNNEL_PATH}?target=${SELF_ID}`, headers: { upgrade: 'websocket' } };
  const handled = peerTunnel.handleTunnelUpgrade(req, socket, Buffer.alloc(0), {
    verifyRequest: () => ({ ok: false, code: 'peer_sig_missing' }),
    keyFor: () => null,
    logger: { warn() {}, error() {}, log() {} },
  });
  assert.equal(handled, true);
  await new Promise((resolve) => socket.once('close', resolve));
  const [headPart, bodyPart] = received.split('\r\n\r\n');
  const length = Number(/content-length: (\d+)/i.exec(headPart)[1]);
  assert.match(headPart, /^HTTP\/1\.1 401 /);
  assert.equal(Buffer.byteLength(bodyPart || ''), length, 'the whole body arrived before the socket closed');
  assert.equal(JSON.parse(bodyPart).error, 'tunnel_unauthorized');
});

// =============================================================================================
// Regression guard.
//
// An owner's inbox Allow must cover the caller session for the whole grant TTL (1 h) on EVERY decide
// route — never exactly ONE hub-bridge `exec` followed by a fresh `hub_grant_required`. This block
// asserts that INTENDED behaviour as-is and is expected GREEN; it is a regression guard, not a
// reproducer, and it touches no lib/ file.
//
// TOPOLOGY — two REAL CTM instances, no hub, joined into one pool and told about each other by a real
// roster push (the exact shape tests-integration/box-peer-direct.test.js uses):
//   C (caller)   its own data dir, its own minted instance id, its own Ed25519 member key.
//   S (serving)  its own data dir, its own minted instance id, its own Ed25519 member key.
// C calls S over the SIGNED DIRECT PEER LANE (`POST /api/hub-bridge/call { machine }` on C ->
// lib/hub-bridge-box.js `_selectAndSend` -> lib/hub-bridge-peer.js -> S's `POST /api/hub-bridge/peer`).
// S's real gate (lib/hub-bridge.js) asks S's real access store (lib/hub-bridge-access.js) and, with
// machine trust `ask`, refuses `hub_grant_required` and raises a pending ask on S with
// `machineId = C's signature-verified instance id`.
//
// The sequence, run twice (the two decide VARIANTS):
//   (0) one ungranted exec  -> S refuses `hub_grant_required`, pending ask P on S.
//   (1) the owner Allows P through the need-you inbox decide route. Variant A sends the decide to C
//       (which forwards it to S, lib/owner-asks-decide.js `_forwardToMachine`); Variant B sends it
//       straight to S. Both write `grantGrants({ machineId: C, callerSessionId, tier:'exec', ttl 3600 })`.
//   (2) three identical execs, >= 2 s apart: all three succeed and S's `pending` stays empty — one
//       Allow covers the session for the grant TTL.
//
// THE OWNER PROOF IS A REAL OWNER SESSION. The old branch
// (a) accepted `Sec-Fetch-Site` + `Sec-Fetch-Mode`; that metadata is attacker-controlled and is GONE,
// so the ONLY desktop proof left is the EXISTING Microsoft owner session
// (lib/program/owner-auth.js `ownerAuthOf` -> lib/owner-policy.js `isVerifiedOwner`). Both boxes
// therefore boot with the owner-wire fixture (tests/helpers/microsoft-owner-wire-fixture.js) and the
// owner logs in over real HTTP (tests/helpers/owner-session-wire.js `loginOwnerWire`), exactly as the
// sibling tests-integration/owner-asks-three-instance.test.js does. Variant A's forward is a `hub:`
// principal: C's decide passes on C's OWN owner session, then C re-mints the `x-ctm-owner-assert` and
// dials S over the SIGNED pool peer leg (lib/remote-machine-proxy.js `forwardMachineHttp`), where S
// admits it through branch (c) — proven pool caller + `isOwnerMachine(C)`, which is why S pins C as
// its pool coordinator below (lib/peer-sign.js `isOwnerMachine`). No `Sec-Fetch-*` shortcut, no flag
// that turns enforcement off.
//
// EVIDENCE: every step prints ONE `[allow-lifetime]`-prefixed JSON line carrying S's
// `GET /api/hub-bridge/grants` body (grants / pending / recentRefusals) and the exact
// (machineId, callerSessionId, tier) triple the call presented — read from S's own refusal ring, its
// pending row, and its own audit file (`lane`), never from the caller's claim about itself.
//
// Hermetic: two spawned CTM child processes on leased loopback ports (tests/helpers/server-fixture.js),
// two temp data dirs, no port 3456/3457, no primary instance. Test-NET / synthetic ids only.
//
// LOAD-ROBUST: every call below also depends on C having a LIVE route to S (the peer lane), which can
// lapse transiently while the host is saturated — C then refuses before the wire with a caller-side code
// and nothing reaches S. Each call is therefore re-presented while it is refused for that ROUTING reason
// (`execUntilRouted`, generous overall deadline), and the grant assertions below are unchanged.

describe('inbox Allow covers the session for its TTL', () => {
  const HANG_GUARD_MS = hangGuardMsFor(__filename);

  // `ctmpool1_<poolId>.<secret>` — one shared secret, written into both data dirs before boot.
  const POOL_ID = 'allowlifetime123';
  const POOL_TOKEN = `ctmpool1_${POOL_ID}.${crypto.randomBytes(32).toString('base64url')}`;
  // Two distinct minted identities: the manifest id is `CTM_INSTANCE_ID || CTM_INSTANCE_TAG`.
  const TAG_C = 'allow-lifetime-caller-c';
  const TAG_S = 'allow-lifetime-serving-s';
  // Same-host display names are not unique by default, so each box is given an operator label BEFORE it
  // is pushed into the other's roster (`machine` then names exactly one row).
  const DISPLAY_C = 'Allow-Lifetime Caller C';
  const DISPLAY_S = 'Allow-Lifetime Serving S';
  // The id this process presents as the roster push's peer (`X-CTM-Sync-Peer`); the pool branch resolves
  // the BEARER, so this header's only job is to keep the loopback shortcut from shadowing the principal.
  const SELF_PEER_ID = 'allow-lifetime-roster-push';
  // Two synthetic caller sessions — one per decide variant — so neither variant's grant can mask the
  // other's ask. The peer lane attributes the caller by the SIGNATURE (no local-session proof), so ids
  // the caller host has never seen are the honest shape here.
  const SESSION_FORWARD = 'a1100000-1111-4222-8333-44445555f001';
  const SESSION_DIRECT = 'a1100000-2222-4222-8333-44445555d002';
  // The op under test and the load-bearing spacing between the three post-Allow calls.
  const OP = 'exec';
  const ARGS = Object.freeze({ command: 'echo allow-lifetime' });
  const CALL_GAP_MS = 2000;
  // Both boxes log the SAME Microsoft owner in: `loginOwnerWire` spends two `/api/auth/microsoft/start`
  // transactions (the enrollment candidate, then the bound login), and the fixture keys each start by
  // index — so two identical subjects is exactly one owner identity on each box.
  const OWNER_SUBJECT = 'allow-lifetime-owner-wire-subject';

  let tmpRoot = '';
  let dirC = '';
  let dirS = '';
  let serverC = null;
  let serverS = null;
  let idC = '';
  let idS = '';
  // Each box's owner-wire fixture + the real owner click headers `loginOwnerWire` mints (cookie + csrf
  // + the fixture Host/Origin). `null` until the before hook runs the login.
  let ownerFixtureC = null;
  let ownerFixtureS = null;
  let ownerHeadersC = null;
  let ownerHeadersS = null;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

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

  /** One real roster push, over the peer bearer — the same call a paired member makes. */
  async function pushRoster(server, members) {
    const payload = Buffer.from(JSON.stringify({ version: { revision: 1 }, members }));
    const res = await new Promise((resolve, reject) => {
      const req = http.request(`${server.url}/api/pool/roster`, {
        method: 'POST',
        agent: false,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': payload.length,
          Authorization: `Bearer ${POOL_TOKEN}`,
          // A loopback request that PRESENTS a sync credential authenticates as the peer it claims.
          'X-CTM-Sync-Peer': SELF_PEER_ID,
        },
      }, (res2) => {
        const chunks = [];
        res2.on('data', (chunk) => chunks.push(chunk));
        res2.on('error', reject);
        res2.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* expected: a non-JSON error body */ }
          resolve({ status: res2.statusCode, body: json, text });
        });
      });
      req.on('error', reject);
      req.end(payload);
    });
    assert.equal(res.status, 200, `POST /api/pool/roster: ${res.status} ${res.text.slice(0, 400)}`);
    assert.equal(res.body.applied, true, `the roster push applied: ${res.text.slice(0, 400)}`);
    return res.body;
  }

  /** The serving box's own grant surface — the evidence body this block reads. */
  async function readGrants() {
    const res = await api(serverS, 'GET', '/api/hub-bridge/grants');
    assert.equal(res.status, 200, `GET S/api/hub-bridge/grants: ${res.status} ${res.text.slice(0, 300)}`);
    return {
      grants: Array.isArray(res.body.grants) ? res.body.grants : [],
      pending: Array.isArray(res.body.pending) ? res.body.pending : [],
      recentRefusals: Array.isArray(res.body.recentRefusals) ? res.body.recentRefusals : [],
    };
  }

  /** This scenario's own pending asks on S (other sessions' rows are not this scenario's business). */
  function asksFor(state, session) {
    return state.pending.filter((row) => row.machineId === idC && row.callerSessionId === session && row.tier === OP);
  }

  /** This scenario's own grants on S. */
  function grantsFor(state, session) {
    return state.grants.filter((row) => row.machineId === idC && row.callerSessionId === session && row.tier === OP);
  }

  /**
   * The need-you inbox decide route as the OWNER's browser hits it. The
   * fetch-metadata principal (`sec-fetch-site`/`sec-fetch-mode`) was removed from lib/program/owner-auth.js
   * `ownerAuthOf`, so the ONE desktop proof left is the real Microsoft owner session
   * (`lib/owner-policy.js` `isVerifiedOwner`, branch (a)). `headers` is therefore the
   * `__Host-ctm_owner` cookie + csrf + the fixture Host/Origin that tests/helpers/owner-session-wire.js
   * `loginOwnerWire` mints — never a bare loopback request (which is refused 403 `owner_required`).
   */
  function decideThroughInbox(server, body, headers) {
    return apiWithHeaders(server, 'POST', '/api/owner-asks/decide', body, headers);
  }

  /** `api()`, plus explicit headers (a `sec-fetch-*` pair cannot ride `api()`'s fixed header set). */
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

  /** The serving box's own audit file (JSONL), oldest first — the row that names the LANE. */
  function readAuditRows() {
    const file = path.join(dirS, 'hub-bridge-audit.jsonl');
    if (!fs.existsSync(file)) return [];
    const rows = [];
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      try { rows.push(JSON.parse(line)); } catch { /* expected: a torn tail line races an append */ }
    }
    return rows;
  }

  /** The `lane` S recorded for the newest exec from C, or '' — how the call arrived, from S's own file. */
  function lastExecLane(callerSessionId) {
    const rows = readAuditRows().filter((row) => row.op === OP && row.machineId === idC
      && row.callerSessionId === callerSessionId);
    return rows.length ? String(rows[rows.length - 1].lane || '') : '';
  }

  /** ONE `[allow-lifetime]` evidence line — the per-step record this block prints. */
  function emit(step, extra) {
    console.log(`[allow-lifetime] ${JSON.stringify({ step, caller: idC, serving: idS, ...extra })}`);
  }

  /** Call S over the signed direct peer lane, from C's box surface. The body names `machine` = S's id. */
  function callExec(callerSessionId) {
    return api(serverC, 'POST', '/api/hub-bridge/call', {
      callerSessionId,
      op: OP,
      args: ARGS,
      machine: idS,
    });
  }

  // The ROUTING precondition: C reaches S over the signed direct peer lane, so the call can only
  // be refused for grant reasons once it is routed. C's peer-lane row read is the UNCACHED, pool-filtered
  // one (`lib/hub-bridge-box.js` `_peerRegistryRows` → `db-owner-client.listMachineRows()`), and it fails
  // CLOSED to "no rows" on any registry/pool fault; the lane below it (`_localMemberRows`) matches
  // `machine` against the registry snapshot `lib/remote-machine-catalog.js` caches for 2 s. When the two
  // disagree — a transient registry/pool read fault, or a membership write in flight — C takes the
  // local-origin lane for a machine it cannot reach directly and refuses with a code about the CALLER
  // (`caller_session_not_on_machine`: the local session proof, `lib/hub-bridge-box.js` ~1229) even though
  // the caller is attributed by signature on the peer lane and has no local row by design. That refusal is
  // PRE-WIRE (nothing reached S: no row in S's audit file, `presentedTriple: null`), so it is a routing
  // hiccup, never a grant decision.
  //
  // There is no read-only surface that shares the peer lane's own reader, so the call ITSELF is the only
  // honest probe of the condition, and a pre-wire refusal is side-effect-free (the command never ran), so
  // re-presenting it is safe. Poll the real condition — can C route this call to S right now — with a
  // generous overall deadline instead of sleeping a fixed window, and never treat a GRANT refusal as
  // retryable.
  const ROUTE_DEADLINE_MS = 30000;
  const ROUTE_POLL_MS = 500;
  const ROUTING_REFUSALS = new Set(['caller_session_not_on_machine']);

  /**
   * ONE exec call, re-presented until C can actually route it. Returns the first answer that is not a
   * pre-wire routing refusal (or the last one, once the deadline is spent) plus the attempt trail for the
   * evidence line.
   *
   * @returns {Promise<{res:object, attempts:Array<{atMs:number, routed:boolean, code:string|null}>}>}
   */
  async function execUntilRouted(callerSessionId) {
    const startedAt = Date.now();
    const attempts = [];
    for (;;) {
      const res = await callExec(callerSessionId);
      const code = String((res.body && res.body.error && res.body.error.code) || '');
      const routed = !(res.body && res.body.ok === false && ROUTING_REFUSALS.has(code));
      attempts.push({ atMs: Date.now() - startedAt, routed, code: code || null });
      if (routed || Date.now() - startedAt >= ROUTE_DEADLINE_MS) return { res, attempts };
      await sleep(ROUTE_POLL_MS);
    }
  }

  /** How many times a call had to be re-presented before it was routed (0 = first try). */
  function routeRetries(attempts) {
    return attempts.length - 1;
  }

  /** The exact (machineId, callerSessionId, tier) triple a stored row carries. */
  function tripleOf(row) {
    return {
      machineId: String(row.machineId || ''),
      callerSessionId: String(row.callerSessionId || ''),
      tier: String(row.tier || ''),
    };
  }

  /**
   * The whole story for ONE caller session and ONE decide route.
   *
   * @param {{name:string, session:string, decide:(pendingId:string)=>Promise<{status:number,body:object,text:string}>}} variant
   */
  async function runScenario(variant) {
    const { name, session, decide } = variant;

    // (0) An ungranted exec is refused and raises a pending ask on S. `hub_grant_required` is this
    // scenario's ROUTING proof as well: C holds no hub link, so only the peer lane can carry the call to
    // S and get S's own refusal back.
    const ask = await execUntilRouted(session);
    const asked = ask.res;
    assert.ok(
      ask.attempts[ask.attempts.length - 1].routed,
      `${name}: C never regained a peer route to S within ${ROUTE_DEADLINE_MS} ms — every attempt was `
        + `refused before the wire: ${JSON.stringify(ask.attempts)}`,
    );
    assert.equal(asked.status, 200, `a bridge refusal is data with HTTP 200: ${asked.status} ${asked.text.slice(0, 400)}`);
    assert.equal(asked.body.ok, false, `an ungranted exec must ask first: ${JSON.stringify(asked.body)}`);
    assert.equal(asked.body.error.code, 'hub_grant_required');
    // Where the ASK is: S's own pending row. Every (machineId, callerSessionId, tier) triple below is
    // read from S — its refusal ring, its pending row, its audit file — never inferred from what the
    // CALLER was told, so the evidence never depends on the caller's own claim about itself.
    const afterAsk = await readGrants();
    const ourAsks = asksFor(afterAsk, session);
    assert.equal(ourAsks.length, 1, `the refusal raised exactly one ask on S for this session: ${JSON.stringify(afterAsk.pending)}`);
    const pendingRow = ourAsks[0];
    const pendingId = String(pendingRow.id || '');
    assert.ok(pendingId, 'the ask names its own row id');
    const pendingTriple = tripleOf(pendingRow);
    // The ring is S's second, independent record of the same refusal.
    const ringRow = afterAsk.recentRefusals[0] || {};
    const ringTriple = tripleOf(ringRow);
    emit(`${name}:ask`, {
      request: { machine: idS, callerSessionId: session, op: OP, tier: OP },
      callerSaw: { ok: asked.body.ok, code: asked.body.error.code, message: asked.body.error.message },
      routeRetries: routeRetries(ask.attempts),
      routeAttempts: ask.attempts.length > 1 ? ask.attempts : undefined,
      pendingId,
      pendingTriple,
      ringTriple,
      pendingLane: String(pendingRow.lane || ''),
      servingState: afterAsk,
    });
    // One call, one triple: the ask and the refusal ring must agree, or a matching grant could never
    // cover a retry. This is the fact the whole scenario turns on.
    assert.deepEqual(ringTriple, pendingTriple, 'the ask and the refusal ring record the same triple');

    // (1) The owner Allows that ask through the need-you inbox decide route.
    const allowed = await decide(pendingId);
    assert.equal(allowed.status, 200, `the decide route answered 200: ${allowed.status} ${allowed.text.slice(0, 400)}`);
    assert.equal(allowed.body.ok, true, `the Allow resolved: ${allowed.text.slice(0, 400)}`);
    assert.equal(allowed.body.decision, 'allow');
    const afterAllow = await readGrants();
    emit(`${name}:allow`, {
      decidedVia: name,
      response: { status: allowed.status, body: allowed.body },
      servingState: afterAllow,
    });
    assert.deepEqual(asksFor(afterAllow, session), [], 'the Allow answered the ask: S holds nothing pending for this session');

    // The grant really landed under the SAME triple each call presents — assert it rather than assume it.
    const grant = grantsFor(afterAllow, session)[0];
    assert.ok(grant, `the Allow wrote a grant for this session/tier: ${JSON.stringify(afterAllow.grants)}`);
    const grantTriple = tripleOf(grant);
    assert.deepEqual(grantTriple, pendingTriple, 'the grant is keyed on the triple each call presents');

    // (2) Three identical execs, >= 2 s apart (the contract's "three times in a row"). Each one is
    //     re-presented only while C cannot route it at all (see `execUntilRouted`): a pre-wire routing
    //     refusal is not a grant answer, and every grant assertion below is unchanged.
    const outcomes = [];
    for (let call = 1; call <= 3; call += 1) {
      if (call > 1) await sleep(CALL_GAP_MS);
      const { res, attempts } = await execUntilRouted(session);
      const state = await readGrants();
      const row = {
        call,
        status: res.status,
        ok: Boolean(res.body && res.body.ok),
        code: (res.body && res.body.error && res.body.error.code) || null,
        routable: attempts[attempts.length - 1].routed,
        routeRetries: routeRetries(attempts),
        // The fresh pending id a wrong outcome would carry, read from S's own state.
        newAsk: asksFor(state, session).length ? { id: asksFor(state, session)[0].id, triple: tripleOf(asksFor(state, session)[0]) } : null,
        lane: lastExecLane(session),
        servingState: state,
      };
      outcomes.push(row);
      emit(`${name}:call-${call}`, {
        request: { machine: idS, callerSessionId: session, op: OP, tier: OP },
        response: { ok: row.ok, code: row.code },
        presentedTriple: row.ok ? { machineId: idC, callerSessionId: session, tier: OP } : null,
        lane: row.lane,
        routable: row.routable,
        routeRetries: row.routeRetries,
        routeAttempts: attempts.length > 1 ? attempts : undefined,
        newAsk: row.newAsk,
        servingState: state,
      });
    }

    // The INTENDED contract, asserted as-is (never weakened):
    //   1. every one of the three calls succeeded;
    //   2. S's pending stayed empty (the Allow was not consumed by the first call).
    const failed = outcomes.filter((row) => row.ok !== true);
    // A call that was never routable — C had no peer route to S for the WHOLE deadline — names that
    // precondition on its own: it says nothing about the grant, and it is the one way this block can fail
    // without C having reached S at all.
    const unrouted = outcomes.filter((row) => row.routable !== true);
    assert.equal(
      unrouted.length,
      0,
      `${name}: C lost its peer route to S and never regained it within ${ROUTE_DEADLINE_MS} ms — calls `
        + `that never reached S: ${JSON.stringify(unrouted.map((row) => ({ call: row.call, code: row.code, retries: row.routeRetries })))}`,
    );
    assert.equal(
      failed.length,
      0,
      `${name}: after ONE Allow (ttl 3600) the same exec must keep succeeding — refused: `
        + JSON.stringify(failed.map((row) => ({ call: row.call, code: row.code, retries: row.routeRetries, newAsk: row.newAsk }))),
    );
    for (const row of outcomes) {
      assert.deepEqual(asksFor(row.servingState, session), [], `${name}: call ${row.call} left S with nothing pending for this session`);
    }
    return { pendingId, pendingTriple, grantTriple, outcomes };
  }

  // -------------------------------------------------------------------------------------------
  // lifecycle — this block owns its own instances, so it never shares mutable state with the
  // tunnel tests above.
  // -------------------------------------------------------------------------------------------

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-allow-lifetime-'));
    dirC = path.join(tmpRoot, 'caller-c');
    dirS = path.join(tmpRoot, 'serving-s');
    fs.mkdirSync(dirC, { recursive: true });
    fs.mkdirSync(dirS, { recursive: true });

    // The paired state, written before boot: the shape lib/machine-pool.js persists.
    const poolFile = JSON.stringify({
      version: 1,
      token: POOL_TOKEN,
      previous: null,
      roster: { revision: 0, updatedAt: 0, by: '' },
      members: [],
    }, null, 2);
    for (const dir of [dirC, dirS]) fs.writeFileSync(path.join(dir, 'machine-pool.json'), poolFile, { mode: 0o600 });

    // CTM_INSTANCE_DISPLAY_NAME pins each host's manifest display name (lib/instance-manifest.js
    // `displayName`), so no refusal message or evidence line can ever carry this box's real hostname
    // (`hostLabel` defaults to `os.hostname()`); synthetic names are also what the roster rows carry.
    //
    // Each box ALSO boots with its own owner-wire fixture (see the block header): the owner's decide
    // click presents a REAL Microsoft owner session, the only desktop proof left
    // (lib/program/owner-auth.js `ownerAuthOf` branch (a)). The base env is a function of the leased
    // port/url so the fixture's `https://` canonical origin is the one the owner-session integrity
    // check compares against.
    const baseEnvC = () => ({ CTM_INSTANCE_TAG: TAG_C, CTM_INSTANCE_DISPLAY_NAME: DISPLAY_C });
    const baseEnvS = () => ({ CTM_INSTANCE_TAG: TAG_S, CTM_INSTANCE_DISPLAY_NAME: DISPLAY_S });
    ownerFixtureC = createMicrosoftOwnerWireFixture({ dataDir: dirC, subjects: new Array(2).fill(OWNER_SUBJECT) });
    ownerFixtureS = createMicrosoftOwnerWireFixture({ dataDir: dirS, subjects: new Array(2).fill(OWNER_SUBJECT) });
    serverC = await startServer({ dataDir: dirC, env: ownerWireHubEnv(baseEnvC, ownerFixtureC), readyTimeoutMs: HANG_GUARD_MS });
    serverS = await startServer({ dataDir: dirS, env: ownerWireHubEnv(baseEnvS, ownerFixtureS), readyTimeoutMs: HANG_GUARD_MS });
    // The OIDC preload must be active before a login is driven (it wraps the real adapter's fetch).
    await ownerFixtureC.waitForPreload();
    await ownerFixtureS.waitForPreload();

    const identityC = await manifestIdentity(serverC);
    const identityS = await manifestIdentity(serverS);
    idC = identityC.instanceId;
    idS = identityS.instanceId;
    assert.notEqual(idC, idS, 'the two hosts are distinct machines');

    // The dial address each host publishes for itself. `0.0.0.0` is this fixture's one departure from
    // production (the same one tests-integration/box-peer-direct.test.js documents): lib/hub-bridge-peer.js
    // `peerCandidates` drops every loopback spelling, and the fixture binds loopback only — the wildcard
    // literal is the same listener reached by a spelling the lane does not filter.
    const dialC = `http://0.0.0.0:${serverC.port}`;
    const dialS = `http://0.0.0.0:${serverS.port}`;

    // The SERVING box must ASK — `ask` is what makes an ungranted exec raise an owner ask instead
    // of being trusted. Both hosts are pinned explicitly so no inherited default can allow the exec.
    for (const server of [serverC, serverS]) {
      const trust = await api(server, 'PUT', '/api/hub-bridge/trust', { default: 'ask' });
      assert.equal(trust.status, 200, `PUT /api/hub-bridge/trust: ${trust.status} ${trust.text.slice(0, 400)}`);
      assert.equal(trust.body.default, 'ask');
    }

    // Each host learns the other from the roster: a row carrying the other's own url + peer block.
    // The push also writes the receiver's MEMBERSHIP set (lib/machine-pool.js `setMembers`), which is
    // what makes the peer lane — and Variant A's signed pool-bearer forward — dial the other box at all.
    await pushRoster(serverC, [{ instanceId: idS, displayName: DISPLAY_S, url: dialS, urls: [dialS], peer: { memberKey: identityS.memberKey, relayOrigins: [] } }]);
    await pushRoster(serverS, [{ instanceId: idC, displayName: DISPLAY_C, url: dialC, urls: [dialC], peer: { memberKey: identityC.memberKey, relayOrigins: [] } }]);

    // (lib/program/owner-auth.js branch (c), lib/peer-sign.js `isOwnerMachine`): S admits C's
    // forwarded decide as the owner ONLY while C is S's pinned pool coordinator (self-or-coordinator) —
    // and S must know C's member key, which the roster push above delivered. This is the owner's own
    // `PUT /api/population-assignment` write (the exact payload lib/auto-main-machine.js sends), the
    // production way the fleet names a coordinator; a refusal variant would keep this unset.
    await pinCoordinator(serverS, idS, idC, 'the serving box pins the caller box as its pool coordinator');

    // The owner is now logged in on BOTH boxes: each decide variant clicks the box that receives the
    // Allow (C for the forward variant, S for the direct one) with its OWN real owner session.
    ownerHeadersC = await loginOwnerWire(serverC, ownerFixtureC, 'box C owner');
    ownerHeadersS = await loginOwnerWire(serverS, ownerFixtureS, 'box S owner');
  });

  after(async () => {
    for (const server of [serverS, serverC]) {
      if (!server) continue;
      try { await server.stop(); } catch { /* expected: a fixture server already stopped */ }
    }
    serverC = null;
    serverS = null;
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  // =============================================================================================
  // One inbox Allow covers the session for the grant TTL, on both decide routes.
  // =============================================================================================

  test('an inbox Allow covers three calls: variant A (decide sent to the caller, forwarded to the serving box)', async () => {
    // 0. The precondition, proved rather than assumed: C holds NO hub CONTROL link, so the only lane
    //    that can carry the call is the signed direct peer lane.
    const status = await api(serverC, 'GET', '/api/hub-bridge/status');
    assert.equal(status.status, 200, `GET C/api/hub-bridge/status: ${status.status} ${status.text.slice(0, 300)}`);
    assert.deepEqual(status.body.hubs, [], 'C holds no hub link: the peer lane is the only one wired here');

    await runScenario({
      name: 'forward',
      session: SESSION_FORWARD,
      // The owner's inbox lives on the CALLER box C; the decide names the SERVING machine S, so C
      // forwards it there (lib/owner-asks-decide.js `_forwardToMachine`). The click carries C's REAL
      // owner session (ownerAuthOf branch (a) on C); the forward then reaches S as a proven pool caller.
      decide: (pendingId) => decideThroughInbox(serverC, { id: `access:${pendingId}`, machine: idS, decision: 'allow' }, ownerHeadersC),
    });
  });

  test('an inbox Allow covers three calls: variant B (decide sent straight to the serving box)', async () => {
    await runScenario({
      name: 'direct',
      session: SESSION_DIRECT,
      // The owner's inbox is S's OWN surface — the decide is decided locally on S, carrying S's REAL
      // owner session (ownerAuthOf branch (a) on S).
      decide: (pendingId) => decideThroughInbox(serverS, { id: `access:${pendingId}`, machine: idS, decision: 'allow' }, ownerHeadersS),
    });
  });
});

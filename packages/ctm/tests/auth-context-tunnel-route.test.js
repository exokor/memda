'use strict';

// @test-inputs: ../lib/auth-context.js ../lib/auth-rules.js ../../shared/request-provenance.js ../lib/machine-pool.js ../lib/plugin-ingress.js ../lib/peer-tunnel.js ../lib/peer-path.js ../lib/peer-path-boot.js ../lib/peer-path-links.js

// The FOURTH
// exemption — the signed `GET /api/hub-bridge/tunnel` WebSocket upgrade. Same REAL pipeline pieces as
// tests/peer-control-auth-phone-ingress.test.js: packages/shared/request-provenance.js's isLoopbackRequest()
// feeds lib/auth-context.js's resolveAuthContext(); the pool branch needs lib/machine-pool.js's process
// singleton, primed ONCE in test.before() from a mkdtemp'd CTM_DATA_DIR this file owns and restored in
// test.after() (never a module-top-level process.env write).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { isLoopbackRequest } = require('@memda/shared/request-provenance');
const { resolveAuthContext } = require('../lib/auth-context');
const { TOKEN_PREFIX, getMachinePool } = require('../lib/machine-pool');

const PEER_ID = 'hub-laptop';
const PEER_ENV = { CTM_SYNC_PEER_TOKENS: JSON.stringify({ [PEER_ID]: 'peer-bearer-relay' }) };

function getAuthToken(req, url) {
  const header = String(req?.headers?.authorization || '');
  const bearer = /^bearer\s+(\S+)/i.exec(header);
  if (bearer) return bearer[1];
  const query = url?.searchParams?.get('token');
  return query || null;
}

function request({ method = 'GET', url = '/ws', headers = {}, remoteAddress = '203.0.113.9' } = {}) {
  return { method, url, headers: { host: 'box.example:3456', ...headers }, socket: { remoteAddress } };
}

function authFor(req, url = new URL('http://box.example:3456/ws'), env = PEER_ENV) {
  return resolveAuthContext(req, url, { config: {}, env, getAuthToken, isLocalhost: isLoopbackRequest });
}

// The listener writes this mark on every accepted socket (lib/plugin-ingress.js:25) — the exact reader
// lib/auth-context.js keys the refusal on, taken from the symbol registry, never re-declared.
const INGRESS_PLUGIN_MARK = Symbol.for('ctm.ingress.plugin');

const POOL_ID = 'abcdefghijkl';
const POOL_TOKEN = `${TOKEN_PREFIX}${POOL_ID}.Zm9vYmFyYmF6cXV1eAAA-_9wp4poolsecret000000000`;

let tmpDir = '';
let savedDataDir;

test.before(async () => {
  savedDataDir = process.env.CTM_DATA_DIR;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-tunnel-route-'));
  process.env.CTM_DATA_DIR = tmpDir;
  fs.writeFileSync(path.join(tmpDir, 'machine-pool.json'), JSON.stringify({
    version: 1, token: POOL_TOKEN, previous: null,
    roster: { revision: 0, updatedAt: 0, by: '' },
  }, null, 2), { mode: 0o600 });
  await getMachinePool().load();
});

test.after(() => {
  if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDir;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

const TUNNEL_PATH = '/api/hub-bridge/tunnel';
const TUNNEL_URL = new URL(`http://box.example:3456${TUNNEL_PATH}?target=ctm-member`);
const SIGNATURE_INPUT = 'peer=("@method" "@path" "content-digest");created=1794790000;nonce="n1";keyid="ctm-box-a";alg="ed25519"';

/** The relay/plugin-ingress request shape: loopback TCP socket, but marked (never loopback). */
function ingressRequest({ method = 'GET', url = TUNNEL_PATH, headers = {} } = {}) {
  const req = request({ method, url, headers: { authorization: `Bearer ${POOL_TOKEN}`, ...headers }, remoteAddress: '127.0.0.1' });
  req.socket[INGRESS_PLUGIN_MARK] = { pluginId: 'relay', listenerId: 'relay' };
  return req;
}

/** A plain (unmarked) socket: the same bearer arrives without the mark. */
function plainRequest({ method = 'GET', url = TUNNEL_PATH, headers = {} } = {}) {
  return request({ method, url, headers: { authorization: `Bearer ${POOL_TOKEN}`, ...headers }, remoteAddress: '127.0.0.1' });
}

// ---------------------------------------------------------------------------------------------

test('a signed tunnel upgrade on the plugin ingress is admitted; every other shape keeps the refusal', () => {
  // 1. The exemption itself: GET + Upgrade: websocket + Signature-Input on exactly the tunnel route.
  const signed = authFor(
    ingressRequest({ headers: { upgrade: 'websocket', 'signature-input': SIGNATURE_INPUT } }),
    TUNNEL_URL,
    {},
  );
  assert.equal(signed.authenticated, true, 'a signed tunnel upgrade is admitted on the phone ingress');
  assert.equal(signed.source, 'machine-pool');
  assert.equal(signed.isLoopback, false, 'the ingress socket is still remote by construction');
  assert.deepEqual([...signed.scopes].sort(), ['peer-control', 'sync']);

  // 2. No Upgrade header ⇒ not a WebSocket upgrade ⇒ the refusal applies, exactly as before.
  const noUpgrade = authFor(ingressRequest({ headers: { 'signature-input': SIGNATURE_INPUT } }), TUNNEL_URL, {});
  assert.equal(noUpgrade.authenticated, false, 'a signed plain GET is not the upgrade route');
  assert.equal(noUpgrade.source, 'peer-via-phone-ingress');
  assert.deepEqual([...noUpgrade.scopes], []);

  // 3. POST ⇒ the route is GET-only, so it refuses.
  const post = authFor(
    ingressRequest({ method: 'POST', headers: { upgrade: 'websocket', 'signature-input': SIGNATURE_INPUT } }),
    TUNNEL_URL,
    {},
  );
  assert.equal(post.authenticated, false, 'POST is not the tunnel route');
  assert.equal(post.source, 'peer-via-phone-ingress');

  // 4. No Signature-Input ⇒ no signed caller ⇒ it refuses.
  const unsigned = authFor(ingressRequest({ headers: { upgrade: 'websocket' } }), TUNNEL_URL, {});
  assert.equal(unsigned.authenticated, false, 'no signature ⇒ no exemption');
  assert.equal(unsigned.source, 'peer-via-phone-ingress');

  // 5. Another Upgrade value is not the WebSocket upgrade.
  const wrongUpgrade = authFor(
    ingressRequest({ headers: { upgrade: 'h2c', 'signature-input': SIGNATURE_INPUT } }),
    TUNNEL_URL,
    {},
  );
  assert.equal(wrongUpgrade.authenticated, false, 'Upgrade must be websocket');
  assert.equal(wrongUpgrade.source, 'peer-via-phone-ingress');

  // 6. The path must match EXACTLY (no prefix, no sub-path) — the query string is stripped first.
  for (const url of [`${TUNNEL_PATH}/`, `${TUNNEL_PATH}/extra`, `${TUNNEL_PATH}x`, '/api/hub-bridge/peer', '/api/hub-bridge/demand']) {
    const other = authFor(ingressRequest({ url, headers: { upgrade: 'websocket', 'signature-input': SIGNATURE_INPUT } }),
      new URL(`http://box.example:3456${url}`), {});
    assert.equal(other.authenticated, false, `${url} is not the tunnel route`);
    assert.equal(other.source, 'peer-via-phone-ingress', url);
  }
  const withQuery = authFor(
    ingressRequest({ url: `${TUNNEL_PATH}?target=ctm-member&x=1`, headers: { upgrade: 'websocket', 'signature-input': SIGNATURE_INPUT } }),
    TUNNEL_URL,
    {},
  );
  assert.equal(withQuery.authenticated, true, 'the query string is stripped, so a target does not defeat the exemption');

  // 7. Off the ingress the exemption is irrelevant: the same bearer authenticates as it always did.
  const plain = authFor(
    plainRequest({ headers: { upgrade: 'websocket', 'signature-input': SIGNATURE_INPUT } }),
    TUNNEL_URL,
    {},
  );
  assert.equal(plain.authenticated, true);
  assert.equal(plain.source, 'machine-pool');

  // 8. The OTHER signed exemption (POST /api/hub-bridge/peer) is untouched by this change.
  const peer = authFor(
    ingressRequest({ method: 'POST', url: '/api/hub-bridge/peer', headers: { 'signature-input': SIGNATURE_INPUT } }),
    new URL('http://box.example:3456/api/hub-bridge/peer'),
    {},
  );
  assert.equal(peer.authenticated, true, 'the signed peer route still authenticates');

  // 9. And the tunnel route does NOT admit a non-peer credential shape: a device token on the ingress
  //    keeps its existing resolution (the refusal is about the peer credential class).
  const device = authFor(
    ingressRequest({ headers: { authorization: 'Bearer device-abc', upgrade: 'websocket', 'signature-input': SIGNATURE_INPUT } }),
    TUNNEL_URL,
    {},
  );
  assert.equal(device.source, 'invalid-token', 'a non-peer bearer is unaffected by the tunnel predicate');
});

// The tunnel's production deps are LAZY requires (resolved on the first request), so a wrong relative
// path never fails at boot or in a test that injects its deps — it surfaced only in the shipped-closure
// check. Every literal require in the off-LAN path modules must resolve from lib/.
test('off-LAN path modules: every lazy require literal resolves from lib/', () => {
  const nodePath = path;
  const libDir = nodePath.join(__dirname, '..', 'lib');
  for (const name of ['peer-tunnel.js', 'peer-path.js', 'peer-path-boot.js', 'peer-path-links.js']) {
    const source = fs.readFileSync(nodePath.join(libDir, name), 'utf8');
    for (const match of source.matchAll(/require\('(\.{1,2}\/[^']+)'\)/g)) {
      const target = nodePath.join(libDir, match[1]);
      const found = [target, `${target}.js`, `${target}.json`, nodePath.join(target, 'index.js')].some((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
      assert.ok(found, `${name}: require('${match[1]}') names a file under packages/ctm/`);
    }
  }
});

// ---------------------------------------------------------------------------------------------
// The TUNNEL handler's own halves — the third site that reads a
// request for a body: `handleTunnelUpgrade` (lib/peer-tunnel.js). Half 1: the HTTP wall
// (server/parts/11-authorize-ws.js -> resolveAuthContext -> the pool-bearer branch) already PROVED
// this request object and recorded its nonce, so re-verifying the same object would read its own nonce
// as a replay — the wall's proof is reused, and only a request the wall never proved is verified here.
// Half 2: the tunnel's bytes are the EMPTY upgrade body, so the declared `content-digest` must be the
// digest of those bytes. The route is driven through its injected deps; a recording socket captures the
// raw refusal bytes `_refuse()` writes.

const { handleTunnelUpgrade, _resetForTests } = require('../lib/peer-tunnel');

/** The digest of the empty upgrade body — the exact bytes a tunnel upgrade carries. */
const EMPTY_DIGEST = `sha-256=:${crypto.createHash('sha256').update('').digest('base64')}:`;

/** A socket that records the raw HTTP bytes a pre-wire refusal writes, and releases on 'finish'. */
function recordingSocket() {
  const handlers = {};
  const chunks = [];
  return {
    get written() { return chunks.join(''); },
    destroyed: false,
    once(event, fn) { (handlers[event] = handlers[event] || []).push(fn); return this; },
    on(event, fn) { return this.once(event, fn); },
    removeListener() { return this; },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
      for (const fn of handlers.finish || []) fn();
      return this;
    },
    destroy() { this.destroyed = true; },
  };
}

/** The tunnel route with identity/verification injected, and nothing else (target resolution fails). */
function tunnelDeps({ proof, verify, verifyCalls }) {
  return {
    proofForRequest: typeof proof === 'function' ? proof : () => proof,
    verifyRequest: () => { verifyCalls.count += 1; return verify; },
    selfInstanceId: () => 'ctm-self',
    lanListeners: () => [],
    machineRow: () => null,
  };
}

test('the tunnel reuses the wall\'s proof for the same object (verifyRequest is NOT called)', () => {
  _resetForTests();
  const verifyCalls = { count: 0 };
  const req = {
    method: 'GET',
    url: `${TUNNEL_PATH}?target=ctm-member`,
    headers: { host: 'box.example:3456', 'content-digest': EMPTY_DIGEST },
  };
  const socket = recordingSocket();
  const handled = handleTunnelUpgrade(req, socket, Buffer.alloc(0), tunnelDeps({
    proof: (r) => (r === req ? { ok: true, keyid: 'ctm-box-a' } : null),
    verify: { ok: true, keyid: 'ctm-box-a' },
    verifyCalls,
  }));
  assert.equal(handled, true, 'the tunnel route owns the upgrade');
  assert.equal(verifyCalls.count, 0, 'a memoized proof is reused, never re-verified (a double verify is a replay)');
  // Authorization passed — the refusal is target resolution, not a 401.
  assert.match(socket.written, /^HTTP\/1\.1 404 /, 'authorization passed, then the unknown target is refused');
  assert.match(socket.written, /tunnel_target_unknown/);
  assert.equal(socket.destroyed, true, 'the refusal releases the socket');
});

test('with no memoized proof the tunnel verifies for itself; a replayed nonce is 401', () => {
  _resetForTests();
  const verifyCalls = { count: 0 };
  const req = {
    method: 'GET',
    url: `${TUNNEL_PATH}?target=ctm-member`,
    headers: { host: 'box.example:3456', 'content-digest': EMPTY_DIGEST },
  };
  const socket = recordingSocket();
  const handled = handleTunnelUpgrade(req, socket, Buffer.alloc(0), tunnelDeps({
    proof: null, // the wall never saw this object
    verify: { ok: false, code: 'peer_sig_replay' },
    verifyCalls,
  }));
  assert.equal(handled, true);
  assert.equal(verifyCalls.count, 1, 'a request the wall never proved is verified by the route itself');
  assert.match(socket.written, /^HTTP\/1\.1 401 /);
  assert.match(socket.written, /tunnel_unauthorized/);
  assert.match(socket.written, /"code":"peer_sig_replay"/, 'the replayed nonce reaches the caller, never a side effect');
});

test('the tunnel binds the declared content-digest to the empty upgrade body (401 peer_digest_mismatch)', () => {
  _resetForTests();
  const verifyCalls = { count: 0 };
  const req = {
    method: 'GET',
    url: `${TUNNEL_PATH}?target=ctm-member`,
    // A well-formed digest that is NOT the digest of the empty upgrade body.
    headers: { host: 'box.example:3456', 'content-digest': 'sha-256=:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=:' },
  };
  const socket = recordingSocket();
  const handled = handleTunnelUpgrade(req, socket, Buffer.alloc(0), tunnelDeps({
    proof: { ok: true, keyid: 'ctm-box-a' },
    verify: { ok: true, keyid: 'ctm-box-a' },
    verifyCalls,
  }));
  assert.equal(handled, true);
  assert.equal(verifyCalls.count, 0, 'the reused proof settles identity; the digest is bound HERE');
  assert.match(socket.written, /^HTTP\/1\.1 401 /);
  assert.match(socket.written, /"code":"peer_digest_mismatch"/);
});

// ---- Tunnel countBytes (folded in to keep the test-file count and test-reach ratchets flat) ----
{

  // The tunnel's close path reports its byte total through the injected `countBytes` sink, and the
  // production wiring folds that into this module's own per-caller total (`tunnelByteTotals()`).
  //
  // lib/peer-traffic-accounting.js has a CLOSED domain vocabulary and none of its domains is
  // "tunnel/relay bytes" (adding one is a protocol change), so the total lives in lib/peer-tunnel.js
  // itself rather than in a counter bucket shared with an unrelated conversation.
  //
  // The rig drives the REAL route (`handleTunnelUpgrade`) with the deps a test may inject: a fake
  // `verifyRequest`, a self target resolved from `lanListeners`, a fake `netConnect` that returns an
  // in-memory duplex, a no-op `wss` whose `handleUpgrade` hands the tunnel its socket, and an inert
  // websocket stream. No port is bound, no DB and no network — the bytes are pushed by hand.
  //
  // Tier: UNIT.
  //

  const crypto = require('node:crypto');
  const { Duplex } = require('node:stream');

  const peerTunnel = require('../lib/peer-tunnel');

  const CALLER = 'ctm-caller-aaaa';
  const SELF = 'ctm-self-bbbb';
  // RFC 9530 digest of the empty upgrade body — the route binds the declared digest to those bytes.
  const EMPTY_DIGEST = `sha-256=:${crypto.createHash('sha256').update(Buffer.alloc(0)).digest('base64')}:`;

  test.afterEach(() => {
    peerTunnel._resetForTests();
  });

  const tick = () => new Promise((resolve) => setImmediate(resolve));

  /** A duplex that never yields readable data and swallows writes — the tunnel's two byte streams. */
  function inertDuplex() {
    return new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
  }

  /** A no-op websocket: the tunnel's ping/terminate/on calls must never throw. */
  function fakeWs() {
    const handlers = new Map();
    return {
      ping() {},
      terminate() {},
      on(event, fn) { handlers.set(event, fn); return this; },
      emit(event, ...args) { const fn = handlers.get(event); if (fn) fn(...args); return true; },
    };
  }

  /**
   * Run ONE tunnel through the real route with the injected deps. Returns the route's verdict, every
   * line the logger wrote, and the two byte streams (available once the TCP side has connected).
   *
   * `countBytes` is whatever `depsExtra` names; when it names none, the PRODUCTION default sink runs, so
   * the assertions read what production would record.
   */
  function openTunnel({ depsExtra = {} } = {}) {
    const lines = [];
    let tcp = null;
    let wsStream = null;
    const deps = {
      verifyRequest: () => ({ ok: true, keyid: CALLER }),
      proofForRequest: () => null,
      keyFor: () => '',
      selfInstanceId: () => SELF,
      lanListeners: () => [{ ip: '127.0.0.1', port: 9 }],
      machineRow: () => null,
      netConnect: () => { tcp = inertDuplex(); return tcp; },
      createWebSocketStream: () => { wsStream = inertDuplex(); return wsStream; },
      wss: { handleUpgrade: (req, socket, head, cb) => { cb(fakeWs()); } },
      logger: { info: (line) => lines.push(String(line)), warn: (line) => lines.push(String(line)) },
      now: () => 1_000,
      connectDeadlineMs: 60_000, // hermetic: never resolve the budget from the link-quality wiring
      ...depsExtra,
    };
    const req = {
      method: 'GET',
      url: `${peerTunnel.TUNNEL_PATH}?target=${SELF}`,
      headers: { 'content-digest': EMPTY_DIGEST },
    };
    const handled = peerTunnel.handleTunnelUpgrade(req, inertDuplex(), Buffer.alloc(0), deps);
    return { handled, lines, streams: () => ({ tcp, wsStream }) };
  }

  /** Bring a route-run tunnel up to its spliced state by hand and push `bytes` from the target side. */
  async function spliceWithBytes(rig, bytes) {
    const { tcp } = rig.streams();
    assert.ok(tcp, 'the rig wired the TCP stream');
    tcp.emit('connect'); // completes the tunnel: the route splices and builds the websocket stream
    const { wsStream } = rig.streams();
    assert.ok(wsStream, 'the spliced tunnel wired the websocket stream');
    if (bytes > 0) tcp.push(Buffer.alloc(bytes, 0x61));
    await tick(); // let the readable data event land before the close the test drives
    return { tcp, wsStream };
  }

  test('a tunnel close with N bytes raises that caller’s total by N (production sink)', async () => {
    const rig = openTunnel();
    assert.equal(rig.handled, true, 'the route handled the signed self-target upgrade');
    const N = 4096 + 7;
    const { tcp } = await spliceWithBytes(rig, N);

    tcp.emit('close');

    assert.deepEqual(peerTunnel.tunnelByteTotals(), { [CALLER]: N });
    assert.equal(peerTunnel.tunnelStatus().open, 0, 'the close released the caller');
    assert.match(rig.lines.join('\n'), /\[peer-tunnel\] close caller=ctm-caller-aaaa target=ctm-self-bbbb bytes=4103 ms=0 reason=target_closed/);
  });

  test('a throwing countBytes sink never breaks the close path', async () => {
    const rig = openTunnel({ depsExtra: { countBytes: () => { throw new Error('sink exploded'); } } });
    const { tcp } = await spliceWithBytes(rig, 128);

    assert.doesNotThrow(() => tcp.emit('close'), 'a throwing sink must not escape the close path');

    assert.match(rig.lines.join('\n'), /\[peer-tunnel\] close caller=ctm-caller-aaaa /, 'the one close line is still written');
    assert.match(rig.lines.join('\n'), /byte accounting failed: sink exploded/, 'the fault is REPORTED, not swallowed silently');
    assert.equal(peerTunnel.tunnelStatus().open, 0, 'the caller is released even when the sink throws');
    assert.deepEqual(peerTunnel.tunnelByteTotals(), {}, 'the production total is untouched by an injected sink');
  });

  test('two tunnels for one caller accumulate; two callers keep separate totals', async () => {
    const first = openTunnel();
    const a = await spliceWithBytes(first, 100);
    a.tcp.emit('close');

    const second = openTunnel();
    const b = await spliceWithBytes(second, 250);
    b.tcp.emit('close');

    assert.deepEqual(peerTunnel.tunnelByteTotals(), { [CALLER]: 350 });

    const other = openTunnel({ depsExtra: { verifyRequest: () => ({ ok: true, keyid: 'ctm-caller-cccc' }) } });
    const c = await spliceWithBytes(other, 40);
    c.tcp.emit('close');

    assert.deepEqual(peerTunnel.tunnelByteTotals(), { [CALLER]: 350, 'ctm-caller-cccc': 40 });
  });

  test('a zero-byte tunnel records nothing, and tunnelByteTotals() hands back a copy', async () => {
    const rig = openTunnel();
    const { tcp } = await spliceWithBytes(rig, 0);
    tcp.emit('close');
    assert.deepEqual(peerTunnel.tunnelByteTotals(), {}, 'no bytes moved ⇒ no entry');

    const sized = openTunnel();
    const s = await spliceWithBytes(sized, 64);
    s.tcp.emit('close');
    const snapshot = peerTunnel.tunnelByteTotals();
    snapshot[CALLER] = 999_999;
    assert.deepEqual(peerTunnel.tunnelByteTotals(), { [CALLER]: 64 }, 'mutating the read never changes the counter');
  });
}

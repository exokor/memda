'use strict';

// @test-inputs: ../lib/auth-context.js ../lib/reach-links.js ../lib/machine-pool.js ../lib/plugin-ingress.js ../../shared/request-provenance.js

// The pool-uplink ATTACH over the relay's plugin ingress.
//
// The uplink dials `wss://<box relay host>/api/reach/attach` with the POOL credential, so the attach
// upgrade arrives on the relay's plugin ingress socket — exactly the socket the refusal in
// lib/auth-context.js resolveSyncPeerToken() keys on. That refusal must not apply to the attach: the
// attach IS the designed relay carrier for pool traffic (lib/reach-links.js `_verifyPoolAttach`), it
// never depends on the `x-ctm-*` headers the relay strips, and once attached the traffic rides the
// reach ingress (`ctm.ingress.reach`), not the plugin ingress.
//
// Tier: unit. No port is bound, no child process is spawned, nothing is written inside the tree: the
// machine-pool singleton is primed from a mkdtemp'd CTM_DATA_DIR this file owns (set in before(),
// restored in after()), and the link stores live in their own temp dirs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveSyncPeerToken } = require('../lib/auth-context');
const { getMachinePool, TOKEN_PREFIX } = require('../lib/machine-pool');
const reachLinks = require('../lib/reach-links');
const peerSign = require('../lib/peer-sign');

// The mark lib/plugin-ingress.js:25 writes on every accepted plugin-ingress socket — read from the
// symbol registry, never re-declared, exactly as lib/auth-context.js and lib/phone-socket-ledger.js read it.
const INGRESS_PLUGIN_MARK = Symbol.for('ctm.ingress.plugin');

// The peer the uplink names, and the pool credential it dials with (the same fixture shape the
// ingress test uses: a real `ctmpool1_<poolId>.<secret>`).
const PEER_ID = 'hub-laptop';
const POOL_ID = 'abcdefghijkl';
const POOL_TOKEN = `${TOKEN_PREFIX}${POOL_ID}.Zm9vYmFyYmF6cXV1eAAA-_9ctmpoolsecret000000000`;

let tmpDir = '';
let savedDataDir;

// The uplink SIGNS its attach dial (lib/pool-uplink.js's `attachHeaders` getter
// reaches lib/peer-sign.js `signOutboundPeerHeaders`), so a fixture that expects the peer to be
// recognised must present a real signature. With CTM_PEER_PROVEN_IDENTITY on (the default) the
// resolved identity is the signature's `keyid`, NEVER the caller-supplied `x-ctm-sync-peer` header —
// which is why the UNSIGNED doubles below now resolve no peer at all. The roster is the dependency-leaf
// seam `setRosterKeyProvider` (the same hook lib/peer-identity.js registers in production); one
// synthetic member key stands in for PEER_ID's roster row.
let memberKey = '';
let sigSeq = 0;

/** The three RFC 9421 headers proving `keyid` over the attach upgrade's `GET /api/reach/attach`. */
function attachSigHeaders({ keyid = PEER_ID, method = 'GET', path: requestPath = reachLinks.ATTACH_PATH } = {}) {
  sigSeq += 1;
  return peerSign.signRequest({ method, path: requestPath, body: '', keyid, nonce: `attach-${sigSeq}` }, { dataDir: tmpDir });
}

test.before(async () => {
  savedDataDir = process.env.CTM_DATA_DIR;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pool-attach-ingress-'));
  process.env.CTM_DATA_DIR = tmpDir;
  fs.writeFileSync(path.join(tmpDir, 'machine-pool.json'), JSON.stringify({
    version: 1, token: POOL_TOKEN, previous: null,
    roster: { revision: 0, updatedAt: 0, by: '' },
  }, null, 2), { mode: 0o600 });
  await getMachinePool().load();
  const identity = peerSign.loadMemberIdentity({ dataDir: tmpDir });
  assert.ok(identity, 'fixture: a member key exists for the uplink peer');
  memberKey = identity.memberKey;
  peerSign.setRosterKeyProvider((keyid) => (String(keyid) === PEER_ID ? memberKey : ''));
});

test.after(() => {
  peerSign.setRosterKeyProvider(null);
  if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDir;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

/**
 * The attach upgrade as it arrives on the relay: loopback TCP, `Authorization: Bearer ctmpool1_…`,
 * and — the whole point — the plugin-ingress mark on the socket. `peer` is omitted for the header-less
 * case (the relay strips every `x-ctm-*` header), which `_verifyPoolAttach` resolves by taking the
 * single `pool` row.
 */
function attachRequest({ token = POOL_TOKEN, peer = '', marked = true } = {}) {
  const headers = { host: 'box.example:3456', authorization: `Bearer ${token}` };
  if (peer) headers['x-ctm-sync-peer'] = peer;
  const socket = { remoteAddress: '127.0.0.1' };
  if (marked) socket[INGRESS_PLUGIN_MARK] = { pluginId: 'relay', listenerId: 'relay' };
  return { method: 'GET', url: reachLinks.ATTACH_PATH, headers, socket };
}

/** A link store over its own temp dir, with the REAL pool verifier wired as server boot wires it. */
async function poolLinkStore(grantorInstanceId) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pool-attach-links-'));
  const store = reachLinks.createLinkStore({ dataDir: dir });
  await store.load();
  const created = store.create({ grantorInstanceId, grantorName: 'Hub', grantToken: POOL_TOKEN });
  return { store, created, dir };
}

// ---------------------------------------------------------------------------------------------
// A pool-token attach on the plugin-ingress socket resolves the POOL link.
// ---------------------------------------------------------------------------------------------

test('a pool attach on the plugin ingress resolves the pool link', async (t) => {
  // Server boot injects this exact function (server/init/13.js:700) — the real resolver, not a stub,
  // so the refusal-under-test and the credential-under-test are the production ones.
  reachLinks.configurePoolTokenVerifier(resolveSyncPeerToken);
  t.after(() => reachLinks.configurePoolTokenVerifier(null));

  const named = await poolLinkStore(PEER_ID);
  t.after(() => fs.rmSync(named.dir, { recursive: true, force: true }));
  // With the peer named (the uplink's own `x-ctm-sync-peer`, when it survives): the pool row for
  // that peer attaches.
  const namedReq = attachRequest({ peer: PEER_ID });
  const withPeer = named.store.verifyAttach(namedReq.headers.authorization, namedReq);
  assert.ok(withPeer, 'the pool uplink attaches over the relay ingress');
  assert.equal(withPeer.linkId, named.created.linkId);
  assert.equal(withPeer.kind, reachLinks.KIND_POOL);

  const nameless = await poolLinkStore(`pool-${POOL_ID}`);
  t.after(() => fs.rmSync(nameless.dir, { recursive: true, force: true }));
  // …and with no `x-ctm-sync-peer` at all (the relay strips it): one `pool` row is unambiguous, so it
  // still attaches even when the header never arrives.
  const withoutPeer = nameless.store.verifyAttach(attachRequest().headers.authorization, attachRequest());
  assert.ok(withoutPeer, 'a header-stripped pool attach still resolves the single pool row');
  assert.equal(withoutPeer.linkId, nameless.created.linkId);

  // The exemption is the ATTACH, never a blanket lift for a bad credential on the same socket: a pool
  // bearer that does not verify still resolves nothing.
  assert.equal(nameless.store.verifyAttach(`Bearer ${TOKEN_PREFIX}${POOL_ID}.wrongsecret`, attachRequest()), null,
    'a non-verifying pool bearer attaches nothing');
});

test('the resolver itself authenticates a pool bearer on the ingress when attach is set', () => {
  // The fixture SIGNS the attach over `GET /api/reach/attach` (the method/url the store's
  // `_verifyPoolAttach` hands the resolver), so the pool branch PROVES PEER_ID and the resolved
  // identity is the signature's keyid — the header alone no longer names a peer.
  const marked = attachRequest({ peer: PEER_ID });
  Object.assign(marked.headers, attachSigHeaders({ keyid: PEER_ID }));
  const auth = resolveSyncPeerToken(POOL_TOKEN, marked, undefined, { attach: true });
  assert.equal(auth.authenticated, true, 'the attach exemption lifts the refusal');
  assert.equal(auth.source, 'machine-pool', 'it still resolves through the pool branch, not a new path');
  assert.equal(auth.peerInstanceId, PEER_ID);
  assert.equal(auth.proven, true, 'the identity came from the signature, not the header');
  assert.deepEqual([...auth.scopes].sort(), ['peer-control', 'sync']);

  // …and the UNSIGNED variant (the header present, no signature) proves NO peer id while the flag is on
  // — the bearer still authenticates, but `peerInstanceId` is '' and `_verifyPoolAttach` must fall back
  // to the claimed-header rule rather than trust the name.
  const unsigned = resolveSyncPeerToken(POOL_TOKEN, attachRequest({ peer: PEER_ID }), undefined, { attach: true });
  assert.equal(unsigned.authenticated, true, 'the pool bearer still authenticates');
  assert.equal(unsigned.proven, false, 'an unsigned caller proves nothing');
  assert.equal(unsigned.peerInstanceId, '', 'an unsigned caller names no peer id');
});

// ---------------------------------------------------------------------------------------------
// WITHOUT the attach flag the refusal still fires on that same socket.
// ---------------------------------------------------------------------------------------------

test('a pool bearer on the plugin ingress without attach is still peer-via-phone-ingress', () => {
  const marked = attachRequest({ peer: PEER_ID });
  for (const opts of [undefined, {}, { attach: false }]) {
    const auth = resolveSyncPeerToken(POOL_TOKEN, marked, undefined, opts);
    assert.equal(auth.authenticated, false, `refused (${JSON.stringify(opts)})`);
    assert.equal(auth.source, 'peer-via-phone-ingress', `source (${JSON.stringify(opts)})`);
    assert.equal(auth.scopes, undefined, 'the raw refusal carries no scopes at all (the caller normalizes)');
  }
  // The same bearer on a plain (unmarked) socket keeps its ordinary resolution — the pool branch.
  const plain = resolveSyncPeerToken(POOL_TOKEN, attachRequest({ peer: PEER_ID, marked: false }), {});
  assert.equal(plain.authenticated, true);
  assert.equal(plain.source, 'machine-pool');
});

test('wiring: the store passes {attach:true} to the injected verifier, and only on the attach path', async (t) => {
  // Pins step 2 (lib/reach-links.js `_verifyPoolAttach`) independently of lib/auth-context.js: a
  // recording wrapper around the real resolver sees the flag, and the store still resolves the link.
  const seen = [];
  reachLinks.configurePoolTokenVerifier((token, req, env, opts) => {
    seen.push(opts);
    return resolveSyncPeerToken(token, req, env, opts);
  });
  t.after(() => reachLinks.configurePoolTokenVerifier(null));
  const { store, created, dir } = await poolLinkStore(PEER_ID);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const namedReq = attachRequest({ peer: PEER_ID });
  const attached = store.verifyAttach(namedReq.headers.authorization, namedReq);
  assert.ok(attached, 'the store resolves the pool link');
  assert.equal(attached.linkId, created.linkId);
  assert.ok(seen.length >= 1 && seen.every((opts) => opts && opts.attach === true),
    'the store passes the attach flag to the injected verifier');
});

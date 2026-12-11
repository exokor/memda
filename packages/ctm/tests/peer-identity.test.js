'use strict';

// This machine's member identity and
// the RFC 9421 subset the peer lane signs and verifies with.
//
//   *  the first call mints <dataDir>/peer-identity/member-ed25519.pem (0600 in a 0700 dir) and a
//      second call — including a fresh module after `_resetForTests()` — reads the SAME memberKey.
//   *  verifyRequest(signRequest(x)) is ok; one flipped body byte → peer_sig_digest; a different
//      path → peer_sig_invalid; a 121 s old `created` → peer_sig_stale; the same nonce twice →
//      peer_sig_replay; an unknown keyid → peer_sig_unknown_key; a wrong alg → peer_sig_alg; no
//      signature headers → peer_sig_missing.
//
// ownRelayOrigins()
// advertises this machine's OWN tenant origin ONLY — never the relay snapshot's `providerOrigin`
// (`https://r.memda.sh`), which is the relay's control plane and reaches the relay, not a box.
//
// @test-inputs: ../lib/peer-identity.js ../lib/peer-sign.js ../lib/peer-direct-flag.js ../lib/data-dir.js ../lib/remote-machine-create/parts/02-peer-credential.js
//   ../lib/machine-access-status.js ../lib/machine-self.js ../lib/peer-transport.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const peerIdentity = require('../lib/peer-identity');
const { peerDirectEnabled } = require('../lib/peer-direct-flag');

// Tier: UNIT. No DB, no server, no network: one mkdtemp'd data dir per file (never in-tree).
const PEER_PATH = '/api/hub-bridge/peer';
let dataDir = '';

test.before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-peer-identity-'));
});

test.after(() => {
  peerIdentity._resetForTests();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test.beforeEach(() => {
  peerIdentity._resetForTests();
});

/** The refusal code of a verify result, with the positive case made loud. */
function codeOf(result) {
  assert.equal(result.ok, false, `expected a refusal, got ok:${JSON.stringify(result)}`);
  return result.code;
}

function keyFile() {
  return path.join(dataDir, 'peer-identity', peerIdentity.KEY_FILE);
}

/** The signature base is the wire contract: four lines, none of them invented. */
test('signatureBase is the four-line RFC 9421 base with the query stripped and the method upper-cased', () => {
  const base = peerIdentity.signatureBase({
    method: 'post',
    path: `${PEER_PATH}?x=1#frag`,
    contentDigest: 'sha-256=:abc:',
    created: 1794790000,
    nonce: 'n-1',
    keyid: 'k-1',
  });
  assert.equal(base, [
    '"@method": POST',
    `"@path": ${PEER_PATH}`,
    '"content-digest": sha-256=:abc:',
    '"@signature-params": ("@method" "@path" "content-digest");created=1794790000;nonce="n-1";keyid="k-1";alg="ed25519"',
  ].join('\n'));
  assert.equal(base.endsWith('\n'), false, 'no trailing newline');
});

test('the first call mints the key 0600 in a 0700 dir, and every later read returns the same memberKey', () => {
  const first = peerIdentity.loadMemberIdentity({ dataDir });
  assert.ok(first, 'a usable data dir yields an identity');
  assert.equal(first.keyPath, keyFile());
  assert.equal(first.memberKey, peerIdentity.selfMemberKey({ dataDir }));

  const stat = fs.statSync(keyFile());
  assert.equal(stat.mode & 0o777, 0o600, 'the key file is private');
  assert.equal(fs.statSync(path.dirname(keyFile())).mode & 0o777, 0o700, 'its directory is private');
  assert.match(fs.readFileSync(keyFile(), 'utf8'), /^-----BEGIN PRIVATE KEY-----/, 'PKCS#8 PEM');
  assert.equal(peerIdentity.isEd25519MemberKey(first.memberKey), true, 'the published half is an Ed25519 SPKI key');

  const second = peerIdentity.loadMemberIdentity({ dataDir });
  assert.equal(second.memberKey, first.memberKey, 'the cached identity is stable');

  peerIdentity._resetForTests();
  const fresh = peerIdentity.loadMemberIdentity({ dataDir });
  assert.equal(fresh.memberKey, first.memberKey, 'a fresh module reads the same key off disk');
  assert.equal(fs.readdirSync(path.join(dataDir, 'peer-identity')).length, 1, 'no temp file is left behind');
});

test('an unusable data dir answers null/"" instead of throwing', () => {
  const blocked = path.join(dataDir, 'not-a-directory');
  fs.writeFileSync(blocked, 'x');
  assert.equal(peerIdentity.loadMemberIdentity({ dataDir: blocked }), null);
  assert.equal(peerIdentity.selfMemberKey({ dataDir: blocked }), '');
});

test('verifyRequest(signRequest(x)) is ok, and every refusal code is reachable', () => {
  const identity = peerIdentity.loadMemberIdentity({ dataDir });
  const keyFor = (keyid) => (keyid === identity.memberKey ? identity.memberKey : '');
  const body = JSON.stringify({ v: 1, rid: 'r-1', target: 'box-b', op: 'exec' });
  const now = Date.now();
  const sign = (extra = {}) => peerIdentity.signRequest(
    { method: 'post', path: PEER_PATH, body, keyid: identity.memberKey, now, nonce: 'n-fixed', ...extra },
    { dataDir },
  );

  const headers = sign();
  assert.equal(headers['signature-input'].startsWith('peer='), true);
  assert.equal(headers.signature.startsWith('peer=:'), true);
  assert.match(headers['content-digest'], /^sha-256=:[A-Za-z0-9+/]+=*:$/);

  const good = peerIdentity.verifyRequest({ method: 'POST', path: PEER_PATH, headers, body, keyFor, now });
  assert.deepEqual(good, { ok: true, keyid: identity.memberKey });

  // A different path breaks the "@path" component.
  assert.equal(codeOf(peerIdentity.verifyRequest({ method: 'POST', path: '/api/other', headers, body, keyFor, now })), 'peer_sig_invalid');
  // One flipped body byte breaks the Content-Digest binding.
  assert.equal(codeOf(peerIdentity.verifyRequest({ method: 'POST', path: PEER_PATH, headers, body: `${body} `, keyFor, now })), 'peer_sig_digest');
  // Unknown keyid.
  assert.equal(codeOf(peerIdentity.verifyRequest({ method: 'POST', path: PEER_PATH, headers, body, keyFor: () => '', now })), 'peer_sig_unknown_key');
  // No signature headers at all.
  assert.equal(codeOf(peerIdentity.verifyRequest({ method: 'POST', path: PEER_PATH, headers: {}, body, keyFor, now })), 'peer_sig_missing');
  // A different label / a different covered set is malformed, never verified.
  assert.equal(codeOf(peerIdentity.verifyRequest({
    method: 'POST', path: PEER_PATH, body, keyFor, now,
    headers: { ...headers, 'signature-input': `other=${headers['signature-input'].slice('peer='.length)}` },
  })), 'peer_sig_malformed');
  assert.equal(codeOf(peerIdentity.verifyRequest({
    method: 'POST', path: PEER_PATH, body, keyFor, now,
    headers: { ...headers, 'signature-input': headers['signature-input'].replace('"@path" ', '') },
  })), 'peer_sig_malformed');
  // A wrong alg is refused before any key lookup.
  assert.equal(codeOf(peerIdentity.verifyRequest({
    method: 'POST', path: PEER_PATH, body, keyFor, now,
    headers: { ...headers, 'signature-input': headers['signature-input'].replace('alg="ed25519"', 'alg="rsa-pss-sha512"') },
  })), 'peer_sig_alg');
  // Header names are case-insensitive (a real HTTP request carries them capitalized). A FRESH nonce,
  // because the first good verify above already consumed 'n-fixed'.
  const capitalized = sign({ nonce: 'n-caps' });
  assert.equal(peerIdentity.verifyRequest({
    method: 'POST', path: PEER_PATH, body, keyFor, now,
    headers: { 'Signature-Input': capitalized['signature-input'], Signature: capitalized.signature, 'Content-Digest': capitalized['content-digest'] },
  }).ok, true);
});

test('a 121 s old signature is stale, and a reused nonce is a replay (recorded only after a good verify)', () => {
  const identity = peerIdentity.loadMemberIdentity({ dataDir });
  const keyFor = () => identity.memberKey;
  const body = JSON.stringify({ v: 1, op: 'exec' });
  const now = Date.now();

  const stale = peerIdentity.signRequest({ method: 'post', path: PEER_PATH, body, keyid: 'ctm-fixture', now: now - 121_000, nonce: 'n-stale' }, { dataDir });
  assert.equal(codeOf(peerIdentity.verifyRequest({ method: 'POST', path: PEER_PATH, headers: stale, body, keyFor, now })), 'peer_sig_stale');

  const fresh = peerIdentity.signRequest({ method: 'post', path: PEER_PATH, body, keyid: 'ctm-fixture', now, nonce: 'n-replay' }, { dataDir });
  assert.equal(peerIdentity.verifyRequest({ method: 'POST', path: PEER_PATH, headers: fresh, body, keyFor, now }).ok, true);
  assert.equal(codeOf(peerIdentity.verifyRequest({ method: 'POST', path: PEER_PATH, headers: fresh, body, keyFor, now })), 'peer_sig_replay');

  // A REFUSED verify never burns the nonce: the same nonce still verifies once the body is fixed.
  const refused = peerIdentity.signRequest({ method: 'post', path: PEER_PATH, body, keyid: 'ctm-fixture', now, nonce: 'n-after-refusal' }, { dataDir });
  assert.equal(codeOf(peerIdentity.verifyRequest({ method: 'POST', path: PEER_PATH, headers: refused, body: `${body} `, keyFor, now })), 'peer_sig_digest');
  assert.equal(peerIdentity.verifyRequest({ method: 'POST', path: PEER_PATH, headers: refused, body, keyFor, now }).ok, true);
});

test('peerDirectEnabled defaults ON and only the literal 0 turns the lane off', () => {
  assert.equal(peerDirectEnabled({}), true);
  assert.equal(peerDirectEnabled({ CTM_PEER_DIRECT: '' }), true);
  assert.equal(peerDirectEnabled({ CTM_PEER_DIRECT: '1' }), true);
  assert.equal(peerDirectEnabled({ CTM_PEER_DIRECT: 'true' }), true);
  assert.equal(peerDirectEnabled({ CTM_PEER_DIRECT: '0' }), false);
});

// --- The origin SOURCE -------------------------------------------
// The producer (lib/machine-access-status.js) is stubbed through require.cache — no store, no
// socket, no sweep — so the assertions are about the union peer-identity chooses, and nothing else.

const ACCESS_STATUS_PATH = require.resolve('../lib/machine-access-status');

/** Run `fn` with machine-access-status answering the given snapshot list. */
async function withAccessStatus(methods, fn) {
  const saved = require.cache[ACCESS_STATUS_PATH];
  require.cache[ACCESS_STATUS_PATH] = {
    id: ACCESS_STATUS_PATH,
    filename: ACCESS_STATUS_PATH,
    loaded: true,
    exports: {
      collectStatus: async () => ({ schema: 3, instanceId: 'fixture', checkedAt: 1, revision: 1, methods }),
      // Deliberately present: this IS the retired union source. If ownRelayOrigins() ever delegates
      // to it again, the providerOrigin-only snapshot would come back non-empty.
      _relayOrigins: () => ['https://r.memda.sh'],
    },
  };
  try {
    await fn();
  } finally {
    if (saved) require.cache[ACCESS_STATUS_PATH] = saved;
    else delete require.cache[ACCESS_STATUS_PATH];
  }
}

/** ownRelayOrigins() is sync by contract: it kicks one refresh, then serves the cache. */
async function originsAfterRefresh() {
  peerIdentity.ownRelayOrigins(); // [] — the refresh is in flight (the boot window)
  await new Promise((resolve) => setImmediate(resolve));
  return peerIdentity.ownRelayOrigins();
}

test('ownRelayOrigins() is the snapshot\'s own `origin`, never its `providerOrigin`', async () => {
  await withAccessStatus([{ origin: 'https://x.r.memda.sh', providerOrigin: 'https://r.memda.sh' }], async () => {
    assert.deepEqual(await originsAfterRefresh(), ['https://x.r.memda.sh']);
  });
});

test('a snapshot carrying ONLY `providerOrigin` advertises nothing', async () => {
  await withAccessStatus([{ origin: null, providerOrigin: 'https://r.memda.sh' }], async () => {
    assert.deepEqual(await originsAfterRefresh(), []);
  });
});

// --- The bounded own-origin SELF-PROBE -------------------------
// The probe's fetch is INJECTED, never the real `globalThis.fetch`: a counting fake answers the
// dial, so every assertion below is about the verdict, the cache window and the deadline — never the
// network. The origin is a `.test` name this repo does not own, assembled here as plain text.

const PROBE_ORIGIN = 'https://box.example.test';
const PROBE_URL = `${PROBE_ORIGIN}${peerIdentity.PROBE_PATH}`;
// The manifest must name THIS machine, so the self id is injected (the real
// identity module is never patched) and the fixture below names an instance that is not it.
const SELF_INSTANCE_ID = 'ctm-member-a-3456';
const FOREIGN_INSTANCE_ID = 'ctm-member-b-3456';

/** The 2xx manifest body `verifyOriginIdentity` reads: the ONLY shape that can pass. */
function manifestResponse(instanceId) {
  return {
    status: 200,
    text: async () => JSON.stringify({
      schema: 3, instanceId, peer: { memberKey: '', relayOrigins: [] },
    }),
  };
}

/** A counting fetch fake: every dial is recorded, and `handler` answers it. */
function probeFake(handler) {
  const calls = [];
  return {
    calls,
    fetch: (url, init) => {
      calls.push({ url, init });
      return handler(url, init);
    },
  };
}

/**
 * Run `fn` with machine-access-status answering `methods` and the probe dialing `probe.fetch`. The
 * module's caches are dropped on both sides, so each case starts at the boot state (the
 * origins land on the read AFTER the first one).
 */
async function withProbe(methods, probe, fn) {
  peerIdentity._resetForTests();
  peerIdentity._setProbeFetchForTests(probe.fetch);
  // The probe proves the manifest names this machine; with no minted id there is
  // nothing to prove and it correctly fires no dial (the case at the end of this file).
  peerIdentity._setProbeSelfInstanceIdForTests(() => SELF_INSTANCE_ID);
  await withAccessStatus(methods, async () => {
    try {
      await fn();
    } finally {
      peerIdentity._setProbeFetchForTests(null);
      peerIdentity._setProbeSelfInstanceIdForTests(null);
      peerIdentity._resetForTests();
    }
  });
}

function flushAsync() {
  return new Promise((resolve) => setImmediate(resolve));
}

/** The origin is on the second read, so the probe has something to dial. */
async function warmOrigins() {
  peerIdentity.ownRelayOrigins(); // [] — the refresh is in flight (the boot window)
  await flushAsync();
  return peerIdentity.ownRelayOrigins();
}

test('a 401 is a REFUSAL (http_401), and every read inside the TTL serves the cache — exactly one dial', async () => {
  const probe = probeFake(() => Promise.resolve({ status: 401 }));
  await withProbe([{ origin: PROBE_ORIGIN }], probe, async () => {
    assert.deepEqual(await warmOrigins(), [PROBE_ORIGIN]);

    assert.equal(peerIdentity.ownOriginVerified(), null, 'null until the first probe lands');
    assert.equal(probe.calls.length, 1, 'the sync read kicks exactly one probe');
    assert.equal(probe.calls[0].url, PROBE_URL, 'the probe dials this box\'s OWN origin');
    assert.equal(probe.calls[0].init.method, 'GET');
    // The probe is an IDENTITY read — one small JSON manifest, never a redirect
    // off this origin. The only credential it may carry is the pool bearer this box already
    // holds (never a fabricated one), so a process with no pool dials unadmitted.
    assert.equal(probe.calls[0].init.redirect, 'error', 'a redirect would leave this origin');
    assert.equal(probe.calls[0].init.headers.accept, 'application/json');
    assert.equal(
      Object.keys(probe.calls[0].init.headers).every((name) => name === 'accept' || name === 'authorization'),
      true,
      'the identity read carries the manifest accept, and nothing but the pool bearer beside it',
    );
    if (typeof AbortSignal.timeout === 'function') {
      assert.equal(probe.calls[0].init.signal instanceof AbortSignal, true, 'the probe carries a bounded deadline');
    }

    await flushAsync();
    const first = peerIdentity.ownOriginVerified();
    // The deleted rule read ANY HTTP status as proof. A 401 is the relay
    // reporting that this name is NOT served by this box — a refusal, never a pass.
    assert.equal(first.ok, false, 'a 401 is NOT proof of this box\'s identity');
    assert.equal(first.code, 'http_401');
    assert.equal(typeof first.at, 'number');

    // Inside the TTL every reader gets the cached object and no second fetch is fired.
    assert.deepEqual(peerIdentity.ownOriginVerified({ now: first.at }), first);
    assert.deepEqual(peerIdentity.ownOriginVerified({ now: first.at + 59_999 }), first);
    assert.equal(probe.calls.length, 1, 'two calls inside the TTL fire exactly one fetch');

    // Past the window a reader kicks exactly ONE more probe, and still serves the last verdict.
    const stale = peerIdentity.ownOriginVerified({ now: first.at + 60_000 });
    assert.deepEqual(stale, first, 'the last verdict is served while the refresh is in flight');
    assert.equal(probe.calls.length, 2, 'a stale verdict kicks exactly one more probe');
    assert.deepEqual(peerIdentity.ownOriginVerified({ now: first.at + 60_000 }), first);
    assert.equal(probe.calls.length, 2, 'the in-flight probe is joined, never doubled');
  });
});

test('a 200 is a PASS only when the manifest names THIS machine; a connection error is {ok:false, code:"probe_failed"}', async () => {
  const served = probeFake(() => Promise.resolve(manifestResponse(SELF_INSTANCE_ID)));
  await withProbe([{ origin: PROBE_ORIGIN }], served, async () => {
    await warmOrigins();
    peerIdentity.ownOriginVerified();
    await flushAsync();
    const verdict = peerIdentity.ownOriginVerified();
    assert.equal(verdict.ok, true, 'a 2xx manifest naming THIS machine is the one pass');
    assert.equal(verdict.code, 'ok');
  });

  // A 2xx manifest naming ANOTHER instance is `origin_foreign` — the exact hazard the
  // design exists for: the coordinator alias answers, but with someone else's identity.
  const foreign = probeFake(() => Promise.resolve(manifestResponse(FOREIGN_INSTANCE_ID)));
  await withProbe([{ origin: PROBE_ORIGIN }], foreign, async () => {
    await warmOrigins();
    peerIdentity.ownOriginVerified();
    await flushAsync();
    const verdict = peerIdentity.ownOriginVerified();
    assert.equal(verdict.ok, false, 'another instance\'s manifest is never this box\'s own origin');
    assert.equal(verdict.code, 'origin_foreign');
    assert.equal(foreign.calls.length, 1);
  });

  const refused = probeFake(() => {
    const error = new Error('connect ECONNREFUSED');
    error.code = 'ECONNREFUSED';
    return Promise.reject(error);
  });
  await withProbe([{ origin: PROBE_ORIGIN }], refused, async () => {
    await warmOrigins();
    peerIdentity.ownOriginVerified();
    await flushAsync();
    const verdict = peerIdentity.ownOriginVerified();
    assert.equal(verdict.ok, false, 'no HTTP exchange at all is a failed probe');
    assert.equal(verdict.code, 'probe_failed');
    assert.equal(verdict.at > 0, true);
  });

  const throwing = probeFake(() => { throw new Error('fetch exploded'); });
  await withProbe([{ origin: PROBE_ORIGIN }], throwing, async () => {
    await warmOrigins();
    peerIdentity.ownOriginVerified();
    await flushAsync();
    assert.equal(peerIdentity.ownOriginVerified().code, 'probe_failed', 'a throwing fetch never throws out of the read');
  });
});

test('stale-origin guard: a verdict is bound to the origin it probed, so a rename invalidates it', async () => {
  const methods = [{ origin: PROBE_ORIGIN }];
  const probe = probeFake(() => Promise.resolve({ status: 401 }));
  await withProbe(methods, probe, async () => {
    await warmOrigins();
    const t0 = Date.now();
    peerIdentity.ownOriginVerified({ now: t0 });
    await flushAsync();
    assert.equal(peerIdentity.ownOriginVerified({ now: t0 }).code, 'http_401', 'the own origin is probed');

    // The box is renamed: the snapshot now names ANOTHER tenant (the same process, a later window).
    methods[0] = { origin: 'https://renamed.example.test' };
    peerIdentity.ownRelayOrigins({ now: t0 + 61_000 }); // rolls the 60 s origins cache
    await flushAsync();
    assert.deepEqual(peerIdentity.ownRelayOrigins({ now: t0 + 61_000 }), ['https://renamed.example.test']);

    // The old name's verdict must never answer for the new one, and the new name gets its own probe.
    assert.equal(peerIdentity.ownOriginVerified({ now: t0 + 61_000 }), null, "another name's verdict is never served");
    await flushAsync();
    assert.equal(peerIdentity.ownOriginVerified({ now: t0 + 61_000 }).code, 'http_401', 'the new name is probed on its own');
    assert.equal(probe.calls.filter((c) => c.url.startsWith('https://renamed.example.test')).length, 1);
  });
});

test('an un-enrolled box (only `providerOrigin`) fires no probe and advertises no stamp', async () => {
  const probe = probeFake(() => Promise.resolve({ status: 401 }));
  await withProbe([{ origin: null, providerOrigin: 'https://r.memda.sh' }], probe, async () => {
    await warmOrigins();
    assert.equal(peerIdentity.ownOriginVerified(), null, 'no own origin ⇒ no verdict');
    assert.deepEqual(peerIdentity.ownPeerAdvertisement(), { relayOrigins: [] }, 'no own origin ⇒ no stamp key');
    assert.equal('relayVerified' in peerIdentity.ownPeerAdvertisement(), false);
    assert.equal(probe.calls.length, 0, 'no own origin ⇒ no probe is fired at all');
  });
});

// The machine itself is the source of truth for "relay software is forbidden
// here by policy". `ownPeerAdvertisement()` — the ONE block the instance manifest and the roster self
// block both publish — carries `relayForbidden: true` when this machine's OWN policy list names its id
// OR its machine_self.outbound_only is set, and the KEY IS ABSENT otherwise, so every
// non-forbidden machine publishes exactly today's bytes.
test('ownPeerAdvertisement self-reports relayForbidden only for THIS machine', async () => {
  const machineSelf = require('../lib/machine-self');
  const saved = process.env.CTM_RELAY_FORBIDDEN_INSTANCES;
  try {
    // (a) the policy list names this machine's own instance id ⇒ true.
    process.env.CTM_RELAY_FORBIDDEN_INSTANCES = 'ctm-else-9, ctm-self-1';
    peerIdentity._setProbeSelfInstanceIdForTests(() => 'ctm-self-1');
    machineSelf._resetForTests();
    assert.deepEqual(peerIdentity.ownPeerAdvertisement(), { relayOrigins: [], relayForbidden: true });
    // (b) the list names ANOTHER machine ⇒ the key is absent, never `false`.
    process.env.CTM_RELAY_FORBIDDEN_INSTANCES = 'ctm-else-9';
    assert.deepEqual(peerIdentity.ownPeerAdvertisement(), { relayOrigins: [] });
    assert.equal('relayForbidden' in peerIdentity.ownPeerAdvertisement(), false);
    // (c) no policy list, but machine_self.outbound_only is set ⇒ true.
    process.env.CTM_RELAY_FORBIDDEN_INSTANCES = '';
    machineSelf.configure({ db: { getMachineSelf: async () => ({ outbound_only: 1 }), setMachineSelf: async () => {} } });
    await machineSelf.load();
    assert.equal(machineSelf.current().outboundOnly, true, 'the fixture really set outbound_only');
    assert.deepEqual(peerIdentity.ownPeerAdvertisement(), { relayOrigins: [], relayForbidden: true });
    // (d) neither source ⇒ absent (today's bytes).
    machineSelf._resetForTests();
    assert.deepEqual(peerIdentity.ownPeerAdvertisement(), { relayOrigins: [] });
    assert.equal(peerIdentity.ownRelayForbidden(), false);
  } finally {
    if (saved === undefined) delete process.env.CTM_RELAY_FORBIDDEN_INSTANCES;
    else process.env.CTM_RELAY_FORBIDDEN_INSTANCES = saved;
    peerIdentity._setProbeSelfInstanceIdForTests(null);
    machineSelf._resetForTests();
  }
});

// --- The PROVEN peer principal ---------
// The pool-bearer caller's identity must come from its Ed25519 RFC 9421 signature, never the
// caller-supplied `x-ctm-sync-peer` header. `verifyPeerRequest` is stubbed onto a fixture roster
// (machine-pool membership + db-owner-client rows + the population assignment) through require.cache,
// so no store, pool file or db is touched.

const { verifyPeerRequest, isOwnerMachine, isPoolCoordinator, contentDigestMatches } = peerIdentity;

const MACHINE_POOL_PATH = require.resolve('../lib/machine-pool');
const DB_OWNER_PATH = require.resolve('../db-owner-client');
const POPCONF_PATH = require.resolve('../lib/population-configuration');
const ROSTER_PATH = '/api/pool/roster';

/** Run `fn` with the given lazy peer-identity dependencies stubbed, then restore exactly. */
function withPeerModules(stubs, fn) {
  const saved = new Map();
  for (const [p, exp] of Object.entries(stubs)) {
    saved.set(p, require.cache[p]);
    require.cache[p] = { id: p, filename: p, loaded: true, exports: exp };
  }
  try { return fn(); } finally {
    for (const [p, prev] of saved) {
      if (prev) require.cache[p] = prev; else delete require.cache[p];
    }
  }
}

/** A roster whose only member is `memberId`, pinned as `coordinatorId`. */
function rosterStub({ memberId, memberKey, coordinatorId }) {
  return {
    [MACHINE_POOL_PATH]: {
      TOKEN_PREFIX: 'ctmpool1_',
      getMachinePool: () => ({
        isMember: (id) => id === memberId,
        poolId: () => 'p-1',
        hasPool: () => true,
        token: () => 'ctmpool1_fixture',
        verify: () => true,
        isCurrent: () => true,
        noteAck: () => {},
      }),
    },
    [DB_OWNER_PATH]: {
      listMachineRows: () => [{ instanceId: memberId, enabled: 1, peer: { memberKey } }],
    },
    [POPCONF_PATH]: {
      currentPopulationConfiguration: () => ({ configured: true, assignment: { coordinatorIds: coordinatorId ? [coordinatorId] : [] } }),
    },
  };
}

function signedReq({ identity, body, keyid, nonce = 'n-wp0', now = Date.now(), extraHeaders = {} } = {}) {
  const headers = {
    ...peerIdentity.signRequest({ method: 'post', path: ROSTER_PATH, body, keyid, now, nonce }, { dataDir }),
    ...extraHeaders,
  };
  return { method: 'POST', url: `${ROSTER_PATH}?v=1`, headers, __now: now };
}

test('verifyPeerRequest proves a signed pool caller and takes the id from keyid, never the header', () => {
  const identity = peerIdentity.loadMemberIdentity({ dataDir });
  const body = JSON.stringify({ v: 1, members: [] });
  // A LYING x-ctm-sync-peer header rides along on purpose: the proof must ignore it.
  const req = signedReq({ identity, body, keyid: 'box-b', extraHeaders: { 'x-ctm-sync-peer': 'box-zzz', authorization: 'Bearer ctmpool1_x' } });
  withPeerModules(rosterStub({ memberId: 'box-b', memberKey: identity.memberKey, coordinatorId: 'hub-a' }), () => {
    const result = verifyPeerRequest(req, { rawBody: body, now: req.__now });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.proven, true);
    assert.equal(result.provenInstanceId, 'box-b'); // the signature, NOT 'box-zzz'
    assert.equal(result.keyid, 'box-b');
  });
});

test('an UNSIGNED pool-bearer request proves nothing (proven:false, code unsigned)', () => {
  const result = verifyPeerRequest(
    { method: 'POST', url: ROSTER_PATH, headers: { authorization: 'Bearer ctmpool1_x', 'x-ctm-sync-peer': 'box-b' } },
    { now: Date.now() },
  );
  assert.equal(result.ok, false);
  assert.equal(result.proven, false);
  assert.equal(result.code, 'unsigned');
  assert.equal(result.provenInstanceId, undefined);
});

test('a 121 s old signature is stale; a reused nonce is a replay; a keyid the roster does not hold is unknown_key', () => {
  const identity = peerIdentity.loadMemberIdentity({ dataDir });
  const body = JSON.stringify({ v: 1 });
  const now = Date.now();
  withPeerModules(rosterStub({ memberId: 'box-b', memberKey: identity.memberKey, coordinatorId: 'hub-a' }), () => {
    const stale = signedReq({ identity, body, keyid: 'box-b', nonce: 'n-stale', now: now - 121_000 });
    assert.equal(verifyPeerRequest(stale, { rawBody: body, now }).code, 'stale');

    const fresh = signedReq({ identity, body, keyid: 'box-b', nonce: 'n-replay' });
    assert.equal(verifyPeerRequest(fresh, { rawBody: body, now }).ok, true);
    // This case changed: it used to call verifyPeerRequest a SECOND time on the SAME
    // object and expect `replay` — but one request object is now verified ONCE (the wall proves it, the
    // route reuses the memo), so a second call on that object is a legitimate re-read, not a replay. The
    // nonce-cache contract is unchanged; it is a SECOND request object that replays the same headers.
    // (The old assertion encoded the double-verify bug being fixed.)
    assert.equal(verifyPeerRequest(fresh, { rawBody: body, now }).ok, true, 'the same object reuses its own proof');
    const replayed = signedReq({ identity, body, keyid: 'box-b', nonce: 'n-replay' });
    assert.equal(replayed === fresh, false, 'fixture: a distinct request object');
    assert.equal(verifyPeerRequest(replayed, { rawBody: body, now }).code, 'replay');

    // A keyid the pool does not list resolves no key (the roster gate), so the signature is unknown.
    const foreign = signedReq({ identity, body, keyid: 'box-not-in-pool', nonce: 'n-foreign' });
    assert.equal(verifyPeerRequest(foreign, { rawBody: body, now }).code, 'unknown_key');
  });
});

test('with no raw body the declared (signed) content-digest is trusted; a forged digest header fails the signature', () => {
  const identity = peerIdentity.loadMemberIdentity({ dataDir });
  const body = JSON.stringify({ v: 1, members: [1] });
  const req = signedReq({ identity, body, keyid: 'box-b', nonce: 'n-digest' });
  withPeerModules(rosterStub({ memberId: 'box-b', memberKey: identity.memberKey, coordinatorId: 'hub-a' }), () => {
    // rawBody omitted ⇒ digestFromHeader, identity still proved.
    assert.equal(verifyPeerRequest(req, { now: req.__now }).ok, true);
    // A tampered content-digest is covered by the signature ⇒ bad_signature, never a pass.
    const forged = { ...req, headers: { ...req.headers, 'content-digest': 'sha-256=:AAAA:' } };
    assert.equal(verifyPeerRequest(forged, { now: req.__now }).code, 'bad_signature');
  });
  assert.equal(contentDigestMatches(req.headers['content-digest'], body), true);
  assert.equal(contentDigestMatches(req.headers['content-digest'], `${body} `), false);
});

// Double verify would read as a replay: the auth wall proves a request and RECORDS ITS NONCE;
// the signed peer routes then verify the SAME request again. Re-running the verification would read the
// route's own nonce as a REPLAY and refuse a legitimate call, so the proof is memoized on the request
// object. These two cases are the contract: one object yields ONE verification, a second object that
// replays the same headers is still refused.
test('verifyPeerRequest proves a request object ONCE; a second object replaying the headers is refused', () => {
  const identity = peerIdentity.loadMemberIdentity({ dataDir });
  const body = JSON.stringify({ v: 1, members: [] });
  const now = Date.now();
  const headers = peerIdentity.signRequest(
    { method: 'post', path: ROSTER_PATH, body, keyid: 'box-b', now, nonce: 'n-memo' },
    { dataDir },
  );
  withPeerModules(rosterStub({ memberId: 'box-b', memberKey: identity.memberKey, coordinatorId: 'hub-a' }), () => {
    // The auth wall (lib/auth-context.js pool branch): raw body not yet read ⇒ declared digest trusted.
    const wall = { method: 'POST', url: `${ROSTER_PATH}?v=1`, headers: { ...headers } };
    assert.equal(verifyPeerRequest(wall, { now }).ok, true);

    // The route re-verifies the SAME object WITH the bytes — it must reuse the memo, never replay itself.
    const again = verifyPeerRequest(wall, { rawBody: body, now });
    assert.equal(again.ok, true, `the same request object is not a replay: ${JSON.stringify(again)}`);
    assert.equal(again.provenInstanceId, 'box-b');
    // …and a DIGEST-MISMATCHING body on that same object is still refused by the binding.
    assert.equal(verifyPeerRequest(wall, { rawBody: `${body} `, now }).code, 'peer_digest_mismatch');

    // A DIFFERENT request object replaying the identical headers has no memo ⇒ the nonce cache refuses.
    const replay = { method: 'POST', url: `${ROSTER_PATH}?v=1`, headers: { ...headers } };
    assert.equal(verifyPeerRequest(replay, { rawBody: body, now }).code, 'replay');
  });
});

// The body binding: the ONE reader a PROVEN principal's write routes use. It reads the
// wire bytes and compares their sha-256 with the `content-digest` the signature covered — a mismatch is
// 401 `peer_digest_mismatch`, before any caller-side side effect.
test('readJsonBodyBoundToProof binds the bytes read to the signed content-digest', async () => {
  const { Readable } = require('node:stream');
  const now = Date.now();
  const digestOf = (raw, nonce) => peerIdentity.signRequest(
    { method: 'post', path: ROSTER_PATH, body: raw, keyid: 'box-b', now, nonce }, { dataDir },
  )['content-digest'];
  const reqWith = (raw, digest) => {
    const req = Readable.from([Buffer.from(raw)]);
    req.headers = { 'content-digest': digest };
    return req;
  };

  const honest = JSON.stringify({ version: { revision: 3 }, members: [] });
  const bound = await peerIdentity.readJsonBodyBoundToProof(reqWith(honest, digestOf(honest, 'n-bind-ok')));
  assert.deepEqual(bound, { ok: true, body: { version: { revision: 3 }, members: [] } });

  // The bytes were ALTERED after signing ⇒ the signed digest no longer matches ⇒ 401, never a parse.
  const mismatch = await peerIdentity.readJsonBodyBoundToProof(reqWith(`${honest} `, digestOf(honest, 'n-bind-bad')));
  assert.deepEqual(mismatch, { ok: false, status: 401, code: 'peer_digest_mismatch' });
  // …and a digest that matches but whose body is not JSON keeps the reader's own 400.
  const malformed = await peerIdentity.readJsonBodyBoundToProof(reqWith('{', digestOf('{', 'n-bind-json')));
  assert.deepEqual(malformed, { ok: false, status: 400, code: 'invalid_json' });
  // A body past the bound is 413 — the same code the shared production reader uses.
  const big = 'x'.repeat(64);
  const oversized = await peerIdentity.readJsonBodyBoundToProof(reqWith(big, digestOf(big, 'n-bind-big')), { limitBytes: 8 });
  assert.deepEqual(oversized, { ok: false, status: 413, code: 'request_too_large' });
});

test('isOwnerMachine is the coordinator OR this machine; isPoolCoordinator is ONLY the coordinator', () => {
  const identity = peerIdentity.loadMemberIdentity({ dataDir });
  withPeerModules(rosterStub({ memberId: 'box-b', memberKey: identity.memberKey, coordinatorId: 'hub-a' }), () => {
    peerIdentity._setProbeSelfInstanceIdForTests(() => 'box-b');
    try {
      assert.equal(isOwnerMachine('hub-a'), true);   // the coordinator
      assert.equal(isOwnerMachine('box-b'), true);   // this machine
      assert.equal(isOwnerMachine('box-c'), false);  // a plain member
      assert.equal(isPoolCoordinator('hub-a'), true);
      assert.equal(isPoolCoordinator('box-b'), false);
      assert.equal(isPoolCoordinator(''), false);
    } finally {
      peerIdentity._setProbeSelfInstanceIdForTests(null);
    }
  });
});

// Every outbound
// peer-control request the box sends signs with the member's OWN key, and the signature headers are
// purely ADDITIVE — an OLD receiver authenticates on the pool/env bearer exactly as before, because
// nothing in the pool branch reads `signature*` (it reads only `authorization`,
// `x-ctm-sync-peer`, `x-ctm-forwarded-by`). A two-box dev rig is not required here;
// THIS in-process test is the closest stand-in, and it asserts both halves: the headers are added, and
// they verify against the SAME verifier the inbound wall uses.
test('buildPeerControlHeaders adds RFC 9421 signature headers that verify, beside the unchanged bearer', () => {
  const { buildPeerControlHeaders } = require('../lib/remote-machine-create/parts/02-peer-credential');
  const SELF_ID = 'ctm-wp0-signer-1';
  const saved = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
  try {
    const identity = peerIdentity.loadMemberIdentity({ dataDir });
    assert.ok(identity && identity.memberKey, 'this box mints a member identity in its temp data dir');
    const body = JSON.stringify({ v: 1, members: [] });
    const env = { CTM_SYNC_PEER_TOKEN: 'env-peer-token-wp0' };
    const headers = buildPeerControlHeaders(env, { method: 'POST', path: ROSTER_PATH, body, forceEnv: true, localInstanceId: SELF_ID });
    assert.ok(headers, 'a credential was produced (the env leg)');
    // The earlier receiver's two inputs are byte-for-byte unchanged — an old box still authenticates.
    assert.equal(headers.Authorization, 'Bearer env-peer-token-wp0');
    assert.equal(headers['X-CTM-Forwarded-By'], SELF_ID);
    // …and the three ADDITIVE signature headers ride alongside.
    assert.match(String(headers['content-digest']), /^sha-256=:/);
    assert.match(String(headers['signature-input']), /^peer=/);
    assert.ok(headers.signature, 'the detached signature is present');
    // The receiver verifies them with the SAME verifier the inbound wall uses (keyid → member key).
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    const verdict = peerIdentity.verifyRequest({
      method: 'POST',
      path: ROSTER_PATH,
      headers: lower,
      body,
      keyFor: (keyid) => (keyid === SELF_ID ? identity.memberKey : null),
      now: Date.now(),
    });
    assert.equal(verdict.ok, true, `the receiver verifies the outbound signature: ${JSON.stringify(verdict)}`);
  } finally {
    if (saved === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = saved;
  }
});

// The sender signs with EXACTLY the id it claims in `X-CTM-Sync-Peer`. A box whose
// local/minted instance id differs from its env id (`CTM_INSTANCE_ID`) claims the ENV id, so the
// signature keyid must be that same id — the receiver's `peerInstanceId === provenInstanceId` rule,
// never the raw header, would otherwise refuse the sender's own honest call with 401 peer_id_mismatch.
test('the signature keyid is the claimed X-CTM-Sync-Peer id even when the local and env ids differ', () => {
  const { buildPeerControlHeaders } = require('../lib/remote-machine-create/parts/02-peer-credential');
  const saved = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
  try {
    const identity = peerIdentity.loadMemberIdentity({ dataDir });
    const body = JSON.stringify({ v: 1, members: [] });
    const env = { CTM_SYNC_PEER_TOKEN: 'env-peer-token-wp0b', CTM_INSTANCE_ID: 'ctm-env-id' };
    const headers = buildPeerControlHeaders(env, {
      method: 'POST', path: ROSTER_PATH, body, forceEnv: true, localInstanceId: 'ctm-minted-id',
    });
    const claimed = headers['X-CTM-Sync-Peer'];
    assert.equal(claimed, 'ctm-env-id');
    assert.equal(headers['X-CTM-Forwarded-By'], 'ctm-minted-id');
    assert.match(String(headers['signature-input']), /keyid="ctm-env-id"/);
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    const verdict = peerIdentity.verifyRequest({
      method: 'POST',
      path: ROSTER_PATH,
      headers: lower,
      body,
      keyFor: (keyid) => (keyid === claimed ? identity.memberKey : null),
      now: Date.now(),
    });
    assert.equal(verdict.ok, true, `keyid === the claimed id, so the receiver proves it: ${JSON.stringify(verdict)}`);
  } finally {
    if (saved === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = saved;
  }
});

// --- Every outbound pool-bearer sender PROVES itself to the receiver --------------------------------
// The fleet's outbound peer-control requests are built by ONE function (`buildPeerControlHeaders`,
// lib/remote-machine-create/parts/02-peer-credential.js) and transported by ONE seam
// (lib/peer-transport.js `peerFetch`). A later change moved the signer to the seam
// (`signPeerDialInit`, invoked by `peerFetch`) and to the builder's own description arm
// (`_signedPeerHeaders`, invoked when the caller passes `method`/`path`/`body`), plus a direct
// `signOutboundPeerHeaders` for a caller that holds the request itself (lib/api/reach.js). The three
// tests below pin the CONTRACT: the receiver proves the SENDER's id from the
// signature alone, for each class of outbound peer-control request, and a new send path may not be
// added without either riding the seam or being recorded here.

/** lowercase a header object the way Node lower-cases an incoming request's header names. */
function lowerCaseHeaders(headers) {
  return Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
}

test('signOutboundPeerHeaders signs every outbound peer-control credential class, and the receiver proves the sender id', () => {
  const identity = peerIdentity.loadMemberIdentity({ dataDir });
  const body = JSON.stringify({ v: 1, members: [] });
  const SENDER = 'ctm-sender-1';
  const now = Date.now();
  // One case per class of outbound peer-control request the fleet actually sends. In every case the
  // signature's keyid is the SENDER's own id, so the receiver's proven-vs-claimed check cannot refuse.
  const cases = [
    { name: 'pool bearer alone, explicit keyid', headers: { authorization: 'Bearer ctmpool1_abc.def' }, keyid: SENDER },
    { name: 'claimed X-CTM-Sync-Peer, no bearer', headers: { 'x-ctm-sync-peer': SENDER } },
    { name: 'pool bearer + matching claim', headers: { authorization: 'Bearer ctmpool1_x', 'x-ctm-sync-peer': SENDER } },
    { name: 'pool bearer + X-CTM-Forwarded-By fallback', headers: { authorization: 'Bearer ctmpool1_x', 'x-ctm-forwarded-by': SENDER } },
  ];
  withPeerModules(rosterStub({ memberId: SENDER, memberKey: identity.memberKey, coordinatorId: 'hub-a' }), () => {
    for (const c of cases) {
      const input = { ...c.headers };
      const result = peerIdentity.signOutboundPeerHeaders({ method: 'POST', path: ROSTER_PATH, body, headers: input, keyid: c.keyid }, { dataDir });
      assert.equal(result.signed, true, `${c.name}: signed`);
      assert.equal(result.keyid, SENDER, `${c.name}: signed under the sender's own id`);
      assert.deepEqual(input, c.headers, `${c.name}: the caller's header object is never mutated`);
      const verdict = verifyPeerRequest({ method: 'POST', url: `${ROSTER_PATH}?v=1`, headers: lowerCaseHeaders(result.headers) }, { rawBody: body, now });
      assert.equal(verdict.ok, true, `${c.name}: the receiver proves it (${JSON.stringify(verdict)})`);
      assert.equal(verdict.proven, true, c.name);
      assert.equal(verdict.provenInstanceId, SENDER, c.name);
    }
  });
});

test('signOutboundPeerHeaders leaves a request it must not sign byte-for-byte', () => {
  const site = (headers, over = {}) => peerIdentity.signOutboundPeerHeaders(
    { method: 'POST', path: ROSTER_PATH, body: '{}', headers, ...over }, { dataDir },
  );
  // No pool bearer and no claim ⇒ not a peer-control request ⇒ the SAME object comes back.
  const lan = { authorization: 'Bearer env-legacy-token' };
  const lanResult = site(lan);
  assert.equal(lanResult.signed, false);
  assert.equal(lanResult.reason, 'no_peer_credential');
  assert.equal(lanResult.headers, lan, 'an uncredentialed dial is untouched, byte-for-byte');
  // Already signed ⇒ never double-signed.
  const pre = { authorization: 'Bearer ctmpool1_x', 'x-ctm-sync-peer': 'box-b', 'signature-input': 'peer=(...)', signature: 'x' };
  assert.equal(site(pre).reason, 'already_signed');
  assert.equal(site(pre).headers, pre);
  // A credential with no derivable keyid is left unsigned rather than signed under an unresolvable id.
  assert.equal(site({ authorization: 'Bearer ctmpool1_x' }).reason, 'no_keyid');
  // A stream body's exact bytes do not exist yet ⇒ never signed over a lie.
  const stream = require('node:stream').Readable.from(['x']);
  assert.equal(site({ authorization: 'Bearer ctmpool1_x', 'x-ctm-sync-peer': 'box-b' }, { body: stream }).reason, 'unstreamable_body');
  // A body-less GET is signed over the empty body (the same as every other empty-body dial).
  const get = peerIdentity.signOutboundPeerHeaders({ method: 'GET', path: ROSTER_PATH, headers: { authorization: 'Bearer ctmpool1_x', 'x-ctm-sync-peer': 'box-b' } }, { dataDir });
  assert.equal(get.signed, true);
  assert.equal(peerIdentity.contentDigestMatches(get.headers['content-digest'], ''), true);
});

test('the shared transport dial (lib/peer-transport.js peerFetch) signs a pool-bearer dial so the receiver proves it', async () => {
  const { peerFetch } = require('../lib/peer-transport');
  const identity = peerIdentity.loadMemberIdentity({ dataDir });
  const body = JSON.stringify({ v: 1, members: [] });
  const SENDER = 'ctm-seam-sender';
  const url = 'http://peer.example.test:3456/api/pool/roster';
  // A non-LAN host: `peerFetch` hands the dial to the injected fetch, which captures the bytes the wire
  // would carry. `CTM_DATA_DIR` is what production `peerFetch` resolves the member identity from.
  const saved = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
  try {
    let captured = null;
    const stubFetch = (u, init) => { captured = { url: u, init }; return Promise.resolve({ ok: true, status: 200 }); };
    const init = { method: 'POST', headers: { authorization: 'Bearer ctmpool1_abc', 'x-ctm-sync-peer': SENDER }, body };
    const res = await peerFetch(url, init, { fetchImpl: stubFetch });
    assert.equal(res.status, 200, 'the seam still hands the dial to the transport');
    assert.ok(captured && captured.init.headers && captured.init.headers.signature, 'the seam added the signature headers');
    assert.equal(init.headers.signature, undefined, 'the caller init object is never mutated');
    withPeerModules(rosterStub({ memberId: SENDER, memberKey: identity.memberKey, coordinatorId: 'hub-a' }), () => {
      // The verifier keys on the request LINE's path (query stripped), which is exactly what the seam
      // signed (`@path` = the url's pathname) — so the receiver proves the dial the wire would carry.
      const verdict = verifyPeerRequest({ method: 'POST', url: '/api/pool/roster', headers: lowerCaseHeaders(captured.init.headers) }, { rawBody: body, now: Date.now() });
      assert.equal(verdict.ok, true, `the receiver proves the seam-signed dial (${JSON.stringify(verdict)})`);
      assert.equal(verdict.provenInstanceId, SENDER);
    });
    // An uncredentialed dial is handed over untouched (the SAME object) — a plain LAN fetch is not a
    // peer-control request and must not grow a signature.
    const plain = { method: 'GET', headers: { authorization: 'Bearer device-abc' } };
    captured = null;
    await peerFetch(url, plain, { fetchImpl: stubFetch });
    assert.equal(captured.init, plain, 'an uncredentialed dial is byte-for-byte unchanged');
  } finally {
    if (saved === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = saved;
  }
});

// GUARD: a NEW outbound pool-bearer send path may not be added silently. The
// canonical peer-control credential builder is `buildPeerControlHeaders`
// (lib/remote-machine-create/parts/02-peer-credential.js). This test scans the TEXT of lib/ for every
// call site of it and fails unless the file is listed below — so a new sender either rides the signing
// seam (lib/peer-transport.js `peerFetch` -> `signPeerDialInit`, which signs whenever the outgoing
// headers carry the pool bearer or `X-CTM-Sync-Peer`; lib/remote-machine-proxy.js, lib/peer-row-fetch.js
// and lib/population-directory.js all dial through it) or is recorded here with the reason it does not.
// The list is exact in BOTH directions: a deleted site also fails (the entry must be removed with it).
const PEER_CONTROL_SEND_SITES = Object.freeze([
  // how:
  //   'seam'      — the dials that carry these headers ride lib/peer-transport.js `peerFetch`.
  //   'signed'    — the site passes the request description (method/path/body) to the builder.
  //   'delegates:<spec>' — the dial is delegated to <spec>, which rides the seam.
  //   'unsigned:<reason>' — a genuine bypasser, recorded for a later pass (never silent).
  { file: 'lib/api/hub-bridge-demand.js', how: 'seam' },
  { file: 'lib/api/hub-bridge-peer.js', how: 'seam' }, // the peer-route lookup rides peer-row-fetch; the manifest GET is a peerControl read
  { file: 'lib/api/machine-directory-pairing.js', how: 'seam' },
  { file: 'lib/api/machine-pool/parts/01-refuse-non.js', how: 'signed' }, // the roster push describes {method,path,body}; split layout keeps the body here
  { file: 'lib/api/machines/parts/01-self-hub.js', how: 'seam' },
  { file: 'lib/api/machines/parts/02-handle-machine.js', how: 'delegates:selfHub._fetchJson' },
  { file: 'lib/api/population-directory.js', how: 'seam' },
  { file: 'lib/api/reach.js', how: 'signed' }, // signOutboundPeerHeaders at the attach site
  { file: 'lib/desktop-pairing.js', how: 'signed' }, // coordinatorPost describes {method,path,body}
  { file: 'lib/hub-bridge-demand.js', how: 'seam' },
  { file: 'lib/machine-host-history.js', how: 'delegates:remote-machine-proxy' },
  { file: 'lib/memory-sync-verify.js', how: 'seam' },
  { file: 'lib/peer-stream-forward.js', how: 'unsigned:duplex-stream-body-is-not-hashable' },
  { file: 'lib/population-readthrough.js', how: 'seam' },
]);

test('guard: every lib/ peer-control credential site rides the signing seam or is recorded', () => {
  const root = path.join(__dirname, '..');
  const DEFINITION = 'lib/remote-machine-create/parts/02-peer-credential.js';
  const discovered = new Set();
  for (const dir of ['lib']) {
    const walk = (abs) => {
      for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
        const full = path.join(abs, entry.name);
        if (entry.isDirectory()) { walk(full); continue; }
        if (!entry.name.endsWith('.js')) continue;
        const rel = path.relative(root, full).split(path.sep).join('/');
        if (rel === DEFINITION) continue; // the builder itself, not a caller
        if (/buildPeerControlHeaders\s*\(/.test(fs.readFileSync(full, 'utf8'))) discovered.add(rel);
      }
    };
    walk(path.join(root, dir));
  }
  const recorded = new Set(PEER_CONTROL_SEND_SITES.map((entry) => entry.file));
  const unrecorded = [...discovered].filter((file) => !recorded.has(file)).sort();
  const stale = [...recorded].filter((file) => !discovered.has(file)).sort();
  assert.deepEqual(unrecorded, [], `a new peer-control credential site must ride the seam or be recorded: ${unrecorded.join(', ')}`);
  assert.deepEqual(stale, [], `a recorded site that no longer exists must be removed: ${stale.join(', ')}`);
  // Every recorded entry states HOW it is covered, so the list can never become a silent dump.
  for (const entry of PEER_CONTROL_SEND_SITES) {
    assert.match(entry.how, /^(seam|signed|delegates:.+|unsigned:.+)$/, `${entry.file}: ${entry.how}`);
  }
});


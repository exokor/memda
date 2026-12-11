'use strict';
const S = require('../state');
const psha256 = require('../parts/01-sha256');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const CAPABILITIES_PATH = '/api/agent-bundles/capabilities';



// lib/agent-bundle/push.js — the hub's push of a bundle to one box.
//
// Every test here drives the REAL module with an injected `fetchImpl` that records the exact requests
// the box would receive, and an injected `build` (so the hub's own filesystem is never read). That is
// what makes the wire contract assertable: the missing check, the blob PUTs (and their concurrency),
// the manifest body's three fields, and the one 409 retry.
//
//   first push        -> POST missing, PUT exactly the missing blobs, PUT the manifest
//   re-push           -> the box's own `/missing` answer is the authority
//   (in process)-> a tree this process already delivered costs one small round trip
//   409               -> retried ONCE after re-uploading what the box named, then reported
//   budget -> bounds the CALLER'S WAIT only; the push runs on to the ceiling
//   ceiling -> the only thing that aborts the push's AbortController
//   single flight     -> one push per box at a time; a second caller joins it
//   timings -> every result says which phase cost what
//   every failure code -> agent_bundle_build_failed / _push_timeout / _push_http_<n> / _push_network
//
// Every push
// now OPENS with `GET /api/agent-bundles/capabilities`, and the answer decides whether the hub builds a
// `projects/` layer at all. The tests below describe the rest of the exchange (`afterCapabilities`),
// and `fakeFetch` answers the probe with a 404 unless a test says otherwise — a legacy box, by default.
//
// No process.env is written at module scope; every temp path is under a mkdtemp'd root.
{ const __split_t = require('node:test'); S.test = __split_t.test; S.before = __split_t.before; S.after = __split_t.after; S.beforeEach = __split_t.beforeEach; S.afterEach = __split_t.afterEach; }






S.push = require('../../../lib/agent-bundle/push');
{ const __split_t = require('../../../lib/agent-bundle/build'); S.computeTreeHash = __split_t.computeTreeHash; }

S.MACHINE = Object.freeze({ instanceId: 'box-1', url: 'http://127.0.0.1:9999/' });
S.HEADERS = Object.freeze({ Authorization: 'Bearer super-secret-token', 'X-CTM-Sync-Peer': 'hub-1' });

S.tmpRoot = '';

S.before(() => {
  S.tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-bundle-push-'));
});

S.after(() => {
  try {
    fs.rmSync(S.tmpRoot, { recursive: true, force: true });
  } catch {
    /* expected: best-effort temp cleanup */
  }
});

S.beforeEach(() => {
  S.push._resetPushCacheForTests();
});

// A push may outlive its caller. The reset ABORTS every in-flight controller and clears the
// map, so a test that leaves a push running (a fetch that never settles) cannot leak into the next one.
S.afterEach(() => {
  S.push._resetPushCacheForTests();
});

/** The capability feature-detect every push now opens with. */


S.test('the first push asks what is missing, uploads exactly those blobs, then PUTs a 3-field manifest', async () => {
  const bundle = psha256.fakeBundle([
    { path: 'claude/.claude/skills/alpha/SKILL.md' },
    { path: 'claude/.claude/skills/beta/run.sh' },
    { path: 'plugins/plug/index.js' },
  ]);
  const hexes = [...bundle.blobsByHash.keys()];
  const fetchImpl = psha256.fakeFetch((request) => {
    if (request.path === '/api/agent-bundles/missing') return { status: 200, body: { missing: [...hexes, hexes[0]] } };
    if (request.path.startsWith('/api/agent-bundles/blobs')) return { status: 201, body: { stored: true } };
    return { status: 201, body: { treeHash: bundle.treeHash, materialized: true } };
  });

  const result = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl, peerHeaders: S.HEADERS, targetPlatform: 'linux', build: async () => bundle, budgetMs: 5000,
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.treeHash, bundle.treeHash);
  assert.equal(result.uploadedBlobs, hexes.length);
  assert.equal(result.sentCount, bundle.items.length, 'sentCount is the accepted item count');
  assert.deepEqual(result.heldBack, bundle.heldBack);

  // Order + shape: the O(1) presence probe, then the missing check,
  // then ONE batch POST carrying every blob, then the manifest — never one request per blob.
  assert.equal(fetchImpl.requests[0].path, CAPABILITIES_PATH, 'the capability probe comes first');
  const exchange = psha256.afterCapabilities(fetchImpl);
  assert.equal(exchange[0].path, psha256.haveTreePath(bundle.treeHash));
  assert.equal(exchange[0].method, 'GET');
  assert.equal(exchange[1].path, '/api/agent-bundles/missing');
  assert.equal(exchange[1].method, 'POST');
  const missingBody = psha256.manifestBodyOf(exchange[1]);
  assert.deepEqual([...missingBody.blobs].sort(), [...hexes].sort(), 'every entry hash is asked about, deduped');
  assert.equal(missingBody.blobs.length, hexes.length, 'a duplicate hash is not asked about twice');
  assert.equal(new URL(S.MACHINE.url).origin, new URL(exchange[1].url).origin, 'the machine url is the base');

  const batchRequests = fetchImpl.requests.filter((request) => request.path === '/api/agent-bundles/blobs');
  assert.equal(batchRequests.length, 1, 'a small bundle crosses in a single batch request');
  const batch = batchRequests[0];
  assert.equal(batch.method, 'POST');
  assert.equal(batch.headers.Authorization, 'Bearer super-secret-token', 'every leg carries the peer bearer');
  assert.equal(batch.headers['X-CTM-Sync-Peer'], 'hub-1');
  const batchBody = psha256.manifestBodyOf(batch);
  assert.deepEqual(
    batchBody.blobs.map((item) => item.hash).sort(),
    [...hexes].sort(),
    'exactly the missing hashes, by hash',
  );
  for (const item of batchBody.blobs) {
    const entry = bundle.entries.find((candidate) => candidate.sha256 === item.hash);
    assert.equal(
      Buffer.from(item.data, 'base64').length,
      entry.size,
      `${item.hash} carries its raw bytes as base64`,
    );
  }

  const manifest = fetchImpl.requests[fetchImpl.requests.length - 1];
  assert.equal(manifest.method, 'PUT');
  assert.equal(manifest.path, `/api/agent-bundles/manifests/${encodeURIComponent(bundle.treeHash)}`);
  const body = psha256.manifestBodyOf(manifest);
  assert.deepEqual(Object.keys(body).sort(), ['entries', 'schema', 'treeHash'], 'ONLY the manifest’s three fields cross');
  assert.equal(body.schema, 1);
  assert.equal(body.treeHash, bundle.treeHash);
  assert.deepEqual(body.entries, bundle.entries);
});

S.test('a box that already holds every blob gets no blob PUT (the /missing answer is the authority)', async () => {
  const bundle = psha256.fakeBundle([{ path: 'claude/.claude/skills/alpha/SKILL.md' }]);
  const fetchImpl = psha256.fakeFetch((request) => {
    if (request.path === '/api/agent-bundles/missing') return { status: 200, body: { missing: [] } };
    return { status: 201, body: { materialized: true } };
  });
  const result = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl, peerHeaders: S.HEADERS, targetPlatform: 'darwin', build: async () => bundle,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.uploadedBlobs, 0);
  assert.equal(result.uploadedBytes, 0);
  assert.deepEqual(psha256.afterCapabilities(fetchImpl).map((request) => request.path), [
    psha256.haveTreePath(bundle.treeHash),
    '/api/agent-bundles/missing',
    `/api/agent-bundles/manifests/${encodeURIComponent(bundle.treeHash)}`,
  ]);
});

S.test('(in process): a second push of the same tree uploads 0 blobs and sends no manifest', async () => {
  const bundle = psha256.fakeBundle([
    { path: 'claude/.claude/skills/alpha/SKILL.md' },
    { path: 'plugins/plug/index.js' },
  ]);
  const hexes = [...bundle.blobsByHash.keys()];
  const first = psha256.fakeFetch((request) => {
    if (request.path === '/api/agent-bundles/missing') return { status: 200, body: { missing: hexes } };
    if (request.path.startsWith('/api/agent-bundles/blobs')) return { status: 201, body: { stored: true } };
    return { status: 201, body: { materialized: true } };
  });
  const options = { peerHeaders: S.HEADERS, targetPlatform: 'linux', build: async () => bundle };
  const one = await S.push.pushBundleToBox(S.MACHINE, { ...options, fetchImpl: first });
  assert.equal(one.ok, true);
  assert.equal(one.uploadedBlobs, hexes.length);

  const second = psha256.fakeFetch((request) => {
    if (request.path === '/api/agent-bundles/missing') return { status: 200, body: { missing: [] } };
    return { status: 200, body: { materialized: false } };
  });
  const two = await S.push.pushBundleToBox(S.MACHINE, { ...options, fetchImpl: second });
  assert.equal(two.ok, true, JSON.stringify(two));
  assert.equal(two.uploadedBlobs, 0);
  assert.equal(two.uploadedBytes, 0);
  assert.deepEqual(
    psha256.afterCapabilities(second).map((request) => request.path),
    [psha256.haveTreePath(bundle.treeHash), '/api/agent-bundles/missing'],
    'the second create costs the O(1) presence probe plus one small round trip',
  );
  // The probe is per PROCESS and per BOX, so the first push asked once and this second push
  // asked not at all — the cached answer is what keeps a re-push cheap.
  assert.equal(first.capabilityRequests().length, 1, 'the first push asks the box what it accepts');
  assert.equal(second.capabilityRequests().length, 0, 'the same box is never asked twice');

  // A DIFFERENT box has its own cache entry: it is still asked and still receives the manifest.
  const otherBox = psha256.fakeFetch((request) => {
    if (request.path === '/api/agent-bundles/missing') return { status: 200, body: { missing: [] } };
    return { status: 201, body: { materialized: true } };
  });
  const other = await S.push.pushBundleToBox({ instanceId: 'box-2', url: S.MACHINE.url }, { ...options, fetchImpl: otherBox });
  assert.equal(other.ok, true);
  assert.equal(psha256.afterCapabilities(otherBox).length, 3, 'a different box is pushed to in full');
  assert.equal(otherBox.capabilityRequests().length, 1, 'and asked about its own capabilities exactly once');
});

S.test('the cache never hides a garbage-collected tree: non-empty /missing re-uploads and re-PUTs', async () => {
  const bundle = psha256.fakeBundle([{ path: 'claude/.claude/skills/alpha/SKILL.md' }]);
  const hex = [...bundle.blobsByHash.keys()][0];
  const options = { peerHeaders: S.HEADERS, targetPlatform: 'linux', build: async () => bundle };
  const first = psha256.fakeFetch((request) => {
    if (request.path === '/api/agent-bundles/missing') return { status: 200, body: { missing: [hex] } };
    if (request.path.startsWith('/api/agent-bundles/blobs')) return { status: 201, body: { stored: true } };
    return { status: 201, body: { materialized: true } };
  });
  assert.equal((await S.push.pushBundleToBox(S.MACHINE, { ...options, fetchImpl: first })).ok, true);

  // The sweep dropped the tree/blob on the box: the check says so, and the whole push runs again.
  const second = psha256.fakeFetch((request) => {
    if (request.path === '/api/agent-bundles/missing') return { status: 200, body: { missing: [hex] } };
    if (request.path.startsWith('/api/agent-bundles/blobs')) return { status: 201, body: { stored: true } };
    return { status: 201, body: { materialized: true } };
  });
  const retry = await S.push.pushBundleToBox(S.MACHINE, { ...options, fetchImpl: second });
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(retry.uploadedBlobs, 1);
  assert.deepEqual(psha256.afterCapabilities(second).map((request) => request.path.split('/')[3]), ['have-tree', 'missing', 'blobs', 'manifests']);
});

S.test('a 409 on the manifest is retried ONCE after re-uploading exactly what the box names', async () => {
  const bundle = psha256.fakeBundle([{ path: 'claude/.claude/skills/alpha/SKILL.md' }]);
  const hex = [...bundle.blobsByHash.keys()][0];
  let missingChecks = 0;
  let manifestPuts = 0;
  const fetchImpl = psha256.fakeFetch((request) => {
    // The probe answers "not here" (the manifest is what this test is about), so the push
    // takes today's path and `manifestPuts` below keeps counting manifest PUTs only.
    if (request.path.startsWith('/api/agent-bundles/have-tree/')) return { status: 200, body: { present: false } };
    if (request.path === '/api/agent-bundles/missing') {
      missingChecks += 1;
      // First check: the box thinks it has everything. After the 409 it names the blob it wants.
      return { status: 200, body: { missing: missingChecks === 1 ? [] : [hex] } };
    }
    if (request.path.startsWith('/api/agent-bundles/blobs')) return { status: 201, body: { stored: true } };
    manifestPuts += 1;
    return manifestPuts === 1
      ? { status: 409, body: { code: 'agent_bundle_blobs_missing', missing: [hex] } }
      : { status: 201, body: { materialized: true } };
  });

  const result = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl, peerHeaders: S.HEADERS, targetPlatform: 'linux', build: async () => bundle,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.uploadedBlobs, 1, 'the retry counts the blob it uploaded');
  assert.equal(manifestPuts, 2, 'exactly one retry');
  assert.equal(missingChecks, 2);
  const paths = psha256.afterCapabilities(fetchImpl).map((request) => request.path.split('/')[3]);
  assert.deepEqual(paths, ['have-tree', 'missing', 'manifests', 'missing', 'blobs', 'manifests'], 'the retry re-asks, re-uploads, then re-PUTs');
});

S.test('a manifest still refused 409 on the retry is reported as agent_bundle_push_http_409', async () => {
  const bundle = psha256.fakeBundle([{ path: 'plugins/plug/index.js' }]);
  const fetchImpl = psha256.fakeFetch((request) => {
    if (request.path === '/api/agent-bundles/missing') return { status: 200, body: { missing: [] } };
    return { status: 409, body: { code: 'agent_bundle_blobs_missing', missing: [] } };
  });
  const result = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl, peerHeaders: S.HEADERS, targetPlatform: 'linux', build: async () => bundle,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'agent_bundle_push_http_409');
});

S.test('a fetch that never resolves is bounded by budgetMs (agent_bundle_push_timeout)', async () => {
  const bundle = psha256.fakeBundle([{ path: 'plugins/plug/index.js' }]);
  // The fetch never settles and ignores its signal: only the budget can end this push, so the test
  // finishing at all (inside the file's hang guard) is the bound, and the code names why.
  const result = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl: () => new Promise(() => {}),
    peerHeaders: S.HEADERS,
    targetPlatform: 'linux',
    build: async () => bundle,
    budgetMs: 40,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'agent_bundle_push_timeout');
});

S.test('a slow box is aborted on the deadline even mid-upload', async () => {
  const bundle = psha256.fakeBundle([{ path: 'plugins/plug/index.js' }]);
  const result = await S.push.pushBundleToBox(S.MACHINE, {
    // A box that is slow but honours cancellation: its answer only ever comes back as the abort, so
    // the push ends exactly when the budget aborts the request in flight.
    fetchImpl: (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    }),
    peerHeaders: S.HEADERS,
    targetPlatform: 'linux',
    build: async () => bundle,
    budgetMs: 30,
  });
  assert.equal(result.code, 'agent_bundle_push_timeout');
});

S.test('a non-2xx answer is reported as agent_bundle_push_http_<status>', async () => {
  const bundle = psha256.fakeBundle([{ path: 'claude/.claude/skills/alpha/SKILL.md' }]);
  const hex = [...bundle.blobsByHash.keys()][0];

  const onMissing = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl: psha256.fakeFetch(() => ({ status: 403, body: { code: 'agent_bundle_peer_unidentified' } })),
    peerHeaders: S.HEADERS,
    targetPlatform: 'linux',
    build: async () => bundle,
  });
  assert.deepEqual({ ok: onMissing.ok, code: onMissing.code }, { ok: false, code: 'agent_bundle_push_http_403' });

  const onBlob = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl: psha256.fakeFetch((request) => {
      if (request.path === '/api/agent-bundles/missing') return { status: 200, body: { missing: [hex] } };
      return { status: 413, body: {} };
    }),
    peerHeaders: S.HEADERS,
    targetPlatform: 'linux',
    build: async () => bundle,
  });
  assert.equal(onBlob.code, 'agent_bundle_push_http_413', 'the box’s size cap is a push failure, never a create failure');

  const onManifest = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl: psha256.fakeFetch((request) => (request.path === '/api/agent-bundles/missing'
      ? { status: 200, body: { missing: [] } }
      : { status: 500, body: {} })),
    peerHeaders: S.HEADERS,
    targetPlatform: 'linux',
    build: async () => bundle,
  });
  assert.equal(onManifest.code, 'agent_bundle_push_http_500');
});

S.test('a 403 on the missing check keeps the box’s own code as boxCode (code is unchanged)', async () => {
  const bundle = psha256.fakeBundle([{ path: 'claude/.claude/skills/alpha/SKILL.md' }]);
  const fetchImpl = psha256.fakeFetch(() => ({ status: 403, body: { code: 'agent_bundle_peer_unidentified' } }));

  const result = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl, peerHeaders: S.HEADERS, targetPlatform: 'linux', build: async () => bundle,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'agent_bundle_push_http_403', 'code keeps its http_<status> form');
  assert.equal(result.boxCode, 'agent_bundle_peer_unidentified', 'the box said why');
  assert.equal(typeof result.detail, 'string');
  // Two requests: the presence probe (this box has no such route, or refuses it too — either way the
  // push falls through) and then the missing check the refusal belongs to. The capability probe that
  // opens every push is not one of them: it is not part of this exchange and never fails a push.
  assert.deepEqual(psha256.afterCapabilities(fetchImpl).map((request) => request.path), [psha256.haveTreePath(bundle.treeHash), '/api/agent-bundles/missing'], 'the refusal ends the push at the missing check');
});

S.test('the blob PUT leg keeps a 422 box code, and the manifest PUT leg keeps a 409 one', async () => {
  const bundle = psha256.fakeBundle([{ path: 'claude/.claude/skills/alpha/SKILL.md' }]);
  const hex = [...bundle.blobsByHash.keys()][0];

  const onBlob = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl: psha256.fakeFetch((request) => (request.path === '/api/agent-bundles/missing'
      ? { status: 200, body: { missing: [hex] } }
      : { status: 422, body: { code: 'agent_bundle_blob_hash_mismatch' } })),
    peerHeaders: S.HEADERS,
    targetPlatform: 'linux',
    build: async () => bundle,
  });
  assert.equal(onBlob.code, 'agent_bundle_push_http_422');
  assert.equal(onBlob.boxCode, 'agent_bundle_blob_hash_mismatch');

  const onManifest = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl: psha256.fakeFetch((request) => (request.path === '/api/agent-bundles/missing'
      ? { status: 200, body: { missing: [] } }
      : { status: 409, body: { code: 'agent_bundle_blobs_missing', missing: [] } })),
    peerHeaders: S.HEADERS,
    targetPlatform: 'linux',
    build: async () => bundle,
  });
  assert.equal(onManifest.code, 'agent_bundle_push_http_409', 'the retry is still reported by status');
  assert.equal(onManifest.boxCode, 'agent_bundle_blobs_missing', 'the box’s reason rides the 409');
});

S.test('a malformed or missing box code leaves NO boxCode key and never changes code', async () => {
  const bundle = psha256.fakeBundle([{ path: 'plugins/plug/index.js' }]);
  const pushWith = (reply) => S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl: psha256.fakeFetch(() => reply),
    peerHeaders: S.HEADERS,
    targetPlatform: 'linux',
    build: async () => bundle,
  });

  for (const body of [{ code: '../etc' }, { code: 'X' }, {}, { code: 42 }, { code: null }]) {
    const result = await pushWith({ status: 403, body });
    assert.equal(result.code, 'agent_bundle_push_http_403', `code for ${JSON.stringify(body)}`);
    assert.ok(!psha256.hasOwn(result, 'boxCode'), `boxCode must be absent for ${JSON.stringify(body)}`);
  }

  // A body that is not JSON at all: `_readJson` swallows the parse failure, and the push still
  // reports by status.
  const nonJson = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl: async () => ({
      status: 403,
      json: async () => { throw new SyntaxError('Unexpected token < in JSON at position 0'); },
    }),
    peerHeaders: S.HEADERS,
    targetPlatform: 'linux',
    build: async () => bundle,
  });
  assert.equal(nonJson.code, 'agent_bundle_push_http_403');
  assert.ok(!psha256.hasOwn(nonJson, 'boxCode'), 'a non-JSON refusal names no code');
});

S.test('a transport failure is agent_bundle_push_network, and the detail never carries the bearer', async () => {
  const bundle = psha256.fakeBundle([{ path: 'claude/.claude/skills/alpha/SKILL.md' }]);
  const result = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl: async () => {
      // The worst case: a transport error whose message has the credential baked in.
      throw new Error(`connect ECONNREFUSED while sending Authorization: Bearer ${S.HEADERS.Authorization.split(' ')[1]}`);
    },
    peerHeaders: S.HEADERS,
    targetPlatform: 'linux',
    build: async () => bundle,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'agent_bundle_push_network');
  assert.ok(!result.detail.includes('super-secret-token'), `detail leaks the bearer: ${result.detail}`);
  assert.ok(result.detail.includes('bearer <redacted>'), `detail should name the redaction: ${result.detail}`);
  assert.ok(result.detail.length <= 200, 'detail is bounded');
});

S.test('a build failure (throw, or an unusable bundle) is agent_bundle_build_failed and dials nothing but the probe', async () => {
  const fetchImpl = psha256.fakeFetch(() => ({ status: 200, body: { missing: [] } }));
  const threw = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl, peerHeaders: S.HEADERS, targetPlatform: 'linux', build: async () => { throw new Error('no skills readable'); },
  });
  assert.equal(threw.code, 'agent_bundle_build_failed');
  assert.ok(!threw.detail.includes('super-secret-token'));

  for (const bad of [null, {}, { treeHash: 'sha256:zz', entries: [], blobsByHash: new Map() }]) {
    const result = await S.push.pushBundleToBox(S.MACHINE, {
      fetchImpl, peerHeaders: S.HEADERS, targetPlatform: 'linux', build: async () => bad,
    });
    assert.equal(result.code, 'agent_bundle_build_failed', `unusable bundle ${JSON.stringify(bad)}`);
  }
  // The capability probe precedes the build (that is what decides `includeProjects`), so it is the
  // one request a failed build costs. Nothing about the push itself leaves this hub.
  assert.deepEqual(
    fetchImpl.requests.map((request) => request.path),
    [CAPABILITIES_PATH],
    'the probe is the only thing that was dialled',
  );
  assert.equal(psha256.afterCapabilities(fetchImpl).length, 0, 'no missing check, no blob, no manifest');
});

S.test('a blob the builder named but that cannot be read fails the push, not the session', async () => {
  const bundle = psha256.fakeBundle([{ path: 'plugins/plug/index.js' }]);
  const hex = [...bundle.blobsByHash.keys()][0];
  bundle.blobsByHash.set(hex, path.join(S.tmpRoot, 'does-not-exist'));
  const fetchImpl = psha256.fakeFetch((request) => (request.path === '/api/agent-bundles/missing'
    ? { status: 200, body: { missing: [hex] } }
    : { status: 201, body: {} }));
  const result = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl, peerHeaders: S.HEADERS, targetPlatform: 'linux', build: async () => bundle,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'agent_bundle_build_failed');
});

S.test('no peer credential is a configuration failure and nothing is dialled', async () => {
  const fetchImpl = psha256.fakeFetch(() => ({ status: 200, body: { missing: [] } }));
  const result = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl, peerHeaders: null, targetPlatform: 'linux', build: async () => psha256.fakeBundle([]),
  });
  assert.deepEqual({ ok: result.ok, code: result.code }, { ok: false, code: 'agent_bundle_push_no_credential' });
  assert.equal(fetchImpl.requests.length, 0);
});

S.test('a machine with no url is a network failure, never a throw', async () => {
  const result = await S.push.pushBundleToBox({ instanceId: 'box-1', url: '' }, {
    fetchImpl: psha256.fakeFetch(() => ({ status: 200, body: { missing: [] } })),
    peerHeaders: S.HEADERS,
    targetPlatform: 'linux',
    build: async () => psha256.fakeBundle([]),
  });
  assert.deepEqual({ ok: result.ok, code: result.code }, { ok: false, code: 'agent_bundle_push_network' });
});

S.test('a 600-blob bundle uploads in ONE batch request (4 requests total, not 600)', async () => {
  const files = Array.from({ length: 600 }, (_, index) => ({ path: `claude/.claude/skills/s${index}/SKILL.md` }));
  const bundle = psha256.fakeBundle(files);
  const hexes = [...bundle.blobsByHash.keys()];
  assert.equal(hexes.length, 600, 'the fixture makes 600 distinct blobs');
  const rawSum = [...bundle.blobsByHash.values()].reduce((total, source) => total + fs.statSync(source).size, 0);

  const fetchImpl = psha256.fakeFetch((request) => {
    if (request.path === '/api/agent-bundles/missing') return { status: 200, body: { missing: hexes } };
    if (request.path === '/api/agent-bundles/blobs') return { status: 200, body: { stored: 600, present: 0 } };
    return { status: 201, body: { materialized: true } };
  });
  const result = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl, peerHeaders: S.HEADERS, targetPlatform: 'linux', build: async () => bundle, budgetMs: 10000,
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.uploadedBlobs, 600, 'every missing blob is counted');
  assert.equal(result.uploadedBytes, rawSum, 'uploadedBytes is the raw byte sum, not the base64 size');
  assert.equal(psha256.afterCapabilities(fetchImpl).length, 4, JSON.stringify(fetchImpl.requests.map((request) => request.path)));
  assert.deepEqual(psha256.afterCapabilities(fetchImpl).map((request) => `${request.method} ${request.path}`), [
    `GET ${psha256.haveTreePath(bundle.treeHash)}`,
    'POST /api/agent-bundles/missing',
    'POST /api/agent-bundles/blobs',
    `PUT /api/agent-bundles/manifests/${encodeURIComponent(bundle.treeHash)}`,
  ]);
  const batch = psha256.manifestBodyOf(psha256.afterCapabilities(fetchImpl)[2]);
  assert.equal(batch.blobs.length, 600, 'the single batch carries all 600 items');
  for (const item of batch.blobs) {
    const source = bundle.blobsByHash.get(item.hash);
    assert.ok(source, `${item.hash} is a real blob`);
    assert.equal(
      Buffer.from(item.data, 'base64').toString('utf8'),
      fs.readFileSync(source, 'utf8'),
      `${item.hash} carries the correct base64`,
    );
  }
});

S.test('an oversize blob is PUT alone; the small blobs pack into ≤4 MiB batches, sent sequentially', async () => {
  const MIB = 1024 * 1024;
  const bundle = psha256.sizedBundle([6 * MIB, 3 * MIB, 3 * MIB, 3 * MIB]);
  const hexes = [...bundle.blobsByHash.keys()];
  const [bigHex] = hexes;
  assert.ok(6 * MIB > S.push.BATCH_MAX_RAW_BYTES, 'the big blob is over the batch cap');

  let inFlight = 0;
  let peak = 0;
  const fetchImpl = psha256.fakeFetch(async (request) => {
    if (request.path === '/api/agent-bundles/missing') return { status: 200, body: { missing: hexes } };
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    if (request.path === '/api/agent-bundles/blobs') return { status: 200, body: { stored: 3, present: 0 } };
    return { status: 201, body: { stored: true } };
  });
  const result = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl, peerHeaders: S.HEADERS, targetPlatform: 'linux', build: async () => bundle, budgetMs: 10000,
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  // The oversize blob went through the existing per-blob PUT, alone.
  const puts = fetchImpl.requests.filter((request) => request.path.startsWith('/api/agent-bundles/blobs/'));
  assert.equal(puts.length, 1, JSON.stringify(fetchImpl.requests.map((request) => request.path)));
  assert.equal(puts[0].method, 'PUT');
  assert.equal(puts[0].path, `/api/agent-bundles/blobs/${bigHex}`);
  assert.equal(puts[0].headers['content-type'], 'application/octet-stream');
  assert.equal(puts[0].body.length, 6 * MIB);

  // The three 3 MiB blobs pack into THREE batches (3 + 3 > 4 MiB each), every one under the cap.
  const batches = fetchImpl.requests.filter((request) => request.path === '/api/agent-bundles/blobs');
  assert.equal(batches.length, 3, JSON.stringify(fetchImpl.requests.map((request) => request.path)));
  for (const batch of batches) {
    const raw = psha256.manifestBodyOf(batch).blobs.reduce((total, item) => total + Buffer.from(item.data, 'base64').length, 0);
    assert.ok(raw > 0 && raw <= S.push.BATCH_MAX_RAW_BYTES, `batch raw ${raw} is within the cap`);
  }
  assert.equal(result.uploadedBytes, 6 * MIB + 3 * 3 * MIB, 'uploadedBytes sums every leg');

  // The fake never saw two legs in flight at once: batches are strictly sequential.
  assert.equal(peak, 1, `peak in-flight legs was ${peak}`);
});

S.test('a batch 429 records the auth wall body `error` as boxCode; a `code` still wins', async () => {
  const bundle = psha256.fakeBundle([{ path: 'claude/.claude/skills/rate/SKILL.md' }]);
  const hex = [...bundle.blobsByHash.keys()][0];

  // The auth wall answers `{error}` (server.js:11791) — a rate-limited batch must say so.
  const on429 = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl: psha256.fakeFetch((request) => (request.path === '/api/agent-bundles/missing'
      ? { status: 200, body: { missing: [hex] } }
      : { status: 429, body: { error: 'rate_limited' } })),
    peerHeaders: S.HEADERS, targetPlatform: 'linux', build: async () => bundle,
  });
  assert.deepEqual(
    { ok: on429.ok, code: on429.code, boxCode: on429.boxCode },
    { ok: false, code: 'agent_bundle_push_http_429', boxCode: 'rate_limited' },
  );

  // A well-formed `code` takes precedence over `error`.
  const onCode = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl: psha256.fakeFetch((request) => (request.path === '/api/agent-bundles/missing'
      ? { status: 200, body: { missing: [hex] } }
      : { status: 429, body: { code: 'x_y', error: 'z' } })),
    peerHeaders: S.HEADERS, targetPlatform: 'linux', build: async () => bundle,
  });
  assert.equal(onCode.code, 'agent_bundle_push_http_429');
  assert.equal(onCode.boxCode, 'x_y', 'body.code wins when it matches BOX_CODE_RE');

  // A malformed `error` is dropped exactly like a malformed `code` (the RE gate is kept).
  const onBadError = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl: psha256.fakeFetch((request) => (request.path === '/api/agent-bundles/missing'
      ? { status: 200, body: { missing: [hex] } }
      : { status: 429, body: { error: 'Rate Limited!' } })),
    peerHeaders: S.HEADERS, targetPlatform: 'linux', build: async () => bundle,
  });
  assert.equal(onBadError.code, 'agent_bundle_push_http_429');
  assert.ok(!psha256.hasOwn(onBadError, 'boxCode'), 'a non-snake_case error names no boxCode');
});

// --- budget, ceiling, single flight, timings ---

S.test('a push that outlives the budget keeps going and its result arrives late', async () => {
  const bundle = psha256.fakeBundle([
    { path: 'claude/.claude/skills/alpha/SKILL.md' },
    { path: 'plugins/plug/index.js' },
  ]);
  const hexes = [...bundle.blobsByHash.keys()];
  // A manually-resolved gate: the batch POST does not settle until the test says so, and NOT on a
  // timer — so "the call returned while the batch was still in flight" is exact, not a race.
  let releaseBatch = null;
  const batchGate = new Promise((resolve) => { releaseBatch = resolve; });
  // The caller's wait ends when the batch POST arrives, not on a timer: a 40 ms timer also counted the
  // build/missing/read phases, and on a loaded host it expired in `read`.
  const budget = new AbortController();
  const late = [];
  let lateResolve = null;
  const lateResult = new Promise((resolve) => { lateResolve = resolve; });

  const fetchImpl = psha256.fakeFetch(async (request) => {
    if (request.path === '/api/agent-bundles/missing') return { status: 200, body: { missing: hexes } };
    if (request.path === '/api/agent-bundles/blobs') {
      budget.abort();
      await batchGate;
      return { status: 201, body: { stored: true } };
    }
    return { status: 201, body: { materialized: true } };
  });

  const result = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl,
    peerHeaders: S.HEADERS,
    targetPlatform: 'linux',
    build: async () => bundle,
    budgetMs: 40,
    budgetSignal: budget.signal,
    onLateResult: (value) => { late.push(value); lateResolve(value); },
  });

  // The caller stopped waiting — but nothing was thrown away: the push is still in its upload phase.
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.code, 'agent_bundle_push_timeout');
  assert.equal(result.continuing, true);
  assert.equal(result.phase, 'upload');
  assert.equal(typeof result.timings, 'object');
  assert.deepEqual(
    psha256.afterCapabilities(fetchImpl).map((request) => `${request.method} ${request.path}`),
    [
      `GET ${psha256.haveTreePath(bundle.treeHash)}`,
      'POST /api/agent-bundles/missing',
      'POST /api/agent-bundles/blobs',
    ],
    'the manifest has NOT been sent yet — the batch is holding the push open',
  );
  assert.ok(
    fetchImpl.requests.every((request) => request.signal && !request.signal.aborted),
    'the budget bounds the WAIT — it never aborts a leg',
  );
  assert.deepEqual(late, [], 'no late result while the push is still running');

  // Release the batch: the push runs on, PUTs the manifest, and reports once to onLateResult.
  releaseBatch();
  const settled = await lateResult;
  assert.equal(settled.ok, true, JSON.stringify(settled));
  assert.equal(settled.treeHash, bundle.treeHash);
  assert.equal(late.length, 1, 'onLateResult is called exactly once');
  assert.equal(
    fetchImpl.requests.filter((request) => request.path.startsWith('/api/agent-bundles/manifests/')).length,
    1,
    'the manifest PUT was sent after the late batch',
  );
  assert.ok(
    fetchImpl.requests.every((request) => request.signal && !request.signal.aborted),
    'no leg was ever aborted — the push ran to its own end',
  );
});

S.test('a push that never settles is aborted and reported at ceilingMs', async () => {
  const bundle = psha256.fakeBundle([{ path: 'plugins/plug/index.js' }]);
  const seenSignals = [];
  let lateResolve = null;
  const lateResult = new Promise((resolve) => { lateResolve = resolve; });

  const result = await S.push.pushBundleToBox(S.MACHINE, {
    // Never settles — and it only ever stops when its signal is aborted, which is the ceiling's job.
    fetchImpl: (url, init) => {
      seenSignals.push(init && init.signal);
      return new Promise(() => {});
    },
    peerHeaders: S.HEADERS,
    targetPlatform: 'linux',
    build: async () => bundle,
    budgetMs: 10,
    ceilingMs: 50,
    onLateResult: lateResolve,
  });

  assert.equal(result.code, 'agent_bundle_push_timeout');
  assert.equal(result.continuing, true);
  assert.ok(!Object.prototype.hasOwnProperty.call(result, 'ceiling'), 'the budget result is not the ceiling one');

  const settled = await lateResult;
  assert.equal(settled.ok, false);
  assert.equal(settled.code, 'agent_bundle_push_timeout');
  assert.equal(settled.ceiling, true);
  assert.equal(typeof settled.timings, 'object');
  assert.ok(seenSignals.length >= 1, 'the fetch was dialled');
  assert.ok(seenSignals.every((signal) => signal && signal.aborted), 'the CEILING aborts every in-flight signal');
});

S.test('two concurrent calls for one box share ONE push; a joiner never owns the late result', async () => {
  const bundle = psha256.fakeBundle([{ path: 'claude/.claude/skills/alpha/SKILL.md' }]);
  const hexes = [...bundle.blobsByHash.keys()];
  const fetchImpl = psha256.fakeFetch(async (request) => {
    // No yield needed: both calls below start in the same synchronous turn, and the starter registers
    // its _inFlight entry before its first await, so the second call always finds it.
    if (request.path === '/api/agent-bundles/missing') return { status: 200, body: { missing: hexes } };
    if (request.path === '/api/agent-bundles/blobs') return { status: 201, body: { stored: true } };
    return { status: 201, body: { materialized: true } };
  });
  const options = { fetchImpl, peerHeaders: S.HEADERS, targetPlatform: 'linux', build: async () => bundle, budgetMs: 5000 };
  const missingPosts = () => fetchImpl.requests.filter((request) => request.path === '/api/agent-bundles/missing').length;

  const [first, second] = await Promise.all([
    S.push.pushBundleToBox(S.MACHINE, { ...options }),
    S.push.pushBundleToBox(S.MACHINE, { ...options }),
  ]);

  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.joined, undefined, 'the starter is not a joiner');
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.joined, true, 'the second caller joined the first push');
  assert.equal(second.treeHash, first.treeHash, 'a joiner returns the SAME result');
  assert.equal(missingPosts(), 1, 'exactly one POST /missing crossed the wire for the pair');
  assert.deepEqual(
    psha256.afterCapabilities(fetchImpl).map((request) => `${request.method} ${request.path}`),
    [
      `GET ${psha256.haveTreePath(bundle.treeHash)}`,
      'POST /api/agent-bundles/missing',
      'POST /api/agent-bundles/blobs',
      `PUT /api/agent-bundles/manifests/${encodeURIComponent(bundle.treeHash)}`,
    ],
    'the joiner cost zero requests',
  );
  assert.equal(fetchImpl.capabilityRequests().length, 1, 'and one capability probe for the pair, not two');

  // …and once the pair has settled, the NEXT call starts a fresh push (the map entry is gone).
  const third = await S.push.pushBundleToBox(S.MACHINE, { ...options });
  assert.equal(third.ok, true);
  assert.equal(third.joined, undefined, 'a later call is a starter again');
  assert.equal(missingPosts(), 2, 'the third call starts a new push');

  // A JOINER that times out returns its own continuing timeout — and never calls its own onLateResult.
  const held = [];
  let releaseBatch = null;
  const gate = new Promise((resolve) => { releaseBatch = resolve; });
  const slow = psha256.fakeFetch(async (request) => {
    if (request.path === '/api/agent-bundles/missing') return { status: 200, body: { missing: hexes } };
    if (request.path === '/api/agent-bundles/blobs') { await gate; return { status: 201, body: { stored: true } }; }
    return { status: 201, body: { materialized: true } };
  });
  const starter = S.push.pushBundleToBox({ ...S.MACHINE, instanceId: 'box-join' }, {
    ...options, fetchImpl: slow, budgetMs: 10_000, onLateResult: (value) => held.push(value),
  });
  const joiner = await S.push.pushBundleToBox({ ...S.MACHINE, instanceId: 'box-join' }, {
    ...options, fetchImpl: slow, budgetMs: 30, onLateResult: (value) => held.push(value),
  });
  assert.equal(joiner.code, 'agent_bundle_push_timeout');
  assert.equal(joiner.continuing, true);
  assert.equal(joiner.joined, true, 'a timed-out joiner still reports that it joined');

  releaseBatch();
  await starter;
  assert.deepEqual(held, [], 'the joiner never calls onLateResult — the starter caller records the outcome');
});

S.test('every result carries exact per-phase timings and the batch counters', async () => {
  const bundle = psha256.fakeBundle([{ path: 'claude/.claude/skills/alpha/SKILL.md' }]);
  const hex = [...bundle.blobsByHash.keys()][0];
  const fetchImpl = psha256.fakeFetch((request) => {
    if (request.path === '/api/agent-bundles/missing') return { status: 200, body: { missing: [hex] } };
    if (request.path === '/api/agent-bundles/blobs') return { status: 201, body: { stored: true } };
    return { status: 201, body: { materialized: true } };
  });

  // A clock that advances a fixed 10 ms per read. The push reads it exactly 14 times — start, one
  // t0/elapsed pair per phase (build, haveTree, missing, read, upload, manifest), then the total — so
  // every number below is exact and a stray extra clock read is a test failure, not a rounding wobble.
  let clock = 0;
  const monotonicNow = () => (clock += 10);
  const result = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl, peerHeaders: S.HEADERS, targetPlatform: 'linux', build: async () => bundle, monotonicNow,
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.timings, {
    buildMs: 10,
    haveTreeMs: 10,
    missingMs: 10,
    readMs: 10,
    uploadMs: 10,
    manifestMs: 10,
    totalMs: 130,
    batches: 1,
    batchesDone: 1,
  });
  for (const value of Object.values(result.timings)) {
    assert.ok(Number.isFinite(value) && value >= 0, `timings value ${value} is a finite number ≥ 0`);
  }
  assert.equal(result.timings.batches, result.timings.batchesDone, 'a clean push acknowledges every planned batch');
});

S.test('the budget only bounds the caller’s wait; the CEILING is what aborts a stuck push', async () => {
  // The OLD contract was "the budget aborts the upload pool". It is now inverted: the
  // budget lets go of the caller and the push keeps running; only BACKGROUND_CEILING_MS aborts it.
  const bundle = psha256.fakeBundle([{ path: 'plugins/plug/index.js' }]);
  const seenSignals = [];
  let resolveLate;
  const lateResult = new Promise((resolve) => { resolveLate = resolve; });
  const result = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl: (url, init) => {
      seenSignals.push(init && init.signal);
      return new Promise(() => {});
    },
    peerHeaders: S.HEADERS,
    targetPlatform: 'linux',
    build: async () => bundle,
    budgetMs: 30,
    ceilingMs: 400,
    onLateResult: resolveLate,
  });
  assert.equal(result.code, 'agent_bundle_push_timeout');
  assert.equal(result.continuing, true);
  assert.ok(seenSignals.length >= 1, 'the fetch was dialled');
  assert.ok(
    seenSignals.every((signal) => signal && !signal.aborted),
    'the budget alone never aborts an in-flight fetch — the ceiling is the only abort',
  );
  // The ceiling fires later and aborts them; its late result is the signal to look again (no sleep).
  const late = await lateResult;
  assert.equal(late.ceiling, true, 'the late result is the ceiling failure');
  assert.ok(seenSignals.every((signal) => signal.aborted), 'the ceiling is what aborts the stuck push');
});

S.test('a box that already holds the tree costs ONE have-tree question and nothing else', async () => {
  const bundle = psha256.fakeBundle([
    { path: 'claude/.claude/skills/alpha/SKILL.md' },
    { path: 'plugins/plug/index.js' },
  ]);
  const fetchImpl = psha256.fakeFetch((request) => {
    if (request.path.startsWith('/api/agent-bundles/have-tree/')) return { status: 200, body: { present: true } };
    return { status: 201, body: { materialized: true } };
  });
  const result = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl, peerHeaders: S.HEADERS, targetPlatform: 'linux', build: async () => bundle,
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.treeHash, bundle.treeHash);
  assert.deepEqual(
    psha256.afterCapabilities(fetchImpl).map((request) => `${request.method} ${request.path}`),
    [`GET ${psha256.haveTreePath(bundle.treeHash)}`],
    'the O(1) question is the WHOLE push: no /missing, no blob POST, no manifest PUT',
  );
  assert.equal(result.uploadedBlobs, 0);
  assert.equal(result.uploadedBytes, 0);
  assert.equal(result.timings.missingMs, 0, 'the phase that would carry 822 hashes never ran');
  assert.equal(result.timings.readMs, 0);
  assert.equal(result.timings.uploadMs, 0);
  assert.equal(result.timings.manifestMs, 0);
  assert.ok(
    Number.isFinite(result.timings.haveTreeMs) && result.timings.haveTreeMs >= 0,
    `haveTreeMs is a finite number ≥ 0 (got ${result.timings.haveTreeMs})`,
  );
  assert.ok(result.timings.buildMs >= 0, 'the build phase is still measured, and still runs');

  // The hit records the tree for this box exactly as a successful manifest PUT does: the NEXT push,
  // whose probe now answers "not here", short-circuits on `alreadyDelivered && !missing.length` — no
  // manifest, because this process already delivered this tree to this box.
  const stale = psha256.fakeFetch((request) => {
    if (request.path.startsWith('/api/agent-bundles/have-tree/')) return { status: 200, body: { present: false } };
    if (request.path === '/api/agent-bundles/missing') return { status: 200, body: { missing: [] } };
    return { status: 201, body: { materialized: true } };
  });
  const second = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl: stale, peerHeaders: S.HEADERS, targetPlatform: 'linux', build: async () => bundle,
  });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.deepEqual(
    psha256.afterCapabilities(stale).map((request) => `${request.method} ${request.path}`),
    [`GET ${psha256.haveTreePath(bundle.treeHash)}`, 'POST /api/agent-bundles/missing'],
    'the probe alone cannot answer, so today’s check runs — and the recorded tree keeps the manifest home',
  );
});

S.test('every other have-tree answer falls through to today’s push, byte for byte', async () => {
  const bundle = psha256.fakeBundle([{ path: 'claude/.claude/skills/alpha/SKILL.md' }]);
  const hex = [...bundle.blobsByHash.keys()][0];
  const respond = (request) => {
    if (request.path === '/api/agent-bundles/missing') return { status: 200, body: { missing: [hex] } };
    if (request.path.startsWith('/api/agent-bundles/blobs')) return { status: 201, body: { stored: true } };
    return { status: 201, body: { materialized: true } };
  };
  const options = { peerHeaders: S.HEADERS, targetPlatform: 'linux', build: async () => bundle };
  // The control is what TODAY's hub sends to an OLD box: the same push, with the probe refused. Every
  // variant below must produce this result exactly — the probe can only make a push cheaper.
  const control = psha256.fakeFetch((request) => (
    request.path.startsWith('/api/agent-bundles/have-tree/') ? { status: 404, body: {} } : respond(request)
  ));
  const baseline = await S.push.pushBundleToBox(S.MACHINE, { ...options, fetchImpl: control });
  assert.equal(baseline.ok, true, JSON.stringify(baseline));

  const variants = [
    ['present:false', () => ({ status: 200, body: { present: false } })],
    ['present:"true" (not a boolean)', () => ({ status: 200, body: { present: 'true' } })],
    ['403 agent_bundle_peer_unidentified', () => ({ status: 403, body: { code: 'agent_bundle_peer_unidentified' } })],
    ['404 (a box without the route)', () => ({ status: 404, body: {} })],
    ['a thrown fetch', () => { throw new Error('ECONNREFUSED 127.0.0.1:9999'); }],
    ['a non-JSON body', () => ({ status: 200, body: 'definitely not json' })],
  ];
  // `timings`/`at` are wall-clock and a fresh `_pushedTrees` per variant is a fresh hub process.
  const stable = ({ timings, at, ...rest }) => rest;
  for (const [label, probeReply] of variants) {
    S.push._resetPushCacheForTests();
    const fetchImpl = psha256.fakeFetch((request) => (
      request.path.startsWith('/api/agent-bundles/have-tree/') ? probeReply() : respond(request)
    ));
    const result = await S.push.pushBundleToBox(S.MACHINE, { ...options, fetchImpl });
    assert.equal(result.ok, true, `${label}: ${JSON.stringify(result)}`);
    assert.equal(
      fetchImpl.requests.filter((request) => request.path.startsWith('/api/agent-bundles/have-tree/')).length,
      1,
      `${label}: exactly one probe is dialled`,
    );
    assert.ok(
      fetchImpl.requests.some((request) => request.path === '/api/agent-bundles/missing'),
      `${label}: today’s /missing check still runs`,
    );
    assert.deepEqual(stable(result), stable(baseline), `${label}: the result is identical to the baseline push`);
    assert.ok(result.timings.haveTreeMs >= 0, `${label}: the probe is still timed`);
  }
});
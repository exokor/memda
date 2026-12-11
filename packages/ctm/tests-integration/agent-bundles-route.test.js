'use strict';

// The box-side bundle ingress against a REAL booted CTM (tests/helpers/server-fixture.js, leased
// port, mkdtemp'd data dir). Everything below travels the real HTTP gate, the real auth context
// (lib/auth-context.js's sync-peer resolution), the real router and the real
// store on disk — no fetch is stubbed and no handler is called directly.
//
//   A caller with no peer identity -> 403 agent_bundle_peer_unidentified (all three routes)
//   the hub's own flow: missing -> PUT blobs -> PUT manifest -> 201, then the same again -> 200
//                        materialized:false with 0 missing (a re-push costs one small round trip)
//   wrong-hash blob -> 422 agent_bundle_blob_hash_mismatch (nothing stored)
//   manifest before a blob -> 409 agent_bundle_blobs_missing with exactly the missing hex
//   a path outside the three roots -> 422 agent_bundle_path_invalid
//
// The peer bearer this file mints is the SAME credential the hub dials with
// (CTM_SYNC_PEER_TOKEN + `X-CTM-Sync-Peer`, lib/remote-machine-create.js buildPeerControlHeaders):
// it resolves to {'sync','peer-control'} and satisfies the three `admin` + `peerControl` rows in
// lib/auth-rules.js WITHOUT a passkey step-up, which is exactly what the rows claim.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { startServer } = require('../tests/helpers/server-fixture');
const { waitFor } = require('../../../tools/wait-for');
const { computeTreeHash } = require('../lib/agent-bundle/build');
const { classifyBoxSkills } = require('../lib/agent-bundle/inventory');
const store = require('../lib/agent-bundle/store');
const agentBundlesApi = require('../lib/api/agent-bundles');

const PEER_ID = 'hub-laptop-peer';
const PEER_TOKEN = 'peer-bearer-token';
const UNKNOWN_TOKEN = 'wrong-bearer-token';

let tmpRoot = '';
let dataDir = '';
let server = null;
/** Store litter written BEFORE the box boots, so the boot sweep is what has to remove it. */
let bootLitter = '';

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function api(method, pathname, { headers = {}, body } = {}) {
  const payload = body === undefined || body === null
    ? null
    : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'));
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: server.port,
      method,
      path: pathname,
      agent: false,
      headers: {
        ...(payload === null ? {} : { 'content-type': 'application/json', 'content-length': payload.length }),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null; // expected: a non-JSON body is asserted on as text
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

/** The hub's call: the peer bearer + the peer id header. */
function asPeer(method, pathname, options = {}) {
  return api(method, pathname, {
    ...options,
    headers: {
      authorization: `Bearer ${PEER_TOKEN}`,
      'x-ctm-sync-peer': PEER_ID,
      ...(options.headers || {}),
    },
  });
}

/** The trusted on-box caller: loopback, no token — authenticated, but no peer identity. */
function asLocal(method, pathname, options = {}) {
  return api(method, pathname, options);
}

function makeBundle(files) {
  const entries = [];
  const blobs = new Map();
  for (const file of files) {
    const buffer = Buffer.from(file.content);
    const digest = sha256(buffer);
    entries.push({ path: file.path, mode: 0o444, sha256: digest, size: buffer.length });
    if (!blobs.has(digest)) blobs.set(digest, buffer);
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    manifest: { schema: 1, entries, items: [{ agent: 'claude', kind: 'skill', name: 'alpha', itemHash: computeTreeHash(entries.slice(0, 1)) }], heldBack: [] },
    treeHash: computeTreeHash(entries),
    blobs,
  };
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-bundles-route-'));
  dataDir = path.join(tmpRoot, 'data');
  const home = path.join(tmpRoot, 'home');
  // The box's Memda transcript root. The booted server resolves it at LOAD time
  // (packages/ctm/session-integrity.js -> packages/shared/memda-sessions-dir.js) and a test context
  // that has to fall through to `~/.memda/sessions` is REFUSED outright
  // (MEMDA_SESSIONS_DIR_REQUIRED_IN_TESTS), which kills the child before it can serve -- every test
  // in this file then fails at the before() hook. Naming the root here is launcher-independent: the
  // CTM runner happens to leave a MEMDA_DATA_DIR in the child env (tools/test-fixture.js sets
  // CTM_TEST_CHILD_DATA_DIR, which is what stops tests/env-guard.js from stripping it), but a
  // launcher that does not -- the oss export-layout phase builds the hermetic env itself and never
  // goes through that fixture -- would otherwise boot a box that dies at boot.
  const sessionsDir = path.join(tmpRoot, 'memda-sessions');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  // An abandoned blob temp file (store.js's `putBlob` naming) that is already past the grace
  // when the box boots — nothing but the boot-time sweep can remove it, which is what makes the
  // assertion below evidence for the boot trigger rather than a re-run of collectGarbage().
  bootLitter = path.join(dataDir, 'agent-bundles', 'blobs', 'fe', `.${'9'.repeat(64)}.tmp-4242-bootgc`);
  fs.mkdirSync(path.dirname(bootLitter), { recursive: true });
  fs.writeFileSync(bootLitter, 'partial blob');
  const staleAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(bootLitter, staleAt, staleAt);
  server = await startServer({
    dataDir,
    env: {
      HOME: home,
      MEMDA_SESSIONS_DIR: sessionsDir,
      // The inventory enumerates the box user's Claude/Codex roots. Pin both config homes inside
      // the fixture HOME so a CODEX_HOME / CLAUDE_CONFIG_DIR inherited from the developer's shell can
      // never point the box at a real skill root.
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      CODEX_HOME: path.join(home, '.codex'),
      CTM_INSTANCE_TAG: 'ctm-agent-bundles',
      CTM_SYNC_PEER_TOKEN: PEER_TOKEN,
      CTM_SYNC_PEER_INSTANCE_ID: PEER_ID,
      // The box a hub talks to is a production server: request-zone DB reads THROW there, so these
      // routes (and the GC a PUT starts) are proven under the same guard (tests/helpers/request-zone-server.js).
      CTM_MAIN_DB_REQUEST_MODE: 'throw',
    },
  });
});

after(async () => {
  if (server) await server.stop();
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* expected: best-effort temp cleanup */
  }
});

test('without an authenticated peer identity every bundle route is refused 403', async () => {
  const missing = await asLocal('POST', '/api/agent-bundles/missing', { body: { blobs: [] } });
  assert.equal(missing.status, 403, missing.text.slice(0, 300));
  assert.equal(missing.json.code, 'agent_bundle_peer_unidentified');

  const blob = await asLocal('PUT', `/api/agent-bundles/blobs/${'a'.repeat(64)}`, { body: Buffer.from('x') });
  assert.equal(blob.status, 403, blob.text.slice(0, 300));
  assert.equal(blob.json.code, 'agent_bundle_peer_unidentified');

  const manifest = await asLocal('PUT', `/api/agent-bundles/manifests/sha256%3A${'b'.repeat(64)}`, { body: { schema: 1, entries: [] } });
  assert.equal(manifest.status, 403, manifest.text.slice(0, 300));
  assert.equal(manifest.json.code, 'agent_bundle_peer_unidentified');

  // Nothing was created on disk by any of the refusals.
  assert.equal(fs.existsSync(path.join(store.storeRoot(dataDir), 'trees')), false, 'no tree was materialized');
  assert.equal(fs.existsSync(path.join(store.storeRoot(dataDir), 'hubs')), false, 'no hub pointer was written');
});

test('the hub flow: missing -> blobs -> manifest -> 201, and the re-push is a 200 with nothing missing', async () => {
  const bundle = makeBundle([
    { path: 'claude/.claude/skills/alpha/SKILL.md', content: '---\nname: alpha\n---\nalpha body\n' },
    { path: 'claude/.claude/skills/beta/run.sh', content: '#!/bin/sh\necho beta\n' },
    { path: 'plugins/plug/index.js', content: 'module.exports = 1;\n' },
    { path: 'codex/codex-skill/SKILL.md', content: 'codex body\n' },
  ]);
  const hexes = [...bundle.blobs.keys()];

  const probe = await asPeer('POST', '/api/agent-bundles/missing', { body: { blobs: [...hexes, ...hexes] } });
  assert.equal(probe.status, 200, probe.text.slice(0, 300));
  assert.deepEqual([...probe.json.missing].sort(), [...hexes].sort(), 'an empty box is missing every blob');

  for (const [digest, buffer] of bundle.blobs) {
    const res = await asPeer('PUT', `/api/agent-bundles/blobs/${digest}`, {
      body: buffer,
      headers: { 'content-type': 'application/octet-stream' },
    });
    assert.equal(res.status, 201, `${digest}: ${res.text.slice(0, 300)}`);
    assert.deepEqual(res.json, { stored: true });
  }
  // Idempotent: the same bytes again are a 200 with stored:false, never a rewrite.
  const [firstHex, firstBuffer] = [...bundle.blobs.entries()][0];
  const again = await asPeer('PUT', `/api/agent-bundles/blobs/${firstHex}`, {
    body: firstBuffer,
    headers: { 'content-type': 'application/octet-stream' },
  });
  assert.equal(again.status, 200, again.text.slice(0, 300));
  assert.deepEqual(again.json, { stored: false });

  const afterUpload = await asPeer('POST', '/api/agent-bundles/missing', { body: { blobs: hexes } });
  assert.equal(afterUpload.status, 200);
  assert.deepEqual(afterUpload.json.missing, [], 'every blob is now present');

  const put = await asPeer('PUT', `/api/agent-bundles/manifests/${encodeURIComponent(bundle.treeHash)}`, { body: bundle.manifest });
  assert.equal(put.status, 201, put.text.slice(0, 600));
  assert.deepEqual(put.json, { treeHash: bundle.treeHash, materialized: true });

  const hex = bundle.treeHash.replace(/^sha256:/, '');
  const treeDir = path.join(store.storeRoot(dataDir), 'trees', hex);
  assert.equal(fs.statSync(treeDir).mode & 0o777, 0o555, 'the tree root is 0555');
  assert.equal(
    fs.readFileSync(path.join(treeDir, 'plugins', 'plug', 'index.js'), 'utf8'),
    'module.exports = 1;\n',
  );
  assert.equal(fs.statSync(path.join(treeDir, 'claude', '.claude', 'skills', 'beta', 'run.sh')).mode & 0o777, 0o444);
  const pointer = JSON.parse(fs.readFileSync(path.join(store.storeRoot(dataDir), 'hubs', `${PEER_ID}.json`), 'utf8'));
  assert.equal(pointer.treeHash, bundle.treeHash, 'the authenticated peer owns the pointer');

  // The hub re-pushes the same bundle: one round trip, nothing to upload, nothing to materialize.
  const repeat = await asPeer('PUT', `/api/agent-bundles/manifests/${encodeURIComponent(bundle.treeHash)}`, { body: bundle.manifest });
  assert.equal(repeat.status, 200, repeat.text.slice(0, 600));
  assert.deepEqual(repeat.json, { treeHash: bundle.treeHash, materialized: false });
  const repeatProbe = await asPeer('POST', '/api/agent-bundles/missing', { body: { blobs: hexes } });
  assert.deepEqual(repeatProbe.json.missing, [], 'a re-push asks for nothing');
});

// The box tells
// a hub which entry prefixes it can take, so an old box is never sent a tree it would refuse.
test('GET /api/agent-bundles/capabilities is peer-only and advertises the store’s own prefix list', async () => {
  // No peer identity (a trusted on-box caller): refused before anything is read, exactly like every
  // other bundle route.
  const local = await asLocal('GET', '/api/agent-bundles/capabilities');
  assert.equal(local.status, 403, local.text.slice(0, 300));
  assert.equal(local.json.code, 'agent_bundle_peer_unidentified');

  // An unknown bearer is not a second way in.
  const wrongToken = await api('GET', '/api/agent-bundles/capabilities', { headers: { authorization: `Bearer ${UNKNOWN_TOKEN}` } });
  assert.equal(wrongToken.status, 403, wrongToken.text.slice(0, 300));

  const peer = await asPeer('GET', '/api/agent-bundles/capabilities');
  assert.equal(peer.status, 200, peer.text.slice(0, 300));
  assert.deepEqual(peer.json.prefixes, ['claude/.claude/skills/', 'plugins/', 'codex/', 'projects/']);
  // The box also says whether its own launches carry the ctm plugin.
  assert.equal(peer.json.ctmPlugin, true);
  // The advertised list and the validator are ONE list: a hub that trusts this answer can never send
  // an entry the box then refuses.
  assert.deepEqual(peer.json.prefixes, store.PATH_PREFIXES);
  assert.deepEqual(peer.json.prefixes, store.BOX_BUNDLE_CAPABILITIES.prefixes);

  // A route with no auth row answers 403 `auth_rule_missing`; this one has its own row, and the
  // peer answer above is proof the row matched — pin the row itself so it cannot be deleted silently.
  const rule = require('../lib/auth-rules').getHttpAuthRule('GET', '/api/agent-bundles/capabilities');
  assert.ok(rule, 'the route has an auth row: a missing row would be 403 auth_rule_missing');
  assert.equal(rule.scope, 'admin');
  assert.equal(rule.mutation, false);
  assert.equal(rule.stepUp, 'never');
  assert.equal(rule.peerControl, true, 'the caller is the peer hub, not the human');
  assert.equal(rule.match, undefined);

  // A body is not required and a query string does not change the answer.
  const again = await asPeer('GET', '/api/agent-bundles/capabilities?cache=0');
  assert.equal(again.status, 200, again.text.slice(0, 300));
  assert.deepEqual(again.json, peer.json);
});

test('a manifest carrying a projects/ entry is accepted, and one that escapes the four roots is not', async () => {
  const bundle = makeBundle([
    { path: 'claude/.claude/skills/alpha/SKILL.md', content: 'alpha for projects test\n' },
    { path: 'projects/ws/sample-repo/.claude/skills/telemetry/SKILL.md', content: 'telemetry body\n' },
  ]);
  for (const [digest, buffer] of bundle.blobs) {
    const res = await asPeer('PUT', `/api/agent-bundles/blobs/${digest}`, {
      body: buffer,
      headers: { 'content-type': 'application/octet-stream' },
    });
    assert.equal(res.status, 201, `${digest}: ${res.text.slice(0, 300)}`);
  }
  const put = await asPeer('PUT', `/api/agent-bundles/manifests/${encodeURIComponent(bundle.treeHash)}`, { body: bundle.manifest });
  assert.equal(put.status, 201, put.text.slice(0, 600));
  const hex = bundle.treeHash.replace(/^sha256:/, '');
  assert.equal(
    fs.readFileSync(path.join(store.storeRoot(dataDir), 'trees', hex, 'projects', 'ws', 'sample-repo', '.claude', 'skills', 'telemetry', 'SKILL.md'), 'utf8'),
    'telemetry body\n',
    'the repo layer materializes under projects/<home-relative repo>/',
  );
  // No `claude/.claude/commands/` prefix was invented — a command ships as a skill directory.
  assert.equal(fs.existsSync(path.join(store.storeRoot(dataDir), 'trees', hex, 'claude', '.claude', 'commands')), false);

  const escape = makeBundle([{ path: 'projects/../etc/.claude/skills/t/SKILL.md', content: 'nope\n' }]);
  const refused = await asPeer('PUT', `/api/agent-bundles/manifests/${encodeURIComponent(escape.treeHash)}`, { body: escape.manifest });
  assert.equal(refused.status, 422, refused.text.slice(0, 300));
  assert.equal(refused.json.code, 'agent_bundle_path_invalid');
});

test('a blob whose bytes do not match its URL hash is refused 422 and stores nothing', async () => {
  const claimed = sha256(Buffer.from('claimed bytes'));
  const res = await asPeer('PUT', `/api/agent-bundles/blobs/${claimed}`, {
    body: Buffer.from('different bytes'),
    headers: { 'content-type': 'application/octet-stream' },
  });
  assert.equal(res.status, 422, res.text.slice(0, 300));
  assert.equal(res.json.code, 'agent_bundle_blob_hash_mismatch');
  assert.equal(
    fs.existsSync(path.join(store.storeRoot(dataDir), 'blobs', claimed.slice(0, 2), claimed)),
    false,
    'the wrong-hash blob is not on disk',
  );
});

// The batch blob
// leg over the real HTTP gate. One request carries many blobs; the peer-identity refusal comes first,
// the body is bounded, and the per-item store rules (re-hash, atomic write) are the same as the
// per-blob PUT because it IS the same `store.putBlob`.
test('POST /api/agent-bundles/blobs stores a batch and reports stored vs present', async () => {
  const bundle = makeBundle([
    { path: 'claude/.claude/skills/batch-a/SKILL.md', content: 'batch a\n' },
    { path: 'claude/.claude/skills/batch-b/SKILL.md', content: 'batch b\n' },
    { path: 'plugins/batch/index.js', content: 'module.exports = 2;\n' },
  ]);
  const items = [...bundle.blobs.entries()].map(([hash, buffer]) => ({ hash, data: buffer.toString('base64') }));

  const first = await asPeer('POST', '/api/agent-bundles/blobs', { body: { blobs: items } });
  assert.equal(first.status, 200, first.text.slice(0, 400));
  assert.deepEqual(first.json, { stored: 3, present: 0 });

  // Every blob really landed in the content-addressed store, at its own digest.
  for (const [hash, buffer] of bundle.blobs) {
    const stored = path.join(store.storeRoot(dataDir), 'blobs', hash.slice(0, 2), hash);
    assert.equal(fs.readFileSync(stored).toString('base64'), buffer.toString('base64'), `${hash} is stored verbatim`);
  }

  const again = await asPeer('POST', '/api/agent-bundles/blobs', { body: { blobs: items } });
  assert.equal(again.status, 200, again.text.slice(0, 400));
  assert.deepEqual(again.json, { stored: 0, present: 3 }, 'a re-sent batch rewrites nothing');
});

test('a batch item whose data does not hash to its hash is refused 422', async () => {
  const claimed = sha256(Buffer.from('batch claimed bytes'));
  const res = await asPeer('POST', '/api/agent-bundles/blobs', {
    body: {
      blobs: [
        { hash: sha256(Buffer.from('fine')), data: Buffer.from('fine').toString('base64') },
        { hash: claimed, data: Buffer.from('different batch bytes').toString('base64') },
      ],
    },
  });
  assert.equal(res.status, 422, res.text.slice(0, 300));
  assert.equal(res.json.code, 'agent_bundle_blob_hash_mismatch');
  assert.equal(
    fs.existsSync(path.join(store.storeRoot(dataDir), 'blobs', claimed.slice(0, 2), claimed)),
    false,
    'the mismatching blob is not on disk',
  );
});

test('a batch JSON body over 8 MiB is refused 413', async () => {
  const huge = 'A'.repeat(9 * 1024 * 1024);
  const res = await asPeer('POST', '/api/agent-bundles/blobs', {
    body: { blobs: [{ hash: 'a'.repeat(64), data: huge }] },
  });
  assert.equal(res.status, 413, res.text.slice(0, 300));
});

// The reader drains an oversized body BEFORE refusing it (server.js readJsonRequestBody). Refusing
// mid-body sent the 413 with request bytes still unread, so the socket closed with RST and this
// client saw `write EPIPE` instead of the 413 (a past failure that repeated on consecutive runs).
test('the 413 reaches the client every time because the body is drained first (no EPIPE)', async () => {
  const huge = 'A'.repeat(9 * 1024 * 1024);
  for (let i = 0; i < 5; i += 1) {
    const res = await asPeer('POST', '/api/agent-bundles/blobs', {
      body: { blobs: [{ hash: 'a'.repeat(64), data: huge }] },
    });
    assert.equal(res.status, 413, `iteration ${i}: ${res.text.slice(0, 120)}`);
  }
});

test('a malformed batch body is 400, and no peer identity is 403', async () => {
  const notArray = await asPeer('POST', '/api/agent-bundles/blobs', { body: { blobs: 'nope' } });
  assert.equal(notArray.status, 400, notArray.text.slice(0, 300));
  assert.equal(notArray.json.error, 'invalid_body');

  const nonStringData = await asPeer('POST', '/api/agent-bundles/blobs', {
    body: { blobs: [{ hash: 'a'.repeat(64), data: 42 }] },
  });
  assert.equal(nonStringData.status, 400, nonStringData.text.slice(0, 300));
  assert.equal(nonStringData.json.error, 'invalid_body');

  // The peer-identity refusal comes FIRST — before the body is even read.
  const local = await asLocal('POST', '/api/agent-bundles/blobs', {
    body: { blobs: [{ hash: sha256(Buffer.from('x')), data: Buffer.from('x').toString('base64') }] },
  });
  assert.equal(local.status, 403, local.text.slice(0, 300));
  assert.equal(local.json.code, 'agent_bundle_peer_unidentified');
});

test('a manifest before its blobs is refused 409 with exactly the missing hexes', async () => {
  const bundle = makeBundle([{ path: 'claude/.claude/skills/late/SKILL.md', content: 'late\n' }]);
  const missingHex = bundle.manifest.entries[0].sha256;
  const res = await asPeer('PUT', `/api/agent-bundles/manifests/${encodeURIComponent(bundle.treeHash)}`, { body: bundle.manifest });
  assert.equal(res.status, 409, res.text.slice(0, 400));
  assert.equal(res.json.code, 'agent_bundle_blobs_missing');
  assert.deepEqual(res.json.missing, [missingHex]);
  assert.equal(
    fs.existsSync(path.join(store.storeRoot(dataDir), 'trees', bundle.treeHash.replace(/^sha256:/, ''))),
    false,
    'a refused manifest materializes nothing',
  );
});

test('a manifest with a path outside the three roots is refused 422 (and a bad tree hash too)', async () => {
  const evil = makeBundle([{ path: 'claude/.claude/skills/../../etc/passwd', content: 'x' }]);
  for (const [digest, buffer] of evil.blobs) {
    await asPeer('PUT', `/api/agent-bundles/blobs/${digest}`, { body: buffer, headers: { 'content-type': 'application/octet-stream' } });
  }
  const res = await asPeer('PUT', `/api/agent-bundles/manifests/${encodeURIComponent(evil.treeHash)}`, { body: evil.manifest });
  assert.equal(res.status, 422, res.text.slice(0, 400));
  assert.equal(res.json.code, 'agent_bundle_path_invalid');

  const badHash = await asPeer('PUT', '/api/agent-bundles/manifests/sha256%3Adeadbeef', { body: { schema: 1, entries: [] } });
  assert.equal(badHash.status, 422, badHash.text.slice(0, 300));
  assert.equal(badHash.json.code, 'agent_bundle_path_invalid');
});

test('a second hub keeps its own pointer; the hub tree skills land in the box own Claude home', async () => {
  const otherPeer = 'hub-other-peer';
  const bundle = makeBundle([{ path: 'claude/.claude/skills/fixture-skill/SKILL.md', content: 'fixture-skill\n' }]);
  for (const [digest, buffer] of bundle.blobs) {
    await asPeer('PUT', `/api/agent-bundles/blobs/${digest}`, { body: buffer, headers: { 'content-type': 'application/octet-stream' } });
  }
  const res = await api('PUT', `/api/agent-bundles/manifests/${encodeURIComponent(bundle.treeHash)}`, {
    body: bundle.manifest,
    headers: { authorization: `Bearer ${PEER_TOKEN}`, 'x-ctm-sync-peer': otherPeer },
  });
  assert.equal(res.status, 201, res.text.slice(0, 400));
  const hubs = fs.readdirSync(path.join(store.storeRoot(dataDir), 'hubs')).sort();
  assert.deepEqual(hubs, [`${PEER_ID}.json`, `${otherPeer}.json`], 'each hub has its own pointer file');

  // This SUPERSEDES the old claim that
  // "nothing lands in the box ~/.claude": the manifest-PUT seam now installs the tree's
  // `claude/.claude/skills/<name>/` items into the box's OWN Claude skills home, marked `.ctm-managed`
  // (source `agent-bundle`), so a Claude session created LOCALLY on the box sees the hub's user skills.
  // The install is fire-and-forget (`void`), so poll for the landing rather than racing the assertion.
  const boxSkillsRoot = path.join(tmpRoot, 'home', '.claude', 'skills');
  const boxSkill = path.join(boxSkillsRoot, 'fixture-skill', 'SKILL.md');
  await waitFor(() => fs.existsSync(boxSkill), { label: 'the hub skill lands in the box own Claude home' });
  assert.equal(fs.readFileSync(boxSkill, 'utf8'), 'fixture-skill\n');
  const marker = JSON.parse(fs.readFileSync(path.join(boxSkillsRoot, 'fixture-skill', '.ctm-managed'), 'utf8'));
  assert.equal(marker.source, 'agent-bundle', 'the copy is CTM-managed, not user-authored');
});

// Peer-identity enforcement:
// the LAUNCHD shape, end to end. Every test above HAND-WRITES `x-ctm-sync-peer`, which is exactly
// what hid the defect: a hub started by launchd/systemd has NONE of CTM_INSTANCE_ID /
// CTM_INSTANCE_TAG / HOSTNAME in its process env, so the header this file hand-writes used to be
// empty and every route below answered 403 agent_bundle_peer_unidentified. Here the headers come
// from the REAL builder with an env holding ONLY CTM_SYNC_PEER_TOKEN — no tag, no instance id, no
// HOSTNAME — and the hub's minted id is injected through the existing deps.localInstanceId seam. If
// the fallback regresses, the probe below is a 403 and this test fails on the mechanism itself.
test('a launchd-shaped hub (env = token only) names itself with its minted id, and the box keys its bundle under it', async () => {
  const MINTED_ID = 'ctm-launchd-hub-minted';
  const remoteMachineCreate = require('../lib/remote-machine-create');
  // Models the hub process env exactly: nothing but the peer token. `localInstanceId` is the minted
  // id lib/instance-identity-access would hand back after boot (the same seam the identity test uses).
  const headers = remoteMachineCreate.buildPeerControlHeaders(
    { CTM_SYNC_PEER_TOKEN: PEER_TOKEN },
    { instanceId: 'box-under-test', localInstanceId: MINTED_ID },
  );
  assert.ok(headers, 'the env token alone is enough to dial');
  // The builder's object goes out VERBATIM — the same spread lib/agent-bundle/push.js does — so the
  // pre-change builder (which omits the header key entirely) really reaches the box unnamed.
  const hubCall = (method, pathname, options = {}) => api(method, pathname, {
    ...options,
    headers: { ...headers, ...(options.headers || {}) },
  });

  const bundle = makeBundle([{ path: 'claude/.claude/skills/launchd-skill/SKILL.md', content: 'launchd skill\n' }]);
  const [digest, buffer] = [...bundle.blobs.entries()][0];

  // The probe that used to be the whole failure: a peer-keyed route reached with these headers. With
  // the pre-change builder this is 403 {code:'agent_bundle_peer_unidentified'} — the live incident.
  const probe = await hubCall('POST', '/api/agent-bundles/missing', { body: { blobs: [digest] } });
  assert.equal(probe.status, 200, `a launchd hub is authenticated, not refused: ${probe.text.slice(0, 300)}`);
  assert.deepEqual(probe.json.missing, [digest], 'the box does not have this blob yet');

  // …and the resolution that made the 200 above possible.
  assert.equal(headers['X-CTM-Sync-Peer'], MINTED_ID, 'the minted id names the hub');
  assert.equal(headers['X-CTM-Forwarded-By'], MINTED_ID);
  assert.equal(headers.Authorization, `Bearer ${PEER_TOKEN}`);

  // …and the full flow, so the hub pointer is written under the MINTED id rather than under ''.
  const blobPut = await hubCall('PUT', `/api/agent-bundles/blobs/${digest}`, {
    body: buffer,
    headers: { 'content-type': 'application/octet-stream' },
  });
  assert.equal(blobPut.status, 201, blobPut.text.slice(0, 300));
  const manifestPut = await hubCall('PUT', `/api/agent-bundles/manifests/${encodeURIComponent(bundle.treeHash)}`, { body: bundle.manifest });
  assert.equal(manifestPut.status, 201, manifestPut.text.slice(0, 600));
  assert.deepEqual(manifestPut.json, { treeHash: bundle.treeHash, materialized: true });

  const pointer = JSON.parse(fs.readFileSync(path.join(store.storeRoot(dataDir), 'hubs', `${MINTED_ID}.json`), 'utf8'));
  assert.equal(pointer.treeHash, bundle.treeHash, 'the box keys the tree by the hub minted id, never by an empty peer id');
});

test('an unknown bearer is not a second way in: it is refused at the auth wall', async () => {
  const res = await api('POST', '/api/agent-bundles/missing', {
    body: { blobs: [] },
    headers: { authorization: `Bearer ${UNKNOWN_TOKEN}`, 'x-ctm-sync-peer': PEER_ID },
  });
  assert.equal(res.status, 401, res.text.slice(0, 300));
  assert.equal(res.json.error, 'unauthorized');
});

// The BOOT trigger.
test('the boot sweep removes store litter that predates the boot', async () => {
  // No `timeoutMs`: the helper's own hang guard (90% of this file's tier budget) is the deadline, so
  // a genuinely stuck boot fails with this label rather than on a shorter, load-dependent verdict.
  await waitFor(() => !fs.existsSync(bootLitter), {
    intervalMs: 50,
    label: 'the boot-time collectGarbage sweep removed the stale blob temp file',
  });
  assert.equal(fs.existsSync(bootLitter), false, 'the abandoned blob temp file is gone');
});

// The materialize-triggered GC.
//
// The booted server above runs in its OWN process (tests/helpers/server-fixture.js spawns it), so the
// scheduler it is wired to is not observable from here. This block therefore drives the REAL handler
// in-process with the scheduler injected through configure() — the exact seam server.js uses — and
// counts the triggers. Everything else is the real module: the real store, the real manifest
// validation, the real response path.
test('the sweep a materializing PUT starts removes a record for a session the box never had (on a production-guard server)', async () => {
  // Planted AFTER boot, so only the post-PUT sweep can remove it. The record names a session this box
  // has no row for, which only the box's own session table (the sessionExists read) can tell.
  const ghost = path.join(store.storeRoot(dataDir), 'sessions', 'ghost-session-never-created.json');
  fs.mkdirSync(path.dirname(ghost), { recursive: true });
  fs.writeFileSync(ghost, JSON.stringify({ hubPeerId: PEER_ID, createdTreeHash: null, at: 1 }));
  const bundle = makeBundle([{ path: 'claude/.claude/skills/sweep-skill/SKILL.md', content: 'sweep skill trigger\n' }]);
  for (const [digest, buffer] of bundle.blobs) {
    const res = await asPeer('PUT', `/api/agent-bundles/blobs/${digest}`, {
      body: buffer,
      headers: { 'content-type': 'application/octet-stream' },
    });
    assert.ok(res.status === 201 || res.status === 200, `${digest}: ${res.text.slice(0, 300)}`);
  }
  const put = await asPeer('PUT', `/api/agent-bundles/manifests/${encodeURIComponent(bundle.treeHash)}`, { body: bundle.manifest });
  assert.equal(put.status, 201, put.text.slice(0, 600));
  assert.equal(put.json.materialized, true);
  await waitFor(() => !fs.existsSync(ghost), {
    intervalMs: 50,
    label: 'the post-PUT sweep removed the record of a session this box has no row for',
  });
  assert.equal(fs.existsSync(ghost), false);
});

test('exactly one GC is scheduled by a materializing manifest PUT, and none by a re-PUT', async () => {
  const dir = path.join(tmpRoot, 'gc-trigger');
  fs.mkdirSync(dir, { recursive: true });
  const scheduled = [];
  let body = null;
  agentBundlesApi.configure({
    dataDir: dir,
    readJsonRequestBody: async () => body,
    scheduleGc: (dataDir, deps) => { scheduled.push({ dataDir, deps }); return Promise.resolve(null); },
    sessionExists: async () => true,
  });

  const bundle = makeBundle([{ path: 'claude/.claude/skills/gc-trigger/SKILL.md', content: 'gc\n' }]);
  for (const [digest, buffer] of bundle.blobs) await store.putBlob(dir, digest, buffer);

  const res = { statusCode: null, writeHead(status) { this.statusCode = status; }, end() {} };
  const req = { ctmAuth: { peerInstanceId: 'hub-gc' } };
  const url = `/api/agent-bundles/manifests/${encodeURIComponent(bundle.treeHash)}`;

  body = bundle.manifest;
  await agentBundlesApi.handleManifestPut(req, res, url, { 1: encodeURIComponent(bundle.treeHash) });
  assert.equal(res.statusCode, 201, 'the first PUT materialized the tree');
  assert.equal(scheduled.length, 1, 'exactly one sweep is scheduled');
  assert.equal(scheduled[0].dataDir, dir, 'the sweep is pointed at this data dir');
  assert.equal(typeof scheduled[0].deps.sessionExists, 'function', 'the box session truth rides along');
  assert.equal(typeof scheduled[0].deps.report, 'function');

  await agentBundlesApi.handleManifestPut(req, res, url, { 1: encodeURIComponent(bundle.treeHash) });
  assert.equal(res.statusCode, 200, 'the re-PUT did not materialize anything');
  assert.equal(scheduled.length, 1, 'a re-PUT schedules no sweep — nothing was added to the store');
});

// The same
// in-process seam, for the Codex install-mode trigger. Unlike the boot GC (only a NEW tree is worth
// sweeping), the install runs on EVERY successful PUT — the hub pointer moves on a re-PUT too, and
// re-applying an unchanged tree is a cheap `noop` pass — so both PUTs below must schedule exactly one.
test('a materializing PUT and a re-PUT each schedule one codex install with the authenticated peer id', async () => {
  const dir = path.join(tmpRoot, 'codex-trigger');
  fs.mkdirSync(dir, { recursive: true });
  const scheduled = [];
  let body = null;
  agentBundlesApi.configure({
    dataDir: dir,
    readJsonRequestBody: async () => body,
    scheduleGc: () => Promise.resolve(null),
    scheduleCodexInstall: (dataDir, deps) => { scheduled.push({ dataDir, deps }); return Promise.resolve(null); },
    sessionExists: async () => true,
  });

  const bundle = makeBundle([
    { path: 'claude/.claude/skills/claude-side/SKILL.md', content: 'claude side\n' },
    { path: 'codex/codex-side/SKILL.md', content: 'codex side\n' },
  ]);
  for (const [digest, buffer] of bundle.blobs) await store.putBlob(dir, digest, buffer);

  const res = { statusCode: null, writeHead(status) { this.statusCode = status; }, end() {} };
  const req = { ctmAuth: { peerInstanceId: 'hub-codex-side' } };
  const url = `/api/agent-bundles/manifests/${encodeURIComponent(bundle.treeHash)}`;
  const params = { 1: encodeURIComponent(bundle.treeHash) };

  body = bundle.manifest;
  await agentBundlesApi.handleManifestPut(req, res, url, params);
  assert.equal(res.statusCode, 201, 'the first PUT materialized the tree');
  assert.equal(scheduled.length, 1, 'exactly one codex install is scheduled');
  assert.equal(scheduled[0].dataDir, dir, 'the install is pointed at this data dir');
  assert.equal(
    scheduled[0].deps.hubPeerId,
    'hub-codex-side',
    'the AUTHENTICATED peer id — never a field from the body',
  );
  assert.equal(typeof scheduled[0].deps.report, 'function');

  await agentBundlesApi.handleManifestPut(req, res, url, params);
  assert.equal(res.statusCode, 200, 'the re-PUT did not materialize anything');
  assert.equal(scheduled.length, 2, 'a re-PUT still schedules — the hub pointer moved again');
  assert.equal(scheduled[1].deps.hubPeerId, 'hub-codex-side');
});

// The RETURN path over the real HTTP gate: the box reports its OWN skill roots, hashed with the same
// walk the hub's build uses, and hands back the base for the AUTHENTICATED caller — its own pointer
// file, never another hub's and never a field from the request.
test('GET /api/agent-skills/inventory answers the calling hub with its own base', async () => {
  const boxSkillContent = Buffer.from('# box skill\n');
  const boxSkillDir = path.join(tmpRoot, 'home', '.claude', 'skills', 'box-skill');
  fs.mkdirSync(boxSkillDir, { recursive: true });
  fs.writeFileSync(path.join(boxSkillDir, 'SKILL.md'), boxSkillContent);

  // The calling hub pushes a bundle (the real ingest path), so it has a base to be handed back. Both
  // sides are computed here from the entry shape itself, so the test never borrows a hash from the
  // module under test.
  const hubBytes = Buffer.from('hub skill\n');
  const hubDigest = sha256(hubBytes);
  const entries = [{
    path: 'claude/.claude/skills/hub-skill/SKILL.md', mode: 0o444, sha256: hubDigest, size: hubBytes.length,
  }];
  const hubTreeHash = computeTreeHash(entries);
  const blobPut = await asPeer('PUT', `/api/agent-bundles/blobs/${hubDigest}`, {
    body: hubBytes,
    headers: { 'content-type': 'application/octet-stream' },
  });
  assert.ok(blobPut.status === 201 || blobPut.status === 200, blobPut.text.slice(0, 300));
  const manifestPut = await asPeer('PUT', `/api/agent-bundles/manifests/${encodeURIComponent(hubTreeHash)}`, {
    body: { schema: 1, entries, items: [], heldBack: [] },
  });
  assert.equal(manifestPut.status, 201, manifestPut.text.slice(0, 600));

  const res = await asPeer('GET', '/api/agent-skills/inventory');
  assert.equal(res.status, 200, res.text.slice(0, 600));
  const seen = res.json;

  assert.equal(seen.platform, process.platform, 'the box reports its OWN platform');
  assert.ok(Number.isFinite(seen.checkedAt) && seen.checkedAt > 0, 'a timestamp rides with the answer');

  // Every root is under the box's own HOME (the fixture's) — the real ~/.claude is never enumerated.
  const homePlain = path.join(tmpRoot, 'home');
  const homeReal = fs.realpathSync(homePlain);
  assert.ok(Array.isArray(seen.roots) && seen.roots.length >= 1);
  for (const root of seen.roots) {
    assert.ok(
      root.root.startsWith(homeReal) || root.root.startsWith(homePlain),
      `${root.root} is under the box HOME`,
    );
  }

  // The box's own skill, hashed with the hub's own item hash (same walk, same canonical entry list).
  const boxRow = seen.skills.find((row) => row.name === 'box-skill');
  assert.ok(boxRow, 'the box own skill is reported');
  assert.equal(boxRow.agent, 'claude');
  assert.equal(boxRow.managed, null, 'a user-authored copy is unmanaged');
  assert.equal(typeof boxRow.mtimeMs, 'number');
  assert.equal(
    boxRow.itemHash,
    computeTreeHash([{ path: 'SKILL.md', mode: 0o444, sha256: sha256(boxSkillContent), size: boxSkillContent.length }]),
    'item hash of the box copy == the hub item hash for identical bytes',
  );

  // The base is the tree THIS hub pushed, derived from its own pointer file.
  assert.equal(seen.base.treeHash, hubTreeHash);
  assert.deepEqual(seen.base.items, [{
    agent: 'claude',
    kind: 'skill',
    name: 'hub-skill',
    itemHash: computeTreeHash([{ path: 'SKILL.md', mode: 0o444, sha256: hubDigest, size: hubBytes.length }]),
  }]);

  // Over real bytes: a skill the hub bundle does not carry is new_on_box. Nothing is copied, and the
  // box's ~/.claude is unchanged by the read.
  const rows = classifyBoxSkills({
    hubItems: seen.base.items,
    baseItems: seen.base.items,
    boxSkills: seen.skills,
  });
  assert.equal(rows.find((row) => row.name === 'box-skill').state, 'new_on_box');
  assert.equal(fs.readFileSync(path.join(boxSkillDir, 'SKILL.md'), 'utf8'), '# box skill\n');

  // Another hub on the same box is handed ITS OWN (empty) base, never this one's.
  const otherPeer = await api('GET', '/api/agent-skills/inventory', {
    headers: { authorization: `Bearer ${PEER_TOKEN}`, 'x-ctm-sync-peer': 'hub-other' },
  });
  assert.equal(otherPeer.status, 200, otherPeer.text.slice(0, 400));
  assert.deepEqual(otherPeer.json.base, { treeHash: null, items: [] });
});

// The same identity rule as the three ingest routes — an authenticated caller with no peer
// identity cannot even learn the shape of this machine's skill roots.
test('without an authenticated peer identity the inventory is refused 403', async () => {
  const local = await asLocal('GET', '/api/agent-skills/inventory');
  assert.equal(local.status, 403, local.text.slice(0, 300));
  assert.equal(local.json.code, 'agent_bundle_peer_unidentified');

  const unknown = await api('GET', '/api/agent-skills/inventory', {
    headers: { authorization: `Bearer ${UNKNOWN_TOKEN}`, 'x-ctm-sync-peer': PEER_ID },
  });
  assert.equal(unknown.status, 401, unknown.text.slice(0, 300));
  assert.equal(unknown.json.error, 'unauthorized');
});

// ---------------------------------------------------------------------------------------------
// The one-skill exchange, over real HTTP against the booted box. The exchange's own logic
// (verification, backup, swap, retire) is in tests/agent-bundle-skill-transfer.test.js; what
// these pin is the WIRE: the peer-identity gate, the ref validation, and the move.
// ---------------------------------------------------------------------------------------------

// The same identity rule as the four routes above — an authenticated caller with no peer
// identity cannot enumerate this machine's skills, let alone ship one of them back to a hub.
test('without an authenticated peer identity both skill-transfer routes are refused 403', async () => {
  const exportRes = await asLocal('GET', '/api/agent-skills/export?agent=claude&name=box-skill');
  assert.equal(exportRes.status, 403, exportRes.text.slice(0, 300));
  assert.equal(exportRes.json.code, 'agent_bundle_peer_unidentified');

  const retireRes = await asLocal('POST', '/api/agent-skills/retire', {
    body: { agent: 'claude', name: 'box-skill', expectHash: 'x' },
  });
  assert.equal(retireRes.status, 403, retireRes.text.slice(0, 300));
  assert.equal(retireRes.json.code, 'agent_bundle_peer_unidentified');

  const unknown = await api('GET', '/api/agent-skills/export?agent=claude&name=box-skill', {
    headers: { authorization: `Bearer ${UNKNOWN_TOKEN}`, 'x-ctm-sync-peer': PEER_ID },
  });
  assert.equal(unknown.status, 401, unknown.text.slice(0, 300));
});

test('GET /api/agent-skills/export ships one item bytes and its item hash; a bad ref is 422', async () => {
  const content = Buffer.from('# export me\n');
  const script = Buffer.from('#!/bin/sh\necho export-me\n');
  const dir = path.join(tmpRoot, 'home', '.claude', 'skills', 'export-me');
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), content);
  fs.writeFileSync(path.join(dir, 'scripts', 'run.sh'), script);
  fs.chmodSync(path.join(dir, 'scripts', 'run.sh'), 0o755);

  const res = await asPeer('GET', '/api/agent-skills/export?agent=claude&name=export-me');
  assert.equal(res.status, 200, res.text.slice(0, 600));
  assert.equal(res.json.agent, 'claude');
  assert.equal(res.json.name, 'export-me');
  // The item hash is the hub's own for identical bytes — computed here from the entry shape itself.
  assert.equal(res.json.itemHash, computeTreeHash([
    { path: 'SKILL.md', mode: 0o444, sha256: sha256(content), size: content.length },
    { path: 'scripts/run.sh', mode: 0o555, sha256: sha256(script), size: script.length },
  ]));
  const skillFile = res.json.files.find((file) => file.path === 'SKILL.md');
  assert.equal(Buffer.from(skillFile.contentBase64, 'base64').toString('utf8'), '# export me\n');
  assert.equal(skillFile.mode, 0o444);

  // A name that could escape the skill root, and an unknown agent, are both refused before any path.
  const escape = await asPeer('GET', `/api/agent-skills/export?agent=claude&name=${encodeURIComponent('../escape')}`);
  assert.equal(escape.status, 422, escape.text.slice(0, 300));
  assert.equal(escape.json.code, 'agent_skill_invalid');
  const agent = await asPeer('GET', '/api/agent-skills/export?agent=gemini&name=export-me');
  assert.equal(agent.status, 422, agent.text.slice(0, 300));

  // The managed installer's own skill is never exportable (and never was an item to propose).
  const managed = await asPeer('GET', '/api/agent-skills/export?agent=claude&name=delegate');
  assert.equal(managed.status, 404, managed.text.slice(0, 300));
  assert.equal(managed.json.code, 'agent_skill_not_found');
});

test('POST /api/agent-skills/retire MOVES the copy, refuses a changed one', async () => {
  const dir = path.join(tmpRoot, 'home', '.claude', 'skills', 'retire-me');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '# retire me\n');

  const exported = await asPeer('GET', '/api/agent-skills/export?agent=claude&name=retire-me');
  assert.equal(exported.status, 200, exported.text.slice(0, 400));

  // First: a hash the reviewer did not see is refused and nothing moves.
  const stale = await asPeer('POST', '/api/agent-skills/retire', {
    body: { agent: 'claude', name: 'retire-me', expectHash: `sha256:${'0'.repeat(64)}` },
  });
  assert.equal(stale.status, 409, stale.text.slice(0, 300));
  assert.equal(stale.json.code, 'agent_skill_changed_since_review');
  assert.equal(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), '# retire me\n');

  // The reviewed copy MOVES under the box's own data dir (never deleted).
  const retired = await asPeer('POST', '/api/agent-skills/retire', {
    body: { agent: 'claude', name: 'retire-me', expectHash: exported.json.itemHash },
  });
  assert.equal(retired.status, 200, retired.text.slice(0, 400));
  assert.ok(retired.json.retiredTo.startsWith(path.join(dataDir, 'agent-bundles', 'retired', 'claude')),
    retired.json.retiredTo);
  assert.equal(fs.readFileSync(path.join(retired.json.retiredTo, 'SKILL.md'), 'utf8'), '# retire me\n');
  assert.equal(fs.existsSync(dir), false, 'the box copy moved aside');

  // A second retire finds nothing left to move.
  const again = await asPeer('POST', '/api/agent-skills/retire', {
    body: { agent: 'claude', name: 'retire-me', expectHash: exported.json.itemHash },
  });
  assert.equal(again.status, 404, again.text.slice(0, 300));
  assert.equal(again.json.code, 'agent_skill_not_found');
});

// The box's O(1) presence probe over the REAL HTTP gate — the real auth context, the real router row, the
// real store. `true` is the pointer naming THIS tree over a real tree directory; everything else is
// `false` and the hub runs its full push.
//
// The probe must also be provably READ-ONLY, so this test compares a full recursive listing of the
// store (and the pointer's own bytes) around the call. The listing is taken on a settled store: a
// manifest PUT schedules a GC sweep, so waiting for two identical listings keeps this assertion about
// the PROBE rather than about a sweep racing it.

/** Every path under `target` with its kind and mtime — the "nothing was written" baseline. */
function snapshotStoreDir(target) {
  const out = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const abs = path.join(dir, name);
      const stat = fs.lstatSync(abs);
      out.push(`${path.relative(target, abs)} ${stat.isDirectory() ? 'dir' : 'file'} ${stat.mtimeMs}`);
      if (stat.isDirectory()) walk(abs);
    }
  };
  if (fs.existsSync(target)) walk(target);
  return out;
}

/** Wait until two listings `intervalMs` apart are identical, then return the second one. */
function settledStoreListing(root) {
  let previous = null;
  return waitFor(() => {
    const next = snapshotStoreDir(root);
    const stable = previous !== null && next.length === previous.length && next.every((value, index) => value === previous[index]);
    previous = next;
    return stable;
  }, { intervalMs: 120, timeoutMs: 20_000, label: 'the bundle store listing is stable (no sweep in flight)' })
    .then(() => previous);
}

/**
 * The store root the RUNNING server wrote to, found by the pointer it just wrote for `peerId`: the
 * module-level data dir is process state that earlier in-process tests re-point, so the on-disk
 * evidence is the honest source (and it also proves the pointer landed where this test looks).
 */
function storeRootForPointer(peerId, treeHash) {
  const hits = [];
  const walk = (dir) => {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return; // expected: not every temp path is a readable directory
    }
    for (const name of names) {
      const abs = path.join(dir, name);
      let stat;
      try {
        stat = fs.lstatSync(abs);
      } catch {
        continue; // expected: a file removed under the walk (a concurrent sweep) is simply not it
      }
      if (stat.isDirectory()) {
        walk(abs);
        continue;
      }
      if (name !== `${peerId}.json` || path.basename(dir) !== 'hubs') continue;
      try {
        if (JSON.parse(fs.readFileSync(abs, 'utf8')).treeHash === treeHash) hits.push(path.dirname(dir));
      } catch {
        /* expected: a torn pointer is not the pointer this test just wrote */
      }
    }
  };
  walk(tmpRoot);
  assert.equal(hits.length, 1, `exactly one store names ${treeHash} for ${peerId} (found ${hits.length})`);
  return hits[0];
}

test('GET /api/agent-bundles/have-tree/<T> is false before the manifest PUT, true after, and writes nothing', async () => {
  const bundle = makeBundle([
    { path: 'claude/.claude/skills/parity-skill/SKILL.md', content: 'parity skill body\n' },
    { path: 'codex/parity-skill-codex/SKILL.md', content: 'parity skill codex\n' },
  ]);
  const probePath = `/api/agent-bundles/have-tree/${encodeURIComponent(bundle.treeHash)}`;

  // No peer identity at all: the same 403 every bundle route answers, so an unidentified caller
  // cannot even learn whether this box holds a tree.
  const anonymous = await asLocal('GET', probePath);
  assert.equal(anonymous.status, 403, anonymous.text.slice(0, 300));
  assert.equal(anonymous.json.code, 'agent_bundle_peer_unidentified');

  // A wrong bearer never reaches the route (the auth wall answers first) — never a 200.
  const wrongBearer = await api('GET', probePath, {
    headers: { authorization: `Bearer ${UNKNOWN_TOKEN}`, 'x-ctm-sync-peer': PEER_ID },
  });
  assert.notEqual(wrongBearer.status, 200, wrongBearer.text.slice(0, 300));

  // BEFORE any push of this tree: false. (A pointer to something else — or no pointer — is not a hit.)
  const before = await asPeer('GET', probePath);
  assert.equal(before.status, 200, before.text.slice(0, 300));
  assert.deepEqual(before.json, { present: false }, 'this box has never held this tree');

  // The real hub flow, over the same real HTTP gate: blobs, then the manifest PUT.
  for (const [digest, buffer] of bundle.blobs) {
    const res = await asPeer('PUT', `/api/agent-bundles/blobs/${digest}`, {
      body: buffer,
      headers: { 'content-type': 'application/octet-stream' },
    });
    assert.ok(res.status === 201 || res.status === 200, `${digest}: ${res.text.slice(0, 300)}`);
  }
  const put = await asPeer('PUT', `/api/agent-bundles/manifests/${encodeURIComponent(bundle.treeHash)}`, { body: bundle.manifest });
  assert.equal(put.status, 201, put.text.slice(0, 600));

  // AFTER: true — the pointer names exactly this tree and trees/<hex> is a directory.
  const after = await asPeer('GET', probePath);
  assert.equal(after.status, 200, after.text.slice(0, 300));
  assert.deepEqual(after.json, { present: true });

  // The pointer names ONE tree: a different (never-pushed, well-formed) hash is false on the same box.
  const otherProbe = await asPeer('GET', `/api/agent-bundles/have-tree/sha256%3A${'a'.repeat(64)}`);
  assert.equal(otherProbe.status, 200, otherProbe.text.slice(0, 300));
  assert.deepEqual(otherProbe.json, { present: false }, 'a pointer pair that names another tree is not a hit');

  // READ-ONLY: the whole store listing and the pointer's own bytes are identical across the call.
  const root = storeRootForPointer(PEER_ID, bundle.treeHash);
  const pointerFile = path.join(root, 'hubs', `${PEER_ID}.json`);
  const listingBefore = await settledStoreListing(root);
  const pointerBefore = fs.readFileSync(pointerFile, 'utf8');
  const hit = await asPeer('GET', probePath);
  assert.deepEqual(hit.json, { present: true });
  assert.deepEqual(snapshotStoreDir(root), listingBefore, 'the probe wrote nothing under the store');
  assert.equal(fs.readFileSync(pointerFile, 'utf8'), pointerBefore, 'the hub pointer was not moved or re-written');
  assert.ok(
    fs.statSync(path.join(root, 'trees', bundle.treeHash.replace(/^sha256:/, ''))).isDirectory(),
    'the tree directory is still the directory it was',
  );

  // And a malformed tree hash on the real gate is a 4xx from the store, never a 500.
  const malformed = await asPeer('GET', '/api/agent-bundles/have-tree/not-a-hash');
  assert.ok(malformed.status >= 400 && malformed.status < 500, malformed.text.slice(0, 300));
});

'use strict';

// The HUB→BOX push against a REAL booted CTM (tests/helpers/server-fixture.js, leased port,
// mkdtemp'd data dir). The hub side is lib/agent-bundle/push.js over node's own `fetch`; the box side
// is the real HTTP gate, the real sync-peer auth context (lib/auth-context.js), the real router
// (lib/api/agent-bundles.js) and the real store on disk. Nothing is stubbed but the BUILDER — a
// bundle is constructed here so the test never reads the developer's real `~/.claude`.
//
//   The first push uploads every missing blob and PUTs the manifest; the SECOND push of the
//          same tree in the same process costs exactly ONE request (the `GET /have-tree` probe) and
//          uploads 0 blobs / 0 manifest bytes. A tree the box had garbage-collected is re-pushed in
//          full, because the probe is the authority.
//   The box records WHICH hub created a session: a peer-authenticated WS create writes
//          `agent-bundles/sessions/<id>.json` with the AUTHENTICATED peer id and the tree hash that
//          hub's pointer named at that moment (the push above), and a local (browser/loopback)
//          create writes nothing at all.
//
// The peer bearer this file mints is the same credential the hub dials with (CTM_SYNC_PEER_TOKENS +
// `X-CTM-Sync-Peer`), i.e. `{'sync','peer-control'}` — exactly what the three `admin`+`peerControl`
// rows in lib/auth-rules.js are for.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const WebSocket = require('ws');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const { computeTreeHash } = require('../lib/agent-bundle/build');
const push = require('../lib/agent-bundle/push');
const remoteMachineCreate = require('../lib/remote-machine-create');
const store = require('../lib/agent-bundle/store');
// The store/GC interleaving behind the flake is asserted in-process, at the bottom of this
// file: the box's own sweep and its own blob write are what race, so no server is needed for it.
const gc = require('../lib/agent-bundle/gc');

const HANG_GUARD_MS = hangGuardMsFor(__filename);

const HUB_ID = 'hub-laptop-wp3';
const PEER_TOKEN = 'wp3-peer-bearer-token';
/** A second hub that shares the box's token map but has never pushed a bundle. */
const OTHER_HUB_ID = 'hub-tablet-wp3';
const OTHER_TOKEN = 'wp3-other-peer-token';

/** The hub's call: the peer bearer + the peer id header (the same pair the WS dial carries). */
const PEER_HEADERS = Object.freeze({
  Authorization: `Bearer ${PEER_TOKEN}`,
  'X-CTM-Sync-Peer': HUB_ID,
});

let tmpRoot = '';
let boxDir = '';
let boxHome = '';
let blobDir = '';
let box = null;

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * A real, on-disk bundle: one file per blob under a temp dir (push.js `readFile`s them), plus the
 * canonical entries `computeTreeHash` addresses. `dir` is the bundle's identity — two bundles with
 * different content must not share a tree hash.
 */
function makeBundle(files, dir) {
  const entries = [];
  const blobsByHash = new Map();
  const items = [];
  for (const file of files) {
    const buffer = Buffer.from(file.content, 'utf8');
    const digest = sha256(buffer);
    entries.push({ path: file.path, mode: 0o444, sha256: digest, size: buffer.length });
    if (!blobsByHash.has(digest)) {
      const target = path.join(dir, digest);
      fs.writeFileSync(target, buffer);
      blobsByHash.set(digest, target);
    }
    items.push({ agent: 'claude', kind: 'skill', name: file.path.split('/').pop(), itemHash: digest });
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    treeHash: computeTreeHash(entries),
    entries,
    blobsByHash,
    items,
    heldBack: [],
    bytes: entries.reduce((total, entry) => total + entry.size, 0),
  };
}

/** A fetch wrapper that records the wire traffic push.js produces, so "0 blobs" is provable. */
function countingFetch() {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({
      method: String(init.method || 'GET').toUpperCase(),
      path: new URL(url).pathname,
      contentType: String((init.headers && init.headers['content-type']) || ''),
      bytes: Buffer.isBuffer(init.body) ? init.body.length : 0,
    });
    return fetch(url, init);
  };
  return { calls, impl };
}

/** Drive `pushBundleToBox` at the live box with an injected builder. */
function pushBundle(bundle, options = {}) {
  const counted = countingFetch();
  const buildCalls = [];
  return {
    counted,
    buildCalls,
    run: () => push.pushBundleToBox(
      { instanceId: box.machineInstanceId, url: box.url, displayName: 'box' },
      {
        fetchImpl: counted.impl,
        peerHeaders: PEER_HEADERS,
        targetPlatform: 'linux',
        excludePlugins: [],
        env: { HOME: boxHome },
        homeDir: boxHome,
        build: async (args) => {
          buildCalls.push(args);
          return bundle;
        },
        ...options,
      },
    ),
  };
}

/** The hub's WS dial, replicated here: hello -> client-info -> create, with the peer credential. */
function openBoxSocket(headers) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${box.port}`, headers ? { headers } : undefined);
    const timer = setTimeout(() => {
      try { ws.terminate(); } catch { /* expected: best-effort teardown */ }
      reject(new Error('box websocket handshake timeout'));
    }, HANG_GUARD_MS);
    const onMessage = (raw) => {
      let msg = null;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return; // expected: only JSON frames matter to this handshake
      }
      if (msg.type !== 'hello') return;
      const appVersion = msg.appVersion || {};
      ws.send(JSON.stringify({
        type: 'client-info',
        terminalProtocol: Number(msg.terminalProtocol || appVersion.terminalProtocol || 0),
        assetEpoch: String(appVersion.assetEpoch || ''),
        surface: 'test',
      }));
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(ws);
    };
    ws.on('message', onMessage);
    ws.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** Send one frame and wait for the box's own answer (created / error). */
function createOnBox(ws, frame) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer to ${frame.id}`)), HANG_GUARD_MS);
    const onMessage = (raw) => {
      let msg = null;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return; // expected: ambient frames on the lane
      }
      if (msg.type !== 'created' && msg.type !== 'error') return;
      if (msg.type === 'created' && msg.id !== frame.id) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(msg);
    };
    ws.on('message', onMessage);
    ws.send(JSON.stringify(frame));
  });
}

function sessionRecordPath(sessionId) {
  return path.join(store.storeRoot(boxDir), 'sessions', `${sessionId}.json`);
}

function readJson(target) {
  return JSON.parse(fs.readFileSync(target, 'utf8'));
}

/**
 * The `startup_tasks.args` the box PERSISTED for a session, read straight out of
 * whichever domain file owns that table (`core.db`/`task-manager.db` under a domain split, the base
 * file otherwise). Read-only, and never `journal_mode`-mutating. Returns null when no row
 * exists yet — the create transaction commits after the spawn, so the caller waits for it.
 */
function readStartupTaskArgs(sessionId) {
  const { DatabaseSync } = require('node:sqlite');
  let names = [];
  try {
    names = fs.readdirSync(boxDir).filter((entry) => entry.endsWith('.db'));
  } catch {
    /* expected: the box dir is gone after teardown */
  }
  for (const name of names) {
    let db = null;
    try {
      db = new DatabaseSync(path.join(boxDir, name), { readOnly: true });
      const hasTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='startup_tasks'").get();
      if (hasTable) {
        const row = db.prepare('SELECT args FROM startup_tasks WHERE ctm_session_id = ?').get(sessionId);
        if (row) return String(row.args == null ? '' : row.args);
      }
    } catch {
      /* expected: this domain file is not a database this test can read (empty/wrong file) */
    } finally {
      if (db) db.close();
    }
  }
  return null;
}

/**
 * A `claude` the box can actually spawn: it records its argv and CLAUDE_CODE_PLUGIN_DIRS, then
 * `exec cat` so the PTY stays up. Named `claude` so the box detects the agent type exactly as it
 * detects a real install, and placed under os.tmpdir() — the trusted fixture root of
 * lib/hermetic-agent-launch-guard.js — so NO real Claude CLI is ever launched (repo hard rule).
 */
function writeFakeClaude(receiptPath) {
  const binDir = path.join(tmpRoot, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const target = path.join(binDir, 'claude');
  // The receipt is written to a temp file and renamed into place: the test waits for the receipt to
  // EXIST, and a `>` redirect creates it before printf has written a byte (observed: argv `[]`, and a
  // missing PLUGIN_DIRS line when the read landed between the two writes).
  const partial = `${receiptPath}.partial`;
  fs.writeFileSync(target, [
    '#!/bin/sh',
    `printf '%s\\n' "$@" > ${JSON.stringify(partial)}`,
    `printf 'PLUGIN_DIRS=%s\\n' "\${CLAUDE_CODE_PLUGIN_DIRS:-}" >> ${JSON.stringify(partial)}`,
    `mv ${JSON.stringify(partial)} ${JSON.stringify(receiptPath)}`,
    'exec cat',
    '',
  ].join('\n'));
  fs.chmodSync(target, 0o755);
  return target;
}

/**
 * The GC, from the test side: a materialized tree is 0555 all the way down, so it has to be made
 * writable before `rm` can walk into it (the same dance store.js `_removeTree` does internally).
 */
function removeReadOnlyTree(target) {
  const stack = [target];
  while (stack.length) {
    const dir = stack.pop();
    let dirents = [];
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue; // expected: already gone
    }
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* expected: already gone */
    }
    for (const dirent of dirents) {
      if (dirent.isDirectory()) stack.push(path.join(dir, dirent.name));
    }
  }
  fs.rmSync(target, { recursive: true, force: true });
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-bundle-push-'));
  boxDir = path.join(tmpRoot, 'box');
  boxHome = path.join(tmpRoot, 'home');
  blobDir = path.join(tmpRoot, 'blobs');
  fs.mkdirSync(boxDir, { recursive: true });
  fs.mkdirSync(boxHome, { recursive: true });
  fs.mkdirSync(blobDir, { recursive: true });
  // The box resolves its Memda transcript root at LOAD time and refuses `~/.memda/sessions` in a test
  // context. Name a private one so the boot does not depend on the launcher leaving MEMDA_DATA_DIR
  // in the env (the oss export-layout phase does not; see agent-bundles-route.test.js).
  const sessionsDir = path.join(tmpRoot, 'memda-sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });

  box = await startServer({
    dataDir: boxDir,
    env: {
      HOME: boxHome,
      MEMDA_SESSIONS_DIR: sessionsDir,
      CTM_INSTANCE_TAG: 'ctm-wp3-box',
      // The box authorises the hub by looking the hub's `X-CTM-Sync-Peer` id up in its own map. Both
      // singles are blanked so an inherited credential from the caller's shell cannot authenticate.
      CTM_SYNC_PEER_TOKEN: '',
      CTM_SYNC_PEER_INSTANCE_ID: '',
      CTM_SYNC_PEER_TOKENS: `${HUB_ID}=${PEER_TOKEN},${OTHER_HUB_ID}=${OTHER_TOKEN}`,
    },
    readyTimeoutMs: HANG_GUARD_MS,
  });
  // The machine identity the hub records the push against is the box's OWN minted instance id.
  const manifest = await (await fetch(`${box.url}/api/instance/manifest`)).json();
  box.machineInstanceId = String(
    (manifest && (manifest.instanceId || (manifest.manifest && manifest.manifest.instanceId))) || '',
  );
  assert.ok(box.machineInstanceId, `the box mints an instance id: ${JSON.stringify(manifest).slice(0, 300)}`);
});

after(async () => {
  if (box) await box.stop();
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* expected: best-effort temp cleanup */
  }
});

test('the first push uploads the missing blobs and PUTs the manifest, and the box stores the tree', async () => {
  const bundle = makeBundle([
    { path: 'claude/.claude/skills/alpha/SKILL.md', content: '---\nname: alpha\n---\nalpha body\n' },
    { path: 'claude/.claude/skills/beta/run.sh', content: '#!/bin/sh\necho beta\n' },
    { path: 'plugins/plug/index.js', content: 'module.exports = 1;\n' },
    { path: 'codex/skill/SKILL.md', content: 'codex body\n' },
  ], blobDir);

  const run = pushBundle(bundle);
  const result = await run.run();
  assert.equal(result.ok, true, `the push succeeds: ${JSON.stringify(result)}`);
  assert.equal(result.treeHash, bundle.treeHash);
  assert.equal(result.uploadedBlobs, bundle.blobsByHash.size, 'every unique blob crossed exactly once');
  assert.equal(result.uploadedBytes, bundle.bytes, 'the byte count is the sum of the blobs it sent');
  assert.deepEqual(result.heldBack, [], 'nothing was held back for a linux box');
  assert.deepEqual(run.buildCalls, [{
    targetPlatform: 'linux',
    excludePlugins: [],
    env: { HOME: boxHome },
    homeDir: boxHome,
    // This box's real
    // capabilities route advertises `projects/`, so the hub builds WITH repo-scoped items.
    includeProjects: true,
    // The same route says this box's own
    // launches carry the ctm plugin, so the hub drops the managed names for it.
    boxHasCtmPlugin: true,
  }], 'the bundle is built for the BOX platform, from the hub env the caller passed');

  // The wire shape: one
  // probe, then the small blobs in BATCH POST(s) — no per-blob PUT — then one manifest PUT carrying
  // exactly {schema, treeHash, entries}.
  const paths = run.counted.calls.map((call) => `${call.method} ${call.path}`);
  assert.equal(paths.filter((entry) => entry.endsWith('/api/agent-bundles/missing')).length, 1, JSON.stringify(paths));
  const blobBatches = run.counted.calls.filter(
    (call) => call.method === 'POST' && call.path === '/api/agent-bundles/blobs',
  );
  assert.ok(blobBatches.length >= 1, `the small blobs cross in a batch POST: ${JSON.stringify(paths)}`);
  assert.equal(
    run.counted.calls.filter((call) => call.path.startsWith('/api/agent-bundles/blobs/')).length,
    0,
    `no per-blob PUT for these small blobs: ${JSON.stringify(paths)}`,
  );
  const manifestPuts = run.counted.calls.filter((call) => call.path.startsWith('/api/agent-bundles/manifests/'));
  assert.deepEqual(manifestPuts.map((call) => call.path),
    [`/api/agent-bundles/manifests/${encodeURIComponent(bundle.treeHash)}`],
    'the manifest URL carries the canonical (URL-encoded) tree hash');
  // The manifest the box receives carries the three manifest fields and nothing else. The store
  // re-derives the tree hash, so a hub-side `items`/`blobsByHash`/`heldBack` leak would be visible
  // here as a 422 — this asserts the accepted shape explicitly.
  const manifest = await (await fetch(
    `${box.url}/api/agent-bundles/manifests/${encodeURIComponent(bundle.treeHash)}`,
    { method: 'PUT', headers: { ...PEER_HEADERS, 'content-type': 'application/json' }, body: JSON.stringify({ schema: 1, treeHash: bundle.treeHash, entries: bundle.entries }) },
  )).json();
  assert.deepEqual(manifest, { treeHash: bundle.treeHash, materialized: false }, 'a re-PUT of the same manifest is a no-op 200');

  // On the box: every blob is content-addressed at its own digest, the tree is materialized read-only,
  // and the hub's pointer names the tree it just pushed.
  for (const [digest, source] of bundle.blobsByHash) {
    const stored = path.join(store.storeRoot(boxDir), 'blobs', digest.slice(0, 2), digest);
    assert.equal(fs.readFileSync(stored, 'utf8'), fs.readFileSync(source, 'utf8'), `${digest} is stored verbatim`);
    assert.equal(fs.statSync(stored).mode & 0o777, 0o444, 'blobs are read-only');
  }
  const treeDir = path.join(store.storeRoot(boxDir), 'trees', bundle.treeHash.replace(/^sha256:/, ''));
  assert.equal(fs.readFileSync(path.join(treeDir, 'plugins', 'plug', 'index.js'), 'utf8'), 'module.exports = 1;\n');
  assert.equal(await store.currentHubTree(boxDir, HUB_ID), bundle.treeHash, 'the box keys the pointer by the authenticated hub');
});

test('the second push of the same tree costs ONE request — the probe — and uploads nothing', async () => {
  const bundle = makeBundle([
    { path: 'claude/.claude/skills/alpha/SKILL.md', content: '---\nname: alpha\n---\nalpha body\n' },
    { path: 'claude/.claude/skills/beta/run.sh', content: '#!/bin/sh\necho beta\n' },
    { path: 'plugins/plug/index.js', content: 'module.exports = 1;\n' },
    { path: 'codex/skill/SKILL.md', content: 'codex body\n' },
  ], blobDir);
  // The same content the test above pushed (the blob dir is keyed by digest, so this rebuilds the very
  // same tree hash) — but push.js's cache is per PROCESS, so it has to be treated as "unknown" here
  // and primed by a first push in THIS test.
  push._resetPushCacheForTests();
  const first = pushBundle(bundle);
  assert.equal((await first.run()).ok, true);

  const second = pushBundle(bundle);
  const result = await second.run();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.treeHash, bundle.treeHash);
  assert.equal(result.uploadedBlobs, 0, 'nothing is uploaded twice');
  assert.equal(result.uploadedBytes, 0);
  assert.deepEqual(second.counted.calls.map((call) => `${call.method} ${call.path}`),
    [`GET /api/agent-bundles/have-tree/${encodeURIComponent(bundle.treeHash)}`],
    '0 blobs and 0 manifest bytes — the have-tree probe is the only round trip');
});

test('a tree the box no longer holds is pushed in full again — the probe is the authority', async () => {
  const bundle = makeBundle(
    [{ path: 'claude/.claude/skills/gc/SKILL.md', content: 'gc me\n' }],
    blobDir,
  );
  push._resetPushCacheForTests();
  const first = pushBundle(bundle);
  assert.equal((await first.run()).ok, true, 'prime the cache');
  const digest = bundle.entries[0].sha256;
  const blobPath = path.join(store.storeRoot(boxDir), 'blobs', digest.slice(0, 2), digest);
  assert.ok(fs.existsSync(blobPath));

  // GC of an unreferenced tree: the blob and the tree directory go away, the hub knows nothing.
  fs.rmSync(blobPath);
  removeReadOnlyTree(path.join(store.storeRoot(boxDir), 'trees', bundle.treeHash.replace(/^sha256:/, '')));

  const again = pushBundle(bundle);
  const result = await again.run();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.uploadedBlobs, 1, 'the cached tree is NOT trusted: the box asked for the blob again');
  assert.equal(fs.existsSync(blobPath), true, 'and the box holds it again');
  assert.equal(await store.currentHubTree(boxDir, HUB_ID), bundle.treeHash);
});

/**
 * Deterministically: the store/GC interleaving behind this file's flake.
 *
 * The test above re-pushes a tree the box no longer holds while the sweep push #1 scheduled is STILL
 * RUNNING, and the shard push #1 left behind is EMPTY — so a sweep pass that rmdirs it inside the
 * re-push's `mkdir` -> `open` window made a VALID blob write throw `ENOENT` and the box answer 500
 * `agent_bundle_push_http_500`. Under load several passes land inside one write (one per retry
 * attempt), which is why a bounded retry could not absorb it; the writer now owns its directory
 * (`store.shardWriteInFlight`) and the sweep asks before it rmdirs.
 *
 * In-process, not through the box: the store and the sweep are what race, and this pins them without
 * a server or a sleep. The collision is injected at the only point inside `putBlob` a test can reach
 * — `fsp.open`, patched for this ONE test and restored in `finally` (there is no seam inside a write).
 * Three REAL sweeps run between the write's mkdir and its open.
 */
test('a sweep never removes the shard a blob write is inside, and the next sweep still reaps it', async () => {
  const dir = path.join(tmpRoot, 'shard-in-flight');
  fs.mkdirSync(dir, { recursive: true });
  const buffer = Buffer.from('written while a sweep runs');
  const hex = sha256(buffer);
  const shard = path.join(store.storeRoot(dir), 'blobs', hex.slice(0, 2));
  fs.mkdirSync(shard, { recursive: true }); // an earlier push's blob was deleted: the shard is empty

  const fsp = require('node:fs/promises');
  const realOpen = fsp.open;
  const sweep = () => gc.collectGarbage(dir, { sessionExists: async () => true, report: () => {} });
  let sweeps = 0;
  fsp.open = async (target, ...rest) => {
    if (sweeps < 3 && path.dirname(String(target)) === shard) {
      sweeps += 1;
      await sweep();
    }
    return realOpen.call(fsp, target, ...rest);
  };
  try {
    assert.deepEqual(await store.putBlob(dir, hex, buffer), { stored: true });
  } finally {
    fsp.open = realOpen;
  }

  assert.equal(sweeps, 1, 'the sweep really ran inside the write — the guard kept the shard, not luck');
  assert.equal(fs.existsSync(shard), true, 'the shard the write holds survives the sweep');
  assert.equal(fs.readFileSync(path.join(shard, hex), 'utf8'), buffer.toString(), 'and the blob landed');

  // The litter control is unchanged: once nothing holds the shard, a sweep reaps it as before.
  fs.rmSync(path.join(shard, hex));
  const collected = await sweep();
  assert.equal(collected.removedBlobs, 0, 'the blob was already gone, so there was nothing to collect');
  assert.equal(fs.existsSync(shard), false, 'the emptied shard is still reaped by the next sweep');
});

test('a peer-authenticated create records the hub and the tree it was running; a local create records nothing', async () => {
  const bundle = makeBundle(
    [{ path: 'claude/.claude/skills/recorded/SKILL.md', content: 'recorded\n' }],
    blobDir,
  );
  push._resetPushCacheForTests();
  assert.equal((await pushBundle(bundle).run()).ok, true, 'push first — the create records the CURRENT pointer');

  // The hub's dial: an authenticated peer identity on the WS lane.
  const hubWs = await openBoxSocket(PEER_HEADERS);
  const fromHub = 'wp3-hub-created-session';
  const created = await createOnBox(hubWs, {
    type: 'create', id: fromHub, label: 'wp3 remote create', cmd: '/bin/cat', args: [], cwd: '/tmp', cols: 100, rows: 30,
  });
  assert.equal(created.type, 'created', JSON.stringify(created).slice(0, 300));
  assert.equal(created.id, fromHub, 'the box keeps the hub\'s id (the record is keyed by it)');
  hubWs.close();

  const record = readJson(sessionRecordPath(fromHub));
  assert.equal(record.hubPeerId, HUB_ID, 'the AUTHENTICATED peer id — never a header or body field');
  assert.equal(record.createdTreeHash, bundle.treeHash, 'the hub\'s pointer at create time (the push above)');
  assert.ok(Number.isFinite(record.at) && record.at > 0, 'the record carries a box clock stamp');
  assert.deepEqual(Object.keys(record).sort(), ['at', 'createdTreeHash', 'hubPeerId'], 'nothing else is recorded');

  // A local (browser/loopback) create is nobody's peer: no hub, no tree, no record.
  const localWs = await openBoxSocket(null);
  const localId = 'wp3-local-session';
  const localCreated = await createOnBox(localWs, {
    type: 'create', id: localId, label: 'wp3 local create', cmd: '/bin/cat', args: [], cwd: '/tmp', cols: 100, rows: 30,
  });
  assert.equal(localCreated.type, 'created', JSON.stringify(localCreated).slice(0, 300));
  localWs.close();
  assert.equal(fs.existsSync(sessionRecordPath(localId)), false, 'a local create records no hub');

  // A hub that never pushed still gets a record — with a NULL tree, which is the honest value
  // (`resolveSpawnBundle` re-reads the pointer at spawn, so a null costs nothing).
  const noPushWs = await openBoxSocket({ Authorization: `Bearer ${OTHER_TOKEN}`, 'X-CTM-Sync-Peer': OTHER_HUB_ID });
  const noPushId = 'wp3-hub-created-without-push';
  const noPushCreated = await createOnBox(noPushWs, {
    type: 'create', id: noPushId, label: 'no push yet', cmd: '/bin/cat', args: [], cwd: '/tmp', cols: 100, rows: 30,
  });
  assert.equal(noPushCreated.type, 'created', JSON.stringify(noPushCreated).slice(0, 300));
  noPushWs.close();
  const noPushRecord = readJson(sessionRecordPath(noPushId));
  assert.equal(noPushRecord.hubPeerId, OTHER_HUB_ID, 'the record names the hub that created THIS session');
  assert.equal(noPushRecord.createdTreeHash, null, 'a hub that has never pushed has no tree to record');
  assert.equal(await store.currentHubTree(boxDir, OTHER_HUB_ID), null);
});

test('a hub-created Claude session spawns with --add-dir <tree>/claude + CLAUDE_CODE_PLUGIN_DIRS, and its stored args stay clean', async () => {
  const bundle = makeBundle([{ path: 'claude/.claude/skills/spawned/SKILL.md', content: 'spawned\n' }], blobDir);
  push._resetPushCacheForTests();
  assert.equal((await pushBundle(bundle).run()).ok, true, 'the hub pushes first — the create records this tree');

  const receiptPath = path.join(tmpRoot, 'claude-spawn-receipt.txt');
  const fakeClaude = writeFakeClaude(receiptPath);

  const hubWs = await openBoxSocket(PEER_HEADERS);
  const sessionId = 'wp4-hub-claude-session';
  const created = await createOnBox(hubWs, {
    type: 'create', id: sessionId, label: 'wp4 bundle spawn', cmd: fakeClaude, args: [], cwd: '/tmp', cols: 100, rows: 30,
  });
  hubWs.close();
  assert.equal(created.type, 'created', `the box accepts a hub-forwarded Claude create: ${JSON.stringify(created).slice(0, 300)}`);

  // The box spawned OUR fixture: it wrote its own argv before holding the PTY open.
  await waitFor(() => fs.existsSync(receiptPath), {
    label: 'the fake claude fixture wrote its receipt', timeoutMs: HANG_GUARD_MS,
  });
  const lines = fs.readFileSync(receiptPath, 'utf8').split('\n');
  const pluginLine = lines.find((line) => line.startsWith('PLUGIN_DIRS='));
  const argv = lines.filter((line) => line !== '' && !line.startsWith('PLUGIN_DIRS='));
  const treeDir = path.join(store.storeRoot(boxDir), 'trees', bundle.treeHash.replace(/^sha256:/, ''));

  // The pair is present, points at the hub's CURRENT tree, and is terminated by an option (or the
  // end of the argv) so a following positional prompt can never be swallowed by variadic --add-dir.
  const addDirAt = argv.indexOf('--add-dir');
  assert.ok(addDirAt >= 0, `argv carries --add-dir: ${JSON.stringify(argv)}`);
  assert.equal(argv[addDirAt + 1], path.join(treeDir, 'claude'), `argv: ${JSON.stringify(argv)}`);
  const after = argv[addDirAt + 2];
  assert.ok(after === undefined || after.startsWith('-'), `nothing positional directly follows --add-dir (got ${after})`);
  // env: the parent-folder form, ours (nothing pre-existing on this box).
  assert.equal(pluginLine, `PLUGIN_DIRS=${path.join(treeDir, 'plugins')}`);

  // The overlay is spawn-only. The persisted row — `startup_tasks.args`, what a restore
  // replays — must carry no bundle path at all. (The row commits inside the create transaction, i.e.
  // after the spawn, so wait for it.)
  await waitFor(() => readStartupTaskArgs(sessionId) !== null, {
    label: `startup_tasks row for ${sessionId}`, timeoutMs: HANG_GUARD_MS,
  });
  const storedArgs = readStartupTaskArgs(sessionId);
  assert.ok(!storedArgs.includes('agent-bundles'), `persisted args must not name the bundle: ${storedArgs}`);
});

// ── The PUSH and the
// CREATE dial to a LAN-PAIRED machine carry its saved pin.
//
// A machine paired over the LAN is reached at its private-LAN https origin, whose leaf is self-signed.
// The push used to hand that origin to the caller's plain fetch, so its FIRST request
// (`GET /api/agent-bundles/capabilities` / `POST /api/agent-bundles/missing`) was refused by NAME
// before TLS (`machine_tls_pin_missing`) and the create on the hub never even reached its dial
// (`connectMs=-1` on the [remote-create] line). Every request of a push now rides the ONE pin
// transport (`lib/peer-transport.js#peerFetch`) under the machine row, and the create's own WS dial
// resolves the same row — so a LAN-paired box is dialled under its pin, and a row that pins nothing
// for that origin still reads as itself instead of a bare network fault.
//
// These two tests are hermetic: the pinned dial is INJECTED (a spy for the push; a fake WebSocket
// class for the dial), so no socket is ever opened and no literal private address is written here.

/** A private IPv4 built at run time — never a literal private address in this file. */
const ip = (...octets) => octets.join('.');

/** The push's own routes, answered as real `Response` objects so an injected dial needs no server. */
function bundleReply(url) {
  const pathname = new URL(url).pathname;
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  if (pathname === '/api/agent-bundles/capabilities') return json(200, { prefixes: push.LEGACY_BOX_PREFIXES, ctmPlugin: false });
  if (pathname.startsWith('/api/agent-bundles/have-tree/')) return json(200, { present: false });
  if (pathname === '/api/agent-bundles/missing') return json(200, { missing: [] });
  if (pathname.startsWith('/api/agent-bundles/manifests/')) return json(201, { materialized: true });
  return json(404, { code: 'unknown_route' });
}

test('every request of a push to a LAN-paired row rides the pin transport, and none the bare fetch', async () => {
  const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-push-pin-'));
  try {
    push._resetPushCacheForTests();
    const lanOrigin = `https://${ip(10, 4, 0, 5)}:4443`;
    const row = {
      instanceId: 'ctm-LAN-push-11c',
      displayName: 'LAN Laptop',
      url: lanOrigin,
      lanTls: { fingerprint: 'a1'.repeat(32), urls: [lanOrigin] },
    };
    const bundle = makeBundle([{ path: 'claude/.claude/skills/pinned/SKILL.md', content: 'pinned\n' }], bundleDir);
    const bare = [];
    const pinned = [];

    const result = await push.pushBundleToBox(
      { instanceId: row.instanceId, url: row.url, displayName: row.displayName },
      {
        // The caller's own fetch: for a LAN-paired row it must NEVER be reached (that is the dial that
        // was refused `machine_tls_pin_missing` in production).
        fetchImpl: (url) => {
          bare.push(String(url));
          return Promise.reject(new Error('the bare fetch must not dial a private-LAN origin'));
        },
        peerFetch: (url, init, options) => {
          pinned.push({ url: String(url), options });
          return Promise.resolve(bundleReply(url));
        },
        peerHeaders: PEER_HEADERS,
        targetPlatform: 'linux',
        row,
        env: { HOME: boxHome },
        homeDir: boxHome,
        build: async () => bundle,
      },
    );

    assert.equal(result.ok, true, `the push completes over the pinned dial: ${JSON.stringify(result)}`);
    assert.deepEqual(bare, [], 'not one push request went through the bare fetch');
    assert.deepEqual(pinned.map((call) => new URL(call.url).pathname), [
      '/api/agent-bundles/capabilities',
      `/api/agent-bundles/have-tree/${encodeURIComponent(bundle.treeHash)}`,
      '/api/agent-bundles/missing',
      `/api/agent-bundles/manifests/${encodeURIComponent(bundle.treeHash)}`,
    ], 'every leg of the push (probe, presence, missing, manifest) rides the pin transport');
    for (const call of pinned) {
      assert.equal(new URL(call.url).origin, new URL(lanOrigin).origin, 'and every leg is dialled at the row url');
      assert.equal(call.options.row, row, 'the row rides the dial so peerFetch can enforce its pin');
      assert.equal(typeof call.options.fetchImpl, 'function', 'the caller\'s fetch is handed over as the non-LAN fallback');
    }
  } finally {
    fs.rmSync(bundleDir, { recursive: true, force: true });
  }
});

test('a row with no pin — and no row at all — still dials through the caller\'s own fetch', async () => {
  const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-push-plain-'));
  try {
    push._resetPushCacheForTests();
    // A public/tailnet origin: a NAME, so it is nobody's LAN dial and `peerFetch` hands it straight to
    // the caller's fetch (this module never re-routes a dial).
    const publicUrl = `https://${'box' + ip(203, 0, 113, 7)}.example.test:8443`;
    const bare = [];
    const fetchImpl = (url) => {
      bare.push(new URL(url).pathname);
      return Promise.resolve(bundleReply(url));
    };
    const bundle = makeBundle([{ path: 'claude/.claude/skills/plain/SKILL.md', content: 'plain\n' }], bundleDir);

    // (a) a row that carries no lanTls block at all: peerFetch still delegates, so the fetch is dialled.
    const withRow = await push.pushBundleToBox(
      { instanceId: 'ctm-public-row-11c', url: publicUrl },
      {
        fetchImpl,
        peerHeaders: PEER_HEADERS,
        targetPlatform: 'linux',
        row: { instanceId: 'ctm-public-row-11c', url: publicUrl },
        env: { HOME: boxHome },
        homeDir: boxHome,
        build: async () => bundle,
      },
    );
    assert.equal(withRow.ok, true, JSON.stringify(withRow));
    assert.ok(bare.length >= 3, `a pinned-row push dials the caller's fetch for a non-LAN url: ${JSON.stringify(bare)}`);

    // (b) no row at all: the pin transport is never even reached — today's behaviour, byte for byte.
    bare.length = 0;
    push._resetPushCacheForTests();
    const noRow = await push.pushBundleToBox(
      { instanceId: 'ctm-public-row-11c-2', url: publicUrl },
      {
        fetchImpl,
        peerFetch: () => { throw new Error('the pin transport must not be reached when the caller holds no row'); },
        peerHeaders: PEER_HEADERS,
        targetPlatform: 'linux',
        env: { HOME: boxHome },
        homeDir: boxHome,
        build: async () => bundle,
      },
    );
    assert.equal(noRow.ok, true, JSON.stringify(noRow));
    assert.ok(bare.length >= 3, 'every request went through the caller\'s own fetch');
  } finally {
    fs.rmSync(bundleDir, { recursive: true, force: true });
  }
});

test('a push to a LAN row the hub cannot pin NAMES the refusal (machine_tls_pin_missing), never a bare network fault', async () => {
  const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-push-unpinned-'));
  try {
    push._resetPushCacheForTests();
    const lanOrigin = `https://${ip(192, 168, 44, 9)}:9443`;
    const bare = [];
    const bundle = makeBundle([{ path: 'claude/.claude/skills/unpinned/SKILL.md', content: 'unpinned\n' }], bundleDir);

    // The row advertises NO pin for this origin (the hub never learned it — the live symptom). The dial
    // is refused before a socket opens, and that refusal is the code the operator must read.
    const result = await push.pushBundleToBox(
      { instanceId: 'ctm-LAN-unpinned-11c', url: lanOrigin },
      {
        fetchImpl: (url) => {
          bare.push(String(url));
          return Promise.reject(new Error('fetch failed'));
        },
        peerHeaders: PEER_HEADERS,
        targetPlatform: 'linux',
        row: { instanceId: 'ctm-LAN-unpinned-11c', url: lanOrigin },
        env: { HOME: boxHome },
        homeDir: boxHome,
        build: async () => bundle,
      },
    );
    assert.equal(result.ok, false);
    assert.equal(result.code, 'machine_tls_pin_missing',
      'the row pushError must name the pin fault, not the generic agent_bundle_push_network');
    assert.deepEqual(bare, [], 'an origin the row cannot pin is never handed to the bare fetch');
  } finally {
    fs.rmSync(bundleDir, { recursive: true, force: true });
  }
});

test('a remote create to a LAN-paired row dials the box under its pin and never machine_tls_pin_missing', async () => {
  const lanOrigin = `https://${ip(10, 4, 0, 5)}:4443`;
  const pin = 'b7'.repeat(32); // a canonical 64-hex pin
  const row = {
    instanceId: 'ctm-LAN-create-11c',
    displayName: 'LAN Laptop',
    url: lanOrigin,
    enabled: true,
    health: 'reachable',
    lanTls: { fingerprint: pin, urls: [lanOrigin] },
  };
  const dials = [];
  class FakeBoxSocket extends EventEmitter {
    constructor(url, options) {
      super();
      this.url = url;
      this.options = options;
      this.sent = [];
      dials.push(this);
    }
    send(raw) { this.sent.push(JSON.parse(raw)); }
    close() { this.emit('close'); }
    terminate() { /* expected: nothing is open in this fake */ }
  }
  const pushes = [];
  const deps = {
    env: { CTM_INSTANCE_ID: '', CTM_INSTANCE_TAG: 'ctm-hub-11c' },
    db: {},
    registry: {
      listMachines: () => ({ machines: [row], hubNetworkSuspect: false }),
      manifestHostFor: () => ({ os: 'linux', arch: 'arm64', hostname: 'lan-laptop' }),
    },
    authHeaders: () => ({ Authorization: 'Bearer test-peer-token', 'X-CTM-Sync-Peer': 'ctm-hub-11c' }),
    WebSocket: FakeBoxSocket,
    agentBundleExcludePlugins: () => [],
    pushAgentBundle: async (machine, options) => {
      pushes.push({ machine, options });
      return { ok: true, treeHash: `sha256:${'c3'.repeat(32)}`, sentCount: 0, heldBack: [] };
    },
  };
  const frames = [];
  const ctx = { ws: { readyState: 1 }, send: (raw) => frames.push(JSON.parse(raw)) };

  const pending = remoteMachineCreate.forwardRemoteCreate(ctx, {
    type: 'create',
    id: 'wp11c-lan-create-1',
    machine: row.instanceId,
    label: 'lan create',
    cmd: '/bin/cat',
    args: [],
    cwd: '/tmp',
    cols: 100,
    rows: 30,
    agentType: 'claude',
  }, deps);

  // The push runs before the dial and must carry the row, so the SAME pin decides both.
  await waitFor(() => pushes.length === 1, { label: 'the bundle push ran', timeoutMs: HANG_GUARD_MS });
  assert.equal(pushes[0].options.row, row, 'the row rides the push, so the bundle dial is pinned too');

  await waitFor(() => dials.length === 1, { label: 'the box dial opened', timeoutMs: HANG_GUARD_MS });
  const dial = dials[0];
  assert.equal(dial.url, `wss://${ip(10, 4, 0, 5)}:4443/ws`, 'the create dials the row\'s LAN origin over wss');
  assert.equal(dial.options.rejectUnauthorized, false,
    'the private-LAN dial is verified against the row pin, not the CA store');
  assert.equal(typeof dial.options.createConnection, 'function', 'the pin is enforced in the connection factory');
  assert.equal(typeof dial.options.checkServerIdentity, 'function', 'and again at the identity check');

  // The box answers its handshake: the create must complete, and no code may blame the pin.
  dial.emit('open');
  dial.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } })));
  dial.emit('message', Buffer.from(JSON.stringify({ type: 'created', id: 'box-lan-session-1' })));
  const result = await pending;
  assert.equal(result.ok, true, `the create forwards over the pinned dial: ${JSON.stringify(result)}`);
  assert.notEqual(result.code, 'machine_tls_pin_missing', 'a row that holds a valid pin is never refused for one');
  assert.equal(frames[0].type, 'created');
});

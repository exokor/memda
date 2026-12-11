'use strict';

// lib/agent-bundle/store.js — the box-side content store and manifest materializer.
//
// Every manifest below is built with the REAL computeTreeHash (lib/agent-bundle/build.js), so the
// hash the store re-derives is the hash a hub actually sends; nothing here re-implements the hash and
// a divergence between the two implementations fails here.
//
//   wrong-hash blob  -> agent_bundle_blob_hash_mismatch, nothing stored
//   Manifest before blobs -> agent_bundle_blobs_missing with exactly the missing hexes
//   Recomputed tree hash != URL hash -> agent_bundle_tree_hash_mismatch
//   Entry path with .., absolute, backslash, empty segment or outside the three prefixes
//          -> agent_bundle_path_invalid (and the same for duplicate paths / bad mode / bad size)
//   re-PUT of a materialized tree -> materialized:false, hub pointer moved (new `at`)
//   Materialized files 0444/0555 per entry, dirs 0555
//   A simulated macOS <=15 rename(2) (EACCES for a dir denying owner write) does not stop a
//          tree from materializing: the temp root is renamed while still writable and locked after
//   A re-PUT re-locks a tree root a crash left writable (materialized:false, root 0555)
//   BOX_BUNDLE_CAPABILITIES.prefixes is exactly PATH_PREFIXES (one constant, no drift)
//   The capabilities answer carries ctmPlugin from CTM_SKILLS_PLUGIN
//   A `projects/<1..2 home segments>/.claude/skills/<n>/<file>` entry is the ONLY accepted
//          `projects/` shape; projectRootsOf names those roots
//   empty peer -> agent_bundle_peer_unidentified and NOTHING written; resolveSpawnBundle follows the
//   hub's CURRENT pointer, not the session's createdTreeHash, and carries `projectRoots`
//
// No process.env is written at module scope and every path is inside a mkdtemp'd root.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const store = require('../lib/agent-bundle/store');
const { computeTreeHash } = require('../lib/agent-bundle/build');

const PEER = 'hub-laptop-1';
let tmpRoot = '';
let dataDir = '';
let idleDir = '';

/** A fresh, empty data dir under the file's mkdtemp'd root. */
function freshDir(label) {
  const dir = path.join(tmpRoot, `${label}-data`);
  fs.mkdirSync(dir, { recursive: false });
  return dir;
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function comparePaths(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * One hub-style bundle: the manifest the hub would PUT, plus the blob buffers it would have uploaded
 * first. The entry list is normalized exactly as build.js emits it (sorted by path, four keys), so
 * computeTreeHash over it is the hash the hub sends.
 */
function makeBundle(files) {
  const entries = [];
  const blobs = new Map();
  for (const file of files) {
    const buffer = Buffer.from(file.content);
    const digest = sha256(buffer);
    entries.push({ path: file.path, mode: file.mode == null ? 0o444 : file.mode, sha256: digest, size: buffer.length });
    if (!blobs.has(digest)) blobs.set(digest, buffer);
  }
  entries.sort((a, b) => comparePaths(a.path, b.path));
  return {
    manifest: { schema: 1, entries: entries.map((entry) => ({ ...entry })), items: [], heldBack: [] },
    treeHash: computeTreeHash(entries),
    blobs,
  };
}

async function putBundleBlobs(dir, bundle, skip = new Set()) {
  for (const [digest, buffer] of bundle.blobs) {
    if (skip.has(digest)) continue;
    await store.putBlob(dir, digest, buffer);
  }
}

function treeDirFor(dir, treeHash) {
  return path.join(store.storeRoot(dir), 'trees', treeHash.replace(/^sha256:/, ''));
}

function hubPointerPath(dir, peerInstanceId) {
  return path.join(store.storeRoot(dir), 'hubs', `${peerInstanceId}.json`);
}

function readPointer(dir, peerInstanceId) {
  return JSON.parse(fs.readFileSync(hubPointerPath(dir, peerInstanceId), 'utf8'));
}

/** Read-only dirs (0555) refuse unlink, so make the tree writable before the temp root goes away. */
function chmodWritable(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch {
    /* expected: the path is already gone */
    return;
  }
  if (!stat.isDirectory()) return;
  try {
    fs.chmodSync(target, 0o700);
  } catch {
    /* expected: an already-removed dir needs no chmod */
  }
  for (const name of fs.readdirSync(target)) chmodWritable(path.join(target, name));
}

function assertBundleError(promiseFactory, code, status) {
  return assert.rejects(promiseFactory, (error) => {
    assert.ok(error instanceof store.AgentBundleError, `expected AgentBundleError, got ${error && error.name}: ${error && error.message}`);
    assert.equal(error.code, code, 'error code');
    assert.equal(error.status, status, 'error status');
    return true;
  });
}

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-bundle-store-'));
  dataDir = path.join(tmpRoot, 'data');
  idleDir = path.join(tmpRoot, 'idle');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(idleDir, { recursive: true });
});

after(() => {
  chmodWritable(tmpRoot);
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* expected: best-effort temp cleanup */
  }
});

test('storeRoot names the one directory the whole store lives under', () => {
  assert.equal(store.storeRoot('/tmp/x'), path.join('/tmp/x', 'agent-bundles'));
});

test('missingBlobs reports only what is absent, in input order and deduped', async () => {
  const present = Buffer.from('present');
  const presentHex = sha256(present);
  await store.putBlob(dataDir, presentHex, present);
  const other = sha256(Buffer.from('other'));
  const third = sha256(Buffer.from('third'));
  assert.deepEqual(await store.missingBlobs(dataDir, [other, presentHex, other, third]), [other, third]);
  assert.deepEqual(await store.missingBlobs(dataDir, []), []);
  assert.deepEqual(await store.missingBlobs(idleDir, []), []);
  await assertBundleError(() => store.missingBlobs(dataDir, ['not-a-hash']), 'agent_bundle_path_invalid', 422);
});

test('a blob whose bytes do not hash to the URL hex is refused and stores nothing', async () => {
  // A data dir of its own: "nothing was written" is only provable against an empty store.
  const fresh = path.join(tmpRoot, 'wrong-hash-fresh');
  fs.mkdirSync(fresh, { recursive: true });
  const hex = sha256(Buffer.from('claimed bytes'));
  await assertBundleError(
    () => store.putBlob(fresh, hex, Buffer.from('different bytes')),
    'agent_bundle_blob_hash_mismatch',
    422,
  );
  assert.equal(fs.existsSync(path.join(store.storeRoot(fresh), 'blobs')), false, 'nothing was written');
  await assertBundleError(() => store.putBlob(fresh, 'nope', Buffer.from('x')), 'agent_bundle_path_invalid', 422);
});

test('a correct blob is written once; the second PUT reports stored:false', async () => {
  const buffer = Buffer.from('idempotent blob');
  const hex = sha256(buffer);
  assert.deepEqual(await store.putBlob(dataDir, hex, buffer), { stored: true });
  assert.deepEqual(await store.putBlob(idleDir, hex, buffer), { stored: true });
  assert.deepEqual(await store.putBlob(idleDir, hex, buffer), { stored: false });
  const onDisk = path.join(store.storeRoot(idleDir), 'blobs', hex.slice(0, 2), hex);
  assert.equal(fs.readFileSync(onDisk, 'utf8'), 'idempotent blob');
  assert.equal(fs.statSync(onDisk).mode & 0o777, 0o444, 'blobs are 0444');
});

test('a GC rmdir of the empty shard between mkdir and open is absorbed — the blob still lands', async () => {
  const fsp = require('node:fs/promises');
  const buffer = Buffer.from('shard raced by gc');
  const hex = sha256(buffer);
  const shard = path.join(store.storeRoot(idleDir), 'blobs', hex.slice(0, 2));
  const realOpen = fsp.open;
  let raced = 0;
  fsp.open = async function (...args) {
    if (raced === 0 && String(args[0]).startsWith(shard)) {
      raced += 1;
      fs.rmSync(shard, { recursive: true, force: true }); // what gc.js step 5 does to an empty shard
    }
    return realOpen.apply(this, args);
  };
  try {
    assert.deepEqual(await store.putBlob(idleDir, hex, buffer), { stored: true });
  } finally {
    fsp.open = realOpen;
  }
  assert.equal(raced, 1, 'the shard really vanished once');
  assert.equal(fs.readFileSync(path.join(shard, hex), 'utf8'), 'shard raced by gc');
});

test('a manifest before its blobs is refused with exactly the missing hexes (409)', async () => {
  const bundle = makeBundle([
    { path: 'claude/.claude/skills/alpha/SKILL.md', content: 'alpha' },
    { path: 'claude/.claude/skills/beta/SKILL.md', content: 'beta' },
  ]);
  const missingHex = bundle.manifest.entries[1].sha256;
  await putBundleBlobs(dataDir, bundle, new Set([missingHex]));
  await assert.rejects(
    () => store.putManifest(dataDir, bundle.treeHash, bundle.manifest, { peerInstanceId: PEER }),
    (error) => {
      assert.equal(error.code, 'agent_bundle_blobs_missing');
      assert.equal(error.status, 409);
      assert.deepEqual(error.missing, [missingHex], 'exactly the absent blob, sorted');
      return true;
    },
  );
  assert.equal(fs.existsSync(treeDirFor(dataDir, bundle.treeHash)), false, 'no tree was materialized');
  assert.equal(fs.existsSync(hubPointerPath(dataDir, PEER)), false, 'no pointer was moved');
});

test('a manifest whose recomputed tree hash differs from the URL hash is refused (422)', async () => {
  const bundle = makeBundle([{ path: 'claude/.claude/skills/alpha/SKILL.md', content: 'alpha' }]);
  await putBundleBlobs(dataDir, bundle);
  const wrongHash = `sha256:${'0'.repeat(64)}`;
  await assertBundleError(
    () => store.putManifest(dataDir, wrongHash, bundle.manifest, { peerInstanceId: PEER }),
    'agent_bundle_tree_hash_mismatch',
    422,
  );
  // A manifest whose declared size disagrees with the bytes on disk is the same refusal.
  const tampered = { schema: 1, entries: bundle.manifest.entries.map((entry) => ({ ...entry, size: entry.size + 1 })), items: [] };
  await assertBundleError(
    () => store.putManifest(dataDir, computeTreeHash(tampered.entries), tampered, { peerInstanceId: PEER }),
    'agent_bundle_tree_hash_mismatch',
    422,
  );
  // Schema and shape are refused as bad paths, not as hash mismatches.
  await assertBundleError(
    () => store.putManifest(dataDir, bundle.treeHash, { schema: 2, entries: bundle.manifest.entries }, { peerInstanceId: PEER }),
    'agent_bundle_path_invalid',
    422,
  );
});

test('paths that escape the tree, or leave the three roots, are refused (422)', async () => {
  const badPaths = [
    'claude/.claude/skills/../../etc/passwd',
    '/claude/.claude/skills/alpha/SKILL.md',
    'plugins\\evil\\index.js',
    'evil/index.js',
    'codex//evil/SKILL.md',
    'claude/.claude/skills/./SKILL.md',
  ];
  for (const badPath of badPaths) {
    const bundle = makeBundle([{ path: badPath, content: 'x' }]);
    await assertBundleError(
      () => store.putManifest(idleDir, bundle.treeHash, bundle.manifest, { peerInstanceId: PEER }),
      'agent_bundle_path_invalid',
      422,
    );
  }
  // Duplicate paths, a mode outside {0444,0555}, a negative size and a non-hex sha256 are the same code.
  const duplicate = makeBundle([
    { path: 'plugins/dup/index.js', content: 'a' },
    { path: 'plugins/dup/index.js', content: 'b' },
  ]);
  await assertBundleError(
    () => store.putManifest(idleDir, duplicate.treeHash, duplicate.manifest, { peerInstanceId: PEER }),
    'agent_bundle_path_invalid',
    422,
  );
  const base = makeBundle([{ path: 'plugins/one/index.js', content: 'a' }]).manifest.entries[0];
  const variants = [
    { ...base, mode: 0o644 },
    { ...base, size: -1 },
    { ...base, sha256: 'zz' },
    { ...base, path: 42 },
  ];
  for (const entry of variants) {
    await assertBundleError(
      () => store.putManifest(idleDir, computeTreeHash([entry]), { schema: 1, entries: [entry] }, { peerInstanceId: PEER }),
      'agent_bundle_path_invalid',
      422,
    );
  }
});

// `projects/`
// is a FOURTH accepted root, but only in the one shape a home-relative repo can produce.
test('a `projects/` entry is accepted only as <1..2 home segments>/.claude/skills/<n>/<file>', async () => {
  // Its own data dir: this test materializes, and the peer-identity test below asserts a store that
  // was never written to at all.
  const dir = freshDir('projects-shape');
  const good = makeBundle([
    { path: 'projects/ws/project/.claude/skills/t/SKILL.md', content: 't' },
    { path: 'projects/ws/work/.claude/skills/t/notes.md', content: 'n' },
  ]);
  await putBundleBlobs(dir, good);
  const put = await store.putManifest(dir, good.treeHash, good.manifest, { peerInstanceId: PEER });
  assert.deepEqual(put, { treeHash: good.treeHash, materialized: true });
  assert.deepEqual(
    store.projectRootsOf(good.manifest.entries),
    ['ws/project', 'ws/work'],
    'the roots are the one-or-two home-relative segments, sorted and deduped',
  );

  const badPaths = [
    'projects/../x/.claude/skills/t/SKILL.md', // escapes the tree (rejected by the segment rules)
    'projects/a/b/c/.claude/skills/t/SKILL.md', // depth 3: no home has three repo levels
    'projects/.x/.claude/skills/t/SKILL.md', // a dot segment is never a repo
    'projects/ws/.x/.claude/skills/t/SKILL.md', // …at either depth
    'projects/ws/project/.claude/commands/t.md', // repo commands ship as skills, not under commands/
    'projects/.claude/skills/t/SKILL.md', // zero home segments
    'projects/ws/project/.claude/skills/t', // a file is required under the skill dir
    'projects/ws/project/skills/t/SKILL.md', // the `.claude/` level is not optional
  ];
  for (const badPath of badPaths) {
    const bundle = makeBundle([{ path: badPath, content: 'x' }]);
    await assertBundleError(
      () => store.putManifest(dir, bundle.treeHash, bundle.manifest, { peerInstanceId: PEER }),
      'agent_bundle_path_invalid',
      422,
    );
  }
  assert.deepEqual(store.projectRootsOf(good.manifest.entries.slice(1)), ['ws/work'], 'a single-command tree still names its root');
  assert.deepEqual(store.projectRootsOf([]), []);
  assert.deepEqual(store.projectRootsOf(undefined), [], 'no manifest entries is no roots, never a throw');
});

// A manifest copy that is GONE and one that cannot be READ are both "no repo roots".
// The base bundle must still resolve — losing the repo layer is a degradation, never a lost session.
test('_bundleForHub answers projectRoots:[] for a missing or unreadable manifest copy', async () => {
  const dir = freshDir('manifest-copy-gone');
  const peer = 'hub-roots';
  const bundle = makeBundle([
    { path: 'claude/.claude/skills/base/SKILL.md', content: 'base' },
    { path: 'projects/ws/project/.claude/skills/t/SKILL.md', content: 't' },
  ]);
  await putBundleBlobs(dir, bundle);
  await store.putManifest(dir, bundle.treeHash, bundle.manifest, { peerInstanceId: peer });
  const manifestCopy = path.join(store.storeRoot(dir), 'trees', `${bundle.treeHash.slice('sha256:'.length)}.manifest.json`);
  assert.ok(fs.existsSync(manifestCopy), 'putManifest keeps the copy this reads');
  assert.deepEqual(await store.resolveSpawnBundle(dir, 'sess-roots'), {
    treeDir: treeDirFor(dir, bundle.treeHash),
    treeHash: bundle.treeHash,
    hubPeerId: peer,
    projectRoots: ['ws/project'],
  });

  fs.rmSync(manifestCopy);
  const gone = await store.resolveSpawnBundle(dir, 'sess-roots');
  assert.deepEqual(gone.projectRoots, [], 'ENOENT is "no roots", not "no bundle"');
  assert.equal(gone.treeDir, treeDirFor(dir, bundle.treeHash), 'the base bundle still resolves');

  // A non-ENOENT read fault (here: the copy is a directory, EISDIR) must be absorbed the same way.
  fs.mkdirSync(manifestCopy);
  const torn = await store.resolveSpawnBundle(dir, 'sess-roots');
  assert.deepEqual(torn.projectRoots, []);
  assert.equal(torn.treeHash, bundle.treeHash);
});

// The box ADVERTISES exactly the prefix list its own validator enforces. Derived from
// one constant, so this test fails the moment the two are hand-edited apart.
test('BOX_BUNDLE_CAPABILITIES.prefixes is exactly PATH_PREFIXES, and `projects/` is in it', () => {
  assert.deepEqual(store.BOX_BUNDLE_CAPABILITIES.prefixes, store.PATH_PREFIXES);
  assert.deepEqual(store.BOX_BUNDLE_CAPABILITIES.prefixes, ['claude/.claude/skills/', 'plugins/', 'codex/', 'projects/']);
  assert.ok(Object.isFrozen(store.BOX_BUNDLE_CAPABILITIES));
});

/**
 * The same route now advertises
 * whether THIS box's own launches carry the ctm plugin (`--plugin-dir`). The hub reads it to decide
 * whether the CTM-managed skill names may be dropped from the bundle — a box whose release predates the
 * plugin says false, and gets the hub's plugin-tree skills instead, which is what makes `/sa` resolve.
 *
 * The handler is driven directly (a fake `res`), so the assertion is exactly the answer object; the
 * route's auth rule and peer gate are pinned by tests-integration/agent-bundles-route.test.js.
 */
test('GET /capabilities advertises ctmPlugin from this box’s flag, prefixes unchanged', async () => {
  const { handleCapabilities } = require('../lib/api/agent-bundles');
  const previous = process.env.CTM_SKILLS_PLUGIN;
  /** The one JSON answer `_send` writes for this request. */
  const call = async (req) => {
    const res = {
      status: 0,
      body: null,
      writeHead(status) { this.status = status; },
      end(payload) { this.body = JSON.parse(payload); },
    };
    await handleCapabilities(req, res);
    return res;
  };
  try {
    delete process.env.CTM_SKILLS_PLUGIN; // the default: the plugin lane is on
    const on = await call({ ctmAuth: { peerInstanceId: PEER } });
    assert.equal(on.status, 200);
    assert.deepEqual(on.body.prefixes, store.BOX_BUNDLE_CAPABILITIES.prefixes, 'prefixes is unchanged');
    assert.equal(on.body.ctmPlugin, true);

    process.env.CTM_SKILLS_PLUGIN = '0';
    const off = await call({ ctmAuth: { peerInstanceId: PEER } });
    assert.equal(off.status, 200);
    assert.equal(off.body.ctmPlugin, false, 'CTM_SKILLS_PLUGIN=0: this box launches no --plugin-dir');
    assert.deepEqual(off.body.prefixes, store.BOX_BUNDLE_CAPABILITIES.prefixes, 'prefixes is unchanged by the new field');

    // The peer gate still comes first: an unidentified caller learns nothing, not even the flag.
    const anon = await call({});
    assert.equal(anon.status, 403);
    assert.deepEqual(anon.body, { code: 'agent_bundle_peer_unidentified' });
  } finally {
    if (previous === undefined) delete process.env.CTM_SKILLS_PLUGIN;
    else process.env.CTM_SKILLS_PLUGIN = previous;
  }
});

test('an empty or malformed peer identity is refused before anything is written', async () => {
  const bundle = makeBundle([{ path: 'plugins/peer/index.js', content: 'peer' }]);
  await putBundleBlobs(idleDir, bundle);
  await assertBundleError(
    () => store.putManifest(idleDir, bundle.treeHash, bundle.manifest, { peerInstanceId: '' }),
    'agent_bundle_peer_unidentified',
    403,
  );
  await assertBundleError(
    () => store.putManifest(idleDir, bundle.treeHash, bundle.manifest, { peerInstanceId: '../escape' }),
    'agent_bundle_path_invalid',
    422,
  );
  assert.equal(fs.existsSync(path.join(store.storeRoot(idleDir), 'hubs')), false, 'no pointer directory exists');
  assert.equal(fs.existsSync(path.join(store.storeRoot(idleDir), 'trees')), false, 'no tree directory exists');
});

test('re-PUT of a materialized tree is materialized:false and moves the hub pointer', async () => {
  const peer = 'hub-repeat';
  const bundle = makeBundle([
    { path: 'claude/.claude/skills/alpha/SKILL.md', content: 'alpha' },
    { path: 'plugins/alpha/index.js', content: 'plugin' },
  ]);
  await putBundleBlobs(dataDir, bundle);
  const first = await store.putManifest(dataDir, bundle.treeHash, bundle.manifest, { peerInstanceId: peer });
  assert.deepEqual(first, { treeHash: bundle.treeHash, materialized: true });
  // Age the pointer by hand so "a new `at`" is provable rather than a same-millisecond coincidence.
  fs.writeFileSync(hubPointerPath(dataDir, peer), JSON.stringify({ treeHash: bundle.treeHash, at: 1 }));
  const second = await store.putManifest(dataDir, bundle.treeHash, bundle.manifest, { peerInstanceId: peer });
  assert.deepEqual(second, { treeHash: bundle.treeHash, materialized: false });
  const pointer = readPointer(dataDir, peer);
  assert.equal(pointer.treeHash, bundle.treeHash);
  assert.ok(pointer.at > 1, `pointer was rewritten with a new at (${pointer.at})`);
});

test('materialized files carry their entry mode, dirs are 0555, contents survive the copy', async () => {
  const peer = 'hub-modes';
  const bundle = makeBundle([
    { path: 'claude/.claude/skills/ro/SKILL.md', content: 'read-only file', mode: 0o444 },
    { path: 'claude/.claude/skills/rx/run.sh', content: '#!/bin/sh\necho hi\n', mode: 0o555 },
    { path: 'plugins/plug/index.js', content: 'module.exports = 1;\n', mode: 0o444 },
  ]);
  await putBundleBlobs(dataDir, bundle);
  const result = await store.putManifest(dataDir, bundle.treeHash, bundle.manifest, { peerInstanceId: peer });
  assert.equal(result.materialized, true);
  const treeDir = treeDirFor(dataDir, bundle.treeHash);
  for (const entry of bundle.manifest.entries) {
    const stat = fs.statSync(path.join(treeDir, ...entry.path.split('/')));
    assert.equal(stat.mode & 0o777, entry.mode, `${entry.path} mode`);
    assert.equal(stat.size, entry.size, `${entry.path} size`);
  }
  assert.equal(
    fs.readFileSync(path.join(treeDir, 'claude', '.claude', 'skills', 'rx', 'run.sh'), 'utf8'),
    '#!/bin/sh\necho hi\n',
    'file contents are copied faithfully',
  );
  const dirs = [
    treeDir,
    path.join(treeDir, 'claude'),
    path.join(treeDir, 'claude', '.claude'),
    path.join(treeDir, 'claude', '.claude', 'skills'),
    path.join(treeDir, 'claude', '.claude', 'skills', 'ro'),
    path.join(treeDir, 'plugins', 'plug'),
  ];
  for (const dir of dirs) {
    assert.equal(fs.statSync(dir).mode & 0o777, 0o555, `${path.relative(treeDir, dir) || '.'} is 0555`);
  }
  assert.equal(
    fs.readdirSync(path.join(treeDir, 'claude', '.claude', 'skills')).sort().join(','),
    'ro,rx',
    'no temp artifacts are left inside the tree',
  );
});

// The macOS <=15 rule is simulated, not skipped — the test fails on the pre-fix code on every
// host (the hub box runs macOS 27.2, where the kernel allows the rename, so a native test
// would pass even against the bug).
test('a tree materializes when renaming a non-writable directory fails (macOS <=15)', async () => {
  const fsp = require('node:fs/promises');
  const peer = 'hub-darwin-rename';
  const dir = freshDir('acd1');
  const bundle = makeBundle([
    { path: 'claude/.claude/skills/ro/SKILL.md', content: 'read-only file', mode: 0o444 },
    { path: 'claude/.claude/skills/rx/run.sh', content: '#!/bin/sh\necho hi\n', mode: 0o555 },
    { path: 'plugins/plug/index.js', content: 'module.exports = 1;\n', mode: 0o444 },
  ]);
  await putBundleBlobs(dir, bundle);
  const realRename = fsp.rename;
  const dirRenames = [];
  let refusals = 0;
  fsp.rename = async function (from, to) {
    const stat = await fsp.lstat(from);
    // Darwin rename(2) needs write on `old/..`: a directory whose own mode denies owner write is the
    // exact EACCES the box hit (store.js _materialize chmodding the temp root before the rename).
    if (stat.isDirectory() && (stat.mode & 0o200) === 0) {
      refusals += 1;
      const error = new Error(`EACCES: permission denied, rename '${from}' -> '${to}'`);
      error.code = 'EACCES';
      throw error;
    }
    if (stat.isDirectory()) dirRenames.push({ from, mode: stat.mode & 0o777 });
    return realRename.call(this, from, to);
  };
  let result;
  try {
    result = await store.putManifest(dir, bundle.treeHash, bundle.manifest, { peerInstanceId: peer });
  } finally {
    fsp.rename = realRename;
  }
  assert.deepEqual(result, { treeHash: bundle.treeHash, materialized: true });
  assert.equal(refusals, 0, 'no directory rename was refused for lack of owner write');
  assert.ok(dirRenames.length >= 1, 'the writable temp root was renamed into place');
  const treeDir = treeDirFor(dir, bundle.treeHash);
  for (const entry of bundle.manifest.entries) {
    const stat = fs.statSync(path.join(treeDir, ...entry.path.split('/')));
    assert.equal(stat.mode & 0o777, entry.mode, `${entry.path} mode`);
  }
  const dirs = [treeDir];
  for (let index = 0; index < dirs.length; index += 1) {
    for (const dirent of fs.readdirSync(dirs[index], { withFileTypes: true })) {
      if (dirent.isDirectory()) dirs.push(path.join(dirs[index], dirent.name));
    }
  }
  for (const treeSub of dirs) {
    assert.equal(fs.statSync(treeSub).mode & 0o777, 0o555, `${path.relative(treeDir, treeSub) || '.'} is 0555`);
  }
});

test('a re-PUT re-locks a tree root left writable', async () => {
  const peer = 'hub-relock';
  const dir = freshDir('acd3');
  const bundle = makeBundle([{ path: 'claude/.claude/skills/one/SKILL.md', content: 'one' }]);
  await putBundleBlobs(dir, bundle);
  const first = await store.putManifest(dir, bundle.treeHash, bundle.manifest, { peerInstanceId: peer });
  assert.equal(first.materialized, true);
  const treeDir = treeDirFor(dir, bundle.treeHash);
  fs.chmodSync(treeDir, 0o755); // what a crash between the rename and its chmod leaves behind
  const second = await store.putManifest(dir, bundle.treeHash, bundle.manifest, { peerInstanceId: peer });
  assert.deepEqual(second, { treeHash: bundle.treeHash, materialized: false });
  assert.equal(fs.statSync(treeDir).mode & 0o777, 0o555, 'the existing tree root is re-locked');
});

test('resolveSpawnBundle follows the hub CURRENT pointer, not the session createdTreeHash', async () => {
  const peer = 'hub-current';
  const sessionId = 'sess-current-1';
  const firstBundle = makeBundle([{ path: 'claude/.claude/skills/one/SKILL.md', content: 'one' }]);
  await putBundleBlobs(dataDir, firstBundle);
  await store.putManifest(dataDir, firstBundle.treeHash, firstBundle.manifest, { peerInstanceId: peer });
  await store.recordSessionHub(dataDir, sessionId, peer, firstBundle.treeHash);
  const created = await store.resolveSpawnBundle(dataDir, sessionId);
  assert.deepEqual(created, {
    treeDir: treeDirFor(dataDir, firstBundle.treeHash),
    treeHash: firstBundle.treeHash,
    hubPeerId: peer,
    // A manifest with no `projects/` entry names no repo root, so nothing is added at spawn.
    projectRoots: [],
  });
  const sessionRecord = JSON.parse(
    fs.readFileSync(path.join(store.storeRoot(dataDir), 'sessions', `${sessionId}.json`), 'utf8'),
  );
  assert.equal(sessionRecord.createdTreeHash, firstBundle.treeHash, 'the session record keeps the create-time hash');
  assert.equal(sessionRecord.hubPeerId, peer);

  // The hub edited a skill: new content, new tree hash, new pointer — the SAME session must resolve
  // to the new tree (an overlay read at spawn, not a snapshot taken at create).
  const secondBundle = makeBundle([
    { path: 'claude/.claude/skills/one/SKILL.md', content: 'one, edited' },
  ]);
  await putBundleBlobs(dataDir, secondBundle);
  await store.putManifest(dataDir, secondBundle.treeHash, secondBundle.manifest, { peerInstanceId: peer });
  const updated = await store.resolveSpawnBundle(dataDir, sessionId);
  assert.equal(updated.treeHash, secondBundle.treeHash, 'the CURRENT pointer wins');
  assert.equal(updated.treeDir, treeDirFor(dataDir, secondBundle.treeHash));

  // Every missing piece resolves to null, never to a throw.
  // With no record the resolver now falls back to a SOLE hub pointer, so this
  // shared dir only proves "no record and no sole hub -> null" while it does NOT hold exactly one
  // pointer. Assert that precondition (it holds several by this point: hub-repeat/hub-modes/…) so the
  // case fails loudly rather than silently changing meaning if the fixture ever becomes a one-hub dir.
  const pointerNames = fs
    .readdirSync(path.join(store.storeRoot(dataDir), 'hubs'))
    .filter((name) => name.endsWith('.json') && /^[A-Za-z0-9._-]{1,128}$/.test(name.slice(0, -'.json'.length)));
  assert.notEqual(pointerNames.length, 1, 'this shared dir must not hold exactly one hub pointer');
  assert.equal(await store.resolveSpawnBundle(dataDir, 'never-recorded'), null);
  assert.equal(await store.resolveSpawnBundle(dataDir, '../escape'), null);
  await store.recordSessionHub(dataDir, 'sess-orphan', 'hub-never-put', secondBundle.treeHash);
  assert.equal(await store.resolveSpawnBundle(dataDir, 'sess-orphan'), null, 'no pointer for that hub');

  // A recorded session whose tree was garbage-collected is null too.
  const agedPeer = 'hub-gc';
  const agedBundle = makeBundle([{ path: 'codex/aged/SKILL.md', content: 'aged' }]);
  await putBundleBlobs(dataDir, agedBundle);
  await store.putManifest(dataDir, agedBundle.treeHash, agedBundle.manifest, { peerInstanceId: agedPeer });
  await store.recordSessionHub(dataDir, 'sess-gc', agedPeer, agedBundle.treeHash);
  assert.ok(await store.resolveSpawnBundle(dataDir, 'sess-gc'), 'materialized before the sweep');
  chmodWritable(treeDirFor(dataDir, agedBundle.treeHash));
  fs.rmSync(treeDirFor(dataDir, agedBundle.treeHash), { recursive: true, force: true });
  assert.equal(await store.resolveSpawnBundle(dataDir, 'sess-gc'), null, 'a pruned tree resolves to null');
});

test('with no session record, a one-hub box applies that hub CURRENT tree', async () => {
  // Its own fresh data dir: the shared `dataDir` above already holds several pointers, and the
  // sole-hub rule is only meaningful when this dir is the whole world.
  const dir = freshDir('sole-hub');
  const hub = 'hub-sole';
  const first = makeBundle([{ path: 'claude/.claude/skills/sole/SKILL.md', content: 'sole v1' }]);
  await putBundleBlobs(dir, first);
  await store.putManifest(dir, first.treeHash, first.manifest, { peerInstanceId: hub });
  assert.equal(
    fs.existsSync(path.join(store.storeRoot(dir), 'sessions', 'sess-no-record.json')),
    false,
    'there really is no record to read',
  );
  assert.deepEqual(await store.resolveSpawnBundle(dir, 'sess-no-record'), {
    treeDir: treeDirFor(dir, first.treeHash),
    treeHash: first.treeHash,
    hubPeerId: hub,
    projectRoots: [],
  });
  // A bad session id is still null — the sole hub is never a fallback for a malformed id.
  assert.equal(await store.resolveSpawnBundle(dir, '../escape'), null);

  // The hub pushes a new tree (new pointer): the SAME recordless session follows the CURRENT pointer.
  const second = makeBundle([{ path: 'claude/.claude/skills/sole/SKILL.md', content: 'sole v2, edited' }]);
  await putBundleBlobs(dir, second);
  await store.putManifest(dir, second.treeHash, second.manifest, { peerInstanceId: hub });
  assert.deepEqual(await store.resolveSpawnBundle(dir, 'sess-no-record'), {
    treeDir: treeDirFor(dir, second.treeHash),
    treeHash: second.treeHash,
    hubPeerId: hub,
    projectRoots: [],
  });
});

test('two pointers or none stay null; a record names its own hub; temp files do not count', async () => {
  const dir = freshDir('two-hubs');
  const a = makeBundle([{ path: 'claude/.claude/skills/a/SKILL.md', content: 'a' }]);
  const b = makeBundle([{ path: 'claude/.claude/skills/b/SKILL.md', content: 'b' }]);
  await putBundleBlobs(dir, a);
  await store.putManifest(dir, a.treeHash, a.manifest, { peerInstanceId: 'hub-a' });
  await putBundleBlobs(dir, b);
  await store.putManifest(dir, b.treeHash, b.manifest, { peerInstanceId: 'hub-b' });

  // Two hubs, no record: the box cannot guess, so null.
  assert.equal(await store.resolveSpawnBundle(dir, 'sess-two-hubs'), null, 'two hubs -> no attribution');

  // A record resolves it: it names hub-b, so hub-b's tree (never hub-a's).
  await store.recordSessionHub(dir, 'sess-picks-b', 'hub-b', b.treeHash);
  assert.deepEqual(await store.resolveSpawnBundle(dir, 'sess-picks-b'), {
    treeDir: treeDirFor(dir, b.treeHash),
    treeHash: b.treeHash,
    hubPeerId: 'hub-b',
    projectRoots: [],
  });

  // Zero pointers — no `hubs/` directory at all — is also null.
  const empty = freshDir('two-hubs-empty');
  assert.equal(fs.existsSync(path.join(store.storeRoot(empty), 'hubs')), false, 'no hubs dir exists');
  assert.equal(await store.resolveSpawnBundle(empty, 'sess-no-hubs'), null);

  // One real pointer beside an in-flight temp file and a non-pointer file: still exactly one hub.
  const one = freshDir('two-hubs-one');
  await putBundleBlobs(one, a);
  await store.putManifest(one, a.treeHash, a.manifest, { peerInstanceId: 'hub-only' });
  fs.writeFileSync(path.join(store.storeRoot(one), 'hubs', '.tmp-xyz'), 'partial write');
  fs.writeFileSync(path.join(store.storeRoot(one), 'hubs', 'notes.txt'), 'not a pointer');
  assert.deepEqual(await store.resolveSpawnBundle(one, 'sess-one-hub'), {
    treeDir: treeDirFor(one, a.treeHash),
    treeHash: a.treeHash,
    hubPeerId: 'hub-only',
    projectRoots: [],
  });
});

test('a record wins — its hub has no pointer -> null even with a sole hub pointer', async () => {
  const dir = freshDir('record-wins');
  const sole = makeBundle([{ path: 'claude/.claude/skills/sole/SKILL.md', content: 'sole' }]);
  await putBundleBlobs(dir, sole);
  await store.putManifest(dir, sole.treeHash, sole.manifest, { peerInstanceId: 'hub-sole-only' });
  // A record naming a hub that never pushed: the record path has NO fallback to the sole hub.
  await store.recordSessionHub(dir, 'sess-orphan-record', 'hub-never-pushed', null);
  assert.equal(await store.resolveSpawnBundle(dir, 'sess-orphan-record'), null, 'record wins, no fallback');
  // The recordless neighbour still gets the sole hub — the rule is per session, not per box.
  assert.equal((await store.resolveSpawnBundle(dir, 'sess-recordless')).hubPeerId, 'hub-sole-only');
});

test('currentHubTree reads the hub pointer, and a null create-time hash is a valid record', async () => {
  const peer = 'hub-null-create';
  const bundle = makeBundle([{ path: 'claude/.claude/skills/current/SKILL.md', content: 'current' }]);
  await putBundleBlobs(dataDir, bundle);

  // No push from this hub yet: the pointer read is null and the session record is still written —
  // the honest record for "this hub had not pushed at create time" (resolveSpawnBundle re-reads the
  // pointer itself, so nothing is lost).
  assert.equal(await store.currentHubTree(dataDir, peer), null, 'no pointer yet');
  assert.equal(await store.currentHubTree(dataDir, '../escape'), null, 'a malformed peer id reads null');
  await store.recordSessionHub(dataDir, 'sess-null-create', peer, null);
  const record = JSON.parse(
    fs.readFileSync(path.join(store.storeRoot(dataDir), 'sessions', 'sess-null-create.json'), 'utf8'),
  );
  assert.equal(record.hubPeerId, peer);
  assert.equal(record.createdTreeHash, null);
  assert.equal(await store.resolveSpawnBundle(dataDir, 'sess-null-create'), null, 'no pointer to follow');

  // Once the hub pushes, the pointer read returns the canonical hash and the SAME session resolves.
  await store.putManifest(dataDir, bundle.treeHash, bundle.manifest, { peerInstanceId: peer });
  assert.equal(await store.currentHubTree(dataDir, peer), bundle.treeHash);
  const resolved = await store.resolveSpawnBundle(dataDir, 'sess-null-create');
  assert.equal(resolved.treeHash, bundle.treeHash, 'a null create-time hash still resolves via the pointer');
  assert.equal(resolved.treeDir, treeDirFor(dataDir, bundle.treeHash));

  // An unusable pointer file reads null rather than throwing (a torn write must not fail a spawn).
  fs.writeFileSync(hubPointerPath(dataDir, 'hub-current-torn'), '{not json');
  assert.equal(await store.currentHubTree(dataDir, 'hub-current-torn'), null);
  fs.writeFileSync(hubPointerPath(dataDir, 'hub-current-bad'), JSON.stringify({ treeHash: 'nope', at: 1 }));
  assert.equal(await store.currentHubTree(dataDir, 'hub-current-bad'), null);
  assert.equal(await store.currentHubTree(dataDir, ''), null);
  assert.equal(await store.currentHubTree(dataDir), null);
});

test('recordSessionHub and the tree hash URL form are validated (URL-encoded or raw)', async () => {
  const bundle = makeBundle([{ path: 'codex/url/SKILL.md', content: 'url' }]);
  await putBundleBlobs(dataDir, bundle);
  const encoded = encodeURIComponent(bundle.treeHash);
  const result = await store.putManifest(dataDir, encoded, bundle.manifest, { peerInstanceId: 'hub-encoded' });
  assert.equal(result.treeHash, bundle.treeHash, 'the URL-encoded form decodes to the canonical hash');
  await assertBundleError(
    () => store.putManifest(dataDir, 'sha256:abc', bundle.manifest, { peerInstanceId: 'hub-bad' }),
    'agent_bundle_path_invalid',
    422,
  );
  await assertBundleError(
    () => store.recordSessionHub(dataDir, '../escape', 'hub-encoded', bundle.treeHash),
    'agent_bundle_path_invalid',
    422,
  );
  await assertBundleError(
    () => store.recordSessionHub(dataDir, 'sess-ok', 'hub-encoded', 'not-a-tree-hash'),
    'agent_bundle_path_invalid',
    422,
  );
});

test('putManifest keeps a manifest copy beside the tree, and a re-PUT restores a missing one', async () => {
  const peer = 'hub-manifest-copy';
  const bundle = makeBundle([
    { path: 'claude/.claude/skills/copy/SKILL.md', content: 'copy' },
    { path: 'plugins/copy/index.js', content: 'module.exports = 2;\n', mode: 0o555 },
  ]);
  await putBundleBlobs(dataDir, bundle);
  const manifestCopy = path.join(
    store.storeRoot(dataDir),
    'trees',
    `${bundle.treeHash.replace(/^sha256:/, '')}.manifest.json`,
  );

  // A materializing PUT leaves the GC's blob-reference source behind: the normalized entries the
  // tree was built from, under the canonical tree hash.
  assert.equal(fs.existsSync(manifestCopy), false, 'nothing is written before the PUT');
  const first = await store.putManifest(dataDir, bundle.treeHash, bundle.manifest, { peerInstanceId: peer });
  assert.equal(first.materialized, true);
  const copy = JSON.parse(fs.readFileSync(manifestCopy, 'utf8'));
  assert.equal(copy.schema, 1);
  assert.equal(copy.treeHash, bundle.treeHash);
  assert.deepEqual(copy.entries, bundle.manifest.entries, 'the copy carries the manifest entries verbatim');
  assert.equal(fs.statSync(manifestCopy).isFile(), true, 'the copy is a file beside the tree, never a tree');

  // A tree materialized before this change has no copy; the hub's next push of the SAME content
  // (materialized:false) fills it in without touching the tree.
  fs.rmSync(manifestCopy);
  const second = await store.putManifest(dataDir, bundle.treeHash, bundle.manifest, { peerInstanceId: peer });
  assert.equal(second.materialized, false, 'the tree was already there');
  assert.equal(fs.existsSync(manifestCopy), true, 'a re-PUT restores the missing copy');
  assert.deepEqual(JSON.parse(fs.readFileSync(manifestCopy, 'utf8')).entries, bundle.manifest.entries);
});

test('sessionHubRecord: present / ENOENT / unreadable (tells "tree gone" from "local create")', async () => {
  const peer = 'hub-record';
  const bundle = makeBundle([{ path: 'claude/.claude/skills/rec/SKILL.md', content: 'rec' }]);

  // Present: the raw record, read WITHOUT following the hub's pointer — the tree need not be
  // materialized for this read, which is exactly what separates "this hub pushed, its tree is gone"
  // (report agent-bundle-missing) from "no hub ever created this session" (report nothing).
  await store.recordSessionHub(dataDir, 'sess-record', peer, bundle.treeHash);
  assert.deepEqual(await store.sessionHubRecord(dataDir, 'sess-record'), {
    hubPeerId: peer,
    createdTreeHash: bundle.treeHash,
  });
  assert.equal(await store.resolveSpawnBundle(dataDir, 'sess-record'), null, 'no pointer yet -> nothing to spawn with');
  await putBundleBlobs(dataDir, bundle);
  await store.putManifest(dataDir, bundle.treeHash, bundle.manifest, { peerInstanceId: peer });
  assert.ok(await store.resolveSpawnBundle(dataDir, 'sess-record'), 'the same session now resolves');

  // ENOENT: a local create (and every unusable id) is simply null — never a throw.
  assert.equal(await store.sessionHubRecord(dataDir, 'never-recorded'), null);
  assert.equal(await store.sessionHubRecord(dataDir, '../escape'), null);
  assert.equal(await store.sessionHubRecord(dataDir, ''), null);
  assert.equal(await store.sessionHubRecord(dataDir), null);

  // A record with a null create-time hash is valid (the hub had not pushed yet).
  await store.recordSessionHub(dataDir, 'sess-record-null', peer, null);
  assert.deepEqual(await store.sessionHubRecord(dataDir, 'sess-record-null'), { hubPeerId: peer, createdTreeHash: null });

  // A torn/foreign record reads as "no usable record" rather than failing a spawn: bad JSON, a
  // missing hubPeerId and an unparseable tree hash all collapse to null.
  const sessionsDir = path.join(store.storeRoot(dataDir), 'sessions');
  fs.writeFileSync(path.join(sessionsDir, 'sess-record-torn.json'), '{not json');
  assert.equal(await store.sessionHubRecord(dataDir, 'sess-record-torn'), null);
  fs.writeFileSync(path.join(sessionsDir, 'sess-record-nohub.json'), JSON.stringify({ createdTreeHash: bundle.treeHash }));
  assert.equal(await store.sessionHubRecord(dataDir, 'sess-record-nohub'), null);
  fs.writeFileSync(path.join(sessionsDir, 'sess-record-badhash.json'), JSON.stringify({ hubPeerId: peer, createdTreeHash: 'nope' }));
  assert.deepEqual(await store.sessionHubRecord(dataDir, 'sess-record-badhash'), { hubPeerId: peer, createdTreeHash: null });

  // Unreadable (0144 -> EACCES on read): RETHROWN, because a real read fault must not be reported as
  // the reassuring "no hub created this session".
  const locked = path.join(sessionsDir, 'sess-record-locked.json');
  fs.writeFileSync(locked, JSON.stringify({ hubPeerId: peer, createdTreeHash: bundle.treeHash }));
  fs.chmodSync(locked, 0o000);
  try {
    await assert.rejects(() => store.sessionHubRecord(dataDir, 'sess-record-locked'), (error) => {
      assert.equal(error.code, 'EACCES', `expected EACCES, got ${error && error.code}`);
      return true;
    });
  } finally {
    fs.chmodSync(locked, 0o644);
  }
});

test('a blob PUT survives a GC sweep removing its empty shard between mkdir and open', async () => {
  // gc.js's _sweepBlobs rmdirs every empty shard after its pass, and it runs unawaited after each
  // materializing manifest PUT. A blob PUT that lands on an empty shard can lose the directory between
  // its mkdir and its temp open; the push saw that as `blob <hex> answered 500`.
  const fsp = require('node:fs/promises');
  const buffer = Buffer.from('shard raced by gc');
  const hex = sha256(buffer);
  const fresh = path.join(tmpRoot, 'shard-race');
  fs.mkdirSync(fresh, { recursive: true });
  const shardDir = path.join(store.storeRoot(fresh), 'blobs', hex.slice(0, 2));
  const realOpen = fsp.open;
  let raced = 0;
  fsp.open = async (target, ...rest) => {
    if (raced === 0 && path.dirname(String(target)) === shardDir) {
      raced += 1;
      fs.rmdirSync(shardDir); // the sweep's rmdir of the (still empty) shard
    }
    return realOpen.call(fsp, target, ...rest);
  };
  try {
    assert.deepEqual(await store.putBlob(fresh, hex, buffer), { stored: true });
  } finally {
    fsp.open = realOpen;
  }
  assert.equal(raced, 1, 'the race was actually injected');
  assert.equal(fs.readFileSync(path.join(shardDir, hex), 'utf8'), 'shard raced by gc');
});

test('a blob PUT survives the sweep removing its shard inside a recursive mkdir (EEXIST then stat ENOENT)', async () => {
  // Node's recursive mkdir answers an existing shard with EEXIST and then stats it; a sweep that
  // removes the empty shard in between makes mkdir itself throw ENOENT (observed in a flake:
  // `ENOENT ... mkdir '<box>/agent-bundles/blobs/63'`).
  const fsp = require('node:fs/promises');
  const buffer = Buffer.from('mkdir raced by gc');
  const hex = sha256(buffer);
  const fresh = path.join(tmpRoot, 'mkdir-race');
  fs.mkdirSync(fresh, { recursive: true });
  const shardDir = path.join(store.storeRoot(fresh), 'blobs', hex.slice(0, 2));
  fs.mkdirSync(shardDir, { recursive: true }); // an empty shard left by an earlier blob
  const realMkdir = fsp.mkdir;
  let raced = 0;
  fsp.mkdir = async (target, ...rest) => {
    if (raced === 0 && String(target) === shardDir) {
      raced += 1;
      fs.rmdirSync(shardDir);
      throw Object.assign(new Error(`ENOENT: no such file or directory, mkdir '${shardDir}'`), { code: 'ENOENT' });
    }
    return realMkdir.call(fsp, target, ...rest);
  };
  try {
    assert.deepEqual(await store.putBlob(fresh, hex, buffer), { stored: true });
  } finally {
    fsp.mkdir = realMkdir;
  }
  assert.equal(raced, 1, 'the race was actually injected');
  assert.equal(fs.readFileSync(path.join(shardDir, hex), 'utf8'), 'mkdir raced by gc');
});

// ---------------------------------------------------------------------------
// hubPeerIds — the boot Codex
// install's fan-out source. Same name filter as `_soleHubPeerId`, different shape.
// ---------------------------------------------------------------------------

test('hubPeerIds lists every valid hub pointer, sorted, and ignores non-pointer names', async () => {
  // No `hubs/` directory at all is the honest "no hub": [].
  const empty = freshDir('hub-ids-empty');
  assert.equal(fs.existsSync(path.join(store.storeRoot(empty), 'hubs')), false, 'no hubs dir exists');
  assert.deepEqual(await store.hubPeerIds(empty), []);

  const dir = freshDir('hub-ids');
  const hubs = path.join(store.storeRoot(dir), 'hubs');
  fs.mkdirSync(hubs, { recursive: true });
  assert.deepEqual(await store.hubPeerIds(dir), [], 'an existing but empty hubs/ dir has no hubs');

  fs.writeFileSync(path.join(hubs, 'b.json'), '{}');
  fs.writeFileSync(path.join(hubs, 'a.json'), '{}');
  fs.writeFileSync(path.join(hubs, '.tmp-x'), 'partial write');      // in-flight temp file: ignored
  fs.writeFileSync(path.join(hubs, 'notes.txt'), 'not a pointer');   // not a .json name: ignored
  fs.writeFileSync(path.join(hubs, 'not an id.json'), '{}');         // ID_RE rejects the space: ignored
  assert.deepEqual(await store.hubPeerIds(dir), ['a', 'b'], 'sorted, valid ids only');

  // The store ROOT is derived from dataDir, so the same call answers for a nested data dir.
  assert.deepEqual(await store.hubPeerIds(path.join(dir, 'nested')), []);
});

test('`hubs` that is a FILE is "no hubs" (ENOTDIR, as _soleHubPeerId answers); EACCES is rethrown', async (t) => {
  const notDir = freshDir('hub-ids-notdir');
  fs.mkdirSync(store.storeRoot(notDir), { recursive: true });
  fs.writeFileSync(path.join(store.storeRoot(notDir), 'hubs'), 'not a directory');
  assert.deepEqual(await store.hubPeerIds(notDir), [], 'ENOTDIR is "no hub", exactly as the sole-hub reader says');
  assert.equal(await store.resolveSpawnBundle(notDir, 'sess-notdir'), null, 'and the sole-hub reader agrees');

  // A fault that is NOT "no hubs" is rethrown for the caller to REPORT (codex-install's boot hook).
  const denied = freshDir('hub-ids-eacces');
  const hubs = path.join(store.storeRoot(denied), 'hubs');
  fs.mkdirSync(hubs, { recursive: true });
  fs.chmodSync(hubs, 0o000);
  let readable = false;
  try {
    fs.readdirSync(hubs);
    readable = true;
  } catch {
    /* expected: the probe that decides whether this assertion is meaningful */
  }
  if (readable) {
    fs.chmodSync(hubs, 0o700);
    t.skip('readdir of a 0o000 directory is permitted here (running as root)');
    return;
  }
  await assert.rejects(() => store.hubPeerIds(denied), (error) => error && error.code === 'EACCES');
  fs.chmodSync(hubs, 0o700);
});

test('the sole-hub reader is unchanged — one pointer resolves, several (or none) stay null', async () => {
  const dir = freshDir('sole-hub-reader');
  assert.equal(await store.resolveSpawnBundle(dir, 'sess-none'), null, 'no pointer -> null');

  const bundle = makeBundle([{ path: 'codex/solo/SKILL.md', content: 'solo' }]);
  await putBundleBlobs(dir, bundle);
  await store.putManifest(dir, bundle.treeHash, bundle.manifest, { peerInstanceId: 'hub-solo' });
  assert.deepEqual(await store.hubPeerIds(dir), ['hub-solo']);
  assert.equal((await store.resolveSpawnBundle(dir, 'sess-one')).hubPeerId, 'hub-solo', 'one pointer still resolves');

  await putBundleBlobs(dir, bundle);
  await store.putManifest(dir, bundle.treeHash, bundle.manifest, { peerInstanceId: 'hub-second' });
  assert.deepEqual(await store.hubPeerIds(dir), ['hub-second', 'hub-solo']);
  assert.equal(await store.resolveSpawnBundle(dir, 'sess-two'), null, 'several pointers -> the box cannot guess');
});

// ---------------------------------------------------------------------------
// `hasHubTree`
// — the box's O(1) answer to the hub's one `GET /api/agent-bundles/have-tree/<T>` question. Sound
// rather than merely fast: the POINTER (`hubs/<peer>.json`, which a hub restart cannot forget) says
// this tree and `trees/<hex>` is really a directory. Read-only: it must never write a pointer, a
// directory or a file.
// ---------------------------------------------------------------------------

/** Every path under `target`, with its kind and mtime — the "this call wrote nothing" baseline. */
function snapshotTree(target) {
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

test('hasHubTree is true only for a pointer that names THIS tree over a real tree directory', async () => {
  const dir = freshDir('have-tree');
  const bundle = makeBundle([{ path: 'codex/have-tree/SKILL.md', content: 'have-tree body' }]);
  await putBundleBlobs(dir, bundle);
  await store.putManifest(dir, bundle.treeHash, bundle.manifest, { peerInstanceId: PEER });

  const storeDir = store.storeRoot(dir);
  const before = snapshotTree(storeDir);
  assert.equal(await store.hasHubTree(dir, PEER, bundle.treeHash), true, 'pointer names T and trees/<hex> is there');
  // The route hands the handler a URL-ENCODED hash (`sha256%3A…`); both spellings are the same tree.
  assert.equal(
    await store.hasHubTree(dir, PEER, encodeURIComponent(bundle.treeHash)),
    true,
    'the URL-encoded hash the route carries is the same tree',
  );
  assert.deepEqual(snapshotTree(storeDir), before, 'the probe is READ-ONLY: not one path was touched');

  // Pointer names a DIFFERENT tree (this one is not the hub's current bundle).
  const other = makeBundle([{ path: 'codex/have-tree/SKILL.md', content: 'a later body' }]);
  assert.notEqual(other.treeHash, bundle.treeHash);
  assert.equal(await store.hasHubTree(dir, PEER, other.treeHash), false, 'a pointer pair that never pushed it');
  assert.equal(await store.hasHubTree(dir, 'hub-never-pushed-here', bundle.treeHash), false, 'no pointer for that peer');
  assert.equal(await store.hasHubTree(dir, PEER, bundle.treeHash), true, 'the refusals above changed nothing');
});

test('hasHubTree is false for a missing pointer, a missing tree dir, a torn pointer — and 4xx for bad input', async () => {
  // No store at all: honest "no" (an unreadable path is never an exception out of a create).
  const empty = freshDir('have-tree-empty');
  assert.equal(fs.existsSync(path.join(store.storeRoot(empty), 'hubs')), false, 'nothing has ever been pushed here');
  assert.equal(await store.hasHubTree(empty, PEER, `sha256:${'0'.repeat(64)}`), false, 'no hubs/, no trees/ -> false');

  // Pointer present, tree directory GONE (a box whose store was GC'd or deleted).
  const gone = freshDir('have-tree-gone');
  const pointerDir = path.join(store.storeRoot(gone), 'hubs');
  fs.mkdirSync(pointerDir, { recursive: true });
  const hash = `sha256:${'1'.repeat(64)}`;
  fs.writeFileSync(path.join(pointerDir, `${PEER}.json`), JSON.stringify({ treeHash: hash, at: 1 }));
  assert.equal(await store.hasHubTree(gone, PEER, hash), false, 'the pointer names it but trees/<hex> is not there');

  // …and the name exists but is a FILE, not a directory: still false (the manifest PUT would have made a dir).
  fs.mkdirSync(path.join(store.storeRoot(gone), 'trees'), { recursive: true });
  fs.writeFileSync(path.join(store.storeRoot(gone), 'trees', '1'.repeat(64)), 'not a directory');
  assert.equal(await store.hasHubTree(gone, PEER, hash), false, 'a file where the tree belongs is not a held tree');

  // A TORN pointer (garbage JSON, or a malformed treeHash inside it) is "no pointer", never a throw —
  // exactly what `_bundleForHub` already promises `resolveSpawnBundle`.
  fs.writeFileSync(path.join(pointerDir, 'hub-torn.json'), '{not json');
  fs.writeFileSync(path.join(pointerDir, 'hub-bad.json'), JSON.stringify({ treeHash: 'nope', at: 1 }));
  assert.equal(await store.hasHubTree(gone, 'hub-torn', hash), false, 'unreadable pointer -> false');
  assert.equal(await store.hasHubTree(gone, 'hub-bad', hash), false, 'malformed pointer hash -> false');

  // BAD INPUT (not bad state) is the store's one 4xx class, thrown by the same helpers putManifest uses.
  await assertBundleError(() => store.hasHubTree(gone, PEER, 'not-a-hash'), 'agent_bundle_path_invalid', 422);
  await assertBundleError(() => store.hasHubTree(gone, PEER, `sha256:${'z'.repeat(64)}`), 'agent_bundle_path_invalid', 422);
  await assertBundleError(() => store.hasHubTree(gone, PEER, ''), 'agent_bundle_path_invalid', 422);
  await assertBundleError(() => store.hasHubTree(gone, '', hash), 'agent_bundle_path_invalid', 422);
  await assertBundleError(() => store.hasHubTree(gone, 'not an id', hash), 'agent_bundle_path_invalid', 422);
});

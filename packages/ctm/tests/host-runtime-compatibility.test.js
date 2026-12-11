'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { mock } = test;
const { hostRuntimeCompatibilityDecision } = require('../lib/host-runtime-compatibility');
const { collectClosureFiles, hashClosureFiles, computeClosure } = require('../lib/host-closure-hash');
const { isWorkspaceTree } = require('@memda/shared/lockfiles');
const { projectDirs } = require('../../../tools/lib-repo-layout');

const base = { expectedProtocol: 3, actualProtocol: 3, expectedFloor: 0, actualFloor: 0, diskClosureHash: 'aaa', hostClosureHash: 'aaa' };

test('same protocol, floor and closure hash is compatible', () => {
  assert.deepEqual(hostRuntimeCompatibilityDecision(base), { compatible: true, reason: 'compatible' });
});

test('a differing closure hash is adoptable upgrade-pending/closure', () => {
  assert.deepEqual(hostRuntimeCompatibilityDecision({ ...base, hostClosureHash: 'bbb' }),
    { compatible: true, reason: 'upgrade-pending', upgrade: 'closure' });
});

test('a differing protocol version is adoptable upgrade-pending/protocol', () => {
  assert.deepEqual(hostRuntimeCompatibilityDecision({ ...base, actualProtocol: 2, hostClosureHash: 'bbb' }),
    { compatible: true, reason: 'upgrade-pending', upgrade: 'protocol' });
});

test('floor mismatch or missing floor is incompatible', () => {
  assert.deepEqual(hostRuntimeCompatibilityDecision({ ...base, actualFloor: 1 }), { compatible: false, reason: 'floor-version-mismatch' });
  assert.deepEqual(hostRuntimeCompatibilityDecision({ ...base, actualFloor: undefined }), { compatible: false, reason: 'floor-version-mismatch' });
  assert.deepEqual(hostRuntimeCompatibilityDecision({ ...base, expectedFloor: 1, actualFloor: 0 }), { compatible: false, reason: 'floor-version-mismatch' });
});

test('a host with no closureHash (built before the closure-hash contract) is host-closure-missing', () => {
  assert.deepEqual(hostRuntimeCompatibilityDecision({ ...base, hostClosureHash: '' }), { compatible: false, reason: 'host-closure-missing' });
  assert.deepEqual(hostRuntimeCompatibilityDecision({ ...base, hostClosureHash: undefined }), { compatible: false, reason: 'host-closure-missing' });
});

test('expectedFloor defaults to 0', () => {
  const { expectedFloor, ...rest } = base;
  assert.equal(hostRuntimeCompatibilityDecision(rest).compatible, true);
});

test('no source still carries the git-sha runtime identity contract', () => {
  const root = path.join(__dirname, '..');
  for (const rel of ['server.js', 'lib/session-host-manager.js', 'lib/host-registry.js', 'workers/session-host-pool-process.js', 'workers/session-host-process.js']) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.doesNotMatch(src, /runtimeCompatibilityId|CTM_HOST_RUNTIME_COMPATIBILITY_ID/, rel);
  }
});

// Closure hash inputs. fs is mocked so no tmp dir or child process is needed.
const ROOT = path.resolve(__dirname, '..', '..', '..');
// The layout, never a spelling of it: this project's directory is the older single-package layout's
// name in tools and `packages/ctm` in the OSS export (tools/lib-repo-layout.js projectDirs). The lockfile list the
// closure covers comes from the same tree (packages/shared/lockfiles.js): one lockfile per package in tools,
// the single root lockfile of a workspace in the export.
const CTM_DIR = projectDirs(ROOT).ctm;
const CTM_LOCKFILES = isWorkspaceTree(ROOT) ? [] : [`${CTM_DIR}/package-lock.json`];
const A = `${CTM_DIR}/lib/a.js`;
const B = `${CTM_DIR}/lib/b.js`;

function mockFiles(map) {
  return mock.method(fs, 'readFileSync', (file) => {
    const rel = path.relative(ROOT, String(file)).split(path.sep).join('/');
    if (!(rel in map)) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; }
    return Buffer.from(map[rel]);
  });
}

test('closure hash: stable, byte-sensitive, order-independent', () => {
  const m = mockFiles({ [A]: 'a', [B]: 'b' });
  try {
    const h = hashClosureFiles([A, B]);
    assert.match(h, /^[0-9a-f]{64}$/);
    assert.equal(hashClosureFiles([A, B]), h);
    assert.equal(hashClosureFiles([B, A]), h);
  } finally { m.mock.restore(); }
  const m2 = mockFiles({ [A]: 'A', [B]: 'b' });
  try {
    const m3 = hashClosureFiles([A, B]);
    m2.mock.restore();
    const m4 = mockFiles({ [A]: 'a', [B]: 'b' });
    try { assert.notEqual(hashClosureFiles([A, B]), m3); } finally { m4.mock.restore(); }
  } finally { try { m2.mock.restore(); } catch { /* expected: already restored */ } }
});

test('closure hash: unreadable file hashes as missing without throwing', () => {
  const m = mockFiles({});
  try {
    const withGhost = hashClosureFiles([A]);
    assert.match(withGhost, /^[0-9a-f]{64}$/);
    assert.notEqual(withGhost, hashClosureFiles([]));
  } finally { m.mock.restore(); }
});

test('collectClosureFiles: node_modules and out-of-repo paths excluded, sorted POSIX; lockfiles included when present', () => {
  const ex = mock.method(fs, 'existsSync', (f) => String(f).endsWith('package-lock.json'));
  try {
    const cache = {
      [path.join(ROOT, B)]: {}, [path.join(ROOT, A)]: {},
      [path.join(ROOT, CTM_DIR, 'node_modules/dep/i.js')]: {},
      '/elsewhere/x.js': {},
    };
    assert.deepEqual(collectClosureFiles({ repoRoot: ROOT, cache }),
      [A, B, ...CTM_LOCKFILES, 'package-lock.json'].sort());
    ex.mock.restore();
    const none = mock.method(fs, 'existsSync', () => false);
    try { assert.deepEqual(collectClosureFiles({ repoRoot: ROOT, cache }), [A, B]); } finally { none.mock.restore(); }
  } finally { try { ex.mock.restore(); } catch { /* expected: already restored */ } }
});

// Measurement only (wall-clock assertions flake under host load); asserts correctness.
test('hashing a real-sized closure is deterministic (timing printed, not asserted)', () => {
  const cache = {};
  for (const dir of ['lib', 'workers']) {
    for (const f of fs.readdirSync(path.join(ROOT, CTM_DIR, dir))) {
      if (f.endsWith('.js')) cache[path.join(ROOT, CTM_DIR, dir, f)] = {};
    }
  }
  const keep = Object.keys(cache).sort().slice(0, 285);
  const t0 = process.hrtime.bigint();
  const { closureHash, closureFiles } = computeClosure({ repoRoot: ROOT, cache: Object.fromEntries(keep.map((k) => [k, {}])) });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(closureFiles.length > 50);
  assert.match(closureHash, /^[0-9a-f]{64}$/);
  console.log(`# closure hash of ${closureFiles.length} files: ${ms.toFixed(1)} ms`);
  assert.equal(computeClosure({ repoRoot: ROOT, cache: Object.fromEntries(keep.map((k) => [k, {}])) }).closureHash, closureHash);
});

// The frozen floor contract.
test('floor frames and FLOOR_VERSION are pinned; assertFloorFrame names a missing field', () => {
  const { FLOOR_FRAMES, FLOOR_VERSION, assertFloorFrame } = require('../lib/host-control-protocol');
  assert.equal(FLOOR_VERSION, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(FLOOR_FRAMES)), {
    hello: ['type', 'serverBootId', 'connectionRole', 'lastSeq', 'protocolVersion', 'floorVersion'],
    state: ['type', 'protocolVersion', 'floorVersion', 'closureHash', 'closureFiles', 'sessions'],
    handoff: ['type', 'handoffId', 'successorSocketPath', 'manifestPath', 'deadlineMs'],
    'shutdown-session': ['type', 'sessionId', 'intent'],
  });
  assert.ok(Object.isFrozen(FLOOR_FRAMES) && Object.isFrozen(FLOOR_FRAMES.hello));
  assert.doesNotThrow(() => assertFloorFrame({ type: 'shutdown-session', sessionId: 's', intent: 'user' }));
  assert.throws(() => assertFloorFrame({ type: 'shutdown-session', sessionId: 's' }), /missing required field 'intent'/);
  assert.throws(() => assertFloorFrame({ type: 'state', protocolVersion: 3, floorVersion: 0, closureFiles: [], sessions: [] }), /'closureHash'/);
  assert.throws(() => assertFloorFrame({ type: 'nope' }), /not a floor frame/);
});

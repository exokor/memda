'use strict';
const fs = require('fs');
const path = require('path');

// The content hash of the Memda code this process
// loaded, reported as /healthz code.buildHash so a CTM that adopts this daemon by pid at boot can
// compare it with the tree on disk and restart only when they differ. File selection and hash
// format are IDENTICAL to packages/ctm/lib/memda-build-identity.js (parity test pins it).
// Computed ONCE, asynchronously, only when this module runs inside the daemon (require.main is
// agent.js / server.js) so tests and tools that merely require brain.js never pay for the walk;
// /healthz only reads the cached value (no I/O on the request path), null until it lands.
//
// The same walk ALSO produces `diskBuildHash` — the hash of the tree ON DISK now —
// refreshed (never on the request path) whenever the 60 s head-sha refresh sees a moved commit or
// every MEMDA_CODE_HASH_REFRESH_MS to catch uncommitted edits. `code.stale` is the boot-vs-disk
// content comparison; the sha pair is only reported as detail.
const BUILD_SKIP_DIRS = new Set([
  'node_modules', 'tests', 'tests-integration', 'tests-e2e', 'tests-slow',
  'docs', 'data', 'eval', 'evaluation', 'training', 'qa', 'scripts',
]);
const BUILD_CODE_EXT = new Set(['.js', '.json', '.mjs', '.cjs']);

// Cadence for the between-commit re-hash. Default lives in source; the env var may
// only RAISE it above a 60 s floor (the head-sha timer fires no faster, so a smaller value would
// not re-hash sooner anyway).
const DEFAULT_CODE_HASH_REFRESH_MS = 600_000;
function resolveCodeHashRefreshMs(env = process.env) {
  return Math.max(60_000, Number(env.MEMDA_CODE_HASH_REFRESH_MS) || DEFAULT_CODE_HASH_REFRESH_MS);
}

async function computeMemdaBuildHash(memdaRoot = path.resolve(__dirname, '..')) {
  const root = path.resolve(memdaRoot);
  const files = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch { /* expected: an unreadable/vanished directory contributes no files; the hash still computes */
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!BUILD_SKIP_DIRS.has(ent.name)) await walk(full);
      } else if (ent.isFile() && BUILD_CODE_EXT.has(path.extname(ent.name))) {
        files.push(path.relative(root, full).split(path.sep).join('/'));
      }
    }
  }
  await walk(root);
  files.sort();
  const outer = require('crypto').createHash('sha256');
  for (const rel of files) {
    let digest;
    try {
      digest = require('crypto').createHash('sha256').update(await fs.promises.readFile(path.join(root, rel))).digest('hex');
    } catch { /* expected: a file that vanished mid-walk contributes the literal 'missing' so the hash never throws */
      digest = 'missing';
    }
    outer.update(`${rel}\0${digest}\n`);
  }
  return outer.digest('hex');
}

let _buildHash = null;
// The hash of the tree on disk NOW, refreshed off the request path by
// refreshDiskBuildHash (dedup'd to one walk at a time). _diskBuildHashAt is when that value
// landed (0 = never). The boot block below seeds both from the tree this process just loaded.
let _diskBuildHash = null;
let _diskBuildHashAt = 0;
let _diskHashInFlight = null;
let _diskHashWarned = false;

const _mainFile = path.basename((require.main && require.main.filename) || '');
if (_mainFile === 'agent.js' || _mainFile === 'server.js') {
  computeMemdaBuildHash().then((hash) => {
    _buildHash = hash;
    // The tree just loaded IS the tree on disk at boot, so seed the disk hash too.
    _diskBuildHash = hash;
    _diskBuildHashAt = Date.now();
  }, (err) => {
    console.warn(`[healthz] build hash unavailable: ${err?.message || err}`); // REPORT: /healthz reports buildHash:null; CTM treats an unknown build as changed
  });
}

function getBuildHash() { return _buildHash; }

// Re-walk the on-disk tree. Dedups concurrent callers onto ONE walk (returns the same
// in-flight promise by identity); on failure it keeps the previous value and warns ONCE
// — never rejects to the caller. Not `async` so the dedup preserves promise identity.
function refreshDiskBuildHash({ root } = {}) {
  if (_diskHashInFlight) return _diskHashInFlight;
  _diskHashInFlight = computeMemdaBuildHash(root).then((h) => {
    _diskBuildHash = h;
    _diskBuildHashAt = Date.now();
    return h;
  }, (err) => {
    if (!_diskHashWarned) {
      _diskHashWarned = true;
      console.warn(`[healthz] disk build hash unavailable: ${err?.message || err}`); // REPORT: warn once; keep the previous hash
    }
    return _diskBuildHash;
  }).finally(() => { _diskHashInFlight = null; });
  return _diskHashInFlight;
}

function getDiskBuildHash() { return { hash: _diskBuildHash, at: _diskBuildHashAt }; }

function getBuildIdentity() {
  return { buildHash: _buildHash, diskBuildHash: _diskBuildHash, diskBuildHashAt: _diskBuildHashAt };
}

// Test seam: set the module's identity state directly so unit tests can drive the stale/refresh
// logic without a real daemon boot.
function _resetBuildIdentityForTests({ buildHash, diskBuildHash, diskBuildHashAt } = {}) {
  _buildHash = buildHash ?? null;
  _diskBuildHash = diskBuildHash ?? null;
  _diskBuildHashAt = diskBuildHashAt ?? 0;
  _diskHashInFlight = null;
  _diskHashWarned = false;
}

module.exports = {
  computeMemdaBuildHash,
  getBuildHash,
  refreshDiskBuildHash,
  getDiskBuildHash,
  getBuildIdentity,
  resolveCodeHashRefreshMs,
  DEFAULT_CODE_HASH_REFRESH_MS,
  _resetBuildIdentityForTests,
};

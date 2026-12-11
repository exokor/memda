'use strict';

// Host compatibility = content hash of the code a host actually loaded (restart/resume design).
// The host hashes its own require.cache; the primary hashes the SAME file list from disk. Equal =>
// same code. Pure and side-effect free at require time; synchronous because it runs once at host
// startup and once per adoption in the primary.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { lockfilesFor } = require('@memda/shared/lockfiles');

const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
// The lockfiles this closure covers come from the TREE (packages/shared/lockfiles.js), never from a
// spelled-out package path: tools keeps one per first-level package directory beside the root lockfile,
// the OSS export is a workspace with the root lockfile alone (no per-package file exists). This
// module's own directory IS the package whose lockfile pins its deps.
const LOCKFILES = lockfilesFor(DEFAULT_REPO_ROOT, path.resolve(__dirname, '..'));

function toPosix(p) { return p.split(path.sep).join('/'); }

// `lockfiles` is
// the ONLY extension point: a caller whose closure covers different packaging
// (the MCP gateway adds packages/agent/package-lock.json) passes its own list. Default
// is LOCKFILES, so every pre-existing caller's file list — and therefore its
// hash — is byte-identical.
function collectClosureFiles({ repoRoot = DEFAULT_REPO_ROOT, cache = require.cache, lockfiles = LOCKFILES } = {}) {
  const root = path.resolve(repoRoot);
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  const out = new Set();
  for (const key of Object.keys(cache || {})) {
    if (!key.startsWith(prefix)) continue;
    const rel = toPosix(key.slice(prefix.length));
    if (!rel || rel.split('/').includes('node_modules')) continue;
    out.add(rel);
  }
  for (const lock of Array.isArray(lockfiles) ? lockfiles : LOCKFILES) {
    if (fs.existsSync(path.join(root, lock))) out.add(lock);
  }
  return [...out].sort();
}

function hashClosureFiles(files, { repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const root = path.resolve(repoRoot);
  const sorted = [...new Set((Array.isArray(files) ? files : []).map(String))].sort();
  const outer = crypto.createHash('sha256');
  for (const rel of sorted) {
    let digest;
    try {
      digest = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, rel))).digest('hex');
    } catch {
      /* expected: an unreadable/missing file contributes the literal 'missing' so the hash never throws */
      digest = 'missing';
    }
    outer.update(`${rel}\0${digest}\n`);
  }
  return outer.digest('hex');
}

function computeClosure({ repoRoot = DEFAULT_REPO_ROOT, cache = require.cache, lockfiles = LOCKFILES } = {}) {
  const started = process.hrtime.bigint();
  const closureFiles = collectClosureFiles({ repoRoot, cache, lockfiles });
  const closureHash = hashClosureFiles(closureFiles, { repoRoot });
  return { closureHash, closureFiles, computedMs: Number(process.hrtime.bigint() - started) / 1e6 };
}

module.exports = { collectClosureFiles, hashClosureFiles, computeClosure };

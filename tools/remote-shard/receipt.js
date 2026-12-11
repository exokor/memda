#!/usr/bin/env node
'use strict';

// The pure half of a distributed test shard -- a tree-bound receipt and the binding it
// carries, plus the accept/refuse decision the integrator runs on a returned shard.
//
// A remote result counts ONLY when its receipt binds the exact tree, lockfile hashes, node
// version, runner sha and (unless the phase is declared platform-neutral) platform. Every
// mismatch is refused with a named reason; the caller then re-runs those files locally.
// Nothing here performs I/O beyond reading the local lockfiles and asking git for one blob
// sha, so it stays pure and unit-testable with an injected execFileSync.
//
// Shapes:
//   binding = { tree, lockHashes, node, platform:{os,arch}, runnerSha }
//   receipt = { v:1, ...binding, files:[{ file, verdict, attempts, seconds }] }

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const RECEIPT_VERSION = 1;
const TREE_RE = /^[a-f0-9]{40}$/;
const VERDICTS = new Set(['pass', 'fail']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sha256Hex(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// computeBinding reads what a remote result must be tied to. `projects` lists the workspace
// projects whose lockfile folds into the result; '.' names the repository-root package-lock.json.
// A missing lockfile contributes `null` (never a throw): an absent lockfile is itself a binding
// value the two sides compare.
function computeBinding({ repoRoot, tree, runnerPath, projects, execFileSync: exec = execFileSync } = {}) {
  if (typeof repoRoot !== 'string' || !repoRoot) throw new Error('computeBinding: repoRoot is required');
  if (!TREE_RE.test(String(tree))) throw new Error(`computeBinding: tree must be a 40-character hex digest (got ${JSON.stringify(tree)})`);
  if (typeof runnerPath !== 'string' || !runnerPath) throw new Error('computeBinding: runnerPath is required');
  const projectList = Array.isArray(projects) ? projects : [];
  const lockHashes = {};
  for (const project of projectList) {
    const dir = project === '.' ? repoRoot : path.join(repoRoot, project);
    const lockfile = path.join(dir, 'package-lock.json');
    let hash = null;
    try {
      hash = sha256Hex(lockfile);
    } catch {
      hash = null; // expected: a missing lockfile is the null binding value, not an error
    }
    lockHashes[project] = hash;
  }
  const runnerSha = String(exec('git', ['rev-parse', `${tree}:${runnerPath}`], { cwd: repoRoot, encoding: 'utf8' })).trim();
  return {
    tree,
    lockHashes,
    node: process.version,
    platform: { os: process.platform, arch: process.arch },
    runnerSha,
  };
}

function buildReceipt(binding, files) {
  if (!isPlainObject(binding)) throw new Error('buildReceipt: binding must be an object');
  if (!Array.isArray(files)) throw new Error('buildReceipt: files must be an array');
  return { v: RECEIPT_VERSION, ...binding, files };
}

function compareLockHashes(gotLocks, expectedLocks) {
  if (!isPlainObject(gotLocks) || !isPlainObject(expectedLocks)) return false;
  const gotKeys = Object.keys(gotLocks).sort();
  const expectedKeys = Object.keys(expectedLocks).sort();
  if (gotKeys.length !== expectedKeys.length) return false;
  for (let i = 0; i < gotKeys.length; i += 1) {
    if (gotKeys[i] !== expectedKeys[i]) return false;
  }
  for (const key of expectedKeys) {
    if (gotLocks[key] !== expectedLocks[key]) return false;
  }
  return true;
}

// verifyReceipt never throws on junk input: any malformed field is a named refusal.
function verifyReceipt(receipt, expected, options = {}) {
  const requested = Array.isArray(options.files) ? options.files : [];
  const platformNeutral = options.platformNeutral === true;
  if (!isPlainObject(receipt) || !isPlainObject(expected)) {
    return { accept: false, reasons: ['receipt-not-an-object'], platformOnly: false };
  }

  const reasons = [];

  if (receipt.v !== RECEIPT_VERSION) {
    reasons.push(`version-mismatch: expected ${RECEIPT_VERSION} got ${JSON.stringify(receipt.v)}`);
  }
  if (receipt.tree !== expected.tree) {
    reasons.push(`tree-mismatch: expected ${expected.tree} got ${JSON.stringify(receipt.tree)}`);
  }
  if (!compareLockHashes(receipt.lockHashes, expected.lockHashes)) {
    reasons.push('lock-hashes-mismatch');
  }
  if (receipt.node !== expected.node) {
    reasons.push(`node-mismatch: expected ${expected.node} got ${JSON.stringify(receipt.node)}`);
  }
  if (receipt.runnerSha !== expected.runnerSha) {
    reasons.push(`runner-sha-mismatch: expected ${expected.runnerSha} got ${JSON.stringify(receipt.runnerSha)}`);
  }
  if (!platformNeutral) {
    const gotPlatform = isPlainObject(receipt.platform) ? receipt.platform : {};
    const expectedPlatform = isPlainObject(expected.platform) ? expected.platform : {};
    if (gotPlatform.os !== expectedPlatform.os || gotPlatform.arch !== expectedPlatform.arch) {
      reasons.push(`platform-mismatch: expected ${expectedPlatform.os}/${expectedPlatform.arch} got ${JSON.stringify(gotPlatform)}`);
    }
  }

  if (!Array.isArray(receipt.files)) {
    reasons.push('files-missing: receipt has no files array');
  } else {
    const counts = new Map();
    for (const entry of receipt.files) {
      const name = isPlainObject(entry) ? entry.file : entry;
      counts.set(name, (counts.get(name) || 0) + 1);
    }
    const requestedCounts = new Map();
    for (const name of requested) requestedCounts.set(name, (requestedCounts.get(name) || 0) + 1);

    const duplicates = [...counts].filter(([, count]) => count > 1).map(([name]) => name);
    if (duplicates.length) reasons.push(`files-duplicate: ${duplicates.join(', ')}`);

    const missing = [];
    for (const [name, count] of requestedCounts) {
      if ((counts.get(name) || 0) < count) missing.push(name);
    }
    if (missing.length) reasons.push(`files-missing: ${missing.join(', ')}`);

    const extra = [];
    for (const name of counts.keys()) {
      if (!requestedCounts.has(name)) extra.push(name);
    }
    if (extra.length) reasons.push(`files-extra: ${extra.join(', ')}`);

    for (const entry of receipt.files) {
      const verdict = isPlainObject(entry) ? entry.verdict : undefined;
      if (!VERDICTS.has(verdict)) {
        reasons.push(`verdict-invalid: ${JSON.stringify(verdict)} (expected pass or fail)`);
        break;
      }
    }
  }

  // `platformOnly` names the ONE refusal a per-file neutral acceptance may still answer: every
  // other binding matched and the platform is the sole reason the whole receipt was refused. It is
  // false whenever anything else mismatched, and false when the receipt is accepted (reasons empty).
  // Unknown per-row fields (e.g. member-run's `inputDigest`) are ignored above: only file/verdict
  // are read, so a richer row still verifies.
  const platformOnly = reasons.length > 0 && reasons.every((reason) => reason.startsWith('platform-mismatch:'));
  return { accept: reasons.length === 0, reasons, platformOnly };
}

module.exports = {
  RECEIPT_VERSION,
  computeBinding,
  buildReceipt,
  verifyReceipt,
};

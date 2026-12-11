'use strict';

// tools/privacy/public-policy.js — OSS leak prevention.
//
// The problem this file solves: the engine reads its whole policy from the export routing registry,
// which routes PERSONAL and never ships. In the destination there is no routing.json, so
// `--generic-only` exits 1 with ~4000 findings -- every review rule became an error and no waiver
// applied (measured on an exported copy). The EXPORT writes a PUBLIC PART of the
// policy next to the engine (`tools/privacy/public-policy.json`) and generic mode reads it.
//
// What the part may carry is the whole design of this file: `severity` (a rule-to-severity map, no
// value) and the WAIVERS whose path is already a DESTINATION path -- the ones that are only true in
// the tree they were mapped to. It carries NO term, NO reviewTerm, NO host, NO commitIdentity, NO
// canary and NO publish root: each of those names a private class or a private value, and a public
// tree must never carry them.
//
// The writers (one place, so the export, the stored export base and the sync all carry the same
// bytes) and the readers:
//   buildPublicPolicy / serializePublicPolicy   the writing side -- the export's snapshot module
//                                               emits the part as ONE MORE FILE of the destination
//                                               snapshot it builds, from the policy at that
//                                               revision. `export` writes that snapshot and
//                                               writes no second copy (an export-only write would
//                                               be built from the WORKING TREE's routing.json and
//                                               disagree with the snapshot for any older `--rev`);
//   readPublicPolicy / parsePublicPolicy /
//   applyPublicPolicy / withTreePublicPolicy     the reading side -- generic mode (policy.js's
//                                               loadGenericPolicy, from the filesystem) and a
//                                               DESTINATION-origin scan of an exported tree, a
//                                               revision or an index (scan.js: the same validator
//                                               serves the filesystem read and the blob read).
//
// The part is validated on READ with the SAME validators the tools policy uses at load time, so an
// expired waiver is the same PolicyError here as there, and a malformed part is never a silent
// no-waiver scan.

const fs = require('node:fs');
const path = require('node:path');
const {
  PolicyError, validateSeverity, validateAllowEntries, validateWaiverPaths, WAIVER_FIELDS,
  BINARY_ALLOW_FIELDS, utcDay, isNonEmptyString,
} = require('./policy');

const SCHEMA = 'privacy-public-policy/1';
/** The part's own path, TOOLS-relative: the export maps it (`tools/` -> `tools/`) like any other file. */
const PUBLIC_POLICY_REPO_PATH = 'tools/privacy/public-policy.json';
/** This module's own path in its repo, in the same both-trees form (`tools/privacy...` / `tools/privacy/...`). */
const ENGINE_REPO_PATH = path.relative(path.resolve(__dirname, '..', '..'), __filename).split(path.sep).join('/');
const SHA256_RE = /^[0-9a-f]{64}$/;
/**
 * The engine's own directory RELATIVE TO ITS REPO ROOT: `tools/privacy` in tools, `tools/privacy` in
 * the destination. One computation serves both, so no caller has to know which tree it is in.
 */
const ENGINE_REPO_DIR = path.relative(path.resolve(__dirname, '..', '..'), __dirname).split(path.sep).join('/');
/** The part's path inside the tree being scanned, in that tree's own spelling. */
const PUBLIC_POLICY_TREE_PATH = `${ENGINE_REPO_DIR}/public-policy.json`;
/**
 * The directories the part can sit in, relative to a tree's root. The engine ships as `tools/privacy`
 * in tools and as `tools/privacy` in the destination (routing.json maps `tools/` -> `tools/`), and both
 * are real: generic mode runs from the destination's own engine (`tools/privacy`), while a TOOLS-mode
 * scan of an EXPORTED tree reads the destination spelling out of the tree it is scanning. The running
 * engine's own spelling is tried first.
 */
const PUBLIC_POLICY_DIRS = [...new Set([ENGINE_REPO_DIR, 'tools/privacy', 'tools/privacy'])];

/**
 * The rule ids that would name a private class or a private value. `term:*` and `name:*` are
 * the engine's own per-term rules (`gitleaks-config.js`), `canary*` the per-canary ones; anything
 * else (`labelled-secret`, `generic-api-key`, `commit-identity`, …) is a structural rule whose
 * waiver is a statement about a value, never about a term.
 */
function isPrivateRuleId(rule) {
  return rule.startsWith('term:') || rule.startsWith('name') || rule.startsWith('canary');
}

/** JSON with sorted object keys at every level: the same part serializes to the same bytes. */
function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]));
  }
  return value;
}

const invalidPart = (message) => new PolicyError('public-policy-invalid', message);

/**
 * The `allow` entries that may travel: not a term rule (that would name a private class), a plain
 * `path` (a `pathSha256`-only waiver names no path this tree can match) and a path that ROUTES to
 * `dest` -- a waiver for a file that stays in tools is not a statement about this tree. The path is
 * mapped; every other field travels unchanged.
 */
function keptWaivers(entries, { dest, mapPath, destOfPath }) {
  const out = [];
  for (const entry of entries || []) {
    if (isPrivateRuleId(String(entry.rule))) continue;
    if (!isNonEmptyString(entry.path)) continue;
    if (destOfPath(entry.path) !== dest) continue;
    out.push({ ...entry, path: mapPath(entry.path) });
  }
  return out;
}

/** The same rule for `binaryAllow`: kept by its `sha256`, with its path mapped. */
function keptBinaryAllows(entries, { dest, mapPath, destOfPath }) {
  const out = [];
  for (const entry of entries || []) {
    if (!isNonEmptyString(entry.path)) {
      out.push({ ...entry });
      continue;
    }
    if (destOfPath(entry.path) !== dest) continue;
    out.push({ ...entry, path: mapPath(entry.path) });
  }
  return out;
}

/**
 * The public part of a loaded tools policy: `{ schema, dest, sourcePolicySha, severity, binaryAllow,
 * allow }` and nothing else. `sourcePolicySha` is the tools policy's own `sha256`, so a reader can
 * tell whether the tree it is scanning was exported from THIS policy.
 */
function buildPublicPolicy(policy, { dest, mapPath, destOfPath } = {}) {
  if (!policy || typeof policy !== 'object') throw invalidPart('buildPublicPolicy needs a loaded policy');
  if (!isNonEmptyString(dest)) throw invalidPart('buildPublicPolicy needs a destination');
  if (typeof mapPath !== 'function' || typeof destOfPath !== 'function') {
    throw invalidPart('buildPublicPolicy needs mapPath and destOfPath');
  }
  const where = { dest, mapPath, destOfPath };
  return {
    schema: SCHEMA,
    dest,
    // The BASE sha: a consumer overlay (`--consumer pii-scan`) changes
    // policy.sha256 but not the policy this export was written from, so a reader compares the same
    // value back.
    sourcePolicySha: policy.baseSha256 || policy.sha256,
    severity: policy.severity,
    binaryAllow: keptBinaryAllows(policy.binaryAllow, where),
    allow: keptWaivers(policy.allow, where),
  };
}

/** Stable JSON text (sorted keys, 2-space indent, trailing newline) -- diffable and re-derivable. */
function serializePublicPolicy(part) {
  return `${JSON.stringify(sortKeys(part), null, 2)}\n`;
}

/**
 * Validate a parsed part with the tools policy's OWN validators (every field required, the
 * digest 64 lowercase hex, `expires` not in the past). Every refusal is `public-policy-invalid`
 * (exit 2), whatever the entry-level code was: a reader of a public part has one thing to do about
 * it -- re-export the tree. The entry validators' own messages are index- and field-based and
 * value-free, so they travel.
 */
function validatePublicPolicy(part, { now = Date.now() } = {}) {
  if (!part || typeof part !== 'object' || Array.isArray(part)) throw invalidPart('the public policy part is not an object');
  if (part.schema !== SCHEMA) {
    throw invalidPart(`the public policy part carries schema ${JSON.stringify(part.schema === undefined ? null : part.schema)}; expected ${SCHEMA}`);
  }
  if (!isNonEmptyString(part.dest)) throw invalidPart('the public policy part names no destination');
  if (typeof part.sourcePolicySha !== 'string' || !SHA256_RE.test(part.sourcePolicySha)) {
    throw invalidPart('the public policy part sourcePolicySha is not 64 lowercase hex');
  }
  try {
    return {
      schema: SCHEMA,
      dest: part.dest,
      sourcePolicySha: part.sourcePolicySha,
      severity: validateSeverity(part.severity),
      allow: validateWaiverPaths(
        validateAllowEntries(part.allow, WAIVER_FIELDS, 'allow-invalid', 'valueSha256', utcDay(now)),
        'allow-invalid',
      ),
      binaryAllow: validateAllowEntries(part.binaryAllow, BINARY_ALLOW_FIELDS, 'binary-allow-invalid', 'sha256', utcDay(now)),
    };
  } catch (error) {
    if (error instanceof PolicyError) throw invalidPart(`the public policy part is invalid: ${error.message}`);
    throw error;
  }
}

const partPathIn = (root, dir) => path.join(root, dir, 'public-policy.json');

/**
 * Parse and validate ONE part's text -- whatever it was read from (a file, a git blob, an index
 * entry). `label` is what the caller found it at and is the only thing a message names: the part's
 * own content is never echoed. Every refusal is `public-policy-invalid`.
 */
function parsePublicPolicy(text, { label = PUBLIC_POLICY_TREE_PATH, now = Date.now() } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw invalidPart(`the public policy part ${label} is not JSON (${error.name})`);
  }
  return validatePublicPolicy(parsed, { now });
}

/**
 * Apply a VALIDATED part to a policy: the staleness rule, then the merge. A part written for another
 * policy is `public-policy-stale` (the tree was exported from a policy that is not this one, so its
 * waivers describe another tree -- silently ignoring them, or silently honouring them, is exactly
 * what this part exists to prevent); `null` (no part at all) leaves the policy untouched.
 */
function applyPublicPolicy(policy, part) {
  if (part === null || part === undefined) return policy;
  const base = policy.baseSha256 || policy.sha256;
  if (part.sourcePolicySha !== base) {
    throw new PolicyError('public-policy-stale',
      `the public policy part in the tree being scanned was written for policy ${part.sourcePolicySha.slice(0, 12)}..., `
      + `not ${String(base).slice(0, 12)}...; re-export the tree before scanning it`);
  }
  return {
    ...policy,
    allow: [...(policy.allow || []), ...part.allow],
    binaryAllow: [...(policy.binaryAllow || []), ...part.binaryAllow],
  };
}

/** The part's absolute path inside `root`: the one that EXISTS, else the engine's own spelling. */
function publicPolicyFile(root) {
  const files = PUBLIC_POLICY_DIRS.map((dir) => partPathIn(root, dir));
  return files.find((file) => fs.existsSync(file)) || files[0];
}

/** Read and validate the part in `root`; `null` when the tree carries none (today's behaviour). */
function readPublicPolicy(root, { now = Date.now() } = {}) {
  for (const dir of PUBLIC_POLICY_DIRS) {
    const file = partPathIn(root, dir);
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw invalidPart(`the public policy part ${dir}/public-policy.json is present but unreadable (${error.code})`);
    }
    return parsePublicPolicy(text, { label: `${dir}/public-policy.json`, now });
  }
  return null;
}

/**
 * A TOOLS-mode scan of an EXPORTED tree (`npm run scan:private` scans an export copy with the
 * full policy). The tools policy's own waivers are written in TOOLS paths, so they cannot match a
 * path inside the export; the export's public part carries the same waivers under their DESTINATION
 * paths, and the tree says which policy it came from. A `sourcePolicySha` that is not this policy's
 * is `public-policy-stale` -- the export copy predates the policy, so its waivers describe another
 * tree, and silently ignoring them (or silently applying them) is exactly the failure this part
 * exists to prevent. A tree with no part at all is returned unchanged.
 */
function withTreePublicPolicy(policy, treeRoot, { now = Date.now() } = {}) {
  return applyPublicPolicy(policy, readPublicPolicy(treeRoot, { now }));
}

module.exports = {
  SCHEMA,
  ENGINE_REPO_PATH,
  PUBLIC_POLICY_REPO_PATH,
  PUBLIC_POLICY_TREE_PATH,
  PUBLIC_POLICY_DIRS,
  buildPublicPolicy,
  serializePublicPolicy,
  parsePublicPolicy,
  validatePublicPolicy,
  applyPublicPolicy,
  readPublicPolicy,
  withTreePublicPolicy,
  publicPolicyFile,
  isPrivateRuleId,
};

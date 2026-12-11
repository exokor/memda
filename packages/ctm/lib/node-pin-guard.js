'use strict';
// The CTM + Memda entry guard that
// refuses to start an application under the wrong Node runtime.
//
// Why: the daemon, /ctm-dev, and skill subprocesses share a single compiled better-sqlite3 /
// sqlite-vec / tree-sitter binary, which is built for ONE Node major (ABI). Launching under a
// different major can prevent the native modules from loading and cause repeated startup failures.
//
// The guarded application root is FIXED: the directory two levels above this file, i.e. the root
// THIS copy of the module was installed into. It is never `process.cwd()`, never an ancestor, never
// inferred from `.git`, from the presence or absence of a pin file, from a directory name, from
// `opts.startDir`/`opts.root` or from the environment. A shipped public payload therefore anchors on
// its OWN manifest role and its OWN `packages/shared/release-runtime-policy.json`, and can never inherit an
// enclosing source checkout's pin -- there is no ancestor walk left to inherit one from.
//
// The runtime decision itself is deliberately NOT re-derived here: assertPinnedNode() calls the ONE
// canonical fixed-root guard (`tools/check-node-abi.js`) that ships inside this same application root,
// so the explicit SOURCE/PUBLIC roles, the exact version/ABI comparison and the SOURCE-only resolver
// stay in exactly one implementation. findPinRoot()/readPin() are READ-ONLY lookups for the
// native-health remediation caller; they never assert, never execute a resolver and never climb.
//
// Requiring this module is inert: nothing is read, resolved or exited until one of the exported
// functions is called, and the canonical guard is acquired lazily at that point.

const fs = require('fs');
const path = require('path');

// This module's OWN application root: `<root>/packages/ctm/lib/node-pin-guard.js` -> `<root>`.
const APP_ROOT = path.resolve(__dirname, '..', '..', '..');
// Fixed LITERAL relative paths BELOW that root. The canonical guard and the canonical pure policy
// validator are reached through these two literals only -- never through a caller-supplied, candidate
// or environment-selected module path.
const MANIFEST_RELATIVE_PATH = 'package.json';
const NODE_PIN_RELATIVE_PATH = '.node-version';
const POLICY_DATA_RELATIVE_PATH = 'packages/shared/release-runtime-policy.json';
// EX_CONFIG: the exact historical stop code, and the code the canonical guard's own CLI exits with.
const REFUSAL_EXIT_CODE = 78;
const MAX_LABEL_LENGTH = 240;
const MISMATCH_PREFIX = 'Node runtime pin mismatch for this application root: ';
const GUARD_UNAVAILABLE_LABEL = 'the canonical fixed-root runtime guard could not be loaded from this application root';
const CHECK_FAILED_LABEL = 'the canonical fixed-root runtime guard refused this process';
const FALLBACK_LABEL = 'runtime role check failed';

let canonicalGuardCache = null;
let canonicalPolicyCache = null;

// Lazy, fixed-literal acquisition, reached only from the guarded assert: a missing or broken helper
// is one bounded refusal at the call site instead of an uncaught MODULE_NOT_FOUND while this module
// is being required.
function loadCanonicalGuard() {
  if (!canonicalGuardCache) canonicalGuardCache = require('../../../tools/check-node-abi.js');
  return canonicalGuardCache;
}

function loadCanonicalPolicyValidator() {
  if (!canonicalPolicyCache) canonicalPolicyCache = require('../../shared/release-runtime-policy.js');
  return canonicalPolicyCache;
}

// One line, bounded and whitespace-collapsed: a fixed label (optionally carrying a validated numeric
// version/ABI from the canonical guard) can never grow the diagnostic or inject extra lines.
function bounded(text) {
  const collapsed = String(text === undefined || text === null ? '' : text).replace(/\s+/gu, ' ').trim();
  if (collapsed === '') return FALLBACK_LABEL;
  return collapsed.length > MAX_LABEL_LENGTH ? collapsed.slice(0, MAX_LABEL_LENGTH - 1) + '\u2026' : collapsed;
}

// The canonical guard's OWN typed refusal (its `NodeRuntimeRefusal`) carries a constructed, bounded
// label and nothing else. Any other throw is reported with one static label: this module never
// forwards an unknown error's message, `cause`, getter or stack, and a hostile accessor can never
// turn a refusal into an uncaught crash.
function canonicalRefusalLabel(error) {
  try {
    if (error && error.name === 'NodeRuntimeRefusal' && error.code === 'NODE_RUNTIME_ROLE_REFUSED'
      && typeof error.message === 'string') {
      return error.message;
    }
  } catch {
    return CHECK_FAILED_LABEL;
  }
  return CHECK_FAILED_LABEL;
}

function emitRemediation(label) {
  process.stderr.write(
    [
      '',
      '  \u2716 Wrong Node.js runtime for this application.',
      `      ${label}`,
      '',
      '  Native modules require the configured Node runtime.',
      '  Start with that runtime and try again.',
      '',
    ].join('\n') + '\n'
  );
}

// One refusal, two delivery modes: the typed NODE_PIN_MISMATCH exception (opts.throwInstead), or the
// historical bounded stderr remediation plus the exact EX_CONFIG exit before any application or
// native import. An unknown or missing role, policy or helper is a refusal -- never `{pinned:false}`.
function refuse(throwInstead, label) {
  const text = bounded(label);
  if (throwInstead) {
    const error = new Error(MISMATCH_PREFIX + text);
    error.code = 'NODE_PIN_MISMATCH';
    throw error;
  }
  emitRemediation(text);
  process.exit(REFUSAL_EXIT_CODE);
  return { pinned: true, ok: false }; // unreachable
}

// This root's OWN `memdaRuntime` role record, or null when the manifest is missing, unreadable or
// not a JSON object carrying one. The closed role shape is enforced by the canonical validator.
function readOwnManifestRole() {
  let manifestBytes = null;
  try {
    manifestBytes = fs.readFileSync(path.join(APP_ROOT, MANIFEST_RELATIVE_PATH));
  } catch {
    return null;
  }
  let manifest = null;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch {
    return null;
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) return null;
  if (!Object.prototype.hasOwnProperty.call(manifest, 'memdaRuntime')) return null;
  return manifest.memdaRuntime;
}

// This root's OWN policy DATA, validated and hashed by the ONE canonical pure policy validator --
// never a second JSON policy validator, version constant or hash implementation.
function readOwnPolicyRecord() {
  let policyBytes = null;
  try {
    policyBytes = fs.readFileSync(path.join(APP_ROOT, POLICY_DATA_RELATIVE_PATH));
  } catch {
    return null;
  }
  try {
    const parsed = loadCanonicalPolicyValidator().parseReleaseRuntimePolicy(policyBytes);
    return { policy: parsed.policy, sha256: parsed.sha256 };
  } catch {
    return null;
  }
}

function canonicalRole(roleValue, policySha256) {
  try {
    return loadCanonicalPolicyValidator().validateRuntimeRole(roleValue, policySha256);
  } catch {
    return null;
  }
}

// The pin THIS module's own application root is configured for, or null when its own role, manifest
// or policy record is missing/invalid: a SOURCE root's own `.node-version`, or a PUBLIC root's own
// policy version. The canonical validator decides which of the two this is (a source role validates
// with no policy digest, a public role only against the raw digest of this root's policy DATA), so no
// role name, version rule or hash rule is re-implemented here.
function ownConfiguredPin() {
  const role = readOwnManifestRole();
  if (role === null) return null;
  if (canonicalRole(role, null) !== null) return readPinFile(APP_ROOT);
  const policy = readOwnPolicyRecord();
  if (policy === null) return null;
  if (canonicalRole(role, policy.sha256) === null) return null;
  return policy.policy.nodeVersion;
}

// The OWN root's `.node-version` pin (SOURCE role). The caller passes this module's fixed application
// root; no ancestor, caller-named or environment-selected root is ever read.
function readPinFile(root) {
  try {
    return fs.readFileSync(path.join(root, '.node-version'), 'utf8').replace(/[v\s]/g, '');
  } catch {
    return '';
  }
}

function isOwnApplicationRoot(candidate) {
  if (candidate === undefined || candidate === null) return false;
  return path.resolve(String(candidate)) === APP_ROOT;
}

function isInsideOwnApplicationRoot(candidate) {
  if (candidate === undefined || candidate === null) return false;
  const resolved = path.resolve(String(candidate));
  return resolved === APP_ROOT || resolved.startsWith(APP_ROOT + path.sep);
}

// READ-ONLY: the configured pin of THIS module's own application root. A root this module does not
// own reads as ''. The native-health remediation caller compares that value and never treats an empty
// result as permission -- assertPinnedNode() always runs the canonical guard instead.
function readPin(root) {
  if (!isOwnApplicationRoot(root)) return '';
  return ownConfiguredPin() || '';
}

// READ-ONLY: is `startDir` inside the application root this module was installed in, and does that
// root declare a recognised SOURCE/PUBLIC role? Returns that root, or null. It never climbs: a
// directory above the root, an unrelated directory and a root whose own role is missing or invalid
// all answer null, so an enclosing source checkout can never lend its pin to a root that has none.
function findPinRoot(startDir = APP_ROOT) {
  if (!isInsideOwnApplicationRoot(startDir)) return null;
  return ownConfiguredPin() === null ? null : APP_ROOT;
}

// Assert the running Node is the runtime THIS application root is configured for. The decision is the
// canonical fixed-root guard's, taken at THIS module's own root. On refusal: bounded stderr
// remediation plus exit 78 (EX_CONFIG), or the typed NODE_PIN_MISMATCH exception -- in both cases
// before any application or native module is imported. Success keeps the historical data shape.
function assertPinnedNode(opts = {}) {
  const throwInstead = Boolean(opts && opts.throwInstead);
  // `opts.startDir`, `opts.root` and the environment are deliberately NOT consulted: the guarded root
  // is fixed, so no caller can redirect this check into another tree or waive it.
  let guard = null;
  try {
    guard = loadCanonicalGuard();
  } catch {
    return refuse(throwInstead, GUARD_UNAVAILABLE_LABEL);
  }
  let facts = null;
  let refusal = CHECK_FAILED_LABEL;
  try {
    facts = guard.checkNodeAbiRuntime({ root: APP_ROOT });
  } catch (error) {
    refusal = canonicalRefusalLabel(error);
  }
  if (facts === null) return refuse(throwInstead, refusal);
  // The canonical guard returns the projection for the role it selected; anything else is a refusal
  // rather than a permissive `{pinned:false}`.
  if (typeof facts.nodeVersion !== 'string' || facts.nodeVersion === '') {
    return refuse(throwInstead, CHECK_FAILED_LABEL);
  }
  return { pinned: true, ok: true, root: APP_ROOT, pin: facts.nodeVersion, running: process.version };
}

module.exports = { assertPinnedNode, findPinRoot, readPin };

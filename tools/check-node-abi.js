#!/usr/bin/env node
'use strict';

/**
 * The ONE runtime-role guard.
 *
 * The guarded application root is FIXED: the parent directory of this file. It is never searched
 * for, never taken from `process.cwd()`, never inferred from `.git`, a pin file, the presence of a
 * policy or the directory basename, and never selectable from argv or the environment. The manifest
 * at that root decides the role:
 *
 *   role `source` (owner AND public open-source checkouts): the record's own `check` selector, which
 *   is DECLARED in the manifest and never inferred from PATH, from a file's presence or from the
 *   directory name, names the mode:
 *
 *     `check` absent or `'pin'` (owner checkout): the root's own `.node-version` pin is read and its
 *     own `tools/node-bin.sh` resolver is executed, so the RUNNING interpreter must be exactly the pin
 *     AND share its ABI. A wrong major, or the same ABI at a different version, is refused.
 *
 *     `check` `'minimum'` (public open-source checkout): the root manifest's own `engines.node` is a
 *     MINIMUM (">=x.y.z") and the running interpreter must be at or above it. `.node-version` is only
 *     the recommended/tested version and is NOT compared, no resolver is executed, and nothing is
 *     read from the ambient PATH. An unknown or malformed selector is refused.
 *
 *   role `public` (shipped payload): the root's own `packages/shared/release-runtime-policy.json` is read
 *   through the same pure validator and its RAW digest must equal the role's `policySha256`; the
 *   running version and ABI must then equal the policy's exactly. A public payload NEVER runs
 *   `tools/node-bin.sh`, never execs a downloader and never consults a parent, a pin or PATH.
 *
 * A missing/invalid role, an unknown/malformed source selector, a missing or malformed policy, a hash
 * mismatch, a missing source pin or resolver, a malformed `engines.node` minimum and any ABI/version
 * mismatch all refuse with the fixed exit code 78 and one bounded diagnostic line -- never a raw
 * exception, a stack trace or an absolute path from this host. There is no environment waiver: the
 * historical `CTM_ALLOW_ABI_MISMATCH` escape hatch is gone.
 *
 * Every diagnostic is a FIXED label this module constructs (plus, where it is a validated runtime
 * fact, a numeric version/ABI). No unknown error's `message`, getter, `toString`, `cause` or stack is
 * ever read or forwarded, so caller-provided keys or bytes can never appear in the output. The
 * canonical validator is acquired LAZILY from a fixed literal path below this guard's own APP_ROOT,
 * so a missing/broken helper is one bounded 78 line rather than an uncaught module-load crash.
 *
 * Import-safe: `require()` runs no check, loads no helper and exits nothing. The CLI entry point
 * always uses the fixed root and the real process; the root/resolver/probe parameters below exist
 * for in-process tests only and are unreachable from argv or the environment.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const APP_ROOT = path.resolve(__dirname, '..');
const REFUSAL_EXIT_CODE = 78;
const MANIFEST_RELATIVE_PATH = 'package.json';
const NODE_PIN_RELATIVE_PATH = '.node-version';
const NODE_RESOLVER_RELATIVE_PATH = 'tools/node-bin.sh';
const CANONICAL_VALIDATOR_RELATIVE_PATH = 'packages/shared/release-runtime-policy.js';
const POLICY_DATA_RELATIVE_PATH = 'packages/shared/release-runtime-policy.json';
const ROLE_SOURCE = 'source';
const ROLE_PUBLIC = 'public';
// The `source` role's own declared mode selector (`memdaRuntime.check`), admitted by the canonical
// validator: `'pin'` (the default when the key is absent) is the owner pin+resolver contract,
// `'minimum'` the public open-source `engines.node` minimum.
const SOURCE_CHECK_MINIMUM = 'minimum';
const MAX_MESSAGE_LENGTH = 240;
const EXACT_VERSION = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/u;
// The ONE accepted minimum spelling: exactly `>=x.y.z`. A caret, tilde, bare/exact version, union or
// empty string is a malformed minimum, not a looser one.
const MINIMUM_RANGE = /^>=\s*((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))$/u;
const STATIC_FALLBACK_MESSAGE = 'runtime role check failed';
// The directory chain a relative file path sits under, derived from the path itself so the two
// can never name different layouts (an export that moves packages/shared/ moves both at once).
const dirSegments = (relativePath) => path.posix.dirname(relativePath).split('/');

// The canonical validator is acquired LAZILY, from a fixed literal path below THIS guard's own
// APP_ROOT -- never from the caller-named root, an ancestor, PATH or a fixture-provided JS. Nothing
// about the module load happens before the guarded check, so a missing or broken helper is one
// bounded refusal line (exit 78) instead of an uncaught MODULE_NOT_FOUND with a host path.
let canonicalValidatorCache = null;

class NodeRuntimeRefusal extends Error {
  constructor(message) {
    super(message);
    this.name = 'NodeRuntimeRefusal';
    this.code = 'NODE_RUNTIME_ROLE_REFUSED';
  }
}

function refuse(message) {
  throw new NodeRuntimeRefusal(message);
}

// One line, bounded. Every caller of this helper passes a CONSTRUCTED fixed label (optionally with a
// validated numeric version/ABI); no unknown error's `message`, getter, `toString`, `cause` or stack
// is ever read, so arbitrary caller input cannot reach the diagnostic.
function bounded(message) {
  const text = String(message === undefined || message === null ? '' : message)
    .replace(/\s+/gu, ' ')
    .trim();
  if (text.length === 0) return STATIC_FALLBACK_MESSAGE;
  return text.length > MAX_MESSAGE_LENGTH ? text.slice(0, MAX_MESSAGE_LENGTH - 1) + '\u2026' : text;
}

function normalizeVersion(value) {
  return String(value === undefined || value === null ? '' : value).trim().replace(/^v/u, '');
}

// Every owned component BELOW the fixed root is observed before it is read or executed: a linked
// directory would silently redirect the read/exec to foreign data, and a refusal must name the
// component shape, never a resolved foreign path.
function assertOwnedDirectoryChain(appRoot, segments, label) {
  let current = appRoot;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat = null;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error && error.code === 'ENOENT') refuse(label + ' is missing: ' + segment);
      refuse(label + ' is unreadable: ' + segment);
    }
    if (stat.isSymbolicLink()) refuse(label + ' must not be a symlink: ' + segment);
    if (!stat.isDirectory()) refuse(label + ' must be a directory: ' + segment);
  }
}

// An owned root component must be a real regular file: a linked or special node would silently
// redirect the role decision (or the resolver exec) outside the root this guard was fixed to.
function assertOwnedRegularFile(appRoot, relativePath, label) {
  const target = path.join(appRoot, relativePath);
  let stat = null;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') refuse(label + ' is missing: ' + relativePath);
    refuse(label + ' is unreadable: ' + relativePath);
  }
  if (stat.isSymbolicLink()) refuse(label + ' must not be a symlink: ' + relativePath);
  if (!stat.isFile()) refuse(label + ' must be a regular file: ' + relativePath);
  return target;
}

function readOwnedRegularFile(appRoot, relativePath, label) {
  const target = assertOwnedRegularFile(appRoot, relativePath, label);
  try {
    return fs.readFileSync(target);
  } catch {
    refuse(label + ' is unreadable: ' + relativePath);
  }
  return null;
}

function loadCanonicalValidator() {
  if (canonicalValidatorCache) return canonicalValidatorCache;
  assertOwnedDirectoryChain(APP_ROOT, dirSegments(CANONICAL_VALIDATOR_RELATIVE_PATH), 'canonical runtime-policy validator');
  assertOwnedRegularFile(APP_ROOT, CANONICAL_VALIDATOR_RELATIVE_PATH, 'canonical runtime-policy validator');
  try {
    canonicalValidatorCache = require('../packages/shared/release-runtime-policy.js');
  } catch {
    refuse('the canonical runtime-policy validator could not be loaded');
  }
  return canonicalValidatorCache;
}

// The role NAME is read from this record's OWN data descriptor, never through the prototype chain,
// so an inherited `role` can never select a mode.
function roleNameOf(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const descriptor = Object.getOwnPropertyDescriptor(value, 'role');
  if (!descriptor) return null;
  if (typeof descriptor.get === 'function' || typeof descriptor.set === 'function') return null;
  return typeof descriptor.value === 'string' ? descriptor.value : null;
}

// The root's OWN manifest: a real regular file below the fixed root, parsed once so the role AND the
// `engines.node` minimum (the `'minimum'` source mode) come from one read of one object.
function readManifest(appRoot) {
  const bytes = readOwnedRegularFile(appRoot, MANIFEST_RELATIVE_PATH, 'package manifest');
  let manifest = null;
  try {
    manifest = JSON.parse(bytes.toString('utf8'));
  } catch {
    refuse('package manifest is not valid JSON: ' + MANIFEST_RELATIVE_PATH);
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    refuse('package manifest must be a JSON object: ' + MANIFEST_RELATIVE_PATH);
  }
  if (!Object.prototype.hasOwnProperty.call(manifest, 'memdaRuntime')) {
    refuse('package manifest carries no memdaRuntime role: ' + MANIFEST_RELATIVE_PATH);
  }
  return manifest;
}

function assertRuntimeRole(value, policySha256) {
  const { validateRuntimeRole } = loadCanonicalValidator();
  try {
    return validateRuntimeRole(value, policySha256);
  } catch {
    // A fixed label: the pure validator's own diagnostic is not forwarded, because a caller-provided
    // property name or value can appear in it.
    refuse('package manifest memdaRuntime role is not a valid role for this application root');
  }
  return null;
}

// The runtime overrides this guard's own spawns must never inherit. A real CTM boot sets
// CTM_PROCESS_ROLE and then preloads the test env-guard through NODE_OPTIONS/NODE_PATH; that preload
// prints its own stripping diagnostic, and because the facts probe below PARSES the child's stdout,
// those foreign bytes made a perfectly valid pinned runtime read as "the resolved pinned runtime
// reported no version or ABI". The same four names are what `tools/node-bin.sh`'s run_bootstrap strips
// before it runs its own metadata bootstrap, so a nested child is observed identically either way.
// Dropping them also removes a preload's ability to rewrite `process.version`/`process.versions` in
// the child that reports the facts: this narrows the injection surface, it never relaxes the exact
// pin/version/ABI comparison performed on the answer. The PARENT's own `process.env` is never mutated
// -- each spawn gets a fresh copy.
const INHERITED_NODE_OVERRIDES = ['NODE_OPTIONS', 'NODE_PATH', 'npm_execpath', 'npm_node_execpath'];

function childRuntimeEnvironment() {
  const environment = { ...process.env };
  for (const name of INHERITED_NODE_OVERRIDES) delete environment[name];
  return environment;
}

function defaultRunResolver({ appRoot, resolverPath }) {
  return execFileSync('bash', [resolverPath], {
    cwd: appRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: childRuntimeEnvironment(),
  }).trim();
}

function defaultReadRuntimeFacts(executable) {
  const output = execFileSync(executable, ['-p', 'process.version + " " + process.versions.modules'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: childRuntimeEnvironment(),
  }).trim();
  const [version, modules] = output.split(/\s+/u);
  return { version, modules };
}

// SOURCE: own pin, own resolver, then the resolved runtime -- the running interpreter must be the
// pin at the pin's ABI. Nothing here is inferred from the ambient PATH.
function inspectSourceRuntime({ appRoot, runningVersion, runningModules, runResolver, readRuntimeFacts }) {
  const pin = readOwnedRegularFile(appRoot, NODE_PIN_RELATIVE_PATH, 'source node pin')
    .toString('utf8')
    .trim()
    .replace(/^v/u, '');
  if (!EXACT_VERSION.test(pin)) {
    refuse('source node pin must be an exact numeric x.y.z version: ' + NODE_PIN_RELATIVE_PATH);
  }
  assertOwnedDirectoryChain(appRoot, dirSegments(NODE_RESOLVER_RELATIVE_PATH), 'source node resolver');
  const resolverPath = assertOwnedRegularFile(appRoot, NODE_RESOLVER_RELATIVE_PATH, 'source node resolver');
  let resolvedPath = '';
  try {
    resolvedPath = String(runResolver({ appRoot, resolverPath }) || '').trim();
  } catch {
    refuse('the source node resolver failed: ' + NODE_RESOLVER_RELATIVE_PATH);
  }
  if (resolvedPath === '') {
    refuse('the source node resolver produced no runtime path: ' + NODE_RESOLVER_RELATIVE_PATH);
  }
  let facts = {};
  try {
    facts = readRuntimeFacts(resolvedPath) || {};
  } catch {
    refuse('the resolved pinned runtime could not be inspected');
  }
  const resolvedVersion = normalizeVersion(facts.version);
  const resolvedModules = String(facts.modules === undefined || facts.modules === null ? '' : facts.modules).trim();
  if (!EXACT_VERSION.test(resolvedVersion) || resolvedModules === '') {
    refuse('the resolved pinned runtime reported no version or ABI');
  }
  if (resolvedVersion !== pin) {
    refuse('the resolved pinned runtime is not the pinned version ' + pin);
  }
  if (runningVersion !== pin) {
    refuse('this process runs Node ' + (runningVersion === '' ? '(unknown)' : runningVersion)
      + ' but the source pin is ' + pin);
  }
  if (runningModules !== resolvedModules) {
    refuse('this process ABI ' + runningModules + ' does not match the pinned runtime ABI ' + resolvedModules);
  }
  return Object.freeze({ role: ROLE_SOURCE, nodeVersion: runningVersion, modules: runningModules });
}

// Numeric x.y.z comparison of two EXACT_VERSION strings (a lexicographic compare would put 9 above
// 24). Both inputs are already validated as exact numeric versions by the caller.
function compareVersions(left, right) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

// SOURCE, declared mode `'minimum'`: the public open-source checkout. The root manifest's own
// `engines.node` is a MINIMUM (">=x.y.z") and the running interpreter must be at or above it. No
// pin is read, no resolver is executed, nothing is taken from PATH, and the ABI is deliberately NOT
// compared -- a minimum admits several runtimes, so there is no single pinned ABI to compare against;
// native-module health for such a checkout is the native-binary engines probe's business (run before
// any test spawns), not this install-time guard's, which runs before node_modules exists at all.
function inspectSourceMinimumRuntime({ manifest, runningVersion, runningModules }) {
  const engines = manifest.engines;
  const enginesRecord = engines !== null && typeof engines === 'object' && !Array.isArray(engines) ? engines : null;
  const range = enginesRecord !== null && Object.prototype.hasOwnProperty.call(enginesRecord, 'node')
    ? enginesRecord.node
    : undefined;
  const match = typeof range === 'string' ? MINIMUM_RANGE.exec(range.trim()) : null;
  if (match === null) {
    refuse('package manifest must declare engines.node as a minimum such as ">=24.22.0": ' + MANIFEST_RELATIVE_PATH);
  }
  if (!EXACT_VERSION.test(runningVersion) || runningModules === '') {
    refuse('this process reported no usable Node version or ABI');
  }
  const minimum = match[1];
  if (compareVersions(runningVersion, minimum) < 0) {
    refuse('this process runs Node ' + runningVersion + ' but this checkout requires Node >= ' + minimum);
  }
  return Object.freeze({ role: ROLE_SOURCE, nodeVersion: runningVersion, modules: runningModules });
}

// PUBLIC: own policy DATA, the same pure validator, and the role hash. No resolver, no exec, no
// downloader, no parent and no PATH.
function inspectPublicRuntime({ appRoot, role, runningVersion, runningModules }) {
  const { parseReleaseRuntimePolicy } = loadCanonicalValidator();
  assertOwnedDirectoryChain(appRoot, dirSegments(POLICY_DATA_RELATIVE_PATH), 'public runtime policy');
  const policyBytes = readOwnedRegularFile(appRoot, POLICY_DATA_RELATIVE_PATH, 'public runtime policy');
  let parsed = null;
  try {
    parsed = parseReleaseRuntimePolicy(policyBytes);
  } catch {
    // Fixed label: a JSON syntax error quotes the offending bytes, and a malformed record's own
    // diagnostic may quote a caller-provided key.
    refuse('public runtime policy is not a valid canonical policy record');
  }
  assertRuntimeRole(role, parsed.sha256);
  const { policy } = parsed;
  if (runningVersion !== policy.nodeVersion) {
    refuse('this process runs Node ' + (runningVersion === '' ? '(unknown)' : runningVersion)
      + ' but the public runtime policy requires ' + policy.nodeVersion);
  }
  if (runningModules !== policy.modules) {
    refuse('this process ABI ' + runningModules + ' does not match the public runtime policy ABI ' + policy.modules);
  }
  return Object.freeze({
    role: ROLE_PUBLIC,
    nodeVersion: policy.nodeVersion,
    modules: policy.modules,
    policySha256: parsed.sha256,
  });
}

function checkNodeAbiRuntime({
  root = APP_ROOT,
  runResolver = defaultRunResolver,
  readRuntimeFacts = defaultReadRuntimeFacts,
  runningVersion = process.version,
  runningModules = process.versions.modules,
} = {}) {
  const appRoot = path.resolve(root);
  const manifest = readManifest(appRoot);
  const role = manifest.memdaRuntime;
  const roleName = roleNameOf(role);
  if (roleName === null) {
    refuse('package manifest memdaRuntime role is missing or malformed: ' + MANIFEST_RELATIVE_PATH);
  }
  const version = normalizeVersion(runningVersion);
  const modules = String(runningModules === undefined || runningModules === null ? '' : runningModules).trim();
  if (roleName === ROLE_SOURCE) {
    // The canonical validator decides whether the record is well formed AND, through the projection
    // it returns, which of the two SOURCE modes the record declares. An absent selector projects no
    // `check` key at all and stays the owner pin+resolver default.
    const selected = assertRuntimeRole(role, null);
    if (selected !== null && selected.check === SOURCE_CHECK_MINIMUM) {
      return inspectSourceMinimumRuntime({ manifest, runningVersion: version, runningModules: modules });
    }
    return inspectSourceRuntime({ appRoot, runningVersion: version, runningModules: modules, runResolver, readRuntimeFacts });
  }
  if (roleName === ROLE_PUBLIC) {
    return inspectPublicRuntime({ appRoot, role, runningVersion: version, runningModules: modules });
  }
  refuse("package manifest memdaRuntime.role must be '" + ROLE_SOURCE + "' or '" + ROLE_PUBLIC + "'");
  return null;
}

// The CLI entry point: `root` is defaulted to the FIXED application root, and nothing in argv or
// the environment can change it (the parameter exists so a focused test can point the same code at
// an owned fixture tree).
function main({ root = APP_ROOT, write = (text) => process.stderr.write(text) } = {}) {
  try {
    checkNodeAbiRuntime({ root });
    return 0;
  } catch (error) {
    // A KNOWN refusal carries only a constructed fixed label (plus, where it is a validated runtime
    // fact, a numeric version/ABI). Anything else is reported with a static fallback rather than a
    // framework/environment message this guard did not author.
    const label = error instanceof NodeRuntimeRefusal ? error.message : STATIC_FALLBACK_MESSAGE;
    write('[node-abi] ' + bounded(label) + '\n');
    return REFUSAL_EXIT_CODE;
  }
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  APP_ROOT,
  REFUSAL_EXIT_CODE,
  checkNodeAbiRuntime,
  main,
};

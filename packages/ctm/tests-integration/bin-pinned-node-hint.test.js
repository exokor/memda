'use strict';
// @test-inputs: ../lib/node-pin-guard.js ../../../tools/check-node-abi.js ../../../tools/managed-node-bin.js ../../shared/release-runtime-policy.js ../../shared/release-runtime-policy.json ../../shared/managed-runtime.js ../../shared/release-filesystem.js ../../shared/runtime-provenance.js ../../../.node-version ../../../package.json

// bin/activation-payload-report.js and bin/memory-census.js must
// print the pinned-node PATH hint (instead of a raw native-load stack trace / generic
// "fatal:" line) when better-sqlite3 (or, for memory-census.js, any future native
// dependency) fails to load under the wrong Node ABI.
//
// Part A unit-tests the shared classifier (lib/pinned-node-hint.js) directly -- fast,
// exact, no process spawning.
// Part B simulates the real failure end to end for activation-payload-report.js with a
// `--require` preload that intercepts `Module._load('better-sqlite3', ...)` and throws the
// exact error shape a real ABI mismatch produces (ERR_DLOPEN_FAILED with a
// NODE_MODULE_VERSION message).
//
// This integration owner also holds the
// entry guard's fixed application-root contract (lib/node-pin-guard.js). That contract's real-path
// failure -- a public payload inheriting an enclosing source checkout's pin -- only shows up in a
// real payload layout observed through a real child process, so those cases live in the section at
// the bottom of this file.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binDirName } = require('@memda/shared/repo-root');
const { copyRelativeRequireClosure } = require('../tests/helpers/relative-require-closure');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const { projectDirs } = require('../../../tools/lib-repo-layout');
const { NODE_BIN_RELATIVE } = require('@memda/shared/runtime-provenance');
const { execFileSync } = require('node:child_process');

const { isNodeAbiMismatchError, pinnedNodeHintMessage } = require('../lib/pinned-node-hint');
const nodePinGuard = require('../lib/node-pin-guard');

const ROOT = path.resolve(__dirname, '..');
// The report is a CTM-PROJECT script, so it is named by MODULE SPECIFIER and never by a `<...>/bin/...`
// join (the same rule as machine-pool-status.test.js's ctm-pool.js and landing-forward.test.js's
// land.js): REPO_BIN_DIR above names the REPO ROOT's script directory ('bin' here, 'tools' in the OSS
// export -- shared/repo-root.binScript() answers that same ROOT bin), while the report lives in the
// project's own script directory, which the export keeps. Joining the ROOT name to a project-relative
// entry dialled `packages/ctm/tools/activation-payload-report.js` in the export -- a path that tree
// does not carry -- so the child died in MODULE_NOT_FOUND (exit 1) before the report could exit 2.
const ACTIVATION_REPORT = require.resolve('../bin/activation-payload-report.js');

// ---------------------------------------------------------------- Part A: the classifier

test('isNodeAbiMismatchError recognizes ERR_DLOPEN_FAILED and NODE_MODULE_VERSION messages', () => {
  assert.equal(isNodeAbiMismatchError(Object.assign(new Error('boom'), { code: 'ERR_DLOPEN_FAILED' })), true);
  assert.equal(isNodeAbiMismatchError(new Error('requires NODE_MODULE_VERSION 141')), true);
  assert.equal(isNodeAbiMismatchError(new Error('ENOENT: no such file')), false);
  assert.equal(isNodeAbiMismatchError(null), false);
});

test('pinnedNodeHintMessage names the tool and the notarized-node PATH', () => {
  const message = pinnedNodeHintMessage('memory-census');
  assert.match(message, /\[memory-census\]/);
  assert.match(message, /notarized-node\/bin/);
});

// ---------------------------------------------------------------- Part B: end to end

function writeAbiMismatchPreload(dir) {
  const preloadPath = path.join(dir, 'simulate-abi-mismatch.js');
  fs.writeFileSync(preloadPath, `
    'use strict';
    const Module = require('module');
    const original = Module._load;
    Module._load = function (request, parent, isMain) {
      if (request === 'better-sqlite3') {
        const err = new Error(
          "The module '/fake/build/Release/better_sqlite3.node' was compiled against a "
          + 'different Node.js version using NODE_MODULE_VERSION 127. This version of '
          + 'Node.js requires NODE_MODULE_VERSION 141.'
        );
        err.code = 'ERR_DLOPEN_FAILED';
        throw err;
      }
      return original.apply(this, arguments);
    };
  `);
  return preloadPath;
}

function runWithSimulatedAbiMismatch(scriptArgs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-abi-mismatch-'));
  const preloadPath = writeAbiMismatchPreload(dir);
  try {
    execFileSync(process.execPath, ['--require', preloadPath, ...scriptArgs], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout: '', stderr: '' };
  } catch (error) {
    return {
      status: error.status,
      stdout: String(error.stdout || ''),
      stderr: String(error.stderr || ''),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('activation-payload-report.js prints the pinned-node hint and exits 2 on an ABI mismatch', () => {
  const result = runWithSimulatedAbiMismatch([ACTIVATION_REPORT]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /notarized-node\/bin/);
  assert.doesNotMatch(result.stderr, /at Object\.<anonymous>/, 'must not leak a raw require() stack trace');
});

// ---------------------------------------------------------------------------
// The entry guard's fixed application root (lib/node-pin-guard.js)
// ---------------------------------------------------------------------------
//
// Filesystem and real-child MECHANISM tests. Each case copies the REAL module -- together with the
// canonical tools/check-node-abi.js guard and the canonical shared policy validator -- into an owned
// temporary tree, so the guard's own fixed application root IS the fixture and the behaviour is
// observed through a real child process (the guard calls process.exit on refusal, so it can never be
// exercised in-process). These cases are not native, packaging, platform or release qualification,
// and nothing here downloads a runtime: the public payload fixture carries a CLEARLY SYNTHETIC policy
// record derived from the canonical DATA shape with THIS test process's own version/ABI substituted.
// Its four archive digests are never derived, fetched or authenticated here.

const APP_ROOT = path.resolve(ROOT, '../..');
// The layout's own directory names for the three projects a payload carries (the CTM project,
// 'shared' and 'memda'; the 'packages/...' spellings in the OSS export) plus this tree's entry
// script directory. The fixtures below build a payload root out of these names, so a path the test
// writes is always the path the same test reads.
const CTM_DIR = projectDirs(APP_ROOT).ctm;
const AGENT_DIR = projectDirs(APP_ROOT)['memda'];
const SHARED_DIR = projectDirs(APP_ROOT)['shared-storage'];
const GUARD_MODULE_RELATIVE_PATH = path.join(CTM_DIR, 'lib', 'node-pin-guard.js');
const CANONICAL_GUARD_RELATIVE_PATH = path.join(REPO_BIN_DIR, 'check-node-abi.js');
const POLICY_VALIDATOR_RELATIVE_PATH = path.join(SHARED_DIR, 'release-runtime-policy.js');
const POLICY_DATA_RELATIVE_PATH = path.join(SHARED_DIR, 'release-runtime-policy.json');
const GUARD_MODULE_SOURCE_PATH = path.join(APP_ROOT, GUARD_MODULE_RELATIVE_PATH);
const CANONICAL_GUARD_SOURCE_PATH = path.join(APP_ROOT, CANONICAL_GUARD_RELATIVE_PATH);
const POLICY_VALIDATOR_SOURCE_PATH = path.join(APP_ROOT, POLICY_VALIDATOR_RELATIVE_PATH);
const POLICY_DATA_SOURCE_PATH = path.join(APP_ROOT, POLICY_DATA_RELATIVE_PATH);
const SENTINEL_TEXT = 'outside sentinel: untouched\n';
const PAYLOAD_RESOLVER_MARKER = 'PAYLOAD_RESOLVER_RAN';
// A marker a SOURCE `'minimum'` fixture's own resolver drops if it is ever reached: the minimum mode
// must never execute a resolver even though the tree still ships one.
const MIN_RESOLVER_MARKER = 'MIN_RESOLVER_RAN';

function runningMajor() {
  return Number(process.versions.node.split('.')[0]);
}

function runningVersion() {
  return String(process.version).replace(/^v/u, '');
}

// An exact x.y.z pin at a major this runtime is not.
function otherMajorPin() {
  return `${runningMajor() + 7}.0.1`;
}

// The canonical record's closed shape with this process's own version/ABI substituted, so the public
// role can be exercised on an ordinary CI host with no Node 24 runtime installed. The archive digests
// are carried verbatim from the canonical record because no case here derives, downloads or
// authenticates an archive; nothing in this fixture claims to be the official public runtime.
function syntheticPolicyRecord() {
  const canonical = JSON.parse(fs.readFileSync(POLICY_DATA_SOURCE_PATH, 'utf8'));
  return {
    ...canonical,
    nodeVersion: runningVersion(),
    modules: String(process.versions.modules),
    supportedReleaseMajors: [runningMajor()],
  };
}

function policyBytes(record) {
  return Buffer.from(`${JSON.stringify(record, null, 2)}\n`, 'utf8');
}

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function writePin(file, pin) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${pin}\n`);
}

// The owner's pinned launcher: resolves the runtime this test process is already running.
function writeRuntimeResolver(file, runtimePath) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/usr/bin/env bash\nprintf '%s\\n' ${JSON.stringify(runtimePath)}\n`);
}

// A resolver above the payload that must NEVER run: it records that it was reached, then fails.
function writeTrapResolver(file, markerPath) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/usr/bin/env bash\nprintf 'ran\\n' > ${JSON.stringify(markerPath)}\nprintf /nonexistent/runtime\\n`);
}

function writeManifest(root, memdaRuntime, engines) {
  const manifest = { name: 'node-pin-guard-fixture', version: '0.0.0' };
  if (memdaRuntime !== null) manifest.memdaRuntime = memdaRuntime;
  if (engines !== undefined) manifest.engines = engines;
  fs.writeFileSync(path.join(root, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

// The policy DATA plus the role record that binds it: the public role is only valid against the raw
// digest of the bytes actually written here, so a case that changes the record changes the digest.
function installPublicRole(root, record, roleOverride) {
  const bytes = policyBytes(record);
  fs.writeFileSync(path.join(root, POLICY_DATA_RELATIVE_PATH), bytes);
  writeManifest(root, roleOverride === undefined
    ? { schemaVersion: 1, role: 'public', policySha256: sha256Hex(bytes) }
    : roleOverride);
}

// The SHIPPED payload shape: the root manifest carries the public role, packages/shared/ carries the policy
// DATA and the one canonical validator, bin/ carries the canonical fixed-root guard, and this module's
// own copy sits under packages/ctm/lib. A public payload carries no `.node-version`.
function writePublicPayloadRoot(root, record) {
  fs.mkdirSync(path.join(root, SHARED_DIR), { recursive: true });
  fs.mkdirSync(path.join(root, REPO_BIN_DIR), { recursive: true });
  fs.mkdirSync(path.join(root, CTM_DIR, 'lib'), { recursive: true });
  fs.copyFileSync(POLICY_VALIDATOR_SOURCE_PATH, path.join(root, POLICY_VALIDATOR_RELATIVE_PATH));
  fs.copyFileSync(CANONICAL_GUARD_SOURCE_PATH, path.join(root, CANONICAL_GUARD_RELATIVE_PATH));
  fs.copyFileSync(GUARD_MODULE_SOURCE_PATH, path.join(root, GUARD_MODULE_RELATIVE_PATH));
  // The shipped payload does carry tools/node-bin.sh; the public role must never execute it.
  writeTrapResolver(path.join(root, REPO_BIN_DIR, 'node-bin.sh'), path.join(root, PAYLOAD_RESOLVER_MARKER));
  installPublicRole(root, record);
}

// An owner source-checkout shape: its own `.node-version` pin (when `pin` is a string) with its own
// resolver, plus the canonical guard and the canonical policy validator.
function writeSourceRoot(root, pin) {
  fs.mkdirSync(path.join(root, SHARED_DIR), { recursive: true });
  fs.mkdirSync(path.join(root, REPO_BIN_DIR), { recursive: true });
  fs.mkdirSync(path.join(root, CTM_DIR, 'lib'), { recursive: true });
  fs.copyFileSync(POLICY_VALIDATOR_SOURCE_PATH, path.join(root, POLICY_VALIDATOR_RELATIVE_PATH));
  fs.copyFileSync(CANONICAL_GUARD_SOURCE_PATH, path.join(root, CANONICAL_GUARD_RELATIVE_PATH));
  fs.copyFileSync(GUARD_MODULE_SOURCE_PATH, path.join(root, GUARD_MODULE_RELATIVE_PATH));
  writeRuntimeResolver(path.join(root, REPO_BIN_DIR, 'node-bin.sh'), process.execPath);
  if (pin !== null) writePin(path.join(root, '.node-version'), pin);
  writeManifest(root, { schemaVersion: 1, role: 'source' });
}

// The PUBLIC open-source checkout shape: the manifest DECLARES the `source` role's `'minimum'` mode
// selector with its own `engines.node` MINIMUM (omitted when `minRange` is null), so the running
// interpreter must be at or above it. The tree still SHIPS tools/node-bin.sh, but the minimum mode must
// never execute it -- the resolver written here is a TRAP that drops MIN_RESOLVER_MARKER if it is ever
// reached, and `.node-version` names a version this runtime IS, so a pin read would be no evidence
// either way.
function writeSourceMinimumRoot(root, minRange) {
  fs.mkdirSync(path.join(root, SHARED_DIR), { recursive: true });
  fs.mkdirSync(path.join(root, REPO_BIN_DIR), { recursive: true });
  fs.mkdirSync(path.join(root, CTM_DIR, 'lib'), { recursive: true });
  fs.copyFileSync(POLICY_VALIDATOR_SOURCE_PATH, path.join(root, POLICY_VALIDATOR_RELATIVE_PATH));
  fs.copyFileSync(CANONICAL_GUARD_SOURCE_PATH, path.join(root, CANONICAL_GUARD_RELATIVE_PATH));
  fs.copyFileSync(GUARD_MODULE_SOURCE_PATH, path.join(root, GUARD_MODULE_RELATIVE_PATH));
  writeTrapResolver(path.join(root, REPO_BIN_DIR, 'node-bin.sh'), path.join(root, MIN_RESOLVER_MARKER));
  writePin(path.join(root, '.node-version'), runningVersion());
  writeManifest(root, { schemaVersion: 1, role: 'source', check: 'minimum' }, minRange === null ? undefined : { node: minRange });
}

function writeDriver(driverDir, name, source) {
  fs.mkdirSync(driverDir, { recursive: true });
  const driverPath = path.join(driverDir, name);
  fs.writeFileSync(driverPath, source);
  return driverPath;
}

// The child prints REQUIRED as soon as the guard module is required (so a refusal can be shown to
// happen after the module loaded but before the application started) and APP_STARTED only after the
// guarded call returned.
function guardAssertDriver({ guardPath, call }) {
  return `'use strict';
const guard = require(${JSON.stringify(guardPath)});
process.stdout.write('REQUIRED\\n');
let result = null;
try {
  result = guard.${call};
} catch (error) {
  process.stdout.write('THREW ' + JSON.stringify({
    name: error && error.name,
    code: error && error.code,
    message: error && error.message,
    cause: Boolean(error && error.cause),
    stack: typeof (error && error.stack) === 'string' ? error.stack : '',
  }) + '\\n');
  process.exit(23);
}
process.stdout.write('APP_STARTED ' + JSON.stringify(result) + '\\n');
`;
}

function guardRequireDriver(guardPath) {
  return `'use strict';
const guard = require(${JSON.stringify(guardPath)});
process.stdout.write('REQUIRED ' + JSON.stringify({
  assert: typeof guard.assertPinnedNode,
  find: typeof guard.findPinRoot,
  read: typeof guard.readPin,
}) + '\\n');
`;
}

function guardInspectDriver({ guardPath, ownRoot, insideDir, outsideDir }) {
  return `'use strict';
const guard = require(${JSON.stringify(guardPath)});
process.stdout.write(JSON.stringify({
  own: guard.findPinRoot(${JSON.stringify(ownRoot)}),
  inside: guard.findPinRoot(${JSON.stringify(insideDir)}),
  outside: guard.findPinRoot(${JSON.stringify(outsideDir)}),
  ownPin: guard.readPin(${JSON.stringify(ownRoot)}),
  foreignPin: guard.readPin(${JSON.stringify(outsideDir)}),
}) + '\\n');
`;
}

function runGuardChild(driverPath, { cwd, homeDir, env = {} }) {
  try {
    const stdout = execFileSync(process.execPath, [driverPath], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, HOME: homeDir, ...env },
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    return { status: error.status, stdout: String(error.stdout || ''), stderr: String(error.stderr || '') };
  }
}

function parseThrown(stdout) {
  const marker = stdout.indexOf('THREW ');
  assert.notEqual(marker, -1, `expected a caught typed refusal, got: ${JSON.stringify(stdout)}`);
  return JSON.parse(stdout.slice(marker + 'THREW '.length).trim());
}

function successLine(root, pin) {
  return `REQUIRED\nAPP_STARTED ${JSON.stringify({
    pinned: true,
    ok: true,
    root: fs.realpathSync(root),
    pin,
    running: process.version,
  })}\n`;
}

function treeEntries(root) {
  return fs.readdirSync(root, { recursive: true }).sort();
}

// One owned world per case: the payload root the guard is installed into, plus a directory ABOVE it
// that looks exactly like the owner's monorepo root -- its own `.node-version` pin at a DIFFERENT
// major, both project directories and its own (trapping) resolver. A guard that walked up from its
// own directory would find that pin first and refuse the payload's own correct runtime; the fixed-root
// guard never looks above its own application root, so neither the pin nor the resolver is ever used.
function buildWorld(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-node-pin-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const world = {
    root,
    publicRoot: path.join(root, 'public'),
    sourceRoot: path.join(root, 'source'),
    driverDir: path.join(root, 'driver'),
    homeDir: path.join(root, 'home'),
    markerPath: path.join(root, 'SOURCE_RESOLVER_RAN'),
    sentinelPath: path.join(root, 'outside-sentinel.txt'),
  };
  for (const dir of [world.publicRoot, world.sourceRoot, world.driverDir, world.homeDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  writePin(path.join(root, '.node-version'), otherMajorPin());
  fs.mkdirSync(path.join(root, AGENT_DIR), { recursive: true });
  fs.mkdirSync(path.join(root, CTM_DIR), { recursive: true });
  writeTrapResolver(path.join(root, REPO_BIN_DIR, 'node-bin.sh'), world.markerPath);
  fs.writeFileSync(world.sentinelPath, SENTINEL_TEXT);
  return world;
}

function assertNoGuardEffects(world) {
  assert.equal(fs.existsSync(world.markerPath), false, 'the enclosing source resolver must never run');
  assert.equal(fs.existsSync(path.join(world.publicRoot, PAYLOAD_RESOLVER_MARKER)), false,
    'the public role must never execute a resolver');
  assert.equal(fs.readFileSync(world.sentinelPath, 'utf8'), SENTINEL_TEXT, 'files outside the fixture root stay untouched');
  assert.deepEqual(fs.readdirSync(world.homeDir), [], 'nothing is written into the child HOME');
}

test('source runtime inspection excludes inherited Node preloads from its facts child', (t) => {
  const world = buildWorld(t);
  writeSourceRoot(world.sourceRoot, runningVersion());
  // Both the resolver's metadata child and the final facts child must be isolated.
  // Scrubbing only one subprocess still lets the ambient preload corrupt the other.
  fs.writeFileSync(path.join(world.sourceRoot, REPO_BIN_DIR, 'node-bin.sh'),
    `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} -p 'process.execPath'\n`);
  const marker = path.join(world.root, 'FACTS_PRELOAD_RAN');
  const preload = writeDriver(world.driverDir, 'ambient-preload.js', `
if (process.argv.length === 1) {
  require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');
  process.stdout.write('AMBIENT_PRELOAD\\n');
}
`);
  const driverPath = writeDriver(world.driverDir, 'source-ambient-assert.js', guardAssertDriver({
    guardPath: path.join(world.sourceRoot, GUARD_MODULE_RELATIVE_PATH),
    call: 'assertPinnedNode()',
  }));
  const result = runGuardChild(driverPath, {
    cwd: world.sourceRoot,
    homeDir: world.homeDir,
    env: { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, successLine(world.sourceRoot, runningVersion()));
  assert.equal(fs.existsSync(marker), false, 'metadata inspection must not execute ambient preloads');
  assertNoGuardEffects(world);
});

test('findPinRoot and readPin anchor on this module own application root, never an ancestor', () => {
  const found = nodePinGuard.findPinRoot(path.join(APP_ROOT, CTM_DIR));
  assert.ok(found, 'a caller inside the application root resolves that root');
  assert.equal(fs.realpathSync(found), fs.realpathSync(APP_ROOT));
  assert.equal(fs.realpathSync(nodePinGuard.findPinRoot(__dirname)), fs.realpathSync(APP_ROOT));
  assert.equal(nodePinGuard.findPinRoot(path.dirname(APP_ROOT)), null, 'a directory above the root is outside it');
  assert.equal(nodePinGuard.findPinRoot(os.tmpdir()), null, 'an unrelated directory is outside it');

  const sourcePin = fs.readFileSync(path.join(APP_ROOT, '.node-version'), 'utf8').replace(/[v\s]/g, '');
  assert.match(sourcePin, /^\d+\.\d+\.\d+$/u, 'this checkout declares an exact source pin');
  assert.equal(nodePinGuard.readPin(APP_ROOT), sourcePin, 'the source pin is this root own .node-version');
  assert.equal(nodePinGuard.readPin(path.dirname(APP_ROOT)), '', 'a root this module does not own reads as empty');
  assert.equal(nodePinGuard.readPin(os.tmpdir()), '');
});

test('the public payload passes on its own policy although the enclosing directory looks like a source checkout', (t) => {
  const world = buildWorld(t);
  writePublicPayloadRoot(world.publicRoot, syntheticPolicyRecord());
  const driverPath = writeDriver(world.driverDir, 'public-assert.js', guardAssertDriver({
    guardPath: path.join(world.publicRoot, GUARD_MODULE_RELATIVE_PATH),
    call: 'assertPinnedNode()',
  }));

  const before = treeEntries(world.root);
  const result = runGuardChild(driverPath, { cwd: world.publicRoot, homeDir: world.homeDir });

  // The enclosing directory really does satisfy the historical ancestor walk (its own pin plus both
  // project directories), and that pin names a different major than this runtime, so a guard that
  // climbed to it would refuse here: this is the regression the fixed root removes.
  assert.equal(fs.existsSync(path.join(world.root, '.node-version')), true);
  assert.equal(fs.existsSync(path.join(world.root, AGENT_DIR)), true);
  assert.equal(fs.existsSync(path.join(world.root, CTM_DIR)), true);
  assert.notEqual(otherMajorPin().split('.')[0], String(runningMajor()));

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, successLine(world.publicRoot, runningVersion()));
  assertNoGuardEffects(world);
  assert.deepEqual(treeEntries(world.root), before, 'the guard creates no file anywhere');
});

test('a mismatched or malformed public payload refuses with 78 before the application starts', (t) => {
  const cases = [
    {
      name: 'policy version',
      prepare(world) {
        installPublicRole(world.publicRoot, {
          ...syntheticPolicyRecord(),
          nodeVersion: `${runningMajor() + 1}.0.0`,
          supportedReleaseMajors: [runningMajor() + 1],
        });
        return /public runtime policy requires/u;
      },
    },
    {
      name: 'policy ABI',
      prepare(world) {
        installPublicRole(world.publicRoot, { ...syntheticPolicyRecord(), modules: '1' });
        return /does not match the public runtime policy ABI/u;
      },
    },
    {
      name: 'role hash that does not match the policy bytes',
      prepare(world) {
        installPublicRole(world.publicRoot, syntheticPolicyRecord(),
          { schemaVersion: 1, role: 'public', policySha256: 'f'.repeat(64) });
        return /is not a valid role for this application root/u;
      },
    },
    {
      name: 'no role at all',
      prepare(world) {
        installPublicRole(world.publicRoot, syntheticPolicyRecord(), null);
        return /carries no memdaRuntime role/u;
      },
    },
    {
      name: 'a public role carrying no policy digest',
      prepare(world) {
        installPublicRole(world.publicRoot, syntheticPolicyRecord(), { schemaVersion: 1, role: 'public' });
        return /is not a valid role for this application root/u;
      },
    },
    {
      name: 'an unrecognised role',
      prepare(world) {
        installPublicRole(world.publicRoot, syntheticPolicyRecord(), { schemaVersion: 1, role: 'developer' });
        return /memdaRuntime\.role must be 'source' or 'public'/u;
      },
    },
    {
      name: 'no application manifest at all',
      prepare(world) {
        installPublicRole(world.publicRoot, syntheticPolicyRecord());
        fs.rmSync(path.join(world.publicRoot, 'package.json'));
        return /package manifest is missing: package\.json/u;
      },
    },
    {
      name: 'missing policy DATA',
      prepare(world) {
        installPublicRole(world.publicRoot, syntheticPolicyRecord());
        fs.rmSync(path.join(world.publicRoot, POLICY_DATA_RELATIVE_PATH));
        return /public runtime policy is missing: packages\/shared\/release-runtime-policy\.json/u;
      },
    },
    {
      name: 'missing canonical policy validator',
      prepare(world) {
        installPublicRole(world.publicRoot, syntheticPolicyRecord());
        fs.rmSync(path.join(world.publicRoot, POLICY_VALIDATOR_RELATIVE_PATH));
        return /canonical runtime-policy validator is missing: packages\/shared\/release-runtime-policy\.js/u;
      },
    },
    {
      name: 'missing canonical guard helper',
      prepare(world) {
        installPublicRole(world.publicRoot, syntheticPolicyRecord());
        fs.rmSync(path.join(world.publicRoot, CANONICAL_GUARD_RELATIVE_PATH));
        return /could not be loaded from this application root/u;
      },
    },
  ];

  for (const testCase of cases) {
    const world = buildWorld(t);
    writePublicPayloadRoot(world.publicRoot, syntheticPolicyRecord());
    const expected = testCase.prepare(world);
    const driverPath = writeDriver(world.driverDir, 'public-refusal.js', guardAssertDriver({
      guardPath: path.join(world.publicRoot, GUARD_MODULE_RELATIVE_PATH),
      call: 'assertPinnedNode()',
    }));

    const before = treeEntries(world.root);
    const result = runGuardChild(driverPath, { cwd: world.publicRoot, homeDir: world.homeDir });

    assert.equal(result.status, 78, `${testCase.name}: the exact EX_CONFIG refusal code`);
    assert.equal(result.stdout, 'REQUIRED\n', `${testCase.name}: refused before the application started`);
    assert.match(result.stderr, expected, testCase.name);
    assert.doesNotMatch(result.stderr, /\n\s+at /u, `${testCase.name}: no stack frame`);
    assert.equal(result.stderr.includes(otherMajorPin()), false, `${testCase.name}: no enclosing pin was read`);
    assert.equal(result.stderr.includes(path.basename(world.root)), false, `${testCase.name}: no host path`);
    assertNoGuardEffects(world);
    assert.deepEqual(treeEntries(world.root), before, `${testCase.name}: no other file effects`);
  }
});

test('the source role keeps its own pin and resolver, and never borrows the enclosing pin', (t) => {
  {
    const world = buildWorld(t);
    writeSourceRoot(world.sourceRoot, runningVersion());
    const driverPath = writeDriver(world.driverDir, 'source-assert.js', guardAssertDriver({
      guardPath: path.join(world.sourceRoot, GUARD_MODULE_RELATIVE_PATH),
      call: 'assertPinnedNode()',
    }));
    const result = runGuardChild(driverPath, { cwd: world.sourceRoot, homeDir: world.homeDir });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, successLine(world.sourceRoot, runningVersion()));
    assertNoGuardEffects(world);
  }
  {
    // The OWN pin names another major while the ENCLOSING directory carries this runtime's own pin:
    // the refusal must name the own pin, so no enclosing pin can rescue this root.
    const world = buildWorld(t);
    writeSourceRoot(world.sourceRoot, otherMajorPin());
    writePin(path.join(world.root, '.node-version'), runningVersion());
    const driverPath = writeDriver(world.driverDir, 'source-wrong-pin.js', guardAssertDriver({
      guardPath: path.join(world.sourceRoot, GUARD_MODULE_RELATIVE_PATH),
      call: 'assertPinnedNode()',
    }));
    const result = runGuardChild(driverPath, { cwd: world.sourceRoot, homeDir: world.homeDir });
    assert.equal(result.status, 78);
    assert.equal(result.stdout, 'REQUIRED\n');
    assert.ok(result.stderr.includes(`pinned version ${otherMajorPin()}`), 'the refusal names the own pin');
    assertNoGuardEffects(world);
  }
  {
    // No own pin at all: refused outright, never satisfied from the enclosing pin above it.
    const world = buildWorld(t);
    writeSourceRoot(world.sourceRoot, null);
    writePin(path.join(world.root, '.node-version'), runningVersion());
    const driverPath = writeDriver(world.driverDir, 'source-missing-pin.js', guardAssertDriver({
      guardPath: path.join(world.sourceRoot, GUARD_MODULE_RELATIVE_PATH),
      call: 'assertPinnedNode()',
    }));
    const result = runGuardChild(driverPath, { cwd: world.sourceRoot, homeDir: world.homeDir });
    assert.equal(result.status, 78);
    assert.match(result.stderr, /source node pin is missing: \.node-version/u);
    assertNoGuardEffects(world);
  }
});

// The SOURCE role's DECLARED `'minimum'` mode -- the public open-source checkout. It reads the
// root manifest's OWN `engines.node` minimum, admits any running Node at or above it, and never reads
// `.node-version` or executes `tools/node-bin.sh`. This is the check `tools/check-node-abi.js` runs
// for the source role, without deleting the public engines-minimum check.
test('the source role requires its own engines minimum, never borrows an enclosing pin, and never runs a resolver', (t) => {
  {
    // Any running Node at or above the declared minimum passes, and the resolver is never executed
    // even though the tree ships one.
    const world = buildWorld(t);
    writeSourceMinimumRoot(world.sourceRoot, '>=20.0.0');
    const driverPath = writeDriver(world.driverDir, 'source-min-ok.js', guardAssertDriver({
      guardPath: path.join(world.sourceRoot, GUARD_MODULE_RELATIVE_PATH),
      call: 'assertPinnedNode()',
    }));
    const result = runGuardChild(driverPath, { cwd: world.sourceRoot, homeDir: world.homeDir });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, successLine(world.sourceRoot, runningVersion()));
    assert.equal(fs.existsSync(path.join(world.sourceRoot, MIN_RESOLVER_MARKER)), false,
      'the minimum role must never execute a resolver');
    assertNoGuardEffects(world);
  }
  {
    // The OWN minimum is above this runtime while the ENCLOSING directory carries this runtime's own
    // pin: the refusal names the own minimum, so no enclosing pin can rescue this root.
    const world = buildWorld(t);
    const tooNew = `${runningMajor() + 7}.0.1`;
    writeSourceMinimumRoot(world.sourceRoot, `>=${tooNew}`);
    writePin(path.join(world.root, '.node-version'), runningVersion());
    const driverPath = writeDriver(world.driverDir, 'source-min-too-new.js', guardAssertDriver({
      guardPath: path.join(world.sourceRoot, GUARD_MODULE_RELATIVE_PATH),
      call: 'assertPinnedNode()',
    }));
    const result = runGuardChild(driverPath, { cwd: world.sourceRoot, homeDir: world.homeDir });
    assert.equal(result.status, 78);
    assert.equal(result.stdout, 'REQUIRED\n');
    assert.ok(result.stderr.includes(`requires Node >= ${tooNew}`), 'the refusal names the own minimum');
    assertNoGuardEffects(world);
  }
  for (const [name, minRange] of [
    ['no engines at all', null],
    ['an exact version instead of a minimum', runningVersion()],
    ['a caret range', `^${runningVersion()}`],
  ]) {
    // No usable own minimum: refused outright, never satisfied from the enclosing pin above it.
    const world = buildWorld(t);
    writeSourceMinimumRoot(world.sourceRoot, minRange);
    writePin(path.join(world.root, '.node-version'), runningVersion());
    const driverPath = writeDriver(world.driverDir, 'source-min-malformed.js', guardAssertDriver({
      guardPath: path.join(world.sourceRoot, GUARD_MODULE_RELATIVE_PATH),
      call: 'assertPinnedNode()',
    }));
    const result = runGuardChild(driverPath, { cwd: world.sourceRoot, homeDir: world.homeDir });
    assert.equal(result.status, 78, name);
    assert.match(result.stderr, /must declare engines\.node as a minimum/u, name);
    assertNoGuardEffects(world);
  }
  {
    // An unknown `check` selector is refused through the same child-process harness: the canonical
    // validator admits only 'pin' and 'minimum', and the guard reports one bounded 78 line.
    const world = buildWorld(t);
    writeSourceRoot(world.sourceRoot, runningVersion());
    writeManifest(world.sourceRoot, { schemaVersion: 1, role: 'source', check: 'latest' });
    const driverPath = writeDriver(world.driverDir, 'source-unknown-check.js', guardAssertDriver({
      guardPath: path.join(world.sourceRoot, GUARD_MODULE_RELATIVE_PATH),
      call: 'assertPinnedNode()',
    }));
    const result = runGuardChild(driverPath, { cwd: world.sourceRoot, homeDir: world.homeDir });
    assert.equal(result.status, 78);
    assert.equal(result.stdout, 'REQUIRED\n');
    assert.match(result.stderr, /is not a valid role for this application root/u);
    assert.doesNotMatch(result.stderr, /\n\s+at /u, 'no stack frame');
    assertNoGuardEffects(world);
  }
});

test('opts.throwInstead keeps the typed NODE_PIN_MISMATCH refusal instead of exiting', (t) => {
  const cases = [
    {
      name: 'policy version mismatch',
      prepare(world) {
        installPublicRole(world.publicRoot, {
          ...syntheticPolicyRecord(),
          nodeVersion: `${runningMajor() + 1}.0.0`,
          supportedReleaseMajors: [runningMajor() + 1],
        });
        return /public runtime policy requires/u;
      },
    },
    {
      name: 'missing canonical guard helper',
      prepare(world) {
        installPublicRole(world.publicRoot, syntheticPolicyRecord());
        fs.rmSync(path.join(world.publicRoot, CANONICAL_GUARD_RELATIVE_PATH));
        return /could not be loaded from this application root/u;
      },
    },
  ];

  for (const testCase of cases) {
    const world = buildWorld(t);
    writePublicPayloadRoot(world.publicRoot, syntheticPolicyRecord());
    const expected = testCase.prepare(world);
    const driverPath = writeDriver(world.driverDir, 'throwing-assert.js', guardAssertDriver({
      guardPath: path.join(world.publicRoot, GUARD_MODULE_RELATIVE_PATH),
      call: 'assertPinnedNode({"throwInstead":true})',
    }));

    const result = runGuardChild(driverPath, { cwd: world.publicRoot, homeDir: world.homeDir });

    assert.equal(result.status, 23, `${testCase.name}: the child caught the thrown refusal`);
    assert.doesNotMatch(result.stdout, /APP_STARTED/u, testCase.name);
    const thrown = parseThrown(result.stdout);
    assert.equal(thrown.name, 'Error', testCase.name);
    assert.equal(thrown.code, 'NODE_PIN_MISMATCH', testCase.name);
    assert.equal(thrown.cause, false, `${testCase.name}: no error cause is attached`);
    assert.match(thrown.message, /^Node runtime pin mismatch for this application root: /u, testCase.name);
    assert.match(thrown.message, expected, testCase.name);
    assert.equal(thrown.message.includes(path.basename(world.root)), false, `${testCase.name}: no private path`);
    assert.doesNotMatch(thrown.message, /ENOENT|EACCES|MODULE_NOT_FOUND|\n/u, `${testCase.name}: no raw I/O text`);
    assertNoGuardEffects(world);
  }
});

test('requiring the guard is inert and no caller-named directory redirects the check', (t) => {
  {
    // The canonical helper is missing, so a guarded assert refuses -- but requiring the module itself
    // stays inert: it loads no helper, reads nothing and exits nothing.
    const world = buildWorld(t);
    writePublicPayloadRoot(world.publicRoot, syntheticPolicyRecord());
    fs.rmSync(path.join(world.publicRoot, CANONICAL_GUARD_RELATIVE_PATH));
    assert.equal(fs.existsSync(path.join(world.publicRoot, CANONICAL_GUARD_RELATIVE_PATH)), false);

    const driverPath = writeDriver(world.driverDir, 'inert-require.js',
      guardRequireDriver(path.join(world.publicRoot, GUARD_MODULE_RELATIVE_PATH)));
    const result = runGuardChild(driverPath, { cwd: world.publicRoot, homeDir: world.homeDir });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `REQUIRED ${JSON.stringify({ assert: 'function', find: 'function', read: 'function' })}\n`);
    assertNoGuardEffects(world);
  }
  {
    // A caller-named start directory -- the enclosing source-looking tree, or an unrelated directory --
    // is not a root selector and cannot waive the check: the payload still passes on its OWN role.
    const world = buildWorld(t);
    writePublicPayloadRoot(world.publicRoot, syntheticPolicyRecord());
    for (const startDir of [world.root, os.tmpdir()]) {
      const driverPath = writeDriver(world.driverDir, 'start-dir.js', guardAssertDriver({
        guardPath: path.join(world.publicRoot, GUARD_MODULE_RELATIVE_PATH),
        call: `assertPinnedNode({"startDir":${JSON.stringify(startDir)}})`,
      }));
      const result = runGuardChild(driverPath, { cwd: world.publicRoot, homeDir: world.homeDir });
      assert.equal(result.status, 0, `${startDir}: ${result.stderr}`);
      assert.equal(result.stdout, successLine(world.publicRoot, runningVersion()));
    }
    assertNoGuardEffects(world);
  }
  {
    // The read-only lookups resolve the payload's OWN root and its own policy version; a directory this
    // module does not own reads as null / ''.
    const world = buildWorld(t);
    writePublicPayloadRoot(world.publicRoot, syntheticPolicyRecord());
    const realPublicRoot = fs.realpathSync(world.publicRoot);
    const driverPath = writeDriver(world.driverDir, 'inspect.js', guardInspectDriver({
      guardPath: path.join(world.publicRoot, GUARD_MODULE_RELATIVE_PATH),
      ownRoot: realPublicRoot,
      insideDir: path.join(realPublicRoot, CTM_DIR),
      outsideDir: fs.realpathSync(world.root),
    }));
    const result = runGuardChild(driverPath, { cwd: world.publicRoot, homeDir: world.homeDir });
    assert.equal(result.status, 0, result.stderr);
    const inspected = JSON.parse(result.stdout);
    assert.equal(inspected.own, realPublicRoot, 'findPinRoot(own root) resolves the payload root');
    assert.equal(inspected.inside, realPublicRoot, 'findPinRoot(a directory inside it) resolves the payload root');
    assert.equal(inspected.outside, null, 'a directory above it is outside');
    assert.equal(inspected.ownPin, runningVersion(), 'readPin(own root) reads the payload policy version');
    assert.equal(inspected.foreignPin, '', 'readPin(a foreign root) reads as empty');
    assertNoGuardEffects(world);
  }
});

// ---------------------------------------------------------------------------
// tools/managed-node-bin.js — the ONE fixed-own-root runtime chooser
// ---------------------------------------------------------------------------
//
// The shipped shells no longer decide the runtime themselves: tools/node-bin.sh asks this helper for
// the application root's OWN declared runtime role, and (for a managed payload) for the one runtime
// its receipt proves. These cases run the REAL helper against OWNED fixture roots, with the helper's
// whole shared closure COPIED INTO the fixture (the helper is never stubbed away, and no production
// override/force flag exists to opt out of it).
//
// The public fixtures below are DATA fixtures: the manifest role, the policy bytes and the retained
// receipt are admitted by the canonical READER, and nothing in them claims a native, platform or
// release qualification. `--role` is a DATA read and is proved as one; the DEFAULT mode must still
// refuse such a fixture, because the runtime it names does not exist to be proved.

const MANAGED_NODE_BIN_RELATIVE_PATH = path.join(REPO_BIN_DIR, 'managed-node-bin.js');
const PUBLIC_RUNTIME_SOURCE = 'verified-public-distribution';
// The helper's whole closure: the helper, the one canonical reader and every module they require,
// derived from the source itself (a layout that splits one of them, like the OSS export's link
// entries, loads runtime and section files a hand-written list would miss).
function writeManagedNodeBinClosure(root) {
  const closure = copyRelativeRequireClosure(APP_ROOT, [MANAGED_NODE_BIN_RELATIVE_PATH], root);
  assert.ok(closure.includes(path.join(SHARED_DIR, 'managed-runtime.js')),
    'the helper closure reaches the canonical managed-runtime reader');
}

// A source-declared managed root: its own `.node-version` pin and policy DATA are irrelevant to the
// helper (a SOURCE role never selects a path here), but the role itself must be admitted.
function writeManagedSourceRoot(root) {
  writeManagedNodeBinClosure(root);
  fs.writeFileSync(path.join(root, POLICY_DATA_RELATIVE_PATH), policyBytes(syntheticPolicyRecord()));
  writeManifest(root, { schemaVersion: 1, role: 'source' });
}

// A DATA-only synthetic public payload. The capture digests are placeholder hex: this fixture is
// admitted as DATA and never executed, and it is deliberately never presented as a genuine capture.
function syntheticPublicReceipt(root, record) {
  // The RAW Node distribution's own `bin/node` under the runner root (runtime-provenance.js
  // NODE_BIN_RELATIVE), never this repository's script directory: the two are spelled the same in
  // tools and differ in the OSS export, whose script directory is `tools/`.
  const nodePath = path.join(root, ...NODE_BIN_RELATIVE);
  return {
    available: true,
    schemaVersion: 1,
    selectedPath: nodePath,
    execPath: nodePath,
    binarySha256: 'a'.repeat(64),
    selectionSha256: 'b'.repeat(64),
    version: `v${record.nodeVersion}`,
    modules: record.modules,
    napi: String(process.versions.napi),
    platform: process.platform,
    arch: process.arch,
    npmRunner: {
      type: 'node-cli',
      path: path.join(root, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      version: record.npmVersion,
      sha256: 'c'.repeat(64),
      root,
      source: PUBLIC_RUNTIME_SOURCE,
      runtimeDigest: 'd'.repeat(64),
    },
  };
}

function writeManagedPublicRoot(root) {
  writeManagedNodeBinClosure(root);
  const record = syntheticPolicyRecord();
  const bytes = policyBytes(record);
  fs.writeFileSync(path.join(root, POLICY_DATA_RELATIVE_PATH), bytes);
  const manifest = {
    name: 'managed-node-bin-fixture',
    version: '0.0.0',
    memdaRuntime: { schemaVersion: 1, role: 'public', policySha256: sha256Hex(bytes) },
    memdaInstallReceipt: { buildRuntime: syntheticPublicReceipt(root, record) },
  };
  fs.writeFileSync(path.join(root, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

function runManagedNodeBin(root, args, { homeDir } = {}) {
  try {
    const stdout = execFileSync(process.execPath, [path.join(root, MANAGED_NODE_BIN_RELATIVE_PATH), ...args], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: homeDir === undefined ? process.env : { ...process.env, HOME: homeDir },
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    return { status: error.status, stdout: String(error.stdout || ''), stderr: String(error.stderr || '') };
  }
}

test('the runtime chooser reports this owner checkout own SOURCE role, and never invents a path for it', (t) => {
  const world = buildWorld(t);
  const role = runManagedNodeBin(APP_ROOT, ['--role'], { homeDir: world.homeDir });
  assert.equal(role.status, 0, role.stderr);
  assert.equal(role.stdout, 'source\n', 'the owner checkout declares its own SOURCE role');

  // The DEFAULT return for a SOURCE root is the fixed sentinel — a role LABEL, never an executable
  // path: choosing a source node is tools/node-bin.sh's pinned resolver's job, not this module's.
  const chosen = runManagedNodeBin(APP_ROOT, [], { homeDir: world.homeDir });
  assert.equal(chosen.status, 0, chosen.stderr);
  assert.equal(chosen.stdout, 'source\n');
  assert.doesNotMatch(chosen.stdout, /\//, 'a SOURCE return never names a runtime path');
  assertNoGuardEffects(world);
});

test('a managed payload role is read as DATA, while its runtime must still be proved to be returned', (t) => {
  const world = buildWorld(t);
  writeManagedPublicRoot(world.publicRoot);
  const before = treeEntries(world.root);

  const role = runManagedNodeBin(world.publicRoot, ['--role'], { homeDir: world.homeDir });
  assert.equal(role.status, 0, role.stderr);
  assert.equal(role.stdout, 'public\n', 'the declared role is reported from bounded DATA alone');

  // ... and the DEFAULT mode refuses, because the runtime that receipt names does not exist here. A
  // role label is never promoted into a runtime, and nothing was executed to find that out.
  const chosen = runManagedNodeBin(world.publicRoot, [], { homeDir: world.homeDir });
  assert.equal(chosen.status, 78, 'the EX_CONFIG refusal code');
  assert.equal(chosen.stdout, '', 'no runtime path is printed for an unproved payload');
  assert.match(chosen.stderr, /could not be freshly verified/);
  assert.doesNotMatch(chosen.stderr, /\n\s+at /u, 'no stack frame');
  assertNoGuardEffects(world);
  assert.deepEqual(treeEntries(world.root), before, 'the chooser creates no file anywhere');
});

test('an unusable role, policy or receipt is one bounded 78 refusal with no candidate guess', (t) => {
  const cases = [
    {
      name: 'no manifest at all',
      prepare(root) {
        writeManagedNodeBinClosure(root);
        fs.writeFileSync(path.join(root, POLICY_DATA_RELATIVE_PATH), policyBytes(syntheticPolicyRecord()));
        return /declares no usable managed runtime role/u;
      },
    },
    {
      name: 'no role key',
      prepare(root) {
        writeManagedSourceRoot(root);
        writeManifest(root, null);
        return /declares no usable managed runtime role/u;
      },
    },
    {
      name: 'an unrecognised role name',
      prepare(root) {
        writeManagedSourceRoot(root);
        writeManifest(root, { schemaVersion: 1, role: 'developer' });
        return /declares no usable managed runtime role/u;
      },
    },
    {
      name: 'a public role whose digest does not match its policy bytes',
      prepare(root) {
        writeManagedPublicRoot(root);
        writeManifest(root, { schemaVersion: 1, role: 'public', policySha256: 'f'.repeat(64) });
        return /declares no usable managed runtime role/u;
      },
    },
    {
      name: 'a public role with no retained receipt',
      prepare(root) {
        writeManagedPublicRoot(root);
        const manifestPath = path.join(root, 'package.json');
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        delete manifest.memdaInstallReceipt;
        fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
        return /declares no usable managed runtime role/u;
      },
    },
    {
      name: 'no policy DATA',
      prepare(root) {
        writeManagedSourceRoot(root);
        fs.rmSync(path.join(root, POLICY_DATA_RELATIVE_PATH));
        return /declares no usable managed runtime role/u;
      },
    },
  ];

  for (const testCase of cases) {
    const world = buildWorld(t);
    const expected = testCase.prepare(world.sourceRoot);
    const before = treeEntries(world.root);
    for (const args of [['--role'], []]) {
      const result = runManagedNodeBin(world.sourceRoot, args, { homeDir: world.homeDir });
      assert.equal(result.status, 78, `${testCase.name} (${args.join(' ') || 'default'}): EX_CONFIG`);
      assert.equal(result.stdout, '', `${testCase.name}: no candidate is printed as an application runtime`);
      assert.match(result.stderr, expected, testCase.name);
      assert.doesNotMatch(result.stderr, /\n\s+at /u, `${testCase.name}: no stack frame`);
      assert.equal(result.stderr.includes(path.basename(world.root)), false, `${testCase.name}: no host path`);
    }
    assertNoGuardEffects(world);
    assert.deepEqual(treeEntries(world.root), before, `${testCase.name}: no file effects`);
  }
});

test('the chooser accepts exactly one argument shape and is inert when required', (t) => {
  const world = buildWorld(t);
  writeManagedSourceRoot(world.sourceRoot);
  for (const args of [['--role=public'], ['--role', 'extra'], ['--force'], ['']]) {
    const result = runManagedNodeBin(world.sourceRoot, args, { homeDir: world.homeDir });
    assert.equal(result.status, 78, `${JSON.stringify(args)}: refused`);
    assert.match(result.stderr, /usage: managed-node-bin\.js \[--role\]/u);
  }

  const chooser = require('../../../tools/managed-node-bin.js');
  assert.equal(chooser.CODE_ROOT, APP_ROOT, 'the guarded root is this file own application root');
  assert.equal(chooser.ROLE_FLAG, '--role');
  assert.equal(chooser.SOURCE_SENTINEL, 'source');
  assert.equal(chooser.REFUSAL_EXIT_CODE, 78);
  assert.equal(typeof chooser.main, 'function');
  assertNoGuardEffects(world);
});

test('the SOURCE lane never constrains a managed payload to the source runtime', (t) => {
  // The enclosing directory looks exactly like this owner checkout (its own pin, an own public/…
  // resolver and both project directories), while the payload declares the PUBLIC role: the payload's
  // own role wins, and the enclosing source pin is never read.
  const world = buildWorld(t);
  writeManagedPublicRoot(world.publicRoot);
  const realPublicRoot = fs.realpathSync(world.publicRoot);
  const role = runManagedNodeBin(realPublicRoot, ['--role'], { homeDir: world.homeDir });
  assert.equal(role.status, 0, role.stderr);
  assert.equal(role.stdout, 'public\n');
  assert.equal(fs.existsSync(path.join(world.root, '.node-version')), true, 'the enclosing pin really exists');
  assert.equal(role.stdout.includes(fs.readFileSync(path.join(world.root, '.node-version'), 'utf8').trim()), false,
    'no enclosing source pin appears in the payload own role answer');
  assertNoGuardEffects(world);
});

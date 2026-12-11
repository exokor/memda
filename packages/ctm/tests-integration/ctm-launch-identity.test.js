'use strict';

// Behavioral tests for the runtime-identity selection in tools/ctm-launch.sh. The launcher must run
// the CTM daemon under the BRANDED, Developer-ID-signed "Coding Task Manager.app" identity
// (Identifier=com.memda.ctm) whenever one is available — otherwise the daemon runs as the bare
// notarized "node", the user's Full Disk Access grant to the bundle never applies, and the macOS
// "network volume" / FDA banner re-prompts on every restart. Regression guard for that bug.
//
// Subtlety the bug turned on: the bare notarized node is ALSO Developer-ID signed (it carries a Team
// Identifier — the Node.js Foundation's Developer ID team), so a generic "has a Team Identifier" test cannot
// tell it apart from our bundle. The discriminator is the code-signing IDENTIFIER (com.memda.ctm).
//
// The script supports CTM_LAUNCH_PRINT_CHOICE=1 (print the chosen runtime path + exit, no exec) and
// CTM_LAUNCH_NODE_BIN (inject the pinned node). We stub `codesign` on PATH to report per-path
// Identifier/TeamIdentifier lines, and use fake `node` execs that report the pinned version.

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binScript, binDirName } = require('@memda/shared/repo-root');
const { projectDirs } = require('../../../tools/lib-repo-layout');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const test = require('node:test');

const SCRIPT = binScript('ctm-launch.sh', __dirname);
const PINNED = 'v25.2.1';
const FAKE_NODE = `#!/bin/bash\necho "${PINNED}"\n`; // answers `-v` with the pinned version

function writeExec(p, body) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  fs.chmodSync(p, 0o755);
}

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-launch-'));
  const home = path.join(dir, 'home');
  const bundle = path.join(home, '.memda', 'bundles', 'Coding Task Manager.app', 'Contents', 'MacOS', 'Coding Task Manager');
  const notarized = path.join(home, '.memda', 'notarized-node', 'bin', 'node');
  const pinned = path.join(dir, 'pinned-node');
  const marker = path.join(home, '.memda', '.stable-daemon-node');
  for (const p of [bundle, notarized, pinned]) writeExec(p, FAKE_NODE);

  // Stub codesign: `codesign -dv <path>` → prints Identifier + TeamIdentifier lines (to stderr, as
  // real codesign does). The CTM bundle path reports Identifier=com.memda.ctm; everything in
  // STUB_TEAMED reports Identifier=node with a (foreign) team; everything else is un-teamed.
  const stubDir = path.join(dir, 'stub-bin');
  writeExec(path.join(stubDir, 'codesign'), [
    '#!/bin/bash',
    'p=""; for a in "$@"; do p="$a"; done', // last arg is the queried path
    'if [ "$p" = "$STUB_BUNDLE_PATH" ]; then',
    '  echo "Identifier=com.memda.ctm" 1>&2',
    '  if [ "${STUB_BUNDLE_TEAMED:-0}" = "1" ]; then echo "TeamIdentifier=EXAMPLE5678" 1>&2; else echo "TeamIdentifier=not set" 1>&2; fi',
    '  exit 0',
    'fi',
    'case ":$STUB_TEAMED:" in',
    '  *":$p:"*) echo "Identifier=node" 1>&2; echo "TeamIdentifier=EXAMPLE1234" 1>&2 ;;',
    '  *) echo "Identifier=node" 1>&2; echo "TeamIdentifier=not set" 1>&2 ;;',
    'esac',
    'exit 0',
    '',
  ].join('\n'));

  return { dir, home, bundle, notarized, pinned, marker, stubDir };
}

function choose(fx, { markerPath, bundleTeamed = false, teamed = [] }) {
  if (markerPath == null) { try { fs.rmSync(fx.marker, { force: true }); } catch {} }
  else fs.writeFileSync(fx.marker, `${markerPath}\n`);
  const out = execFileSync('bash', [SCRIPT], {
    encoding: 'utf8',
    env: {
      PATH: `${fx.stubDir}:${process.env.PATH}`,
      HOME: fx.home,
      CTM_LAUNCH_PRINT_CHOICE: '1',
      CTM_LAUNCH_NODE_BIN: fx.pinned,
      STUB_BUNDLE_PATH: fx.bundle,
      STUB_BUNDLE_TEAMED: bundleTeamed ? '1' : '0',
      STUB_TEAMED: teamed.join(':'),
    },
  });
  return out.trim();
}

test('branded CTM bundle present → runs the bundle, even when the marker points at the (teamed) notarized node', () => {
  const fx = makeFixture();
  try {
    // The exact bug: marker = the notarized node, which is itself Developer-ID signed (teamed). The
    // branded com.memda.ctm bundle must still win so the daemon matches the user's FDA grant.
    const chosen = choose(fx, { markerPath: fx.notarized, bundleTeamed: true, teamed: [fx.notarized] });
    assert.equal(chosen, fx.bundle, 'com.memda.ctm bundle beats the anonymous-but-teamed marker');
  } finally { fs.rmSync(fx.dir, { recursive: true, force: true }); }
});

test('no Developer ID (bundle self-signed, no team) → honors the marker / notarized node, no regression', () => {
  const fx = makeFixture();
  try {
    // Bundle carries the com.memda.ctm identity but NO team (self-signed) → #0 fails the team gate →
    // the marker (notarized) is honored, exactly as before the fix.
    const chosen = choose(fx, { markerPath: fx.notarized, bundleTeamed: false, teamed: [fx.notarized] });
    assert.equal(chosen, fx.notarized, 'no-Dev-ID machines keep running the notarized node');
  } finally { fs.rmSync(fx.dir, { recursive: true, force: true }); }
});

test('branded CTM bundle absent → marker honored', () => {
  const fx = makeFixture();
  try {
    fs.rmSync(fx.bundle, { force: true }); // no bundle on disk at all
    const chosen = choose(fx, { markerPath: fx.notarized, teamed: [fx.notarized] });
    assert.equal(chosen, fx.notarized);
  } finally { fs.rmSync(fx.dir, { recursive: true, force: true }); }
});

test('candidate #0 prefers the com.memda.ctm bundle ABOVE the stable-node marker (source order guard)', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const bundleCheck = src.indexOf('_is_ctm_bundle_identity "$CTM_BUNDLE"');
  const markerRead = src.indexOf('.stable-daemon-node');
  assert.ok(bundleCheck > 0, 'bundle identity check present');
  assert.ok(markerRead > 0, 'marker read present');
  assert.ok(bundleCheck < markerRead, 'the branded-bundle check must come before the marker');
});

test('launcher execs the universal migration-aware service entrypoint', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const serviceEntry = src.indexOf('ctm-service-entry.js');
  const serverExec = src.indexOf('exec "$bin" "$SERVER"');
  assert.ok(serviceEntry > 0, 'migration-aware service entrypoint is wired');
  assert.ok(serverExec > serviceEntry, 'selected runtime execs the service entrypoint');
  assert.equal(src.includes('conversation-storage-auto-migration.js'), false,
    'shell launcher must not maintain a second migration path');
});

// ── The PUBLIC lane ───────────────────────────────────────────────────────────────────────
//
// A PUBLIC payload is qualified for ONE runtime tuple. Its own role is read through the fixed
// tools/node-bin.sh `--role` interface, the qualified raw runtime is proved by tools/managed-node-bin.js,
// and NOTHING above the payload may substitute for it: not the caller's CTM_LAUNCH_NODE_BIN, not a
// branded / stable-marker / notarized 25 candidate in HOME, and not an enclosing source pin.
//
// These cases copy the REAL tools/ctm-launch.sh and tools/node-bin.sh into a throwaway world, together
// with a CONTROLLED tools/managed-node-bin.js that answers the two fixed invocations — the script under
// test is always the real one, and no primary script, service entry or real runtime is touched.

const APP_ROOT = path.resolve(__dirname, '..', '..', '..');
const { copyRelativeRequireClosure } = require('../tests/helpers/relative-require-closure');
const SHARED_CLOSURE = Object.freeze([
  'managed-runtime.js', 'release-filesystem.js', 'runtime-provenance.js', 'release-runtime-policy.js',
]);

function writePin(file, pin) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${pin}\n`);
}

// The helper's whole shared closure, COPIED into the fixture root (never stubbed away), plus the
// root's own manifest. The role is declared explicitly; a SOURCE fixture never invents a PUBLIC
// fallback and vice versa.
function writeManagedRootMetadata(root, role) {
  fs.mkdirSync(path.join(root, 'packages/shared'), { recursive: true });
  const policyBytes = fs.readFileSync(path.join(APP_ROOT, 'packages', 'shared', 'release-runtime-policy.json'));
  fs.writeFileSync(path.join(root, 'packages', 'shared', 'release-runtime-policy.json'), policyBytes);
  // The closure is derived from the source it copies: a layout that splits one of these modules
  // (the OSS export's A4 link entries) loads extra runtime and section files the list does not name.
  copyRelativeRequireClosure(path.join(APP_ROOT, 'packages/shared'), SHARED_CLOSURE, path.join(root, 'packages/shared'));
  // A public role binds the RAW policy bytes; the fixture carries no retained receipt, so the payload
  // is honestly detectable as unproved by the real helper (the controlled stub is what answers here).
  const memdaRuntime = role === 'public'
    ? { schemaVersion: 1, role, policySha256: crypto.createHash('sha256').update(policyBytes).digest('hex') }
    : { schemaVersion: 1, role };
  fs.writeFileSync(path.join(root, 'package.json'), `${JSON.stringify({
    name: 'ctm-launch-fixture',
    version: '0.0.0',
    memdaRuntime,
  }, null, 2)}\n`);
}

// The controlled helper: it answers the two EXACT invocations the shells make and refuses anything
// else, so a script that invents a third call shape (or ignores the refusal) fails loudly here.
function managedNodeBinStub(rawNode) {
  return [
    "'use strict';",
    'const args = process.argv.slice(2);',
    `if (args.length === 0) { process.stdout.write(${JSON.stringify(`${rawNode}\n`)}); process.exit(0); }`,
    "if (args.length === 1 && args[0] === '--role') { process.stdout.write('public\\n'); process.exit(0); }",
    "process.stderr.write('[managed-node-bin] usage: managed-node-bin.js [--role]\\n');",
    'process.exit(78);',
    '',
  ].join('\n');
}

function writeCodesignStub(dir) {
  writeExec(path.join(dir, 'codesign'), [
    '#!/bin/bash',
    'p=""; for a in "$@"; do p="$a"; done',
    'if [ "$p" = "$STUB_BUNDLE_PATH" ]; then',
    '  echo "Identifier=com.memda.ctm" 1>&2',
    '  echo "TeamIdentifier=EXAMPLE5678" 1>&2',
    '  exit 0',
    'fi',
    'echo "Identifier=node" 1>&2',
    'echo "TeamIdentifier=EXAMPLE1234" 1>&2',
    'exit 0',
    '',
  ].join('\n'));
}

// One PUBLIC world. `ancestor` is a directory that looks exactly like an owner checkout (its own
// wrong-major pin plus both project directories) and the payload sits BELOW it, so any leak back into
// the SOURCE pin ladder resolves against a pin that cannot be satisfied by a 25 candidate.
function makePublicWorld() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-launch-public-'));
  const ancestor = path.join(dir, 'ancestor');
  const payload = path.join(ancestor, 'payload');
  const home = path.join(dir, 'home');
  const stubDir = path.join(dir, 'stub-bin');
  fs.mkdirSync(path.join(payload, REPO_BIN_DIR), { recursive: true });
  fs.mkdirSync(path.join(ancestor, 'memda'), { recursive: true });
  fs.mkdirSync(path.join(ancestor, projectDirs().ctm), { recursive: true });
  writePin(path.join(ancestor, '.node-version'), '99.0.1');
  fs.mkdirSync(home, { recursive: true });

  fs.copyFileSync(SCRIPT, path.join(payload, REPO_BIN_DIR, 'ctm-launch.sh'));
  fs.copyFileSync(binScript('node-bin.sh', __dirname, { root: APP_ROOT }), path.join(payload, REPO_BIN_DIR, 'node-bin.sh'));
  // The payload really declares the PUBLIC role. A genuine proof of its runtime needs a genuine
  // qualified runtime, which this fixture deliberately does not have, so the helper is the CONTROLLED
  // stand-in for tools/managed-node-bin.js here (the real helper's own role/refusal behaviour is covered
  // by tests-integration/bin-pinned-node-hint.test.js).
  writeManagedRootMetadata(payload, 'public');

  // The runtime the controlled helper reports.
  const rawNode = path.join(payload, 'runtime', 'bin', 'node');
  writeExec(rawNode, FAKE_NODE);
  fs.writeFileSync(path.join(payload, REPO_BIN_DIR, 'managed-node-bin.js'), managedNodeBinStub(rawNode));

  // Every candidate the SOURCE ladder would prefer, all of them present and all at the pinned
  // version — none of them may be selected for a PUBLIC payload.
  const bundle = path.join(home, '.memda', 'bundles', 'Coding Task Manager.app', 'Contents', 'MacOS', 'Coding Task Manager');
  const notarized = path.join(home, '.memda', 'notarized-node', 'bin', 'node');
  const branded = path.join(home, '.memda', 'notarized-app', 'Memda.app', 'Contents', 'Resources', 'node');
  for (const candidate of [bundle, notarized, branded]) writeExec(candidate, FAKE_NODE);
  fs.writeFileSync(path.join(home, '.memda', '.stable-daemon-node'), `${notarized}\n`);

  // A caller-provided runtime that must never be selected in PUBLIC mode.
  const callerNode = path.join(dir, 'caller-provided-node');
  writeExec(callerNode, '#!/bin/bash\necho CALLER_PROVIDED_NODE_RAN\n');

  writeCodesignStub(stubDir);
  return { dir, payload, home, rawNode, callerNode, bundle, stubDir, script: path.join(payload, REPO_BIN_DIR, 'ctm-launch.sh') };
}

function runPublicPrintChoice(fx, extraEnv = {}) {
  const out = execFileSync('bash', [fx.script], {
    encoding: 'utf8',
    env: {
      PATH: `${fx.stubDir}:${process.env.PATH}`,
      HOME: fx.home,
      CTM_LAUNCH_PRINT_CHOICE: '1',
      STUB_BUNDLE_PATH: fx.bundle,
      ...extraEnv,
    },
  });
  return out.trim();
}

test('PUBLIC: the payload runs the proved raw runtime and ignores CTM_LAUNCH_NODE_BIN', () => {
  const fx = makePublicWorld();
  try {
    assert.equal(runPublicPrintChoice(fx, { CTM_LAUNCH_NODE_BIN: fx.callerNode }), fx.rawNode,
      'the managed runtime is the one the helper proved, never the caller-provided node');
    assert.equal(runPublicPrintChoice(fx), fx.rawNode);
  } finally { fs.rmSync(fx.dir, { recursive: true, force: true }); }
});

test('PUBLIC: no branded, stable-marker, notarized or enclosing-source candidate is selected', () => {
  const fx = makePublicWorld();
  try {
    const chosen = runPublicPrintChoice(fx, { CTM_LAUNCH_NODE_BIN: fx.callerNode });
    assert.equal(chosen, fx.rawNode);
    for (const candidate of [fx.bundle, fx.callerNode]) {
      assert.notEqual(chosen, candidate, 'a SOURCE-lane candidate must not win for a PUBLIC payload');
    }
    assert.equal(fs.existsSync(path.join(fx.dir, 'ancestor', '.node-version')), true,
      'the enclosing wrong-major source pin really exists');
    assert.equal(fs.existsSync(path.join(fx.dir, 'home', '.memda', '.stable-daemon-node')), true,
      'the stable-daemon marker really exists');
  } finally { fs.rmSync(fx.dir, { recursive: true, force: true }); }
});

test('PUBLIC: an unusable managed runtime refuses before any server exec', () => {
  const fx = makePublicWorld();
  try {
    // The controlled helper reports no role at all: node-bin.sh refuses, and ctm-launch must refuse
    // with it instead of falling back to PATH, a branded candidate or the caller's runtime.
    fs.writeFileSync(path.join(fx.payload, REPO_BIN_DIR, 'managed-node-bin.js'),
      "process.stderr.write('[managed-node-bin] refusal\\n');\nprocess.exit(78);\n");
    let result = null;
    try {
      runPublicPrintChoice(fx, { CTM_LAUNCH_NODE_BIN: fx.callerNode });
    } catch (error) {
      result = { status: error.status, stdout: String(error.stdout || ''), stderr: String(error.stderr || '') };
    }
    assert.ok(result, 'the launcher refuses rather than printing a runtime');
    assert.equal(result.status, 78);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /CALLER_PROVIDED_NODE_RAN|Pinned Node/);
  } finally { fs.rmSync(fx.dir, { recursive: true, force: true }); }
});

test('SOURCE: the historical pinned ladder still owns an owner checkout', () => {
  const fx = makePublicWorld();
  try {
    // The same world, declaring SOURCE and running the REAL helper: the historical ladder owns the
    // runtime choice and CTM_LAUNCH_NODE_BIN is honoured exactly as before.
    fs.rmSync(path.join(fx.payload, REPO_BIN_DIR, 'managed-node-bin.js'));
    fs.copyFileSync(binScript('managed-node-bin.js', __dirname, { root: APP_ROOT }), path.join(fx.payload, REPO_BIN_DIR, 'managed-node-bin.js'));
    writeManagedRootMetadata(fx.payload, 'source');
    const chosen = runPublicPrintChoice(fx, { CTM_LAUNCH_NODE_BIN: fx.callerNode });
    assert.equal(chosen, fx.callerNode, 'a SOURCE checkout keeps the CTM_LAUNCH_NODE_BIN injection point');
  } finally { fs.rmSync(fx.dir, { recursive: true, force: true }); }
});

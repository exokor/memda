'use strict';

// The hook bootstrap reads this manifest as inert JSON.  It must not execute a
// candidate branch merely to decide whether that candidate may start processes.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { PROTOCOL_VERSION } = require('./test-broker-context');
const REQUIRED_CAPABILITIES = Object.freeze(['resource-v2', 'worktree-context-v1', 'fair-admission-v1', 'delegation-mutation-v2', 'pid-scope-v1', 'broker-record-envelope-v1']);

const manifest = Object.freeze({ protocolVersion: PROTOCOL_VERSION, capabilities: [...REQUIRED_CAPABILITIES] });
const REQUIRED_FILES = Object.freeze(['test-broker-protocol.js', 'test-broker-context.js', 'test-broker-hook-bootstrap.sh', 'test-slot-broker.js', 'test-slot-broker/sibling-family.js', 'test-slot-broker/admission-log.js', 'test-slot-broker/state.js', 'test-slot-broker/parts/01-project-observed.js', 'test-slot-broker/parts/02-ceilings.js', 'test-slot-broker/parts/03-progress-wait.js', 'test-slot-broker/init/01.js', 'test-slot-broker/init/02.js', 'test-slot-broker/init/03.js', 'test-slot-delegation.js', 'test-resource-scheduler.js', 'test-runner-adapter.js', 'with-test-slots.js', 'lint-parallel.js', 'lint-then-test.js', 'test-admission-policy.js', 'test-admission-queue.js', '../packages/ctm/bin/run-test-suite.js', '../packages/agent/tests/run-hermetic.js', 'test-process-launcher.js', 'test-process-supervision.js', 'test-process-registry.js', 'test-fixture.js', 'lib-test-env.js', 'test-gate-progress.js', 'test-gate.sh', 'pre-commit-hook.sh', 'test-logical-slot-mutation.js', 'test-browser-selection.js', 'test-render-lane.js', 'test-browser-release.js']);
function sha256(file, fsImpl = fs) { return crypto.createHash('sha256').update(fsImpl.readFileSync(file)).digest('hex'); }
function manifestPath(root) { return path.join(root, 'tools', 'test-broker-protocol.manifest.json'); }
function readManifest(root, fsImpl = fs) { try { return JSON.parse(fsImpl.readFileSync(manifestPath(root), 'utf8')); } catch { return null; } }

// This manifest is a DERIVED
// file. `.gitattributes` routes it to `merge=derived` (tools/derived-merge.js), which deliberately
// keeps OURS, and the landing refresh pass regenerates it ON THE TARGET (`.ctm.json` landing.refresh).
// A worktree that integrated a landing which changed a pinned file therefore carries the TARGET's file
// with its own pre-merge manifest blob and was refused with `digest mismatch` -- a false negative that
// stopped every commit until install-hooks was rerun by hand. The landing target's committed manifest
// is the authority in exactly that case.
function gitShow(root, spec) {
  try { return execFileSync('git', ['-C', root, 'show', spec], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; }
}
function readLanding(text) {
  try {
    const landing = JSON.parse(text)?.landing;
    if (!landing || typeof landing.target !== 'string' || !landing.target.trim()) return null;
    const remote = landing.publish && typeof landing.publish.remote === 'string' && landing.publish.remote.trim() ? landing.publish.remote.trim() : 'origin';
    return { target: landing.target.trim(), remote };
  } catch { return null; }
}
// Resolved from the REMOTE the landing publishes to (`landing.publish.remote`, default `origin`) and
// never by fast-forwarding a local branch: a shared clone's local `<target>` ref is stale by design.
// Only a manifest declaring THIS bootstrap's protocol may stand in -- a landing that changed
// `protocolVersion` or dropped a capability is a genuine incompatibility and must be refused, not
// bridged. Callers resolve this lazily, once, and only when a pin actually mismatches.
function landingManifest(root, fsImpl = fs) {
  let config = null;
  const fromHead = gitShow(root, 'HEAD:.ctm.json');
  if (fromHead !== null) config = readLanding(fromHead);
  if (config === null) { try { config = readLanding(fsImpl.readFileSync(path.join(root, '.ctm.json'), 'utf8')); } catch { config = null; } }
  if (config === null) config = { target: 'main', remote: 'origin' };
  for (const ref of [`${config.remote}/${config.target}`, config.target]) {
    const blob = gitShow(root, `${ref}:tools/test-broker-protocol.manifest.json`);
    if (blob === null) continue;
    try {
      const value = JSON.parse(blob);
      if (value && value.protocolVersion === PROTOCOL_VERSION && Array.isArray(value.capabilities)
        && REQUIRED_CAPABILITIES.every((capability) => value.capabilities.includes(capability))
        && value.files && typeof value.files === 'object') return value;
    } catch { /* unreadable blob -> try the next ref */ }
  }
  return null;
}
function assertCompatible(root, { fsImpl = fs } = {}) {
  const value = readManifest(root, fsImpl);
  if (!value || value.protocolVersion !== PROTOCOL_VERSION || !Array.isArray(value.capabilities) || REQUIRED_CAPABILITIES.some(capability => !value.capabilities.includes(capability))) {
    const error = new Error(`CLIENT_PROTOCOL_OLD: ${root} lacks broker protocol v${PROTOCOL_VERSION} (${REQUIRED_CAPABILITIES.join(', ')})`); error.code = 'CLIENT_PROTOCOL_OLD'; throw error;
  }
  // The shared bootstrap admits exactly one declared CTM runner layout, then verifies
  // every pin against that layout.
  const runnerNames = ['../packages/ctm/bin/run-test-suite.js'];
  const declaredRunners = runnerNames.filter((file) => Object.hasOwn(value.files || {}, file));
  const requiredFiles = REQUIRED_FILES.map((file) => file === runnerNames[0] ? declaredRunners[0] : file);
  if (declaredRunners.length !== 1 || !value.files || typeof value.files !== 'object' || requiredFiles.some((file) => !/^[a-f0-9]{64}$/.test(value.files[file] || ''))) {
    const error = new Error(`CLIENT_PROTOCOL_OLD: ${root} has an unpinned broker protocol manifest`); error.code = 'CLIENT_PROTOCOL_OLD'; throw error;
  }
  let landed;
  for (const file of requiredFiles) {
    let actual;
    try { actual = sha256(path.resolve(root, 'tools', file), fsImpl); } catch { actual = null; }
    if (actual === value.files[file]) continue;
    if (landed === undefined) landed = landingManifest(root, fsImpl);
    // A pinned file that matches the LANDING TARGET's committed manifest is the landed bytes, not a
    // tampered protocol: the candidate's own manifest blob is merely the pre-merge copy the derived
    // driver kept. Everything else (a hand edit, a deleted file, a protocol the target never
    // declared) still falls through to the refusal below.
    if (landed && actual !== null && landed.files[file] === actual) continue;
    const error = new Error(`CLIENT_PROTOCOL_OLD: ${root} broker protocol digest mismatch for ${file}`); error.code = 'CLIENT_PROTOCOL_OLD'; throw error;
  }
  return value;
}
if (require.main === module) {
  if (process.argv.includes('--write-manifest')) {
    const root = process.cwd(); const files = Object.fromEntries(REQUIRED_FILES.map(file => [file, sha256(path.resolve(root, 'tools', file))]));
    fs.writeFileSync(manifestPath(root), JSON.stringify({ protocolVersion: PROTOCOL_VERSION, capabilities: [...REQUIRED_CAPABILITIES], files }, null, 2) + '\n');
    process.exit(0);
  }
  const rootIndex = process.argv.indexOf('--root'); const root = rootIndex < 0 ? process.cwd() : process.argv[rootIndex + 1];
  try { const value = assertCompatible(root); process.stdout.write(`${JSON.stringify(value)}\n`); } catch (error) { process.stderr.write(`[broker-protocol] ${error.message}\n`); process.exit(1); }
}
module.exports = { PROTOCOL_VERSION, REQUIRED_CAPABILITIES, REQUIRED_FILES, manifest, manifestPath, readManifest, assertCompatible, sha256 };

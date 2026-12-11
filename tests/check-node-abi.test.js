'use strict';

// The ONE runtime-role guard and its pure role validator
// (packages/shared/release-runtime-policy.js): the TWO halves of the `source` contract and the `public`
// payload contract, each with its positive path and its refusals.
//
// Why this file exists: the guard is DISTRIBUTED -- the oss export writes the very same bytes as
// `tools/check-node-abi.js` in a public checkout, where the root manifest's `memdaRuntime` role
// record DECLARES the open-source mode (`check: 'minimum'`) instead of the owner's exact pin. One
// file therefore has to serve both environments, so both are pinned here, in process, with the
// resolver and the runtime-facts probe injected: no child, no download, no real Node runtime.
//
// The selector is DECLARED, never inferred: nothing below reads PATH, a file's presence or the
// directory name, and an unknown/unparseable selector is refused rather than reinterpreted.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const guard = require('../tools/check-node-abi');
const policy = require('../packages/shared/release-runtime-policy');

const SOURCE_PIN_ROLE = Object.freeze({ schemaVersion: 1, role: 'source' });
const SOURCE_MINIMUM_ROLE = Object.freeze({ schemaVersion: 1, role: 'source', check: 'minimum' });

// The guard resolves its own source resolver at the FIXED relative path `tools/node-bin.sh`, which the
// OSS export rewrites to `tools/node-bin.sh` (tools/ -> tools/). The fixture lays the resolver out with
// the SAME whole literal, so the export rewrites the fixture and the guard together and this file is
// correct in EITHER tree -- a bare `path.join(root, 'bin', ...)` segment would not be rewritten.
const RESOLVER_RELATIVE_PATH = 'tools/node-bin.sh';

// An owned fixture application root: the manifest, the pin and the resolver are all supplied here.
// The resolver is written as an EXECUTABLE-shaped shell script on purpose -- a case that reaches it
// is a case that execs, which is exactly what the minimum mode must never do.
function fixture(t, { manifest = {}, pin = null, resolver = '#!/bin/bash\necho /fixture/node\n' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-node-abi-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'package.json'), `${JSON.stringify({ name: 'fixture-app', version: '0.0.0', ...manifest }, null, 2)}\n`);
  if (pin !== null) fs.writeFileSync(path.join(root, '.node-version'), `${pin}\n`);
  if (resolver !== null) {
    fs.mkdirSync(path.dirname(path.join(root, RESOLVER_RELATIVE_PATH)), { recursive: true });
    fs.writeFileSync(path.join(root, RESOLVER_RELATIVE_PATH), resolver);
  }
  return root;
}

const neverResolve = () => { throw new Error('this mode must never resolve a node runtime'); };
const neverInspect = () => { throw new Error('this mode must never inspect a node runtime'); };

// ── the declared mode selector ──────────────────────────────────────────────────────────────────

test('validateRuntimeRole admits the source role with or without its declared mode selector', () => {
  assert.deepEqual(policy.validateRuntimeRole({ schemaVersion: 1, role: 'source' }), { schemaVersion: 1, role: 'source' });
  assert.deepEqual(policy.validateRuntimeRole({ schemaVersion: 1, role: 'source', check: 'pin' }), { schemaVersion: 1, role: 'source', check: 'pin' });
  assert.deepEqual(policy.validateRuntimeRole({ schemaVersion: 1, role: 'source', check: 'minimum' }), { schemaVersion: 1, role: 'source', check: 'minimum' });
  assert.deepEqual(policy.SOURCE_CHECK_VALUES, ['pin', 'minimum']);
 // The two exported halves of the contract, so a caller never re-spells them.
  assert.equal(policy.SOURCE_CHECK_PIN, 'pin');
  assert.equal(policy.SOURCE_CHECK_MINIMUM, 'minimum');
});

test('validateRuntimeRole refuses every malformed mode selector', () => {
  for (const [label, check] of [['unknown', 'latest'], ['numeric', 1], ['boolean', true], ['null', null], ['array', ['minimum']]]) {
    assert.throws(
      () => policy.validateRuntimeRole({ schemaVersion: 1, role: 'source', check }),
      /check must be exactly 'pin' or 'minimum'/u,
      label,
    );
  }
  assert.throws(
    () => policy.validateRuntimeRole({ schemaVersion: 1, role: 'source', check: 'minimum', extra: true }),
    /carries an unknown key/u,
    'an extra field beside the selector',
  );
  assert.throws(
    () => policy.validateRuntimeRole({ schemaVersion: 1, role: 'public', check: 'minimum', policySha256: 'a'.repeat(64) }, 'a'.repeat(64)),
    /carries an unknown key/u,
    'a selector on the public role',
  );
});

// ── (a) the owner mode: pin + resolver + running version/ABI ────────────────────────────────────

test('the owner mode (no selector) reads the pin, runs the resolver and matches the running version and ABI', (t) => {
  const root = fixture(t, { manifest: { memdaRuntime: SOURCE_PIN_ROLE }, pin: '25.2.1' });
  const identity = guard.checkNodeAbiRuntime({
    root,
    runResolver: () => '/fixture/node',
    readRuntimeFacts: () => ({ version: 'v25.2.1', modules: '137' }),
    runningVersion: 'v25.2.1',
    runningModules: '137',
  });
  assert.deepEqual(identity, { role: 'source', nodeVersion: '25.2.1', modules: '137' });
  assert.ok(Object.isFrozen(identity));

 // The explicit spelling is the same mode.
  const explicit = guard.checkNodeAbiRuntime({
    root: fixture(t, { manifest: { memdaRuntime: { schemaVersion: 1, role: 'source', check: 'pin' } }, pin: '25.2.1' }),
    runResolver: () => '/fixture/node',
    readRuntimeFacts: () => ({ version: 'v25.2.1', modules: '137' }),
    runningVersion: 'v25.2.1',
    runningModules: '137',
  });
  assert.deepEqual(explicit, { role: 'source', nodeVersion: '25.2.1', modules: '137' });
});

test('the owner mode refuses a missing pin, a missing resolver, a wrong running version and a wrong ABI', (t) => {
  const root = fixture(t, { manifest: { memdaRuntime: SOURCE_PIN_ROLE }, pin: '25.2.1' });
  const ok = { runResolver: () => '/fixture/node', readRuntimeFacts: () => ({ version: 'v25.2.1', modules: '137' }), runningVersion: 'v25.2.1', runningModules: '137' };

  assert.throws(
    () => guard.checkNodeAbiRuntime({ ...ok, root: fixture(t, { manifest: { memdaRuntime: SOURCE_PIN_ROLE } }) }),
    /source node pin is missing/u,
    'a missing pin',
  );
  assert.throws(
    () => guard.checkNodeAbiRuntime({ ...ok, root: fixture(t, { manifest: { memdaRuntime: SOURCE_PIN_ROLE }, pin: '25.2.1', resolver: null }) }),
    /source node resolver is missing/u,
    'a missing resolver',
  );
  assert.throws(() => guard.checkNodeAbiRuntime({ ...ok, root, runningVersion: 'v24.22.0' }), /but the source pin is 25\.2\.1/u);
  assert.throws(() => guard.checkNodeAbiRuntime({ ...ok, root, runningModules: '127' }), /does not match the pinned runtime ABI 137/u);
  assert.throws(() => guard.checkNodeAbiRuntime({ ...ok, root, runResolver: () => { throw new Error('no node'); } }), /source node resolver failed/u);
  assert.throws(() => guard.checkNodeAbiRuntime({ ...ok, root, runResolver: () => '' }), /produced no runtime path/u);
  assert.throws(() => guard.checkNodeAbiRuntime({ ...ok, root, readRuntimeFacts: () => ({}) }), /reported no version or ABI/u);
});

// ── (b) the public open-source mode: engines.node MINIMUM, no pin, no resolver ──────────────────

test('the declared minimum mode accepts any running Node at or above the manifest own engines.node minimum', (t) => {
  for (const [label, engines, running] of [
    ['exactly at the floor', { node: '>=25.2.1' }, 'v25.2.1'],
    ['above the floor', { node: '>=20.0.0' }, 'v25.2.1'],
    ['a spaced range', { node: '>= 24.22.0' }, 'v24.22.0'],
  ]) {
    const identity = guard.checkNodeAbiRuntime({
      root: fixture(t, { manifest: { memdaRuntime: SOURCE_MINIMUM_ROLE, engines } }),
      runningVersion: running,
      runningModules: '137',
      runResolver: neverResolve,
      readRuntimeFacts: neverInspect,
    });
    assert.deepEqual(identity, { role: 'source', nodeVersion: running.replace(/^v/u, ''), modules: '137' }, label);
  }
});

test('the minimum mode never executes the resolver, even when the root carries one and a stale pin', (t) => {
  const root = fixture(t, {
    manifest: { memdaRuntime: SOURCE_MINIMUM_ROLE, engines: { node: '>=1.0.0' } },
    pin: '9.9.9',
    resolver: '#!/bin/bash\ntouch "$(dirname "$0")/RESOLVER_RAN"\necho /nonexistent/runtime\n',
  });
  const identity = guard.checkNodeAbiRuntime({
    root,
    runningVersion: 'v25.2.1',
    runningModules: '137',
    runResolver: neverResolve,
    readRuntimeFacts: neverInspect,
  });
  assert.equal(identity.nodeVersion, '25.2.1');
  assert.equal(fs.existsSync(path.join(root, path.dirname(RESOLVER_RELATIVE_PATH), 'RESOLVER_RAN')), false, 'the resolver file must never be executed');
});

test('the minimum mode refuses a missing/malformed engines.node minimum and a runtime below it', (t) => {
  const minimumRoot = (t2, engines) => fixture(t2, {
    manifest: engines === undefined ? { memdaRuntime: SOURCE_MINIMUM_ROLE } : { memdaRuntime: SOURCE_MINIMUM_ROLE, engines },
    pin: '25.2.1',
  });
  const run = (root, runningVersion, runningModules = '137') => () => guard.checkNodeAbiRuntime({
    root, runningVersion, runningModules, runResolver: neverResolve, readRuntimeFacts: neverInspect,
  });

  for (const [label, engines] of [
    ['no engines at all', undefined],
    ['an empty engines object', {}],
    ['an exact version instead of a minimum', { node: '25.2.1' }],
    ['a caret range', { node: '^25.0.0' }],
    ['a tilde range', { node: '~25.2.0' }],
    ['a union range', { node: '>=24 <26' }],
    ['a non-string range', { node: 25 }],
    ['an array engines field', []],
  ]) {
    assert.throws(run(minimumRoot(t, engines), 'v25.2.1'), /must declare engines\.node as a minimum such as ">=24\.22\.0"/u, label);
  }
  assert.throws(run(minimumRoot(t, { node: '>=25.2.1' }), 'v25.2.0'), /this checkout requires Node >= 25\.2\.1/u);
  assert.throws(run(minimumRoot(t, { node: '>=20.0.0' }), 'nonsense'), /no usable Node version or ABI/u);
  assert.throws(run(minimumRoot(t, { node: '>=20.0.0' }), 'v25.2.1', ''), /no usable Node version or ABI/u);
});

// ── the role record itself, and the fixed root ──────────────────────────────────────────────────

test('the guard refuses a missing, unknown or malformed role and never walks above its own root', (t) => {
  const ok = { runResolver: () => '/fixture/node', readRuntimeFacts: () => ({ version: 'v25.2.1', modules: '137' }), runningVersion: 'v25.2.1', runningModules: '137' };
  assert.throws(() => guard.checkNodeAbiRuntime({ ...ok, root: fixture(t, { manifest: {} }) }), /carries no memdaRuntime role/u);
  assert.throws(() => guard.checkNodeAbiRuntime({ ...ok, root: fixture(t, { manifest: { memdaRuntime: { schemaVersion: 1, role: 'owner' } } }) }), /memdaRuntime\.role must be 'source' or 'public'/u);
  assert.throws(() => guard.checkNodeAbiRuntime({ ...ok, root: fixture(t, { manifest: { memdaRuntime: SOURCE_PIN_ROLE, engines: { node: '>=1.0.0' } } }) }), /source node pin is missing/u,
    'an engines minimum on an owner record never substitutes for the pin');

 // A complete, valid owner root one level up can never rescue a nested root that declares nothing.
  const ancestor = fixture(t, { manifest: { memdaRuntime: SOURCE_PIN_ROLE }, pin: '25.2.1' });
  const nested = path.join(ancestor, 'nested', 'app');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, 'package.json'), '{}\n');
  assert.throws(() => guard.checkNodeAbiRuntime({ ...ok, root: nested }), /carries no memdaRuntime role/u);
});

test('the CLI entry point exits 78 with one bounded line and writes nothing outside its root', (t) => {
  const refused = fixture(t, { manifest: { memdaRuntime: SOURCE_PIN_ROLE } });
  let text = '';
  assert.equal(guard.main({ root: refused, write: (chunk) => { text += chunk; } }), guard.REFUSAL_EXIT_CODE);
  assert.match(text, /^\[node-abi\] source node pin is missing: \.node-version\n$/u);
  assert.doesNotMatch(text, /\n\s+at /u, 'no stack frame');

 // A root whose own minimum this process satisfies passes, and one above it refuses -- both decided
 // by the manifest alone, with no environment waiver available.
  const generous = fixture(t, { manifest: { memdaRuntime: SOURCE_MINIMUM_ROLE, engines: { node: '>=1.0.0' } } });
  assert.equal(guard.main({ root: generous, write: (chunk) => { text += chunk; } }), 0);
  const future = fixture(t, { manifest: { memdaRuntime: SOURCE_MINIMUM_ROLE, engines: { node: '>=99.0.0' } } });
  text = '';
  assert.equal(guard.main({ root: future, write: (chunk) => { text += chunk; } }), guard.REFUSAL_EXIT_CODE);
  assert.match(text, /\[node-abi\] this process runs Node \d+\.\d+\.\d+ but this checkout requires Node >= 99\.0\.0\n$/u);
});

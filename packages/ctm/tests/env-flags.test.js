'use strict';

// Covers lib/env-flags.js (a thin
// re-export of the shared tools/lib-env-flags-core.js — see
// packages/agent/tests/env-flags.test.js for the near-identical sibling).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const acorn = require('acorn');

const envFlagsModule = require('../lib/env-flags');
const { createEnvFlags, boolFlag, intFlag, strFlag, registerFlag, listFlags } = envFlagsModule;
const { REPO_ROOT, projectDirs } = require('../../../tools/lib-repo-layout');
const { manifestFor } = require('../../../tools/logical-source.js');
const { readLogicalSource, extractFunctionSource } = require('./helpers/source-slice');

async function withEnv(key, value, fn) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}

test('boolFlag: truthy tokens', async () => {
  for (const token of ['1', 'true', 'yes', 'on', 'TRUE', 'On', ' yes ']) {
    await withEnv('CTM_TEST_BOOL_TRUTHY', token, () => {
      assert.equal(boolFlag('CTM_TEST_BOOL_TRUTHY', false), true, `token=${JSON.stringify(token)}`);
    });
  }
});

test('boolFlag: falsy tokens', async () => {
  for (const token of ['0', 'false', 'no', 'off', 'FALSE', 'Off', ' no ']) {
    await withEnv('CTM_TEST_BOOL_FALSY', token, () => {
      assert.equal(boolFlag('CTM_TEST_BOOL_FALSY', true), false, `token=${JSON.stringify(token)}`);
    });
  }
});

test('boolFlag: unset returns default', async () => {
  await withEnv('CTM_TEST_BOOL_UNSET', undefined, () => {
    assert.equal(boolFlag('CTM_TEST_BOOL_UNSET', true), true);
    assert.equal(boolFlag('CTM_TEST_BOOL_UNSET', false), false);
    assert.equal(boolFlag('CTM_TEST_BOOL_UNSET'), false);
  });
});

test('boolFlag: empty string returns default', async () => {
  await withEnv('CTM_TEST_BOOL_EMPTY', '', () => {
    assert.equal(boolFlag('CTM_TEST_BOOL_EMPTY', true), true);
  });
});

test('boolFlag: unrecognized token falls back to default and warns once per flag name', async () => {
  await withEnv('CTM_TEST_BOOL_GARBAGE', 'maybe', () => {
    const warnings = [];
    const flags = createEnvFlags({ env: process.env, warn: (msg) => warnings.push(msg) });
    assert.equal(flags.boolFlag('CTM_TEST_BOOL_GARBAGE', true), true);
    assert.equal(flags.boolFlag('CTM_TEST_BOOL_GARBAGE', true), true);
    assert.equal(flags.boolFlag('CTM_TEST_BOOL_GARBAGE', true), true);
    assert.equal(warnings.length, 1, 'warns exactly once per (flag,value) pair');
    assert.match(warnings[0], /CTM_TEST_BOOL_GARBAGE/);
  });
});

test('boolFlag: registered default is used when no explicit def is passed', async () => {
  const flags = createEnvFlags({ env: {} });
  flags.registerFlag('CTM_TEST_REGISTERED_DEFAULT', { kind: 'bool', default: true, desc: 'x' });
  assert.equal(flags.boolFlag('CTM_TEST_REGISTERED_DEFAULT'), true);
});

test('intFlag: parses finite numbers, falls back on non-finite or unset', async () => {
  await withEnv('CTM_TEST_INT', '42', () => {
    assert.equal(intFlag('CTM_TEST_INT', 0), 42);
  });
  await withEnv('CTM_TEST_INT', 'not-a-number', () => {
    assert.equal(intFlag('CTM_TEST_INT', 7), 7);
  });
  await withEnv('CTM_TEST_INT', undefined, () => {
    assert.equal(intFlag('CTM_TEST_INT', 9), 9);
  });
  await withEnv('CTM_TEST_INT', '3.5', () => {
    assert.equal(intFlag('CTM_TEST_INT', 0), 3.5);
  });
});

test('strFlag: returns raw string or default', async () => {
  await withEnv('CTM_TEST_STR', 'postgres', () => {
    assert.equal(strFlag('CTM_TEST_STR', 'sqlite'), 'postgres');
  });
  await withEnv('CTM_TEST_STR', undefined, () => {
    assert.equal(strFlag('CTM_TEST_STR', 'sqlite'), 'sqlite');
  });
  await withEnv('CTM_TEST_STR', '', () => {
    assert.equal(strFlag('CTM_TEST_STR', 'sqlite'), 'sqlite');
  });
});

test('registerFlag: identical re-register is a no-op', () => {
  const flags = createEnvFlags({ env: {} });
  const spec = { kind: 'bool', default: true, desc: 'd', expires: null };
  flags.registerFlag('CTM_TEST_IDENTICAL', spec);
  assert.doesNotThrow(() => flags.registerFlag('CTM_TEST_IDENTICAL', spec));
});

test('registerFlag: conflicting re-register throws', () => {
  const flags = createEnvFlags({ env: {} });
  flags.registerFlag('CTM_TEST_CONFLICT', { kind: 'bool', default: true, desc: 'd' });
  assert.throws(() => flags.registerFlag('CTM_TEST_CONFLICT', { kind: 'bool', default: false, desc: 'd' }));
  assert.throws(() => flags.registerFlag('CTM_TEST_CONFLICT', { kind: 'string', default: true, desc: 'd' }));
  assert.throws(() => flags.registerFlag('CTM_TEST_CONFLICT', { kind: 'bool', default: true, desc: 'other' }));
});

test('listFlags: shape and current-value/isSet reflect live env', () => {
  const flags = createEnvFlags({ env: { CTM_TEST_LIST_SET: '1' } });
  flags.registerFlag('CTM_TEST_LIST_SET', { kind: 'bool', default: false, desc: 'set one', expires: '2026-01-01' });
  flags.registerFlag('CTM_TEST_LIST_UNSET', { kind: 'int', default: 5, desc: 'unset one' });
  const rows = flags.listFlags();
  const byName = Object.fromEntries(rows.map(r => [r.name, r]));

  assert.equal(byName.CTM_TEST_LIST_SET.isSet, true);
  assert.equal(byName.CTM_TEST_LIST_SET.currentValue, true);
  assert.equal(byName.CTM_TEST_LIST_SET.kind, 'bool');
  assert.equal(byName.CTM_TEST_LIST_SET.expires, '2026-01-01');
  assert.equal(byName.CTM_TEST_LIST_UNSET.isSet, false);
  assert.equal(byName.CTM_TEST_LIST_UNSET.currentValue, 5);
  assert.equal(byName.CTM_TEST_LIST_UNSET.default, 5);
});

test('reading an unregistered flag name works via the supplied def', () => {
  const flags = createEnvFlags({ env: { CTM_TEST_UNREGISTERED: '1' } });
  assert.equal(flags.boolFlag('CTM_TEST_UNREGISTERED', false), true);
  assert.deepEqual(flags.listFlags(), []);
});

test('registerFlag records a best-effort owner file', () => {
  const flags = createEnvFlags({ env: {} });
  flags.registerFlag('CTM_TEST_OWNER', { kind: 'bool', default: true, desc: 'd' });
  const row = flags.listFlags().find(f => f.name === 'CTM_TEST_OWNER');
  assert.equal(typeof row.owner, 'string');
  assert.match(row.owner, /env-flags\.test\.js$/);
});

test('module-level exports registerFlag/boolFlag/intFlag/strFlag/listFlags', () => {
  assert.equal(typeof registerFlag, 'function');
  assert.equal(typeof boolFlag, 'function');
  assert.equal(typeof intFlag, 'function');
  assert.equal(typeof strFlag, 'function');
  assert.equal(typeof listFlags, 'function');
});

// ---------------------------------------------------------------------------
// serverHelloPayload: the `stateSyncSurfaceConverge` hello flag is read through the ONE
// shared accessor (lib/env-flags.strFlag), never a raw process.env read.
//
// The state-sync whole-surface convergence flag: the
// kill switch defaults ON and the SERVER half ships it in the `hello` payload as
// `stateSyncSurfaceConverge` (the client reads its own `window.CTM_STATE_SYNC_SURFACE_CONVERGE`
// as `!== false`, so an older page is unaffected).
//
// The matrix runs the ACTUAL `serverHelloPayload` source -- composed from the split parts
// through tests/helpers/source-slice.js, the reader every source-slice test uses -- with the
// REAL strFlag and ONLY the neighbours listed in SERVER_HELLO_NEIGHBOURS stubbed. The server
// part is never required and no DB is opened; a neighbour missing from the stub set throws
// ReferenceError, so a stale stub set cannot let the matrix pass silently.
//
// A matrix alone cannot prove WHICH reader produced the verdict: `process.env.X !== '0'` and
// `strFlag(X, '') !== '0'` agree on every token below. The same slice is therefore parsed and
// the flag expression is asserted structurally -- one expression, a `strFlag(<literal>, '')`
// call on the shared module compared to the literal '0', with no `process.env` member read of
// that name left anywhere in the function.
// ---------------------------------------------------------------------------

const CTM_DIR = projectDirs().ctm; // ctm in this tree, its workspace directory in the oss export
const CTM_ROOT = path.join(REPO_ROOT, CTM_DIR);
const HELLO_ENTRY = `${CTM_DIR}/server.js`;
const HELLO_FLAG = 'CTM_STATE_SYNC_SURFACE_CONVERGE';
const ENV_FLAGS_PATH = require.resolve('../lib/env-flags');

// Every name `serverHelloPayload` resolves out of its enclosing module: the state values it
// projects, and the sibling projections it calls. Explicit and exhaustive on purpose -- see the
// header. None of them carries a verdict; only the flag under test does.
const SERVER_HELLO_NEIGHBOURS = Object.freeze({
  _ctmStartTime: 0,
  // The machine-link hello also
  // carries this process's incarnation + host boot instant. Neither carries a verdict; the stub set
  // stays exhaustive (a name missing here still throws ReferenceError and fails the matrix).
  INCARNATION: '00000000',
  hostBootAt: () => 0,
  _typingInteractionTelemetryEnabled: false,
  _visibleRevisionWatchdogEnabled: false,
  TERMINAL_PROTOCOL_EPOCH: 1,
  CTM_STREAM_STATUS_PATCH_V2_ENABLED: true,
  CTM_BROWSER_QOS_V2_ENABLED: true,
  CTM_TERMINAL_GEOMETRY_CLAIM_V2_ENABLED: true,
  CTM_TERMINAL_TAIL_TRUTH_V2_ENABLED: true,
  SWITCH_PAINT_BUDGET_ENABLED: true,
  CTM_SETTLE_FIT_NOOP_ENABLED: true,
  CTM_REPAINT_CAUSE_TAXONOMY_ENABLED: true,
  CTM_SWITCH_IDENTITY_SNAPSHOT_ENABLED: true,
  CTM_EVICTED_BUFFER_REHYDRATE_ENABLED: true,
  CTM_REHYDRATE_DELTA_MAX_ROWS: 0,
  CTM_SUBMIT_ACK_TRUTH: true,
  CTM_PROMPT_OUTBOX: true,
  CTM_OUTBOX_TRUTH: true,
  CTM_GRID_PROVENANCE: true,
  CTM_PAINT_CLOCK_ENABLED: true,
  CTM_VERIFIED_RESCUE_ENABLED: true,
  CTM_PAINT_STALE_RELEASE_ENABLED: true,
  CTM_WS_SEND_ADMISSION_ENABLED: true,
  CTM_WAKE_MANIFEST_ENABLED: true,
  CTM_WAKE_STAGING_ENABLED: true,
  CTM_CLIENT_WS_LIVENESS_ENABLED: true,
  CTM_MEMDA_HISTORY_HTTP_FALLBACK_ENABLED: true,
  CTM_MEMDA_HISTORY_LIFECYCLE_SHADOW_ENABLED: true,
  CTM_MEMDA_HISTORY_LIFECYCLE_PRESENTATION_ENABLED: true,
  _buildInstanceManifest: () => ({ uptimeMs: 0 }),
  _runtimeAppVersionInfo: () => ({ version: 'stub' }),
  getAppVersionInfo: () => ({ version: 'stub' }),
  _compactInstanceEnvelope: () => ({ instanceId: 'stub' }),
  _activationPressureSummary: () => null,
  _imageServerDeliveryEnabled: () => true,
  _terminalTokenEditWindowEnabled: () => 0,
  _imageOptimisticAckEnabled: () => true,
  _imageSubmitGuardEnabled: () => true,
  _imageParallelUploadsEnabled: () => 2,
  _imageWorkerNormalizeEnabled: () => true,
  _minClientBuildForHello: () => null,
});

// `token` -> the verdict the hello flag must carry. The kill switch is exactly `!== '0'`, so '0'
// is the only off token: unset, empty, 'false'/'no'/'off' and any arbitrary string all read ON,
// and a padded '0' is not the off token either.
const HELLO_FLAG_MATRIX = Object.freeze([
  [undefined, true],
  ['', true],
  ['0', false],
  ['00', true],
  ['0 ', true],
  [' 0 ', true],
  ['false', true],
  ['no', true],
  ['off', true],
  ['1', true],
  ['true', true],
  ['yes', true],
  ['garbage', true],
]);

function resolveFrom(dir, specifier) {
  return fs.realpathSync(path.resolve(dir, path.extname(specifier) ? specifier : `${specifier}.js`));
}

// The payload's own `require`: the composed slice spells the shared accessor entry-relative
// (`./lib/env-flags`), so it resolves against the entry's directory exactly as the entry loader
// resolves it. Any other target is refused rather than silently satisfied.
function entryRequire(specifier) {
  assert.equal(typeof specifier, 'string');
  const resolved = resolveFrom(CTM_ROOT, specifier);
  assert.equal(resolved, ENV_FLAGS_PATH, `sandbox require(${JSON.stringify(specifier)}) resolved to ${resolved}`);
  return envFlagsModule;
}

function collectNodes(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (typeof node.type === 'string') visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach((child) => collectNodes(child, visit));
    else if (value && typeof value === 'object') collectNodes(value, visit);
  }
}

// The flag's value expression, parsed: the ONE `stateSyncSurfaceConverge:` property of the
// payload's returned literal. Text matching is deliberately not used -- a comment or a string
// mentioning `strFlag` would satisfy a regex and prove nothing.
function helloFlagValue(functionText) {
  const program = acorn.parse(functionText, { ecmaVersion: 'latest', sourceType: 'script' });
  const properties = [];
  collectNodes(program, (node) => {
    if (node.type === 'Property' && !node.computed && node.key.type === 'Identifier'
      && node.key.name === 'stateSyncSurfaceConverge') properties.push(node);
  });
  assert.equal(properties.length, 1, 'the hello payload must carry exactly one stateSyncSurfaceConverge property');
  return { program, value: properties[0].value };
}

// Asserts the flag is one `strFlag(<literal>, '') !== '0'` accessor expression, and returns the
// specifier its require names.
function sharedAccessorSpecifier(program, value, functionText) {
  assert.equal(value.type, 'BinaryExpression', 'the flag must be one comparison expression');
  assert.equal(value.operator, '!==');
  assert.equal(value.right.type, 'Literal');
  assert.equal(value.right.value, '0');
  const call = value.left;
  assert.equal(call.type, 'CallExpression', 'the flag must be read through a call, not a projected value');
  assert.equal(call.arguments.length, 2, 'strFlag(name, default) takes exactly two arguments');
  assert.equal(call.arguments[0].type, 'Literal');
  assert.equal(call.arguments[0].value, HELLO_FLAG);
  assert.equal(call.arguments[1].type, 'Literal');
  assert.equal(call.arguments[1].value, '', "the kill switch keeps the raw read's default: strFlag(name, '')");
  const callee = call.callee;
  assert.equal(callee.type, 'MemberExpression');
  assert.equal(callee.computed, false);
  assert.equal(callee.property.type, 'Identifier');
  assert.equal(callee.property.name, 'strFlag', 'the flag must be read through env-flags.strFlag');
  assert.equal(callee.object.type, 'CallExpression');
  assert.equal(callee.object.callee.type, 'Identifier');
  assert.equal(callee.object.callee.name, 'require');
  assert.equal(callee.object.arguments.length, 1);
  assert.equal(callee.object.arguments[0].type, 'Literal');
  const specifier = callee.object.arguments[0].value;
  assert.equal(typeof specifier, 'string');
  assert.ok(specifier.startsWith('.'), `the accessor must be required by a relative literal, got ${JSON.stringify(specifier)}`);
  // The flag name is a literal exactly once in the whole function and that one is the accessor's
  // first argument, so no second spelling of it survives -- and no member read of it either.
  const nameLiterals = [];
  collectNodes(program, (node) => {
    if (node.type === 'Literal' && node.value === HELLO_FLAG) nameLiterals.push(node);
  });
  assert.equal(nameLiterals.length, 1, `the flag name must appear as exactly one literal, saw ${nameLiterals.length}`);
  assert.equal(nameLiterals[0], call.arguments[0]);
  collectNodes(program, (node) => {
    if (node.type !== 'MemberExpression') return;
    if ((node.computed ? node.property.value : node.property.name) !== HELLO_FLAG) return;
    assert.fail(`serverHelloPayload still reads the flag raw: ${functionText.slice(node.start, node.end)}`);
  });
  return specifier;
}

function serverHelloPayloadSource() {
  return extractFunctionSource(readLogicalSource(HELLO_ENTRY), 'serverHelloPayload', { kind: 'function' }).text;
}

// The part the payload landed in, from the split manifest: a re-split renames parts, and a
// hardcoded name would turn the literal check below into a silent no-op.
function serverHelloPayloadPartFile() {
  const manifest = manifestFor(HELLO_ENTRY);
  const part = manifest && manifest.names ? manifest.names.serverHelloPayload : null;
  assert.ok(part, `${HELLO_ENTRY} is not a split entry declaring serverHelloPayload`);
  return path.join(REPO_ROOT, part);
}

function loadServerHelloPayload() {
  const context = { ...SERVER_HELLO_NEIGHBOURS, process, require: entryRequire };
  try {
    vm.runInNewContext(`${serverHelloPayloadSource()}\nthis.payload = serverHelloPayload;`, context);
  } catch (error) {
    throw new Error(`serverHelloPayload did not load against the ${Object.keys(SERVER_HELLO_NEIGHBOURS).length}-name stub set (${HELLO_ENTRY}): ${error.message}`);
  }
  return context.payload;
}

test('serverHelloPayload: stateSyncSurfaceConverge is one strFlag call on the shared module', () => {
  const functionText = serverHelloPayloadSource();
  const { program, value } = helloFlagValue(functionText);
  sharedAccessorSpecifier(program, value, functionText);
});

test('serverHelloPayload: the flag verdict matches the accessor and the raw read it replaced, per token', async () => {
  const payload = loadServerHelloPayload();
  for (const [token, expected] of HELLO_FLAG_MATRIX) {
    await withEnv(HELLO_FLAG, token, () => {
      const hello = payload({ clientId: 'c1', socketGeneration: 1 }, null, 'connect');
      assert.equal(hello.type, 'hello');
      assert.equal(hello.stateSyncSurfaceConverge, expected, `token=${JSON.stringify(token)}`);
      // Both readers the repair spans: the shared accessor, and the raw read it replaced.
      assert.equal(hello.stateSyncSurfaceConverge, strFlag(HELLO_FLAG, '') !== '0');
      assert.equal(hello.stateSyncSurfaceConverge, process.env[HELLO_FLAG] !== '0');
    });
  }
});

test('serverHelloPayload: one loaded payload function reads the flag fresh on every hello', async () => {
  const payload = loadServerHelloPayload();
  await withEnv(HELLO_FLAG, '0', () => {
    assert.equal(payload({}, null, 'connect').stateSyncSurfaceConverge, false);
  });
  await withEnv(HELLO_FLAG, undefined, () => {
    assert.equal(payload({}, null, 'connect').stateSyncSurfaceConverge, true);
  });
  await withEnv(HELLO_FLAG, '0', () => {
    assert.equal(payload({}, null, 'connect').stateSyncSurfaceConverge, false);
  });
});

test('serverHelloPayload: the part literal resolves from the part dirname to this project env-flags', () => {
  const partFile = serverHelloPayloadPartFile();
  const slice = extractFunctionSource(fs.readFileSync(partFile, 'utf8'), 'serverHelloPayload', { kind: 'function' }).text;
  const { program, value } = helloFlagValue(slice);
  const specifier = sharedAccessorSpecifier(program, value, slice);
  assert.equal(resolveFrom(path.dirname(partFile), specifier), ENV_FLAGS_PATH);
});

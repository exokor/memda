'use strict';
// The hardened `ClientConfigError` gained TWO bounded, fixed-vocabulary
// fields — `client` (WHICH configuration file refused, one of
// CLIENT_CONFIG_CLIENTS) and `refusal` (WHY, one of CLIENT_CONFIG_REFUSALS) —
// so the boot line
//   [memda] MCP gateway auto-migrate failed: client configuration could not be
//   parsed safely; nothing was changed (client=codex, refusal=bom)
// names the failing client instead of making an operator guess. Everything in
// this file is about the two invariants that make that safe:
//   1. the classes are FIXED — no path, file name, parser message or byte ever
//      reaches a field or a message, and
//   2. the hardening the class already had (immutable own DATA fields, private
//      brand, descriptor-only validation) still holds for the new fields.
//
// Every fixture HOME is an `fs.mkdtemp` directory under os.tmpdir() — the real
// ~/.claude.json, ~/.codex/config.toml, ~/.memda/* and the gateway are NEVER
// read or written here. The client-config lock is pointed at a fixture
// directory for the whole file (set in `before`, restored in `after`).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  CLIENT_CONFIG_CLIENTS,
  CLIENT_CONFIG_ENTRY_NAMES,
  CLIENT_CONFIG_REFUSALS,
  ClientConfigError,
  ERROR_MESSAGES,
  LOCK_ERRNO_CLASSES,
  LOCK_STEPS,
  isClientConfigError,
  parseClientConfig,
} = require('../lib/mcp-client-config');
const { ensureMcpIntegrations, ensureFailureMessage, MCP_TARGETS, MCP_TARGET_CLIENTS } = require('../lib/mcp-integration');
// Item C: the two located-refusal surfaces live in this split part (as tests/mcp-own-script-transition.test.js
// already reaches 01-functions), so the legs below drive the REAL functions and target vocabulary.
const functions2 = require('../lib/mcp-integration/parts/02-functions');
const { enableGateway } = require('../lib/mcp-gateway-migrate');
const { migrationFailureMessage, _startGatewayWithMigration, _resetForTests } = require('../lib/mcp-gateway-boot');

const PARSE_REFUSED_MESSAGE = ERROR_MESSAGES.CLIENT_CONFIG_PARSE_REFUSED;
const UPDATE_FAILED_MESSAGE = ERROR_MESSAGES.CLIENT_CONFIG_UPDATE_FAILED;
const UNBOUND_TEST_PORT = 3458; // never bound: the boot seam only formats it

let prevLocksDir;
let prevHome;
let locksDir;
let fixtureHome;

before(() => {
  prevLocksDir = process.env.MEMDA_LOCKS_DIR;
  prevHome = process.env.HOME;
  locksDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fu9-attribution-locks-'));
  fixtureHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fu9-attribution-home-'));
  process.env.MEMDA_LOCKS_DIR = locksDir;
  process.env.HOME = fixtureHome;
});

after(() => {
  if (prevLocksDir === undefined) delete process.env.MEMDA_LOCKS_DIR;
  else process.env.MEMDA_LOCKS_DIR = prevLocksDir;
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  for (const dir of [locksDir, fixtureHome]) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
  }
});

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fu9-attribution-'));
}

// Run `fn`, expecting a refusal, and return the diagnostic facts this task is
// about. A non-throwing call is a test failure, never a silent `undefined`.
function refusalOf(fn) {
  try {
    fn();
  } catch (error) {
    assert.ok(isClientConfigError(error), `expected an owned ClientConfigError, got ${String(error)}`);
    return { error, code: error.code, client: error.client, refusal: error.refusal, message: error.message };
  }
  throw new assert.AssertionError({ message: 'expected the operation to refuse, but it completed' });
}

async function asyncRefusalOf(fn) {
  try {
    await fn();
  } catch (error) {
    assert.ok(isClientConfigError(error), `expected an owned ClientConfigError, got ${String(error)}`);
    return { error, code: error.code, client: error.client, refusal: error.refusal, message: error.message };
  }
  throw new assert.AssertionError({ message: 'expected the operation to refuse, but it completed' });
}

function writeClaudeJson(homeDir, text) {
  fs.writeFileSync(path.join(homeDir, '.claude.json'), text);
}

function writeCodexToml(homeDir, text) {
  fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(homeDir, '.codex', 'config.toml'), text);
}

function writeRaw(homeDir, relativePath, bytes) {
  const full = path.join(homeDir, relativePath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, Buffer.from(bytes));
}

function integrationOpts(homeDir) {
  return { homeDir, includeAgentInstructions: false, includeProjectConfigs: false };
}

// ---------------------------------------------------------------------------
// One real parser path per refusal class.
// ---------------------------------------------------------------------------

test('the JSON reader classifies blank, BOM, syntax and duplicate-key input', () => {
  const cases = [
    { refusal: 'empty', input: '   ' },
    { refusal: 'bom', input: '﻿{"a":1}' },
    { refusal: 'syntax', input: '{"a":1,}' }, // trailing comma the strict options reject
    { refusal: 'syntax', input: '{ // comment\n }' }, // comments are refused for an existing document
    { refusal: 'duplicate-key', input: '{"a":1,"a":2}' },
  ];
  for (const { refusal, input } of cases) {
    const observed = refusalOf(() => parseClientConfig(input, { format: 'json' }));
    assert.equal(observed.refusal, refusal, `input ${JSON.stringify(input)}`);
    assert.equal(observed.code, 'CLIENT_CONFIG_PARSE_REFUSED');
    assert.equal(observed.message, PARSE_REFUSED_MESSAGE);
  }
});

test('non-string / non-literal JSON input is the fixed "empty" class', () => {
  assert.equal(refusalOf(() => parseClientConfig(null, { format: 'json' })).refusal, 'empty');
  assert.equal(refusalOf(() => parseClientConfig('', { format: 'json' })).refusal, 'empty');
  assert.equal(refusalOf(() => parseClientConfig('﻿a = 1', { format: 'toml' })).refusal, 'bom');
});

test('a fatal UTF-8 decode is the "encoding" class (real bytes, real decoder)', async () => {
  const homeDir = tmpHome();
  // 0xff/0xfe are never valid UTF-8: the capture's fatal TextDecoder refuses.
  writeRaw(homeDir, '.claude.json', [0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d]);

  const observed = await asyncRefusalOf(() => ensureMcpIntegrations(3457, integrationOpts(homeDir)));
  assert.equal(observed.refusal, 'encoding');
  assert.equal(observed.code, 'CLIENT_CONFIG_PARSE_REFUSED');
});

test('a wrong top-level type / non-array or bad `removed` is the "shape" class', async () => {
  const fixtures = [
    { label: 'top-level array', text: '[]' },
    { label: 'object without a removed array', text: '{"removed":{}}' },
    { label: 'empty-string item', text: '{"removed":[""]}' },
    { label: 'non-string item', text: '{"removed":[7]}' },
  ];
  for (const { label, text } of fixtures) {
    const homeDir = tmpHome();
    writeClaudeJson(homeDir, '{"mcpServers":{}}');
    writeRaw(homeDir, path.join('.memda', 'mcp-removed.json'), Buffer.from(text, 'utf8'));
    const observed = await asyncRefusalOf(() => ensureMcpIntegrations(3457, integrationOpts(homeDir)));
    assert.equal(observed.refusal, 'shape', label);
    assert.equal(observed.code, 'CLIENT_CONFIG_PARSE_REFUSED', label);
  }
});

test('a malformed (non-JSON) tombstone is the "syntax" class', async () => {
  const homeDir = tmpHome();
  writeClaudeJson(homeDir, '{"mcpServers":{}}');
  writeRaw(homeDir, path.join('.memda', 'mcp-removed.json'), Buffer.from('{ not json', 'utf8'));
  const observed = await asyncRefusalOf(() => ensureMcpIntegrations(3457, integrationOpts(homeDir)));
  assert.equal(observed.refusal, 'syntax');
});

// Step 3 — the migrator is the ONE owner that knows WHICH client it was
// operating on, so every refusal it raises carries that client's token.
test('the migrator names the client file each refusal came from', async () => {
  const cases = [
    {
      label: 'blank .claude.json',
      setup: (homeDir) => writeClaudeJson(homeDir, '   '),
      client: 'claude-code',
      refusal: 'empty',
    },
    {
      label: 'BOM-prefixed .claude.json',
      setup: (homeDir) => writeClaudeJson(homeDir, '﻿{"mcpServers":{}}'),
      client: 'claude-code',
      refusal: 'bom',
    },
    {
      label: 'duplicate key in .claude.json',
      setup: (homeDir) => writeClaudeJson(homeDir, '{"mcpServers":{},"mcpServers":{}}'),
      client: 'claude-code',
      refusal: 'duplicate-key',
    },
    {
      label: 'malformed .codex/config.toml',
      setup: (homeDir) => writeCodexToml(homeDir, 'a = = 1'),
      client: 'codex',
      refusal: 'syntax',
    },
    {
      label: 'non-UTF8 .codex/config.toml',
      setup: (homeDir) => writeRaw(homeDir, path.join('.codex', 'config.toml'), [0x61, 0x3d, 0x22, 0xff, 0x22]),
      client: 'codex',
      refusal: 'encoding',
    },
    {
      label: 'non-UTF8 gateway config',
      setup: (homeDir) => writeRaw(homeDir, path.join('.memda', 'mcp-gateway.json'), [0x7b, 0xff, 0x7d]),
      client: 'gateway-config',
      refusal: 'encoding',
    },
  ];
  for (const { label, setup, client, refusal } of cases) {
    const homeDir = tmpHome();
    setup(homeDir);
    const observed = await asyncRefusalOf(() => enableGateway({ homeDir }));
    assert.equal(observed.code, 'CLIENT_CONFIG_PARSE_REFUSED', label);
    assert.equal(observed.client, client, label);
    assert.equal(observed.refusal, refusal, label);
    assert.equal(observed.message, PARSE_REFUSED_MESSAGE, label);
  }
});

// ---------------------------------------------------------------------------
// Every ensure refusal names the failing client, so the
// anonymous boot line ("client configuration could not be parsed safely;
// nothing was changed", with the refusing file named only by a manual probe)
// becomes attributable.
//
// The ensure plan loop wraps each target's capture/parse/plan in
// `asClient(token, …)`, so the owned refusal propagates carrying that target's
// fixed token. The error CLASS itself still refuses free text — `message` is
// pinned to the one fixed text per code and is re-validated by
// isClientConfigError — so the `client=`/`refusal=` decoration is rendered by
// the ONE shared formatter (migrationFailureMessage), exactly as pinned
// for the gateway boot line.
// ---------------------------------------------------------------------------

test('an ensure refusal in a malformed Codex config names the codex client', async () => {
  const homeDir = tmpHome();
  // `[[a]]` followed by `[a]` redefines an existing array of tables: valid
  // characters, refused STRUCTURE (the nested
  // [[hooks.SessionStart.hooks]] class of document).
  writeCodexToml(homeDir, '[[a]]\nx=1\n[a]\ny=2\n');

  const observed = await asyncRefusalOf(() => ensureMcpIntegrations(3457, integrationOpts(homeDir)));
  assert.equal(observed.code, 'CLIENT_CONFIG_PARSE_REFUSED');
  assert.equal(observed.client, 'codex');
  // Whatever class the parser reports, it is one of the fixed ones.
  assert.ok(
    CLIENT_CONFIG_REFUSALS.includes(observed.refusal),
    `refusal class ${JSON.stringify(observed.refusal)} is not in the fixed vocabulary`,
  );
  const line = migrationFailureMessage(observed.error);
  assert.ok(line.includes('client=codex'), `attributed boot line is missing the client: ${line}`);
  assert.ok(line.includes('refusal='), `attributed boot line is missing the refusal: ${line}`);
  // The ensure boot lines (memda server.js, CTM memda-mcp-auto-config.js) use ensureFailureMessage.
  assert.equal(ensureFailureMessage(observed.error), `${observed.error.message} (client=codex, refusal=${observed.refusal})`);
  assert.equal(ensureFailureMessage(new Error('plain')), 'plain');
});

test('an ensure refusal in a malformed .cursor/mcp.json names the cursor client', async () => {
  const homeDir = tmpHome();
  writeRaw(homeDir, path.join('.cursor', 'mcp.json'), Buffer.from('{"mcpServers": {', 'utf8'));

  const observed = await asyncRefusalOf(() => ensureMcpIntegrations(3457, integrationOpts(homeDir)));
  assert.equal(observed.code, 'CLIENT_CONFIG_PARSE_REFUSED');
  assert.equal(observed.client, 'cursor');
  assert.ok(CLIENT_CONFIG_REFUSALS.includes(observed.refusal));
  assert.ok(migrationFailureMessage(observed.error).includes('client=cursor'));
});

test('every MCP target id maps onto one token of the fixed client vocabulary', () => {
  assert.ok(Object.isFrozen(MCP_TARGET_CLIENTS), 'the mapping is frozen');
  // TOTAL both ways: a target with no token (or a stale token for a target that
  // no longer exists) FAILS here rather than silently inventing a client.
  assert.equal(Object.keys(MCP_TARGET_CLIENTS).length, MCP_TARGETS.length);
  for (const target of MCP_TARGETS) {
    const token = MCP_TARGET_CLIENTS[target.id];
    assert.ok(
      CLIENT_CONFIG_CLIENTS.includes(token),
      `MCP target ${JSON.stringify(target.id)} has no fixed client token (got ${JSON.stringify(token)})`,
    );
  }
});

test('migrationFailureMessage appends the bounded attribution', () => {
  for (const client of CLIENT_CONFIG_CLIENTS) {
    const error = new ClientConfigError('CLIENT_CONFIG_PARSE_REFUSED', { client, refusal: 'bom' });
    assert.equal(migrationFailureMessage(error), `${PARSE_REFUSED_MESSAGE} (client=${client}, refusal=bom)`);
  }
  // A field that was not provided is simply absent — never an empty decoration.
  assert.equal(
    migrationFailureMessage(new ClientConfigError('CLIENT_CONFIG_PARSE_REFUSED', { client: 'codex' })),
    `${PARSE_REFUSED_MESSAGE} (client=codex)`,
  );
  // A non-parse code may still name the client (the refusal class is parse-only).
  assert.equal(
    migrationFailureMessage(new ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST', { client: 'codex' })),
    `${ERROR_MESSAGES.CLIENT_CONFIG_OWNERSHIP_LOST} (client=codex)`,
  );
  // Without the fields, the message is the fixed text UNCHANGED.
  assert.equal(migrationFailureMessage(new ClientConfigError('CLIENT_CONFIG_PARSE_REFUSED')), PARSE_REFUSED_MESSAGE);
  // Unclassified / hostile values keep the pre-existing fixed fallback.
  assert.equal(migrationFailureMessage(new Error('raw /Users/example-x/.claude.json')), UPDATE_FAILED_MESSAGE);
  assert.equal(migrationFailureMessage(null), UPDATE_FAILED_MESSAGE);
  const accessor = {};
  Object.defineProperty(accessor, 'client', { get() { throw new Error('hostile'); } });
  assert.equal(migrationFailureMessage(accessor), UPDATE_FAILED_MESSAGE);
});

test('the real boot warn line carries the attribution end to end', async (t) => {
  _resetForTests();
  t.after(() => { _resetForTests(); });

  const warns = [];
  const started = [];
  await _startGatewayWithMigration({
    migrate: () => Promise.reject(new ClientConfigError('CLIENT_CONFIG_PARSE_REFUSED', { client: 'codex', refusal: 'bom' })),
    startClient: () => { started.push(true); return Promise.resolve(); },
    warn: (message) => warns.push(String(message)),
    env: { MEMDA_MCP_GATEWAY_PORT: UNBOUND_TEST_PORT },
  });

  assert.equal(started.length, 1, 'startClient still runs after a failed migrate');
  assert.equal(warns.length, 1);
  assert.equal(
    warns[0],
    `[memda] MCP gateway auto-migrate failed: ${PARSE_REFUSED_MESSAGE} (client=codex, refusal=bom)`,
  );
});

// ---------------------------------------------------------------------------
// The hardening is preserved. Everything below must REFUSE (TypeError)
// or fall to the static failure code; nothing may be admitted as a safe fixed
// error carrying caller-supplied text.
// ---------------------------------------------------------------------------

test('both new fields admit only their own fixed vocabulary', () => {
  assert.throws(() => new ClientConfigError('CLIENT_CONFIG_PARSE_REFUSED', { client: 'not-a-client' }), TypeError);
  assert.throws(() => new ClientConfigError('CLIENT_CONFIG_PARSE_REFUSED', { client: '/Users/example-x/.claude.json' }), TypeError);
  assert.throws(() => new ClientConfigError('CLIENT_CONFIG_PARSE_REFUSED', { client: 'claude-code ' }), TypeError);
  assert.throws(() => new ClientConfigError('CLIENT_CONFIG_PARSE_REFUSED', { refusal: 'free text' }), TypeError);
  assert.throws(() => new ClientConfigError('CLIENT_CONFIG_PARSE_REFUSED', { refusal: '' }), TypeError);
  assert.throws(() => new ClientConfigError('CLIENT_CONFIG_PARSE_REFUSED', { refusal: true }), TypeError);
  assert.throws(() => new ClientConfigError('CLIENT_CONFIG_PARSE_REFUSED', { client: 1 }), TypeError);
});

// Item C: "client configuration ownership could not be proven" is the
// SECOND code that may carry a LOCATION (the own entry + the client config file's display label), so
// the installer can print one actionable line for it — and it stays inside the same two fixed
// vocabularies: a path, an unknown entry or free text is refused here, exactly as for the conflict.
test('item C: `configFile` is admitted for CLIENT_CONFIG_OWNERSHIP_LOST, and only from the label vocabulary', () => {
  const entryName = CLIENT_CONFIG_ENTRY_NAMES[0]; // the module OWNS the name; a test never spells it
  const located = new ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST', { entry: entryName, configFile: '~/.claude.json' });
  assert.equal(located.code, 'CLIENT_CONFIG_OWNERSHIP_LOST');
  assert.equal(located.entry, entryName);
  assert.equal(located.configFile, '~/.claude.json');
  assert.equal(isClientConfigError(located), true, 'a located ownership-lost error is still a safe owned error');
  assert.throws(() => new ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST', { configFile: '/Users/x/.claude.json' }), TypeError);
  assert.throws(() => new ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST', { configFile: '~/.claude.json\n' }), TypeError);
  assert.throws(() => new ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST', { entry: 'other-server', configFile: '~/.claude.json' }), TypeError);
  // Every OTHER code still refuses a location: this widens which code may carry one, not what it may say.
  for (const code of ['CLIENT_CONFIG_UPDATE_FAILED', 'CLIENT_CONFIG_PARSE_REFUSED', 'CLIENT_CONFIG_CONTEXT_UNSUPPORTED']) {
    assert.throws(() => new ClientConfigError(code, { configFile: '~/.claude.json' }), TypeError, code);
  }
});

test('`refusal` is rejected on every non-parse code', () => {
  const codes = ['CLIENT_CONFIG_UPDATE_FAILED', 'CLIENT_CONFIG_LOCK_UNAVAILABLE', 'CLIENT_CONFIG_OWNERSHIP_LOST',
    'CLIENT_CONFIG_CONTEXT_UNSUPPORTED', 'CLIENT_CONFIG_CONFLICT', 'CLIENT_CONFIG_PARTIAL_APPLY'];
  for (const code of codes) {
    assert.throws(() => new ClientConfigError(code, { refusal: 'bom' }), TypeError, code);
    // …while `client` alone is meaningful for any code.
    assert.equal(new ClientConfigError(code, { client: 'codex' }).client, 'codex');
  }
});

test('an accessor `client`/`refusal` is refused and never executed', () => {
  for (const key of ['client', 'refusal']) {
    let invoked = false;
    const options = {};
    Object.defineProperty(options, key, {
      enumerable: true,
      configurable: true,
      get() { invoked = true; return 'codex'; },
    });
    assert.throws(() => new ClientConfigError('CLIENT_CONFIG_PARSE_REFUSED', options), TypeError);
    assert.equal(invoked, false, `the ${key} getter was executed`);
  }
  // A getter on a probe value is likewise never executed by the predicate.
  const probe = Object.create(ClientConfigError.prototype);
  Object.defineProperty(probe, 'client', { get() { throw new Error('hostile probe'); } });
  assert.equal(isClientConfigError(probe), false);
});

test('the new fields are immutable, enumerable own DATA properties', () => {
  const error = new ClientConfigError('CLIENT_CONFIG_PARSE_REFUSED', { client: 'codex', refusal: 'bom' });
  for (const key of ['client', 'refusal']) {
    const descriptor = Object.getOwnPropertyDescriptor(error, key);
    assert.ok(descriptor, `${key} is an own property`);
    assert.deepEqual(
      { value: descriptor.value, enumerable: descriptor.enumerable, writable: descriptor.writable, configurable: descriptor.configurable },
      { value: key === 'client' ? 'codex' : 'bom', enumerable: true, writable: false, configurable: false },
    );
  }
  assert.equal(Object.isExtensible(error), false, 'no caller can graft extra fields');
  assert.throws(() => { error.client = 'claude-code'; }, TypeError); // strict mode: non-writable
  assert.throws(() => Object.defineProperty(error, 'refusal', { value: 'syntax' }), TypeError);
  assert.equal(error.client, 'codex');
  assert.equal(error.refusal, 'bom');
  assert.ok(isClientConfigError(error), 'an untouched instance is still a safe owned error');
});

test('a spoofed/mutated `client` fails isClientConfigError', () => {
  const genuine = new ClientConfigError('CLIENT_CONFIG_PARSE_REFUSED', { client: 'codex', refusal: 'bom' });

  // (a) a lookalike with a copied prototype and perfect-looking own fields has
  // no private brand.
  const lookalike = Object.create(Object.getPrototypeOf(genuine));
  Object.defineProperties(lookalike, Object.getOwnPropertyDescriptors(genuine));
  assert.equal(isClientConfigError(lookalike), false);

  // (b) …even when it pins an immutable, in-vocabulary `client` of its own.
  const pinned = Object.create(Object.getPrototypeOf(genuine));
  for (const key of Object.getOwnPropertyNames(genuine)) {
    if (key === 'client' || key === 'refusal') continue;
    Object.defineProperty(pinned, key, Object.getOwnPropertyDescriptor(genuine, key));
  }
  Object.defineProperty(pinned, 'client', { value: 'claude-code', enumerable: true, writable: false, configurable: false });
  assert.equal(isClientConfigError(pinned), false);

  // (c) a bare prototype object with an out-of-vocabulary client is refused.
  const bogus = Object.create(ClientConfigError.prototype);
  Object.defineProperty(bogus, 'client', { value: '/Users/example-x/.claude.json', enumerable: true, writable: false, configurable: false });
  assert.equal(isClientConfigError(bogus), false);

  // (d) a Proxy over a genuine error is not an owned safe error (private fields
  // are not forwarded through a proxy).
  assert.equal(isClientConfigError(new Proxy(genuine, {})), false);

  // (e) the genuine instance is unaffected by all of the above.
  assert.equal(isClientConfigError(genuine), true);
});

// ---------------------------------------------------------------------------
// The lock refusal's own two fixed vocabularies.
//
// A `CLIENT_CONFIG_LOCK_UNAVAILABLE` says only "the lock was unavailable"; the
// fenced soak showed that is not enough to name the branch that refused. The
// class therefore accepts two MORE closed vocabularies: `step`, the lock PHASE
// that refused (HOME/lock-dir resolution, directory admission and guards, the
// legacy marker, mutex create/stat/open, the runtime conversion of a raw
// SQLite/file failure, the integrity check, the reserved-sidecar observation),
// and `errnoClass`, the errno/SQLite class of the raw failure that phase
// converted. Both are validated at construction exactly like
// `client`/`refusal`, so a path, a file name or a message can never become one.
// ---------------------------------------------------------------------------
test('`step` and `errnoClass` admit only their own fixed vocabulary', () => {
  assert.ok(Object.isFrozen(LOCK_STEPS), 'the step vocabulary is frozen');
  assert.ok(Object.isFrozen(LOCK_ERRNO_CLASSES), 'the errno-class vocabulary is frozen');
  for (const step of LOCK_STEPS) {
    assert.match(step, /^lock_[a-z_]+$/, `step token ${step} is short snake_case`);
    assert.equal(new ClientConfigError('CLIENT_CONFIG_LOCK_UNAVAILABLE', { step }).step, step);
  }
  for (const errnoClass of LOCK_ERRNO_CLASSES) {
    assert.equal(
      new ClientConfigError('CLIENT_CONFIG_LOCK_UNAVAILABLE', { step: 'lock_runtime', errnoClass }).errnoClass,
      errnoClass,
    );
  }
  // Free text — a path, a trailing space, an unknown phase — is refused by
  // construction, never truncated or accepted.
  for (const step of ['/Users/x/.memda/locks', 'lock_runtime ', 'lock_other', '', true, 1, null]) {
    assert.throws(
      () => new ClientConfigError('CLIENT_CONFIG_LOCK_UNAVAILABLE', { step }),
      TypeError,
      `step ${JSON.stringify(step)} must be refused`,
    );
  }
  for (const errnoClass of ['ENOTDIR', 'permission denied', 'sqlite_cantopen', '', 14]) {
    assert.throws(
      () => new ClientConfigError('CLIENT_CONFIG_LOCK_UNAVAILABLE', { step: 'lock_runtime', errnoClass }),
      TypeError,
      `errnoClass ${JSON.stringify(errnoClass)} must be refused`,
    );
  }
  // An accessor is refused and never executed, like every other fixed field.
  for (const key of ['step', 'errnoClass']) {
    let invoked = false;
    const options = { step: 'lock_runtime' };
    Object.defineProperty(options, key, { enumerable: true, configurable: true, get() { invoked = true; return 'lock_runtime'; } });
    assert.throws(() => new ClientConfigError('CLIENT_CONFIG_LOCK_UNAVAILABLE', options), TypeError);
    assert.equal(invoked, false, `the ${key} getter was executed`);
  }
});

test('the two new fields are immutable, enumerable own DATA properties', () => {
  const error = new ClientConfigError('CLIENT_CONFIG_LOCK_UNAVAILABLE', { step: 'lock_mutex_stat', errnoClass: 'other' });
  for (const [key, value] of [['step', 'lock_mutex_stat'], ['errnoClass', 'other']]) {
    const descriptor = Object.getOwnPropertyDescriptor(error, key);
    assert.ok(descriptor, `${key} is an own property`);
    assert.deepEqual(
      { value: descriptor.value, enumerable: descriptor.enumerable, writable: descriptor.writable, configurable: descriptor.configurable },
      { value, enumerable: true, writable: false, configurable: false },
    );
  }
  // A field that was not supplied is simply absent, never an empty decoration.
  const bare = new ClientConfigError('CLIENT_CONFIG_LOCK_UNAVAILABLE', { step: 'lock_home' });
  assert.equal(Object.getOwnPropertyDescriptor(bare, 'errnoClass'), undefined);
  assert.equal(Object.getOwnPropertyDescriptor(bare, 'step').value, 'lock_home');
  assert.equal(Object.isExtensible(error), false, 'no caller can graft extra fields');
  assert.throws(() => { error.step = 'lock_home'; }, TypeError); // strict mode: non-writable
  assert.throws(() => Object.defineProperty(error, 'errnoClass', { value: 'EACCES' }), TypeError);
  assert.equal(error.step, 'lock_mutex_stat');
  assert.equal(error.errnoClass, 'other');
  assert.ok(isClientConfigError(error), 'an untouched instance is still a safe owned error');
});

// ---------------------------------------------------------------------------
// No path, file name, parser message or input byte ever appears.
// ---------------------------------------------------------------------------

test('no message carries a path, file name, or the refused content', () => {
  const forbidden = ['/', 'claude.json', 'config.toml', 'mcp-removed.json', 'mcp-gateway.json', '\\', '\u0000'];
  const inputs = [
    ['json blank', () => parseClientConfig('   ', { format: 'json' })],
    ['json bom', () => parseClientConfig('﻿{"a":1}', { format: 'json' })],
    ['json syntax', () => parseClientConfig('{ "secret-token": nope }', { format: 'json' })],
    ['json duplicate', () => parseClientConfig('{"a":1,"a":2}', { format: 'json' })],
    ['toml syntax', () => parseClientConfig('a = "secret-token" = 1', { format: 'toml' })],
    ['amino acid ünïcödé', () => parseClientConfig('{"ünïcödé":"secret-token",}', { format: 'json' })],
  ];
  for (const [label, fn] of inputs) {
    const observed = refusalOf(fn);
    for (const needle of [...forbidden, 'secret-token', 'ünïcödé']) {
      assert.ok(!observed.message.includes(needle), `${label}: message leaked ${JSON.stringify(needle)}`);
    }
    assert.equal(observed.message, PARSE_REFUSED_MESSAGE, label);
  }
});

test('the attributed boot line is still path-free and content-free', async (t) => {
  _resetForTests();
  t.after(() => { _resetForTests(); });

  const homeDir = tmpHome();
  writeClaudeJson(homeDir, '{ "secret-token": }'); // malformed, with hostile-looking content
  const observed = await asyncRefusalOf(() => enableGateway({ homeDir }));
  assert.equal(observed.client, 'claude-code');
  assert.equal(observed.refusal, 'syntax');

  const line = migrationFailureMessage(observed.error);
  assert.equal(line, `${PARSE_REFUSED_MESSAGE} (client=claude-code, refusal=syntax)`);
  for (const needle of [homeDir, '.claude.json', 'secret-token', '/']) {
    assert.ok(!line.includes(needle), `boot line leaked ${JSON.stringify(needle)}: ${line}`);
  }
});

test('the fixed vocabularies are frozen and bounded', () => {
  assert.ok(Object.isFrozen(CLIENT_CONFIG_CLIENTS));
  assert.ok(Object.isFrozen(CLIENT_CONFIG_REFUSALS));
  for (const token of CLIENT_CONFIG_CLIENTS) {
    assert.match(token, /^[a-z][a-z0-9-]*$/, `client token ${token} is short kebab-case`);
  }
  for (const token of CLIENT_CONFIG_REFUSALS) {
    assert.match(token, /^[a-z][a-z0-9-]*$/, `refusal token ${token} is short kebab-case`);
  }
  // Every refusal class the constructor accepts is in the exported list, and a
  // token OUTSIDE the list is refused (proved above).
  for (const refusal of CLIENT_CONFIG_REFUSALS) {
    assert.equal(new ClientConfigError('CLIENT_CONFIG_PARSE_REFUSED', { refusal }).refusal, refusal);
  }
});

// Fixtures (kept here, not in the frozen lock integration file): a temp HOME with the
// default lock dir, the lock entry and its mutex file name.
const {
  withClientConfigLock,
  createClientConfigLock,
  captureClientConfigFile,
  DB_FILE_NAME: LOCK_DB_FILE_NAME,
} = require('../lib/client-config-lock');
function makeContext(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { mode: 0o700 });
  const lockDir = path.join(home, '.memda', 'locks');
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o755 });
  fs.chmodSync(lockDir, 0o755);
  return { root, home, lockDir, mutexPath: path.join(lockDir, LOCK_DB_FILE_NAME) };
}
function cleanup(t, dir) {
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
}

// ---------------------------------------------------------------------------
// Every CLIENT_CONFIG_LOCK_UNAVAILABLE names the lock PHASE that
// refused, as ONE token of the class's frozen step vocabulary, so one log line
// can say WHERE a refusal happened without exporting a path, a file name or a
// message. Nothing about admission changes: the same inputs refuse with the
// same code; only the attribution is new.
// ---------------------------------------------------------------------------

// A refusal whose `step` is an own, non-writable, in-vocabulary DATA property —
// asserted for every case below rather than once, because the step travels
// through `_newError`'s rebuild paths.
function assertLockStep(error, step) {
  assert.equal(error.code, 'CLIENT_CONFIG_LOCK_UNAVAILABLE');
  assert.equal(error.step, step);
  assert.deepEqual(
    Object.getOwnPropertyDescriptor(error, 'step'),
    { value: step, enumerable: true, writable: false, configurable: false },
    'step is an own, non-writable DATA property',
  );
  return true;
}

test('a legacy marker, a wrong-mode mutex, a symlinked .memda and a raw open failure each name their phase', async (t) => {
  // (1) the legacy fixed lock leaf -> lock_legacy_marker.
  const legacy = makeContext('cc-lock-step-legacy-');
  cleanup(t, legacy.root);
  fs.writeFileSync(path.join(legacy.lockDir, 'client-config.lock'), JSON.stringify({ pid: 999999, at: 0 }));
  await assert.rejects(
    withClientConfigLock(() => 'ran', { homeDir: legacy.home, lockDir: legacy.lockDir }),
    (error) => assertLockStep(error, 'lock_legacy_marker'),
  );

  // (2) an existing mutex database at the wrong mode -> lock_mutex_stat (the
  // existing-database admission's metadata contract).
  const wrongMode = makeContext('cc-lock-step-mutex-stat-');
  cleanup(t, wrongMode.root);
  fs.writeFileSync(wrongMode.mutexPath, '', { mode: 0o644 });
  fs.chmodSync(wrongMode.mutexPath, 0o644);
  await assert.rejects(
    withClientConfigLock(() => 'ran', { homeDir: wrongMode.home, lockDir: wrongMode.lockDir }),
    (error) => assertLockStep(error, 'lock_mutex_stat'),
  );

  // (3) a symlinked `.memda` on the DEFAULT lock path -> lock_ancestor: the
  // ancestor walk owns every component of the selected lock path, and it admits
  // a component by `lstatSync`, so it sees the LINK itself. (The link is
  // dangling because the lock dir is canonicalized ONCE by `realpathSync`, which
  // resolves an existing link away before admission; a link whose target is a
  // real directory is therefore admitted as that directory, exactly as before.)
  const symlinked = makeContext('cc-lock-step-ancestor-');
  cleanup(t, symlinked.root);
  fs.rmSync(path.join(symlinked.home, '.memda'), { recursive: true, force: true });
  fs.symlinkSync(path.join(symlinked.root, 'nowhere-memda'), path.join(symlinked.home, '.memda'));
  await assert.rejects(
    withClientConfigLock(() => 'ran', { homeDir: symlinked.home, env: {} }),
    (error) => assertLockStep(error, 'lock_ancestor'),
  );

  // (4) a forced raw open failure: the injected DB-constructor seam throws an
  // EACCES-coded native error while the mutex connection is opened, so the
  // runtime scope converts it AND records its errno class. The raw message is
  // never exported.
  const raw = makeContext('cc-lock-step-runtime-');
  cleanup(t, raw.root);
  class RefusingDatabase {
    constructor() {
      throw Object.assign(new Error('mutex open refused'), { code: 'EACCES' });
    }
  }
  await assert.rejects(
    createClientConfigLock({ loadDatabase: () => RefusingDatabase })(() => 'ran', { homeDir: raw.home, lockDir: raw.lockDir }),
    (error) => {
      assertLockStep(error, 'lock_runtime');
      assert.equal(error.errnoClass, 'EACCES');
      assert.deepEqual(
        Object.getOwnPropertyDescriptor(error, 'errnoClass'),
        { value: 'EACCES', enumerable: true, writable: false, configurable: false },
      );
      assert.equal(String(error.message).includes('mutex open refused'), false, 'the raw message never rides along');
      assert.equal(String(error.stack).includes('mutex open refused'), false, 'nor the raw stack frame text');
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// Item C: LOCATION on the real install path.
//
// `entryEvidence` raises CLIENT_CONFIG_OWNERSHIP_LOST twice with NO file and NO entry
// (mcp-client-config/parts/02-is-supported.js:790 — the emitted own region cannot be proven — and :818 — the
// creation boundary cannot be proven). The installer therefore printed
//   MCP setup failed: client configuration ownership could not be proven; nothing was changed
// with no file and no remedy. The refusal is now re-thrown by the own-entry surfaces carrying the SAME fixed
// location triple the conflict already carries (client + constant entry name + the target's fixed file LABEL),
// with its ORIGINAL code preserved.
//
// Which test covers `_locatedOwnEntryConflict`: NONE existed — `tests/mcp-own-script-transition.test.js` only
// reaches 01-functions, and the ensure/legacy suites never drive the part's own-entry wrappers with a target.
// The two legs below (driving the real part directly, the same way that test reaches 01-functions) are
// therefore the coverage for both wrappers.
// ---------------------------------------------------------------------------

function locatedCall(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return error;
  }
}

test('item C: an unprovable own-entry evidence region is refused WITH its entry and config-file label', () => {
  const target = MCP_TARGETS.find((row) => row.id === 'claude-code-user');
  assert.ok(target, 'the own json target is part of the target vocabulary');
  // `_writeEnsureSnapshot` collects the own entry's evidence rows BEFORE the first effect ("nothing was
  // changed"). This emitted document has no own region at all, so `entryEvidence` refuses
  // CLIENT_CONFIG_OWNERSHIP_LOST — the exact refusal native run 2 surfaced bare.
  const job = {
    kind: 'json',
    logicalPath: 'config.json',
    source: { text: `{"mcpServers":{"other-server":{"command":"x"}}}\n` },
    emitted: `{"mcpServers":{"other-server":{"command":"x"}}}\n`,
    action: 'added',
    ownEdits: [],
    ownPreText: `{"mcpServers":{}}\n`,
    members: [{ target, client: MCP_TARGET_CLIENTS['claude-code-user'], paths: {} }],
  };
  const error = locatedCall(() => functions2._ownershipRecordsForJob(job));
  assert.ok(error, 'the unprovable own region must refuse');
  assert.equal(error.code, 'CLIENT_CONFIG_OWNERSHIP_LOST', 'the ORIGINAL code is preserved, never rewritten');
  assert.equal(error.message, ERROR_MESSAGES.CLIENT_CONFIG_OWNERSHIP_LOST);
  assert.equal(error.client, 'claude-code', 'the refusal names the client token');
  assert.equal(error.entry, CLIENT_CONFIG_ENTRY_NAMES[0], 'and the own entry name');
  assert.equal(error.configFile, '~/.claude.json', 'and the fixed config-file label — never a real path');
  // End to end: the installer composes EXACTLY this one line from the error alone (create-memda's own test
  // pins the literal frame; this leg proves the memda side now supplies every field it needs).
  const line = `MCP setup failed: the "${error.entry}" entry in ${error.configFile} was not written by this install — remove that entry, then re-run the install`;
  assert.match(line, /^MCP setup failed: the "[a-z][a-z0-9-]*" entry in ~\/\.claude\.json was not written by this install — remove that entry, then re-run the install$/);
  assert.equal(line.includes(`the "${CLIENT_CONFIG_ENTRY_NAMES[0]}" entry in ~/.claude.json`), true);
  assert.equal(line.match(/[^\s]*\/[^\s]*/g).every((token) => token === '~/.claude.json'), true, 'no other path rides along');
});

test('item C: the located wrappers relabel only the two located codes, and never the disabledMcpServers row', () => {
  const target = MCP_TARGETS.find((row) => row.id === 'claude-code-user');
  const entryName = CLIENT_CONFIG_ENTRY_NAMES[0];

  // (1) a bare ownership-lost error — the case native run 2 hit — gains the triple, keeping its code.
  const lost = locatedCall(() => functions2._locatedOwnEntryConflict(target, () => {
    throw new ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
  }));
  assert.equal(lost.code, 'CLIENT_CONFIG_OWNERSHIP_LOST');
  assert.equal(lost.client, 'claude-code');
  assert.equal(lost.entry, entryName);
  assert.equal(lost.configFile, '~/.claude.json');
  assert.equal(isClientConfigError(lost), true, 'the relabelled refusal is still a safe owned error');

  // The same wrapper serves the evidence surface.
  const evidence = locatedCall(() => functions2._locatedOwnEntryEvidence(target, () => {
    throw new ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
  }));
  assert.equal(evidence.code, 'CLIENT_CONFIG_OWNERSHIP_LOST');
  assert.equal(evidence.entry, entryName);
  assert.equal(evidence.configFile, '~/.claude.json');

  // (2) the conflict keeps its own code (W2's behaviour is unchanged).
  const conflict = locatedCall(() => functions2._locatedOwnEntryConflict(target, () => {
    throw new ClientConfigError('CLIENT_CONFIG_CONFLICT');
  }));
  assert.equal(conflict.code, 'CLIENT_CONFIG_CONFLICT');
  assert.equal(conflict.configFile, '~/.claude.json');

  // (3) any other code passes through untouched — no location is invented for it.
  const parse = locatedCall(() => functions2._locatedOwnEntryConflict(target, () => {
    throw new ClientConfigError('CLIENT_CONFIG_PARSE_REFUSED', { refusal: 'bom' });
  }));
  assert.equal(parse.code, 'CLIENT_CONFIG_PARSE_REFUSED');
  assert.equal(parse.entry, undefined);
  assert.equal(parse.configFile, undefined);
  // …and a non-owned throw is never re-wrapped either.
  const plain = new Error('boom');
  assert.equal(locatedCall(() => functions2._locatedOwnEntryConflict(target, () => { throw plain; })), plain);

  // (4) an error that ALREADY carries a location is re-thrown as its own object, never re-labelled.
  const already = new ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST', { entry: entryName, configFile: '~/.codex/config.toml' });
  assert.equal(locatedCall(() => functions2._locatedOwnEntryConflict(target, () => { throw already; })), already);

  // (5) the session-plugin / disabledMcpServers row is a DIFFERENT conflict: it is deliberately NOT wrapped,
  // so its refusal still carries no own-entry location (the lead's explicit constraint).
  const pluginJob = {
    kind: 'json',
    logicalPath: 'config.json',
    source: { text: '{"projects":{"p":{}}}\n' },
    emitted: '{"projects":{"p":{}}}\n',
    action: null,
    members: [],
    pluginPreText: '{"projects":{"p":{}}}\n',
    pluginPlan: { insertedByKey: [{ project: 'p', inserted: ['srv'] }], edits: [] },
  };
  const pluginError = locatedCall(() => functions2._ownershipRecordsForJob(pluginJob));
  assert.equal(pluginError.code, 'CLIENT_CONFIG_OWNERSHIP_LOST', 'the plugin region refuses too…');
  assert.equal(pluginError.entry, undefined, '…but is never relabelled as the own entry');
  assert.equal(pluginError.configFile, undefined);
});

// ---------------------------------------------------------------------------
// The client-config lock on win32.
//
// On a native install the client-config lock failed on EVERY acquire, reporting
// only the generic lock-runtime error code. Three win32 gaps sat on the acquire
// path:
//   1. `createClientConfigLock` defaulted `getuid` to `() => process.getuid()` — a function Windows
//      does not have — and the catch turned the TypeError into `lock_runtime`;
//   2. `_admitDirectoryComponent` and `_holdDirectoryGuard` tested uid and mode, which NTFS reports
//      as uid 0 / mode 0o40666 (directories) and 0o100666 (files);
//   3. `_admitAncestors` started its walk at `path.sep`, so on win32 it built the nonsense `\C:`.
// These legs drive the REAL lock with `platform: 'win32'`, a `getuid` seam that THROWS (a uid read is
// then a visible failure rather than a silent zero), an fs seam reporting NTFS-like stats, and a root
// registered exactly as `verifyBootRoots` does it. No Windows host is needed.
// ---------------------------------------------------------------------------
const secureFs = require('@memda/shared/platform/secure-fs.js');

// NTFS-like stats. dev/ino/nlink/size stay exact so the lock's own identity bookkeeping still works;
// uid is 0 and the mode carries the NTFS directory/file bits the native run reported.
function ntfsStat(real, { dir }) {
  return {
    isSymbolicLink: () => real.isSymbolicLink(),
    isDirectory: () => real.isDirectory(),
    isFile: () => real.isFile(),
    dev: 0n,
    ino: BigInt(real.ino),
    nlink: 1n,
    // Node on Windows reports uid/gid 0 on every stat; the capture's revalidate() reads them, so the
    // seam carries them too (a missing uid would throw rather than report the host's own 0).
    uid: 0n,
    gid: 0n,
    mode: BigInt(dir ? 0o40666 : 0o100666),
    size: BigInt(real.size),
  };
}

// The host's own fs with win32 stat semantics: open/close/realpath/mkdir and the sqlite file itself
// are real, so a successful acquire here is a genuine one.
function win32FsOps() {
  const ops = Object.create(fs);
  const wrap = (stat) => ntfsStat(stat, { dir: stat.isDirectory() });
  ops.lstatSync = (target, options) => wrap(fs.lstatSync(target, options));
  ops.statSync = ops.lstatSync;
  ops.fstatSync = (fd, options) => wrap(fs.fstatSync(fd, options));
  return ops;
}

// A POSIX-shaped stat seam whose regular files report a chosen mode (directories keep the real one),
// so a test can drive the post-rename mode check that only runs off win32.
function modeOverrideFsOps(modeForFiles) {
  const ops = Object.create(fs);
  const wrap = (stat) => ({
    isSymbolicLink: () => stat.isSymbolicLink(),
    isDirectory: () => stat.isDirectory(),
    isFile: () => stat.isFile(),
    dev: BigInt(stat.dev),
    ino: BigInt(stat.ino),
    nlink: BigInt(stat.nlink),
    mode: stat.isFile() ? BigInt(modeForFiles) : BigInt(stat.mode),
    size: BigInt(stat.size),
  });
  ops.lstatSync = (target, options) => wrap(fs.lstatSync(target, options));
  ops.statSync = ops.lstatSync;
  ops.fstatSync = (fd, options) => wrap(fs.fstatSync(fd, options));
  return ops;
}

// The `getuid` seam of a win32 process: `process.getuid` is undefined, so calling it is a TypeError.
// The lock must never call it — a call is a visible failure, not a silent 0.
function throwOnGetuid() {
  return () => { throw new TypeError('process.getuid is not a function'); };
}

function win32Context(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(root, 'home');
  const memda = path.join(home, '.memda');
  const lockDir = path.join(memda, 'locks');
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  return { root, home, memda, lockDir, mutexPath: path.join(lockDir, LOCK_DB_FILE_NAME) };
}

// Register both roots the way `verifyBootRoots` does: the data root as 'private', the profile as
// 'profile'. Realpaths are used on both sides so the containment comparison is alias-proof.
function verifyWin32Roots(ctx) {
  const acl = { user: 'S-1-5-21-0-0-0-1001', protected: true, rules: [{ sid: 'S-1-5-21-0-0-0-1001' }, { sid: secureFs.SYSTEM_SID }] };
  const runSync = (file) => (file === 'powershell.exe' ? { stdout: JSON.stringify(acl), stderr: '' } : { stdout: '', stderr: '' });
  secureFs.verifyRootSync(fs.realpathSync.native(ctx.memda), 'private', { platform: 'win32', runSync, env: {} });
  secureFs.verifyRootSync(fs.realpathSync.native(ctx.home), 'profile', { platform: 'win32', runSync, env: {} });
}

test('on win32 an acquire inside a verified root succeeds and runs fn, with no uid read', async (t) => {
  secureFs.resetVerifiedRoots();
  t.after(() => secureFs.resetVerifiedRoots());
  const ctx = win32Context('cc-lock-win32-inside-');
  cleanup(t, ctx.root);
  verifyWin32Roots(ctx);
  // The lock leaf is deliberately ABSENT: the default path must create it (mayCreate) and then admit it
  // through the seam.
  fs.rmSync(ctx.lockDir, { recursive: true, force: true });
  let ran = 0;
  const lock = createClientConfigLock({ platform: 'win32', fsOps: win32FsOps(), getuid: throwOnGetuid() });
  const value = await lock((context) => {
    ran += 1;
    assert.equal(context.homeDir, ctx.home);
    assert.match(context.lockDir, /locks$/);
    return 'win32-ok';
  }, { homeDir: ctx.home, env: {} });
  assert.equal(value, 'win32-ok');
  assert.equal(ran, 1, 'the callback ran exactly once');
  assert.ok(fs.existsSync(ctx.mutexPath), 'the mutex database was created');
});

test('on win32 an acquire outside every verified root refuses with a typed lock error', async (t) => {
  secureFs.resetVerifiedRoots();
  t.after(() => secureFs.resetVerifiedRoots());
  const verified = win32Context('cc-lock-win32-verified-');
  cleanup(t, verified.root);
  verifyWin32Roots(verified);
  // A different home, none of which is under a verified root.
  const outside = win32Context('cc-lock-win32-outside-');
  cleanup(t, outside.root);
  let ran = false;
  await assert.rejects(
    createClientConfigLock({ platform: 'win32', fsOps: win32FsOps(), getuid: throwOnGetuid() })(
      () => { ran = true; },
      { homeDir: outside.home, env: {} },
    ),
    (error) => {
      assert.equal(isClientConfigError(error), true, 'a typed ClientConfigError, never a raw throw');
      assertLockStep(error, 'lock_ancestor');
      return true;
    },
  );
  assert.equal(ran, false, 'the callback never ran');
});

test('on win32 with NO verified root in the process the refusal is still typed', async (t) => {
  // The installer's state today: nothing in that process calls verifyBootRoots, so the seam has no
  // root to check containment against. The refusal must be the same owned, typed error.
  secureFs.resetVerifiedRoots();
  t.after(() => secureFs.resetVerifiedRoots());
  const ctx = win32Context('cc-lock-win32-unverified-');
  cleanup(t, ctx.root);
  let ran = false;
  await assert.rejects(
    createClientConfigLock({ platform: 'win32', fsOps: win32FsOps(), getuid: throwOnGetuid() })(
      () => { ran = true; },
      { homeDir: ctx.home, env: {} },
    ),
    (error) => {
      assert.equal(isClientConfigError(error), true, 'still an owned ClientConfigError');
      assertLockStep(error, 'lock_ancestor');
      return true;
    },
  );
  assert.equal(ran, false, 'the callback never ran');
});

test('POSIX is unchanged — the same default home acquires through the rebuilt walk', async (t) => {
  const ctx = win32Context('cc-lock-posix-');
  cleanup(t, ctx.root);
  // No platform seam, no fs seam, real uid/mode: today's production path, byte for byte.
  fs.rmSync(ctx.memda, { recursive: true, force: true }); // the walk must CREATE `.memda` and `locks`
  let ran = false;
  const value = await withClientConfigLock(() => { ran = true; return 'posix-ok'; }, { homeDir: ctx.home, env: {} });
  assert.equal(value, 'posix-ok');
  assert.equal(ran, true);
  assert.ok(fs.existsSync(ctx.mutexPath), 'the mutex database was created');
});

// ---------------------------------------------------------------------------
// The client-config capture and the replacement
// rename on win32.
//
// On a native install the capture-and-replace path failed with an unknown outcome on
// win32, because libuv's renameSync is MoveFileExW(REPLACE_EXISTING) there, and that
// call fails with a sharing violation while ANY handle on the TARGET is open — even one
// libuv opened itself with FILE_SHARE_DELETE. The capture opens a read-only handle on
// the target at capture time and, before this fix, held it across the rename.
//
// These legs drive the REAL capture with a fake fs seam that opens/closes real FDs but REFUSES a
// rename whose destination still has an open handle — the win32 sharing violation in one line — so
// the fix is proved without a Windows host. The platform is injected exactly as production threads
// it (`platform` from `createClientConfigLock` through the callback context), never read inline.
// ---------------------------------------------------------------------------

// The canonical key for a path whose DIRECTORY already exists: realpath the dir and re-attach the
// leaf, so a host where the temp dir resolves through a symlink compares equal on both sides.
function canonPath(target) {
  const text = String(target);
  try {
    return path.join(fs.realpathSync(path.dirname(text)), path.basename(text));
  } catch {
    return path.resolve(text);
  }
}

// A real-FD fs seam that records open/close/rename. On `platform === 'win32'` a rename whose
// DESTINATION still has an open handle throws the win32 sharing violation (`EPERM`), exactly as
// MoveFileExW(REPLACE_EXISTING) does; `failRename` forces the same `EPERM` regardless of handles and
// `failWrite` makes the scratch write itself fail raw, for the typed-error legs.
function renameProbeFsOps({ platform, failRename = false, failWrite = false } = {}) {
  const ops = Object.create(fs);
  const openPaths = new Map(); // fd -> canonical path
  const events = [];
  ops.openSync = (target, flags, mode) => {
    const fd = fs.openSync(target, flags, mode);
    openPaths.set(fd, canonPath(target));
    events.push({ type: 'open', fd, path: canonPath(target) });
    return fd;
  };
  ops.closeSync = (fd) => {
    const key = openPaths.get(fd);
    openPaths.delete(fd);
    // A close of a descriptor this seam does not hold open is a DOUBLE-CLOSE (or a close of
    // somebody else's fd) — the exact failure the release-before-rename fix must not introduce.
    events.push({ type: key === undefined ? 'close-unopened' : 'close', fd, path: key === undefined ? null : key });
    return fs.closeSync(fd);
  };
  ops.renameSync = (from, to) => {
    const dest = canonPath(to);
    const targetOpen = [...openPaths.values()].includes(dest);
    events.push({ type: 'rename', dest, targetOpen });
    if (failRename || (platform === 'win32' && targetOpen)) {
      const error = new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`);
      error.code = 'EPERM';
      error.errno = -1;
      error.syscall = 'rename';
      throw error;
    }
    return fs.renameSync(from, to);
  };
  if (failWrite) {
    ops.writeSync = () => {
      const error = new Error('EACCES: permission denied, write');
      error.code = 'EACCES';
      error.errno = -13;
      error.syscall = 'write';
      throw error;
    };
  }
  return { ops, events };
}

function capturedConfigDir(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dir = path.join(root, 'cfg');
  fs.mkdirSync(dir, { mode: 0o700 });
  return { root, dir, file: path.join(dir, '.claude.json') };
}

const BEFORE_TEXT = '{"mcpServers":{}}\n';
const AFTER_TEXT = '{"mcpServers":{"memda":{"command":"npx","args":["@memda/mcp"]}}}\n';

test('on win32 the target handle is released before the rename, and the write lands', (t) => {
  const { root, file } = capturedConfigDir('cc-f23-win32-');
  cleanup(t, root);
  fs.writeFileSync(file, BEFORE_TEXT, { mode: 0o600 });

  const probe = renameProbeFsOps({ platform: 'win32' });
  const source = captureClientConfigFile(file, { platform: 'win32', fsOps: probe.ops });
  const result = source.replace(AFTER_TEXT);
  const closed = source.close();

  assert.deepEqual(result, { written: true, applied: true });
  assert.equal(fs.readFileSync(file, 'utf8'), AFTER_TEXT, 'the replacement content is on disk');
  // The rename saw NO open handle on its destination: that is the win32 fix, in full.
  const renameIndex = probe.events.findIndex((event) => event.type === 'rename');
  assert.ok(renameIndex !== -1, 'a rename happened');
  assert.equal(probe.events[renameIndex].targetOpen, false, 'no handle on the target at rename time');
  // The capture's OWN source FD (the first open of the target) was closed BEFORE the rename.
  const target = canonPath(file);
  const sourceOpen = probe.events.find((event) => event.type === 'open' && event.path === target);
  assert.ok(sourceOpen, 'the capture opened the target');
  const sourceCloseIndex = probe.events.findIndex((event) => event.type === 'close' && event.fd === sourceOpen.fd);
  assert.ok(sourceCloseIndex !== -1 && sourceCloseIndex < renameIndex, 'the source handle closed before the rename');
  // close() is clean, and no descriptor was ever closed twice (a double-close would be EBADF here).
  assert.deepEqual(closed, { ok: true, issues: [] });
  assert.deepEqual(
    probe.events.filter((event) => event.type === 'close-unopened'),
    [],
    'no descriptor was closed twice',
  );
  assert.equal(
    probe.events.filter((event) => event.type === 'open').length,
    probe.events.filter((event) => event.type === 'close').length,
    'every opened FD was settled exactly once',
  );
});

test('POSIX is unchanged — the target handle stays open ACROSS the rename', (t) => {
  const { root, file } = capturedConfigDir('cc-f23-posix-');
  cleanup(t, root);
  fs.writeFileSync(file, BEFORE_TEXT, { mode: 0o600 });

  // No platform seam value other than a POSIX one: the handle must be held exactly as before.
  const probe = renameProbeFsOps({ platform: 'linux' });
  const source = captureClientConfigFile(file, { platform: 'linux', fsOps: probe.ops });
  const result = source.replace(AFTER_TEXT);
  const closed = source.close();

  assert.deepEqual(result, { written: true, applied: true });
  assert.equal(fs.readFileSync(file, 'utf8'), AFTER_TEXT);
  const renameIndex = probe.events.findIndex((event) => event.type === 'rename');
  assert.ok(renameIndex !== -1, 'a rename happened');
  assert.equal(probe.events[renameIndex].targetOpen, true, 'POSIX keeps the handle open across the rename');
  const target = canonPath(file);
  const sourceOpen = probe.events.find((event) => event.type === 'open' && event.path === target);
  const sourceCloseIndex = probe.events.findIndex((event) => event.type === 'close' && event.fd === sourceOpen.fd);
  assert.ok(sourceCloseIndex > renameIndex, 'the source handle was settled only after the rename');
  assert.deepEqual(closed, { ok: true, issues: [] });
});

test('the unchanged check still refuses a target modified between capture and replace', (t) => {
  const { root, file } = capturedConfigDir('cc-f23-refuse-');
  cleanup(t, root);
  fs.writeFileSync(file, BEFORE_TEXT, { mode: 0o600 });

  const probe = renameProbeFsOps({ platform: 'win32' });
  const source = captureClientConfigFile(file, { platform: 'win32', fsOps: probe.ops });
  // Someone else rewrites the SAME inode between capture and replace.
  const foreign = '{"mcpServers":{"other":{"command":"other"}}}\n';
  fs.writeFileSync(file, foreign);

  // The release runs AFTER every identity/unchanged check, so the check still fires first.
  assert.throws(() => source.replace(AFTER_TEXT), (error) => {
    assert.equal(isClientConfigError(error), true);
    assert.equal(error.code, 'CLIENT_CONFIG_OWNERSHIP_LOST');
    return true;
  });
  assert.equal(fs.readFileSync(file, 'utf8'), foreign, 'the foreign bytes are untouched');
  assert.equal(probe.events.some((event) => event.type === 'rename'), false, 'no rename was attempted');
  source.close();
});

test('a real rename failure is a typed error carrying the fixed errno class, never raw', (t) => {
  const { root, dir, file } = capturedConfigDir('cc-f23-typed-');
  cleanup(t, root);
  fs.writeFileSync(file, BEFORE_TEXT, { mode: 0o600 });

  const probe = renameProbeFsOps({ platform: 'win32', failRename: true });
  const source = captureClientConfigFile(file, { platform: 'win32', fsOps: probe.ops });

  assert.throws(() => source.replace(AFTER_TEXT), (error) => {
    assert.equal(isClientConfigError(error), true, 'a typed ClientConfigError, never a raw throw');
    assert.equal(error.code, 'CLIENT_CONFIG_UPDATE_FAILED');
    assert.equal(error.message, UPDATE_FAILED_MESSAGE, 'the printed line is the fixed message');
    assert.equal(error.errnoClass, 'EPERM', 'the raw failure class rides the non-printing field');
    assert.deepEqual(
      Object.getOwnPropertyDescriptor(error, 'errnoClass'),
      { value: 'EPERM', enumerable: true, writable: false, configurable: false },
    );
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(error.message, /EPERM|rename|operation not permitted/);
    return true;
  });
  assert.equal(fs.readFileSync(file, 'utf8'), BEFORE_TEXT, 'the target was not replaced');
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.includes('.memda-')),
    [],
    'the scratch leaf was cleaned up',
  );
  source.close();
});

test('any other raw capture failure is typed too, with its fixed errno class', (t) => {
  const { root, dir, file } = capturedConfigDir('cc-f23-typed-write-');
  cleanup(t, root);
  fs.writeFileSync(file, BEFORE_TEXT, { mode: 0o600 });

  // The scratch WRITE fails raw (EACCES) before the rename is ever reached.
  const probe = renameProbeFsOps({ platform: 'linux', failWrite: true });
  const source = captureClientConfigFile(file, { platform: 'linux', fsOps: probe.ops });

  assert.throws(() => source.replace(AFTER_TEXT), (error) => {
    assert.equal(isClientConfigError(error), true, 'a raw write failure never leaves the capture');
    assert.equal(error.code, 'CLIENT_CONFIG_UPDATE_FAILED');
    assert.equal(error.message, UPDATE_FAILED_MESSAGE);
    assert.equal(error.errnoClass, 'EACCES');
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(error.message, /EACCES|permission denied|write/);
    return true;
  });
  assert.equal(fs.readFileSync(file, 'utf8'), BEFORE_TEXT, 'the target was not replaced');
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.includes('.memda-')),
    [],
    'the scratch leaf was cleaned up',
  );
  source.close();
});

// ---------------------------------------------------------------------------
// On win32 the client-config capture reported every CREATE as
// `CLIENT_CONFIG_PARTIAL_APPLY`.
//
// Capturing a non-existent file (the default 0600 new-file mode
// `mcp-gateway-config-file`/`_planCodexTarget` pass) and calling `replace()` threw
// CLIENT_CONFIG_PARTIAL_APPLY from the post-rename mode check, even though the file WAS
// written. Cause:
// libuv reports `S_IFREG|0o666` for any writable NTFS file and chmod on Windows can only CLEAR the
// write bit, so the observed bits can never equal a POSIX intended mode (0600/0644). The post-rename
// check is a POSIX owner-only proof; on win32 that proof belongs to the platform seam (`assertPrivate`,
// and the comparison must not run there. POSIX keeps it byte for byte.
// ---------------------------------------------------------------------------

test('on win32 a CREATE through the capture succeeds and reports success', (t) => {
  const { root, dir, file } = capturedConfigDir('cc-f31-win32-create-');
  cleanup(t, root);
  assert.equal(fs.existsSync(file), false, 'the target must be ABSENT (the CREATE path)');

  const source = captureClientConfigFile(file, { platform: 'win32', fsOps: win32FsOps(), allowMissing: true });
  const result = source.replace(AFTER_TEXT);
  const closed = source.close();

  assert.deepEqual(result, { written: true, applied: true }, 'the CREATE is reported as success');
  assert.equal(source.applied, true);
  assert.equal(source.appliedUnknown, false, 'a clean CREATE is never an unknown outcome');
  assert.equal(fs.readFileSync(file, 'utf8'), AFTER_TEXT, 'the bytes are on disk');
  assert.deepEqual(closed, { ok: true, issues: [] });
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.includes('.memda-')),
    [],
    'no scratch leaf is left behind',
  );
});

test('a CREATE through the REAL lock on win32 succeeds and reports success', async (t) => {
  secureFs.resetVerifiedRoots();
  t.after(() => secureFs.resetVerifiedRoots());
  const ctx = win32Context('cc-f31-lock-create-');
  cleanup(t, ctx.root);
  verifyWin32Roots(ctx);
  const configPath = path.join(ctx.memda, 'mcp-gateway.json'); // deliberately ABSENT: the CREATE path
  assert.equal(fs.existsSync(configPath), false, 'the target must not exist yet');
  let replaced = null;

  const resolved = await createClientConfigLock({ platform: 'win32', fsOps: win32FsOps(), getuid: throwOnGetuid() })(
    (context) => {
      // The lock THREADS its platform through the callback context, so the capture inherits 'win32'
      // exactly as production does (`memda mcp-gateway enable` -> this lock -> this capture).
      const source = captureClientConfigFile(configPath, { mutexContext: context, allowMissing: true });
      replaced = source.replace(AFTER_TEXT);
      const closed = source.close();
      assert.deepEqual(closed, { ok: true, issues: [] });
      return 'created';
    },
    { homeDir: ctx.home, env: {} },
  );

  assert.equal(resolved, 'created', 'the callback value is returned: no PARTIAL_APPLY, no cleanup error');
  assert.deepEqual(replaced, { written: true, applied: true });
  assert.equal(fs.readFileSync(configPath, 'utf8'), AFTER_TEXT, 'the created config is on disk');
});

test('on win32 an EXISTING-file update still works', (t) => {
  const { root, file } = capturedConfigDir('cc-f31-win32-update-');
  cleanup(t, root);
  fs.writeFileSync(file, BEFORE_TEXT, { mode: 0o600 });

  const source = captureClientConfigFile(file, { platform: 'win32', fsOps: win32FsOps() });
  const result = source.replace(AFTER_TEXT);
  const closed = source.close();

  assert.deepEqual(result, { written: true, applied: true });
  assert.equal(source.appliedUnknown, false);
  assert.equal(fs.readFileSync(file, 'utf8'), AFTER_TEXT);
  assert.deepEqual(closed, { ok: true, issues: [] });
});

test('POSIX still refuses when the mode read back differs from the intended one', (t) => {
  const { root, file } = capturedConfigDir('cc-f31-posix-mismatch-');
  cleanup(t, root);

  // A POSIX fs seam whose file stats report a mode that never equals the 0600 CREATE mode, so the
  // post-rename check that exists only for POSIX still fires — today's behaviour, byte for byte.
  const source = captureClientConfigFile(file, { platform: 'linux', fsOps: modeOverrideFsOps(0o644), allowMissing: true });
  assert.throws(() => source.replace(AFTER_TEXT), (error) => {
    assert.equal(isClientConfigError(error), true, 'a typed ClientConfigError, never a raw throw');
    assert.equal(error.code, 'CLIENT_CONFIG_PARTIAL_APPLY');
    return true;
  });
  assert.equal(source.appliedUnknown, true, 'the mode mismatch is an unknown outcome on POSIX');
  source.close();
});

// ---------------------------------------------------------------------------
// The `memda mcp-gateway` CLI is a THIRD process that takes the
// client-config lock (`enableGateway` / `disableGateway` -> shared `withClientConfigLock`). On win32
// that acquire is refused with `ROOTS_UNVERIFIED` until the process registers its roots, exactly as
// `packages/agent/server.js:20`, `packages/ctm/server.js:17` and `packages/installer/bin/mcp-inject.js`
// (`verifyMcpBootRoots`) do. The CLI now registers them, through the lock's own home resolver, before
// its first acquire. These legs drive the CLI's own exported registration with a win32 seam and then
// perform a REAL acquire inside the root it registered -- no Windows host is needed.
// ---------------------------------------------------------------------------

// The ACL document the seam's powershell read returns: the user's SID, protected from inheritance,
// with SYSTEM alongside -- what verifyBootRoots admits as a private root.
const GATEWAY_BOOT_ACL = {
  user: 'S-1-5-21-0-0-0-1001',
  protected: true,
  rules: [{ sid: 'S-1-5-21-0-0-0-1001' }, { sid: secureFs.SYSTEM_SID }],
};
const bootRunSync = (file) => (
  file === 'powershell.exe' ? { stdout: JSON.stringify(GATEWAY_BOOT_ACL), stderr: '' } : { stdout: '', stderr: '' }
);

test('the mcp-gateway CLI registers win32 boot roots, and an acquire inside them succeeds', async (t) => {
  secureFs.resetVerifiedRoots();
  t.after(() => secureFs.resetVerifiedRoots());
  const ctx = win32Context('cc-lock-gateway-cli-');
  cleanup(t, ctx.root);

  const cli = require('../bin/memda-mcp-gateway');
  const result = cli.verifyGatewayCliBootRoots({ homeDir: ctx.home, platform: 'win32', runSync: bootRunSync, fs });
  assert.equal(result.ok, true, 'the CLI registration succeeded');
  const roots = secureFs.listVerifiedRoots();
  assert.equal(roots.length, 2, `expected the data root and the profile root, got ${JSON.stringify(roots)}`);
  assert.equal(roots.some((entry) => entry.startsWith('private:')), true, 'the .memda data root is a private root');
  assert.equal(roots.some((entry) => entry.startsWith('profile:')), true, 'the profile home is a profile root');

  // The lock leaf is deliberately ABSENT: the acquire must create and admit it, exactly as the CLI's
  // first real acquire does.
  fs.rmSync(ctx.lockDir, { recursive: true, force: true });
  let ran = 0;
  const value = await createClientConfigLock({ platform: 'win32', fsOps: win32FsOps(), getuid: throwOnGetuid() })(
    (context) => { ran += 1; assert.equal(context.homeDir, ctx.home); return 'gateway-ok'; },
    { homeDir: ctx.home, env: {} },
  );
  assert.equal(value, 'gateway-ok');
  assert.equal(ran, 1, 'the CLI-registered root admitted the acquire');
  assert.ok(fs.existsSync(ctx.mutexPath), 'the mutex database was created');
});

test('the mcp-gateway CLI registers the roots before it calls enableGateway/disableGateway', () => {
  const cliSource = fs.readFileSync(require.resolve('../bin/memda-mcp-gateway'), 'utf8');
  for (const [fn, lockCall] of [['runEnable', 'enableGateway('], ['runDisable', 'disableGateway(']]) {
    const start = cliSource.indexOf(`async function ${fn}(`);
    assert.ok(start > -1, `${fn} exists`);
    const end = cliSource.indexOf('\n}', start);
    const body = cliSource.slice(start, end);
    const registered = body.indexOf('verifyGatewayCliBootRoots(');
    const locked = body.indexOf(lockCall);
    assert.ok(registered > -1, `${fn} registers the boot roots`);
    assert.ok(locked > -1, `${fn} calls ${lockCall}`);
    assert.ok(registered < locked, `${fn}: the registration precedes the lock-taking call`);
  }
});

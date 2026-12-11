'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// require(path.resolve(__dirname, '../lib/server-config.js')) below used a
// variable, invisible to the static require graph -- inlined literal calls
// resolve to the exact same file; require.cache[modulePath] (cache eviction,
// not a require call) still keys off the same resolved absolute path.
const modulePath = path.resolve(__dirname, '../lib/server-config.js');

function loadWithHost(host) {
  const prev = process.env.CTM_HOST;
  process.env.CTM_HOST = host;
  delete require.cache[modulePath];
  try {
    const config = require(path.resolve(__dirname, '../lib/server-config.js'));
    return { host: config.HOST, bindPolicy: config.BIND_POLICY };
  } finally {
    if (prev === undefined) delete process.env.CTM_HOST;
    else process.env.CTM_HOST = prev;
    delete require.cache[modulePath];
  }
}

test('server config refuses wildcard CTM_HOST and falls back to loopback', () => {
  const wildcard = loadWithHost('0.0.0.0');
  assert.equal(wildcard.host, '127.0.0.1');
  assert.equal(wildcard.bindPolicy.requested, '0.0.0.0');
  assert.equal(wildcard.bindPolicy.effective, '127.0.0.1');
  assert.equal(wildcard.bindPolicy.rejectedReason, 'wildcard_host_not_allowed');
  assert.equal(loadWithHost('::').host, '127.0.0.1');
});

test('server config accepts specific Tailscale CTM_HOST', () => {
  const config = loadWithHost('100.64.0.1');
  assert.equal(config.host, '100.64.0.1');
  assert.equal(config.bindPolicy.accepted, true);
  assert.equal(config.bindPolicy.recommendedExposure, 'direct-tailscale-bind');
});

// The config seam's boot-time-seeded raw
// env accessors and its override()/get()/getOverrides() write path.
test('RAW_ENV_NAMES accessors reflect process.env AT REQUIRE TIME (the ONE boot-time read)', () => {
  const prev = process.env.HOME;
  process.env.HOME = '/tmp/config-seam-test-home';
  delete require.cache[modulePath];
  try {
    const config = require(path.resolve(__dirname, '../lib/server-config.js'));
    assert.equal(config.HOME, '/tmp/config-seam-test-home');
    assert.ok(config.RAW_ENV_NAMES.includes('HOME'));
    // Mutating process.env AFTER require does NOT change the seeded value —
    // that is the point of a boot-time seam (only override() changes it).
    process.env.HOME = '/tmp/should-not-be-observed';
    assert.equal(config.HOME, '/tmp/config-seam-test-home');
  } finally {
    if (prev === undefined) delete process.env.HOME;
    else process.env.HOME = prev;
    delete require.cache[modulePath];
  }
});

test('override(name, value, reason) updates the seam AND process.env, and is audited via getOverrides()', () => {
  delete require.cache[modulePath];
  const config = require(path.resolve(__dirname, '../lib/server-config.js'));
  const before = config.getOverrides().length;
  config.override('MEMDA_CODING_USE_CLI', 'true', 'unit test');
  assert.equal(config.MEMDA_CODING_USE_CLI, 'true');
  assert.equal(process.env.MEMDA_CODING_USE_CLI, 'true');
  const overrides = config.getOverrides();
  assert.equal(overrides.length, before + 1);
  assert.equal(overrides[overrides.length - 1].name, 'MEMDA_CODING_USE_CLI');
  assert.equal(overrides[overrides.length - 1].reason, 'unit test');
  delete process.env.MEMDA_CODING_USE_CLI;
});

test('override() requires a reason and a known-shape name', () => {
  delete require.cache[modulePath];
  const config = require(path.resolve(__dirname, '../lib/server-config.js'));
  assert.throws(() => config.override('MEMDA_CODING_USE_CLI', 'x'), /reason is required/);
  assert.throws(() => config.override('', 'x', 'reason'), /name must be a non-empty string/);
});

test('get(name) reads the seam for a RAW_ENV_NAMES member and falls back to process.env otherwise', () => {
  delete require.cache[modulePath];
  const config = require(path.resolve(__dirname, '../lib/server-config.js'));
  assert.equal(config.get('HOME'), config.HOME);
  const prev = process.env.CTM_NOT_IN_RAW_ENV_NAMES_XYZ;
  process.env.CTM_NOT_IN_RAW_ENV_NAMES_XYZ = 'fallback-value';
  assert.equal(config.get('CTM_NOT_IN_RAW_ENV_NAMES_XYZ'), 'fallback-value');
  if (prev === undefined) delete process.env.CTM_NOT_IN_RAW_ENV_NAMES_XYZ;
  else process.env.CTM_NOT_IN_RAW_ENV_NAMES_XYZ = prev;
});

// lib/memda-port.js: the agent port may never be CTM's own port. If it is, every CTM -> agent request
// lands on CTM itself, whose agent routes call the same port again, so a single process can pile up
// loopback sockets within seconds of boot.
test('agentPortFor refuses CTM\'s own port (once-reported), and passes every other value through', () => {
  const { agentPortFor } = require('../lib/memda-port');
  const warnings = [];
  const warn = (msg) => warnings.push(msg);
  assert.equal(agentPortFor(7591, 7590, { warn }), 7591, 'a distinct agent port is kept');
  assert.equal(agentPortFor(3457, 3456, { warn }), 3457);
  assert.equal(warnings.length, 0, 'nothing is reported for a valid pair');
  assert.equal(agentPortFor(7590, 7590, { warn }), 7591, 'the self port becomes CTM_PORT + 1');
  assert.equal(agentPortFor(7590, 7590, { warn }), 7591);
  assert.equal(warnings.length <= 1, true, 'the refusal is reported at most once per process');
  assert.equal(agentPortFor(Number.NaN, 7590, { warn }), Number.NaN, 'a non-port is left to the caller');
});

function withEnv(vars, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(vars)) { prev[k] = process.env[k]; process.env[k] = v; }
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

test('server-config and memda-client never resolve the agent port to CTM\'s own port', () => {
  withEnv({ CTM_PORT: '7590', MEMDA_PORT: '7590' }, () => {
    delete require.cache[modulePath];
    try {
      assert.equal(require(path.resolve(__dirname, '../lib/server-config.js')).MEMDA_PORT, 7591);
    } finally { delete require.cache[modulePath]; }
    assert.equal(require('../lib/memda-client.js').getPort(), 7591);
  });
  withEnv({ CTM_PORT: '7590', MEMDA_PORT: '7595' }, () => {
    delete require.cache[modulePath];
    try {
      assert.equal(require(path.resolve(__dirname, '../lib/server-config.js')).MEMDA_PORT, 7595);
    } finally { delete require.cache[modulePath]; }
    assert.equal(require('../lib/memda-client.js').getPort(), 7595);
  });
});

// persistEffectiveMemdaToken keeps config.json's
// `memdaToken` equal to the runtime bearer hand-out, so a consumer CTM did not start (the
// Memda stdio proxy for an out-of-CTM session) reads the same token the live instance
// accepts. Every case loads the module FRESH with CTM_DATA_DIR patched to this suite's temp
// dir (set in before(), restored in after(), never at module top level); nothing here reads,
// writes or deletes ~/.memda. Tokens are invented.
test.describe('persistEffectiveMemdaToken', () => {
  let tempDir;
  let savedDataDir;
  const configFile = () => path.join(tempDir, 'config.json');
  const loadFresh = () => {
    delete require.cache[modulePath];
    return require(path.resolve(__dirname, '../lib/server-config.js'));
  };

  test.before(() => {
    savedDataDir = process.env.CTM_DATA_DIR;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-config-test-'));
    process.env.CTM_DATA_DIR = tempDir;
  });

  test.after(() => {
    if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = savedDataDir;
    delete require.cache[modulePath];
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('an env token different from config.memdaToken is written 0600 with other keys preserved', () => {
    const config = loadFresh();
    assert.equal(config.CONFIG_FILE, configFile(), 'the module resolves CONFIG_FILE under CTM_DATA_DIR');
    fs.writeFileSync(configFile(), JSON.stringify({ token: 'ctm-token-keep', memdaToken: 'stale-memda-token', nested: { a: 1 } }, null, 2));
    fs.chmodSync(configFile(), 0o600);

    const result = config.persistEffectiveMemdaToken('fresh-env-memda-token');

    assert.deepEqual(result, { written: true });
    const onDisk = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    assert.equal(onDisk.memdaToken, 'fresh-env-memda-token');
    assert.equal(onDisk.token, 'ctm-token-keep', 'unrelated config keys survive the rewrite');
    assert.deepEqual(onDisk.nested, { a: 1 });
    assert.equal(fs.statSync(configFile()).mode & 0o777, 0o600);
  });

  test('an equal token never rewrites the file (bytes and mtime unchanged)', () => {
    const config = loadFresh();
    fs.writeFileSync(configFile(), JSON.stringify({ token: 'ctm-token-keep', memdaToken: 'same-token' }, null, 2));
    fs.chmodSync(configFile(), 0o600);
    const stamp = new Date(Date.now() - 60000);
    fs.utimesSync(configFile(), stamp, stamp);
    const bytesBefore = fs.readFileSync(configFile());
    const mtimeBefore = fs.statSync(configFile()).mtimeMs;

    assert.deepEqual(config.persistEffectiveMemdaToken('same-token'), { written: false });

    assert.deepEqual(fs.readFileSync(configFile()), bytesBefore);
    assert.equal(fs.statSync(configFile()).mtimeMs, mtimeBefore);
  });

  test('an empty token never rewrites the file (bytes and mtime unchanged)', () => {
    const config = loadFresh();
    fs.writeFileSync(configFile(), JSON.stringify({ token: 'ctm-token-keep', memdaToken: 'same-token' }, null, 2));
    fs.chmodSync(configFile(), 0o600);
    const stamp = new Date(Date.now() - 60000);
    fs.utimesSync(configFile(), stamp, stamp);
    const bytesBefore = fs.readFileSync(configFile());
    const mtimeBefore = fs.statSync(configFile()).mtimeMs;

    assert.deepEqual(config.persistEffectiveMemdaToken(''), { written: false });

    assert.deepEqual(fs.readFileSync(configFile()), bytesBefore);
    assert.equal(fs.statSync(configFile()).mtimeMs, mtimeBefore);
  });

  test('a write failure logs once (path, never the token) and returns {written:false} without throwing', () => {
    const config = loadFresh();
    fs.writeFileSync(configFile(), JSON.stringify({ token: 'ctm-token-keep', memdaToken: 'stale-memda-token' }, null, 2));
    // A read-only config FILE (not just the dir): truncating an existing file needs write
    // permission on the file itself, so this is the write that fails with EACCES.
    fs.chmodSync(configFile(), 0o400);
    const secret = 'do-not-log-me-env-memda-token';

    const logged = [];
    const realConsoleError = console.error;
    console.error = (...args) => { logged.push(args.map(String).join(' ')); };
    let result;
    try {
      result = config.persistEffectiveMemdaToken(secret);
    } finally {
      console.error = realConsoleError;
      fs.chmodSync(configFile(), 0o600);
    }

    assert.deepEqual(result, { written: false });
    const persistLines = logged.filter((line) => line.includes(config.CONFIG_FILE) && line.includes('Failed to persist memdaToken'));
    assert.equal(persistLines.length, 1, `expected exactly one persist-failure line, got: ${JSON.stringify(logged)}`);
    assert.equal(logged.some((line) => line.includes(secret)), false, 'the token value must never be logged');
    assert.equal(JSON.parse(fs.readFileSync(configFile(), 'utf8')).memdaToken, 'stale-memda-token', 'the file is left untouched');
  });
});

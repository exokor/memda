'use strict';

// When the stdio proxy's env has no MEMDA_API_TOKEN, it may read the runtime bearer from the same
// 0600 config.json the server writes -- but only from a regular file (not a symlink), owned by this
// uid, with no group/other bits, and only toward a loopback daemon. This file pins every rule.
// Every token file lives in a fresh temp dir (fs.mkdtempSync), set through
// MEMDA_DATA_DIR inside a test and restored after; env is never touched at module top level.
//
// The "file never opened" cases spy on the shared node:fs singleton, which is exactly the object
// worker-mcp-routing requires lazily on the default (uninjected) path.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const routing = require('../llm/worker-mcp-routing');
const { readLocalBearerFile, callerBearerHeader, callerBearerStatus, proxyCallerDoorResponse, PROXY_NEXT_STEPS, proxyNextStep } = routing;

// An invented fixture value (assembled at runtime so no literal looks like a credential).
const FIXTURE_BEARER = ['fixture', 'bearer', 'value', '3f9a'].join('-');
const DATA_ENV = ['MEMDA_DATA_DIR', 'CTM_DATA_DIR', 'MEMDA_API_TOKEN'];

function withDataEnv(vars, fn) {
  const saved = {};
  for (const key of DATA_ENV) { saved[key] = process.env[key]; delete process.env[key]; }
  for (const [key, value] of Object.entries(vars)) process.env[key] = value;
  try {
    return fn();
  } finally {
    for (const key of DATA_ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

// A fresh data dir; `write` receives its path and is expected to create config.json (or not).
function tempDataDir(write) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-bearer-'));
  if (write) write(dir);
  return dir;
}

function writeTokenFile(dir, { token = FIXTURE_BEARER, mode = 0o600, raw = null } = {}) {
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, raw !== null ? raw : JSON.stringify({ token: 'other', memdaToken: token }));
  fs.chmodSync(file, mode);
  return file;
}

// Spy on the shared node:fs singleton the default path requires.
function spySharedFs() {
  const calls = [];
  const orig = { lstatSync: fs.lstatSync, readFileSync: fs.readFileSync };
  fs.lstatSync = (...a) => { calls.push(['lstatSync', String(a[0])]); return orig.lstatSync(...a); };
  fs.readFileSync = (...a) => { calls.push(['readFileSync', String(a[0])]); return orig.readFileSync(...a); };
  return {
    calls,
    openedConfigJson: () => calls.some(([, p]) => p.endsWith(`${path.sep}config.json`)),
    restore() { fs.lstatSync = orig.lstatSync; fs.readFileSync = orig.readFileSync; },
  };
}

test('an env token answers the header and the file is never opened', () => {
  const dir = tempDataDir((d) => writeTokenFile(d));
  withDataEnv({ MEMDA_API_TOKEN: 'env-token', MEMDA_DATA_DIR: dir }, () => {
    const spy = spySharedFs();
    try {
      assert.deepEqual(callerBearerHeader('127.0.0.1'), { Authorization: 'Bearer env-token' });
      assert.equal(spy.openedConfigJson(), false, 'env answered, so config.json was never opened');
      const status = callerBearerStatus('127.0.0.1');
      assert.equal(status.caller_bearer, 'present');
      assert.equal(status.caller_bearer_source, 'env');
    } finally {
      spy.restore();
    }
  });
});

test('env empty, a 0600 file owned by this uid answers; caller_bearer_source is "file"', () => {
  const dir = tempDataDir((d) => writeTokenFile(d));
  withDataEnv({ MEMDA_DATA_DIR: dir }, () => {
    assert.deepEqual(callerBearerHeader('127.0.0.1'), { Authorization: `Bearer ${FIXTURE_BEARER}` });
    const status = callerBearerStatus('127.0.0.1');
    assert.equal(status.caller_bearer, 'present');
    assert.equal(status.caller_bearer_source, 'file');
  });
});

test('a 0644 file, a foreign uid, or a symlink is refused as token_file_insecure', () => {
  // 0644: group/other bits present.
  const loose = tempDataDir((d) => writeTokenFile(d, { mode: 0o644 }));
  withDataEnv({ MEMDA_DATA_DIR: loose }, () => {
    assert.deepEqual(callerBearerHeader('127.0.0.1'), {});
    assert.equal(callerBearerStatus('127.0.0.1').caller_bearer_source, 'none');
    assert.equal(refusal('127.0.0.1').error.data.cause, 'token_file_insecure');
  });
  // A symlink to an otherwise-private file is not a regular file.
  const linked = tempDataDir((d) => {
    const real = path.join(d, 'real.json');
    fs.writeFileSync(real, JSON.stringify({ memdaToken: FIXTURE_BEARER }));
    fs.chmodSync(real, 0o600);
    fs.symlinkSync(real, path.join(d, 'config.json'));
  });
  withDataEnv({ MEMDA_DATA_DIR: linked }, () => {
    assert.deepEqual(callerBearerHeader('127.0.0.1'), {});
    assert.equal(refusal('127.0.0.1').error.data.cause, 'token_file_insecure');
  });
  // A foreign uid: inject it (the file is owned by this process's uid).
  const owned = tempDataDir((d) => writeTokenFile(d));
  assert.deepEqual(readLocalBearerFile({ dataDir: owned, fsMod: fs, uid: (process.getuid ? process.getuid() : 0) + 1 }),
    { token: '', source: 'none', cause: 'token_file_insecure' });
});

test('an absent file, or a file without memdaToken, is token_file_missing', () => {
  const empty = tempDataDir();
  withDataEnv({ MEMDA_DATA_DIR: empty }, () => {
    assert.deepEqual(callerBearerHeader('127.0.0.1'), {});
    assert.equal(refusal('127.0.0.1').error.data.cause, 'token_file_missing');
  });
  const noToken = tempDataDir((d) => writeTokenFile(d, { raw: JSON.stringify({ token: 'x' }) }));
  withDataEnv({ MEMDA_DATA_DIR: noToken }, () => {
    assert.deepEqual(readLocalBearerFile(), { token: '', source: 'none', cause: 'token_file_missing' });
    assert.equal(refusal('127.0.0.1').error.data.cause, 'token_file_missing');
  });
});

test('a non-loopback daemon host never reads the file and keeps non_loopback_daemon', () => {
  const dir = tempDataDir((d) => writeTokenFile(d));
  withDataEnv({ MEMDA_DATA_DIR: dir }, () => {
    const spy = spySharedFs();
    try {
      assert.deepEqual(callerBearerHeader('10.0.0.5'), {});
      assert.deepEqual(callerBearerHeader('box.lan'), {});
      assert.equal(spy.openedConfigJson(), false, 'the token never leaves this machine');
      const out = refusal('10.0.0.5');
      assert.equal(out.error.data.cause, 'non_loopback_daemon');
      assert.equal(spy.openedConfigJson(), false);
      assert.equal(callerBearerStatus('10.0.0.5').caller_bearer_source, 'none');
    } finally {
      spy.restore();
    }
  });
});

test('the token value never appears in the refusal body or callerBearerStatus output', () => {
  const dir = tempDataDir((d) => writeTokenFile(d));
  withDataEnv({ MEMDA_DATA_DIR: dir }, () => {
    const statusJson = JSON.stringify(callerBearerStatus('127.0.0.1'));
    assert.equal(statusJson.includes(FIXTURE_BEARER), false);
    assert.deepEqual(Object.keys(callerBearerStatus('127.0.0.1')).sort(), ['caller_bearer', 'caller_bearer_source', 'caller_id_source']);
  });
  // Even a refusal (no usable file) must not echo a value.
  const bad = tempDataDir((d) => writeTokenFile(d, { mode: 0o644 }));
  withDataEnv({ MEMDA_DATA_DIR: bad }, () => {
    const body = JSON.stringify(refusal('127.0.0.1'));
    assert.equal(body.includes(FIXTURE_BEARER), false);
    assert.equal(body.includes('Bearer'), false);
  });
});

test('the two new PROXY_NEXT_STEPS carry the verbatim text and resolve <data dir> at runtime', () => {
  assert.ok(PROXY_NEXT_STEPS.token_file_missing.startsWith('No Memda runtime token was found for this session: MEMDA_API_TOKEN is unset and <data dir>/config.json has no memdaToken.'));
  assert.ok(PROXY_NEXT_STEPS.token_file_insecure.includes('Run: chmod 600 <data dir>/config.json'));
  const dir = tempDataDir();
  withDataEnv({ MEMDA_DATA_DIR: dir }, () => {
    assert.equal(proxyNextStep('token_file_missing').includes('<data dir>'), false);
    assert.ok(proxyNextStep('token_file_missing').includes(`${dir}/config.json`));
    assert.ok(proxyNextStep('token_file_insecure').includes(`chmod 600 ${dir}/config.json`));
  });
  // Existing entries carry no placeholder and pass through unchanged.
  assert.equal(proxyNextStep('non_loopback_daemon'), PROXY_NEXT_STEPS.non_loopback_daemon);
});

test('the exported reader is fully injectable (a fake fs proves the shape without touching disk)', () => {
  const stat = { isFile: () => true, uid: 501, mode: 0o600 };
  const fakeFs = { lstatSync: () => stat, readFileSync: () => JSON.stringify({ memdaToken: 'injected-token' }) };
  assert.deepEqual(readLocalBearerFile({ dataDir: '/nope', fsMod: fakeFs, uid: 501 }), { token: 'injected-token', source: 'file' });
  const wrongUid = { lstatSync: () => stat, readFileSync: () => '{}' };
  assert.equal(readLocalBearerFile({ dataDir: '/nope', fsMod: wrongUid, uid: 502 }).cause, 'token_file_insecure');
});

// One tools/call through the real proxy door with no Authorization header: the exact object the
// proxy composes for a caller-context tool it could not authenticate.
function refusal(hostname) {
  const msg = { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memda_delegate_implementation', arguments: {} } };
  const out = proxyCallerDoorResponse(msg, {}, hostname);
  assert.ok(out, `expected a refusal for ${hostname}`);
  assert.equal(out.response.error.code, -32001);
  assert.equal(out.response.error.message, 'caller_unauthenticated');
  return out.response;
}

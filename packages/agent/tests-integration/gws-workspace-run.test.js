'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { EventEmitter } = require('node:events');

const setupPath = require.resolve('../skills/_bundled/gws-workspace/setup');
const runPath = require.resolve('../skills/_bundled/gws-workspace/run');

function withFakeSetup(fn) {
  return async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gws-run-test-'));
    const originalSetupCache = require.cache[setupPath];
    const originalRunCache = require.cache[runPath];
    try {
      await fn(tmp);
    } finally {
      if (originalSetupCache) require.cache[setupPath] = originalSetupCache;
      else delete require.cache[setupPath];
      if (originalRunCache) require.cache[runPath] = originalRunCache;
      else delete require.cache[runPath];
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
}

function loadRunWithSetup(fakeSetup) {
  delete require.cache[runPath];
  require.cache[setupPath] = {
    id: setupPath,
    filename: setupPath,
    loaded: true,
    exports: fakeSetup,
  };
  return require('../skills/_bundled/gws-workspace/run');
}

// The sync job reaches Google over HTTPS with the account token; there is no
// `gws` binary. Any stub here is an https.request double, never an execFileSync fake.
function withHttpsStub(payload, fn) {
  const original = https.request;
  const requests = [];
  https.request = (url, opts, cb) => {
    const req = new EventEmitter();
    const chunks = [];
    req.setTimeout = () => req;
    req.write = (chunk) => { chunks.push(Buffer.from(chunk)); return true; };
    req.destroy = (err) => { if (err) process.nextTick(() => req.emit('error', err)); return req; };
    req.end = (chunk) => {
      if (chunk) chunks.push(Buffer.from(chunk));
      process.nextTick(() => {
        const parsed = new URL(String(url));
        requests.push({
          method: opts.method || 'GET',
          url: parsed.toString(),
          pathname: parsed.pathname,
          searchParams: parsed.searchParams,
          headers: opts.headers || {},
          body: Buffer.concat(chunks).toString('utf8'),
        });
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = { 'content-type': 'application/json' };
        cb(res);
        res.emit('data', Buffer.from(JSON.stringify(payload)));
        res.emit('end');
      });
    };
    return req;
  };
  return Promise.resolve()
    .then(fn)
    .finally(() => { https.request = original; })
    .then(() => requests);
}

test('rest runner sends the account token over HTTPS and parses the JSON response', withFakeSetup(async () => {
  const run = loadRunWithSetup({});

  const requests = await withHttpsStub({ ok: true }, () => run._internal.makeRestRunner('access-token-from-account-file')({
    url: 'https://www.googleapis.com/calendar/v3/users/me/calendarList',
  }).then(result => {
    assert.deepStrictEqual(result, { ok: true });
  }));

  assert.strictEqual(requests.length, 1);
  assert.strictEqual(requests[0].url, 'https://www.googleapis.com/calendar/v3/users/me/calendarList');
  assert.strictEqual(requests[0].headers.Authorization, 'Bearer access-token-from-account-file');
}));

test('rest runner reports a failed request as { error } instead of throwing', withFakeSetup(async () => {
  const run = loadRunWithSetup({});
  const original = https.request;
  https.request = (url, opts, cb) => {
    const req = new EventEmitter();
    req.setTimeout = () => req;
    req.write = () => true;
    req.destroy = (err) => { if (err) process.nextTick(() => req.emit('error', err)); return req; };
    req.end = () => {
      process.nextTick(() => {
        const res = new EventEmitter();
        res.statusCode = 500;
        res.headers = { 'content-type': 'application/json' };
        cb(res);
        res.emit('data', Buffer.from(JSON.stringify({ error: { message: 'boom' } })));
        res.emit('end');
      });
    };
    return req;
  };
  try {
    const result = await run._internal.makeRestRunner('token')({ url: 'https://www.googleapis.com/calendar/v3/users/me/calendarList' });
    assert.strictEqual(result.error.message, 'Google Workspace API 500: boom');
  } finally {
    https.request = original;
  }
}));

test('syncAccount skips gws commands when credentials need reauth', withFakeSetup(async () => {
  const run = loadRunWithSetup({
    getCredentials: async () => null,
  });

  const result = await run._internal.syncAccount({}, { getCredentials: async () => null }, 'person@example.com');

  assert.strictEqual(result, null);
}));

test('single-account sync resolves the account-owned gws profile', withFakeSetup(async () => {
  const run = loadRunWithSetup({});

  const profileId = run._internal.resolveAccountProfileId({
    listAccounts: () => [
      { email: 'person@example.com', profileId: 'system' },
      { email: 'person@work.example.com', profileId: 'helper-acme' },
    ],
  }, 'person@work.example.com');

  assert.strictEqual(profileId, 'helper-acme');
}));

'use strict';

// The Setup UI's iMessage Messages row is fed by GET /api/memda/gws/accounts's
// new macosNative.messages field, and PUT /api/memda/config validates/persists
// body.adapters.imessage. Exercises the two http/*.js handlers directly (no
// live server, no real chat.db -- the GET test injects a fake
// `imessageCapabilitiesOverride` instead of calling the real
// getLiveCapabilities()/chat-db-reader path; the PUT test injects a fake
// in-memory `fsp` instead of touching the real memda-config.json).

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const { handleGwsApi } = require('../http/gws-api');
const { handleAdminApi } = require('../http/admin-api');

function makeReq(method, bodyObj) {
  const r = new Readable({ read() {} });
  r.method = method;
  process.nextTick(() => {
    if (bodyObj !== undefined) r.push(JSON.stringify(bodyObj));
    r.push(null);
  });
  return r;
}

function makeRes() {
  const res = {
    statusCode: null,
    headers: {},
    body: '',
    ended: false,
    setHeader(k, v) { res.headers[k] = v; },
    writeHead(status, headers) { res.statusCode = status; Object.assign(res.headers, headers || {}); },
    end(chunk) { res.body = chunk || ''; res.ended = true; },
  };
  res.done = new Promise((resolve) => {
    const origEnd = res.end;
    res.end = (chunk) => { origEnd(chunk); resolve(); };
  });
  res.json = () => JSON.parse(res.body || '{}');
  return res;
}

function fakeBrain(count) {
  return {
    getDb() {
      return {
        prepare() {
          return { get() { return { c: count }; } };
        },
      };
    },
  };
}

test('GET /api/memda/gws/accounts?summary=1 returns macosNative.messages with all fields, no chat.db touched', async () => {
  const url = new URL('http://localhost/api/memda/gws/accounts?summary=1');
  const res = makeRes();
  const imessageCapabilitiesOverride = {
    dbPresent: true,
    fullDiskAccess: true,
    lastIngestAt: '2026-09-25T00:00:00.000Z',
    maxRowid: 4242,
    readTools: ['imessage_search', 'imessage_read_chat'],
    writeTools: [],
    note: 'iMessage mirror current as of 2026-09-25T00:00:00.000Z',
  };
  const handled = handleGwsApi(makeReq('GET'), res, url, {
    apiRead: async () => ({}),
    authFlows: {},
    brain: fakeBrain(7),
    completeGoogleAuthFlow: () => {},
    errorSink: { report() {} },
    execFileAsync: async () => ({ stdout: '' }),
    GOOGLE_OAUTH_FLOW_TTL_MS: 0,
    imessageCapabilitiesOverride,
    saveGwsProfileRequest: () => {},
    setupReturnUrl: () => '',
  });
  assert.notEqual(handled, false, 'GET /api/memda/gws/accounts must be handled');
  await res.done;
  assert.equal(res.statusCode, 200);
  const data = res.json();
  assert.ok(data.macosNative, 'expected macosNative in the response');
  const messages = data.macosNative.messages;
  assert.ok(messages, 'expected macosNative.messages');
  assert.equal(messages.dbPresent, true);
  assert.equal(messages.fullDiskAccess, true);
  assert.equal(messages.lastIngestAt, '2026-09-25T00:00:00.000Z');
  assert.equal(messages.maxRowid, 4242);
  assert.equal(messages.count, 7);
  assert.equal(messages.adapterEnabled, true);
  assert.deepEqual(messages.servicesConfigured, ['iMessage', 'SMS', 'RCS']);
  assert.equal(messages.note, imessageCapabilitiesOverride.note);
});

test('count is null (never throws) when the brain query fails', async () => {
  const url = new URL('http://localhost/api/memda/gws/accounts?summary=1');
  const res = makeRes();
  const brokenBrain = { getDb() { throw new Error('brain not initialized'); } };
  const handled = handleGwsApi(makeReq('GET'), res, url, {
    apiRead: async () => ({}),
    authFlows: {},
    brain: brokenBrain,
    completeGoogleAuthFlow: () => {},
    errorSink: { report() {} },
    execFileAsync: async () => ({ stdout: '' }),
    GOOGLE_OAUTH_FLOW_TTL_MS: 0,
    imessageCapabilitiesOverride: { dbPresent: false, fullDiskAccess: false, lastIngestAt: null, maxRowid: null, note: 'n/a' },
    saveGwsProfileRequest: () => {},
    setupReturnUrl: () => '',
  });
  assert.notEqual(handled, false);
  await res.done;
  assert.equal(res.statusCode, 200);
  const data = res.json();
  assert.equal(data.macosNative.messages.count, null);
});

function makeFakeFsp(initialParsed) {
  let store = initialParsed === undefined ? null : JSON.stringify(initialParsed, null, 2);
  return {
    async readFile(_p, _enc) {
      if (store === null) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; }
      return store;
    },
    async writeFile(_p, data, _opts) { store = data; },
    _current() { return store === null ? {} : JSON.parse(store); },
  };
}

async function putConfig(fsp, body) {
  const url = new URL('http://localhost/api/memda/config');
  const res = makeRes();
  const handled = handleAdminApi(makeReq('PUT', body), res, url, { fsp });
  assert.notEqual(handled, false, 'PUT /api/memda/config must be handled');
  await res.done;
  return res;
}

test('PUT adapters.imessage.services persists and a subsequent read reflects it', async () => {
  const fsp = makeFakeFsp({});
  const res = await putConfig(fsp, { adapters: { imessage: { services: ['iMessage'] } } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(fsp._current().adapters.imessage.services, ['iMessage']);
});

test('PUT services:[] is rejected with 400 invalid_adapters_imessage', async () => {
  const fsp = makeFakeFsp({});
  const res = await putConfig(fsp, { adapters: { imessage: { services: [] } } });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error, 'invalid_adapters_imessage');
  assert.equal(fsp._current().adapters, undefined, 'nothing should be persisted on a 400');
});

test('PUT services:["Foo"] is rejected with 400 invalid_adapters_imessage', async () => {
  const fsp = makeFakeFsp({});
  const res = await putConfig(fsp, { adapters: { imessage: { services: ['Foo'] } } });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error, 'invalid_adapters_imessage');
});

test('PUT enabled:"yes" (non-boolean) is rejected with 400 invalid_adapters_imessage', async () => {
  const fsp = makeFakeFsp({});
  const res = await putConfig(fsp, { adapters: { imessage: { enabled: 'yes' } } });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error, 'invalid_adapters_imessage');
});

test('services array is deduped and canonically cased', async () => {
  const fsp = makeFakeFsp({});
  const res = await putConfig(fsp, { adapters: { imessage: { services: ['imessage', 'SMS', 'sms', 'RCS'] } } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(fsp._current().adapters.imessage.services, ['iMessage', 'SMS', 'RCS']);
});

test('ctm/slack adapter keys in the body are ignored (unchanged on disk)', async () => {
  const fsp = makeFakeFsp({ adapters: { imessage: { enabled: true, services: ['iMessage'] } } });
  const res = await putConfig(fsp, { adapters: { ctm: { enabled: false }, slack: { enabled: false } } });
  assert.equal(res.statusCode, 200);
  const cfg = fsp._current();
  assert.equal(cfg.adapters.ctm, undefined);
  assert.equal(cfg.adapters.slack, undefined);
  assert.deepEqual(cfg.adapters.imessage, { enabled: true, services: ['iMessage'] });
});

test('response text is unchanged ("Restart Memda for changes to take effect.")', async () => {
  const fsp = makeFakeFsp({});
  const res = await putConfig(fsp, { adapters: { imessage: { enabled: true } } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().message, 'Config saved. Restart Memda for changes to take effect.');
});

test('GET /api/memda/config redacts every channel bot_token, including a retired channel block', async () => {
  const fsp = makeFakeFsp({
    channels: {
      telegram: { enabled: true, bot_token: 'tg-fake-1234' },
      slack_dm: { enabled: false, bot_token: 'xoxb-' + 'FIXTURE-SECRET-5678' },
    },
  });
  const url = new URL('http://localhost/api/memda/config');
  const res = makeRes();
  handleAdminApi(makeReq('GET'), res, url, { fsp });
  await res.done;
  assert.equal(res.statusCode, 200);
  assert.doesNotMatch(res.body, /FIXTURE-SECRET/);
  const { data } = res.json();
  assert.equal(data.channels.telegram.bot_token, '••••1234');
  assert.equal(data.channels.slack_dm.bot_token, '••••5678');
});

'use strict';

// The staffing HTTP surface.
// GET/PUT /api/programs/staffing, the CTM_SUPER_AGENT flag (OFF -> 404), and the router registration.

const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const test = require('node:test');

const programsApi = require('../lib/api/programs');

const CATALOG = {
  'claude-code': [
    { model: 'claude-opus-5-5', health: 'healthy' },
    { model: 'claude-haiku-4-5', health: 'throttled' },
  ],
  'codex-cli': [{ model: 'gpt-6.1-sol', health: 'healthy' }],
};

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

function jsonReq(payload) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
  req.method = 'PUT';
  req.headers = { 'content-type': 'application/json' };
  return req;
}

function makeSettings(initial = {}) {
  const rows = new Map(Object.entries(initial));
  return {
    getSetting: (key, def) => (rows.has(key) ? rows.get(key) : def),
    setSetting: (key, value) => { rows.set(key, value); },
  };
}

function configure(storage = makeSettings()) {
  programsApi.configure({ dbModule: storage, listModelOptions: (harness) => CATALOG[harness] || [] });
  return storage;
}

test('register() adds both staffing routes under the programs group', () => {
  programsApi.configure({ dbModule: makeSettings(), listModelOptions: () => [] });
  const specs = programsApi.register().map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(specs.sort(), ['GET /api/programs/staffing', 'PUT /api/programs/staffing']);
});

test('GET returns stored defaults plus per-harness healthy options', async () => {
  const storage = configure(makeSettings({
    staffing_defaults: { v: 1, tl: { 'claude-code': { model: 'claude-opus-5-5', effort: 'high' } } },
  }));
  const res = responseRecorder();
  await programsApi._handlers().handleGetStaffing({}, res);
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.deepEqual(body.staffing.tl['claude-code'], { model: 'claude-opus-5-5', effort: 'high' });
  assert.deepEqual(body.options['claude-code'].map((o) => o.model), ['claude-opus-5-5'], 'throttled route excluded');
  assert.deepEqual(body.options['codex-cli'].map((o) => o.model), ['gpt-6.1-sol']);
  void storage;
});

test('PUT writes a validated entry and the next GET reflects it', async () => {
  const storage = configure();
  const put = responseRecorder();
  await programsApi._handlers().handlePutStaffing(
    jsonReq({ role: 'tl', harness: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high', said: 'use gpt-6.1-sol for leads' }), put,
  );
  assert.equal(put.status, 200);
  const putBody = JSON.parse(put.body);
  assert.equal(putBody.ok, true);
  assert.deepEqual(putBody.entry, { model: 'gpt-6.1-sol', effort: 'high' });
  assert.deepEqual(putBody.staffing.set_by, [{ role: 'tl', harness: 'codex-cli', said: 'use gpt-6.1-sol for leads', at: putBody.staffing.set_by[0].at }]);
  assert.equal(storage.getSetting('staffing_defaults').tl['codex-cli'].model, 'gpt-6.1-sol');

  const get = responseRecorder();
  await programsApi._handlers().handleGetStaffing({}, get);
  assert.deepEqual(JSON.parse(get.body).staffing.tl['codex-cli'], { model: 'gpt-6.1-sol', effort: 'high' });
});

test('PUT refuses an unknown model with the typed code and writes nothing', async () => {
  const storage = configure();
  const res = responseRecorder();
  await programsApi._handlers().handlePutStaffing(jsonReq({ role: 'tl', harness: 'claude-code', model: 'nope' }), res);
  assert.equal(res.status, 400);
  assert.equal(JSON.parse(res.body).code, 'invalid_model');
  assert.equal(storage.getSetting('staffing_defaults', null), null);
});

test('PUT refuses an explicit route for a native Claude lead with route_native_model and writes nothing', async () => {
  const storage = configure();
  const res = responseRecorder();
  await programsApi._handlers().handlePutStaffing(
    jsonReq({ role: 'tl', harness: 'claude-code', model: 'claude-opus-5-5', route: 'portkey-int-example-anthropic', said: 'use claude-opus-5-5' }),
    res,
  );
  assert.equal(res.status, 400);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, false);
  assert.equal(body.code, 'route_native_model');
  assert.match(body.message, /without a route/i);
  assert.equal(storage.getSetting('staffing_defaults', null), null, 'nothing is written on the refusal');
});

test('CTM_SUPER_AGENT=0 makes both routes 404', async () => {
  configure();
  const previous = process.env.CTM_SUPER_AGENT;
  process.env.CTM_SUPER_AGENT = '0';
  try {
    const get = responseRecorder();
    await programsApi._handlers().handleGetStaffing({}, get);
    assert.equal(get.status, 404);
    assert.equal(JSON.parse(get.body).code, 'not_found');
    const put = responseRecorder();
    await programsApi._handlers().handlePutStaffing(jsonReq({ role: 'tl', harness: 'claude-code', model: 'claude-opus-5-5' }), put);
    assert.equal(put.status, 404);
  } finally {
    if (previous === undefined) delete process.env.CTM_SUPER_AGENT;
    else process.env.CTM_SUPER_AGENT = previous;
  }
});

test('the flag defaults ON in source', () => {
  const previous = process.env.CTM_SUPER_AGENT;
  delete process.env.CTM_SUPER_AGENT;
  try {
    assert.equal(programsApi._handlers().superAgentEnabled(), true);
  } finally {
    if (previous !== undefined) process.env.CTM_SUPER_AGENT = previous;
  }
});

test('a malformed body is a 400, never a crash', async () => {
  configure();
  const bad = Readable.from([Buffer.from('{not json')]);
  bad.method = 'PUT';
  const res = responseRecorder();
  await programsApi._handlers().handlePutStaffing(bad, res);
  assert.equal(res.status, 400);
  assert.equal(JSON.parse(res.body).code, 'invalid_request');
});

// The Memda coding catalog is keyed by ROUTE, and its own degraded marker is `route_issue`; the
// projection keeps a routed row's provider as its route and drops only the degraded identity.
// The item's identity_id/display_name ride onto EVERY route option (so a pick phrased as
// an identity or a display name resolves to the wire id); an item without them yields empty strings
// which normalizeOption then drops entirely.
test('catalogItemsToOptions projects routes, identity and display name, dropping only route_issue', () => {
  const options = programsApi.catalogItemsToOptions([
    {
      catalog_id: 'anthropic|claude-opus-5-5',
      identity_id: 'anthropic/claude-opus-5-5',
      display_name: 'Claude Opus 5.5',
      availability_state: 'available',
      routes: [{ provider_id: 'r-anthropic', model_id: 'claude-opus-5-5' }],
    },
    {
      catalog_id: 'portkey|deepseek-v4p1-flash',
      availability_state: 'configured',
      routes: [{ provider_id: 'portkey-int-example-dev-modal', model_id: 'deepseek-v4p1-flash' }],
    },
    {
      catalog_id: 'openai|gpt-6.1-sol',
      identity_id: 'openai/gpt-6.1-sol',
      display_name: 'GPT 6.1 Sol',
      availability_state: 'route_issue',
      routes: [{ provider_id: 'r-openai', model_id: 'gpt-6.1-sol' }],
    },
    { catalog_id: 'empty', availability_state: 'available', routes: [{ provider_id: 'r-x', model_id: '' }] },
    null,
  ]);
  assert.deepEqual(options, [
    {
      model: 'claude-opus-5-5', route: 'r-anthropic', health: 'healthy',
      identity_id: 'anthropic/claude-opus-5-5', display_name: 'Claude Opus 5.5',
    },
    {
      model: 'deepseek-v4p1-flash', route: 'portkey-int-example-dev-modal', health: 'healthy',
      identity_id: '', display_name: '',
    },
    {
      model: 'gpt-6.1-sol', route: 'r-openai', health: 'unavailable',
      identity_id: 'openai/gpt-6.1-sol', display_name: 'GPT 6.1 Sol',
    },
  ]);
});

test('the production default reads the paged coding catalog through its injected loader', async () => {
  const calls = [];
  const options = await programsApi.defaultListModelOptions('codex-cli', {
    loadCatalogItems: async () => {
      calls.push('load');
      return [{
        catalog_id: 'portkey|deepseek-v4p1-flash',
        availability_state: 'available',
        routes: [{ provider_id: 'portkey-int-example-dev-modal', model_id: 'deepseek-v4p1-flash' }],
      }];
    },
  });
  assert.deepEqual(calls, ['load']);
  assert.deepEqual(options, [{
    model: 'deepseek-v4p1-flash', route: 'portkey-int-example-dev-modal', health: 'healthy',
    identity_id: '', display_name: '',
  }]);
});

// The discovery surface. A 20-row catalog is truncated to 8 for display, but
// `?all=1` lists every one — the same list setStaffing validates against.
test('GET ?all=1 lists every healthy option; without it the list stays capped at 8', async () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ model: `model-${i}`, health: 'healthy' }));
  programsApi.configure({
    dbModule: makeSettings(),
    listModelOptions: (harness) => (harness === 'claude-code' ? many : []),
  });
  const capped = responseRecorder();
  await programsApi._handlers().handleGetStaffing({}, capped, new URL('http://localhost/api/programs/staffing'));
  assert.equal(JSON.parse(capped.body).options['claude-code'].length, 8, 'display list is still capped');

  const all = responseRecorder();
  await programsApi._handlers().handleGetStaffing(
    {}, all, new URL('http://localhost/api/programs/staffing?harness=claude-code&all=1'),
  );
  const models = JSON.parse(all.body).options['claude-code'].map((o) => o.model);
  assert.equal(models.length, 20);
  assert.equal(models[14], 'model-14', 'the 15th option is listed — never a cap-truncated acceptance set');
});

// A ProgramError from a
// staffing read is answered with its own status — `staffing_unreadable` is 503 ("try again later")
// never a 500 and never a silent empty table that reads as "nothing is set".
test('GET and PUT answer staffing_unreadable with 503 and its typed code', async () => {
  programsApi.configure({
    dbModule: makeSettings(),
    listModelOptions: (harness) => CATALOG[harness] || [],
    getSetting: () => { throw Object.assign(new Error('x'), { code: 'CTM_MAIN_DB_REQUEST_FORBIDDEN' }); },
  });
  const get = responseRecorder();
  await programsApi._handlers().handleGetStaffing({}, get);
  assert.equal(get.status, 503);
  const getBody = JSON.parse(get.body);
  assert.equal(getBody.ok, false);
  assert.equal(getBody.code, 'staffing_unreadable');
  assert.equal(typeof getBody.message, 'string');

  // The write door reads BEFORE it writes, so the same failure is the same refusal — never a partial write.
  const put = responseRecorder();
  await programsApi._handlers().handlePutStaffing(jsonReq({ role: 'tl', harness: 'claude-code', model: 'claude-opus-5-5' }), put);
  assert.equal(put.status, 503);
  assert.equal(JSON.parse(put.body).code, 'staffing_unreadable');
});

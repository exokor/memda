'use strict';

// Telemetry ingest authorization.
//
// The hosted app is Memda in telemetry-server mode; both it and its clients are
// open source, so "a registered install holds a random bearer token" replaces any
// shared secret. This file drives the REAL handler (http/telemetry-api.js) with the
// stub req/res shape telemetry-ingest-machine.test.js uses, over a real telemetry
// DB opened through the real baseline/migration runner in a temp dir. The clock is
// injected through deps.telemetryNow, so the legacy-window cutoff is exercised
// without waiting for a date to pass.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const Database = require('better-sqlite3');

const { createTelemetryMigrationRunner } = require('../lib/telemetry-db-schema');
const { INGEST_PATH_ALIASES, handleTelemetryApi, canonicalizeIngestUrl } = require('../http/telemetry-api');

const TELEMETRY_PATH = require.resolve('../telemetry');
// The route family comes from the handler's own alias table, so this file spells no
// layout name -- the OSS export renames it.
const TELEMETRY_PREFIXES = INGEST_PATH_ALIASES.reduce((acc, [alias, canonical]) => {
  if (canonical.endsWith('/telemetry/')) {
    acc.canonical = canonical;
    acc.alias = alias;
  }
  return acc;
}, { canonical: '', alias: '' });
const CANONICAL_TELEMETRY_PREFIX = TELEMETRY_PREFIXES.canonical;
const ALIAS_TELEMETRY_PREFIX = TELEMETRY_PREFIXES.alias;
const INGEST_PATH = `${CANONICAL_TELEMETRY_PREFIX}ingest`;
const REGISTER_PATH = `${CANONICAL_TELEMETRY_PREFIX}register`;
const ALIAS_REGISTER_PATH = `${ALIAS_TELEMETRY_PREFIX}register`;
const INSTALL_TOKEN_NAME = '.telemetry-token';
// The date the removed unsigned cutoff used to fall on: an unsigned post after it is
// still accepted -- the clock never closes the legacy path.
const CUTOFF = '2026-12-07';
const BEFORE_CUTOFF_MS = Date.parse('2026-11-20T12:00:00Z');
const AFTER_CUTOFF_MS = Date.parse('2026-12-08T12:00:00Z');

// Every log line the handler emits while this file runs: a token must never appear
// in one (the rejection lines carry COUNTS plus sha256(install_id)[:12]).
const logLines = [];
const realWarn = console.warn;
console.warn = (...args) => { logLines.push(args.map((value) => String(value)).join(' ')); };
after(() => { console.warn = realWarn; });

let tempRoot = null;
before(() => { tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-telemetry-token-')); });
after(() => { if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true }); });

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

let dbSeq = 0;
function openTelemetryDb() {
  dbSeq += 1;
  const dir = path.join(tempRoot, `db-${dbSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(path.join(dir, 'telemetry.db'));
  createTelemetryMigrationRunner().apply(db, { isFresh: true });
  return db;
}

function callHandler(deps, method, pathname, { body, headers = {}, ip = '127.0.0.1' } = {}) {
  return new Promise((resolve) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    req.method = method;
    req.headers = { ...headers };
    req.socket = { remoteAddress: ip };
    const res = {
      statusCode: 200,
      writeHead(status) { this.statusCode = status; },
      end(payload) { resolve({ status: this.statusCode, body: payload ? JSON.parse(String(payload)) : null }); },
    };
    // The alias rewrite the real dispatcher applies before dispatch, so the
    // /api/memda/... family is exercised exactly as it is in production.
    handleTelemetryApi(req, res, canonicalizeIngestUrl(new URL(`http://localhost${pathname}`)), deps);
  });
}

// One isolated telemetry DB + the handler's injected deps (window stubs only: the
// deps the ingest/register routes actually consult).
function makeContext(options = {}) {
  const db = options.db || openTelemetryDb();
  const clock = { now: options.now === undefined ? BEFORE_CUTOFF_MS : options.now };
  const errors = [];
  const deps = {
    cleanTelemetryText: (value, max = 12000) => String(value || '')
      .replace(/\r\n/g, '\n')
      .replace(/\0/g, '')
      .slice(0, max),
    errorSink: { report: (...args) => errors.push(args) },
    feedbackIdentityKey: (installId, machineBucket) => `i:${installId}|m:${machineBucket}`,
    getTelemetryDb: () => db,
    observeFeedbackIp: () => {},
    telemetryClientIp: (req) => (req.socket && req.socket.remoteAddress) || '',
    telemetryNow: () => clock.now,
  };
  if (options.dailyCap !== undefined) deps.telemetryRegisterDailyCap = options.dailyCap;
  return { db, deps, clock, errors };
}

function ingestPayload(overrides = {}) {
  return {
    id: 'install-token-a',
    machine: 'abc123abc123abcd',
    v: '9.9.9-test',
    os: 'test-os',
    node: 'v99.0.0',
    events: [{ e: 'startup', m: {}, t: 1 }],
    ...overrides,
  };
}

function register(context, installId, options = {}) {
  const pathname = options.alias ? ALIAS_REGISTER_PATH : REGISTER_PATH;
  return callHandler(context.deps, 'POST', pathname, {
    body: { install_id: installId },
    ip: options.ip || '127.0.0.1',
  });
}

function ingest(context, options = {}) {
  const headers = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.authorization !== undefined) headers.authorization = options.authorization;
  // The batch's install id is explicit: a token only authorizes its own install,
  // so a call that presents one must say which install it is posting as.
  const id = options.installId || (options.payload && options.payload.id) || 'install-token-a';
  return callHandler(context.deps, 'POST', INGEST_PATH, {
    body: ingestPayload({ ...options.payload, id }),
    headers,
    ip: options.ip || '127.0.0.1',
  });
}

function installTokenRow(db, installId) {
  return db.prepare('SELECT install_id, token_hash FROM telemetry_install_tokens WHERE install_id = ?').get(installId);
}

// Unsigned ingest is rejected by DEFAULT; a collector opts in with a truthy value. Run `fn`
// with MEMDA_TELEMETRY_LEGACY_UNSIGNED set (undefined restores the caller's prior value), so the
// default-reject and opt-in paths are both exercised without leaking env into sibling tests.
async function withLegacyUnsigned(value, fn) {
  const previous = process.env.MEMDA_TELEMETRY_LEGACY_UNSIGNED;
  if (value === undefined) delete process.env.MEMDA_TELEMETRY_LEGACY_UNSIGNED;
  else process.env.MEMDA_TELEMETRY_LEGACY_UNSIGNED = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.MEMDA_TELEMETRY_LEGACY_UNSIGNED;
    else process.env.MEMDA_TELEMETRY_LEGACY_UNSIGNED = previous;
  }
}

test('register returns a 32-byte token and stores only its sha256', async () => {
  const context = makeContext();
  try {
    const res = await register(context, 'install-register-a');
    assert.equal(res.status, 200);
    assert.equal(typeof res.body.token, 'string');
    assert.match(res.body.token, /^[A-Za-z0-9_-]{43}$/, '32 random bytes, base64url');

    const row = installTokenRow(context.db, 'install-register-a');
    assert.equal(row.install_id, 'install-register-a');
    assert.equal(row.token_hash, sha256Hex(res.body.token), 'the stored value is sha256(token)');
    assert.notEqual(row.token_hash, res.body.token, 'the token itself is never stored');
    assert.deepEqual(context.errors, []);
  } finally {
    context.db.close();
  }
});

test('the /api/memda alias reaches the same register route', async () => {
  const context = makeContext();
  try {
    const res = await register(context, 'install-register-alias', { alias: true });
    assert.equal(res.status, 200);
    assert.ok(installTokenRow(context.db, 'install-register-alias'), 'the alias registered the install');
    const ingested = await ingest(context, { token: res.body.token, installId: 'install-register-alias' });
    assert.equal(ingested.status, 200);
  } finally {
    context.db.close();
  }
});

test('register rejects an install id that the ingest path would not accept', async () => {
  const context = makeContext();
  try {
    const tooShort = await register(context, 'short');
    assert.equal(tooShort.status, 400);
    assert.equal(Object.hasOwn(tooShort.body, 'token'), false);
    const missing = await callHandler(context.deps, 'POST', REGISTER_PATH, { body: {} });
    assert.equal(missing.status, 400);
    assert.equal(context.db.prepare('SELECT count(*) AS cnt FROM telemetry_install_tokens').get().cnt, 0);
  } finally {
    context.db.close();
  }
});

test('register is 429 past its per-IP hourly limit', async () => {
  const context = makeContext();
  try {
    const ip = '10.0.0.200';
    const statuses = [];
    for (let index = 0; index < 11; index += 1) {
      const res = await register(context, `install-ratelimit-${index}`, { ip });
      statuses.push(res.status);
    }
    assert.deepEqual(statuses.slice(0, 10), Array(10).fill(200), 'ten registrations are allowed');
    assert.equal(statuses[10], 429, 'the eleventh from the same IP is rate limited');
    assert.ok(logLines.some((line) => line.includes('register_reject') && line.includes('reason=ip_rate_limited')));
  } finally {
    context.db.close();
  }
});

test('register is 429 past the global per-day cap and rolls over with the UTC day', async () => {
  const context = makeContext({ dailyCap: 2, now: Date.parse('2027-03-04T00:00:00Z') });
  try {
    const first = await register(context, 'install-daily-1', { ip: '10.0.1.1' });
    const second = await register(context, 'install-daily-2', { ip: '10.0.1.2' });
    const third = await register(context, 'install-daily-3', { ip: '10.0.1.3' });
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(third.status, 429, 'the global day cap is per day, not per IP');
    assert.ok(logLines.some((line) => line.includes('reason=daily_cap_reached'))); // cspell:ignore daily

    context.clock.now = Date.parse('2027-03-05T00:00:00Z');
    const nextDay = await register(context, 'install-daily-4', { ip: '10.0.1.1' });
    assert.equal(nextDay.status, 200, 'the counter rolls over when the UTC day changes');
  } finally {
    context.db.close();
  }
});

test('ingest accepts a registered token and stores the batch', async () => {
  const context = makeContext();
  try {
    const registered = await register(context, 'install-valid-a');
    const res = await ingest(context, { token: registered.body.token, payload: { id: 'install-valid-a' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.received, 1);
    const rows = context.db.prepare('SELECT install_id, event FROM telemetry_events').all();
    assert.deepEqual(rows, [{ install_id: 'install-valid-a', event: 'startup' }]);
    const legacy = context.db.prepare('SELECT count(*) AS cnt FROM telemetry_legacy_unsigned_daily').get();
    assert.equal(legacy.cnt, 0, 'an authorized post is never counted as legacy');
  } finally {
    context.db.close();
  }
});

test('an unsigned post is accepted, tagged legacy and counted in the legacy bucket when the collector opts in', async () => {
  const context = makeContext();
  try {
    assert.equal(new Date(context.clock.now).toISOString().slice(0, 10) < CUTOFF, true);
    const res = await withLegacyUnsigned('1', () => ingest(context, { payload: { id: 'install-legacy-a' } }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true, received: 1, auth: 'legacy' });
    const rows = context.db.prepare('SELECT day, request_count, event_count FROM telemetry_legacy_unsigned_daily').all();
    assert.deepEqual(rows, [{ day: '2026-11-20', request_count: 1, event_count: 1 }]);
    assert.ok(logLines.some((line) => line.includes('ingest_legacy_unsigned') && line.includes('count=1')));
  } finally {
    context.db.close();
  }
});

// The default (no MEMDA_TELEMETRY_LEGACY_UNSIGNED) is REJECT, so an OSS install never admits
// unsigned telemetry; the request is 401 and nothing is stored or bucketed.
test('an unsigned post is rejected by default and stores nothing', async () => {
  const context = makeContext({ now: AFTER_CUTOFF_MS });
  try {
    const res = await withLegacyUnsigned(undefined, () => ingest(context, { payload: { id: 'install-legacy-default' } }));
    assert.equal(res.status, 401, JSON.stringify(res.body));
    assert.deepEqual(res.body, { error: 'Unauthorized' });
    assert.equal(context.db.prepare('SELECT count(*) AS cnt FROM telemetry_events').get().cnt, 0);
    assert.equal(context.db.prepare('SELECT count(*) AS cnt FROM telemetry_legacy_unsigned_daily').get().cnt, 0);
    assert.ok(logLines.some((line) => line.includes('reason=unsigned_not_allowed')));
  } finally {
    context.db.close();
  }
});

// No dated cutoff: with the clock at 2026-12-08 an opted-in unsigned post is still 200 and tagged legacy.
test('an opted-in unsigned post after the old 2026-12-07 cutoff is still accepted and tagged legacy', async () => {
  const context = makeContext({ now: AFTER_CUTOFF_MS });
  try {
    assert.equal(new Date(context.clock.now).toISOString().slice(0, 10) > CUTOFF, true);
    const res = await withLegacyUnsigned('1', () => ingest(context, { payload: { id: 'install-legacy-b' } }));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body, { ok: true, received: 1, auth: 'legacy' });
    assert.deepEqual(context.db.prepare('SELECT day, request_count FROM telemetry_legacy_unsigned_daily').all(), [{ day: '2026-12-08', request_count: 1 }]);
  } finally {
    context.db.close();
  }
});

// MEMDA_TELEMETRY_LEGACY_UNSIGNED=0 keeps the unsigned path closed (and the older 'reject'
// spelling still does); the default (unset) is also closed — only a truthy value opts in.
for (const value of ['0', 'reject']) {
  test(`MEMDA_TELEMETRY_LEGACY_UNSIGNED=${value} closes the unsigned path`, async () => {
    const context = makeContext({ now: AFTER_CUTOFF_MS });
    const previous = process.env.MEMDA_TELEMETRY_LEGACY_UNSIGNED;
    process.env.MEMDA_TELEMETRY_LEGACY_UNSIGNED = value;
    try {
      const res = await ingest(context, { payload: { id: 'install-legacy-c' } });
      assert.equal(res.status, 401, 'the flag rejects unsigned posts');
      assert.equal(context.db.prepare('SELECT count(*) AS cnt FROM telemetry_events').get().cnt, 0);
      assert.equal(context.db.prepare('SELECT count(*) AS cnt FROM telemetry_legacy_unsigned_daily').get().cnt, 0);
      assert.ok(logLines.some((line) => line.includes('reason=unsigned_not_allowed')));
      // A signed post is unaffected by the flag.
      const registered = await register(context, 'install-legacy-c');
      const signed = await ingest(context, { token: registered.body.token, payload: { id: 'install-legacy-c' } });
      assert.equal(signed.status, 200);
    } finally {
      if (previous === undefined) delete process.env.MEMDA_TELEMETRY_LEGACY_UNSIGNED;
      else process.env.MEMDA_TELEMETRY_LEGACY_UNSIGNED = previous;
      context.db.close();
    }
  });
}

test('a wrong or malformed token is always 401 — never legacy', async () => {
  const context = makeContext();
  try {
    const registered = await register(context, 'install-wrong-a');
    const wrong = await ingest(context, { token: `${registered.body.token}x`, payload: { id: 'install-wrong-a' } });
    assert.equal(wrong.status, 401);

    const malformed = await ingest(context, { authorization: 'Basic bm90LWEtYmVhcmVy', payload: { id: 'install-wrong-a' } });
    assert.equal(malformed.status, 401);

    const empty = await ingest(context, { authorization: 'Bearer', payload: { id: 'install-wrong-a' } });
    assert.equal(empty.status, 401);

    assert.equal(context.db.prepare('SELECT count(*) AS cnt FROM telemetry_events').get().cnt, 0);
    assert.equal(context.db.prepare('SELECT count(*) AS cnt FROM telemetry_legacy_unsigned_daily').get().cnt, 0,
      'a bad credential is never bucketed as legacy');
  } finally {
    context.db.close();
  }
});

test('a valid token past its own per-minute limit is 429', async () => {
  const context = makeContext();
  try {
    const registered = await register(context, 'install-token-cap');
    const token = registered.body.token;
    let last = null;
    for (let index = 0; index <= 120; index += 1) {
      // A distinct IP per request, so the per-IP limit is never what trips first.
      last = await ingest(context, { token, installId: 'install-token-cap', ip: `10.9.${Math.floor(index / 250)}.${(index % 250) + 1}` });
    }
    assert.equal(last.status, 429, 'the 121st request in the window is rate limited');
    assert.ok(logLines.some((line) => line.includes('reason=token_rate_limited')
      && line.includes(`install=${sha256Hex('install-token-cap').slice(0, 12)}`)),
      'the reject line identifies the install by sha256(install_id)[:12], never by id or token');
    const rejected = last;
    assert.equal(rejected.body.error, 'Rate limited');
  } finally {
    context.db.close();
  }
});

test('the per-IP limit still applies to ingest', async () => {
  const context = makeContext();
  try {
    const registered = await register(context, 'install-ip-cap');
    const token = registered.body.token;
    const ip = '10.7.7.7';
    let last = null;
    for (let index = 0; index < 61; index += 1) last = await ingest(context, { token, installId: 'install-ip-cap', ip });
    assert.equal(last.status, 429);
    assert.ok(logLines.some((line) => line.includes('reason=ip_rate_limited')));
  } finally {
    context.db.close();
  }
});

test('re-registering rotates the token and invalidates the old one', async () => {
  const context = makeContext();
  try {
    const first = await register(context, 'install-rotate-a');
    assert.equal((await ingest(context, { token: first.body.token, installId: 'install-rotate-a' })).status, 200);

    const second = await register(context, 'install-rotate-a');
    assert.notEqual(second.body.token, first.body.token);
    assert.equal((await ingest(context, { token: first.body.token, installId: 'install-rotate-a' })).status, 401, 'the rotated-out token stops working');
    assert.equal((await ingest(context, { token: second.body.token, installId: 'install-rotate-a' })).status, 200);

    const rows = context.db.prepare('SELECT count(*) AS cnt FROM telemetry_install_tokens WHERE install_id = ?').get('install-rotate-a');
    assert.equal(rows.cnt, 1, 'rotation replaces the row instead of accumulating tokens');
  } finally {
    context.db.close();
  }
});

test('a valid token cannot post as another install', async () => {
  const context = makeContext();
  try {
    const registered = await register(context, 'install-bound-a', { ip: '203.0.113.11' });
    const token = registered.body.token;

    const mismatch = await ingest(context, { token, ip: '203.0.113.11', payload: { id: 'install-bound-b' } });
    assert.equal(mismatch.status, 401);
    assert.equal(context.db.prepare('SELECT count(*) AS cnt FROM telemetry_events').get().cnt, 0, 'nothing is stored');
    assert.equal(context.db.prepare('SELECT count(*) AS cnt FROM telemetry_installs').get().cnt, 0);
    assert.equal(context.db.prepare('SELECT count(*) AS cnt FROM feedback_ip_identities').get().cnt, 0,
      'the IP observation write is skipped too');
    assert.ok(logLines.some((line) => line.includes('reason=install_mismatch')
      && line.includes(`install=${sha256Hex('install-bound-a').slice(0, 12)}`)),
      'the mismatch line names the token owner, not the claimed install');

    const own = await ingest(context, { token, ip: '203.0.113.11', payload: { id: 'install-bound-a' } });
    assert.equal(own.status, 200, 'the same token still works for its own install id');
  } finally {
    context.db.close();
  }
});

test('no response body or log line ever contains a token', async () => {
  const context = makeContext();
  try {
    const clientIp = '203.0.113.99';
    const registered = await register(context, 'install-secret-a', { ip: clientIp });
    const token = registered.body.token;
    const responses = [registered];
    responses.push(await ingest(context, { token, ip: clientIp, payload: { id: 'install-secret-a' } }));
    responses.push(await ingest(context, { token: 'not-the-token', ip: clientIp, payload: { id: 'install-secret-a' } }));
    responses.push(await withLegacyUnsigned('1', () => ingest(context, { ip: clientIp, payload: { id: 'install-secret-a' } })));
    responses.push(await ingest(context, { token, ip: clientIp, payload: { id: 'install-secret-b' } }));
    const legacyContext = makeContext({ now: AFTER_CUTOFF_MS });
    const previousLegacy = process.env.MEMDA_TELEMETRY_LEGACY_UNSIGNED;
    process.env.MEMDA_TELEMETRY_LEGACY_UNSIGNED = '0';
    try {
      responses.push(await ingest(legacyContext, { ip: clientIp, payload: { id: 'install-secret-b' } }));
    } finally {
      if (previousLegacy === undefined) delete process.env.MEMDA_TELEMETRY_LEGACY_UNSIGNED;
      else process.env.MEMDA_TELEMETRY_LEGACY_UNSIGNED = previousLegacy;
      legacyContext.db.close();
    }

    for (const response of responses.slice(1)) {
      assert.equal(JSON.stringify(response.body).includes(token), false, 'only the register response may carry a token');
    }
    // Every line this file captured — not just this test's — must be free of the
    // token, of any raw install id, and of the client address.
    for (const line of logLines) {
      assert.equal(line.includes(token), false, `a log line leaked the token: ${line}`);
      assert.equal(line.includes('install-secret-a'), false, `a log line leaked the raw install id: ${line}`);
      assert.equal(line.includes('install-secret-b'), false, `a log line leaked the raw install id: ${line}`);
      assert.equal(line.includes(clientIp), false, `a log line leaked the client IP: ${line}`);
    }
    assert.ok(logLines.some((line) => line.includes('reason=unknown_token')), 'the wrong token is logged as a rejection');
    assert.ok(logLines.some((line) => line.includes('reason=unsigned_not_allowed')), 'the rejected unsigned post is logged');
    assert.ok(logLines.some((line) => line.includes('ingest_legacy_unsigned')), 'the accepted legacy post is logged');
  } finally {
    context.db.close();
  }
});

// --- Client side: obtain a token once, send it, and on 401 re-register once ---

const ENV_KEYS = [
  'MEMDA_TELEMETRY',
  'MEMDA_TELEMETRY_URL',
  'MEMDA_TELEMETRY_LEGACY_UNSIGNED',
  'CTM_TELEMETRY',
  'CTM_TELEMETRY_URL',
  'MEMDA_DATA_DIR',
];
const INGEST_ENDPOINT = `https://telemetry.invalid${INGEST_PATH}`;
const REGISTER_ENDPOINT = `https://telemetry.invalid${REGISTER_PATH}`;

// A fresh telemetry.js (it owns the install-id file and the token cache its clients
// reuse) loaded with `envValues` applied — the env is read at load time for the data
// dir, so it must be set before the require.
function loadTelemetry(envValues) {
  const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(envValues)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  delete require.cache[TELEMETRY_PATH];
  const telemetry = require('../telemetry');
  const restore = () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete require.cache[TELEMETRY_PATH];
  };
  return { telemetry, restore };
}

function clientDataDir(label) {
  const dir = path.join(tempRoot, `client-${label}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function jsonResponse(status, payload) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

test('the Memda client registers once, sends the token, and re-registers + retries once on 401', async () => {
  const dataDir = clientDataDir('memda-retry');
  const fixture = loadTelemetry({
    MEMDA_TELEMETRY: '1',
    MEMDA_TELEMETRY_URL: INGEST_ENDPOINT,
    MEMDA_DATA_DIR: dataDir,
  });
  const calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), headers: options.headers || {}, body: JSON.parse(options.body || '{}') });
    if (calls.length === 1) return jsonResponse(200, { token: 'token-one' });
    if (calls.length === 2) return jsonResponse(401, { error: 'Unauthorized' });
    if (calls.length === 3) return jsonResponse(200, { token: 'token-two' });
    return jsonResponse(200, { ok: true });
  };
  try {
    fixture.telemetry.track('startup', { probe: true });
    await fixture.telemetry.flush();

    assert.deepEqual(calls.map((call) => call.url), [REGISTER_ENDPOINT, INGEST_ENDPOINT, REGISTER_ENDPOINT, INGEST_ENDPOINT]);
    assert.equal(calls[1].headers.Authorization, 'Bearer token-one');
    assert.equal(calls[3].headers.Authorization, 'Bearer token-two', 'the retry uses the rotated token');
    assert.ok(calls[1].body.events.some((event) => event.e === 'startup'));
    assert.equal(Object.hasOwn(calls[1].body, 'token'), false);

    const tokenPath = path.join(dataDir, INSTALL_TOKEN_NAME);
    assert.equal(fs.readFileSync(tokenPath, 'utf8'), 'token-two', 'the rotated token is persisted');
    assert.equal(fs.statSync(tokenPath).mode & 0o777, 0o600, 'the token file is owner-only');
  } finally {
    global.fetch = realFetch;
    fixture.restore();
  }
});

test('the Memda client keeps the unsigned behaviour when registration fails', async () => {
  const dataDir = clientDataDir('memda-unsigned');
  const fixture = loadTelemetry({
    MEMDA_TELEMETRY: '1',
    MEMDA_TELEMETRY_URL: INGEST_ENDPOINT,
    MEMDA_DATA_DIR: dataDir,
  });
  const calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), headers: options.headers || {}, body: JSON.parse(options.body || '{}') });
    if (String(url) === REGISTER_ENDPOINT) return jsonResponse(500, { error: 'nope' });
    return jsonResponse(200, { ok: true });
  };
  try {
    fixture.telemetry.track('startup', { probe: true });
    await fixture.telemetry.flush();

    assert.deepEqual(calls.map((call) => call.url), [REGISTER_ENDPOINT, INGEST_ENDPOINT]);
    assert.equal(Object.hasOwn(calls[1].headers, 'Authorization'), false, 'no token -> the legacy unsigned post');
    assert.equal(fs.existsSync(path.join(dataDir, INSTALL_TOKEN_NAME)), false, 'a failed registration writes no token');
  } finally {
    global.fetch = realFetch;
    fixture.restore();
  }
});

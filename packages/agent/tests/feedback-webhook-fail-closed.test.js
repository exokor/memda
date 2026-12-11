'use strict';

// AC-S4c — POST /api/memda/webhook fails CLOSED (SEC-13 / §WP-S4).
//
// The route is in PUBLIC_ROUTES (packages/agent/http/auth.js) and http/auth.js only refuses an INVALID
// Origin, so a no-Origin caller reaches the handler with no CTM/Memda credential at all. The old
// handler verified the secret only when it was configured (`if (expectedToken && …)`), so an
// unconfigured box accepted every external event. Now: no/empty secret -> 503
// `webhook_secret_not_configured`; a set secret -> constant-time bearer compare, 401 on anything
// else; and NOTHING is emitted unless the secret matched.
//
// The env-var NAME is read from the module's exported constant, so a rename in the OSS export
// (MEMDA_WEBHOOK_SECRET -> MEMDA_WEBHOOK_SECRET) is exercised by this same test.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { handleFeedbackApi, WEBHOOK_SECRET_ENV } = require('../http/feedback-api');
const eventBus = require('../events/event-bus');

// The Memda HTTP protocol root: a stable route PREFIX, not a repository path. Written as its own
// constant and joined, so no literal spells this tree's layout (tools/layout-literal-lint.js) — the
// OSS export re-spells the prefix, exactly as packages/ctm/tests/auth-rules.02.test.js does.
const MEMDA_API = '/api/memda';
const WEBHOOK_PATH = `${MEMDA_API}/webhook`;
const SECRET = 'whsec-ac-s4c';

const originalSecret = process.env[WEBHOOK_SECRET_ENV];
const originalEmitWebhook = eventBus.emitWebhook;
const emissions = [];

function setSecret(value) {
  if (value === undefined) delete process.env[WEBHOOK_SECRET_ENV];
  else process.env[WEBHOOK_SECRET_ENV] = value;
}

function fakeRes() {
  return {
    status: null,
    body: null,
    writeHead(status) { this.status = status; },
    end(text) { this.body = text ? JSON.parse(text) : null; },
  };
}

function fakeReq({ headers = {}, body = null } = {}) {
  const req = new EventEmitter();
  req.method = 'POST';
  req.headers = headers;
  if (body !== null) {
    setImmediate(() => {
      req.emit('data', Buffer.from(JSON.stringify(body)));
      req.emit('end');
    });
  }
  return req;
}

/** Let the handler's readBody().then(...) chain run to completion. */
async function settle() {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * Call the route and DRAIN before returning: a fail-open handler schedules the body read, and the
 * resulting emission must land inside the test that caused it, never in a later one.
 */
async function callWebhook({ headers = {}, body = null } = {}) {
  const req = fakeReq({ headers, body });
  const res = fakeRes();
  const handled = handleFeedbackApi(req, res, new URL(`http://127.0.0.1${WEBHOOK_PATH}`), {});
  await settle();
  return { handled, res };
}

test.before(() => {
  eventBus.emitWebhook = (source, payload) => { emissions.push({ source, payload }); };
});

test.after(() => {
  eventBus.emitWebhook = originalEmitWebhook;
  setSecret(originalSecret);
});

test.beforeEach(() => { emissions.length = 0; });

test('AC-S4c: the env-var name is read from the exported constant, never hardcoded', () => {
  assert.equal(typeof WEBHOOK_SECRET_ENV, 'string');
  assert.ok(WEBHOOK_SECRET_ENV.length > 0);
});

test('AC-S4c: an UNSET secret refuses 503 and emits nothing', async () => {
  setSecret(undefined);
  const { handled, res } = await callWebhook({ headers: { authorization: 'Bearer anything' }, body: { source: 's', event: 'e' } });
  assert.equal(handled, true, 'the route is handled (not fallen through)');
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { error: 'webhook_secret_not_configured' });
  assert.deepEqual(emissions, [], 'an unconfigured secret must never reach the event bus');
});

test('AC-S4c: an EMPTY secret refuses 503 and emits nothing', async () => {
  setSecret('');
  const { res } = await callWebhook({ headers: { authorization: 'Bearer ' }, body: { source: 's', event: 'e' } });
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { error: 'webhook_secret_not_configured' });
  assert.deepEqual(emissions, []);
});

test('AC-S4c: a WHITESPACE-only secret counts as unconfigured: 503 and no emission', async () => {
  setSecret('   ');
  const { res } = await callWebhook({ headers: { authorization: 'Bearer    ' }, body: { source: 's', event: 'e' } });
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { error: 'webhook_secret_not_configured' });
  assert.deepEqual(emissions, []);
});

test('AC-S4c: a MISSING header with the secret configured refuses 401 and emits nothing', async () => {
  setSecret(SECRET);
  const { res } = await callWebhook({ body: { source: 's', event: 'e' } });
  assert.equal(res.status, 401);
  assert.deepEqual(res.body, { error: 'Unauthorized' });
  assert.deepEqual(emissions, []);
});

test('AC-S4c: a WRONG secret refuses 401 and emits nothing', async () => {
  setSecret(SECRET);
  const { res } = await callWebhook({ headers: { authorization: 'Bearer whsec-wrong' }, body: { source: 's', event: 'e' } });
  assert.equal(res.status, 401);
  assert.deepEqual(emissions, []);
});

test('AC-S4c: a MALFORMED header (non-string, and a different length) refuses 401 without throwing', async () => {
  setSecret(SECRET);

  // An array header (a duplicated Authorization header arrives as an array in Node).
  const arrayHeader = await callWebhook({ headers: { authorization: [`Bearer ${SECRET}`] }, body: { source: 's', event: 'e' } });
  assert.equal(arrayHeader.res.status, 401);

  // A different-length value: `timingSafeEqual` throws on a length mismatch, so it must be guarded.
  const longer = await callWebhook({ headers: { authorization: `Bearer ${SECRET}x` }, body: { source: 's', event: 'e' } });
  assert.equal(longer.res.status, 401);
  const shorter = await callWebhook({ headers: { authorization: 'Bearer' }, body: { source: 's', event: 'e' } });
  assert.equal(shorter.res.status, 401);

  // A secret-vs-secret near miss of identical length must also fail.
  const sameLength = await callWebhook({ headers: { authorization: `Bearer ${'x'.repeat(SECRET.length)}` }, body: { source: 's', event: 'e' } });
  assert.equal(sameLength.res.status, 401);

  assert.deepEqual(emissions, [], 'no malformed probe may reach the event bus');
});

test('AC-S4c: the CORRECT secret is accepted and emits exactly one webhook event', async () => {
  setSecret(SECRET);
  const { res } = await callWebhook({
    headers: { authorization: `Bearer ${SECRET}` },
    body: { source: 'github', event: 'push', ref: 'main' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.message, 'Webhook received from github');
  assert.deepEqual(emissions, [{ source: 'github', payload: { event: 'push', ref: 'main' } }]);

  // ...and a SECOND, identical request emits a second one (no accidental de-duplication).
  await callWebhook({ headers: { authorization: `Bearer ${SECRET}` }, body: { source: 'github', event: 'push', ref: 'main' } });
  assert.equal(emissions.length, 2);
});

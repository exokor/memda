'use strict';

// The real-life approvals ROUTES — POST/GET/revoke over an in-memory SQLite handle and a
// fake JSON body / response recorder. No port is opened, no `claude`/`codex`/`gh`/`gemini` process is
// ever spawned, and no real CTM is contacted (the store is an in-memory better-sqlite3 handle, exactly
// the fixture tests/program-forward-outbox.test.js uses for its sibling core table). Every fixture uses
// visibly SYNTHETIC placeholders.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const synthetic = require('@memda/shared/test-synthetic');
const route = require('../lib/real-life/approvals-route');
const store = require('../lib/real-life/approvals-store');
const basis = require('../lib/real-life/approval-basis');

// The runtime bearer the handlers read comes from the env; set/restore it inside hooks so no test
// file mutates `process.env` at module top level (lint/test-env-mutation.config.json).
const TOKEN = 'synthetic-test-bearer';
let SAVED_TOKEN;
before(() => {
  SAVED_TOKEN = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = TOKEN;
});
after(() => {
  if (SAVED_TOKEN === undefined) delete process.env.CTM_TOKEN;
  else process.env.CTM_TOKEN = SAVED_TOKEN;
});

const REPO = '/synthetic/repo';
const REL = 'tests/fixtures/example-place.txt';
const VALUE = synthetic.place(0); // 'Exampleville'
const HASH = basis.valueSha256Of(VALUE);

function req({ method = 'POST', body, headers = {}, url = '/api/real-life/approvals' } = {}) {
  return {
    method,
    url,
    headers: { authorization: `Bearer ${TOKEN}`, 'x-ctm-session-id': 'sess-bearer-1', ...headers },
    body: body === undefined ? '' : JSON.stringify(body),
  };
}

function recorder() {
  return { status: null, payload: null };
}

/** Configure the route with fakes; `db` is the in-memory handle and readers are injected. */
function configure({ db, ownerEvidence, rulingsFor } = {}) {
  route.configure({
    db,
    readJsonRequestBody: async (request) => (request.body ? JSON.parse(request.body) : {}),
    sendJsonResponse: (res, status, payload) => { res.status = status; res.payload = payload; },
    ownerEvidence,
    rulingsFor,
  });
}

/** The human-row evidence that carries exactly `words`. */
function evidenceFor(words) {
  return async () => ({ transcriptRows: [{ text: words, at: '2026-01-01T00:00:00.000Z', provenance: 'human', row_ref: 'row-1' }], programmaticSubmissions: [] });
}

function bodyFor(overrides = {}) {
  return {
    repo_root: REPO, path: REL, family: 'place', value_sha256: HASH,
    owner_words: `Approve ${REL} — the value is ${VALUE}`, ...overrides,
  };
}

const H = route._handlers();

test('POST with owner_words naming the path mints a 201 owner_words approval', async () => {
  const db = new Database(':memory:');
  const body = bodyFor();
  configure({ db, ownerEvidence: evidenceFor(body.owner_words) });
  const res = recorder();
  await H.handlePostApproval(req({ body }), res);
  assert.equal(res.status, 201);
  assert.match(res.payload.id, /^rla_[0-9a-f]{16}$/);
  assert.equal(res.payload.basis, 'owner_words');
});

test('an identical active key returns 200 with the existing id (idempotent), not a second row', async () => {
  const db = new Database(':memory:');
  const body = bodyFor();
  configure({ db, ownerEvidence: evidenceFor(body.owner_words) });
  const first = recorder();
  await H.handlePostApproval(req({ body }), first);
  const second = recorder();
  await H.handlePostApproval(req({ body }), second);
  assert.equal(second.status, 200);
  assert.equal(second.payload.id, first.payload.id);
  const count = db.prepare('SELECT COUNT(*) AS n FROM real_life_approvals').get().n;
  assert.equal(count, 1);
  // a DIFFERENT value_sha256 for the same path/family is a new key
  const otherValue = synthetic.place(1);
  const otherBody = bodyFor({ value_sha256: basis.valueSha256Of(otherValue), owner_words: `Approve ${REL} — the value is ${otherValue}` });
  configure({ db, ownerEvidence: evidenceFor(otherBody.owner_words) });
  const third = recorder();
  await H.handlePostApproval(req({ body: otherBody }), third);
  assert.equal(third.status, 201);
  assert.notEqual(third.payload.id, first.payload.id);
});

test('requested_by_session is the bearer caller, never the body-supplied one', async () => {
  const db = new Database(':memory:');
  const body = bodyFor({ requested_by_session: 'sess-evil', caller: 'sess-evil' });
  configure({ db, ownerEvidence: evidenceFor(body.owner_words) });
  const res = recorder();
  await H.handlePostApproval(req({ body }), res);
  assert.equal(res.status, 201);
  const row = store.getApprovalById(db, res.payload.id);
  assert.notEqual(row.requested_by_session, 'sess-evil');
  assert.equal(row.requested_by_session, 'sess-bearer-1');
});

test('a programmatic-only match is 409 approval_unbased/programmatic_match', async () => {
  const db = new Database(':memory:');
  const body = bodyFor();
  configure({
    db,
    ownerEvidence: async () => ({
      transcriptRows: [{ text: body.owner_words, at: '2026-01-01T00:00:00.000Z', provenance: 'human', row_ref: 'row-1' }],
      programmaticSubmissions: [{ text: body.owner_words, at: Date.parse('2026-01-01T00:00:00.000Z') }],
    }),
  });
  const res = recorder();
  await H.handlePostApproval(req({ body }), res);
  assert.equal(res.status, 409);
  assert.deepEqual(res.payload, { error: 'approval_unbased', reason: 'programmatic_match' });
});

test('no reader configured refuses 503 approval_evidence_unavailable', async () => {
  const db = new Database(':memory:');
  configure({ db });
  const res = recorder();
  await H.handlePostApproval(req({ body: bodyFor() }), res);
  assert.equal(res.status, 503);
  assert.equal(res.payload.error, 'approval_evidence_unavailable');
});

test('an active ruling naming the file mints a 201 ruling approval', async () => {
  const db = new Database(':memory:');
  configure({ db, rulingsFor: () => [{ id: 'ruling-1', textVerbatim: `The synthetic fixture ${REL} is pre-approved.` }] });
  const res = recorder();
  await H.handlePostApproval(req({ body: bodyFor({ owner_words: '' }) }), res);
  assert.equal(res.status, 201);
  assert.equal(res.payload.basis, 'ruling');
  assert.equal(res.payload.basis_ref, 'ruling-1');
  // Basis 2 copies the ruling's verbatim text into the NOT NULL owner_words column
  const row = store.getApprovalById(db, res.payload.id);
  assert.equal(row.owner_words, `The synthetic fixture ${REL} is pre-approved.`);
});

test('revoke sets revoked_at and GET then reports revoked:true', async () => {
  const db = new Database(':memory:');
  const body = bodyFor();
  configure({ db, ownerEvidence: evidenceFor(body.owner_words) });
  const created = recorder();
  await H.handlePostApproval(req({ body }), created);
  const id = created.payload.id;

  const revoked = recorder();
  await H.handlePostRevoke(req({ url: `/api/real-life/approvals/${id}/revoke`, body: { reason: 'no longer needed', owner_words: body.owner_words } }), revoked, id);
  assert.equal(revoked.status, 200);
  assert.deepEqual(revoked.payload, { id, revoked: true });

  const got = recorder();
  await H.handleGetApproval(req({ method: 'GET', url: `/api/real-life/approvals/${id}` }), got, id);
  assert.equal(got.status, 200);
  assert.equal(got.payload.revoked, true);
});

test('a revoke with no basis is 409 like POST', async () => {
  const db = new Database(':memory:');
  const body = bodyFor();
  configure({ db, ownerEvidence: evidenceFor(body.owner_words) });
  const created = recorder();
  await H.handlePostApproval(req({ body }), created);
  const id = created.payload.id;
  // the revoking caller supplies words that name nothing -> quote_names_no_example
  const words = 'Just undo it please';
  configure({ db, ownerEvidence: evidenceFor(words) });
  const revoked = recorder();
  await H.handlePostRevoke(req({ url: `/api/real-life/approvals/${id}/revoke`, body: { reason: 'x', owner_words: words } }), revoked, id);
  assert.equal(revoked.status, 409);
  assert.equal(revoked.payload.error, 'approval_unbased');
});

test('with CTM_REAL_LIFE_APPROVALS=0 every route answers 404 not_enabled', async () => {
  const saved = process.env.CTM_REAL_LIFE_APPROVALS;
  process.env.CTM_REAL_LIFE_APPROVALS = '0';
  try {
    const db = new Database(':memory:');
    configure({ db, ownerEvidence: evidenceFor('anything') });
    const created = recorder();
    await H.handlePostApproval(req({ body: bodyFor() }), created);
    assert.equal(created.status, 404);
    assert.deepEqual(created.payload, { error: 'not_enabled' });

    const got = recorder();
    await H.handleGetApproval(req({ method: 'GET' }), got, 'rla_deadbeefdeadbeef');
    assert.equal(got.status, 404);
    assert.deepEqual(got.payload, { error: 'not_enabled' });

    const revoked = recorder();
    await H.handlePostRevoke(req({ method: 'POST' }), revoked, 'rla_deadbeefdeadbeef');
    assert.equal(revoked.status, 404);
    assert.deepEqual(revoked.payload, { error: 'not_enabled' });
  } finally {
    if (saved === undefined) delete process.env.CTM_REAL_LIFE_APPROVALS;
    else process.env.CTM_REAL_LIFE_APPROVALS = saved;
  }
});

test('GET never returns owner_words', async () => {
  const db = new Database(':memory:');
  const body = bodyFor();
  configure({ db, ownerEvidence: evidenceFor(body.owner_words) });
  const created = recorder();
  await H.handlePostApproval(req({ body }), created);
  const got = recorder();
  await H.handleGetApproval(req({ method: 'GET' }), got, created.payload.id);
  assert.deepEqual(Object.keys(got.payload).sort(), ['family', 'id', 'path', 'repo_root', 'revoked', 'value_sha256'].sort());
  assert.equal('owner_words' in got.payload, false);
});

test('a missing approval answers 404, and an unauthenticated caller answers 401', async () => {
  const db = new Database(':memory:');
  configure({ db, ownerEvidence: evidenceFor('x') });
  const missing = recorder();
  await H.handleGetApproval(req({ method: 'GET' }), missing, 'rla_0000000000000000');
  assert.equal(missing.status, 404);

  const unauth = recorder();
  await H.handleGetApproval(req({ method: 'GET', headers: { authorization: 'Bearer wrong' } }), unauth, 'rla_0000000000000000');
  assert.equal(unauth.status, 401);
});

test('the production configure path resolves the core handle through dbModule', async () => {
  const db = new Database(':memory:');
  // dbModule.dbFor('programs') is the production path (the handle lib/api/session-asks.js#coreHandle uses).
  const forCalls = [];
  route.configure({
    dbModule: { dbFor: (domain) => { forCalls.push(domain); return db; } },
    readJsonRequestBody: async (request) => (request.body ? JSON.parse(request.body) : {}),
    sendJsonResponse: (res, status, payload) => { res.status = status; res.payload = payload; },
    ownerEvidence: evidenceFor(bodyFor().owner_words),
  });
  const viaDbFor = recorder();
  await H.handlePostApproval(req({ body: bodyFor() }), viaDbFor);
  assert.equal(viaDbFor.status, 201);
  assert.ok(forCalls.includes('programs'), 'the store handle must come from dbFor(programs)');
  assert.ok(forCalls.every((d) => d === 'programs'), 'dbFor is only ever asked for the programs domain');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM real_life_approvals').get().n, 1);

  // getDomainDb('core') is the fallback when the module exposes no dbFor.
  const coreCalls = [];
  const db2 = new Database(':memory:');
  route.configure({
    dbModule: { getDomainDb: (domain) => { coreCalls.push(domain); return db2; } },
    readJsonRequestBody: async (request) => (request.body ? JSON.parse(request.body) : {}),
    sendJsonResponse: (res, status, payload) => { res.status = status; res.payload = payload; },
    ownerEvidence: evidenceFor(bodyFor().owner_words),
  });
  const viaCore = recorder();
  await H.handlePostApproval(req({ body: bodyFor() }), viaCore);
  assert.equal(viaCore.status, 201);
  assert.ok(coreCalls.includes('core'), 'the store handle must come from getDomainDb(core)');
  assert.ok(coreCalls.every((d) => d === 'core'), 'getDomainDb is only ever asked for the core domain');
  assert.equal(db2.prepare('SELECT COUNT(*) AS n FROM real_life_approvals').get().n, 1);
});

test('APPROVAL_ROUTES is the three route rows', () => {
  const shapes = route.APPROVAL_ROUTES.map((r) => (r.path ? `${r.method} ${r.path}` : `${r.method} ${r.regex}`));
  assert.deepEqual(shapes, [
    'POST /api/real-life/approvals',
    'GET /^\\/api\\/real-life\\/approvals\\/([^/]+)$/',
    'POST /^\\/api\\/real-life\\/approvals\\/([^/]+)\\/revoke$/',
  ]);
});

// @test-inputs: ../lib/program/grants.js ../lib/program/implicit-go.js ../lib/storage/program-store.js ../lib/api/programs.js
'use strict';

// A `target_not_named` refusal for action 'other' now carries `say` — the exact normalized, lowercased
// description the owner's quote must contain. For action 'other' the quote must name the WHOLE
// normalized description, so a prose description can never be named, and the bare reason never told the
// caller what phrase WOULD work. The matching rule is unchanged.
//
// An `other` grant with a long description refuses `target_not_named` and returns `say` equal to
// the normalized description; a quote that DOES contain it still activates. Every other action keeps its
// existing bare refusal shape.
//
// Tier: unit — in-memory better-sqlite3 through the real program store, an injected evidence reader and a
// fake clock. No port, no timer, no real transcript.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const Database = require('better-sqlite3');

const grantsModule = require('../lib/program/grants');
const { createProgramStore } = require('../lib/storage/program-store');
const programsApi = require('../lib/api/programs');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const EM = 'sess-em-other';
const TL = 'sess-tl-other';
const T0 = 1_700_000_000_000;
const LONG_DESCRIPTION = 'write the local config file at ~/.memda/config.json';
const LONG_QUOTE = 'yes, go ahead and do the read-only check';

function programWorld({ ownerEvidence } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-other', title: 'Program', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}',
    createdAt: '2026-12-05T00:00:00.000Z',
  }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane', title: 'Lane', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: TL,
    createdAt: '2026-12-05T00:00:00.000Z',
  }).ticket_id;
  mutate('programMemberUpsert', { ctmSessionId: TL, programId, role: 'tl', ticketId, joinedAt: '2026-12-05T00:00:00.000Z' });
  mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: '2026-12-05T00:00:00.000Z' });
  const clock = { t: T0 };
  const grants = grantsModule.createGrants({ store: mutate, db, now: () => clock.t, ...(ownerEvidence ? { ownerEvidence } : {}) });
  return { db, grants, programId, store };
}

/** The caller's own transcript carries the quote as a human row (rules 1/2 hold), no ledger entries. */
function evidenceCarrying(text) {
  return async () => ({
    transcriptRows: [{ text, at: new Date(T0 - 60_000).toISOString(), provenance: 'human', row_ref: 'r-owner' }],
    programmaticSubmissions: [],
  });
}

test('an `other` grant whose quote does not name the description refuses with `say` = the normalized description', async () => {
  const w = programWorld({ ownerEvidence: evidenceCarrying(LONG_QUOTE) });
  const out = await w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, granteeSessionId: TL, action: 'other',
    target: { description: LONG_DESCRIPTION }, quote: LONG_QUOTE,
  });
  assert.equal(out.state, 'pending', JSON.stringify(out));
  assert.equal(out.reason, 'target_not_named');
  assert.equal(out.say, LONG_DESCRIPTION, 'the caller is told the exact phrase the quote must contain');
});

test('`say` is the NORMALIZED, lowercased description (whitespace collapsed) — the same rule the matcher uses', async () => {
  const DESCRIPTION = '  Write   ~/.memda/Config.JSON  (append)  ';
  const NORMALIZED = 'write ~/.memda/config.json (append)';
  const miss = programWorld({ ownerEvidence: evidenceCarrying('yes please') });
  const out = await miss.grants.requestGrant({
    programId: miss.programId, emSessionId: EM, granteeSessionId: TL, action: 'other',
    target: { description: DESCRIPTION }, quote: 'yes please',
  });
  assert.equal(out.reason, 'target_not_named');
  assert.equal(out.say, NORMALIZED);
  // The rule itself is unchanged: a quote that DOES contain the whole normalized description activates.
  const hitQuote = 'ok please Write ~/.memda/Config.JSON (append) now';
  const hit = programWorld({ ownerEvidence: evidenceCarrying(hitQuote) });
  assert.equal(
    (await hit.grants.requestGrant({
      programId: hit.programId, emSessionId: EM, granteeSessionId: TL, action: 'other',
      target: { description: DESCRIPTION }, quote: hitQuote,
    })).state,
    'active',
  );
});

test('only action `other` carries `say` — every other action keeps its bare refusal shape', async () => {
  const w = programWorld({ ownerEvidence: evidenceCarrying('push it whenever you like') });
  const push = await w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, granteeSessionId: TL, action: 'git_push',
    target: { remote_url: 'git@github.com:example-owner/alpha.git', ref: 'refs/heads/main', sha: 'a'.repeat(40) },
    quote: 'push it whenever you like',
  });
  assert.equal(push.state, 'pending');
  assert.equal(push.reason, 'target_not_named');
  assert.equal(push.say, undefined, 'git_push keeps its existing bare refusal');
});

// --- At the HTTP seam -------------------------------------------------------------------------

/** The `dbModule` double the route's configure() needs — the real program store over the world's `db`. */
function makeDbModule(w) {
  return {
    db: w.db, dbFor: () => w.db, getDomainDb: () => w.db,
    programStoreMutate: (op, args) => w.store.mutate(op, args),
    getSetting: (_key, def) => def, setSetting: () => {}, flushWal: () => {},
  };
}

/** The minimal `ServerResponse` double: captures the status and the JSON body. */
function responseRecorder() {
  return {
    status: 0, headers: null, body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

test('the shipped POST /api/programs/:id/grants response carries `say` (the allow-list forwards it)', async () => {
  const w = programWorld({ ownerEvidence: evidenceCarrying(LONG_QUOTE) });
  // Configure the REAL programs API with the world's grants (so the evidence seam is the world's) and a
  // body reader for the POST. `ctmProgramVia` is the forwarded-caller field the bearer door trusts; a
  // forged header alone never opens it (tests/program-tl-forward.test.js), and dispatchInternal is what
  // stamps it in production — this test stands in for that caller.
  programsApi.configure({
    dbModule: makeDbModule(w),
    grants: w.grants,
    readJsonRequestBody: async (req) => JSON.parse(req.rawBody || '{}'),
  });
  const req = {
    method: 'POST',
    headers: { 'x-ctm-session-id': EM },
    ctmProgramVia: 'test',
    rawBody: JSON.stringify({
      action: 'other', grantee_session_id: TL,
      target: { description: LONG_DESCRIPTION }, quote: LONG_QUOTE,
    }),
  };
  const res = responseRecorder();
  await programsApi._handlers().handlePostGrantRequest(req, res, w.programId);
  assert.equal(res.status, 200, res.body);
  const body = JSON.parse(res.body);
  assert.equal(body.state, 'pending');
  assert.equal(body.reason, 'target_not_named');
  assert.equal(body.say, LONG_DESCRIPTION, 'the HTTP response allow-list forwarded `say`');
});

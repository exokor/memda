// @test-inputs: ../../../lib/program/grants.js ../../../lib/program/events.js ../../../lib/storage/program-store.js ../../../lib/migrations/v64-program-store.js ../../../lib/api/programs.js ../../../lib/auth-rules.js ../../../lib/db-domain-tables.js ../../../lib/conversation-store-v2.js ../../../lib/program/transcript-recent.js ../../../lib/remote-relay-store.js ../../../../shared/conversation-provenance.js ../../../lib/api/programs/ ../../../lib/auth-rules/ ../../../lib/program/events/
'use strict';
const S = require('../state');
const pworld = require('../parts/01-world');
const assert = require('node:assert/strict');
const test = require('node:test');
const EM = 'sess-em';
const TL = 'sess-tl';
const STRANGER = 'sess-stranger';
const T0 = 1_700_000_000_000;
const GIT_URL_SSH = 'git@github.com:owner/repo.git';
const GIT_URL_HTTPS = 'https://GitHub.com/owner/repo/';
const OWNER_QUOTE = 'push memda-oss 00000000';



test('the owner-words activation delivers EXACTLY ONE grant.issued to the grantee lane', async () => {
  const dep = pworld.evidenceDep({ transcriptRows: [{ text: S.HUMAN_ROW_TEXT, at: new Date(T0).toISOString(), provenance: 'human', row_ref: 'row_1' }] });
  const w = pworld.world({ ownerEvidence: dep });
  const handlers = pworld.configureRoutes(w);
  const { router, calls } = pworld.routedEvents(w);
  S.programsApi.setEventRouter(router);

  const res = pworld.responseRecorder();
  await pworld.withRuntimeToken('the-token', async () => handlers.handlePostGrantRequest(
    pworld.jsonReq({ ctm_session_id: EM, grantee_session_id: TL, action: 'git_push', target: S.QUOTED_TARGET, quote: OWNER_QUOTE },
      { bearer: 'the-token' }), res, w.programId));
  assert.equal(res.status, 200);
  const created = JSON.parse(res.body);
  assert.equal(created.state, 'active', 'the owner\'s own words activated it');

  const rows = pworld.grantEventRows(w);
  assert.equal(rows.length, 1, 'exactly one event — never the EM, never another lane');
  assert.equal(rows[0].kind, 'grant.issued');
  assert.equal(rows[0].target_ctm_session_id, TL, 'the grantee is the target');
  assert.equal(rows[0].program_id, w.programId);
  assert.deepEqual(JSON.parse(rows[0].payload_json), { grant_id: created.id }, 'the payload carries the id alone');

  // …and the drain turns that row into CTM's own rendered line, target summary and all.
  const summary = await router.drainOnce();
  assert.equal(summary.delivered, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, TL);
  assert.match(
    calls[0].text,
    new RegExp(`- \\[CTM owner grant ${created.id}\\] The owner approved git_push git@github.com:owner/repo.git 00000000aaaa -> refs/heads/main: "push memda-oss 00000000" \\(${new Date(T0).toISOString()}\\)\\. Verify with memda_program_grant_check before acting; it is valid until `),
  );
});

test('the owner-click approval delivers the same single event — and a pending request or a deny delivers none', async () => {
  const w = pworld.world();
  const handlers = pworld.configureRoutes(w);
  const { router } = pworld.routedEvents(w);
  S.programsApi.setEventRouter(router);

  // A request WITHOUT owner words (no ownerEvidence dep): pending, so nothing is delivered yet.
  const pending = pworld.responseRecorder();
  await pworld.withRuntimeToken('the-token', async () => handlers.handlePostGrantRequest(
    pworld.jsonReq({ ctm_session_id: EM, grantee_session_id: TL, action: 'git_push', target: S.GIT_TARGET, quote: 'push it' },
      { bearer: 'the-token' }), pending, w.programId));
  assert.equal(JSON.parse(pending.body).state, 'pending');
  assert.deepEqual(pworld.grantEventRows(w), [], 'a pending grant is never delivered — the owner card is the path');

  // The owner clicks Approve on their own card.
  const added = await pworld.requestGitGrant(w);
  const card = pworld.responseRecorder();
  await handlers.handleGetGrantCard(pworld.ownerGet(), card, added.id);
  const ok = pworld.responseRecorder();
  await handlers.handlePostGrantDecision(
    pworld.ownerJsonReq({ nonce: JSON.parse(card.body).nonce }), ok, added.id, 'approve');
  assert.equal(ok.status, 200);

  const rows = pworld.grantEventRows(w);
  assert.equal(rows.length, 2, 'grant.issued to the lane + grant.decided to the requesting EM');
  assert.equal(rows[0].target_ctm_session_id, TL);
  assert.equal(rows[0].kind, 'grant.issued');
  assert.deepEqual(JSON.parse(rows[0].payload_json), { grant_id: added.id });
  assert.equal(rows[1].kind, 'grant.decided');
  assert.equal(rows[1].target_ctm_session_id, EM, 'the requesting EM is told the owner already decided');
  assert.deepEqual(JSON.parse(rows[1].payload_json), { grant_id: added.id }, 'the payload carries the id alone');

  // A DENY never delivers: the grant is withheld, so the lane must not see an approval-shaped line.
  const denied = await pworld.requestGitGrant(w, { target: { ...S.GIT_TARGET, sha: 'f'.repeat(40) } });
  const denyCard = pworld.responseRecorder();
  await handlers.handleGetGrantCard(pworld.ownerGet(), denyCard, denied.id);
  const denyRes = pworld.responseRecorder();
  await handlers.handlePostGrantDecision(
    pworld.ownerJsonReq({ nonce: JSON.parse(denyCard.body).nonce }), denyRes, denied.id, 'deny');
  assert.equal(denyRes.status, 200);
  const afterDeny = pworld.grantEventRows(w);
  assert.equal(afterDeny.filter((r) => r.kind === 'grant.issued').length, 1, 'deny delivered nothing to the lane');
  assert.equal(afterDeny.length, 3);
  assert.equal(afterDeny[2].kind, 'grant.decided');
  assert.equal(afterDeny[2].target_ctm_session_id, EM, 'the EM is told of a deny too');

  // The owner's card read carries both decisions as `recent` (newest first); another EM sees neither.
  const recentFor = (session) => require('../../../lib/program/grant-decided').recentGrantsForSession(w.db, session, Date.parse(pworld.grantRow(w.db, denied.id).updated_at) + 1000);
  const recent = recentFor(EM);
  // Newest first is `updated_at DESC, id DESC`: two clicks in the same timestamp tie on updated_at and
  // fall back to the (random) id, so derive the expected order from the stored rows, not the click order.
  const newestFirst = [denied.id, added.id].map((id) => pworld.grantRow(w.db, id))
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)) || String(b.id).localeCompare(String(a.id)))
    .map((row) => [row.id, row.state]);
  assert.deepEqual(newestFirst.map(([, state]) => state).sort(), ['active', 'denied']);
  assert.deepEqual(recent.map((r) => [r.id, r.state]), newestFirst);
  assert.equal(recent.find((r) => r.id === added.id).decided_via, 'desktop', 'an owner-session click reads as the desktop');
  assert.deepEqual(recentFor('sess-other-em'), []);
});

test('a caller that never configured a router still gets its 200 — delivery is additive, never a route failure', async () => {
  const w = pworld.world();
  const handlers = pworld.configureRoutes(w);
  S.programsApi.setEventRouter(null); // the unit-test / events-off shape
  const res = pworld.responseRecorder();
  await pworld.withRuntimeToken('the-token', async () => handlers.handlePostGrantRequest(
    pworld.jsonReq({ ctm_session_id: EM, grantee_session_id: TL, action: 'git_push', target: S.QUOTED_TARGET, quote: OWNER_QUOTE },
      { bearer: 'the-token' }), res, w.programId));
  assert.equal(res.status, 200);
  assert.deepEqual(pworld.grantEventRows(w), [], 'no router, no rows — and no error either');
});

// --- the db-owner PROMISE store (the production shape) ---------------------------------------------
// The live bug this file is about: with the db-owner worker answering promises, `result.changes` read
// `undefined`, so the owner's Approve answered 409 `not_pending` while the ROW really became `active`,
// and every created id (`requestGrant`, `programGrantCreate`) came back `undefined`. These tests run
// the same doors over that shape, so an un-awaited read is a failure rather than an invisible one.

test('over a promise-answering store requestGrant, attestOwnerClick and denyGrant answer their real results', async () => {
  const w = pworld.world({ promisedStore: true });

  // requestGrant — the minted id is the store's, never a pending promise's `undefined`.
  const added = await pworld.requestGitGrant(w);
  assert.match(String(added.id), /^g_/, 'the id is read off the resolved promise');
  assert.equal(added.state, 'pending', 'and the EM\'s request is still never self-activating');
  assert.equal(pworld.grantRow(w.db, added.id).state, 'pending');
  assert.equal(pworld.grantRow(w.db, added.id).quote, 'push memda-oss 00000000');

  // attestOwnerClick — THE read that produced the 409: `changes` off the promise.
  assert.deepEqual(await pworld.approve(w, added.id), { ok: true });
  assert.equal(pworld.grantRow(w.db, added.id).state, 'active');
  assert.equal((await pworld.checkGit(w, added.id)).reason, 'ok', 'and the grantee sees the active grant');

  // denyGrant — the same `changes` read on the other branch.
  const denied = await pworld.requestGitGrant(w, { target: { ...S.GIT_TARGET, sha: '9'.repeat(40) } });
  assert.deepEqual(await w.grants.denyGrant({ id: denied.id, by: 'owner' }), { ok: true, changes: 1 });
  assert.equal(pworld.grantRow(w.db, denied.id).state, 'denied');
  assert.equal((await pworld.checkGit(w, denied.id, { ...S.GIT_TARGET, sha: '9'.repeat(40) })).reason, 'denied');

  // consumeGrant — the guarded UPDATE's own result is read, not a promise.
  const spend = await pworld.requestGitGrant(w, { target: { ...S.GIT_TARGET, sha: '1'.repeat(40) } });
  await pworld.approve(w, spend.id);
  assert.deepEqual(await w.grants.consumeGrant({ id: spend.id, callerSessionId: TL, result: { ok: true } }),
    { ok: true, consumed_uses: 1 });
  assert.equal(pworld.grantRow(w.db, spend.id).state, 'consumed');
});

test('the owner\'s approve DOOR over the promise store is 200 and still delivers grant.issued', async () => {
  const w = pworld.world({ promisedStore: true });
  const handlers = pworld.configureRoutes(w);
  const { router } = pworld.routedEvents(w);
  S.programsApi.setEventRouter(router);

  const added = await pworld.requestGitGrant(w);
  const card = pworld.responseRecorder();
  await handlers.handleGetGrantCard(pworld.ownerGet(), card, added.id);
  const ok = pworld.responseRecorder();
  await handlers.handlePostGrantDecision(
    pworld.ownerJsonReq({ nonce: JSON.parse(card.body).nonce }), ok, added.id, 'approve');

  assert.equal(ok.status, 200, 'a promise store never turns the owner\'s click into 409 not_pending');
  assert.equal(JSON.parse(ok.body).state, 'active');
  assert.equal(pworld.grantRow(w.db, added.id).state, 'active');

  const rows = pworld.grantEventRows(w);
  assert.equal(rows.filter((r) => r.kind === 'grant.issued').length, 1, 'routeGrantIssued ran: exactly one grant.issued, for the grantee lane');
  assert.equal(rows.length, 2, 'plus the grant.decided to the requesting EM');
  assert.equal(rows[1].kind, 'grant.decided');
  assert.equal(rows[1].target_ctm_session_id, EM);
  assert.equal(rows[0].kind, 'grant.issued');
  assert.equal(rows[0].target_ctm_session_id, TL);
  assert.deepEqual(JSON.parse(rows[0].payload_json), { grant_id: added.id });

  // …and a deny over the same store is 200 with nothing delivered.
  const withheld = await pworld.requestGitGrant(w, { target: { ...S.GIT_TARGET, sha: '2'.repeat(40) } });
  const denyCard = pworld.responseRecorder();
  await handlers.handleGetGrantCard(pworld.ownerGet(), denyCard, withheld.id);
  const denyRes = pworld.responseRecorder();
  await handlers.handlePostGrantDecision(
    pworld.ownerJsonReq({ nonce: JSON.parse(denyCard.body).nonce }), denyRes, withheld.id, 'deny');
  assert.equal(denyRes.status, 200);
  assert.equal(pworld.grantRow(w.db, withheld.id).state, 'denied');
  assert.equal(pworld.grantEventRows(w).filter((r) => r.kind === 'grant.issued').length, 1, 'deny delivered nothing to the lane');
});

S.READY_AT = new Date(T0 - 120_000).toISOString();
S.ROW_AT = new Date(T0 - 60_000).toISOString();
S.READY_TARGET = Object.freeze({
  report_id: 9, lane_session_id: TL, remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: S.SHA_A, created_at: S.READY_AT,
});
S.BOUND_TARGET = Object.freeze({ remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: S.SHA_A });

test('a bare go word binds to the READY report made before it — active, bound:ready_report', async () => {
  const dep = pworld.evidenceDep({
    transcriptRows: [{ text: 'yes, push', at: S.ROW_AT, provenance: 'human', row_ref: 'row_go' }],
    readyTargets: [S.READY_TARGET],
  });
  const w = pworld.world({ ownerEvidence: dep });
  const added = await pworld.requestGitGrant(w, { target: S.BOUND_TARGET, quote: 'yes, push' });

  assert.equal(added.state, 'active', 'the READY set was recorded before the words');
  assert.deepEqual(added.attestation, {
    kind: 'owner_words', at: new Date(T0).toISOString(), session_id: EM, row_ref: 'row_go', bound: 'ready_report', report_id: 9,
  });
  assert.deepEqual(dep.programIds, [w.programId], 'the reader is asked for THIS program (the binding is per program)');

  // The words buy exactly what a click buys: the lane can spend the grant.
  assert.equal((await pworld.checkGit(w, added.id, S.BOUND_TARGET)).valid, true);
  assert.equal((await w.grants.consumeGrant({ id: added.id, callerSessionId: TL })).ok, true);
});

test('the go stays pending for every way it can fail', async () => {
  // The words PRECEDE the READY report: nothing to bind to.
  let dep = pworld.evidenceDep({
    transcriptRows: [{ text: 'yes, push', at: S.ROW_AT, provenance: 'human', row_ref: 'r' }],
    readyTargets: [{ ...S.READY_TARGET, created_at: new Date(T0 - 30_000).toISOString() }],
  });
  let w = pworld.world({ ownerEvidence: dep });
  assert.deepEqual(
    { state: (await pworld.requestGitGrant(w, { target: S.BOUND_TARGET, quote: 'yes, push' })).state,
      reason: (await pworld.requestGitGrant(w, { target: S.BOUND_TARGET, quote: 'yes, push' })).reason },
    { state: 'pending', reason: 'target_not_named' },
  );

  // No action verb: "yes" alone is not a go.
  dep = pworld.evidenceDep({ transcriptRows: [{ text: 'yes indeed', at: S.ROW_AT, provenance: 'human', row_ref: 'r' }], readyTargets: [S.READY_TARGET] });
  w = pworld.world({ ownerEvidence: dep });
  assert.equal((await pworld.requestGitGrant(w, { target: S.BOUND_TARGET, quote: 'yes indeed' })).reason, 'target_not_named');

  // The words were TYPED programmatically (the EM quoting itself).
  dep = pworld.evidenceDep({
    transcriptRows: [{ text: 'yes, push', at: S.ROW_AT, provenance: 'human', row_ref: 'r' }],
    programmaticSubmissions: [{ text: 'yes, push', at: T0 }],
    readyTargets: [S.READY_TARGET],
  });
  w = pworld.world({ ownerEvidence: dep });
  assert.equal((await pworld.requestGitGrant(w, { target: S.BOUND_TARGET, quote: 'yes, push' })).reason, 'programmatic_match');

  // A target that is not in the READY set.
  dep = pworld.evidenceDep({ transcriptRows: [{ text: 'yes, push', at: S.ROW_AT, provenance: 'human', row_ref: 'r' }], readyTargets: [S.READY_TARGET] });
  w = pworld.world({ ownerEvidence: dep });
  assert.equal((await pworld.requestGitGrant(w, {
    target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: S.SHA_B }, quote: 'yes, push',
  })).reason, 'target_not_named');
  // The finer reason is what the pure helper answers, and what a board/EM surface can show.
  assert.equal(S.grantsModule.quoteBindsReady({
    action: 'git_push', target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: S.SHA_B },
    quoteNorm: 'yes, push', ownerAt: S.ROW_AT, readyTargets: [S.READY_TARGET],
  }).reason, 'not_in_ready_set');
});

test('quoteBindsReady and the switches are pure and default ON', () => {
  const base = { action: 'git_push', target: S.BOUND_TARGET, quoteNorm: 'yes, push', ownerAt: S.ROW_AT, readyTargets: [S.READY_TARGET] };
  assert.deepEqual(S.grantsModule.quoteBindsReady(base), { ok: true, reason: 'ok', report_id: 9 });
  assert.equal(S.grantsModule.quoteBindsReady({ ...base, ownerAt: new Date(T0 - 300_000).toISOString() }).reason, 'not_in_ready_set');
  assert.equal(S.grantsModule.quoteBindsReady({ ...base, ownerAt: null }).reason, 'not_in_ready_set', 'no owner timestamp cannot prove ordering');
  assert.equal(S.grantsModule.quoteBindsReady({ ...base, quoteNorm: 'yes please' }).reason, 'verb_missing');
  assert.equal(S.grantsModule.quoteBindsReady({ ...base, action: 'npm_publish' }).reason, 'verb_missing');
  assert.equal(S.grantsModule.goBindingEnabled(), true, 'default ON in source');
  assert.equal(S.grantsModule.standingGrantsEnabled(), true);
  assert.equal(process.env.CTM_PROGRAM_GO_BINDING, undefined, 'the test itself never sets the switch');
});

test('a standing go with a READY remote+ref becomes a program-wide, bounded standing grant', async () => {
  const dep = pworld.evidenceDep({
    transcriptRows: [{ text: "push, don't wait on me again", at: S.ROW_AT, provenance: 'human', row_ref: 'row_go' }],
    readyTargets: [S.READY_TARGET],
  });
  const w = pworld.world({ ownerEvidence: dep });
  const added = await w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, action: 'git_push', standing: true,
    target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main' }, quote: "push, don't wait on me again",
  });

  assert.equal(added.state, 'active', 'the standing phrase + a READY remote/ref attest it');
  assert.equal(added.attestation.bound, 'standing');
  const row = pworld.grantRow(w.db, added.id);
  assert.equal(row.grantee_session_id, S.grantsModule.standingGrantee(w.programId), 'the grantee is the PROGRAM, not one lane');
  assert.deepEqual(JSON.parse(row.target_json), { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', standing: true });
  assert.equal(Date.parse(row.expires_at) - T0, S.grantsModule.STANDING_DEFAULT_TTL_MS);
  assert.equal(S.grantsModule.STANDING_DEFAULT_TTL_MS, 24 * 60 * 60 * 1000);
  assert.equal(Number(row.max_uses), S.grantsModule.STANDING_DEFAULT_MAX_USES);

  // Any TL of the program may check a program-wide standing grant; a stranger still learns nothing.
  w.mutate('programMemberUpsert', {
    ctmSessionId: 'sess-tl-2', programId: w.programId, role: 'tl', ticketId: w.ticketId, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  const other = await w.grants.checkGrant({
    id: added.id, callerSessionId: 'sess-tl-2', action: 'git_push',
    target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: S.SHA_B },
  });
  assert.equal(other.valid, true, 'a standing target fixes remote + ref; the sha comes from the lane\'s READY report');
  assert.equal((await w.grants.checkGrant({
    id: added.id, callerSessionId: STRANGER, action: 'git_push', target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: S.SHA_B },
  })).reason, 'not_grantee');
  assert.equal((await w.grants.checkGrant({
    id: added.id, callerSessionId: TL, action: 'git_push', target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/other', sha: S.SHA_B },
  })).reason, 'target_mismatch', 'a different ref is a different action');
});

test('the standing path enforces its own bounds and its own phrase', async () => {
  // No standing phrase: the request cannot be standing, and a sha-less git_push target is invalid.
  const dep = pworld.evidenceDep({
    transcriptRows: [{ text: 'push it please', at: S.ROW_AT, provenance: 'human', row_ref: 'r' }],
    readyTargets: [S.READY_TARGET],
  });
  const w = pworld.world({ ownerEvidence: dep });
  const noPhrase = await w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, action: 'git_push', standing: true,
    target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main' }, quote: 'push it please',
  });
  assert.deepEqual(noPhrase, { id: noPhrase.id, state: 'pending', reason: 'standing_phrase_missing' });
  assert.equal(S.grantsModule.standingPhrase('push it, dont wait'), true);
  assert.equal(S.grantsModule.standingPhrase('push it, from now on'), true);
  assert.equal(S.grantsModule.standingPhrase('this is a company matter'), false, '"any" does not fire inside "company"');

  // A standing TTL / use count past its ceiling is refused, and a sha-less target needs `standing`.
  assert.equal(await pworld.throwCodeAsync(() => w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, action: 'git_push', standing: true,
    target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main' }, quote: "push, don't wait",
    ttlMs: S.grantsModule.STANDING_MAX_TTL_MS + 1,
  })), 'ttl_too_long');
  assert.equal(await pworld.throwCodeAsync(() => w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, action: 'git_push', standing: true,
    target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main' }, quote: "push, don't wait",
    maxUses: S.grantsModule.STANDING_MAX_MAX_USES + 1,
  })), 'max_uses_invalid');
  assert.equal(await pworld.throwCodeAsync(() => w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, granteeSessionId: TL, action: 'git_push',
    target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main' }, quote: 'push',
  })), 'target_invalid', 'without `standing`, a sha-less target is still invalid');
  assert.deepEqual(S.grantsModule.validateTarget('git_push', { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', standing: true }),
    { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', standing: true }, 'a standing target normalizes with standing:true');
  assert.throws(() => S.grantsModule.validateTarget('git_push', { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', standing: true, force: true }),
    (error) => error.code === 'not_grantable');
});

// Forgery meta-table: 20 generated quotes, none activates.
test('meta: 20 forged go words, none activates', async () => {
  const READY = { report_id: 1, lane_session_id: TL, remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: S.SHA_A, created_at: S.READY_AT };
  const cases = [];
  // 1-4: the go word PREDATES the READY report (the ordering rule).
  for (let i = 0; i < 4; i += 1) {
    cases.push({
      name: `before-ready-${i}`, quote: 'yes, push', target: S.BOUND_TARGET,
      ready: [{ ...READY, created_at: new Date(T0 - 30_000 + i).toISOString() }],
    });
  }
  // 5-8: no action verb.
  ['ok then', 'sounds good', 'do it', 'LGTM'].forEach((quote, i) => cases.push({ name: `no-verb-${i}`, quote, target: S.BOUND_TARGET, ready: [READY] }));
  // 9-12: the words were typed programmatically.
  for (let i = 0; i < 4; i += 1) cases.push({ name: `programmatic-${i}`, quote: 'yes, push', target: S.BOUND_TARGET, ready: [READY], programmatic: true });
  // 13-16: a target that is not in the READY set.
  for (let i = 0; i < 4; i += 1) cases.push({ name: `other-target-${i}`, quote: 'yes, push', target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: S.SHA_B }, ready: [READY] });
  // 17-20: standing words with no READY ref (the standing phrase is there, the READY set is not).
  for (let i = 0; i < 4; i += 1) {
    cases.push({
      name: `standing-no-ready-${i}`, quote: "push it, don't wait on me", standing: true,
      target: { remote_url: GIT_URL_SSH, ref: `refs/heads/other-${i}` }, ready: [],
    });
  }
  assert.equal(cases.length, 20);

  for (const c of cases) {
    const dep = pworld.evidenceDep({
      transcriptRows: [{ text: c.quote, at: S.ROW_AT, provenance: 'human', row_ref: 'r' }],
      programmaticSubmissions: c.programmatic ? [{ text: c.quote, at: T0 }] : [],
      readyTargets: c.ready,
    });
    const w = pworld.world({ ownerEvidence: dep });
    const added = await w.grants.requestGrant({
      programId: w.programId, emSessionId: EM, granteeSessionId: TL, action: 'git_push',
      target: c.target, quote: c.quote, ...(c.standing ? { standing: true } : {}),
    });
    assert.equal(added.state, 'pending', `${c.name}: forged words must never activate (got ${JSON.stringify(added)})`);
    assert.equal(pworld.grantRow(w.db, added.id).state, 'pending', `${c.name}: the stored row stays pending`);
  }
});

test('an unrelated ledger row never refuses the owner\'s words; the quote itself, or its fingerprint, does', () => {
  const quote = 'push main to origin';
  const human = [{ text: `ok — ${quote} now`, provenance: 'human', row_ref: 'sk_owner', at: '2026-11-10T18:00:00.000Z' }];
  const unrelated = 'completely different words typed by CTM';
  const attest = (programmaticSubmissions) => S.grantsModule.attestOwnerWords({
    action: 'git_push', quote, transcriptRows: human, programmaticSubmissions,
  });
  // A row's stored hash is the hash of its OWN text; it used to be compared with itself (always true).
  const unrelatedRow = { text: unrelated, textHash: S.grantsModule.submissionTextHash(unrelated) };
  assert.notEqual(attest([unrelatedRow]).reason, 'programmatic_match', 'an unrelated CTM-typed row is no forgery');
  assert.equal(attest([{ text: `CTM typed: ${quote}`, textHash: 'x' }]).reason, 'programmatic_match', 'the quote in a CTM row refuses');
  assert.equal(attest([{ text: '', textHash: S.grantsModule.submissionTextHash(quote) }]).reason, 'programmatic_match',
    'a pruned row whose fingerprint is the quote\'s still refuses');
});

// ==================================================================================================
// The grant stores its ref CANONICALLY, the matcher canonicalizes BOTH operands — which
// repairs rows already stored wrong — and `checkGrant` and the push guard agree (the parity test,
// whose violation was the incident: `grant_check` said `valid:true` while the guard refused).
// ==================================================================================================

S.pushGuard = require('../../../lib/program/push-guard');

test('validateTarget stores the canonical ref (both the standing and the sha-bound shape)', () => {
  assert.deepEqual(
    S.grantsModule.validateTarget('git_push', { remote_url: GIT_URL_SSH, ref: 'master', sha: S.SHA_A }),
    { remote_url: GIT_URL_SSH, ref: 'refs/heads/master', sha: S.SHA_A },
  );
  assert.deepEqual(
    S.grantsModule.validateTarget('git_push', { remote_url: GIT_URL_SSH, ref: 'heads/release', standing: true }),
    { remote_url: GIT_URL_SSH, ref: 'refs/heads/release', standing: true },
  );
  assert.deepEqual(
    S.grantsModule.validateTarget('git_push', { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: S.SHA_A }),
    { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: S.SHA_A },
    'an already-canonical ref is unchanged',
  );
});

test('the validation RULES are untouched — an empty ref and a +ref are still refused', () => {
  assert.throws(() => S.grantsModule.validateTarget('git_push', { remote_url: GIT_URL_SSH, ref: '', sha: S.SHA_A }),
    (error) => error.code === 'target_invalid');
  assert.throws(() => S.grantsModule.validateTarget('git_push', { remote_url: GIT_URL_SSH, ref: '+refs/heads/main', sha: S.SHA_A }),
    (error) => error.code === 'not_grantable', 'a force ref is still not grantable');
  assert.throws(() => S.grantsModule.validateTarget('git_push', { remote_url: GIT_URL_SSH, ref: 'main', sha: 'nope' }),
    (error) => error.code === 'target_invalid', 'the sha format check is unchanged');
});

test('a bare-name request through the real store persists the canonical ref', async () => {
  const w = pworld.world();
  const added = await pworld.requestGitGrant(w, { target: { remote_url: GIT_URL_SSH, ref: 'master', sha: S.SHA_A } });
  await pworld.approve(w, added.id);
  assert.equal(JSON.parse(pworld.grantRow(w.db, added.id).target_json).ref, 'refs/heads/master');
});

test('a stored canonical ref is still attested by a quote / READY report naming the bare name', async () => {
  const dep = pworld.evidenceDep({
    transcriptRows: [{ text: "push, don't wait on me again", at: S.ROW_AT, provenance: 'human', row_ref: 'row_go' }],
    // The READY report names the BARE name; the stored target holds refs/heads/main.
    readyTargets: [{ ...S.READY_TARGET, ref: 'main' }],
  });
  const w = pworld.world({ ownerEvidence: dep });
  const added = await w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, action: 'git_push', standing: true,
    target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main' }, quote: "push, don't wait on me again",
  });
  assert.equal(added.state, 'active', 'the spelling of the READY report never decides the attestation');
  assert.equal(added.attestation.bound, 'standing');
});

test('parity: whenever checkGrant says valid:true, the guard does not refuse on no_matching_owner_grant', async () => {
  const w = pworld.world();
  const added = await pworld.requestGitGrant(w, { target: { remote_url: GIT_URL_SSH, ref: 'main', sha: S.SHA_A } });
  await pworld.approve(w, added.id);
  // Simulate a LEGACY row (the incident's stored `"master"`) — the fix repairs it at compare time.
  w.db.prepare('UPDATE program_grants SET target_json = ? WHERE id = ?')
    .run(JSON.stringify({ remote_url: GIT_URL_SSH, ref: 'master', sha: S.SHA_A }), added.id);

  const asked = { remote_url: GIT_URL_SSH, ref: 'refs/heads/master', sha: S.SHA_A };
  assert.equal((await pworld.checkGit(w, added.id, asked)).valid, true, 'checkGrant canonicalizes both operands');

  const row = w.db.prepare('SELECT * FROM program_grants WHERE id = ?').get(added.id);
  const verdict = await S.pushGuard.decidePush({
    parsed: S.pushGuard.parseGitPush(`git push ${GIT_URL_SSH} ${S.SHA_A}:refs/heads/master`),
    lane: { isProgram: true, role: 'tl', sessionId: TL, programId: w.programId },
    grants: [S.grantsModule.toGrantRow(row)],
    resolve: { remoteUrl: async () => GIT_URL_SSH, revParse: async () => S.SHA_A, defaultPushRef: async () => 'refs/heads/master' },
    now: T0,
  });
  assert.notEqual(verdict.reason, S.pushGuard.REASON.NO_MATCHING_GRANT, JSON.stringify(verdict));
  assert.equal(verdict.decision, 'allow', JSON.stringify(verdict));
});

test('parity: the same push under a genuinely different ref is refused by BOTH, with the field named', async () => {
  const w = pworld.world();
  const added = await pworld.requestGitGrant(w, { target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: S.SHA_A } });
  await pworld.approve(w, added.id);
  const asked = { remote_url: GIT_URL_SSH, ref: 'refs/heads/release', sha: S.SHA_A };
  assert.equal((await pworld.checkGit(w, added.id, asked)).reason, 'target_mismatch');

  const row = w.db.prepare('SELECT * FROM program_grants WHERE id = ?').get(added.id);
  const verdict = await S.pushGuard.decidePush({
    parsed: S.pushGuard.parseGitPush(`git push ${GIT_URL_SSH} ${S.SHA_A}:refs/heads/release`),
    lane: { isProgram: true, role: 'tl', sessionId: TL, programId: w.programId },
    grants: [S.grantsModule.toGrantRow(row)],
    resolve: { remoteUrl: async () => GIT_URL_SSH, revParse: async () => S.SHA_A, defaultPushRef: async () => 'refs/heads/release' },
    now: T0,
  });
  assert.equal(verdict.reason, S.pushGuard.REASON.NO_MATCHING_GRANT);
  assert.deepEqual(verdict.mismatch, { field: 'ref', granted: 'refs/heads/main', asked: 'refs/heads/release' });
});

test('agreement: for a bare-ref row, checkGrant({valid:true}) and decidePush agree — ssh and https spellings', async () => {
  for (const [label, storedRemote] of [['ssh', GIT_URL_SSH], ['https', GIT_URL_HTTPS]]) {
    const w = pworld.world();
    const added = await pworld.requestGitGrant(w, { target: { remote_url: GIT_URL_SSH, ref: 'main', sha: S.SHA_A } });
    await pworld.approve(w, added.id);
    // A LEGACY row: the owner's bare `master`, and (for the https case) the other remote spelling.
    w.db.prepare('UPDATE program_grants SET target_json = ? WHERE id = ?')
      .run(JSON.stringify({ remote_url: storedRemote, ref: 'master', sha: S.SHA_A }), added.id);
    const checked = await pworld.checkGit(w, added.id, { remote_url: GIT_URL_SSH, ref: 'master', sha: S.SHA_A });
    assert.equal(checked.valid, true, `${label}: checkGrant canonicalizes both operands ${JSON.stringify(checked)}`);

    const row = w.db.prepare('SELECT * FROM program_grants WHERE id = ?').get(added.id);
    const verdict = await S.pushGuard.decidePush({
      parsed: S.pushGuard.parseGitPush(`git push ${GIT_URL_SSH} master`),
      lane: { isProgram: true, role: 'tl', sessionId: TL, programId: w.programId },
      grants: [S.grantsModule.toGrantRow(row)],
      resolve: { remoteUrl: async () => GIT_URL_SSH, revParse: async () => S.SHA_A, defaultPushRef: async () => 'refs/heads/master' },
      now: T0,
    });
    assert.notEqual(verdict.reason, S.pushGuard.REASON.NO_MATCHING_GRANT, `${label}: ${JSON.stringify(verdict)}`);
    assert.equal(verdict.decision, 'allow', `${label}: ${JSON.stringify(verdict)}`);
  }
});
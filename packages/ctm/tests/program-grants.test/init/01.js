'use strict';
const S = require('../state');
const pworld = require('../parts/01-world');
const assert = require('node:assert/strict');
const test = require('node:test');
const INSTALLER_PACKAGE = 'example-installer';
const EM = 'sess-em';
const TL = 'sess-tl';
const OTHER_TL = 'sess-tl-other';
const STRANGER = 'sess-stranger';
const T0 = 1_700_000_000_000;
const GIT_URL_SSH = 'git@github.com:owner/repo.git';
const GIT_URL_HTTPS = 'https://GitHub.com/owner/repo/';
const OWNER_ORIGIN = 'https://ctm.example.com';
const OWNER_QUOTE = 'push memda-oss 00000000';



// @test-inputs: ../../../lib/program/grants.js ../../../lib/program/events.js ../../../lib/storage/program-store.js ../../../lib/migrations/v64-program-store.js ../../../lib/api/programs.js ../../../lib/auth-rules.js ../../../lib/db-domain-tables.js ../../../lib/conversation-store-v2.js ../../../lib/program/transcript-recent.js ../../../lib/remote-relay-store.js ../../../../shared/conversation-provenance.js ../../../lib/api/programs/ ../../../lib/auth-rules/ ../../../lib/program/events/

// The owner's GRANT — one go for ONE irreversible action, requested by the EM, made active only by the
// owner, checked and consumed by the grantee lane, and revocable.
//
// Tier: unit. The store is the real lib/storage/program-store.js over an in-memory better-sqlite3
// handle, the clock is injected, and the routes are driven through programsApi._handlers() — so this
// file never opens a port, never spawns a process, never requires ../db or lib/api-router, and never
// reads the wall clock for a decision. The phone-path citation is the comment on `ownerAuthOf`
// (lib/api/programs.js); the menu-hook half belongs to a separate work item and is NOT measured here.


{ const __split_t = require('node:stream'); S.Readable = __split_t.Readable; }



{ const __split_t = require('../../../lib/storage/program-store'); S.createProgramStore = __split_t.createProgramStore; }
S.grantsModule = require('../../../lib/program/grants');
S.eventsModule = require('../../../lib/program/events'); // The grant.issued delivery
S.programsApi = require('../../../lib/api/programs');
{ const __split_t = require('../../../lib/conversation-store-v2'); S.ensureConversationStoreV2 = __split_t.ensureConversationStoreV2; }
{ const __split_t = require('../../../lib/remote-relay-store'); S.ensureRemoteRelaySchema = __split_t.ensureRemoteRelaySchema; S.upsertRemoteSubmission = __split_t.upsertRemoteSubmission; }
{ const __split_t = require('@memda/shared/conversation-provenance'); S.classifyUserProvenance = __split_t.classifyUserProvenance; }
// A neutral fixture package name: npm_publish grants match any `package@version`, and this repo's own
// installer name is one the OSS export rewrites.


S.OPEN_DBS = [];
test.after(() => {
  for (const db of S.OPEN_DBS) db.close();
});






S.SHA_A = 'a'.repeat(40);
S.SHA_B = 'b'.repeat(40);




S.GIT_TARGET = Object.freeze({ remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: S.SHA_A });

// --- checkGrant returns every reason ------------------------------------------------------

test('a fresh grant is pending, and a stranger is not_grantee (never the owner\'s words)', async () => {
  const w = pworld.world();
  const added = await pworld.requestGitGrant(w);
  assert.ok(added.id.startsWith('g_'), 'the id is minted by the store');
  assert.equal(added.state, 'pending', 'the EM requests; a grant never activates on request');
  assert.equal(pworld.grantRow(w.db, added.id).state, 'pending');
  assert.equal(pworld.grantRow(w.db, added.id).quote, 'push memda-oss 00000000', 'the quote is stored verbatim');

  const pending = await pworld.checkGit(w, added.id);
  assert.equal(pending.valid, false);
  assert.equal(pending.reason, 'pending', 'pending until the owner attests');

  const stranger = await pworld.checkGit(w, added.id, S.GIT_TARGET, STRANGER);
  assert.equal(stranger.valid, false);
  assert.equal(stranger.reason, 'not_grantee');
  assert.equal(stranger.quote, null, 'a non-grantee is told nothing about the owner\'s words');

  // The session that REQUESTED this grant reads its own request's state —
  // read-only, so still never a valid grant.
  const emCaller = await pworld.checkGit(w, added.id, S.GIT_TARGET, EM);
  assert.equal(emCaller.valid, false);
  assert.equal(emCaller.reason, 'pending', 'the requester sees the state, never a yes');
});

test('after the owner click the happy path is ok with {quote, said_at, attestation}', async () => {
  const w = pworld.world();
  const added = await pworld.requestGitGrant(w);
  assert.deepEqual(await pworld.approve(w, added.id), { ok: true });

  const ok = await pworld.checkGit(w, added.id);
  assert.equal(ok.valid, true);
  assert.equal(ok.reason, 'ok');
  assert.equal(ok.quote, 'push memda-oss 00000000');
  assert.equal(ok.said_at, new Date(T0).toISOString(), 'the attestation carries the injected clock');
  assert.equal(ok.attestation.kind, 'owner_click');
  assert.equal(pworld.grantRow(w.db, added.id).state, 'active');

  // …and the ssh/https spelling of the SAME remote is the same target.
  const https = await pworld.checkGit(w, added.id, { remote_url: GIT_URL_HTTPS, ref: 'refs/heads/main', sha: S.SHA_A });
  assert.equal(https.valid, true, 'git@host:o/r and https://host/o/r are equal');
  assert.equal(https.reason, 'ok');
});

test('another sha (or ref, or remote) is target_mismatch — the grant is narrow', async () => {
  const w = pworld.world();
  const added = await pworld.requestGitGrant(w);
  await pworld.approve(w, added.id);

  for (const target of [
    { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: S.SHA_B },
    { remote_url: GIT_URL_SSH, ref: 'refs/heads/release', sha: S.SHA_A },
    { remote_url: 'git@github.com:owner/other.git', ref: 'refs/heads/main', sha: S.SHA_A },
  ]) {
    const mismatch = await pworld.checkGit(w, added.id, target);
    assert.equal(mismatch.valid, false, JSON.stringify(target));
    assert.equal(mismatch.reason, 'target_mismatch');
    assert.equal(mismatch.quote, 'push memda-oss 00000000', 'the lane may see WHAT was approved');
  }
  assert.equal(pworld.grantRow(w.db, added.id).state, 'active', 'a mismatch does not spend the grant');
});

test('consume spends the grant — consumed after one use, and max_uses:2 allows exactly 2', async () => {
  const w = pworld.world();
  const single = await pworld.requestGitGrant(w);
  await pworld.approve(w, single.id);
  assert.deepEqual(await w.grants.consumeGrant({ id: single.id, callerSessionId: TL, result: { ok: true } }), {
    ok: true, consumed_uses: 1,
  });
  const second = await w.grants.consumeGrant({ id: single.id, callerSessionId: TL });
  assert.equal(second.ok, false, 'a second consume is refused');
  assert.equal(second.reason, 'consumed');
  assert.equal(second.consumed_uses, 1);
  const consumed = await pworld.checkGit(w, single.id);
  assert.equal(consumed.reason, 'consumed');
  assert.equal(consumed.valid, false);

  const twice = await pworld.requestGitGrant(w, { maxUses: 2 });
  await pworld.approve(w, twice.id);
  assert.equal((await w.grants.consumeGrant({ id: twice.id, callerSessionId: TL })).ok, true);
  assert.equal(pworld.grantRow(w.db, twice.id).state, 'active', 'one use left keeps the grant active');
  assert.equal((await w.grants.consumeGrant({ id: twice.id, callerSessionId: TL })).ok, true);
  const exhausted = await w.grants.consumeGrant({ id: twice.id, callerSessionId: TL });
  assert.equal(exhausted.ok, false, 'max_uses: 2 allows exactly 2');
  assert.equal((await pworld.checkGit(w, twice.id)).reason, 'consumed');

  // A non-grantee can never spend it.
  const fresh = await pworld.requestGitGrant(w);
  await pworld.approve(w, fresh.id);
  assert.deepEqual(await w.grants.consumeGrant({ id: fresh.id, callerSessionId: STRANGER }), {
    ok: false, consumed_uses: 0, reason: 'not_grantee',
  });
  assert.equal(pworld.grantRow(w.db, fresh.id).state, 'active', 'a refused consume writes nothing');
});

test('an expired grant is expired (fake clock) and the state is persisted lazily, once', async () => {
  const w = pworld.world();
  const added = await pworld.requestGitGrant(w, { ttlMs: 60_000 });
  await pworld.approve(w, added.id);
  assert.equal((await pworld.checkGit(w, added.id)).reason, 'ok', 'still inside the TTL');

  w.clock.t = T0 + 60_000; // now >= expires_at
  const expired = await pworld.checkGit(w, added.id);
  assert.equal(expired.valid, false);
  assert.equal(expired.reason, 'expired');
  assert.equal(pworld.grantRow(w.db, added.id).state, 'expired', 'lazily persisted on the first sight');
  assert.equal((await pworld.checkGit(w, added.id)).reason, 'expired', 'and it stays expired');

  // A grant whose TTL is still running is unaffected by the clock moving.
  w.clock.t = T0;
  const live = await pworld.requestGitGrant(w);
  await pworld.approve(w, live.id);
  assert.equal((await pworld.checkGit(w, live.id)).reason, 'ok', 'the default TTL is 2 h, not 60 s');
  assert.equal(Date.parse(pworld.grantRow(w.db, live.id).expires_at), T0 + 2 * 60 * 60 * 1000);
  assert.equal((await w.grants.consumeGrant({ id: added.id, callerSessionId: TL })).reason, 'expired');
});

test('revoke is revoked, an unknown id is grant_not_found, and deny closes a pending grant', async () => {
  const w = pworld.world();
  const added = await pworld.requestGitGrant(w);
  await pworld.approve(w, added.id);
  assert.deepEqual(await w.grants.revokeGrant({ id: added.id, by: EM, reason: 'owner changed their mind' }), {
    ok: true, changes: 1,
  });
  const revoked = await pworld.checkGit(w, added.id);
  assert.equal(revoked.valid, false);
  assert.equal(revoked.reason, 'revoked');
  assert.equal((await w.grants.consumeGrant({ id: added.id, callerSessionId: TL })).reason, 'revoked');
  assert.deepEqual(await w.grants.revokeGrant({ id: added.id, by: EM }), { ok: true, changes: 0 }, 'idempotent');

  assert.equal((await pworld.checkGit(w, 'g_nope')).reason, 'grant_not_found');
  assert.equal((await w.grants.consumeGrant({ id: 'g_nope', callerSessionId: TL })).reason, 'grant_not_found');
  assert.equal((await w.grants.revokeGrant({ id: 'g_nope' })).ok, false);

  // A pending grant can also be withheld by the owner, and only from pending.
  const denied = await pworld.requestGitGrant(w);
  assert.equal((await w.grants.denyGrant({ id: denied.id, by: 'owner' })).ok, true);
  assert.equal((await pworld.checkGit(w, denied.id)).reason, 'denied');
  // A deny on an already-denied row is idempotent — the symmetric twin of approve-on-active.
  assert.deepEqual(await w.grants.denyGrant({ id: denied.id }), { ok: true, already: 'denied' });
});

test('the other actions match on their own fields (npm_publish, restart_primary, other)', async () => {
  const w = pworld.world();
  const npm = await w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, granteeSessionId: TL,
    action: 'npm_publish', target: { package: INSTALLER_PACKAGE, version: '1.2.3' }, quote: 'publish 1.2.3',
  });
  await pworld.approve(w, npm.id);
  const npmCheck = (target) => w.grants.checkGrant({ id: npm.id, callerSessionId: TL, action: 'npm_publish', target });
  assert.equal((await npmCheck({ package: INSTALLER_PACKAGE, version: '1.2.3' })).valid, true);
  assert.equal((await npmCheck({ package: INSTALLER_PACKAGE, version: '1.2.4' })).reason, 'target_mismatch');
  assert.equal((await npmCheck({ package: 'other', version: '1.2.3' })).reason, 'target_mismatch');

  // The action itself is part of the question: asking as git_push never matches an npm_publish grant.
  assert.equal((await pworld.checkGit(w, npm.id, S.GIT_TARGET)).reason, 'target_mismatch');

  const restart = await w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, granteeSessionId: TL,
    action: 'restart_primary', target: { machine: 'box-a', service: 'ctm' }, quote: 'restart ctm on box-a',
  });
  await pworld.approve(w, restart.id);
  const restartCheck = (target) => w.grants.checkGrant({ id: restart.id, callerSessionId: TL, action: 'restart_primary', target });
  assert.equal((await restartCheck({ machine: 'box-a', service: 'ctm' })).valid, true);
  assert.equal((await restartCheck({ machine: 'box-a', service: 'memda' })).reason, 'target_mismatch');
  assert.equal((await restartCheck({ machine: 'laptop-a', service: 'ctm' })).reason, 'target_mismatch');

  const other = await w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, granteeSessionId: TL,
    action: 'other', target: { description: 'delete the stale worktree' }, quote: 'delete it',
  });
  await pworld.approve(w, other.id);
  assert.equal((await w.grants.checkGrant({
    id: other.id, callerSessionId: TL, action: 'other', target: { description: 'delete the stale worktree' },
  })).valid, true);
  assert.equal((await w.grants.checkGrant({
    id: other.id, callerSessionId: TL, action: 'other', target: { description: 'delete a different worktree' },
  })).reason, 'target_mismatch');
});

test('targetMatches is the pure comparison, case-insensitively on the host only', () => {
  assert.equal(S.grantsModule.targetMatches('git_push',
    { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: S.SHA_A },
    { remote_url: GIT_URL_HTTPS, ref: 'refs/heads/main', sha: S.SHA_A }), true);
  assert.equal(S.grantsModule.targetMatches('git_push',
    { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: S.SHA_A }, null), false);
  assert.equal(S.grantsModule.targetMatches('nonsense', {}, {}), false);
  assert.equal(S.grantsModule.normalizeRemoteUrl('https://Host/Owner/Repo.git/'), 'host/Owner/Repo');
  assert.equal(S.grantsModule.normalizeRemoteUrl('git@Host:Owner/Repo'), 'host/Owner/Repo');
  assert.equal(S.grantsModule.normalizeRemoteUrl(''), '');
});

// --- request-time validation --------------------------------------------------------------

test('a force push is never grantable, and neither is a +ref', async () => {
  const w = pworld.world();
  for (const target of [
    { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: S.SHA_A, force: true },
    { remote_url: GIT_URL_SSH, ref: '+refs/heads/main', sha: S.SHA_A },
  ]) {
    await assert.rejects(
      () => pworld.requestGitGrant(w, { target }),
      (error) => error.name === 'ProgramError' && error.code === 'not_grantable',
      JSON.stringify(target),
    );
  }
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_grants').get().n, 0, 'a refused grant wrote nothing');
});

test('a grantee that is not a TL of that program is grantee_not_lane', async () => {
  const w = pworld.world();
  const cases = [
    { granteeSessionId: STRANGER, why: 'no membership row at all' },
    { granteeSessionId: EM, why: 'a member, but the EM' },
    { granteeSessionId: OTHER_TL, why: 'a TL of nothing' },
  ];
  for (const entry of cases) {
    await assert.rejects(
      () => pworld.requestGitGrant(w, { granteeSessionId: entry.granteeSessionId }),
      (error) => error.name === 'ProgramError' && error.code === 'grantee_not_lane',
      entry.why,
    );
  }

  // A program that does not exist is its own refusal.
  await assert.rejects(() => pworld.requestGitGrant(w, { programId: 'prg_nope' }), (error) => error.code === 'program_not_found');
  // …as are the malformed requests.
  await assert.rejects(() => pworld.requestGitGrant(w, { action: 'deploy_everything' }), (error) => error.code === 'action_invalid');
  await assert.rejects(() => pworld.requestGitGrant(w, { target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: 'abc' } }),
    (error) => error.code === 'target_invalid');
  await assert.rejects(() => pworld.requestGitGrant(w, { quote: 'x'.repeat(S.grantsModule.MAX_QUOTE_CHARS + 1) }),
    (error) => error.code === 'quote_too_long');
  await assert.rejects(() => pworld.requestGitGrant(w, { ttlMs: S.grantsModule.MAX_TTL_MS + 1 }), (error) => error.code === 'ttl_too_long');
  await assert.rejects(() => pworld.requestGitGrant(w, { maxUses: 11 }), (error) => error.code === 'max_uses_invalid');
  assert.equal(S.grantsModule.MAX_QUOTE_CHARS, 2000);
  assert.equal(S.grantsModule.DEFAULT_TTL_MS, 2 * 60 * 60 * 1000);
  assert.equal(S.grantsModule.MAX_TTL_MS, 24 * 60 * 60 * 1000);
  // The 2000-character boundary is allowed (a cap that REFUSES, never truncates)…
  assert.equal((await pworld.requestGitGrant(w, { quote: 'y'.repeat(2000) })).state, 'pending');
  assert.equal(pworld.grantRow(w.db, (await pworld.requestGitGrant(w)).id).quote, 'push memda-oss 00000000');
});

test('createGrants requires a store and a handle; createGrantsForDbModule(null) is null', () => {
  assert.throws(() => S.grantsModule.createGrants({ db: {} }), /deps\.store/);
  assert.throws(() => S.grantsModule.createGrants({ store: () => ({}) }), /deps\.db/);
  assert.equal(S.grantsModule.createGrantsForDbModule(null), null);
});

// --- concurrency -----------------------------------------------------------------------------------

test('two concurrent consumes on a max_uses:1 grant report exactly one ok', async () => {
  const w = pworld.world();
  const added = await pworld.requestGitGrant(w);
  await pworld.approve(w, added.id);
  const results = await Promise.all([
    Promise.resolve().then(() => w.grants.consumeGrant({ id: added.id, callerSessionId: TL, result: { ok: true } })),
    Promise.resolve().then(() => w.grants.consumeGrant({ id: added.id, callerSessionId: TL, result: { ok: true } })),
  ]);
  assert.equal(results.filter((entry) => entry.ok).length, 1, 'the guarded UPDATE is the arbiter');
  assert.equal(pworld.grantRow(w.db, added.id).consumed_uses, 1, 'and the row was spent once');
  assert.equal(pworld.grantRow(w.db, added.id).state, 'consumed');
});

// The desktop owner caller is the EXISTING verified owner
// session (`lib/owner-policy.js` `isVerifiedOwner`) on its canonical origin — never fetch metadata.
// `ownerBrowserHeaders` survives as the FORGERY the refusal tests prove buys nothing.


test('the six grant rows are registered in their own array, leaving the pinned surfaces alone', () => {
  assert.deepEqual(
    S.programsApi.GRANT_ROUTES.map((route) => `${route.method} ${route.regex.source}`),
    [
      'GET ^\\/api\\/programs\\/grants\\/([^/]+)\\/card$',
      'POST ^\\/api\\/programs\\/grants\\/([^/]+)\\/(approve|deny)$',
      'GET ^\\/api\\/programs\\/grants\\/([^/]+)\\/check$',
      'POST ^\\/api\\/programs\\/grants\\/([^/]+)\\/consume$',
      'POST ^\\/api\\/programs\\/grants\\/([^/]+)\\/revoke$',
      'POST ^\\/api\\/programs\\/([^/]+)\\/grants$',
    ],
  );
  assert.deepEqual(
    S.programsApi.RULING_ROUTES.map((route) => `${route.method} ${route.regex.source}`),
    ['POST ^\\/api\\/programs\\/rulings\\/([^/]+)\\/revoke$', 'POST ^\\/api\\/programs\\/([^/]+)\\/rulings$'],
    'the pinned ruling surface is unchanged',
  );
});

test('approve/deny/card with only the bearer — or as a plain loopback curl — is 403 owner_session_required', async () => {
  const w = pworld.world();
  const added = await pworld.requestGitGrant(w);
  const handlers = pworld.configureRoutes(w);

  const bearer = pworld.responseRecorder();
  await handlers.handlePostGrantDecision(
    pworld.jsonReq({ nonce: 'x' }, { bearer: 'the-token' }), bearer, added.id, 'approve');
  assert.equal(bearer.status, 403);
  assert.equal(JSON.parse(bearer.body).code, 'owner_session_required');

  // No fetch metadata at all: the loopback auto-admin curl lib/auth-context.js:391-401 describes. And,
  // forged fetch metadata is no different — it is not a credential.
  for (const [label, req] of [['no metadata', pworld.jsonReq({ nonce: 'x' })], ['forged metadata', pworld.jsonReq({ nonce: 'x' }, { headers: pworld.ownerBrowserHeaders() })]]) {
    const curl = pworld.responseRecorder();
    await handlers.handlePostGrantDecision(req, curl, added.id, 'approve');
    assert.equal(curl.status, 403, label);
    assert.equal(JSON.parse(curl.body).code, 'owner_session_required', label);
  }

  const deny = pworld.responseRecorder();
  await handlers.handlePostGrantDecision(pworld.jsonReq({ nonce: 'x' }, { bearer: 'the-token' }), deny, added.id, 'deny');
  assert.equal(deny.status, 403);

  const card = pworld.responseRecorder();
  await handlers.handleGetGrantCard(pworld.jsonGet(), card, added.id);
  assert.equal(card.status, 403);
  assert.equal(JSON.parse(card.body).code, 'owner_session_required');

  assert.equal(pworld.grantRow(w.db, added.id).state, 'pending', 'nothing was approved');
});

test('a wrong or REUSED nonce is 403, and the card\'s own nonce makes the grant active', async () => {
  const w = pworld.world();
  const added = await pworld.requestGitGrant(w);
  const handlers = pworld.configureRoutes(w);

  const card = pworld.responseRecorder();
  await handlers.handleGetGrantCard(pworld.ownerGet(), card, added.id);
  assert.equal(card.status, 200);
  const cardBody = JSON.parse(card.body);
  assert.equal(cardBody.grant.id, added.id);
  assert.equal(cardBody.grant.state, 'pending');
  assert.match(cardBody.nonce, /^[0-9a-f]{32}$/, '128 bits of hex');

  const wrong = pworld.responseRecorder();
  await handlers.handlePostGrantDecision(
    pworld.ownerJsonReq({ nonce: 'f'.repeat(32) }), wrong, added.id, 'approve');
  assert.equal(wrong.status, 403);
  assert.equal(JSON.parse(wrong.body).code, 'owner_auth_required');
  assert.equal(pworld.grantRow(w.db, added.id).state, 'pending');

  const ok = pworld.responseRecorder();
  await handlers.handlePostGrantDecision(
    pworld.ownerJsonReq({ nonce: cardBody.nonce }), ok, added.id, 'approve');
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.body), { ok: true, id: added.id, state: 'active' });
  const stored = JSON.parse(pworld.grantRow(w.db, added.id).attestation_json);
  assert.equal(stored.kind, 'owner_click');
  assert.equal(pworld.grantRow(w.db, added.id).state, 'active');

  // Single use: the same nonce again is refused.
  const replay = pworld.responseRecorder();
  await handlers.handlePostGrantDecision(
    pworld.ownerJsonReq({ nonce: cardBody.nonce }), replay, added.id, 'approve');
  assert.equal(replay.status, 403);
  assert.equal(JSON.parse(replay.body).code, 'owner_auth_required');

  // The phone is accepted on its DEVICE credential instead of the fetch metadata
  // (server/parts/11-authorize-ws.js:348 attaches the resolved principal as `req.ctmAuth`; the shape
  // read is lib/api/access.js:62).
  // A repeat request for an already-ACTIVE (program, grantee, action, target) reports
  // that row, so each grant this test needs independently names a different push — varying only the sha.
  const second = await pworld.requestGitGrant(w, { target: { ...S.GIT_TARGET, sha: 'b'.repeat(40) } });
  const mobileCard = pworld.responseRecorder();
  await handlers.handleGetGrantCard(pworld.ownerGet(), mobileCard, second.id);
  const device = pworld.jsonReq({ nonce: JSON.parse(mobileCard.body).nonce });
  device.ctmAuth = { authenticated: true, isLoopback: false, source: 'device-token' };
  const deviceRes = pworld.responseRecorder();
  await handlers.handlePostGrantDecision(device, deviceRes, second.id, 'approve');
  assert.equal(deviceRes.status, 200, 'the phone path');
  assert.equal(pworld.grantRow(w.db, second.id).state, 'active');

  // …but a LOOPBACK caller (the hub's own auto-admin) is not the owner.
  const third = await pworld.requestGitGrant(w, { target: { ...S.GIT_TARGET, sha: 'c'.repeat(40) } });
  const loopbackCard = pworld.responseRecorder();
  await handlers.handleGetGrantCard(pworld.ownerGet(), loopbackCard, third.id);
  const loopback = pworld.jsonReq({ nonce: JSON.parse(loopbackCard.body).nonce });
  loopback.ctmAuth = { authenticated: true, isLoopback: true, source: 'loopback' };
  const loopbackRes = pworld.responseRecorder();
  await handlers.handlePostGrantDecision(loopback, loopbackRes, third.id, 'approve');
  assert.equal(loopbackRes.status, 403, 'loopback is all-scopes admin, never the owner');

  // Deny is the same gate, and it closes a pending grant.
  const fourth = await pworld.requestGitGrant(w, { target: { ...S.GIT_TARGET, sha: 'd'.repeat(40) } });
  const denyCard = pworld.responseRecorder();
  await handlers.handleGetGrantCard(pworld.ownerGet(), denyCard, fourth.id);
  const denied = pworld.responseRecorder();
  await handlers.handlePostGrantDecision(
    pworld.ownerJsonReq({ nonce: JSON.parse(denyCard.body).nonce }), denied, fourth.id, 'deny');
  assert.equal(denied.status, 200);
  assert.equal(pworld.grantRow(w.db, fourth.id).state, 'denied');
});

// The desktop owner proof is the EXISTING Microsoft owner
// session, and the four program-grant rows are its manifest rows. This drives the real production
// layers — `lib/microsoft-owner-runtime.js` authorizeHttp (owner-session verification + the manifest
// row + the row's scope) and then the program-grants handler — for approve AND deny, then proves a
// session that lacks the row's scope is refused `owner_scope_required` and a moved generation is
// refused by the runtime's own admission check.
test('a verified owner session approves and denies through the runtime and the handler; a scope-less session and a stale generation are refused', async () => {
  const { createMicrosoftOwnerRuntime } = require('../../../lib/microsoft-owner-runtime');
  const w = pworld.world();
  const added = await pworld.requestGitGrant(w);
  const handlers = pworld.configureRoutes(w);

  const origin = OWNER_ORIGIN;
  const host = new URL(origin).host;
  const instanceId = 'ctm-example-instance';
  const nowMs = 1_800_000_000_000;
  const ownerConfig = {
    issuer: 'https://login.microsoftonline.com/tenant/v2.0',
    tenantId: 'tenant', clientId: 'client', canonicalOrigin: origin, instanceId,
    redirectUri: `${origin}/api/auth/microsoft/callback`,
    sessionAbsoluteMs: 3_600_000, sessionIdleMs: 600_000,
  };
  Object.defineProperty(ownerConfig, 'fingerprint', { value: 'a'.repeat(64), enumerable: false });
  // The one mutable fact: the store's view of the session generation. `revalidateAuth` compares it
  // against the generation the auth object was minted with, exactly as the production store does.
  let sessionGeneration = 7;
  const runtime = createMicrosoftOwnerRuntime({
    isConfigured: () => true,
    loadSettings: async () => ({ clientId: ownerConfig.clientId, clientSecretFile: '/private/owner-secret' }),
    resolveCanonicalOrigin: () => origin,
    getDurableInstanceId: () => instanceId,
    loadOwnerConfig: async () => ({ ok: true, config: ownerConfig }),
    readStore: async (method) => (method === 'resolveOwnerSession' ? {
      ok: true, sessionId: 'owner-session-1', generation: sessionGeneration,
      expiresAt: nowMs + 3_600_000, idleExpiresAt: nowMs + 600_000,
      displayLabel: 'Owner', csrfToken: 'csrf-owner-test', origin, instanceId,
    } : null),
    mutateStore: async () => null,
    now: () => nowMs,
  });
  await runtime.initialize();

  const ownerAuth = await runtime.authenticateRequest({
    headers: { cookie: `${runtime.constants.OWNER_COOKIE}=owner-session-cookie-1`, host, origin },
    socket: { remoteAddress: '198.51.100.81' },
  }, new URL(`${origin}/api/auth/me`));
  assert.equal(ownerAuth.authenticated, true, JSON.stringify(ownerAuth));
  assert.ok(ownerAuth.scopes.has('read') && ownerAuth.scopes.has('respond'),
    'the verified session carries the scopes of the manifest rows it may exercise');

  // (1) authorizeHttp admits all four manifest rows for the verified session: the two GET read rows
  //     (safe method) and the two POST respond rows (integrity: canonical host + origin + CSRF).
  const ownerHeaders = { host, origin, 'x-ctm-csrf': 'csrf-owner-test' };
  for (const [method, pathname] of [
    ['GET', '/api/programs/grants/pending'],
    ['GET', `/api/programs/grants/${added.id}/card`],
    ['POST', `/api/programs/grants/${added.id}/approve`],
    ['POST', `/api/programs/grants/${added.id}/deny`],
  ]) {
    const decision = runtime.authorizeHttp(ownerAuth, { method, headers: ownerHeaders }, new URL(`${origin}${pathname}`));
    assert.equal(decision.ok, true, `${method} ${pathname}: ${JSON.stringify(decision)}`);
  }

  // (2) approve through the handler: card → nonce → approve, and the grant becomes active.
  const ownerWrite = (payload) => {
    const req = pworld.jsonReq(payload, { headers: ownerHeaders });
    req.ctmAuth = ownerAuth;
    return req;
  };
  const ownerRead = () => {
    const req = pworld.jsonGet({ headers: ownerHeaders });
    req.ctmAuth = ownerAuth;
    return req;
  };
  const cardRes = pworld.responseRecorder();
  await handlers.handleGetGrantCard(ownerRead(), cardRes, added.id);
  assert.equal(cardRes.status, 200, cardRes.body);
  const approveRes = pworld.responseRecorder();
  await handlers.handlePostGrantDecision(
    ownerWrite({ nonce: JSON.parse(cardRes.body).nonce }), approveRes, added.id, 'approve');
  assert.equal(approveRes.status, 200, approveRes.body);
  assert.deepEqual(JSON.parse(approveRes.body), { ok: true, id: added.id, state: 'active' });
  assert.equal(pworld.grantRow(w.db, added.id).state, 'active');

  // …and deny is the same gate on a second pending grant, closing it.
  const second = await pworld.requestGitGrant(w, { target: { ...S.GIT_TARGET, sha: 'e'.repeat(40) } });
  const secondCard = pworld.responseRecorder();
  await handlers.handleGetGrantCard(ownerRead(), secondCard, second.id);
  const denyRes = pworld.responseRecorder();
  await handlers.handlePostGrantDecision(
    ownerWrite({ nonce: JSON.parse(secondCard.body).nonce }), denyRes, second.id, 'deny');
  assert.equal(denyRes.status, 200, denyRes.body);
  assert.equal(pworld.grantRow(w.db, second.id).state, 'denied');

  // (3) A verified owner session that carries only `read` is refused at the runtime with
  //     `owner_scope_required` — the row's own scope — and the grant is never touched. The same
  //     session may still read the pending list, whose row's scope is `read`.
  const third = await pworld.requestGitGrant(w, { target: { ...S.GIT_TARGET, sha: 'f'.repeat(40) } });
  const readOnlyOwner = { ...ownerAuth, scopes: new Set(['read']) };
  assert.deepEqual(
    runtime.authorizeHttp(readOnlyOwner, { method: 'POST', headers: ownerHeaders },
      new URL(`${origin}/api/programs/grants/${third.id}/approve`)),
    { ok: false, status: 403, code: 'owner_scope_required' });
  assert.equal(
    runtime.authorizeHttp(readOnlyOwner, { method: 'GET', headers: ownerHeaders },
      new URL(`${origin}/api/programs/grants/pending`)).ok,
    true, 'the read row is still satisfied by a read-only owner session');
  assert.equal(pworld.grantRow(w.db, third.id).state, 'pending', 'a scope refusal never reached the grant');

  // (4) The runtime's admission check refuses a session whose stored generation moved: `runAction`
  //     validates afresh before dispatch, and a stale generation never dispatches.
  const action = { method: 'POST', pathname: `/api/programs/grants/${added.id}/approve` };
  let dispatched = 0;
  assert.deepEqual(await runtime.runAction(ownerAuth, action, () => { dispatched += 1; return { ok: true }; }), { ok: true });
  assert.equal(dispatched, 1, 'a current generation dispatches');
  sessionGeneration += 1;
  let staleDispatched = 0;
  await assert.rejects(
    () => runtime.runAction(ownerAuth, action, () => { staleDispatched += 1; return { ok: true }; }),
    (error) => ['owner_session_invalid', 'owner_auth_unavailable'].includes(error.code));
  assert.equal(staleDispatched, 0, 'a moved generation never dispatches the action');
});

test('force:true / +ref over the door is 400 not_grantable, a non-TL grantee 400 grantee_not_lane', async () => {
  const w = pworld.world();
  const handlers = pworld.configureRoutes(w);

  for (const target of [{ ...S.GIT_TARGET, force: true }, { ...S.GIT_TARGET, ref: '+refs/heads/main' }]) {
    const res = pworld.responseRecorder();
    await pworld.withRuntimeToken('the-token', async () => handlers.handlePostGrantRequest(
      pworld.jsonReq({ ctm_session_id: EM, grantee_session_id: TL, action: 'git_push', target }, { bearer: 'the-token' }),
      res, w.programId));
    assert.equal(res.status, 400, JSON.stringify(target));
    assert.equal(JSON.parse(res.body).code, 'not_grantable');
  }

  const notLane = pworld.responseRecorder();
  await pworld.withRuntimeToken('the-token', async () => handlers.handlePostGrantRequest(
    pworld.jsonReq({ ctm_session_id: EM, grantee_session_id: STRANGER, action: 'git_push', target: S.GIT_TARGET },
      { bearer: 'the-token' }), notLane, w.programId));
  assert.equal(notLane.status, 400);
  assert.equal(JSON.parse(notLane.body).code, 'grantee_not_lane');

  // A request without the bearer is refused.
  const unauthed = pworld.responseRecorder();
  await handlers.handlePostGrantRequest(
    pworld.jsonReq({ ctm_session_id: EM, grantee_session_id: TL, action: 'git_push', target: S.GIT_TARGET }),
    unauthed, w.programId);
  assert.equal(unauthed.status, 401);
  assert.equal(JSON.parse(unauthed.body).error, 'caller_unauthenticated');
});

test('the lane\'s own doors: request -> check(pending) -> approve -> check(ok) -> consume -> revoke', async () => {
  const w = pworld.world();
  const handlers = pworld.configureRoutes(w);
  const checkUrl = (id) => {
    const url = new URL(`http://localhost/api/programs/grants/${id}/check`);
    url.searchParams.set('action', 'git_push');
    url.searchParams.set('target', JSON.stringify(S.GIT_TARGET));
    return url;
  };

  const created = pworld.responseRecorder();
  await pworld.withRuntimeToken('the-token', async () => handlers.handlePostGrantRequest(
    pworld.jsonReq({ ctm_session_id: EM, grantee_session_id: TL, action: 'git_push', target: S.GIT_TARGET, quote: 'push it' },
      { bearer: 'the-token' }), created, w.programId));
  assert.equal(created.status, 200);
  const createdBody = JSON.parse(created.body);
  assert.equal(createdBody.ok, true);
  assert.equal(createdBody.state, 'pending');
  const grantId = createdBody.id;

  // The check door needs the bearer as well; without it the answer is 401, never a check.
  const unauthedCheck = pworld.responseRecorder();
  await handlers.handleGetGrantCheck(
    pworld.jsonGet({ headers: { 'x-ctm-session-id': TL } }), unauthedCheck, grantId, checkUrl(grantId));
  assert.equal(unauthedCheck.status, 401);

  await pworld.withRuntimeToken('the-token', async () => {
    const check = pworld.responseRecorder();
    await handlers.handleGetGrantCheck(
      pworld.jsonGet({ headers: { 'x-ctm-session-id': TL }, bearer: 'the-token' }), check, grantId, checkUrl(grantId));
    assert.equal(check.status, 200);
    const body = JSON.parse(check.body);
    assert.equal(body.ok, true);
    assert.equal(body.valid, false);
    assert.equal(body.reason, 'pending', 'the EM requested; the owner has not clicked yet');
  });

  const card = pworld.responseRecorder();
  await handlers.handleGetGrantCard(pworld.ownerGet(), card, grantId);
  const approveRes = pworld.responseRecorder();
  await handlers.handlePostGrantDecision(
    pworld.ownerJsonReq({ nonce: JSON.parse(card.body).nonce }), approveRes, grantId, 'approve');
  assert.equal(approveRes.status, 200);

  await pworld.withRuntimeToken('the-token', async () => {
    const after = pworld.responseRecorder();
    await handlers.handleGetGrantCheck(
      pworld.jsonGet({ headers: { 'x-ctm-session-id': TL }, bearer: 'the-token' }), after, grantId, checkUrl(grantId));
    const body = JSON.parse(after.body);
    assert.equal(body.valid, true);
    assert.equal(body.reason, 'ok');
    assert.equal(body.quote, 'push it');

    const consumed = pworld.responseRecorder();
    await handlers.handlePostGrantConsume(
      pworld.jsonReq({ ctm_session_id: TL, result: { ok: true } }, { bearer: 'the-token' }), consumed, grantId);
    assert.equal(consumed.status, 200);
    assert.deepEqual(JSON.parse(consumed.body), { ok: true, consumed_uses: 1 });

    const again = pworld.responseRecorder();
    await handlers.handlePostGrantConsume(pworld.jsonReq({ ctm_session_id: TL }, { bearer: 'the-token' }), again, grantId);
    assert.equal(again.status, 409, 'a spent grant is not a 200');
    assert.equal(JSON.parse(again.body).code, 'consumed');
  });

  // A second grant, revoked while still active, and the lane sees the withdrawal.
  const second = pworld.responseRecorder();
  await pworld.withRuntimeToken('the-token', async () => handlers.handlePostGrantRequest(
    pworld.jsonReq({ ctm_session_id: EM, grantee_session_id: TL, action: 'git_push', target: S.GIT_TARGET, quote: 'again' },
      { bearer: 'the-token' }), second, w.programId));
  const secondId = JSON.parse(second.body).id;
  const vCard = pworld.responseRecorder();
  await handlers.handleGetGrantCard(pworld.ownerGet(), vCard, secondId);
  const vApprove = pworld.responseRecorder();
  await handlers.handlePostGrantDecision(
    pworld.ownerJsonReq({ nonce: JSON.parse(vCard.body).nonce }), vApprove, secondId, 'approve');
  assert.equal(vApprove.status, 200);

  await pworld.withRuntimeToken('the-token', async () => {
    const revoked = pworld.responseRecorder();
    await handlers.handlePostGrantRevoke(pworld.jsonReq({ ctm_session_id: EM }, { bearer: 'the-token' }), revoked, secondId);
    assert.equal(revoked.status, 200);
    assert.deepEqual(JSON.parse(revoked.body), { ok: true, changes: 1 });

    const after = pworld.responseRecorder();
    await handlers.handleGetGrantCheck(
      pworld.jsonGet({ headers: { 'x-ctm-session-id': TL }, bearer: 'the-token' }), after, secondId, checkUrl(secondId));
    assert.equal(JSON.parse(after.body).reason, 'revoked');

    const unknown = pworld.responseRecorder();
    await handlers.handlePostGrantRevoke(pworld.jsonReq({ ctm_session_id: EM }, { bearer: 'the-token' }), unknown, 'g_nope');
    assert.equal(unknown.status, 404, 'an unknown id is the only 404 here');
  });
});

test('two racing consume doors on one max_uses:1 grant answer exactly one 200', async () => {
  const w = pworld.world();
  const added = await pworld.requestGitGrant(w);
  await pworld.approve(w, added.id);
  const handlers = pworld.configureRoutes(w);

  const call = () => pworld.withRuntimeToken('the-token', async () => {
    const res = pworld.responseRecorder();
    await handlers.handlePostGrantConsume(pworld.jsonReq({ ctm_session_id: TL }, { bearer: 'the-token' }), res, added.id);
    return res;
  });
  const race = await Promise.all([call(), call()]);
  assert.equal(race.filter((res) => res.status === 200).length, 1, 'exactly one consume wins');
  assert.equal(pworld.grantRow(w.db, added.id).consumed_uses, 1);
});

// --- the flag --------------------------------------------------------------------------------

test('CTM_PROGRAM_GRANTS=0 answers 404 grants_disabled on every grant route', async (t) => {
  const w = pworld.world();
  const added = await pworld.requestGitGrant(w);
  const handlers = pworld.configureRoutes(w);
  const previous = process.env.CTM_PROGRAM_GRANTS;
  t.after(() => {
    if (previous === undefined) delete process.env.CTM_PROGRAM_GRANTS;
    else process.env.CTM_PROGRAM_GRANTS = previous;
  });
  process.env.CTM_PROGRAM_GRANTS = '0';

  const calls = [
    ['request', (res) => handlers.handlePostGrantRequest(
      pworld.jsonReq({ action: 'git_push', grantee_session_id: TL, target: S.GIT_TARGET }), res, w.programId)],
    ['check', (res) => handlers.handleGetGrantCheck(
      pworld.jsonGet(), res, added.id, new URL('http://localhost/x'))],
    ['consume', (res) => handlers.handlePostGrantConsume(pworld.jsonReq({}), res, added.id)],
    ['revoke', (res) => handlers.handlePostGrantRevoke(pworld.jsonReq({}), res, added.id)],
    ['card', (res) => handlers.handleGetGrantCard(pworld.ownerGet(), res, added.id)],
    ['approve', (res) => handlers.handlePostGrantDecision(
      pworld.ownerJsonReq({ nonce: 'x' }), res, added.id, 'approve')],
    ['deny', (res) => handlers.handlePostGrantDecision(
      pworld.ownerJsonReq({ nonce: 'x' }), res, added.id, 'deny')],
  ];
  for (const [name, call] of calls) {
    const res = pworld.responseRecorder();
    await call(res);
    assert.equal(res.status, 404, name);
    assert.equal(JSON.parse(res.body).code, 'grants_disabled', name);
  }
  assert.equal(pworld.grantRow(w.db, added.id).state, 'pending');
});

test('CTM_PROGRAM_GRANTS reads through lib/env-flags.js and defaults ON in source', () => {
  const previous = process.env.CTM_PROGRAM_GRANTS;
  delete process.env.CTM_PROGRAM_GRANTS;
  try {
    assert.equal(S.programsApi.grantsEnabled(), true);
    process.env.CTM_PROGRAM_GRANTS = '1';
    assert.equal(S.programsApi.grantsEnabled(), true);
  } finally {
    if (previous === undefined) delete process.env.CTM_PROGRAM_GRANTS;
    else process.env.CTM_PROGRAM_GRANTS = previous;
  }
});

// --- the owner's WORDS, not a click ----------------------------------------

// The grant's sha — the owner types the 8-char prefix, the grant carries all 40 hex chars.
S.QUOTED_SHA = `00000000${'a'.repeat(32)}`;

S.HUMAN_ROW_TEXT = `${OWNER_QUOTE} please`;
S.QUOTED_TARGET = Object.freeze({ remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: S.QUOTED_SHA });

test('the owner\'s own words in the EM transcript activate the grant — no click', async () => {
  const saidAt = new Date(T0 - 60_000).toISOString();
  const dep = pworld.evidenceDep({ transcriptRows: [{ text: S.HUMAN_ROW_TEXT, at: saidAt, provenance: 'human', row_ref: 'row_1' }] });
  const w = pworld.world({ ownerEvidence: dep });
  const added = await pworld.requestGitGrant(w, { target: S.QUOTED_TARGET });

  assert.equal(added.state, 'active', 'all three conditions hold, so no click is needed');
  assert.deepEqual(added.attestation, { kind: 'owner_words', at: new Date(T0).toISOString(), session_id: EM, row_ref: 'row_1' });
  const row = pworld.grantRow(w.db, added.id);
  assert.equal(row.state, 'active');
  assert.equal(row.quote, OWNER_QUOTE, 'the words are still stored verbatim');
  assert.deepEqual(JSON.parse(row.attestation_json), added.attestation);

  // The words buy exactly what the click buys: the lane can spend the grant.
  assert.equal((await pworld.checkGit(w, added.id, S.QUOTED_TARGET)).valid, true);
  assert.equal((await w.grants.consumeGrant({ id: added.id, callerSessionId: TL })).ok, true);

  // The EM's own last 2 h of that session — one ask, one window.
  assert.deepEqual(dep.calls, [{ emSessionId: EM, sinceIso: new Date(T0 - S.grantsModule.OWNER_WORDS_WINDOW_MS).toISOString() }]);
  assert.equal(S.grantsModule.OWNER_WORDS_WINDOW_MS, 2 * 60 * 60 * 1000);
});

test('the pure matcher collapses whitespace and stays otherwise case-sensitive', () => {
  const transcripts = [{ text: S.HUMAN_ROW_TEXT, provenance: 'human', row_ref: 'r' }];
  assert.deepEqual(
    S.grantsModule.attestOwnerWords({
      quote: 'push  memda-oss\n00000000', action: 'git_push', target: S.QUOTED_TARGET,
      transcriptRows: transcripts, programmaticSubmissions: [],
    }),
    { ok: true, reason: 'ok', row_ref: 'r', at: null },
    'a differently-spaced quote is the same words',
  );
  assert.equal(S.grantsModule.attestOwnerWords({
    quote: 'Push memda-oss 00000000', action: 'git_push', target: S.QUOTED_TARGET, transcriptRows: transcripts,
  }).reason, 'quote_not_found', 'case matters — the owner\'s capitals are theirs');

  // Each non-git action names its own target.
  assert.equal(S.grantsModule.attestOwnerWords({
    quote: `publish ${INSTALLER_PACKAGE}@1.2.3`, action: 'npm_publish', target: { package: INSTALLER_PACKAGE, version: '1.2.3' },
    transcriptRows: [{ text: `publish ${INSTALLER_PACKAGE}@1.2.3 now`, provenance: 'human' }],
  }).ok, true);
  assert.equal(S.grantsModule.attestOwnerWords({
    quote: 'restart ctm on box-a', action: 'restart_primary', target: { machine: 'box-a' },
    transcriptRows: [{ text: 'restart ctm on box-a', provenance: 'human' }],
  }).ok, true);
});

test('relayed, CTM-typed, unnamed or absent words all leave the grant pending with a reason', async () => {
  const humanRow = { text: S.HUMAN_ROW_TEXT, at: new Date(T0).toISOString(), provenance: 'human', row_ref: 'r' };

  // (1) The SAME text as a peer row: a teammate relay is not the owner (condition 2).
  const peerText = `Another Claude session sent a message: ${S.HUMAN_ROW_TEXT}`;
  assert.equal(S.classifyUserProvenance({ provider: 'claude', text: peerText }).provenance, 'peer',
    'the fixture really is the peer-relay envelope');
  let w = pworld.world({ ownerEvidence: pworld.evidenceDep({ transcriptRows: [{ text: peerText, provenance: 'peer' }] }) });
  let added = await pworld.requestGitGrant(w, { target: S.QUOTED_TARGET });
  assert.equal(added.state, 'pending');
  assert.equal(added.reason, 'not_human');
  assert.equal(pworld.grantRow(w.db, added.id).state, 'pending', 'a relayed sentence leaves the click card in charge');

  // (2) CTM put that text on the wire itself (condition 3) — by full text, by preview, and by the
  // ledger's hash of the EXACT quote (the raw-text fingerprint; a longer text only matches by substring).
  for (const entry of [
    { text: S.HUMAN_ROW_TEXT },
    { preview: S.HUMAN_ROW_TEXT },
    { textHash: S.grantsModule.submissionTextHash(OWNER_QUOTE) },
  ]) {
    w = pworld.world({ ownerEvidence: pworld.evidenceDep({ transcriptRows: [humanRow], programmaticSubmissions: [entry] }) });
    added = await pworld.requestGitGrant(w, { target: S.QUOTED_TARGET });
    assert.equal(added.state, 'pending', JSON.stringify(entry));
    assert.equal(added.reason, 'programmatic_match');
  }

  // (3) A quote that names no sha cannot become a go.
  w = pworld.world({ ownerEvidence: pworld.evidenceDep({ transcriptRows: [{ ...humanRow, text: 'please push it' }] }) });
  added = await pworld.requestGitGrant(w, { target: S.QUOTED_TARGET, quote: 'please push it' });
  assert.equal(added.state, 'pending');
  assert.equal(added.reason, 'target_not_named');

  // (4) A quote the owner never said.
  w = pworld.world({ ownerEvidence: pworld.evidenceDep({ transcriptRows: [humanRow] }) });
  added = await pworld.requestGitGrant(w, { target: S.QUOTED_TARGET, quote: 'push memda-oss deadbeef' });
  assert.equal(added.state, 'pending');
  assert.equal(added.reason, 'quote_not_in_transcript'); // a fresh store that never carried the words names the miss.

  // (5) No reader deployed, and a reader that throws — both are evidence_unavailable, never a guess.
  w = pworld.world();
  assert.equal((await pworld.requestGitGrant(w, { target: S.QUOTED_TARGET })).reason, 'evidence_unavailable');
  assert.equal((await pworld.requestGitGrant(w, { target: S.QUOTED_TARGET, quote: '' })).reason, 'quote_missing');
  const previousError = console.error;
  console.error = () => {};
  try {
    w = pworld.world({ ownerEvidence: () => { throw new Error('store down'); } });
    const thrown = await pworld.requestGitGrant(w, { target: S.QUOTED_TARGET });
    assert.equal(thrown.state, 'pending');
    assert.equal(thrown.reason, 'evidence_unavailable', 'an unreadable reader must never approve');
  } finally {
    console.error = previousError;
  }
});



test('the production reader reads real v2 rows + the real ledger through dbModule', async () => {
  const w = pworld.world();
  S.ensureConversationStoreV2(w.db);
  S.ensureRemoteRelaySchema(w.db);
  // The production door uses the wall clock (deps.now defaults to Date.now()), so seed "just now".
  const nowMs = Date.now();
  pworld.seedTranscriptRow(w.db, {
    stableKey: 'sk_human', kind: 'user_prompt', text: S.HUMAN_ROW_TEXT, provenance: 'human', positionKey: '0001', atMs: nowMs - 1000,
  });
  // A relayed copy parked in the same transcript must NOT count — it is the same text, peer-classed.
  pworld.seedTranscriptRow(w.db, {
    stableKey: 'sk_peer', kind: 'context_note', text: `Another Claude session sent a message: ${S.HUMAN_ROW_TEXT}`,
    provenance: 'peer', positionKey: '0002', atMs: nowMs - 900,
  });
  const handlers = pworld.configureProductionRoutes(w);

  const active = await pworld.postGrant(w, handlers, {
    ctm_session_id: EM, grantee_session_id: TL, action: 'git_push', target: S.QUOTED_TARGET, quote: OWNER_QUOTE,
  });
  assert.equal(active.status, 200);
  assert.equal(active.body.state, 'active', 'the production reader found the owner\'s own row');
  assert.equal(active.body.reason, 'ok');
  const stored = JSON.parse(pworld.grantRow(w.db, active.body.id).attestation_json);
  assert.equal(stored.kind, 'owner_words');
  assert.equal(stored.row_ref, 'sk_human', 'the row_ref is the v2 stable key');

  // The ledger half: a submission that carried EXACTLY the quote is a programmatic match.
  S.upsertRemoteSubmission(w.db, {
    messageId: 'msg_1', sessionId: EM, messageType: 'session.send_message', text: OWNER_QUOTE, status: 'accepted_by_terminal',
  }, nowMs - 500);
  const blocked = await pworld.postGrant(w, handlers, {
    ctm_session_id: EM, grantee_session_id: TL, action: 'git_push', target: { ...S.QUOTED_TARGET, sha: 'e'.repeat(40) }, quote: OWNER_QUOTE,
  });
  assert.equal(blocked.body.state, 'pending', 'CTM-typed text can never pass as the owner\'s');
  assert.equal(blocked.body.reason, 'programmatic_match');

  // …and a quote the transcript never carried is not a guess — this route deploys no freshness seam, so the miss is transcript_behind rather than quote_not_in_transcript.
  const other = await pworld.postGrant(w, handlers, {
    ctm_session_id: EM, grantee_session_id: TL, action: 'git_push',
    target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: `cafe0000${'b'.repeat(32)}` },
    quote: 'push memda-oss cafe0000',
  });
  assert.equal(other.body.state, 'pending', 'that sha is nowhere in the transcript');
  assert.equal(other.body.reason, 'transcript_behind'); // No injected freshness on this route -> the absent-dep shape, so the miss is transcript_behind rather than quote_not_in_transcript.
});

// An owner session is long. The go sits AFTER hundreds of older items; the
// reader must be newest-first and time-bounded, or the recent row is never seen (the first cut paged an
// ASC read with a backward cursor and re-read the oldest 500 rows forever).
test('the owner row is found behind 1200 older transcript items (newest-first, time-bounded read)', async () => {
  const w = pworld.world();
  S.ensureConversationStoreV2(w.db);
  S.ensureRemoteRelaySchema(w.db);
  const nowMs = Date.now();
  for (let i = 0; i < 1200; i += 1) {
    pworld.seedTranscriptRow(w.db, {
      stableKey: `sk_old_${i}`, kind: 'user_prompt', text: `older prompt ${i}`, provenance: 'human',
      positionKey: String(i).padStart(6, '0'), atMs: nowMs - 60_000 + i,
    });
  }
  pworld.seedTranscriptRow(w.db, {
    stableKey: 'sk_recent', kind: 'user_prompt', text: S.HUMAN_ROW_TEXT, provenance: 'human', positionKey: '999999', atMs: nowMs - 10,
  });
  const handlers = pworld.configureProductionRoutes(w);
  const res = await pworld.postGrant(w, handlers, {
    ctm_session_id: EM, grantee_session_id: TL, action: 'git_push', target: S.QUOTED_TARGET, quote: OWNER_QUOTE,
  });
  assert.equal(res.body.state, 'active', 'the recent owner row behind 1200 older items counts');
  assert.equal(JSON.parse(pworld.grantRow(w.db, res.body.id).attestation_json).row_ref, 'sk_recent');
});
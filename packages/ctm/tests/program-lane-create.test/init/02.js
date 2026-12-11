// @test-inputs: ../../../lib/program/lane-create.js ../../../lib/program/lane-marker.js ../../../lib/program/placement.js ../../../lib/program/harness-pick.js ../../../lib/program/lane-model.js ../../../lib/program/lane-launch.js ../../../lib/program/staffing.js ../../../lib/program/store-read.js ../../../lib/storage/program-store.js ../../../lib/migrations/v64-program-store.js ../../../lib/api/programs.js ../../../lib/auth-rules.js ../../../lib/api/programs/ ../../../lib/auth-rules/ ../../../lib/program/economy-wiring.js ../../../lib/storage/delegate-pref-mirror-store.js ../../../lib/migrations/v48-delegate-pref-mirror.js
'use strict';
const S = require('../state');
const pmachine = require('../parts/01-machine');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const EM = 'sess-em';
const AT = '2026-11-06T00:00:00.000Z';



test('a ROUTED default:claude mirror row reaches the lane door and creates an ECONOMY lane', async () => {
  const w = pmachine.world();
  const spies = pmachine.launchSpies();
  const store = pmachine.mirrorStore();
  store.upsertFromLadder('claude', '', [{ rung: 'default', value: { ...S.ROUTED_ROW } }]);
  pmachine.configureRoute(w, spies, {
    ...S.buildEconomyDeps({ dbModule: { delegatePrefMirror: store } }, { admission: S.HEALTHY_ADMISSION }),
    writeLeadRoute: async (args) => args,
  });
  const { handlePostLaneCreate } = S.programsApi._handlers();

  const res = pmachine.responseRecorder();
  await pmachine.withRuntimeToken('the-token', async () => handlePostLaneCreate(
    pmachine.jsonReq(S.ECONOMY_PAYLOAD, { bearer: 'the-token', sessionId: EM }), res, w.programId,
  ));
  assert.equal(res.status, 200, res.body);
  const body = JSON.parse(res.body);
  assert.equal(body.model_choice.tier, 'economy');
  assert.equal(body.model_choice.model, 'deepseek-v4p1-flash');
  assert.equal(body.model_choice.route, 'portkey-int-example-modal');
  assert.equal(body.model_choice.source, 'rule');
  assert.deepEqual(body.model_choice.signal, { q1: true, q2: true, q3: true, q4: true, q5: true });
  assert.deepEqual(body.model_choice.refusals, []);
  assert.equal(spies.calls.create.length, 1, 'an economy lane is launched, not refused');

  // The verdict rides the JSON column the row already has — no new column, no migration.
  const row = w.db.prepare('SELECT model_choice_json FROM program_lanes WHERE ticket_id = ?').get(body.ticket_id);
  const stored = JSON.parse(row.model_choice_json);
  assert.equal(stored.tier, 'economy');
  assert.deepEqual(stored.delegate_default, { model: 'deepseek-v4p1-flash', lane: 'routed', route: 'portkey-int-example-modal' });
});

test('an UNWIRED CTM says economy_default_unset — never economy_route_native', async () => {
  const w = pmachine.world();
  pmachine.configureRoute(w, pmachine.launchSpies());
  const { handlePostLaneCreate } = S.programsApi._handlers();
  const res = pmachine.responseRecorder();
  await pmachine.withRuntimeToken('the-token', async () => handlePostLaneCreate(
    pmachine.jsonReq({ ...S.ECONOMY_PAYLOAD, source_md: undefined }, { bearer: 'the-token', sessionId: EM }), res, w.programId,
  ));
  assert.equal(res.status, 409);
  const body = JSON.parse(res.body);
  assert.equal(body.code, 'economy_not_allowed');
  assert.equal(body.reason, 'economy_default_unset', 'no delegate row was read — not a native pick');
  assert.match(body.message, /No delegate default row was read/);
});

test('the HTTP lane-create door forwards a declared scope_paths — a non-protected scope creates an economy lane, a protected one becomes an L3 Opus lane', async () => {
  // `handlePostLaneCreate` must forward `scope_paths`, so an economy claim reaches `q2` with a declared
  // scope rather than being refused `scope_paths_required` before the delegate row is read.
  // All three halves drive the REAL door over the REAL mirror store: (a) a declared non-protected scope
  // must reach `q2` and let the economy lane launch; (b) a declared protected scope is globbed and, since
  // the level is decided first, becomes an L3 lane on the Opus lead; (c) a MISSING scope on a writing
  // type is refused with the field named.
  //
  // The scope literal is the SAME array the memda client posts: packages/agent/tests/program-tools-lane-close.test.js,
  // test `a tool-input scope_paths reaches the POST body through the real client (frozen literal)`
  // captures `body.scope_paths === ['packages/ctm/lib/program/report.js']` (S.CTM_DIR resolves the CTM
  // package, so the two spellings are byte-identical — no memda code is required from CTM).
  const MEMDA_CAPTURED_SCOPE_PATHS = Object.freeze([`${S.CTM_DIR}/lib/program/report.js`]);
  const routeDeps = (w, spies) => {
    const store = pmachine.mirrorStore();
    store.upsertFromLadder('claude', '', [{ rung: 'default', value: { ...S.ROUTED_ROW } }]);
    pmachine.configureRoute(w, spies, {
      ...S.buildEconomyDeps({ dbModule: { delegatePrefMirror: store } }, { admission: S.HEALTHY_ADMISSION }),
      writeLeadRoute: async (args) => args,
    });
  };

  // (a) NON-protected scope: the field reaches `q2`, all five signals pass, the lane launches on economy.
  const ok = pmachine.world();
  const okSpies = pmachine.launchSpies();
  routeDeps(ok, okSpies);
  const { handlePostLaneCreate } = S.programsApi._handlers();
  const okRes = pmachine.responseRecorder();
  await pmachine.withRuntimeToken('the-token', async () => handlePostLaneCreate(
    pmachine.jsonReq({ ...S.ECONOMY_PAYLOAD, scope_paths: [...MEMDA_CAPTURED_SCOPE_PATHS] }, { bearer: 'the-token', sessionId: EM }),
    okRes, ok.programId,
  ));
  assert.equal(okRes.status, 200, okRes.body);
  const okBody = JSON.parse(okRes.body);
  assert.equal(okBody.model_choice.tier, 'economy', 'the declared scope reached Q2 — otherwise Q2 refuses');
  assert.deepEqual(okBody.model_choice.signal, { q1: true, q2: true, q3: true, q4: true, q5: true });
  assert.deepEqual(okBody.model_choice.refusals, []);
  assert.equal(okSpies.calls.create.length, 1, 'the economy lane is launched, not refused');

  // (b) PROTECTED scope: the SAME forwarded field is globbed at `q2` against the deny list (`**/lib/landing/**`).
  // The level is decided BEFORE the model choice, so a declared writing type on a protected scope is no
  // longer refused `protected_path:` — it is an L3 lane, and L3 re-resolves the lead to the tier default
  // (Opus) whatever the program's staffing default says.
  const bad = pmachine.world();
  const badSpies = pmachine.launchSpies();
  routeDeps(bad, badSpies);
  const badRes = pmachine.responseRecorder();
  await pmachine.withRuntimeToken('the-token', async () => handlePostLaneCreate(
    pmachine.jsonReq({ ...S.ECONOMY_PAYLOAD, scope_paths: [`${S.CTM_DIR}/lib/landing/never-block-settle.js`] }, { bearer: 'the-token', sessionId: EM }),
    badRes, bad.programId,
  ));
  assert.equal(badRes.status, 200, badRes.body);
  const badBody = JSON.parse(badRes.body);
  assert.equal(badBody.model_choice.tier, 'default', 'L3 places the lead on the tier default, not economy');
  assert.equal(badBody.model_choice.model, 'claude-opus-4-5');
  assert.equal(badBody.review_level, 'L3', 'the protected hit raises the level to L3');
  assert.equal(badSpies.calls.create.length, 1, 'the L3 lane launches on the Opus lead');

  // (c) NO scope on a writing type: the scope check's own refusal — it precedes `q2`'s `scope_paths_required`
  // because the level decides the lead, and a writing type with no scope has no level to decide.
  const none = pmachine.world();
  const noneSpies = pmachine.launchSpies();
  routeDeps(none, noneSpies);
  const noneRes = pmachine.responseRecorder();
  await pmachine.withRuntimeToken('the-token', async () => handlePostLaneCreate(
    pmachine.jsonReq({ ...S.ECONOMY_PAYLOAD, scope_paths: undefined }, { bearer: 'the-token', sessionId: EM }),
    noneRes, none.programId,
  ));
  assert.equal(noneRes.status, 400, noneRes.body);
  const noneBody = JSON.parse(noneRes.body);
  assert.equal(noneBody.code, 'invalid_request');
  assert.equal(noneBody.field, 'scope_paths', 'the refusal names the missing field');
  assert.equal(noneSpies.calls.create.length, 0, 'a scope-less economic lane never launches');
});

test('a NATIVE delegate pick says economy_route_native, and names the row it read; a sick route says economy_route_unhealthy', async () => {
  const rule = S.laneModel.economyEligibility;
  // These probes pin `q4`'s own states, so each one declares a real non-protected scope (an empty one
  // is now refused earlier, at `q2`, with `scope_paths_required`).
  const scope = [`${S.CTM_DIR}/lib/program/report.js`];
  assert.equal(rule({ laneClass: 'mechanical', scopePaths: scope }).reason, 'economy_default_unset');
  assert.equal(rule({ laneClass: 'mechanical', scopePaths: scope, delegateDefault: { model: 'some-native-model', route: null } }).reason, 'economy_route_native');
  assert.equal(rule({ laneClass: 'mechanical', scopePaths: scope, delegateDefault: { model: 'some-native-model', route: 'native' } }).reason, 'economy_route_native');
  assert.equal(rule({
    laneClass: 'mechanical', scopePaths: scope, delegateDefault: { model: 'routed-model', route: 'routed-x' }, routeHealth: S.UNHEALTHY,
  }).reason, 'economy_route_unhealthy');

  // The refusal MESSAGE names the row that was read (model, lane, route), so the next reader never has
  // to re-run the rule by hand to learn WHY the lane is on the expensive model.
  const w = pmachine.world();
  await assert.rejects(
    S.laneCreate.createLane(
      // A COMPLETE economy request declares `work_type`, so the eligibility rule's own `q4` refusal (a
      // native, route-less pick) is the one that fires.
      pmachine.argsFor(w.programId, { slug: 'lane-native', lane_class: 'mechanical', model_tier: 'economy', work_type: 'bugfix' }),
      pmachine.depsFor(w, pmachine.launchSpies(), { delegateDefault: { model: 'some-native-model', route: null }, routeHealth: S.HEALTHY }),
    ),
    (error) => {
      assert.equal(error.code, 'economy_not_allowed');
      assert.equal(error.reason, 'economy_route_native');
      assert.match(error.message, /Delegate default read: model=some-native-model lane=native route=\(none\)/);
      assert.deepEqual(error.refusals, ['economy_route_native']);
      return true;
    },
  );
});

test('a lane on a NATIVE delegate pick stores refusals and still launches on the TL default', async () => {
  const w = pmachine.world();
  const spies = pmachine.launchSpies();
  const lane = await S.laneCreate.createLane(
    pmachine.argsFor(w.programId, { slug: 'lane-native', lane_class: 'mechanical' }),
    pmachine.depsFor(w, spies, { delegateDefault: { model: 'some-native-model', route: null }, routeHealth: S.HEALTHY }),
  );
  assert.equal(lane.model_choice.tier, 'default');
  assert.equal(lane.model_choice.model, 'claude-opus-4-5');
  assert.deepEqual(lane.model_choice.refusals, ['economy_route_native']);
  assert.deepEqual(lane.model_choice.signal, { q1: true, q2: true, q3: true, q4: false, q5: false });
  assert.deepEqual(lane.model_choice.delegate_default, { model: 'some-native-model', lane: 'native', route: null });
});

test('over a promise-answering store createLane still answers the ticket it minted — and its writes stay sequential', async () => {
  const w = pmachine.world();
  const spies = pmachine.launchSpies();
  const { mutate, ops, maxInFlight } = pmachine.promisedStore(w.store);
  const result = await S.laneCreate.createLane(pmachine.argsFor(w.programId), pmachine.depsFor(w, spies, { mutate }));

  assert.equal(String(result.ticket_id).startsWith('lane_'), true,
    `the created ticket is read off the resolved promise, not undefined: ${JSON.stringify(result.ticket_id)}`);
  const row = w.db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(result.ticket_id);
  assert.ok(row, 'the lane row is really there');
  assert.equal(row.ctm_session_id, result.ctm_session_id, 'the launched session id is on the row');
  assert.equal(spies.calls.create.length, 1, 'the session was really created once');

  assert.equal(maxInFlight(), 1, 'two program-store writes were in flight at once (Promise.all?)');
  // Step 9 binds through the CAS — the row the launch produced is unbound, so `null` is
  // the expected value, and `programLaneUpdate` is no longer the binding's writer.
  assert.deepEqual(ops, ['programLaneCreate', 'programMemberUpsert', 'programLaneRebind']);
});

// --- The launch fence (a bound lane row is never re-launched) ----------------
//
// The launch fence: a lane row that already names a session is NEVER launched for, whatever that
// session's liveness. The row is re-read after it exists and before any worktree or session, so a
// request that lost a race — or a fixture that hands back a bound row — costs nothing but the refusal.

test('a lane row that already names a session is refused lane_session_bound, with no launch and no worktree', async () => {
  const w = pmachine.world();
  // The row this request would be given, created through the real store and bound through the ONE CAS.
  const bound = w.mutate('programLaneCreate', {
    programId: w.programId, slug: 'lane-alpha', title: 'lane-alpha', laneClass: 'implementation',
    whySession: 'multi_wp', scopeMd: 's', sourceMd: '', repoRoot: S.REPO, machineId: '', harness: 'claude-code',
    modelChoiceJson: '{}', placementJson: '{}', ctmSessionId: null, createdAt: AT,
  });
  w.mutate('programLaneRebind', { ticketId: bound.ticket_id, expectedCtmSessionId: null, ctmSessionId: 'sess-elsewhere' });

  const spies = pmachine.launchSpies();
  const worktrees = [];
  // The store answers this request with the row it already has for the slug — the bound-row state
  // the fence exists for. Every other op goes to the real store.
  const mutate = (op, args) => Promise.resolve(op === 'programLaneCreate' ? { ticket_id: bound.ticket_id } : w.store.mutate(op, args));

  await assert.rejects(
    S.laneCreate.createLane(pmachine.argsFor(w.programId), pmachine.depsFor(w, spies, {
      mutate,
      createWorktree: async (input) => { worktrees.push(input); return { path: `${input.repoRoot}/.wt` }; },
    })),
    (error) => error instanceof S.ProgramError
      && error.code === 'lane_session_bound'
      && error.ticket_id === bound.ticket_id
      && error.ctm_session_id === 'sess-elsewhere',
    'the refusal names both the lane and the session that holds it',
  );
  assert.equal(spies.calls.create.length, 0, 'no session was created');
  assert.equal(spies.calls.submit.length, 0, 'nothing was submitted');
  assert.equal(worktrees.length, 0, 'no worktree was created');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 1, 'no second lane row');
  assert.equal(w.db.prepare('SELECT ctm_session_id FROM program_lanes WHERE ticket_id = ?').get(bound.ticket_id).ctm_session_id,
    'sess-elsewhere', 'the existing binding is untouched');
});

// --- A recycled lane name gets its OWN branch ------------------------------------------------------
//
// The retired name was `${program.slug}-${laneSlug}` — a name that is STABLE for a
// given (program, lane), while git-utils.createWorktree (git-utils.js:1081-1113) REUSES a registered
// worktree of the same name and ATTACHES to an existing branch of the same name ("common after a
// worktree was removed but its branch was kept"). A recycled lane name therefore inherited an older
// lane's commits silently. The new branch name carries the lane TICKET's hex, which is new per lane,
// so the reuse/attach path can never hand a lane someone else's history.
//
// This runs against a REAL temp git repo and the REAL git-utils.createWorktree (no fake creator), which
// is the only way to exercise that reuse/attach path.
test('recycling a lane name yields two DISTINCT branches — the second starts at the base commit', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lane-recycle-'));
  S.TEMP_DIRS.push(repo);
  const gitEnv = S.sanitizedGitEnv();
  const runGit = (cwd, args) => S.gitUtils.git(cwd, args, undefined, { env: gitEnv });
  await runGit(repo, ['init', '-q', '--initial-branch=main']);
  await runGit(repo, ['config', 'user.email', 'ctm@test']);
  await runGit(repo, ['config', 'user.name', 'CTM Test']);
  await runGit(repo, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# base\n');
  await runGit(repo, ['add', '.']);
  await runGit(repo, ['commit', '-q', '-m', 'init']);
  const baseSha = (await runGit(repo, ['rev-parse', 'HEAD'])).trim();

  const w = pmachine.world();
  const spies = pmachine.launchSpies();
  const deps = pmachine.depsFor(w, spies, {
    machines: [pmachine.machine({ repos: [repo] })],
    // The production adapter's shape (server/init/14.js): the object the lane passes is unpacked into
    // git-utils' positional (cwd, name, baseBranch, options).
    createWorktree: ({ repoRoot, name }) => S.gitUtils.createWorktree(repoRoot, name, undefined, { namespace: 'claude', env: gitEnv }),
  });
  const laneArgs = () => pmachine.argsFor(w.programId, { slug: 'transform', repo_root: repo });

  // Lane 1: `transform`, on its own branch — then a commit that only THIS lane has.
  const first = await S.laneCreate.createLane(laneArgs(), deps);
  const firstBranch = `transform-${String(first.ticket_id).slice(-6)}`;
  const firstWt = path.join(repo, '.claude', 'worktrees', firstBranch);
  assert.equal(fs.existsSync(path.join(firstWt, 'README.md')), true, 'lane 1 has its own worktree on its own branch');
  fs.writeFileSync(path.join(firstWt, 'lane-one.txt'), 'work only lane one did\n');
  await runGit(firstWt, ['add', '-A']);
  await runGit(firstWt, ['commit', '-q', '-m', 'lane one work']);
  const firstTip = (await runGit(firstWt, ['rev-parse', 'HEAD'])).trim();
  assert.notEqual(firstTip, baseSha, 'lane 1 really moved its branch off the base commit');

  // End lane 1, KEEPING its branch (nothing deletes it), then free the lane NAME. The store keeps
  // UNIQUE (program_id, slug) — lane names are unchanged — so a name can only be recycled once the old
  // row is gone: a branch kept after its lane was cleared.
  w.mutate('programLaneUpdate', { ticketId: first.ticket_id, endedJson: JSON.stringify({ at: AT, by: 'owner', reason: 'owner_stop' }) });
  w.db.prepare('DELETE FROM program_lanes WHERE ticket_id = ?').run(first.ticket_id);

  // Lane 2: the SAME lane name. A program-slug-derived branch would be the identical string and the
  // creator would attach to lane 1's branch — inheriting its commit.
  const second = await S.laneCreate.createLane(laneArgs(), deps);
  const secondBranch = `transform-${String(second.ticket_id).slice(-6)}`;
  const secondWt = path.join(repo, '.claude', 'worktrees', secondBranch);

  assert.notEqual(second.ticket_id, first.ticket_id);
  assert.notEqual(secondBranch, firstBranch, 'two distinct branches, one per lane ticket');
  assert.equal(fs.existsSync(path.join(secondWt, 'README.md')), true, 'lane 2 has its own worktree');
  const secondTip = (await runGit(secondWt, ['rev-parse', 'HEAD'])).trim();
  assert.equal(secondTip, baseSha, "lane 2 starts at the base commit, NOT at lane 1's commit");
  assert.equal(fs.existsSync(path.join(secondWt, 'lane-one.txt')), false, "lane 1's work is not in lane 2");
  const branches = (await runGit(repo, ['branch', '--format=%(refname:short)'])).split('\n').map((line) => line.trim());
  assert.equal([firstBranch, secondBranch].every((branch) => branches.includes(branch)), true,
    `both lane branches exist (${branches.join(', ')})`);
});

test('a retry after a failed launch REUSES the lane row — same ticket, ended cleared, new session, TL member, same branch', async () => {
  const w = pmachine.world();
  const launch = pmachine.flakyLaunch({ failures: 1 });
  const worktrees = pmachine.worktreeSpy();
  // `writeLaneMarker` is stubbed: this lane's worktree is a path that does not exist, and the marker is
  // deliberately non-fatal in production, so the assertion surface stays the row.
  const deps = () => pmachine.depsFor(w, launch, {
    createWorktree: worktrees.createWorktree,
    writeLaneMarker: async () => ({ ok: true }),
  });

  // (1) The launch fails after the row insert: the lane is ended `launch_failed`, its slug still held.
  await assert.rejects(S.laneCreate.createLane(pmachine.argsFor(w.programId), deps()), (error) => {
    assert.equal(error.code, 'launch_failed');
    assert.equal(error.detail, 'session_create_failed');
    return true;
  });
  const failed = w.db.prepare('SELECT * FROM program_lanes').get();
  assert.equal(JSON.parse(failed.ended_json).reason, 'launch_failed');
  assert.equal(failed.ctm_session_id, null, 'no session was ever recorded');
  const ticketId = failed.ticket_id;
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_members WHERE ticket_id = ?').get(ticketId).n, 0,
    'a failed launch leaves no membership row');

  // (2) The SAME slug, retried. Before the fix this threw the raw `UNIQUE constraint failed` (-> 500).
  const retried = await S.laneCreate.createLane(pmachine.argsFor(w.programId), deps());

  assert.equal(retried.ticket_id, ticketId, 'the retry reuses the row — same ticket, same branch, same worktree');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 1, 'no second row: the leftover is reused, never duplicated');
  const row = w.db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(ticketId);
  assert.equal(row.ended_json, null, 'the row is live again');
  assert.equal(row.ctm_session_id, retried.ctm_session_id);
  assert.equal(typeof row.ctm_session_id === 'string' && row.ctm_session_id.length > 0, true, 'the NEW session id is on the row');
  assert.equal(row.title, 'lane-alpha', 'the row keeps its own lane name');
  assert.equal(JSON.parse(row.model_choice_json).model, 'claude-opus-4-5');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes WHERE ended_json IS NULL').get().n, 1,
    'exactly one live lane, and it is the reused one');

  const members = w.db.prepare('SELECT * FROM program_members WHERE ticket_id = ?').all(ticketId);
  assert.equal(members.length, 1, 'the reused lane gets exactly one TL membership row');
  assert.equal(members[0].role, 'tl');
  assert.equal(members[0].ctm_session_id, retried.ctm_session_id);

  assert.equal(worktrees.calls.length, 2, 'both attempts asked for a worktree');
  assert.equal(worktrees.calls[1].branch, worktrees.calls[0].branch, 'the branch is unchanged by the retry');
  assert.equal(worktrees.calls[0].branch, `lane-alpha-${ticketId.slice(-6)}`);
  assert.equal(launch.calls.create.length, 2, 'the second attempt really launched a session');
});

test('a slug held by a LIVE lane is refused lane_slug_taken — the live row is untouched', async () => {
  const w = pmachine.world();
  const first = await S.laneCreate.createLane(pmachine.argsFor(w.programId), pmachine.depsFor(w, pmachine.launchSpies()));

  await assert.rejects(
    S.laneCreate.createLane(pmachine.argsFor(w.programId), pmachine.depsFor(w, pmachine.launchSpies())),
    (error) => {
      assert.equal(error.code, 'lane_slug_taken', 'the raw UNIQUE violation is translated, never leaked as a 500');
      assert.equal(error.field, 'lane_slug');
      assert.equal(error.slug, 'lane-alpha');
      assert.equal(error.program_id, w.programId);
      return true;
    },
  );

  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 1);
  const row = w.db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(first.ticket_id);
  assert.equal(row.ended_json, null, 'the live lane is not ended by a refused retry');
  assert.equal(row.ctm_session_id, first.ctm_session_id, 'nor re-pointed at another session');
});

test('a slug held by a NORMALLY-ended lane is refused too — only a launch_failed leftover is reusable', async () => {
  const w = pmachine.world();
  const first = await S.laneCreate.createLane(pmachine.argsFor(w.programId), pmachine.depsFor(w, pmachine.launchSpies()));
  w.mutate('programLaneUpdate', {
    ticketId: first.ticket_id,
    endedJson: JSON.stringify({ at: AT, by: 'em', outcome: 'stopped', reason: 'owner_stop' }),
  });

  await assert.rejects(
    S.laneCreate.createLane(pmachine.argsFor(w.programId), pmachine.depsFor(w, pmachine.launchSpies())),
    (error) => error.code === 'lane_slug_taken',
  );
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 1);
  assert.equal(JSON.parse(w.db.prepare('SELECT ended_json FROM program_lanes').get().ended_json).reason, 'owner_stop',
    'the ended row keeps its own reason');
});

test('a launch_failed row that recorded a SESSION is not reusable — the same slug is refused', async () => {
  const w = pmachine.world();
  // The route-row failure path (`lead_route_write_failed`): `createSession` succeeded, so the row
  // carries a session id even though the launch failed. A session exists for that slug, so the name is
  // really taken. Before the fix this drove the deleted `brief_submit_failed` path.
  // A routed lane only exists on the explicit economy tier, so that is what this test passes.
  const spies = pmachine.launchSpies();
  const { launchLaneSession } = require('../../../lib/program/lane-launch');
  await assert.rejects(
    S.laneCreate.createLane(
      pmachine.argsFor(w.programId, { lane_class: 'mechanical', model_tier: 'economy', work_type: 'bugfix', scope_paths: [`${S.CTM_DIR}/lib/program/report.js`] }),
      pmachine.depsFor(w, spies, {
        delegateDefault: S.ECONOMY_DELEGATE, routeHealth: S.HEALTHY,
        launchDeps: { ...S.routedLaunch(spies), writeLeadRoute: async () => { throw new Error('session_lead_route write refused'); } },
        launch: (input, deps) => launchLaneSession(input, deps),
      }),
    ),
    (error) => error.code === 'launch_failed',
  );
  const row = w.db.prepare('SELECT * FROM program_lanes').get();
  assert.equal(JSON.parse(row.ended_json).reason, 'launch_failed');
  assert.equal(row.ctm_session_id.length > 0, true, 'the session that exists is recorded');

  await assert.rejects(
    S.laneCreate.createLane(pmachine.argsFor(w.programId), pmachine.depsFor(w, pmachine.launchSpies())),
    (error) => error.code === 'lane_slug_taken',
  );
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 1);
});

test('the store\'s own violation really is the UNIQUE message the module recognises (the earlier 500)', () => {
  const w = pmachine.world();
  const fields = {
    programId: w.programId, slug: 'lane-alpha', title: 'lane-alpha', laneClass: 'implementation',
    whySession: 'multi_wp', scopeMd: 's', sourceMd: '', repoRoot: S.REPO, machineId: '', harness: 'claude-code',
    modelChoiceJson: '{}', placementJson: '{}', ctmSessionId: null, createdAt: AT,
  };
  w.mutate('programLaneCreate', fields);
  let raw = null;
  try {
    w.mutate('programLaneCreate', fields);
  } catch (error) {
    raw = error; // HANDLE: this test asserts on the store's own error shape
  }
  assert.ok(raw, 'the store refuses the duplicate slug itself');
  assert.match(String(raw.message), /^UNIQUE constraint failed: program_lanes\./, `raw store error: ${raw && raw.message}`);
  assert.equal(S.laneCreate.isLaneSlugUniqueViolation(raw), true,
    'the matcher shared by lane-create.js and program-ops.js sees the real better-sqlite3 message');
});

test('the lane door answers 409 lane_slug_taken for a held slug (not 500)', async () => {
  const w = pmachine.world();
  const spies = pmachine.launchSpies();
  pmachine.configureRoute(w, spies);
  const { handlePostLaneCreate } = S.programsApi._handlers();
  const payload = {
    slug: 'lane-alpha', lane_class: 'implementation', why_session: 'multi_wp',
    scope_md: 'Land the alpha piece.', source_md: 'source bytes', repo_root: S.REPO,
  };

  const created = pmachine.responseRecorder();
  await pmachine.withRuntimeToken('the-token', async () => handlePostLaneCreate(
    pmachine.jsonReq(payload, { bearer: 'the-token', sessionId: EM }), created, w.programId,
  ));
  assert.equal(created.status, 200);

  const refused = pmachine.responseRecorder();
  await pmachine.withRuntimeToken('the-token', async () => handlePostLaneCreate(
    pmachine.jsonReq(payload, { bearer: 'the-token', sessionId: EM }), refused, w.programId,
  ));
  assert.equal(refused.status, 409, 'a taken slug is a conflict, never a server fault');
  const body = JSON.parse(refused.body);
  assert.equal(body.ok, false);
  assert.equal(body.code, 'lane_slug_taken');
  assert.match(body.message, /lane-alpha/);
  assert.equal(spies.calls.create.length, 1, 'the refused retry launches nothing');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 1);
});
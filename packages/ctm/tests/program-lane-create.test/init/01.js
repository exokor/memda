'use strict';
const S = require('../state');
const pmachine = require('../parts/01-machine');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const EM = 'sess-em';
const TL = 'sess-tl';
const AT = '2026-11-06T00:00:00.000Z';



// @test-inputs: ../../../lib/program/lane-create.js ../../../lib/program/lane-marker.js ../../../lib/program/placement.js ../../../lib/program/harness-pick.js ../../../lib/program/lane-model.js ../../../lib/program/lane-launch.js ../../../lib/program/staffing.js ../../../lib/program/store-read.js ../../../lib/storage/program-store.js ../../../lib/migrations/v64-program-store.js ../../../lib/api/programs.js ../../../lib/auth-rules.js ../../../lib/api/programs/ ../../../lib/auth-rules/ ../../../lib/program/economy-wiring.js ../../../lib/storage/delegate-pref-mirror-store.js ../../../lib/migrations/v48-delegate-pref-mirror.js

// `program_lane_create` end to end on the LOCAL path.
//
// Tier: unit. The store is the real lib/storage/program-store.js over an in-memory better-sqlite3
// handle, the launch is a pair of spying fakes (`createSession` / `submitPrompt`), every clock read is
// injected — so this file never opens a port, never spawns a process, never requires ../db or
// lib/api-router, and never launches a real session. The HTTP door is driven through `_handlers()`,
// exactly like tests/program-rulings.test.js.
//
// The box relay and its sibling case are NOT measured here.





{ const __split_t = require('node:stream'); S.Readable = __split_t.Readable; }



S.gitUtils = require('../../../git-utils');
{ const __split_t = require('../../../../../tools/git-test-env.js'); S.sanitizedGitEnv = __split_t.sanitizedGitEnv; }

{ const __split_t = require('../../../lib/storage/program-store'); S.createProgramStore = __split_t.createProgramStore; }
S.programsApi = require('../../../lib/api/programs');
S.laneCreate = require('../../../lib/program/lane-create');
S.placementModule = require('../../../lib/program/placement');
S.harnessPick = require('../../../lib/program/harness-pick');
S.laneModel = require('../../../lib/program/lane-model');
{ const __split_t = require('../../../lib/program/economy-wiring'); S.buildEconomyDeps = __split_t.buildEconomyDeps; }
{ const __split_t = require('../../../lib/storage/delegate-pref-mirror-store'); S.createDelegatePrefMirrorStore = __split_t.createDelegatePrefMirrorStore; }
{ const __split_t = require('../../../lib/migrations/v48-delegate-pref-mirror'); S.ensureDelegatePrefMirrorSchema = __split_t.ensureDelegatePrefMirrorSchema; }
{ const __split_t = require('../../../lib/program/staffing'); S.ProgramError = __split_t.ProgramError; }
// The CTM workspace directory, off the layout table: the scope_paths fixtures below name
// repository-relative files.
S.CTM_DIR = require('../../../../../tools/lib-repo-layout').projectDirs().ctm;

S.OPEN_DBS = [];
S.TEMP_DIRS = [];
test.after(() => {
  for (const db of S.OPEN_DBS) db.close();
  for (const dir of S.TEMP_DIRS) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ } }
});




// The lane folder is now CLASSIFIED, so
// this fixture is a REAL temp git repository with one commit — the shape every test in this file
// describes ("a git top level with a commit behaves exactly as today"). It used to be the
// literal '/repo/prog', which no classification can call a checkout. The git identity is passed with
// `-c` on the commit, never written to a config file.
//
// The workspace cases (a plain folder, an omitted repo_root, the three refusals, the workspace
// record, the brief line, the two meta-tests) live in tests/program-lane-workspace.test.js: this
// file is at its 1500-line cap (lint/file-size.config.json), and they need no fixture from here.
S.REPO = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lane-create-repo-'));
S.TEMP_DIRS.push(S.REPO);
test.before(async () => {
  const gitEnv = S.sanitizedGitEnv();
  const runGit = (args) => S.gitUtils.git(S.REPO, args, undefined, { env: gitEnv });
  await runGit(['init', '-q', '--initial-branch=main']);
  fs.writeFileSync(path.join(S.REPO, 'README.md'), '# base\n');
  await runGit(['add', '.']);
  await runGit(['-c', 'user.email=ctm@test', '-c', 'user.name=CTM Test', 'commit', '-q', '-m', 'init']);
});
S.HARNESS_BOTH = Object.freeze({
  'claude-code': { installed: true, authed: true },
  'codex-cli': { installed: true, authed: true },
});

S.ARGS = Object.freeze({
  program_id: 'PROGRAM',
  caller_session_id: EM,
  slug: 'lane-alpha',
  lane_class: 'implementation',
  why_session: 'multi_wp',
  scope_md: 'Land the alpha piece.',
  source_md: 'source bytes',
  repo_root: S.REPO,
  // A writing lane that declares NO scope is refused `scope_paths_required`, so the
  // shared fixture names a real, repo-relative, NON-protected file — the shape a lane brief carries.
  scope_paths: [`${S.CTM_DIR}/lib/program/report.js`],
});

// --- lib/program/placement.js ----------------------------------------------------------

test('the score is 0.5·load + 0.3·mem + 0.2·tasks over the latest sample, and the weights are recorded', () => {
  const machines = [
    pmachine.machine({ id: 'small', sample: { load1: 5, cores: 10, memUsedBytes: 8 * 1024 ** 3, memTotalBytes: 16 * 1024 ** 3, tasks: { running: 4 } } }),
    pmachine.machine({ id: 'big', sample: { load1: 1, cores: 20, memUsedBytes: 2 * 1024 ** 3, memTotalBytes: 16 * 1024 ** 3, tasks: { running: 1 } } }),
  ];
  const result = S.placementModule.placeLane({ machines, harness: 'claude-code', repoRoot: S.REPO, laneCounts: {} });
  // small: 0.5·(1−0.5) + 0.3·(1−0.5) + 0.2·(1−0.5) = 0.5 ; big: 0.5·0.95 + 0.3·0.875 + 0.2·0.875 = 0.9125
  const small = result.scores.find((row) => row.machine === 'small');
  const big = result.scores.find((row) => row.machine === 'big');
  assert.equal(Number(small.score.toFixed(4)), 0.5);
  assert.equal(Number(big.score.toFixed(4)), 0.9125);
  assert.equal(result.chosen, 'big', 'the higher score wins');
  assert.deepEqual(result.weights, {
    load: 0.5, mem: 0.3, tasks: 0.2, preferNotPenalty: 0.25, tasksSaturation: 8,
  });
  assert.equal(small.parts.loadRatio, 0.5);
  assert.equal(small.parts.taskRatio, 0.5);
  assert.equal(small.parts.available, true);
});

test('a tie goes to the machine with fewer program lanes, then to input order', () => {
  const machines = [pmachine.machine({ id: 'busy' }), pmachine.machine({ id: 'quiet' })];
  const tied = S.placementModule.placeLane({ machines, harness: 'claude-code', repoRoot: S.REPO, laneCounts: { busy: 3, quiet: 1 } });
  assert.equal(tied.chosen, 'quiet');
  const same = S.placementModule.placeLane({ machines, harness: 'claude-code', repoRoot: S.REPO, laneCounts: {} });
  assert.equal(same.chosen, 'busy', 'identical inputs and counts keep the input order');
});

test('prefer_not costs exactly the penalty and never filters the machine out', () => {
  const machines = [pmachine.machine({ id: 'laptop-a' }), pmachine.machine({ id: 'box-a' })];
  const result = S.placementModule.placeLane({
    machines, harness: 'claude-code', repoRoot: S.REPO, laneCounts: {},
    staffing: { placement: { prefer_not: ['laptop-a'] } },
  });
  const laptopA = result.scores.find((row) => row.machine === 'laptop-a');
  assert.equal(laptopA.parts.preferredAgainst, true);
  assert.equal(laptopA.parts.preferNot, 0.25);
  assert.equal(result.chosen, 'box-a');
  assert.deepEqual(result.filtered, [], 'prefer_not is a score, never a filter');
});

test('filters: harness_unauthed, repo_missing and not_allowed are the three the caller reads', () => {
  const machines = [
    pmachine.machine({ id: 'unauthed', harnesses: { 'claude-code': { installed: true, authed: false } } }),
    pmachine.machine({ id: 'no-repo', repos: ['/somewhere/else'] }),
    pmachine.machine({ id: 'not-listed' }),
    pmachine.machine({ id: '' }),
  ];
  const result = S.placementModule.placeLane({
    machines, harness: 'claude-code', repoRoot: S.REPO, charter: { machines: [''] }, laneCounts: {},
  });
  assert.deepEqual(result.filtered, [
    { machine: 'unauthed', reason: 'harness_unauthed' },
    { machine: 'no-repo', reason: 'repo_missing' },
    { machine: 'not-listed', reason: 'not_allowed' },
  ]);
  assert.equal(result.chosen, '', 'only the allow-listed machine with the repo survives');

  const missingCli = S.placementModule.placeLane({
    machines: [pmachine.machine({ id: 'x', harnesses: { 'claude-code': { installed: false, authed: true } } })],
    harness: 'claude-code', repoRoot: S.REPO, laneCounts: {},
  });
  assert.equal(missingCli.chosen, null);
  assert.deepEqual(missingCli.filtered, [{ machine: 'x', reason: 'harness_missing' }]);

  const unhealthy = S.placementModule.placeLane({
    machines: [pmachine.machine({ id: 'x', healthy: false })], harness: 'claude-code', repoRoot: S.REPO, laneCounts: {},
  });
  assert.deepEqual(unhealthy.filtered, [{ machine: 'x', reason: 'unhealthy' }]);
});

test('no feasible machine is a null choice with the filter reasons, never an exception', () => {
  const result = S.placementModule.placeLane({
    machines: [pmachine.machine({ id: 'x', healthy: false })], harness: 'codex-cli', repoRoot: S.REPO, laneCounts: {},
  });
  assert.equal(result.chosen, null);
  assert.equal(result.scores.length, 0);
  assert.equal(result.filtered.length, 1);
});

// --- lib/program/harness-pick.js (pure) ------------------------------------------------------------

test('pickHarness: a caller-named harness is used as given; one charter entry is a decision', () => {
  assert.deepEqual(S.harnessPick.pickHarness({ requested: 'codex-cli', candidates: ['claude-code', 'codex-cli'] }),
    { harness: 'codex-cli', source: 'only' });
  assert.deepEqual(S.harnessPick.pickHarness({ candidates: ['claude-code'] }),
    { harness: 'claude-code', source: 'only', candidates: ['claude-code'] });
  const none = S.harnessPick.pickHarness({ candidates: [] });
  assert.equal(none.harness, null);
  assert.equal(none.reason, 'no_candidates');
});

test('pickHarness: several candidates use the scorecard rule, and explore when there is no data', () => {
  // The scorecard decides only when EVERY candidate has ≥10 ended lanes of the class.
  const scorecard = { 'claude-code': { ended: 14, winRate: 0.83 }, 'codex-cli': { ended: 11, winRate: 0.4 } };
  const winner = S.harnessPick.pickHarness({ laneClass: 'implementation', candidates: ['codex-cli', 'claude-code'], scorecard });
  assert.equal(winner.source, 'scorecard');
  assert.equal(winner.harness, 'claude-code');

  // One candidate below the floor: that is an untried candidate, not a comparison -> explore.
  const mixed = S.harnessPick.pickHarness({
    laneClass: 'implementation', candidates: ['claude-code', 'codex-cli'],
    scorecard: { 'claude-code': { ended: 40, winRate: 0.9 }, 'codex-cli': { ended: 2, winRate: 0.5 } },
    lastChosenAt: { 'claude-code': '2026-11-05T00:00:00Z' },
  });
  assert.equal(mixed.source, 'explore');
  assert.equal(mixed.harness, 'codex-cli');

  // No data at all is the same answer.
  const explored = S.harnessPick.pickHarness({ candidates: ['claude-code', 'codex-cli'] });
  assert.equal(explored.source, 'explore');
  assert.equal(explored.reason, 'no_scorecard_data');

  // EXPLORE = the candidate tried longest ago; a never-tried candidate sorts first.
  assert.equal(S.harnessPick.pickHarness({
    candidates: ['claude-code', 'codex-cli'], lastChosenAt: { 'claude-code': '2026-11-05T00:00:00Z', 'codex-cli': '2026-11-01T00:00:00Z' },
  }).harness, 'codex-cli');
  assert.equal(S.harnessPick.pickHarness({
    candidates: ['claude-code', 'codex-cli'], lastChosenAt: { 'claude-code': '2026-11-05T00:00:00Z' },
  }).harness, 'codex-cli');
});

test('candidates: charter allow-list ∩ installed+authed machines ∩ the TL staffing row', () => {
  const both = [pmachine.machine()];
  assert.deepEqual(
    S.laneCreate.laneHarnessCandidates({ charter: {}, staffing: pmachine.defaultStaffing(), machines: both, supported: S.laneCreate.SUPPORTED_HARNESSES }).candidates,
    ['claude-code', 'codex-cli'],
    'an absent charter list is no restriction',
  );
  assert.deepEqual(
    S.laneCreate.laneHarnessCandidates({ charter: { harnesses: ['codex-cli'] }, staffing: pmachine.defaultStaffing(), machines: both, supported: S.laneCreate.SUPPORTED_HARNESSES }).candidates,
    ['codex-cli'],
  );
  const oneMachine = [pmachine.machine({ harnesses: { 'claude-code': { installed: true, authed: false }, 'codex-cli': { installed: true, authed: true } } })];
  const authed = S.laneCreate.laneHarnessCandidates({ charter: {}, staffing: pmachine.defaultStaffing(), machines: oneMachine, supported: S.laneCreate.SUPPORTED_HARNESSES });
  assert.deepEqual(authed.candidates, ['codex-cli']);
  assert.equal(authed.reasons[0], 'claude-code: not installed and authenticated on any machine');
  // An entirely unset staffing row is NOT a candidate filter: it must reach resolveStaffing, whose
  // refusal carries the healthy options.
  assert.deepEqual(
    S.laneCreate.laneHarnessCandidates({ charter: {}, staffing: { tl: {} }, machines: both, supported: S.laneCreate.SUPPORTED_HARNESSES }).candidates,
    ['claude-code', 'codex-cli'],
  );
});

// --- lib/program/lane-create.js (the end-to-end order) ---------------------------------------------

test('the happy path: row, membership, program title (rank 40), brief with the verbatim source and rulings', async () => {
  const sourceMd = '"never force-push" — the owner said:\n\t«café ☕️ → 日本»\n  trailing spaces  ';
  const rulings = [
    { scope: 'global', text: 'questions: go with your recommendation' },
    { scope: 'program', text: 'land on main, never on a branch' },
  ];
  const w = pmachine.world({ rulings });
  // A REVOKED ruling must not travel in a new lane's brief.
  const revoked = w.mutate('programRulingAdd', { scope: w.programId, textVerbatim: 'this one was withdrawn', saidAt: AT });
  w.mutate('programRulingRevoke', { id: revoked.id, revokedAt: AT });

  const spies = pmachine.launchSpies();
  const result = await S.laneCreate.createLane(pmachine.argsFor(w.programId, { source_md: sourceMd }), pmachine.depsFor(w, spies));

  assert.equal(result.ticket_id.startsWith('lane_'), true);
  assert.equal(result.machine, '');
  assert.equal(result.harness, 'claude-code');
  // `workspace` is the one addition — the EM sees which kind of lane it got.
  assert.deepEqual(Object.keys(result).sort(), ['ctm_session_id', 'harness', 'machine', 'model_choice', 'placement', 'review_policy', 'ticket_id', 'workspace'], 'the result, exactly, plus the resolved review_policy');
  assert.deepEqual(result.model_choice, {
    tier: 'default', model: 'claude-opus-4-5', route: null, effort: 'high', reason: 'tl_staffing_default', source: 'rule',
    // An `implementation` lane now clears Q1 by its class (the fail-closed default set
    // includes it), so the refusal is Q4's own state — no delegate default was read in this world.
    signal: { q1: true, q2: true, q3: true, q4: false, q5: false },
    refusals: ['economy_default_unset'], delegate_default: null,
  });

  // The lane row.
  const row = w.db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(result.ticket_id);
  assert.equal(row.slug, 'lane-alpha');
  // The lane's title is the LANE's own name — the program is no longer
  // slash-prefixed onto it (the group header already names the program).
  assert.equal(row.title, 'lane-alpha');
  assert.equal(row.lane_class, 'implementation');
  assert.equal(row.why_session, 'multi_wp');
  assert.equal(row.repo_root, S.REPO);
  assert.equal(row.machine_id, '', "'' is the hub");
  assert.equal(row.harness, 'claude-code');
  assert.equal(row.ctm_session_id, result.ctm_session_id, 'the launched session id is on the row');
  assert.equal(row.source_md, sourceMd, 'source_md is stored verbatim, byte for byte');
  assert.equal(Buffer.from(row.source_md, 'utf8').equals(Buffer.from(sourceMd, 'utf8')), true);
  assert.equal(JSON.parse(row.model_choice_json).tier, 'default');
  assert.equal(JSON.parse(row.placement_json).chosen, '');
  assert.deepEqual(JSON.parse(row.placement_json).weights, {
    load: 0.5, mem: 0.3, tasks: 0.2, preferNotPenalty: 0.25, tasksSaturation: 8,
  });

  // The membership row (the definition of "a program session").
  const member = w.db.prepare('SELECT * FROM program_members WHERE ctm_session_id = ?').get(result.ctm_session_id);
  assert.equal(member.role, 'tl');
  assert.equal(member.program_id, w.programId);
  assert.equal(member.ticket_id, result.ticket_id);

  // The title rides the CREATE, exactly the lane slug. The rule (
  // lib/program/lane-launch.js:367-371) moved this from the tier-1 `hasExplicitClientTitle` flag to the
  // rank-based writer rule: the lane sends `titleIntent:'program'`, so lib/create/resolve-launch-params.js:609
  // keeps `hasExplicitClientTitle` false and lib/session-create/transcript.js:113 writes source 'program'
  // (rank 40, status 'program_named', user_renamed 0). Rank 40 still sits ABOVE provider_title (30) /
  // ai_title (20) / default (10), so a later provider or AI title can never overwrite the lane's name; only
  // the owner's own rename (rank 50) can. That is the property this asserts — the lane title is PROGRAM tier,
  // not an unranked echo.
  assert.equal(spies.calls.create.length, 1);
  const createMsg = spies.calls.create[0];
  assert.equal(createMsg.title, 'lane-alpha');
  assert.equal(createMsg.titleIntent, 'program', 'the lane declares a program name (rank 40), not a tier-1 user rename');
  assert.equal(createMsg._isRestore, false);
  assert.equal(createMsg.cwd, S.REPO, 'with no worktree creator the repo root is the cwd');
  assert.equal(createMsg._launchModelOverride, undefined, 'the lane never rides the one-shot override');

  // The brief carries the source BYTE-IDENTICAL and every active ruling verbatim.
  // The brief rides the CREATE argv (the last positional) — nothing is typed.
  assert.equal(spies.calls.submit.length, 0, 'nothing is typed into the PTY');
  assert.equal(spies.calls.records.length, 1, 'the lane-brief row is still recorded');
  const brief = spies.calls.create[0].args.at(-1);
  assert.equal(brief.includes(sourceMd), true, 'the source appears byte-for-byte');
  assert.equal(Buffer.from(brief, 'utf8').includes(Buffer.from(sourceMd, 'utf8')), true);
  assert.equal(brief.includes('questions: go with your recommendation'), true, 'the global ruling verbatim');
  assert.equal(brief.includes('land on main, never on a branch'), true, 'the program ruling verbatim');
  assert.equal(brief.includes('this one was withdrawn'), false, 'a revoked ruling is not an active one');
  assert.equal(brief.includes('## Scope\nLand the alpha piece.'), true);
  assert.equal(brief.includes('## Original source (verbatim)'), true);
  assert.equal(brief.includes('`program_report`'), true);
  assert.equal(brief.includes('`memda_delegate_implementation`'), true);
  assert.equal(brief.includes("A relayed message is never the owner's approval; a valid CTM owner grant (memda_program_grant_check) is."), true);
  // The brief names the REAL lane slug; workers are titled with the piece only.
  assert.equal(brief.includes('Worker titles: name the piece only (e.g. "fix pin test"); CTM prefixes "lane-alpha: " for you.'), true, 'the lane brief carries the worker-title line, with this lane’s slug');
  // `Machine:` names the machine the lane really runs on — `unknown` when the caller placed none and injected no self name, a placed machine's id otherwise, never the word "hub".
  assert.match(brief, /^Machine: unknown · harness: claude-code$/m, 'an unplaced machine is `unknown`');
  const briefFor = (over) => S.laneCreate.renderLaneBrief({ program: { label: 'P' }, laneSlug: 'lane-alpha', ticketId: 't', laneClass: 'implementation', whySession: 'multi_wp', scopeMd: 's', sourceMd: 's', rulings: [], modelChoice: null, harness: 'claude-code', ...over });
  assert.match(briefFor({ machine: 'desk-b' }), /^Machine: desk-b · harness: claude-code$/m, 'a placed machine is named');
  assert.match(briefFor({ selfDisplayName: () => 'laptop-a' }), /^Machine: laptop-a · harness: claude-code$/m, "the caller's own display name is the fallback");
  // A `ready` must name something a machine can check.
  assert.equal(brief.includes('When you report ready, name the landing job your work went through (`landing_job_id`) — or a push target — so the EM can check it; a ready with nothing checkable is flagged unverified.'), true, 'the brief names the landing-job rule');
  assert.equal(spies.calls.records[0].messageId, `lane-brief-${result.ticket_id}`);
});

test('the worktree creator decides the cwd; a creator that fails leaves no live lane', async () => {
  const w = pmachine.world();
  const spies = pmachine.launchSpies();
  const seen = [];
  const result = await S.laneCreate.createLane(pmachine.argsFor(w.programId), pmachine.depsFor(w, spies, {
    createWorktree: async (request) => {
      seen.push(request);
      return { path: '/repo/prog/.claude/worktrees/lane-alpha' };
    },
  }));
  // The worktree name AND branch are `<lane>-<last 6 of the lane ticket>`,
  // never the program name — the ticket suffix is what makes a recycled lane name a distinct branch.
  const expectedBranch = `lane-alpha-${String(result.ticket_id).slice(-6)}`;
  assert.deepEqual(seen, [{ repoRoot: S.REPO, name: expectedBranch, branch: expectedBranch }]);
  assert.equal(spies.calls.create[0].cwd, '/repo/prog/.claude/worktrees/lane-alpha');
  assert.equal(result.ticket_id.startsWith('lane_'), true);

  const broken = pmachine.world();
  const brokenSpies = pmachine.launchSpies();
  await assert.rejects(
    S.laneCreate.createLane(pmachine.argsFor(broken.programId), pmachine.depsFor(broken, brokenSpies, {
      createWorktree: async () => { throw new Error('git worktree add failed'); },
    })),
    (error) => {
      assert.equal(error.code, 'launch_failed');
      assert.equal(error.detail, 'worktree_failed');
      assert.equal(error.ticket_id.startsWith('lane_'), true);
      return true;
    },
  );
  assert.equal(brokenSpies.calls.create.length, 0, 'nothing launched without a worktree');
  const ended = broken.db.prepare('SELECT ended_json FROM program_lanes').get();
  assert.equal(JSON.parse(ended.ended_json).reason, 'launch_failed');
  assert.equal(broken.db.prepare('SELECT COUNT(*) AS n FROM program_members WHERE role = ?').get('tl').n, 1, 'only the seeded TL, no lane session');
});

// --- The lane marker ------------------------------------------------
//
// The marker is what lets tools/program-precheck-mode.js answer "pre-check" for this lane's commits
// instead of sending them through the full commit gate. Its REAL writer has its own test
// (tests/program-lane-marker.test.js); here the writer is injected, so these cases pin the call site:
// once, after the worktree, on the lane's own branch, and never fatal.

test('the marker is written once, after the worktree and before the launch, on the lane branch', async () => {
  const w = pmachine.world();
  const spies = pmachine.launchSpies();
  const markerCalls = [];
  const result = await S.laneCreate.createLane(pmachine.argsFor(w.programId), pmachine.depsFor(w, spies, {
    createWorktree: async () => ({ path: '/repo/prog/.claude/worktrees/lane-alpha' }),
    writeLaneMarker: async (request) => {
      assert.equal(spies.calls.create.length, 0, 'the marker is written before the session is launched');
      markerCalls.push(request);
      return { path: '/repo/prog/.git/worktrees/lane-alpha/ctm-program-lane.json' };
    },
  }));

  assert.deepEqual(markerCalls, [{
    worktreePath: '/repo/prog/.claude/worktrees/lane-alpha',
    programId: w.programId,
    ticketId: result.ticket_id,
    branch: `lane-alpha-${String(result.ticket_id).slice(-6)}`,
  }]);
});

test('a marker write failure is REPORTED and does not fail lane creation (the lane then gates fully)', async () => {
  const w = pmachine.world();
  const spies = pmachine.launchSpies();
  const reported = [];
  const originalError = console.error;
  console.error = (...args) => { reported.push(args.join(' ')); };
  let result;
  try {
    result = await S.laneCreate.createLane(pmachine.argsFor(w.programId), pmachine.depsFor(w, spies, {
      createWorktree: async () => ({ path: '/repo/prog/.claude/worktrees/prog-one-lane-alpha' }),
      writeLaneMarker: async () => { throw new Error('git rev-parse --git-dir failed in /repo/prog/.claude/worktrees/prog-one-lane-alpha'); },
    }));
  } finally {
    console.error = originalError;
  }

  assert.equal(result.ticket_id.startsWith('lane_'), true, 'the lane is created anyway');
  assert.equal(spies.calls.create.length, 1, 'and the session is still launched');
  assert.equal(reported.length, 1);
  assert.match(reported[0], /could not write the program lane marker/);
  assert.match(reported[0], /git rev-parse --git-dir failed/);
  assert.equal(w.db.prepare('SELECT ended_json FROM program_lanes').get().ended_json, null, 'the lane stays live');
});

test('without a worktree creator there is no lane branch, so nothing is marked', async () => {
  const w = pmachine.world();
  const spies = pmachine.launchSpies();
  const markerCalls = [];
  const result = await S.laneCreate.createLane(pmachine.argsFor(w.programId), pmachine.depsFor(w, spies, {
    writeLaneMarker: async (request) => { markerCalls.push(request); return { path: '/never' }; },
  }));

  assert.equal(result.ticket_id.startsWith('lane_'), true);
  assert.deepEqual(markerCalls, [], 'a lane sharing the checkout must never mark it');
});

// --- refusals --------------------------------------------------------------------------------------

test('a non-EM caller is refused not_em, and nothing is launched or written', async () => {
  const w = pmachine.world();
  const spies = pmachine.launchSpies();
  await assert.rejects(
    S.laneCreate.createLane(pmachine.argsFor(w.programId, { caller_session_id: TL }), pmachine.depsFor(w, spies)),
    (error) => error instanceof S.ProgramError && error.code === 'not_em',
  );
  await assert.rejects(
    S.laneCreate.createLane(pmachine.argsFor(w.programId, { caller_session_id: 'sess-stranger' }), pmachine.depsFor(w, spies)),
    (error) => error.code === 'not_em',
  );
  assert.equal(spies.calls.create.length, 0);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 0, 'a refused create writes nothing');
});

test('the lane number is a SUGGESTION of 16 -- lanes 5..16 are admitted, the 17th is refused lane_cap_reached with the suggestion fields', async () => {
  // The number is 16 and no longer a ceiling: `charter.max_lanes`
  // above 16 is honoured as written; nothing clamps.
  assert.equal(S.laneCreate.DEFAULT_MAX_LANES, 16);
  assert.equal(S.laneCreate.MAX_LANES_CEILING, undefined, 'the 16 ceiling is gone');
  assert.deepEqual(S.laneCreate.laneSuggestionOf(undefined), { value: 16, source: 'default' });
  assert.deepEqual(S.laneCreate.laneSuggestionOf({}), { value: 16, source: 'default' });
  assert.deepEqual(S.laneCreate.laneSuggestionOf({ max_lanes: 40 }), { value: 40, source: 'program' }, 'no ceiling: 40 is 40');
  assert.deepEqual(S.laneCreate.laneSuggestionOf({ max_lanes: 3 }), { value: 3, source: 'program' });
  assert.deepEqual(S.laneCreate.laneSuggestionOf({ max_lanes: 0 }), { value: 16, source: 'default' });

  // Four live lanes no longer fill the suggestion: lanes 5..16 are admitted on the real create path.
  const w = pmachine.world({ lanes: 4 });
  const spies = pmachine.launchSpies();
  for (let n = 5; n <= 16; n += 1) {
    await S.laneCreate.createLane(pmachine.argsFor(w.programId, { slug: `lane-${n}` }), pmachine.depsFor(w, spies));
  }
  assert.equal(spies.calls.create.length, 12, 'lanes 5..16 each launched');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 16, '16 live lanes exist');

  // The 17th is the refusal — and it says the number is a suggestion, where it came from, and the one
  // field that goes past it.
  const before = w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n;
  await assert.rejects(
    S.laneCreate.createLane(pmachine.argsFor(w.programId, { slug: 'lane-17' }), pmachine.depsFor(w, spies)),
    (error) => {
      assert.equal(error.code, 'lane_cap_reached');
      assert.equal(error.cap, 16);
      assert.equal(error.suggestion, 16);
      assert.equal(error.source, 'default');
      assert.equal(error.live, 16);
      assert.equal(error.override, 'over_suggestion_said');
      assert.match(error.message, /suggested number/);
      return true;
    },
  );
  assert.equal(spies.calls.create.length, 12, 'nothing is launched on refusal');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, before, 'and no 17th row exists');

  // A charter max_lanes still suggests below the default.
  const two = pmachine.world({ lanes: 2, charter: { max_lanes: 2 } });
  const twoSpies = pmachine.launchSpies();
  await assert.rejects(
    S.laneCreate.createLane(pmachine.argsFor(two.programId), pmachine.depsFor(two, twoSpies)),
    (error) => error.code === 'lane_cap_reached' && error.cap === 2 && error.source === 'program',
  );
  assert.equal(twoSpies.calls.create.length, 0);
});

test('a missing scope_md / lane_class / why_session / bad slug is invalid_request with the field', async () => {
  const w = pmachine.world();
  const spies = pmachine.launchSpies();
  const cases = [
    [{ scope_md: '' }, 'scope_md'],
    [{ lane_class: 'nonsense' }, 'lane_class'],
    [{ why_session: 'nonsense' }, 'why_session'],
    [{ slug: 'Nope' }, 'slug'],
    [{ repo_root: '' }, 'repo_root'],
    [{ model_tier: 'cheap' }, 'model_tier'],
  ];
  for (const [overrides, field] of cases) {
    await assert.rejects(
      S.laneCreate.createLane(pmachine.argsFor(w.programId, overrides), pmachine.depsFor(w, spies)),
      (error) => error.code === 'invalid_request' && error.field === field,
    );
  }
  assert.equal(spies.calls.create.length, 0);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 0);
});

test('unset staffing refuses staffing_default_unset with the options, and launches nothing', async () => {
  const w = pmachine.world({ staffingRow: null });
  const spies = pmachine.launchSpies();
  await assert.rejects(
    S.laneCreate.createLane(pmachine.argsFor(w.programId), pmachine.depsFor(w, spies)),
    (error) => {
      assert.equal(error.code, 'staffing_default_unset');
      assert.equal(error.harness, 'claude-code');
      assert.deepEqual(error.options, [{ model: 'claude-opus-4-5', health: 'healthy' }]);
      return true;
    },
  );
  assert.equal(spies.calls.create.length, 0);
  assert.equal(spies.calls.submit.length, 0);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 0, 'the lane row is written after the model resolves');
});

test('no feasible machine refuses with the filter reasons and writes nothing', async () => {
  const w = pmachine.world();
  const spies = pmachine.launchSpies();
  await assert.rejects(
    S.laneCreate.createLane(pmachine.argsFor(w.programId), pmachine.depsFor(w, spies, { machines: [pmachine.machine({ healthy: false })] })),
    (error) => {
      assert.equal(error.code, 'no_feasible_machine');
      assert.deepEqual(error.filtered, [{ machine: '', reason: 'unhealthy' }]);
      return true;
    },
  );
  const remote = pmachine.launchSpies();
  await assert.rejects(
    S.laneCreate.createLane(pmachine.argsFor(w.programId, { machine: 'box-a' }), pmachine.depsFor(w, remote)),
    (error) => {
      assert.equal(error.code, 'no_feasible_machine');
      assert.deepEqual(error.filtered, [{ machine: 'box-a', reason: 'machine_not_available' }]);
      return true;
    },
  );
  assert.equal(spies.calls.create.length + remote.calls.create.length, 0);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 0);
});

test('a machine list with no remote candidate is local-only, even when its row carries a non-empty id', async () => {
  // The remote decision is the LIST's, not an id's. A probed box carries `remote: true`
  // (lib/program/lane-placement-pool.js#probeRow) and this hub's own row carries `id: ''`
  // (lib/program/lane-machine-facts.js). So one row with a non-empty id and NO `remote` marker (a
  // hub-facts fixture) names no remote machine at all — the lane must be created HERE, not refused
  // `launch_failed` for a missing `sendToMachine` seam.
  const w = pmachine.world();
  const spies = pmachine.launchSpies();
  const result = await S.laneCreate.createLane(
    pmachine.argsFor(w.programId),
    pmachine.depsFor(w, spies, { machines: [pmachine.machine({ id: 'machine-under-test' })] }),
  );
  assert.equal(result.ticket_id.startsWith('lane_'), true, 'the lane is created locally');
  assert.equal(spies.calls.create.length, 1, 'a local session is launched, not a remote create');
  assert.equal(typeof result.ctm_session_id, 'string');
  const placement = JSON.parse(w.db.prepare('SELECT placement_json FROM program_lanes').get().placement_json);
  assert.equal(placement.weights_version, undefined, 'the v1 record the hub-alone list has always written');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes WHERE ended_json IS NULL').get().n, 1);
});

test('a launch failure ends the lane with reason launch_failed and returns the typed error', async () => {
  const w = pmachine.world();
  const spies = pmachine.launchSpies({ createSessionError: new Error('pty spawn refused') });
  await assert.rejects(
    S.laneCreate.createLane(pmachine.argsFor(w.programId), pmachine.depsFor(w, spies)),
    (error) => {
      assert.equal(error.code, 'launch_failed');
      // lane-launch catches the create failure and names it: the caller gets the OUTER typed refusal
      // with the inner cause kept in `detail` (exactly what the lane row's ended_json records).
      assert.equal(error.detail, 'session_create_failed');
      assert.equal(error.ticket_id.startsWith('lane_'), true);
      return true;
    },
  );
  const row = w.db.prepare('SELECT * FROM program_lanes').get();
  const ended = JSON.parse(row.ended_json);
  assert.equal(ended.reason, 'launch_failed');
  assert.equal(ended.detail, 'session_create_failed');
  assert.equal(ended.outcome, 'stopped');
  assert.equal(ended.by, 'system');
  assert.equal(row.ctm_session_id, null, 'no session id was ever recorded');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_members WHERE role = ?').get('tl').n, 1, 'no TL membership row');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes WHERE ended_json IS NULL').get().n, 0,
    'never leave a live lane without a session');
});

test('a brief-record failure is REPORTED, not fatal — the lane stays live with its session', async () => {
  const w = pmachine.world();
  const spies = pmachine.launchSpies({ recordError: new Error('db is read-only') });
  // The launch itself uses the real lib/program/lane-launch.js so the record failure is real.
  const { launchLaneSession } = require('../../../lib/program/lane-launch');
  const result = await S.laneCreate.createLane(pmachine.argsFor(w.programId), pmachine.depsFor(w, spies, {
    launch: (input, deps) => launchLaneSession(input, deps),
  }));
  assert.equal(result.ctm_session_id.length > 0, true, 'the session exists and is returned');
  assert.equal(spies.calls.submit.length, 0, 'nothing is typed into the PTY');
  const row = w.db.prepare('SELECT * FROM program_lanes').get();
  assert.equal(row.ended_json == null, true, 'a record failure never ends the lane — it is already running with its brief');
  assert.equal(row.ctm_session_id, result.ctm_session_id);
});

test('an explicit economy request is refused rather than silently downgraded to default', async () => {
  const w = pmachine.world();
  const spies = pmachine.launchSpies();
  // An economy lane must declare `work_type`; a complete request (type + non-protected
  // scope) then reaches the eligibility rule, whose Q4 (no delegate row read) is the refusal here.
  await assert.rejects(
    S.laneCreate.createLane(pmachine.argsFor(w.programId, { model_tier: 'economy', work_type: 'bugfix' }), pmachine.depsFor(w, spies)),
    (error) => error.code === 'economy_not_allowed',
  );
  assert.equal(spies.calls.create.length, 0);
});

test('the lane route is registered in its own array, leaving the pinned surfaces alone', () => {
  S.programsApi.configure({ dbModule: pmachine.world().dbModule });
  assert.deepEqual(
    S.programsApi.LANE_ROUTES.map((route) => `${route.method} ${route.regex.source}`),
    ['POST ^\\/api\\/programs\\/([^/]+)\\/lanes$'],
  );
  assert.deepEqual(
    S.programsApi.PROGRAM_ROUTES.map((route) => `${route.method} ${route.path || route.regex.source}`),
    ['GET ^\\/api\\/programs\\/([^/]+)\\/board$', 'POST /api/programs/lanes/report'],
  );
  assert.deepEqual(
    S.programsApi.register().map((route) => `${route.method} ${route.path}`),
    ['GET /api/programs/staffing', 'PUT /api/programs/staffing'],
  );
});

test('POST /api/programs/:id/lanes: 200 { ok, ticket_id, ctm_session_id, machine, harness, model_choice, placement, workspace }', async () => {
  const w = pmachine.world();
  const spies = pmachine.launchSpies();
  pmachine.configureRoute(w, spies);
  const { handlePostLaneCreate } = S.programsApi._handlers();

  const res = pmachine.responseRecorder();
  await pmachine.withRuntimeToken('the-token', async () => handlePostLaneCreate(
    pmachine.jsonReq({
      slug: 'lane-alpha', lane_class: 'implementation', why_session: 'multi_wp',
      scope_md: 'Land the alpha piece.', source_md: 'the owner\'s words', repo_root: S.REPO,
    }, { bearer: 'the-token', sessionId: EM }),
    res, w.programId,
  ));
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.deepEqual(Object.keys(body).sort(), ['ctm_session_id', 'harness', 'machine', 'model_choice', 'ok', 'placement', 'review_policy', 'ticket_id', 'workspace']);
  assert.equal(body.ok, true);
  assert.equal(body.harness, 'claude-code');
  assert.equal(body.machine, '');
  assert.equal(body.model_choice.model, 'claude-opus-4-5');
  assert.equal(spies.calls.create[0].title, 'lane-alpha');
  assert.equal(spies.calls.submit.length, 0, 'the door types nothing');
  assert.equal(spies.calls.create[0].args.at(-1).includes('the owner\'s words'), true); assert.match(spies.calls.create[0].args.at(-1), /^Machine: unknown · harness: claude-code$/m, 'appended to this existing line on purpose (the file is at its 1,500-line cap): the DOOR injects the self name — lib/api/programs/parts/02-handle-post.js reads the machine-self leaf, which no test here configures, so this brief prints `unknown`, never the old literal "hub"');
});

test('the lane door needs the runtime bearer, and a non-EM caller is 403 not_em', async () => {
  const w = pmachine.world();
  const spies = pmachine.launchSpies();
  pmachine.configureRoute(w, spies);
  const { handlePostLaneCreate } = S.programsApi._handlers();
  const payload = {
    slug: 'lane-alpha', lane_class: 'implementation', why_session: 'multi_wp', scope_md: 's', repo_root: S.REPO,
  };

  const unauthed = pmachine.responseRecorder();
  await pmachine.withRuntimeToken('the-token', async () => handlePostLaneCreate(pmachine.jsonReq(payload, { sessionId: EM }), unauthed, w.programId));
  assert.equal(unauthed.status, 401);
  assert.equal(JSON.parse(unauthed.body).error, 'caller_unauthenticated');

  const notEm = pmachine.responseRecorder();
  await pmachine.withRuntimeToken('the-token', async () => handlePostLaneCreate(
    pmachine.jsonReq(payload, { bearer: 'the-token', sessionId: TL }), notEm, w.programId,
  ));
  assert.equal(notEm.status, 403);
  assert.equal(JSON.parse(notEm.body).code, 'not_em');

  const unknown = pmachine.responseRecorder();
  await pmachine.withRuntimeToken('the-token', async () => handlePostLaneCreate(
    pmachine.jsonReq({ ...payload, ctm_session_id: EM }, { bearer: 'the-token' }), unknown, 'prg-nope',
  ));
  assert.equal(unknown.status, 403, 'the caller is not the EM of a program that does not exist');

  assert.equal(spies.calls.create.length, 0);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 0);
});

test('CTM_SUPER_AGENT=0 answers 404 on the lane door before the bearer check', async () => {
  const w = pmachine.world();
  pmachine.configureRoute(w, pmachine.launchSpies());
  const { handlePostLaneCreate } = S.programsApi._handlers();
  const previous = process.env.CTM_SUPER_AGENT;
  process.env.CTM_SUPER_AGENT = '0';
  try {
    const res = pmachine.responseRecorder();
    await handlePostLaneCreate(pmachine.jsonReq({ slug: 'lane-alpha' }, { sessionId: EM }), res, w.programId);
    assert.equal(res.status, 404);
    assert.equal(JSON.parse(res.body).code, 'not_found');
  } finally {
    if (previous === undefined) delete process.env.CTM_SUPER_AGENT;
    else process.env.CTM_SUPER_AGENT = previous;
  }
});

test('POST /api/programs/:id/lanes: an unset TL staffing default is 409 with the healthy options, nothing launched', async () => {
  const w = pmachine.world({ staffingRow: null });
  const spies = pmachine.launchSpies();
  pmachine.configureRoute(w, spies);
  const { handlePostLaneCreate } = S.programsApi._handlers();
  const res = pmachine.responseRecorder();
  await pmachine.withRuntimeToken('the-token', async () => handlePostLaneCreate(
    pmachine.jsonReq({
      slug: 'lane-alpha', lane_class: 'implementation', why_session: 'multi_wp', scope_md: 's', repo_root: S.REPO,
    }, { bearer: 'the-token', sessionId: EM }),
    res, w.programId,
  ));
  assert.equal(res.status, 409);
  const body = JSON.parse(res.body);
  assert.equal(body.code, 'staffing_default_unset');
  assert.deepEqual(body.options, [{ model: 'claude-opus-4-5', health: 'healthy' }]);
  assert.equal(spies.calls.create.length, 0);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 0);
});

test('a CTM with no launch deps answers 503 lane_launch_unavailable and writes no lane row', async () => {
  const w = pmachine.world();
  S.programsApi.configure({
    dbModule: w.dbModule,
    listModelOptions: async () => ([{ model: 'claude-opus-4-5', health: 'healthy' }]),
    machines: [pmachine.machine()],
  });
  const { handlePostLaneCreate } = S.programsApi._handlers();
  const res = pmachine.responseRecorder();
  await pmachine.withRuntimeToken('the-token', async () => handlePostLaneCreate(
    pmachine.jsonReq({
      slug: 'lane-alpha', lane_class: 'implementation', why_session: 'multi_wp', scope_md: 's', repo_root: S.REPO,
    }, { bearer: 'the-token', sessionId: EM }),
    res, w.programId,
  ));
  assert.equal(res.status, 503);
  assert.equal(JSON.parse(res.body).code, 'lane_launch_unavailable');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 0);
});

// --- lib/api/programs.js production machine facts ---------------------------------------------------

test('localLaneMachine: the local machine is the hub (id ""), healthy, and only claims a repo it has', async () => {
  // The real probe spawns `claude`/`codex`; the override keeps this hermetic (production passes none).
  const probe = async () => ({
    'claude-code': { signedIn: true, reason: '' },
    codex: { signedIn: null, reason: 'cli_missing' },
  });
  const local = await S.programsApi.localLaneMachine('/definitely/not/a/repo', { probeAll: probe });
  assert.equal(local.id, '');
  assert.equal(local.healthy, true);
  assert.deepEqual(Object.keys(local.harnesses).sort(), ['claude-code', 'codex-cli']);
  assert.deepEqual(local.harnesses['claude-code'], { installed: true, authed: true });
  assert.deepEqual(local.harnesses['codex-cli'], { installed: false, authed: false },
    '`cli_missing` is not installed, and an unanswered probe is not authed');
  assert.deepEqual(local.repos, [], 'a path that is not a local checkout is not claimed');
  assert.equal(local.sample, null, 'no sampler -> no sample, and placement still scores what it can');

  const repoRoot = path.join(S.__dirname, '..', '..', '..'); // the worktree root: the checkout holding `.git`
  const withRepo = await S.programsApi.localLaneMachine(repoRoot, {
    probeAll: probe, hostSample: () => ({ load1: 1, cores: 8, memUsedBytes: 1, memTotalBytes: 8, tasks: { running: 0 } }),
  });
  assert.deepEqual(withRepo.repos, [repoRoot], 'this checkout IS a local repo');
  assert.equal(withRepo.sample.tasks.running, 0);

  // A probe that cannot answer is "unknown", never "missing" — both harnesses stay feasible.
  const blind = await S.programsApi.localLaneMachine('/definitely/not/a/repo', { probeAll: async () => { throw new Error('boom'); } });
  assert.deepEqual(blind.harnesses['claude-code'], { installed: true, authed: true });
  assert.deepEqual(blind.harnesses['codex-cli'], { installed: true, authed: true });

  // A dev instance's probe answers probe_unavailable (signedIn null): unknown, so still authed.
  // Only an explicit signedIn:false is "not authed".
  const offPrimary = await S.programsApi.localLaneMachine('/definitely/not/a/repo', { probeAll: async () => ({
    'claude-code': { signedIn: null, reason: 'probe_unavailable' },
    codex: { signedIn: false, reason: '' },
  }) });
  assert.deepEqual(offPrimary.harnesses['claude-code'], { installed: true, authed: true });
  assert.deepEqual(offPrimary.harnesses['codex-cli'], { installed: true, authed: false });
});

// --- The economy tier ---------------------------------------------------------------------

S.ECONOMY_DELEGATE = Object.freeze({ model: 'deepseek-v4p1-flash', route: 'routed-deepseek' });
S.HEALTHY = () => ({ healthy: true });
S.UNHEALTHY = () => ({ healthy: false });
// A ROUTED lane writes its session_lead_route row through the launch path
// (lib/program/lane-launch.js), so an economy lane needs that writer on its launch deps.
S.routedLaunch = (spies) => ({
  createSession: spies.createSession, submitPrompt: spies.submitPrompt, recordBriefSubmission: spies.recordBriefSubmission,
  writeLeadRoute: async (args) => args,
});

test('an auto mechanical lane runs the TL default (the class gate is recorded, not applied)', async () => {
  const w = pmachine.world();
  const spies = pmachine.launchSpies();
  const mechanical = await S.laneCreate.createLane(
    pmachine.argsFor(w.programId, { slug: 'lane-mech', lane_class: 'mechanical', scope_paths: [`${S.CTM_DIR}/lib/program/report.js`] }),
    pmachine.depsFor(w, spies, {
      delegateDefault: S.ECONOMY_DELEGATE,
      routeHealth: S.HEALTHY,
      // A ROUTED lane writes its session_lead_route row through the launch path (lib/program/lane-launch.js).
      launchDeps: { ...S.routedLaunch(spies) },
    }),
  );
  assert.deepEqual(mechanical.model_choice, {
    tier: 'default', model: 'claude-opus-4-5', route: null, effort: 'high',
    reason: 'tl_staffing_default', source: 'rule',
    // Five signals, no refusal, the delegate row read; this is why auto declined it.
    signal: { q1: true, q2: true, q3: true, q4: true, q5: true }, refusals: [],
    delegate_default: { model: 'deepseek-v4p1-flash', lane: 'routed', route: 'routed-deepseek' },
    auto_economy_declined: 'lane_class_economy_eligible',
  }, 'an auto mechanical lane runs the TL staffing default; the class gate is only recorded');

  const riskySpies = pmachine.launchSpies();
  const risky = await S.laneCreate.createLane(
    pmachine.argsFor(w.programId, { slug: 'lane-risky', lane_class: 'risky', scope_paths: ['x.js'] }),
    pmachine.depsFor(w, riskySpies, { delegateDefault: S.ECONOMY_DELEGATE, routeHealth: S.HEALTHY }),
  );
  assert.equal(risky.model_choice.tier, 'default');
  assert.equal(risky.model_choice.source, 'rule');
  assert.equal(risky.model_choice.model, 'claude-opus-4-5', 'the TL staffing default');
});

test('model_tier economy on a risky lane is refused economy_not_allowed with the default-only reason', async () => {
  const w = pmachine.world();
  const spies = pmachine.launchSpies();
  await assert.rejects(
    () => S.laneCreate.createLane(
      pmachine.argsFor(w.programId, { slug: 'lane-risky-2', lane_class: 'risky', model_tier: 'economy' }),
      pmachine.depsFor(w, spies, { delegateDefault: S.ECONOMY_DELEGATE, routeHealth: S.HEALTHY }),
    ),
    (error) => {
      assert.equal(error.code, 'economy_not_allowed');
      // `risky` is DEFAULT-ONLY — its own reason, never `lane_class_not_eligible`.
      assert.equal(error.reason, 'lane_class_default_only');
      return true;
    },
  );
  assert.equal(spies.calls.create.length, 0, 'nothing is launched on a refusal');
});

test('a protected-path hit, a forbidding ruling and an unhealthy route each fall back to the default', async () => {
  const protectedWorld = pmachine.world({ charter: { protected_paths: ['**/migrations/**'] } });
  const protectedSpies = pmachine.launchSpies();
  const protectedLane = await S.laneCreate.createLane(
    pmachine.argsFor(protectedWorld.programId, { slug: 'lane-prot', lane_class: 'mechanical', scope_paths: [`${S.CTM_DIR}/lib/migrations/v64-program-store.js`] }),
    pmachine.depsFor(protectedWorld, protectedSpies, { delegateDefault: S.ECONOMY_DELEGATE, routeHealth: S.HEALTHY }),
  );
  assert.equal(protectedLane.model_choice.tier, 'default', 'a scope path matching a protected glob keeps the TL default');

  const rulingWorld = pmachine.world({ rulings: [{ scope: 'program', text: 'no economy for this program' }] });
  const rulingSpies = pmachine.launchSpies();
  const rulingLane = await S.laneCreate.createLane(
    pmachine.argsFor(rulingWorld.programId, { slug: 'lane-rule', lane_class: 'mechanical' }),
    pmachine.depsFor(rulingWorld, rulingSpies, { delegateDefault: S.ECONOMY_DELEGATE, routeHealth: S.HEALTHY }),
  );
  assert.equal(rulingLane.model_choice.tier, 'default', 'an active ruling forbidding economy wins');

  const sickWorld = pmachine.world();
  const sickSpies = pmachine.launchSpies();
  const sickLane = await S.laneCreate.createLane(
    pmachine.argsFor(sickWorld.programId, { slug: 'lane-sick', lane_class: 'mechanical' }),
    pmachine.depsFor(sickWorld, sickSpies, { delegateDefault: S.ECONOMY_DELEGATE, routeHealth: S.UNHEALTHY }),
  );
  assert.equal(sickLane.model_choice.tier, 'default', 'an unhealthy economy route is unavailable');

  const nativeWorld = pmachine.world();
  const nativeSpies = pmachine.launchSpies();
  const nativeLane = await S.laneCreate.createLane(
    pmachine.argsFor(nativeWorld.programId, { slug: 'lane-native', lane_class: 'mechanical' }),
    pmachine.depsFor(nativeWorld, nativeSpies, { delegateDefault: { model: 'some-native-model', route: null }, routeHealth: S.HEALTHY }),
  );
  assert.equal(nativeLane.model_choice.tier, 'default', 'a native (route-less) economy model means economy is unavailable');
});

test('model_tier default is never refused; a reason is recorded as an EM override', async () => {
  const w = pmachine.world();
  // Auto already means the TL default, so an explicit `default` needs no reason.
  const plain = await S.laneCreate.createLane(pmachine.argsFor(w.programId, { slug: 'lane-ovr', lane_class: 'mechanical', model_tier: 'default' }), pmachine.depsFor(w, pmachine.launchSpies(), { delegateDefault: S.ECONOMY_DELEGATE, routeHealth: S.HEALTHY }));
  const { tier, source, model, reason } = plain.model_choice;
  assert.deepEqual({ tier, source, model, reason }, { tier: 'default', source: 'rule', model: 'claude-opus-4-5', reason: 'tl_staffing_default' });

  const spies = pmachine.launchSpies();
  const overridden = await S.laneCreate.createLane(
    pmachine.argsFor(w.programId, { slug: 'lane-ovr-2', lane_class: 'mechanical', model_tier: 'default', override_reason: 'the deepseek lane missed a subtle bug' }),
    pmachine.depsFor(w, spies, { delegateDefault: S.ECONOMY_DELEGATE, routeHealth: S.HEALTHY }),
  );
  assert.equal(overridden.model_choice.source, 'em_override');
  assert.equal(overridden.model_choice.reason, 'the deepseek lane missed a subtle bug');
  assert.equal(overridden.model_choice.tier, 'default');
});

S.HEALTHY_ADMISSION = { admit: () => ({ ok: true }) };

/** A ROUTED per-agent default row, in shape: a per-agent default with its route id. */
S.ROUTED_ROW = Object.freeze({ lane: 'routed', model: 'deepseek-v4p1-flash', route_id: 'portkey-int-example-modal' });
S.ECONOMY_PAYLOAD = Object.freeze({
  slug: 'lane-fanout', lane_class: 'fanout', why_session: 'multi_wp',
  scope_md: 'Fan out the audit.', source_md: 'the owner\'s words', repo_root: S.REPO, model_tier: 'economy',
  // An economy CLAIM must declare a scope; a real non-protected path keeps the door open.
  scope_paths: [`${S.CTM_DIR}/lib/program/report.js`],
  // And it must declare a `work_type` — a writing type on a non-protected scope is L1.
  work_type: 'feature',
});
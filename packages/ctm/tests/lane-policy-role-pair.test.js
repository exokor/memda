// The PURE role-pair rule — the one stable key a lane marker records for "which two roles did this lane
// run?" — plus the census that keeps its module free of any model, vendor or product name.
//
// Tier: unit. No DB, no server, no port, no clock: `resolveRolePair` and `pairKeyOf` are pure, and the
// census reads one file from disk.
//
// @test-inputs: ../lib/lane-policy/role-pair.js ../lib/program/lane-create.js ../lib/program/lane-review-level.js ../lib/program/lane-workspace.js ../lib/storage/program-store.js
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const { pairKeyOf, resolveRolePair } = require('../lib/lane-policy/role-pair');
const { createProgramStore } = require('../lib/storage/program-store');
const laneCreate = require('../lib/program/lane-create');
const { makeRepoTracker } = require('./helpers/git-repo-fixture');

const PAIR_KEY_RE = /^p_[0-9a-f]{12}$/;

// --- the key is stable, order-sensitive and well-formed

test('pairKeyOf is stable across calls and matches /^p_[0-9a-f]{12}$/', () => {
  const first = pairKeyOf('role-a', 'role-b');
  assert.equal(pairKeyOf('role-a', 'role-b'), first, 'the same inputs always produce the same key');
  assert.match(first, PAIR_KEY_RE);
});

test('pairKeyOf is ORDER-SENSITIVE and CHANGES with either role', () => {
  const key = pairKeyOf('role-a', 'role-b');
  assert.notEqual(pairKeyOf('role-b', 'role-a'), key, 'swapping the two roles changes the key');
  assert.notEqual(pairKeyOf('role-a', 'role-c'), key, 'changing the economy role changes the key');
  assert.notEqual(pairKeyOf('role-a', ''), key, 'no economy role is its own key');
  assert.notEqual(pairKeyOf('role-a', 'role-b'), pairKeyOf('role-a', ''), 'empty differs from a value');
});

test('the NUL separator keeps adjacent-id splits distinct', () => {
  // Without a separator ('ab','c') and ('a','bc') would hash the same string 'abc' → the same key.
  assert.notEqual(pairKeyOf('ab', 'c'), pairKeyOf('a', 'bc'));
});

// --- the degenerate states

test('no strong model records no pair at all', () => {
  assert.deepEqual(resolveRolePair({ strong: null, economy: { model: 'role-b', route: 'r1' } }),
    { strong: null, economy: null, pairKey: null, degenerate: true });
  assert.deepEqual(resolveRolePair({ strong: { model: '   ' }, economy: null }),
    { strong: null, economy: null, pairKey: null, degenerate: true });
  assert.deepEqual(resolveRolePair(), { strong: null, economy: null, pairKey: null, degenerate: true });
});

test('a null / model-less economy keys the pair with the empty string and stays degenerate', () => {
  const expected = { strong: { model: 'role-a', route: null }, economy: null, pairKey: pairKeyOf('role-a', ''), degenerate: true };
  assert.deepEqual(resolveRolePair({ strong: { model: 'role-a', route: null }, economy: null }), expected);
  assert.deepEqual(resolveRolePair({ strong: { model: 'role-a', route: null }, economy: { model: '  ' } }), expected);
});

test('the economy model equal to the strong model is degenerate but still keyed', () => {
  const pair = resolveRolePair({ strong: { model: 'role-same', route: null }, economy: { model: 'role-same', route: 'r1' } });
  assert.deepEqual(pair.strong, { model: 'role-same', route: null });
  assert.deepEqual(pair.economy, { model: 'role-same', route: 'r1' });
  assert.equal(pair.pairKey, pairKeyOf('role-same', 'role-same'));
  assert.equal(pair.degenerate, true, 'the two roles are the same model — not two distinct roles');
});

test('two distinct roles trim their models, keep their routes and are NOT degenerate', () => {
  const pair = resolveRolePair({
    strong: { model: '  role-a  ', route: ' route-s ' },
    economy: { model: ' role-b ', route: '' },
  });
  assert.deepEqual(pair.strong, { model: 'role-a', route: 'route-s' });
  assert.deepEqual(pair.economy, { model: 'role-b', route: null }, 'an empty route is no route');
  assert.equal(pair.pairKey, pairKeyOf('role-a', 'role-b'));
  assert.equal(pair.degenerate, false);
});

// --- every module in lib/lane-policy names no model, vendor or product
//
// The census scans EVERY `.js` file under lib/lane-policy/ (role-pair.js today,
// lead-policy.js), not one named file, so a new module in this directory cannot quietly name a
// model or a vendor "not even in comments". A directory scan keeps the census true as files are added.

test('every lib/lane-policy/*.js is free of every model, vendor and product name', () => {
  const dir = path.join(__dirname, '..', 'lib', 'lane-policy');
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.js'));
  assert.ok(files.includes('role-pair.js'), 'the census found the directory');
  const forbidden = ['claude', 'opus', 'sonnet', 'haiku', 'fable', 'deepseek', 'flash', 'gpt', 'glm', 'kimi', 'gemini', 'anthropic'];
  for (const file of files) {
    const haystack = fs.readFileSync(path.join(dir, file), 'utf8').toLowerCase();
    for (const name of forbidden) {
      assert.equal(haystack.includes(name), false, `lib/lane-policy/${file} must not name "${name}"`);
    }
  }
});

// --- the create site resolves the pair and hands it to the marker writer
//
// The lane-create door with the pair wired in, driven through the REAL store over an in-memory DB and a
// throwaway git repo (the classifier must see a real top-level with a commit). The launch and the marker
// writer are spies, so nothing is spawned beyond the fixture's own `git init`. No port, no session, no
// real worktree. NOTE: the "created lane" half points at tests/program-lane-create.*,
// which is outside this change's owned file set — the equivalent coverage lives here instead.

const EM = 'sess-em';
const AT = '2026-11-06T00:00:00.000Z';

const repos = makeRepoTracker();
const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) {
    try { db.close(); } catch { /* REPORT: best-effort temp cleanup */ }
  }
  repos.cleanup();
});

/** A one-program world over the real store, with `tlModel` as the program's TL staffing entry. */
function rolePairWorld({ tlModel = 'tl-model-strong' } = {}) {
  const repo = repos.make();
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, payload) => store.mutate(op, payload);
  const programId = mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: EM,
    charterJson: JSON.stringify({ goal_md: 'go' }), createdAt: AT,
  }).id;
  mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: AT });
  const setting = { v: 1, em: {}, tl: tlModel ? { 'claude-code': { model: tlModel, effort: 'high' } } : {}, placement: { prefer_not: [] }, set_by: [] };
  return { db, repo, mutate, programId, getSetting: (key, def) => (key === 'staffing_defaults' ? setting : def) };
}

function rolePairArgs(w) {
  return {
    program_id: w.programId, caller_session_id: EM, slug: 'lane-alpha', lane_class: 'implementation',
    why_session: 'multi_wp', scope_md: 'Land the alpha piece.', source_md: 'source bytes',
    repo_root: w.repo.dir, scope_paths: ['lib/program/report.js'],
    // A lane whose lead IS the staffing-default delegate is "economy-led" and needs a declared
    // work_type; harmless for a lane that is not, so the fixture always declares one.
    work_type: 'feature',
  };
}

function rolePairDeps(w, markerCalls, overrides = {}) {
  return {
    db: w.db,
    mutate: w.mutate,
    staffingDeps: { getSetting: w.getSetting, listModelOptions: async () => ([{ model: 'tl-model-strong', health: 'healthy' }]) },
    machines: [{
      id: '', healthy: true, harnesses: { 'claude-code': { installed: true, authed: true } }, repos: [w.repo.dir],
      sample: { load1: 1, cores: 10, memUsedBytes: 1, memTotalBytes: 16, tasks: { running: 0 } },
    }],
    launch: async () => ({ ok: true, ctm_session_id: 'sess-lane-1' }),
    now: () => new Date(AT),
    createWorktree: async () => ({ path: path.join(w.repo.dir, '.claude', 'worktrees', 'lane-alpha') }),
    writeLaneMarker: async (request) => { markerCalls.push(request); return { path: '/never' }; },
    ...overrides,
  };
}

test('a created lane hands the marker writer its (strong, economy) role pair from injected staffing + delegate default', async () => {
  const w = rolePairWorld({ tlModel: 'tl-model-strong' });
  const markerCalls = [];
  await laneCreate.createLane(rolePairArgs(w), rolePairDeps(w, markerCalls, {
    delegateDefault: { model: 'delegate-model-economy', route: 'delegate-route' },
    routeHealth: () => ({ healthy: true }),
  }));

  assert.equal(markerCalls.length, 1, 'the marker is written exactly once');
  assert.equal(markerCalls[0].strongModel, 'tl-model-strong', 'the strong role is the TL staffing entry for the lane harness');
  assert.equal(markerCalls[0].economyModel, 'delegate-model-economy', 'the economy role is the injected delegate default');
  assert.equal(markerCalls[0].pairKey, pairKeyOf('tl-model-strong', 'delegate-model-economy'));
  assert.match(markerCalls[0].pairKey, PAIR_KEY_RE);
});

test('a lane whose pair is DEGENERATE records NO pair keys — its marker request is today\'s four fields', async () => {
  // (a) no economy pick: the strong role alone is not a pair.
  const noEconomy = rolePairWorld({ tlModel: 'tl-model-strong' });
  const callsA = [];
  await laneCreate.createLane(rolePairArgs(noEconomy), rolePairDeps(noEconomy, callsA));
  assert.equal('pairKey' in callsA[0], false, 'no economy pick ⇒ no pair');

  // (b) the delegate default IS the staffing default: the same model twice is not a pair either.
  const sameModel = rolePairWorld({ tlModel: 'same-model' });
  const callsB = [];
  await laneCreate.createLane(rolePairArgs(sameModel), rolePairDeps(sameModel, callsB, {
    delegateDefault: { model: 'same-model', route: 'delegate-route' },
    routeHealth: () => ({ healthy: true }),
  }));
  assert.equal('pairKey' in callsB[0], false, 'strong === economy ⇒ no pair');
});

// A lane with NO strong role (no TL staffing entry) never reaches the marker write: the model
// resolution refuses `staffing_default_unset` first, so the create site cannot produce a "no pair" lane.
// The writer's "no pair ⇒ byte-identical marker" behaviour is covered in tests/program-lane-marker.test.js.

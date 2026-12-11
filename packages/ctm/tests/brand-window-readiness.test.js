'use strict';

// THE READINESS RULE, unit tier.
// The lib is imported DIRECTLY and every seam is
// a fake: no git, no port, no filesystem, no clock. process.env is left untouched by construction,
// so the file classifies as unit tier.
//
// THE ONE INVARIANT THIS FILE EXISTS FOR: a condition that cannot be ESTABLISHED is never `ok`. The
// three central assertions below are marked RED-FIRST -- each one fails if its guard is spliced out of
// lib/brand-window-readiness.js, which is how the red-before-green evidence was produced.
// Everything else pins the branches around them.
//
// FIXTURES ARE INVENTED: `a`.repeat(40) is a made-up commit id, the peer names are `node-a`/`node-b`,
// and the repo root is a path that does not exist. No real hostname, person, company term or session id.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  checkBrandWindowReadiness,
  CONDITION_IDS,
  MUST_DO_COMMITS,
  REQUIRED_PEER_MIGRATION,
  REMEASURE_ROW_THRESHOLD,
} = require('../lib/brand-window-readiness');

// A 40-hex commit id that exists only in this file, and the 12-char abbreviation of one.
const RUNNING = 'a'.repeat(40);
const SHORT_RUNNING = RUNNING.slice(0, 12);
const FAKE_REPO = '/invented/repo';
const PEER_LEVEL = REQUIRED_PEER_MIGRATION;

/** A `runGit` fake: `answers` maps a must-do sha to an exit code (default 0 = an ancestor). */
function fakeGit(answers = {}) {
  const calls = [];
  const runGit = (args, cwd) => {
    calls.push({ args, cwd });
    const sha = args[2];
    const code = Object.prototype.hasOwnProperty.call(answers, sha) ? answers[sha] : 0;
    return { code };
  };
  return { runGit, calls };
}

/** The baseline deps: everything established and passing, so a case states only its own difference. */
function deps(overrides = {}) {
  return {
    buildSha: RUNNING,
    repoRoot: FAKE_REPO,
    runGit: () => ({ code: 0 }),
    peers: () => ({ ok: true, peers: [] }),
    peerMigrationLevel: () => ({ ok: true, version: PEER_LEVEL }),
    memoriesCount: () => ({ ok: true, rows: 10, total: 10 }),
    readRemeasureRecord: () => ({ ok: true, record: null }),
    remeasureRecordPath: '/invented/remeasure.json',
    ...overrides,
  };
}

/** The row for one condition, by id. */
async function rowFor(id, overrides) {
  const result = await checkBrandWindowReadiness(deps(overrides));
  const row = result.conditions.find((entry) => entry.id === id);
  assert.ok(row, `condition ${id} is always present`);
  return { result, row };
}

/** The invariant: `established: false` is never `ok: true`, on any row or on the whole answer. */
function assertNeverEstablishedOk(result) {
  for (const row of result.conditions) {
    if (row.established === false) {
      assert.equal(row.ok, false, `${row.id}: a condition that could not be established is never ok`);
      assert.ok(row.refusals.length > 0, `${row.id}: an unestablished condition carries a refusal naming why`);
    }
  }
  if (result.conditions.some((row) => row.established === false)) {
    assert.equal(result.ok, false, 'the whole check is never ready while a condition is unestablished');
  }
}

// ── shape ────────────────────────────────────────────────────────────────────────────────────────

test('always three conditions, in the canonical order, and ok is the AND of them', async () => {
  const result = await checkBrandWindowReadiness(deps());
  assert.deepEqual(result.conditions.map((row) => row.id), [...CONDITION_IDS]);
  assert.deepEqual(CONDITION_IDS, ['a_build', 'b_peers', 'c_rowcount']);
  assert.equal(result.ok, true);

  const refused = await checkBrandWindowReadiness(deps({ peers: () => ({ ok: true, peers: [{ name: 'node-b' }] }), peerMigrationLevel: () => ({ ok: true, version: 112 }) }));
  assert.deepEqual(refused.conditions.map((row) => row.id), [...CONDITION_IDS]);
  assert.equal(refused.ok, false, 'one failing condition refuses the whole check');
});

// ── condition (a) ────────────────────────────────────────────────────────────────────────────────

test('a_build: every must-do commit is an ancestor -> established and passing', async () => {
  const git = fakeGit({});
  const { result, row } = await rowFor('a_build', { runGit: git.runGit });
  assert.equal(row.established, true);
  assert.equal(row.ok, true);
  assert.deepEqual(row.refusals, []);
  assert.equal(git.calls.length, MUST_DO_COMMITS.length, 'one ancestry probe per must-do commit');
  for (const call of git.calls) {
    assert.deepEqual(call.args.slice(0, 2), ['merge-base', '--is-ancestor']);
    assert.equal(call.args[3], RUNNING, 'ancestry is asked of the RUNNING commit');
    assert.equal(call.cwd, FAKE_REPO, 'and it is asked in the resolved object store');
  }
  assert.equal(result.ok, true);
});

test('a_build RED-FIRST: a commit that is not an ancestor refuses, and EVERY missing commit is named', async () => {
  const answers = { [MUST_DO_COMMITS[1].sha]: 1, [MUST_DO_COMMITS[3].sha]: 1 };
  const { result, row } = await rowFor('a_build', { runGit: fakeGit(answers).runGit });
  assert.equal(row.established, true, 'git answered definitively -- the answer just is "no"');
  assert.equal(row.ok, false);
  const codes = row.refusals.map((refusal) => refusal.code);
  assert.deepEqual(codes, ['commit_not_ancestor', 'commit_not_ancestor']);
  const subjects = row.refusals.map((refusal) => refusal.reason);
  assert.ok(subjects[0].includes(MUST_DO_COMMITS[1].sha), 'the first missing commit is named');
  assert.ok(subjects[1].includes(MUST_DO_COMMITS[3].sha), 'and so is the second -- not just the first');
  assertNeverEstablishedOk(result);
});

test('a_build RED-FIRST: a 12-char manifest/build sha is refused, never compared', async () => {
  const git = fakeGit({});
  const { result, row } = await rowFor('a_build', { buildSha: SHORT_RUNNING, runGit: git.runGit });
  assert.equal(row.established, false, 'a short sha is not a commit id, so ancestry is undecidable');
  assert.equal(row.ok, false);
  assert.equal(row.refusals[0].code, 'running_sha_not_commit');
  assert.equal(row.refusals[0].subject, 'this machine');
  assert.match(row.refusals[0].reason, /40-hex/);
  assert.equal(git.calls.length, 0, 'git is never asked to compare an abbreviation');
  assertNeverEstablishedOk(result);
});

test('a_build: exit 128 (object absent) is NOT ESTABLISHED and names the commit', async () => {
  const { result, row } = await rowFor('a_build', { runGit: fakeGit({ [MUST_DO_COMMITS[2].sha]: 128 }).runGit });
  assert.equal(row.established, false);
  assert.equal(row.ok, false);
  assert.equal(row.refusals[0].code, 'commit_object_absent');
  assert.ok(row.refusals[0].reason.includes(MUST_DO_COMMITS[2].sha));
  assertNeverEstablishedOk(result);
});

test('a_build: a git that cannot run is NOT ESTABLISHED and names the repo it tried', async () => {
  const { result, row } = await rowFor('a_build', { runGit: () => ({ code: -1, error: 'spawn git ENOENT' }) });
  assert.equal(row.established, false);
  assert.equal(row.ok, false);
  assert.equal(row.refusals[0].code, 'git_unavailable');
  assert.equal(row.refusals[0].subject, `this machine (${FAKE_REPO})`);
  assertNeverEstablishedOk(result);
});

test('a_build: a runGit that throws is NOT ESTABLISHED, not a crash', async () => {
  const { result, row } = await rowFor('a_build', { runGit: () => { throw new Error('boom'); } });
  assert.equal(row.established, false);
  assert.equal(row.ok, false);
  assert.equal(row.refusals[0].code, 'git_unavailable');
  assertNeverEstablishedOk(result);
});

test('a_build: no repository root is NOT ESTABLISHED, naming the resolver that would make it real', async () => {
  const { result, row } = await rowFor('a_build', { repoRoot: '' });
  assert.equal(row.established, false);
  assert.equal(row.ok, false);
  assert.equal(row.refusals[0].code, 'repo_root_unavailable');
  assert.match(row.refusals[0].reason, /resolveRepoRoot/);
  assertNeverEstablishedOk(result);
});

test('a_build: a decisive miss beside an undecidable one still refuses, and stays unestablished', async () => {
  const answers = { [MUST_DO_COMMITS[0].sha]: 1, [MUST_DO_COMMITS[5].sha]: 128 };
  const { result, row } = await rowFor('a_build', { runGit: fakeGit(answers).runGit });
  assert.equal(row.established, false, 'one undecidable commit leaves the condition undecided');
  assert.equal(row.ok, false);
  assert.deepEqual(row.refusals.map((refusal) => refusal.code), ['commit_not_ancestor', 'commit_object_absent']);
  assertNeverEstablishedOk(result);
});

// ── condition (b) ────────────────────────────────────────────────────────────────────────────────

test('b_peers RED-FIRST: zero configured peers PASSES, vacuously, by name', async () => {
  const { result, row } = await rowFor('b_peers', { peers: () => ({ ok: true, peers: [] }) });
  assert.equal(row.established, true);
  assert.equal(row.ok, true, 'a machine with no peers has nothing to verify');
  assert.equal(row.detail.vacuous, true);
  assert.deepEqual(row.detail.peers, []);
  assert.deepEqual(row.refusals, []);
  assert.equal(result.ok, true);
});

test('b_peers: every peer on migration 113 passes', async () => {
  const peers = [{ name: 'node-a' }, { name: 'node-b' }];
  const { row } = await rowFor('b_peers', {
    peers: () => ({ ok: true, peers }),
    peerMigrationLevel: () => ({ ok: true, version: 113 }),
  });
  assert.equal(row.established, true);
  assert.equal(row.ok, true);
  assert.deepEqual(row.detail.peers, ['node-a', 'node-b']);
  assert.equal(row.detail.required, REQUIRED_PEER_MIGRATION);
});

test('b_peers RED-FIRST: a peer below 113 refuses, naming THAT peer and the level it reported', async () => {
  const peers = [{ name: 'node-a' }, { name: 'node-b' }];
  const { result, row } = await rowFor('b_peers', {
    peers: () => ({ ok: true, peers }),
    peerMigrationLevel: (peer) => (peer.name === 'node-b' ? { ok: true, version: 112 } : { ok: true, version: 114 }),
  });
  assert.equal(row.established, true, 'the level was read -- it is simply too low');
  assert.equal(row.ok, false);
  assert.equal(row.refusals.length, 1, 'only the behind peer is named');
  assert.equal(row.refusals[0].code, 'peer_migration_behind');
  assert.equal(row.refusals[0].subject, 'node-b');
  assert.match(row.refusals[0].reason, /reports brain migration 112/);
  assert.match(row.refusals[0].reason, /must report 113/);
  assertNeverEstablishedOk(result);
});

test('b_peers: a peer whose level cannot be read refuses by name and is NOT ESTABLISHED', async () => {
  const { result, row } = await rowFor('b_peers', {
    peers: () => ({ ok: true, peers: [{ name: 'node-a' }] }),
    peerMigrationLevel: () => ({ ok: false, reason: 'connect ECONNREFUSED' }),
  });
  assert.equal(row.established, false);
  assert.equal(row.ok, false);
  assert.equal(row.refusals[0].code, 'peer_migration_unreadable');
  assert.equal(row.refusals[0].subject, 'node-a');
  assert.match(row.refusals[0].reason, /connect ECONNREFUSED/);
  assertNeverEstablishedOk(result);
});

test('b_peers: no peer list and no way to obtain one is NOT ESTABLISHED, naming the source', async () => {
  // The real default source: nothing in this build publishes a peer migration level, so the default
  // is not-established rather than a guess.
  const { result, row } = await rowFor('b_peers', { peers: undefined });
  assert.equal(row.established, false);
  assert.equal(row.ok, false);
  assert.equal(row.refusals[0].code, 'peer_list_unavailable');
  assert.match(row.refusals[0].reason, /needs /);
  assertNeverEstablishedOk(result);
});

test('b_peers: with no peer list injected the default dials NOTHING — the module has no production peer source', async () => {
  // The RUNTIME half of this module's dial-surface census exemption:
  // `defaultPeerMigrationLevel` is the one place that dials a peer's published `/healthz`, and the
  // module's own `defaultPeerSource()` refuses — so a caller that injects nothing never reaches that
  // dial at all. (The source half — no TLS dial, and the only production entry injects the level
  // reader — is asserted in tests/peer-dial-surface-census.test.js.)
  let dials = 0;
  const { result, row } = await rowFor('b_peers', {
    peers: undefined,
    peerMigrationLevel: () => { dials += 1; return { ok: true, version: PEER_LEVEL }; },
  });
  assert.equal(row.established, false);
  assert.equal(row.ok, false);
  assert.equal(row.refusals[0].code, 'peer_list_unavailable');
  assert.equal(dials, 0, 'an uninjected check refuses BEFORE it dials any peer /healthz');
  assertNeverEstablishedOk(result);
});

test('b_peers: a peer source that throws is NOT ESTABLISHED, not a crash', async () => {
  const { result, row } = await rowFor('b_peers', { peers: () => { throw new Error('registry down'); } });
  assert.equal(row.established, false);
  assert.equal(row.ok, false);
  assertNeverEstablishedOk(result);
});

// ── condition (c) ────────────────────────────────────────────────────────────────────────────────

test('c_rowcount RED-FIRST: at or under 1,000,000 rows passes with no record, and the record is never read', async () => {
  let recordReads = 0;
  const { result, row } = await rowFor('c_rowcount', {
    memoriesCount: () => ({ ok: true, rows: REMEASURE_ROW_THRESHOLD, total: REMEASURE_ROW_THRESHOLD }),
    readRemeasureRecord: () => { recordReads += 1; return { ok: true, record: null }; },
  });
  assert.equal(row.established, true);
  assert.equal(row.ok, true);
  assert.equal(row.detail.rows, REMEASURE_ROW_THRESHOLD);
  assert.equal(row.detail.total, REMEASURE_ROW_THRESHOLD);
  assert.equal(recordReads, 0, 'no re-measure record is needed at or below the threshold');
  assert.equal(result.ok, true);
});

test('c_rowcount RED-FIRST: above 1,000,000 rows with NO record refuses, naming what is required', async () => {
  const { result, row } = await rowFor('c_rowcount', {
    memoriesCount: () => ({ ok: true, rows: 1200000, total: 1500000 }),
    readRemeasureRecord: () => ({ ok: true, record: null, file: '/invented/remeasure.json' }),
  });
  assert.equal(row.established, true, 'the count is known -- the re-measure simply is not done');
  assert.equal(row.ok, false);
  assert.equal(row.refusals[0].code, 'remeasure_missing');
  assert.match(row.refusals[0].reason, /1200000 memories rows exceeds 1000000/);
  assert.equal(row.detail.rows, 1200000);
  assert.equal(row.detail.total, 1500000, 'the all-rows total is reported beside the gate count');
  assert.equal(row.detail.recordPath, '/invented/remeasure.json');
  assertNeverEstablishedOk(result);
});

test('c_rowcount: a record that does not cover the current count refuses as stale', async () => {
  const { result, row } = await rowFor('c_rowcount', {
    memoriesCount: () => ({ ok: true, rows: 1200000, total: 1200000 }),
    readRemeasureRecord: () => ({ ok: true, record: { at: '2026-11-16T00:00:00Z', rows: 100, worstMs: 10, verdict: 'ok' } }),
  });
  assert.equal(row.established, true);
  assert.equal(row.ok, false);
  assert.equal(row.refusals[0].code, 'remeasure_stale');
  assert.match(row.refusals[0].reason, /below this node's 1200000/);
  assertNeverEstablishedOk(result);
});

test('c_rowcount: a record whose worstMs is above 250 refuses as slow', async () => {
  const { result, row } = await rowFor('c_rowcount', {
    memoriesCount: () => ({ ok: true, rows: 1200000, total: 1200000 }),
    readRemeasureRecord: () => ({ ok: true, record: { at: '2026-11-16T00:00:00Z', rows: 1200000, worstMs: 251, verdict: 'slow' } }),
  });
  assert.equal(row.established, true);
  assert.equal(row.ok, false);
  assert.equal(row.refusals[0].code, 'remeasure_slow');
  assert.match(row.refusals[0].reason, /at or under 250 ms/);
  assertNeverEstablishedOk(result);
});

test('c_rowcount: a record that covers the count and measures at or under 250 ms passes', async () => {
  const { result, row } = await rowFor('c_rowcount', {
    memoriesCount: () => ({ ok: true, rows: 1200000, total: 1500000 }),
    readRemeasureRecord: () => ({ ok: true, record: { at: '2026-11-16T00:00:00Z', rows: 1500000, worstMs: 250, verdict: 'ok' } }),
  });
  assert.equal(row.established, true);
  assert.equal(row.ok, true);
  assert.equal(result.ok, true);
});

test('c_rowcount: an unreadable count is NOT ESTABLISHED, naming the source that would make it real', async () => {
  const { result, row } = await rowFor('c_rowcount', { memoriesCount: () => ({ ok: false, reason: 'memda unreachable' }) });
  assert.equal(row.established, false);
  assert.equal(row.ok, false);
  assert.equal(row.refusals[0].code, 'memory_count_unreadable');
  assert.match(row.refusals[0].reason, /\/api\/memda\/stats/);
  assertNeverEstablishedOk(result);
});

test('c_rowcount: an unreadable record above the threshold is NOT ESTABLISHED, not a pass', async () => {
  const { result, row } = await rowFor('c_rowcount', {
    memoriesCount: () => ({ ok: true, rows: 2000000, total: 2000000 }),
    readRemeasureRecord: () => ({ ok: false, reason: 'not valid JSON', file: '/invented/remeasure.json' }),
  });
  assert.equal(row.established, false);
  assert.equal(row.ok, false);
  assert.equal(row.refusals[0].code, 'remeasure_record_unreadable');
  assertNeverEstablishedOk(result);
});

// ── the whole answer ─────────────────────────────────────────────────────────────────────────────

test('a realistic not-ready answer refuses with one named condition per class', async () => {
  const result = await checkBrandWindowReadiness(deps({
    buildSha: SHORT_RUNNING,
    peers: () => ({ ok: true, peers: [{ name: 'node-a' }] }),
    peerMigrationLevel: () => ({ ok: true, version: 111 }),
    memoriesCount: () => ({ ok: true, rows: 1300000, total: 1300000 }),
    readRemeasureRecord: () => ({ ok: true, record: null }),
  }));
  assert.equal(result.ok, false);
  assert.deepEqual(result.conditions.map((row) => row.established), [false, true, true]);
  assert.deepEqual(result.conditions.map((row) => row.ok), [false, false, false]);
  assertNeverEstablishedOk(result);
});

test('a realistic vacuous-peer ready answer passes', async () => {
  const result = await checkBrandWindowReadiness(deps({ peers: () => ({ ok: true, peers: [] }) }));
  assert.equal(result.ok, true);
  assert.deepEqual(result.conditions.map((row) => row.ok), [true, true, true]);
});

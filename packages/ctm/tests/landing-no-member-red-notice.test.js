'use strict';

// @test-inputs: ../lib/program/attention-sweeps.js ../lib/attention.js ../lib/landing/fix-request.js

// The landing queue NEVER notifies, wakes or asks a member, submitter, culprit or waiter session about a
// post-merge red on main. A code red reaches the owner's phone (the push in lib/landing-fix-sessions.js)
// and `land status`; it reaches no session.
//
// This file is the contract for the two removals and for the liveness gate that replaces them:
//   A `code_red` request naming members and a culprit whose jobs have live submitter sessions
//           raises ZERO attentions, and the source itself no longer carries the deleted names;
//   A fresh landed job carrying `postMergeCulprit` raises only its own `outcome:landed`, never a
//           second (reverted) notice;
//   An outcome is raised ONLY for a recipient whose `isSessionLive` answers true.
//
// Tier: unit. The sweep is the REAL one over a temp landing root (async fs only, no CTM, no port, no
// session), the fix request is written by the REAL writer (lib/landing/fix-request.js), and the router is
// an in-process record sink whose `hasAttention` is always false, so the count of records IS the count of
// notices the pass decided on. Hygiene: temp dirs only, removed in `test.after`.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fixRequest = require('../lib/landing/fix-request');
const { createAttentionSweeps, createLandingReads } = require('../lib/program/attention-sweeps');

const TEMP_DIRS = [];
test.after(() => {
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

const SUBMITTER = 'sess-submitter-1';
const WAITER = 'sess-waiter-1';
const JOB = '01mjob';
const T0 = 1_000_000;

function iso(ms) {
  return new Date(ms).toISOString();
}

async function tempLandingRoot() {
  const base = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ctm-no-red-notice-'));
  TEMP_DIRS.push(base);
  const root = path.join(base, 'landing');
  await fs.promises.mkdir(path.join(root, 'jobs'), { recursive: true });
  return root;
}

async function writeJob(root, job) {
  await fs.promises.mkdir(path.join(root, 'jobs'), { recursive: true });
  await fs.promises.writeFile(path.join(root, 'jobs', `${job.id}.json`), `${JSON.stringify(job, null, 2)}\n`);
}

function terminalJob(overrides = {}) {
  return {
    id: JOB, state: 'landed', branch: 'design/x', tip: 'deadbeef',
    submittedBy: { session: SUBMITTER }, ...overrides,
  };
}

/** The fake router: every record raised in the pass, in order. */
function fakeRouter() {
  const raised = [];
  return {
    raised,
    raiseAttention: async (record) => { raised.push(record); return raised.length; },
    hasAttention: () => false,
  };
}

/** The real sweep over one temp root, with the platform facts injected. */
function makeSweeps({
  router, root, waitersOf = async () => [], isSessionLive = () => true, hasLiveWatcher = async () => false,
}) {
  const reads = createLandingReads({}, { listSessions: () => [] });
  return createAttentionSweeps({
    router,
    listLandingRoots: async () => [root],
    readJobAsync: reads.readJobAsync,
    isSessionLive,
    hasLiveWatcher,
    waitersOf,
    now: () => T0,
  });
}

// --- A code red is never a member notice ----------------------------------------------------

/** The request shape the never-block fence writes for a red on main. */
function codeRedRequest(root, { members, culpritJobId }) {
  return fixRequest.writeFixRequest(root, {
    kind: 'code_red',
    units: [{ kind: 'test', identityKey: 'test::t/a.test.js', phase: '', file: 't/a.test.js', cases: ['a'], paths: [] }],
    members,
    culpritJobId,
    evidence: { reason: 'per_verify_cap' },
  });
}

test('a code_red request with members and a culprit raises ZERO attentions, live sessions or not', async () => {
  const root = await tempLandingRoot();
  const written = codeRedRequest(root, { members: ['job-1', 'job-2'], culpritJobId: 'job-2' });
  // The request really is on disk in the shape the old sweep read (so an empty result is the removal
  // and not a fixture that never wrote anything).
  const onDisk = JSON.parse(await fs.promises.readFile(path.join(root, 'fix-requests', `${written.id}.json`), 'utf8'));
  assert.equal(onDisk.kind, 'code_red');
  assert.deepEqual(onDisk.members, ['job-1', 'job-2']);
  await writeJob(root, { id: 'job-1', state: 'queued', submittedBy: { session: 'sess-1' } });
  await writeJob(root, { id: 'job-2', state: 'queued', submittedBy: { session: 'sess-2' } });

  // Every session live: the old sweep raised one `landing:code_red` attention per submitting session.
  const live = fakeRouter();
  assert.deepEqual(await makeSweeps({ router: live, root }).sweepLandingAttention(), [], 'no event is enqueued');
  assert.deepEqual(live.raised, [], 'a code red raises no session notice, live submitter sessions or not');

  // ... and the same with every session dead: still nothing (there is no path at all).
  const dead = fakeRouter();
  await makeSweeps({ router: dead, root, isSessionLive: () => false }).sweepLandingAttention();
  assert.deepEqual(dead.raised, []);
});

test('the fix-requests directory is not even read any more (no mtime watermark, no notice)', async () => {
  const root = await tempLandingRoot();
  codeRedRequest(root, { members: ['job-1'], culpritJobId: 'job-1' });
  await writeJob(root, { id: 'job-1', state: 'queued', submittedBy: { session: 'sess-1' } });
  const requested = [];
  const reads = createLandingReads({}, { listSessions: () => [] });
  const sweeps = createAttentionSweeps({
    router: fakeRouter(),
    listLandingRoots: async () => [root],
    readJobAsync: reads.readJobAsync,
    isSessionLive: () => true,
    hasLiveWatcher: reads.hasLiveWatcher,
    waitersOf: async () => [],
    // A reader the sweep is no longer allowed to reach: the fix deleted the code-red dep.
    readFixRequests: async (r) => { requested.push(r); return []; },
    now: () => T0,
  });
  await sweeps.sweepLandingAttention();
  await sweeps.sweepLandingAttention();
  assert.deepEqual(requested, [], 'the sweep never asks for fix requests');
});

// --- (source): the deleted names are gone, and cannot come back unnoticed --------------------

/**
 * `text` without comments: `/* ... *\/` blocks, then `//` to end of line (the `://` of a URL is not a
 * comment). Comments are stripped on purpose — the removals are about CODE, and the modules that
 * document them (merge-first.js, fix-request.js) name the old reason strings in prose.
 */
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

function jsFilesUnder(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...jsFilesUnder(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

test('(source): no lib/**/*.js carries the names or reasons this change deletes', () => {
  // TODO: this list deliberately
  // does NOT include `postMergeWakeText` — the runner half owns that deletion, together with the
  // `postMergeCulprit.wake` field. The fix adds it here once lib/landing/culprit.js no longer exports it.
  const deleted = [
    'codeRedAttentions', // The per-member code-red attention
    'revertedNotice', // The post-merge reverted notice
    'landing:code_red', // Its reason
    'outcome:reverted', // Its reason
  ];
  const files = jsFilesUnder(path.join(__dirname, '..', 'lib'));
  assert.ok(files.length > 100, `the census really walked lib (${files.length} files)`);
  const hits = [];
  for (const file of files) {
    const text = stripComments(fs.readFileSync(file, 'utf8'));
    for (const name of deleted) {
      if (text.includes(name)) hits.push(`${path.relative(path.join(__dirname, '..'), file)}: ${name}`);
    }
  }
  assert.deepEqual(hits, [], 'no lib file may carry a deleted notice name or reason');
});

// --- The post-merge verdict is not a session notice -----------------------------------------

test('a fresh landed job carrying postMergeCulprit raises ONLY its own outcome:landed', async () => {
  const root = await tempLandingRoot();
  await writeJob(root, terminalJob({
    timestamps: { landed: iso(T0) },
    postMergeCulprit: {
      identity: 'x',
      wake: 'Your landing was reverted by job 01mrevertjob.',
      at: iso(T0 + 5000),
      revertJob: '01mrevertjob',
    },
  }));
  const router = fakeRouter();
  await makeSweeps({ router, root }).sweepLandingAttention();
  assert.deepEqual(router.raised.map((r) => r.reason), ['outcome:landed'], 'one notice, and it is the job\'s own outcome');
  assert.equal(router.raised[0].session, SUBMITTER);

  // The same record WITHOUT the revert key (a fix-forward verdict) is the same one notice.
  const fixForwardRoot = await tempLandingRoot();
  await writeJob(fixForwardRoot, terminalJob({
    timestamps: { landed: iso(T0) },
    postMergeCulprit: { identity: 'x', wake: 'main is red; fix forward on your branch.', at: iso(T0 + 5000) },
  }));
  const fixForward = fakeRouter();
  await makeSweeps({ router: fixForward, root: fixForwardRoot }).sweepLandingAttention();
  assert.deepEqual(fixForward.raised.map((r) => r.reason), ['outcome:landed']);
});

test('a stale landed job whose verdict is fresh still raises NOTHING (the verdict is runner evidence)', async () => {
  const root = await tempLandingRoot();
  // Settled 24 h before this sweep existed — history — with a post-merge verdict written just now.
  // The old `revertedNotice` treated exactly this as news and told the submitter and every waiter.
  await writeJob(root, terminalJob({
    timestamps: { landed: iso(T0 - 24 * 60 * 60 * 1000) },
    postMergeCulprit: { identity: 'x', wake: 'Your landing was reverted.', at: iso(T0), revertJob: '01mrevertjob' },
  }));
  const router = fakeRouter();
  await makeSweeps({ router, root, waitersOf: async () => [WAITER] }).sweepLandingAttention();
  assert.deepEqual(router.raised, [], 'no reverted notice, for the submitter or for a declared waiter');
});

// --- An outcome is raised only for a live recipient -----------------------------------------

test('outcomeAttention raises nothing for a dead submitter or waiter, and the landed outcome for a live one', async () => {
  const root = await tempLandingRoot();
  await writeJob(root, terminalJob({ timestamps: { landed: iso(T0) } }));

  // Both dead: nothing at all (the old code raised for both — the result of isSessionLive was discarded).
  const bothDead = fakeRouter();
  await makeSweeps({
    router: bothDead, root, waitersOf: async () => [WAITER], isSessionLive: () => false,
  }).sweepLandingAttention();
  assert.deepEqual(bothDead.raised, [], 'no notice for a session that is not live');

  // The submitter live, the waiter dead: exactly the submitter's own outcome.
  const submitterOnly = fakeRouter();
  await makeSweeps({
    router: submitterOnly, root, waitersOf: async () => [WAITER], isSessionLive: (id) => id === SUBMITTER,
  }).sweepLandingAttention();
  assert.deepEqual(submitterOnly.raised.map((r) => [r.session, r.reason]), [[SUBMITTER, 'outcome:landed']]);

  // The waiter live, the submitter dead: exactly the waiter's notice (the per-recipient check).
  const waiterOnly = fakeRouter();
  await makeSweeps({
    router: waiterOnly, root, waitersOf: async () => [WAITER], isSessionLive: (id) => id === WAITER,
  }).sweepLandingAttention();
  assert.deepEqual(waiterOnly.raised.map((r) => [r.session, r.reason]), [[WAITER, 'outcome:landed']]);

  // Both live: the outcome reaches both, exactly as before.
  const bothLive = fakeRouter();
  await makeSweeps({ router: bothLive, root, waitersOf: async () => [WAITER] }).sweepLandingAttention();
  assert.deepEqual(bothLive.raised.map((r) => r.session), [SUBMITTER, WAITER]);
});

test('a liveness read that THROWS still skips the tick and is REPORTED once (unchanged)', async () => {
  const root = await tempLandingRoot();
  await writeJob(root, terminalJob({ timestamps: { landed: iso(T0) } }));
  const realError = console.error;
  const logged = [];
  console.error = (...args) => { logged.push(args.join(' ')); };
  let raised;
  try {
    const router = fakeRouter();
    raised = await makeSweeps({
      router, root, waitersOf: async () => [WAITER],
      isSessionLive: () => { throw new Error('no session map'); },
    }).sweepLandingAttention();
    assert.deepEqual(router.raised, [], 'nothing is raised on an unreadable verdict');
  } finally {
    console.error = realError;
  }
  assert.deepEqual(raised, []);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /\[program-events\] attention liveness read failed: no session map/);
});

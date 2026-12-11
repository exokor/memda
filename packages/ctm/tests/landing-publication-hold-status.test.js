'use strict';
// Acceptance: publication-held jobs are VISIBLE.
//
//   * With two queued jobs whose program has no ledger entry, `land status --json` carries
//     `queue.publicationHeld = {count:2, byReason:{publication_hold_unverified:2}, ids:[…]}`, and
//     the text form prints a `publication-held:` line.
//   * A `land run --once` on that queue prints `nothing runnable: 2 job(s) wait on a publication
//     hold (publication_hold_unverified: 2)` — never `queue is empty`.
//   * `bin/land.js`'s line count is unchanged (the freeze lint's own contract; asserted here too).
//
// The predicate is the TAKE's own (`lib/landing/publication-hold-queue.js#heldJobIds` over one shared
// filter), so status and take cannot disagree: the helper tests below inject readers, and the CLI tests
// drive the real `bin/land.js` over a scratch world.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createWorldRegistry } = require('./helpers/landing-world');
const status = require('../lib/landing/publication-hold-status');
const queue = require('../lib/landing/queue');

const world = createWorldRegistry();

const PROGRAM = 'prg_0123456789abcdef';
const TICKET = 'lane_0123456789abcdef';
const PUBLISH_AUTO = { remote: 'origin', branch: 'main', auto: true };
const AUTO_CONFIG = { publish: PUBLISH_AUTO };

after(async () => {
  await world.cleanup();
});

/** A program-stamped queued job with no lane marker anywhere (a batch / forwarded job). */
function programJob(id, { repo = '/w/repo/.git', program = { id: PROGRAM, ticketId: TICKET } } = {}) {
  return { id, repo, branch: `lane-${id}`, program, submittedBy: { cwd: '', session: null }, state: 'queued' };
}

/** A summary over `jobs`, with every reader injected — no store, no git, no child. */
function summaryOf(jobs, deps = {}) {
  const byId = new Map(jobs.map((job) => [job.id, job]));
  return status.publicationHeldSummary({ root: '/w/repo/.git/landing', cwd: '/w/repo' }, {
    readQueue: () => ({ order: jobs.map((job) => job.id) }),
    readJob: (_root, id) => byId.get(id) || null,
    config: AUTO_CONFIG,
    env: {},
    readLedger: async () => ({ ok: true, programs: {} }),
    ...deps,
  });
}

// ---------------------------------------------------------------------------------------------
// The helper — the unit contract
// ---------------------------------------------------------------------------------------------

describe('publicationHeldSummary (the one rule, readers injected)', () => {
  test('two program jobs with no ledger entry are both publication_hold_unverified', async () => {
    const summary = await summaryOf([programJob('a'), programJob('b')]);
    assert.deepEqual(summary, { count: 2, byReason: { publication_hold_unverified: 2 }, ids: ['a', 'b'] });
  });

  test('a readable held:true entry is publication_hold', async () => {
    const summary = await summaryOf([programJob('a')], {
      readLedger: async () => ({ ok: true, programs: { [PROGRAM]: { held: true, by: 'watchdog' } } }),
    });
    assert.deepEqual(summary, { count: 1, byReason: { publication_hold: 1 }, ids: ['a'] });
  });

  test('a readable held:false entry releases', async () => {
    const summary = await summaryOf([programJob('a')], {
      readLedger: async () => ({ ok: true, programs: { [PROGRAM]: { held: false, by: 'watchdog' } } }),
    });
    assert.deepEqual(summary, { count: 0, byReason: {}, ids: [] });
  });

  test('no publish.auto means the rule does not apply — nothing is held', async () => {
    const summary = await summaryOf([programJob('a')], { config: null });
    assert.deepEqual(summary, { count: 0, byReason: {}, ids: [] });
    const autoOff = await summaryOf([programJob('a')], { config: { publish: { ...PUBLISH_AUTO, auto: false } } });
    assert.equal(autoOff.count, 0);
  });

  test('the flag off means nothing is held', async () => {
    const summary = await summaryOf([programJob('a')], { env: { CTM_PROGRAM_PUBLICATION_HOLD: '0' } });
    assert.equal(summary.count, 0);
  });

  test('an unreadable queue is the empty summary — never a throw', async () => {
    const summary = await status.publicationHeldSummary({ root: '/w/r', cwd: '/w/r' }, {
      readQueue: () => { throw new Error('store gone'); },
      readJob: () => null,
      config: AUTO_CONFIG,
    });
    assert.deepEqual(summary, { count: 0, byReason: {}, ids: [] });
  });

  test('an unreadable policy is the empty summary too', async () => {
    const summary = await status.publicationHeldSummary({ root: '/w/r', cwd: '/w/r' }, {
      readQueue: () => ({ order: ['a'] }),
      readJob: () => programJob('a'),
      loadConfig: () => { throw new Error('no target'); },
    });
    assert.deepEqual(summary, { count: 0, byReason: {}, ids: [] });
  });
});

describe('the display helpers', () => {
  test('publicationHeldLines prints the count, the reasons and the ids', () => {
    // `publication-held: N (unverified: n, held: n) — ids` — both labelled fields, always, so a
    // 2-job line that is ALL unverified still shows `held: 0` (none of them verified-held).
    assert.deepEqual(
      status.publicationHeldLines({ count: 2, byReason: { publication_hold_unverified: 2 }, ids: ['a', 'b'] }),
      ['publication-held: 2 (unverified: 2, held: 0) — a, b'],
    );
    assert.deepEqual(
      status.publicationHeldLines({ count: 2, byReason: { publication_hold: 1, publication_hold_unverified: 1 }, ids: ['a', 'b'] }),
      ['publication-held: 2 (unverified: 1, held: 1) — a, b'],
    );
  });

  test('publicationHeldLines prints nothing when nothing is held', () => {
    assert.deepEqual(status.publicationHeldLines({ count: 0, byReason: {}, ids: [] }), []);
    assert.deepEqual(status.publicationHeldLines(null), []);
  });

  test('publicationHoldWaitLine is the runner empty-draw line — or null', () => {
    assert.equal(
      status.publicationHoldWaitLine({ count: 2, byReason: { publication_hold_unverified: 2 } }),
      'nothing runnable: 2 job(s) wait on a publication hold (publication_hold_unverified: 2)',
    );
    assert.equal(status.publicationHoldWaitLine({ count: 0, byReason: {} }), null);
  });

  test('emptyDrawLine is `queue is empty` only when nothing was held', async () => {
    assert.equal(await status.emptyDrawLine({ root: '/w/r', cwd: '/w/r' }, {
      readQueue: () => ({ order: [] }), readJob: () => null, config: AUTO_CONFIG,
    }), 'queue is empty');
    assert.match(await status.emptyDrawLine({ root: '/w/r', cwd: '/w/r' }, {
      readQueue: () => ({ order: ['a'] }), readJob: () => programJob('a'), config: AUTO_CONFIG,
      readLedger: async () => ({ ok: true, programs: {} }),
    }), /^nothing runnable: 1 job\(s\) wait on a publication hold \(publication_hold_unverified: 1\)$/);
  });
});

// ---------------------------------------------------------------------------------------------
// The frozen line count
// ---------------------------------------------------------------------------------------------

describe('bin/land.js keeps its frozen line count', () => {
  test('the file is still exactly 2069 lines', () => {
    const text = fs.readFileSync(path.join(__dirname, '..', 'bin', 'land.js'), 'utf8');
    assert.equal(text.split('\n').length - (text.endsWith('\n') ? 1 : 0), 2069);
  });
});

// ---------------------------------------------------------------------------------------------
// The CLIs over a scratch world
// ---------------------------------------------------------------------------------------------

/** A world whose committed policy auto-publishes, plus two program-stamped queued jobs with no ledger. */
function worldWithTwoHeldJobs(name) {
  const w = world.mkWorld();
  const first = world.branchWith(w.repo, `${name}-one`, `${name}-1.txt`, '1\n');
  const second = world.branchWith(w.repo, `${name}-two`, `${name}-2.txt`, '2\n');
  // The publish block must be committed on main: `loadTargetLandingConfig` reads `.ctm.json` from the
  // target ref, and `publish.auto === true` is what makes the publication-hold rule apply at all.
  const cfg = JSON.parse(fs.readFileSync(path.join(w.repo, '.ctm.json'), 'utf8'));
  cfg.landing.publish = PUBLISH_AUTO;
  fs.writeFileSync(path.join(w.repo, '.ctm.json'), `${JSON.stringify(cfg, null, 2)}\n`);
  world.runOk(w.repo, ['add', '-A']);
  world.runOk(w.repo, ['commit', '-qm', 'policy: auto-publish']);
  const jobs = [
    world.seedJob(w, { id: 'pub-held-1', branch: `${name}-one`, tip: first }),
    world.seedJob(w, { id: 'pub-held-2', branch: `${name}-two`, tip: second }),
  ];
  for (const job of jobs) queue.updateJob(world.landingDir(w), job.id, { program: { id: PROGRAM, ticketId: TICKET } });
  return w;
}

describe('land status reports publication-held jobs', () => {
  test('--json carries queue.publicationHeld and the text form prints the line', () => {
    const w = worldWithTwoHeldJobs('status');
    const json = world.landSync(w, w.repo, ['status', '--json']);
    assert.equal(json.status, 0, `stderr=${json.stderr}`);
    const payload = world.payloadOf(json);
    assert.deepEqual(payload.queue.publicationHeld, {
      count: 2, byReason: { publication_hold_unverified: 2 }, ids: ['pub-held-1', 'pub-held-2'],
    });

    const human = world.landSync(w, w.repo, ['status']);
    assert.equal(human.status, 0, `stderr=${human.stderr}`);
    assert.match(human.stdout, /publication-held: 2 \(unverified: 2, held: 0\) — pub-held-1, pub-held-2/);
  });
});

describe('the runner empty draw names the hold', () => {
  test('`land run --once` prints `nothing runnable: …` instead of `queue is empty`', () => {
    const w = worldWithTwoHeldJobs('run');
    const run = world.landSync(w, w.repo, ['run', '--once']);
    assert.equal(run.status, 0, `stderr=${run.stderr}`);
    assert.match(run.stderr, /nothing runnable: 2 job\(s\) wait on a publication hold \(publication_hold_unverified: 2\)/);
    assert.doesNotMatch(run.stderr, /queue is empty/);
    // The jobs are untouched: a publication-held job is never written.
    for (const id of ['pub-held-1', 'pub-held-2']) assert.equal(world.jobById(w, id).state, 'queued');
  });

  test('an empty queue still says `queue is empty` (the line is additive)', () => {
    const w = world.mkWorld();
    const run = world.landSync(w, w.repo, ['run', '--once']);
    assert.equal(run.status, 0, `stderr=${run.stderr}`);
    assert.match(run.stderr, /queue is empty/);
  });
});

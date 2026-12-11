'use strict';

// The 30 s maintenance loop used to pass `workTree: true` on every tick,
// which skips lib/review-repo-registry.js's spawn-free status_key gate and always runs a git
// status child. lib/worktree-sweep-policy.js decides per folder when that scan is really needed:
// first sight, after activity, or the backstop. These tests drive the policy with an injected
// `now` so no timer is involved.

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createWorkTreeSweepPolicy,
  MAX_TRACKED_PROJECTS,
  DEFAULT_BACKSTOP_MS,
} = require('../lib/worktree-sweep-policy');

const TICK_MS = 30_000;
const BACKSTOP_MS = 300_000;

// A clock the test advances by hand; the policy never reads the real clock when `now` is injected.
function harness({ backstopMs = BACKSTOP_MS } = {}) {
  let clock = 1_000_000;
  const policy = createWorkTreeSweepPolicy({ now: () => clock, backstopMs });
  return { policy, advance: (ms) => { clock += ms; }, at: () => clock };
}

test('one project scans on first sight, then not again until the backstop', () => {
  const { policy, advance } = harness();
  const seen = [];
  for (let tick = 1; tick <= 10; tick += 1) {
    if (tick > 1) advance(TICK_MS);
    seen.push(policy.shouldScanWorkTree('/wt/a'));
  }
  assert.deepEqual(seen, [true, false, false, false, false, false, false, false, false, false],
    'ticks 1..10 at +0,30,...,270 s: only the first scans');

  advance(TICK_MS); // tick 11 at +300 s
  assert.equal(policy.shouldScanWorkTree('/wt/a'), true, 'the 300 s backstop forces one more scan');

  advance(TICK_MS); // tick 12
  assert.equal(policy.shouldScanWorkTree('/wt/a'), false, 'and it skips again right after');
});

test('noted activity forces exactly the next scan', () => {
  const { policy, advance } = harness();
  assert.equal(policy.shouldScanWorkTree('/wt/a'), true, 'first sight scans');
  advance(TICK_MS);
  assert.equal(policy.shouldScanWorkTree('/wt/a'), false, 'quiet tick skips');

  policy.noteActivity('/wt/a');
  advance(TICK_MS);
  assert.equal(policy.shouldScanWorkTree('/wt/a'), true, 'activity forces the next scan');
  advance(TICK_MS);
  assert.equal(policy.shouldScanWorkTree('/wt/a'), false, 'and only that one');
});

test('projects are independent; falsy projects never scan; the map is bounded', () => {
  const { policy } = harness();
  assert.equal(policy.shouldScanWorkTree('/wt/a'), true);
  assert.equal(policy.shouldScanWorkTree('/wt/b'), true, 'b is independent of a');
  assert.equal(policy.shouldScanWorkTree('/wt/a'), false);
  assert.equal(policy.shouldScanWorkTree('/wt/b'), false);

  for (const falsy of [undefined, null, '', 0]) {
    assert.equal(policy.shouldScanWorkTree(falsy), false, `falsy project ${JSON.stringify(falsy)}`);
  }

  // 600 distinct folders, all at the same instant, on a fresh policy (so these are the only keys):
  // the map caps at MAX_TRACKED_PROJECTS, so 600 - 512 = 88 oldest are evicted and read as
  // "never scanned" while the newest 512 stay tracked.
  const bound = createWorkTreeSweepPolicy({ now: () => 1_000_000, backstopMs: BACKSTOP_MS });
  const distinct = 600;
  const evicted = distinct - MAX_TRACKED_PROJECTS;
  for (let i = 0; i < distinct; i += 1) {
    assert.equal(bound.shouldScanWorkTree(`/wt/p${i}`), true, `first sight p${i}`);
  }
  assert.equal(bound.shouldScanWorkTree(`/wt/p${distinct - 1}`), false, 'newest folder still tracked');
  assert.equal(bound.shouldScanWorkTree(`/wt/p${evicted}`), false,
    `folder #${evicted} is the oldest retained key`);
  assert.equal(bound.shouldScanWorkTree(`/wt/p${evicted - 1}`), true,
    `folder #${evicted - 1} was evicted (proves the ${MAX_TRACKED_PROJECTS}-key cap)`);
});

test('stats() counts add up over truthy-project calls', () => {
  const { policy, advance } = harness();
  assert.deepEqual(policy.stats(), { scans: 0, skips: 0, noted: 0 });

  assert.equal(policy.shouldScanWorkTree('/wt/a'), true); // scan
  advance(TICK_MS);
  assert.equal(policy.shouldScanWorkTree('/wt/a'), false); // skip
  assert.equal(policy.shouldScanWorkTree('/wt/b'), true); // scan
  policy.noteActivity('/wt/b');
  policy.noteActivity(undefined); // ignored
  policy.noteActivity(''); // ignored
  assert.equal(policy.shouldScanWorkTree('/wt/b'), true); // scan (noted)
  assert.equal(policy.shouldScanWorkTree(null), false); // falsy: neither counter moves

  const stats = policy.stats();
  assert.equal(stats.scans, 3);
  assert.equal(stats.skips, 1);
  assert.equal(stats.scans + stats.skips, 4, 'scans + skips == truthy-project calls');
  assert.equal(stats.noted, 1, 'only the one non-empty string counted');
});

test('defaults: no options -> the same policy shape with a 300 s backstop', () => {
  assert.equal(DEFAULT_BACKSTOP_MS, 300_000);
  let clock = 5_000_000;
  const policy = createWorkTreeSweepPolicy({ now: () => clock });
  assert.equal(policy.shouldScanWorkTree('/wt/default'), true);
  clock += DEFAULT_BACKSTOP_MS - 1;
  assert.equal(policy.shouldScanWorkTree('/wt/default'), false, 'just inside the backstop');
  clock += 1;
  assert.equal(policy.shouldScanWorkTree('/wt/default'), true, 'the backstop boundary scans');
});

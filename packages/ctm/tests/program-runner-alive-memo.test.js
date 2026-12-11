'use strict';

// lib/program/lane-evidence-readers.js#createReadRunnerAlive memoises the `runnerSummary` answer
// per RESOLVED landing root for at most RUNNER_ALIVE_MEMO_MS (5 s). One watchdog tick (60 s,
// lib/program/watchdog.js:28) asks the reader once per lane, and every lane in one repository resolves
// to the SAME landing root — so before this memo the tick read the same lease file and probed the same
// pid N times (each probe a synchronous `ps` fork on the CTM main thread).
//
// 20 reads of one root inside the window call runnerSummary once; past the window the next call
//        re-reads; two different roots are read independently.
// A throwing read answers null and is NOT cached; the existing true/false/null answers are
//        unchanged.
//
// Every reader and the clock are injected, so nothing here touches a lease file, a pid or a repository.
//
// Tier: unit.
//
// @test-inputs: ../lib/program/lane-evidence-readers.js

const assert = require('node:assert/strict');
const test = require('node:test');

const { createReadRunnerAlive, RUNNER_ALIVE_MEMO_MS } = require('../lib/program/lane-evidence-readers');

function fakeClock(t = 0) {
  const clock = { t };
  clock.nowMs = () => clock.t;
  return clock;
}

/** A runnerSummary that records every root it was asked about, so "the read happened" is assertable. */
function countingRunner(summaryFor) {
  const calls = [];
  return {
    calls,
    runnerSummary: (root) => {
      calls.push(root);
      return summaryFor === undefined ? undefined : summaryFor(root);
    },
  };
}

test('20 reads of one root inside the window read once; past the window the next read is fresh', () => {
  const clock = fakeClock(1_000_000);
  const reader = countingRunner(() => ({ alive: true }));
  const readRunnerAlive = createReadRunnerAlive({
    runnerSummary: reader.runnerSummary,
    landingRoot: (repoRoot) => `root:${repoRoot}`,
    nowMs: clock.nowMs,
  });

  for (let i = 0; i < 20; i += 1) {
    assert.equal(readRunnerAlive({ repoRoot: '/repo-a' }), true, `call ${i + 1} answers true`);
  }
  assert.equal(reader.calls.length, 1, '20 calls inside the 5 s window are one read');
  assert.deepEqual(reader.calls, ['root:/repo-a'], 'and it read the lane\'s own resolved landing root');

  clock.t += RUNNER_ALIVE_MEMO_MS + 1;
  assert.equal(readRunnerAlive({ repoRoot: '/repo-a' }), true);
  assert.equal(reader.calls.length, 2, 'past the window the next call re-reads');
});

test('two different roots are read independently', () => {
  const clock = fakeClock(0);
  const reader = countingRunner((root) => ({ alive: root === 'root:/repo-a' }));
  const readRunnerAlive = createReadRunnerAlive({
    runnerSummary: reader.runnerSummary,
    landingRoot: (repoRoot) => `root:${repoRoot}`,
    nowMs: clock.nowMs,
  });

  assert.equal(readRunnerAlive({ repoRoot: '/repo-a' }), true);
  assert.equal(readRunnerAlive({ repoRoot: '/repo-b' }), false, 'its own answer, not /repo-a\'s');
  assert.equal(readRunnerAlive({ repoRoot: '/repo-a' }), true);
  assert.equal(reader.calls.length, 2, 'one read per root, the memo keyed by the resolved root');
  assert.deepEqual(reader.calls, ['root:/repo-a', 'root:/repo-b']);
});

test('boundary: the window is inclusive at RUNNER_ALIVE_MEMO_MS and expired one millisecond later', () => {
  const clock = fakeClock(500);
  const reader = countingRunner(() => ({ alive: false }));
  const readRunnerAlive = createReadRunnerAlive({
    runnerSummary: reader.runnerSummary,
    landingRoot: () => '/r',
    nowMs: clock.nowMs,
  });

  assert.equal(readRunnerAlive({ repoRoot: '/x' }), false);
  clock.t += RUNNER_ALIVE_MEMO_MS;
  assert.equal(readRunnerAlive({ repoRoot: '/x' }), false);
  assert.equal(reader.calls.length, 1, 'at exactly the window the cached answer is still used');

  clock.t += 1;
  assert.equal(readRunnerAlive({ repoRoot: '/x' }), false);
  assert.equal(reader.calls.length, 2, 'one millisecond past the window is a fresh read');
});

test('the 20 lanes of one repository in one tick share one read, and the next tick re-reads', () => {
  const clock = fakeClock(0);
  const reader = countingRunner(() => ({ alive: true }));
  const readRunnerAlive = createReadRunnerAlive({
    runnerSummary: reader.runnerSummary,
    landingRoot: () => '/repo/.git/landing',
    nowMs: clock.nowMs,
  });
  const lanes = Array.from({ length: 20 }, (_, i) => ({ repoRoot: '/repo', ticketId: `t-${i}` }));

  for (const lane of lanes) assert.equal(readRunnerAlive(lane), true);
  assert.equal(reader.calls.length, 1, 'the whole tick is one lease read');

  clock.t += 60_000; // the next watchdog tick (WATCHDOG.tickMs)
  for (const lane of lanes) assert.equal(readRunnerAlive(lane), true);
  assert.equal(reader.calls.length, 2, 'the next tick, 60 s later, re-reads');
});

test('a throwing runnerSummary is null and never cached; the true/false/null answers are unchanged', () => {
  const clock = fakeClock(0);
  let throws = 0;
  const throwing = createReadRunnerAlive({
    runnerSummary: () => { throws += 1; throw new Error('queue unreadable'); },
    landingRoot: () => '/r',
    nowMs: clock.nowMs,
  });
  assert.equal(throwing({ repoRoot: '/x' }), null);
  assert.equal(throwing({ repoRoot: '/x' }), null);
  assert.equal(throws, 2, 'a throw is not a read — every call re-attempts');

  const cases = [
    [{ alive: true }, true],
    [{ alive: false }, false],
    [null, null], // no lease record at all
    [undefined, null], // a reader that answered nothing
    [{ alive: 'yes' }, null], // a non-boolean verdict is "did not answer"
    [{}, null], // a summary with no `alive`
  ];
  for (const [summary, expected] of cases) {
    const reader = countingRunner(() => summary);
    const read = createReadRunnerAlive({ runnerSummary: reader.runnerSummary, landingRoot: () => '/r', nowMs: clock.nowMs });
    assert.equal(read({ repoRoot: '/r' }), expected, `summary ${JSON.stringify(summary)}`);
  }
});

test('a null record (no lease) IS cached — a successful read is one read whichever it answered', () => {
  const clock = fakeClock(0);
  const reader = countingRunner(() => null);
  const read = createReadRunnerAlive({
    runnerSummary: reader.runnerSummary,
    landingRoot: () => '/r',
    nowMs: clock.nowMs,
  });
  assert.equal(read({ repoRoot: '/r' }), null);
  assert.equal(read({ repoRoot: '/r' }), null);
  assert.equal(reader.calls.length, 1, 'the null "nobody has claimed the repo" answer is cached too');
});

test('a throwing landingRoot is null and re-attempted (never cached)', () => {
  const clock = fakeClock(0);
  let calls = 0;
  const read = createReadRunnerAlive({
    landingRoot: () => { calls += 1; throw new Error('not a checkout'); },
    runnerSummary: () => ({ alive: true }),
    nowMs: clock.nowMs,
  });
  assert.equal(read({ repoRoot: '/r' }), null);
  assert.equal(read({ repoRoot: '/r' }), null);
  assert.equal(calls, 2, 'the resolver is re-attempted every call');
});

test('no repoRoot is null and never consults either reader', () => {
  let calls = 0;
  const read = createReadRunnerAlive({
    runnerSummary: () => { calls += 1; return { alive: true }; },
    landingRoot: () => { calls += 1; return '/r'; },
    nowMs: () => 0,
  });
  assert.equal(read({}), null);
  assert.equal(read(null), null);
  assert.equal(read(undefined), null);
  assert.equal(calls, 0, 'no queue to read: no fact');
});

test('the memo drops entries past the window (a filled map never serves a stale root)', () => {
  const clock = fakeClock(0);
  const reader = countingRunner(() => ({ alive: true }));
  const read = createReadRunnerAlive({
    runnerSummary: reader.runnerSummary,
    landingRoot: (repoRoot) => repoRoot,
    nowMs: clock.nowMs,
  });

  for (let i = 0; i < 25; i += 1) read({ repoRoot: `/repo-${i}` });
  assert.equal(reader.calls.length, 25, 'each distinct root reads once');

  clock.t += RUNNER_ALIVE_MEMO_MS + 1;
  for (let i = 0; i < 25; i += 1) read({ repoRoot: `/repo-${i}` });
  assert.equal(reader.calls.length, 50, 'every root is re-read once the window has passed');
});

test('nowMs defaults to Date.now — two calls in the same instant still share one read', () => {
  const reader = countingRunner(() => ({ alive: true }));
  const read = createReadRunnerAlive({ runnerSummary: reader.runnerSummary, landingRoot: () => '/r' });
  assert.equal(read({ repoRoot: '/r' }), true);
  assert.equal(read({ repoRoot: '/r' }), true);
  assert.equal(reader.calls.length, 1);
});

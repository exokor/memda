'use strict';

// the pure
// classifier behind host_samples.cpuByCategory. Everything here is sync and host-free — the module
// launches nothing, so this file needs no fixture, no handle and no clock.
//
//   parsePsTime for `0:01.50`, `12:34.00`, `01:02:03`, `2-03:04:05`.
//   classification over a synthetic row set covering EVERY category and the inheritance
//               rule (own command first; otherwise the nearest matched ancestor; under this CTM → ctmChildren).
//   two snapshots 600 s apart — sum(cpuByCategory) × intervalMs == the total
//               per-pid deltas, within per-category rounding.
const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  PRECEDENCE, PS_ARGS, PS_TIMEOUT_MS, parsePsTime, parsePsOutput, classifyProcesses,
  snapshotCpuMap, cpuByCategoryDelta,
} = require('../lib/host-cpu-categories');

const SELF_PID = 999;
const INTERVAL_MS = 600_000; // 600 s / 10 min, the window measured over

/** A row set that exercises every category in PRECEDENCE. */
function syntheticRows() {
  return [
    // ctmPrimary — the sampler itself.
    { pid: 999, ppid: 1, cpuMs: 0, command: 'node /Users/example-x/ctm-app/server.js' },
    // ctmDev — a CTM server process that is NOT selfPid.
    { pid: 100, ppid: 1, cpuMs: 0, command: 'node /Users/example-x/ctm-app/server.js --port 3500' },
    // ctmChildren — an unmatched child of this CTM (e.g. the radar's git).
    { pid: 300, ppid: 999, cpuMs: 0, command: '/usr/bin/git status --porcelain' },
    // agentCli — a claude CLI spawned by this CTM keeps its own category.
    { pid: 502, ppid: 999, cpuMs: 0, command: 'claude' },
    // tests — a test runner with an unrelated parent.
    { pid: 400, ppid: 1, cpuMs: 0, command: 'node /Users/example-x/bin/run-test-suite.js tests/bar.test.js' },
    // tests — the commit gate itself.
    { pid: 401, ppid: 1, cpuMs: 0, command: '/bin/bash tools/test-gate.sh --commit' },
    // tests — the bare node test runner (no runner file; the flag alone).
    { pid: 402, ppid: 1, cpuMs: 0, command: 'node --test tests/baz.test.js' },
    // CTM and its test launcher rewrite process.title, so ps shows the title and NOT the argv —
    // 'ctm-test …' is a local test run, 'Coding Task Manager …' is a (non-self) CTM instance.
    { pid: 403, ppid: 1, cpuMs: 0, command: 'ctm-test tests/host-cpu-categories.test.js' },
    { pid: 110, ppid: 1, cpuMs: 0, command: 'Coding Task Manager dev-4689' },
    { pid: 111, ppid: 1, cpuMs: 0, command: 'Coding Task Manager badge-test' },
    { pid: 112, ppid: 1, cpuMs: 0, command: 'Coding Task Manager' },
    { pid: 113, ppid: 1, cpuMs: 0, command: 'ctm-dev-4700' },
    // agentCli — the CLI binary...
    { pid: 500, ppid: 1, cpuMs: 0, command: 'codex exec --full-auto' },
    // ...and one of its descendants (an ordinary tool process).
    { pid: 501, ppid: 500, cpuMs: 0, command: '/usr/local/bin/rg --files' },
    // agentCli — NOT ctmDev, even though its ARGS mention server.js: matching is on the executable
    // token, and this is the shape a snapshot shows.
    { pid: 503, ppid: 1, cpuMs: 0, command: 'claude -p --allowedTools Read Bash Edit(//Users/example-x/ctm-app/server.js) hello' },
    // chrome — the app binary and one of its helpers.
    { pid: 600, ppid: 1, cpuMs: 0, command: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
    { pid: 601, ppid: 600, cpuMs: 0, command: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome Helper (Renderer)' },
    // windowServer
    { pid: 700, ppid: 1, cpuMs: 0, command: '/System/Library/PrivateFrameworks/SkyLight.framework/Versions/A/Resources/WindowServer' },
    // security
    { pid: 800, ppid: 1, cpuMs: 0, command: '/Library/Application Support/PaloAltoNetworks/Traps/cortex-xdr' },
    // other — a plain daemon.
    { pid: 900, ppid: 1, cpuMs: 0, command: '/usr/sbin/mDNSResponder' },
    // other — a node script under a `.claude/worktrees/...` path: must NOT be read as an agent CLI
    // (the matcher looks at the executable's basename, not the whole path).
    { pid: 950, ppid: 1, cpuMs: 0, command: 'node /Users/example-alice/ws/project/.claude/worktrees/hub-cpu/scripts/thing.js' },
  ];
}

describe('host-cpu-categories: parsePsTime', () => {
  test('the four documented shapes', () => {
    assert.strictEqual(parsePsTime('0:01.50'), 1500);
    assert.strictEqual(parsePsTime('12:34.00'), 754_000);
    assert.strictEqual(parsePsTime('01:02:03'), 3_723_000);
    assert.strictEqual(parsePsTime('2-03:04:05'), 183_845_000);
  });

  test('whole seconds, no fraction, and a fraction without an hours field', () => {
    assert.strictEqual(parsePsTime('0:00'), 0);
    assert.strictEqual(parsePsTime('1:00'), 60_000);
    assert.strictEqual(parsePsTime('10:00:00'), 36_000_000);
    assert.strictEqual(parsePsTime('0:00.99'), 990);
    assert.strictEqual(parsePsTime('1-00:00:00'), 86_400_000);
  });

  test('garbage is null, never a fabricated number', () => {
    for (const bad of ['', '   ', 'garbage', '1:2:3:4', '::', '1:', 'a:b', '1:2:3.4.5', null, undefined, 0]) {
      assert.strictEqual(parsePsTime(bad), null, `parsePsTime(${JSON.stringify(bad)})`);
    }
  });
});

describe('host-cpu-categories: parsePsOutput', () => {
  test('four columns, command may contain spaces; a malformed line is skipped', () => {
    const stdout = [
      '    1     0   0:02.00 /sbin/launchd',
      '  123     1   1:23.45 /usr/bin/foo --bar "baz qux"',
      'not a ps line',
      '  456     1   garbage /usr/bin/nope',
      '',
      '  789     1   2-03:04:05 /usr/bin/slow --x',
      '    .', // a torn line
    ].join('\n');
    assert.deepStrictEqual(parsePsOutput(stdout), [
      { pid: 1, ppid: 0, cpuMs: 2000, command: '/sbin/launchd' },
      { pid: 123, ppid: 1, cpuMs: 83_450, command: '/usr/bin/foo --bar "baz qux"' },
      { pid: 789, ppid: 1, cpuMs: 183_845_000, command: '/usr/bin/slow --x' },
    ]);
    assert.deepStrictEqual(parsePsOutput(null), []);
    assert.deepStrictEqual(parsePsOutput(''), []);
  });
});

describe('host-cpu-categories: classification', () => {
  test('every category in the precedence table is covered, and the table is the documented order', () => {
    assert.deepStrictEqual(PRECEDENCE, [
      'ctmPrimary', 'ctmChildren', 'tests', 'ctmDev', 'agentCli', 'chrome', 'windowServer', 'security', 'other',
    ]);
    const rows = syntheticRows();
    const categories = classifyProcesses(rows, { selfPid: SELF_PID });
    const expected = new Map([
      [999, 'ctmPrimary'],
      [100, 'ctmDev'],
      [300, 'ctmChildren'],
      [502, 'agentCli'],
      [400, 'tests'],
      [401, 'tests'],
      [402, 'tests'],
      [403, 'tests'],
      [110, 'ctmDev'],
      [111, 'ctmDev'],
      [112, 'ctmDev'],
      [113, 'ctmDev'],
      [500, 'agentCli'],
      [501, 'agentCli'],
      [503, 'agentCli'],
      [600, 'chrome'],
      [601, 'chrome'],
      [700, 'windowServer'],
      [800, 'security'],
      [900, 'other'],
      [950, 'other'],
    ]);
    for (const [pid, category] of expected) {
      assert.strictEqual(categories.get(pid), category, `pid ${pid}`);
    }
    assert.strictEqual(categories.size, rows.length, 'every row classified exactly once');
    // Every category of the table is exercised by the fixture.
    assert.deepStrictEqual(new Set(categories.values()), new Set(PRECEDENCE));
  });

  test('own command first, otherwise the nearest matched ancestor', () => {
    const rows = [
      // A chrome renderer launched under this CTM keeps chrome (own match).
      { pid: 10, ppid: SELF_PID, cpuMs: 0, command: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome Helper (Renderer)' },
      // A plain tool under a test runner → tests (nearest matched ancestor).
      { pid: 11, ppid: 400, cpuMs: 0, command: '/usr/local/bin/rg --files' },
      // A dev CTM instance under a test runner → ctmDev (own match).
      { pid: 12, ppid: 400, cpuMs: 0, command: 'node /Users/example-x/ctm-app/server.js --port 3600' },
      // A test run launched by this CTM → tests (own match), and its unmatched child → tests (nearest).
      { pid: 14, ppid: SELF_PID, cpuMs: 0, command: 'node bin/run-test-suite.js tests/y.test.js' },
      { pid: 15, ppid: 14, cpuMs: 0, command: '/usr/bin/git rev-parse HEAD' },
      // A claude CLI under this CTM → agentCli; its unmatched tool child → agentCli, not ctmChildren.
      { pid: 16, ppid: SELF_PID, cpuMs: 0, command: 'claude' },
      { pid: 17, ppid: 16, cpuMs: 0, command: '/bin/zsh -c ls' },
      // An unmatched child of this CTM → ctmChildren.
      { pid: 18, ppid: SELF_PID, cpuMs: 0, command: '/usr/bin/git status' },
      // …and the parents the walk depends on.
      { pid: SELF_PID, ppid: 1, cpuMs: 0, command: 'node /Users/example-x/ctm-app/server.js' },
      { pid: 400, ppid: 1, cpuMs: 0, command: 'node bin/run-test-suite.js tests/x.test.js' },
    ];
    const categories = classifyProcesses(rows, { selfPid: SELF_PID });
    assert.strictEqual(categories.get(10), 'chrome');
    assert.strictEqual(categories.get(11), 'tests');
    assert.strictEqual(categories.get(12), 'ctmDev');
    assert.strictEqual(categories.get(14), 'tests');
    assert.strictEqual(categories.get(15), 'tests');
    assert.strictEqual(categories.get(16), 'agentCli');
    assert.strictEqual(categories.get(17), 'agentCli');
    assert.strictEqual(categories.get(18), 'ctmChildren');
  });

  test('an ancestry cycle or a missing parent terminates instead of hanging', () => {
    const rows = [
      { pid: 5, ppid: 6, cpuMs: 0, command: '/usr/bin/a' },
      { pid: 6, ppid: 5, cpuMs: 0, command: '/usr/bin/b' },
      { pid: 7, ppid: 4242, cpuMs: 0, command: '/usr/bin/c' }, // parent not in the snapshot
    ];
    const categories = classifyProcesses(rows, { selfPid: SELF_PID });
    assert.deepStrictEqual([categories.get(5), categories.get(6), categories.get(7)], ['other', 'other', 'other']);
  });
});

describe('host-cpu-categories: delta (unit form)', () => {
  test('sum(cpuByCategory) × intervalMs equals the total per-pid deltas, within rounding', () => {
    const rowsNow = [
      { pid: 999, ppid: 1, cpuMs: 400_000, command: 'node /Users/example-x/ctm-app/server.js' }, // self
      { pid: 100, ppid: 1, cpuMs: 318_000, command: 'node /Users/example-x/ctm-app/server.js --port 3500' },
      { pid: 300, ppid: 999, cpuMs: 474_000, command: '/usr/bin/git status --porcelain' },
      { pid: 400, ppid: 1, cpuMs: 160_000, command: 'node bin/run-test-suite.js tests/bar.test.js' },
      { pid: 500, ppid: 1, cpuMs: 156_000, command: 'claude' },
      { pid: 600, ppid: 1, cpuMs: 1_038_000, command: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
      { pid: 700, ppid: 1, cpuMs: 258_000, command: 'WindowServer' },
      { pid: 800, ppid: 1, cpuMs: 168_000, command: 'santad' },
      { pid: 900, ppid: 1, cpuMs: 708_000, command: '/usr/sbin/mDNSResponder' },
    ];
    const perPidDeltaMs = new Map([
      [999, 300_000], [100, 200_000], [300, 400_000], [400, 100_000], [500, 100_000],
      [600, 900_000], [700, 150_000], [800, 100_000], [900, 500_000],
    ]);
    const prevMap = new Map([...perPidDeltaMs.keys()].map((pid) => {
      const row = rowsNow.find((candidate) => candidate.pid === pid);
      return [pid, row.cpuMs - perPidDeltaMs.get(pid)];
    }));
    const totalDeltaMs = [...perPidDeltaMs.values()].reduce((sum, value) => sum + value, 0);

    const out = cpuByCategoryDelta(prevMap, rowsNow, INTERVAL_MS, { selfPid: 999 });
    const sumCores = Object.values(out).reduce((sum, value) => sum + value, 0);
    // Rounding is 2 decimals per category, so the bound is 0.005 core × intervalMs per emitted category.
    const roundingBound = 0.005 * INTERVAL_MS * Object.keys(out).length + 1;
    assert.ok(
      Math.abs(sumCores * INTERVAL_MS - totalDeltaMs) <= roundingBound,
      `sum ${sumCores * INTERVAL_MS} vs total ${totalDeltaMs} (bound ${roundingBound})`,
    );
    // …and the per-category split is what the window's samples map to.
    assert.deepStrictEqual(out, {
      ctmPrimary: 0.5,
      ctmChildren: 0.67,
      tests: 0.17,
      ctmDev: 0.33,
      agentCli: 0.17,
      chrome: 1.5,
      windowServer: 0.25,
      security: 0.17,
      other: 0.83,
    });
    assert.strictEqual(Math.round(sumCores * 100) / 100, 4.59);
  });

  test('a new pid counts its full cumulative time; an exited pid simply disappears', () => {
    const prevMap = new Map([[1, 1000], [2, 500_000]]);
    const rows = [
      { pid: 1, ppid: 0, cpuMs: 4000, command: '/usr/bin/a' },   // existing → +3000 ms
      // pid 2 exited → its last interval is lost (documented), never misattributed
      { pid: 3, ppid: 1, cpuMs: 60_000, command: '/usr/bin/c' }, // new → full 60_000 ms
    ];
    const out = cpuByCategoryDelta(prevMap, rows, INTERVAL_MS, { selfPid: 999 });
    // Both are `other`; (3000 + 60000) / 600000 = 0.105 → 0.11 (2 decimals).
    assert.deepStrictEqual(out, { other: 0.11 });
  });

  test('a null/garbage prevMap is the first snapshot: every pid counts from zero', () => {
    const rows = [
      { pid: 1, ppid: 0, cpuMs: 120_000, command: 'santad' },
    ];
    assert.deepStrictEqual(cpuByCategoryDelta(null, rows, INTERVAL_MS, { selfPid: 999 }), { security: 0.2 });
    assert.deepStrictEqual(cpuByCategoryDelta(undefined, rows, INTERVAL_MS, { selfPid: 999 }), { security: 0.2 });
  });

  test('a non-positive/missing interval is an empty object, not a divide-by-zero', () => {
    const rows = [{ pid: 1, ppid: 0, cpuMs: 1000, command: '/usr/bin/a' }];
    for (const interval of [0, -1, null, undefined, NaN, 'x']) {
      assert.deepStrictEqual(cpuByCategoryDelta(new Map(), rows, interval, { selfPid: 1 }), {});
    }
  });

  test('a pid that consumed less than its previous value contributes 0, never a negative', () => {
    // pid reuse across the interval: `ps -o time` restarts at 0 for the new process behind the pid.
    const prevMap = new Map([[77, 90_000]]);
    const rows = [{ pid: 77, ppid: 0, cpuMs: 3000, command: '/usr/bin/reused' }];
    assert.deepStrictEqual(cpuByCategoryDelta(prevMap, rows, INTERVAL_MS, { selfPid: 999 }), {});
  });

  test('snapshotCpuMap keeps the last cumulative value per pid and drops malformed rows', () => {
    const map = snapshotCpuMap([
      { pid: 1, cpuMs: 1000 },
      { pid: 2, cpuMs: 2000 },
      { pid: 2, cpuMs: 2500 },
      { pid: 'x', cpuMs: 5 },
      null,
      { pid: 3 },
    ]);
    assert.deepStrictEqual([...map.entries()], [[1, 1000], [2, 2500]]);
  });
});

describe('host-cpu-categories: launch contract', () => {
  test('the ps argv/timeout are exported and frozen (one launch site owns them)', () => {
    assert.deepStrictEqual(PS_ARGS, ['-axo', 'pid=,ppid=,time=,command=']);
    assert.ok(Object.isFrozen(PS_ARGS));
    assert.strictEqual(PS_TIMEOUT_MS, 5000);
  });
});

describe('host-cpu-categories: _unattributed remainder', () => {
  const { withUnattributed } = require('../lib/host-cpu-categories');
  test('busy cores minus the categorised sum, never negative, null passes through', () => {
    assert.deepStrictEqual(withUnattributed({ chrome: 1.5, other: 0.5 }, 50, 8), { chrome: 1.5, other: 0.5, _unattributed: 2 });
    assert.deepStrictEqual(withUnattributed({ chrome: 3 }, 25, 8), { chrome: 3, _unattributed: 0 });
    assert.strictEqual(withUnattributed(null, 50, 8), null);
    assert.deepStrictEqual(withUnattributed({ chrome: 1 }, null, 8), { chrome: 1 });
  });
});


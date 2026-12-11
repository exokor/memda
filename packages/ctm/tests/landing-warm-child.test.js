'use strict';
// Acceptance (the incident: the live landing runner wedged for a long time and
// then died of a V8 heap OOM, every inspector sample inside `warm.sweepOnce -> plan -> cacheGraphFor`):
// the warm sweep runs in a CHILD process, and the runner's event loop stays free while it does.
//
// Every case drives `lib/landing/warm-child.js` against a FAKE child script written to a temp dir and
// handed in through `deps.childScript`, so the assertions are about the runner side — is the loop free,
// does an abort end the child, how many children one coalesced burst starts — and never about warm
// planning itself (that is `tests/landing-warm.test.js`). `deps.env` is the flag seam, so no case
// touches `process.env` and nothing here requires `child_process` or calls `spawn` (the file stays
// in the unit tier: `tools/tier-placement-lint.js`).

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const warmChild = require('../lib/landing/warm-child');
const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');

const tmpdirs = [];
let scriptCount = 0;

after(() => {
  for (const dir of tmpdirs) fs.rmSync(dir, { recursive: true, force: true });
});

// Every temp root is under `os.tmpdir()` — the one shape the hermetic env redirects per child, and the
// one `tools/classify-test-tier.js` reads as unit-safe.
function tmpRoot(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpdirs.push(dir);
  return dir;
}

// A fake child: the real entry takes its payload as JSON on argv[2], and so do these. `body` runs after
// the prologue, which records one line per STARTED child in `<root>/spawns` (the spawn counter every
// coalescing case reads) and prints its own pid.
function fakeChild(body, { reportPid = false } = {}) {
  const dir = tmpRoot('landing-warm-child-script-');
  const file = path.join(dir, `child-${scriptCount += 1}.js`);
  const lines = [
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const args = JSON.parse(process.argv[2]);",
    "fs.appendFileSync(path.join(args.root, 'spawns'), 'x\\n');",
  ];
  if (reportPid) lines.push('process.stdout.write(`${process.pid}\\n`);');
  lines.push(body, '');
  fs.writeFileSync(file, lines.join('\n'));
  return file;
}

function ctxFor(root) {
  return { root, cwd: root };
}

function spawnCount(root) {
  const file = path.join(root, 'spawns');
  if (!fs.existsSync(file)) return 0;
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).length;
}

// ================================================================================================
// THE acceptance test: the child's synchronous pass never holds the runner's loop
// ================================================================================================

describe('a synchronous pass in the child leaves the runner’s event loop free', () => {
  test('a 50 ms interval keeps firing while the child busy-loops for ~1.5 s', async () => {
    // The exact shape of the failure: a long, fully synchronous body (the planner's per-file graph
    // build). In-process this froze the lease heartbeat; in a child it cannot reach this loop at all.
    const child = fakeChild('const until = Date.now() + 1500;\nwhile (Date.now() < until) { /* spin */ }');
    const root = tmpRoot('landing-warm-child-heartbeat-');
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 50);
    try {
      await warmChild.sweepInChild(ctxFor(root), root, {}, { childScript: child, progress: () => {} });
    } finally {
      clearInterval(timer);
    }
    // 10 ticks of a 50 ms interval is ~500 ms of a free loop MID-PASS: a busy child that never yielded
    // to the runner would leave this at zero, and a pass that never ran would leave it there too.
    assert.ok(ticks >= 10, `the runner's 50 ms timer kept firing through the child's blocking pass (ticks=${ticks})`);
  });
});

// ================================================================================================
// The abort reaches the child, and it is gone when the runner leaves
// ================================================================================================

describe('abortWarmChild ends a running pass', () => {
  test('a sleeping child’s pid is gone once warmChildSettled resolves', async () => {
    // The REAL entry answers SIGTERM by aborting its warm run and exiting 0 (`bin/land-warm-sweep.js`);
    // the fake says the same thing, so a cooperative abort is asserted to be silent.
    const child = fakeChild(
      "process.on('SIGTERM', () => process.exit(0));\nsetTimeout(() => {}, 60000); // would outlive the runner",
      { reportPid: true },
    );
    const root = tmpRoot('landing-warm-child-abort-');
    const lines = [];
    const pending = warmChild.sweepInChild(ctxFor(root), root, {}, { childScript: child, progress: (line) => lines.push(line) });
    await waitFor(() => lines.length === 1, { timeoutMs: hangGuardMsFor(__filename), label: 'the child’s pid line' });
    const pid = Number(lines[0].trim());
    assert.ok(Number.isInteger(pid) && pid > 0, `the child reported its pid (${lines[0]})`);
    assert.doesNotThrow(() => process.kill(pid, 0), 'the child is alive before the abort');
    warmChild.abortWarmChild();
    await warmChild.warmChildSettled();
    await pending;
    assert.throws(() => process.kill(pid, 0), /ESRCH/, 'the child is gone after the abort');
    assert.deepEqual(lines, [lines[0]], 'a clean abort is not an unsuccessful pass — it adds no line');
  });

  test('an abort also drops a coalesced follow-up: no fresh child starts as the runner leaves', async () => {
    const child = fakeChild(
      "process.on('SIGTERM', () => process.exit(0));\nsetTimeout(() => {}, 60000);",
      { reportPid: true },
    );
    const root = tmpRoot('landing-warm-child-abort-pending-');
    const lines = [];
    const deps = { childScript: child, progress: (line) => lines.push(line) };
    const first = warmChild.sweepInChild(ctxFor(root), root, {}, deps);
    await waitFor(() => lines.length === 1, { timeoutMs: hangGuardMsFor(__filename), label: 'the first child’s pid line' });
    await warmChild.sweepInChild(ctxFor(root), root, {}, deps); // coalesced: "run again"
    warmChild.abortWarmChild();
    await warmChild.warmChildSettled();
    await first;
    assert.equal(spawnCount(root), 1, 'the coalesced call died with the aborted pass');
  });
});

// ================================================================================================
// Single flight: a burst during one pass is exactly ONE follow-up pass
// ================================================================================================

describe('a call that arrives mid-pass coalesces', () => {
  test('three calls during one child start exactly two children', async () => {
    const child = fakeChild('setTimeout(() => {}, 300); // long enough for the burst to land mid-pass');
    const root = tmpRoot('landing-warm-child-flight-');
    const deps = { childScript: child, progress: () => {} };
    const first = warmChild.sweepInChild(ctxFor(root), root, {}, deps);
    const second = warmChild.sweepInChild(ctxFor(root), root, {}, deps);
    const third = warmChild.sweepInChild(ctxFor(root), root, {}, deps);
    assert.equal(await second, 0, 'a coalesced call reports nothing of its own');
    assert.equal(await third, 0);
    await first;
    await warmChild.warmChildSettled();
    assert.equal(spawnCount(root), 2, 'one pass, then exactly one follow-up for the newest call — never three');
  });
});

// ================================================================================================
// The flag: LAND_WARM=0 spawns nothing, unset is the default ON
// ================================================================================================

describe('LAND_WARM', () => {
  test('0 starts no child; unset (the default) starts one', async () => {
    const child = fakeChild('');
    const off = tmpRoot('landing-warm-child-off-');
    const offLines = [];
    const offWritten = await warmChild.sweepInChild(ctxFor(off), off, {}, { childScript: child, progress: (line) => offLines.push(line), env: { LAND_WARM: '0' } });
    assert.equal(offWritten, 0);
    assert.deepEqual(offLines, [], 'a disabled pass says nothing');
    assert.equal(spawnCount(off), 0, 'nothing was spawned');
    await warmChild.warmChildSettled();

    const on = tmpRoot('landing-warm-child-on-');
    await warmChild.sweepInChild(ctxFor(on), on, {}, { childScript: child, progress: () => {}, env: {} });
    assert.equal(spawnCount(on), 1, 'the default is ON');
  });
});

// ================================================================================================
// An unsuccessful pass is ONE progress line, never a throw into the runner
// ================================================================================================

describe('an unsuccessful pass is REPORTed once', () => {
  test('a child that exits 3 produces one progress line and no rejection', async () => {
    const child = fakeChild('process.exit(3);');
    const root = tmpRoot('landing-warm-child-exit-');
    const lines = [];
    const written = await warmChild.sweepInChild(ctxFor(root), root, {}, { childScript: child, progress: (line) => lines.push(line) });
    assert.equal(written, 0);
    assert.deepEqual(lines, ['warm child: exited 3'], 'exactly one line, and it names the exit');
  });

  test('a child that cannot start at all is one line too', async () => {
    const root = tmpRoot('landing-warm-child-missing-');
    const lines = [];
    await warmChild.sweepInChild(ctxFor(root), root, {}, { childScript: path.join(root, 'does-not-exist.js'), progress: (line) => lines.push(line) });
    assert.equal(lines.length, 1, `one line for an unusable child (${JSON.stringify(lines)})`);
    assert.match(lines[0], /^warm child: (cannot start|exited)/);
  });
});

// ================================================================================================
// The real cost of a per-file graph: the decider built one test-impact graph PER FILE
// (~800 per job). It now builds ONE graph per (tree, launcher), over all of that launcher's files.
// ================================================================================================

describe('warm decider — one graph per launcher, never one per file', () => {
  test('10 selected files on 2 launchers cost exactly 2 graph builds, each over its launcher\'s files', () => {
    const warm = require('../lib/landing/warm');
    const selected = Array.from({ length: 10 }, (_, i) => (i < 6 ? `proj-a/tests/a${i}.test.js` : `proj-b/tests/b${i}.test.js`));
    const builds = [];
    const stubLib = {};
    const decide = warm.makeDecider('/tree', {
      graphLib: stubLib,
      digestLib: stubLib,
      cacheLib: { lookupDecision: () => ({ value: { verdict: 'PASS' }, reason: 'hit' }) },
      envLib: { tierForFile: () => 'unit', fileTimeoutMsFor: () => 0 },
      launcherFor: (file) => ({ launcher: { id: file.startsWith('proj-b/') ? 'b' : 'a', dir: '' }, file }),
      loadGraph: (dir, files) => { builds.push(files.slice()); return { files }; },
      blobShaMap: () => () => 'sha',
      resourcesFor: () => [],
      descriptorLib: { cacheDescriptorFor: (file) => ({ eligible: true, digest: `d-${file}` }) },
      toolchainIdentity: null,
    }, selected);
    for (const file of selected) assert.equal(decide(file).hit, true, `${file} decided`);
    assert.equal(builds.length, 2, `one build per launcher, not per file: ${JSON.stringify(builds)}`);
    assert.deepEqual(builds.map((list) => list.length).sort(), [4, 6], 'each graph covers all of its launcher\'s selected files');
  });

  test('a file outside the selected list still gets a graph of its own', () => {
    const warm = require('../lib/landing/warm');
    const builds = [];
    const decide = warm.makeDecider('/tree', {
      graphLib: {}, digestLib: {},
      cacheLib: { lookupDecision: () => null },
      envLib: { tierForFile: () => 'unit', fileTimeoutMsFor: () => 0 },
      launcherFor: (file) => ({ launcher: { id: 'ctm', dir: '' }, file }),
      loadGraph: (dir, files) => { builds.push(files.slice()); return {}; },
      blobShaMap: () => () => 'sha',
      resourcesFor: () => [],
      descriptorLib: { cacheDescriptorFor: () => ({ eligible: true, digest: 'd' }) },
    }, ['x.test.js']);
    decide('other.test.js');
    assert.deepEqual(builds, [['other.test.js']]);
  });
});

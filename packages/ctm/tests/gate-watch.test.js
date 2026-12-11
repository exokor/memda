// Unit tests for lib/gate-watch.js — the consumer of the gate run record.
// Everything here runs against temp dirs with an injected clock, an
// injected pid probe and (where call counts matter) an injected fs — no real sleep, no wall clock.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const gw = require('../lib/gate-watch');
const { binDirName } = require('@memda/shared/repo-root');
const { projectDirs } = require('../../../tools/lib-repo-layout');

const SESSION = 'session-abc';
const OTHER_SESSION = 'session-other';
const GIT_COMMIT = 'git commit -m "x"';
const TEST_GATE = 'bash tools/test-gate.sh --commit';
// The repository's OWN entry-script directory, by PROBE (packages/shared/repo-root.js): `bin/` in this
// checkout, `tools/` in the OSS export. GATE_COMMAND_RE is matched against the command TEXT, so a
// fixture that spells the directory itself goes one-sided the moment the regex is exported --
// `bash\s+\S*bin\/test-gate\.sh` exports as `bash\s+\S*tools\/test-gate\.sh`, which the tools
// spelling no longer matches.
const BIN_DIR = binDirName(__dirname);

function tempRoot(prefix = 'ctm-gate-watch-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* expected: best-effort temp cleanup; a leftover dir under os.tmpdir() fails nothing */
  }
}

/** A PostToolUse payload in Claude Code's shape. */
function payload({ command = TEST_GATE, background = true, session = SESSION, tool = 'Bash' } = {}) {
  return JSON.stringify({
    session_id: session,
    hook_event_name: 'PostToolUse',
    tool_name: tool,
    tool_input: { command, run_in_background: background },
    cwd: '/tmp/does-not-matter',
  });
}

/** A fake clock: `sleep` moves time and runs the test's own per-tick hook. */
function clockHarness({ startMs, onTick } = {}) {
  let value = startMs;
  let ticks = 0;
  return {
    now: () => value,
    sleep: async (ms) => {
      ticks += 1;
      value += ms;
      if (onTick) onTick(value);
    },
    ticks: () => ticks,
  };
}

function captureStderr() {
  const original = process.stderr.write;
  let text = '';
  process.stderr.write = (chunk) => { text += String(chunk); return true; };
  return { text: () => text, restore: () => { process.stderr.write = original; } };
}

/** An fs whose calls are counted — the count is ZERO for a non-gate call.
 *  The module's fs contract is the promise API (`fs.promises`), so every method returns one. */
function countingFs() {
  const calls = [];
  const wrap = (name) => async (...args) => { calls.push(name); return fs.promises[name](...args); };
  return {
    calls,
    readdir: wrap('readdir'),
    readFile: wrap('readFile'),
    stat: wrap('stat'),
    lstat: wrap('lstat'),
    open: wrap('open'),
  };
}

/** A real fs that records every successful exclusive create, tagged with the hook that made it. */
function taggingFs(tag, claims) {
  return {
    readdir: (...a) => fs.promises.readdir(...a),
    readFile: (...a) => fs.promises.readFile(...a),
    stat: (...a) => fs.promises.stat(...a),
    lstat: (...a) => fs.promises.lstat(...a),
    open: async (file, flags, ...rest) => {
      const handle = await fs.promises.open(file, flags, ...rest);
      if (flags === 'wx') claims.push({ tag, file });
      return handle;
    },
  };
}

/** Write a run dir with a started.json in the expected shape; returns the run dir. */
function writeRun(root, { runId, ownerSessionId = SESSION, pid = 4242, startedAtMs, gateTmp = '', mode = 'commit' }) {
  const runDir = path.join(root, runId);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'started.json'), JSON.stringify({
    schemaVersion: 1, runId, mode, ownerSessionId, pid, startedAtMs, gateTmp,
  }));
  return runDir;
}

function writeFailing(runDir, { runId, phase, rc, atMs, logPath }) {
  fs.writeFileSync(path.join(runDir, 'failing.json'), JSON.stringify({
    schemaVersion: 1, runId, phase, rc, atMs, logPath,
  }));
}

function writeCompleted(runDir, { runId, exitCode = 1, verdict = 'FAIL', finishedAtMs = 0 }) {
  fs.writeFileSync(path.join(runDir, 'completed.json'), JSON.stringify({
    schemaVersion: 1, runId, exitCode, verdict, reasons: [], finishedAtMs,
  }));
}

// ─── The fast no-op path ────────────────────────────────────────────────────────────────

test('a non-Bash tool call returns 0 and touches no filesystem', async () => {
  const counting = countingFs();
  const code = await gw.main({
    stdinText: payload({ tool: 'Read' }),
    env: { CTM_GATE_WATCH: '1' },
    fsImpl: counting,
    now: () => 0,
    sleep: async () => {},
    root: '/nonexistent-run-root',
  });
  assert.strictEqual(code, 0);
  assert.deepStrictEqual(counting.calls, [], 'no fs read of the run root');
});

test('a foreground Bash call returns 0 and touches no filesystem', async () => {
  const counting = countingFs();
  const code = await gw.main({
    stdinText: payload({ background: false }),
    env: { CTM_GATE_WATCH: '1' },
    fsImpl: counting,
    now: () => 0,
    sleep: async () => {},
    root: '/nonexistent-run-root',
  });
  assert.strictEqual(code, 0);
  assert.deepStrictEqual(counting.calls, []);
});

test('a background Bash call that is not a gate returns 0 and touches no filesystem', async () => {
  for (const command of ['npm test', 'git status', 'git log --oneline', 'bash tools/box-gate.sh status', 'node tools/bounded.js -- bash bin/other.sh', '']) {
    const counting = countingFs();
    const code = await gw.main({
      stdinText: payload({ command }),
      env: { CTM_GATE_WATCH: '1' },
      fsImpl: counting,
      now: () => 0,
      sleep: async () => {},
      root: '/nonexistent-run-root',
    });
    assert.strictEqual(code, 0, command);
    assert.deepStrictEqual(counting.calls, [], command);
  }
});

test('an unparseable payload returns 0 and touches no filesystem', async () => {
  const counting = countingFs();
  const code = await gw.main({
    stdinText: 'not json at all',
    env: { CTM_GATE_WATCH: '1' },
    fsImpl: counting,
    now: () => 0,
    sleep: async () => {},
    root: '/nonexistent-run-root',
  });
  assert.strictEqual(code, 0);
  assert.deepStrictEqual(counting.calls, []);
});

test('the gate command recognizer matches a started gate and not its neighbours', () => {
  const m = (command) => gw.gateCallFromHook({ tool_name: 'Bash', tool_input: { command, run_in_background: true }, session_id: SESSION });
  // The regex is about the command TEXT: it matches on a boundary character before the verb, so
  // a chained `git commit` counts, and `git commit --help` is (deliberately) a gate too.
  for (const command of [
    GIT_COMMIT,
    `cd ${projectDirs().ctm} && git commit -m x`,
    'git commit --help',
    'echo git commit',
    TEST_GATE,
    'bash tools/test-gate.sh --fast',
    'node tools/bounded.js --deadline-ms 5400000 -- bash tools/test-gate.sh --commit',
    'bash tools/box-gate.sh commit',
    // A `\S*` prefix before the script: the directory name is the tree's own, never a literal.
    `bash ../${BIN_DIR}/test-gate.sh --commit > /tmp/gate.log 2>&1`,
  ]) {
    assert.ok(m(command), command);
  }
  for (const command of [
    'git status',
    'git log --oneline',
    'git-commit',
    'echo "git commit"',
    'npm test',
    'npm run test-gate',
    'bash tools/box-gate.sh status',
    'bash tools/box-gate.sh',
    'node bin/test-gate-helper.js',
  ]) {
    assert.strictEqual(m(command), null, command);
  }
  assert.strictEqual(gw.gateCallFromHook({ tool_name: 'Bash', tool_input: { command: GIT_COMMIT } }), null, 'not background');
  assert.strictEqual(gw.gateCallFromHook({ tool_name: 'Bash', tool_input: { command: GIT_COMMIT, run_in_background: 'true' } }), null, 'truthy string is not true');
  assert.strictEqual(gw.gateCallFromHook(null), null);
  assert.strictEqual(gw.gateCallFromHook([]), null);
});

// ─── Attach late, then wake on failing.json with the exact text ───────────────────

test('a run appearing 30 s later is claimed, and failing.json wakes with the exact text', async () => {
  const root = tempRoot();
  const gateTmp = tempRoot('ctm-gate-tmp-');
  const hookStartMs = Date.UTC(2026, 10, 5, 18, 30, 0);
  const runStartedMs = hookStartMs + 30000;
  const failingAtMs = runStartedMs + 7 * 60000 + 12000; // 7 min 12 s after the run started
  const runId = 'a'.repeat(32);
  const runDir = path.join(root, runId);
  const logPath = path.join(gateTmp, 'ctm-lint.log');
  for (const name of ['ctm-lint', 'ctm-unit', 'ctm-changed', 'create-memda-unit']) {
    fs.writeFileSync(path.join(gateTmp, `${name}.log`), '');
  }
  fs.writeFileSync(path.join(gateTmp, 'ctm-lint.rc'), '1\n'); // the failing phase already finished
  const clock = clockHarness({
    startMs: hookStartMs,
    onTick: (t) => {
      if (t >= runStartedMs && !fs.existsSync(runDir)) {
        writeRun(root, { runId, startedAtMs: runStartedMs, gateTmp, pid: 4242 });
      }
      if (t >= runStartedMs + 5000 && fs.existsSync(runDir) && !fs.existsSync(path.join(runDir, 'failing.json'))) {
        writeFailing(runDir, { runId, phase: 'ctm-lint', rc: 1, atMs: failingAtMs, logPath });
      }
    },
  });
  const err = captureStderr();
  let code;
  try {
    code = await gw.main({
      stdinText: payload(),
      env: { CTM_GATE_WATCH: '1' },
      now: clock.now,
      sleep: clock.sleep,
      isPidAlive: () => true,
      root,
    });
  } finally {
    err.restore();
  }
  try {
    assert.strictEqual(code, 2, 'the wake exit code');
    assert.ok(fs.existsSync(path.join(runDir, 'watch.claim')), 'the run was claimed');
    const at = new Date(failingAtMs);
    const pad = (n) => String(n).padStart(2, '0');
    const hhmmss = `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
    assert.strictEqual(err.text(), [
      '[gate-watch] The commit gate you started in the background is already FAILING:',
      `  ctm-lint exited 1 at ${hhmmss} local (7 min after it started).`,
      'Its verdict will be FAIL. It is still running create-memda-unit, ctm-changed, ctm-unit to collect the full failure set.',
      '  ctm-lint is a lint/obligation phase: fix it now and the test lanes keep running (the verdict stays FAIL).',
      `Phase log: ${logPath}   Gate scratch: ${gateTmp}`,
      'Read the failing log now. If you would rather fix first, stop the gate with TaskStop on its task id.',
      '',
    ].join('\n'));
  } finally {
    cleanup(root);
    cleanup(gateTmp);
  }
});

// ─── The wake text names the CLASS of the failed phase ────────────────────────────────────────

test('a G0 lint phase (with an rc the gate recorded early) is named as a lint/obligation phase', () => {
  // The record the gate writes the moment a G0 phase ends FAIL -- a long commit gate can have its
  // lint phases fail at minute ~3 while the gate runs for another hour.
  const started = { startedAtMs: 1000, pid: 1, gateTmp: '/tmp/scratch' };
  const failing = { phase: 'ctm-lint', rc: 1, atMs: 1000 + 3 * 60000, logPath: '/tmp/scratch/ctm-lint.log' };
  const text = gw.wakeText({ started, failing, gateTmp: '/tmp/scratch', running: 'memda-selected' });
  assert.match(text, /^\[gate-watch\] The commit gate you started in the background is already FAILING:$/m);
  assert.match(text, /^  ctm-lint exited 1 at \d\d:\d\d:\d\d local \(3 min after it started\)\.$/m);
  assert.match(text, /^Its verdict will be FAIL\. It is still running memda-selected to collect the full failure set\.$/m);
  assert.match(text, /^  ctm-lint is a lint\/obligation phase: fix it now and the test lanes keep running \(the verdict stays FAIL\)\.$/m);
  assert.match(text, /^Phase log: \/tmp\/scratch\/ctm-lint\.log {3}Gate scratch: \/tmp\/scratch$/m);
  assert.doesNotMatch(text, /test-lane phase/);
});

test('a test-lane phase is named as one that needs another run', () => {
  const started = { startedAtMs: 0, pid: 1 };
  const failing = { phase: 'ctm-unit', rc: 1, atMs: 5000, logPath: '/tmp/x.log' };
  const text = gw.wakeText({ started, failing, gateTmp: '/tmp/scratch', running: 'none' });
  assert.match(text, /^  ctm-unit is a test-lane phase: a fix means re-running the gate\.$/m);
  assert.doesNotMatch(text, /lint\/obligation phase/);
});

test('every G0 phase name the gate can emit classifies as a lint/obligation phase', () => {
  // The names tools/test-gate.sh's G0 build block appends (G0_ARGS): the project/root lints plus
  // the three tree-wide phases. `phase-obligations` is the synthetic collect-all row.
  const g0 = [
    'doc-lint', 'ctm-lint', 'memda-lint', 'model-facts-lint', 'model-roles-lint',
    'shared-copy-parity-lint', 'oss-lint', 'parity-catalogue-lint', 'oss-isolation-lint',
    'split-check', 'export-layout', 'privacy',
  ];
  for (const phase of g0) assert.ok(gw.LINT_PHASE_RE.test(phase), `${phase} must read as a lint phase`);
  for (const phase of ['ctm-unit', 'memda-unit', 'release-contracts', 'test-substrate', 'planned', 'root-selected', 'ctm-selected']) {
    assert.equal(gw.LINT_PHASE_RE.test(phase), false, `${phase} is not a G0 lint phase`);
  }
});

test('a run whose failing.json names a lint phase wakes with that phase and its class', async () => {
  const root = tempRoot();
  const runId = 'l'.repeat(32);
  const runDir = writeRun(root, { runId, startedAtMs: 0, pid: 1 });
  writeFailing(runDir, { runId, phase: 'oss-isolation-lint', rc: 1, atMs: 60000, logPath: '/tmp/oss.log' });
  const err = captureStderr();
  let code;
  try {
    code = await gw.main({
      stdinText: payload(),
      env: { CTM_GATE_WATCH: '1' },
      now: () => 0,
      sleep: async () => {},
      isPidAlive: () => true,
      root,
    });
  } finally {
    err.restore();
  }
  try {
    assert.strictEqual(code, 2);
    assert.match(err.text(), /oss-isolation-lint exited 1 at /);
    assert.match(err.text(), /oss-isolation-lint is a lint\/obligation phase/);
  } finally {
    cleanup(root);
  }
});

test('a run started up to 5 s before the hook is still claimed; an older one is not', async () => {
  const root = tempRoot();
  const hookStartMs = Date.UTC(2026, 10, 5, 18, 30, 0);
  const inside = writeRun(root, { runId: 'b'.repeat(32), startedAtMs: hookStartMs - 4999, pid: 1 });
  await gw.main({
    stdinText: payload(),
    env: { CTM_GATE_WATCH: '1' },
    now: () => hookStartMs,
    sleep: async () => {},
    isPidAlive: () => false,
    root,
  });
  try {
    assert.ok(fs.existsSync(path.join(inside, 'watch.claim')), 'a run inside the skew window is claimable');

    const root2 = tempRoot();
    const outside = writeRun(root2, { runId: 'c'.repeat(32), startedAtMs: hookStartMs - 5001, pid: 1 });
    const clock = clockHarness({ startMs: hookStartMs });
    const code = await gw.main({
      stdinText: payload(),
      env: { CTM_GATE_WATCH: '1' },
      now: clock.now,
      sleep: clock.sleep,
      isPidAlive: () => false,
      root: root2,
    });
    try {
      assert.strictEqual(code, 0, 'the attach window expires silently');
      assert.strictEqual(fs.existsSync(path.join(outside, 'watch.claim')), false, 'a run older than the skew window is never claimed');
    } finally {
      cleanup(root2);
    }
  } finally {
    cleanup(root);
  }
});

test('a run whose ownerSessionId is not the payload session is never claimed', async () => {
  const root = tempRoot();
  const other = writeRun(root, { runId: 'd'.repeat(32), ownerSessionId: OTHER_SESSION, startedAtMs: 0, pid: 1 });
  const clock = clockHarness({ startMs: 0 });
  const code = await gw.main({
    stdinText: payload({ session: SESSION }),
    env: { CTM_GATE_WATCH: '1' },
    now: clock.now,
    sleep: clock.sleep,
    isPidAlive: () => true,
    root,
  });
  try {
    assert.strictEqual(code, 0);
    assert.strictEqual(fs.existsSync(path.join(other, 'watch.claim')), false);
    assert.ok(clock.ticks() > 0, 'the hook waited out its attach window');
  } finally {
    cleanup(root);
  }
});

test('an ownerless run (no session) is never watched', async () => {
  const root = tempRoot();
  const ownerless = writeRun(root, { runId: 'e'.repeat(32), ownerSessionId: '', startedAtMs: 0, pid: 1 });
  const clock = clockHarness({ startMs: 0 });
  const code = await gw.main({
    stdinText: JSON.stringify({ session_id: '', tool_name: 'Bash', tool_input: { command: TEST_GATE, run_in_background: true } }),
    env: { CTM_GATE_WATCH: '1' },
    now: clock.now,
    sleep: clock.sleep,
    isPidAlive: () => true,
    root,
  });
  try {
    assert.strictEqual(code, 0);
    assert.strictEqual(fs.existsSync(path.join(ownerless, 'watch.claim')), false);
  } finally {
    cleanup(root);
  }
});

// ─── Correlation under concurrency ─────────────────────────────────────────────────────

test('two hooks and two runs in one session claim different runs, oldest first', async () => {
  const root = tempRoot();
  const older = writeRun(root, { runId: 'f'.repeat(32), startedAtMs: 1000, pid: 1 });
  const newer = writeRun(root, { runId: 'g'.repeat(32), startedAtMs: 2000, pid: 1 });
  const claims = [];
  const runHook = (tag) => gw.main({
    stdinText: payload(),
    env: { CTM_GATE_WATCH: '1' },
    now: () => 2500,
    sleep: async () => {},
    fsImpl: taggingFs(tag, claims),
    isPidAlive: () => false,
    root,
  });
  const codes = await Promise.all([runHook('hook-1'), runHook('hook-2')]);
  try {
    assert.deepStrictEqual(codes, [0, 0]);
    assert.deepStrictEqual(
      claims.map((c) => path.basename(path.dirname(c.file))).sort(),
      ['f'.repeat(32), 'g'.repeat(32)],
      'each hook claimed a different run',
    );
    assert.ok(claims.some((c) => c.file.startsWith(older)), 'the older run is claimed');
    assert.ok(claims.some((c) => c.file.startsWith(newer)), 'the newer run is claimed');
    assert.strictEqual(new Set(claims.map((c) => c.file)).size, claims.length, 'no run is claimed twice');
  } finally {
    cleanup(root);
  }
});

test('load: 50 runs from 5 sessions and 10 concurrent hooks produce no double claim', async () => {
  const root = tempRoot();
  const sessions = Array.from({ length: 5 }, (_, i) => `session-${i}`);
  const runsBySession = new Map(sessions.map((s) => [s, []]));
  const runDirSession = new Map();
  let startedAtMs = 1000;
  for (let runner = 0; runner < 10; runner += 1) {
    for (const session of sessions) {
      startedAtMs += 1;
      const runId = `run-${runner}-${session}`;
      const runDir = writeRun(root, { runId, ownerSessionId: session, startedAtMs, pid: 1 });
      runDirSession.set(runDir, session);
      runsBySession.get(session).push({ runId, runDir });
    }
  }
  const claims = [];
  const hooks = [];
  for (const session of sessions) {
    for (const tag of ['a', 'b']) {
      hooks.push(gw.main({
        stdinText: payload({ session }),
        env: { CTM_GATE_WATCH: '1' },
        now: () => startedAtMs + 10,
        sleep: async () => {},
        fsImpl: taggingFs(`${session}/${tag}`, claims),
        isPidAlive: () => false,
        root,
      }));
    }
  }
  const codes = await Promise.all(hooks);
  try {
    assert.deepStrictEqual(codes, new Array(10).fill(0));
    assert.strictEqual(claims.length, 10, 'exactly one claim per hook');
    assert.strictEqual(new Set(claims.map((c) => c.file)).size, 10, 'no run is claimed twice');
    for (const session of sessions) {
      const expected = runsBySession.get(session).slice(0, 2).map((r) => path.join(r.runDir, 'watch.claim')).sort();
      const actual = claims
        .filter((c) => runDirSession.get(path.dirname(c.file)) === session)
        .map((c) => c.file)
        .sort();
      assert.deepStrictEqual(actual, expected, `${session} claims its two oldest runs`);
    }
  } finally {
    cleanup(root);
  }
});

// ─── The exit contract ─────────────────────────────────────────────────────────────────

test('completed.json before failing.json exits 0 with nothing on stderr', async () => {
  const root = tempRoot();
  const runId = 'h'.repeat(32);
  const runDir = writeRun(root, { runId, startedAtMs: 0, pid: 1 });
  writeCompleted(runDir, { runId });
  writeFailing(runDir, { runId, phase: 'ctm-lint', rc: 1, atMs: 1, logPath: '/tmp/x.log' });
  const err = captureStderr();
  let code;
  try {
    code = await gw.main({
      stdinText: payload(),
      env: { CTM_GATE_WATCH: '1' },
      now: () => 0,
      sleep: async () => {},
      isPidAlive: () => true,
      root,
    });
  } finally {
    err.restore();
  }
  try {
    assert.strictEqual(code, 0);
    assert.strictEqual(err.text(), '', 'the exit notification owns this path, so no wake text');
    assert.ok(fs.existsSync(path.join(runDir, 'watch.claim')), 'the run is still claimed');
  } finally {
    cleanup(root);
  }
});

test('a dead owner pid with no completion exits 0', async () => {
  const root = tempRoot();
  writeRun(root, { runId: 'i'.repeat(32), startedAtMs: 0, pid: 999999 });
  const err = captureStderr();
  let code;
  try {
    code = await gw.main({
      stdinText: payload(),
      env: { CTM_GATE_WATCH: '1' },
      now: () => 0,
      sleep: async () => {},
      isPidAlive: () => false,
      root,
    });
  } finally {
    err.restore();
  }
  try {
    assert.strictEqual(code, 0);
    assert.strictEqual(err.text(), '');
  } finally {
    cleanup(root);
  }
});

test('the watch budget is exhausted after 7,140,000 ms and exits 0', async () => {
  const root = tempRoot();
  writeRun(root, { runId: 'j'.repeat(32), startedAtMs: 0, pid: 1 });
  const clock = clockHarness({ startMs: 0 });
  const err = captureStderr();
  let code;
  try {
    code = await gw.main({
      stdinText: payload(),
      env: { CTM_GATE_WATCH: '1' },
      now: clock.now,
      sleep: clock.sleep,
      isPidAlive: () => true,
      root,
    });
  } finally {
    err.restore();
  }
  try {
    assert.strictEqual(code, 0);
    assert.strictEqual(err.text(), '');
    assert.ok(clock.now() >= gw.WATCH_BUDGET_MS, `the budget bounds the watch (stopped at ${clock.now()})`);
    assert.ok(gw.WATCH_BUDGET_MS < gw.HOOK_TIMEOUT_S * 1000, 'the budget sits under the installed hook timeout');
  } finally {
    cleanup(root);
  }
});

test('CTM_GATE_WATCH=0 exits 0 and touches no filesystem', async () => {
  for (const value of ['0', 'false', 'off']) {
    const counting = countingFs();
    const code = await gw.main({
      stdinText: payload(),
      env: { CTM_GATE_WATCH: value },
      fsImpl: counting,
      now: () => 0,
      sleep: async () => {},
      root: '/nonexistent-run-root',
    });
    assert.strictEqual(code, 0, value);
    assert.deepStrictEqual(counting.calls, [], value);
  }
});

test('an exception inside produces exactly one [gate-watch] error line and exits 0', async () => {
  const root = tempRoot();
  const failingFs = {
    readdir: async () => {
      const error = new Error('permission denied');
      error.code = 'EACCES';
      throw error;
    },
  };
  const err = captureStderr();
  let code;
  try {
    code = await gw.main({
      stdinText: payload(),
      env: { CTM_GATE_WATCH: '1' },
      fsImpl: failingFs,
      now: () => 0,
      sleep: async () => {},
      isPidAlive: () => true,
      root,
    });
  } finally {
    err.restore();
  }
  try {
    assert.strictEqual(code, 0);
    assert.strictEqual(err.text(), '[gate-watch] error: EACCES\n');
  } finally {
    cleanup(root);
  }
});

// ─── record hygiene + the pure helpers ────────────────────────────────────────────────────────

test('a missing run root, a malformed record and a symlinked run dir are skipped silently', async () => {
  const root = tempRoot();
  const missingRoot = path.join(root, 'nope');
  assert.deepStrictEqual(await gw.scanRuns({ root: missingRoot }), { candidates: [], skipped: 0 });

  fs.writeFileSync(path.join(root, 'loose-file'), 'not a dir');
  fs.mkdirSync(path.join(root, 'malformed'));
  fs.writeFileSync(path.join(root, 'malformed', 'started.json'), '{ not json');
  fs.mkdirSync(path.join(root, 'no-record'));
  // readRun's mismatched-runId guard: the record must name the run its own dir holds.
  fs.mkdirSync(path.join(root, 'mismatched'));
  fs.writeFileSync(path.join(root, 'mismatched', 'started.json'), JSON.stringify({
    schemaVersion: 1, runId: 'someone-elses-run', mode: 'commit', ownerSessionId: SESSION, pid: 1, startedAtMs: 5, gateTmp: '',
  }));
  const realDir = writeRun(root, { runId: 'k'.repeat(32), startedAtMs: 5, pid: 1 });
  fs.symlinkSync(realDir, path.join(root, 'link-to-run'));

  const scan = await gw.scanRuns({ root, ownerSessionId: SESSION });
  try {
    assert.deepStrictEqual(scan.candidates.map((c) => c.runDir), [realDir]);
    assert.strictEqual(scan.skipped, 5, 'loose file, malformed record, recordless dir, mismatched runId and the symlink');
  } finally {
    cleanup(root);
  }
});

test('runningPhases lists <gateTmp>/*.log without a sibling .rc, and says unknown when unreadable', async () => {
  const gateTmp = tempRoot('ctm-gate-tmp-');
  try {
    fs.writeFileSync(path.join(gateTmp, 'a.log'), '');
    fs.writeFileSync(path.join(gateTmp, 'a.rc'), '0\n');
    fs.writeFileSync(path.join(gateTmp, 'b.log'), '');
    fs.writeFileSync(path.join(gateTmp, 'c.log'), '');
    fs.writeFileSync(path.join(gateTmp, 'c.rc'), '1\n');
    assert.strictEqual(await gw.runningPhases(fs.promises, gateTmp), 'b');
    assert.strictEqual(await gw.runningPhases(fs.promises, path.join(gateTmp, 'gone')), 'unknown');
    assert.strictEqual(await gw.runningPhases(fs.promises, ''), 'unknown');
    fs.writeFileSync(path.join(gateTmp, 'b.rc'), '0\n');
    assert.strictEqual(await gw.runningPhases(fs.promises, gateTmp), 'none');
  } finally {
    cleanup(gateTmp);
  }
});

test('runRoot resolves $XDG_STATE_HOME/ctm-memda/gate-runs, falling back to ~/.local/state', () => {
  const state = tempRoot('ctm-gate-state-');
  try {
    assert.strictEqual(gw.runRoot({ env: { XDG_STATE_HOME: state } }), path.join(state, 'ctm-memda', 'gate-runs'));
    assert.strictEqual(gw.runRoot({ env: { XDG_STATE_HOME: 'relative/path' } }), path.join(os.homedir(), '.local', 'state', 'ctm-memda', 'gate-runs'));
    assert.strictEqual(gw.runRoot({ env: {} }), path.join(os.homedir(), '.local', 'state', 'ctm-memda', 'gate-runs'));
  } finally {
    cleanup(state);
  }
});

'use strict';

// The
// CONTENT-KEYED LINT RESULT STORE, end to end.
//
// The store also carries two extra rules: a cached FAIL reprints its stored
// transcript and its `fix:`/`doc:` lines, and a run outside a git work tree behaves exactly as it did
// before the store existed and stores nothing. Every fixture is a throwaway git repo under
// os.tmpdir() with tiny lint scripts, and every broker is a PRIVATE one in the fixture, so nothing
// here touches the developer's own store or slots.
//
// @test-inputs: ../tools/lint-parallel.js ../tools/lint-result-store.js ../tools/gate-base-red.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

const { main: lintParallelMain, opportunisticPrune } = require('../tools/lint-parallel.js');
const store = require('../tools/lint-result-store.js');
const gateBaseRed = require('../tools/gate-base-red.js');
const { HostSlotBroker } = require('../tools/test-slot-broker.js');
const { DESCRIPTOR_ENV } = require('../tools/test-slot-delegation.js');
const { sanitizedGitEnv } = require('../tools/git-test-env.js');
const { binDirName, binScript } = require('../packages/shared/repo-root.js');

const REPO_ROOT = path.resolve(__dirname, '..');
// The entry-script directory name comes from the resolver, never a literal: a fixture laying out a
// repository must take the name from the resolver (tools/layout-literal-lint.js,
// tools/repo-root-join-lint.js).
const BIN_DIR = binDirName(__dirname);
const STORE_MODULE = binScript('lint-result-store.js', __dirname);

// --- fixtures -----------------------------------------------------------------------------------

function git(args, cwd) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8' });
}

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-result-cache-'));
  git(['init', '-q'], root);
  git(['config', 'user.name', 'Fixture'], root);
  git(['config', 'user.email', 'fixture@example.invalid'], root);
  git(['config', 'commit.gpgsign', 'false'], root);
  return root;
}

function commitAll(root, message) {
  git(['add', '-A', '.'], root);
  git(['commit', '-q', '--no-verify', '-m', message], root);
}

function writeFixture(root, rel, text) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}

function chainConfig(root, scripts, entries) {
  fs.writeFileSync(path.join(root, 'lint-chain.json'), JSON.stringify(entries ? { scripts, entries } : { scripts }));
  return path.join(root, 'lint-chain.json');
}

// A REAL HostSlotBroker's growth past one slot is gated on host idleness, so a fixture that must not
// depend on the current load injects the same idle sampler tests/test-slot-broker.test.js uses.
function alwaysIdleCpus() {
  let idle = 0;
  return () => {
    idle += 1000;
    return [{ times: { user: 0, nice: 0, sys: 0, idle, irq: 0 } }];
  };
}

function nodeArg(rel) {
  return [process.execPath, rel];
}

/**
 * Run `main()` in-process, in the fixture, with a PRIVATE broker whose acquire/acquireUpTo calls are
 * counted -- the whole point is that a store hit never reaches one.
 */
async function runMain({ root, configPath, cache = null, argv = null }) {
  const counters = { acquire: 0, acquireUpTo: 0 };
 // The broker's own scratch directory must live OUTSIDE the fixture repo: every entry here declares
 // no inputs, so its key covers every untracked, non-ignored file in the tree, and a broker writing
 // its slot/registry files inside the fixture would change the tree between two "unchanged" runs.
  const brokerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-result-slots-'));
  const broker = new HostSlotBroker({
    dir: brokerDir,
    capacity: 4,
    owner: { pid: process.pid, ppid: process.ppid, worktree: root, phase: 'lint-result-cache-test' },
    cpus: alwaysIdleCpus(), sampleMs: 1, admitIdleCores: 1.0,
  });
  const realAcquire = broker.acquire.bind(broker);
  broker.acquire = (...args) => { counters.acquire += 1; return realAcquire(...args); };
  const realAcquireUpTo = broker.acquireUpTo.bind(broker);
  broker.acquireUpTo = (...args) => { counters.acquireUpTo += 1; return realAcquireUpTo(...args); };

  const originalCwd = process.cwd();
  const originalLog = console.log;
  const originalError = console.error;
  const prior = {
    cache: process.env.LINT_RESULT_CACHE,
    workers: process.env.LINT_PARALLEL_WORKERS,
    descriptor: process.env[DESCRIPTOR_ENV],
  };
  const lines = [];
  const errLines = [];
  let exitCode;
  try {
    process.env.LINT_PARALLEL_WORKERS = '2';
    delete process.env[DESCRIPTOR_ENV];
    if (cache === null) delete process.env.LINT_RESULT_CACHE;
    else process.env.LINT_RESULT_CACHE = cache;
    console.log = (...args) => { lines.push(args.join(' ')); };
    console.error = (...args) => { errLines.push(args.join(' ')); };
    process.chdir(root);
    await lintParallelMain(argv || ['--config', configPath], { createBroker: () => broker });
    exitCode = process.exitCode;
  } finally {
    if (prior.cache === undefined) delete process.env.LINT_RESULT_CACHE;
    else process.env.LINT_RESULT_CACHE = prior.cache;
    if (prior.workers === undefined) delete process.env.LINT_PARALLEL_WORKERS;
    else process.env.LINT_PARALLEL_WORKERS = prior.workers;
    if (prior.descriptor === undefined) delete process.env[DESCRIPTOR_ENV];
    else process.env[DESCRIPTOR_ENV] = prior.descriptor;
    console.log = originalLog;
    console.error = originalError;
    process.chdir(originalCwd);
    process.exitCode = undefined;
    fs.rmSync(brokerDir, { recursive: true, force: true });
  }
  return { lines, errLines, counters, held: broker.held(), exitCode };
}

// Timings are the one thing two runs of the same tree can never share -- and which of two
// equally-fast scripts the summary calls `slowest` is itself a timing. Everything else about the
// output must be identical (`LINT_RESULT_CACHE=0` reproduces the pre-store run).
function withoutTimings(lines) {
  return lines.map((line) => line
    .replace(/\(\d+ms\)/g, '(Nms)')
    .replace(/wall \d+ms/, 'wall Nms')
    .replace(/slowest: .* \(Nms\)$/, 'slowest: <cmd> (Nms)'));
}

// The commands whose row the run served from the store, in output order: the ` cached:` marker is
// INDENTED, so the row it stands for is the line above it.
function cachedCommands(lines) {
  const cached = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].startsWith('  cached: ')) continue;
    const row = /^\[lint-parallel\] (?:PASS|FAIL) (.*) \(\d+ms\)$/.exec(lines[index - 1] || '');
    cached.push(row ? row[1] : null);
  }
  return cached;
}

// The RECORDS a run stored: the store's own name rule (`<64 hex>.json`). The opportunistic prune
// keeps its `.last-prune` marker and the start-order index keeps its `durations.json` in the same
// directory, so a count of everything there would count housekeeping as a record.
function storeFiles(root) {
  const dir = path.join(root, '.git', 'lint-results');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => /^[0-9a-f]{64}\.json$/.test(name));
}

// The start-order index a run reads and writes, `{ "<argv joined by ' '>": { ms, at } }`, or null
// when this store has no history yet.
function durationsIndex(root) {
  const file = path.join(root, '.git', 'lint-results', 'durations.json');
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// A durations index written by hand, from `{ "<argv joined by ' '>": ms }`.
function seedDurations(root, times) {
  const dir = path.join(root, '.git', 'lint-results');
  fs.mkdirSync(dir, { recursive: true });
  const index = {};
  for (const [cmd, ms] of Object.entries(times)) index[cmd] = { ms, at: new Date(0).toISOString() };
  fs.writeFileSync(path.join(dir, 'durations.json'), `${JSON.stringify(index)}\n`);
}


test('a second run on an unchanged tree serves every entry from the store and takes no broker capacity', async () => {
  const root = makeRepo();
  try {
    writeFixture(root, 'scripts/a.js', "process.stdout.write('A-RAN\\n');\n");
    writeFixture(root, 'scripts/b.js', "process.stdout.write('B-RAN\\n');\n");
    commitAll(root, 'fixture');
    const a = nodeArg('scripts/a.js');
    const b = nodeArg('scripts/b.js');
    const configPath = chainConfig(root, [a, b]);

    const first = await runMain({ root, configPath });
    assert.equal(first.counters.acquireUpTo, 1, 'a cold store takes its ONE host grant');
    assert.deepEqual(cachedCommands(first.lines), [], 'nothing is served from an empty store');
    assert.match(first.lines.join('\n'), /\[lint-parallel\] result store: 0 of 2 served from /);
    assert.equal(storeFiles(root).length, 2, 'both runs were stored');

    const second = await runMain({ root, configPath });
    assert.deepEqual(cachedCommands(second.lines).sort(), [a.join(' '), b.join(' ')].sort(),
      'the second run prints `cached:` for EVERY entry, in config order');
    assert.equal(second.counters.acquireUpTo, 0, 'a served entry never reaches acquireUpTo');
    assert.equal(second.counters.acquire, 0, 'and never reaches acquire');
    assert.equal(second.held, 0);
    assert.match(second.lines.join('\n'), /\[lint-parallel\] result store: 2 of 2 served from /);
    assert.equal(second.exitCode, 0);
 // The row itself is exactly a run's row: the recorded ms, not a rewritten one.
    assert.match(second.lines.join('\n'), /\[lint-parallel\] PASS .*scripts\/a\.js \(\d+ms\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('editing a file in one entry\'s declared inputs re-runs only that entry', async () => {
  const root = makeRepo();
  try {
    writeFixture(root, 'scripts/one.js', "process.stdout.write('ONE\\n');\n");
    writeFixture(root, 'scripts/two.js', "process.stdout.write('TWO\\n');\n");
    writeFixture(root, 'data/one.txt', 'one-v1\n');
    writeFixture(root, 'data/two.txt', 'two-v1\n');
    commitAll(root, 'fixture');
    const one = nodeArg('scripts/one.js');
    const two = nodeArg('scripts/two.js');
    const configPath = chainConfig(root, [one, two], {
      [one.join(' ')]: { inputs: ['data/one.txt'], remedy: 'not printed for a PASS row' },
      [two.join(' ')]: { inputs: ['data/two.txt'], remedy: 'not printed for a PASS row' },
    });

    const first = await runMain({ root, configPath });
    assert.deepEqual(cachedCommands(first.lines), []);

 // A change to a file only entry A declares: B's key cannot move.
    writeFixture(root, 'data/one.txt', 'one-v2\n');
    const second = await runMain({ root, configPath });
    assert.deepEqual(cachedCommands(second.lines), [two.join(' ')], 'only the untouched entry is served');
    assert.equal(second.counters.acquireUpTo, 1);

 // ...and the reverse, so the assertion above is not an accident of config order.
    writeFixture(root, 'data/two.txt', 'two-v2\n');
    const third = await runMain({ root, configPath });
    assert.deepEqual(cachedCommands(third.lines), [one.join(' ')]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('changing a relative helper a script requires invalidates that script\'s key', async () => {
  const root = makeRepo();
  try {
    writeFixture(root, 'scripts/helper.js', "module.exports = 'v1';\n");
    writeFixture(root, 'scripts/uses-helper.js', [
      "'use strict';",
      "const value = require('./helper.js');",
      "process.stdout.write(`USES-${value}\\n`);",
      '',
    ].join('\n'));
    writeFixture(root, 'scripts/plain.js', "process.stdout.write('PLAIN\\n');\n");
    writeFixture(root, 'data/in.txt', 'in-v1\n');
    commitAll(root, 'fixture');
    const uses = nodeArg('scripts/uses-helper.js');
    const plain = nodeArg('scripts/plain.js');
    const configPath = chainConfig(root, [uses, plain], {
      [uses.join(' ')]: { inputs: ['data/in.txt'], remedy: 'n/a' },
      [plain.join(' ')]: { inputs: ['data/in.txt'], remedy: 'n/a' },
    });

    await runMain({ root, configPath });
 // The helper is in ONE entry's require closure and in no entry's inputs: only that key moves.
    writeFixture(root, 'scripts/helper.js', "module.exports = 'v2';\n");
    const second = await runMain({ root, configPath });
    assert.deepEqual(cachedCommands(second.lines), [plain.join(' ')], 'the closure member invalidates its own script');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- the snapshot the key is built on ------------------------------------------------------------

test('treeSnapshot is one pass over the index, the dirty bytes and the deletions -- and null off-tree', async () => {
  const root = makeRepo();
  try {
    writeFixture(root, 'tracked/clean.txt', 'clean\n');
    writeFixture(root, 'tracked/modified.txt', 'v1\n');
    writeFixture(root, 'tracked/gone.txt', 'bye\n');
    commitAll(root, 'fixture');
    writeFixture(root, 'tracked/modified.txt', 'v2\n');
    fs.rmSync(path.join(root, 'tracked/gone.txt'));
    writeFixture(root, 'fresh.txt', 'new\n');
    git(['mv', 'tracked/clean.txt', 'tracked/renamed.txt'], root);

    const snapshot = store.treeSnapshot(root);
    assert.equal(snapshot.root, fs.realpathSync(root));
    assert.match(snapshot.blobs.get('tracked/renamed.txt'), /^[0-9a-f]{40}$/, 'a staged rename names its new path');
    assert.equal(snapshot.blobs.get('tracked/clean.txt'), undefined, 'and not the original one');
    assert.equal(snapshot.blobs.get('tracked/gone.txt'), 'deleted');
    assert.match(snapshot.blobs.get('fresh.txt'), /^[0-9a-f]{40}$/, 'an untracked file is hashed from its bytes');
 // A modified file's id is the bytes on DISK, not the stale index blob -- that is the whole reason
 // the status pass exists (turbo's recipe).
    const worktreeId = execFileSync('git', ['hash-object', '--', 'tracked/modified.txt'], { cwd: root, env: sanitizedGitEnv(), encoding: 'utf8' }).trim();
    assert.equal(snapshot.blobs.get('tracked/modified.txt'), worktreeId);
    assert.equal(store.treeSnapshot(os.tmpdir()), null, 'outside a git work tree there is no snapshot, so there is no key');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('a script killed by a signal is reported but never stored', async () => {
  const root = makeRepo();
  try {
    writeFixture(root, 'scripts/dies.js', "process.kill(process.pid, 'SIGKILL');\n");
    writeFixture(root, 'scripts/ok.js', "process.stdout.write('OK\\n');\n");
    commitAll(root, 'fixture');
    const dies = nodeArg('scripts/dies.js');
    const ok = nodeArg('scripts/ok.js');
    const configPath = chainConfig(root, [dies, ok]);

    const result = await runMain({ root, configPath });
    assert.equal(result.exitCode, 1, 'a signal death is a FAIL row');
    assert.match(result.lines.join('\n'), /\[lint-parallel\] FAIL .*scripts\/dies\.js \(\d+ms\)/);
    assert.equal(storeFiles(root).length, 1, 'only the run that reached a status is stored');
    assert.equal(cachedCommands(result.lines).length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a timed-out or oversize run is never stored, a normal one is', async () => {
  const root = makeRepo();
  try {
    writeFixture(root, 'scripts/x.js', "process.stdout.write('x\\n');\n");
    commitAll(root, 'fixture');
    const argv = nodeArg('scripts/x.js');
    const snapshot = store.treeSnapshot(root);
    const dir = store.storeDir(root);
    const base = { argv, cwd: root, snapshot, dir };

    const timedOut = await store.lintResult({ ...base, run: async () => ({ status: 1, stdout: 'boom\n', stderr: '', ms: 7, timedOut: true }) });
    assert.equal(timedOut.cached, false);
    assert.equal(store.readRecord(dir, timedOut.key), null, 'a timed-out run stores nothing');

    const signalled = await store.lintResult({ ...base, run: async () => ({ status: 1, stdout: '', stderr: 'killed\n', ms: 3, signal: 'SIGKILL' }) });
    assert.equal(signalled.cached, false);
    assert.equal(store.readRecord(dir, signalled.key), null, 'a signalled run stores nothing');

    const oversize = await store.lintResult({ ...base, run: async () => ({ status: 0, stdout: 'x'.repeat(store.MAX_OUTPUT_BYTES + 1), stderr: '', ms: 1 }) });
    assert.equal(oversize.cached, false);
    assert.equal(store.readRecord(dir, oversize.key), null, 'a transcript above the cap stores nothing');

    const normal = await store.lintResult({ ...base, run: async () => ({ status: 0, stdout: 'fine\n', stderr: '', ms: 5 }) });
    assert.equal(normal.cached, false);
    const record = store.readRecord(dir, normal.key);
    assert.ok(record, 'a completed run IS stored (the positive control for the three refusals above)');
    assert.equal(record.v, store.STORE_VERSION);
    assert.equal(record.key, normal.key);
    assert.equal(record.status, 0);
    assert.equal(record.stdout, 'fine\n');

    const served = await store.lintResult({ ...base, run: async () => { throw new Error('ran on a hit'); } });
    assert.equal(served.cached, true);
    assert.equal(served.stdout, 'fine\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('two concurrent writers of the same key never produce an unparseable record', async () => {
  const root = makeRepo();
  try {
    const dir = path.join(root, 'store');
    const key = 'ab'.repeat(32);
    const recordFile = store.recordPath(dir, key);
    const writerScript = [
      `const store = require(${JSON.stringify(STORE_MODULE)});`,
      "const key = process.argv[1];",
      "const tag = process.argv[2];",
      "const dir = process.argv[3];",
      'for (let index = 0; index < 120; index += 1) {',
      "  store.writeRecord(dir, key, { argv: ['node', 'x.js'], status: 0, ms: index, stdout: `${tag}-${index}`, stderr: '', at: new Date().toISOString() });",
      '}',
    ].join('\n');
    const children = ['w0', 'w1'].map((tag) => spawn(process.execPath, ['-e', writerScript, key, tag, dir], { stdio: 'ignore' }));
    let running = children.length;
    const exits = children.map((child) => new Promise((resolve) => {
      child.on('exit', (code) => { running -= 1; resolve({ code, signal: child.signalCode }); });
    }));
 // Poll the record WHILE both writers run: a torn record is a read that is neither absent nor
 // valid JSON, which is exactly what the atomic temp-file-plus-rename write must make impossible.
    let reads = 0;
    let torn = 0;
    while (running > 0) {
      reads += 1;
      try {
        const raw = fs.readFileSync(recordFile, 'utf8');
        try { JSON.parse(raw); } catch { torn += 1; }
      } catch (error) {
        if (error.code !== 'ENOENT') torn += 1;
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    const statuses = await Promise.all(exits);
    assert.deepEqual(statuses.map((s) => s.code), [0, 0], 'both writers exit cleanly');
    assert.ok(reads > 0, 'the reader observed the writers');
    assert.equal(torn, 0, 'no reader ever saw a half-written record');
    const final = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    assert.equal(final.v, store.STORE_VERSION);
    assert.equal(final.key, key);
    assert.match(final.stdout, /^w[01]-\d+$/);
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')), [], 'no temp file is left behind');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('LINT_RESULT_CACHE=0 reproduces the pre-store run byte for byte, with no store line and no store files', async () => {
  const root = makeRepo();
  try {
    writeFixture(root, 'scripts/pass.js', "process.stdout.write('PASS-BODY\\n');\n");
    writeFixture(root, 'scripts/fail.js', "process.stdout.write('FAIL-BODY\\n'); process.exitCode = 1;\n");
    commitAll(root, 'fixture');
    const passing = nodeArg('scripts/pass.js');
    const failing = nodeArg('scripts/fail.js');
    const configPath = chainConfig(root, [passing, failing], {
      [failing.join(' ')]: { remedy: 'fix the failing thing', doc: 'AGENTS.md' },
    });

    const first = await runMain({ root, configPath, cache: '0' });
    const second = await runMain({ root, configPath, cache: '0' });
    assert.deepEqual(withoutTimings(second.lines), withoutTimings(first.lines),
      'two runs with the store off print the same lines (timings aside, which no two runs share)');
    const text = first.lines.join('\n');
    assert.doesNotMatch(text, /cached:/);
    assert.doesNotMatch(text, /result store:/);
 // With the store off the run still resolves the store DIRECTORY to read and write its
 // start-order index, which is a hint about timing and not a result -- so no RECORD exists.
    assert.deepEqual(storeFiles(root), [], 'no result record is read or written with the store off');
 // ...and the rows are the pre-store rows, in config order, with the unchanged summary.
    assert.match(text, /\[lint-parallel\] PASS .*scripts\/pass\.js \(\d+ms\)/);
    assert.match(text, /\[lint-parallel\] FAIL .*scripts\/fail\.js \(\d+ms\)/);
    assert.match(text, /FAIL-BODY/);
    assert.match(text, /  fix: fix the failing thing/);
    assert.match(text, /\[lint-parallel\] 2 scripts, 1 failed, wall \d+ms, slowest: .+ \(\d+ms\)/);
    assert.equal(first.exitCode, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- a cached FAIL, and a tree that is not a git work tree ---------------------------------------

test('a cached FAIL reprints its stored transcript and the entry\'s fix:/doc: lines', async () => {
  const root = makeRepo();
  try {
    writeFixture(root, 'scripts/fail.js', "process.stdout.write('ALPHA-FAIL\\n'); process.exitCode = 1;\n");
    commitAll(root, 'fixture');
    const failing = nodeArg('scripts/fail.js');
    const configPath = chainConfig(root, [failing], {
      [failing.join(' ')]: { remedy: 'Move the literal into the resolver.', doc: 'AGENTS.md' },
    });

    const first = await runMain({ root, configPath });
    assert.equal(first.exitCode, 1);

    const second = await runMain({ root, configPath });
    assert.equal(second.exitCode, 1, 'a cached FAIL is still a FAIL');
    const rows = second.lines;
    const row = rows.findIndex((line) => /^\[lint-parallel\] FAIL /.test(line));
    assert.ok(row >= 0, rows.join('\n'));
    assert.match(rows[row], /\(\d+ms\)$/, 'the row keeps a run\'s own shape');
    assert.match(rows[row + 1], /^  cached: [0-9a-f]{12}$/, 'and names the key it was served under');
    assert.equal(rows[row + 2].trimEnd(), 'ALPHA-FAIL');
    assert.equal(rows[row + 3], '  fix: Move the literal into the resolver.');
    assert.equal(rows[row + 4], '  doc: AGENTS.md');
    assert.match(rows.join('\n'), /\[lint-parallel\] result store: 1 of 1 served from /);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('outside a git work tree the run behaves as today and stores nothing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-result-nogit-'));
  try {
    writeFixture(root, 'scripts/a.js', "process.stdout.write('A-RAN\\n');\n");
    const a = nodeArg('scripts/a.js');
    const configPath = chainConfig(root, [a]);

    const first = await runMain({ root, configPath });
    const second = await runMain({ root, configPath });
    assert.equal(first.exitCode, 0);
    assert.equal(second.exitCode, 0);
    assert.deepEqual(cachedCommands(second.lines), []);
    assert.doesNotMatch(second.lines.join('\n'), /result store:/);
    assert.equal(fs.existsSync(path.join(root, '.git')), false, 'nothing was created, and nothing was stored');
    assert.match(second.lines.join('\n'), /\[lint-parallel\] 1 scripts, 0 failed, wall \d+ms/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- the concurrent-edit guard ("cache under abuse") ---------------------------------------------

test('a script that edits its own declared input while running is never stored under the stale key', async () => {
  const root = makeRepo();
  try {
 // The script changes the very file its entry declares as an input, then exits 0 with output the
 // store would otherwise be happy to keep. Deterministic: the script writes the file itself.
    writeFixture(root, 'scripts/mutator.js', [
      "'use strict';",
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "fs.appendFileSync(path.join(__dirname, '..', 'data/in.txt'), 'more\\n');",
      "process.stdout.write('MUTATED\\n');",
      '',
    ].join('\n'));
    writeFixture(root, 'scripts/plain.js', "process.stdout.write('PLAIN\\n');\n");
    writeFixture(root, 'data/in.txt', 'in-v1\n');
    writeFixture(root, 'data/other.txt', 'other-v1\n');
    commitAll(root, 'fixture');
    const mutator = nodeArg('scripts/mutator.js');
    const plain = nodeArg('scripts/plain.js');
    const configPath = chainConfig(root, [mutator, plain], {
      [mutator.join(' ')]: { inputs: ['data/in.txt'], remedy: 'n/a' },
      [plain.join(' ')]: { inputs: ['data/other.txt'], remedy: 'n/a' },
    });

    const first = await runMain({ root, configPath });
    assert.equal(first.exitCode, 0);
    assert.match(first.lines.join('\n'), /\[lint-parallel\] result store: 0 of 2 served from /);
    assert.equal(storeFiles(root).length, 1,
      'only the entry whose inputs did not move while it ran is stored');

 // The mutator is a MISS again next run (its own edit moved the key), the untouched entry is served.
    const second = await runMain({ root, configPath });
    assert.deepEqual(cachedCommands(second.lines), [plain.join(' ')]);
    assert.equal(storeFiles(root).length, 1);
    assert.match(second.lines.join('\n'), /\[lint-parallel\] result store: 1 of 2 served from /);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- gate-base-red ------------------------------------------------------------------------------

test('gate-base-red serves a stored base-tree result without spawning the base lint again', async () => {
  const root = makeRepo();
  try {
    const scriptRel = `${BIN_DIR}/fixture-lint.js`;
    fs.mkdirSync(path.join(root, BIN_DIR), { recursive: true });
    fs.writeFileSync(path.join(root, BIN_DIR, 'fixture-lint.js'), "process.stdout.write('  - FIXTURE-VIOLATION\\n');\n");
    commitAll(root, 'fixture');

    const identity = { kind: 'lint', phase: 'ctm-lint', key: `node ${scriptRel}`, project: '.', detail: ['FIXTURE-VIOLATION'] };
    const snapshot = store.treeSnapshot(root);
    const dir = store.storeDir(root);
    const materializer = { ensure: async () => root, snapshot: () => snapshot, storeDir: () => dir };

 // First pass: a MISS, so the real runner runs -- and the result is stored under the base tree's key.
    const firstCache = new Map();
    assert.equal(await gateBaseRed.lintToleratedOnBase(materializer, 'HEAD', identity, firstCache, REPO_ROOT), true);
    const stored = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
    assert.equal(stored.length, 1, 'the base run was stored');
    assert.equal(store.readRecord(dir, stored[0].slice(0, -'.json'.length)).status, 0);

 // Second pass, fresh cache: the store answers, so the injected runner must never be reached.
    const secondCache = new Map();
    let spawns = 0;
    const tolerated = await gateBaseRed.lintToleratedOnBase(materializer, 'HEAD', identity, secondCache, REPO_ROOT, {
      runLint: () => { spawns += 1; throw new Error('the base lint was spawned on a store hit'); },
    });
    assert.equal(tolerated, true, 'a stored base result still tolerates the identity');
    assert.equal(spawns, 0, 'and it was served without spawning');

 // A different violation line is NOT tolerated: the cached result is only ever the run's own output.
    const otherIdentity = { ...identity, detail: ['SOMETHING-ELSE'] };
    assert.equal(await gateBaseRed.lintToleratedOnBase(materializer, 'HEAD', otherIdentity, new Map(), REPO_ROOT, {
      runLint: () => ({ status: 0, stdout: '', stderr: '', error: null, signal: null }),
    }), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('gate-base-red never serves a run that could not start, and never stores one', async () => {
  const root = makeRepo();
  try {
    const scriptRel = `${BIN_DIR}/fixture-lint.js`;
    fs.mkdirSync(path.join(root, BIN_DIR), { recursive: true });
    fs.writeFileSync(path.join(root, BIN_DIR, 'fixture-lint.js'), "process.stdout.write('  - FIXTURE-VIOLATION\\n');\n");
    commitAll(root, 'fixture');

    const identity = { kind: 'lint', phase: 'ctm-lint', key: `node ${scriptRel}`, project: '.', detail: ['FIXTURE-VIOLATION'] };
    const snapshot = store.treeSnapshot(root);
    const dir = store.storeDir(root);
    const materializer = { ensure: async () => root, snapshot: () => snapshot, storeDir: () => dir };

    const tolerated = await gateBaseRed.lintToleratedOnBase(materializer, 'HEAD', identity, new Map(), REPO_ROOT, {
      runLint: () => ({ status: null, stdout: '', stderr: '', error: new Error('spawn failed'), signal: null }),
    });
    assert.equal(tolerated, false, 'a run that never started proves nothing about base');
    assert.equal(fs.existsSync(dir), false, 'and is never stored');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a FAIL that crashed loading a module is never stored, and an old such record is a miss', async () => {
  const root = makeRepo();
  try {
    writeFixture(root, 'scripts/x.js', "process.stdout.write('x\\n');\n");
    commitAll(root, 'fixture');
    const argv = nodeArg('scripts/x.js');
    const snapshot = store.treeSnapshot(root);
    const dir = store.storeDir(root);
    const base = { argv, cwd: root, snapshot, dir };

    const notFound = "Error: Cannot find module 'acorn-walk'\n  code: 'MODULE_NOT_FOUND',\n";
    const crashed = await store.lintResult({ ...base, run: async () => ({ status: 1, stdout: '', stderr: notFound, ms: 40 }) });
    assert.equal(crashed.cached, false);
    assert.equal(store.readRecord(dir, crashed.key), null, 'a MODULE_NOT_FOUND FAIL stores nothing');

    const fatal = '[split-file] FATAL: acorn/acorn-walk is not installed in pkg/node_modules\n';
    assert.equal(store.isStorable({ status: 1, stdout: fatal, stderr: '' }), false, 'a deps-missing FATAL is not storable');
    assert.equal(store.isStorable({ status: 1, stdout: '  - lib/x.js:3 violation\n', stderr: '' }), true, 'a real violation FAIL is still storable');
    assert.equal(store.isStorable({ status: 0, stdout: notFound, stderr: '' }), true, 'a PASS that merely prints the words is storable');

 // A record written before the refusal existed is served as a miss.
    store.writeRecord(dir, crashed.key, { argv, status: 1, ms: 40, stdout: '', stderr: notFound, at: new Date().toISOString() });
    assert.ok(fs.existsSync(store.recordPath(dir, crashed.key)));
    assert.equal(store.readRecord(dir, crashed.key), null, 'a stored env crash is a miss on read');
    const rerun = await store.lintResult({ ...base, run: async () => ({ status: 0, stdout: 'fine\n', stderr: '', ms: 5 }) });
    assert.equal(rerun.cached, false, 'the stale crash is not served; the entry runs live');
    assert.equal(store.readRecord(dir, rerun.key).status, 0, 'and the live PASS overwrites it');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- retention: the store's own hit mark, and the prune rule -------------------------------

const HOUR = 60 * 60 * 1000;

// A record file written by hand, with its last-use (atime) and write (mtime) times set from now:
// `atimeAgo` alone gives an ordinary written-and-served record, and the two together pin
// `lastUse = max(atime, mtime)`. Times between one and 24 hours old are deliberate where a read must
// not move atime on its own (a relatime mount updates atime only when it is behind mtime, or a day
// old), so the only writer of atime in these fixtures is the store itself.
function syntheticRecord(dir, key, { body = 'IDLE', atimeAgo, mtimeAgo = atimeAgo } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${key}.json`);
  fs.writeFileSync(file, body);
  const now = Date.now();
  fs.utimesSync(file, new Date(now - atimeAgo), new Date(now - mtimeAgo));
  return file;
}

test('a serve stamps the record\'s atime, leaves its bytes and its mtime alone, and is throttled to once an hour', async () => {
  const root = makeRepo();
  try {
    writeFixture(root, 'scripts/x.js', "process.stdout.write('X-RAN\\n');\n");
    commitAll(root, 'fixture');
    const argv = nodeArg('scripts/x.js');
    const snapshot = store.treeSnapshot(root);
    const dir = store.storeDir(root);
    const base = { argv, cwd: root, snapshot, dir };
    const neverRun = async () => { throw new Error('the entry ran on a cache hit'); };

    const miss = await store.lintResult({ ...base, run: async () => ({ status: 0, stdout: 'X-RAN\n', stderr: '', ms: 5 }) });
    assert.equal(miss.cached, false);
    const file = store.recordPath(dir, miss.key);
 // Written six hours ago and read three hours ago: outside the throttle window, and NEWER than the
 // write time, so a plain read cannot move atime on a relatime mount.
    fs.utimesSync(file, new Date(Date.now() - 3 * HOUR), new Date(Date.now() - 6 * HOUR));
    const before = fs.statSync(file);
    const bytesBefore = fs.readFileSync(file);

    const hit = await store.lintResult({ ...base, run: neverRun });
    assert.equal(hit.cached, true);
    const afterHit = fs.statSync(file);
    assert.ok(afterHit.atimeMs - before.atimeMs > 2 * HOUR, 'the serve moved atime forward to now');
 // utimes cannot leave mtime alone (Node exposes no UTIME_OMIT): the store writes the same time back,
 // and a Number-of-seconds round trip can shave a microsecond off an APFS sub-millisecond time.
    assert.ok(Math.abs(afterHit.mtimeMs - before.mtimeMs) < 1,
      `mtime -- the write time \`stats\` reports -- is untouched (${before.mtimeMs} -> ${afterHit.mtimeMs})`);
    assert.equal(afterHit.size, before.size, 'and so is the record size');
    assert.deepEqual(fs.readFileSync(file), bytesBefore, 'a hit never rewrites the record');

 // A second serve inside the hour: the throttle is what keeps a hot entry at one utimes per hour.
    const again = await store.lintResult({ ...base, run: neverRun });
    assert.equal(again.cached, true);
    assert.ok(fs.statSync(file).atimeMs - afterHit.atimeMs < 2000, 'a second hit inside the hour does not re-stamp');

 // ...and the window is a window, not a one-shot: exactly at the boundary the store stamps again.
    assert.equal(store.stampHit(dir, miss.key, afterHit.atimeMs + 30 * 60 * 1000), false, '30 minutes later: still throttled');
    assert.equal(store.stampHit(dir, miss.key, afterHit.atimeMs + 2 * HOUR), true, 'two hours later: stamped');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pruneStore evicts idle records, keeps recently used ones, and never touches a non-record file or a symlink', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-result-prune-'));
  try {
    const dir = path.join(root, 'store');
    const idle = syntheticRecord(dir, 'aa'.repeat(32), { body: 'IDLE', atimeAgo: 100 * HOUR });
    const fresh = syntheticRecord(dir, 'bb'.repeat(32), { body: 'FRESH', atimeAgo: 0 });
 // Written long ago but SERVED recently: `lastUse = max(atime, mtime)` is what keeps it.
    const servedLate = syntheticRecord(dir, 'cc'.repeat(32), { body: 'SERVED-LATE', atimeAgo: 0, mtimeAgo: 200 * HOUR });
    const other = path.join(dir, 'notes.txt');
    fs.writeFileSync(other, 'not a record\n');
    const target = path.join(root, 'target.json');
    fs.writeFileSync(target, '{}\n');
    const link = path.join(dir, `${'dd'.repeat(32)}.json`);
    fs.symlinkSync(target, link);

    const pruned = store.pruneStore(dir, { now: Date.now() });
    assert.equal(pruned.scanned, 3, 'the three records are what it looked at');
    assert.equal(pruned.removedIdle, 1);
    assert.equal(pruned.removedForSize, 0);
    assert.equal(pruned.bytesBefore, 'IDLE'.length + 'FRESH'.length + 'SERVED-LATE'.length);
    assert.equal(pruned.bytesAfter, 'FRESH'.length + 'SERVED-LATE'.length);
    assert.equal(fs.existsSync(idle), false, 'the record nobody used for 100 h is gone');
    assert.ok(fs.existsSync(fresh) && fs.existsSync(servedLate), 'recently used records stay');
    assert.ok(fs.existsSync(other), 'a file that is not a record is never touched');
    assert.ok(fs.lstatSync(link).isSymbolicLink() && fs.existsSync(target), 'a symlink is never followed or removed');

 // A dry run reports the same eviction and deletes nothing.
    const dryIdle = syntheticRecord(dir, 'ee'.repeat(32), { body: 'IDLE', atimeAgo: 100 * HOUR });
    const dry = store.pruneStore(dir, { dryRun: true, now: Date.now() });
    assert.equal(dry.removedIdle, 1);
    assert.equal(dry.bytesBefore, 'IDLE'.length + 'FRESH'.length + 'SERVED-LATE'.length);
    assert.equal(dry.bytesAfter, 'FRESH'.length + 'SERVED-LATE'.length);
    assert.ok(fs.existsSync(dryIdle), '--dry-run removes nothing');

 // The idle bound is an option (and an env knob): a limit above the record's age keeps it.
    assert.equal(store.pruneStore(dir, { maxIdleMs: 1000 * HOUR, now: Date.now() }).removedIdle, 0);
    process.env.LINT_RESULT_MAX_IDLE_HOURS = '1';
    try {
      assert.equal(store.pruneLimits().maxIdleMs, HOUR, 'the env knob is a number of hours');
      assert.equal(store.pruneStore(dir, { now: Date.now() }).removedIdle, 1, 'a 100 h idle record is over a 1 h limit');
    } finally {
      delete process.env.LINT_RESULT_MAX_IDLE_HOURS;
    }
    process.env.LINT_RESULT_MAX_MB = '0';
    try {
      assert.equal(store.pruneLimits().maxBytes, store.DEFAULT_MAX_BYTES, 'a non-positive knob is the default');
    } finally {
      delete process.env.LINT_RESULT_MAX_MB;
    }

 // Over the size cap: least-recently-used first, and only until the cap is met.
    const cap = path.join(root, 'cap');
    const oldest = syntheticRecord(cap, '11'.repeat(32), { body: 'A'.repeat(100), atimeAgo: 10 * HOUR });
    const middle = syntheticRecord(cap, '22'.repeat(32), { body: 'B'.repeat(100), atimeAgo: 5 * HOUR });
    const newest = syntheticRecord(cap, '33'.repeat(32), { body: 'C'.repeat(100), atimeAgo: 1 * HOUR });
    const capped = store.pruneStore(cap, { maxBytes: 250, now: Date.now() });
    assert.equal(capped.scanned, 3);
    assert.equal(capped.removedIdle, 0);
    assert.equal(capped.removedForSize, 1, 'exactly enough LRU records to get under the cap');
    assert.equal(fs.existsSync(oldest), false);
    assert.ok(fs.existsSync(middle) && fs.existsSync(newest), 'the more recently used records survive');
    assert.ok(capped.bytesAfter <= 250 && capped.bytesAfter === 200);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('statsFor reports the last-use histogram and the hit-stamped share', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-result-stats-'));
  try {
    const dir = path.join(root, 'store');
    syntheticRecord(dir, '11'.repeat(32), { atimeAgo: 2 * HOUR });
 // Served after its write: atime well past mtime, and the most recent use of all.
    syntheticRecord(dir, '22'.repeat(32), { atimeAgo: 0, mtimeAgo: 30 * HOUR });
    syntheticRecord(dir, '33'.repeat(32), { atimeAgo: 40 * HOUR });

    const stats = store.statsFor(dir);
    assert.equal(stats.records, 3);
    assert.deepEqual(stats.lastUseBuckets, { '<1h': 1, '1-6h': 1, '6-24h': 0, '1-3d': 1, '>3d': 0 });
    assert.equal(stats.hitStamped, 1);
    assert.equal(stats.hitStampedShare, 1 / 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('lint-parallel prunes the store at most once an hour, and a prune failure never changes its exit code', async () => {
  const root = makeRepo();
  try {
    writeFixture(root, 'scripts/pass.js', "process.stdout.write('PASS-BODY\\n');\n");
    commitAll(root, 'fixture');
    const configPath = chainConfig(root, [nodeArg('scripts/pass.js')]);
    const dir = store.storeDir(root);
    const marker = path.join(dir, '.last-prune');

    const first = await runMain({ root, configPath });
    assert.equal(first.exitCode, 0);
    assert.ok(Number.isFinite(Number(fs.readFileSync(marker, 'utf8'))), 'the run claimed the store for this hour');
    assert.ok(Math.abs(Date.now() - Number(fs.readFileSync(marker, 'utf8'))) < 60000);

 // An idle record that appears BETWEEN runs: the second run is inside the claimed hour, so the
 // store is not walked at all and the record survives.
    const idle = syntheticRecord(dir, 'ab'.repeat(32), { atimeAgo: 100 * HOUR });
    const second = await runMain({ root, configPath });
    assert.equal(second.exitCode, 0);
    assert.ok(fs.existsSync(idle), 'inside the claimed hour the store is never walked');

 // Backdate the marker -- the next run owns the store again and takes that record away.
    fs.writeFileSync(marker, `${Date.now() - 2 * HOUR}\n`);
    const third = await runMain({ root, configPath });
    assert.equal(third.exitCode, 0);
    assert.equal(fs.existsSync(idle), false, 'an hour later the idle record is pruned');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a store past the entry bound is skipped and named, never walked', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-result-bigstore-'));
  const originalError = console.error;
  const errLines = [];
  try {
    const dir = path.join(root, 'store');
    syntheticRecord(dir, 'aa'.repeat(32), { atimeAgo: 100 * HOUR });
    syntheticRecord(dir, 'bb'.repeat(32), { atimeAgo: 100 * HOUR });
    console.error = (...args) => { errLines.push(args.join(' ')); };
    opportunisticPrune(dir, Date.now(), 1);
    console.error = originalError;
    assert.equal(errLines.length, 1, errLines.join(' | '));
    assert.match(errLines[0], /result store prune skipped: 2 entries in .* \(over 1\)/);
    assert.equal(fs.existsSync(path.join(dir, '.last-prune')), false, 'a skipped store is neither claimed nor walked');
  } finally {
    console.error = originalError;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a prune failure prints one stderr line and never changes lint-parallel\'s exit code', async () => {
  const root = makeRepo();
  try {
    writeFixture(root, 'scripts/pass.js', "process.stdout.write('PASS-BODY\\n');\n");
    commitAll(root, 'fixture');
    const configPath = chainConfig(root, [nodeArg('scripts/pass.js')]);
 // `<store>/.last-prune` as a DIRECTORY: reading it fails and writing it throws -- a prune failure
 // that is the same on every platform and for every uid, with no chmod involved.
    fs.mkdirSync(path.join(store.storeDir(root), '.last-prune'), { recursive: true });

    const result = await runMain({ root, configPath });
    assert.equal(result.exitCode, 0, 'the lint verdict decides the exit code, never the housekeeping');
    assert.match(result.lines.join('\n'), /\[lint-parallel\] PASS .*scripts\/pass\.js/);
    const failures = result.errLines.filter((line) => line.includes('result store prune failed'));
    assert.equal(failures.length, 1, `exactly one stderr line: ${result.errLines.join(' | ')}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- start order: the pool runs its longest entries first ----------------------------------
//
// The pool claims its scripts in the order it is handed them, so config order meant the CTM chain's
// longest entry (../tools/stabilization-lint.js, and LAST in lint-chain.json) started last. These tests pin the replacement rule through `main`: START order
// comes from `<store>/durations.json`, and every printed row stays in CONFIG order.

// Appends its own name to a log OUTSIDE the repo the moment it starts: writing it never moves the
// tree the entry is keyed on, and with a one-worker pool the log IS the start order.
const MARKER_SCRIPT = [
  "'use strict';",
  "const fs = require('node:fs');",
  "fs.appendFileSync(process.argv[2], `${process.argv[3]}\\n`);",
  '',
].join('\n');

function markerArgv(log, name) {
  return [process.execPath, 'scripts/marker.js', log, name];
}

// The names the run STARTED, in the order the fixture scripts appended them.
function startOrder(log) {
  return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
}

// The entry names of the printed verdict rows, in the order they were printed.
function rowOrder(lines) {
  return lines
    .map((line) => /^\[lint-parallel\] (?:PASS|FAIL) .*marker\.js \S+ (\w+) \(\d+ms\)$/.exec(line))
    .filter(Boolean)
    .map((match) => match[1]);
}

test('a 1-worker pool starts the longest measured entry first, and the report stays in config order', async () => {
  const root = makeRepo();
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-order-log-'));
  const log = path.join(logDir, 'order.log');
  try {
    writeFixture(root, 'scripts/marker.js', MARKER_SCRIPT);
    commitAll(root, 'fixture');
    const a = markerArgv(log, 'A');
    const b = markerArgv(log, 'B');
    const c = markerArgv(log, 'C');
 // Config order is A, B, C. The index says C is the slow one and A the next; B has no history.
    seedDurations(root, { [c.join(' ')]: 300, [a.join(' ')]: 100 });
    const configPath = chainConfig(root, [a, b, c]);

    const run = await runMain({ root, configPath, argv: ['--config', configPath, '--workers', '1'] });
    assert.match(run.lines.join('\n'), /\[lint-parallel\] using 1 workers/);
    assert.equal(run.exitCode, 0);
    assert.deepEqual(startOrder(log), ['C', 'A', 'B'],
      'longest first, then the shorter measured entry, then the history-less entry');
    assert.deepEqual(rowOrder(run.lines), ['A', 'B', 'C'], 'the report is still config order');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(logDir, { recursive: true, force: true });
  }
});

test('equal measured times keep config order, and history-less entries run last', async () => {
  const root = makeRepo();
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-order-ties-'));
  const log = path.join(logDir, 'order.log');
  try {
    writeFixture(root, 'scripts/marker.js', MARKER_SCRIPT);
    commitAll(root, 'fixture');
    const a = markerArgv(log, 'A');
    const b = markerArgv(log, 'B');
    const c = markerArgv(log, 'C');
 // A and B are EQUAL: the order must be A then B, not whichever the sort happened to visit first.
    seedDurations(root, { [b.join(' ')]: 100, [a.join(' ')]: 100 });
    const configPath = chainConfig(root, [a, b, c]);

    const run = await runMain({ root, configPath, argv: ['--config', configPath, '--workers', '1'] });
    assert.equal(run.exitCode, 0);
    assert.deepEqual(startOrder(log), ['A', 'B', 'C'], 'a tie keeps config order; no history runs last');
    assert.deepEqual(rowOrder(run.lines), ['A', 'B', 'C']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(logDir, { recursive: true, force: true });
  }
});

test('a corrupt durations index is reported once, runs in config order and never changes the exit code', async () => {
  const root = makeRepo();
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-order-corrupt-'));
  const log = path.join(logDir, 'order.log');
  try {
    writeFixture(root, 'scripts/marker.js', MARKER_SCRIPT);
    commitAll(root, 'fixture');
    const a = markerArgv(log, 'A');
    const b = markerArgv(log, 'B');
    const c = markerArgv(log, 'C');
    const dir = path.join(root, '.git', 'lint-results');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'durations.json'), '{ not json at all\n');
    const configPath = chainConfig(root, [a, b, c]);

    const run = await runMain({ root, configPath, argv: ['--config', configPath, '--workers', '1'] });
    assert.equal(run.exitCode, 0, 'a broken hint is never a lint failure');
    assert.deepEqual(startOrder(log), ['A', 'B', 'C'], 'no history means config order');
    assert.deepEqual(rowOrder(run.lines), ['A', 'B', 'C']);
    const reported = run.errLines.filter((line) => line.includes('corrupt durations index'));
    assert.equal(reported.length, 1, `exactly one stderr line: ${run.errLines.join(' | ')}`);
 // ...and the run's own merge heals the file it could not read.
    assert.deepEqual(Object.keys(durationsIndex(root)).sort(), [a.join(' '), b.join(' '), c.join(' ')].sort());
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(logDir, { recursive: true, force: true });
  }
});

test('durations.json holds each live run\'s ms, and a cached run never rewrites it', async () => {
  const root = makeRepo();
  try {
    writeFixture(root, 'scripts/a.js', "process.stdout.write('A-RAN\\n');\n");
    writeFixture(root, 'scripts/b.js', "process.stdout.write('B-RAN\\n');\n");
    commitAll(root, 'fixture');
    const a = nodeArg('scripts/a.js');
    const b = nodeArg('scripts/b.js');
    const configPath = chainConfig(root, [a, b]);

    const first = await runMain({ root, configPath });
    assert.equal(first.exitCode, 0);
    const seeded = durationsIndex(root);
    assert.deepEqual(Object.keys(seeded).sort(), [a.join(' '), b.join(' ')].sort(), 'both live runs were recorded');
    assert.ok(Number.isInteger(seeded[a.join(' ')].ms) && seeded[a.join(' ')].ms >= 0);
    assert.match(seeded[a.join(' ')].at, /^\d{4}-\d{2}-\d{2}T/);

 // A stale reading stood in for both entries; a run served entirely from the store never reached
 // the pool, so it must not replace a time it did not measure.
    seedDurations(root, { [a.join(' ')]: 123456, [b.join(' ')]: 123456 });
    const second = await runMain({ root, configPath });
    assert.equal(second.exitCode, 0);
    assert.match(second.lines.join('\n'), /\[lint-parallel\] result store: 2 of 2 served from /);
    assert.deepEqual(durationsIndex(root), {
      [a.join(' ')]: { ms: 123456, at: new Date(0).toISOString() },
      [b.join(' ')]: { ms: 123456, at: new Date(0).toISOString() },
    }, 'a served result is not a measurement');

 // ...and a LIVE run replaces the stale reading with the time it just measured.
    const third = await runMain({ root, configPath, cache: '0' });
    assert.equal(third.exitCode, 0);
    const live = durationsIndex(root);
    assert.notEqual(live[a.join(' ')].ms, 123456, 'the live run overwrote the stale reading');
    assert.ok(Number.isInteger(live[b.join(' ')].ms));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the store\'s own pruning never removes the durations index', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-result-durations-prune-'));
  try {
    const dir = path.join(root, 'store');
    syntheticRecord(dir, 'aa'.repeat(32), { body: 'IDLE', atimeAgo: 100 * HOUR });
    const durations = store.durationsPath(dir);
    fs.writeFileSync(durations, '{"cmd":{"ms":7,"at":"1970-01-01T00:00:00.000Z"}}\n');
    fs.writeFileSync(path.join(dir, '.last-prune'), '1\n');

    const pruned = store.pruneStore(dir, { now: Date.now() });
    assert.equal(pruned.scanned, 1, 'only a `<64 hex>.json` record is ever scanned');
    assert.equal(pruned.removedIdle, 1, 'the idle record is still evicted');
    assert.ok(fs.existsSync(durations), 'the start-order index is not a record and is never pruned');
    assert.ok(fs.existsSync(path.join(dir, '.last-prune')), 'and neither is the prune marker');
    assert.deepEqual(store.readDurations(dir), { cmd: { ms: 7, at: '1970-01-01T00:00:00.000Z' } });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


// The closure follows a bare specifier into one of the repository's own workspace packages (the OSS
// export requires `@memda/shared/x` where tools writes `../../shared/x`), and never into a third-party
// dependency under node_modules/ (<sha>).
test('scriptClosure follows a workspace-package require and stops at a third-party one', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lint-closure-ws-')));
  try {
    const write = (rel, text) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    };
    write('ws/common/package.json', JSON.stringify({ name: '@fixture/common', version: '0.0.0' }));
    write('ws/common/util.js', "module.exports = 1;\n");
    write('node_modules/third-party/package.json', JSON.stringify({ name: 'third-party', version: '0.0.0', main: 'index.js' }));
    write('node_modules/third-party/index.js', "module.exports = 2;\n");
    fs.mkdirSync(path.join(root, 'node_modules', '@fixture'), { recursive: true });
    fs.symlinkSync(path.join(root, 'ws', 'common'), path.join(root, 'node_modules', '@fixture', 'common'), 'dir');
    write('ws/tool/scripts/check.js', [
      "const util = require('@fixture/common/util');",
      "const dep = require('third-party');",
      "const fsBuiltin = require('node:fs');",
      "const missing = require('@fixture/absent');",
      'module.exports = { util, dep, fsBuiltin, missing };',
      '',
    ].join('\n'));
    const closure = [...store.scriptClosure(path.join(root, 'ws/tool/scripts/check.js'), root)]
      .map((abs) => path.relative(root, abs).split(path.sep).join('/'))
      .sort();
    assert.deepEqual(closure, ['ws/common/util.js', 'ws/tool/scripts/check.js']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

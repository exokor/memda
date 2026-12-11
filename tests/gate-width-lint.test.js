'use strict';

// tools/gate-width-lint.js makes "no process on the gate's path chooses its own
// width" enforceable --
// Rule A: every `node --test` on the three gate-lineage shell files must be
// wrapped by with-test-slots.js; Rule B: os.availableParallelism( may only
// appear in the allowlisted files. Copies the three real shell files into a
// temp dir, plants one bare `node --test` line, and checks the lint FAILS,
// naming the file:line -- then runs it against the real tree and checks OK.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binScript, binDirName } = require('../packages/shared/repo-root');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
// Every path and expectation below names this repo's own bin directory through it, never a literal.
const REPO_BIN_DIR = binDirName(__dirname);
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const BIN = binScript('gate-width-lint.js', __dirname, { root: REPO_ROOT });

const SHELL_FILES = [
  'tools/test-gate.sh',
  'tools/pre-commit-hook.sh',
];

function makeTmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gate-width-lint-'));
}

// Materializes just enough of the real tree for the lint to have something to
// scan: the three shell files (copied verbatim from this repo), an empty
// allowlist, and empty tools/ dirs so Rule B's scan doesn't explode on a
// missing directory.
function materializeCleanTree(tmpRoot) {
  for (const rel of SHELL_FILES) {
    const src = path.join(REPO_ROOT, rel);
    // tools/nightly-gate.sh is ROUTED AWAY from the OSS export (it ships no tools/nightly-gate.sh),
    // so a shell file this tree does not carry is skipped rather than fatal. The real tree has all
    // three, and the lint tolerates a missing one (scanShellFile returns), so this stays honest.
    if (!fs.existsSync(src)) continue;
    const dest = path.join(tmpRoot, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
  fs.mkdirSync(path.join(tmpRoot, 'lint'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'lint', 'gate-width.allow.json'), JSON.stringify({ availableParallelism: [] }));
  fs.mkdirSync(path.join(tmpRoot, 'tools'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'packages', 'ctm', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'packages', 'agent', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'packages', 'agent', 'tests'), { recursive: true });
}

function run(root) {
  return spawnSync(process.execPath, [BIN, '--root', root], { encoding: 'utf8' });
}

test('plants a bare `node --test` line in a copy of test-gate.sh -> FAIL naming file:line', () => {
  const tmpRoot = makeTmpRoot();
  try {
    materializeCleanTree(tmpRoot);
    const gatePath = path.join(tmpRoot, REPO_BIN_DIR, 'test-gate.sh');
    const original = fs.readFileSync(gatePath, 'utf8');
    const plantedLineText = 'run_phase "planted" "cd /tmp && node --test tests/some.test.js"';
    fs.writeFileSync(gatePath, `${original}\n${plantedLineText}\n`);
    const plantedLineNo = original.split('\n').length + 1;

    const result = run(tmpRoot);

    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, new RegExp(`\\[gate-width-lint\\] FAIL ${REPO_BIN_DIR}/test-gate\\.sh:\\d+`));
    assert.match(result.stdout + result.stderr, new RegExp(`${REPO_BIN_DIR}/test-gate\\.sh:${plantedLineNo}\\b`));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// A bash line continuation must not let a bare `node --test` evade Rule A by
// splitting across physical lines.
test('a bare `node --test` split across a bash line continuation still FAILs, naming the starting line', () => {
  const tmpRoot = makeTmpRoot();
  try {
    materializeCleanTree(tmpRoot);
    const gatePath = path.join(tmpRoot, REPO_BIN_DIR, 'test-gate.sh');
    const original = fs.readFileSync(gatePath, 'utf8');
    const plantedLines = 'run_phase "planted-continuation" "cd /tmp && node \\\n  --test tests/some.test.js"';
    fs.writeFileSync(gatePath, `${original}\n${plantedLines}\n`);
    const plantedStartLine = original.split('\n').length + 1;

    const result = run(tmpRoot);

    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, new RegExp(`\\[gate-width-lint\\] FAIL ${REPO_BIN_DIR}/test-gate\\.sh:${plantedStartLine}\\b`));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// A continuation-split invocation that IS wrapped on the same logical line
// (the with-test-slots.js mention on the first physical line, before the
// continued `--test`) must not FAIL.
test('a `node --test` wrapped by with-test-slots.js, split across a bash line continuation, does NOT fail', () => {
  const tmpRoot = makeTmpRoot();
  try {
    materializeCleanTree(tmpRoot);
    const gatePath = path.join(tmpRoot, REPO_BIN_DIR, 'test-gate.sh');
    const wrappedLines = 'node tools/with-test-slots.js --phase x -- node \\\n  --test tests/foo.test.js';
    fs.appendFileSync(gatePath, `\n${wrappedLines}\n`);

    const result = run(tmpRoot);

    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('a `node --test` wrapped by with-test-slots.js on the same line does NOT fail', () => {
  const tmpRoot = makeTmpRoot();
  try {
    materializeCleanTree(tmpRoot);
    const gatePath = path.join(tmpRoot, REPO_BIN_DIR, 'test-gate.sh');
    fs.appendFileSync(gatePath, "\nnode tools/with-test-slots.js --phase x -- node --test tests/foo.test.js\n");

    const result = run(tmpRoot);

    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('os.availableParallelism( outside the allowlist FAILs; inside it, OK', () => {
  const tmpRoot = makeTmpRoot();
  try {
    materializeCleanTree(tmpRoot);
    fs.writeFileSync(path.join(tmpRoot, REPO_BIN_DIR, 'rogue-width.js'), "const n = os.availableParallelism();\n");

    const failResult = run(tmpRoot);
    assert.equal(failResult.status, 1, failResult.stdout + failResult.stderr);
    assert.match(failResult.stdout + failResult.stderr, new RegExp(`\\[gate-width-lint\\] FAIL ${REPO_BIN_DIR}/rogue-width\\.js:1`));

    fs.writeFileSync(path.join(tmpRoot, 'lint', 'gate-width.allow.json'), JSON.stringify({ availableParallelism: [`${REPO_BIN_DIR}/rogue-width.js`] }));
    const okResult = run(tmpRoot);
    assert.equal(okResult.status, 0, okResult.stdout + okResult.stderr);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// Render shards are admitted by the broker: the selected-browser script may not fan its shards out
// with Promise.all over execute( -- that is the pre-admission "every shard at once under one lease" shape.
test('tools/test-browser-selection.js with a Promise.all over execute( FAILs naming the line; the real script is OK', () => {
  const tmpRoot = makeTmpRoot();
  try {
    materializeCleanTree(tmpRoot);
    const target = path.join(tmpRoot, REPO_BIN_DIR, 'test-browser-selection.js');
    fs.copyFileSync(binScript('test-browser-selection.js', __dirname, { root: REPO_ROOT }), target);
    const clean = run(tmpRoot);
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);

    const planted = [
      "'use strict';",
      '// Promise.all(plan.map(() => execute(a))) in a comment is not code',
      'async function go(plan, execute) {',
      '  return Promise.all(plan.map(async (shard) => {',
      '    return await execute(process.execPath, shard);',
      '  }));',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(target, planted);
    const result = run(tmpRoot);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, new RegExp(`\\[gate-width-lint\\] FAIL ${REPO_BIN_DIR}/test-browser-selection\\.js:4 `));
    assert.doesNotMatch(result.stdout + result.stderr, /test-browser-selection\.js:2 /);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// Direct unit test of Rule D (requires the module, so the impact graph links this test to the lint).
test('scanBrowserSelection: a Promise.all over execute( yields exactly one violation naming file and line; the queue shape yields none', () => {
  const { scanBrowserSelection } = require('../tools/gate-width-lint');
  const tmpRoot = makeTmpRoot();
  try {
    const rel = `${REPO_BIN_DIR}/fixture-selection.js`;
    fs.mkdirSync(path.join(tmpRoot, REPO_BIN_DIR), { recursive: true });
    const fanOut = [
      "'use strict';",
      'async function go(plan, execute) {',
      '  return Promise.all(plan.map(async (shard) => {',
      '    await execute(process.execPath, shard);',
      '  }));',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpRoot, rel), fanOut);
    const bad = [];
    scanBrowserSelection(tmpRoot, bad, rel);
    assert.equal(bad.length, 1);
    assert.equal(bad[0].file, rel);
    assert.equal(bad[0].line, 3);

    const queueShape = [
      "'use strict';",
      'async function go(queue, runners, runShard) {',
      '  const drain = async () => { while (queue.length) await runShard(queue.shift()); };',
      '  runners.push(drain());',
      '  await Promise.all(runners);',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpRoot, rel), queueShape);
    const good = [];
    scanBrowserSelection(tmpRoot, good, rel);
    assert.deepEqual(good, []);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Rule E: duplicated browser shard vector literals FAIL; a selection script that omits the constants FAILs; the consuming shape is OK', () => {
  const { scanBrowserShardVector } = require('../tools/gate-width-lint');
  const tmpRoot = makeTmpRoot();
  try {
    fs.mkdirSync(path.join(tmpRoot, REPO_BIN_DIR), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, REPO_BIN_DIR, 'with-test-slots.js'), 'const M = 3 * 1024 ** 3;\n');
    fs.writeFileSync(path.join(tmpRoot, REPO_BIN_DIR, 'test-browser-selection.js'), "const { BROWSER_SHARD_CPU_SLOTS, BROWSER_SHARD_MEMORY_BYTES } = require('./with-test-slots');\n");
    const ok = [];
    scanBrowserShardVector(tmpRoot, ok);
    assert.deepEqual(ok, []);

    fs.writeFileSync(path.join(tmpRoot, REPO_BIN_DIR, 'other.js'), "'use strict';\nconst m = 1536 * 1024 * 1024;\n");
    fs.writeFileSync(path.join(tmpRoot, REPO_BIN_DIR, 'test-browser-selection.js'), 'const x = 3 * 1024 ** 3;\n');
    const bad = [];
    scanBrowserShardVector(tmpRoot, bad);
    assert.deepEqual(bad.map((v) => [v.file, v.line]).sort(), [[`${REPO_BIN_DIR}/other.js`, 2], [`${REPO_BIN_DIR}/test-browser-selection.js`, 1], [`${REPO_BIN_DIR}/test-browser-selection.js`, 1]].sort());
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('the real tree passes', () => {
  const result = run(REPO_ROOT);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /\[gate-width-lint\] OK/);
});

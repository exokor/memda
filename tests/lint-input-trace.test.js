'use strict';

// The preload tracer and the undeclared-read checker, on a fixture small enough to run in the
// fast tier.
//
// The tracer (tools/lint-input-trace.js) is the evidence the whole worker package rests on: the
// declarations in the three `lint/lint-chain.json` files are nothing but a trace, generalized. This
// file proves the two halves that can be proved cheaply, in a child process rather than in-process so
// the preload path itself is exercised:
//
//   * the trace records an fs read of a DECLARED input and one of an UNDECLARED input, a directory
//     listing (in `dirs`, not `reads`), and a child spawn -- and a node child inherits the preload
//     through NODE_OPTIONS, so a script that shells out to node is traced too;
//   * the undeclared-read checker (undeclaredReads) reports exactly the undeclared read, naming the
//     file and the entry, and reports nothing for a declaration that covers it.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { undeclaredReads, matchesInputs, TRACER_PATH } = require('../tools/lint-input-trace.js');
// 'bin' in the tools checkout, 'tools' in the OSS export: a repo-root join must take the directory
// name from the resolver, never spell it (tools/repo-root-join-lint.js, tools/layout-literal-lint.js).
const { binScript, resolveAgentDir } = require('../packages/shared/repo-root.js');
const { projectDirs } = require('../tools/lib-repo-layout.js');

const REPO_ROOT = path.resolve(__dirname, '..');

// A throwaway repository-shaped directory: two files, a subdirectory, and a script that reads one of
// each kind, lists the subdirectory, and shells out to node for a third file.
function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-input-trace-'));
  fs.mkdirSync(path.join(root, 'data', 'listed'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'declared.txt'), 'declared\n');
  fs.writeFileSync(path.join(root, 'data', 'undeclared.txt'), 'undeclared\n');
  fs.writeFileSync(path.join(root, 'data', 'listed', 'child.txt'), 'child\n');
  fs.writeFileSync(path.join(root, 'data', 'listed', 'child-read.txt'), 'child read\n');
  const script = path.join(root, 'reader.js');
  fs.writeFileSync(script, [
    "'use strict';",
    "const fs = require('fs');",
    "const { spawnSync } = require('child_process');",
    "const dir = process.argv[2];",
    "fs.readFileSync(`${dir}/declared.txt`, 'utf8');",
    "fs.readFileSync(`${dir}/undeclared.txt`, 'utf8');",
    "fs.readdirSync(`${dir}/listed`);",
    "spawnSync(process.execPath, ['-e', \"require('fs').readFileSync(process.argv[1], 'utf8')\", `${dir}/listed/child-read.txt`], { encoding: 'utf8' });",
    '',
  ].join('\n'));
  return { root, script, tracePath: path.join(root, 'trace.json') };
}

function runTraced(fixture) {
  const result = spawnSync(process.execPath, ['-r', TRACER_PATH, fixture.script, path.join(fixture.root, 'data')], {
    env: { ...process.env, LINT_TRACE_OUT: fixture.tracePath },
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(result.status, 0, `the traced fixture exits 0 (stderr: ${result.stderr})`);
  return JSON.parse(fs.readFileSync(fixture.tracePath, 'utf8'));
}

test('the trace records reads, directory listings and spawns, and a node child inherits the preload', () => {
  const fixture = makeFixture();
  try {
    const trace = runTraced(fixture);
    const data = path.join(fixture.root, 'data');
    assert.ok(trace.reads.includes(path.join(data, 'declared.txt')), `declared read recorded: ${JSON.stringify(trace.reads)}`);
    assert.ok(trace.reads.includes(path.join(data, 'undeclared.txt')), 'undeclared read recorded');
    // A directory LISTING is evidence about the directory's children, so it is kept apart from reads.
    assert.ok(trace.dirs.includes(path.join(data, 'listed')), `listing recorded in dirs: ${JSON.stringify(trace.dirs)}`);
    assert.ok(!trace.reads.includes(path.join(data, 'listed')), 'a listing is not also reported as a read');
    assert.ok(trace.spawns.some((line) => line.includes('node')), `spawns recorded: ${JSON.stringify(trace.spawns)}`);
    // The child ran with the preload in NODE_OPTIONS, so ITS read is in the same trace.
    assert.ok(trace.reads.includes(path.join(data, 'listed', 'child-read.txt')), 'the node child’s read is traced too');
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('the undeclared-read checker reports the undeclared read, naming the file and the entry', () => {
  const fixture = makeFixture();
  try {
    const trace = runTraced(fixture);
    const entry = 'node reader.js data';
    const inputs = ['data/declared.txt', 'data/listed/*'];
    const problems = undeclaredReads({
      entry,
      repoRoot: fixture.root,
      inputs,
      reads: trace.reads,
      dirs: trace.dirs,
      // The script itself is the store's own closure digest, not a declared input -- exactly how
      // packages/ctm/tests-slow/lint-input-honesty.test.js calls this checker.
      closure: [fixture.script],
    });
    const texts = problems.map((problem) => `${problem.entry}: ${problem.reason}`);
    assert.equal(texts.length, 1, `exactly the undeclared read is reported: ${JSON.stringify(texts)}`);
    assert.match(texts[0], /data\/undeclared\.txt/);
    assert.match(texts[0], new RegExp(entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    // The declared read, the listing's children and the child process's read are all accounted for:
    // `data/declared.txt` by name and `data/listed/*` by the listing rule, which also covers the
    // file the spawned node child read under the same directory.
    assert.deepEqual(problems.map((problem) => problem.rel), ['data/undeclared.txt']);

    // A declaration that covers everything in the tree reports nothing, and so does the floor.
    const closure = [fixture.script];
    assert.deepEqual(undeclaredReads({ entry, repoRoot: fixture.root, inputs: ['data/**', 'reader.js'], reads: trace.reads, dirs: trace.dirs, closure }), []);
    assert.deepEqual(undeclaredReads({ entry, repoRoot: fixture.root, inputs: ['**'], reads: trace.reads, dirs: trace.dirs, closure }), []);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('the checker judges a listed directory on its children names, never on the directory path', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-input-trace-dir-'));
  try {
    fs.mkdirSync(path.join(root, 'data', 'listed'), { recursive: true });
    fs.writeFileSync(path.join(root, 'data', 'listed', 'child.txt'), 'x\n');
    const entry = 'node listing.js';
    // `data/listed` alone names the directory, not a child: the listing is not covered.
    const narrow = undeclaredReads({ entry, repoRoot: root, inputs: ['data/listed'], dirs: [path.join(root, 'data', 'listed')] });
    assert.equal(narrow.length, 1, JSON.stringify(narrow.map((p) => p.reason)));
    assert.match(narrow[0].reason, /children names/);
    // `data/listed/*` and `data/listed/**` both cover it.
    for (const glob of ['data/listed/*', 'data/listed/**']) {
      assert.deepEqual(undeclaredReads({ entry, repoRoot: root, inputs: [glob], dirs: [path.join(root, 'data', 'listed')] }), [], glob);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a read outside the repository root, or under node_modules, is not this declaration’s business', () => {
  const problems = undeclaredReads({
    entry: 'node x.js',
    repoRoot: REPO_ROOT,
    inputs: ['tools/*'],
    reads: [path.join(os.tmpdir(), 'outside.txt'), path.join(REPO_ROOT, 'node_modules', 'pkg', 'index.js'), path.join(REPO_ROOT, '.git', 'HEAD'), binScript('lint-input-trace.js', __dirname)],
    dirs: [],
  });
  assert.deepEqual(problems, [], JSON.stringify(problems));
});

test('matchesInputs is the store’s own glob matcher (tools/test-impact-graph.js#globRe)', () => {
  // The two directories the export moves are asked for, never spelled: a literal here is the thing
  // tools/layout-literal-lint.js exists to catch.
  const ctm = projectDirs(REPO_ROOT).ctm;
  const agent = path.relative(REPO_ROOT, resolveAgentDir(REPO_ROOT, { root: REPO_ROOT }));
  assert.ok(matchesInputs(`${ctm}/lib/x.js`, [`${ctm}/**`]));
  assert.ok(matchesInputs(`${ctm}/lib/x.js`, [`${ctm}/lib/*.js`]));
  assert.ok(matchesInputs('.gitattributes', ['*']));
  assert.ok(!matchesInputs(`${ctm}/lib/deep/x.js`, [`${ctm}/lib/*`]));
  assert.ok(!matchesInputs(`${agent}/lib/x.js`, [`${ctm}/**`]));
});

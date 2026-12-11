'use strict';

// The result store's key did not include the entry's PROJECT DIRECTORY, so one repository's three
// lint chains -- the agent package, the ctm package and the repository root -- all replay the SAME
// record for the same argv: the agent package's `npm run lint` and the root `npm run lint:oss` both
// printed
// the cached ctm chain's key and findings, so neither chain's own verdict was
// measured at all. (This file names its fixture directories `apps/one` and `apps/two` rather than any
// real package path: tools/layout-literal-lint.js reds a literal that spells either tree's layout.)
//
// Why argv was not enough: the three entries declare `inputs: ["**"]` (the chain's default when it
// declares none), so `inputsDigest` already covers the whole tree and the files argv names
// (`--config lint/file-size.config.json`, resolved against the entry's cwd) add nothing new to it.
// `closureDigest` resolves `../../tools/<script>.js` to the SAME file from every package directory
// too. With argv, the node major and both digests equal, the key was identical -- the directory was
// the only difference the key never saw.
//
// @test-inputs: ../tools/lint-result-store.js ../tools/lint-parallel.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { main: lintParallelMain } = require('../tools/lint-parallel.js');
const store = require('../tools/lint-result-store.js');
const { HostSlotBroker } = require('../tools/test-slot-broker.js');
const { DESCRIPTOR_ENV } = require('../tools/test-slot-delegation.js');
const { sanitizedGitEnv } = require('../tools/git-test-env.js');

// --- fixtures -----------------------------------------------------------------------------------

function git(args, cwd) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8' });
}

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-result-store-'));
  git(['init', '-q'], root);
  git(['config', 'user.name', 'Fixture'], root);
  git(['config', 'user.email', 'fixture@example.invalid'], root);
  git(['config', 'commit.gpgsign', 'false'], root);
  return root;
}

function writeFixture(root, rel, text) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}

function commitAll(root, message) {
  git(['add', '-A', '.'], root);
  git(['commit', '-q', '--no-verify', '-m', message], root);
}

// The entry both fixture chains declare, spelled EXACTLY as the real chains spell theirs: one argv
// string, resolved against whichever project directory the chain runs from.
const ENTRY = [process.execPath, '../../scripts/check.js', '--config', 'lint/check.config.json'];

// Every fixture package gets its own chain file that names THAT entry, so `entries[argv.join(' ')]`
// carries `inputs: ['**']` -- the declaration that made the old key project-blind.
function writeChain(root, project) {
  const config = path.join(root, project, 'lint-chain.json');
  fs.writeFileSync(config, `${JSON.stringify({
    scripts: [ENTRY],
    entries: {
      [ENTRY.join(' ')]: { remedy: 'fixture', inputs: ['**'] },
    },
  }, null, 2)}\n`);
  return config;
}

// A stand-in lint: it prints which directory it ran in, so a record replayed for the wrong project
// is visible in the output rather than only in the store.
const CHECK_SCRIPT = "process.stdout.write(`RAN:${require('node:path').basename(process.cwd())}\\n`);\n";

/**
 * Run the chain in `project` of the fixture, in-process, with a PRIVATE broker and only its own
 * console captured. `LINT_PARALLEL_WORKERS=1` keeps the fixture to one pooled run at a time; the
 * broker's scratch directory lives outside the fixture repo, which every `inputs: ['**']` entry would
 * otherwise digest.
 *
 * `runScriptImpl` is the runner's own spawn seam, so `ran` is exactly the set of entries this run
 * MEASURED: a record served from the store never reaches the pool.
 */
async function runChain({ root, project }) {
  const configPath = path.join(root, project, 'lint-chain.json');
  const brokerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-result-store-slots-'));
  let idle = 0;
  const broker = new HostSlotBroker({
    dir: brokerDir,
    capacity: 2,
    owner: { pid: process.pid, ppid: process.ppid, worktree: root, phase: 'lint-result-store-test' },
    cpus: () => {
      idle += 1000;
      return [{ times: { user: 0, nice: 0, sys: 0, idle, irq: 0 } }];
    },
    sampleMs: 1,
    admitIdleCores: 1.0,
  });

  const originalCwd = process.cwd();
  const originalLog = console.log;
  const prior = {
    cache: process.env.LINT_RESULT_CACHE,
    workers: process.env.LINT_PARALLEL_WORKERS,
    descriptor: process.env[DESCRIPTOR_ENV],
  };
  const lines = [];
  const ran = [];
  try {
    process.env.LINT_PARALLEL_WORKERS = '1';
    delete process.env[DESCRIPTOR_ENV];
    delete process.env.LINT_RESULT_CACHE;
    console.log = (...args) => { lines.push(args.join(' ')); };
    process.chdir(path.join(root, project));
    await lintParallelMain(['--config', configPath], {
      createBroker: () => broker,
      runScriptImpl: async (argv, cwd) => {
        ran.push(cwd);
        return { argv, status: 0, stdout: `RAN:${path.basename(cwd)}\n`, stderr: '', ms: 1, signal: null };
      },
    });
  } finally {
    if (prior.cache === undefined) delete process.env.LINT_RESULT_CACHE;
    else process.env.LINT_RESULT_CACHE = prior.cache;
    if (prior.workers === undefined) delete process.env.LINT_PARALLEL_WORKERS;
    else process.env.LINT_PARALLEL_WORKERS = prior.workers;
    if (prior.descriptor === undefined) delete process.env[DESCRIPTOR_ENV];
    else process.env[DESCRIPTOR_ENV] = prior.descriptor;
    console.log = originalLog;
    process.chdir(originalCwd);
    process.exitCode = undefined;
    fs.rmSync(brokerDir, { recursive: true, force: true });
  }
  return { lines, ran };
}

function servedFromStore(lines) {
  return lines.filter((line) => line.startsWith('  cached: '));
}

// --- the key itself -----------------------------------------------------------------------------

test('resultKey: the entry\'s project directory is part of the key', () => {
  const base = { argv: ['node', 'check.js'], nodeMajor: '22', closureDigest: 'c', inputsDigest: 'i' };
  assert.equal(store.resultKey({ ...base, projectDir: 'apps/one' }),
    store.resultKey({ ...base, projectDir: 'apps/one' }), 'the same entry keys the same');
  assert.notEqual(store.resultKey({ ...base, projectDir: 'apps/one' }),
    store.resultKey({ ...base, projectDir: 'apps/two' }),
    'two project directories are two entries even with argv, node major and both digests equal');
  assert.notEqual(store.resultKey(base), store.resultKey({ ...base, projectDir: 'apps/one' }),
    'a caller that names no directory does not collide with one that does');
});

test('projectDirOf: repo-root relative inside the tree, absolute outside it', () => {
  const root = path.resolve('/tmp/lint-result-store-probe');
  assert.equal(store.projectDirOf(path.join(root, 'apps', 'one'), root), 'apps/one');
  assert.equal(store.projectDirOf(root, root), '.');
  assert.equal(store.projectDirOf('/somewhere/else', root), '/somewhere/else');
});

test('entryKey: one argv from two project directories of one tree is two keys', () => {
  const root = makeRepo();
  try {
    writeFixture(root, 'scripts/check.js', CHECK_SCRIPT);
    writeFixture(root, 'apps/one/lint/check.config.json', '{}\n');
    writeFixture(root, 'apps/two/lint/check.config.json', '{}\n');
    commitAll(root, 'fixture');
    const keyIn = (project) => {
      const cwd = path.join(root, project);
      const snapshot = store.treeSnapshot(cwd);
      return store.entryKey({ argv: ENTRY, cwd, repoRoot: snapshot.root, inputs: ['**'], snapshot });
    };
    const a = keyIn('apps/one');
    assert.equal(a, keyIn('apps/one'), 'the same entry in the same directory is stable');
    assert.notEqual(a, keyIn('apps/two'), 'the same argv in another directory is another entry');
    assert.notEqual(a, keyIn('.'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- end to end: the collision the census reported -----------------------------------------------

test('row 13: the same argv in two project directories does not replay one record', async () => {
  const root = makeRepo();
  try {
    writeFixture(root, 'scripts/check.js', CHECK_SCRIPT);
    writeFixture(root, 'apps/one/lint/check.config.json', '{}\n');
    writeFixture(root, 'apps/two/lint/check.config.json', '{}\n');
    writeChain(root, 'apps/one');
    writeChain(root, 'apps/two');
    commitAll(root, 'fixture');

    const first = await runChain({ root, project: 'apps/one' });
    assert.deepEqual(servedFromStore(first.lines), [], 'an empty store serves nothing');
    assert.equal(first.ran.length, 1, 'the first run measures its own entry');
    assert.match(first.ran[0], /apps\/one$/, 'and measures it IN the project it was invoked from');

    const second = await runChain({ root, project: 'apps/two' });
    assert.deepEqual(servedFromStore(second.lines), [],
      'apps/two runs the same argv as apps/one but is not the same entry -- it must not replay its record');
    assert.equal(second.ran.length, 1, 'the second run measures its own entry');
    assert.match(second.ran[0], /apps\/two$/, 'in ITS project directory');

    const again = await runChain({ root, project: 'apps/one' });
    assert.equal(servedFromStore(again.lines).length, 1, 'the store still serves a repeat of the same entry');
    assert.deepEqual(again.ran, [], 'a served entry does not run');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

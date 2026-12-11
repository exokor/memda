'use strict';

// The lint result store lives at `<git-common-dir>/lint-results`, SHARED by every worktree of one
// clone, and its key is content over TRACKED files only (`store.entryKey`). Two worktrees at the same
// tracked content -- what `git worktree add` branches off one main look like -- share one key, so a
// FAIL measured in a worktree whose dependencies were NOT installed was replayed in a healthy
// worktree.
//
// The fix (`lint-parallel.js#reuseRecord`): a PASS is content-based and install-independent, so it is
// served as before; a FAIL is served only under the SAME worktree that wrote it (`worktree`, recorded by
// `storeMisses`). A FAIL with no `worktree` field -- written before the rule, or by a tool that does not
// set it -- is a miss, which also clears an already-poisoned record.
//
// @test-inputs: ../tools/lint-parallel.js ../tools/lint-result-store.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { main: lintParallelMain, reuseRecord } = require('../tools/lint-parallel.js');
const { HostSlotBroker } = require('../tools/test-slot-broker.js');
const { DESCRIPTOR_ENV } = require('../tools/test-slot-delegation.js');
const { sanitizedGitEnv } = require('../tools/git-test-env.js');

// --- the rule, driven directly ------------------------------------------------------------------

test('reuseRecord: a PASS is served; a FAIL only under the worktree that wrote it', () => {
  assert.equal(reuseRecord({ status: 0 }, '/wt/a'), true, 'a PASS is content-based and install-independent');
  assert.equal(reuseRecord({ status: 0, worktree: '/wt/b' }, '/wt/a'), true, 'even one written by another worktree');

  assert.equal(reuseRecord({ status: 1, worktree: '/wt/a' }, '/wt/a'), true, 'a FAIL in the same worktree is reused');
  assert.equal(reuseRecord({ status: 1, worktree: '/wt/b' }, '/wt/a'), false, 'a FAIL from another worktree is not');
  assert.equal(reuseRecord({ status: 1 }, '/wt/a'), false, 'a FAIL with no recorded worktree is not (also clears a poisoned record)');
  assert.equal(reuseRecord({ status: 1, worktree: null }, '/wt/a'), false, 'a non-string worktree is not');
});

// --- end to end over a real repo with a linked worktree -----------------------------------------

const scratch = [];
test.after(() => {
  for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
});

function git(args, cwd) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8' });
}

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-parallel-cache-'));
  scratch.push(root);
  git(['init', '-q'], root);
  git(['config', 'user.name', 'Fixture'], root);
  git(['config', 'user.email', 'fixture@example.invalid'], root);
  git(['config', 'commit.gpgsign', 'false'], root);
  git(['config', 'core.hooksPath', '/dev/null'], root);
  fs.writeFileSync(path.join(root, 'scripts-check.js'), "process.stdout.write('RAN\\n');\n");
  fs.writeFileSync(path.join(root, 'lint-chain.json'), `${JSON.stringify({
    scripts: [[process.execPath, 'scripts-check.js']],
    entries: { [[process.execPath, 'scripts-check.js'].join(' ')]: { inputs: ['**'], remedy: 'fixture' } },
  }, null, 2)}\n`);
  git(['add', '-A', '.'], root);
  git(['commit', '-q', '--no-verify', '-m', 'fixture'], root);
  return root;
}

// Run `main()` in-process, in `cwd`, with a PRIVATE broker and only its own console captured.
// `runScriptImpl` decides the entry's status (so a worktree can FAIL where another passes) and records
// each directory actually MEASURED -- a record served from the store never reaches it.
async function runMain({ cwd, runScriptImpl }) {
  const brokerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-parallel-cache-slots-'));
  scratch.push(brokerDir);
  let idle = 0;
  const broker = new HostSlotBroker({
    dir: brokerDir,
    capacity: 2,
    owner: { pid: process.pid, ppid: process.ppid, worktree: cwd, phase: 'lint-parallel-cache-test' },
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
  let exitCode;
  try {
    process.env.LINT_PARALLEL_WORKERS = '1';
    delete process.env[DESCRIPTOR_ENV];
    delete process.env.LINT_RESULT_CACHE;
    console.log = (...args) => { lines.push(args.join(' ')); };
    process.chdir(cwd);
    await lintParallelMain(['--config', path.join(cwd, 'lint-chain.json')], {
      createBroker: () => broker,
      runScriptImpl,
    });
    exitCode = process.exitCode;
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
  }
  return { lines, exitCode };
}

function storeFiles(root) {
  const dir = path.join(root, '.git', 'lint-results');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => /^[0-9a-f]{64}\.json$/.test(name)).map((name) => path.join(dir, name));
}

function recordFor(cwd, status, stdout) {
  return async (argv) => ({ argv, status, stdout, stderr: '', ms: 1, signal: null });
}

test('a FAIL cached by one worktree is not replayed in a linked worktree of the same clone', async () => {
  const main = makeRepo();
  const wt = `${main}-wt`;
  scratch.push(wt);
  git(['worktree', 'add', '-q', wt, 'HEAD'], main);

 // main: the entry FAILS and is stored under the shared key, naming `main` as its worktree.
  const first = await runMain({ cwd: main, runScriptImpl: recordFor(main, 1, 'ALPHA-FAIL\n') });
  assert.equal(first.exitCode, 1, 'the main worktree measures its own FAIL');
  assert.equal(storeFiles(main).length, 1, 'the FAIL is stored under the content key');

 // wt: SAME tracked content, so the SAME store key -- but the record belongs to another worktree, so it
 // must be measured again here (where it passes) rather than replayed as main's FAIL.
  const second = await runMain({ cwd: wt, runScriptImpl: recordFor(wt, 0, 'WT-PASS\n') });
  assert.equal(second.exitCode, 0, 'the linked worktree must not inherit the other worktree\'s FAIL');
  assert.doesNotMatch(second.lines.join('\n'), /cached: /, 'nothing is served from the store for this entry');
  assert.match(second.lines.join('\n'), /\[lint-parallel\] PASS .*scripts-check\.js/);
});

test('a FAIL record with no worktree field (a record the incident poisoned) is not served', async () => {
  const main = makeRepo();

 // Seed a FAIL record, then strip its `worktree` field -- exactly the shape the incident's
 // `…` record has (written before the rule existed).
  const first = await runMain({ cwd: main, runScriptImpl: recordFor(main, 1, 'POISONED-FAIL\n') });
  assert.equal(first.exitCode, 1);
  const [record] = storeFiles(main);
  assert.ok(record, 'a record was written');
  const parsed = JSON.parse(fs.readFileSync(record, 'utf8'));
  delete parsed.worktree;
  fs.writeFileSync(record, `${JSON.stringify(parsed)}\n`);

  const second = await runMain({ cwd: main, runScriptImpl: recordFor(main, 0, 'RE-MEASURED\n') });
  assert.equal(second.exitCode, 0, 'the un-attributed FAIL is re-measured, not replayed');
  assert.doesNotMatch(second.lines.join('\n'), /cached: /, 'the poisoned record is not served');
 // A PASS row prints the row only (a FAIL is the arm that reprints its transcript), so the proof the
 // entry RAN is the not-reused notice plus a green row.
  assert.match(second.lines.join('\n'), /not reusing a FAIL cached by another worktree \(unrecorded\)/);
  assert.match(second.lines.join('\n'), /\[lint-parallel\] PASS .*scripts-check\.js/);
 // ...and the re-measured run re-stores the record WITH its worktree attribution, so the poison is gone.
  const [rewritten] = storeFiles(main);
  assert.equal(JSON.parse(fs.readFileSync(rewritten, 'utf8')).worktree, main, 'the rewritten record names its worktree');
});

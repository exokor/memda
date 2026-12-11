'use strict';

// THE DECLARATION IS CHECKED AGAINST WHAT THE ENTRY ACTUALLY READS.
//
// tools/lint-result-store.js keys an entry on its declared `inputs` globs. A declaration that is
// narrower than the script's reads is a WRONG VERDICT: the store serves a stale PASS for a tree the
// script would have failed. Nothing inside the store can notice that -- the key is computed from the
// declaration, so a bad declaration is invisible to it -- so the check has to come from outside, and
// the only outside evidence is a trace of the run itself.
//
// This file re-runs every entry whose declaration is not `["**"]` under the preload tracer
// (tools/lint-input-trace.js) from its own project directory, then judges the trace with the tracer's
// own checker (`undeclaredReads`, the one consumer of the trace format):
//
//   * every file the entry read under the repository root, outside `node_modules/`, must match a
//     declared glob or be part of the entry's own script closure (which the store keys separately);
//   * a directory the entry LISTED is judged on its children's NAMES (`dir/*` or broader), never on
//     the directory path itself -- listing a directory is reading its entries.
//
// 900 s tier: the whole chain runs, and one entry alone (repo-root-join-lint) costs ~39 s. Run it as
//
//     node ../bin/run-test-suite.js --tier slow tests-slow/lint-input-honesty.test.js
//
// or, from the repository root:
//
//     (cd packages/ctm && node bin/run-test-suite.js --no-cache tests-slow/lint-input-honesty.test.js)
//
// The chain set is DERIVED (tools/lib-repo-layout.js, packages/shared/repo-root.js, plus a glob for a directory
// the layout table does not name -- the installer), never spelled: tools/layout-literal-lint.js forbids
// a project-directory literal in a test file.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { projectDirs, workspaceDirectories } = require('../../../tools/lib-repo-layout');
const { resolveAgentDir } = require('@memda/shared/repo-root');
const { undeclaredReads, TRACER_PATH } = require('../../../tools/lint-input-trace.js');
const { scriptClosure, scriptPathOf } = require('../../../tools/lint-result-store.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const CHAIN_NAME = 'lint-chain.json';
const TRACE_TIMEOUT_MS = 300000;
const TRACE_CONCURRENCY = 4;

// Every `<dir>/lint/lint-chain.json` this tree carries, as repository-relative paths: the layout
// table's projects, the agent dir from the path resolver, and a glob over the first-level directories
// so a chain in a directory the table does not name is still covered.
function chainFiles(root = REPO_ROOT) {
  const dirs = new Set([projectDirs(root).ctm, path.relative(root, resolveAgentDir(root, { root }))]);
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) if (entry.isDirectory()) dirs.add(entry.name);
  // A tree that DECLARES its workspaces (the OSS export: packages/*) nests its projects one level down,
  // where the first-level glob above cannot see them -- the export's installer chain went unchecked.
  for (const dir of workspaceDirectories(root).dirs || []) dirs.add(dir);
  const found = [];
  for (const dir of dirs) {
    const rel = path.join(dir, 'lint', CHAIN_NAME);
    if (fs.existsSync(path.join(root, rel))) found.push(rel.split(path.sep).join('/'));
  }
  return found.sort();
}

function readChain(rel, root = REPO_ROOT) {
  return JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
}

function projectDirOf(rel) {
  return path.posix.dirname(path.posix.dirname(rel));
}

// One entry, run under the preload tracer from its own project dir. The trace file lives under the
// system temp dir: an in-tree write is forbidden, and a trace is disposable evidence.
function traceEntry({ projectDir, argv, tracePath }) {
  return new Promise((resolve) => {
    try { fs.unlinkSync(tracePath); } catch { /* expected: nothing traced under this name yet */ }
    const child = spawn(argv[0], ['-r', TRACER_PATH, ...argv.slice(1)], {
      cwd: projectDir,
      env: { ...process.env, LINT_TRACE_OUT: tracePath },
      stdio: ['ignore', 'ignore', 'ignore'],
      timeout: TRACE_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    const done = (status) => {
      let trace = null;
      try {
        trace = JSON.parse(fs.readFileSync(tracePath, 'utf8'));
      } catch {
        /* REPORT: a missing trace is a failure of this check, named below, never a silent pass */
      }
      resolve({ status, trace });
    };
    child.on('error', () => done(null));
    child.on('close', (status) => done(status));
  });
}

// Every problem in one chain: one string per undeclared read, naming the entry and the path.
// Exported so a fixture chain can be judged without running a real one.
async function checkChainInputs({ rel, root = REPO_ROOT, traceDir }) {
  const chain = readChain(rel, root);
  const projectDir = path.join(root, projectDirOf(rel));
  const project = projectDirOf(rel);
  const entries = chain.entries || {};
  const jobs = [];
  (chain.scripts || []).forEach((argv, index) => {
    const entry = argv.join(' ');
    const meta = entries[entry] || {};
    const inputs = Array.isArray(meta.inputs) && meta.inputs.length ? meta.inputs : ['**'];
    // `["**"]` is the declared floor for an entry that reaches the tree through git: there is no
    // honest narrower declaration, and the chain says so explicitly with `editTime: false`.
    if (inputs.includes('**')) return;
    jobs.push({ index, argv, entry, inputs });
  });
  const problems = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < jobs.length) {
      const job = jobs[cursor];
      cursor += 1;
      const tracePath = path.join(traceDir, `${project.replace(/[^\w]/g, '_')}-${job.index}.json`);
      const { status, trace } = await traceEntry({ projectDir, argv: job.argv, tracePath });
      if (!trace) {
        problems.push(`${rel}: \`${job.entry}\` produced no trace (exit status ${status})`);
        continue;
      }
      const closure = scriptClosure(scriptPathOf(job.argv, projectDir), root);
      problems.push(...formatProblems(undeclaredReads({
        entry: job.entry,
        repoRoot: root,
        inputs: job.inputs,
        reads: trace.reads || [],
        dirs: trace.dirs || [],
        closure,
        isDirectory: (abs) => {
          try {
            return fs.statSync(abs).isDirectory();
          } catch {
            /* expected: a path that vanished between the run and this check is not a directory here */
            return false;
          }
        },
      })));
    }
  };
  await Promise.all(Array.from({ length: Math.min(TRACE_CONCURRENCY, jobs.length || 1) }, worker));
  return { problems, traced: jobs.length };
}

function formatProblems(problems) {
  return problems.map((problem) => `${problem.entry}: ${problem.reason}`);
}

const CHAINS = chainFiles();
const TRACE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-input-honesty-'));

test('the derived chain set is the real one (not vacuous)', () => {
  assert.ok(CHAINS.length >= 3, `expected at least three chains, got ${JSON.stringify(CHAINS)}`);
  for (const rel of CHAINS) assert.ok(fs.existsSync(path.join(REPO_ROOT, rel)), `${rel} exists`);
});

after(() => {
  fs.rmSync(TRACE_DIR, { recursive: true, force: true });
});

for (const rel of CHAINS) {
  test(`${rel}: every entry declares inputs (and every ["**"] entry declares editTime: false)`, () => {
    const chain = readChain(rel);
    const entries = chain.entries || {};
    const missing = [];
    for (const argv of chain.scripts || []) {
      const entry = argv.join(' ');
      const row = entries[entry];
      if (!row) { missing.push(`no entries row for \`${entry}\``); continue; }
      const inputs = row.inputs;
      if (!Array.isArray(inputs) || !inputs.length || !inputs.every((glob) => typeof glob === 'string' && glob)) {
        missing.push(`\`${entry}\` declares no inputs`);
        continue;
      }
      if (inputs.includes('**') && row.editTime !== false) missing.push(`\`${entry}\` keeps ["**"] without editTime: false`);
      // The rule is one-way. A whole-tree entry must stay off at edit time; a
      // NARROW entry may also opt out (`editTime: false`, an edit-time COST decision, independent of
      // input honesty -- tests/lint-changed.test.js asserts lint-changed skips it). Only `false` is a
      // meaningful setting: an entry is edit-time selectable by default.
      if (!inputs.includes('**') && Object.hasOwn(row, 'editTime') && row.editTime !== false) missing.push(`\`${entry}\` sets editTime: ${JSON.stringify(row.editTime)} (only false is meaningful)`);
    }
    assert.deepEqual(missing, [], `${rel} declares inputs for every entry`);
  });

  test(`${rel}: every declared input covers what the entry reads`, async () => {
    const { problems, traced } = await checkChainInputs({ rel, root: REPO_ROOT, traceDir: TRACE_DIR });
    assert.deepEqual(problems, [], `${rel}: ${problems.length} undeclared read(s) over ${traced} traced entr(ies)`);
  });
}

module.exports = { chainFiles, checkChainInputs, formatProblems };

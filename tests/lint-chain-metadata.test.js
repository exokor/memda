'use strict';
// @test-inputs: ../tools/lint-parallel.js ../packages/ctm/lint/lint-chain.json ../packages/agent/lint/lint-chain.json ../packages/installer/lint/lint-chain.json ../tools/lib-repo-layout.js ../packages/shared/repo-root.js

// The
// lint-chain sidecar `entries` map is the ONE place a FAIL's remedy lives, and the reader is
// tools/lint-parallel.js#loadEntries, which looks a row up by `argv.join(' ')` -- exactly the string
// the runner prints after `PASS `/`FAIL `. This meta-test keeps the two in step on the real tree:
//
// * every `scripts` entry has an `entries` row with a non-empty `remedy` string;
// * there is no orphan row (an `entries` key no `scripts` entry produces);
// * `doc`, when present, is a non-empty string.
//
// The chain paths are DERIVED, never spelled: `projectDirs(REPO_ROOT)` names the project directories
// this tree carries (tools/lib-repo-layout.js) -- every one of them, at whatever depth the layout puts
// it, so the export's `packages/installer/lint/lint-chain.json` (one level below a first-level
// `readdir`) is covered -- plus `resolveAgentDir`'s agent project (packages/shared/repo-root.js). A project
// directory literal would be forbidden in a test file anyway (tools/layout-literal-lint.js).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { projectDirs } = require('../tools/lib-repo-layout');
const { resolveAgentDir, binScript } = require('../packages/shared/repo-root');
const { loadEntries } = require('../tools/lint-parallel.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const CHAIN_NAME = 'lint-chain.json';

// The project directories the layout table names, plus the agent dir from the path resolver.
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
const AGENT_DIR = path.relative(REPO_ROOT, resolveAgentDir(REPO_ROOT, { root: REPO_ROOT }));

// Every `<dir>/lint/lint-chain.json` this tree carries, as a repo-relative path. The directories come
// from the layout table (`projectDirs`) -- which names every project this tree carries, at whatever
// depth, so the export's `packages/installer` is reached where a first-level `readdir` stopped at
// `packages` -- plus the agent dir from the path resolver.
function chainFiles(root = REPO_ROOT) {
  const dirs = new Set([...Object.values(projectDirs(root)), AGENT_DIR]);
  const found = [];
  for (const dir of dirs) {
    const rel = path.join(dir, 'lint', CHAIN_NAME);
    if (fs.existsSync(path.join(root, rel))) found.push(rel);
  }
  return found.sort();
}

const CHAIN_FILES = chainFiles();

// The check itself, exported so a fixture chain can be judged without touching the tree. Returns one
// problem string per violation; an empty array is the pass.
function checkChainMetadata(chain, { file = CHAIN_NAME } = {}) {
  const problems = [];
  const scripts = Array.isArray(chain && chain.scripts) ? chain.scripts : [];
  const rawEntries = chain && chain.entries;
  const entries = rawEntries && typeof rawEntries === 'object' && !Array.isArray(rawEntries) ? rawEntries : {};
  if (!scripts.length) problems.push(`${file}: the chain declares no scripts`);
  const seen = new Set();
  scripts.forEach((argv, index) => {
    if (!Array.isArray(argv) || !argv.length || !argv.every((part) => typeof part === 'string')) {
      problems.push(`${file}: scripts[${index}] is not an argv array of strings`);
      return;
    }
    const key = argv.join(' ');
    seen.add(key);
    const row = entries[key];
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      problems.push(`${file}: no entries row for \`${key}\``);
      return;
    }
    if (typeof row.remedy !== 'string' || row.remedy.trim() === '') {
      problems.push(`${file}: entries["${key}"].remedy must be a non-empty string`);
    }
    if (Object.hasOwn(row, 'doc') && (typeof row.doc !== 'string' || row.doc.trim() === '')) {
      problems.push(`${file}: entries["${key}"].doc must be a non-empty string when present`);
    }
  });
  for (const key of Object.keys(entries)) {
    if (!seen.has(key)) problems.push(`${file}: orphan entries row \`${key}\` matches no scripts entry`);
  }
  return problems;
}

test('the derived chain set is the real one (not vacuous)', () => {
 // Both project chains must be found through the tree's own resolvers, and the installer's chain --
 // a directory the layout table has no project id for -- must come from the glob.
  assert.ok(CHAIN_FILES.includes(path.join(CTM_DIR, 'lint', CHAIN_NAME)), `expected the ctm chain in ${JSON.stringify(CHAIN_FILES)}`);
  assert.ok(CHAIN_FILES.includes(path.join(AGENT_DIR, 'lint', CHAIN_NAME)), `expected the agent chain in ${JSON.stringify(CHAIN_FILES)}`);
  assert.ok(CHAIN_FILES.length >= 3, `expected at least three chains, got ${JSON.stringify(CHAIN_FILES)}`);
});

for (const file of CHAIN_FILES) {
  test(`${file}: every scripts entry has a non-empty entries[argv.join(" ")].remedy`, () => {
    const chain = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'));
    assert.deepEqual(checkChainMetadata(chain, { file }), [], `${file} carries complete metadata`);
  });

  test(`${file}: loadEntries reads exactly the rows the file declares`, () => {
    const chain = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'));
    assert.deepEqual(loadEntries(path.join(REPO_ROOT, file)), chain.entries, `${file} reader`);
  });
}

test('a fixture entry with no remedy is reported by name (and only it)', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-chain-metadata-'));
  try {
 // One entry with a good row, one entry with no row at all: exactly the missing one is reported.
    const chain = {
      scripts: [['node', 'a-lint.js'], ['node', 'b-lint.js']],
      entries: { 'node a-lint.js': { remedy: 'Fix the thing a-lint.js names.' } },
    };
    const configPath = path.join(tmpRoot, 'lint-chain.json');
    fs.writeFileSync(configPath, JSON.stringify(chain));
    const problems = checkChainMetadata(JSON.parse(fs.readFileSync(configPath, 'utf8')), { file: 'fixture/lint/lint-chain.json' });
    assert.equal(problems.length, 1, JSON.stringify(problems));
    assert.match(problems[0], /no entries row for `node b-lint\.js`/);

 // An empty remedy, an orphan row and an empty `doc` are each their own problem.
    const dirty = {
      scripts: [['node', 'a-lint.js']],
      entries: { 'node a-lint.js': { remedy: '   ', doc: '' }, 'node gone-lint.js': { remedy: 'x' } },
    };
    const dirtyProblems = checkChainMetadata(dirty, { file: 'fixture/lint/lint-chain.json' });
    assert.equal(dirtyProblems.length, 3, JSON.stringify(dirtyProblems));
    assert.ok(dirtyProblems.some((problem) => /remedy must be a non-empty string/.test(problem)));
    assert.ok(dirtyProblems.some((problem) => /doc must be a non-empty string/.test(problem)));
    assert.ok(dirtyProblems.some((problem) => /orphan entries row/.test(problem)));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

module.exports = { checkChainMetadata, chainFiles };

// fixtures: the real runner against a temp chain of `node -e` scripts (never the repo's chain).
const BIN = binScript('lint-parallel.js', REPO_ROOT, { root: REPO_ROOT });
function makeTempProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lint-chain-metadata-'));
}
function writeChainConfig(tmpRoot, scripts, entries) {
  const configPath = path.join(tmpRoot, 'lint-chain.json');
  fs.writeFileSync(configPath, JSON.stringify({ scripts: scripts.map((s) => s.argv), entries }));
  return configPath;
}
function run(configPath, cwd) {
  return spawnSync(process.execPath, [BIN, '--config', configPath], { encoding: 'utf8', cwd });
}

// A script that never loaded has no remedy to
// print -- the `fix:`/`doc:` lines under a MODULE_NOT_FOUND told the operator to edit a file the run
// never executed. Such a FAIL prints ` deps missing in <dir>: <module>` INSTEAD, on the same indented
// line shape no gate log parser reads as a row; the FAIL row and the failed count are unchanged.
test('a FAIL that crashed on a missing module prints `deps missing in …` instead of `fix:`/`doc:`', () => {
  const tmpRoot = makeTempProject();
  try {
    const crashed = { argv: [process.execPath, '-e', "require('memda-missing-pkg');"] };
    const failing = { argv: [process.execPath, '-e', 'process.stdout.write("BETA-BODY"); process.exitCode = 1;'] };
    const configPath = writeChainConfig(tmpRoot, [crashed, failing], {
      [crashed.argv.join(' ')]: { remedy: 'never printed for a crashed script', doc: 'AGENTS.md' },
      [failing.argv.join(' ')]: { remedy: 'the real remedy', doc: 'docs/x.html' },
    });

    const result = run(configPath, tmpRoot);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const lines = result.stdout.split('\n');
    const crashRow = lines.findIndex((line) => line.startsWith(`[lint-parallel] FAIL ${crashed.argv.join(' ')}`));
    assert.ok(crashRow !== -1, result.stdout);
    const depsRow = lines.indexOf(`  deps missing in ${path.basename(tmpRoot)}: memda-missing-pkg`, crashRow);
    assert.ok(depsRow !== -1, `the missing install is named: ${result.stdout}`);
 // The crashed script's own transcript still prints, and its remedy/doc do not.
    assert.match(result.stderr, /Cannot find module 'memda-missing-pkg'/);
    assert.ok(!result.stdout.includes('never printed for a crashed script') && !result.stdout.includes('  doc: AGENTS.md'), result.stdout);
 // A FAIL that did not crash keeps its remedy and doc, and the counts are unchanged.
    const failRow = lines.findIndex((line) => line.startsWith(`[lint-parallel] FAIL ${failing.argv.join(' ')}`));
    assert.ok(failRow !== -1, result.stdout);
    assert.equal(lines.indexOf('  fix: the real remedy', failRow), failRow + 1 + 1, result.stdout);
    assert.equal(lines.indexOf('  doc: docs/x.html', failRow), failRow + 1 + 2, result.stdout);
    assert.match(result.stdout, /\[lint-parallel\] 2 scripts, 2 failed, wall \d+ms/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

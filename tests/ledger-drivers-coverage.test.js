'use strict';

// The ledgers the
// commit that landed this file gave a `.gitattributes` row, driven through a REAL three-way merge.
//
// The already-covered ledgers have their own drivers tests (tests/ledger-merge-driver.test.js covers
// the count/ceiling/union arithmetic and the two ledger rows the ceiling and union ledgers added;
// the export freeze-ledger-merge test covers the freeze ledger in the export direction). What
// none of them does is prove that the ROWS THEMSELVES are the live ones -- each builds its fixture's
// `.gitattributes` from a string of its own, so a row deleted from the real file (or renamed away)
// leaves every one of them green. These two tests read the real `.gitattributes`, copy the row it
// carries for the ledger VERBATIM into a hermetic temp repository, and require the merge to be clean
// with the composed value:
//
// * ceiling (packages/ctm/lint/main-thread-native-launch-ceiling.json): the lint counts the
// exempted native process launches and fails when the count EXCEEDS `ceiling`
// (packages/ctm/bin/main-thread-lint.js:589-635), which is the "<= value" shape. Two
// branches that each raised the cap by one compose as ours + theirs - base (tools/ledger-merge.js
// mergeCeiling), which is the value the merged tree's scan needs.
// * union (tests/quarantine.json): a list of quarantine ENTRIES, one row per {file, test}. Two
// branches that each quarantined a different test compose as the union of the entries (the case
// that used to be a hand resolution on every main move). The identity `union` uses for an entry is
// its `key` field or, with none, the whole entry (tools/ledger-merge.js unionArrays idOf) -- so a
// concurrent edit of the SAME entry is two rows, not one merged row; that residual, and why the
// row is still right for this ledger, is in the report. What this test pins is the addition
// case and the clean exit.
//
// The driver is registered exactly as tools/install-hooks.sh registers it (lines 279-292): the real
// tools/ledger-merge.js is COPIED beside the hook bootstrap in the temp repo's common git dir and
// `merge.ledger-<kind>.driver` is `node "<copy>" <kind> %O %A %B` -- git reads a driver command only
// from the repository's git config, never from the tree. The interpreter is process.execPath, the same
// command with the interpreter resolved, so the fixture never depends on `node` being on PATH. All
// scratch writes live under os.tmpdir() and are removed in `after`.
//
// The ledger paths are never spelled here: they come off the real `.gitattributes`, which is also what
// keeps this file export-safe (the export renames the project directories, tools/layout-literal-lint.js).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');
// The export renames this tree's tools/ directory, so the driver path comes from the resolver rather
// than a literal join (tools/repo-root-join-lint.js).
const { binScript, binDirName } = require('../packages/shared/repo-root.js');
// The glob ledger-driver-lint enforces (THE GLOB IS THE CONTRACT): the per-destination quarantine
// pathspec must be part of it, or a new ledger of that shape would ship without a driver.
const { LEDGER_PATHSPECS } = require('../tools/ledger-driver-lint.js');

const ROOT = path.resolve(__dirname, '..');
const DRIVER = binScript('ledger-merge.js', __dirname);
const GITATTRIBUTES = path.join(ROOT, '.gitattributes');

const scratchDirs = [];
function scratch(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of scratchDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  return file;
}

// The real `.gitattributes` row for one ledger, as `{ rel, attr, line }`. Comments are dropped and
// the attribute list is taken verbatim, so the row this test copies is exactly the row git reads.
// `rel` is matched EXACTLY when a row carries that whole path, and otherwise as a `/`-anchored suffix
// -- the project directories the export renames are never spelled in this file
// (tools/layout-literal-lint.js), so the ceiling ledger is named by its basename alone.
function realRow(rel) {
  const rows = fs.readFileSync(GITATTRIBUTES, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => line.split(/\s+/))
    .filter((parts) => parts[0] === rel || parts[0].endsWith(`/${rel}`));
  const exact = rows.filter((parts) => parts[0] === rel);
  const chosen = exact.length ? exact : rows;
  assert.equal(chosen.length, 1, `expected exactly one .gitattributes row for ${rel}, found ${chosen.length}`);
  return { rel: chosen[0][0], attr: chosen[0][1], line: chosen[0].join(' ') };
}

function gitIn(repo, ...args) {
  const result = spawnSync('git', args, { cwd: repo, env: sanitizedGitEnv(), encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')} exited ${result.status}: ${result.stderr}`);
  return result.stdout;
}

function initRepo(prefix) {
  const repo = scratch(prefix);
  gitIn(repo, 'init', '-q', '-b', 'main');
  gitIn(repo, 'config', 'user.name', 'Ledger Driver Coverage Test');
  gitIn(repo, 'config', 'user.email', 'ledger-drivers@example.invalid');
  return repo;
}

// tools/install-hooks.sh:279-292, verbatim: the driver is copied into the common git dir's bootstrap
// directory (a driver runs from whichever worktree is merging, so it may not be a path into a
// checkout) and `merge.ledger-<kind>.driver` / `.name` are set for every kind the script registers.
function registerLedgerDrivers(repo, kinds) {
  const bootstrap = path.join(repo, '.git', 'ctm-test-broker-bootstrap');
  fs.mkdirSync(bootstrap, { recursive: true });
  const copy = path.join(bootstrap, 'ledger-merge.js');
  fs.copyFileSync(DRIVER, copy);
  assert.equal(fs.readFileSync(copy, 'utf8'), fs.readFileSync(DRIVER, 'utf8'),
    'the fixture must drive the real tools/ledger-merge.js, byte for byte');
  for (const kind of kinds) {
    gitIn(repo, 'config', `merge.ledger-${kind}.name`, `ledger-${kind} (tools/ledger-merge.js)`);
    gitIn(repo, 'config', `merge.ledger-${kind}.driver`, `"${process.execPath}" "${copy}" ${kind} %O %A %B`);
  }
}

// One ledger path, three commits: `main` holds the base, `ours` and `theirs` each move it once from
// that base. The `.gitattributes` line is the REAL row, copied verbatim.
function divergedRepo(prefix, row, base, ours, theirs) {
  const repo = initRepo(prefix);
  const ledger = path.join(repo, row.rel);
  fs.mkdirSync(path.dirname(ledger), { recursive: true });
  fs.writeFileSync(path.join(repo, '.gitattributes'), `${row.line}\n`);
  registerLedgerDrivers(repo, [row.attr.replace(/^merge=ledger-/, '')]);
  writeJson(ledger, base);
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'base');
  gitIn(repo, 'checkout', '-q', '-b', 'ours');
  writeJson(ledger, ours);
  gitIn(repo, 'commit', '-qam', 'ours');
  gitIn(repo, 'checkout', '-q', 'main');
  gitIn(repo, 'checkout', '-q', '-b', 'theirs');
  writeJson(ledger, theirs);
  gitIn(repo, 'commit', '-qam', 'theirs');
  return repo;
}

// The merged tree of `ours` and `theirs`, through the same plumbing the landing queue uses. git
// resolves the path with the driver the temp repo's config registers; a conflicted or failed merge is
// a non-zero exit, which is exactly what this test must not see.
function mergeTree(repo, row) {
  const merged = spawnSync('git', ['merge-tree', '--write-tree', 'ours', 'theirs'], {
    cwd: repo, env: sanitizedGitEnv(), encoding: 'utf8',
  });
  assert.equal(merged.status, 0, `merge-tree exited ${merged.status}: ${merged.stdout}${merged.stderr}`);
  const tree = merged.stdout.trim().split('\n')[0];
  assert.match(tree, /^[0-9a-f]{40}$/, `expected a written tree oid, got: ${merged.stdout}`);
  return JSON.parse(gitIn(repo, 'show', `${tree}:${row.rel}`));
}

// ---------------------------------------------------------------------------------------------
// 1. the ceiling ledger newly drives: two branches each raised the cap by one
// ---------------------------------------------------------------------------------------------

test('ceiling row: two branches that each raise the native-launch cap compose', () => {
  const row = realRow('main-thread-native-launch-ceiling.json');
  assert.equal(row.attr, 'merge=ledger-ceiling', 'the ledger-driver-lint kind for a "<= value" count');

  const BASE = { ceiling: 50, 'reason-2026-11-01': 'first measured count of exempted launches' };
  const OURS = { ceiling: 51, 'reason-2026-11-01': 'first measured count of exempted launches', 'reason-2026-11-13-ours': 'ours added one launch site' };
  const THEIRS = { ceiling: 51, 'reason-2026-11-01': 'first measured count of exempted launches', 'reason-2026-11-13-theirs': 'theirs added one launch site' };

  const merged = mergeTree(divergedRepo('ledger-driver-ceiling-', row, BASE, OURS, THEIRS), row);

 // ours + theirs - base = 51 + 51 - 50: each side's raise adds one, and both sides' reason rows
 // survive (they are ordinary 3-way scalars, not the counted leaf).
  assert.equal(merged.ceiling, 52, `the composed cap must be 52, got ${JSON.stringify(merged)}`);
  assert.equal(merged['reason-2026-11-13-ours'], OURS['reason-2026-11-13-ours']);
  assert.equal(merged['reason-2026-11-13-theirs'], THEIRS['reason-2026-11-13-theirs']);
  assert.equal(merged['reason-2026-11-01'], BASE['reason-2026-11-01']);
});

// ---------------------------------------------------------------------------------------------
// 2. the union ledger newly drives: two branches that each quarantined a different test
// ---------------------------------------------------------------------------------------------

function quarantineEntry(file, name, expires) {
  return { file, test: name, evidence: `${file} 8/10 pass`, owner: 'maintainer', created: '2026-11-01', expires };
}

test('union row: two branches that each quarantine a different test compose', () => {
  const row = realRow('tests/quarantine.json');
  assert.equal(row.attr, 'merge=ledger-union', 'the ledger-driver-lint kind for a list of entries');

  const SHARED = quarantineEntry('tests/example-shared.test.js', 'a test both branches already quarantined', '2026-11-30');
  const OURS_ONLY = quarantineEntry('tests/example-ours.test.js', 'a test only our branch quarantined', '2026-12-01');
  const THEIRS_ONLY = quarantineEntry('tests/example-theirs.test.js', 'a test only their branch quarantined', '2026-12-02');

  const merged = mergeTree(
    divergedRepo('ledger-driver-union-', row, { entries: [SHARED] }, { entries: [SHARED, OURS_ONLY] }, { entries: [SHARED, THEIRS_ONLY] }),
    row,
  );

 // Both branches' additions survive, the shared entry is de-duplicated to one row, and the file keeps
 // the shape the quarantine validator requires ({ "entries": [...] }, tools/quarantine-lib.js).
  assert.deepEqual(merged, { entries: [SHARED, OURS_ONLY, THEIRS_ONLY] });
});

// ---------------------------------------------------------------------------------------------
// 3. the per-destination quarantine ledger: ledger-driver-lint must ASK for a driver on
// every destination quarantine ledger, and the real .gitattributes row must
// answer it. The rules above prove the DRIVER composes; this proves the ledger is in the glob at
// all -- before this rule nothing asked a per-destination ledger for a driver, so a new one would ship
// silently driverless.
// ---------------------------------------------------------------------------------------------

const LEDGER_LINT = binScript('ledger-driver-lint.js', __dirname);
// The tools repo's script directory NAME (the export renames tools/ -> tools/): spelled through the
// shared helper, never as a literal (tools/layout-literal-lint.js).
const BIN_DIR = binDirName(__dirname);

// The real `.gitattributes` row for the per-destination ledgers, as `{ pattern, attr, line }`. Its
// pattern is `*`-globbed over the destination id; that glob is the only spelling of the layout this
// file needs (tools/layout-literal-lint.js keeps the layout out of test literals).
function realDestQuarantineRow() {
  const rows = fs.readFileSync(GITATTRIBUTES, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => line.split(/\s+/))
    .filter((parts) => parts[0].includes('/quarantine/*/quarantine.json'));
  assert.equal(rows.length, 1, `expected exactly one .gitattributes row for the per-destination quarantine ledgers, found ${rows.length}`);
  return { pattern: rows[0][0], attr: rows[0][1], line: rows[0].join(' ') };
}

// A tools fixture carrying exactly one per-destination ledger (the layout is `BIN_DIR/<export>/...`,
// so both the tools checkout and its export resolve it). `row` (when given) is the fixture's whole
// `.gitattributes`.
function destQuarantineRepo(prefix, ledgerRel, row) {
  const repo = initRepo(prefix);
  const ledger = path.join(repo, ...ledgerRel.split('/'));
  fs.mkdirSync(path.dirname(ledger), { recursive: true });
  writeJson(ledger, { entries: [] });
  if (row) fs.writeFileSync(path.join(repo, '.gitattributes'), `${row.line}\n`);
  gitIn(repo, 'add', '-A');
  return repo;
}

function runLedgerLint(repo) {
  const result = spawnSync(process.execPath, [LEDGER_LINT, '--root', repo], { encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

test('a per-destination quarantine ledger with no driver row is reported', () => {
  const row = realDestQuarantineRow();
  const rel = row.pattern.replace('*', 'oss'); // the one path a ledger of this shape sits at
  const result = runLedgerLint(destQuarantineRepo('ledger-driver-dest-quarantine-', rel, null));
  assert.equal(result.status, 1, `expected exit 1, got ${result.status}: ${result.stdout}${result.stderr}`);
  assert.ok(result.stderr.includes(`${rel}: no merge driver`), `expected ${rel} named as missing a driver, got:\n${result.stderr}`);
});

test('the real union row satisfies ledger-driver-lint for that ledger', () => {
  const row = realDestQuarantineRow();
  assert.equal(row.attr, 'merge=ledger-union', 'the per-destination ledgers compose as a union');
  const rel = row.pattern.replace('*', 'oss');
  const result = runLedgerLint(destQuarantineRepo('ledger-driver-dest-quarantine-ok-', rel, row));
  assert.equal(result.status, 0, `expected exit 0, got ${result.status}: ${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /1 ledger\(s\) checked, 1 with a driver, 0 exempt/);
});

test('the per-destination pathspec is part of LEDGER_PATHSPECS', () => {
  const { pattern } = realDestQuarantineRow();
  const pathspec = `:(glob)${pattern}`;
  assert.ok(LEDGER_PATHSPECS.includes(pathspec), `expected ${pathspec} in LEDGER_PATHSPECS, got ${JSON.stringify(LEDGER_PATHSPECS)}`);
});

// The fixture layout is `BIN_DIR/<export>/...` and the row's pattern must name the same directory, so
// a rename of the script directory (the export's `tools/` -> `tools/`) cannot leave this test behind.
test('the dest-quarantine row names the script directory ledger-driver-lint lives in', () => {
  const { pattern } = realDestQuarantineRow();
  assert.ok(pattern.startsWith(`${BIN_DIR}/`), `expected the row to name ${BIN_DIR}/, got ${pattern}`);
});

// ---------------------------------------------------------------------------------------------
// 4. a quarantine ledger the auto-quarantine writer creates in a project that never had one
// ---------------------------------------------------------------------------------------------

test('a NEW project quarantine ledger gets ledger-union from the glob row, with no per-project row', () => {
 // The queue's auto-quarantine created plugins/relay/tests/quarantine.json in a ledger-only commit and
 // ledger-driver-lint went red ("no merge driver"). The real .gitattributes must answer ledger-union for
 // that path and for any project that has never had a ledger, without anyone adding a row.
  const repoRoot = path.resolve(__dirname, '..');
  for (const rel of ['plugins/relay/tests/quarantine.json', 'plugins/never-seen-plugin/tests/quarantine.json', 'tests/quarantine.json']) {
    const res = spawnSync('git', ['check-attr', 'merge', '--', rel], { cwd: repoRoot, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), `${rel}: merge: ledger-union`);
  }
});

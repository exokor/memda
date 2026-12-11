'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { nightlyCheck, defaultQuarantinePaths, formatReport, loadFlakyActions, isQuarantinedEvent } = require('../tools/flaky-report.js');
const quarantineLib = require('../tools/quarantine-lib.js');
// The project's workspace directory comes from the layout table, never a literal: the OSS
// export re-spells packages/ctm/ as packages/ctm/.
const { projectDirs } = require('../tools/lib-repo-layout.js');

const REPORT = path.join(__dirname, '..', 'tools', 'flaky-report.js');
const REPO_ROOT = path.join(__dirname, '..');
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
// A row's file as the repo sees it: <project dir>/<store-relative file>.
const ctmFile = (file) => `${CTM_DIR}/${file}`;
const DAY = 24 * 60 * 60 * 1000;

function row(runId, daysAgo, overrides = {}) {
  return {
    ts: new Date(Date.now() - daysAgo * DAY).toISOString(), project: 'ctm', file: 'tests/a.test.js', test: 't',
    run_id: runId, attempt: 1, kind: 'flaky', cause: 'assertion', ...overrides,
  };
}

function entry(overrides = {}) {
  return {
    file: 'tests/a.test.js', test: 't', evidence: 'e', owner: 'o',
    created: new Date().toISOString(), expires: new Date(Date.now() + 7 * DAY).toISOString(), ...overrides,
  };
}

// `files` are created under a temp repository root (`repo`), which is what the existence
// check resolves against: a store row's file is real only if the tree carries it.
function fixture({ rows = [], entries = [], files = [] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-nightly-check-'));
  const store = path.join(dir, 'flake-events.jsonl');
  const quarantine = path.join(dir, 'quarantine.json');
  const repo = path.join(dir, 'repo');
  for (const rel of files) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, '');
  }
  fs.writeFileSync(store, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  fs.writeFileSync(quarantine, JSON.stringify({ entries }));
  return { dir, store, quarantine, repo };
}

// Every nightlyCheck in this file drives its own fixture ledger (never the real
// tools/flaky-actions.json) unless a test passes an `actions`/`actionsPath` of its own.
function check(f, options = {}) {
  const base = { storePath: f.store, quarantinePaths: [], root: f.repo };
  if (!('actions' in options) && !('actionsPath' in options)) base.actions = {};
  return nightlyCheck({ ...base, ...options });
}

test('nightly check passes on a quiet store and a live quarantine entry', () => {
  // The file exists in the fixture tree, so the quarantine entry -- not the existence
  // check -- is what keeps this row quiet.
  const f = fixture({ rows: [row('r1', 1), row('r1', 1)], entries: [entry()], files: [ctmFile('tests/a.test.js')] });
  try {
    const result = nightlyCheck({ storePath: f.store, quarantinePaths: [f.quarantine] });
    assert.deepEqual(result, { ok: true, lines: [] });
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('nightly check fails on a key with two counted events from distinct runs in 14 days', () => {
  const f = fixture({ rows: [row('r1', 1), row('r2', 2), row('r3', 20, { test: 'old' })], files: [ctmFile('tests/a.test.js')] });
  try {
    const run = spawnSync(process.execPath, [REPORT, '--nightly-check', '--store', f.store, '--quarantine', f.quarantine, '--root', f.repo], { encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stdout, /flaky recurrence: ctm tests\/a\.test\.js :: t \(2 runs in 14 d\)/);
    assert.doesNotMatch(run.stdout, /:: old/);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('nightly check fails on an expired quarantine entry and lists it', () => {
  const past = new Date(Date.now() - DAY).toISOString();
  const f = fixture({ entries: [entry({ expires: past })] });
  try {
    const run = spawnSync(process.execPath, [REPORT, '--nightly-check', '--store', f.store, '--quarantine', f.quarantine], { encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stdout, /\[quarantine\] EXPIRED tests\/a\.test\.js :: t \(expired .*\) — no longer quarantined/);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('nightly check exits 0 with no output when clean', () => {
  const f = fixture({ entries: [entry()] });
  try {
    const run = spawnSync(process.execPath, [REPORT, '--nightly-check', '--store', f.store, '--quarantine', f.quarantine], { encoding: 'utf8' });
    assert.equal(run.status, 0);
    assert.equal(run.stdout, '');
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('validateQuarantine: expired entry is excluded and reported; malformed still throws', () => {
  const past = new Date(Date.now() - DAY).toISOString();
  const out = quarantineLib.validateQuarantine({ entries: [entry(), entry({ test: 'gone', expires: past })] });
  assert.deepEqual(out.entries.map((e) => e.test), ['t']);
  assert.deepEqual(quarantineLib.expiredLines(out), [`[quarantine] EXPIRED tests/a.test.js :: gone (expired ${past}) — no longer quarantined`]);
  assert.throws(() => quarantineLib.validateQuarantine({ entries: [{ file: 'x' }] }), quarantineLib.QuarantineValidationError);
  assert.throws(() => quarantineLib.validateQuarantine({ entries: [entry({ expires: 'nope' })] }), quarantineLib.QuarantineValidationError);
});

// `--nightly-check`'s default ledger
// list must carry the repository ROOT's own `tests/quarantine.json`, so a lapsed root entry turns the
// night red the way a workspace entry already does. The case runs against a temp REPO LAYOUT — never the
// real ledger — resolved through `defaultQuarantinePaths()`, the exact function the CLI calls when no
// `--quarantine` is given.
test('the default ledger set carries the repository root, so an expired root entry fails the nightly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-nightly-root-'));
  const past = new Date(Date.now() - DAY).toISOString();
  const store = path.join(dir, 'flake-events.jsonl');
  const rootLedger = path.join(dir, 'tests', 'quarantine.json');
  try {
    // A temp tree shape: the root ledger, and neither workspace ledger.
    fs.mkdirSync(path.dirname(rootLedger), { recursive: true });
    fs.writeFileSync(rootLedger, JSON.stringify({ entries: [entry({ expires: past })] }));
    fs.writeFileSync(store, '');
    const paths = defaultQuarantinePaths(dir);
    assert.ok(paths.includes(rootLedger), `the default ledger set must include ${rootLedger}, got ${paths.join(', ')}`);
    // The real-tree default (no argument) is the same set, the repo root's own ledger among them. No
    // project directory is spelled here (lint/layout-literal-lint.js): the set is DERIVED from the
    // layout table, so the OSS export's `packages/<project>/tests/quarantine.json` is reached too.
    assert.ok(defaultQuarantinePaths().includes(path.join(__dirname, '..', 'tests', 'quarantine.json')));
    // This tree carries NO project directory, so the root ledger is the whole default set (the
    // set is existence-derived, never the three hardcoded paths this function used to return).
    assert.deepEqual(paths, [rootLedger]);
    // Only the root row can fail this run — the workspace paths resolve to absent files.
    const result = nightlyCheck({ storePath: store, quarantinePaths: paths });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.deepEqual(result.lines, [`[quarantine] EXPIRED tests/a.test.js :: t (expired ${past}) — no longer quarantined`]);
    // Without the root ledger the same tree is clean: the failure above is the root row, not an accident.
    assert.deepEqual(nightlyCheck({ storePath: store, quarantinePaths: paths.filter((p) => p !== rootLedger) }), { ok: true, lines: [] });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// The default ledger set is
// DERIVED from the layout table, so EVERY project that carries `<project>/tests/quarantine.json` is
// read -- not only the three paths the function used to hardcode. Before the fix a lapsed entry in a
// project ledger the list never named (create-memda, installer, shared-storage, ctm-relay,
// relay-plugin) could not turn the night red.
//
// The temp tree reproduces the real repo's layout by name -- one directory per project the real tree
// carries, from `projectDirs()`, never a literal (lint/layout-literal-lint.js) -- and every ledger
// holds an EXPIRED row, so a ledger that is READ shows up as one nightly failure and one that is
// missed does not.
test('the default ledger set carries every projectDirs() ledger that exists', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-nightly-projects-'));
  const past = new Date(Date.now() - DAY).toISOString();
  const store = path.join(dir, 'flake-events.jsonl');
  const projectDirs_ = [...new Set(Object.values(projectDirs(REPO_ROOT)))];
  const ledgers = [];
  try {
    fs.writeFileSync(store, '');
    for (const projectDir of [...projectDirs_, '']) {
      const ledger = path.join(dir, projectDir, 'tests', 'quarantine.json');
      fs.mkdirSync(path.dirname(ledger), { recursive: true });
      fs.writeFileSync(ledger, JSON.stringify({ entries: [entry({ file: `${projectDir ? `${projectDir}/` : ''}tests/a.test.js`, expires: past })] }));
      ledgers.push(ledger);
    }
    const paths = defaultQuarantinePaths(dir);
    for (const ledger of ledgers) {
      assert.ok(paths.includes(ledger), `the default ledger set must include ${ledger}, got ${paths.join(', ')}`);
    }
    // Every project directory exists here, so the set is exactly the root ledger plus one per project.
    assert.deepEqual([...paths].sort(), [...ledgers].sort());
    // And each one is really READ: a missed ledger is a missing EXPIRED line, never a silent pass.
    const result = nightlyCheck({ storePath: store, quarantinePaths: paths });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.lines.length, ledgers.length, JSON.stringify(result.lines));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── leaked tmp-dir fixture paths ──────────────────────────────────────────────
// A `file` that is an absolute path, or that climbs out of the repository, is a
// meta-test's tmp-dir fixture leaked into the store (the row below is about one such fixture,
// written by a spawned run over a mkdtemp fixture). It is never a real project test file,
// so it can never be a real recurring flake -- whichever project's row it is.
test('a leaked absolute or escaping fixture path is never reported by nightlyCheck', () => {
  const leaked = '../../../../../../../../tmp/alrepro/leaked-fixture.test.js';
  const f = fixture({
    rows: [
      row('r1', 1, { file: leaked, test: leaked }),
      row('r2', 2, { file: leaked, test: leaked }),
      row('r1', 1, { file: '/tmp/alrepro/absolute.test.js', test: 'abs' }),
      row('r2', 2, { file: '/tmp/alrepro/absolute.test.js', test: 'abs' }),
      // A nested escape normalizes out of the tree just the same.
      row('r1', 1, { file: 'tests/../../../outside.test.js', test: 'nested' }),
      row('r2', 2, { file: 'tests/../../../outside.test.js', test: 'nested' }),
      // ...and the project it names is irrelevant: `root` rows are skipped identically.
      row('r1', 1, { project: 'root', file: leaked, test: leaked }),
      row('r2', 2, { project: 'root', file: leaked, test: leaked }),
    ],
  });
  try {
    assert.deepEqual(check(f), { ok: true, lines: [] });
    // Even a probe that calls every path present never resurrects a leaked one: the skip is
    // the path itself, not a side effect of the existence test.
    assert.deepEqual(check(f, { fileExists: () => true }), { ok: true, lines: [] });
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

// A test file that is no longer in the tree cannot recur. The same store, checked
// against a tree that DOES have the file, is reported -- so the skip is the missing file,
// never an accident of the fixture.
test('a row whose test file is absent under root is skipped, and a present one is still reported', () => {
  const f = fixture({
    rows: [
      row('r1', 1), row('r2', 2),
      row('r1', 1, { file: 'tests/deleted.test.js', test: 't' }),
      row('r2', 2, { file: 'tests/deleted.test.js', test: 't' }),
    ],
    files: [ctmFile('tests/a.test.js')],
  });
  try {
    const result = check(f);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.deepEqual(result.lines, ['[nightly-check] flaky recurrence: ctm tests/a.test.js :: t (2 runs in 14 d)']);
    assert.ok(!result.lines.some((line) => line.includes('deleted.test.js')), 'the deleted file is never reported');
    // With every path declared present, the same store reports both files: the skip above
    // came from the tree, and the check is otherwise untouched.
    const declared = check(f, { fileExists: () => true });
    assert.equal(declared.lines.length, 2, JSON.stringify(declared.lines));
    // The probe is asked about the project-MAPPED path ("<ctm dir>/tests/a.test.js"), never
    // the store's bare "tests/a.test.js": a probe that only knows the bare spelling finds
    // nothing, which is how the layout table is proved to be in the path at all.
    assert.equal(check(f, { fileExists: (rel) => rel === 'tests/a.test.js' }).lines.length, 0);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

// A `fixed` record stops the nightly counting the flake history the fix removed.
test('with fixed.at = T only runs strictly after T count', () => {
  const T = Date.now() - 7 * DAY;
  const fixed = {
    commit: 'abcdef123456',
    at: new Date(T).toISOString(),
    evidence: 'bash tools/deflake.sh tests/a.test.js — 10/10 pass at abcdef123456',
  };
  const actions = { [ctmFile('tests/a.test.js')]: { row: 'FIXED', action: 'FIXED', fixed } };
  // Two flaky runs before the fix, none after: the file's history is what was fixed.
  const fixedOnly = fixture({ rows: [row('r1', 10), row('r2', 9)], files: [ctmFile('tests/a.test.js')] });
  // One run before the fix, two after: the fix did not hold, so the night is red again --
  // and the count shown is the post-fix runs only.
  const recurred = fixture({ rows: [row('r1', 9), row('r2', 5), row('r3', 4)], files: [ctmFile('tests/a.test.js')] });
  try {
    assert.deepEqual(check(fixedOnly, { actions }), { ok: true, lines: [] });
    const result = check(recurred, { actions });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.deepEqual(result.lines, ['[nightly-check] flaky recurrence: ctm tests/a.test.js :: t (2 runs in 14 d)']);
    // The same store without the fix record counts three runs, so `fixed` is what moved it.
    assert.match(check(recurred, { actions: {} }).lines[0], /\(3 runs in 14 d\)/);
    // `actionsPath` is the other half of the injection: a fixture copy of the ledger.
    const actionsPath = path.join(recurred.dir, 'flaky-actions.json');
    fs.writeFileSync(actionsPath, JSON.stringify(actions));
    assert.deepEqual(check(fixedOnly, { actionsPath }), { ok: true, lines: [] });
    assert.deepEqual(loadFlakyActions(actionsPath), actions);
  } finally {
    fs.rmSync(fixedOnly.dir, { recursive: true, force: true });
    fs.rmSync(recurred.dir, { recursive: true, force: true });
  }
});

// A fix claim without evidence is not a fix.
test('a fixed record missing commit/at/evidence is reported, fails the check, and suppresses nothing', () => {
  const good = { commit: 'abcdef123456', at: new Date(Date.now() - 7 * DAY).toISOString(), evidence: 'deflake 10/10' };
  const cases = [
    [{ ...good, commit: undefined }, 'missing commit'],
    [{ ...good, commit: 'not-a-sha' }, 'missing commit'],
    [{ ...good, at: undefined }, 'missing or unparseable at'],
    [{ ...good, at: 'the day before yesterday' }, 'missing or unparseable at'],
    [{ ...good, evidence: '   ' }, 'missing evidence'],
    [{ ...good, evidence: undefined }, 'missing evidence'],
    [{}, 'missing commit, missing or unparseable at, missing evidence'],
  ];
  const f = fixture({ rows: [row('r1', 1), row('r2', 2)], files: [ctmFile('tests/a.test.js')] });
  try {
    for (const [fixed, missing] of cases) {
      const result = check(f, { actions: { [ctmFile('tests/a.test.js')]: { row: 'FIXED', action: 'FIXED', fixed } } });
      assert.equal(result.ok, false, `expected a failure for ${JSON.stringify(fixed)}`);
      assert.ok(
        result.lines.includes(`[nightly-check] invalid fixed record: ${ctmFile('tests/a.test.js')} (${missing})`),
        `expected the invalid-record line for ${JSON.stringify(fixed)}, got ${JSON.stringify(result.lines)}`,
      );
      assert.ok(result.lines.some((line) => line.includes('flaky recurrence')), 'an ignored record suppresses nothing');
    }
    // A valid record for a key with no events is not a failure either: only a bad claim is.
    assert.deepEqual(check(f, { actions: { 'other/x.test.js': { fixed: good } } }).lines.length, 1);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

// The actions ledger keys a row by its project DIRECTORY while the store carries the
// project id, so the report must look through the same mapping.
test('formatReport finds the action for a ctm row keyed by its project directory', () => {
  const rows = [{ project: 'ctm', file: 'tests/a.test.js', test: 't', count: 2, lastAt: '2026-01-01T00:00:00.000Z', kind: 'flaky' }];
  const action = { row: 'row-9', action: 'FIX_WITH_MOCK_TIMERS' };
  assert.match(formatReport(rows, 20, { [ctmFile('tests/a.test.js')]: action }), /action=FIX_WITH_MOCK_TIMERS \(row-9\)/);
  // A row whose project is the repository root keeps the actions ledger's own spelling.
  const rootRow = [{ project: 'root', file: 'tests/b.test.js', test: 't', count: 2, lastAt: '2026-01-01T00:00:00.000Z', kind: 'flaky' }];
  assert.match(formatReport(rootRow, 20, { 'tests/b.test.js': action }), /action=FIX_WITH_MOCK_TIMERS \(row-9\)/);
  // There is no silent third state: an unlisted row says so.
  assert.match(formatReport(rows, 20, {}), /action=unlisted/);
  // The real ledger still loads and stays keyed by a project directory handled above.
  assert.ok(Object.keys(loadFlakyActions()).length > 0);
});

// ── whole-file / exit-hang sentinel rows ─────────────────────────────────────────────
// The nightly backstop used to decide a row owned a flake with
//   entry.file === event.file && String(event.test).includes(entry.test)
// which is FALSE for a file-level `(file)` row -- no test name ever contains the literal
// "(file)". So the five `(file)` rows the landing queue writes (packages/ctm/tests/
// quarantine.json) suppressed NOTHING: the runner skips the file (the suite looks green) while
// the nightly stays red on that file's flake history. These cases pin the sentinel semantics on
// the canonical matcher (tools/quarantine-lib.js#findQuarantineEntry), matching the launcher
// (tools/test-process-launcher.js) and the runner adapter (02-read-delegated.js):
//   * `(file)`       owns EVERY event for the file, whatever the event test name;
//   * `(exit-hang)`  owns only the synthetic `(exit-hang)` event;
//   * a named row    keeps the substring rule (event test name contains the entry's name).

// The predicate agrees with the canonical matcher on all three row shapes (requirement 6).
test('sentinel predicate agrees with the canonical matcher on (file), (exit-hang) and named rows', () => {
  const index = quarantineLib.buildQuarantineIndex([
    { file: 'f.test.js', test: '(file)' },
    { file: 'g.test.js', test: '(exit-hang)' },
    { file: 'h.test.js', test: 'alpha' },
  ]);
  // `(file)` owns every event for its file -- a named test and the synthetic one alike.
  assert.ok(isQuarantinedEvent(index, { file: 'f.test.js', test: 'anything at all' }));
  assert.ok(isQuarantinedEvent(index, { file: 'f.test.js', test: '(exit-hang)' }));
  // ...but never another file.
  assert.ok(!isQuarantinedEvent(index, { file: 'other.test.js', test: 'anything at all' }));
  // `(exit-hang)` owns only the synthetic event, never a named one.
  assert.ok(isQuarantinedEvent(index, { file: 'g.test.js', test: '(exit-hang)' }));
  assert.ok(!isQuarantinedEvent(index, { file: 'g.test.js', test: 'a named failure' }));
  // A named row keeps the exact-then-substring rule.
  assert.ok(isQuarantinedEvent(index, { file: 'h.test.js', test: 'alpha: a wrapped subtest name' }));
  assert.ok(!isQuarantinedEvent(index, { file: 'h.test.js', test: 'beta' }));
});

// One `(file)` row owns every event for its file, and an unowned file is
// still reported (so the suppression is the row, never an accident of the fixture).
test('(file) row owns every event for its file, while an unowned file is still reported', () => {
  const f = fixture({
    rows: [
      row('r1', 1, { file: 'tests/owned.test.js', test: 'a named failure' }),
      row('r2', 2, { file: 'tests/owned.test.js', test: 'a named failure' }),
      row('r1', 1, { file: 'tests/owned.test.js', test: '(exit-hang)', kind: 'exit-hang' }),
      row('r2', 2, { file: 'tests/owned.test.js', test: '(exit-hang)', kind: 'exit-hang' }),
      row('r1', 1, { file: 'tests/owned.test.js', test: 'yet another name' }),
      row('r2', 2, { file: 'tests/owned.test.js', test: 'yet another name' }),
      // Control: no row anywhere for this file, so its recurrence must survive.
      row('r1', 1, { file: 'tests/unowned.test.js', test: 'still red' }),
      row('r2', 2, { file: 'tests/unowned.test.js', test: 'still red' }),
    ],
    entries: [entry({ file: 'tests/owned.test.js', test: '(file)' })],
    files: [ctmFile('tests/owned.test.js'), ctmFile('tests/unowned.test.js')],
  });
  try {
    const result = check(f, { quarantinePaths: [f.quarantine] });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.deepEqual(result.lines, ['[nightly-check] flaky recurrence: ctm tests/unowned.test.js :: still red (2 runs in 14 d)']);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

// An `(exit-hang)` row owns only the synthetic `(exit-hang)` event.
test('(exit-hang) row owns only the synthetic event, not a named one for the same file', () => {
  const f = fixture({
    rows: [
      row('r1', 1, { file: 'tests/a.test.js', test: '(exit-hang)', kind: 'exit-hang' }),
      row('r2', 2, { file: 'tests/a.test.js', test: '(exit-hang)', kind: 'exit-hang' }),
      row('r1', 1, { file: 'tests/a.test.js', test: 'a named failure' }),
      row('r2', 2, { file: 'tests/a.test.js', test: 'a named failure' }),
    ],
    entries: [entry({ file: 'tests/a.test.js', test: '(exit-hang)' })],
    files: [ctmFile('tests/a.test.js')],
  });
  try {
    const result = check(f, { quarantinePaths: [f.quarantine] });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.deepEqual(result.lines, ['[nightly-check] flaky recurrence: ctm tests/a.test.js :: a named failure (2 runs in 14 d)']);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

// A named row keeps the substring rule.
test('named row suppresses when the observed test name contains the entry name', () => {
  const f = fixture({
    rows: [
      row('r1', 1, { file: 'tests/a.test.js', test: 'gamma: the wrapped subtest runs' }),
      row('r2', 2, { file: 'tests/a.test.js', test: 'gamma: the wrapped subtest runs' }),
      row('r1', 1, { file: 'tests/a.test.js', test: 'delta: a different one' }),
      row('r2', 2, { file: 'tests/a.test.js', test: 'delta: a different one' }),
    ],
    entries: [entry({ file: 'tests/a.test.js', test: 'gamma' })],
    files: [ctmFile('tests/a.test.js')],
  });
  try {
    const result = check(f, { quarantinePaths: [f.quarantine] });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.deepEqual(result.lines, ['[nightly-check] flaky recurrence: ctm tests/a.test.js :: delta: a different one (2 runs in 14 d)']);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

// An expired row suppresses nothing (even a `(file)` row) and still reports.
test('expired (file) row suppresses nothing and still reports its own expiry line', () => {
  const past = new Date(Date.now() - DAY).toISOString();
  const f = fixture({
    rows: [row('r1', 1), row('r2', 2)],
    entries: [entry({ test: '(file)', expires: past })],
    files: [ctmFile('tests/a.test.js')],
  });
  try {
    const result = check(f, { quarantinePaths: [f.quarantine] });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.deepEqual(result.lines, [
      '[nightly-check] flaky recurrence: ctm tests/a.test.js :: t (2 runs in 14 d)',
      `[quarantine] EXPIRED tests/a.test.js :: (file) (expired ${past}) — no longer quarantined`,
    ]);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

// Only the ledgers this run was given count -- a row in a ledger the run was not
// pointed at suppresses nothing.
test('a (file) row counts only when its ledger is one of the run\'s quarantinePaths', () => {
  const f = fixture({
    rows: [row('r1', 1), row('r2', 2)],
    entries: [entry({ test: '(file)' })],
    files: [ctmFile('tests/a.test.js')],
  });
  const other = path.join(f.dir, 'other-quarantine.json');
  try {
    fs.writeFileSync(other, JSON.stringify({ entries: [] }));
    // A DIFFERENT (empty) ledger is the only one given: the fixture's `(file)` row is not read.
    assert.deepEqual(
      check(f, { quarantinePaths: [other] }).lines,
      ['[nightly-check] flaky recurrence: ctm tests/a.test.js :: t (2 runs in 14 d)'],
    );
    // Hand the run the fixture ledger and the same store goes quiet: the row is the suppressor.
    assert.deepEqual(check(f, { quarantinePaths: [f.quarantine] }), { ok: true, lines: [] });
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

// No over-suppression -- a file with no row, or only a non-matching named row,
// is still reported.
test('no over-suppression: a file with no row, or a non-matching named row, is still reported', () => {
  const f = fixture({
    rows: [
      row('r1', 1, { file: 'tests/norow.test.js', test: 'x' }),
      row('r2', 2, { file: 'tests/norow.test.js', test: 'x' }),
      row('r1', 1, { file: 'tests/other-name.test.js', test: 'x' }),
      row('r2', 2, { file: 'tests/other-name.test.js', test: 'x' }),
    ],
    // A row for the second file, but its name is not contained in the observed test name "x".
    entries: [entry({ file: 'tests/other-name.test.js', test: 'a completely different test' })],
    files: [ctmFile('tests/norow.test.js'), ctmFile('tests/other-name.test.js')],
  });
  try {
    const result = check(f, { quarantinePaths: [f.quarantine] });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.deepEqual([...result.lines].sort(), [
      '[nightly-check] flaky recurrence: ctm tests/norow.test.js :: x (2 runs in 14 d)',
      '[nightly-check] flaky recurrence: ctm tests/other-name.test.js :: x (2 runs in 14 d)',
    ]);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

// The CLI exits 1 when at least one recurred file has no row, and 0 (silent) when every
// recurred file is owned by a `(file)` row.
test('the CLI exits 0 only when every recurred file is owned by a row', () => {
  const f = fixture({
    rows: [
      row('r1', 1, { file: 'tests/owned.test.js', test: 'a' }),
      row('r2', 2, { file: 'tests/owned.test.js', test: 'a' }),
      row('r1', 1, { file: 'tests/second.test.js', test: 'b' }),
      row('r2', 2, { file: 'tests/second.test.js', test: 'b' }),
    ],
    entries: [entry({ file: 'tests/owned.test.js', test: '(file)' })],
    files: [ctmFile('tests/owned.test.js'), ctmFile('tests/second.test.js')],
  });
  const runCli = () => spawnSync(
    process.execPath,
    [REPORT, '--nightly-check', '--store', f.store, '--quarantine', f.quarantine, '--root', f.repo],
    { encoding: 'utf8' },
  );
  try {
    // Only the first file has a row; the second must still fail the run.
    const unowned = runCli();
    assert.equal(unowned.status, 1);
    assert.match(unowned.stdout, /flaky recurrence: ctm tests\/second\.test\.js :: b/);
    assert.doesNotMatch(unowned.stdout, /tests\/owned\.test\.js/);
    // Give the second file its own `(file)` row: nothing is unowned, so the run is clean.
    fs.writeFileSync(f.quarantine, JSON.stringify({ entries: [
      entry({ file: 'tests/owned.test.js', test: '(file)' }),
      entry({ file: 'tests/second.test.js', test: '(file)' }),
    ] }));
    const owned = runCli();
    assert.equal(owned.status, 0);
    assert.equal(owned.stdout, '');
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});


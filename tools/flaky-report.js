#!/usr/bin/env node
'use strict';

// (gate amendment): reads the machine-level flake store
// (~/.cache/ctm-memda-test-results/flake-events.jsonl, see tools/flaky-ledger-lib.js's
// flakeStorePath) written by both projects' runners (rerun-failed-files-once) and
// prints per-test FLAKY counts, most-frequent first. Evidence
// only -- nothing here writes to the store, quarantine.json, or any lint baseline;
// this is a report, not a ratchet, and is deliberately NOT wired into either lint
// chain (see `npm run test:flaky-report` in each project's package.json instead).
//
// A test that shows up here repeatedly is a candidate for `bash tools/deflake.sh
// <file> [n=10]` + a quarantine.json entry with real evidence, or a mock-timer fix.
//
// This report itself still never decides anything -- but
// the claim that "nobody decides for you" is no longer true of the SYSTEM as a whole.
// Both runners now call tools/flaky-ledger-lib.js's checkRecurrence() right after they
// append to the store this script reads: once the same file::test has recurred >=2
// times within 14 days (RECURRENCE_THRESHOLD), the RUN FAILS outright and a rerun-pass can no longer erase
// that verdict. This report stays advisory (a convenient read of the same ledger for
// a human scanning for patterns before the threshold trips), while the runner is what
// actually enforces the threshold.

const fs = require('node:fs');
const path = require('node:path');
// burst-collapse + kind exclusion.
// countsAsFlake is the one predicate for what counts.
const { countsAsFlake, readFlakeEvents, checkRecurrence, flakeStorePath } = require('./flaky-ledger-lib.js');
// The canonical quarantine matcher (tools/quarantine-lib.js): `buildQuarantineIndex` folds a
// ledger's active entries into an index, `findQuarantineEntry` resolves one (exact key first,
// then "the entry's test name is a substring of the observed name"). Resolving a quarantine
// through THIS pair -- not a hand-rolled comparison -- is what keeps the nightly backstop
// agreeing with the launcher (`tools/test-process-launcher.js`) and the runner adapter
// (`tools/test-runner-adapter/parts/02-read-delegated.js`) on what a ledger row covers.
const { loadQuarantine, expiredLines, buildQuarantineIndex, findQuarantineEntry } = require('./quarantine-lib.js');
// The one layout table (never a literal directory name, which the export re-spells):
// the flaky-actions ledger keys its rows by the project DIRECTORY ("packages/ctm/…")
// while the flake store carries the planner's project id ("ctm"), so both lookups go
// through projectDirs().
const { projectDirs, REPO_ROOT } = require('./lib-repo-layout.js');

// (policy): a static map from "<project-dir>/<file>" to the F-list row
// (the flake-mechanism inventory) that names the fix-or-delete
// action for that file. Loaded once; a missing/corrupt file degrades to "no
// known actions" rather than failing the whole report (this is a read-only
// convenience layer over the ledger, same posture as the rest of this file).
// The path is a parameter so a test can point it at its own fixture copy.
const FLAKY_ACTIONS_PATH = path.join(__dirname, 'flaky-actions.json');
function loadFlakyActions(actionsPath = FLAKY_ACTIONS_PATH) {
  try {
    return JSON.parse(fs.readFileSync(actionsPath, 'utf8'));
  } catch {
    /* expected: flaky-actions.json missing or malformed -- report without it */
    return {};
  }
}

// The project's workspace directory, or '' for a row that belongs to the repository root
// itself (tools/lib-repo-layout.js#projectFor calls such a file's project `root`, and no
// project directory appears in its path). `root` is resolved by the caller so a test can
// run against a temp tree.
function projectDirFor(project, root) {
  return projectDirs(root)[project] || '';
}

// The flaky-actions key for a store row, and its lookup: the actions ledger spells a row
// by its project DIRECTORY ("packages/ctm/tests/foo.test.js"), the store by its
// project id ("ctm"). A row whose project this tree does not carry falls back to the
// store's own spelling rather than losing its action.
function actionKeyFor(project, file, root) {
  const dir = projectDirFor(project, root);
  return dir ? `${dir}/${file}` : file;
}

function findAction(flakyActions, project, file, root) {
  if (!flakyActions) return undefined;
  const key = actionKeyFor(project, file, root);
  return flakyActions[key] ?? flakyActions[`${project}/${file}`];
}

// A 'burst' record (one bad run's mass failure,
// collapsed at write time -- see tools/flaky-ledger-lib.js) and a 'runner-error'
// record (a harness bug, e.g. __phase-error: unattributed-failure-count-mismatch,
// misrecorded as a flaky TEST) never count toward "distinct flaky tests", and
// neither does a row whose cause is infra or starved (countsAsFlake).
function buildCounts(entries) {
  const counts = new Map();
  for (const { project, event } of entries) {
    if (!countsAsFlake(event)) continue;
    const at = event.at || event.ts || '';
    const key = `${project}\t${event.file}\t${event.test}`;
    const existing = counts.get(key);
    if (existing) {
      existing.count += 1;
      if (at && (!existing.lastAt || at > existing.lastAt)) existing.lastAt = at;
      // Keep the MOST RECENT concurrency/hostLoad1m seen for this row.
      if (at && (!existing.lastAt || at >= existing.lastAt)) {
        if (event.concurrency !== undefined) existing.concurrency = event.concurrency;
        if (event.hostLoad1m !== undefined) existing.hostLoad1m = event.hostLoad1m;
      }
      if (event.kind) existing.kind = event.kind;
    } else {
      counts.set(key, {
        project, file: event.file, test: event.test, count: 1, lastAt: at, kind: event.kind || 'flaky',
        concurrency: event.concurrency, hostLoad1m: event.hostLoad1m,
      });
    }
  }
  return [...counts.values()];
}

// (exit-hang instrumentation): a `kind: 'exit-hang'` event (a finished-but-
// never-exited process, see tools/flaky-ledger-lib.js's classifyEventKind) is a
// DIFFERENT pattern than an ordinary flake -- counted and surfaced separately so
// the recurrence is visible at a glance instead of blending into the generic
// FLAKY count above.
function formatExitHangSection(entries) {
  const exitHangEntries = entries.filter(({ event }) => event && event.kind === 'exit-hang');
  const distinctFiles = new Set(exitHangEntries.map(({ event }) => event.file)).size;
  return `[flaky-report] exit-hang events (finished tests, process never exited): ${exitHangEntries.length} across ${distinctFiles} file(s)`;
}

// A `cause: 'starved'` row is attribution
// (the host was busy, not evidence the TEST is flaky) -- buildCounts already
// excludes it from the "distinct FLAKY test(s)" call-to-action above (via
// countsAsFlake), and it must never trip flaky recurrence
// (tools/flaky-ledger-lib.js's checkRecurrence excludes it the same way). This is its own, separate count -- visible, but never a call to action.
function formatStarvedSection(entries) {
  const starvedEntries = entries.filter(({ event }) => event && event.cause === 'starved');
  const distinctFiles = new Set(starvedEntries.map(({ event }) => event.file)).size;
  return `[flaky-report] starved ${starvedEntries.length} across ${distinctFiles} file(s) (host-load attribution -- never a flaky recurrence signal)`;
}

// A `file` field that is an ABSOLUTE path (starts
// with `/`) is not a real project test file -- every real ledger entry's `file` is
// project-relative (e.g. "tests/foo.test.js"). An absolute path is the signature
// of a meta-test's tmp-dir fixture leaking into the store (the
// tests-integration/runner-timeout.test.js incident this fix addresses: a spawned
// run-test-suite.js invocation over a mkdtemp fixture wrote its
// unattributed-failure-count-mismatch runner-error straight into the real ledger
// because the spawn never set CTM_TEST_FLAKY_LEDGER_PATH). Flag these as suspect
// rather than silently reporting them as if they were a real recurring flake.
function isSuspectAbsolutePath(event) {
  return typeof event?.file === 'string' && path.isAbsolute(event.file);
}

// The same leaked-fixture signature with a RELATIVE spelling: a `file` that climbs out
// of the repository ("../../../../../../../../tmp/example-run/repro-1.test.js", the shape a
// tmp-dir run writes) is no more a project test file than "/tmp/…" is.
// A real ledger row's `file` is project-relative and stays inside the tree.
function isEscapingPath(event) {
  const file = event?.file;
  if (typeof file !== 'string' || file === '' || path.isAbsolute(file)) return false;
  const normalized = path.normalize(file);
  return normalized === '..' || normalized.startsWith(`..${path.sep}`);
}

// The one predicate the nightly check skips on: either spelling of a leaked fixture path.
function isSuspectFlakePath(event) {
  return isSuspectAbsolutePath(event) || isEscapingPath(event);
}

function findSuspectEntries(entries) {
  const suspects = [];
  for (const { project, event } of entries) {
    if (isSuspectAbsolutePath(event)) suspects.push({ project, file: event.file, test: event.test, at: event.at || event.ts || '' });
  }
  return suspects;
}

function formatReport(rows, limit = 20, flakyActions = loadFlakyActions()) {
  if (!rows.length) return '[flaky-report] no FLAKY events recorded in the flake store.';
  const sorted = [...rows].sort((a, b) => b.count - a.count || String(b.lastAt).localeCompare(String(a.lastAt)));
  const top = sorted.slice(0, limit);
  const lines = [`[flaky-report] top ${top.length} of ${sorted.length} distinct FLAKY test(s), most frequent first:`];
  for (const row of top) {
    // When the ledger carries concurrency/hostLoad1m (rows written
    // after this fix), surface them -- a flake that only shows up at high
    // concurrency/high host load is a different animal from one that recurs
    // in isolation.
    const extra = (row.concurrency !== undefined || row.hostLoad1m !== undefined)
      ? ` concurrency=${row.concurrency ?? '?'} hostLoad1m=${row.hostLoad1m ?? '?'}`
      : '';
    // a recurring row either names the F-list row/action that fixes or
    // deletes it, or is flagged unlisted -- there is no silent third state. The
    // actions ledger keys by project DIRECTORY ("packages/ctm/…"), the store by
    // project id ("ctm"), so the lookup goes through the layout table.
    const known = findAction(flakyActions, row.project, row.file, REPO_ROOT);
    const action = known ? `action=${known.action} (${known.row})` : 'action=unlisted';
    lines.push(`  ${String(row.count).padStart(3)}x  [${row.project}] ${row.file} :: ${row.test} (kind=${row.kind || 'flaky'}, last=${row.lastAt || 'unknown'}) ${action}${extra}`);
  }
  lines.push('');
  lines.push('[flaky-report] a recurring entry is a candidate for `bash tools/deflake.sh <file> [n=10]`');
  lines.push('[flaky-report] + a quarantine.json entry with real evidence, or a mock-timer fix.');
  return lines.join('\n');
}

function formatSuspects(suspects) {
  if (!suspects.length) return '';
  const lines = ['', `[flaky-report] SUSPECT: ${suspects.length} ledger entry(ies) have an absolute-path \`file\` -- a fixture path leaked into the flake store, never a real recurring flake:`];
  for (const s of suspects) lines.push(`  [${s.project}] ${s.file} :: ${s.test} (at=${s.at || 'unknown'})`);
  lines.push('[flaky-report] fix the meta-test that spawned this run (set CTM_TEST_FLAKY_LEDGER_PATH / MEMDA_TEST_FLAKY_LEDGER_PATH to an isolated tmp path) and remove these rows from the store.');
  return lines.join('\n');
}

// The `fixed` record's own schema. A fix claim is only worth anything
// with all three parts -- the commit on main, when it landed, and the evidence that it
// did (a deflake run) -- so a record missing any of them is reported and ignored.
function fixedRecordProblems(fixed) {
  const problems = [];
  if (typeof fixed.commit !== 'string' || !/^[0-9a-f]{7,40}$/i.test(fixed.commit)) problems.push('missing commit');
  if (typeof fixed.at !== 'string' || !Number.isFinite(Date.parse(fixed.at))) problems.push('missing or unparseable at');
  if (typeof fixed.evidence !== 'string' || fixed.evidence.trim() === '') problems.push('missing evidence');
  return problems;
}

// The `fixed` records of the actions ledger, by key, each carrying the epoch ms its flake
// history stops counting from. A record missing a part is left out (so it suppresses
// nothing) and reported on its own line, which fails the check: a fix claim without
// evidence is not a fix.
function collectFixedRecords(flakyActions, lines) {
  const byKey = new Map();
  for (const [key, entry] of Object.entries(flakyActions || {})) {
    if (!entry || typeof entry !== 'object') continue;
    const fixed = entry.fixed;
    if (fixed === undefined || fixed === null) continue;
    const problems = fixedRecordProblems(fixed);
    if (problems.length) {
      lines.push(`[nightly-check] invalid fixed record: ${key} (${problems.join(', ')})`);
      continue;
    }
    byKey.set(key, Date.parse(fixed.at));
  }
  return byKey;
}

// The two synthetic quarantine SELECTORS (tools/quarantine-lib.js's own FILE_SENTINEL /
// EXIT_HANG_SENTINEL, which the library keeps private -- the launcher re-spells them the same
// way, `QUARANTINE_FILE_SENTINEL`). A file-level row needs a name no real test can carry, so
// these two literals are the contract, not a second matching rule.
//
//   * `(file)`       -- a whole-file row: it owns EVERY store event for its file, whatever the
//                       event's test name is (a named test, or the synthetic `(exit-hang)`).
//   * `(exit-hang)`  -- a narrower row: it owns only the synthetic `(exit-hang)` event.
//
// It is resolved by the canonical matcher with the sentinel as the SEARCH name (exactly how
// tools/test-process-launcher.js and the runner adapter call it), so a `(file)` row is an
// owned-quarantine row here just as it is at the launcher boundary.
const FILE_SENTINEL = '(file)';
const EXIT_HANG_SENTINEL = '(exit-hang)';

// Is a store event already owned by one of the ledgers' active rows? Matched on the STORE's own
// project-relative spelling (`event.file`, e.g. "tests-integration/fleet-session-lists.test.js"),
// which is exactly how every ledger spells `entry.file` -- the store's `project` id ("ctm") never
// appears in either path, so no path mapping is needed here (the flaky-actions/existence lookups
// still go through `actionKeyFor`, which is the one place a project directory is genuinely needed).
function isQuarantinedEvent(index, event) {
  // (1) A whole-file `(file)` row owns every event for the file.
  if (findQuarantineEntry(index, event.file, FILE_SENTINEL)) return true;
  const testName = String(event.test || '');
  // (2) The `(exit-hang)` sentinel excuses only the synthetic `(exit-hang)` event.
  if (testName === EXIT_HANG_SENTINEL) return findQuarantineEntry(index, event.file, EXIT_HANG_SENTINEL) != null;
  // (3) A named row keeps its existing rule: the observed name contains the entry's name (the
  // canonical matcher's exact-then-substring resolution).
  return findQuarantineEntry(index, event.file, testName) != null;
}

// nightly backstop: the per-run recurrence block only fails tests a change
// reaches, so the nightly is where a recurring flake the runs never reached, or a
// lapsed quarantine entry, turns the night red. Returns { ok, lines }.
//
// Options: `storePath` (the JSONL flake store), `quarantinePaths` (the ledgers to read),
// `now` (the clock), `root` (the repository the rows are resolved against -- default: the
// repo this script lives in), `actions`/`actionsPath` (the fix-action ledger, default
// tools/flaky-actions.json) and `fileExists(relPath)` (the existence probe, default
// fs.existsSync under `root`) -- the last three are injectable so a test can drive both
// the fix records and the tree the rows are checked against.
function nightlyCheck({
  storePath = flakeStorePath(), quarantinePaths = [], now = new Date(),
  root = REPO_ROOT, actionsPath = FLAKY_ACTIONS_PATH, actions, fileExists,
} = {}) {
  const lines = [];
  const seen = new Set();
  const flakyActions = actions === undefined ? loadFlakyActions(actionsPath) : actions;
  const exists = fileExists || ((relPath) => fs.existsSync(path.join(root, relPath)));
  const fixedByKey = collectFixedRecords(flakyActions, lines);
  // A key with an active quarantine entry is already owned; only its expiry reopens it. The
  // index is built from the ledger's ACTIVE rows only (`loadQuarantine` already moved expired
  // ones to `data.expired`), so an expired row still suppresses nothing -- and still reports.
  const quarantines = quarantinePaths.map((quarantinePath) => loadQuarantine(quarantinePath, { now }));
  const quarantineIndexes = quarantines.map((data) => buildQuarantineIndex(data.entries || []));
  const quarantined = (event) => quarantineIndexes.some((index) => isQuarantinedEvent(index, event));
  for (const event of readFlakeEvents({ storePath })) {
    const project = event.project;
    if (!countsAsFlake(event)) continue;
    // A leaked fixture path (absolute, or escaping the tree) is a meta-test's tmp dir, never
    // a real project test file -- and a test file that is no longer in the tree cannot recur.
    if (isSuspectFlakePath(event)) continue;
    const actionKey = actionKeyFor(project, event.file, root);
    if (!exists(actionKey)) continue;
    if (quarantined(event)) continue;
    const key = `${project}\t${event.file}::${event.test}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // a `fixed` record for this file raises the window start past the fix, so the
    // flake history the fix removed no longer keeps the night red.
    const fixedAtMs = fixedByKey.get(actionKey) ?? fixedByKey.get(`${project}/${event.file}`) ?? null;
    const recurrence = checkRecurrence(storePath, `${event.file}::${event.test}`, { project, now, notBefore: fixedAtMs });
    if (recurrence.block) lines.push(`[nightly-check] flaky recurrence: ${project} ${event.file} :: ${event.test} (${recurrence.count} runs in ${recurrence.windowDays} d)`);
  }
  for (const data of quarantines) lines.push(...expiredLines(data));
  return { ok: lines.length === 0, lines };
}

// The ledgers `--nightly-check` reads when
// no explicit `--quarantine` is given. The set is DERIVED from the layout table, so
// every project that carries a
// `<project>/tests/quarantine.json` is read — not only the CTM and agent projects the function used to
// hardcode. Before this, a lapsed entry in a ledger the list never named (create-memda, installer,
// shared-storage, ctm-relay, relay-plugin) was invisible to the nightly. The repository ROOT's own
// ledger — `tests/quarantine.json`, the one the landing queue's auto-quarantine writes a root-owned
// test file into — is added last: the root is not a workspace package, so no project directory
// appears for it (`tools/lib-repo-layout.js#projectFor` calls such a path `root`). A path is carried
// only when the ledger EXISTS on disk, so the set never grows with files the tree does not have.
// `root` defaults to this script's own repository, so cwd never matters.
function defaultQuarantinePaths(root = path.join(__dirname, '..')) {
  const paths = [];
  for (const dir of Object.values(projectDirs(root))) {
    paths.push(path.join(root, dir, 'tests', 'quarantine.json'));
  }
  paths.push(path.join(root, 'tests', 'quarantine.json'));
  return paths.filter((ledger) => fs.existsSync(ledger));
}

function main(limit = 20) {
  const entries = readFlakeEvents().map((event) => ({ project: event.project, event }));
  const rows = buildCounts(entries);
  console.log(formatReport(rows, limit));
  console.log(formatExitHangSection(entries));
  console.log(formatStarvedSection(entries));
  const suspects = findSuspectEntries(entries);
  const suspectReport = formatSuspects(suspects);
  if (suspectReport) console.log(suspectReport);
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--nightly-check')) {
    const valueOf = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
    // `--root` is the repository the check runs against (the tree its rows are resolved in: the
    // file-exists test, and the default quarantine ledgers). Defaults to this script's own repo.
    const root = path.resolve(valueOf('--root') || REPO_ROOT);
    const quarantinePaths = argv.filter((a, i) => argv[i - 1] === '--quarantine');
    const { ok, lines } = nightlyCheck({
      storePath: valueOf('--store'),
      quarantinePaths: quarantinePaths.length ? quarantinePaths : defaultQuarantinePaths(root),
      root,
    });
    for (const line of lines) process.stdout.write(`${line}\n`);
    process.exitCode = ok ? 0 : 1;
  } else {
    main();
  }
}

module.exports = {
  buildCounts, nightlyCheck, defaultQuarantinePaths, formatReport, formatExitHangSection, formatStarvedSection, main, isSuspectAbsolutePath, isEscapingPath, isSuspectFlakePath, findSuspectEntries, formatSuspects, loadFlakyActions, fixedRecordProblems, collectFixedRecords, actionKeyFor, findAction, projectDirFor, FLAKY_ACTIONS_PATH, isQuarantinedEvent, FILE_SENTINEL, EXIT_HANG_SENTINEL,
};

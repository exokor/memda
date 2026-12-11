#!/usr/bin/env node
'use strict';

// The
// run-first LIST builder. This is pure ORDERING INPUT -- it never decides what
// runs; it writes, one repo-relative test path per line, first the tests
// tools/test-impact-graph.js selects for `git diff --name-only <base>...<head>` and
// then the test files with a flake event in the last 14 days, de-duplicated with
// the impacted set first. The runners read this with --run-first-file and hand it
// to tools/test-process-launcher.js's partitionRunFirst.
//
// Usage:
//   node tools/run-first-list.js --root <repo> --base <rev> [--head HEAD] [--out <file>]
//
// --root defaults to this repository; --head defaults to HEAD; --out writes the
// list to a file instead of stdout. Blank lines and `#` comments are ignored by
// the READERS (packages/ctm/bin/run-first-file.js,
// packages/agent/tests/run-hermetic-lib.js); this writer emits neither.
//
// The SAME ordering rule, as an argv filter for the
// gate's "bare lane" phases -- the ones that hand an explicit file list to `node --test`
// instead of a project runner. `--order-argv` reads a first list with `--run-first-file`
// and the candidate shell words from argv (after `--`), and prints those words ONE PER
// LINE, reordered exactly like tools/test-process-launcher.js#partitionRunFirst: the words
// named by the list come first in LIST order, every other word keeps its own, and the
// output is always a permutation of the input. tools/test-gate.sh re-quotes what it reads
// with its own shell_quote_words, so a path never travels through a shell word twice.
//
// Usage:
//   node tools/run-first-list.js --order-argv --run-first-file <list> -- <word> [<word>...]

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const impactGraph = require('./test-impact-graph');
const flakyLedgerLib = require('./flaky-ledger-lib');
const { projectDirs } = require('./lib-repo-layout');

const FLAKE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

const USAGE = 'usage: node tools/run-first-list.js --root <repo> --base <rev> [--head HEAD] [--out <file>]';
const ORDER_USAGE = 'usage: node tools/run-first-list.js --order-argv --run-first-file <list> -- <word> [<word>...]';

function parseArgs(argv) {
  const out = {
    root: path.resolve(__dirname, '..'),
    base: undefined,
    head: 'HEAD',
    out: undefined,
    help: false,
    orderArgv: false,
    runFirstFile: undefined,
    files: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') { out.help = true; continue; }
    // Everything after `--` is the candidate word list of --order-argv: never read as a
    // flag, so a file whose name starts with `-` still travels.
    if (arg === '--') { out.files.push(...argv.slice(index + 1)); break; }
    const value = () => {
      index += 1;
      if (index >= argv.length) throw new Error(`Expected a value after ${arg}.`);
      return argv[index];
    };
    if (arg === '--root') out.root = path.resolve(value());
    else if (arg === '--base') out.base = value();
    else if (arg === '--head') out.head = value();
    else if (arg === '--out') out.out = path.resolve(value());
    else if (arg === '--order-argv') out.orderArgv = true;
    else if (arg === '--run-first-file') out.runFirstFile = value();
    else if (arg.startsWith('--run-first-file=')) out.runFirstFile = arg.slice('--run-first-file='.length);
    else if (arg.startsWith('--')) throw new Error(`Unknown argument: ${arg}`);
    else out.files.push(arg);
  }
  if (out.help) return out;
  // The two modes carry different required inputs: the list builder needs a base rev, the
  // argv filter needs the first list. Never both, never neither.
  if (out.orderArgv) {
    if (typeof out.runFirstFile !== 'string' || !out.runFirstFile.trim()) throw new Error(ORDER_USAGE);
  } else if (typeof out.base !== 'string' || !out.base.trim()) {
    throw new Error(USAGE);
  }
  return out;
}

// The change set the impact graph is asked about: repo-relative paths, exactly the
// form tools/test-impact-graph.js#selectTests normalizes and its own callers pass. A
// git failure (an unknown rev, a root that is not a repository) is reported as this
// tool's own one-line error instead of leaking git's raw stderr beside it.
function gitChangedFiles(root, base, head) {
  let raw;
  try {
    raw = execFileSync(
      'git',
      ['-c', 'core.quotePath=false', 'diff', '--name-only', `${base}...${head}`],
      { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } catch (error) {
    const detail = String(error.stderr || '').trim().split('\n').filter(Boolean)[0];
    throw new Error(`git diff ${base}...${head} failed${detail ? `: ${detail}` : ''}`);
  }
  return raw.split('\n').map((line) => line.trim()).filter(Boolean);
}

// (a) the change-impacted tests, through the SAME graph/selector the runners use
// for --changed. Sorted so the list is deterministic (the graph's own order follows
// the diff's).
function selectedImpactedTests(root, changed) {
  const tests = impactGraph.discoverTestFiles(root);
  const { graph } = impactGraph.loadOrBuildGraph(root);
  const { selected } = impactGraph.selectTests(graph, changed, { tests });
  return [...selected].filter((rel) => rel.endsWith('.test.js')).sort();
}

// (b) test files with a flake event in the window. The ledger row's `file` is
// project-relative (e.g. `tests/x.test.js`) and its `project` is `ctm`/`memda`;
// the repo-relative key joins them through the ONE layout table. A few historical
// rows already carry their project directory (a run whose own root differed from
// the checkout root), so a value that already starts with the project directory is
// used as written; a value that still resolves outside the repo is dropped rather
// than emitted as a path no runner can match.
//
// Only rows a rerun-pass wrote for a TEST count: `kind === 'flaky'` (the value
// tools/flaky-ledger-lib.js#classifyEventKind writes for a file::test that failed then
// passed on the rerun) AND flaky-ledger-lib's own countsAsFlake predicate -- the ONE
// predicate tools/flaky-report.js (`npm run test:flaky-report`) judges recurrence by. The
// store is mostly attribution rows (`infra` ~77% of it, plus `starved`, `bundle-timeout`,
// `bundle-no-plan`, `exit-hang`), which name the host or harness, never a test; without
// this filter an empty diff still yields most of the suite and the order is meaningless.
function recentFlakeTests(root, { now = Date.now(), storePath = flakyLedgerLib.flakeStorePath() } = {}) {
  const dirs = projectDirs(root);
  const records = flakyLedgerLib.readFlakeEvents({ storePath, sinceMs: now - FLAKE_WINDOW_MS });
  const out = new Set();
  for (const record of records) {
    const dir = record && typeof record.project === 'string' ? dirs[record.project] : undefined;
    if (!dir || typeof record.file !== 'string' || !record.file.endsWith('.test.js')) continue;
    if (!flakyLedgerLib.countsAsFlake(record) || record.kind !== 'flaky') continue;
    if (path.isAbsolute(record.file) || record.file.startsWith('..')) continue;
    const rel = record.file.startsWith(`${dir}/`) ? record.file : `${dir}/${record.file}`;
    out.add(rel);
  }
  return [...out].sort();
}

// The list, de-duplicated, the impacted set first ("(1) ... then (2)").
function buildRunFirstList(root, base, { head = 'HEAD', now = Date.now(), storePath } = {}) {
  const changed = gitChangedFiles(root, base, head);
  const ordered = [...selectedImpactedTests(root, changed), ...recentFlakeTests(root, { now, storePath })];
  const seen = new Set();
  const list = [];
  for (const rel of ordered) {
    if (seen.has(rel)) continue;
    seen.add(rel);
    list.push(rel);
  }
  return list;
}

// The first list as the READER forms spell it -- one repo-relative path per line,
// blank lines and `#` comments ignored (the same convention
// packages/ctm/bin/run-first-file.js and packages/agent/tests/run-hermetic-lib.js read, and
// exactly what this file's own writer emits). A file this process cannot read is an error,
// never a silent empty list: the caller (tools/test-gate.sh) catches the non-zero exit and
// leaves the phase command exactly as it was built.
function readFirstList(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    throw new Error(`--run-first-file: cannot read ${filePath}`);
  }
  const seen = new Set();
  const list = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    list.push(trimmed);
  }
  return list;
}

// The SAME stable partition tools/test-process-launcher.js#partitionRunFirst applies
// (01-load-cache.js) -- words matching the first list come first IN LIST order, every other
// word keeps its own order, and the output is asserted to be a permutation of the input, so
// a bare lane can never be handed a shorter (or longer) file list than the one it was built
// with. A word the list does not name is never invented and never dropped.
function orderArgv(words, firstList) {
  const rank = new Map();
  for (const name of firstList) {
    const key = String(name);
    if (!rank.has(key)) rank.set(key, rank.size);
  }
  const lead = [];
  const rest = [];
  words.forEach((word, position) => {
    const at = rank.get(String(word));
    if (at === undefined) rest.push(word);
    else lead.push({ word, at, position });
  });
  lead.sort((a, b) => (a.at - b.at) || (a.position - b.position));
  const output = [...lead.map((row) => row.word), ...rest];
  if (output.length !== words.length) {
    throw new Error(`--order-argv output is not a permutation of its input (${words.length} in, ${output.length} out)`);
  }
  return output;
}

function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  if (args.orderArgv) {
    const first = readFirstList(args.runFirstFile);
    process.stdout.write(`${orderArgv(args.files, first).join('\n')}${args.files.length ? '\n' : ''}`);
    return 0;
  }
  const list = buildRunFirstList(args.root, args.base, { head: args.head });
  const text = list.length ? `${list.join('\n')}\n` : '';
  if (args.out) {
    fs.mkdirSync(path.dirname(args.out), { recursive: true });
    fs.writeFileSync(args.out, text);
  } else {
    process.stdout.write(text);
  }
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`[run-first-list] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  FLAKE_WINDOW_MS,
  USAGE,
  ORDER_USAGE,
  parseArgs,
  gitChangedFiles,
  selectedImpactedTests,
  recentFlakeTests,
  buildRunFirstList,
  readFirstList,
  orderArgv,
  main,
};

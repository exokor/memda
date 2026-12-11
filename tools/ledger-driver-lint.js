#!/usr/bin/env node
'use strict';

// ledger-driver-lint: every ratchet ledger under a `lint/` directory must declare a merge driver.
//
// WHAT  Lists the tracked files matched by LEDGER_PATHSPECS (`**/lint/*baseline*.json`,
//       `**/lint/*-freeze.json`, and the other ratchet-ledger shapes: `**/lint/*golden*.json`,
//       `**/lint/*ceiling*.json`, `**/lint/*pins*.json` and `**/tests/quarantine.json`, plus the
//       own follow-up -- the oversight ratchet `**/lint/*metrics*.json`), asks git for
//       the `merge` attribute of ALL of them in ONE call (`git check-attr --stdin -z merge`), and fails
//       (exit 1) naming every path whose value is `unspecified`. A ledger with no row is one two
//       branches cannot compose: git reports "both modified" and the landing queue resolves it by hand
//       on every main move.
// WHY   A test-reach ceiling job and queued jobs can otherwise conflict on
//       lint/test-reach-baseline.json. The drivers live in tools/ledger-merge.js
//       (counters add, ceilings take the tighter value, exemption sets union) and are registered in
//       the repository's git config by tools/install-hooks.sh; git reads `merge.<name>.driver` only
//       from config, never from the tree, so a row without that registration is inert.
// THE GLOB IS THE CONTRACT: LEDGER_PATHSPECS above. A ledger named outside it (another directory,
//       another suffix) must EXTEND THIS GLOB IN THE SAME COMMIT -- nothing else ever asks a ledger
//       for a driver, so a new ratchet would silently ship without one. The pathspec carries git's
//       explicit glob magic (`:(glob)`): without it `**/lint/` never matches a TOP-LEVEL `lint/` (a
//       bare pathspec `*` does not cross `/`), which is exactly where the two ledgers this rule exists
//       for live (lint/test-reach-baseline.json, lint/oss-isolation-baseline.json).
//       Extended the glob by the shapes
//       beyond the baselines and freezes: the protocol snapshots (`*golden*.json`), the count
//       ceilings (`*ceiling*.json`), the source pins (`*pins*.json`) and every quarantine ledger --
//       the three under each tree's `tests/`, the only ledgers outside a `lint/` directory. The rule
//       the header's remedy text
//       already prescribes for a new ledger -- "put it under the glob (or extend that glob in the same
//       commit)" -- is what this is, and it is what makes the 9 added rows in `.gitattributes`
//       permanent: before the extension nothing asked a golden or a quarantine ledger for a driver.
// EXEMPT: the ledgers listed below are deliberately driverless -- a row on them would be wrong, not
//       missing. Each one is REBUILT from the tree by the owning lint named beside it (shrink-only
//       ratchets are resolved by rerunning that writer in its own isolated commit, see
//       tools/check-isolated-commit.js `isLintBaseline`, never by composing two sides' numbers), or it
//       is a hand-written reason/grandfather list no arithmetic applies to. A NEW file under the glob
//       is not on this list, so it fails here until it has either a row or an entry here with a
//       verified reason.
//
// Usage: node tools/ledger-driver-lint.js [--root <repo>]
// Exit 0 prints the checked count; exit 1 lists every non-exempt ledger with no driver; exit 2 is a
// usage or git failure (nothing about the tree was decided).

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { binDirName } = require('../packages/shared/repo-root.js');

const EXIT_FAIL = 1;
const EXIT_USAGE = 2;

// Git's attribute name, and the pathspecs of the glob above. `:(glob)` is REQUIRED: see THE GLOB IS
// THE CONTRACT in the header.
const MERGE_ATTR = 'merge';
const UNSPECIFIED = 'unspecified';
// One pathspec per ledger SHAPE under a `lint/` directory, plus the quarantine ledgers, which live
// under `tests/`. A new shape is added HERE, in the commit that adds the first ledger of that shape.
const LEDGER_PATHSPECS = [
  ':(glob)**/lint/*baseline*.json',
  ':(glob)**/lint/*-freeze.json',
  ':(glob)**/lint/*golden*.json',
  ':(glob)**/lint/*ceiling*.json',
  ':(glob)**/lint/*pins*.json',
  // The oversight ratchet
  // (`packages/ctm/lint/oversight-metrics.json`), the corpus metrics its gate compares
  // against. It matched no earlier shape -- its name is `metrics`, not a baseline/golden/ceiling/pin.
  ':(glob)**/lint/*metrics*.json',
  ':(glob)**/tests/quarantine.json',
  // The per-destination quarantine
  // ledgers, one per routing destination id, merged by `ledger-union` (the `.gitattributes` row).
  `:(glob)${binDirName(__dirname)}/export/quarantine/*/quarantine.json`,
];

// One row per exempt ledger: `[path, reason]`. Written as groups so a family shares one verified
// reason; every reason names the script that owns the file and the write flag that regenerates it.
function exempt(reason, paths) {
  return paths.map((ledger) => [ledger, reason]);
}
const EXEMPT = new Map([
  // -- shrink-only count/per-file ratchets, rewritten from a fresh scan by their own lint ----------
  ...exempt('tools/ddl-outside-runner-lint.js --write-baseline|--ratchet rewrites it from a fresh scan (rows move with a split: tools/split-file/ledgers-count.js); rerun the writer, never compose', [
    'packages/ctm/lint/ddl-outside-runner-baseline.json',
    'packages/agent/lint/ddl-outside-runner-baseline.json',
  ]),
  ...exempt('tools/silent-catch-lint.js --write-baseline|--ratchet|--relocate-baseline rewrites it from a fresh scan (relocated by tools/split-file/ledgers-count.js); rerun the writer, never compose', [
    'packages/ctm/lint/silent-catch-baseline.json',
    'packages/agent/lint/silent-catch-baseline.json',
  ]),
  ...exempt('tools/platform-seam-lint.js --write-baseline rewrites it from a fresh scan and refuses to raise a ceiling; rerun the writer, never compose', [
    'lint/platform-seam.baseline.json',
  ]),
  ...exempt('tools/real-life-lint.js --write-baseline rewrites it from a fresh scan and refuses any growth; rerun the writer, never compose', [
    'lint/real-life-baseline.json',
  ]),
  ...exempt('tools/flag-lint.js --update-baseline|--init-baseline|--prune-unexportable|--relocate-baseline rewrites it from a fresh scan, and may only REMOVE pairs; rerun the writer, never compose', [
    'packages/ctm/lint/flag-read-baseline.json',
    'packages/agent/lint/flag-read-baseline.json',
  ]),
  ...exempt('tools/flag-registry-lint.js --init-baseline|--update-baseline rewrites it from a fresh scan and may only shrink; rerun the writer, never compose', [
    'packages/ctm/lint/feature-count-baseline.json',
    'packages/agent/lint/feature-count-baseline.json',
    'packages/agent/lint/feature-health-baseline.json',
  ]),
  ...exempt('packages/ctm/bin/feature-seam-health-lint.js --update-baseline rewrites it from a fresh scan (it adds the seamHealthPercent field of the same ledger, packages/ctm/lib/feature-seam-health.js); rerun the writer, never compose', [
    'packages/ctm/lint/feature-health-baseline.json',
  ]),
  ...exempt('tools/env-mutation-lint.js --update-baseline|--init-baseline rewrites it from a fresh scan and may only shrink; rerun the writer, never compose', [
    'packages/ctm/lint/test-env-mutation-baseline.json',
    'packages/agent/lint/test-env-mutation-baseline.json',
  ]),
  ...exempt('tools/test-hygiene-lint.js --update-baseline|--init-baseline rewrites it from a fresh scan and may only shrink; rerun the writer, never compose', [
    'packages/ctm/lint/test-hygiene-baseline.json',
    'packages/agent/lint/test-hygiene-baseline.json',
  ]),
  ...exempt('tools/tier-placement-lint.js --update-baseline|--init-baseline rewrites it from a fresh scan and may only shrink; rerun the writer, never compose', [
    'packages/ctm/lint/test-tier-baseline.json',
    'packages/agent/lint/test-tier-baseline.json',
  ]),
  ...exempt('tools/dependency-lint.js --update-baseline rewrites it from a fresh scan (refusing any count that rises); rerun the writer, never compose', [
    'packages/ctm/lint/dependency-baseline.json',
    'packages/agent/lint/dependency-baseline.json',
  ]),
  ...exempt('tools/render-spec-lint.js --init-baseline|--update-baseline rewrites it from a fresh scan and may only shrink; rerun the writer, never compose', [
    'packages/ctm/lint/render-spec-baseline.json',
  ]),
  ...exempt('tools/transcript-open-lint.js --write-baseline|--update-baseline rewrites it from a fresh scan (--write-baseline refuses to overwrite an existing file); rerun the writer, never compose', [
    'packages/ctm/lint/transcript-open-baseline.json',
  ]),
  ...exempt('packages/ctm/bin/relay-policy-lint.js --write-baseline rewrites it from a fresh scan and refuses to grow the row count past `ceiling` (--force only when the lint itself learned to see more); rerun the writer, never compose', [
    'packages/ctm/lint/relay-policy-baseline.json',
  ]),
  ...exempt('tools/dynamic-require-lint.js --update-baseline [--allow-grow] rewrites it from a fresh scan, and its own header marks it an isolated ledger; rerun the writer, never compose', [
    'lint/dynamic-require-baseline.json',
  ]),
  ...exempt('tools/fixture-tree-copy-lint.js --write-baseline regenerates it from a fresh scan in its own commit; rerun the writer, never compose', [
    'lint/fixture-tree-copy-baseline.json',
  ]),
  ...exempt('tools/file-size-lint.js --update-baseline rewrites it downward-only from a fresh scan and only --write-freeze may add an entry; the root ledger is empty today, so a row would be dead weight -- rerun the writer, never compose', [
    'lint/file-size-baseline.json',
  ]),
  ...exempt('tools/function-size-lint.js --write-baseline [--allow-grow] rewrites it from a fresh scan and may only shrink; rerun the writer, never compose', [
    'lint/function-size-baseline.json',
  ]),
  ...exempt('tools/real-cli-spawn-lint.js --update-baseline [--allow-grow] rewrites it from a fresh scan and may only shrink; rerun the writer, never compose', [
    'lint/real-cli-spawn-baseline.json',
  ]),
  ...exempt('tools/layout-literal-lint.js --write is its only update path (AGENTS.md: baselines ratchet down) and the mechanical splitter relocates it through tools/split-file/ledgers-count.js; rerun the writer, never compose', [
    'lint/layout-literal-baseline.json',
  ]),
  ...exempt('tools/repo-root-join-lint.js --print|--write rewrites it downward-only from a fresh scan (it never raises a count and never adds a row); rerun the writer, never compose', [
    'lint/repo-root-join-baseline.json',
  ]),
  ...exempt('flat timing counters rewritten whole by `tools/test-timing-lint.js --project-root .. --baseline ../lint/test-timing-baseline.json`; rerun the writer, never compose', [
    'lint/test-timing-baseline.json',
  ]),
  // -- per-project ratchets whose writer lives in the project's own tools/ ---------------------------
  ...exempt('packages/ctm/bin/baseline-owner-lint.js --write-baseline|--update-baseline refreshes the ceilings from a fresh scan and only ever LOWERS one; rerun the writer, never compose', [
    'packages/ctm/lint/baseline-owner.config.json',
  ]),
  ...exempt('tools/dangling-global-lint.js --server --update-baseline rewrites it from a fresh scan and refuses an entry that would grow; rerun the writer, never compose', [
    'packages/ctm/lint/dangling-global-server-baseline.json',
  ]),
  ...exempt('packages/ctm/bin/deadline-lint.js --update-baseline rewrites it from a fresh scan and refuses to raise an entry; rerun the writer, never compose', [
    'packages/ctm/lint/deadline-baseline.json',
  ]),
  ...exempt('packages/ctm/bin/freeze-detector-reader-lint.js --write-baseline rewrites it from a fresh scan and may only REMOVE rows (check mode also fails on a row whose name is emitted nowhere); rerun the writer, never compose', [
    'packages/ctm/lint/freeze-detector-reader-baseline.json',
  ]),
  ...exempt('packages/ctm/bin/main-sync-io-baseline.js --write regenerates it from a fresh scan (sorted, whole-file); rerun the writer, never compose', [
    'packages/ctm/lint/main-sync-io-baseline.json',
  ]),
  ...exempt('packages/ctm/bin/memory-decision-inputs-lint.js --update-baseline rewrites it downward-only from a fresh scan; rerun the writer, never compose', [
    'packages/ctm/lint/memory-decision-inputs-baseline.json',
  ]),
  ...exempt('packages/ctm/bin/occluding-dom-writer-lint.js --write-baseline lowers every entry to the current count (never more); rerun the writer, never compose', [
    'packages/ctm/lint/occluding-dom-writer-baseline.json',
  ]),
  ...exempt('packages/ctm/bin/off-protocol-send-lint.js --update-baseline rewrites it downward-only from a fresh scan; rerun the writer, never compose', [
    'packages/ctm/lint/off-protocol-send-baseline.json',
  ]),
  ...exempt('packages/ctm/bin/read-pool-caller-lint.js --write-baseline regenerates it from a fresh scan and refuses to add a row once the file exists; rerun the writer, never compose', [
    'packages/ctm/lint/read-pool-caller-baseline.json',
  ]),
  ...exempt('packages/ctm/bin/session-access-lint.js --update-baseline rewrites it downward-only from a fresh scan; rerun the writer, never compose', [
    'packages/ctm/lint/session-access-baseline.json',
  ]),
  ...exempt('packages/ctm/bin/status-verdict-lint.js --write-baseline|--ratchet rewrites it from a fresh scan (relocated by tools/split-file/ledgers-count.js); rerun the writer, never compose', [
    'packages/ctm/lint/status-verdict-baseline.json',
  ]),
  ...exempt('packages/ctm/bin/submission-wire-name-lint.js --relocate-baseline rewrites it from a fresh scan when a split moves the file it counts; rerun the writer, never compose', [
    'packages/ctm/lint/submission-wire-name-baseline.json',
  ]),
  ...exempt('packages/ctm/bin/toast-key-lint.js --write-baseline rewrites it from a fresh scan and may only shrink; rerun the writer, never compose', [
    'packages/ctm/lint/toast-key-baseline.json',
  ]),
  ...exempt('packages/ctm/bin/program-oversight-gate.js --write-golden rebuilds the whole file from a fresh census scan (`bash tools/regen-golden.sh oversight-metrics` passes that flag); it is a whole-file projection, so rerun the writer in its own isolated commit, never compose', [
    'packages/ctm/lint/oversight-metrics.json',
  ]),
  ...exempt('packages/agent/bin/browser-open-lint.js --write-baseline|--ratchet rewrites it from a fresh scan and may only shrink; rerun the writer, never compose', [
    'packages/agent/lint/browser-open-baseline.json',
  ]),
  // -- files with no writer at all: hand-written lists, edited as their own isolated commit --------
  ...exempt('a hand-written reason list (every row carries G|F|B|S1 for its rAF site, packages/ctm/bin/raf-site-lint.js): rows are MOVED by a split (tools/split-file/ledgers-raf-site.js) and the key-move check, and no numeric composition exists to drive', [
    'packages/ctm/lint/raf-site-baseline.json',
  ]),
  ...exempt('one ungated-file count, lowered by hand in an isolated commit after `packages/ctm/bin/render-ungated-lint.js --print`; there is no arithmetic for a driver to apply', [
    'packages/ctm/lint/render-ungated-baseline.json',
  ]),
  ...exempt('per-mcp_profile token ceilings measured by packages/ctm/bin/context-budget.js --check; its own note fixes the only update path at an isolated commit (raise only there), so there is no composition to drive', [
    'packages/ctm/lint/context-budget-baseline.json',
  ]),
  ...exempt('flat memda timing counters rewritten whole by `tools/test-timing-lint.js --project-root . --baseline lint/test-timing-baseline.json` (the same shape as packages/ctm/lint/test-timing-baseline.json, which has a row); rerun the writer, never compose', [
    'packages/agent/lint/test-timing-baseline.json',
  ]),
]);

function runGit(root, args, input) {
  const result = spawnSync('git', args, { cwd: root, input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error) return { status: null, stdout: '', stderr: `git ${args[0]} could not be spawned: ${result.error.message}` };
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

// Tracked ledgers under the glob, in `git ls-files` order (the tree's own).
function listLedgers(root) {
  const listed = runGit(root, ['ls-files', '-z', '--', ...LEDGER_PATHSPECS]);
  if (listed.status !== 0) return { error: `git ls-files exited ${listed.status}: ${listed.stderr.trim()}` };
  return { paths: listed.stdout.split('\0').filter(Boolean) };
}

// The one `git check-attr` call. Output is NUL-separated triples: <path>\0<attr>\0<value>\0.
function mergeAttrValues(root, paths) {
  const checked = runGit(root, ['check-attr', '--stdin', '-z', MERGE_ATTR], paths.map((p) => `${p}\0`).join(''));
  if (checked.status !== 0) return { error: `git check-attr exited ${checked.status}: ${checked.stderr.trim()}` };
  const fields = checked.stdout.split('\0');
  if (fields.length && fields[fields.length - 1] === '') fields.pop();
  if (fields.length % 3 !== 0) return { error: `git check-attr returned ${fields.length} NUL-separated fields, not a multiple of 3` };
  const values = new Map();
  for (let i = 0; i < fields.length; i += 3) values.set(fields[i], fields[i + 2]);
  return { values };
}

// Advisory only: the kind a NEW ledger of this shape most likely wants (the real rule table is the
// header of tools/ledger-merge.js). A flat document of numbers is counters; a per-path numeric map is
// a size ceiling; anything else is maps (union) until a reviewer says otherwise.
function suggestKind(root, ledger) {
  let document;
  try {
    document = JSON.parse(fs.readFileSync(path.join(root, ledger), 'utf8'));
  } catch (error) {
    // REPORT, never swallow: an unparsable ledger still gets a failure line, and the reason is why
    // the suggestion fell back to the default rather than a shape read.
    process.stderr.write(`[ledger-driver-lint] ${ledger}: not readable as JSON (${error.message}); suggesting the default kind\n`);
    return 'ledger-union';
  }
  if (!document || typeof document !== 'object' || Array.isArray(document)) return 'ledger-union';
  const entries = Object.entries(document);
  const numericMap = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && Object.values(value).every((leaf) => typeof leaf === 'number');
  if (entries.length && entries.every(([, value]) => typeof value === 'number')) return 'ledger-count';
  if (numericMap(document.ceilings)) return 'ledger-count';
  if (numericMap(document.files)) return 'ledger-ceiling';
  // `{ "ceiling": N, "reason-*": "…" }` (the native-launch ceiling): the numeric `ceiling` leaf is
  // what the ledger-ceiling driver composes, and the reason strings merge as ordinary scalars.
  if (typeof document.ceiling === 'number') return 'ledger-ceiling';
  return 'ledger-union';
}

function parseArgs(args) {
  let root = '';
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--root') { root = args[i + 1] || ''; i += 1; continue; }
    return { error: `unknown argument ${args[i]}` };
  }
  const resolved = path.resolve(root || process.cwd());
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (error) {
    return { error: `--root ${resolved} is not readable: ${error.message}` };
  }
  if (!stat.isDirectory()) return { error: `--root ${resolved} is not a directory` };
  return { root: resolved };
}

function main(argv) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    process.stderr.write(`usage: node tools/ledger-driver-lint.js [--root <repo>]\n${parsed.error}\n`);
    return EXIT_USAGE;
  }
  const { root } = parsed;
  const listed = listLedgers(root);
  if (listed.error) {
    process.stderr.write(`[ledger-driver-lint] ${listed.error}\n`);
    return EXIT_USAGE;
  }
  if (!listed.paths.length) {
    process.stderr.write(`[ledger-driver-lint] no tracked file matches ${LEDGER_PATHSPECS.join(' or ')} under ${root}\n`);
    return EXIT_USAGE;
  }
  const attributes = mergeAttrValues(root, listed.paths);
  if (attributes.error) {
    process.stderr.write(`[ledger-driver-lint] ${attributes.error}\n`);
    return EXIT_USAGE;
  }
  const failures = [];
  let exemptCount = 0;
  for (const ledger of listed.paths) {
    const value = attributes.values.get(ledger);
    if (value === undefined) {
      process.stderr.write(`[ledger-driver-lint] ${ledger}: git check-attr reported no ${MERGE_ATTR} value\n`);
      return EXIT_USAGE;
    }
    if (value !== UNSPECIFIED) continue;
    if (EXEMPT.has(ledger)) { exemptCount += 1; continue; }
    failures.push(`${ledger}: no merge driver (git check-attr ${MERGE_ATTR} = ${value}); add "${ledger} merge=${suggestKind(root, ledger)}" to .gitattributes, or list it in EXEMPT in this script with the reason its own lint rewrites it`);
  }
  if (failures.length) {
    process.stderr.write(`[ledger-driver-lint] ${failures.length} ratchet ledger(s) cannot compose a merge:\n`);
    for (const failure of failures) process.stderr.write(`  ${failure}\n`);
    process.stderr.write(`[ledger-driver-lint] the drivers are registered by tools/install-hooks.sh (merge.<name>.driver is read from the repository's git config, never from the tree)\n`);
    return EXIT_FAIL;
  }
  process.stdout.write(`[ledger-driver-lint] ${listed.paths.length} ledger(s) checked, ${listed.paths.length - exemptCount} with a driver, ${exemptCount} exempt\n`);
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { main, LEDGER_PATHSPECS, EXEMPT };

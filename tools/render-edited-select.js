#!/usr/bin/env node
'use strict';

// Select the render specs a
// commit edits -- the staged `tests/rendering/**/*.spec.js` files themselves, plus
// every spec whose relative-require closure reaches a staged
// `tests/rendering/{helpers,fixtures}/**` file -- and prove each one once per
// STAGED TREE through a content-addressed receipt.
//
//   node tools/render-edited-select.js --staged [--base <ref>] [--receipts <dir>] --json
//     stdout: { treeKey, selected, covered, uncovered, maxSpecs: 3 }
//       treeKey  = sha256 of the CTM package subtree of the staged index (`git
//                  write-tree --prefix=<CTM package>/` over a temporary copy of the
//                  index, with that package's docs/ tree and tests/.deflake/
//                  evidence removed)
//       selected = staged spec files U specs whose require closure reaches a staged
//                  tests/rendering/{helpers,fixtures}/** file (repo-relative, sorted)
//       covered  = selected specs carrying a matching receipt for treeKey
//       uncovered = selected - covered
//     --base <ref> is the diff base for "staged" (default HEAD = the index vs HEAD;
//     the pre-commit hook runs the gate inside a snapshot worktree whose index is
//     clean, so it passes --base HEAD~1). When that base is the first parent of a
//     MERGE snapshot (the hook records MERGE_HEAD as a second parent), "staged" is
//     what differs from every parent -- the merge's own edits, not the other
//     parent's already-gated history.
//     exit 0 always (selection never fails); the gate phase decides.
//
//   node tools/render-edited-select.js --write-receipt --tree-key <k> --spec <path> \
//        --run-summary <run-summary.json> [--receipts <dir>]
//     writes <dir>/<k>/<sha256(spec)>.json ONLY when every expected case of <path>
//     is proven or excused. A case proves the spec by passing on its first attempt
//     (status 'passed', retry 0) or by being a DECLARED skip; it is EXCUSED when the
//     CTM quarantine ledger (`<ctm-dir>/tests/quarantine.json`) carries its row (listed
//     under `quarantined`, never counted as a proof) or when the render lane's own
//     isolated rerun passed it (listed under `flaky`, the lane's flake-store row is the
//     evidence). A first-attempt failure with neither is refused, as is an unrun
//     expected case and an unexpected skip.
//
//   node tools/render-edited-select.js --run [--receipts <dir>] <spec...>
//     computes treeKey, runs tools/test-render-lane.js --project full <specs...> with
//     CTM_RENDER_OUTPUT_DIR set (the caller's dir, else a fresh temp dir), then
//     writes a receipt per spec whose cases are all proven or excused (above). Exit
//     non-zero if any spec failed or could not be receipted (a retry-only pass is
//     not a pass; a rerun pass is FLAKY and is printed, not silently proven).
//     The fresh temp dir is this run's scratch and is removed on a pass;
//     a failing run keeps it, and a caller-named dir is never removed.
//
// Receipts default to ${CTM_RENDER_RECEIPTS_DIR:-~/.cache/ctm-memda-test-results/render-receipts}.
// CommonJS, Node built-ins only; the require scan is self-contained (no impact graph).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
// The CTM package directory comes from the layout table (./lib-repo-layout.js): the oss export
// carries it at `packages/ctm`, so a bare package-name segment is true in one tree only.
const { projectDirs } = require('./lib-repo-layout.js');
// The ONE quarantine-ledger reader every runner and the render reporter share, so a render-edited
// case is excused by the SAME row a unit test would be (`packages/ctm/tests/quarantine.json`).
const quarantineLib = require('./quarantine-lib.js');
// The machine-level flake store writer (`~/.cache/ctm-memda-test-results/flake-events.jsonl`), the
// same store and record shape every runner uses.
const flakyLedgerLib = require('./flaky-ledger-lib.js');

const TAG = '[render-edited]';
const MAX_SPECS = 3;
const RENDERING_DIR = 'packages/ctm/tests/rendering';
const SPEC_SUFFIX = '.spec.js';
const HELPER_DIR_RE = /^packages\/ctm\/tests\/rendering\/(helpers|fixtures)\//;
// The tree key is the CTM package subtree only, and two directories inside it are left out of it:
// the package's docs tree and its per-test deflake evidence. Both are named RELATIVE to the prefix,
// so the subtree this key describes and the paths removed from it cannot drift apart.
const CTM_TREE_PREFIX = 'packages/ctm/';
const REMOVED_FROM_TREE_KEY = ['docs', 'tests/.deflake'].map((rel) => CTM_TREE_PREFIX + rel);
const REQUIRE_RE = /require\(\s*['"]([^'"]+)['"]\s*\)/g;

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function git(root, args, options = {}) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
}

function repoRoot(cwd = process.cwd()) {
  return git(cwd, ['rev-parse', '--show-toplevel']).trim();
}

function defaultReceiptsDir() {
  return process.env.CTM_RENDER_RECEIPTS_DIR
    || path.join(os.homedir(), '.cache', 'ctm-memda-test-results', 'render-receipts');
}

// A spec path may arrive repo-relative (packages/ctm/tests/rendering/x.spec.js)
// or relative to the CTM package directory (tests/rendering/x.spec.js). Canonicalize to the
// repo-relative form, which is what --staged prints and what receipts are keyed by.
function canonicalSpec(spec) {
  const slash = String(spec).split(path.sep).join('/');
  return slash.startsWith('packages/ctm/') ? slash : `packages/ctm/${slash.replace(/^\.?\//, '')}`;
}

function ctmRelativeSpec(spec) {
  const canonical = canonicalSpec(spec);
  return canonical.startsWith('packages/ctm/') ? canonical.slice('packages/ctm/'.length) : canonical;
}

// treeKey: sha256 of the packages/ctm/ subtree of the staged index, with the
// two always-irrelevant directories dropped so a docs-only or deflake-ledger change
// cannot invalidate a receipt. A temporary index copy keeps the real index untouched.
function computeTreeKey(root) {
  const indexPath = git(root, ['rev-parse', '--git-path', 'index']).trim();
  const absoluteIndex = path.isAbsolute(indexPath) ? indexPath : path.resolve(root, indexPath);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-render-treekey-'));
  const tmpIndex = path.join(tmpDir, 'index');
  const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
  try {
    fs.copyFileSync(absoluteIndex, tmpIndex);
    try {
      git(root, ['rm', '--cached', '-r', '-q', '--ignore-unmatch', '--', ...REMOVED_FROM_TREE_KEY], { env });
    } catch { /* expected: the excluded paths may not be tracked (fresh fixture, partial tree) */ }
    let tree = '';
    try {
      tree = git(root, ['write-tree', `--prefix=${CTM_TREE_PREFIX}`], { env }).trim();
    } catch { /* expected: no packages/ctm/ entries staged -- the empty key still keys receipts */ }
    return sha256(tree);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function diffNamesAgainst(root, ref) {
  const out = git(root, ['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR', ref]);
  return out.split('\0').filter(Boolean);
}

// The pre-commit hook snapshots a MERGE commit with every parent (pre-commit-hook.sh:
// `commit-tree -p HEAD -p MERGE_HEAD`) and still passes `--base HEAD~1`. Against the first
// parent alone, everything the other parent already carried looks "edited" -- a merge of
// main that touched tests/rendering/helpers/dev-server.js selected every spec. What a merge itself
// edits is what differs from EVERY parent;
// content one parent already carried was gated when it landed there. So when `base` is
// HEAD's first parent and HEAD has more parents, the staged set is the intersection of the
// diffs against each parent. A plain (single-parent) commit is unchanged.
function extraMergeParents(root, base) {
  let baseOid;
  let head;
  try {
    baseOid = git(root, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]).trim();
    head = git(root, ['rev-list', '--parents', '--max-count=1', 'HEAD']).trim().split(/\s+/);
  } catch { /* expected: an unborn HEAD or an unresolvable base -- no merge parents to consult */
    return [];
  }
  const parents = head.slice(1);
  if (parents.length < 2 || parents[0] !== baseOid) return [];
  return parents.slice(1);
}

function stagedPaths(root, base = 'HEAD') {
  let paths = diffNamesAgainst(root, base);
  for (const parent of extraMergeParents(root, base)) {
    const alsoEdited = new Set(diffNamesAgainst(root, parent));
    paths = paths.filter((p) => alsoEdited.has(p));
  }
  return paths;
}

function listRenderSpecs(root) {
  const out = git(root, ['ls-files', '-z', '--', RENDERING_DIR]);
  return out.split('\0').filter((p) => p.endsWith(SPEC_SUFFIX));
}

// Resolve one require() specifier relative to the requiring file, returning the first
// candidate that exists on disk (else the bare relative form). Only relative specifiers
// participate; a bare package name is not part of the edited-helper closure.
function resolveSpecifier(root, fromFile, specifier) {
  if (!specifier.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
  const candidates = [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, `${base}.json`, `${base}/index.js`];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(root, candidate))) return candidate;
  }
  return base;
}

// The recursive relative-require closure of one spec, excluding the entry itself.
// A visited set bounds the walk; specifiers are relative so node_modules is never entered.
function requireClosure(root, entry) {
  const seen = new Set();
  const stack = [entry];
  while (stack.length) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!/\.(js|mjs|cjs)$/.test(file)) continue;
    let source;
    try {
      source = fs.readFileSync(path.join(root, file), 'utf8');
    } catch { continue; /* expected: a resolved candidate may be a directory-style miss */ }
    for (const match of source.matchAll(REQUIRE_RE)) {
      const resolved = resolveSpecifier(root, file, match[1]);
      if (resolved && !seen.has(resolved)) stack.push(resolved);
    }
  }
  seen.delete(entry);
  return seen;
}

function select(root, base) {
  const staged = stagedPaths(root, base);
  const stagedSpecs = staged.filter((p) => p.startsWith(`${RENDERING_DIR}/`) && p.endsWith(SPEC_SUFFIX));
  const stagedHelpers = staged.filter((p) => HELPER_DIR_RE.test(p));
  const selected = new Set(stagedSpecs);
  if (stagedHelpers.length) {
    for (const spec of listRenderSpecs(root)) {
      const closure = requireClosure(root, spec);
      if (stagedHelpers.some((helper) => closure.has(helper))) selected.add(spec);
    }
  }
  return [...selected].sort();
}

function receiptFile(dir, treeKey, spec) {
  return path.join(dir, treeKey, `${sha256(canonicalSpec(spec))}.json`);
}

function readReceipt(dir, treeKey, spec) {
  try {
    const payload = JSON.parse(fs.readFileSync(receiptFile(dir, treeKey, spec), 'utf8'));
    if (payload.treeKey === treeKey && payload.spec === canonicalSpec(spec) && payload.verdict === 'pass' && payload.retries === 0) {
      return payload;
    }
  } catch { /* expected: a missing or malformed receipt is simply not a receipt */ }
  return null;
}

function writeReceipt(dir, treeKey, spec, at = new Date().toISOString(), declaredSkips = [], extra = {}) {
  const payload = { treeKey, spec: canonicalSpec(spec), verdict: 'pass', retries: 0, at, ...(declaredSkips.length ? { declaredSkips } : {}), ...extra };
  fs.mkdirSync(path.join(dir, treeKey), { recursive: true });
  fs.writeFileSync(receiptFile(dir, treeKey, spec), `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  return payload;
}

// The CTM project's own quarantine ledger (`<ctm-dir>/tests/quarantine.json`), or null when this tree
// carries no CTM package directory. The DIRECTORY is the layout table's, never a literal.
function ctmQuarantinePath(root) {
  let dir;
  try {
    dir = projectDirs(root).ctm;
  } catch { /* expected: a bare fixture tree with no layout table -- no ledger to read */
    return null;
  }
  return dir ? path.join(root, dir, 'tests', 'quarantine.json') : null;
}

// The `file\ttest` index the render reporter matches with (`tools/quarantine-lib.js`'s own readers), so a
// render case is excused by exactly the row the runners honour. `quarantinePath === null` means "no
// ledger" (a caller that wants none); the default reads the CTM project ledger of `root`. A MALFORMED
// ledger throws, exactly as it does for every runner (the caller fails the phase rather than passing a
// red it could not read -- the reporter's own fail-closed rule).
function loadQuarantineIndex({ root, quarantinePath }) {
  const file = quarantinePath === null ? null : (quarantinePath || ctmQuarantinePath(root));
  if (!file) return new Map();
  return quarantineLib.buildQuarantineIndex(quarantineLib.loadQuarantine(file).entries);
}

// `quarantine-reporter.js#_entryFor`'s matching, reused verbatim: the reporter's own `name` (the
// ` › `-joined title path) is tried first, then the bare case title, both through
// `findQuarantineEntry`'s exact-then-substring rule. `row.name` already carries the title, so the
// second spelling only matters for a summary written by another producer.
function quarantineEntryFor(index, row) {
  for (const name of [row.name, row.title].filter(Boolean)) {
    const entry = quarantineLib.findQuarantineEntry(index, row.file, String(name));
    if (entry) return entry;
  }
  return null;
}

// The render lane's own isolated rerun summary, beside the first run's: `tools/test-render-lane.js` runs
// the rerun with CTM_RENDER_OUTPUT_DIR=<outputDir>/rerun, so its summary lands at
// `<dirname(runSummary)>/rerun/run-summary.json`. Null when the run never reran.
function readRerunSummary(runSummaryPath) {
  try {
    return JSON.parse(fs.readFileSync(path.join(path.dirname(runSummaryPath), 'rerun', 'run-summary.json'), 'utf8'));
  } catch { /* expected: no rerun happened -- the first attempt is the whole evidence */
    return null;
  }
}

// The store the runners append to, honouring CTM_TEST_FLAKY_LEDGER_PATH exactly as
// tools/test-browser-selection-rerun.js#resolveStorePath does.
function resolveFlakeStorePath(root, env = process.env) {
  return env.CTM_TEST_FLAKY_LEDGER_PATH
    ? path.resolve(root, env.CTM_TEST_FLAKY_LEDGER_PATH)
    : flakyLedgerLib.flakeStorePath({ env });
}

// (b) The rerun pass is ALREADY in the machine flake store: the render lane appends its `kind: 'flaky'`
// row before it exits 0 (`tools/test-render-lane.js`). This only READS the store back to confirm the row
// this run just produced is there -- it never writes a second row for the same rerun. `sinceMs` scopes
// the read to THIS run, so a stale row from an earlier run can never stand in for today's evidence.
function rerunEvidencePresent({ storePath, file, test, sinceMs }) {
  const rows = flakyLedgerLib.readFlakeEvents({ storePath, project: 'ctm', file, sinceMs });
  return rows.some((row) => row && row.test === test);
}

// Every EXPECTED case of <spec> (the lane's planned list) must be observed as a first-attempt
// pass (status passed, retry 0), or be excused. Checking only observedCases let a lane that timed out
// mid-file receipt the spec: its unrun cases are simply absent (receipted anyway).
//
// (a) A case the CTM quarantine ledger covers is EXCUSED: it failed (or never ran because it was
// quarantined) but its row is the ledger's, not this commit's. The receipt lists it under `quarantined`
// and never counts it as proven. An EXPIRED row does not excuse (`loadQuarantine` drops it), as
// everywhere else.
// (b) A case that failed its first attempt and PASSED the lane's isolated rerun is FLAKY, handled as
// the unit runners handle it: it does not fail the phase, it is listed under `flaky`, and the machine
// flake store already carries the lane's row for it. A case that failed the rerun too stays a real
// failure and the receipt is refused.
function writeReceiptFromSummary({
  dir, treeKey, spec, runSummary,
  rerunSummary, quarantineIndex, quarantinePath, storePath, sinceMs = 0,
  root = path.resolve(__dirname, '..'), env = process.env,
}) {
  const canonical = canonicalSpec(spec);
  const relative = ctmRelativeSpec(canonical);
  const summary = JSON.parse(fs.readFileSync(runSummary, 'utf8'));
  const forSpec = (list) => (Array.isArray(list) ? list : []).filter((row) => row && row.file === relative);
  const expected = forSpec(summary.expectedCases);
  const observed = forSpec(summary.observedCases);
  if (!expected.length) throw new Error(`no expected cases for ${canonical} in ${runSummary}`);
  const index = quarantineIndex || loadQuarantineIndex({ root, quarantinePath });
  const observedById = new Map(observed.map((row) => [row.id, row]));
  const rerun = rerunSummary === undefined ? readRerunSummary(runSummary) : rerunSummary;
  // The rerun proves a case only when it ran the SAME case (id, file and name) and it PASSED.
  const rerunPassed = new Map(((rerun && rerun.observedCases) || [])
    .filter((row) => row && row.status === 'passed')
    .map((row) => [row.id, row]));
  const declaredSkip = (row) => row.status === 'skipped' && row.expectedStatus === 'skipped' && row.retry === 0;
  const quarantined = [];
  const flaky = [];
  const unrun = [];
  const bad = [];
  for (const row of expected) {
    // (a) The ledger excuses first: a quarantined case is neither a proof nor a red, whatever it did.
    const entry = quarantineEntryFor(index, row);
    if (entry) {
      quarantined.push({ name: row.name || row.id || entry.test, test: entry.test, owner: entry.owner });
      continue;
    }
    const seen = observedById.get(row.id);
    if (!seen) {
      unrun.push(row);
      continue;
    }
    if (declaredSkip(seen) || (seen.status === 'passed' && seen.retry === 0)) continue;
    // (b) A first-attempt failure this run's isolated rerun then passed is FLAKY, not a red.
    const proof = rerunPassed.get(seen.id);
    if (proof && proof.file === seen.file && proof.name === seen.name) {
      flaky.push(seen.name || seen.id);
      continue;
    }
    bad.push(seen);
  }
  if (unrun.length) {
    throw new Error(`refusing receipt for ${canonical}: ${unrun.length} of ${expected.length} expected cases never ran (first: ${unrun[0].name || unrun[0].id})`);
  }
  if (bad.length) {
    const first = bad[0];
    throw new Error(`refusing receipt for ${canonical}: ${first.name || first.id || 'case'} status=${first.status} retry=${first.retry}`
      + (first.status === 'skipped' ? ` expectedStatus=${first.expectedStatus}` : ''));
  }
  // A DECLARED skip (test.skip / test.fixme: Playwright expectedStatus 'skipped') is the spec's own
  // verdict for this environment, not a missing proof: every host skips the opt-in, fixme and
  // real-binary cases, so refusing them made every helper edit uncommittable. A skip Playwright did
  // not expect (a serial describe after a failure carries expectedStatus
  // 'passed') and a summary without expectedStatus stay refused. The receipt lists the skips.
  const declaredSkips = observed.filter(declaredSkip).map((row) => row.name || row.id);
  // (b) Confirm the lane's own flake row for this run is in the machine store (it wrote it before
  // exiting 0). This never writes a second row; a missing row is reported, never silently assumed.
  const flakeMissing = [];
  if (flaky.length && storePath !== null) {
    const store = storePath || resolveFlakeStorePath(root, env);
    for (const name of flaky) {
      if (!rerunEvidencePresent({ storePath: store, file: relative, test: name, sinceMs })) flakeMissing.push(name);
    }
  }
  const extra = {
    ...(quarantined.length ? { quarantined } : {}),
    ...(flaky.length ? { flaky } : {}),
    ...(flakeMissing.length ? { flakeEvidenceMissing: flakeMissing } : {}),
  };
  return writeReceipt(dir, treeKey, canonical, undefined, declaredSkips, extra);
}

function parseArgs(argv) {
  const out = { mode: null, base: 'HEAD', receipts: null, json: false, treeKey: null, spec: null, runSummary: null, specs: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--staged') out.mode = 'staged';
    else if (arg === '--run') out.mode = 'run';
    else if (arg === '--write-receipt') out.mode = 'write-receipt';
    else if (arg === '--json') out.json = true;
    else if (arg === '--base') out.base = argv[++i];
    else if (arg.startsWith('--base=')) out.base = arg.slice('--base='.length);
    else if (arg === '--receipts') out.receipts = argv[++i];
    else if (arg.startsWith('--receipts=')) out.receipts = arg.slice('--receipts='.length);
    else if (arg === '--tree-key') out.treeKey = argv[++i];
    else if (arg.startsWith('--tree-key=')) out.treeKey = arg.slice('--tree-key='.length);
    else if (arg === '--spec') out.spec = argv[++i];
    else if (arg.startsWith('--spec=')) out.spec = arg.slice('--spec='.length);
    else if (arg === '--run-summary') out.runSummary = argv[++i];
    else if (arg.startsWith('--run-summary=')) out.runSummary = arg.slice('--run-summary='.length);
    else if (arg === '--') continue;
    else if (arg.startsWith('--')) throw new Error(`unknown argument: ${arg}`);
    else out.specs.push(arg);
  }
  return out;
}

function printStaged(root, args) {
  const treeKey = computeTreeKey(root);
  const dir = args.receipts || defaultReceiptsDir();
  const selected = select(root, args.base);
  const covered = selected.filter((spec) => readReceipt(dir, treeKey, spec));
  const coveredSet = new Set(covered);
  const uncovered = selected.filter((spec) => !coveredSet.has(spec));
  return { treeKey, selected, covered, uncovered, maxSpecs: MAX_SPECS };
}

function runSpecs(root, args, deps = {}) {
  if (!args.specs.length) throw new Error('--run requires at least one spec path');
  const ctmDir = projectDirs(root).ctm;
  if (!ctmDir) throw new Error(`${TAG} no CTM package directory under ${root} (tools/lib-repo-layout.js)`);
  const spawnLane = deps.spawnLane || ((laneArgs, options) => spawnSync(process.execPath, laneArgs, options));
  const treeKey = computeTreeKey(root);
  const dir = args.receipts || defaultReceiptsDir();
  // A run dir this wrapper created is
  // this run's scratch -- taken back on a PASS, kept on a FAIL (it holds the traces).
  // A caller-named dir (the gate's CTM_RENDER_OUTPUT_DIR) is never ours to remove.
  const createdOutputDir = !process.env.CTM_RENDER_OUTPUT_DIR;
  const outputDir = createdOutputDir
    ? fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-render-edited-'))
    : path.resolve(process.env.CTM_RENDER_OUTPUT_DIR);
  const lane = path.join(__dirname, 'test-render-lane.js');
  // The flake store read is scoped to THIS run: a row the lane appends for its rerun carries a `ts`
  // at/after this instant, so a stale row from an earlier run can never stand in for today's evidence.
  const runStartedMs = Date.now();
  const result = spawnLane([lane, '--project', 'full', ...args.specs.map(ctmRelativeSpec)], {
    cwd: path.join(root, ctmDir),
    env: { ...process.env, CTM_RENDER_OUTPUT_DIR: outputDir },
    stdio: 'inherit',
  });
  const laneCode = result.status === null ? 1 : result.status;
  const runSummary = path.join(outputDir, 'run-summary.json');
  const unproven = [];
  for (const spec of args.specs) {
    try {
      const payload = writeReceiptFromSummary({ dir, treeKey, spec, runSummary, root, sinceMs: runStartedMs });
      process.stdout.write(`${TAG} receipt written: ${canonicalSpec(spec)}\n`);
      // (a)/(b) Printed LOUDLY, as the unit runners print them: a quarantined case is excused by the
      // ledger, and a rerun-pass is FLAKY -- neither is silently folded into "proven".
      for (const row of payload.quarantined || []) {
        process.stdout.write(`${TAG} QUARANTINED (excluded from proof): ${canonicalSpec(spec)} :: ${row.name} (owner ${row.owner || 'n/a'})\n`);
      }
      for (const name of payload.flaky || []) {
        process.stdout.write(`${TAG} FLAKY (rerun passed, not a proof): ${canonicalSpec(spec)} :: ${name}\n`);
      }
      for (const name of payload.flakeEvidenceMissing || []) {
        process.stderr.write(`${TAG} FLAKY evidence missing from the flake store for ${canonicalSpec(spec)} :: ${name}\n`);
      }
    } catch (error) {
      unproven.push(`${canonicalSpec(spec)}: ${error.message}`);
    }
  }
  if (laneCode !== 0) {
    process.stderr.write(`${TAG} render lane failed (exit ${laneCode})\n`);
    return laneCode;
  }
  if (unproven.length) {
    for (const line of unproven) process.stderr.write(`${TAG} not proven: ${line}\n`);
    return 1;
  }
  // PASS, and every read of the run dir (the receipts above) is done: a dir this wrapper
  // created goes with the run. A failing run returned above and keeps its traces; a
  // caller-named dir is never removed.
  if (createdOutputDir) fs.rmSync(outputDir, { recursive: true, force: true });
  return 0;
}

function main(argv) {
  const args = parseArgs(argv);
  if (args.mode === 'staged') {
    const root = repoRoot();
    const result = printStaged(root, args);
    if (args.json) process.stdout.write(`${JSON.stringify(result)}\n`);
    else {
      process.stdout.write(`${TAG} treeKey=${result.treeKey}\n`);
      for (const spec of result.selected) process.stdout.write(`${result.covered.includes(spec) ? 'covered  ' : 'uncovered'} ${spec}\n`);
    }
    return 0;
  }
  if (args.mode === 'write-receipt') {
    if (!args.treeKey || !args.spec || !args.runSummary) throw new Error('--write-receipt requires --tree-key, --spec and --run-summary');
    const dir = args.receipts || defaultReceiptsDir();
    const payload = writeReceiptFromSummary({ dir, treeKey: args.treeKey, spec: args.spec, runSummary: args.runSummary });
    process.stdout.write(`${TAG} receipt written: ${payload.spec} (treeKey ${payload.treeKey})\n`);
    return 0;
  }
  if (args.mode === 'run') return runSpecs(repoRoot(), args);
  throw new Error('usage: render-edited-select.js (--staged [--base <ref>] [--receipts <dir>] --json | --write-receipt --tree-key <k> --spec <p> --run-summary <f> | --run [--receipts <dir>] <spec...>)');
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${TAG} ${error.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = {
  MAX_SPECS,
  canonicalSpec,
  ctmRelativeSpec,
  computeTreeKey,
  defaultReceiptsDir,
  listRenderSpecs,
  parseArgs,
  printStaged,
  readReceipt,
  runSpecs,
  requireClosure,
  select,
  writeReceipt,
  writeReceiptFromSummary,
};

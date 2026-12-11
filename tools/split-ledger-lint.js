#!/usr/bin/env node
'use strict';

// split-ledger-lint: the GATE half of the split move rule.
//
// tools/split-file.js emits lint/split-manifests/<slug>.json AND lint/split-plans/<slug>.json for the
// entry it split, and both name that entry's path (the manifest's `entry`/`state`/`files[]`, the
// plan's `entry` and `layout.dir`). A commit that moves the entry and its split dir without them
// leaves a manifest pointing at paths nothing holds; tests/split-file-emit.test.js covers that
// case. The pre-commit hook refuses it now (tools/check-isolated-commit.js, split
// move), but a commit that skips the hook -- or a landing tree built without one -- is caught HERE,
// because this runs in the gate's always-run `ctm-lint` phase.
//
// For every lint/split-manifests/*.json under the root:
//   * its `entry`, its `state` and every path in `files[]` exist -- except the paths the manifest
//     itself lists in `deleted[]`, which the split REMOVED on purpose (the `node-test` flavour:
//     tools/split-file/emit-node-test.js deletes the entry and emits numbered fragments in its place);
//   * the plan at planPathFor(entry) exists, is JSON, and names the same entry;
//   * sha256(the plan's raw bytes) is the manifest's own planSha256 (the same hash
//     tools/split-file/emit-cjs.js readPlan computes).
// A row with no `entry` is accepted ONLY as a metadata record a unique canonical owner claims
// (tools/split-file/browser-ledger-records.js: the relocate-test-family metadataCatalog proof plus the
// canonical logical-browser-source read). Such a record is counted and validated, not an entry
// manifest; an unknown, orphan, malformed, ambiguous, duplicate or tampered row still fails, with the
// catalog's reason next to `names no entry`.
// A missing path whose same-named file sits under a sibling tier directory (tests/ <->
// tests-integration/ <-> tests-e2e/, same project) is reported with the path it probably moved to,
// which is the fix: move the manifest and plan with it.
//
// Usage: node tools/split-ledger-lint.js [--root <repo>]
// Exit 0 prints `split-ledger-lint: R owner-linked metadata record(s) validated` and then
// `split-ledger-lint: N manifest(s), M file(s) OK` (N counts entry manifests only); exit 1 lists every
// problem.
//
// -- the canonicality half ----------------------------------------------------------------
// A recorded browser-v2 split's manifest, plan and logical record are ONE identity with the maintained
// source beside them, and the export proof refuses a tree whose source no longer re-plans to its
// recorded plan. An edit to an owned member of a split family that does not re-record the family
// still passes pre-commit: the fast path never runs the export-layout / parity-ev1-core-alone phases
// (tools/lib-precommit-phases.js 28-33), the recorder proof runs only when a split ledger is
// staged (tools/check-isolated-commit/parts/01-is-freeze.js), and this lint checked only
// plan<->manifest agreement -- never maintained-source<->plan canonicality. The stale family is
// refused only post-merge, by `browser-v2 export proof: noncanonical source plan`
// (the export's split-export-browser module proveSourceBatch); re-recording the plan, manifest and
// logical record repairs it. The check below runs that very source-side proof over the working tree so
// the stale family is refused HERE instead of there.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isUtf8 } = require('node:buffer');
const { execFileSync } = require('node:child_process');

// The export's source-side proof (the export's split-export-browser module). Optional-require,
// like the module's other readers (the OSS export keeps the export tooling personal): a tree without
// it runs every legacy check below and simply has no browser canonicality verdict to give.
let proveBrowserSourceCanonical = null;
try {
  ({ proveBrowserSourceCanonical } = require('./export/lib/split-export-browser')); // export: optional (tools/export is not exported; a destination tree has no export proof to reuse)
} catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
  /* expected: the OSS export keeps the export tooling personal; the browser proof does not exist here */
}

// planPathFor is the ONE owner of the plan's path (tools/split-file.js planCommand writes it there), so
// this lint never re-derives the slug.
const { planPathFor, MANIFEST_DIR } = require('./check-isolated-commit.js');
const { browserLedgerRecords } = require('./split-file/browser-ledger-records.js');
const { safePath } = require('./split-file/browser-common.js');

function readWorkingFile(root, rel) {
  try {
    safePath(rel);
    let file = fs.realpathSync(root);
    for (const part of rel.split('/')) {
      file = path.join(file, part);
      if (fs.lstatSync(file).isSymbolicLink()) return null;
    }
    if (!fs.statSync(file).isFile()) return null;
    const bytes = fs.readFileSync(file);
    return isUtf8(bytes) ? bytes.toString('utf8') : null;
  } catch { return null; }
}

// The tier directories a test file moves between: a missing path with a same-named file in a sibling
// of these is the "moved between tiers" shape.
const TIER_DIRS = ['tests', 'tests-integration', 'tests-e2e'];

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

// The sibling tier a missing path probably moved to, as the sentence the report appends, or ''.
function movedTierHint(rel, exists) {
  const parts = String(rel).split('/');
  const tier = parts.findIndex((segment) => TIER_DIRS.includes(segment));
  if (tier === -1) return '';
  for (const candidate of TIER_DIRS) {
    if (candidate === parts[tier]) continue;
    const moved = [...parts.slice(0, tier), candidate, ...parts.slice(tier + 1)].join('/');
    if (exists(moved)) return ` (moved to ${moved}? move the manifest and plan with it)`;
  }
  return '';
}

// The manifest files this lint reads, sorted so the report is stable.
function manifestNames(root, listDir) {
  // Owner-linked records are authenticated below; a filename suffix grants no exemption.
  return listDir(MANIFEST_DIR).filter((name) => name.endsWith('.json')).sort()
    .map((name) => `${MANIFEST_DIR}/${name}`);
}

// The working-tree source the browser canonicality proof reads, in the shape
// the export's snapshot module's revisionSource exposes -- `paths`, `regularFiles(carried)`, `info()`
// and `read()` -- with no destination and no transform. Read-only; the walk skips `.git`, installed
// dependencies and the pre-commit staged-snapshot directory (tools/pre-commit-hook.sh's `$ROOT/.worktrees/precommit-staged.*`),
// none of which is source the proof claims.
function workingTreeSource(root) {
  const files = [];
  const walk = (rel) => {
    let entries;
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      return; /* expected: an unreadable directory contributes no source file */
    }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.worktrees') continue;
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) files.push(child);
    }
  };
  walk('');
  files.sort();
  const paths = Object.freeze(files);
  return {
    paths,
    *regularFiles() { yield* paths; },
    info(file) {
      let stat;
      try {
        stat = fs.lstatSync(path.join(root, file));
      } catch {
        throw new Error(`missing working-tree source ${file}`);
      }
      // A symlink is not a regular git blob ('120000'), so the proof refuses it like any unsafe mode.
      const mode = stat.isSymbolicLink() ? '120000' : (stat.mode & 0o111 ? '100755' : '100644');
      return Object.freeze({ src: file, path: file, mode, carried: true, routed: true });
    },
    read(file) { return fs.readFileSync(path.join(root, file)); },
  };
}

// The ONE problem the maintained-source canonicality proof raises over `root`, or none. The proof
// throws the export's own OSS_BROWSER_SPLIT_PROOF error (naming the family entry); a tree that is not
// the export's authenticated two-owner cohort returns null and contributes nothing, so a partial or
// fixture tree is never refused for a shape the export does not own. The fix is to re-record the
// family, which re-derives its plan, manifest and logical record from the maintained source.
//
// Fast path: DELIBERATELY NOT TAKEN. A digest pre-check looks attractive -- the plan
// records `sourceSha256`, the digest of the LOGICAL source it was planned from
// (tools/split-file/browser-canonical.js:41), so a tree whose every recorded family still hashes to that
// value skips ~10 s of planner. It is unsound: the digest is the digest of the RECONSTRUCTION, not of
// the member bytes. reconstructBrowser cuts the TAIL member at its own marker
// (tools/split-file/browser-provenance.js:353 `wrapper = wrapper.slice(0, tailStart)`) and rebuilds it
// from the marked region alone (:390), so appending a newline or a comment line to
// packages/ctm/public/js/message-renderer/init/04.js leaves sourceSha256 UNCHANGED, while
// proveSourceBatch refuses that very tree -- its emitted-bytes comparison against the raw file
// (the export's split-export-browser module:306, `canonical source recomposition differs
// packages/ctm/public/js/message-renderer/init/04.js`) -- so the pre-check would accept a tree
// the export refuses. Every member edit is caught here instead, by running the proof.
const STALE_SOURCE_PREFIX = 'browser split source is stale';
function browserSourceProblems(root) {
  if (typeof proveBrowserSourceCanonical !== 'function') return [];
  try {
    proveBrowserSourceCanonical(workingTreeSource(root));
    return [];
  } catch (error) {
    if (error.code !== 'OSS_BROWSER_SPLIT_PROOF') throw error;
    return [`${STALE_SOURCE_PREFIX} -- ${error.message}: re-record the split family: `
      + 'node tools/split-file.js record --browser'];
  }
}

// Every problem in the tree, with the two counts the summary prints. `root` is the repository root;
// the io hooks exist so a meta-test (or a caller holding an exported tree) can drive the same check.
function lintSplitLedgers(root, io = {}) {
  const read = io.read || (rel => readWorkingFile(root, rel));
  const exists = io.exists || ((rel) => fs.existsSync(path.join(root, rel)));
  const listDir = io.listDir || ((rel) => {
    try {
      return fs.readdirSync(path.join(root, rel));
    } catch {
      return [];
    }
  });
  const problems = [];
  let files = 0;
  const names = manifestNames(root, listDir);
  // Owner-linked records are proven first; every other row is an entry manifest and gets every check.
  const catalog = browserLedgerRecords(names, read);
  const manifests = names.filter((rel) => !catalog.records.has(rel));
  for (const manifestRel of manifests) {
    const text = read(manifestRel);
    if (typeof text !== 'string') {
      problems.push(`${manifestRel}: unreadable`);
      continue;
    }
    let manifest;
    try {
      manifest = JSON.parse(text);
    } catch (error) {
      problems.push(`${manifestRel}: not JSON (${error.message})`);
      continue;
    }
    const entry = manifest && typeof manifest.entry === 'string' ? manifest.entry : '';
    if (!entry) {
      problems.push(`${manifestRel}: names no entry`);
      continue;
    }
    if (typeof manifest.planSha256 !== 'string' || !manifest.planSha256) {
      problems.push(`${manifestRel}: names no planSha256`);
    }
    // A manifest that removed a file says so (`deleted[]`): the entry of a `node-test` split is gone
    // by design and its fragments are what `files[]` names.
    const removed = new Set((Array.isArray(manifest.deleted) ? manifest.deleted : [])
      .filter((rel) => typeof rel === 'string' && rel));
    const declared = [...new Set([entry, manifest.state, ...(Array.isArray(manifest.files) ? manifest.files : [])]
      .filter((rel) => typeof rel === 'string' && rel))]
      .filter((rel) => !removed.has(rel));
    for (const rel of declared) {
      files += 1;
      if (!exists(rel)) problems.push(`${manifestRel}: declared file is missing: ${rel}${movedTierHint(rel, exists)}`);
    }
    const planRel = planPathFor(entry);
    files += 1;
    const planText = read(planRel);
    if (typeof planText !== 'string') {
      problems.push(`${manifestRel}: plan is missing: ${planRel}${movedTierHint(planRel, exists)}`);
      continue;
    }
    if (typeof manifest.planSha256 === 'string' && manifest.planSha256
        && sha256(planText) !== manifest.planSha256) {
      problems.push(`${manifestRel}: plan ${planRel} sha256 ${sha256(planText)} does not match `
        + `planSha256 ${manifest.planSha256}`);
    }
    let plan;
    try {
      plan = JSON.parse(planText);
    } catch (error) {
      problems.push(`${manifestRel}: plan ${planRel} is not JSON (${error.message})`);
      continue;
    }
    if (!plan || plan.entry !== entry) {
      problems.push(`${manifestRel}: plan ${planRel} names entry ${plan && plan.entry}, the manifest names ${entry}`);
    }
  }
  for (const error of catalog.errors) problems.push(`metadata catalog: ${error}`);
  // The maintained-source<->plan canonicality of the recorded browser cohort, over the same root.
  for (const problem of browserSourceProblems(root)) problems.push(problem);
  return { problems, manifests: manifests.length, records: catalog.records.size, files };
}

function splitLedgerProblems(root, io = {}) {
  return lintSplitLedgers(root, io).problems;
}

// --root <repo> wins; otherwise the repository cwd belongs to, so a bare invocation from anywhere in
// the tree checks the whole tree.
function resolveRoot(argv, cwd = process.cwd()) {
  const index = argv.indexOf('--root');
  if (index >= 0 && argv[index + 1]) return path.resolve(cwd, argv[index + 1]);
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return top || cwd;
  } catch {
    return cwd; /* expected: not a repository -- the root is then simply the cwd */
  }
}

function main(argv = process.argv.slice(2)) {
  const root = resolveRoot(argv);
  const { problems, manifests, records, files } = lintSplitLedgers(root);
  if (problems.length) {
    for (const problem of problems) console.error(`[split-ledger-lint] ${problem}`);
    // The remedy names each kind of problem the run actually found: a moved split (move the ledgers
    // with the files) and/or a stale maintained browser source (re-record the family).
    const remedy = [...new Set([
      ...(problems.some((problem) => problem.startsWith(STALE_SOURCE_PREFIX))
        ? ['re-record the family whose maintained source moved: node tools/split-file.js record --browser'] : []),
      ...(problems.some((problem) => !problem.startsWith(STALE_SOURCE_PREFIX))
        ? ["a split's ledgers name their entry, so move the manifest and plan with the files"] : []),
    ])].join('; ');
    console.error(`[split-ledger-lint] ${problems.length} problem(s); ${remedy}`);
    process.exitCode = 1;
    return;
  }
  console.log(`split-ledger-lint: ${records} owner-linked metadata record(s) validated`);
  console.log(`split-ledger-lint: ${manifests} manifest(s), ${files} file(s) OK`);
}

if (require.main === module) main();

module.exports = { lintSplitLedgers, splitLedgerProblems, movedTierHint, resolveRoot, main, TIER_DIRS, workingTreeSource, browserSourceProblems };

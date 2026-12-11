'use strict';

// Gate policy for test files a mechanical split rewrote.
//
// A test file the commit itself edits is a "changed test": tools/test-runner-adapter.js marks it
// (`spec.changedTest`) and tools/test-process-launcher.js runs it exactly ONCE -- a first-attempt
// failure is a hard FAIL, with no rerun forgiveness. That rule exists so a hand-written edit cannot
// be excused by a rerun.
//
// A mechanical split (`tools/split-file.js apply --retarget-tests`) edits dozens of test files at
// once: it rewrites `fs.readFileSync(<entry>)` into
// `require('<helpers>/source-slice').readLogicalSource('<entry>')` and adds the emitted directory to
// the file's `// @test-inputs:` header (the splitter's test-inputs header ledger). Those files are changed BY THE SPLITTER, not
// by hand, and they were green before it: a large split can otherwise fail its gate on a different
// known flake each run, because every one of them lost the rerun.
//
// The rule this module implements:
//
//   A changed test gets ONE rerun if -- and only if -- every edit that makes it "changed" is
//   mechanical split output from a VERIFIED split staged in the same commit.
//
// "Mechanical" is measured against the plan's OWN BASE REVISION (`snapshot.base` in the gate plan at
// the adapter's resolvedPlanPath), never against `HEAD`. The gate does not run in the author's
// worktree: tools/pre-commit-hook.sh materialises the staged tree as a throwaway commit whose parent is
// the author's HEAD and runs the gate there, and the landing queue runs it in a train worktree whose
// HEAD is the train commit. In both, HEAD already holds the commit's own changes -- `HEAD:<test>` is
// the retargeted text itself, `findSites` finds no site left in it, and a hand-edited file would read
// as "unchanged by hand". So the base is resolved from the plan (`git rev-parse --verify
// <snapshot.base>^{commit}` in the tree under test); no plan, no `snapshot.base`, or an unresolvable
// base means NOTHING is eligible. Eligibility is never inferred from a failed lookup.
//
// Every other changed test keeps the single-attempt rule. A split is admitted only when:
//   1. a manifest in lint/split-manifests/*.json (read from the STAGED tree) names an `entry` in
//      changedPaths AND lists every one of its `files` there too -- so the split itself is the
//      commit's work, not a split that landed earlier and merely sits beside it; and
//   2. `node tools/split-file.js verify --staged --original-rev <base> --plan <planPathFor(entry)>`
//      exits 0 AND the shadowed-rewrite check (tools/split-file/shadow-check.js) reports 0 findings.
// A file is then eligible when its staged bytes are exactly what the splitter would have produced
// from its BASE bytes: the retarget rewrite of every resolvable site, plus at most the test-inputs
// header token. Any other difference is a hand edit and refuses eligibility.
//
// Within one call, verify + shadow-check run once per relevant manifest. A phase passes its selected
// tests; a family that cannot rewrite any of those changed tests needs no rerun-policy proof.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { planPathFor } = require('./logical-source');
const { findSites, rewriteSource } = require('./split-file/retarget-tests');
const { shadowedRewrites } = require('./split-file/shadow-check');

const MANIFEST_DIR = 'lint/split-manifests';
// The test roots tools/split-file/retarget-tests.js scans (its PROJECT_DIRS x `tests*`), repo-relative:
// only a test file can be "changed by the splitter" this way.
const TEST_PATH = /(?:^|\/)(?:tests|tests-integration|tests-e2e|tests-slow)\//;

function slash(value) {
  return String(value).split(path.sep).join('/');
}

function gitShow(repoRoot, revision, rel) {
  const result = spawnSync('git', ['show', `${revision}:${rel}`], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.error || result.status !== 0) return null;
  return String(result.stdout);
}

// The revision the split is measured against: `snapshot.base` of the plan the adapter actually ran.
// `git rev-parse --verify <rev>^{commit}` resolves the OIDs the gate passes (`--plan-base`) as well
// as `HEAD~1`, which test-gate.sh falls back to for a snapshot with no explicit base. Anything it
// cannot resolve -- no path, no file, no `snapshot.base`, a stale ref in a detached worktree -- is
// "no base", and no base admits nothing.
function resolveBaseRevision(repoRoot, planPath) {
  if (typeof planPath !== 'string' || !planPath) return null;
  let plan = null;
  try {
    plan = JSON.parse(fs.readFileSync(path.resolve(repoRoot, planPath), 'utf8'));
  } catch (_unreadable) { /* expected: no plan on disk -- never a HEAD fallback */ return null; }
  const requested = plan && plan.snapshot && typeof plan.snapshot.base === 'string' ? plan.snapshot.base.trim() : '';
  if (!requested) return null;
  const resolved = spawnSync('git', ['rev-parse', '--verify', `${requested}^{commit}`], { cwd: repoRoot, encoding: 'utf8' });
  if (resolved.error || resolved.status !== 0) return null;
  return String(resolved.stdout).trim() || null;
}

// The staged tree (`:<path>` is the index) and the plan's base revision, both as raw text; null when
// the revision does not hold the path (a new file has no base bytes, a deleted one has no staged
// bytes). The staged side is always the index of the tree under test -- the gate's throwaway commit
// has already made the commit's own bytes the snapshot, so reading "before" from HEAD there would
// read the split back to itself.
function defaultReadStaged(repoRoot) {
  return (rel) => gitShow(repoRoot, '', rel);
}

function defaultReadBase(repoRoot, baseRevision) {
  return (rel) => gitShow(repoRoot, baseRevision, rel);
}

// `verify --staged --original-rev <base> --plan <planPath>` is the split's own structural proof
// (re-runs the emitter from the base revision and compares every emitted file byte-for-byte, plus the
// move-only normaliser); the shadow check is the semantic half verify cannot see. Both must pass. The
// original revision must be explicit: verify's default is HEAD, which in the gate snapshot is the
// commit under test. A missing base is refused rather than defaulted.
function defaultVerifySplit({ repoRoot, planPath, manifestPath, baseRevision }) {
  if (typeof baseRevision !== 'string' || !baseRevision) return false;
  const verify = spawnSync(process.execPath,
    [path.join(repoRoot, 'tools', 'split-file.js'), 'verify', '--staged', '--original-rev', baseRevision, '--plan', planPath],
    { cwd: repoRoot, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (verify.error || verify.status !== 0) return false;
  return shadowedRewrites({ root: repoRoot, planPath, manifestPath }).length === 0;
}

// The manifests as the commit stages them: the directory listing comes from the tree (a manifest the
// index deletes is skipped by its null read below), the bytes from `readStaged`.
function stagedManifests(repoRoot, readStaged) {
  let names = [];
  try {
    names = fs.readdirSync(path.join(repoRoot, MANIFEST_DIR));
  } catch (_missing) { /* expected: a checkout with no split manifests at all */ return []; }
  const manifests = [];
  for (const name of names.filter(entry => entry.endsWith('.json')).sort()) {
    const rel = `${MANIFEST_DIR}/${name}`;
    const text = readStaged(rel);
    if (typeof text !== 'string') continue;
    let manifest = null;
    try {
      manifest = JSON.parse(text);
    } catch (_malformed) { /* expected: an unparseable manifest admits no split (verify would refuse it too) */ continue; }
    if (!manifest || typeof manifest.entry !== 'string' || !manifest.entry) continue;
    if (!Array.isArray(manifest.files) || !manifest.files.length) continue;
    manifests.push({ rel, manifest });
  }
  return manifests;
}

// The split's layout directory: `plan.layout.dir` when the plan of record has one, else the state
// file's directory, else the entry's -- the same three-step rule tools/split-file/ledgers.js uses for
// the test-inputs header token.
function layoutDirFor(manifest, planText) {
  let plan = null;
  if (typeof planText === 'string') {
    try {
      plan = JSON.parse(planText);
    } catch (_unparseable) { /* expected: falls back to the manifest's own state/entry spelling */ }
  }
  if (plan && plan.layout && typeof plan.layout.dir === 'string' && plan.layout.dir) return plan.layout.dir;
  if (typeof manifest.state === 'string' && manifest.state) return path.posix.dirname(manifest.state);
  return path.posix.dirname(manifest.entry);
}

// The test-inputs header pass, per file: a `// @test-inputs:` header line whose tokens resolve to the split entry
// gains `<relative layout dir>/` beside it (once -- a line that already declares it is left alone).
// Mirrors tools/split-file/ledgers.js applyTestInputHeaders row for row; returns the text unchanged
// when no line qualifies.
function applyHeaderRule(text, rel, split) {
  const dir = path.dirname(path.resolve(split.root, rel));
  const entryAbs = path.resolve(split.root, split.entry);
  const layoutAbs = path.resolve(split.root, split.layoutDir);
  const lines = text.split('\n');
  let touched = false;
  for (let index = 0; index < Math.min(lines.length, 40); index += 1) {
    const match = /^(\/\/\s*@test-inputs:\s*)(.+?)(\s*)$/.exec(lines[index]);
    if (!match) continue;
    const tokens = match[2].trim().split(/\s+/);
    if (!tokens.some(token => path.resolve(dir, token) === entryAbs)) continue;
    if (tokens.some(token => path.resolve(dir, token.replace(/\/$/, '')) === layoutAbs)) continue;
    let relDir = path.relative(dir, layoutAbs).split(path.sep).join('/');
    if (!relDir.startsWith('.')) relDir = `./${relDir}`;
    lines[index] = `${match[1]}${match[2].trim()} ${relDir}/${match[3]}`;
    touched = true;
  }
  return touched ? lines.join('\n') : text;
}

// What the splitter would have written into `rel` from its base bytes: the retarget rewrite (only
// the sites it can resolve statically -- an unresolvable one is skipped and left alone, exactly as
// the pass does), then the header token. A parse failure means the retarget pass skipped the
// rewrite, so only the header can still apply.
function applySplit(text, rel, split) {
  let out = text;
  try {
    out = rewriteSource(out, rel, split.entry, findSites(out, split.root, rel, split.entry).sites);
  } catch (_unparseable) { /* expected: the retarget pass skips a file it cannot parse; the header is still its output */ }
  return applyHeaderRule(out, rel, split);
}

// splitRerunEligibility({ repoRoot, changedPaths, selectedPaths, planPath, baseRevision, readStaged, readBase,
//                         verifySplit }) -> Map<repoRelTestPath, { planSha256, entry }>
// `changedPaths` is the commit's changed set (repo-relative, posix); `planPath` is the gate plan the
// adapter ran (its `snapshot.base` is the revision "before" is read from). `selectedPaths` optionally
// narrows attribution to this invocation's tests; omitted, all changed tests remain in scope. The base, the two readers
// and the verification are all injectable for tests; the defaults are git and the real splitter.
function splitRerunEligibility({ repoRoot, changedPaths, selectedPaths, planPath, baseRevision, readStaged, readBase, verifySplit } = {}) {
  const root = path.resolve(repoRoot || process.cwd());
  const eligible = new Map();
  const paths = changedPaths instanceof Set ? changedPaths : new Set(changedPaths || []);
  const selected = selectedPaths == null ? paths : new Set(selectedPaths);
  const tests = [...paths].filter(rel => TEST_PATH.test(rel) && selected.has(rel)).sort();
  if (!tests.length) return eligible;
  const base = typeof baseRevision === 'string' && baseRevision ? baseRevision : resolveBaseRevision(root, planPath);
  if (!base) return eligible;
  const staged = readStaged || defaultReadStaged(root);
  const before = readBase || defaultReadBase(root, base);
  const candidates = tests.map(rel => ({ rel, stagedText: staged(rel), baseText: before(rel) }))
    .filter(({ stagedText, baseText }) => typeof stagedText === 'string' && typeof baseText === 'string' && stagedText !== baseText);
  if (!candidates.length) return eligible;
  const verify = verifySplit || defaultVerifySplit;
  const splits = [];
  const verified = new Map();
  for (const { rel, manifest } of stagedManifests(root, staged)) {
    if (!paths.has(manifest.entry)) continue;
    if (!manifest.files.every(file => paths.has(file))) continue;
    const planPathForEntry = planPathFor(manifest.entry);
    const planText = staged(planPathForEntry);
    const planSha256 = typeof manifest.planSha256 === 'string' && manifest.planSha256
      ? manifest.planSha256
      : crypto.createHash('sha256').update(typeof planText === 'string' ? planText : '').digest('hex');
    splits.push({ entry: manifest.entry, layoutDir: layoutDirFor(manifest, planText), planSha256, root,
      planPath: planPathForEntry, manifestPath: rel });
  }
  for (const { rel, stagedText, baseText } of candidates) {
    let current = baseText;
    let owner = null;
    for (const split of splits) {
      const next = applySplit(current, rel, split);
      if (next === current) continue;
      if (!verified.has(split.manifestPath)) {
        // Prospective rewrites prove only relevance. They are never accepted before BOTH original
        // structural/shadow checks pass; a failure/throw still refuses this family's rewrite.
        try {
          verified.set(split.manifestPath, verify({ repoRoot: root, entry: split.entry,
            planPath: split.planPath, manifestPath: split.manifestPath, baseRevision: base }) === true);
        } catch (_failure) { verified.set(split.manifestPath, false); }
      }
      if (!verified.get(split.manifestPath)) continue;
      current = next;
      owner = owner || split;
    }
    if (owner && current === stagedText && staged(rel) === stagedText) eligible.set(slash(rel), { planSha256: owner.planSha256, entry: owner.entry });
  }
  return eligible;
}

// Keep the phase selection and its policy query together, outside the adapter's frozen runner.
function splitRerunForSpecs(fileSpecs, { repoRoot, projectRoot, changedPaths, planPath }) {
  const selectedPaths = fileSpecs.filter(spec => !spec.bundle)
    .map(spec => slash(path.relative(repoRoot, path.resolve(projectRoot, spec.file))));
  return splitRerunEligibility({ repoRoot, changedPaths, selectedPaths, planPath });
}

// The adapter's marking rule, unchanged, plus the eligibility line: `spec.changedTest` is set for
// every changed test exactly as before, and an eligible spec also carries `splitRerun` (what the
// launcher reads to allow its one rerun) and prints its own line to stderr.
function markChangedTests(fileSpecs, { repoRoot, projectRoot, changedPaths, splitRerun, err = process.stderr } = {}) {
  const root = path.resolve(repoRoot || process.cwd());
  const paths = changedPaths instanceof Set ? changedPaths : new Set(changedPaths || []);
  const eligibility = splitRerun instanceof Map ? splitRerun : new Map();
  for (const spec of fileSpecs || []) {
    if (spec.bundle) continue;
    const rel = slash(path.relative(root, path.resolve(projectRoot, spec.file)));
    if (!paths.has(rel)) continue;
    spec.changedTest = true;
    const hit = eligibility.get(rel);
    if (!hit) continue;
    spec.splitRerun = hit;
    err.write(`[test-gate] split-rerun eligible: ${rel} (split ${hit.entry}, plan ${String(hit.planSha256).slice(0, 12)})\n`);
  }
}

// The split plan a launcher row's FLAKY verdict was allowed by, parsed back from the reason the
// launcher appends (`split-rerun allowance: <entry> (plan <sha12>)`); null for every other row. The
// adapter puts it on the flake-ledger event so the ledger record names the plan.
const ALLOWANCE_RE = /^split-rerun allowance: (.+) \(plan ([0-9a-f]{12})\)$/;
function splitRerunOf(row) {
  for (const reason of (row && Array.isArray(row.reasons) ? row.reasons : [])) {
    const match = ALLOWANCE_RE.exec(String(reason));
    if (match) return { entry: match[1], plan: match[2] };
  }
  return null;
}

module.exports = {
  splitRerunForSpecs,
  splitRerunEligibility,
  splitRerunOf,
  markChangedTests,
  resolveBaseRevision,
  defaultVerifySplit,
  defaultReadStaged,
  defaultReadBase,
  applyHeaderRule,
  layoutDirFor,
};

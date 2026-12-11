'use strict';

// The count-keyed ratchet lints of the ledger pass, whose cohort ceilings follow a split, driven through each
// lint's own `--relocate-baseline` (or, for the atomic split batch, `--relocate-baselines`). Extracted
// from ledgers.js so that file stays inside its own headroom, exactly like ledgers-raf-site.js and
// ledgers-ownership.js; ledgers.js registers applyCountBaselines in its HANDLERS list and
// re-exports `relocationSpecFor` and `countBaselineLints` exactly as before.
//
// `CTM` is derived from a STATIC `__dirname` walk rather than spelled bare: the OSS export's path map
// rewrites `path.join|resolve(__dirname, ...)` literals alongside the trees they name, so a bare
// literal directory name would ship stale and the exported tool would look for a directory the
// destination does not carry. In tools the walk resolves to exactly the literal it replaced.

const fs = require('node:fs');
const path = require('node:path');
const { isMissingSource } = require('../../packages/ctm/lib/baseline-relocation');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CTM = path.relative(REPO_ROOT, path.resolve(__dirname, '..', '..', 'packages', 'ctm'));
const MEMDA = require('../lib-repo-layout').projectDirs(REPO_ROOT)['memda'];

function posix(value) {
  return value.split(path.sep).join('/');
}

// `rel` relative to the project directory that owns the ledger.
function entryRelInProject(context, projectDir) {
  return posix(path.posix.relative(projectDir, context.entry));
}

// The count-keyed ratchet lints whose cohort ceilings follow the split.
// `script` is repo-root-relative and is run with cwd `<repo>/packages/ctm`, which is how each
// lint resolves its own config and scan roots (CLAUDE.md's fast-loop section lists the same command).
// `baseline` is the ledger the relocation rewrites, repo-root-relative; it is spelled out explicitly
// for the lints that do NOT resolve `baselinePath` against the config's directory — see countBaselineRel.
// `project` is the directory the entry/layout spelling and the cwd are relative to: `undefined` keeps
// the historical CTM cwd, and the EMPTY string means the REPOSITORY ROOT — the one entry that scans the
// root tree (layout-literal-lint) and therefore also names its own --root/--baseline.
// `batchRelocation: true` marks an adapter whose CLI accepts the atomic multi-cohort form
// (`--relocate-baselines <json-array>`); applyLedgers hands it the whole proven batch only when more
// than one plan is being re-derived. Every other adapter keeps its single-source invocation.
const COUNT_BASELINE_LINTS = [
  {
    project: CTM,
    script: 'tools/silent-catch-lint.js',
    config: `${CTM}/lint/silent-catch.config.json`,
    baseline: null,
    batchRelocation: true,
  },
  // toast-key-lint.js:137 resolves `baselinePath` against the PROJECT root (`process.cwd()`), not the
  // config's directory, so the config's `lint/toast-key-baseline.json` would otherwise resolve to the
  // nonexistent `<CTM>/lint/lint/toast-key-baseline.json`.
  { project: CTM, script: `${CTM}/bin/toast-key-lint.js`, config: `${CTM}/lint/toast-key.config.json`, baseline: `${CTM}/lint/toast-key-baseline.json` },
  { project: CTM, script: `${CTM}/bin/session-access-lint.js`, config: `${CTM}/lint/session-access.config.json`, baseline: null },
  { project: CTM, script: 'tools/flag-lint.js', config: `${CTM}/lint/flag-read.config.json`, baseline: null },
  { project: CTM, script: `${CTM}/bin/status-verdict-lint.js`, config: `${CTM}/lint/status-verdict.config.json`, baseline: null },
  {
    project: CTM,
    script: `${CTM}/bin/submission-wire-name-lint.js`,
    config: null,
    baseline: `${CTM}/lint/submission-wire-name-baseline.json`,
  },
  { project: CTM, script: `${CTM}/bin/deadline-lint.js`, config: `${CTM}/lint/deadline-lint.config.json`, baseline: null },
  {
    project: CTM,
    script: `${CTM}/bin/off-protocol-send-lint.js`,
    config: null,
    baseline: `${CTM}/lint/off-protocol-send-baseline.json`,
  },
  { project: CTM, script: 'tools/ddl-outside-runner-lint.js', config: `${CTM}/lint/ddl-outside-runner.config.json`, baseline: null },
  { project: CTM, script: `${CTM}/bin/occluding-dom-writer-lint.js`, config: `${CTM}/lint/occluding-dom-writer.config.json`, baseline: null },
  // Memda's shared lints scan repository-relative paths (their config sets projectRoot ../..).
  // They own separate ledgers from CTM; a split must move the allowance in the ledger that scans it.
  // A public standalone splitter can omit that project entirely; register no adapters for it then.
  ...(MEMDA ? [
  { project: '', script: 'tools/silent-catch-lint.js', config: `${MEMDA}/lint/silent-catch.config.json`,
    baseline: `${MEMDA}/lint/silent-catch-baseline.json`, batchRelocation: true },
  { project: '', script: 'tools/flag-lint.js', config: `${MEMDA}/lint/flag-read.config.json`,
    baseline: `${MEMDA}/lint/flag-read-baseline.json` },
  { project: '', script: 'tools/ddl-outside-runner-lint.js', config: `${MEMDA}/lint/ddl-outside-runner.config.json`,
    baseline: `${MEMDA}/lint/ddl-outside-runner-baseline.json` },
  ] : []),
  // layout-literal-lint scans the ROOT test tree (the root plus both projects' test trees), so its
  // entry/layout are root-relative and it has no config to carry a baseline path.
  { project: '', script: 'tools/layout-literal-lint.js', config: null, baseline: 'lint/layout-literal-baseline.json' },
];

// The file a lint's relocation actually rewrites: the explicit ledger when the entry carries one, else
// the config's own `baselinePath` resolved against the CONFIG's directory. `verify`'s third stage
// byte-compares this file, so recording the LINT's path instead of the BASELINE's would leave the real
// diff unverified — and a wrong path (toast-key's, if left to the config) would report a ledger that
// cannot exist as MISSING-LINT rather than comparing the real one.
function countBaselineRel(entry, context) {
  if (entry.baseline) return entry.baseline;
  if (!entry.config) return null;
  const parsed = context.readJson(entry.config);
  const declared = parsed && parsed.value && parsed.value.baselinePath;
  if (typeof declared !== 'string') return null;
  return posix(path.posix.join(posix(path.posix.dirname(entry.config)), declared));
}

// An html-inline split emits its files FLAT into the layout directory itself
// (`<dir>/fn-NN.js`, `<dir>/init-NN.js`) and rewrites the page in place, whereas cjs/browser kinds emit
// `<dir>/parts/<id>.js` + `<dir>/init/<id>.js`. The two cohort spellings differ accordingly. The entry
// extension is the one signal both callers can spell without the kind: this module's own batch path and
// tools/split-file/ledger-source-view.js both hand relocationSpecFor a plain `{ entry, layoutDir }`, and a
// split whose entry is an HTML page is exactly that kind.
function isHtmlInlineEntry(entry) {
  return /\.html?$/i.test(String(entry || ''));
}

// The node-test kind: it emits SIBLING fragments (`<dir>/<base>.NN.test.js`) and deletes
// the entry, so `<dir>/parts` + `<dir>/init` name nothing that exists after the split -- a cohort
// spelled that way moves onto no file at all and every literal site in the fragments then reads as
// new (the layout-literal ratchet refuses the commit). The ceiling follows the code into the emitted
// FILES instead, one destination per fragment, read from the plan's own emitted list (never
// re-derived) and made relative to the lint's project exactly like the entry. Every other kind, and
// any context that names no plan kind, keeps the historical bytes.
function siblingDestinations(context, project) {
  const plan = context.plan && typeof context.plan === 'object' ? context.plan : null;
  if ((context.kind || (plan && plan.kind)) !== 'node-test') return null;
  const emitted = context.fragments || (plan && plan.fragments) || null;
  const paths = (Array.isArray(emitted) ? emitted : [])
    .map((item) => (typeof item === 'string' ? item : item && item.path))
    .filter((value) => typeof value === 'string' && value.length > 0);
  if (!paths.length) return null;
  return [...new Set(paths)]
    .map((rel) => (project ? posix(path.posix.relative(project, rel)) : posix(rel)))
    .sort();
}

// The relocation spec the plan's layout implies: the entry's ceiling follows the code into the
// part files and the init files (`--relocate-baseline <entry>=<dir>/parts,<dir>/init`), both relative
// to the lint's own project directory. The default is CTM, so every existing caller's bytes are
// unchanged; the empty string is the repository root (see COUNT_BASELINE_LINTS). For an html-inline
// split the cohort is the layout directory itself (a destination is matched by prefix, so the one
// directory name covers every flat `fn-NN.js`/`init-NN.js` the split emitted), and for a node-test
// split it is the emitted fragment files (see siblingDestinations).
function relocationSpecFor(context, project = CTM) {
  const entryRel = project ? entryRelInProject(context, project) : posix(context.entry);
  const layout = project && context.layoutDir.startsWith(project)
    ? posix(path.posix.relative(project, context.layoutDir))
    : context.layoutDir;
  if (isHtmlInlineEntry(context.entry)) return `${entryRel}=${layout}`;
  const siblings = siblingDestinations(context, project);
  if (siblings) return `${entryRel}=${siblings.join(',')}`;
  return `${entryRel}=${layout}/parts,${layout}/init`;
}

// The same spelling for one plan of a batch: relocationSpecFor reads the entry, the layout directory
// and (for the node-test kind) the plan's emitted file list, which is all a plan carries here. The
// plan travels as a whole so the batch path, the ledger context and the verify view cannot drift into
// three hand-copied field lists.
function planRelocationContext(plan) {
  const layoutDir = plan.layout && plan.layout.dir ? plan.layout.dir : posix(path.posix.dirname(plan.entry));
  return { entry: plan.entry, layoutDir, plan };
}

function resolveScript(context, value) {
  return path.isAbsolute(value) ? value : path.join(context.writeRoot, value);
}

function applyCountBaselines(context) {
  // The atomic batch form: applyLedgers hands the count handler the whole independently proven batch, and
  // the adapter that declares `batchRelocation` receives every cohort in ONE literal JSON argv value. A
  // single plan — and every adapter that does not declare support — keeps the historical invocation.
  const batchPlans = Array.isArray(context.batchPlans) && context.batchPlans.length > 1 ? context.batchPlans : null;
  for (const entry of context.countBaselineLints || COUNT_BASELINE_LINTS) {
    const { script, config } = entry;
    const project = entry.project === undefined ? CTM : entry.project;
    const specifications = entry.batchRelocation && batchPlans
      ? batchPlans.map((plan) => relocationSpecFor(planRelocationContext(plan), project))
      : null;
    const flag = specifications ? '--relocate-baselines' : '--relocate-baseline';
    const value = specifications ? JSON.stringify(specifications) : relocationSpecFor(context, project);
    const label = specifications ? `${specifications.length} cohort specification(s)` : value;
    const baselineRel = countBaselineRel(entry, context);
    if (project === '' && !baselineRel) {
      const message = `root lint requires an explicit baseline: ${script}`;
      if (context.verifyMode) context.failures.push({ path: script, verdict: message });
      else context.manual.push(`L-5 ${message}`);
      continue;
    }
    // A tree that does not carry this lint's ledger at all (a fixture repo, a project the split never
    // touches) has nothing to prove here: no script, no ledger, no claim.
    const carriesLedger = Boolean(baselineRel) && fs.existsSync(path.join(context.writeRoot, baselineRel));
    if (!fs.existsSync(resolveScript(context, script))) {
      // In verify mode a count lint the tree DOES carry but cannot run means the baseline was
      // never re-derived, so the commit's copy of it is unproven. That is a failure line, never a skip.
      if (context.verifyMode && carriesLedger) {
        context.failures.push({ path: baselineRel, verdict: `MISSING-LINT ${script}` });
      }
      continue;
    }
    // A ROOT lint resolves its scan root from its own MODULE location by default, so cwd alone would
    // run it against the tree the tool lives in: --root and --baseline name the tree being written.
    const args = [
      ...(config ? ['--config', resolveScript(context, config)] : []),
      ...(project === '' && !config && baselineRel
        ? ['--root', context.writeRoot, '--baseline', path.resolve(context.writeRoot, baselineRel)] : []),
      flag, value,
    ];
    const result = context.run(process.execPath, [resolveScript(context, script), ...args], {
      cwd: path.join(context.writeRoot, project),
    });
    if (result.status !== 0) {
      const output = `${result.stderr || ''}${result.stdout || ''}`;
      // Nothing to relocate: either the ledger already carries the collapsed cohort (a re-run, which
      // must stay a no-op) or the lint never counted this entry at all (toast-key is client-only, and a
      // root ledger holds no row for a split entry that is not a test file).
      // Both are silent skips; neither is a hand edit for the lead.
      if (isMissingSource(output)) continue;
      // Any other failure is reported, and the pass continues, so one unsupported baseline cannot
      // abort the whole ledger run. The first non-stack-trace line is the message worth reading.
      const lines = output.trim().split('\n').map((line) => line.trim()).filter(Boolean);
      const first = lines.find((line) => !/^[/\w.]*:\d+$/.test(line)) || lines[0] || 'no output';
      if (context.verifyMode) {
        context.failures.push({ path: baselineRel || script, verdict: `LINT-FAILED ${first}` });
      } else {
        context.manual.push(`L-5 ${script} ${flag} ${label}: ${first}`);
      }
      continue;
    }
    context.edits.push({
      path: baselineRel || script,
      action: specifications
        ? `L-5 relocated ${specifications.length} count baselines atomically (${flag})`
        : `L-5 relocated count baseline (${value})`,
    });
  }
}

module.exports = {
  applyCountBaselines,
  relocationSpecFor,
  COUNT_BASELINE_LINTS,
  countBaselineLints: () => COUNT_BASELINE_LINTS,
};

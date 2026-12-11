'use strict';
// ATTRIBUTABLE UNITS.
//
// The damage this closes: many post-merge culprit scans came back `unrunnable`, and
// a large share of those are PHASE-only reds (`privacy`, `doc-lint`) whose own output NAMES the offending file —
// `failure-identity.js` keeps only the phase name (`:274`) and `culprit.js`'s `RUNNABLE_KINDS =
// {lint, test}` (`:48`) cannot run a phase. Nothing about those failures is unknowable; the file is
// printed one line below the phase header.
//
// So units live BESIDE the identity, never inside it: `identityKey` is byte-identical to what every
// `fence-state.json` already stores, and this module only reads a log that is already on disk.
//
// PURE: one identity list plus one log text in, `{ units, unattributable }` out — no repository state,
// no clock, no process. The ONE thing resolved from the tree is the project-directory table below, once
// at load, so no directory name is ever spelled here (tools/layout-literal-lint.js's rule).

// The project directories of THIS tree (the CTM and Memda projects here; `packages/ctm`,
// `packages/agent`, … in the OSS export), resolved ONCE at load. A `doc-lint` line prints an ABSOLUTE
// path inside a verifier worktree, so the repo-relative answer is "the suffix from the first segment
// that is a project directory" — derived, never a literal.
// NOT the layout table (tools/lib-repo-layout.js): this file ships in the packed create-memda payload,
// which does not carry that module, so a relative load of it is refused by the public runtime closure
// walk. The same two walks as lib/landing/train.js instead: the CTM project is THIS file's own
// `__dirname` walk (`landing/` -> `lib/` -> the project), the agent project comes from the shared
// resolver that probes both spellings. They are the only two projects with a generated doc index
//, the one reader of this table.
const path = require('node:path');
const { resolveAgentDir, resolveCtmDir } = require('@memda/shared/repo-root.js');

const failureIdentity = require('./failure-identity');

const LAYOUT_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const relFrom = (base, abs) => path.relative(base, abs).split(path.sep).join('/');
// THIS file's own tree (the pre-existing `__dirname` walk), the table a caller that names no root reads.
const OWN_PROJECT_DIRS = Object.freeze([
  relFrom(LAYOUT_ROOT, path.resolve(__dirname, '..', '..')),
  relFrom(LAYOUT_ROOT, resolveAgentDir(__dirname, { root: LAYOUT_ROOT })),
]);

// The project directories of a repository ROOT (`packages/ctm`, `packages/agent`, … in tools;
// `packages/ctm`, `packages/agent`, … in the OSS export). The root is the tree being READ — a verifier
// worktree / job checkout — which need not be the tree this code lives in (primary CTM runs from the
// export and verifies the tools checkout), so it is a PARAMETER, never `__dirname` alone. Probed under
// that root through the shared resolvers (tools/lib-repo-layout.js is absent from the packed create-memda
// payload, so a relative load of it is refused by the public runtime closure walk). Per-root memoized.
const _dirsCache = new Map();
function projectDirsFor(root) {
  if (root === undefined || root === null) return OWN_PROJECT_DIRS;
  const base = path.resolve(root);
  const memo = _dirsCache.get(base);
  if (memo !== undefined) return memo;
  let dirs;
  try {
    dirs = Object.freeze([
      relFrom(base, resolveCtmDir(__dirname, { root: base })),
      relFrom(base, resolveAgentDir(__dirname, { root: base })),
    ]);
  } catch {
    dirs = OWN_PROJECT_DIRS; // expected: this root carries no recognizable project layout — keep the own-tree table
  }
  _dirsCache.set(base, dirs);
  return dirs;
}

// The gate's own phase header, verbatim from tools/test-gate.sh (`train.js`'s GATE_PHASE_HEADER — the
// same line, read for the same reason). A section runs from its header to the next header or the end.
const GATE_PHASE_HEADER = /^\[test-gate\] >>> (\S+)\s*$/;

// `privacy`'s finding row: `<repo-rel path>:<line> <check> <rule> [<label>]` (tools/privacy/cli.js
// `printReport`, which appends `finding.termId || finding.class` when the finding carries one — a term
// hit does, so the label is OPTIONAL and a row with one is still a finding). Its own summary lines
// (`[privacy] secrets leak scanned=… findings=…`) start with `[` and never match, which is why
// the check/rule/label groups are positional and never parsed.
const PRIVACY_FINDING = /^([^\s:\[]+):\d+ \S+ \S+(?: \S+)?$/;

// `tools/generate-doc-index.js`'s staleness row, as the `doc-lint` phase prints it. The captured path is
// absolute, inside the verifier's own worktree — never a repository path.
const DOC_INDEX_STALE = /\[generate-doc-index\] FAIL: (\S+) is stale/g;

// `export-layout`'s two line shapes: the per-file header, then the TAP rows it relays. The header is
// also what OPENS the unit, so a section can carry several files' worth of rows.
const EXPORT_LAYOUT_OPENER = /^export-layout:\s+(\S+)\s+fails in the export layout\b/;
const EXPORT_LAYOUT_CASE = /^export-layout:\s+not ok\s+\d+\s*-\s*(.+?)\s*$/;

// `export-layout`'s NARROWED banner (incident):
//
//   export-layout: NARROWED -- <n> changed oss-routed test file(s), ran the first <k> (sorted); the rest
//   were not checked
//
// A change that flips MANY oss-routed test files at once (a root `package.json`/`package-lock.json` edit
// did exactly this) makes the phase's file set enormous, so it CAPS the run to the first K files IN SORT
// ORDER. The files it then samples are chosen by their PATH, never because the commit touched them, so a
// sampled file that fails only in the export layout (and passes on base in the normal layout) is
// PRE-EXISTING, not this range's red. `exportLayoutUnits` marks every unit it mints under such a banner
// `wideSelection: true` so `never-block.js#decide` can refuse to read one as evidence against a commit
// the file's own path never touched.
const EXPORT_LAYOUT_NARROWED = /^export-layout:\s+NARROWED\b/;

// A lint identity's `detail` rows carry `<path>:<line> …` (the same rows `failureIdentity.violationLines`
// keeps), so the files a lint named are read off the identity itself — nothing re-derived from the log.
const LINT_VIOLATION_PATH = /^([^\s:]+):\d+/;

// The violation row ANY phase prints — `  - <repo-relative path>: <text>`, the same
// indented-dash convention `failureIdentity.violationLines` keeps (tools/file-size-lint.js). The row's
// first whitespace-delimited token (up to its colon) is the path; the prose a phase prints around its
// rows ("A ceiling moves only in an isolated ratchet commit …") has no such token and never matches.
//
// Live evidence: a `test-substrate` red printed exactly one such row — a frozen-file
// line whose count sits above its ceiling
//   (`  - <path>: <count> lines exceeds its freeze <ceiling> (frozen files only shrink)`)
// — inside its own `[test-gate] >>> test-substrate` section.
// It carries no `test-substrate:` prefix, so it is the SECTION that associates it, and before this no
// rule read that section: `unitsFromFailure` had no branch for the phase, so it fell to
// `unattributable` and `decide` answered `code_red run_unresolved` with `units: []` — a red nobody
// could fix. A token is accepted only when PATH-SHAPED: no whitespace, and a `/` or a file extension.
const PHASE_VIOLATION_ROW = /^\s*[-*]\s+(\S+):\s/;
const PATH_SHAPED = /^(?:\S*\/\S*|\S+\.(?:[cm]?js|jsx|ts|tsx|json|jsonl|html|css|md|txt|sh|py|yml|yaml|toml|rb|go|rs))$/;

// The phase -> reader table. Before it, a phase identity whose section named no file was
// `unattributable` and `hasUncoveredPhase` (fence-decision.js:119) held on it FOREVER — most of the
// identity occurrences in the window were phase identities, and many runs held on exactly this.
// Each reader below is written against the phase's REAL failure output, quoted with its source:
//
//   * `oss-isolation-lint` — the export isolation ratchet's `renderVerdict` (:148), run by the phase's own
//     command (tools/test-gate.sh:3515 `routes --check --ratchet … --repo $ROOT --rev HEAD`):
//       `oss-isolation: <path>[:<line>] <kind>[ <detail>] (baseline <n>, now <m>)`
//     The tail is what makes it a failure row: the two HINT lines the same renderer prints
//     (`oss-isolation: fix it at the source (…)`, `oss-isolation: ratchet can tighten (…)`) carry no
//     `(baseline …, now …)` and never match.
//   * `derived-fresh` — tools/landing-derived-paths.js `checkFresh` (:385/:389), the phase's own command
//     (tools/test-gate.sh:3411 `tools/landing-derived-paths.js --root $ROOT --check`), printed on stderr and
//     captured into the same section:
//       `derived-fresh: <path> is stale — run: <entry.run>`
//       `derived-fresh: could not diff <path> (git exit <n>) — run: <entry.run>`
//     Its two NO-PATH forms (`could not build a private replay tree`, `refresh command failed`) name no
//     file at all; they are declared in `phases/unattributable.json` instead of guessed at.
//   * `export-layout` — the export layout suite's runner (:946/962/965); the
//     third shape is the runner's own INCONCLUSIVE (rc 3 = admission refused), which names the tools-side
//     file and, unlike the other two, used to yield no unit at all.
//   * `test-substrate` — the runner's own `[run-hermetic] FAILED (N file(s)):` block
//     (tools/test-runner-adapter.js:776, relayed at column 0 by tools/test-gate.sh:1544 `cat $GATE_TMP/$name.log`)
//     whose rows are `  - <path>.test.js: <reason>`; `failure-identity.js` already mints TEST identities
//     for them (`train-log-parser.js`'s `FAILED_ROW`, `test-substrate` is a ROOT_PHASE so no directory is
//     prefixed), so the phase's red is covered by them. Its OTHER real shape is the file-size lint row of
//     the capture (a `  - <path>: <count> lines exceeds its freeze <ceiling>` row),
//     read by the generic violation-row rule.
const OSS_ISOLATION_ROW = /^oss-isolation:\s+([^\s:]+)(?::\d+)?\s+\S.*\(baseline \d+, now \d+\)\s*$/;
const DERIVED_FRESH_STALE = /^derived-fresh:\s+(\S+)\s+is stale\b/;
const DERIVED_FRESH_DIFF = /^derived-fresh:\s+could not diff\s+(\S+)\s+\(git exit \d+\)/;
const EXPORT_LAYOUT_INCONCLUSIVE = /^export-layout:\s+INCONCLUSIVE \(runner rc \d+\):\s+(\S+) in the export layout as \S+ was not judged\s*$/;

// --- The RENDER phases (`ctm-render-*`) — Playwright, not TAP ---------------
//
// `ctm-render-edited` (and `-selected`/`-smoke`/`-smoke-image`/`-smoke-curated`) run the edited
// Playwright specs through `tools/test-render-lane.js`, so their section is the LIST REPORTER's transcript,
// never the TAP runner's `[run-hermetic] FAILED (N file(s)):` block. A failing case is printed twice —
// once in the numbered "N failed" block and once in the trailing summary block:
//
//   ✘  1 [full] › tests/rendering/scenarios/x.spec.js:98:3 › <describe> › <title> (1.1m)
//   1) [full] › tests/rendering/scenarios/x.spec.js:98:3 › <describe> › <title>
//   1 failed
//     [full] › tests/rendering/scenarios/x.spec.js:98:3 › <describe> › <title>
//
// `failure-identity.js` mints the PHASE identity ALONE for such a red (no `  - <file>.test.js: ` row, so
// `parseLogFailures` names no test, and no `  - <path>: <text>` violation row, so the generic rule names no
// path), so before this reader the phase fell to `unattributable` and the responder quarantined NOTHING —
// main stayed red (`ctm-render-edited`).
//
// ONE failure entry, in EITHER block the reporter prints it in — the leading `N)` of the numbered block
// is OPTIONAL, so the two spellings share one pattern. The running `✘  1 [full] › …` line carries `(1.1m)`
// where the coordinates would be and never matches, and a bare `[render-lane] …` line is followed by a
// word and not ` › `, so neither is read as a case.
const RENDER_CASE_ROW = /^\s*(?:\d+\)\s+)?\[[^\]]+\]\s+›\s+(\S+?):\d+:\d+\s+›\s+(.+?)\s*$/;

// The rerun boundary: `[render-lane] rerun 1/1: N failed case(s) alone` (tools/test-render-lane.js:160).
// Everything after the LAST one is the rerun's OWN transcript — the run the lane's verdict rests on — so
// its failure rows are read THERE and never from the first attempt: a case that failed the first run and
// then PASSED its isolated rerun is FLAKY, `tools/test-render-lane.js` exits 0 for it, and it must never be
// quarantined as a hard red.
const RENDER_RERUN_MARKER = /^\[render-lane\]\s+rerun\b/;

// The render phases are the CTM project's (`cd $ROOT/packages/ctm` in tools/test-gate.sh), so a
// Playwright row is PROJECT-relative while every unit's `file` is repo-relative. ONE reader serves them
// all, keyed by PREFIX so a future `ctm-render-*` phase is attributed without an edit here.
const RENDER_PHASE_PREFIX = 'ctm-render-';

// --- Per-STEP quarantine of a TEST phase (the responder side) ---------------------------------------
//
// A TEST phase (`test-substrate`, …) runs its own test tier and then a `&&` chain of NON-test tail
// commands (`node tools/test-inputs-lint.js`, `node tools/file-size-lint.js`, …). When one of those steps —
// never a test run — is what failed, the phase's own bytes carry exactly ONE marker line, printed only
// for the FIRST failing step (the one that ended the `&&` chain):
//
//   `[test-gate] phase-step-failed: <phase>=<step>`
//
// e.g. `[test-gate] phase-step-failed: test-substrate=test-inputs-lint`. Its step name is the tail
// script's basename without `.js`. The marker is the WHOLE evidence a step failed: an ABSENT marker is
// always "no step" and is NEVER read as one, and a marker is honoured only when the phase named ZERO
// test identities of its own (see `unitsFromFailure`) — so a real failing test file can never be
// excused by a marker that happened to sit beside it. The step's own lint output (`[test-inputs-lint] 1
// undeclared source read(s) …`) is a column-0 println, NOT a `[lint-parallel] FAIL` row, so it mints no
// lint identity either — this marker is the only identity the failure has.
const PHASE_STEP_MARKER = /^\[test-gate\]\s+phase-step-failed:\s+([^\s=]+)=(\S+)\s*$/;

// An incident: a post-merge verify of main that failed with no test identity; design rule: main is
// always green. A NON-lint phase (`export-layout`, `parity-ev1-core-alone`, …) can fail with a
// CODED error that names no test identity and prints no `phase-step-failed` marker — e.g. the export tool
// catches `OSS_BROWSER_SPLIT_PROOF` and prints `[failure-code] OSS_BROWSER_SPLIT_PROOF` at column 0. That
// ONE line is the phase's whole evidence of WHAT failed, so it becomes the `phase-step` step `code:<CODE>`
// and the phase earns a per-step quarantine row instead of staying unattributable.
//
// Read ONLY when it is unambiguous: exactly ONE distinct code at column 0 AND no TAP failure row (a node
// test red prints `not ok N`, and its file — not a code — is the identity). A node red and a lint red both
// exit 1, so the exit code is NEVER read here; and an ABSENT code line is never read as a step.
const FAILURE_CODE_LINE = /^\[failure-code\] ([A-Z][A-Z0-9_]{2,})$/;
const TAP_FAILURE_LINE = /^\s*not ok [0-9]/;

function failureCodeOf(lines) {
  const codes = new Set();
  for (const line of lines) {
    if (TAP_FAILURE_LINE.test(line)) return null; // a test red names its file, never a code
    const row = FAILURE_CODE_LINE.exec(line);
    if (row) codes.add(row[1]);
  }
  return codes.size === 1 ? [...codes][0] : null;
}

// The lines of a section (or any text), never throwing for a null/undefined input.
function linesOf(text) {
  return String(text === undefined || text === null ? '' : text).split('\n');
}

/**
 * Split a gate log into its `[test-gate] >>> <phase>` sections. A section BEGINS at its header line and
 * runs to the next header or the end of the text, so a phase that repeats (a job's log is the
 * concatenation of its attempts) is concatenated rather than replaced: the finding parsers below only
 * ever look at lines their own pattern matches, so keeping both attempts can only widen the set of
 * files a phase named, never invent one. Pure.
 *
 * @param {string} logText
 * @returns {Map<string, string>} phase -> section text
 */
function splitPhaseSections(logText) {
  const sections = new Map();
  let phase = null;
  let lines = null;
  const close = () => {
    if (phase === null) return;
    const text = lines.join('\n');
    sections.set(phase, sections.has(phase) ? `${sections.get(phase)}\n${text}` : text);
  };
  for (const line of linesOf(logText)) {
    const header = GATE_PHASE_HEADER.exec(line);
    if (header) {
      close();
      phase = header[1];
      lines = [line];
      continue;
    }
    if (phase !== null) lines.push(line);
  }
  close();
  return sections;
}

/**
 * The repo-relative form of an absolute path printed inside a verifier worktree: the suffix from the
 * FIRST path segment that equals (or starts) a project directory from `projectDirsFor(root)`. `null` when
 * no segment matches — a path this tree's layout cannot place is never guessed at. `root` names the
 * VERIFIED repository (see projectDirsFor); omit it for this file's own tree.
 * @param {string} value
 * @param {string} [root]
 * @returns {string|null}
 */
function repoRelative(value, root) {
  const segments = String(value).replace(/\\/g, '/').split('/');
  for (let index = 0; index < segments.length; index += 1) {
    if (segments[index] === '') continue; // an absolute path's own root segment
    const suffix = segments.slice(index).join('/');
    for (const dir of projectDirsFor(root)) {
      if (!dir || dir === '.') continue;
      if (suffix === dir || suffix.startsWith(`${dir}/`)) return suffix;
    }
  }
  return null;
}

/**
 * The paths a `privacy` phase names — `<repo-rel path>:<line> <category> <label>` finding rows.
 * Unique, in log order. The phase's own `[privacy] …` summary lines never match. Pure.
 * @param {string} section
 * @returns {string[]}
 */
function privacyPaths(section) {
  const paths = [];
  for (const line of linesOf(section)) {
    const finding = PRIVACY_FINDING.exec(line);
    if (finding && !paths.includes(finding[1])) paths.push(finding[1]);
  }
  return paths;
}

/**
 * The paths a `doc-lint` phase names — `[generate-doc-index] FAIL: <abs> is stale …`, made
 * repo-relative through the layout table. Unique, in log order; a line whose path this tree's layout
 * cannot place contributes nothing. Pure.
 * @param {string} section
 * @param {string} [root] the VERIFIED repository root (see projectDirsFor)
 * @returns {string[]}
 */
function docIndexPaths(section, root) {
  const paths = [];
  const text = linesOf(section).join('\n');
  for (const match of text.matchAll(DOC_INDEX_STALE)) {
    const rel = repoRelative(match[1], root);
    if (rel && !paths.includes(rel)) paths.push(rel);
  }
  return paths;
}

/**
 * An `export-layout` failure is a TEST unit. `export-layout: <file> fails in the export layout
 * …` opens the unit for `<file>`; every following `export-layout:   not ok <N> - <title>` row adds a
 * case to it (the gate relays the same rows more than once, so titles are deduplicated and kept in
 * first-seen order). Pure.
 *
 * @param {string} section
 * @param {string} [key] the phase identity's own key; defaults to the `export-layout` phase identity
 * @returns {Array<{kind: 'test', identityKey: string, phase: string, file: string, cases: string[],
 *          paths: string[], wideSelection: boolean}>}
 */
function exportLayoutUnits(section, key = failureIdentity.identityKey({
  kind: 'phase', phase: 'export-layout', key: 'export-layout',
})) {
  const units = [];
  // A section that reported NARROWED sampled its files by PATH, so its reds are not evidence against a
  // commit (see `EXPORT_LAYOUT_NARROWED`). Marked on every unit the section mints.
  const wideSelection = linesOf(section).some((line) => EXPORT_LAYOUT_NARROWED.test(line));
  let open = null;
  for (const line of linesOf(section)) {
    const opener = EXPORT_LAYOUT_OPENER.exec(line);
    if (opener) {
      open = {
        kind: 'test', identityKey: key, phase: 'export-layout', file: opener[1], cases: [], paths: [opener[1]],
        wideSelection,
      };
      units.push(open);
      continue;
    }
    // The third shape — the exported runner refused admission (rc 3), so the phase judged nothing.
    // It still NAMES the tools-side file, so it is a unit like any other rather than a hold.
    const inconclusive = EXPORT_LAYOUT_INCONCLUSIVE.exec(line);
    if (inconclusive) {
      open = null;
      units.push({
        kind: 'test', identityKey: key, phase: 'export-layout', file: inconclusive[1], cases: [], paths: [inconclusive[1]],
        wideSelection,
      });
      continue;
    }
    if (!open) continue;
    const row = EXPORT_LAYOUT_CASE.exec(line);
    if (row && !open.cases.includes(row[1])) open.cases.push(row[1]);
  }
  return units;
}

/**
 * The repo-relative form of a Playwright spec path. The render lane runs in the CTM
 * project (tools/test-gate.sh), so the reporter prints a PROJECT-relative
 * spec (`tests/rendering/scenarios/x.spec.js`); every unit's `file` is repo-relative
 * (`<ctm-dir>/tests/rendering/scenarios/x.spec.js`), the form `auto-quarantine.js#ledgerFor` strips the
 * project directory from so the ledger row is project-relative. A row that ALREADY carries a project
 * directory is left alone (the same guard `train-log-parser.js#normalizeTestPath` applies). Pure.
 * @param {string} printed
 * @param {string} [root] the VERIFIED repository root (see projectDirsFor)
 * @returns {string}
 */
function renderSpecPath(printed, root) {
  const dirs = projectDirsFor(root);
  const file = String(printed).replace(/\\/g, '/').replace(/^\.\//, '');
  const prefixed = dirs.some((dir) => dir && dir !== '.' && (file === dir || file.startsWith(`${dir}/`)));
  const project = dirs[0];
  if (project && project !== '.' && !prefixed) return `${project}/${file}`;
  return file;
}

// The LAST ` › `-joined segment of a Playwright title path — the case's own TITLE, the value
// `tools/quarantine-lib.js#findQuarantineEntry` matches as a substring of the reporter's `name`.
function renderCaseTitle(titlePath) {
  const parts = String(titlePath).split(' › ');
  return parts[parts.length - 1].trim();
}

/**
 * A `ctm-render-*` phase's failing cases, as one `test` unit per spec FILE — the
 * same shape `exportLayoutUnits` mints for a relayed TAP block (`kind: 'test'`, `file`, `cases`,
 * `paths`). ONLY the cases the lane's RERUN failed are read (`RENDER_RERUN_MARKER`): a case that passed
 * its isolated rerun (FLAKY) is never attributed, and the lane exits 0 for it anyway, so it mints no
 * phase identity either. A section whose transcript names no case yields `[]`, so the phase stays
 * `unattributable` rather than being quarantined whole. Pure.
 *
 * @param {string} section
 * @param {string} key the phase identity's own `identityKey`
 * @param {string} phase
 * @param {string} [root] the VERIFIED repository root (see projectDirsFor)
 * @returns {Array<{kind: 'test', identityKey: string, phase: string, file: string, cases: string[], paths: string[]}>}
 */
function renderUnits(section, key, phase, root) {
  const lines = linesOf(section);
  let start = 0;
  for (let index = 0; index < lines.length; index += 1) {
    if (RENDER_RERUN_MARKER.test(lines[index])) start = index + 1;
  }
  const byFile = new Map();
  for (const line of lines.slice(start)) {
    const row = RENDER_CASE_ROW.exec(line);
    if (!row) continue;
    const file = renderSpecPath(row[1], root);
    if (!file) continue;
    if (!byFile.has(file)) byFile.set(file, []);
    const title = renderCaseTitle(row[2]);
    const cases = byFile.get(file);
    if (title && !cases.includes(title)) cases.push(title);
  }
  return [...byFile].map(([file, cases]) => ({
    kind: 'test', identityKey: key, phase, file, cases, paths: [file],
  }));
}

/**
 * The paths an `oss-isolation-lint` phase names — `renderVerdict`'s failure rows
 * (`oss-isolation: <path>[:<line>] <kind>[ <detail>] (baseline <n>, now <m>)`, the export ratchet:148).
 * Unique, in log order; the renderer's own hint lines carry no `(baseline …, now …)` tail and never match.
 * Pure.
 * @param {string} section
 * @returns {string[]}
 */
function ossIsolationPaths(section) {
  const paths = [];
  for (const line of linesOf(section)) {
    const row = OSS_ISOLATION_ROW.exec(line);
    if (row && !paths.includes(row[1])) paths.push(row[1]);
  }
  return paths;
}

/**
 * The paths a `derived-fresh` phase names — `checkFresh`'s stale/diff rows
 * (`derived-fresh: <path> is stale — run: …`, tools/landing-derived-paths.js:385; and the `could not diff
 * <path> (git exit <n>)` form at :389). Unique, in log order. The phase's two no-path forms are declared
 * in `phases/unattributable.json`, never guessed at here. Pure.
 * @param {string} section
 * @returns {string[]}
 */
function derivedFreshPaths(section) {
  const paths = [];
  for (const line of linesOf(section)) {
    const row = DERIVED_FRESH_STALE.exec(line) || DERIVED_FRESH_DIFF.exec(line);
    if (row && !paths.includes(row[1])) paths.push(row[1]);
  }
  return paths;
}

/**
 * The `phase-step` UNIT a TEST phase's own step marker names — `[test-gate] phase-step-failed:
 * <phase>=<step>` (`PHASE_STEP_MARKER`) — or `null` when the section carries no marker for THIS phase.
 * The unit carries the step's own name in `step` and NO paths (a step is a command, not a file), so a
 * `phase-step` unit never claims a file and never covers a phase in the fence.
 *
 * The zero-test-identities guard is the CALLER's (`unitsFromFailure`): this reader is a pure text
 * reader, and it is emitted only for a phase that named no test identity of its own, so the two facts
 * the marker states ("a tail step failed") and the phase's own test identities can never disagree.
 * Pure: one section in, one unit or `null` out; a marker for a DIFFERENT phase is never this phase's.
 * A section that carries MORE than one marker (a job's log is the concatenation of its attempts) keeps
 * the FIRST — the same "first row wins" convention `failure-identity.js#testReasonsFromLog` uses — and
 * never refuses the red, so a repeated attempt cannot silently lose its quarantine.
 *
 * FALLBACK (incident: a verify of main that failed with no test identity; design rule: main is
 * always green): with NO marker for this phase, a CODED failure line — `[failure-code] <CODE>`
 * at column 0, the one line the export tool prints beside `export: <message>` — is the
 * phase's step `code:<CODE>` when EXACTLY ONE distinct code is present and no TAP failure row is (a
 * node test red prints `not ok N` and names its own file). The explicit marker always wins; absence of
 * both is still "no step".
 *
 * @param {string} section the phase's own section text
 * @param {string} phase the phase the section belongs to
 * @param {string} key the phase identity's own `identityKey`
 * @returns {{kind: 'phase-step', identityKey: string, phase: string, file: null, cases: [], paths: [], step: string}|null}
 */
function phaseStepUnit(section, phase, key) {
  const lines = linesOf(section);
  for (const line of lines) {
    const row = PHASE_STEP_MARKER.exec(line);
    if (row && row[1] === phase) {
      return { kind: 'phase-step', identityKey: key, phase, file: null, cases: [], paths: [], step: row[2] };
    }
  }
  const code = failureCodeOf(lines);
  if (code) return { kind: 'phase-step', identityKey: key, phase, file: null, cases: [], paths: [], step: `code:${code}` };
  return null;
}

/**
 * One `static` unit for a phase whose section named files, or `[]` when it named none. The
 * unit shape is the one `unitsFromFailure` has always minted for a phase (`kind: 'static'`, no file of its
 * own, every path it named in `paths`). Pure.
 * @param {string[]} paths
 * @param {string} key the phase identity's own `identityKey`
 * @param {string} phase
 * @returns {Array<object>}
 */
function staticUnits(paths, key, phase) {
  if (!paths.length) return [];
  return [{ kind: 'static', identityKey: key, phase, file: null, cases: [], paths }];
}

/**
 * THE phase -> reader table. A phase identity is attributed by its OWN declared
 * reader; a phase NOT in this table falls back to the generic violation rows (`phaseViolationPaths`), so
 * the table only ever ADDS attribution. Each reader takes `(section, key)` and returns the same unit
 * objects `unitsFromFailure` returns. Pure.
 *
 * `doc-lint` and `privacy` keep their existing readers (they were already attributable); the entries exist
 * here so this table is the ONE site that says which phase reads what.
 */
const PHASE_READERS = Object.freeze({
  privacy: (section, key) => staticUnits(privacyPaths(section), key, 'privacy'),
  'doc-lint': (section, key, root) => staticUnits(docIndexPaths(section, root), key, 'doc-lint'),
  'export-layout': (section, key) => exportLayoutUnits(section, key),
  'oss-isolation-lint': (section, key) => staticUnits(ossIsolationPaths(section), key, 'oss-isolation-lint'),
  'derived-fresh': (section, key) => staticUnits(derivedFreshPaths(section), key, 'derived-fresh'),
  // `test-substrate`'s section is a RUNNER transcript, so its rows are the runner's own
  // `  - <file>.test.js: <reason>` lines (tools/test-runner-adapter.js:776) — the same `<path>: <text>`
  // shape the generic rule reads, which is why the generic fallback already covered it; named here so the five
  // measured phases in the table are all in ONE place. A row that is NOT `<path>.test.js` (the phase also
  // runs the file-size lint, whose row is `  - <path>: <count> lines exceeds its freeze <ceiling>`) is read by
  // the same rule, so both real shapes a `test-substrate` FAIL prints are attributed.
  'test-substrate': (section, key) => staticUnits(phaseViolationPaths(section), key, 'test-substrate'),
});

/**
 * The declared reader for `phase` — the `PHASE_READERS` entry, or the shared
 * RENDER reader for any `ctm-render-*` Playwright phase (`RENDER_PHASE_PREFIX`), or `null` when the
 * phase is in neither — the caller then falls back to the generic violation rows, so this only ever ADDS
 * attribution. The render phases share ONE reader because their transcripts come from one producer
 * (`tools/test-render-lane.js`), so a future `ctm-render-*` phase needs no edit here. Pure.
 * @param {string} phase
 * @returns {((section: string, key: string, root?: string) => Array<object>)|null}
 */
function phaseReaderFor(phase) {
  const name = phase === undefined || phase === null ? '' : String(phase);
  if (Object.prototype.hasOwnProperty.call(PHASE_READERS, name)) return PHASE_READERS[name];
  if (name.startsWith(RENDER_PHASE_PREFIX)) return (section, key, root) => renderUnits(section, key, name, root);
  return null;
}

/**
 * The unique paths a unit list names, in unit order. Used to let a `lint` identity whose own `detail` rows
 * carried no path fall back to its phase's declared reader (the `oss-isolation-lint` shape: the phase's
 * rows carry no `- <path>:` prefix, so `failure-identity.js` keeps no detail for them). Pure.
 * @param {Array<object>} units
 * @returns {string[]}
 */
function unitPaths(units) {
  const paths = [];
  for (const unit of Array.isArray(units) ? units : []) {
    for (const path of Array.isArray(unit && unit.paths) ? unit.paths : []) {
      if (!paths.includes(path)) paths.push(path);
    }
  }
  return paths;
}

/**
 * The files a lint identity names — its own `detail` rows in `<path>:<line>` shape. Unique, in
 * identity order. Pure.
 * @param {{detail?: string[]}} identity
 * @returns {string[]}
 */
function lintViolationPaths(identity) {
  const paths = [];
  const detail = identity && Array.isArray(identity.detail) ? identity.detail : [];
  for (const line of detail) {
    const match = LINT_VIOLATION_PATH.exec(String(line));
    if (match && !paths.includes(match[1])) paths.push(match[1]);
  }
  return paths;
}

/**
 * The paths a phase section names in its own violation rows (`  - <path>: <text>`). Unique,
 * in log order; a row whose token is not path-shaped contributes nothing. Pure — one section in, a path
 * list out, and no repository is consulted (a path this tree does not have is still the phase's own
 * evidence about itself, and fix-forward is the action for it either way).
 * @param {string} section
 * @returns {string[]}
 */
function phaseViolationPaths(section) {
  const paths = [];
  for (const line of linesOf(section)) {
    const row = PHASE_VIOLATION_ROW.exec(line);
    if (!row) continue;
    const token = row[1];
    if (!PATH_SHAPED.test(token)) continue;
    if (!paths.includes(token)) paths.push(token);
  }
  return paths;
}

// incident: does this unit name ONLY files the run's own
// transcript excused? `quarantinedFilesFromLog` reads the phase's own excuse row
// (`export-layout: quarantined: <file> :: …; not counted as a failure`); a unit that names at least one
// path, EVERY one of them excused, is not a failure the run named, so it must not become a unit the
// never_block step could quarantine or revert on. A mixed unit (a `static` phase naming several findings,
// one of them excused) keeps its real findings — only a wholly-excused unit is dropped. The match is the
// shared identity rule (`<a>` === `<b>` or either is a `/`-path tail of the other), so the unit layer and
// `holdKeysFor`'s identity layer agree on which spelling of the same file is excused. Pure.
function unitExcused(unit, excusedFiles) {
  if (!unit || !excusedFiles.length) return false;
  const names = (Array.isArray(unit.paths) && unit.paths.length ? unit.paths : [unit.file])
    .filter(Boolean)
    .map((value) => String(value).replace(/\\/g, '/'));
  if (!names.length) return false;
  const excused = excusedFiles.map((file) => String(file).replace(/\\/g, '/'));
  return names.every((name) => excused.some((file) => name === file || name.endsWith(`/${file}`) || file.endsWith(`/${name}`)));
}

/**
 * Resolve a failure's identities into attributable UNITS.
 *
 *   test   — the file itself, plus the case titles the runner printed after `- <file>: `
 *            (`failure-identity.js:89/255`; the runner joins them with `; `, `tools/test-runner-adapter.js`)
 *            — `[]` when the identity carries no row text at all;
 *   lint   — the command plus the `<path>:<line>` files in its violation rows, and no file of its own;
 *   static — a PHASE whose own section names files: `privacy`'s finding rows, `doc-lint`'s stale
 *            indexes, `oss-isolation-lint`'s ratchet rows, `derived-fresh`'s stale paths,
 *            `export-layout` (which is a TEST unit, one per file its section opens), and
 *            ANY other phase whose output prints the gate's own violation rows
 *            (`  - <repo-relative path>: <text>`, e.g. `test-substrate`'s file-size rows).
 *            The phase -> reader table is `PHASE_READERS`; a phase it does not name falls back to those
 *            violation rows, so the table only ADDS attribution.
 *   phase-step — a TEST phase whose own section carries the per-step marker
 *            (`[test-gate] phase-step-failed: <phase>=<step>`) AND which named no test identity of its
 *            own. Its `step` is the tail script that ended the phase's `&&` chain; it names no file.
 *            The marker is the whole evidence — an absent marker produces nothing, and a marker beside a
 *            real test identity is refused (`testPhases`), so a step unit can never excuse a test red.
 *
 * Anything else — a phase section that names no file at all, or a kind that is not one of the three —
 * is pushed to `unattributable` as its identity key. It is never guessed at: an unattributable phase is
 * exactly what "more than one unattributable phase" counts, and it is carried as a phase-level
 * unit on the fix request rather than dropping it.
 * Pure; never throws.
 *
 * @param {Array<{kind: string, phase: string, key: string, detail?: string[], reason?: string|null}>} identities
 * @param {string} logText
 * @param {{phaseSections?: Map<string, string>, root?: string}} [options] the sections of the SAME log,
 *        when the caller already has them (`splitPhaseSections(logText)` is the default), and the
 *        VERIFIED repository root the phase readers resolve project directories against (see
 *        projectDirsFor); omit `root` for this file's own tree
 * @returns {{units: Array<object>, unattributable: string[]}}
 */
function unitsFromFailure(identities, logText, { phaseSections = splitPhaseSections(logText), root = null } = {}) {
  const sections = phaseSections instanceof Map ? phaseSections : new Map();
  const units = [];
  const unattributable = [];
  const sectionOf = (phase) => sections.get(phase) || '';
  const list = Array.isArray(identities) ? identities : [];
  // incident: the files the run's OWN transcript excused
  // (`export-layout: quarantined: <file> :: …; not counted as a failure`), read through the SAME shared
  // reader the fence and `holdKeysFor` use. A unit naming only excused files is not a failure the run
  // named and is dropped below, so the never_block step never quarantines or reverts on it.
  const excusedFiles = failureIdentity.quarantinedFilesFromLog(logText);
  // A phase-level identity (`[test-gate] failing: phase=<p>`) whose phase ALREADY has test or lint
  // identities names nothing those identities do not: the failing files are the units. Kept, it read
  // as an unattributable identity (which withholds quarantine for every real test failure) or,
  // under the violation-row rule, as a static duplicate of the test files' own `- <file>: …` rows.
  const coveredPhases = new Set(list
    .filter((identity) => identity && (identity.kind === 'test' || identity.kind === 'lint') && identity.phase)
    .map((identity) => identity.phase));
  // The phases this run named a TEST identity in. A step marker is honoured ONLY for a phase that
  // named no test identity of its own: a phase whose TEST TIER failed is covered by its test units, and
  // a marker sitting beside them (a hand-built log, or a future gate change) must never excuse them.
  const testPhases = new Set(list
    .filter((identity) => identity && identity.kind === 'test' && identity.phase)
    .map((identity) => identity.phase));
  for (const identity of list) {
    if (!identity) continue;
    if (identity.kind === 'phase' && coveredPhases.has(identity.phase)) continue;
    const key = failureIdentity.identityKey(identity);
    if (identity.kind === 'test') {
      const unit = {
        kind: 'test',
        identityKey: key,
        phase: identity.phase || '',
        file: identity.key,
        cases: caseTitles(identity.reason),
        paths: [identity.key],
      };
      // An excused file is not a failure: nothing is pushed AND nothing is held (no `unattributable` row).
      if (!unitExcused(unit, excusedFiles)) units.push(unit);
      continue;
    }
    if (identity.kind === 'lint') {
      // A lint identity whose own `detail` rows carried no `<path>:<line>` (its phase's rows
      // do not use the gate's `  - <path>: ` convention — the `oss-isolation-lint` shape) falls back to
      // that phase's declared reader. Additive only: a non-empty `lintViolationPaths` is never overridden.
      const own = lintViolationPaths(identity);
      const reader = phaseReaderFor(identity.phase);
      const unit = {
        kind: 'lint',
        identityKey: key,
        phase: identity.phase || '',
        file: null,
        cases: [],
        paths: own.length || !reader ? own : unitPaths(reader(sectionOf(identity.phase), key, root)),
      };
      if (!unitExcused(unit, excusedFiles)) units.push(unit);
      continue;
    }
    if (identity.kind === 'phase') {
      // A TEST phase whose own bytes carry the per-step marker, and which named NO test identity of
      // its own, is a `phase-step` unit — the tail STEP that ended the phase's `&&` chain, named by the
      // phase itself. Read BEFORE the phase readers: the marker is the phase's own statement of what
      // failed, and a phase that reached its tail steps proved its test tier passed (`&&` short-circuits
      // the other way). An absent marker produces nothing here, and a marker beside a real test identity
      // is refused by the `testPhases` guard — absence is never read as a step.
      if (!testPhases.has(identity.phase)) {
        const step = phaseStepUnit(sectionOf(identity.phase), identity.phase, key);
        if (step) {
          units.push(step);
          continue;
        }
      }
      // The phase's OWN declared reader first, then the generic
      // violation rows, so the table can only ever turn an unattributable phase into an attributable one.
      // `phaseReaderFor` also serves the `ctm-render-*` Playwright phases.
      const reader = phaseReaderFor(identity.phase);
      const built = reader
        ? reader(sectionOf(identity.phase), key, root)
        : staticUnits(phaseViolationPaths(sectionOf(identity.phase)), key, identity.phase || '');
      // incident: a file the phase itself excused is dropped, so a phase that named ONLY
      // excused files has no attributable unit and stays `unattributable` rather than
      // silently vanishing.
      const kept = built.filter((unit) => !unitExcused(unit, excusedFiles));
      if (kept.length) {
        units.push(...kept);
        continue;
      }
    }
    unattributable.push(key);
  }
  return { units, unattributable };
}

// This gives every measured phase a READER: the phase's own failing output is parsed into UNITS that name
// real files. But the fence never sees units. `fenceDecision`/`fenceHoldReason` are handed
// `failureIdentity.identitiesFromLog(logText).identities` — the IDENTITY layer — and for `privacy`,
// `oss-isolation-lint`, `export-layout` and `derived-fresh` that layer mints the `failing: phase=<p>`
// identity ALONE (only `test-substrate`'s runner block happens to mint `test` identities in its phase).
// `hasUncoveredPhase` (fence-decision.js:119) then holds on a red whose offending file is printed one
// line below the phase header.
//
// This is that missing half: the run's identities plus the run's log in, the identities the fence reads
// out, with one non-phase identity in the phase for every path `PHASE_READERS` already proved.
//
// It lives HERE, never in `failure-identity.js`: the dependency runs one way (`failure-attribution` ->
// `failure-identity`, :31), so `identitiesFromLog` calling `unitsFromFailure` would be a cycle. This
// module already owns the reader table and already requires the identity module, so the enrichment is a
// pure function of two values it is handed — no fs, no clock, no process (the main-thread-lint ratchet).
//
// The rule, exactly: a red with no file behind it is an ATTRIBUTION defect, not an eternal hold. So a
// phase whose OWN output named files is COVERED — the run has a file behind it, `hasUncoveredPhase`
// stops firing, and the ordinary decision (triage at V, the open ledger) governs the red.
//
// What this deliberately does NOT do — the three ways "cover more phases" would look like progress and
// be worse than the hold it removes:
//   * it never covers a phase whose section named no file, so `phases/unattributable.json`'s declared
//     residue keeps its hold (the declaration alerts; it never invents an identity);
//   * it never counts the gate's own per-phase VERDICT row as attribution: the row is not consulted at
//     all — the phase's SECTION is the evidence. A phase named only by `[test-gate] FAIL <p> (exit …)`
//     with a silent transcript yields nothing here, which is exactly the uncovered-phase rule
//     (tools/gate-base-red.js#uncoveredFailPhases, which filters every `fromVerdictRow` identity out of
//     its coverage set). This function agrees with that reader; it does not restate it differently.
//   * it is not blanket coverage: `advance_no_new` (fence-decision.js:78) stays reachable for every run
//     that names no uncovered phase, which is what a blanket "any phase identity holds" would break.

// One unit as the IDENTITY kind the fence reads. `failure-identity.js`'s `IDENTITY_KINDS` is
// `test|lint|phase` (a `static` unit is NOT one of them), so the mapping is deliberate per unit kind:
//   * a unit whose kind is `test` — `export-layout`'s relays (`exportLayoutUnits`, above), i.e. a real
//     test FILE the phase named -> `kind: 'test'`, keyed by that file. Byte-identical in shape to the
//     identities `identitiesFromLog` mints for a runner row, so `identityKey` and
//     `verifier-tip-rerun#rerunnable` read it with no new case.
//   * a `static` unit — a phase-level CHECK that printed PATHS (`privacy`'s finding rows, `doc-lint`'s
//     stale indexes, `oss-isolation-lint`'s ratchet rows, `derived-fresh`'s stale paths,
//     `test-substrate`'s file-size row) -> `kind: 'lint'`, one identity per named path: the phase's own
//     check is what failed, and the paths are its findings. One key per path keeps every identity unique
//     (`identityKey` is `kind\0phase\0key`), which a single `<phase>`-keyed identity could not.
// `project` is null on purpose: this identity is a fence-covering spelling, not a rerun target — the
// one field a re-run reads (`PHASE_PROJECT`) is `failure-identity.js`'s to answer, never this module's.
function unitIdentities(units) {
  const identities = [];
  const seen = new Set();
  for (const unit of Array.isArray(units) ? units : []) {
    const kind = unit && unit.kind === 'test' ? 'test' : 'lint';
    const phase = (unit && unit.phase) || '';
    for (const value of Array.isArray(unit && unit.paths) ? unit.paths : []) {
      const path = String(value || '');
      if (!path) continue;
      const key = failureIdentity.identityKey({ kind, phase, key: path });
      if (seen.has(key)) continue;
      seen.add(key);
      identities.push({ kind, phase, key: path, project: null, detail: [], reason: null, loadAttributed: false });
    }
  }
  return identities;
}

/**
 * The identity list the FENCE reads, enriched with the files each uncovered phase's OWN
 * output named. Pure; never throws; the input array is never mutated.
 *
 * A phase is UNCOVERED exactly when `hasUncoveredPhase` (fence-decision.js:119) would hold on it: a
 * `phase` identity with no non-phase identity carrying the same phase. Only those phases are read — a
 * phase the run's own test/lint identities already cover is left byte-identical, so no identity is
 * duplicated and no already-covered red changes meaning.
 *
 * Every enrichment identity comes from `unitsFromFailure` — the same readers `PHASE_READERS` names,
 * read through the one function that owns the table — so a phase whose section named no file yields
 * nothing and keeps today's uncovered identity (`phases/unattributable.json`'s declared
 * residue).
 *
 * @param {Array<{kind: string, phase: string, key: string}>} identities the run's own identities
 * @param {string} logText the SAME run's log (this run's bytes only, never a base rerun's)
 * @param {{phaseSections?: Map<string, string>, root?: string}} [options] the sections of that log, when
 *        the caller already has them (`splitPhaseSections(logText)` is the default), and the VERIFIED
 *        repository root the phase readers resolve against (see projectDirsFor)
 * @returns {Array<object>} the identities, in order, with one non-phase identity per file the phase named
 */
function attributePhaseIdentities(identities, logText, { phaseSections = splitPhaseSections(logText), root = null } = {}) {
  const list = Array.isArray(identities) ? identities : [];
  // The coverage rule READ from `hasUncoveredPhase`, never restated: a phase is covered by ANY non-phase
  // identity that carries it.
  const covered = new Set();
  for (const identity of list) {
    if (identity && identity.kind !== 'phase' && identity.phase) covered.add(identity.phase);
  }
  const extra = [];
  for (const identity of list) {
    if (!identity || identity.kind !== 'phase') continue;
    const phase = identity.phase || '';
    if (!phase || covered.has(phase)) continue;
    // Its section is read exactly once per phase, however many phase identities name it (a job's log is
    // the concatenation of its attempts).
    covered.add(phase);
    const { units } = unitsFromFailure([identity], logText, { phaseSections, root });
    extra.push(...unitIdentities(units));
  }
  return extra.length ? [...list, ...extra] : list;
}

// The failing case titles a test identity carries. `reason` IS the row's text after `- <file>: `
// (`failure-identity.js:89/255`), and the runner writes a file's reasons joined with `; `
// (`tools/test-runner-adapter.js`), so the titles are its `;`-separated parts. A null/absent reason — an
// identity whose row was never printed — carries no title at all.
//
// a part that is the RUNNER'S OWN verdict reason is not a case title. The row text is
// the reason, never the failing case's title ('terminal attempt failed',
// 'changed test failed on its first attempt', …), and the quarantine used those strings as test names:
// a ledger row whose `test` is a reason quarantines nothing. The
// vocabulary is the runner's own: tools/task-verdict.js `reasons`, tools/test-process-launcher.js (the
// changed-test first attempt), tools/test-runner-adapter.js (the wall-budget kill and the bundle
// forced-exit cleanup). A test unit left with no title is quarantined whole-file:
// never-block.js#quarantineEntriesOf writes the `(file)` sentinel for it (only a red with no file unit
// reaches the uncovered-phase rule).
const RUNNER_REASON_PATTERNS = Object.freeze([
  /^terminal attempt failed$/,
  /^changed test failed on its first attempt$/,
  /^test failed before passing on a diagnostic rerun$/,
  /^attempt reported flakiness$/,
  /^no attempts produced a verdict$/,
  /^quarantined failure remains visible$/,
  /^all attributable work was skipped$/,
  /^at least one release attempt did not pass$/,
  /^release mode forbids /,
  /^killed after \d+ms\b/,
  /^bundle forced-exit cleanup failure$/,
]);

function isRunnerReason(text) {
  return RUNNER_REASON_PATTERNS.some((pattern) => pattern.test(text));
}

// (hub-bridge red): the runner's FLAKY-RECURRENCE message is a runner reason too — and unlike
// the one-liners above it WRAPS its evidence around the failing case's own title, so the title is the one
// part of the row that IS a case title. The producer is `tools/flaky-ledger-lib.js#checkRecurrence` (~:405):
// its first line is
//   `[flaky-recurrence] <file>::<title> has recurred <N> times in the last <D> days`
// followed by `(threshold …)`, the `tools/deflake.sh` pointer and the ledger recipe — all on later lines,
// because `tools/test-runner-adapter/parts/01-load-cache.js:816` prints a file's reasons into ONE row
// (`  - <file>: <reasons joined by '; '>`) and `failure-identity.js`'s row regex keeps only that first
// line (`FAILED_ROW_REASON`, `.*$`). Before this, that whole line was read as a case title, so
// `auto-quarantine.js#entriesFor` wrote it as a ledger `test` — a string `tools/quarantine-lib.js`
// `findQuarantineEntry` can never match, so the red it was meant to hold stayed red every verify.
//
// The `<title>` group tolerates trailing text after `days` (the `(threshold …)` continuation, should a
// future producer put it on the same line) and the `has recurred`/`days` counts are the producer's own
// wording. Kept HERE, never by requiring `tools/flaky-ledger-lib.js`: this file ships in the packed
// create-memda payload, which does not carry the repo-root `bin/` (the public runtime closure walk), so
// the format is read with this pointer at the producer instead of a shared module.
const FLAKY_RECURRENCE_PART = /^\[flaky-recurrence\]\s+.*?::(.*?)\s+has recurred \d+ times in the last \d+ days/;

// `[<runner tag>] …` — the runner's own bracketed text (`[test-gate] …`, `[privacy] …`,
// `[quarantine] …`, `[lint-parallel] …`, the flaky-recurrence line above). It is never a case title: a
// TAP test name does not open with a bracketed runner tag, and writing one as a ledger `test` is the one
// defect the quarantine schema now refuses (`tools/quarantine-lib.js#validateQuarantine`).
const RUNNER_TAG_PART = /^\[[\w-]+\]/;

/**
 * The case title a flaky-recurrence part CARRIES, or `null` when the part is not that producer's message.
 * A part this producer wrote with an empty title yields `''` (a title that is there but blank is still
 * the producer's line, never a title of its own). Pure; never throws.
 *
 * @param {string} part one `;`-separated piece of a row's reason text (already trimmed)
 * @returns {string|null}
 */
function flakyRecurrenceTitle(part) {
  const match = FLAKY_RECURRENCE_PART.exec(String(part === undefined || part === null ? '' : part));
  return match ? match[1].trim() : null;
}

function caseTitles(reason) {
  if (typeof reason !== 'string' || reason === '') return [];
  const titles = [];
  for (const part of reason.split(';')) {
    const text = part.trim();
    if (!text) continue;
    // The recurrence message carries the real title; every other bracketed runner part carries none.
    const recurrence = flakyRecurrenceTitle(text);
    if (recurrence !== null) {
      if (recurrence && !titles.includes(recurrence)) titles.push(recurrence);
      continue;
    }
    if (isRunnerReason(text)) continue;
    if (RUNNER_TAG_PART.test(text)) continue;
    if (!titles.includes(text)) titles.push(text);
  }
  return titles;
}

// --- The DECLARED residue ----------------------------------------------
//
// The two acceptable end states for a phase red: attributable (above), or DECLARED
// unattributable-by-design in `phases/unattributable.json` — "we cannot attribute this, and here is
// why". An entry is a CONFESSION, not an exemption: a red matching a declared fingerprint raises one
// attention and one metrics row PER OCCURRENCE. "We hold forever and say nothing" is the defect this
// closes, so the registry never produces a hold on its own.
//
// The registry is DATA threaded into this module (it reads no file: the same purity the rest of the
// module keeps, and the reason `attestUnattributable` can be driven from a checked-in fixture). The
// readers/writers are injected (`onAttention`/`onMetric`), exactly as `fence.js#alarmFenceStale`
// injects its `notify`.
const UNATTRIBUTABLE_SCHEMA_VERSION = 1;
// Derived, never a literal: `lib/landing/` -> the project directory (`packages/ctm` here,
// `packages/ctm` in the OSS export) — tools/layout-literal-lint.js's rule.
const UNATTRIBUTABLE_RELATIVE = `${relFrom(LAYOUT_ROOT, path.resolve(__dirname, '..', '..'))}/phases/unattributable.json`;
const UNATTRIBUTABLE_METRIC_EVENT = 'landing_unattributable_phase';

/**
 * The checked-in registry's repo-relative path, resolved against a tree root. Exported so a caller (or a
 * test) never spells the layout itself.
 * @param {{root?: string}} [options]
 * @returns {string}
 */
function unattributableRegistryRelativePath() {
  return UNATTRIBUTABLE_RELATIVE;
}

/**
 * One registry entry as a declaration, or `null` for an entry missing any required field (a partial
 * declaration is not a declaration — it is a malformed registry the caller reports, never one it acts on).
 * @param {object} entry
 * @returns {{phase: string, reason: string, logFingerprint: string, declaredBy: string, declared: string}|null}
 */
function asDeclaration(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const phase = entry.phase;
  const reason = entry.reason;
  const logFingerprint = entry.logFingerprint;
  if (typeof phase !== 'string' || phase === '') return null;
  if (typeof reason !== 'string' || reason === '') return null;
  if (typeof logFingerprint !== 'string' || logFingerprint === '') return null;
  return {
    phase,
    reason,
    logFingerprint,
    declaredBy: typeof entry.declaredBy === 'string' ? entry.declaredBy : '',
    declared: typeof entry.declared === 'string' ? entry.declared : '',
  };
}

/**
 * The declarations a parsed registry document holds, in file order. A document that is not this schema
 * version, or whose `phases` is not an array, is `{ declarations: [], error }` — reported, never silent.
 * Pure: one parsed object in, declarations out.
 * @param {object} document a parsed `phases/unattributable.json`
 * @param {{phase?: string|null}} [options] narrow to one phase
 * @returns {{declarations: Array<object>, error: string|null}}
 */
function declarationsFromRegistry(document, { phase = null } = {}) {
  if (!document || typeof document !== 'object' || document.schemaVersion !== UNATTRIBUTABLE_SCHEMA_VERSION
    || !Array.isArray(document.phases)) {
    return { declarations: [], error: 'schema' };
  }
  const declarations = [];
  for (const entry of document.phases) {
    const declaration = asDeclaration(entry);
    if (!declaration) return { declarations: [], error: 'entry' };
    if (phase === null || declaration.phase === phase) declarations.push(declaration);
  }
  return { declarations, error: null };
}

/**
 * Is `phase` declared unattributable-by-design? Reads the parsed registry, never a file. Pure.
 *
 * A PHASE-LEVEL existence check only: a phase may be declared for ONE of its no-path output shapes while
 * its other shapes ARE attributed (a fingerprint is a literal substring of the failure output, never a
 * property of the phase). A caller deciding whether a specific red is declared must match the red's own
 * bytes against `declaration.logFingerprint` — which is exactly what `attestUnattributable` does.
 * @param {object} document a parsed `phases/unattributable.json`
 * @param {string} phase
 * @returns {boolean}
 */
function unattributableByDesign(document, phase) {
  return declarationsFromRegistry(document, { phase }).declarations.length > 0;
}

// How many times `needle` occurs in `haystack` (non-overlapping, left to right). The fingerprint is a
// literal substring of real failure output, so a phase whose block repeats (a job's log is the
// concatenation of its attempts) counts once per attempt — "per occurrence", literally.
function occurrencesOf(haystack, needle) {
  const text = String(haystack === undefined || haystack === null ? '' : haystack);
  if (!needle) return 0;
  let count = 0;
  let index = text.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

/**
 * A declared-unattributable phase red raises ONE attention and ONE metrics row per
 * occurrence — it is never silently held. Pure; both writers are injected and may be `null` (a caller
 * that wants only the count).
 *
 * @param {object} input
 * @param {object} input.document the parsed `phases/unattributable.json`
 * @param {Map<string, string>|object} input.sections phase -> that phase's section text (`splitPhaseSections`)
 * @param {((row: object) => void)|null} [input.onAttention] called once per occurrence
 * @param {((row: object) => void)|null} [input.onMetric] called once per occurrence
 * @returns {{occurrences: Array<{phase: string, reason: string, logFingerprint: string}>, attentions: number, metrics: number, error: string|null}}
 */
function attestUnattributable({ document, sections, onAttention = null, onMetric = null } = {}) {
  const { declarations, error } = declarationsFromRegistry(document);
  if (error) return { occurrences: [], attentions: 0, metrics: 0, error };
  const sectionOf = (phase) => (sections instanceof Map
    ? (sections.get(phase) || '')
    : String((sections && sections[phase]) || ''));
  const occurrences = [];
  let attentions = 0;
  let metricsCount = 0;
  for (const declaration of declarations) {
    const times = occurrencesOf(sectionOf(declaration.phase), declaration.logFingerprint);
    for (let n = 0; n < times; n += 1) {
      occurrences.push({
        phase: declaration.phase, reason: declaration.reason, logFingerprint: declaration.logFingerprint,
      });
      if (typeof onAttention === 'function') {
        onAttention({ phase: declaration.phase, reason: declaration.reason, logFingerprint: declaration.logFingerprint });
        attentions += 1;
      }
      if (typeof onMetric === 'function') {
        onMetric({
          event: UNATTRIBUTABLE_METRIC_EVENT,
          phase: declaration.phase,
          reason: declaration.reason,
          fingerprint: declaration.logFingerprint,
        });
        metricsCount += 1;
      }
    }
  }
  return { occurrences, attentions, metrics: metricsCount, error: null };
}

module.exports = {
  unitsFromFailure,
  // incident: does a unit name ONLY files the run itself excused?
  unitExcused,
  // the runner's flaky-recurrence part is not a case title — the title it WRAPS is. Exported
  // so the parser is the one spelling of the format (`tools/flaky-ledger-lib.js#checkRecurrence` is the
  // producer) and a test can pin both ends of it.
  flakyRecurrenceTitle,
  splitPhaseSections,
  privacyPaths,
  docIndexPaths,
  exportLayoutUnits,
  lintViolationPaths,
  phaseViolationPaths,
  // The phase -> reader table and its readers.
  PHASE_READERS,
  // The `ctm-render-*` Playwright reader and the phase -> reader resolver that
  // also serves it by prefix.
  phaseReaderFor,
  renderUnits,
  RENDER_PHASE_PREFIX,
  ossIsolationPaths,
  derivedFreshPaths,
  staticUnits,
  // The per-STEP reader for a TEST phase (`[test-gate] phase-step-failed: <phase>=<step>`).
  PHASE_STEP_MARKER,
  phaseStepUnit,
  unitPaths,
  // The identity list the fence reads, with each uncovered phase's own files.
  attributePhaseIdentities,
  unitIdentities,
  // The declared-unattributable residue.
  UNATTRIBUTABLE_SCHEMA_VERSION,
  UNATTRIBUTABLE_METRIC_EVENT,
  unattributableRegistryRelativePath,
  declarationsFromRegistry,
  unattributableByDesign,
  attestUnattributable,
};

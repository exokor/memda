'use strict';

// The gate log read back: which test files a failed phase named, which lint commands it printed, and
// where in the tree each row sits. Extracted from lib/landing/train.js (that file is at
// 93% of its size limit and was still growing), because "read the gate's transcript" is a
// responsibility of its own: PURE text in, records out — no fs, no child process, no timer, no
// worktree. train.js requires this module and re-exports the same public surface, so every existing
// caller reads exactly what it read before, and the log format is still parsed in ONE place
// (lib/landing/failure-identity.js is the other reader, through train.js's re-export).

const path = require('path');
const { resolveAgentDir, resolveCtmDir, resolveLayoutDir } = require('@memda/shared/repo-root.js');

// The old installer project directory name, from the one legacy module (never a literal here), which
// reads it at run time from a private data file OUTSIDE this tree. A guarded probe keeps this module
// working where the installer package is not linked (an exported or payload copy). With no legacy brand
// the name is absent, and the export's OWN `installer` layout row stands in — a directory name both
// trees carry (never the literal `null`, which no table maps).
function loadLegacyNames() {
  try {
    return require('create-memda/lib/legacy-names.js');
  } catch (error) {
    // HANDLE: no installer package in this layout -- the export's own name stands in below.
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return null;
  }
}
const LEGACY_NAMES = loadLegacyNames();
const OLD_INSTALLER_DIR_NAME = (LEGACY_NAMES && LEGACY_NAMES.TOOLS_LAYOUT && LEGACY_NAMES.TOOLS_LAYOUT.installerDir) || 'installer';

// The exact shapes `bash tools/test-gate.sh` prints on failure:
//
//   [test-suite] FAILED (1 file(s)):
//     - tests/foo.test.js: terminal attempt failed (a runner diagnostic)
//   [run-hermetic] FAILED (2 file(s)):
//     - tests/x.test.js: terminal attempt failed
//   [lint-parallel] FAIL node ../../tools/test-timing-lint.js --project-root . --baseline …
//
// The block body is `- <path>: <reason>` rows (tools/test-runner-adapter.js:900/903/905) and the header is
// `[<label>] FAILED (N file(s)):` at COLUMN 0: tools/test-runner-adapter.js:890 writes it with a
// leading blank line and no indent, and the gate relays a phase's transcript verbatim
// (tools/test-gate.sh:1544 `cat "$GATE_TMP/$name.log"`). A path is kept only when it really ends in
// `.test.js`, so a `[test-gate] FAIL  ctm-changed (exit 1, …)` phase line or a
// `[test-suite] FAIL (introduced 1, pre-existing 0)` attribution line is never mistaken for a file.
//
// The SAME shape also appears inside a NESTED
// test's own TAP stdout, where node's test runner prefixes every diagnostic line with `#`:
//
//   # [run-hermetic] FAILED (2 file(s)):
//   #   - tests/x.test.js: terminal attempt failed
//
// That is a fixture relaying a nested runner, never the gate's own verdict, and reading it as one
// manufactures bogus paths for a job whose real failure was a single root file. So a line whose
// first non-blank character is `#` is a TAP comment and is NEVER a header or a row, and once the log
// carries a real gate phase (`[test-gate] >>> <phase>`, tools/test-gate.sh:1414/1544/1618) only the
// shapes at COLUMN 0 are authoritative — both a `[<label>] FAILED (N file(s)):` block header and a
// single-file `[<label>] FAIL <file>` line (an INDENTED relay of either is a nested run's transcript,
// reported at the same column as the `#`-prefixed one). Runner output with NO enclosing gate phase
// keeps the older, more forgiving shape (`  [test-suite] FAILED (1 file(s)):` — an ordinary indented
// header), because that is what this repo's own runners write on their own.
//
// A row's path is relative to the RUNNER's cwd, not the repository root: tools/test-gate.sh:1238/1242
// invokes each project's runner as `cd <project> && node <runner> <files>`, so the rows above read
// `tests/foo.test.js`, not `packages/ctm/...`. The block's
// label says which RUNNER wrote the row (tools/test-runner-adapter/parts/01-load-cache.js:660 —
// `test-suite` is ctm, `run-hermetic` is EVERY other runner, the plain-node launcher and the
// repository root included), so the label alone cannot place a row: it attributes every
// `run-hermetic` row to the agent directory, which is exactly the wrong path such a job produces
// for a ROOT phase. The enclosing PHASE — which names the LAUNCHER that ran — therefore decides
// (PHASE_LAUNCHER_DIRS below), an unknown phase falls back to the label rule rather than inventing a
// directory, and a path that already carries a project directory is never prefixed twice. Anything
// the parser cannot place is still returned — `rerunOnBase` resolves it against the base tree and
// skips what it cannot find. Order is log order with duplicates dropped.
// `lints` (and the `lint` boolean derived from it) come from the top-level `[lint-parallel] FAIL` rows
// below — see LINT_ROW.
const TAP_COMMENT = /^\s*#/;
const GATE_PHASE_HEADER = /^\[test-gate\] >>> (\S+)\s*$/;
const FAILED_BLOCK_TOP_LEVEL = /^\[([\w-]+)\]\s+FAILED\s+\(\d+\s+file\(s\)\):\s*$/;
const FAILED_BLOCK_PLAIN = /^\s*\[([\w-]+)\]\s+FAILED\s+\(\d+\s+file\(s\)\):\s*$/;
const FAILED_ROW = /^\s*[-*]\s*(\S+\.test\.js)\s*(?::|$)/;
// A runner DIAGNOSTIC bullet printed INSIDE a `FAILED (N file(s)):` block, right after an EXIT-HANG
// row — tools/test-runner-adapter/parts/01-load-cache.js `stuckChildLine()` (called from the exit-hang
// branch of its failure writer) writes `  - stuck child: …` between two real failure rows, in either of
// its two spellings: the deepest non-node child `<cmd> (pid N, N s)` or the bare test child
// `test child pid N stat DNsl`. It is NOT a failed file, so inside an open block it is SKIPPED, never
// treated as the terminator — otherwise every real `- <path>.test.js` row the runner printed AFTER it
// (the block's remaining failures) is silently dropped, never becomes a fence hold identity, and is
// never re-run on base (a verifier run: an EXIT-HANG row followed by a killed test). It never matches
// FAILED_ROW (no `.test.js` tail), so it is checked first only for clarity.
const STUCK_CHILD_ROW = /^\s*[-*]\s+stuck child:/;
// The line that ENDS an open `[<label>] FAILED (N file(s)):` block once at least one `- <path>.test.js`
// row has been collected in it: a blank (or whitespace-only) line; any line whose first non-blank
// character is `[` (the next `[<label>] FAILED …` header, `[test-result] …`, `[test-gate] …`,
// `[run-hermetic] …`, and a gate phase header `[test-gate] >>> <phase>` alike); a TAP line (`ok …`,
// `not ok …`, `# …`, `1..<n>`, `TAP version <n>`); or end of input. Every OTHER line inside an open
// block is a row's reason CONTINUING on the next line, because a flaky-recurrence row's reason is
// MULTI-LINE: tools/flaky-ledger-lib.js#checkRecurrence joins its message with `\n` and
// tools/test-runner-adapter/parts/01-load-cache.js (its failure writer) prints that reason verbatim after
// `- <path>: `, so its continuation lines (`(threshold N) -- …`, `Reproduce and quantify: …`,
// `Then either fix the root cause, …`, `<project>/tests/quarantine.json (…)`) carry no `- `/`* ` row
// prefix. Reading the first such line as the block's end drops every later row — a second failing file
// never becomes a fence hold identity and is never quarantined (a block naming several failing files
// would otherwise hold only the first).
const FAILED_BLOCK_TERMINATOR = /^\s*(?:$|\[|not ok\b|ok\b|#|1\.\.|TAP version\b)/;
const FAIL_LINE_TOP_LEVEL = /^\[([\w-]+)\]\s+FAIL\s+(\S+\.test\.js)\s*$/;
const FAIL_LINE_PLAIN = /^\s*\[([\w-]+)\]\s+FAIL\s+(\S+\.test\.js)\s*$/;
// WHICH LAUNCHER RAN A PHASE — and therefore what its rows' paths are relative to.
//
// A row's path is relative to the RUNNER's cwd (tools/test-gate.sh:3337 project_phase_command), and the
// gate runs every node phase through ONE of three launchers:
//
//   * the ctm project's own runner   — `cd packages/ctm && node bin/run-test-suite.js`
//     (:3346), phases ctm-unit / ctm-changed / ctm-full / ctm-selected (:3919/:3908/:3921/:4082);
//   * the agent project's own runner — `cd memda && node tests/run-hermetic.js` (:3350), phases
//     memda-unit / memda-changed / memda-full / memda-selected (:3922/:3913);
//   * the plain-node launcher `tools/with-test-slots.js --phase <phase> -- node --test`, which `cd`s
//     into the project the PHASE names: ctm-relay (:3357), installer (:3366), `plugins/relay`
//     (:3377), `create-memda` / `shared` (:3812/:3823) — and, for the `*-selected` phases whose
//     project is `root` (:4082 `phase="${project}-selected"`), the repository root itself.
//
// The third launcher's rows carry the SAME `run-hermetic` label as the agent project's own runner
// (tools/test-runner-adapter/parts/01-load-cache.js:660 — every non-ctm runner), so THE LABEL ALONE
// CANNOT PLACE THEM: it attributes them to the agent directory, which is exactly the wrong path a
// job can produce for a ROOT phase, and which a run can produce for a NUL-joined
// `test\u0000<phase>\u0000<path>` identity — a path NO ref ever carried. The phase's own launcher
// directory is the truth, so a `*-selected` phase whose project is the repository root produces
// repo-relative rows instead.
//
// So the PHASE — which names the launcher that ran — decides, exactly as train.js routes a rerun with
// its own `launcherFor` (:800-807); LABEL_PROJECTS below is only the fallback for a phase this table
// does not know. Each entry is the directory its launcher ran in; `null` means the launcher ran AT
// THE REPOSITORY ROOT, where rows are already repo-relative.
//
// The runner labels whose paths are relative to a project directory, and that directory. Neither
// comes from the layout table (tools/lib-repo-layout.js): this file ships in the packed create-memda
// payload, which does not carry that module, so a relative load of it is refused by the public
// runtime closure walk. The CTM project is THIS file's own `__dirname` walk (`landing/` -> `lib/` ->
// the project), the repository root one level more -- the export re-bases both walks for its
// packages/ctm/ layout. The agent project is the one other directory the export moves (packages/agent/ ->
// packages/agent/), so it comes from the shared resolver that probes both spellings.
const LAYOUT_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
// A repository-relative POSIX spelling of `abs` against `base` — the form every table below holds.
const relFrom = (base, abs) => path.relative(base, abs).split(path.sep).join('/');

// The default table is built from THIS file's OWN tree (`__dirname`, the pre-existing derivation),
// which every caller that names no root reads.
//
// ROOT-AWARE (the landing-verifier defect): every directory in these tables is a path INSIDE the
// VERIFIED repo, yet `__dirname` names the tree the CODE lives in, which need not be the tree being
// verified (a server can run from an exported tree and verify a different checkout, so it wrote a
// quarantine row under one project's tests dir for a file a different project's tests dir carries).
// `buildTables(root)` derives the same tables
// from a caller-supplied root by PROBING that root's tree — resolveCtmDir / resolveAgentDir /
// resolveLayoutDir (shared/repo-root.js); never tools/lib-repo-layout.js, which the packed create-memda
// payload does not carry. `tablesFor(root)` memoizes one table per root; `null` keeps the old walk.

// The absolute launcher directory for a phase NAME (the old installer dir name, `shared`, …): probed
// under `base` through the shared resolver, exactly as the two project directories above, so this
// tree's own re-spelled directories (`packages/installer`, `packages/shared`) resolve without a
// literal.
function launcherDirAbs(name, base) {
  return resolveLayoutDir(name, __dirname, { root: base });
}

// The launcher routing table: gate phase -> the directory its launcher ran in (`null` = the
// repository root). Every directory is built at RUNTIME from the repository root (whose own tree is
// probed when a root is supplied) and NOT from a frozen literal name: the export
// moves the old installer dir to `packages/installer/` and `shared/` to `packages/shared/`, so a
// frozen literal attributed the rows of a create-memda-unit failure to `create-memda/` -- a directory
// neither tree carries -- and the repair request named files that do not exist.
// The repo-root base is what makes the export's own literal pass map each segment canonically,
// exactly as it maps the two project directories above; the layout table (tools/lib-repo-layout.js) is
// still NOT imported here, for the packed-payload reason on LAYOUT_DIRS. `ctm-relay/` is carried by
// neither destination, so its entry keeps the tools spelling, on purpose; the `installer` and
// `relay-plugin` phases are pruned from the export's gate, so
// their entries never resolve there.
function buildTables(repoRoot) {
  const base = repoRoot === null ? LAYOUT_ROOT : repoRoot;
  const ctmAbs = repoRoot === null ? path.resolve(__dirname, '..', '..') : resolveCtmDir(__dirname, { root: base });
  const agentAbs = resolveAgentDir(__dirname, { root: base });
  const LAYOUT_DIRS = Object.freeze({ ctm: relFrom(base, ctmAbs), 'memda': relFrom(base, agentAbs) });
  const LABEL_PROJECTS = Object.freeze({ 'test-suite': LAYOUT_DIRS.ctm, 'run-hermetic': LAYOUT_DIRS['memda'] });
  const PROJECT_DIRS = Object.freeze([LAYOUT_DIRS.ctm, LAYOUT_DIRS['memda']]);
  const LAUNCHER_ROOT = null;
  const PHASE_LAUNCHER_DIRS = Object.freeze({
    // The ctm project's own runner (its rows carry the `test-suite` label).
    'ctm-unit': LAYOUT_DIRS.ctm,
    'ctm-changed': LAYOUT_DIRS.ctm,
    'ctm-full': LAYOUT_DIRS.ctm,
    'ctm-selected': LAYOUT_DIRS.ctm,
    // The agent project's own runner — the ONE phase set the `run-hermetic` label is right for.
    'memda-unit': LAYOUT_DIRS['memda'],
    'memda-changed': LAYOUT_DIRS['memda'],
    'memda-full': LAYOUT_DIRS['memda'],
    'memda-selected': LAYOUT_DIRS['memda'],
    // The plain-node launcher, `cd`ed into the project the phase names.
    'create-memda-unit': relFrom(base, launcherDirAbs(OLD_INSTALLER_DIR_NAME, base)),
    shared: relFrom(base, launcherDirAbs('shared', base)),
    'ctm-relay-selected': relFrom(base, launcherDirAbs('ctm-relay', base)),
    'installer-selected': relFrom(base, launcherDirAbs('installer', base)),
    'relay-plugin-selected': relFrom(base, launcherDirAbs('plugins/relay', base)),
    // …and the same launcher at the repository root: these rows are already repo-relative.
    'root-selected': LAUNCHER_ROOT,
    'root-full': LAUNCHER_ROOT,
    'test-substrate': LAUNCHER_ROOT,
    'release-contracts': LAUNCHER_ROOT,
    'shared-storage-selected': LAUNCHER_ROOT,
    'create-memda-selected': LAUNCHER_ROOT,
  });
  // The phases whose rows are ALREADY repo-relative: their launcher ran at the repository root.
  const ROOT_PHASES = new Set(Object.keys(PHASE_LAUNCHER_DIRS).filter((name) => PHASE_LAUNCHER_DIRS[name] === LAUNCHER_ROOT));
  // The launcher phases whose rows are relative to their OWN project directory — never the label's
  // project, never the repository root. A VIEW over the table above (so a phase added there lands here
  // automatically and the two can never drift), kept by name for the callers that re-base a row.
  const OWN_DIR_PHASES = Object.freeze(Object.fromEntries(
    Object.entries(PHASE_LAUNCHER_DIRS)
      .filter(([, dir]) => dir !== LAUNCHER_ROOT && dir !== LAYOUT_DIRS.ctm && dir !== LAYOUT_DIRS['memda']),
  ));
  return { LAYOUT_DIRS, LABEL_PROJECTS, PROJECT_DIRS, PHASE_LAUNCHER_DIRS, ROOT_PHASES, OWN_DIR_PHASES };
}

// THIS file's own tree (the pre-existing derivation), used whenever a caller names no root.
const DEFAULT_TABLES = buildTables(null);

// One table per repository root, so a caller checking a repository other than its own pays the probe
// once. A root whose tree carries no recognizable layout keeps the default (own-tree) table rather
// than failing the parse outright.
const _tablesCache = new Map();
function tablesFor(root) {
  if (root === undefined || root === null) return DEFAULT_TABLES;
  const key = path.resolve(root);
  const memo = _tablesCache.get(key);
  if (memo !== undefined) return memo;
  let tables;
  try {
    tables = buildTables(key);
  } catch {
    tables = DEFAULT_TABLES; // expected: this root carries none of the layout directories — keep the own-tree answer
  }
  _tablesCache.set(key, tables);
  return tables;
}

// The pre-existing named exports, read straight off the default (own-tree) table, so an existing
// caller that resolves no root sees exactly the values it saw before.
const LAYOUT_DIRS = DEFAULT_TABLES.LAYOUT_DIRS;
const LABEL_PROJECTS = DEFAULT_TABLES.LABEL_PROJECTS;
const PROJECT_DIRS = DEFAULT_TABLES.PROJECT_DIRS;
const PHASE_LAUNCHER_DIRS = DEFAULT_TABLES.PHASE_LAUNCHER_DIRS;
const ROOT_PHASES = DEFAULT_TABLES.ROOT_PHASES;
const OWN_DIR_PHASES = DEFAULT_TABLES.OWN_DIR_PHASES;

// The project directory a row is relative to, or null when none may be added. The PHASE names the
// launcher; PHASE_LAUNCHER_DIRS names where it ran. A phase the table does not know falls back to the
// runner LABEL's project (the agent project's own rows, and any phase a future gate adds under a
// project runner), and a label this file has no directory for stays unprefixed rather than guessed at.
// `opts.root` selects the VERIFIED repository's table (see buildTables); omit it for this file's tree.
function projectDirFor(label, phase, opts = {}) {
  const tables = tablesFor(opts && opts.root);
  if (phase !== null && Object.prototype.hasOwnProperty.call(tables.PHASE_LAUNCHER_DIRS, phase)) return tables.PHASE_LAUNCHER_DIRS[phase];
  return tables.LABEL_PROJECTS[label] || null;
}

function normalizeTestPath(raw, label, phase = null, opts = {}) {
  const tables = tablesFor(opts && opts.root);
  let file = String(raw).trim().replace(/^["']+|["']+$/g, '').replace(/\\/g, '/');
  while (file.startsWith('./')) file = file.slice(2);
  const project = projectDirFor(label, phase, opts);
  if (project && file !== project && !file.startsWith(`${project}/`) && !tables.PROJECT_DIRS.some((dir) => file === dir || file.startsWith(`${dir}/`))) {
    file = `${project}/${file}`;
  }
  return file;
}

// `[lint-parallel] FAIL <cmd> (<N>ms)` — tools/lint-parallel.js:561 prints one line
// per lint script at COLUMN 0, so a quoted TAP relay of that text (which starts with `#`) can never
// mark the outer run broken. The `(<N>ms)` suffix is optional here and is NEVER part of `cmd`: the
// older, ms-less spelling is what the existing parser tests pin (`[lint-parallel] FAIL node x`).
const LINT_ROW = /^\[lint-parallel\]\s+(PASS|FAIL)\s+(.*?)(?:\s*\((\d+)ms\))?\s*$/;
// Every `[lint-parallel] …` line (the next script's verdict, the run summary) and every `[test-gate] …`
// line ends the output block of the lint that was running. A null command's block is otherwise
// unbounded, and a later test phase's `  - <file>.test.js:` rows are exactly the shape a violation row
// has, so "up to the next `[lint-parallel] ` line" is closed again at the gate's own
// annotator: without it a test failure after a lint phase would be read as that lint's violation.
const LINT_BLOCK_END = /^\[lint-parallel\]|^\[test-gate\]/;
// At most this many violation lines are kept per lint command.
const LINT_DETAIL_MAX = 200;

// Returns `{ tests, testPhases, lints, raw, sawBlock }`: `tests` are repo-root-relative (see above),
// `raw` the same files exactly as the log printed them (what the gate-once merge-delta shadow compares
// against its selection S — `merge-delta.failingFiles` is a wrapper over this parser so the runner's log
// format is read in ONE place), `sawBlock` whether any `FAILED (N file(s)):` block was present at all
// (no block = "cannot say", never "nothing failed"), `testPhases[i]` the gate phase in force for
// `tests[i]`, and `lints` the lint identities this log printed — one `{ phase, cmd, detail }` per lint
// command, de-duplicated across the repeated phase blocks an appended-attempt log carries (the
// failure identities; lib/landing/failure-identity.js is the only consumer of the last two).
function parseLogFailures(logText, opts = {}) {
  const tests = [];
  const testPhases = [];
  const lints = [];
  const lintByKey = new Map();
  const raw = [];
  const seen = new Set();
  const seenRaw = new Set();
  let sawBlock = false;
  let blockLabel = null;
  // How many `- <path>.test.js` rows the OPEN block has collected so far. A line that is neither a row
  // nor a FAILED_BLOCK_TERMINATOR is a continuation of the LAST row's (possibly multi-line) reason and is
  // skipped — but only once a row exists, so a block whose very first line is prose still closes there.
  let blockRows = 0;
  // The gate phase the current lines belong to, and whether this log is a gate transcript at all.
  // Only a real phase header sets `sawGatePhase`, and it is never cleared: a gate log is a sequence of
  // phases (tools/test-gate.sh), so once one is present every later header is held to the column-0 rule.
  let phase = null;
  let sawGatePhase = false;
  // The lint whose output block is open, and the identity it fills.
  let openLint = null;
  const collect = (rawFile, label) => {
    const printed = String(rawFile).trim();
    if (printed && !seenRaw.has(printed)) { seenRaw.add(printed); raw.push(printed); }
    const file = normalizeTestPath(rawFile, label, phase, opts);
    if (!file || seen.has(file)) return;
    seen.add(file);
    tests.push(file);
    testPhases.push(phase === null ? '' : phase);
  };
  for (const line of String(logText === undefined || logText === null ? '' : logText).split('\n')) {
    const lintRow = LINT_ROW.exec(line);
    if (lintRow) {
      openLint = null;
      if (lintRow[1] === 'FAIL') {
        const name = phase === null ? '' : phase;
        const cmd = lintRow[2].trim();
        const key = `${name}\u0000${cmd}`;
        let entry = lintByKey.get(key);
        if (!entry) {
          entry = { phase: name, cmd, detail: [] };
          lintByKey.set(key, entry);
          lints.push(entry);
        }
        openLint = entry;
      }
      continue;
    }
    if (openLint) {
      if (!LINT_BLOCK_END.test(line)) {
        const violation = /^\s*[-*]\s+(\S.*)$/.exec(line);
        const detail = violation ? violation[1].trim() : '';
        if (detail && openLint.detail.length < LINT_DETAIL_MAX && !openLint.detail.includes(detail)) {
          openLint.detail.push(detail);
        }
        continue;
      }
      openLint = null;
    }
    if (blockLabel !== null) {
      // A runner diagnostic bullet is not a failed file: skip it and keep the block open, so the rows
      // the runner printed after it are still collected (STUCK_CHILD_ROW).
      if (STUCK_CHILD_ROW.test(line)) continue;
      const row = FAILED_ROW.exec(line);
      if (row) {
        collect(row[1], blockLabel);
        blockRows += 1;
        continue;
      }
      // Not a row. Once at least one row has been collected, a line FAILED_BLOCK_TERMINATOR does not
      // name is that row's reason continuing (a flaky-recurrence reason is multi-line — see the
      // constant): skip it and keep the block open, so the rows the runner printed AFTER it are still
      // collected. A blank line, the next `[`-prefixed line, a gate phase header, or a TAP line ends it.
      if (blockRows > 0 && !FAILED_BLOCK_TERMINATOR.test(line)) continue;
      blockLabel = null;
      blockRows = 0;
    }
    // A nested test's TAP diagnostic (`# …`) is that test's transcript, never the gate's own verdict.
    if (TAP_COMMENT.test(line)) continue;
    const header = GATE_PHASE_HEADER.exec(line);
    if (header) {
      phase = header[1];
      sawGatePhase = true;
      continue;
    }
    const block = (sawGatePhase ? FAILED_BLOCK_TOP_LEVEL : FAILED_BLOCK_PLAIN).exec(line);
    if (block) {
      blockLabel = block[1];
      blockRows = 0;
      sawBlock = true;
      continue;
    }
    // Inside a real gate phase a single-file `[<label>] FAIL <file>` line must be at column 0 too: an
    // INDENTED relay of that same shape is a nested run's transcript, exactly like an indented FAILED
    // block. Runner output with no enclosing gate phase keeps the older, indented tolerance.
    const failed = (sawGatePhase ? FAIL_LINE_TOP_LEVEL : FAIL_LINE_PLAIN).exec(line);
    if (failed) collect(failed[2], failed[1]);
  }
  return { tests, testPhases, lints, raw, sawBlock, sawGatePhase };
}

// The contract every existing caller reads (bin/land.js, merge-delta.js, triage.js, batch-runner.js),
// unchanged, plus `lints`. `lint` is exactly `lints.length > 0` — the boolean is derived
// from the identities rather than from a second, looser test of the same lines.
function failedFilesFromLog(logText, opts = {}) {
  const parsed = parseLogFailures(logText, opts);
  return {
    tests: parsed.tests,
    lint: parsed.lints.length > 0,
    raw: parsed.raw,
    sawBlock: parsed.sawBlock,
    lints: parsed.lints,
  };
}

module.exports = {
  // The launcher routing table (phase -> the directory that launcher ran in, `null` = repo root) and
  // the two views callers name directly: the own-directory phases, and the repo-root phases.
  PHASE_LAUNCHER_DIRS,
  OWN_DIR_PHASES,
  ROOT_PHASES,
  // The two project directories this tree's own runner labels name, and the gate's own phase lists.
  LAYOUT_DIRS,
  // The per-root table builder: `layoutTablesFor(root)` returns the routing table for a VERIFIED
  // repository root (see buildTables) — how a caller re-bases a row against a tree other than this
  // file's own (the landing verifier). `null`/omitted = this file's tree.
  layoutTablesFor: tablesFor,
  // The gate log's lint-parallel row/block anchors, shared with triage.js#lintFailBlocks.
  LINT_ROW,
  LINT_BLOCK_END,
  projectDirFor,
  normalizeTestPath,
  // The parse WITH per-test phases and the lint identities, for
  // lib/landing/failure-identity.js — so the log format is still read in exactly one place. Every
  // entry takes `{ root }` to resolve rows against a VERIFIED repository (see buildTables).
  parseLogFailures,
  failedFilesFromLog,
};

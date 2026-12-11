'use strict';
// Failure
// IDENTITIES — every FAIL is reduced to a SET of identities before any eject, halve or land decision
// and every identity is checked against the base (`triage.js`). PURE: one log in, one set
// out — no repository state, no clock, no process. The one thing resolved from the tree is the
// phase -> project directory table below, once at load.
//
// The damage this closes: one batch ran many rounds on a `public/index.html` over its line-count
// freeze. The parser kept only `lint=true` (train.js `LINT_FAIL`) and triage skipped lints
// entirely ("lint failures are not rerun on base"), so a main-red lint line was re-halved forever and
// nothing ever named it. An identity names it; `readable: false` says so when nothing can be named.
//
// A log is the concatenation of the gate's own sections, in order (tools/test-gate.sh:1414/1544/1618
// print `[test-gate] >>> <phase>` then that phase's transcript verbatim), and a job's log repeats whole
// phase blocks once per appended attempt — `identitiesFromLog` de-duplicates by `identityKey`.

const path = require('node:path');

const train = require('./train');
// The reader for a WORKSPACE repo's
// verifier log — npm `--workspaces` output with no `[test-gate] >>> <phase>` header, which
// `train.parseLogFailures` above reads none of. Consulted ONLY when the text carries no test-gate
// marker, so every gate transcript keeps exactly today's identities.
const { workspaceNodeTestIdentities } = require('./workspace-test-identity');
// The one resolver for the directory the OSS export moves (packages/agent/ -> packages/agent/) — the same
// module every other `<repo>/<agent>/...` site uses, so this file carries no project name either.
const { resolveAgentDir } = require('@memda/shared/repo-root');

// The gate phase a lint identity belongs to, mapped to the project directory its command runs in,
// RELATIVE TO THE TREE ROOT. The directory is DERIVED, never spelled: in the OSS export the gate's own
// `ctm-lint` phase runs in `packages/ctm/` (not `packages/ctm/`) and `memda-lint` in
// `packages/agent/` (not `packages/agent/`), so a literal name would send triage.js's base rerun — `cd
// <base worktree>/<PHASE_PROJECT[phase]> && <cmd>` — into a directory that tree does not have.
//   * `ctm-lint` is the CTM project (`npm run lint` in tools/test-gate.sh;
//     `packages/ctm` in the export). The export moves the project, not its depth, so `__dirname`'s own
//     grandparent is the project dir in both layouts — lib/landing/runtime-pin.js's idiom.
//   * `memda-lint` is the agent project, its memda twin phase, through packages/shared/repo-root.js's single
//     probe (`memda` / `packages/agent`).
//   * `oss-lint` is the ROOT lint chain (`cd '$ROOT' && npm run lint:oss`), i.e. the tree root itself.
//   * `oss-isolation-lint` is the export isolation ratchet (`routes --check
//     --ratchet ... --repo '$ROOT'`; tools/test-gate.sh:2731/2733) — also rooted at the tree root, so its
//     project directory is `.`. Before this key existed a FAIL under that phase
//     degraded to a `phase` identity, which cannot be re-run on base; the name is the gate's own (the
//     phase is NOT renamed).
// A lint FAIL under any OTHER phase is never guessed at: it becomes a `phase` identity instead.
const LAYOUT_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const relDir = (absolute) => path.relative(LAYOUT_ROOT, absolute).split(path.sep).join('/');
const PHASE_PROJECT = Object.freeze({
  'ctm-lint': relDir(path.resolve(__dirname, '..', '..')),
  'memda-lint': relDir(resolveAgentDir(__dirname, { root: LAYOUT_ROOT })),
  'oss-lint': '.',
  // The phase the gate passes for the export isolation ratchet; the command runs
  // at the tree root, so the project directory is `.` exactly as for the root lint chain.
  'oss-isolation-lint': '.',
});

// `[test-gate] failing: phase=<name> rc=<n> at=<iso>` — the phase that failed, printed near the top of
// the run (tools/test-gate.sh:591 writes it through tools/gate-run-record.js). It is the FIRST source of a
// `phase` identity, not the only one: it names only the FIRST failing phase, so a non-fail-fast run
// that fails several phases needs the per-phase verdict row below as well (see FAIL_PHASE_ROW).
const FAILING_PHASE = /^\[test-gate\]\s+failing:\s+phase=(\S+)/;

// The gate's per-phase verdict row: `[test-gate] FAIL  <name> (exit N, <wall> wall, ...)`. Since the
// verifier runs without --fail-fast (lib/landing/verifier-fail-fast.js, default off since) a
// run can fail SEVERAL phases while `failing: phase=` names only the first. verify-main-0000
// failed export-layout AND test-substrate and recorded only export-layout. This row names every failed
// phase; it adds a `phase` identity only for a phase nothing else (no test, no lint, no failing: line)
// already names, so a phase whose tests or lints are identified keeps exactly today's identities.
const FAIL_PHASE_ROW = /^\[test-gate\]\s+FAIL\s+([\w-]+)\s+\(exit\b/;

// red-0000: the gate's per-phase INCONCLUSIVE row, verbatim from tools/lib-test-gate-summary.sh:492/
// 494 — `[test-gate] INCONCLUSIVE  <name> (test verdict UNKNOWN: producer result missing or dependent
// phase not run, …)` (rc 3 with no test verdict) or `(no test failed: admission expired, infrastructure
// failed, or run budget exhausted, …)` (rc 3 with a verdict). A phase that is INCONCLUSIVE never FAILED:
// NOTHING inside it is a red, so it mints no FAILURE identity and never enters `identities` — the fence
// decision, the responder and `tools/gate-base-red.js` keep behaviour byte for byte. It is reported BESIDE
// the failures as `inconclusivePhases` so a probe/tip-rerun can refuse to advance `validated` past a
// phase of the run nobody measured (verify-main-0000, ended
// `FAIL (root-selected ctm-selected; inconclusive: node-evidence-planned node-evidence-final
// ctm-render-edited)`).
const INCONCLUSIVE_PHASE_ROW = /^\[test-gate\]\s+INCONCLUSIVE\s+([\w-]+)\s+\(/;

// `detail` holds at most this many violation lines per lint command — enough for the base subset test
// and far below a log's size.
const DETAIL_MAX = 200;

// The runner has ALREADY decided whether a FAIL was a ceiling kill (the host, not the code) and
// printed the decision in the row's own reason text. Two literal forms, both read from
// tools/test-runner-adapter.js, and never conflated (the deciding run hit the ceiling-kill
// form, not the starvation one):
//   * the file's 300 s budget — adapter.js:913
//     "  - tests/x.test.js: killed after 300000ms (possible synchronous spin)"
//   * a whole attempt's ceiling — adapter.js:548's normalizeFailureText
//     "killed after Nms (timeout)" / "killed after Nms (post-test-stall)"
// This is the run's OWN bytes: never a timing heuristic, never wall-clock ("Never infer it
// from wall time").
const CEILING_KILL_RE = /killed after \d+ms \((?:timeout|possible synchronous spin|post-test-stall)\)/;

// The runner's starvation attribution, verbatim from tools/test-runner-adapter.js:868-874 — printed ONLY
// when the host itself was out of cores (`host idle <cores> at the kill`), which is why it is host
// evidence and not a second, weaker ceiling test:
//   "[<label>] STARVED (passed on isolated rerun after host idle): <file> :: <test> (got 12.3s of 300.0s, host idle 0.4 cores at the kill)"
const STARVED_ROW_RE = /^\[[^\]]+\] STARVED \(passed on isolated rerun after host idle\): (\S+) ::/;
//   "[<label>] starved <N>"  — the per-run summary count the same loop prints.
const STARVED_COUNT_RE = /^\[[^\]]+\]\s+starved\s+(\d+)\s*$/;
// The host-load sample the gate prints on its own phase line (tools/test-gate.sh's `[test-gate] FAIL
// <phase> (exit …, idle@start 6.1, foreign-test-procs 21)`), or the `host idle <cores>` tail of a
// STARVED row — the human-readable evidence behind an attribution, for the operator, never an input
// to the decision (`fenceDecision` reads `loadAttributed`, a boolean derived from the two forms above).
const HOST_LOAD_RE = /idle@start\s+[\d.]|host idle\s+[\d.]+\s+cores/;

// The FAIL row's own reason text, exactly as the runner wrote it:
//   "  - <row path>.test.js: <reason>"      (tools/test-runner-adapter.js:900/905)
// A row's path is relative to the RUNNER's cwd; the key `identitiesFromLog` hands out is the
// repo-root-relative path train.js normalized it to (its label/phase rule prefixes a project
// directory). So a row matches an identity when the key IS the row's path or ENDS WITH `/<row path>`
// — train.js's own prefix rule read in the other direction. The reason itself is never re-derived: it
// is the bytes after the colon, verbatim. A `#`-prefixed line is a nested test's TAP relay, never the
// gate's own row (train.js's TAP_COMMENT rule), and is skipped here too.
const FAILED_ROW_REASON = /^\s*[-*]\s+(\S+\.test\.js):[ \t]+(\S.*)$/;
const TAP_COMMENT_LINE = /^\s*#/;

/**
 * The load evidence ONE run's own bytes carry. Pure, total, never throws: an absent marker is
 * `null`, which is "no attribution", NOT "not starved" — the distinction the reader fails closed on.
 *
 * @param {string} logText
 * @returns {{starved: Set<string>, starvedCount: number|null, hostLine: string|null}}
 *   `starved`    — the files the RUNNER attributed to host starvation, as its rows printed them;
 *   `starvedCount` — the `[<label>] starved N` summary count, or `null` when the runner printed none;
 *   `hostLine`   — the first raw line carrying the runner's host-load sample (`idle@start`/`host idle`),
 *                  or `null`.
 */
function loadEvidenceFromLog(logText) {
  const starved = new Set();
  let starvedCount = null;
  let hostLine = null;
  const text = String(logText === undefined || logText === null ? '' : logText);
  for (const line of text.split('\n')) {
    if (HOST_LOAD_RE.test(line) && hostLine === null) hostLine = line;
    if (TAP_COMMENT_LINE.test(line)) continue;
    const row = STARVED_ROW_RE.exec(line);
    if (row) {
      starved.add(row[1]);
      if (hostLine === null) hostLine = line;
      continue;
    }
    const count = STARVED_COUNT_RE.exec(line);
    if (count && starvedCount === null) starvedCount = Number(count[1]);
  }
  return { starved, starvedCount, hostLine };
}

// Every `- <row path>.test.js: <reason>` row in log order, first spelling wins (a log repeats whole
// phase blocks once per appended attempt, and the FIRST row is the one the run stands on).
function testReasonsFromLog(logText) {
  const reasons = new Map();
  const text = String(logText === undefined || logText === null ? '' : logText);
  for (const line of text.split('\n')) {
    if (TAP_COMMENT_LINE.test(line)) continue;
    const row = FAILED_ROW_REASON.exec(line);
    if (row && !reasons.has(row[1])) reasons.set(row[1], row[2]);
  }
  return reasons;
}

// The row path for `file`: the key itself, or the printed tail the key was built from. Pure.
function rowValueFor(map, file) {
  if (map.has(file)) return map.get(file);
  for (const [raw, value] of map) {
    if (file.endsWith(`/${raw}`)) return value;
  }
  return undefined;
}

function isStarved(starved, file) {
  if (starved.has(file)) return true;
  for (const raw of starved) if (file.endsWith(`/${raw}`)) return true;
  return false;
}

// The RUN-LEVEL starvation signal, and the reason it is an INPUT and not a pattern.
//
// The per-file `starved` set above can only ever be filled by the RUNNER's own rows: `STARVED_ROW_RE`
// is printed when a file passed on an isolated rerun after the host went idle, so the run has already
// re-run it. A box that ran out of EPHEMERAL PORTS during the gate leaves no such row — and it cannot
// be recognised from the failure text either: `man 7 ip` BUGS says exhaustion "differs across the
// various system calls (connect(2), bind(2), listen(2), sendto(2))", so EADDRNOTAVAIL, EADDRINUSE and
// ECONNREFUSED are all equally valid spellings of the same environment fault and `CEILING_KILL_RE`
// (a KILL MESSAGE) matches none of them. Classifying by message is therefore impossible by
// construction, which is exactly why this MEASURES instead: `port-census.js` reads the box's ephemeral
// headroom before the gate and the caller hands the verdict here.
//
// One flag covers EVERY red the run named: under port starvation no red is evidence about the code, so
// each identity is `loadAttributed` and `fenceDecision` answers `hold_load` (never `code_red`) — the
// whole point. `null`/absent is "no census was taken", the same "not measured is not a claim"
// rule the rest of this module follows.
function runStarved(portStarved) {
  return portStarved === true;
}

/**
 * The violation rows a lint prints, read from the repo's own convention
 * (tools/file-size-lint.js:828, tools/silent-catch-lint.js:642: `  - <violation>`): an indented dash or
 * bullet row, and nothing else. The prose a lint prints around them ("A ceiling moves only in an
 * isolated ratchet commit ...") is never a violation, so two runs' sets compare line for line. Pure.
 * @param {string} text
 * @returns {string[]}
 */
function violationLines(text) {
  const rows = [];
  for (const line of String(text === undefined || text === null ? '' : text).split('\n')) {
    const row = /^\s*[-*]\s+(\S.*)$/.exec(line);
    if (row) rows.push(row[1].trim());
  }
  return rows;
}

// The COLUMN-0 finding shape a good many phase lints print instead of the indented bullet above:
// `<path>:<line>: <message>` (tools/lint-model-facts.js, tools/lint-model-roles.js,
// tools/landing-derived-paths.js, the export tool, tools/generate-doc-index.js). It is a SEPARATE,
// OPT-IN reader — `violationLines` is left byte-for-byte unchanged because tools/gate-base-red.js and the
// landing queue's own classification read it, and widening it would move their verdicts.
//
//   * `<path>` is ONE non-whitespace token (`\S+`) that carries a `/` or a file extension, so the
//     runner's own `(node:123) ExperimentalWarning: ...` banner — whose separator token is `(node`,
//     with neither — and a `[lint-parallel] FAIL <cmd> (Nms)` row (no `:<digits>: ` at all) are never
//     read as a finding;
//   * `<line>` is digits;
//   * `<message>` is non-empty and starts non-blank.
const PATH_LINE_ROW = /^(\S+):(\d+): (\S.*)$/;
// A path token's own shape: a `/`, or a `.ext` tail. Neither `(node` nor `[lint-parallel]` passes.
const PATH_LIKE = /\/|\.[A-Za-z0-9]+$/;

/**
 * The violation rows a lint prints when it uses the COLUMN-0 `<path>:<line>: <message>` convention
 * instead of (or beside) the repo's indented `  - <violation>` one: every row `violationLines` already
 * returns, PLUS every column-0 row whose path/line/message match the shape above, in document order.
 * Two runs' sets then compare line for line exactly as `violationLines`' do (this is what
 * tools/lint-parallel.js's incremental differential reads for a config that opts in with
 * `"violationFormat": "path-line"`). Pure: one string in, one array out; no fs, no clock, no process.
 * @param {string} text
 * @returns {string[]}
 */
function pathLineViolationLines(text) {
  const rows = [];
  for (const line of String(text === undefined || text === null ? '' : text).split('\n')) {
    const bullet = /^\s*[-*]\s+(\S.*)$/.exec(line);
    if (bullet) { rows.push(bullet[1].trim()); continue; }
    const row = PATH_LINE_ROW.exec(line);
    if (row && PATH_LIKE.test(row[1])) rows.push(row[0].trim());
  }
  return rows;
}

/**
 * Stable sort key: identities compare by `${kind}\0${phase}\0${key}`. Pure.
 * @param {{kind: string, phase: string, key: string}} identity
 * @returns {string}
 */
function identityKey(identity) {
  const kind = (identity && identity.kind) || '';
  const phase = (identity && identity.phase) || '';
  const key = (identity && identity.key) || '';
  return `${kind}\u0000${phase}\u0000${key}`;
}

// The three kinds `identitiesFromLog` mints (`test`/`lint`/`phase`), and the ONLY ones a persisted key
// can name. A parsed identity whose kind is not here is not an identity this module ever wrote.
const IDENTITY_KINDS = Object.freeze(['test', 'lint', 'phase']);

/**
 * The exact inverse of `identityKey`: one persisted key back to the identity object it was minted from
 * . The key is
 * `${kind}\u0000${phase}\u0000${key}` — a NUL-separated triple, and the MIDDLE field is empty for every
 * `test` identity (`kind: 'test', phase: ''`), so the split must preserve empty fields (`filter(Boolean)`
 * or a regex that skips an empty group would silently turn `test\0\0<file>` into a two-field string and
 * drop every test identity the fence is holding on).
 *
 * `null` for anything that is not one of those triples: a non-string, a string whose NUL count is not
 * exactly two, or a kind this module never wrote (an unknown spelling is never guessed at — the probe
 * then simply has no identities to replay, and the full gate decides, which is the safe fallback).
 * Pure: no repository, no clock, no process.
 *
 * @param {string} key
 * @returns {{kind: string, phase: string, key: string}|null}
 */
function parseIdentityKey(key) {
  if (typeof key !== 'string') return null;
  const parts = key.split('\u0000');
  if (parts.length !== 3) return null;
  const [kind, phase, field] = parts;
  if (!IDENTITY_KINDS.includes(kind)) return null;
  return { kind, phase, key: field };
}

/**
 * incident (verify-main-0000) — the files a run's gate transcript reported as QUARANTINED,
 * read from the `export-layout` phase's own excuse line:
 *
 *   export-layout: quarantined: <tools-file> :: (file) (<ledger>); not counted as a failure
 *
 * A file the run itself excused is NOT a failure the run named: it must never become a failing unit
 * (`triage.js`) nor a fence hold identity (`holdKeysFor`). The prefix (`<phase>: `) is matched loosely —
 * `export-layout` is today's only producer, but the shape is the phase's, not the phase's NAME — and a
 * TAP relay (`# …`, a nested test's own stdout) is skipped exactly as `train-log-parser.js` skips one.
 * Deduplicated, log order. Pure: no repository, no clock, no process.
 * @param {string} logText
 * @returns {string[]}
 */
const QUARANTINE_ROW = /^(?:[A-Za-z][\w-]*:\s+)?quarantined:\s+(\S+)\s+::\s.*;\s*not counted as a failure\s*$/;
function quarantinedFilesFromLog(logText) {
  const files = [];
  for (const line of String(logText === undefined || logText === null ? '' : logText).split('\n')) {
    if (TAP_COMMENT_LINE.test(line)) continue;
    const row = QUARANTINE_ROW.exec(line);
    if (row && !files.includes(row[1])) files.push(row[1]);
  }
  return files;
}

// Does identity `key` name the file `file`? A `test` identity's third field IS its repo/project-relative
// path, and a phase reader may spell the same file with or without its project directory
// (`normalizeTestPath`'s prefix rule), so the match is exact OR a `<file>`/`<key>` tail. Pure.
function identityNamesFile(key, file) {
  const parsed = parseIdentityKey(key);
  if (!parsed || parsed.kind !== 'test' || !parsed.key) return false;
  const a = String(parsed.key).replace(/\\/g, '/');
  const b = String(file).replace(/\\/g, '/');
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

/**
 * red-0000 — the identity KEY list a HOLD publishes as `holdIdentities`. It is the reason's own
 * narrow list — `merge-first.js`'s classified rule: the CLASSIFIED new identities for `new_failure`,
 * the load-attributed subset for `load_attributed`, the run's whole list otherwise — UNIONED with every
 * `phase` identity the run itself named. A phase identity is a FAILED phase that named no test/lint file
 * (`[test-gate] failing: phase=…` / the per-phase FAIL row), and before this the `load_attributed` branch
 * dropped it from the published hold: verify-main-0000 held `phase\0ctm-selected` (a real exit-126
 * failure) in `identities` but not in `holdIdentities`, which is the list every reader of the fence state
 * (the probe's own set, `land status`, the base-red planner, the release guard) sees. Pure. Accepts the two
 * shapes the call site holds: identity OBJECTS (`introduced`) and canonical KEY strings (`identities`,
 * `loadAttributed`); a phase identity is added once, in the run's own order.
 *
 * `quarantined` (incident, additive): the files this run's gate transcript itself excused
 * (`quarantinedFilesFromLog`). A `test` identity naming one is dropped — a file the run already quarantined
 * is not a hold THIS run's fence should pin (its whole-file `(file)` row covers every case of that file).
 * A `lint`/`phase` identity is untouched: only a file row can be excused, and a phase is never excused
 * wholesale.
 * @param {{reason?: string|null, identities?: string[], introduced?: Array<object>|null, loadAttributed?: string[], quarantined?: string[]}} o
 * @returns {string[]}
 */
function holdKeysFor({ reason = null, identities = [], introduced = null, loadAttributed = [], quarantined = [] } = {}) {
  const excused = (Array.isArray(quarantined) ? quarantined : []).filter(Boolean);
  const base = reason === 'new_failure' && Array.isArray(introduced) ? introduced : (reason === 'load_attributed' ? loadAttributed : identities);
  const keys = [];
  const seen = new Set();
  const add = (entry) => {
    if (!entry) return;
    const key = typeof entry === 'string' ? entry : identityKey(entry);
    if (!key || seen.has(key)) return;
    if (excused.some((file) => identityNamesFile(key, file))) return;
    seen.add(key);
    keys.push(key);
  };
  for (const entry of (Array.isArray(base) ? base : [])) add(entry);
  for (const entry of (Array.isArray(identities) ? identities : [])) {
    const identity = typeof entry === 'string' ? parseIdentityKey(entry) : entry;
    if (identity && identity.kind === 'phase') add(entry);
  }
  return keys;
}

/**
 * red-0000 — the phases THIS run's gate transcript reported INCONCLUSIVE, read from its own
 * `[test-gate] INCONCLUSIVE  <name> (…)` summary rows (see `INCONCLUSIVE_PHASE_ROW`). They are NOT
 * failures: a phase that never reached a verdict names no red, so it mints no failure identity and stays
 * out of `identities` — every failure consumer (the fence decision, the responder, `tools/gate-base-red.js`)
 * is byte-for-byte unchanged. They are reported BESIDE the failures so a probe/tip-rerun can refuse to
 * advance `validated` past a phase of the run nobody measured (verify-main-0000).
 * A phase already named by a failure identity is skipped — a phase cannot be both — and it is exported
 * standalone so a caller that already holds the parsed list can read it without re-parsing the log with
 * `identitiesFromLog` (the source pin in `tests-integration/landing-phase-attribution.test.js` requires
 * merge-first.js to keep the inline `attributePhaseIdentities(failureIdentity.identitiesFromLog(…)` call).
 * Pure: no repository, no clock, no process.
 * @param {string} logText
 * @param {Array<{kind: string, phase: string}>} [failureIdentities] the run's own failure identities
 * @returns {Array<{kind: string, phase: string, key: string, inconclusive: boolean}>}
 */
function inconclusivePhasesFromLog(logText, failureIdentities = []) {
  const failed = new Set();
  for (const identity of (Array.isArray(failureIdentities) ? failureIdentities : [])) {
    if (identity && identity.kind === 'phase' && identity.phase) failed.add(String(identity.phase));
  }
  const out = [];
  const seen = new Set();
  for (const line of String(logText === undefined || logText === null ? '' : logText).split('\n')) {
    const row = INCONCLUSIVE_PHASE_ROW.exec(line);
    if (!row || failed.has(row[1]) || seen.has(row[1])) continue;
    seen.add(row[1]);
    out.push({ kind: 'phase', phase: row[1], key: row[1], project: null, detail: [], reason: null, loadAttributed: false, inconclusive: true });
  }
  return out;
}

/**
 * Reduce one gate log to the set of failure identities it names.
 *
 *   test  — a file `train.failedFilesFromLog` named (the parser is re-used, never re-implemented);
 *   lint  — a `[lint-parallel] FAIL <cmd>` row under a phase in PHASE_PROJECT;
 *   phase — the `failing: phase=` line, for a failure that names no test and no lint (export-layout),
 *           and for a lint row under a phase this module does not know (never guessed at). Since the
 *           verifier runs without --fail-fast that line names only the FIRST failing phase, so the
 *           gate's per-phase verdict row (`[test-gate] FAIL  <name> (exit N, …)`, FAIL_PHASE_ROW)
 *           contributes a phase identity too — for every failed phase no test, no lint and no
 *           `failing:` line already names.
 *
 * Identities come back in log order with duplicates dropped by `identityKey`. Two
 * ADDITIVE fields to every identity: `reason` — the row's text after `- <file>: `, verbatim, or `null`
 * for a lint/phase identity — and `loadAttributed`, true only when this run's own bytes attribute the
 * failure to host exhaustion (the ceiling-kill reason form, or the runner's own starvation row for the
 * file). `identityKey()` reads none of them, so every key already persisted is byte-identical.
 * `readable` is false ONLY
 * when the log names no failing phase, no test and no lint: that is INCONCLUSIVE, and it is never
 * a reason to halve blind. `sawGatePhase` (an extra field, additive) says whether the text carried at
 * least one `[test-gate] >>> <phase>` header at all — train.js's own "is this a gate transcript" flag —
 * so a caller can tell a gate transcript that names nothing from a file that is not a gate transcript
 * (an empty file, a fixture, a partial artifact). This is about the former; the latter is not evidence
 * about the identity set either way.
 *
 * @param {string} logText
 * @param {{portStarved?: boolean, root?: string}} [opts] `portStarved` is the
 *   run-level census verdict from `port-census.js` (`runPortPreflight`'s `job.portStarved`). `true`
 *   makes EVERY identity `loadAttributed` — under ephemeral-port starvation no red is evidence about
 *   the code. Absent/false keeps the original behaviour byte for byte. `root` (the landing-verifier
 *   defect) is the VERIFIED repository root a `test` identity's path is spelled against — it is
 *   forwarded to `train.parseLogFailures`, so a run that verified a checkout other than this code's
 *   own tree names `<ctm dir>/...` (tools) or `packages/ctm/...` (export) instead of the
 *   running tree's spelling. Omit it for this file's own tree (byte-for-byte the old behaviour).
 * @returns {{ identities: Array<{kind: string, phase: string, key: string, project: string|null, detail: string[], reason: string|null, loadAttributed: boolean}>, readable: boolean, sawGatePhase: boolean, inconclusivePhases: Array<{kind: string, phase: string, key: string, inconclusive: boolean}> }}
 *   `inconclusivePhases` (additive) is the phases the gate reported INCONCLUSIVE — NOT
 *   failures, so never in `identities`; a probe/tip-rerun reads them to hold rather than advance past a
 *   phase of the run nobody measured.
 */
function identitiesFromLog(logText, opts = {}) {
  // The VERIFIED repository root (opts.root) reaches the parser so a `test` identity's `key` — the path
  // every downstream unit/ledger row carries — is spelled against the tree this run VERIFIED, not the
  // tree this code lives in (landing-verifier defect: primary CTM runs from the export, verifies tools).
  const parsed = train.parseLogFailures(logText, { root: opts && opts.root });
  // The run's OWN load attribution, read from the same bytes and carried on the
  // identity. Recomputing it per call is what keeps this function pure (no clock, no process, no state).
  const { starved } = loadEvidenceFromLog(logText);
  // The preflight census's verdict for THIS run (measured before the gate, never parsed
  // from the message — see `runStarved`). False unless the caller measured it.
  const portStarved = runStarved(opts && opts.portStarved);
  const reasons = testReasonsFromLog(logText);
  const identities = [];
  const seen = new Set();
  const push = (identity) => {
    const key = identityKey(identity);
    if (seen.has(key)) return;
    seen.add(key);
    identities.push(identity);
  };
  parsed.tests.forEach((file, index) => {
    const reason = rowValueFor(reasons, file);
    push({
      kind: 'test',
      phase: parsed.testPhases[index] || '',
      key: file,
      project: null,
      detail: [],
      reason: reason === undefined ? null : reason,
      // True ONLY when the run's own bytes say so — the ceiling-kill reason form, or the runner's
      // starvation row for THIS file. Never inferred from wall time; the two forms stay separate facts.
      // The run-level census verdict is OR'd in below, for every identity alike.
      loadAttributed: Boolean(reason && CEILING_KILL_RE.test(reason)) || isStarved(starved, file),
    });
  });
  for (const lint of parsed.lints) {
    const project = PHASE_PROJECT[lint.phase];
    if (project === undefined) {
      // A lint under a phase this module has no project for: the PHASE is the identity (never a guess
      // at a directory the command would then be run in).
      // With no phase header at all, the command is the only name the failure has.
      push({ kind: 'phase', phase: lint.phase, key: lint.phase || lint.cmd, project: null, detail: [], reason: null, loadAttributed: false });
      continue;
    }
    push({ kind: 'lint', phase: lint.phase, key: lint.cmd, project, detail: lint.detail.slice(), reason: null, loadAttributed: false });
  }
  for (const line of String(logText === undefined || logText === null ? '' : logText).split('\n')) {
    const failing = FAILING_PHASE.exec(line);
    if (failing) push({ kind: 'phase', phase: failing[1], key: failing[1], project: null, detail: [], reason: null, loadAttributed: false });
  }
  // Second pass: the gate's per-phase verdict row names EVERY failed phase, and `failing: phase=` above
  // names only the first (the verifier no longer runs --fail-fast). A phase already named by a test, a
  // lint, or that line keeps exactly its existing identities — this only fills a gap nothing else named.
  for (const line of String(logText === undefined || logText === null ? '' : logText).split('\n')) {
    const row = FAIL_PHASE_ROW.exec(line);
    if (!row) continue;
    if (identities.some((identity) => identity.phase === row[1])) continue;
    // `fromVerdictRow` (additive, read by nothing that keys an identity): the verdict row PROVES the
    // phase failed, it never ATTRIBUTES the failure. A reader asking "did this phase's own output name
    // what failed?" must ignore these — otherwise the row would cover for a phase whose transcript
    // yielded no identity at all, which is exactly the fail-open the uncovered-phase rule closes (tools/gate-base-red.js
    // `uncoveredFailPhases`). Every other field, and the key, are unchanged.
    push({ kind: 'phase', phase: row[1], key: row[1], project: null, detail: [], reason: null, loadAttributed: false, fromVerdictRow: true });
  }
  // A WORKSPACE repo's verifier log has
  // no `[test-gate] >>> <phase>` header, and none of the shapes above read it — so `identities` was
  // empty and `readable` false for a whole run that really did name failing files (and crashed
  // workspaces). When there is no gate phase at all, name what the npm `--workspaces` run said: one
  // `test` identity per failing file, or the crashed workspace itself. Gated on `sawGatePhase`, so a
  // gate transcript's identities are byte for byte what they were; a log that carries BOTH a
  // gate phase and workspace noise keeps the gate parser's answer and never a second, conflicting one.
  if (!parsed.sawGatePhase) {
    for (const identity of workspaceNodeTestIdentities(logText)) push(identity);
  }
  // The run-level census verdict covers EVERY identity, whatever its kind — under
  // ephemeral-port starvation no red in the run is evidence about the code, and a `phase`/lint identity
  // is exactly as unreadable then as a test row is. Applied once, here, so no push site can be missed.
  if (portStarved) for (const identity of identities) identity.loadAttributed = true;
  // red-0000: the phases the gate itself reported INCONCLUSIVE, in the summary's own order. They
  // are NOT failures and live in their own list (see INCONCLUSIVE_PHASE_ROW) so nothing that reads
  // `identities` — the fence decision, `failure-attribution.js`, the responder, `tools/gate-base-red.js` —
  // changes behaviour; a phase already named by a FAIL identity is skipped (a phase cannot be both).
  const inconclusivePhases = inconclusivePhasesFromLog(logText, identities);
  return { identities, readable: identities.length > 0, sawGatePhase: parsed.sawGatePhase, inconclusivePhases };
}

module.exports = {
  PHASE_PROJECT,
  DETAIL_MAX,
  CEILING_KILL_RE,
  STARVED_ROW_RE,
  INCONCLUSIVE_PHASE_ROW,
  violationLines,
  pathLineViolationLines,
  IDENTITY_KINDS,
  identityKey,
  parseIdentityKey,
  holdKeysFor,
  quarantinedFilesFromLog,
  inconclusivePhasesFromLog,
  loadEvidenceFromLog,
  isStarved,
  runStarved,
  identitiesFromLog,
};

'use strict';
// FAIL-FAST on a clean V, and the rule that a CUT run never advances the fence.
//
// Without fail-fast a red can cost the whole gate deadline even though V was certified by a full PASS,
// so no red can be base-red debt — an early red is therefore almost always the tip's own, and re-running
// the remaining phases only makes the red cost hours instead of minutes.
//
// FAIL-FAST: when the fence's V was certified CLEAN — the advance onto it was `advance` (a full
// PASS) or `advance_cached` (a gate already passed that tree) — the verifier runs its gate with
// `--fail-fast`. The flag is added ONLY to a configured command that invokes the commit gate
// (`tools/test-gate.sh`) and does not already carry it; every other gate entry, and a repository whose
// gate predates the flag, is untouched byte for byte. A PASS still runs every phase and advances exactly
// as today: `--fail-fast` shortens a FAIL, never a PASS.
//
// Cleanliness is read from the state first (`fence-state.json#validatedClean`, written at advance time)
// and, for a state written before this field existed, from the metrics row whose advance put V in place. A value
// nobody can establish is NOT clean: no fail-fast.
//
// A cut run never advances: `--fail-fast` stops the gate at the first failing phase, so the later
// phases never ran and a base-red reading taken from that run is INCOMPLETE. A run whose log carries
// `triage.FAIL_FAST_CUT` therefore always holds: neither `advance_no_new` (the cut run cannot prove
// every identity is base-red) nor `advance_flaky` (there is no tip rerun to consult). A flake that
// reddens a cut run costs one more verify — the next tip's probe replays it, passes, and the full
// gate runs.
//
// `LAND_VERIFIER_FAIL_FAST=0` restores today's behaviour byte for byte (no flag is ever appended, and
// `wantsFailFast` is false). Read per call, like every sibling `LAND_*` switch. `holdForCut`/`cutRun`
// are deliberately NOT behind the switch: a cut run advancing the fence is a correctness bug whatever
// the operator asked for, exactly as the hold rule is.

const fs = require('fs');
const path = require('path');

const triage = require('./triage');
const fenceStatus = require('./fence-status');
const queue = require('./queue');
const { boolFlag } = require('../env-flags');

// OFF by default: the verifier needs the FULL red set. With the
// cut, one red phase leaves every later phase INCONCLUSIVE, the settle step sees no named units, and the
// fence raises a code red that names nothing. Fail-fast belongs to admission. An operator who
// wants the old cut sets LAND_VERIFIER_FAIL_FAST=1. Read per call, never at load, so a long-lived
// runner and a test each see the environment their process was started with.
function failFastEnabled() {
  return boolFlag('LAND_VERIFIER_FAIL_FAST', false);
}

// The two fence codes that mean "V was certified by a gate that ran to a genuine PASS": `advance` is the
// verifier's own full PASS, `advance_cached` is a tree a gate had already passed. `advance_no_new`
// (every identity proven base-red at V) and `advance_flaky` (a tip replay) both certify V on partial
// evidence, so neither is clean.
const CLEAN_FENCES = Object.freeze(['advance', 'advance_cached']);

// How many daily metrics files the fallback scan reads. The advance that certified V is at most a few
// days behind the run asking, because the fence only moves on a PASS; the bound keeps one call O(days),
// never O(history).
const METRICS_SCAN_FILES = 7;

// Every verify row in the last `METRICS_SCAN_FILES` daily files, parsed. A missing directory, an
// unreadable file and a torn tail line are each "no row", never an error: this feeds a performance
// decision (append the flag or not), and no reader of it may fail a run.
//
// These two reads are SYNCHRONOUS on purpose: `wantsFailFast` is called in `runVerifier` beside
// `gate.runGate`'s own argument object, where an async reader would force an `await` into a call that
// must stay one expression, and the files are the same small append-only JSONL `lib/landing/eta.js`
// already reads synchronously for the CLI. They are ledgered in `lib/main-thread-lint-exemptions.json`.
function metricRows(root) {
  const dir = queue.metricsDir(root);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    /* expected: nothing has ever been metered in this repository, so landing/metrics/ does not exist —
       an empty scan means "not clean", which is the safe answer (no fail-fast) */
    return [];
  }
  const rows = [];
  for (const name of names.filter((entry) => entry.endsWith('.jsonl')).sort().slice(-METRICS_SCAN_FILES)) {
    let raw;
    try {
      raw = fs.readFileSync(path.join(dir, name), 'utf8');
    } catch (error) {
      /* expected: the file vanished between readdir and read (a rotation or a test cleanup) — its rows
         are simply absent from this scan */
      continue;
    }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch (error) {
        /* expected: a torn final line from a process killed mid-append — one unparseable row never
           invalidates the rows around it */
        continue;
      }
      rows.push(row);
    }
  }
  return rows;
}

// The legacy path: did some earlier run ADVANCE the fence onto `validated` with a clean code? The row
// `queue.recordVerifyMetric` writes carries `advanced` (true when the ref moved), `tip` (the commit it
// moved onto) and `fence` (the code). PURE over the rows, so the truth table is testable.
function cleanAdvanceRow(rows, validated) {
  return rows.some((row) => row && row.advanced
    && row.tip === validated
    && CLEAN_FENCES.includes(row.fence));
}

/**
 * Was `validated` certified by a CLEAN advance (`advance`/`advance_cached`)? The state file is
 * read first — `validatedClean` is written at advance time — and only a state that is not
 * about this exact fence falls back to the metrics scan. Anything unknown (no state, no row, a value
 * that is not a boolean) is FALSE: "unknown is not clean", so no fail-fast.
 *
 * @param {string} root      the landing root (`$GIT_COMMON_DIR/landing`)
 * @param {string|null} validated the commit the fence stands on
 * @returns {boolean}
 */
function validatedClean(root, validated) {
  if (!root || !validated) return false;
  const state = fenceStatus.readFenceState(root);
  if (state && state.validated === validated && typeof state.validatedClean === 'boolean') {
    return state.validatedClean;
  }
  return cleanAdvanceRow(metricRows(root), validated);
}

/**
 * Does THIS run gate with `--fail-fast`? True iff the switch is on and the fence's V was
 * certified clean. `due.validated` is the fence this run certifies (`null` on a bootstrap run, which is
 * never clean).
 *
 * @param {object} o
 * @param {string} o.root the landing root
 * @param {object|null} o.due `verifierNeeded`'s due facts (`validated`, `tip`, `target`)
 * @returns {boolean}
 */
function wantsFailFast({ root = null, due = null } = {}) {
  if (!failFastEnabled()) return false;
  if (!due) return false;
  return validatedClean(root, due.validated);
}

// Does this run's log carry the gate's fail-fast cut — i.e. did the gate stop early, so a
// base-red reading taken from it is incomplete? The regex is triage's OWN (`FAIL_FAST_CUT`), so the two
// readers of the cut marker can never drift apart.
function cutRun(logText) {
  return triage.FAIL_FAST_CUT.test(String(logText === undefined || logText === null ? '' : logText));
}

/**
 * The decision a run whose log carries the fail-fast cut is allowed to reach. PURE.
 *
 *   cut: false  -> the inputs unchanged, `tipRerunAllowed: true` (every other caller is unaffected).
 *   cut: true   -> `hold`, with the reason it computed or `unclassified_fail` when that would be null
 *                  (a hold with no reason is not a hold), and `tipRerunAllowed: false`: the tip rerun is
 *                  NOT consulted, which is what makes `advance_no_new`/`advance_flaky` unreachable for a
 *                  cut run.
 *
 * @param {object} o
 * @param {string|null} o.decision   `fenceDecision`'s answer
 * @param {string|null} o.holdReason `fenceHoldReason`'s answer
 * @param {boolean} o.cut            `cutRun(logText)`
 * @returns {{decision: string|null, holdReason: string|null, tipRerunAllowed: boolean}}
 */
function holdForCut({ decision = null, holdReason = null, cut = false } = {}) {
  if (!cut) return { decision, holdReason, tipRerunAllowed: true };
  return { decision: 'hold', holdReason: holdReason || 'unclassified_fail', tipRerunAllowed: false };
}

// --- A vanished run root is INFRASTRUCTURE ------------------------------------------------------
//
// The export-layout phase runs every routed test inside a live export tree under the host temp dir
// (`ctm-export-layout-<rand>/export/…`). If that live dir is DELETED mid-run, entries fail with
// `Cannot find module '<root>/…/bin/run-test-suite.js'` and the phase reports each as
// `export-layout: <file> fails in the export layout as … (pass 0, fail 0; counts from none; exit 1; tap
// no-plan)` — a TEST identity for a file the export never ran. Counting them as this tip's failures
// (`holdReason: new_failure`), quarantining them and writing a fix request is a red that says nothing
// about main.
//
// A run whose root no longer exists judged NOTHING, so it must not become test identities, a
// quarantine or a fix request — it is INFRASTRUCTURE, and the ordinary INCONCLUSIVE hold governs it
// (the same `inconclusive` word `fenceHoldReason` already returns for a non-FAIL run and the same
// `hold` the runner already retries — no new hold kind is invented).
//
// TWO shapes are recognised, so the fix holds BEFORE and AFTER the export-layout reader lands:
//   * AFTER — the export-layout side makes the phase print ONE `[test-infra] INCONCLUSIVE
//     <project>: … rootExists=false path=…` line instead of the per-file failures; INFRA_ROOT_MISSING
//     matches it and the phase is treated as having judged nothing (all its identities are dropped).
//   * BEFORE/today — such a log has no such line: the phase printed a never-ran opener per
//     file beside a missing runner entry (PERFILE_NEVER_RAN + RUNNER_ENTRY_GONE). Only the never-ran
//     FILES are dropped, so a phase's genuine failures (those whose `tap` was `complete`) survive —
//     see PERFILE_NEVER_RAN above.
//
// The marker is anchored at column 0 (`m`), for the SAME reason triage.FAIL_FAST_CUT is: a nested
// gate's output is serialised into a TAP diagnostic line with its newlines escaped (`\n`, two
// characters), so an unanchored match would fire on a transcript that never printed the line at its own
// at its own column 0.
const INFRA_ROOT_MISSING = /^(?:\[test-infra\]\s+INCONCLUSIVE\b[^\n]*\brootExists=false\b|(?:TEST_INFRA_)?ROOT_MISSING\b)/m;

// The gate's phase section header, verbatim from tools/test-gate.sh (`[test-gate] >>> <phase>`), the same
// line `failure-attribution.js#splitPhaseSections` reads — so the phase an infra line belongs to is the
// section it sits in, never a literal.
const GATE_PHASE_HEADER = /^\[test-gate\] >>> (\S+)\s*$/;

// ── today's per-file shape (before the reader's `[test-infra]` line lands) ────────────────────────
//
// Such a log carries no `[test-infra]` line: the export-layout phase printed one opener per
// routed file, and the export's OWN runner entry was gone, so the file was never judged. The two lines
// together are unmistakable — an opener that names a file and says the run reached NO counts
// (`counts from none; exit 1; tap no-plan`, i.e. no TAP plan at all), beside a stderr naming a MISSING
// runner entry inside the export tree (`Cannot find module '<root>/…/bin/run-test-suite.js'`).
//
// Scoping is PER FILE on purpose: a phase can be MIXED — some openers never ran (`counts from none; tap
// no-plan`) beside genuine failures (`counts from footer; tap complete`). Stripping the whole phase would
// throw away those real failures; only the never-ran files are dropped. The runner entries are the export
// phase's own three shapes (the export layout suite's init).
const PERFILE_NEVER_RAN = /^export-layout:\s+(\S+)\s+fails in the export layout as[^\n]*\bcounts from none\b[^\n]*\btap no-plan\b/gm;
const PERFILE_NEVER_RAN_PROBE = /^export-layout:\s+\S+\s+fails in the export layout as[^\n]*\bcounts from none\b[^\n]*\btap no-plan\b/m;
const RUNNER_ENTRY_GONE = /Cannot find module '[^'\n]*(?:bin\/run-test-suite\.js|tests\/run-hermetic\.js|bin\/with-test-slots\.js)'/;

/**
 * Does this run's log carry a ROOT-MISSING infra line — a phase whose run root vanished mid-run, so
 * it reached NO test verdict? PURE; never throws. Three accepted spellings, all grounded in the runner's
 * own output: the runner's line (`[test-infra] INCONCLUSIVE … rootExists=false …`,
 * tools/test-runner-adapter/parts/02-read-delegated.js), the bare `TEST_INFRA_ROOT_MISSING` / `ROOT_MISSING`
 * token at a line start, and TODAY's per-file shape (a never-ran `export-layout:` opener beside a missing
 * runner entry — see PERFILE_NEVER_RAN).
 * @param {string} logText
 * @returns {boolean}
 */
function infraRun(logText) {
  const text = String(logText === undefined || logText === null ? '' : logText);
  return INFRA_ROOT_MISSING.test(text) || (RUNNER_ENTRY_GONE.test(text) && PERFILE_NEVER_RAN_PROBE.test(text));
}

// The `[test-gate] >>> <phase>` sections of a log, phase name -> its text (attempts concatenated). A line
// before any header belongs to no phase and is skipped, exactly as `failure-attribution.js` reads them.
function phaseSections(logText) {
  const sections = new Map();
  let phase = null;
  for (const line of String(logText === undefined || logText === null ? '' : logText).split('\n')) {
    const header = GATE_PHASE_HEADER.exec(line);
    if (header) {
      phase = header[1];
      if (!sections.has(phase)) sections.set(phase, []);
      continue;
    }
    if (phase !== null) sections.get(phase).push(line);
  }
  const out = new Map();
  for (const [name, lines] of sections) out.set(name, lines.join('\n'));
  return out;
}

// What a phase's section proves about a vanished root: `{ all: true }` (the runner said the root is gone,
// so the phase judged nothing) or `{ all: false, files: Set }` (today's per-file shape — only these files
// never ran). `null` when neither holds.
function infraVerdictForSection(text) {
  if (INFRA_ROOT_MISSING.test(text)) return { all: true, files: null };
  if (!RUNNER_ENTRY_GONE.test(text)) return null;
  const files = new Set();
  for (const match of text.matchAll(PERFILE_NEVER_RAN)) files.add(match[1]);
  return files.size ? { all: false, files } : null;
}

/**
 * The phase names whose SECTION proves a vanished run root (the phase whose run root vanished). Pure;
 * one pass over the same `[test-gate] >>> <phase>` sections the gate writes, so the phase is DERIVED from
 * the log, never spelled. A line before any header belongs to no phase and is ignored.
 * @param {string} logText
 * @returns {Set<string>}
 */
function infraPhases(logText) {
  const phases = new Set();
  for (const [phase, text] of phaseSections(logText)) {
    if (infraVerdictForSection(text)) phases.add(phase);
  }
  return phases;
}

/**
 * The run's identities with every identity a vanished run root cannot attest REMOVED.
 *
 * A phase that reported the root is GONE reached no test verdict, so its identities are not evidence
 * about main and must not reach the fence, the quarantine or the fix request — otherwise false test
 * identities become a `new_failure` hold and a fix request that names nothing real. Identities of
 * every OTHER phase, and the never-ran-only precision of today's per-file shape, keep a genuine
 * same-phase failure in place. Pure; never throws; the input array is never mutated. A run whose log
 * names no phase section (or no root-missing evidence) is returned as the SAME array.
 *
 * @param {Array<{kind: string, phase: string, key: string, file?: string}>} identities
 * @param {string} logText
 * @returns {Array<object>}
 */
function stripInfraRunIdentities(identities, logText) {
  const verdicts = new Map();
  for (const [phase, text] of phaseSections(logText)) {
    const verdict = infraVerdictForSection(text);
    if (verdict) verdicts.set(phase, verdict);
  }
  const list = Array.isArray(identities) ? identities : [];
  if (!verdicts.size) return list;
  return list.filter((identity) => {
    if (!identity) return true;
    const verdict = verdicts.get(identity.phase);
    if (!verdict) return true;
    if (verdict.all) return false;
    // The per-file shape drops the never-ran files AND the phase's own `phase` identity: that identity is
    // what drove `attributePhaseIdentities`' enrichment and what the fence reads as "this phase was seen".
    if (identity.kind === 'phase') return false;
    return !verdict.files.has(identity.file || identity.key);
  });
}

/**
 * Route a run whose log carries a root-missing infra line to the EXISTING INCONCLUSIVE hold. PURE.
 *
 *   infra: false -> the inputs unchanged, including `tipRerunAllowed` (a cut run keeps its `false`).
 *   infra: true  -> `hold` / `inconclusive` / `tipRerunAllowed: false`: the run is re-verified rather
 *                   than treated as this tip's failure. `inconclusive` is the hold word
 *                   `fence-decision.js#fenceHoldReason` already returns for a non-FAIL run (no new hold
 *                   kind), and `tipRerunAllowed: false` keeps the tip rerun — which would otherwise
 *                   replay the vanished root's false identities — out of the decision.
 *
 * COMPOSES AFTER `holdForCut`: the caller applies both (a cut run and an infra run both hold; the infra
 * reason wins because an unmeasured run is the stronger statement).
 *
 * @param {object} o
 * @param {string|null} o.decision   `fenceDecision`'s answer (or `holdForCut`'s)
 * @param {string|null} o.holdReason `fenceHoldReason`'s answer (or `holdForCut`'s)
 * @param {boolean} o.infra          `infraRun(logText)`
 * @returns {{decision: string|null, holdReason: string|null, tipRerunAllowed: boolean}}
 */
function holdForInfra({ decision = null, holdReason = null, tipRerunAllowed = true, infra = false } = {}) {
  // Not infra: pass the caller's answer through untouched — a cut run's `tipRerunAllowed: false` stays.
  if (!infra) return { decision, holdReason, tipRerunAllowed };
  return { decision: 'hold', holdReason: 'inconclusive', tipRerunAllowed: false };
}

module.exports = {
  failFastEnabled,
  validatedClean,
  wantsFailFast,
  cutRun,
  holdForCut,
  // A vanished run root is infrastructure — no identities, no hold
  // kind invented, the ordinary INCONCLUSIVE hold and a re-verify.
  INFRA_ROOT_MISSING,
  infraRun,
  infraPhases,
  stripInfraRunIdentities,
  holdForInfra,
  CLEAN_FENCES,
  METRICS_SCAN_FILES,
};

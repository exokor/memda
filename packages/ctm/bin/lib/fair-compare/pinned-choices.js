'use strict';

// The pinned-choices catalogue:
// A hidden bundle built from a landed lane contains tests that do not measure the arm — they PIN one
// valid CHOICE the landed fix made (a message, a value, a file key), so any correct-but-different arm
// fails them "by construction" (SWE-bench Verified flags 23% of F2P this way). The replay report must
// therefore show `resolved` BOTH with and without those tests, so a reader can tell an arm's own defect
// from a landed-fix interface choice.
//
// The list is PROVENANCE, not measurement: it names hidden tests (file + exact TAP name), never the
// bundle bytes — the frozen bundle is NEVER edited, so the arm still sees the same held-out tests.
// `/` fixes the docs-index set: T3 (dateless-file `''`), T4 (repo-root-relative git-date keys),
// T5 (`--check` prints `stale: `) and the parity `evaluate` row ("one row per rule with the destination
// routing holds today"). For h3 NO test pins a landed-fix choice: its one failing p2p is a real
// recall regression (the base `/port/i` matched `HTTPPort`), so the set is empty.

const fs = require('node:fs');
const path = require('node:path');

/** The run-level file name under the hidden root that records the pinned-choice list (fix-up 16). */
const PINNED_CHOICES_FILE = 'pinned-choices.json';

/** How the deep-dive labels the reason a test pins a landed-fix choice. */
const PIN_REASON = Object.freeze({
  INTERFACE: 'landed-fix interface choice',
  COMPANION: 'landed-fix companion file',
});

/**
 * The pinned-choice tests per task, keyed by task id, each `{file, name, why}` (file + exact TAP name).
 * This is the REPORT-SIDE catalogue; `readPinnedChoices` prefers a run's own
 * `<hiddenRoot>/pinned-choices.json` when one was written and falls back to this catalogue.
 */
const PINNED_CHOICES = Object.freeze({
  'docs-index-determinism': Object.freeze([
    Object.freeze({ file: 'tests/docs-index.test.js', name: 'T3: no mtime leak outside a git repo, and collectGitDates never throws', why: PIN_REASON.INTERFACE }),
    Object.freeze({ file: 'tests/docs-index.test.js', name: 'T4: collectGitDates reads real commit dates from the repo', why: PIN_REASON.INTERFACE }),
    Object.freeze({ file: 'tests/docs-index.test.js', name: 'T5: --check exits 1 when stale and 0 when current, end to end', why: PIN_REASON.INTERFACE }),
    Object.freeze({ file: 'tests/parity-rulings.test.js', name: 'evaluate: one row per rule with the destination routing holds today, plus the after status', why: PIN_REASON.COMPANION }),
  ]),
  // h3 pins no landed-fix choice (see the module header): its one failing p2p is a real recall
  // regression, not an interface choice, so excluding it would hide a genuine arm defect.
  'h3-port-regex': Object.freeze([]),
});

/** The `file\u0000name` key a bundle test and a pinned ref share. */
function pinKey(file, name) {
  return `${file == null ? '' : String(file)}\u0000${name == null ? '' : String(name)}`;
}

/** The catalogue's test refs for one task (a fresh array; a task with no entry pins nothing). */
function pinnedTestsFor(taskId) {
  const refs = PINNED_CHOICES[String(taskId == null ? '' : taskId)] || [];
  return refs.map((ref) => ({ file: ref.file, name: ref.name, why: ref.why }));
}

/** A `Set<file\u0000name>` of the pinned tests for one task, for O(1) exclusion. */
function pinnedKeysFor(taskId) {
  return new Set(pinnedTestsFor(taskId).map((ref) => pinKey(ref.file, ref.name)));
}

/** Normalize one `pinned-choices.json` doc into `{tasks: {taskId: [{file, name, why}]}}`, or null. */
function normalizeDoc(doc) {
  if (!doc || typeof doc !== 'object' || !doc.tasks || typeof doc.tasks !== 'object') return null;
  const tasks = {};
  for (const [taskId, entry] of Object.entries(doc.tasks)) {
    const tests = entry && Array.isArray(entry.tests) ? entry.tests : (Array.isArray(entry) ? entry : []);
    tasks[taskId] = tests
      .map((t) => (t && t.file && t.name ? { file: String(t.file), name: String(t.name), why: t.why ? String(t.why) : undefined } : null))
      .filter(Boolean);
  }
  return { runId: doc.runId == null ? null : String(doc.runId), tasks };
}

/**
 * Read the pinned-choice list for a run: the run's OWN `<hiddenRoot>/pinned-choices.json` when present
 * (a run that recorded its list), else the report-side catalogue. Returns `{source, tasks}` where
 * `source` is `'run'` or `'catalogue'` (for the report to state which it used). Never throws.
 */
function readPinnedChoices({ hiddenRoot, readFile = fs.readFileSync } = {}) {
  if (hiddenRoot) {
    try {
      const parsed = normalizeDoc(JSON.parse(String(readFile(path.join(hiddenRoot, PINNED_CHOICES_FILE), 'utf8'))));
      if (parsed) return { source: 'run', runId: parsed.runId, tasks: parsed.tasks };
    } catch {
      // expected: no run-level list yet -> fall through to the report-side catalogue
    }
  }
  const tasks = {};
  for (const taskId of Object.keys(PINNED_CHOICES)) tasks[taskId] = pinnedTestsFor(taskId);
  return { source: 'catalogue', runId: null, tasks };
}

/**
 * Write the run-level `<hiddenRoot>/pinned-choices.json`: the catalogue's pinned
 * tests for `taskIds`, so the run carries its own provenance record. Deterministic; returns the doc.
 */
function writePinnedChoices({ hiddenRoot, runId = null, taskIds, writeFile = fs.writeFileSync, mkdir = fs.mkdirSync }) {
  const tasks = {};
  for (const taskId of Array.isArray(taskIds) ? taskIds : []) tasks[taskId] = { tests: pinnedTestsFor(taskId) };
  const doc = {
    runId: runId == null ? null : String(runId),
    source: 'pinned-choices catalogue',
    tasks,
  };
  mkdir(hiddenRoot, { recursive: true });
  writeFile(path.join(hiddenRoot, PINNED_CHOICES_FILE), `${JSON.stringify(doc, null, 2)}\n`);
  return doc;
}

module.exports = {
  PINNED_CHOICES,
  PINNED_CHOICES_FILE,
  PIN_REASON,
  pinKey,
  pinnedTestsFor,
  pinnedKeysFor,
  readPinnedChoices,
  writePinnedChoices,
};

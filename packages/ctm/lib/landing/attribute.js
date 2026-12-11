'use strict';

// Culprit
// attribution for a FAILED train/batch, moved VERBATIM out of lib/program/batch-verdict.js
// `attribute(selection, failingFiles, members)`, so the landing side
// (lib/landing/batch-runner.js) and the program side ask ONE implementation the same question.
// batch-verdict.js requires and re-exports it, so its callers and tests are unchanged.
//
// THE CONTRACT: mapping one failing test file to the members that can have caused it.
//   failing test file -> the changed paths whose selection reasons named it (`reasons[].via`)
//                     -> the members whose changed paths are ONE OF those paths, or the test file
//                        itself (a member that CHANGED the failing test owns it) -> those ids, sorted.
//
// AMBIGUOUS IS `[]`, never a guess — and a PARTIAL answer is not returned either: one failing file
// that cannot be placed (unknown selection shape, no row for it, a row whose only reasons carry no
// path, or no member owning any of its paths) makes the WHOLE attribution unusable, because a failure
// nobody can explain is not evidence for exactly one member. Callers read `[]` as "attribute no one"
// and fall back to halving.
//
// WHAT A "SELECTION" IS, AND WHERE ITS SHAPE COMES FROM. Attribution needs one mapping: failing test
// file -> the changed paths that selected it. Two real artifacts exist and only one carries paths:
//   * `tools/test-plan.js --explain` / `--json`: one row per discovered test, and each row's
//     `reasons[]` names the changed file the require graph walked from — `tools/test-plan.js:594`
//     builds `{ manifest: owner.id, via: file }`, `tools/test-plan.js:577` attaches
//     `selected.byReasons`, and `tools/test-plan.js:704` prints them (`run\t<file>\t<reasons json>`).
//     THIS is the shape `attribute` reads.
//   * the gate's own `logs/<trainId>.selection.json` (`lib/landing/gate.js:226`, written by
//     `write_gate_selection_out` in `tools/test-gate.sh:114`): counts, phase verdicts and obligation
//     identities — its `files.required` is a NUMBER, not a file list. It cannot attribute, and
//     `attribute` answers `[]` (ambiguous) for it rather than inventing a mapping.
// Both are accepted as INPUT SHAPES (an array of rows, a plan object with `.dispositions`, or a
// `{ "<test file>": reasons[] }` map), and everything else is `[]`.
//
// MEMBER SHAPE (the third argument). Either shape is accepted, by the id key it carries:
//   * the program's hand-in rows (`lib/program/store-read.js#listBatchMembers`):
//     `{ ticketId, paths }` (a `ticket_id` alias is also read);
//   * the landing queue's own job records (`lib/landing/queue.js`, batch members are jobs):
//     `{ id, paths }`.
// The returned ids are `ticketId || id`, and a member an id cannot be read from is dropped.
//
// NO SECOND SELECTOR ("Reuse, do not rebuild"): member paths come from the caller's own rows,
// the conflict/preview shapes stay the queue's own, and gate evidence stays
// `lib/landing/batch-evidence.js`'s contract.

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function filesOf(value) {
  return (Array.isArray(value) ? value : []).map((file) => String(file)).filter(Boolean);
}

/** Path segments, so `a/b/c.js` and `./a/b/c.js` and `a\\b\\c.js` are one path. */
function segments(file) {
  return String(file).replace(/\\/g, '/').replace(/^\.\//, '').split('/').filter(Boolean);
}

/**
 * True when two repo-relative paths name the same file. The plan's `via` is repo-ROOT relative
 * (`tools/test-plan.js` diffs from the root), while a lane's hand-in `paths` come out of
 * `git diff --name-only` inside the lane, which may be relative to its own project directory — so a
 * whole-segment suffix counts, but only when the shorter side has at least two segments (a bare
 * basename matching every `index.js` in the tree would be a fabrication, not an attribution).
 */
function samePath(left, right) {
  const a = segments(left);
  const b = segments(right);
  if (!a.length || !b.length) return false;
  if (a.join('/') === b.join('/')) return true;
  const shorter = a.length <= b.length ? a : b;
  if (shorter.length < 2) return false;
  const longer = a.length <= b.length ? b : a;
  const tail = longer.slice(longer.length - shorter.length);
  return tail.every((segment, index) => segment === shorter[index]);
}

/** The disposition ROWS of a selection, or null when the shape carries no test -> paths mapping. */
function selectionRows(selection) {
  if (Array.isArray(selection)) return selection;
  if (!isObject(selection)) return null;
  // tools/test-plan.js:667 builds the plan object; :704 prints the same rows one TSV line at a time.
  if (Array.isArray(selection.dispositions)) return selection.dispositions;
  // The gate's own record (tools/test-gate.sh:114 write_gate_selection_out / lib/landing/gate.js:226):
  // counts and phase verdicts only — no test -> path mapping exists in it, so the honest answer is
  // "ambiguous" rather than a shape error.
  if (Number.isInteger(selection.contract) && isObject(selection.files)) return null;
  // A caller may hand the explain output over as a map: { "<test file>": [reason, ...] }.
  const values = Object.values(selection);
  if (values.length && values.every((value) => Array.isArray(value))) {
    return Object.entries(selection).map(([file, reasons]) => ({ file, reasons }));
  }
  return null;
}

/** test file -> the set of changed paths whose reasons selected it (null when a row is unusable). */
function pathsByTest(rows) {
  const byTest = new Map();
  for (const row of rows) {
    if (!isObject(row)) return null;
    const file = nonEmptyString(row.file) ? String(row.file).trim() : null;
    if (!file) return null;
    const paths = new Set();
    for (const reason of Array.isArray(row.reasons) ? row.reasons : []) {
      // tools/test-plan.js:594 — `{ manifest, via: <changed file> }`; other reasons (selfDynamic,
      // fallback, changedSlowTest, gateInfrastructure) carry no path and select nothing.
      if (isObject(reason) && nonEmptyString(reason.via)) paths.add(String(reason.via).trim());
    }
    byTest.set(file, paths);
  }
  return byTest;
}

/** The paths that selected `failing`, or null when the plan does not name that test unambiguously. */
function pathsForTest(byTest, failing) {
  if (byTest.has(failing)) return byTest.get(failing);
  const matches = [];
  for (const [file, paths] of byTest) if (samePath(file, failing)) matches.push(paths);
  return matches.length === 1 ? matches[0] : null;
}

/**
 * The members as `{ ticketId, paths }`. The id key is the program's `ticketId` (or its `ticket_id`
 * alias), else the landing job record's `id` — so both callers' member shapes land in one form:
 *   { ticketId: 'tkt-1', paths: ['lib/a.js'] }   (lib/program/store-read.js#listBatchMembers)
 *   { id: 'job-9',      paths: ['lib/b.js'] }   (lib/landing/queue.js job records)
 * An entry no id can be read from is dropped.
 */
function memberEntries(members) {
  return (Array.isArray(members) ? members : [])
    .map((member) => {
      const source = isObject(member) ? member : {};
      const ticketId = nonEmptyString(source.ticketId)
        ? String(source.ticketId).trim()
        : (nonEmptyString(source.ticket_id)
          ? String(source.ticket_id).trim()
          : (nonEmptyString(source.id) ? String(source.id).trim() : null));
      return { ticketId, paths: filesOf(source.paths) };
    })
    .filter((entry) => entry.ticketId);
}

/**
 * `attribute(selection, failingFiles, members)` — the first half, PURE.
 *
 * For each failing test file, find the changed paths that selected it, then map those paths (and the
 * test file itself — a member that CHANGED the test owns it) to the members whose hand-in `paths`
 * contain them. Returns the implicated ticket ids, sorted.
 *
 * AMBIGUOUS IS `[]`: an unknown selection shape, a failing file the plan cannot place, or a failing
 * file no member owns all answer `[]`, never a guess — and `onGateVerdict` reads `[]` as "bisect".
 * A partial answer is not returned either: one unexplained failing file makes the WHOLE attribution
 * unusable, because a failure nobody can explain is not evidence for exactly one member.
 *
 * @param {object|Array} selection the parsed selection receipt / `tools/test-plan.js --explain` output
 * @param {string[]} failingFiles repo-relative test files the gate named
 * @param {Array<{ticketId:string, paths:string[]}|{id:string, paths:string[]}>} members the batch's live members
 * @returns {string[]} implicated ticket ids (sorted, deduplicated), or `[]` when ambiguous
 */
function attribute(selection, failingFiles, members) {
  const rows = selectionRows(selection);
  if (!rows) return [];
  const byTest = pathsByTest(rows);
  if (!byTest) return [];
  const failing = filesOf(failingFiles);
  if (!failing.length) return [];
  const entries = memberEntries(members);
  if (!entries.length) return [];

  const implicated = new Set();
  for (const file of failing) {
    const selectedBy = pathsForTest(byTest, file);
    if (selectedBy === null) return [];
    const names = [...selectedBy, file];
    const owners = entries.filter((entry) => entry.paths.some((candidate) => names.some((name) => samePath(candidate, name))));
    if (!owners.length) return [];
    for (const owner of owners) implicated.add(owner.ticketId);
  }
  return [...implicated].sort();
}

module.exports = {
  attribute,
  // The moved helpers, exported because lib/program/batch-verdict.js still asks these questions
  // (its own bookkeeping uses isObject/nonEmptyString/filesOf, and it re-exports the rest).
  isObject,
  nonEmptyString,
  filesOf,
  samePath,
  selectionRows,
  pathsByTest,
  memberEntries,
};

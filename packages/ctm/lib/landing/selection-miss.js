'use strict';
// selection-miss — WHY a verifier FAIL was not caught by the fast pre-commit.
//
// Commits run only the FAST pre-commit hook (`tools/fast-precommit.js`: the lint chains, the ratchets
// and the focused tests that directly cover the staged delta, max 30 files). The landing queue merges
// FIRST; the post-merge verifier then runs the full suite and is the only thing that can catch what
// the fast subset did not. Every verifier FAIL is therefore a commit whose pre-commit either did not
// SELECT the failing test, or selected it and it passed (a conflict / flake / environment class).
//
// Today that question costs a manual archaeology per red. This module answers it automatically: given
// a FAIL's identities (the `${kind}\0${phase}\0${key}` strings the run's own row already carries) and
// the landed range `base..tip`, it writes ONE `selection_miss` line per identity to
// `<landing root>/selection-misses/<UTC-date>.jsonl`, correlating each landed member's commit with the
// Part-1 `precommit_runs` record for its TREE (`tools/fast-precommit.js#writeSelectionRecord`).
//
// Two rules keep this safe:
//   * it is PURE-ISH — every repository read (`listCommits`/`treeOf`/`readRecordByTree`) is injected,
//     so `buildSelectionMisses` is unit-testable with fakes and the writer is the only fs/git edge;
//   * it can NEVER change a verdict, a hold or a quarantine — the writer swallows its own failure
//     (REPORT), returns nothing a decision reads, and is called only AFTER the FAIL verdict is written.

const fs = require('node:fs');
const path = require('node:path');

const git = require('./git');
const failureIdentity = require('./failure-identity');

const CONTRACT = 1;
const EVENT = 'selection_miss';
// The landed members consulted per identity. A range longer than this is TRUNCATED (the record says
// so) rather than walked whole: the reader wants the newest members, and a 400-commit range is not a
// question about one commit.
const MAX_MEMBERS = 50;
// How far back the Part-1 record index is built. The fast pre-commit keeps 30 days
// (tools/fast-precommit.js#SELECTION_RETENTION_DAYS); 14 is longer than any red's archaeology.
const RECORD_WINDOW_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
const MISS_DIRNAME = 'selection-misses';
const RECORD_DIRNAME = 'precommit-runs';

// The verdicts, in one place so a reader (and a test) can enumerate them.
const VERDICTS = Object.freeze([
  'selected_but_passed', 'not_selected', 'deferred_over_budget', 'phase_not_in_precommit',
  'no_precommit_record', 'unknown',
]);

// ── the fast pre-commit's own phase list ─────────────────────────────────────────────────────────

// Each pre-commit record carries the check phases that run had (`checkPhases`, written by
// `tools/fast-precommit.js#buildSelectionRecord` from its own CHECK_PHASES). The list is read from the
// members' records rather than by loading the runner: CTM's published runtime does not contain
// `bin/`, and the record states what THAT run had, not what today's runner has. No record carrying
// the list -> null, and the phase rule is skipped (a missing list is never a guess about what ran).
function precommitPhases(members) {
  const lists = (members || []).map((member) => member && member.record && member.record.checkPhases).filter(Array.isArray);
  return lists.length ? [...new Set(lists.flat())].sort() : null;
}

// ── pure-ish: build the miss records ─────────────────────────────────────────────────────────────

const asArray = (value) => (Array.isArray(value) ? value : []);

/**
 * The pre-commit record for one landed TREE, as an index keyed by `tree` (the last record for a tree
 * wins). Reads the last RECORD_WINDOW_DAYS of `precommit-runs/*.jsonl` under the landing root.
 * Best-effort: an unreadable dir is an empty index, never a throw.
 */
async function readRecordIndex(root, { windowDays = RECORD_WINDOW_DAYS, nowMs = Date.now() } = {}) {
  const dir = path.join(root, RECORD_DIRNAME);
  const index = new Map();
  let names;
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    /* REPORT: no run has ever recorded here — an empty index, never an error */
    return index;
  }
  const cutoff = nowMs - windowDays * DAY_MS;
  // The file NAME carries the UTC date (`<date>.jsonl`, tools/fast-precommit.js#selectionRecordFile);
  // mtime cannot be trusted for the window (a restored or copied file is not "recent") and reading a
  // file outside it is exactly what the window exists to avoid.
  for (const name of names.filter((entry) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(entry)).sort()) {
    const stamp = Date.parse(`${name.slice(0, 10)}T00:00:00.000Z`);
    if (!Number.isFinite(stamp) || stamp < cutoff) continue;
    for (const line of await readLines(path.join(dir, name))) {
      const record = parseRecordLine(line);
      if (record && record.tree) index.set(record.tree, record);
    }
  }
  return index;
}

async function readLines(file) {
  try {
    return (await fs.promises.readFile(file, 'utf8')).split('\n');
  } catch {
    /* REPORT: an unreadable runs file contributes no records — the index is simply missing its rows */
    return [];
  }
}

function parseRecordLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    /* expected: a torn or partial line from a killed writer — its record is unknowable, skip it */
    return null;
  }
}

/**
 * The non-merge commits of `<base>..<tip>`, newest first, each with its tree, from ONE `git log` call
 * (a per-commit `rev-parse` would be up to MAX_MEMBERS synchronous spawns on the verifier path).
 * [] when either side is missing.
 */
function commitTreesInRange(workdir, base, tip) {
  if (!base || !tip) return [];
  const res = git.runGitRaw(workdir, ['log', '--no-merges', '--format=%H %T', `${base}..${tip}`]);
  if (res.status !== 0) return [];
  return String(res.stdout || '').split('\n').map((line) => line.trim().split(' ')).filter((pair) => pair[0])
    .map(([commit, tree]) => ({ commit, tree: tree || null }));
}

/** `git rev-list --no-merges <base>..<tip>`, newest first. [] when either side is missing. */
function commitsInRange(workdir, base, tip) {
  return commitTreesInRange(workdir, base, tip).map((row) => row.commit);
}

// A range with exactly ONE non-merge landed member names its own culprit, without a scan: there is
// no other commit the red could have come from. The brief's `single_member` source.
function singleMemberCulprit(commits) {
  return commits.length === 1 ? { commit: commits[0], jobId: null, source: 'single_member' } : null;
}

function normaliseCulprit(culprit) {
  if (!culprit || typeof culprit !== 'object') return { commit: null, jobId: null, source: null };
  return {
    commit: culprit.commit || null,
    jobId: culprit.jobId || null,
    source: culprit.source || null,
  };
}

// `deferred` is true / false / null (unknown). A name IN the list is deferred; a name missing from a
// TRUNCATED list, in a record that did not select it, is UNKNOWN — the cap hid the tail, so absence
// proves nothing. Only an untruncated record (or a selected file, which `selected` already wins on)
// can answer false.
function deferredState(record, key, selected) {
  if (asArray(record.deferred).includes(key)) return true;
  if (record.deferredTruncated && !selected) return null;
  return false;
}

// One member's facts for one identity: did this member's pre-commit SELECT / DEFER the identity, and
// did it RAN-AND-FAIL. `selected` is null when the member's tree has no record at all.
function memberRow(member, identity, phaseSet) {
  const record = member.record;
  if (!record) {
    return { commit: member.commit, tree: member.tree, record: 'missing', selected: null, deferred: false, ranAndFailed: false };
  }
  const failed = asArray(record.failed);
  // A lint/phase identity's `key` is its command/phase; a `test` identity's is its file path.
  const ranAndFailed = failed.includes(identity.key) || (identity.kind !== 'test' && identity.phase !== '' && failed.includes(identity.phase));
  if (identity.kind === 'test') {
    const selected = asArray(record.selected).includes(identity.key);
    return {
      commit: member.commit,
      tree: member.tree,
      record: 'found',
      selected,
      // A new record caps `deferred` (tools/fast-precommit.js#DEFERRED_RECORD_CAP) and says so with
      // `deferredTruncated`: a name missing from a TRUNCATED list is not proof of "not deferred", so
      // it is null (unknown) rather than false. A record without the flag (older records) has the
      // complete list, so a miss means false, exactly as before.
      deferred: deferredState(record, identity.key, selected),
      ranAndFailed,
    };
  }
  // A lint/phase identity is run by its PHASE, not as a file: the fast hook ran it when its own check
  // list carries that phase (precommitPhases), and `failed` names a check that ran and failed.
  const phaseRan = Array.isArray(phaseSet) && identity.phase !== '' && phaseSet.includes(identity.phase);
  return {
    commit: member.commit,
    tree: member.tree,
    record: 'found',
    selected: ranAndFailed || phaseRan,
    deferred: false,
    ranAndFailed,
  };
}

// The verdict, over the culprit member when one is known, else every member (the brief's rule). The
// phase rule is checked FIRST and unconditionally: a phase the fast pre-commit never runs was never
// going to be selected, whatever the members say.
function classifyVerdict({ identity, built, culprit, phaseSet }) {
  if ((identity.kind === 'phase' || identity.kind === 'lint') && Array.isArray(phaseSet) && !phaseSet.includes(identity.phase)) {
    return 'phase_not_in_precommit';
  }
  const scoped = culprit && culprit.commit ? built.filter((row) => row.commit === culprit.commit) : built;
  const rows = scoped.length ? scoped : built;
  if (rows.some((row) => row.selected === true)) return 'selected_but_passed';
  if (rows.some((row) => row.deferred === true)) return 'deferred_over_budget';
  // A member whose deferral is UNKNOWN (the record's `deferred` was truncated, so this file's absence
  // from it proves nothing) cannot be turned into `not_selected`: without a selection or a provable
  // deferral, the honest verdict is `unknown`.
  if (rows.some((row) => row.deferred === null)) return 'unknown';
  if (rows.some((row) => row.record === 'found')) return 'not_selected';
  return rows.length ? 'no_precommit_record' : 'unknown';
}

/**
 * One record per FAIL identity. Pure-ish: the repository is reached only through the injected
 * `listCommits`/`treeOf`/`readRecordByTree`, so this is unit-testable with fakes.
 *
 * @param {{base: string, tip: string, identities: string[], culprit?: object|null,
 *          listCommits: (base: string, tip: string) => string[],
 *          readRecordByTree: (tree: string) => object|null,
 *          treeOf: (commit: string) => string|null,
 *          phases?: string[]|null, maxMembers?: number, newKeys?: string[]|null}} input
 *        `newKeys` is the base classification's NEW identity keys (`newIdentities`), or `null` when the
 *        classification did not answer; it only labels each row (`newInRange`) and never filters one.
 */
function buildSelectionMisses({
  base, tip, identities = [], culprit = null,
  listCommits, readRecordByTree, treeOf,
  phases, maxMembers = MAX_MEMBERS, newKeys = null,
}) {
  const commits = typeof listCommits === 'function' ? (listCommits(base, tip) || []) : [];
  const truncated = commits.length > maxMembers;
  const members = commits.slice(0, maxMembers).map((commit) => {
    const tree = typeof treeOf === 'function' ? treeOf(commit) : null;
    const record = (tree && typeof readRecordByTree === 'function') ? readRecordByTree(tree) : null;
    return { commit, tree: tree || null, record: record || null };
  });
  const phaseSet = phases === undefined ? precommitPhases(members) : phases;
  const namedCulprit = normaliseCulprit(culprit);
  const resolvedCulprit = namedCulprit.commit ? namedCulprit : normaliseCulprit(singleMemberCulprit(commits));
  // ADDITIVE label (WP: the record now also carries the run's own, possibly base-red identities): is
  // THIS identity one the base classification called NEW? `null` = the classification did not answer,
  // so membership is unknowable -- never `false`. An identity the run named that `newKeys` lacks (a
  // base-red file, or an export-layout opener derived from the log) is `false`.
  const newSet = Array.isArray(newKeys) ? new Set(newKeys) : null;
  return (identities || [])
    .map((raw) => failureIdentity.parseIdentityKey(raw))
    .filter(Boolean)
    .map((identity) => {
      const built = members.map((member) => memberRow(member, identity, phaseSet));
      return {
        identity: { kind: identity.kind, phase: identity.phase, file: identity.key },
        culprit: resolvedCulprit,
        members: built,
        verdict: classifyVerdict({ identity, built, culprit: resolvedCulprit, phaseSet }),
        newInRange: newSet === null ? null : newSet.has(failureIdentity.identityKey(identity)),
        truncated,
      };
    });
}

// ── the export-layout relay identities (the phase's own opener lines) ────────────────────────────

// `export-layout` judges files in the EXPORTED tree, so its red is a TEST FILE that never carries a
// runner row (`- <file>.test.js: …`) — it prints one OPENER per file it ran instead
// (the export layout suite's runner:1229 /
// the export layout evidence reader:165):
//
//   export-layout: <tools-file> fails in the export layout as <mapped-file> (…)
//
// The phase -> identity readers already know this shape and this module does NOT re-decide anything for
// them: `failure-attribution.js#exportLayoutUnits` mints the file as a `test` UNIT for the fence and
// `triage.js#exportLayoutFailingFiles` folds it into the base rerun (both share the same opener rule).
// This reader mints it as an IDENTITY for the RECORD only, so a run whose own list carries
// `phase\0export-layout\0export-layout` alone still yields a row naming the tools-side file the fast
// pre-commit could have selected — the file `members[].selected` is then judged against.
//
// A file the phase itself excused (`export-layout: quarantined: <file> :: …; not counted as a failure`)
// is not a failure — read through the SAME `failureIdentity.quarantinedFilesFromLog` the fence and
// `holdKeysFor` use — and the phase's INCONCLUSIVE form (`… was not judged`, a skip) does not carry
// `fails in the export layout as` at all, so neither mints an identity. A `#`-prefixed line is a nested
// test's TAP relay (train.js's own rule), never the phase's own row. Deduplicated, log order. Pure.
const EXPORT_LAYOUT_FAILS = /^(?:[A-Za-z][\w-]*:\s+)?(\S+)\s+fails in the export layout as\s+\S+/;
const TAP_RELAY_LINE = /^\s*#/;

function exportLayoutIdentities(logText) {
  const excused = new Set(failureIdentity.quarantinedFilesFromLog(logText));
  const keys = [];
  for (const line of String(logText === undefined || logText === null ? '' : logText).split('\n')) {
    if (TAP_RELAY_LINE.test(line)) continue;
    const row = EXPORT_LAYOUT_FAILS.exec(line);
    if (!row || excused.has(row[1])) continue;
    const key = failureIdentity.identityKey({ kind: 'test', phase: 'export-layout', key: row[1] });
    if (!keys.includes(key)) keys.push(key);
  }
  return keys;
}

/**
 * The identities the RECORD is written for: what the run itself named (`identities`), what the base
 * classification called NEW (`introduced`), and the export-layout openers above. Order-preserving,
 * deduplicated by `identityKey`.
 *
 * The union is what makes the record complete. The caller used to hand `introduced` ALONE whenever the
 * base classification answered, and `introduced` is an EMPTY array on an `advance_no_new` / debt FAIL
 * (`fence-decision.js:77-78` — every named red was proven base-red at V): an empty array is truthy, so
 * the recorder could be called with an empty identity list and write NO row at all, even when the run
 * named identities (its own test, the export-layout relays) that needed recording. That empty-array
 * miss is what this guards.
 * Pure: arrays and a log string in, keys out.
 */
function recordIdentities({ identities = [], introduced = null, logText = null } = {}) {
  const keys = [];
  const add = (entry) => {
    if (typeof entry !== 'string' || keys.includes(entry)) return;
    keys.push(entry);
  };
  asArray(identities).forEach(add);
  asArray(introduced).forEach(add);
  exportLayoutIdentities(logText).forEach(add);
  return keys;
}

// ── the writer (best-effort, never throws into the verifier) ─────────────────────────────────────

const nowOf = (deps) => (Number.isFinite(deps && deps.nowMs) ? deps.nowMs : Date.now());

// The day's record file for a miss dir, named once here rather than inline at the append site (the
// same `<day>.jsonl` shape the landing metrics log uses — lib/landing/queue/parts/02-main-red.js
// `metricsDir`/`appendMetric`): a landing record stream, not a provider transcript.
function missFile(dir, at) {
  return path.join(dir, `${at.toISOString().slice(0, 10)}.jsonl`);
}

/**
 * Write the miss records for one verify FAIL. Called once per FAIL, from the verifier's FAIL path
 * AFTER the verdict row is written; it returns the records (or []) and NEVER throws.
 *
 * `identities` is the run's own key list, `introduced` the base-classified new keys (or `null`), and
 * `logText` the run's gate transcript; `recordIdentities` unions them so a FAIL whose classification
 * answered with an EMPTY new set still records the run's own reds (see `recordIdentities`). Each row
 * is labelled `newInRange` from `introduced` (true / false / null -- see `buildSelectionMisses`), so a
 * reader can separate a NEW red from one the base run already carried.
 *
 * @param {{root: string, cwd?: string}} ctx  ctx.root is the landing dir (`<git-common-dir>/landing`).
 */
async function recordSelectionMisses(ctx, { base, tip, identities = [], introduced = null, culprit = null, logText = null, deps = {} } = {}) {
  try {
    const root = ctx && ctx.root;
    if (!root) return [];
    const workdir = deps.workdir || (ctx && (ctx.cwd || ctx.root));
    // One `git log` for commits AND trees, and one record index per call (not one per member).
    let ranged = null;
    const rangeRows = (from, to) => (ranged || (ranged = commitTreesInRange(workdir, from, to)));
    const listCommits = deps.listCommits || ((from, to) => rangeRows(from, to).map((row) => row.commit));
    const treeOf = deps.treeOf || ((commit) => {
      const hit = (ranged || []).find((row) => row.commit === commit);
      return hit && hit.tree ? hit.tree : git.treeOf(workdir, commit);
    });
    const index = deps.readRecordByTree ? null : await readRecordIndex(root, { nowMs: nowOf(deps) });
    const readRecordByTree = deps.readRecordByTree || ((tree) => index.get(tree) || null);
    const misses = buildSelectionMisses({
      base, tip, identities: recordIdentities({ identities, introduced, logText }), culprit, listCommits, readRecordByTree, treeOf,
      phases: deps.phases, maxMembers: deps.maxMembers, newKeys: Array.isArray(introduced) ? introduced : null,
    });
    if (!misses.length) return [];
    const at = new Date(nowOf(deps));
    const dir = path.join(root, MISS_DIRNAME);
    await fs.promises.mkdir(dir, { recursive: true });
    const file = missFile(dir, at);
    const lines = misses.map((miss) => `${JSON.stringify({ contract: CONTRACT, event: EVENT, at: at.toISOString(), verifyTip: tip, verifyBase: base, ...miss })}\n`);
    await fs.promises.appendFile(file, lines.join(''));
    return misses;
  } catch (error) {
    /* REPORT: this is evidence about a run, never a verdict about main — one warning line, and the
       caller's verdict/hold/quarantine is untouched */
    process.stderr.write(`[selection-miss] record not written: ${(error && error.message) || error}\n`);
    return [];
  }
}

module.exports = {
  CONTRACT,
  EVENT,
  MAX_MEMBERS,
  RECORD_WINDOW_DAYS,
  VERDICTS,
  precommitPhases,
  readRecordIndex,
  commitsInRange,
  commitTreesInRange,
  buildSelectionMisses,
  exportLayoutIdentities,
  recordIdentities,
  recordSelectionMisses,
};

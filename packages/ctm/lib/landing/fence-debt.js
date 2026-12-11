'use strict';
// The OPEN main-red ledger, read as the fence's SECOND provenance source.
//
// Why it exists: `fenceDecision`'s `advance_no_new` requires every named red to be PROVEN base-red by
// a re-run at V. V stood still for days, so almost nothing reproduced there and the predicate was
// unsatisfiable — verifier runs advanced nothing and publishes failed. The ledger is the cheaper,
// stronger source: a record was written by a run that
// OBSERVED the red, and is retired only by a run that observed the file PASS (main-red-close.js), so
// its presence means "origin already serves this".
//
// This is the invariant this module must never break: a red counts as already-published ONLY when an
// OPEN record's `base` is `atOrBefore` (the currently-published V) or an ancestor of it. A record
// whose base is a descendant of V (a tip that FAILED, so origin never published it) or unrelated to V
// proves nothing and is NOT debt. This module adds an evidence source; it removes no requirement.
//
// The record shape is the WRITER's (`queue/parts/02-main-red.js#recordMainRed`), so it is read from a
// real record rather than guessed:
//   { contract, file, base, firstSeen, lastSeen, count, by }
//   * `file` is an IDENTITY KEY — `kind\0phase\0key` (failure-identity.js#identityKey), e.g.
//     `test\0\0packages/ctm/tests/example.test.js`;
//   * `base` is the commit the red was first observed at, and may be null (a caller that passed no
//     base writes null) — a null base proves no ancestry and is therefore never debt;
//   * a CLOSED record (in `main-red-closed/`, with `closedAt`/`closedBy`/`evidence`) is a PAID debt
//     and is never read here. Closing MOVES the record out of `main-red/` (`queue.closeMainRed`), so
//     "present in `main-red/`" == open debt, exactly as gate0b.js's reader states it.
//
// An existing reader of the open directory exists — `queue.listMainRed` (async, `main-red/*.json`, a
// missing directory is `[]`) — but it does NOT answer this module's question: it drops the
// unreadable-vs-empty distinction this module needs ("no debt KNOWN" is `null`, never `[]`) and it does no
// ancestry filtering at all. This module therefore reads the directory itself and reuses no second
// jsonl/record parser (`readJsonSafe` cannot tell "missing" from "malformed"; both are null).
//
// The pure half (`openDebtFromRecords`) takes the already-parsed records and the ancestry probe as
// INJECTED inputs, so `fence-decision.js` keeps its no-repository, no-clock property; the async half
// (`readOpenDebt`) is the one filesystem/git call site, and it resolves ancestry with the SAME
// `git.isAncestor` every other landing reader uses. Async (`fs.promises`) on purpose: it adds no
// synchronous fs call, so no `lib/main-thread-lint-exemptions.json` row is needed for it.

const fs = require('fs');
const path = require('path');
const git = require('./git');

const MAIN_RED_DIR = 'main-red';

/**
 * PURE over injected inputs: the open ledger as `Map<identityKey, record>`, keeping ONLY records whose
 * `base` is `atOrBefore` or an ancestor of it. No fs, no clock, no process.
 *
 * `null` means "not measured" and is never an empty map — the same `null !== []` rule `newIdentities`
 * follows: an unreadable ledger, or no `atOrBefore` to measure against, must HOLD the fence, not
 * silently certify a tip on "no debt" nobody read.
 *
 * `isAncestor` is the injected probe. A record whose base EQUALS `atOrBefore` counts without consulting
 * it (a commit is its own ancestor); with no probe every other base proves nothing and is excluded —
 * the conservative direction, which can only HOLD the fence. A probe that throws (a base git cannot
 * resolve — a rewritten branch, a pruned object) is likewise "not an ancestor": no debt, no advance.
 *
 * @param {Array<object>|null} records already-parsed ledger records
 * @param {{atOrBefore?: string|null, isAncestor?: (base: string, descendant: string) => boolean|null,
 *          unbounded?: boolean}} opts
 * @returns {Map<string, object>|null}
 */
function openDebtFromRecords(records, { atOrBefore = null, isAncestor = null, unbounded = false } = {}) {
  if (!Array.isArray(records)) return null;
  // With no `atOrBefore` bound (the accounted set), EVERY open record counts — the
  // identity it NAMES is the whole claim, so the base is not consulted at all (a null base names its
  // red just as well as a dated one). Keyed exactly as the bounded read keys it: `record.file`.
  if (unbounded) {
    const all = new Map();
    for (const record of records) {
      if (!record || typeof record !== 'object') continue;
      const key = typeof record.file === 'string' ? record.file : '';
      if (!key) continue;
      all.set(key, record);
    }
    return all;
  }
  const at = typeof atOrBefore === 'string' && atOrBefore ? atOrBefore : null;
  if (!at) return null;
  const probe = typeof isAncestor === 'function' ? isAncestor : null;
  const debt = new Map();
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    const key = typeof record.file === 'string' ? record.file : '';
    const base = typeof record.base === 'string' && record.base ? record.base : '';
    // A record with no identity, or with no base to place against V, proves nothing about V: it is
    // not debt, and it must never be counted as one (the shapes the tests feed deliberately).
    if (!key || !base) continue;
    if (base !== at && !provesAncestor(probe, base, at)) continue;
    debt.set(key, record);
  }
  return debt;
}

// Did `probe` prove `base` is an ancestor of `at`? A missing probe and a throwing probe both answer
// no — the safe direction, since "not an ancestor" only ever withholds an advance.
function provesAncestor(probe, base, at) {
  if (!probe) return false;
  try {
    return probe(base, at) === true;
  } catch (error) {
    /* expected: a base commit this repository cannot resolve (a rewritten branch, a pruned object)
       proves no ancestry — the record is not debt, so the fence holds */
    return false;
  }
}

/**
 * The filesystem half: read `<root>/main-red/*.json` (the OPEN records — never `main-red-closed/`)
 * and resolve each base's ancestry against `atOrBefore` in `workdir`. ASYNC, so it adds no synchronous
 * fs call to a main thread (`bin/main-thread-lint.js`).
 *
 * A missing `main-red/` directory is an EMPTY ledger (`new Map()`): no record has ever been written,
 * exactly as `queue.listMainRed` reads it. Any other unreadable or unparseable state — an unreadable
 * directory, one torn/unparseable record — is "no debt KNOWN" (`null`), which HOLDS the fence; it is
 * never reported as "no debt exists", which would advance.
 *
 * @param {string} root      the landing root (`<repo>/.git/landing`)
 * @param {string} workdir   the worktree ancestry is resolved in
 * @param {{atOrBefore?: string|null, unbounded?: boolean}} opts the currently-published V, or
 *   `unbounded: true` for every OPEN record regardless of its base
 * @returns {Promise<Map<string, object>|null>}
 */
async function readOpenDebt(root, workdir, { atOrBefore = null, unbounded = false } = {}) {
  const at = typeof atOrBefore === 'string' && atOrBefore ? atOrBefore : null;
  if (!root || (!at && !unbounded)) return null;
  const dir = path.join(root, MAIN_RED_DIR);
  let names;
  try {
    names = await fs.promises.readdir(dir);
  } catch (error) {
    // ENOENT is the normal state of a repository that has never recorded a red: an empty ledger.
    if (error && error.code === 'ENOENT') return new Map();
    /* REPORT: the ledger exists but could not be read — "no debt known", which holds the fence */
    return null;
  }
  const records = [];
  for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
    let record;
    try {
      record = JSON.parse(await fs.promises.readFile(path.join(dir, name), 'utf8'));
    } catch (error) {
      /* REPORT: one unreadable/unparseable record makes the whole ledger unmeasured — "no debt known",
         which holds the fence, never "no debt exists", which would advance */
      return null;
    }
    records.push(record);
  }
  return openDebtFromRecords(records, {
    atOrBefore: at,
    unbounded,
    // No worktree means no probe: only a record based AT `atOrBefore` still counts (the pure half's
    // equality short-circuit), so an unanswerable ancestry question can never turn into an advance.
    isAncestor: workdir ? (base, descendant) => git.isAncestor(workdir, base, descendant) : null,
  });
}

module.exports = { openDebtFromRecords, readOpenDebt, MAIN_RED_DIR };

'use strict';

// left-in-place.js — report the legacy install's dev-tooling
// state and cache directories, and leave them exactly as they are.
//
// The rule ("leave in place") is that the gate receipts, durable jobs, deflake
// campaigns and flake ledger under `<home>/.local/state/ctm-memda` are NOT carried: they are
// dev-tooling history, the product reads none of it, and the new install starts its own history under
// `ctm-memda`. So this module only WALKS and REPORTS — it never writes, renames, chmods or creates
// anything under those directories, and it never creates anything under
// `<home>/.local/state/ctm-<current brand id>` either. The two `~/.cache/ctm-<id>*` directories are
// rebuildable caches; the rule names only the state dir, so they are reported under a
// REVIEW DEFAULT (`ruling: "review-default"`), not as a design rule.
//
// The report is the plan's `leftInPlace` list (`[{ path, entries, bytes, bytesComplete, ruling,
// reason }]`): `entries` is the directory's top-level entry count and `bytes` its recursive
// APPARENT size (`lstat`, so a symlink contributes its own link size and is never followed — a followed
// link could leave the tree). The walk stops after
// `maxEntries` visited entries and then reports `bytesComplete: false` rather than walking on, so a
// large cache is bounded work. A directory that is not there is simply absent from the list.
//
// These entries count 0 toward `unclassified` and 0 toward `unadopted`, and nothing here is ever in a
// file manifest: nothing is carried. `home` is the run's `homedir` option — never `os.homedir()`
// here — so a test drives a fixture home and a run that is not against this machine's own home walks
// nothing.

const fs = require('node:fs');
const path = require('node:path');

const { LEGACY } = require('../brand');

// The plan-time cap: past this many visited entries
// the walk stops and says so, so a very large cache is bounded work.
const DEFAULT_MAX_ENTRIES = 2_000_000;

// The neutral labels this module reports for the three directories it never carries.
const STATE_RULING = 'leave-in-place';
const STATE_REASON = 'dev-tooling history; leave in place';
const CACHE_RULING = 'review-default';
const CACHE_REASON = 'rebuildable cache; review default, not a design rule';

// A directory, or null when it is not there (or cannot be read at all). An `lstat`, so a symlink is
// reported as the link it is and never followed into a directory it points at.
function directoryIfPresent(dir, fsImpl) {
  try {
    return fsImpl.lstatSync(dir).isDirectory() ? true : null;
  } catch (error) {
    // expected: a missing dir is simply absent from the list; an unreadable one is not this run's to
    // walk, and neither is a symlink loop or an over-long path.
    if (error && ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG'].includes(error.code)) return null;
    throw error; // RETHROW: any other stat failure is a real problem
  }
}

// The three directories the plan names, derived from brand.js (never a literal that would stop renaming
// in the export): the legacy brand's own id, since these are the LEGACY install's directories.
function devToolingDirs({ home, brand }) {
  const id = (brand && brand.legacy && brand.legacy.stateDirId) || LEGACY.stateDirId;
  const state = `.local/state/ctm-${id}`;
  const cache = `.cache/ctm-${id}`;
  const cacheTestResults = `.cache/ctm-${id}-test-results`;
  return [
    { dir: path.join(home, state), display: `~/${state}`, ruling: STATE_RULING, reason: STATE_REASON },
    { dir: path.join(home, cache), display: `~/${cache}`, ruling: CACHE_RULING, reason: CACHE_REASON },
    { dir: path.join(home, cacheTestResults), display: `~/${cacheTestResults}`, ruling: CACHE_RULING, reason: CACHE_REASON },
  ];
}

// The recursive apparent size of one directory: `lstat` sizes, depth-first, symlinks never followed.
// `budget` is a shared `{ visited, max }` so the cap counts the WHOLE plan, not one directory.
function apparentBytes(dir, fsImpl, budget) {
  const stack = [dir];
  let bytes = 0;
  let complete = true;
  while (stack.length) {
    const current = stack.pop();
    let names;
    try {
      names = fsImpl.readdirSync(current).sort();
    } catch (error) {
      // expected: a child that vanished mid-walk (or cannot be read) contributes no bytes; the walk
      // reports the tree it could see rather than failing the whole run for one raced directory.
      if (error && ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code)) continue;
      throw error; // RETHROW: anything else is a real problem
    }
    for (const name of names) {
      if (budget.visited >= budget.max) return { bytes, complete: false };
      budget.visited += 1;
      const full = path.join(current, name);
      let stat;
      try {
        stat = fsImpl.lstatSync(full);
      } catch (error) {
        if (error && ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code)) continue;
        throw error; // RETHROW
      }
      bytes += stat.size;
      if (stat.isDirectory()) stack.push(full);
    }
  }
  return { bytes, complete };
}

/**
 * The `leftInPlace` inventory for one run. READ-ONLY: it stats and lists the directories the plan names
 * and writes nothing under any of them.
 *
 * @param {{ home?: string|null, brand?: object, fsImpl?: object, maxEntries?: number }} [o]
 *   `home` is the run's `homedir` option (a fixture home in a test). A falsy `home` walks nothing and
 *   returns an empty list — the walker never reaches for the machine's own home by itself.
 * @returns {Array<{path: string, entries: number, bytes: number, bytesComplete: boolean, ruling: string, reason: string}>}
 */
function planLeftInPlace({ home = null, brand = { legacy: LEGACY }, fsImpl = fs, maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  if (!home) return [];
  const root = path.resolve(String(home));
  const budget = { visited: 0, max: Number.isFinite(maxEntries) && maxEntries >= 0 ? maxEntries : DEFAULT_MAX_ENTRIES };
  const out = [];
  for (const entry of devToolingDirs({ home: root, brand })) {
    if (directoryIfPresent(entry.dir, fsImpl) === null) continue;
    let entries = 0;
    try {
      entries = fsImpl.readdirSync(entry.dir).length;
    } catch (error) {
      // expected: the directory was there a moment ago and is not now; report it with 0 entries
      if (!error || !['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error; // RETHROW
    }
    const walked = apparentBytes(entry.dir, fsImpl, budget);
    out.push({
      path: entry.display,
      entries,
      bytes: walked.bytes,
      bytesComplete: walked.complete,
      ruling: entry.ruling,
      reason: entry.reason,
    });
  }
  return out;
}

// The human-summary lines for one result (index.js prints them unless `--json` was asked for): every
// directory the plan reports, with its top-level entry count, its apparent bytes and its ruling. Never a
// file name — these directories hold the operator's own tooling history.
function formatLeftInPlace(result) {
  const items = (result && result.leftInPlace) || [];
  return items.map((item) => `  left in place: ${item.path} -- ${item.entries} entr${item.entries === 1 ? 'y' : 'ies'}, ${item.bytes} byte(s)${item.bytesComplete ? '' : ' (walk capped)'} [${item.ruling}]`);
}

module.exports = {
  DEFAULT_MAX_ENTRIES,
  formatLeftInPlace,
  STATE_RULING,
  STATE_REASON,
  CACHE_RULING,
  CACHE_REASON,
  devToolingDirs,
  planLeftInPlace,
};

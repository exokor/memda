'use strict';

// The `kv_store` KEY collision rule (the `kv-key` column class, maps.js makeKvKeyMap).
//
// WHY A COLLISION EXISTS. A kv KEY is a NAME the code builds and reads back by a brand-spelled literal
// (`memda_provider`, `memda_owner_name`, `memda_session_head:<sid>`: see
// packages/installer/lib/migrate/column-classes.reasons.json). The export renames that literal, so the migrator
// renames the leading brand token of every such key. A TARGET home that was booted or SAVED by the
// public build before therefore already holds the key under its CURRENT spelling (`memda_provider`)
// while the SOURCE home still holds the legacy one (`memda_provider`): the rename would land on a key
// the table already holds, and `kv_store.key` is a PRIMARY KEY, so writing it would abort halfway
// through the table (or, worse, silently overwrite the row that was already there). `updated_at` is
// deliberately NOT consulted: every production writer refreshes it, but a seeder that uses
// `INSERT OR IGNORE` can leave a stale stamp, so "newer" cannot separate a deliberate edit from a
// re-seed by the build that could not read the other row. The values the rows hold decide; the rule
// only automates the one case where nothing can be lost.
//
// THE RULE, per colliding current-spelled key (decide):
//   1. two DIFFERENT LEGACY spellings map onto one key (`memda_provider` + `memda_provider`, neither
//      row current-spelled): ALWAYS a refusal, exit 1, naming the key. There is no current/legacy
//      choice to make, so no flag overrides it.
//   2. legacy row + current-spelled row, values BYTE-EQUAL: resolved automatically -- keep the
//      current-spelled row, drop the legacy row, count it. `reason=equal`. No flag needed, and nothing
//      can be lost: the two rows hold the same bytes and only the current spelling is readable by this
//      build. The comparison keeps "row absent" apart from "row with `''`" (brain.js deleteKv's own
//      warning): an empty-string row is still a row.
//   3. legacy row + current-spelled row, values DIFFER: without the flag, a refusal, exit 1, naming
//      the key and BOTH flag values. With `--kv-collision keep-current`, drop the legacy row. With
//      `keep-legacy`, DELETE the current-spelled row first and let the ordinary rename move the legacy
//      row onto the freed key (order matters: `kv_store.key` is the PRIMARY KEY). `reason=flag`.
//   4. the flag given and no differing collision in the run: one line saying so, so a stale flag in a
//      script is visible. Not a refusal.
//
// OUTPUT NEVER CARRIES A VALUE. One line per resolved key names the db, the key and the decision; a
// count line follows; nothing else. The same data (no values) rides `result.kvCollisions` (so `--json`
// carries it) and `journal.kvCollisions` (an additive journal field, no schema bump) so a RESUMED run
// reports the decision its own transform-dbs step made -- the `regenerated` pattern.
//
// This module is PURE: it requires nothing at all, and in particular neither maps.js nor verify.js.
// verify.js re-implements what the resolutions MEAN (which SOURCE row was dropped) from the data
// alone, which is what makes the verifier independent (AC-M3b).

const KEEP_CURRENT = 'keep-current';
const KEEP_LEGACY = 'keep-legacy';
// The only two values `--kv-collision` accepts. args.js rejects anything else as a usage problem.
const OPTIONS = Object.freeze([KEEP_CURRENT, KEEP_LEGACY]);

const isOption = (value) => OPTIONS.includes(value);

// The reasons a resolution carries, in the report's own words.
const EQUAL = 'equal';
const FLAG = 'flag';

// One refusal line for a collision with no decision to make: two legacy spellings of one key. It names
// the key and both source spellings (both are key NAMES the code builds, never owner prose).
function legacyLegacyRefusal({ table, column, key }) {
  return `kv key collision: ${table}.${column}: "${key}" is claimed by two different legacy spellings, so the rewrite would land on a key the table already holds and overwrite one of the rows; no --kv-collision value can choose between them`;
}

// One refusal line for a differing collision with no flag: it names the key and BOTH flag values, so
// the operator has the exact command to re-run (the shape the other "the run cannot know" refusals use,
// args.js `--brain-source` / `--set-aside-existing-target`).
function flagRequiredRefusal({ table, column, key }) {
  return `kv key collision: ${table}.${column}: "${key}" already holds a different value; pass --kv-collision ${KEEP_CURRENT} or --kv-collision ${KEEP_LEGACY} to choose`;
}

// One refusal line for a collision whose two values could not be read (no `value` column): refuse
// rather than guess, because the rule's whole point is that nothing is dropped without a decision.
function unreadableRefusal({ table, column, key }) {
  return `kv key collision: ${table}.${column}: "${key}" holds two rows and their values could not be read (no value column), so the rewrite cannot be proven lossless; resolve it by hand`;
}

/**
 * Decide what to do with the plan's `kv-key` collisions. Pure: the facts come in, the resolutions and
 * the refusals come out.
 *
 * @param {{ collisions: Array<{table: string, column: string, key: string, legacyKey: string, currentKey: string|null, kind: string, valueEqual: boolean|null}>, option?: string|null, dbFile?: string|null }} input
 *   `collisions` are the plan's own facts (engine.js planFromCopy): key NAMES and booleans only, never a
 *   value. `option` is the parsed `--kv-collision` value or null. `dbFile` is stamped onto every
 *   resolution so the report can name the database it came from.
 * @returns {{ resolutions: Array<{db: string|null, table: string, column: string, key: string, legacyKey: string, currentKey: string|null, kept: 'current'|'legacy', reason: 'equal'|'flag'}>, refusals: string[] }}
 */
function decide({ collisions = [], option = null, dbFile = null } = {}) {
  const resolutions = [];
  const refusals = [];
  for (const collision of collisions) {
    const { table, column, key, legacyKey, currentKey, kind, valueEqual } = collision;
    // (1) Two legacy spellings, no current/legacy choice to make: always a refusal.
    if (kind === 'legacy-legacy') {
      refusals.push(legacyLegacyRefusal({ table, column, key }));
      continue;
    }
    // A collision whose values could not be read: refuse rather than guess.
    if (valueEqual === null || valueEqual === undefined) {
      refusals.push(unreadableRefusal({ table, column, key }));
      continue;
    }
    // (2) Byte-equal values: nothing can be lost, so keep the current-spelled row and drop the legacy
    // one. No flag is involved, and a flag in the same run does not change this.
    if (valueEqual) {
      resolutions.push({ db: dbFile, table, column, key, legacyKey, currentKey, kept: 'current', reason: EQUAL });
      continue;
    }
    // (3) Differing values: the operator decides. Without a flag, refuse naming both values.
    if (!isOption(option)) {
      refusals.push(flagRequiredRefusal({ table, column, key }));
      continue;
    }
    resolutions.push({
      db: dbFile,
      table,
      column,
      key,
      legacyKey,
      currentKey,
      kept: option === KEEP_LEGACY ? 'legacy' : 'current',
      reason: FLAG,
    });
  }
  return { resolutions, refusals };
}

// The SOURCE spelling of the row a resolution DROPS. The engine deletes the row the rewrite would
// otherwise land on; verify.js derives the same key from the resolution's own data (its independent
// reading), which is why the two never share this function.
function droppedSourceKey(resolution) {
  // `kept` is the DECISION ('current'|'legacy'), not the flag value.
  return resolution.kept === 'legacy' ? resolution.currentKey : resolution.legacyKey;
}

// Apply one decision's drop to the target copy. `keep-current` deletes the LEGACY row; `keep-legacy`
// deletes the CURRENT-spelled row FIRST, so the ordinary rename can move the legacy row onto the freed
// PRIMARY KEY (see the module header). Returns the number of rows the drop removed.
//
// `quote` is the engine's identifier quoter and `mapName` its name mapper (a function, never a
// require): the module stays free of maps.js while the drop still runs on the target's CURRENT names.
function applyResolutions(db, resolutions, { quote, mapName = (name) => name } = {}) {
  let rows = 0;
  for (const resolution of resolutions || []) {
    const table = mapName(resolution.table);
    const column = mapName(resolution.column);
    const key = droppedSourceKey(resolution);
    rows += Number(db.prepare(`DELETE FROM ${quote(table)} WHERE ${quote(column)} = ?`).run(key).changes);
  }
  return rows;
}

// The run-level summary of every plan's resolutions: how many keys resolved, of which how many by the
// automatic equal rule and how many by the flag, plus the per-key lines' own data. `stale` is the
// flag-given-but-nothing-needed-it case (rule 4), reported as a line of its own.
function summarize({ option = null, plans = [] } = {}) {
  const entries = [];
  let refused = 0;
  for (const plan of plans) {
    for (const resolution of (plan && plan.kvResolutions) || []) entries.push(resolution);
    refused += ((plan && plan.kvRefusals) || []).length;
  }
  const equal = entries.filter((entry) => entry.reason === EQUAL).length;
  const flag = entries.filter((entry) => entry.reason === FLAG).length;
  return {
    option: isOption(option) ? option : null,
    resolved: entries.length,
    equal,
    flag,
    // Rule 4: the flag was given and nothing needed it. A run that REFUSED on a collision is not the
    // stale case -- the flag was needed (or the key needs a hand decision), so it says nothing here.
    stale: isOption(option) && flag === 0 && refused === 0,
    entries,
  };
}

// One line per resolved key. The only line shape a resolution has, so a caller that reports a subset of
// them (readopt prints each database's decision beside its rollback copy) uses this and not a copy.
function formatEntries(entries) {
  return (entries || []).map(
    (entry) => `kv_collision db=${entry.db} key=${entry.key} kept=${entry.kept} reason=${entry.reason}`,
  );
}

// The run-level human lines: one per resolved key, the count line, then the stale-flag line. Counts,
// names and booleans only -- never a kv value.
function format(summary) {
  if (!summary) return [];
  const lines = formatEntries(summary.entries);
  if (summary.resolved) lines.push(`kv_collision resolved=${summary.resolved} equal=${summary.equal} flag=${summary.flag}`);
  if (summary.stale) lines.push(`kv_collision: --kv-collision ${summary.option} given but no key needed it`);
  return lines;
}

module.exports = {
  OPTIONS, KEEP_CURRENT, KEEP_LEGACY, isOption, decide, droppedSourceKey, applyResolutions, summarize,
  formatEntries, format,
};

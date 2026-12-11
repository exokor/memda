'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// The IN-PLACE normaliser. Where lib/brand-window.js translates a row as
// it crosses a wire (option B), this module rewrites — in place, after the window closes — the spellings a
// mixed window left behind (option A).
//
// WHAT THIS MODULE IS. A PURE module: no I/O, no clock, no process.env read, no
// store, no correspondence table. Every export is a total function of its arguments.
//
// THE CLASS PARTITION IS NOT RESTATED HERE. It is the partition
// packages/ctm/lib/brand-window.js already encodes (`CLASS_TABLE`, :115-132): a brand-bearing
// class names its rule, a brand-bearing class off the allow-list is `null`, and a non-brand class is
// `'copy'`. This module CONSUMES that module — `CLASS_TABLE` (the partition itself, read for the
// brand-bearing-off-the-allow-list half), `translationClasses()` (the DERIVED allow-list) and
// `translateValue()` (the rules and the refusal vocabulary) — so the class partition has exactly one
// implementation and this module carries no second copy of the class names. Its own observable
// partition is PINNED against brand-window's by tests/brand-window-involution.test.js, exactly as that
// file pins brand-window's table against the migrator's own maps.
//
// ONLY THE INJECTIVE, EXACTLY INVERTIBLE SUBSET IS NORMALISED (the derived criterion). Of
// the allow-list that is {identity, slug-label, slug-prefix}; `legacy-title` and the DDL-literal enum
// set are non-invertible under the reversed pair (the renameSpelling collapse, option B), and
// every brand-bearing class off the allow-list is non-injective. The remainder is the RESIDUE,
// left mixed ON PURPOSE: "a fully clean database is not achievable without loss".
//
// IN A KEY COLUMN only {identity, slug-label} qualify: slug-prefix lands in memories.source_id, half
// of `CREATE UNIQUE INDEX idx_memories_source_unique ON memories(source, source_id)` — an in-key
// rewrite can collide with a row the peer already wrote.
//
// THE TRAP. The brand arguments are BRANDS (`memda`), never PREFIXES (`memda-`):
// packages/shared/storage-brand.js:19 `BRAND_RE` ACCEPTS a trailing dash, so a prefix builds `<brand>--` and
// rewrites nothing, silently. BRAND_RE is not changed; `translateValue` validates the literal
// at its boundary and this module surfaces that refusal loudly instead of no-opping.
//
// THE IDENTITY LINE. An identity-classed value may be normalised ONLY where no row
// already holds the target spelling; where one does, the rewrite collides on the primary key and the
// migrator refuses. The normaliser therefore REFUSES (`identity_target_exists`) and writes nothing —
// it never folds two rows into one.
//
// WIRED TO NOTHING. No caller, no route, no boot path: the decision to run it stays the
// owner's. The contract is explicit that its output must never reach brain.js's `dedupeMemorySourceRows`
// — that function deletes rows, it does not clean them.
// ─────────────────────────────────────────────────────────────────────────────

const { translationClasses, translateValue, CLASS_TABLE, DDL_LITERAL_CLASS } = require('./brand-window');

/** The refusal codes this module produces — its CLOSED set (fail closed, every non-ok result is a
 *  named refusal, and nothing outside this list is ever produced). The first three are this module's
 *  own; `brand_class_not_translatable` is brand-window's code, re-surfaced verbatim when a brand
 *  ARGUMENT is not a brand literal (the prefix trap) — it is this module's refusal vocabulary
 *  too, because this module reuses brand-window's refusals rather than renaming them. Pinned to
 *  the module's own source by tests/brand-window-involution.test.js, so a fifth code cannot land
 *  unlisted. */
const NORMALISE_CODES = Object.freeze([
  'class_not_normalisable',
  'key_column_not_normalisable',
  'identity_target_exists',
  'brand_class_not_translatable',
]);

/** The three brand PROBLEM reasons `brand-window` emits for a bad brand literal. A refusal with one
 *  of these is a caller error (the trap) and is re-raised here rather than read as "nothing to do". */
const BRAND_PROBLEM_REASONS = Object.freeze(['brand_is_a_prefix', 'brand_not_a_literal', 'brand_not_a_string']);

/** The rule-bearing classes that are NOT exactly invertible: excluded from normalisation even
 *  though the translator rewrites them. The class NAMES come from `translationClasses()`; only the
 *  exclusion is named here. `DDL_LITERAL_CLASS` is imported so the enum-set class has one spelling. */
const NON_INVERTIBLE = Object.freeze(['legacy-title', DDL_LITERAL_CLASS]);

/** The brand-bearing classes OFF the allow-list — brand-window's `CLASS_TABLE` `null` entries, READ
 *  from that table rather than restated (the partition has one implementation): left mixed,
 *  never rewritten. `kv-key` arrives with them, so it has one spelling. Pinned against brand-window's
 *  own partition by tests/brand-window-involution.test.js. */
const BRAND_BEARING_DENIED = Object.freeze(
  Object.keys(CLASS_TABLE).filter((klass) => CLASS_TABLE[klass] === null),
);

/** Normalisable in a NON-key column, refused in a KEY column — `memories.source_id`
 *  is half of the UNIQUE index `idx_memories_source_unique`. */
const KEY_INELIGIBLE = Object.freeze(['slug-prefix']);

/**
 * The classes this module will rewrite IN PLACE — the injective, exactly invertible subset of the
 * translator's translatable set. DERIVED from brand-window's own allow-list, never
 * restated; the two exclusions are the criterion, not a second class list.
 *
 * @param {{inKey?: boolean}} [options] `inKey` is true for a column that is (or is half of) a key
 * @returns {string[]} in the class table's own order
 */
function normalisableClasses({ inKey = false } = {}) {
  return translationClasses().filter(
    (klass) => !NON_INVERTIBLE.includes(klass) && !(inKey && KEY_INELIGIBLE.includes(klass)),
  );
}

/** True when the migrator classes a cell of this class as brand-bearing at all: it is on the
 *  translator's allow-list, or it is one of the brand-bearing classes the translator denies. */
function isBrandBearing(klass) {
  return translationClasses().includes(klass) || BRAND_BEARING_DENIED.includes(klass);
}

/** The refusal payload, in the one shape this module produces. `reason` is carried
 *  only when there is one, so `{ok:false, code, column, value}` is the shape for a plain refusal. */
function refuse(code, column, value, reason) {
  const payload = { ok: false, code, column: column === undefined ? null : column, value };
  if (typeof reason === 'string' && reason) payload.reason = reason;
  return payload;
}

/**
 * Normalise ONE value of ONE declared class, from the peer's spelling to this build's.
 *
 * Total on `normalisableClasses()`; every other class returns the value UNCHANGED with
 * `applied:false` — never a best-effort rewrite. A brand ARGUMENT that is not a brand
 * literal (the prefix trap) is refused loudly instead of silently no-opped.
 *
 * @param {string} klass     a class name from the translator's partition
 * @param {*} value          the cell
 * @param {string} fromBrand the brand literal as stored (STORAGE_BRAND shape: no trailing dash)
 * @param {string} toBrand   the brand literal to present
 * @param {{inKey?: boolean}} [options] refuse rather than no-op when a KEY column is asked for a
 *        class that is only normalisable in a non-key column
 * @returns {{ok:true, value:*, applied:boolean}|{ok:false, code:string, column:null, value:*, reason:string}}
 */
function normaliseValue(klass, value, fromBrand, toBrand, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  // The class is judged FIRST, so "a non-normalisable class is never rewritten" holds whatever the
  // brand arguments are. Only a class this module WOULD normalise reaches the brand checks.
  if (!normalisableClasses().includes(klass)) {
    return { ok: true, value, applied: false };
  }
  // A caller that asks for normalisation OF A KEY COLUMN with a key-ineligible class is refused
  // loudly (the normaliser is never run against a key column), never silently no-opped.
  if (opts.inKey === true && KEY_INELIGIBLE.includes(klass)) {
    return refuse('key_column_not_normalisable', null, value);
  }
  // The rules and the brand-literal validation are brand-window's own (single implementation).
  const translated = translateValue(klass, value, fromBrand, toBrand);
  if (translated.ok) return { ok: true, value: translated.value, applied: translated.value !== value };
  // A brand ARGUMENT that is not a brand literal is a caller error: refuse, do not no-op.
  if (BRAND_PROBLEM_REASONS.includes(translated.reason)) {
    return refuse('brand_class_not_translatable', null, value, translated.reason);
  }
  // The rule cannot be applied invertibly on this value/pair: leave it — a best-effort
  // rewrite is exactly what this module forbids.
  return { ok: true, value, applied: false };
}

/**
 * Normalise one row's DECLARED columns, and REFUSE (never resolve) when a rewritten value is
 * identity-classed AND the target spelling already exists — the migrator's own constraint
 * refusal, not a new error type.
 *
 * The caller supplies the class declaration (the migrator's column manifest is not a payload file,
 * option B); an entry is a class string, or `{ class, inKey, normalise }`. A column the
 * declaration does not name is copied and is neither normalised nor residue.
 *
 * The `residue` names exactly the declared columns left mixed — the brand-bearing classes this
 * module will not rewrite — so a new mixed column is visible rather than silent.
 *
 * @param {string} table   the SQL table name (context only; nothing is read from it)
 * @param {object} row     column → value, as the store holds it
 * @param {{fromBrand:string,toBrand:string,declaration:object,keyColumns?:string[],
 *          existing?:(string[]|Set<string>|object)}} options
 *        `keyColumns` (or `inKey` on an entry) marks a column that is, or is half of, a key —
 *        excluded from slug-prefix normalisation. `existing` is the values already present
 *        (a column → values map, or one list), used for the collision refusal.
 * @returns {{ok:true, row:object, applied:string[], residue:string[]}
 *          |{ok:false, code:string, column:string|null, value:*, reason?:string}}
 */
function normaliseRow(table, row, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw new TypeError('brand-normalise normaliseRow: row must be a plain object');
  }
  const declaration = opts.declaration && typeof opts.declaration === 'object' ? opts.declaration : {};
  const keyColumns = new Set(Array.isArray(opts.keyColumns) ? opts.keyColumns : []);
  const { fromBrand, toBrand } = opts;

  // The brand pair is validated ONCE, before any column is read, so a prefix is refused loudly even
  // when the row's columns are all classes this module would leave alone.
  const brandProbe = translateValue('identity', '', fromBrand, toBrand);
  if (!brandProbe.ok && BRAND_PROBLEM_REASONS.includes(brandProbe.reason)) {
    return refuse('brand_class_not_translatable', null, null, brandProbe.reason);
  }

  const out = {};
  const applied = [];
  const residue = [];
  for (const [column, value] of Object.entries(row)) {
    const entry = declaration[column];
    const klass = typeof entry === 'string' ? entry : (entry && typeof entry === 'object' ? entry.class : undefined);
    if (typeof klass !== 'string' || !klass) {
      out[column] = value; // not declared: copied, neither normalised nor reported as residue
      continue;
    }
    const inKey = keyColumns.has(column) || (entry && typeof entry === 'object' && entry.inKey === true);
    const wants = entry && typeof entry === 'object' && entry.normalise === true;
    if (!normalisableClasses({ inKey }).includes(klass)) {
      // A caller that ASKS for a class the criterion excludes is refused loudly; a plain declaration
      // is left mixed and named as residue (the residue table is the golden).
      if (wants) {
        return refuse(
          KEY_INELIGIBLE.includes(klass) && inKey ? 'key_column_not_normalisable' : 'class_not_normalisable',
          column,
          value,
        );
      }
      out[column] = value;
      if (isBrandBearing(klass)) residue.push(column);
      continue;
    }
    const one = normaliseValue(klass, value, fromBrand, toBrand);
    if (!one.ok) return refuse(one.code, column, value, one.reason);
    // An identity rewrite whose target already exists collides on the primary key —
    // refuse and write nothing rather than fold two rows into one.
    if (one.applied && klass === 'identity' && valueExists(opts.existing, column, one.value)) {
      return refuse('identity_target_exists', column, value);
    }
    out[column] = one.value;
    if (one.applied) applied.push(column);
  }
  return { ok: true, row: out, applied, residue };
}

/** True when `value` already exists for `column`, per the caller-supplied `existing` (a column →
 *  values map, or a single list/Set of values). */
function valueExists(existing, column, value) {
  if (!existing) return false;
  const isMap = typeof existing === 'object' && !Array.isArray(existing) && !(existing instanceof Set);
  const values = isMap ? existing[column] : existing;
  if (!values) return false;
  if (values instanceof Set) return values.has(value);
  if (Array.isArray(values)) return values.includes(value);
  if (typeof values === 'object') return Object.prototype.hasOwnProperty.call(values, value);
  return false;
}

module.exports = {
  normalisableClasses,
  normaliseValue,
  normaliseRow,
  NORMALISE_CODES,
};

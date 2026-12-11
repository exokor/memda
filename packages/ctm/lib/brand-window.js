'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// The
// brand-window translator. During a mixed-build window exactly ONE node — the public-build one —
// translates rows as they cross its two edges, so the tools-build nodes never see a foreign
// spelling. The capability is present on every node and is inert until a window opens: with no
// window open the two brands are the same brand and every entry point here is the identity.
//
// WHAT THIS MODULE IS. A PURE module: no I/O, no clock, no process.env read, no store, no
// correspondence table, no alias registry, no dual write. Every export is a total function
// of its arguments; calling one twice with the same arguments returns equal output.
//
// THE ALLOW-LIST IS CLOSED. Translate ONLY the migrator's own lossless set — `identity`,
// `slug-prefix`, `slug-label`, `legacy-title` and the finite DDL-literal enum set. Everything else
// the migrator classes as brand-bearing (`tag`, `path`, `mcp-tokens`, `legacy-default` and the
// key-bearing `kv-key`) is NEVER rewritten by this module: on those classes a cell that already holds
// the target spelling is indistinguishable from a translated one, so a second pass is not idempotent
// (packages/installer/lib/migrate/maps.js:401 counts exactly that as `partial`). They are refused unless the
// caller declares the column carried verbatim ("carried verbatim and declared"), and the
// key-bearing class is refused with no override at all.
//
// FAIL CLOSED. Every non-ok result is a refusal carrying a named code from this module's closed
// set. There is no partial row, no best-effort rewrite and no override flag.
//
// The brain-member pair `memories.source` / `memories.source_id` sits in a UNIQUE index
// (packages/agent/brain.js:962,:1004) and a collision there is silent, so a caller's declaration may not mark
// either column translatable: `translateRow` refuses it on the DECLARATION — before any value is read,
// for every direction and every brand pair — with `key_column_declared_translatable`, naming the
// column. That reachability was measured, not assumed; see KEY_COLUMNS below and
// tests/brand-window-abuse.test.js.
//
// THE TRAP. The brand arguments are BRANDS (`memda`) — never PREFIXES (`memda-`).
// packages/shared/storage-brand.js:19 `BRAND_RE` ACCEPTS a trailing dash, so a prefix builds the regex
// `memda--` and rewrites NOTHING, silently (packages/shared/storage-brand.js:142-148). BRAND_RE is not changed
// (The migrator relies on its shape); the brand literal is validated at THIS module's boundary,
// so a dash-suffixed brand is refused loudly instead of no-opping.
//
// WHY THE RULES ARE LOCAL — the payload constraint, learned from the commit gate. The four
// non-identity rules are the migrator's, applied to the brand pair this call names — but they are
// IMPLEMENTED here rather than reached from `packages/installer/lib/migrate/maps.js`. The public runtime
// closure (`tools/check-public-runtime-closure.js`, driven by `packages/installer/scripts/build-template.js`)
// refuses a payload file whose relative load does not resolve INSIDE the payload, and the payload
// carries exactly ONE installer file — `packages/installer/lib/brand.js` — never `packages/installer/lib/migrate/**`.
// So these rules are derived from the brand TABLE (`packages/installer/lib/brand.js`: its brand objects, its
// `renameSpelling`, its keep-block literals) and never from a second hand-written spelling table, and
// tests/brand-window-involution.test.js PINS every one of them against the migrator's own
// `createMaps()` output over a shared corpus so the two cannot drift.
//
// The migrator's CLASS manifest (`packages/installer/lib/migrate/column-classes.json`) is not a contained
// payload file either, so a row's declared classes arrive from the caller (`options.manifest`); with
// no declaration nothing is translated and every non-inert row refuses `column_not_declared`.
// ─────────────────────────────────────────────────────────────────────────────

const { STORAGE_BRAND, normalizeStorageBrand, rebrandOriginId, rebrandVector } = require('@memda/shared/storage-brand');
// The brand table (packages/installer/lib/brand.js): this build's brand objects, the respelling rule the
// migrator derives every target spelling with, and the label/title literals the exact rules read. It
// is a contained payload file — the public runtime's only installer file (verified by running
// packages/installer/scripts/build-template.js; see the report).
const { LEGACY, CURRENT, renameSpelling } = require('create-memda/lib/brand');

/** The class whose cell IS a row key (`kv_store.key`, PRIMARY KEY) — the one deny-listed
 *  class the window must never carry and never rewrite. The migrator's own collision rule
 *  (packages/installer/lib/migrate/kv-collision.js:1-3) covers this class and only this class; the window
 *  offers no resolution for it, so `carry` does not override it. */
const KEY_CLASS = 'kv-key';

/** The DDL-literal class: a rule over a finite enum set rather than a class of the column manifest
 *  (maps.js `makeDdlLiteralMap:521-523` → verify.js `makeDdlLiteralRule:958-985`). */
const DDL_LITERAL_CLASS = 'ddl-literal';

/**
 * The brain-member columns that sit together in a UNIQUE index, so a translated key
 * collides — `CREATE UNIQUE INDEX idx_memories_source_unique ON memories(source, source_id)`
 * (packages/agent/brain.js:962,:1004). The class source classes them `tag` and `slug-prefix`
 * (packages/installer/lib/migrate/column-classes.json), and `slug-prefix` IS on the allow-list — so a caller
 * whose declaration marks either column translatable would have this module rewrite a key column.
 * A collision is SILENT (packages/agent/brain/brain-sync-v2.js:308-313 `INSERT OR IGNORE` no-ops; :795-807
 * the receiver drops the row as `memory_identity_conflict`; packages/agent/brain.js:938-957
 * `dedupeMemorySourceRows` deletes one), which is why the DECLARATION is refused rather than the row:
 * the check below fires before any value is read, so no particular row, direction or brand pair can
 * re-open the hole. The pair is named here (table → columns) rather than read from the migrator's class
 * manifest, because `packages/installer/lib/migrate/**` is not a contained payload file of the public runtime
 * closure — the caller's declaration is the only class source this module has.
 */
const KEY_COLUMNS = Object.freeze(new Map([
  ['memories', Object.freeze(['source', 'source_id'])],
]));

/** The closed refusal-code set. Nothing outside it is ever produced by this module. */
const REFUSAL_CODES = Object.freeze([
  'column_not_declared',
  'brand_class_not_translatable',
  'brand_pair_identity',
  'storage_brand_mismatch',
]);

/** The two brand-header facts the truth table publishes (packages/shared/storage-brand.js:100-118). */
const BRAND_HEADER_FACTS = Object.freeze(['absent', 'differs']);

// ─────────────────────────────────────────────────────────────────────────────
// The class table: what this module does with one declared class, and the rule it applies.
//
//   { rule, brandFields }  a rule this module implements, and the brand-table fields it reads. A class
//                          whose fields this build's brand table stops carrying leaves
//                          `translationClasses()` — the derivation, re-rooted on the brand table
//                          because the migrator's class manifest is not a containing payload file.
//   null                   brand-bearing but NOT lossless: refused, never rewritten.
//   'copy'                 not brand-bearing at all: the cell is copied.
//
// tests/brand-window-involution.test.js pins the three groups against the migrator's own class → rule
// registry (maps.js `createMaps().leafMaps`) and its own column manifest, so this table cannot drift
// from the migrator's notion of brand-bearing-ness.
// ─────────────────────────────────────────────────────────────────────────────
const CLASS_TABLE = Object.freeze({
  identity: { rule: identityRule, brandFields: ['identityPrefix'] },
  'slug-prefix': { rule: slugPrefixRule, brandFields: ['stateDirId', 'spellings'] },
  'slug-label': { rule: slugLabelRule, brandFields: ['projectEntryLabel', 'spellings'] },
  'legacy-title': { rule: legacyTitleRule, brandFields: ['generatedSessionTitle', 'spellings'] },
  [DDL_LITERAL_CLASS]: { rule: ddlLiteralRule, brandFields: ['spellings'] },
  tag: null,
  path: null,
  'mcp-tokens': null,
  [KEY_CLASS]: null,
  'legacy-default': null,
  plain: 'copy',
  semantic: 'copy',
  secret: 'copy',
  json: 'copy',
  derived: 'copy',
  source_path: 'copy',
});

/** True when the migrator classes a cell of this class as brand-bearing at all. */
function isBrandBearing(klass) {
  const entry = CLASS_TABLE[klass];
  return entry === null || (typeof entry === 'object' && entry !== null);
}

/** True when this brand object carries a usable value for one field the rules read. */
function brandFieldOk(brand, field) {
  if (!brand || typeof brand !== 'object') return false;
  const value = brand[field];
  if (field === 'spellings') return Array.isArray(value) && value.length > 0 && value.every((s) => typeof s === 'string');
  return typeof value === 'string' && value.length > 0;
}

// Derivations are cached per input OBJECT (a WeakMap keyed by the caller's manifest), so a 10 000-row
// batch walks the manifest once while two calls with equal arguments still return equal output.
const inventoryCache = new WeakMap();
const columnCache = new WeakMap();
let bareCache = null;

/**
 * The allow-list, DERIVED at call time — never restated as a literal list.
 *
 * A class is on it only while BOTH hold:
 *   (a) this build's brand table can express its rule (every `brandFields` entry present on both
 *       sides — a brand object that stops carrying `generatedSessionTitle` really does take
 *       `legacy-title` off the list, and the rule really does stop being expressible); and
 *   (b) when the caller supplies the migrator's class manifest, the manifest still classes something
 *       with it (the tools-side form; a payload caller has no manifest and skips (b)).
 *
 * @param {{dbs?:object}} [manifest] the migrator's column-classes.json, when the caller has it
 * @returns {string[]} the lossless classes, in the class table's own order.
 */
function translationClasses(manifest) {
  if (!manifest) {
    if (!bareCache) bareCache = derivedClasses(null);
    return bareCache.slice();
  }
  const key = manifest && typeof manifest === 'object' ? manifest : null;
  if (key && !inventoryCache.has(key)) inventoryCache.set(key, derivedClasses(key));
  return (key ? inventoryCache.get(key) : derivedClasses(null)).slice();
}

/** The derivation itself. */
function derivedClasses(manifest) {
  const inventory = manifest ? manifestClasses(manifest) : null;
  return Object.keys(CLASS_TABLE).filter((klass) => {
    const entry = CLASS_TABLE[klass];
    if (!entry || typeof entry !== 'object') return false;
    // (b) the manifest's own inventory — except the DDL-literal class, which is a rule over SQL text
    // rather than a class any column of the manifest carries.
    if (inventory && klass !== DDL_LITERAL_CLASS && !inventory.has(klass)) return false;
    return entry.brandFields.every((field) => brandFieldOk(LEGACY, field) && brandFieldOk(CURRENT, field));
  });
}

/** Every class string the migrator's manifest uses, when a caller supplies it. */
function manifestClasses(manifest) {
  const found = new Set();
  for (const payload of Object.values((manifest && manifest.dbs) || {})) {
    for (const columns of Object.values((payload && payload.tables) || {})) {
      if (!columns || typeof columns !== 'object') continue;
      for (const [column, value] of Object.entries(columns)) {
        if (column.startsWith('$')) continue; // $regenerable-style metadata, never a column class
        found.add(manifestClassOf(value));
      }
    }
  }
  return found;
}

/** The class string of one manifest entry: a bare class, or `{ class, paths, rest }`. */
function manifestClassOf(entry) {
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object' && typeof entry.class === 'string') return entry.class;
  return null;
}

/**
 * table → column → Set(class), over every database of the supplied manifest. A table name is not
 * unique to one database (13 `usage_*` tables class one column `semantic` in telemetry.db and `tag`
 * in the brain database), so the manifest is merged by table NAME and a column keeps every
 * declaration; a column the databases disagree on is refused rather than guessed.
 */
function manifestColumns(manifest) {
  const key = manifest && typeof manifest === 'object' ? manifest : null;
  if (key && columnCache.has(key)) return columnCache.get(key);
  const byTable = new Map();
  for (const payload of Object.values((manifest && manifest.dbs) || {})) {
    for (const [table, columns] of Object.entries((payload && payload.tables) || {})) {
      if (!columns || typeof columns !== 'object') continue;
      if (!byTable.has(table)) byTable.set(table, new Map());
      const target = byTable.get(table);
      for (const [column, entry] of Object.entries(columns)) {
        if (column.startsWith('$')) continue; // $regenerable-style metadata, never a column
        if (!target.has(column)) target.set(column, new Set());
        target.get(column).add(manifestClassOf(entry));
      }
    }
  }
  if (key) columnCache.set(key, byTable);
  return byTable;
}

// ─────────────────────────────────────────────────────────────────────────────
// The four local rules — each the migrator's own shape, over the brand pair this call names.
// ─────────────────────────────────────────────────────────────────────────────

/** `identity` (packages/shared/storage-brand.js:142-148, the migrator's identityPrefix rule byte for byte):
 *  `<from>-` is replaced at a token start only — not preceded by [A-Za-z0-9_.-], followed by
 *  [A-Za-z0-9] — anywhere in the value. The brand literals ARE this rule's arguments. */
function identityRule(fromBrand, toBrand) {
  return (text) => rebrandOriginId(text, fromBrand, toBrand);
}

/** `slug-prefix` (maps.js makeSlugPrefixMap:319-330): a cell whose value STARTS WITH `<slug>:` keeps
 *  everything after that prefix and gets the target brand's slug. `to` is the migrator's own
 *  respelling of `from`, never a literal this module spells. A real conversation value is
 *  `peer-sync:<origin>:<sessionId>`, which does not start with the slug — the rule is a no-op on it. */
function slugPrefixRule(fromBrand, toBrand) {
  const from = fromBrand.stateDirId;
  const to = exactTarget(from, fromBrand, toBrand);
  if (typeof from !== 'string' || !from || to === null) return null;
  const prefix = `${from}:`;
  const replacement = `${to}:`;
  return (text) => (text.startsWith(prefix) ? replacement + text.slice(prefix.length) : text);
}

/** `slug-label` (maps.js makeSlugLabelMap:300-311): EXACT equality on the brand's synthetic
 *  project-entry label. A value that merely CONTAINS the label is owner content, untouched. */
function slugLabelRule(fromBrand, toBrand) {
  return exactRule(fromBrand.projectEntryLabel, exactTarget(fromBrand.projectEntryLabel, fromBrand, toBrand));
}

/** `legacy-title` (maps.js makeLegacyTitleMap:281-292): EXACT equality on the generated default
 *  session title. Owner-written titles are never rewritten. */
function legacyTitleRule(fromBrand, toBrand) {
  return exactRule(fromBrand.generatedSessionTitle, exactTarget(fromBrand.generatedSessionTitle, fromBrand, toBrand));
}

/**
 * `ddl-literal` (maps.js makeDdlLiteralMap:521-523 → verify.js makeDdlLiteralRule:958-985): a quoted
 * SQL literal is rewritten exactly where the brand-token substitution rewrites it, and NOTHING else in
 * the SQL is touched — not an object name, not a comment, not the text between two literals.
 *
 * KNOWN DIFFERENCE FROM THE MIGRATOR, named rather than hidden (the parity test pins it): the
 * migrator's value map additionally HOLDS its KEEP spans (maps.js:96-107 — the legacy dev session id,
 * the `<brand>-oss`/`<brand>-private` repository names, a `wallet`-shaped word, the session-id shape).
 * Those spans exist so a DATA MOVE does not rename a string the export must keep spelling the legacy
 * way; this class exists
 * for the finite enum set a column's own CHECK/DEFAULT names, whose members are bare brand tokens. A
 * literal holding a KEEP string is therefore rewritten here and held there.
 */
function ddlLiteralRule(fromBrand, toBrand) {
  const literal = /'(?:[^']|'')*'/g;
  const unquote = (quoted) => quoted.slice(1, -1).replace(/''/g, "'");
  const quote = (text) => `'${String(text).replace(/'/g, "''")}'`;
  return (sql) => sql.replace(literal, (quoted) => {
    const text = unquote(quoted);
    const mapped = renameSpelling(text, fromBrand.spellings, toBrand.spellings);
    return typeof mapped === 'string' && mapped !== text ? quote(mapped) : quoted;
  });
}

/** The migrator's respelled target for one literal: `renameSpelling(value, from, to)` — the same
 *  construction maps.js uses to derive a rule's `to` from the brand pair. */
function exactTarget(value, fromBrand, toBrand) {
  if (typeof value !== 'string' || !value) return null;
  const to = renameSpelling(value, fromBrand.spellings, toBrand.spellings);
  return typeof to === 'string' && to ? to : null;
}

/** A rule that rewrites one exact literal and copies everything else (maps.js's exact-equality shape). */
function exactRule(from, to) {
  if (typeof from !== 'string' || !from || typeof to !== 'string' || !to) return null;
  return (text) => (text === from ? to : text);
}

/** `__<brand>__`, derived from the migrator's own label literal by substituting the migrator's own
 *  brand token (`packages/installer/lib/brand.js` LEGACY.projectEntryLabel / LEGACY.stateDirId) — the rule
 *  makeSlugLabelMap applies. Never a second hand-written label table. */
function labelFor(brand) {
  return renameSpelling(LEGACY.projectEntryLabel, [LEGACY.stateDirId], [brand]);
}

// ─────────────────────────────────────────────────────────────────────────────
// Brand plumbing
// ─────────────────────────────────────────────────────────────────────────────

/** Why a brand argument cannot be used, or null when it is a brand literal.
 *
 * A PREFIX (`memda-`) is the trap this exists for: BRAND_RE accepts it, `rebrandOriginId` then builds
 * the regex `memda--` and rewrites nothing, silently. The check runs BEFORE the arguments are
 * normalized, because normalizeStorageBrand() would hand the dash-suffixed literal straight back. */
function brandProblem(brand) {
  if (typeof brand !== 'string') return 'brand_not_a_string';
  if (brand !== brand.trim() || brand.length === 0) return 'brand_not_a_literal';
  if (brand.endsWith('-')) return 'brand_is_a_prefix';
  if (normalizeStorageBrand(brand) !== brand) return 'brand_not_a_literal';
  return null;
}

/** The build's own brand objects — the migrator's table, which is the single source of "what brand is
 *  this node" (packages/shared/storage-brand.js:15, :32-42). */
function resolveBuildBrand(brand) {
  const tokens = (brandObj) => {
    const out = new Set();
    for (const value of [brandObj.stateDirId, brandObj.identityPrefix, brandObj.homeDirName]) {
      if (typeof value === 'string' && value) out.add(value.replace(/^-+|-+$/g, '').replace(/^\./, ''));
    }
    for (const spelling of brandObj.spellings || []) {
      if (typeof spelling === 'string' && spelling) out.add(spelling.toLowerCase());
    }
    return out;
  };
  if (tokens(LEGACY).has(brand)) return LEGACY;
  if (tokens(CURRENT).has(brand)) return CURRENT;
  return null;
}

/** The brand-object pair the pure substitution rules read, built from the literals themselves (each
 *  side carries the literal in the fields its rule reads, and the migrator's label/title literals are
 *  derived from the brand table above). */
function literalPair(fromBrand, toBrand) {
  const side = (brand) => ({
    stateDirId: brand,
    identityPrefix: `${brand}-`,
    projectEntryLabel: labelFor(brand),
    spellings: [brand],
  });
  return { from: side(fromBrand), to: side(toBrand) };
}

/** The migrator's rule for one class, over the brand pair this call names. */
function valueMapFor(klass, fromBrand, toBrand) {
  if (klass === 'identity') return { ok: true, value: identityRule(fromBrand, toBrand) };
  if (klass === 'slug-prefix' || klass === 'slug-label') {
    // Pure brand-token substitutions (`<brand>:<id>`, `__<brand>__`): the target is the migrator's own
    // respelling of the source, so a literal pair expresses them exactly.
    const pair = literalPair(fromBrand, toBrand);
    const rule = CLASS_TABLE[klass].rule(pair.from, pair.to);
    return rule ? { ok: true, value: rule } : { ok: false, reason: 'brand_not_in_the_migrators_label_table' };
  }
  // `legacy-title` and the DDL-literal enum set are spelled by the migrator's own brand table (the
  // generated default title is `Memda session`, not the legacy build's own), so their target can only come
  // from that table — never from a casing rule invented here.
  const from = resolveBuildBrand(fromBrand);
  const to = resolveBuildBrand(toBrand);
  if (!from || !to) return { ok: false, reason: 'brand_not_in_this_build_brand_table' };
  if (klass === 'legacy-title' || klass === DDL_LITERAL_CLASS) {
    const rule = CLASS_TABLE[klass].rule(from, to);
    return rule ? { ok: true, value: rule } : { ok: false, reason: 'brand_table_cannot_express_the_rule' };
  }
  return { ok: false, reason: 'class_not_on_the_allow_list' };
}

/**
 * Translate ONE value of a known class. Total on the allow-list.
 *
 * Invariant: translateValue(k, translateValue(k, v, a, b).value, b, a).value === v for every value this
 * function ACCEPTS. The property is ENFORCED here, not assumed: a value whose rewrite this brand pair
 * cannot round-trip is refused with a named code instead of being handed on, because the whole
 * design rests on the rewrite being reversible. `legacy-title` (and the DDL-literal class) under
 * the export's brand pair is the case that needs this: the migrator's respelling map is keyed by
 * SPELLING and collapses the export's duplicate current spellings, so read backwards it lands on
 * `Memda session`, not on the legacy build's own title. See the report and the involution
 * test.
 *
 * @param {string} klass    one of translationClasses()
 * @param {*} value         the cell
 * @param {string} fromBrand the brand literal as stored (STORAGE_BRAND shape: no trailing dash)
 * @param {string} toBrand   the brand literal to present
 * @param {{dbs?:object}} [manifest] the caller's class declaration, when it has one
 * @returns {{ok:true,value:*}|{ok:false,code:string,column:null,value:*,reason:string}}
 */
function translateValue(klass, value, fromBrand, toBrand, manifest) {
  if (!translationClasses(manifest).includes(klass)) return refuse('brand_class_not_translatable', null, value, 'class_not_on_the_allow_list');
  const problem = brandProblem(fromBrand) || brandProblem(toBrand);
  if (problem) return refuse('brand_class_not_translatable', null, value, problem);
  if (fromBrand === toBrand) return { ok: true, value };
  // A cell with no text carries: nothing in it can spell a foreign brand, so the rule's own answer is
  // the value itself ('' and NULL alike). A non-text value in a brand-classed column is a shape this
  // rule cannot judge, and is refused rather than coerced.
  if (value === null || value === undefined) return { ok: true, value };
  if (typeof value !== 'string') return refuse('brand_class_not_translatable', null, value, 'value_not_translatable_text');

  const map = valueMapFor(klass, fromBrand, toBrand);
  if (!map.ok) return refuse('brand_class_not_translatable', null, value, map.reason);
  const mapped = map.value(value);
  if (mapped === value) return { ok: true, value };
  const back = valueMapFor(klass, toBrand, fromBrand);
  if (!back.ok || back.value(mapped) !== value) {
    return refuse('brand_class_not_translatable', null, value, 'translation_is_not_involutive');
  }
  return { ok: true, value: mapped };
}

/**
 * Translate ONE row for one channel. The row is a plain object of column → value, exactly
 * as the transport holds it.
 *
 * @param {'outbound'|'inbound'} direction local → peer, or peer → local
 * @param {string} table   the SQL table name
 * @param {object} row     the row as the transport holds it
 * @param {{fromBrand?:string,toBrand?:string,manifest?:object,carry?:string[]}} [options]
 *        `fromBrand` defaults to this build's brand and `toBrand` to `fromBrand`, so a caller with no
 *        window open gets the row back unchanged. `manifest` is the caller's CLASS DECLARATION
 *        for the row's columns (the migrator's column-classes.json shape): with none, nothing is
 *        declared and every non-inert row refuses `column_not_declared` — a column is never
 *        translated on a guess. `carry` names the columns whose brand-bearing class the caller
 *        DECLARES as carried verbatim ("carried verbatim and declared"); a column not named
 *        there is refused when its class is brand-bearing and off the allow-list.
 * @returns {{ok:true,row:object,applied:string[],carried:string[]}
 *          |{ok:false,code:string,column:string|null,value:*,reason:string}}
 */
function translateRow(direction, table, row, options = {}) {
  if (direction !== 'outbound' && direction !== 'inbound') {
    throw new TypeError(`brand-window translateRow: direction must be 'outbound' or 'inbound', got ${String(direction)}`);
  }
  // A caller that passes nothing usable gets this build's own brand on both sides — the inert path —
  // rather than a crash inside a sync leg.
  const opts = options && typeof options === 'object' ? options : {};
  const fromBrand = opts.fromBrand === undefined ? STORAGE_BRAND : opts.fromBrand;
  const toBrand = opts.toBrand === undefined ? fromBrand : opts.toBrand;
  const problem = brandProblem(fromBrand) || brandProblem(toBrand);
  if (problem) return refuse('brand_class_not_translatable', null, null, problem);
  // The pair that resolves to the same brand on both sides is the inert case the whole design rests on
  // — the row crosses byte-identically and nothing is applied.
  if (fromBrand === toBrand) return { ok: true, row, applied: [], carried: [] };
  if (!row || typeof row !== 'object' || Array.isArray(row)) return refuse('column_not_declared', null, null, 'row_not_an_object');

  const declared = manifestColumns(opts.manifest).get(table);
  if (!declared) return refuse('column_not_declared', null, null, 'table_not_declared');
  // A declaration that marks a brain-member key column translatable is refused HERE — on
  // the declaration itself, before any value is read, for every direction and every brand pair (see
  // KEY_COLUMNS). No row can re-open the hole, and a declaration that classes these columns off the
  // allow-list, carries them, or omits them is untouched.
  const keyColumn = keyColumnDeclaredTranslatable(table, declared);
  if (keyColumn) return refuse('brand_class_not_translatable', keyColumn, null, 'key_column_declared_translatable');
  const carry = new Set(Array.isArray(opts.carry) ? opts.carry : []);

  const out = {};
  const applied = [];
  const carried = [];
  for (const [column, value] of Object.entries(row)) {
    const classes = declared.get(column);
    if (!classes) return refuse('column_not_declared', column, value, 'column_not_declared');
    const klass = pickClass(classes);
    if (klass === null) return refuse('column_not_declared', column, value, 'conflicting_class_declaration');
    const disposition = dispositionOf(klass);
    if (disposition === 'undeclared') return refuse('column_not_declared', column, value, 'class_not_declared');
    if (disposition === 'translate') {
      const translated = translateValue(klass, value, fromBrand, toBrand, opts.manifest);
      if (!translated.ok) return refuse(translated.code, column, value, translated.reason);
      out[column] = translated.value;
      if (translated.value !== value) applied.push(klass);
      continue;
    }
    // A carried declaration is honoured for the brand-bearing content classes — never for the
    // key-bearing class, which has no safe carry: `key_column_class_not_translatable`.
    if (disposition === 'copy' || (disposition === 'brand-bearing-denied' && klass !== KEY_CLASS && carry.has(column))) {
      out[column] = value;
      if (isBrandBearing(klass)) carried.push(klass);
      continue;
    }
    // A brand-bearing class off the allow-list, and a key-bearing class with no override at all: the
    // window has no safe resolution to offer, so it refuses rather than carrying a foreign spelling
    // into a row the peer will write.
    return refuse('brand_class_not_translatable', column, value, klass === KEY_CLASS ? 'key_column_class_not_translatable' : 'class_not_declared_verbatim');
  }
  return { ok: true, row: out, applied, carried };
}

/** The disposition of a declared class, in the row pass's own vocabulary. */
function dispositionOf(klass) {
  const entry = CLASS_TABLE[klass];
  if (entry === undefined) return 'undeclared';
  if (entry === null) return 'brand-bearing-denied';
  if (entry === 'copy') return 'copy';
  return 'translate';
}

/** One declaration wins; a column whose databases disagree is refused (never guess). */
function pickClass(classes) {
  if (classes.size === 1) return classes.values().next().value;
  const brandBearing = [...classes].filter((klass) => klass && isBrandBearing(klass));
  return brandBearing.length === 1 ? brandBearing[0] : null;
}

/**
 * The key column of `table` whose DECLARATION marks it translatable, or null.
 *
 * A column is "marked translatable" exactly when the caller's declaration gives it a class whose
 * disposition is `translate` — a class on the allow-list, `dispositionOf() === 'translate'`. Nothing
 * else fires: a declaration that classes the column off the allow-list (fenced/verbatim), one that
 * carries it, or one that names neither column is untouched. A declaration the databases disagree
 * about (`pickClass() === null`) is left to the row pass's own `conflicting_class_declaration`.
 */
function keyColumnDeclaredTranslatable(table, declared) {
  const columns = KEY_COLUMNS.get(table);
  if (!columns) return null;
  for (const column of columns) {
    const classes = declared.get(column);
    if (!classes) continue; // absent from the declaration: nothing is asked of this column
    const klass = pickClass(classes);
    if (klass === null) continue; // a conflicting declaration refuses by its own code
    if (dispositionOf(klass) === 'translate') return column;
  }
  return null;
}

/**
 * The version-vector half: `rebrandVector` over the brand pair this call
 * names, with the same brand-not-prefix trap.
 *
 * @param {object} vector   origin → counter
 * @param {'outbound'|'inbound'} direction
 * @returns {{ok:true,value:object}|{ok:false,code:string,column:null,value:*,reason:string}}
 */
function translateVector(vector, direction, fromBrand, toBrand) {
  if (direction !== 'outbound' && direction !== 'inbound') {
    throw new TypeError(`brand-window translateVector: direction must be 'outbound' or 'inbound', got ${String(direction)}`);
  }
  const problem = brandProblem(fromBrand) || brandProblem(toBrand);
  if (problem) return refuse('brand_class_not_translatable', null, vector, problem);
  if (!vector || typeof vector !== 'object' || Array.isArray(vector)) {
    return refuse('brand_class_not_translatable', null, vector, 'vector_not_an_object');
  }
  // The direction names which way the pair is read: outbound is local → peer, inbound is peer → local.
  const pair = direction === 'outbound' ? [fromBrand, toBrand] : [toBrand, fromBrand];
  return { ok: true, value: rebrandVector(vector, pair[0], pair[1]) };
}

/**
 * The refusal payload: the shared shape, so the reason ring and the replication line render
 * it with no new formatter. Both sides are always reported — never a bare boolean, never one side.
 *
 * @param {{code:string,mine?:string|null,theirs?:string|null,status?:number,brandHeader?:string}} input
 * @returns {{code:string,mine:string,theirs:string|null,status?:number,brandHeader?:string}}
 */
function brandWindowRefusal(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const code = REFUSAL_CODES.includes(source.code) ? source.code : 'brand_class_not_translatable';
  const payload = { code, mine: mineOf(source.mine), theirs: theirsOf(source.theirs) };
  // The same closed filter lib/replication-outcomes.js `refusalFacts()` applies: a positive integer
  // status, and one of the two brand-header facts. Anything else never reaches the ring.
  const status = Number(source.status);
  if (Number.isSafeInteger(status) && status > 0) payload.status = status;
  if (BRAND_HEADER_FACTS.includes(source.brandHeader)) payload.brandHeader = source.brandHeader;
  return payload;
}

/** This side's brand: normalized, and this build's brand when nothing usable was given. */
function mineOf(brand) {
  return normalizeStorageBrand(brand) || STORAGE_BRAND;
}

/** The peer's brand, or null when the peer presented none (the truth table's `theirs: null`). */
function theirsOf(brand) {
  const peer = normalizeStorageBrand(brand);
  return peer || null;
}

/** One refusal, in the module's one shape. */
function refuse(code, column, value, reason) {
  return { ok: false, code, column: column === undefined ? null : column, value, reason };
}

// CLASS_TABLE is exported so the in-place normaliser READS the class partition instead of
// restating it: `lib/brand-normalise.js` derives its brand-bearing-off-the-allow-list set from this
// table's own `null` entries rather than carrying a second copy of the five class names.
// The export is ADDITIVE — the object is already
// frozen and nothing in this module reads the export list, so its own behaviour is unchanged.
module.exports = {
  translationClasses,
  translateValue,
  translateRow,
  translateVector,
  brandWindowRefusal,
  CLASS_TABLE,
  REFUSAL_CODES,
  KEY_CLASS,
  DDL_LITERAL_CLASS,
};

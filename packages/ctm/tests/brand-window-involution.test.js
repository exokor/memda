'use strict';

// The involution property.
//
// translateValue(k, translateValue(k, v, a, b).value, b, a).value === v for every ACCEPTED value
//
// over a GENERATED corpus (ids with a brand token at a token start, bare uuids, the brand token
// mid-string, a brand-like token preceded by [A-Za-z0-9_.-], the empty string, non-strings, very long
// values), plus the halves of the allow-list contract that are not a property
// every class off the allow-list refuses with a named code — never `ok: true`
// fromBrand === toBrand returns the row unchanged with applied
// a dash-suffixed brand is REFUSED, not silently no-opped
// the module is pure — asserted against its own source
// translationClasses is DERIVED, not restated
//
// THE RULES ARE LOCAL (the public-runtime-closure constraint; see the module header). This file is the
// PIN that keeps them from drifting: it re-implements nothing, and drives the migrator's own
// `createMaps()` over a shared corpus to prove the local rules equal it — where the local rule accepts.
// Tests are not part of the public runtime closure, so requiring `packages/installer/lib/migrate/maps.js` and
// the class manifest HERE is allowed (the payload carries neither; verified with
// `node packages/installer/scripts/build-template.js`).
//
// Two brand pairs are exercised over the same corpus:
//   * `A` -> `B`, the two brand literals this file reads OFF THE BRAND TABLE (see the derivation below;
//     `A` is this build's own brand as the tools tree spells it, `B` the spelling the OSS export
//     renames it to — both of the STORAGE_BRAND shape). `identity`, `slug-prefix` and `slug-label` are
//     pure brand-token substitutions and translate under them directly.
//   * this build's own pair, taken from packages/installer/lib/brand.js. `legacy-title` and the DDL-literal
//     enum set are spelled by the migrator's own table (the generated default title is the table's
//     long hyphenated spelling + ` session`, not its bare token), so their target can only come from
//     that table; the second half
//     of this file re-loads the module against an export-shaped table (the idiom
//     packages/installer/tests/migrate-maps.test.js uses with `createMaps({ current: EXPORT_CURRENT })`).

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Tests may reach the migrator's modules: they are not part of the public runtime closure.
const mapsApi = require('create-memda/lib/migrate/maps');
const MANIFEST = require('create-memda/lib/migrate/column-classes.json');
// The A4 readers (packages/ctm/bin/ctm-server-source.js): a link entry (brain.js, api-prompts.js) reads
// back as its joined logical text, any other file as itself — the idiom the sibling source-reading tests
// use — so a source assertion sees the same code whichever layout the codemod produced.
const { readCtmSource } = require('./helpers/ctm-server-source');

const WINDOW_PATH = path.join(__dirname, '..', 'lib', 'brand-window.js');
const windowApi = require('../lib/brand-window');

// The monorepo root and the Memda project directory, taken from the TREE'S OWN resolvers rather than
// spelled here: a literal 'memda' segment is renamed by the OSS export (the same rename that moved
// every brand literal in this file), and layout-literal-lint refuses one in a test. `repo-root`'s
// `resolveRepoRoot` walks up to the manifest carrying the runtime marker and its `resolveAgentDir`
// probes that tree's own candidate directories, so both answer the same paths in either layout.
//
// Both come from `repo-root` rather than `tools/lib-repo-layout`: this file needs the root only to name
// the project directory, and a test reaching the layout table for that alone puts it one file over the
// 25% hub ceiling (tools/test-reach-lint.js). Reach is a property of the importer, not of the data.
const REPO_ROOT = require('@memda/shared/repo-root').resolveRepoRoot(__dirname);
const MEMDA_DIR = path.relative(REPO_ROOT, require('@memda/shared/repo-root').resolveAgentDir(REPO_ROOT));

// The
// in-place normaliser. Pure, wired to nothing, and its class partition is brand-window's own — so
// this file is where both are pinned (see the tests at the end).
const NORMALISE_PATH = path.join(__dirname, '..', 'lib', 'brand-normalise.js');
const normaliseApi = require('../lib/brand-normalise');

// The brand table (`packages/installer/lib/brand.js`) and the brand spellings this file needs out of it.
// `LEGACY` sits inside the table's KEEP-block directive, so it is byte-identical in the tools tree and
// in the OSS export, while a brand literal written at a call site here is REWRITTEN by the export --
// which is what used to collapse the pair below onto one brand (`fromBrand === toBrand`) and turn
// every probe in this file into the INERT case. The table's two spelling lists are position-aligned,
// so the pairing is the table's own and the export's own substitution derives `B` from `A`.
const brandTable = require('create-memda/lib/brand');
const LEGACY = brandTable.LEGACY;

/** The brand literal the migrator rewrites FROM — this build's own brand, as the tools tree spells it. */
const A = LEGACY.stateDirId;
/** The brand literal the export renames `A` to. Differs from `A` in BOTH layouts, or every probe below
 *  would be the inert pair (`translateValue` returns the value unchanged, `applied` is empty). */
const B = brandTable.renameSpelling(A, LEGACY.spellings, LEGACY.ossBrandSpellings);
/** The legacy brand's own hyphenated lower-case spelling, found BY SHAPE in the table's list rather
 * than written out: the migrator's respelling map collapses it onto the bare token, which is the
 * non-invertible case the parity and tests below measure. */
const LEGACY_DASH = LEGACY.spellings.find((spelling) => spelling === spelling.toLowerCase() && spelling.includes('-'));
/** The legacy brand's generated default session title (`LEGACY.generatedSessionTitle`, keep block). */
const LEGACY_TITLE = LEGACY.generatedSessionTitle;
/** The brand-LIKE word maps.js's KEEP list holds out of a data move — the legacy brand followed by a
 *  suffix, not a bare brand token. It is the one
 *  shape the window's position-aligned `ddl-literal` rule still rewrites while the migrator holds it.
 *  Read from the one legacy module's own `keepSpanSources` rather than written out: a literal here
 *  would embed the product's former brand, which the OSS export respells, so the shape would stop
 *  spelling the legacy brand and the parity assertion would pin a hold that never happens. */
const LEGACY_NAMES = require('create-memda/lib/legacy-names');
const BRAND_LIKE = LEGACY_NAMES.KEEP_SPAN_SOURCES
  .map(({ source }) => source)
  .find((source) => source !== LEGACY_NAMES.DEV_SESSION_ID_SOURCE && source !== LEGACY_NAMES.REPO_NAME_SOURCE);
assert.ok(BRAND_LIKE, 'the legacy module names a brand-like KEEP span beyond its two derived ones');

// The closed refusal-code set this module publishes: every failure carries one of these.
const CLOSED_CODES = ['column_not_declared', 'brand_class_not_translatable', 'brand_pair_identity', 'storage_brand_mismatch'];

// The deny-listed classes — brand-bearing, off the allow-list.
const DENY_LISTED = ['tag', 'path', 'mcp-tokens', 'kv-key', 'legacy-default'];

// A deterministic generator: the corpus is GENERATED, and a failure is reproducible (no clock, no
// Math.random — two runs generate the same values).
function generator(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state;
  };
}

const hex = (n, next) => Array.from({ length: n }, () => (next() % 16).toString(16)).join('');

/** The corpus for one class, generated from the named shapes. */
function corpusFor(klass) {
  const next = generator(klass.length * 7919 + 13);
  const out = [];
  for (let i = 0; i < 40; i += 1) {
    const uuid = `${hex(8, next)}-${hex(4, next)}-${hex(4, next)}-${hex(4, next)}-${hex(12, next)}`;
    if (klass === 'identity') {
      out.push(
        `${A}-${uuid}`,                        // the brand prefix at a token start
        uuid,                                  // a bare uuid: nothing to rebrand
        `brain/${A}-${uuid}/row`,              // the brand token mid-string, after a '/'
        `x.${A}-${uuid}`,                      // preceded by '.', so NOT a token start
        `x_${A}-${uuid}`,                      // preceded by '_'
        `${A}_${uuid}`,                        // the brand spelling, but no `-`: not the rule's shape
        `wallet-${uuid}`,                      // a brand-LIKE token: never rewritten
        `café/${A}-${uuid}`,                   // non-ASCII neighbours
        '',                                    // the empty string
        `${A}-${uuid}`.repeat(200),            // a very long value
      );
      continue;
    }
    if (klass === 'slug-prefix') {
      out.push(
        `${A}:${uuid}`,                        // the conversation-source shape
        `${A}:${uuid}:turn`,                   // a ':' inside the id is the id's own text
        `peer-sync:${A}-${uuid}:${uuid}`,      // The real conversation value, a NO-OP for this rule
        `${uuid}`,                             // no prefix at all
        `${A}-${uuid}`,                        // the brand token without the ':' separator
        '',
      );
      continue;
    }
    if (klass === 'slug-label') {
      out.push(
        `__${A}__`,                            // exactly the synthetic project-entry label
        `__${A}___extra`,                      // merely CONTAINS it: owner content, never rewritten
        `${A}`,                                // the bare brand, not the label
        `codex`,                               // a real project directory name
        '',
      );
      continue;
    }
    if (klass === 'legacy-title') {
      // `LEGACY_TITLE` is the table's own generated default (keep block), and the second value is that
      // title plus trailing text -- NOT a literal written here, which the OSS export would respell and
      // could turn into the rule's own source (a no-op) or its target (an accidental round-trip pass).
      out.push(LEGACY_TITLE, `${LEGACY_TITLE} about X`, 'owner-written title', '');
      continue;
    }
    // ddl-literal: SQL text holding quoted literals (a CHECK list, a DEFAULT, a partial-index predicate).
    out.push(
      `CHECK (origin IN ('ctm', '${A}'))`,
      `'${A}-coding'`,
      `DEFAULT '${A}.chat'`,
      `CREATE INDEX i ON t(x) WHERE x <> '${A}-jsonl'`,
      `CREATE INDEX i ON t(x) WHERE y <> 'wallet'`,
    );
  }
  return out;
}

/** One generated value of every class the module accepts, for the shared corpus sweep. */
function everyCorpus() {
  const out = [];
  for (const klass of windowApi.translationClasses(MANIFEST)) {
    for (const value of corpusFor(klass)) out.push([klass, value]);
  }
  return out;
}

test('translationClasses() is the migrator\'s lossless set, in table order', () => {
  assert.deepEqual(windowApi.translationClasses(), ['identity', 'slug-prefix', 'slug-label', 'legacy-title', 'ddl-literal']);
  assert.deepEqual(windowApi.translationClasses(MANIFEST), ['identity', 'slug-prefix', 'slug-label', 'legacy-title', 'ddl-literal']);
});

test('the involution property holds over the generated corpus, for every accepted value', () => {
  let accepted = 0;
  const perClass = new Map();
  for (const [klass, value] of everyCorpus()) {
    const forward = windowApi.translateValue(klass, value, A, B, MANIFEST);
    if (!forward.ok) {
      assert.ok(CLOSED_CODES.includes(forward.code), `named code (${klass}): ${JSON.stringify(forward)}`);
      continue;
    }
    accepted += 1;
    perClass.set(klass, (perClass.get(klass) || 0) + 1);
    assert.equal(typeof forward.value, typeof value, `a translation never changes the type (${klass})`);
    const back = windowApi.translateValue(klass, forward.value, B, A, MANIFEST);
    assert.ok(back.ok, `the reverse translation accepts what the forward one produced (${klass}): ${JSON.stringify(back)}`);
    assert.equal(back.value, value, `involution (${klass}): ${JSON.stringify(value)}`);
  }
  assert.ok(accepted > 0, 'the corpus must exercise accepted values');
  // The literal-driven classes MUST accept under two distinct brand literals, or the sweep is vacuous.
  for (const klass of ['identity', 'slug-prefix', 'slug-label']) {
    assert.ok((perClass.get(klass) || 0) > 0, `${klass} accepted nothing`);
  }
});

test('the empty string and NULL carry; every other non-string is refused — never rewritten', () => {
  for (const value of [null, undefined]) {
    for (const klass of ['identity', 'slug-prefix', 'slug-label']) {
      const result = windowApi.translateValue(klass, value, A, B, MANIFEST);
      assert.equal(result.ok, true, `${klass} carries ${String(value)}: nothing in it can spell a brand`);
      assert.equal(result.value, value, `${klass}/${String(value)} is handed back unchanged`);
    }
  }
  for (const value of [7, 0, {}, [], true]) {
    for (const klass of ['identity', 'slug-prefix', 'slug-label']) {
      const result = windowApi.translateValue(klass, value, A, B, MANIFEST);
      assert.equal(result.ok, false, `${klass} must not translate ${JSON.stringify(value)}`);
      assert.equal(result.code, 'brand_class_not_translatable', `named code for ${klass}/${JSON.stringify(value)}`);
    }
  }
  // The empty string is a shape the rule accepts (nothing to rebrand) and it round-trips.
  assert.deepEqual(windowApi.translateValue('identity', '', A, B, MANIFEST), { ok: true, value: '' });
  assert.deepEqual(windowApi.translateValue('slug-prefix', '', A, B, MANIFEST), { ok: true, value: '' });
});

test('a brand-like token preceded by [A-Za-z0-9_.-] is never rewritten', () => {
  for (const prefix of ['x', 'x.', 'x_', 'x-', '9']) {
    const value = `${prefix}${A}-ab12`;
    assert.deepEqual(windowApi.translateValue('identity', value, A, B, MANIFEST), { ok: true, value }, value);
  }
  // ... and the same value written after a separator that is NOT in that class IS rewritten.
  assert.deepEqual(windowApi.translateValue('identity', `x/${A}-ab12`, A, B, MANIFEST), { ok: true, value: `x/${B}-ab12` });
});

test('a deny-listed class refuses with brand_class_not_translatable — never ok:true', () => {
  const values = ['memda', 'memda-x', '__memda__', 'memda:abc', `mcp__${A}__tool`, 'Memda session', 'memda_key'];
  for (const klass of DENY_LISTED) {
    for (const value of values) {
      const result = windowApi.translateValue(klass, value, A, B, MANIFEST);
      assert.equal(result.ok, false, `${klass} must not translate`);
      assert.equal(result.code, 'brand_class_not_translatable', `${klass} code`);
      assert.equal(result.value, value, `${klass} reports the value it refused`);
    }
  }
  // A class nobody declared refuses too (never a silent pass-through).
  assert.equal(windowApi.translateValue('not-a-class', 'memda-x', A, B, MANIFEST).code, 'brand_class_not_translatable');
});

test('a dash-suffixed brand is REFUSED loudly by the translator — the silent no-op rebrandOriginId would take', () => {
  const { rebrandOriginId } = require('@memda/shared/storage-brand');
  const id = `${A}-ab12`;
  // THE TRAP, demonstrated: BRAND_RE accepts the prefix, the rule builds `memda--` and rewrites
  // nothing — a silent no-op is exactly what this module must never do.
  assert.equal(rebrandOriginId(id, `${A}-`, `${B}-`), id, 'rebrandOriginId silently no-ops on a prefix');
  for (const klass of windowApi.translationClasses(MANIFEST)) {
    const result = windowApi.translateValue(klass, `${A}-ab12`, `${A}-`, B, MANIFEST);
    assert.equal(result.ok, false, `${klass} must refuse a prefix`);
    assert.equal(result.code, 'brand_class_not_translatable');
    assert.equal(result.reason, 'brand_is_a_prefix');
  }
  assert.equal(windowApi.translateRow('outbound', 'brain_vv', { origin_instance_id: id }, { fromBrand: `${A}-`, toBrand: B, manifest: MANIFEST }).reason, 'brand_is_a_prefix');
  assert.equal(windowApi.translateVector({ [`${A}-x`]: 1 }, 'outbound', `${A}-`, B).reason, 'brand_is_a_prefix');
});

test('fromBrand === toBrand returns the row unchanged with applied: []', () => {
  const row = { origin_instance_id: `${A}-ab12`, max_seq: 4 };
  const same = windowApi.translateRow('outbound', 'brain_vv', row, { fromBrand: A, manifest: MANIFEST });
  assert.deepEqual(same, { ok: true, row, applied: [], carried: [] });
  assert.equal(same.row, row, 'the row object is handed back, not rebuilt');
  // ... and this is the default: a caller with no window open gets the inert path — even with no
  // declaration at all, because nothing is translated and nothing has to be declared.
  assert.deepEqual(windowApi.translateRow('outbound', 'brain_vv', row), { ok: true, row, applied: [], carried: [] });
});

test('the module is pure — no I/O, no clock, no env, no store', () => {
  const source = fs.readFileSync(WINDOW_PATH, 'utf8');
  const forbidden = [
    /require\(\s*'node:(fs|http|https|net|sqlite|child_process)'\s*\)/,
    /require\(\s*'fs'\s*\)/,
    /process\.env\s*[.[]/,
    /process\.exit/,
    /\bfs\.(read|write|open|exists)/,
    /Date\.now|new Date\(/,
    /Math\.random/,
    /setTimeout|setInterval/,
  ];
  for (const pattern of forbidden) assert.equal(pattern.test(source), false, `module source must not match ${pattern}`);
  // It reads no store and no migrator RULE module: every require it makes is a module, and the two it
  // makes are the brand table and the shared brand seam — both contained payload files (see the
  // module header; the payload carries no packages/installer/lib/migrate/** at all).
  const requires = [...source.matchAll(/require\(\s*'([^']+)'\s*\)/g)].map((m) => m[1]);
  // Asserted by RESOLVED MODULE IDENTITY, not by the specifier TEXT: the OSS export rewrites this
  // module's cross-package specifiers (`../../installer/lib/brand` -> `create-memda/lib/brand`,
  // `../../shared/storage-brand` -> `@memda/shared/storage-brand`), so a literal list would pin the
  // tools layout's spelling of the same two seams and fail the export for no behavioural reason. What
  // is pinned is unchanged: the module requires EXACTLY two modules, and they are the brand table and
  // the shared brand seam — both contained payload files (the payload carries no packages/installer/lib/migrate/**).
  assert.equal(requires.length, 2, `the module requires exactly two modules: ${JSON.stringify(requires)}`);
  const fromModule = { paths: [path.dirname(WINDOW_PATH)] };
  // Resolved on the LITERAL side only: the captured specifiers are variables, and `require.resolve`
  // on a variable is a computed site the lint refuses (rightly — nothing static can check it). The
  // captured set is therefore compared by the module NAME each specifier ends in, which is `brand` /
  // `storage-brand` in BOTH layouts: the export rewrites the package part of a cross-package specifier
  // (`../../installer/lib/brand` -> `create-memda/lib/brand`,
  // `../../shared/storage-brand` -> `@memda/shared/storage-brand`) and never the module's own name.
  const seamNames = [
    path.basename(require.resolve('create-memda/lib/brand', fromModule)),
    path.basename(require.resolve('@memda/shared/storage-brand', fromModule)),
  ].sort();
  assert.deepEqual(
    requires.map((spec) => `${path.basename(spec)}.js`).sort(),
    seamNames,
    'the two requires are the brand table and the shared brand seam',
  );
});

test('translationClasses() is DERIVED — from the manifest when given, else from the brand table', () => {
  // (a) the migrator's class manifest: draining a class from it drains the list.
  const doctored = JSON.parse(JSON.stringify(MANIFEST));
  let drained = 0;
  for (const payload of Object.values(doctored.dbs)) {
    for (const columns of Object.values(payload.tables || {})) {
      if (!columns || typeof columns !== 'object') continue;
      for (const [column, klass] of Object.entries(columns)) {
        if (klass === 'legacy-title') { columns[column] = 'plain'; drained += 1; }
      }
    }
  }
  assert.ok(drained > 0, 'the manifest classes at least one column legacy-title');
  assert.deepEqual(windowApi.translationClasses(doctored), ['identity', 'slug-prefix', 'slug-label', 'ddl-literal']);
  // The real manifest is untouched by that (the derivation is a pure function of its argument).
  assert.deepEqual(windowApi.translationClasses(MANIFEST), ['identity', 'slug-prefix', 'slug-label', 'legacy-title', 'ddl-literal']);
  // (b) this build's brand table: a table that stops carrying the literal a rule reads takes that class
  //     off the list too — the migrator's notion of lossless, read from the data the rule needs.
  const doctoredBrand = { ...require('create-memda/lib/brand.js') };
  doctoredBrand.CURRENT = { ...doctoredBrand.CURRENT };
  delete doctoredBrand.CURRENT.generatedSessionTitle;
  withBrandTable(doctoredBrand, (fresh) => {
    assert.deepEqual(fresh.translationClasses(), ['identity', 'slug-prefix', 'slug-label', 'ddl-literal']);
    assert.equal(fresh.translateValue('legacy-title', LEGACY_TITLE, A, B).code, 'brand_class_not_translatable');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// PARITY — the local rules against the migrator's own `createMaps()` output. This is the pin: the
// module no longer reaches maps.js (the public runtime closure refuses it), so these tests are what
// keeps the two implementations from drifting.
// ─────────────────────────────────────────────────────────────────────────────

// The shared corpus each class is compared over: the values the rule's own domain holds. Every
// brand-bearing value is spelled with `A` / `LEGACY_*` (a literal here would be respelled by the OSS
// export, and the corpus would then be the DESTINATION spelling the parity pair does not translate
// from -- every value would come back unchanged and the sweep would prove nothing).
const PARITY_CORPUS = Object.freeze({
  identity: [`${A}-ab12`, `${A}-11111111-1111-1111-1111-111111111111`, `x/${A}-a:2`, `x.${A}-a:2`, 'wallet-1', `${A}_a`, '', 'plain text'],
  'slug-prefix': [`${A}:abc`, `${A}:abc:turn`, `peer-sync:${A}-x:y`, `${A}-abc`, '', 'other:abc'],
  'slug-label': [`__${A}__`, `__${A}___x`, `${A}`, 'codex', ''],
  'legacy-title': [LEGACY_TITLE, `${LEGACY_TITLE} about X`, 'owner-written title', ''],
  'ddl-literal': [
    `CHECK (origin IN ('ctm', '${A}'))`,
    `'${A}-coding'`,
    `DEFAULT '${A}.chat'`,
    `DEFAULT '${LEGACY_DASH}.chat'`,
    `CREATE INDEX i ON t(x) WHERE x <> '${A}-jsonl'`,
    'no literals here',
    "''",
  ],
});

// brand.js CURRENT as the oss export rewrites it: Memda x5, MEMDA x3, memda x4, positionally
// aligned with LEGACY.spellings — the same fixture packages/installer/tests/migrate-maps.test.js:20 uses.
const EXPORT_CURRENT = Object.freeze({
  homeDirName: '.memda',
  spellings: Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']),
  brainDbFile: 'memda-brain.db',
  brainIdentityFile: 'memda-brain-identity.json',
  identityPrefix: 'memda-',
  stateDirId: 'memda',
  generatedSessionTitle: 'Memda session',
  projectEntryLabel: '__memda__',
});

/** A fresh copy of the module loaded against `brandTable` (brand.js), with the real one restored after. */
function withBrandTable(brandTable, fn) {
  const cacheKey = require.resolve('create-memda/lib/brand.js');
  const windowKey = require.resolve('../lib/brand-window.js');
  const originalBrand = require.cache[cacheKey];
  const originalWindow = require.cache[windowKey];
  assert.ok(originalBrand, 'the brand table is loaded as a module');
  require.cache[cacheKey] = { ...originalBrand, exports: brandTable };
  delete require.cache[windowKey];
  try {
    return fn(require('../lib/brand-window.js'));
  } finally {
    require.cache[cacheKey] = originalBrand;
    if (originalWindow) require.cache[windowKey] = originalWindow; else delete require.cache[windowKey];
  }
}

const withExportBrandTable = (fn) => withBrandTable(
  { ...require('create-memda/lib/brand.js'), CURRENT: EXPORT_CURRENT },
  fn,
);

test('PARITY: every local rule equals the migrator\'s own map on a two-brand table', () => {
  withExportBrandTable((windowApi) => {
    const m = mapsApi.createMaps({ legacy: require('create-memda/lib/brand.js').LEGACY, current: EXPORT_CURRENT });
    const migrator = {
      identity: m.mapIdentity,
      'slug-prefix': m.mapSlugPrefix,
      'slug-label': m.mapSlugLabel,
      'legacy-title': m.mapLegacyTitle,
      'ddl-literal': m.mapDdlLiterals,
    };
    let compared = 0;
    let refused = 0;
    for (const [klass, values] of Object.entries(PARITY_CORPUS)) {
      for (const value of values) {
        const mine = windowApi.translateValue(klass, value, A, B, MANIFEST);
        const theirs = migrator[klass](value);
        assert.equal(typeof theirs, 'string', `${klass}: the migrator's map is a string function`);
        if (mine.ok) {
          assert.equal(mine.value, theirs, `${klass} parity on ${JSON.stringify(value)}`);
          compared += 1;
          continue;
        }
        // A refusal is only parity if the migrator's own pair really is not invertible on this value
        // that is the module's one documented reason to refuse a value the migrator would rewrite
        refused += 1;
        assert.equal(mine.code, 'brand_class_not_translatable', `${klass}: ${JSON.stringify(mine)}`);
        assert.equal(mine.reason, 'translation_is_not_involutive', `${klass}: ${JSON.stringify(mine)}`);
        const back = migrator[klass](theirs);
        assert.notEqual(back, value, `${klass}: the migrator's pair is not invertible on ${JSON.stringify(value)}`);
      }
    }
    assert.ok(compared >= 15, `the corpus must exercise accepted values (compared ${compared})`);
    assert.ok(refused >= 1, `the corpus must exercise the refusal path (refused ${refused})`);
  });
});

test('PARITY: the class table matches the migrator\'s brand-bearing registry and its manifest inventory', () => {
  // The migrator's own class → rule registry (asked with both homes, so `path` is wired too), and its
  // own column manifest. Neither is reachable from the payload, so the module restates the three
  // groups — and this test is what stops the restatement from drifting.
  const registry = new Set(Object.keys(mapsApi.createMaps({ fromHome: '/', toHome: '/' }).leafMaps));
  registry.add('ddl-literal'); // a rule over SQL text, not a column class of the registry

  const inventory = new Set();
  for (const payload of Object.values(MANIFEST.dbs)) {
    for (const columns of Object.values(payload.tables || {})) {
      if (!columns || typeof columns !== 'object') continue;
      for (const [column, entry] of Object.entries(columns)) {
        if (column.startsWith('$')) continue;
        const klass = typeof entry === 'string' ? entry : (entry && entry.class);
        if (klass) inventory.add(klass);
      }
    }
  }

  const allowed = new Set(windowApi.translationClasses(MANIFEST));
  const { LEGACY: L, CURRENT: C } = require('create-memda/lib/brand.js');
  // One column, `c`, declared as `klass` — the caller's declaration, exactly as the migrator will pass it.
  // The probes run over THIS build's own pair, which every class can express (in tools it is the inert
  // pair; the two-brand direction is covered by the parity and involution tests above).
  const row = (klass, value, from = A, to = B) => windowApi.translateRow('outbound', 't', { c: value }, {
    fromBrand: from,
    toBrand: to,
    manifest: { dbs: { 'x.db': { tables: { t: { c: klass } } } } },
  });

  for (const klass of registry) {
    if (allowed.has(klass)) {
      // This build's own pair, which every allow-listed class can express (inert in tools, real in the
      // export); the two-brand direction is covered by the parity and involution tests above.
      const translated = row(klass, `${A}:x`, L.stateDirId, C.stateDirId);
      assert.equal(translated.ok, true, `${klass} is on the allow-list, so it translates`);
      continue;
    }
    // Brand-bearing and NOT lossless: refused whatever the value, and never silently copied.
    for (const value of [`${A}-x`, `${A}:x`, 'plain', null]) {
      const result = row(klass, value);
      assert.equal(result.ok, false, `${klass} must never be carried as a brand-bearing class (${JSON.stringify(value)})`);
      assert.equal(result.code, 'brand_class_not_translatable', `${klass}: ${JSON.stringify(result)}`);
    }
  }
  for (const klass of inventory) {
    if (registry.has(klass)) continue;
    // Not brand-bearing as far as the migrator is concerned: copied, never rewritten and never refused
    // for being brand-classed.
    const result = row(klass, `${A}-x`);
    assert.equal(result.ok, true, `${klass} is not brand-bearing, so it is copied: ${JSON.stringify(result)}`);
    assert.equal(result.row.c, `${A}-x`);
    assert.deepEqual(result.applied, []);
  }
  // A class nobody knows refuses — a new class cannot be silently copied into a crossing row.
  assert.equal(row('a-brand-new-class', `${A}-x`).code, 'column_not_declared');
});

test('PARITY: the one known difference from the migrator — its KEEP spans (named, not hidden)', () => {
  withExportBrandTable((windowApi) => {
    const m = mapsApi.createMaps({ legacy: require('create-memda/lib/brand.js').LEGACY, current: EXPORT_CURRENT });
    // maps.js:96-107 holds these so a DATA MOVE does not rename a string the export keeps spelling the
    // legacy way. The window's DDL-literal class exists for the finite enum set a column's own
    // CHECK/DEFAULT names, whose members are bare brand tokens; the held shapes are not enum members.
    // The held shapes spell the LEGACY brand, so they are built from `A` (this build's own brand
    // literal) or read from the one legacy module rather than written out: a literal here is respelled
    // by the OSS export, and the shapes would stop matching maps.js's own KEEP block -- which the export
    // does NOT rename -- so the test would assert a hold that never happens. `BRAND_LIKE` is the
    // brand-LIKE shape the migrator holds, not a bare brand token.
    const held = [`${A}-oss-run`, `${A}-oss`, BRAND_LIKE];
    for (const value of held) {
      assert.equal(m.mapValue(value), value, `the migrator holds ${value}`);
      const sql = `x <> '${value}'`;
      assert.equal(windowApi.translateValue('ddl-literal', sql, A, B).value, `x <> '${B}${value.slice(A.length)}'`);
    }
    // Outside the held shapes the two agree, which is what the parity test above measures.
    assert.equal(windowApi.translateValue('ddl-literal', `'${A}-coding'`, A, B).value, m.mapDdlLiterals(`'${A}-coding'`));
  });
});

test('PARITY: this build\'s own pair is the identity on every class (tools: LEGACY === CURRENT)', () => {
  const { LEGACY, CURRENT } = require('create-memda/lib/brand.js');
  const same = LEGACY.stateDirId === CURRENT.stateDirId;
  for (const [klass, values] of Object.entries(PARITY_CORPUS)) {
    for (const value of values) {
      const result = windowApi.translateValue(klass, value, LEGACY.stateDirId, CURRENT.stateDirId, MANIFEST);
      if (same) {
        assert.deepEqual(result, { ok: true, value }, `${klass}: the build's own pair is inert`);
      } else {
        const m = mapsApi.createMaps({ legacy: LEGACY, current: CURRENT });
        const migrator = { identity: m.mapIdentity, 'slug-prefix': m.mapSlugPrefix, 'slug-label': m.mapSlugLabel, 'legacy-title': m.mapLegacyTitle, 'ddl-literal': m.mapDdlLiterals }[klass];
        if (result.ok) assert.equal(result.value, migrator(value), `${klass} parity in the export tree`);
      }
    }
  }
});

test('the involution property holds on a two-brand table — and a rule that is NOT involutive is refused, not guessed', () => {
  withExportBrandTable((windowApi) => {
    // Every case is spelled with `A` (the tools build's own brand literal, in both layouts): the pair
    // is two brands only because the export renames `A` to `B`. Written as literals, the export would
    // respell them AND the pair arguments below, leaving `fromBrand === toBrand` -- the inert case, in
    // which nothing moves and the `moved` floor below fails.
    const cases = [
      ['identity', `${A}-ab12`],
      ['slug-prefix', `${A}:abc`],
      ['slug-label', `__${A}__`],
      ['ddl-literal', `CHECK (origin IN ('ctm', '${A}'))`],
      ['ddl-literal', `'${A}-coding'`],
    ];
    let moved = 0;
    for (const [klass, value] of cases) {
      const forward = windowApi.translateValue(klass, value, A, B);
      assert.ok(forward.ok, `forward (${klass}): ${JSON.stringify(forward)}`);
      const back = windowApi.translateValue(klass, forward.value, B, A);
      assert.ok(back.ok, `reverse (${klass}): ${JSON.stringify(back)}`);
      assert.equal(back.value, value, `involution on the two-brand table (${klass}): ${JSON.stringify(value)}`);
      if (forward.value !== value) moved += 1;
    }
    assert.ok(moved >= 4, 'the rules really moved values; a pair of no-ops would pass the involution property vacuously');

    // ── THE FINDING (the allow-list is lossless; two of its five classes are not) ────
    // packages/installer/lib/brand.js:43-48 builds its replacement Map keyed by the SPELLING, and the export's
    // CURRENT.spellings holds `Memda` five times, `memda` four, `MEMDA` three — position-aligned with
    // LEGACY.spellings. The migrator only ever runs legacy -> current, so the collapse is invisible
    // there; read BACKWARDS, a current spelling resolves to the LAST legacy spelling that shares it,
    // so the generated default title lands on `Memda session` — not on the legacy build's own
    // `Memda session` — and `memda.chat` lands on `memda.chat`.
    // The two titles are DERIVED from the tables this test already holds: `LEGACY` is the brand
    // table's keep block (imported at the top of this file; verbatim in both layouts) and
    // `EXPORT_CURRENT` is this file's own fixture for the export's CURRENT. A literal title written
    // here is respelled by the export on BOTH sides, and the finding below would read as a no-op.
    const CURRENT_TITLE = EXPORT_CURRENT.generatedSessionTitle;
    assert.equal(CURRENT_TITLE, brandTable.renameSpelling(LEGACY_TITLE, LEGACY.spellings, EXPORT_CURRENT.spellings),
      'the export title is the migrator\'s own respelling of the legacy title');
    // Read BACKWARDS, the same substitution resolves each current spelling to the LAST legacy spelling
    // that shares it -- which is what makes this pair non-invertible.
    const collapsedBack = brandTable.renameSpelling(CURRENT_TITLE, EXPORT_CURRENT.spellings, LEGACY.spellings);
    assert.equal(mapsApi.makeLegacyTitleMap(EXPORT_CURRENT, LEGACY)(CURRENT_TITLE), collapsedBack, 'the reverse title rule does not land on the legacy literal');
    assert.notEqual(collapsedBack, LEGACY_TITLE, 'the reverse title differs from the legacy title: the pair is not invertible');
    // The migrator's own value map and the brand table's substitution are the same collapse, one
    // spelling at a time — and it is last-wins, so the title spelling lands on index 4 of the legacy
    // list (the title-case one), never on index 0 (the legacy build's own long spelling).
    const collapse = mapsApi.createMaps({ legacy: EXPORT_CURRENT, current: LEGACY }).mapValue;
    for (const spelling of new Set(EXPORT_CURRENT.spellings)) {
      assert.equal(collapse(spelling), brandTable.renameSpelling(spelling, EXPORT_CURRENT.spellings, LEGACY.spellings),
        `the multi-spelling collapse, one spelling at a time (${spelling})`);
    }
    assert.equal(collapse(EXPORT_CURRENT.spellings[0]), LEGACY.spellings[4], 'a current spelling resolves to the LAST legacy spelling that shares it');

    // The window therefore REFUSES every value it would rewrite without being able to invert
    // in each direction the generated default title is the value that cannot come back.
    for (const [value, from, to] of [[LEGACY_TITLE, A, B], [CURRENT_TITLE, B, A]]) {
      const refused = windowApi.translateValue('legacy-title', value, from, to);
      assert.equal(refused.ok, false, `legacy-title must refuse ${JSON.stringify(value)}`);
      assert.equal(refused.code, 'brand_class_not_translatable');
      assert.equal(refused.reason, 'translation_is_not_involutive');
    }
    // A cell already holding the target spelling is the case warns about: the rule leaves it
    // alone, so it is carried — unchanged, and never "translated" a second time.
    assert.deepEqual(windowApi.translateValue('legacy-title', CURRENT_TITLE, A, B), { ok: true, value: CURRENT_TITLE });
    // The same collapse reaches the DDL-literal class through the brand word the migrator rewrites
    // inside a quoted literal: the hyphenated spelling cannot come back.
    const ddl = windowApi.translateValue('ddl-literal', `DEFAULT '${LEGACY_DASH}.chat'`, A, B);
    assert.equal(ddl.ok, false);
    assert.equal(ddl.reason, 'translation_is_not_involutive');
    // ... and the same refusal is what a ROW sees, so no row ever carries a non-invertible rewrite.
    const row = windowApi.translateRow('outbound', 'ctm_sessions', { id: 1, title: CURRENT_TITLE }, { fromBrand: B, toBrand: A, manifest: { dbs: { 'core.db': { tables: { ctm_sessions: { id: 'plain', title: 'legacy-title' } } } } } });
    assert.equal(row.ok, false);
    assert.equal(row.column, 'title');
    assert.equal(row.code, 'brand_class_not_translatable');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The in-place normaliser. The class partition is NOT restated by the module: it
// CONSUMES brand-window's own (`CLASS_TABLE` / `translationClasses` / `translateValue`), and what
// it derives from them is PINNED here against brand-window's partition, so a change on either side
// fails this file rather than drifting.
// ─────────────────────────────────────────────────────────────────────────────

// The residue table:
// column → the class assigned to it. The normalisable identity row of that table is included
// on purpose: it is the one row that IS cleaned (or refuses on a collision), so it must NOT
// come back as residue.
const RESIDUE_DECLARATION = Object.freeze({
  source: 'tag', // memories.source                          (tag)
  content: 'tag', // memories.content                         (tag)
  content_raw: 'tag', // memories.content_raw                 (tag)
  subject: 'tag', // memories.subject                         (tag)
  trigger_hint: 'tag', // memories.trigger_hint               (tag)
  source_id: { class: 'slug-prefix', inKey: true }, // memories.source_id (slug-prefix, half a UNIQUE key)
  cwd: 'path', // memories.metadata $..cwd                    (path)
  sourceFile: 'path', // memories.metadata $..sourceFile        (path)
  sourcePath: 'path', // memories.metadata $..sourcePath        (path)
  mcp_server: 'mcp-tokens', // any mcp-tokens column             (mcp-tokens)
  legacy_default: 'legacy-default', // any legacy-default column (legacy-default)
  key: 'kv-key', // kv_store.key                              (kv-key)
  // Not residue: normalised in place, or copied because it carries no brand.
  origin_instance_id: 'identity', // brain_vv/... : normalisable, refuses only on a collision
  title: 'plain', // an ordinary, non-brand column
});

// The classes listed as PERMANENTLY mixed — every brand-bearing class that is not in
// normalisableClasses. Named here so a widened normaliser (or a new mixed column) fails this file.
const RESIDUE_COLUMNS = Object.freeze([
  'content', 'content_raw', 'cwd', 'key', 'legacy_default', 'mcp_server',
  'source', 'source_id', 'sourceFile', 'sourcePath', 'subject', 'trigger_hint',
]);

// The brand-bearing classes brand-window denies (CLASS_TABLE's `null` entries). Pinned against
// brand-window's OWN partition below — both its exported table and its observable translateRow
// behaviour — so this copy of the names cannot drift from it.
const BRAND_BEARING_DENIED = Object.freeze(['tag', 'path', 'mcp-tokens', 'kv-key', 'legacy-default']);
// The classes brand-window copies (CLASS_TABLE's `'copy'` entries) — brand-bearing nowhere.
const COPIED_CLASSES = Object.freeze(['plain', 'semantic', 'secret', 'json', 'derived', 'source_path']);

test('normalisableClasses({inKey:true}) excludes slug-prefix — and the reason is the UNIQUE index', () => {
  assert.deepEqual(normaliseApi.normalisableClasses().slice().sort(), ['identity', 'slug-label', 'slug-prefix']);
  assert.deepEqual(normaliseApi.normalisableClasses({ inKey: true }).slice().sort(), ['identity', 'slug-label']);
  assert.equal(normaliseApi.normalisableClasses({ inKey: true }).includes('slug-prefix'), false);

  // THE REASON, asserted rather than assumed: slug-prefix lands in memories.source_id, which is half
  // of the UNIQUE index below — an in-key rewrite can collide with a row the peer already wrote
  // The exclusion is not an oversight; the index is read from the module's own DDL
  // through the A4 reader: brain.js is a link entry whose DDL lives in its generated section files, so
  // its raw bytes carry none of it and the composed logical text does.
  const brain = readCtmSource(path.join(REPO_ROOT, MEMDA_DIR, 'brain.js'));
  assert.match(
    brain,
    /CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_source_unique\s*\n\s*ON memories\(source, source_id\)/,
    'the UNIQUE index on memories(source, source_id) is what makes slug-prefix key-ineligible',
  );

  // A direct request to normalise a KEY column with a key-ineligible class is refused loudly, never
  // silently no-opped (the normaliser is never run against a key column).
  assert.deepEqual(
    normaliseApi.normaliseValue('slug-prefix', `${A}:1`, A, B, { inKey: true }),
    { ok: false, code: 'key_column_not_normalisable', column: null, value: `${A}:1` },
  );
  // ... and the same class IS normalised outside a key column.
  assert.deepEqual(normaliseApi.normaliseValue('slug-prefix', `${A}:1`, A, B), { ok: true, value: `${B}:1`, applied: true });
});

test('every non-normalisable class returns the value UNCHANGED with applied:false', () => {
  const NON_NORMALISABLE = ['legacy-title', 'ddl-literal', ...BRAND_BEARING_DENIED, ...COPIED_CLASSES];
  const probe = (klass) => ({
    identity: `${A}-ab12`,
    'slug-prefix': `${A}:abc`,
    'slug-label': `__${A}__`,
    'legacy-title': LEGACY_TITLE,
    'ddl-literal': `CHECK (origin IN ('ctm', '${A}'))`,
  }[klass] ?? `${A}-ab12`);
  for (const klass of NON_NORMALISABLE) {
    for (const value of [probe(klass), `${A}-ab12`, `__${A}__`, `${A}:abc`, 'plain text', '', null, 7]) {
      const result = normaliseApi.normaliseValue(klass, value, A, B);
      assert.equal(result.ok, true, `${klass}/${JSON.stringify(value)} must be returned, not refused: ${JSON.stringify(result)}`);
      assert.equal(result.value, value, `${klass} must never rewrite ${JSON.stringify(value)}`);
      assert.equal(result.applied, false, `${klass} must never report an application`);
    }
  }
  // RED-FIRST: the probe values are not inert. brand-window's own rule moves the same brand-tokened
  // value on the classes it accepts, so "unchanged" above is a decision the module made — a
  // best-effort implementation that handed every class to the identity rule would fail this file.
  assert.deepEqual(windowApi.translateValue('identity', `${A}-ab12`, A, B), { ok: true, value: `${B}-ab12` });
  assert.deepEqual(windowApi.translateValue('slug-label', `__${A}__`, A, B), { ok: true, value: `__${B}__` });
  // The two rule-bearing classes the criterion excludes really do have a rule (they are on the
  // translator's allow-list) — the exclusion is the invertibility criterion, not "no rule".
  for (const klass of ['legacy-title', 'ddl-literal']) {
    assert.ok(windowApi.translationClasses().includes(klass), `${klass} is on the translator's allow-list`);
    assert.ok(!normaliseApi.normalisableClasses().includes(klass), `${klass} is NOT normalisable`);
  }
});

test('normaliseRow residue names EXACTLY the mixed columns — set equality against the table', () => {
  const row = {};
  for (const [column, entry] of Object.entries(RESIDUE_DECLARATION)) {
    row[column] = column === 'origin_instance_id' ? `${A}-1`
      : column === 'source_id' ? `peer-sync:${A}-1:abc`
        : column === 'key' ? `${A}_provider`
          : column === 'title' ? 'owner prose'
            : `${A}-value`;
  }
  const result = normaliseApi.normaliseRow('memories', row, {
    fromBrand: A,
    toBrand: B,
    declaration: RESIDUE_DECLARATION,
    keyColumns: ['source_id'],
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.residue.slice().sort(), [...RESIDUE_COLUMNS].sort(),
    'a new mixed column must fail until the table is updated');
  // The normalisable column really was normalised, and the non-brand column really was copied.
  assert.deepEqual(result.applied, ['origin_instance_id']);
  assert.equal(result.row.origin_instance_id, `${B}-1`);
  assert.equal(result.row.title, 'owner prose');
  // Every residue column is byte-identical (never a best-effort rewrite).
  for (const column of RESIDUE_COLUMNS) assert.equal(result.row[column], row[column], `${column} must be unchanged`);

  // The residue rule excludes two MORE rule-bearing classes, for NON-INVERTIBILITY — legacy-title and the
  // DDL-literal enum set. The residue table has no row for them (they are not a column family a reader
  // queries), but residue means "the declared columns I left mixed, named", so a declaration that
  // names them must still see them reported — and their bytes untouched.
  const nonInvertible = normaliseApi.normaliseRow('memories', {
    generated_title: LEGACY_TITLE,
    origin_check: `CHECK (origin IN ('ctm', '${A}'))`,
  }, {
    fromBrand: A, toBrand: B,
    declaration: { generated_title: 'legacy-title', origin_check: 'ddl-literal' },
  });
  assert.equal(nonInvertible.ok, true, JSON.stringify(nonInvertible));
  assert.deepEqual(nonInvertible.residue.slice().sort(), ['generated_title', 'origin_check']);
  assert.deepEqual(nonInvertible.applied, []);
  assert.equal(nonInvertible.row.generated_title, LEGACY_TITLE);
  // RED-FIRST: both classes ARE on the translator's allow-list (brand-window does carry a rule for
  // each), so "left mixed" is the invertibility criterion, never "there was no rule".
  for (const klass of ['legacy-title', 'ddl-literal']) {
    assert.ok(windowApi.translationClasses().includes(klass), `${klass} has a rule in brand-window`);
  }
});

test('an identity target that already exists refuses with identity_target_exists and writes nothing', () => {
  const declaration = { origin_instance_id: 'identity', max_seq: 'plain' };
  const row = { origin_instance_id: `${A}-origin-1`, max_seq: 4 };
  // The fixture holds BOTH spellings of one origin — the "two rows, one key" state.
  const existing = [`${A}-origin-1`, `${B}-origin-1`];
  const refused = normaliseApi.normaliseRow('brain_vv', row, {
    fromBrand: A, toBrand: B, declaration, keyColumns: ['origin_instance_id'], existing,
  });
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.code, 'identity_target_exists');
  assert.equal(refused.column, 'origin_instance_id');
  assert.ok(!('row' in refused), 'nothing is written: the refusal carries no row');
  // With no collision the same row normalises in place (the contrast case).
  const applied = normaliseApi.normaliseRow('brain_vv', row, {
    fromBrand: A, toBrand: B, declaration, keyColumns: ['origin_instance_id'], existing: [`${A}-origin-1`],
  });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.row.origin_instance_id, `${B}-origin-1`);
  assert.equal(applied.row.max_seq, 4, 'a non-brand column is copied');
  assert.deepEqual(applied.applied, ['origin_instance_id']);
});

test('a dash-suffixed brand is REFUSED loudly — the silent no-op rebrandOriginId would take', () => {
  const { rebrandOriginId } = require('@memda/shared/storage-brand');
  const id = `${A}-ab12`;
  // THE TRAP, demonstrated: BRAND_RE accepts the prefix, the rule builds `<brand>--` and rewrites
  // nothing — a silent no-op is exactly what the normaliser must never do.
  assert.equal(rebrandOriginId(id, `${A}-`, `${B}-`), id, 'rebrandOriginId silently no-ops on a prefix');
  for (const klass of normaliseApi.normalisableClasses()) {
    const refused = normaliseApi.normaliseValue(klass, id, `${A}-`, B);
    assert.equal(refused.ok, false, `${klass} must refuse a prefix`);
    assert.equal(refused.code, 'brand_class_not_translatable');
    assert.equal(refused.reason, 'brand_is_a_prefix');
  }
  // ... and at the row boundary too, even when every column is one the normaliser leaves alone.
  const row = normaliseApi.normaliseRow('t', { c: `${A}-x` }, { fromBrand: `${A}-`, toBrand: B, declaration: { c: 'tag' } });
  assert.equal(row.ok, false, JSON.stringify(row));
  assert.equal(row.reason, 'brand_is_a_prefix');
});

test('the normaliser is pure — no store, no clock, no env, no I/O', () => {
  const source = fs.readFileSync(NORMALISE_PATH, 'utf8');
  const forbidden = [
    /require\(\s*'node:[^']+'/,
    /require\(\s*'fs'\s*\)/,
    /process\.env\s*[.[]/,
    /process\.exit/,
    /\bfs\.(read|write|open|exists)/,
    /Date\.now|new Date\(/,
    /Math\.random/,
    /setTimeout|setInterval/,
    /sqlite|better-sqlite3/,
  ];
  for (const pattern of forbidden) assert.equal(pattern.test(source), false, `module source must not match ${pattern}`);
  // The one require is brand-window, resolved by module NAME (the OSS export rewrites the specifier
  // TEXT but never the module's own name — see the note above).
  const requires = [...source.matchAll(/require\(\s*'([^']+)'\s*\)/g)].map((m) => m[1]);
  assert.equal(requires.length, 1, `the module requires exactly one module: ${JSON.stringify(requires)}`);
  assert.equal(path.basename(requires[0]), 'brand-window');
});

/** Every string literal the module hands to its own `refuse()` — i.e. every refusal code its SOURCE
 *  can emit. Read from the source rather than from a behaviour probe, because "closed set" is a claim
 *  about what the module can produce at all: a code that lands in the module but not in
 *  NORMALISE_CODES is exactly the defect this pins. */
function refuseCodeLiterals(source) {
  const found = new Set();
  const NEEDLE = 'refuse(';
  for (let at = source.indexOf(NEEDLE); at !== -1; at = source.indexOf(NEEDLE, at + NEEDLE.length)) {
    let depth = 1;
    let i = at + NEEDLE.length;
    for (; i < source.length && depth > 0; i += 1) {
      if (source[i] === '(') depth += 1;
      else if (source[i] === ')') depth -= 1;
    }
    for (const match of source.slice(at + NEEDLE.length, i - 1).matchAll(/'([a-z][a-z_]*)'/g)) found.add(match[1]);
  }
  return [...found];
}

test('NORMALISE_CODES is the module\'s CLOSED refusal set — every code it emits is in it', () => {
  // (1) Behaviour: drive one refusal path per code the module produces, including the brand-argument
  // trap, whose code arrives from brand-window. Each is a NAMED refusal, so each must be in
  // the published set.
  const produced = [
    normaliseApi.normaliseValue('slug-prefix', `${A}:1`, A, B, { inKey: true }), // key_column_not_normalisable
    normaliseApi.normaliseValue('identity', `${A}-1`, `${A}-`, B), // brand_class_not_translatable (the trap)
    normaliseApi.normaliseRow('t', { c: `${A}-x` }, {
      fromBrand: A, toBrand: B, declaration: { c: { class: 'tag', normalise: true } },
    }), // class_not_normalisable
    normaliseApi.normaliseRow('brain_vv', { k: `${A}-o1` }, {
      fromBrand: A, toBrand: B, declaration: { k: 'identity' }, existing: [`${A}-o1`, `${B}-o1`],
    }), // identity_target_exists
  ];
  for (const refusal of produced) {
    assert.equal(refusal.ok, false, `this probe must refuse: ${JSON.stringify(refusal)}`);
    assert.ok(
      normaliseApi.NORMALISE_CODES.includes(refusal.code),
      `${refusal.code} is produced by the module but missing from NORMALISE_CODES`,
    );
  }
  // (2) Closure, and no stale entries: the constant and the module's own source agree as a SET. A
  // fourth code landed beside a three-entry "closed set" once already; this fails the next time.
  assert.deepEqual(
    [...normaliseApi.NORMALISE_CODES].sort(),
    refuseCodeLiterals(fs.readFileSync(NORMALISE_PATH, 'utf8')).sort(),
    'NORMALISE_CODES must equal exactly the codes the module\'s source can hand to refuse()',
  );
});

test('PIN: the normaliser\'s brand-bearing partition IS brand-window\'s own (read from CLASS_TABLE, not restated)', () => {
  // The single source of truth is brand-window's exported table: the normaliser DERIVES its
  // brand-bearing set from it, so these two literal copies below exist only to make a change on
  // either side visible — a class added to (or removed from) CLASS_TABLE fails here.
  assert.deepEqual(
    [...BRAND_BEARING_DENIED].sort(),
    Object.keys(windowApi.CLASS_TABLE).filter((klass) => windowApi.CLASS_TABLE[klass] === null).sort(),
    'the deny-listed classes are CLASS_TABLE\'s own `null` entries',
  );
  assert.deepEqual(
    [...COPIED_CLASSES].sort(),
    Object.keys(windowApi.CLASS_TABLE).filter((klass) => windowApi.CLASS_TABLE[klass] === 'copy').sort(),
    'the copied classes are CLASS_TABLE\'s own `copy` entries',
  );
  const probe = (klass) => windowApi.translateRow('outbound', 't', { c: `${A}-x` }, {
    fromBrand: A,
    toBrand: B,
    manifest: { dbs: { 'd.db': { tables: { t: { c: klass } } } } },
    carry: ['c'],
  });
  // The deny-listed brand-bearing classes: brand-window CARRIES them (it never rewrites them) ...
  for (const klass of BRAND_BEARING_DENIED) {
    if (klass === 'kv-key') {
      // kv-key has no carry at all: brand-window refuses the declaration, which is what
      // distinguishes it from a copied class below.
      const refused = probe(klass);
      assert.equal(refused.ok, false, JSON.stringify(refused));
      assert.equal(refused.reason, 'key_column_class_not_translatable');
      continue;
    }
    const carried = probe(klass);
    assert.equal(carried.ok, true, `${klass}: ${JSON.stringify(carried)}`);
    assert.deepEqual(carried.carried, [klass], `${klass} is brand-bearing to brand-window`);
  }
  // ... and the copy classes are NOT brand-bearing: brand-window copies them, carrying nothing.
  for (const klass of COPIED_CLASSES) {
    const copied = probe(klass);
    assert.equal(copied.ok, true, `${klass}: ${JSON.stringify(copied)}`);
    assert.deepEqual(copied.carried, [], `${klass} is not brand-bearing to brand-window`);
    // ... and the normaliser agrees: copied, and never residue.
    const row = normaliseApi.normaliseRow('t', { c: `${A}-x` }, { fromBrand: A, toBrand: B, declaration: { c: klass } });
    assert.equal(row.ok, true, `${klass}: ${JSON.stringify(row)}`);
    assert.deepEqual(row.residue, [], `${klass} must not be residue`);
    assert.equal(row.row.c, `${A}-x`);
  }
});

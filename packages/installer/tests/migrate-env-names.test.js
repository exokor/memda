'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// Guard: the migrator's `.env` transformer is the ONLY place a legacy `.env` key becomes the
// name this build's code reads (design rule: no runtime legacy window), so a brand-spelled env name
// the product declares and the transformer fails to map is a setting a migrated user silently loses.
//
// ONE exemption: the PROCESS-OWNED names — the port, the sessions dir, the
// gateway admin token file, the instance id/tag and the two data-dir overrides — are DROPPED rather
// than mapped, in every spelling. A process-owned name is by definition one the new install sets for
// itself, so it must not arrive from a carried file under any name; the exemption is read from the
// very set the transformer and the adoption step share (files.js `dotenvProcessOwnedKeys` over
// env-adoption.js's class), never a literal list here, and a name in it is asserted to be dropped
// with a reason AND counted in the run summary rather than merely missing from the mapped set.
//
// This test enumerates every brand-spelled env name BOTH feature manifests declare — they are the
// record of the names the product reads (tools/generate-feature-manifest.js keeps them honest) — builds
// one `.env` holding all of them, and runs the migrator's own transformer over it.
//
// The manifests are ordinary source: the export renames their text like any other file, so the
// declaration itself moves with the brand. In tools the manifests spell the legacy brand (brand.js
// CURRENT == LEGACY); in the memda export the export's rename has already rewritten them to the
// current brand. `legacyName` inverts that rename, so one enumeration and one set of assertions run
// in both trees (the idiom migrate-maps.test.js and migrate-files.test.js use).

const test = require('node:test');
const assert = require('node:assert/strict');

const { transformers, dotenvProcessOwnedClass } = require('../lib/migrate/files');
const { createMaps } = require('../lib/migrate/maps');
const brand = require('../lib/brand');
const { CURRENT, LEGACY } = brand;
// main's brand.js has no renameSpelling yet (it arrives with the migrator stack): a positional spelling map is the same rule.
const renameSpelling = brand.renameSpelling || ((text, from, to) => from.reduce((out, f, i) => out.split(f).join(to[i]), String(text)));

// FEATURES[].env is the name the runtime reads; both manifests are generated from the same registry
// core (tools/lib-feature-registry-core.js). Requiring them is the record itself, not a copy of it.
const MANIFESTS = Object.freeze([
  Object.freeze({
    path: 'packages/agent/lib/feature-manifest.js',
    features: require('@memda/agent/lib/feature-manifest').FEATURES,
  }),
  Object.freeze({
    path: 'packages/ctm/lib/feature-manifest.js',
    features: require('@memda/ctm/lib/feature-manifest').FEATURES,
  }),
]);

// packages/installer/lib/brand.js CURRENT as the oss export rewrites it (Memda x5, MEMDA x3, memda x4,
// position-aligned with LEGACY.spellings). In tools the
// real pair is the identity, so injecting the export's side is the only way to exercise the
// memda -> memda rename without an export run.
const EXPORT_CURRENT = Object.freeze({
  homeDirName: '.memda',
  spellings: Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']),
  brainDbFile: 'memda-brain.db',
  brainIdentityFile: 'memda-brain-identity.json',
  identityPrefix: 'memda-',
});

const FROM_HOME = '/Users/example-alice';
const TO_HOME = '/Users/example-bob';

// The legacy spelling of a declared name — the `.env` KEY an old install holds. Identity in tools
// (the manifests already spell the legacy brand); in the export the manifests spell the current brand
// and this gives the legacy key back. Same position-aligned lists the export's rename uses.
const legacyName = (declared) => renameSpelling(declared, CURRENT.spellings, LEGACY.spellings);

// The declared name as this build reads it: the export's rename applied. Identity in the export.
const currentName = (declared) => renameSpelling(declared, CURRENT.spellings, EXPORT_CURRENT.spellings);

// A brand spelling, spelled exactly as brand.js / the export's transform.js spell them. Deliberately
// not global: a /g regex carries lastIndex between .test() calls and would skip every other name.
const BRAND_SPELLING = new RegExp(LEGACY.spellings.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'));

// The map the migrator runs once the export has renamed the brand (LEGACY -> the export's CURRENT).
// createMaps is the one factory (maps.js:347); fromHome/toHome only add mapPath, so values that are
// not paths stay byte-identical.
const maps = createMaps({ legacy: LEGACY, current: EXPORT_CURRENT, fromHome: FROM_HOME, toHome: TO_HOME });

// transformDotenv returns the new text directly, or `{ text, meta }` when it has something to report
// (files.js transformDotenv / runTransformer).
const dotenvOut = (text, mapSet) => {
  const out = transformers.dotenv(text, mapSet);
  return typeof out === 'string' ? { text: out, meta: {} } : out;
};
const dotenv = (text, mapSet) => dotenvOut(text, mapSet).text;

// The process-owned class for one run, in the very object files.js's transformer builds for itself. A
// name in it must be DROPPED, never mapped (the exemption this file's contract now carries), so every
// assertion below splits the enumeration on exactly this predicate.
const processOwnedIn = (mapSet) => dotenvProcessOwnedClass(mapSet);

// One row per unique brand-spelled env name from either manifest, in manifest order. Names are
// deduplicated by their declared spelling (21 names are declared by both manifests).
function brandSpelledEnvNames() {
  const rows = [];
  const seen = new Set();
  for (const manifest of MANIFESTS) {
    assert.ok(manifest.features.length > 0, `${manifest.path} declares no features`);
    for (const feature of manifest.features) {
      // A feature that stopped declaring its env name would silently shrink the enumeration.
      assert.equal(typeof feature.env, 'string', `${manifest.path}: ${feature.id} declares no env name`);
      if (!feature.env || seen.has(feature.env)) continue;
      seen.add(feature.env);
      const legacy = legacyName(feature.env);
      if (!BRAND_SPELLING.test(legacy)) continue; // a brand-free name (CTM_AGENT_SESSION_COST): nothing to rename
      rows.push({
        manifest: manifest.path,
        declared: feature.env,
        legacy,
        current: currentName(feature.env),
      });
    }
  }
  return rows;
}

// The guard itself, kept as a function so the "one name left out of the map" case below runs through
// the very same assertions the real map is held to. Every brand-spelled name is MAPPED, except the
// process-owned ones, which are DROPPED (with a reason each) — never silently absent either way.
function assertEveryNameIsMapped(mapSet, rows) {
  const owned = processOwnedIn(mapSet);
  const mapped = rows.filter((row) => !owned.isOwned(row.legacy));
  const dropped = rows.filter((row) => owned.isOwned(row.legacy));
  assert.ok(dropped.length > 0, 'the manifests declare process-owned env names; an exemption that stops matching must fail here');
  assert.ok(mapped.length > 0, 'the manifests declare settings to rename; a map that drops them all must fail here');
  const misses = mapped.filter((row) => mapSet.mapName(row.legacy) !== row.current);
  assert.deepEqual(
    misses.map((row) => `${row.legacy} (${row.manifest}) -> ${mapSet.mapName(row.legacy)}, want ${row.current}`),
    [],
    `${misses.length} of ${mapped.length} brand-spelled env names the manifests declare are not mapped by the .env transformer (the ${dropped.length} process-owned names are dropped instead)`,
  );
  for (const row of mapped) {
    // Brand text inside the VALUE on purpose: a value is never brand-renamed (files.js transformDotenv
    // maps the KEY only), so the value comes back byte-identical. The literal is ordinary source and
    // the export renames it like any other text, which keeps the assertion true in both trees.
    const value = 'memda-secret-value';
    assert.equal(dotenv(`${row.legacy}=${value}`, mapSet), `${row.current}=${value}`, `${row.legacy} is mapped, its value is not`);
    assert.equal(dotenv(`export ${row.legacy}='${value}'`, mapSet), `export ${row.current}='${value}'`, `${row.legacy} keeps its export prefix`);
    // The name really moves: legacy and current spellings differ (in both trees).
    assert.notEqual(row.current, row.legacy, `${row.declared} keeps the brand spelling`);
  }
  for (const row of dropped) {
    const value = 'memda-secret-value';
    const out = dotenvOut(`${row.legacy}=${value}`, mapSet);
    // Dropped, not merely unmapped: the line is a comment carrying no value, and the drop is
    // RECORDED with a reason (the summary's count comes from the same record, files.js
    // formatDotenvProcessOwned).
    assert.equal(out.text, `# migrated: process-owned dropped: ${row.legacy}=`, `${row.legacy} is dropped, its value is not carried`);
    const recorded = out.meta.processOwnedDropped || [];
    assert.equal(recorded.some((item) => item.key === row.legacy), true, `${row.legacy} is recorded as dropped, with a reason`);
    assert.equal(typeof recorded.find((item) => item.key === row.legacy).reason, 'string');
    assert.equal(out.text.includes(value), false, `the dropped value of ${row.legacy} is never carried`);
  }
}

test('every brand-spelled env name the feature manifests declare is mapped by the .env transformer, except the process-owned ones, which are dropped', (t) => {
  const rows = brandSpelledEnvNames();
  assert.ok(
    rows.length > 0,
    `the feature manifests declare ${rows.length} brand-spelled env names; a manifest that stops declaring env names must fail here`,
  );
  const perManifest = MANIFESTS
    .map((manifest) => `${manifest.path}=${rows.filter((row) => row.manifest === manifest.path).length}`)
    .join(', ');
  const owned = processOwnedIn(maps);
  const dropped = rows.filter((row) => owned.isOwned(row.legacy));
  t.diagnostic(`brand-spelled env names: ${rows.length} (${perManifest}); mapped keys: ${new Set(rows.map((row) => row.current)).size}; process-owned (dropped): ${dropped.length} [${dropped.map((row) => row.legacy).join(', ')}]`);

  assertEveryNameIsMapped(maps, rows);

  // One file, one line per name (the first line in the export form, CRLF endings throughout): the
  // transformer keeps every line in place, renames each KEY and never a value. Alias pairs
  // (MEMDA_X / MEMDA_X both map to MEMDA_X) are its documented collision: the CANONICAL spelling wins
  // when the other one is retired (LEGACY.retiredEnvNames -- the runtime reads the canonical name
  // first), otherwise the first declaration wins; each losing line is commented out with an empty value
  // (files.js transformDotenv).
  const lines = rows.map((row, i) => `${i === 0 ? 'export ' : ''}${row.legacy}=val-${i}-x`);
  const out = dotenv(`${lines.join('\r\n')}\r\n`, maps);
  assert.notEqual(out, lines.join('\r\n') + '\r\n', 'the file changed, so the transformer rewrote it');
  const dst = out.split('\r\n');
  assert.equal(dst.length, lines.length + 1, 'one line per name, each keeping its own line');
  assert.equal((out.match(/\r\n/g) || []).length, lines.length, 'every line keeps its CRLF ending');
  assert.equal(/[^\r]\n/.test(out), false, 'no line gained a bare LF');

  // The keys the file declares as live assignments (a commented-out duplicate is not one).
  const assigned = new Set();
  for (const line of dst) {
    const m = /^[^\S\r\n]*(?:export[^\S\r\n]+)?([A-Za-z_][A-Za-z0-9_.]*)[^\S\r\n]*=/.exec(line);
    if (m) assigned.add(m[1]);
  }

  const retired = maps.retiredEnvNames || {};
  const isRetired = (name) => Object.prototype.hasOwnProperty.call(retired, name);
  const firstByCurrent = new Map();
  rows.forEach((row, i) => {
    const prior = firstByCurrent.get(row.current);
    if (prior === undefined) firstByCurrent.set(row.current, i);
    else if (isRetired(rows[prior].legacy) && !isRetired(row.legacy)) firstByCurrent.set(row.current, i);
  });

  for (const [i, row] of rows.entries()) {
    if (owned.isOwned(row.legacy)) {
      // The exemption: a process-owned name is dropped in ANY spelling, so it is neither a live key
      // nor a rename collision — its line is a comment and its value is gone.
      assert.equal(dst[i], `# migrated: process-owned dropped: ${row.legacy}=`, `${row.legacy} is dropped, not mapped`);
      assert.equal(out.includes(`val-${i}-x`), false, `the dropped value of ${row.legacy} is never printed`);
      assert.equal(assigned.has(row.legacy), false, `${row.legacy} is not a live key any more`);
      continue;
    }
    if (firstByCurrent.get(row.current) === i) {
      assert.equal(dst[i], `${i === 0 ? 'export ' : ''}${row.current}=val-${i}-x`, `${row.legacy} is declared as ${row.current}`);
      assert.ok(out.includes(`val-${i}-x`), `the value of ${row.legacy} is carried through untouched`);
    } else {
      assert.equal(dst[i], `# migrated: duplicate of ${row.current}: ${row.legacy}=`, `${row.legacy} collapses onto ${row.current} (the canonical or first declaration wins, value dropped)`);
      assert.equal(out.includes(`val-${i}-x`), false, `the dropped duplicate value of ${row.legacy} is never printed`);
    }
    assert.ok(assigned.has(row.current), `${row.current} is a declared key`);
    assert.equal(assigned.has(row.legacy), false, `${row.legacy} is not a live key any more`);
  }
});

test('the guard bites when one declared name is left out of the map', (t) => {
  const rows = brandSpelledEnvNames();
  assert.ok(rows.length > 0, `the feature manifests declare ${rows.length} brand-spelled env names`);
  // A MAPPED row: a process-owned one is dropped whatever the map does, so it could not miss.
  const candidates = rows.filter((row) => !processOwnedIn(maps).isOwned(row.legacy));
  assert.ok(candidates.length > 0, 'the manifests declare settings to rename');
  const missed = candidates[Math.floor(candidates.length / 2)];

  // A stubbed mapName that leaves exactly one name as the legacy `.env` spells it: the failure mode
  // this guard exists for (a name the export renames and the migrator does not).
  const stub = { ...maps, mapName: (name) => (name === missed.legacy ? name : maps.mapName(name)) };

  let failure = null;
  assert.throws(
    () => assertEveryNameIsMapped(stub, rows),
    (error) => {
      failure = error.message;
      return error.name === 'AssertionError';
    },
  );
  assert.ok(failure.includes(missed.legacy), `the failure names ${missed.legacy}: ${failure}`);
  t.diagnostic(`stub miss: ${failure.split('\n')[0]}`);

  // ...and the transformer really does leave that key alone through the stub, which is what the
  // assertions above see.
  const text = `${missed.legacy}=val-x`;
  assert.equal(dotenv(text, stub), text, 'the stubbed map leaves the legacy key unmapped');
  assert.equal(dotenv(text, maps), `${missed.current}=val-x`, 'the real map renames it');
});

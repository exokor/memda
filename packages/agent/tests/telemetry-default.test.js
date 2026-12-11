'use strict';

// The MEMDA_TELEMETRY default is declared once, in
// lib/feature-manifest.js, and the owner build's overlay data —
// `<config dir>/overlays/<layer>/feature-defaults.json`, read through
// packages/shared/overlays.js — overrides it to ON. The exported build has no overlay
// layer (routing rule owner-feature-defaults keeps it in tools/private), so
// there it resolves OFF unless the env var turns it on.
//
// Every overlay case writes its own layer files under a throwaway config dir and
// points MEMDA_PLUGINS_CONFIG at it, so no case reads (or needs) a file in this
// layout and the real ~/.memda is never touched. Layout-independent: the same
// file passes in tools and in the oss export.
//
// tools/lib-feature-registry-core.js keeps one process-wide registry, so a second
// registration of the same id with a different defaultOn is a conflicting
// re-register; the manifest is therefore loaded against a fresh core instance
// (cache-busted) for each case.
//
// The same seam also serves a one-flag MANIFEST, which is how a renamed build is
// simulated: the declared env name is injected there rather than by
// string-replacing this repo's source, so both the tools spelling and the
// export's renamed spelling are exercised against the readers that resolve them.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('module');
const os = require('node:os');
const path = require('node:path');

const FLAG_ID = 'memda_memda_telemetry';
// The CTM-hosted kill switch telemetry.js also resolves from the manifest (a
// stand-in manifest has to declare every flag the read site consults).
const CTM_FLAG_ID = 'memda_ctm_telemetry';

// Loaded through the seam, in dependency order. The core comes first so the
// manifest registers into a fresh registry instead of the process singleton.
const RELOADED_MODULES = [
  path.join(__dirname, '..', '..', '..', 'tools', 'lib-feature-registry-core.js'),
  path.join(__dirname, '..', 'lib', 'feature-registry.js'),
  path.join(__dirname, '..', 'lib', 'feature-manifest.js'),
  path.join(__dirname, '..', 'telemetry.js'),
];

let tmpRoot = null;
let savedTelemetryEnv;

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-telemetry-default-'));
  savedTelemetryEnv = process.env.MEMDA_TELEMETRY;
  delete process.env.MEMDA_TELEMETRY;
});

after(() => {
  if (savedTelemetryEnv === undefined) delete process.env.MEMDA_TELEMETRY;
  else process.env.MEMDA_TELEMETRY = savedTelemetryEnv;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// Run fn with MEMDA_TELEMETRY set to `value` (undefined = unset), restoring the
// previous value afterwards.
function withTelemetryEnv(value, fn) {
  return withEnv('MEMDA_TELEMETRY', value, fn);
}

// Run fn with an arbitrary variable set (undefined = unset), restoring the
// previous value afterwards. The spelling loops need to set a variable that is
// NOT this build's own spelling, which is what makes the cross-build case
// observable in the tools build.
function withEnv(name, value, fn) {
  const original = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (original === undefined) delete process.env[name];
    else process.env[name] = original;
  }
}

// A stand-in ingest endpoint written as overlay data, so a case about the PROFILE flag is not
// masked by "no endpoint -> disabled whatever the profile says". Never a real host: it is only
// ever compared to itself.
const PLACEHOLDER_ENDPOINT = { telemetryUrl: 'https://example.invalid/telemetry/ingest' };

// Write one case's overlay data (`{ personal: {...}, company: {...} }`) plus the endpoints
// overlay under a throwaway config dir and return that dir; its files are what the readers
// resolve through packages/shared/overlays.js. `endpoints` of null writes no endpoint overlay at all
// (the "nothing is configured" case).
let overlayCase = 0;
function writeOverlay(layers, endpoints) {
  overlayCase += 1;
  const dir = path.join(tmpRoot, `config-${overlayCase}`);
  for (const [layer, value] of Object.entries(layers || {})) {
    fs.mkdirSync(path.join(dir, 'overlays', layer), { recursive: true });
    fs.writeFileSync(path.join(dir, 'overlays', layer, 'feature-defaults.json'), JSON.stringify(value));
  }
  if (endpoints) {
    fs.mkdirSync(path.join(dir, 'overlays', 'personal'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'overlays', 'personal', 'telemetry-endpoints.json'), JSON.stringify(endpoints));
  }
  return dir;
}

// Load the manifest and telemetry.js afresh under a module-load seam.
// `overlay` is the flag-default layer data to write ({ personal: {...} }); omitting it is the
// "no flag-default overlay" case (the export's shape). `endpoints` defaults to a stand-in
// endpoint overlay; pass null for "no overlay dir at all".
// `manifest`, when given as { env, defaultOn }, replaces the manifest module with
// a one-flag declaration. That is how a RENAMED build is simulated: the
// env name is injected through the seam the export's brand rename writes to,
// never by string-replacing this repo's source, so the test states one build's
// declaration and observes both readers against it.
// Returns { flag, disabled, telemetry, manifest, overlayPresent }; throws whatever the load throws.
function loadUnderSeam({ overlay, manifest, endpoints = PLACEHOLDER_ENDPOINT } = {}) {
  const originalLoad = Module._load;
  const savedCache = new Map();
  const configDir = writeOverlay(overlay, endpoints);
  const savedPluginsConfig = process.env.MEMDA_PLUGINS_CONFIG;
  Module._load = function seamLoad(request, parent, isMain) {
    if (manifest && typeof request === 'string' && /(^|\/)feature-manifest(\.js)?$/.test(request)) {
      // The registry core is cache-busted above, so this is the fresh registry
      // the stand-in manifest registers into — the same side effect the real
      // manifest performs at require time.
      const { registerFeature } = require('../../../tools/lib-feature-registry-core');
      const spec = {
        id: FLAG_ID,
        env: manifest.env,
        owner: 'memda-core-team',
        stage: 'stable',
        defaultOn: manifest.defaultOn,
        since: '2026-04-07',
        expires: null,
      };
      registerFeature(spec);
      // telemetry.js resolves a second declaration — the CTM-hosted kill switch
      // (CTM_TELEMETRY), which CTM_TELEMETRY=0|false disables regardless. A
      // manifest that declares the profile flag but not this one would leave the
      // read site with no declaration to resolve, so the stand-in declares both,
      // exactly as lib/feature-manifest.js does. The id is the build's own; the
      // export's brand rename rewrites the read site and this declaration
      // together, so it stays the same relative name in both builds.
      const ctmSpec = {
        id: CTM_FLAG_ID,
        env: 'CTM_TELEMETRY',
        owner: 'memda-core-team',
        stage: 'stable',
        defaultOn: true,
        since: '2026-08-24',
        expires: null,
      };
      registerFeature(ctmSpec);
      // telemetry.js resolves a third declaration — the endpoint override
      // (MEMDA_TELEMETRY_URL). A stand-in manifest that omitted it would leave
      // the endpoint read with no declaration to resolve at all, so the
      // stand-in declares it too, exactly as lib/feature-manifest.js does.
      const urlSpec = {
        id: `${FLAG_ID}_url`,
        env: 'MEMDA_TELEMETRY_URL',
        owner: 'memda-core-team',
        stage: 'ops',
        defaultOn: true,
        since: '2026-04-07',
        expires: null,
        note: 'genuine config',
      };
      registerFeature(urlSpec);
      return { FEATURES: [spec, ctmSpec, urlSpec] };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  for (const file of RELOADED_MODULES) {
    if (require.cache[file]) {
      savedCache.set(file, require.cache[file]);
      delete require.cache[file];
    }
  }
  process.env.MEMDA_PLUGINS_CONFIG = path.join(configDir, 'config.json');
  try {
    const registry = require('../lib/feature-registry');
    const telemetry = require('../telemetry');
    const manifestModule = require('../lib/feature-manifest');
    return {
      flag: registry.feature(FLAG_ID),
      disabled: telemetry.isDisabled(),
      telemetry,
      manifest: manifestModule,
      overlayPresent: manifestModule.OWNER_OVERLAY_PRESENT,
    };
  } finally {
    if (savedPluginsConfig === undefined) delete process.env.MEMDA_PLUGINS_CONFIG;
    else process.env.MEMDA_PLUGINS_CONFIG = savedPluginsConfig;
    Module._load = originalLoad;
    for (const file of RELOADED_MODULES) delete require.cache[file];
    for (const [file, cached] of savedCache) require.cache[file] = cached;
  }
}

// The export's shape: no overlay layer at all.
function loadWithoutOverlay(manifest) {
  return loadUnderSeam({ manifest });
}

test('with no overlay dir at all every reader behaves as shipped', () => {
  // Nothing configured: no flag-default overlay and no endpoint overlay — the oss export's shape.
  const result = loadUnderSeam({ endpoints: null });
  assert.equal(result.flag, false);
  assert.equal(result.overlayPresent, false);
  assert.equal(result.telemetry.getEndpoint(), '', 'no overlay dir -> no endpoint');
  assert.equal(result.telemetry.isDisabled(), true);
});

test('a personal-layer feature-defaults flips this build\'s declared default on, and telemetry.js reports enabled', () => {
  const result = loadUnderSeam({ overlay: { personal: { [FLAG_ID]: true } } });
  assert.equal(result.flag, true, 'the personal overlay flips the declared default');
  assert.equal(result.disabled, false);
  assert.equal(result.overlayPresent, true, 'OWNER_OVERLAY_PRESENT is the key count of the merged overlay');
  const entry = result.manifest.FEATURES.find((spec) => spec.id === FLAG_ID);
  assert.ok(entry, `${FLAG_ID} is declared in the manifest`);
  assert.equal(entry.defaultOn, true, 'the overlay rewrites the declaration in place');
});

test('no overlay dir (the export) resolves off, reports no owner overlay, and telemetry.js reports disabled', () => {
  const result = loadWithoutOverlay();
  assert.equal(result.flag, false, 'the core default is off without an overlay');
  assert.equal(result.disabled, true);
  assert.equal(result.overlayPresent, false);
});

test('the company layer beats the personal layer on the same key', () => {
  // Both keys name declared boolean flags (an undeclared key is a typo and throws).
  const result = loadUnderSeam({
    overlay: { personal: { [FLAG_ID]: true, [CTM_FLAG_ID]: false }, company: { [FLAG_ID]: false } },
  });
  assert.equal(result.flag, false, 'the more managed layer wins the shared key');
  assert.equal(result.manifest.FEATURES.find((spec) => spec.id === CTM_FLAG_ID).defaultOn, false, 'a personal-only key survives the merge');
});

test('an explicit env value wins over both the core default and the overlay', () => {
  const withoutOverlay = withTelemetryEnv('1', () => loadWithoutOverlay());
  assert.deepEqual(
    { flag: withoutOverlay.flag, disabled: withoutOverlay.disabled },
    { flag: true, disabled: false },
    'MEMDA_TELEMETRY=1 turns it on without the overlay',
  );

  const withOverlayOff = withTelemetryEnv('0', () => loadUnderSeam({ overlay: { personal: { [FLAG_ID]: true } } }));
  assert.deepEqual(
    { flag: withOverlayOff.flag, disabled: withOverlayOff.disabled },
    { flag: false, disabled: true },
    'MEMDA_TELEMETRY=0 turns it off even with the overlay on',
  );

  const withOverlayOn = withTelemetryEnv('1', () => loadUnderSeam({ overlay: { personal: { [FLAG_ID]: false } } }));
  assert.equal(withOverlayOn.flag, true, 'MEMDA_TELEMETRY=1 stays on even with the overlay off');
});

// One declaration, two builds. The loops above spell this build's
// variable directly; this case runs the same spelling loop for BOTH builds by
// injecting each build's declared env name through the manifest seam — the
// mechanism the export's brand rename writes to — instead of string-replacing
// this file's source, so the tools build can observe the renamed build's
// behaviour. Before the fix, telemetry.js re-stated the name as a literal, so the
// renamed build's readers disagreed (dest gate: the registry reported flag:true
// while telemetry.js reported disabled:true).
test('the env override is read under the build\'s declared name only, in both builds', () => {
  // The export's rename turns the tools spelling into the destination's, so there the two
  // spellings are ONE name: the set collapses to a single build and the cross-build checks
  // below have no other spelling to try (they run in tools, where both names exist).
  const SPELLINGS = [...new Set(['MEMDA_TELEMETRY', 'MEMDA_TELEMETRY'])];
  const BUILDS = SPELLINGS.map((env) => ({ label: `build declaring ${env}`, env, others: SPELLINGS.filter((s) => s !== env) }));
  for (const build of BUILDS) {
    const declared = loadDeclaredBuild(build.env);
    for (const [spelling, expected] of [['1', { flag: true, disabled: false }], ['0', { flag: false, disabled: true }]]) {
      assert.deepEqual(
        withEnv(build.env, spelling, () => declared({ defaultOn: false })),
        expected,
        `${build.label}: ${build.env}=${spelling} is the declaration's own spelling`,
      );
    }
    // The other build's spelling is not this build's declaration: no alias or
    // legacy fallback may reach it, by either reader.
    for (const other of build.others) {
      assert.deepEqual(
        withEnv(other, '1', () => declared({ defaultOn: false })),
        { flag: false, disabled: true },
        `${build.label}: ${other} is not declared here and must have no effect`,
      );
      assert.deepEqual(
        withEnv(other, '0', () => declared({ defaultOn: true })),
        { flag: true, disabled: false },
        `${build.label}: ${other}=0 must not disable a default-on flag`,
      );
    }
  }
  assert.ok(BUILDS.length >= 1, 'at least this build\'s own spelling is exercised');
});

// A loader for a build whose manifest declares the flag under `envName`.
// The endpoint env is pinned so the reading under test is the PROFILE flag
// alone: with no endpoint the module is (correctly) disabled whatever the
// profile says, which would mask the spelling the case is about.
function loadDeclaredBuild(envName) {
  return ({ defaultOn }) => withEnv('MEMDA_TELEMETRY_URL', 'https://example.invalid/telemetry', () => {
    const result = loadWithoutOverlay({ env: envName, defaultOn });
    return { flag: result.flag, disabled: result.disabled };
  });
}

test('every long-standing opt-out spelling still disables telemetry with the overlay on', () => {
  // lib/env-flags.js parses the token; the manifest supplies the default. The
  // registry's own `!== '0'` polarity stays as declared, so only the env-flags
  // layer recognizes the word spellings — that is what keeps the old opt-out working.
  const loadWithOverlayOn = () => loadUnderSeam({ overlay: { personal: { [FLAG_ID]: true } } });
  for (const spelling of ['0', 'false', 'FALSE', 'False', 'no', 'off', 'NO', 'Off']) {
    assert.equal(
      withTelemetryEnv(spelling, () => loadWithOverlayOn().disabled),
      true,
      `MEMDA_TELEMETRY=${spelling} disables telemetry`,
    );
  }
  for (const spelling of ['1', 'true', 'TRUE', 'yes', 'on', 'ON']) {
    assert.equal(
      withTelemetryEnv(spelling, () => loadWithOverlayOn().disabled),
      false,
      `MEMDA_TELEMETRY=${spelling} keeps telemetry on`,
    );
  }
  // Without the overlay (the export) the word spellings must still opt out, and 1 must opt in.
  for (const spelling of ['0', 'false', 'off']) {
    const result = withTelemetryEnv(spelling, () => loadWithoutOverlay());
    assert.deepEqual(
      { flag: result.flag, disabled: result.disabled },
      { flag: false, disabled: true },
      `no overlay, MEMDA_TELEMETRY=${spelling} stays off`,
    );
  }
  const optedIn = withTelemetryEnv('1', () => loadWithoutOverlay());
  assert.deepEqual(
    { flag: optedIn.flag, disabled: optedIn.disabled },
    { flag: true, disabled: false },
    'no overlay, MEMDA_TELEMETRY=1 turns telemetry on',
  );
});

test('an overlay entry that names no declared boolean flag throws', () => {
  assert.throws(
    () => loadUnderSeam({ overlay: { personal: { _comment: 'test overlay', memda_not_a_real_flag: true } } }),
    /does not name a declared boolean feature flag/,
  );
});

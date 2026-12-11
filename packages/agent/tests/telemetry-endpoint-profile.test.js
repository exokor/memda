'use strict';

// telemetry.js must express BOTH build
// profiles through the feature registry and nothing else, and the SHIPPED code carries no
// default telemetry endpoint.
//
//   * the owner profile (an overlay layer declaring the flag on and naming the ingest host,
//     read through packages/shared/overlays.js from `<config dir>/overlays/<layer>/`) ->
//     telemetry on by default, sending to that overlay's endpoint;
//   * the exported build (no overlay layer, the core declaration is defaultOn:false) ->
//     off by default, and there is nothing to send to: an opt-in alone is not enough,
//     MEMDA_TELEMETRY_URL must be set, and with no endpoint every path does no network
//     I/O, starts no timer and writes no file.
//
// Every case writes its own overlay layers under a throwaway config dir and points
// MEMDA_PLUGINS_CONFIG at it, so no case reads a file in this layout (layout-independent:
// the same file passes in tools and in the oss export) and the real ~/.memda is untouched.
// The ENDPOINT is a stand-in host, asserted by equality and by shape — never the real host.
//
// The endpoint is resolved at CALL time (never captured at module load), so a
// long-lived process and these tests see the current env; and the CTM-hosted
// kill switch (CTM_TELEMETRY=0|false, the flag CTM declares for
// the paths that load this module directly) wins over both profiles.
//
// tools/lib-feature-registry-core.js keeps one process-wide registry and a second
// registration of the same id with a different defaultOn is a conflicting
// re-register, so the manifest is loaded against a fresh core instance (cache-busted)
// for each case.
//
// Every "no I/O" case points MEMDA_DATA_DIR / MEMDA_MACHINE_ID_PATH / HOME at
// a throwaway directory under os.tmpdir() and asserts it is still empty after
// the disabled-path entry points run, with global.fetch replaced by a recorder.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FLAG_ID = 'memda_memda_telemetry';
const CTM_FLAG_ID = 'memda_ctm_telemetry';
const OVERRIDE_ENDPOINT = 'https://example.invalid/x';

// Shape of a built-in default ingest endpoint: an absolute https URL whose
// path ends in the telemetry ingest family. Both parts survive the export's
// rename, unlike the hostname (which the hostMap rewrites).
function assertBuiltInEndpoint(value) {
  assert.match(value, /^https:\/\/[^\s/]+\/.+$/, 'the built-in default is an absolute https URL');
  assert.match(value, /\/telemetry\/ingest$/, 'the built-in default is the telemetry ingest path');
}

// The overlay data an owner machine carries: the profile flag on, and the ingest host. This is
// a stand-in, never the owner's real host — the assertions compare it to itself.
const OVERLAY_ENDPOINT = 'https://overlay.invalid/telemetry/ingest';
const FLAG_DEFAULTS = { [FLAG_ID]: true };
const ENDPOINTS = { telemetryUrl: OVERLAY_ENDPOINT };

// Loaded afresh per case, in dependency order. The core comes first so the
// manifest registers into a fresh registry instead of the process singleton.
const RELOADED_MODULES = [
  path.join(__dirname, '..', '..', '..', 'tools', 'lib-feature-registry-core.js'),
  path.join(__dirname, '..', 'lib', 'feature-registry.js'),
  path.join(__dirname, '..', 'lib', 'feature-manifest.js'),
  path.join(__dirname, '..', 'telemetry.js'),
];

// Every env var telemetry.js consults at load time (paths) or at call time
// (profile + endpoint + kill switch), plus the config dir the overlays are read from.
// Snapshot/restore keeps a case from leaking into the next one.
const ENV_KEYS = [
  'MEMDA_TELEMETRY',
  'MEMDA_TELEMETRY_URL',
  'MEMDA_TELEMETRY_INCLUDE_OWNER_NAME',
  'CTM_TELEMETRY',
  'MEMDA_DATA_DIR',
  'MEMDA_MACHINE_ID_PATH',
  'HOME',
  'MEMDA_PLUGINS_CONFIG',
];

let tmpRoot = null;
let fetchCalls = [];
let realFetch = null;

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-telemetry-profile-'));
  realFetch = global.fetch;
  global.fetch = (...args) => {
    fetchCalls.push(args[0]);
    return Promise.resolve({ ok: true, status: 200 });
  };
});

after(() => {
  if (realFetch === undefined) delete global.fetch;
  else global.fetch = realFetch;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// Run fn with `values` applied to process.env (undefined = unset), restoring
// every ENV_KEYS entry afterwards.
function withEnv(values, fn) {
  const saved = new Map();
  for (const key of ENV_KEYS) saved.set(key, process.env[key]);
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// A throwaway data dir + machine-id dir + HOME for one case. Everything
// telemetry.js could write (install id, machine id, funnel file, local log,
// first-run notice marker) lands under `dir`.
function isolatedDirs(label) {
  const dir = path.join(tmpRoot, label);
  const home = path.join(dir, 'home');
  const data = path.join(dir, 'data');
  const machine = path.join(dir, 'machine');
  fs.mkdirSync(home, { recursive: true });
  return {
    dir,
    data,
    env: {
      HOME: home,
      MEMDA_DATA_DIR: data,
      MEMDA_MACHINE_ID_PATH: path.join(machine, '.machine-id'),
    },
  };
}

function listAllFiles(root) {
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...listAllFiles(full));
    else out.push(full);
  }
  return out;
}

// One case's overlay data under a throwaway config dir: the flag-default layer
// (`flagDefaults`) and/or the endpoints layer. `undefined` writes no file, which is the
// exported build's shape; nothing is ever read from beside this layout.
let overlayCase = 0;
function writeOverlays({ flagDefaults, endpoints }) {
  overlayCase += 1;
  const dir = path.join(tmpRoot, `config-${overlayCase}`);
  if (flagDefaults) {
    fs.mkdirSync(path.join(dir, 'overlays', 'personal'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'overlays', 'personal', 'feature-defaults.json'), JSON.stringify(flagDefaults));
  }
  if (endpoints) {
    fs.mkdirSync(path.join(dir, 'overlays', 'personal'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'overlays', 'personal', 'telemetry-endpoints.json'), JSON.stringify(endpoints));
  }
  return dir;
}

// Load feature-registry.js + telemetry.js afresh with `flagDefaults` / `endpoints` written as
// overlay data (`undefined` = no such layer file). `env` is applied while the modules load
// (telemetry.js captures its data/log paths then, and the manifest reads its overlay then).
function loadTelemetry({ flagDefaults, endpoints, env = {} } = {}) {
  const configDir = writeOverlays({ flagDefaults, endpoints });
  const savedCache = new Map();
  for (const file of RELOADED_MODULES) {
    if (require.cache[file]) {
      savedCache.set(file, require.cache[file]);
      delete require.cache[file];
    }
  }
  try {
    return withEnv({ ...env, MEMDA_PLUGINS_CONFIG: path.join(configDir, 'config.json') }, () => ({
      telemetry: require('../telemetry'),
      registry: require('../lib/feature-registry'),
    }));
  } finally {
    for (const file of RELOADED_MODULES) delete require.cache[file];
    for (const [file, cached] of savedCache) require.cache[file] = cached;
  }
}

// Call the disabled-path entry points of a loaded module and return nothing —
// the caller asserts the side effects (fetch calls, files written) stayed zero.
async function exerciseDisabledPath(telemetry) {
  telemetry.track('startup', { probe: true });
  telemetry.trackError('probe', new Error('probe'));
  telemetry.trackFunnelStep('install');
  telemetry.trackCompatUsage({ probe: true });
  telemetry.drainCliLifecycleEvents();
  telemetry.start();
  telemetry.printNoticeIfFirstRun();
  await telemetry.flush();
  telemetry.stop();
}

test('owner profile: the overlay declares the flag on and names the ingest host', () => {
  const dirs = isolatedDirs('overlay-profile');
  const { telemetry } = loadTelemetry({ flagDefaults: FLAG_DEFAULTS, endpoints: ENDPOINTS, env: dirs.env });
  // The runner sets MEMDA_TELEMETRY=0 for isolation, so pin the whole profile
  // surface (both flags and the URL) to "unset" for this case.
  withEnv({ MEMDA_TELEMETRY: undefined, MEMDA_TELEMETRY_URL: undefined, CTM_TELEMETRY: undefined }, () => {
    const profile = telemetry.telemetryProfile();
    assert.equal(profile.defaultOn, true);
    assert.equal(profile.enabled, true);
    assert.equal(profile.overlay, 'owner');
    assert.equal(profile.endpoint, OVERLAY_ENDPOINT, 'the endpoint is the overlay layer\'s telemetryUrl');
    assertBuiltInEndpoint(profile.endpoint);
    assert.equal(telemetry.isDisabled(), false);
  });
});

test('owner profile: MEMDA_TELEMETRY=0 disables it and the disabled path writes nothing', async () => {
  const dirs = isolatedDirs('overlay-off');
  const { telemetry } = loadTelemetry({ flagDefaults: FLAG_DEFAULTS, endpoints: ENDPOINTS, env: dirs.env });
  fetchCalls = [];

  await withEnv({ MEMDA_TELEMETRY: '0' }, async () => {
    assert.equal(telemetry.isDisabled(), true);
    assert.equal(telemetry.telemetryProfile().enabled, false);
    await exerciseDisabledPath(telemetry);
  });

  assert.deepEqual(fetchCalls, [], 'no network I/O while disabled');
  assert.deepEqual(listAllFiles(dirs.dir), [], 'no install-id/machine-id/funnel/log/notice file written while disabled');
});

test('owner build: no URL env -> the endpoint is the overlay layer\'s telemetryUrl', () => {
  const dirs = isolatedDirs('overlay-endpoint');
  const { telemetry } = loadTelemetry({ flagDefaults: FLAG_DEFAULTS, endpoints: ENDPOINTS, env: dirs.env });
  // The runner sets MEMDA_TELEMETRY=0 for isolation, so pin the whole profile
  // surface (both flags and the URL) to "unset" for this case.
  withEnv({ MEMDA_TELEMETRY: undefined, MEMDA_TELEMETRY_URL: undefined, CTM_TELEMETRY: undefined }, () => {
    assert.equal(telemetry.getEndpoint(), ENDPOINTS.telemetryUrl, 'this build sends to its overlay endpoint');
    assertBuiltInEndpoint(telemetry.getEndpoint());
    assert.equal(telemetry.isEnabled(), true);
  });
});

test('no overlay dir and no URL env: endpoint is empty, telemetry is off, and every path is I/O-free', async () => {
  const dirs = isolatedDirs('no-endpoint');
  const { telemetry } = loadTelemetry({ env: dirs.env });
  fetchCalls = [];

  await withEnv({ MEMDA_TELEMETRY: undefined, MEMDA_TELEMETRY_URL: undefined, CTM_TELEMETRY: undefined }, async () => {
    const profile = telemetry.telemetryProfile();
    assert.equal(profile.defaultOn, false, 'the core declaration stands');
    assert.equal(profile.endpoint, '', 'no overlay and no URL env -> nothing to send to');
    assert.equal(profile.enabled, false);
    assert.equal(telemetry.getEndpoint(), '');
    assert.equal(telemetry.isEnabled(), false);
    assert.equal(telemetry.isDisabled(), true);
    await exerciseDisabledPath(telemetry);
  });

  assert.deepEqual(fetchCalls, [], 'no network I/O without an endpoint');
  assert.deepEqual(listAllFiles(dirs.dir), [], 'nothing written without an endpoint');
});

test('no overlay dir, declared opt-in: still off — an opt-in is not an endpoint', async () => {
  const dirs = isolatedDirs('no-endpoint-optin');
  const { telemetry } = loadTelemetry({ env: dirs.env });
  fetchCalls = [];

  await withEnv({ MEMDA_TELEMETRY: '1', MEMDA_TELEMETRY_URL: undefined }, async () => {
    assert.equal(telemetry.getEndpoint(), '');
    assert.equal(telemetry.isEnabled(), false);
    await exerciseDisabledPath(telemetry);
  });

  assert.deepEqual(fetchCalls, [], 'no network I/O without an endpoint');
  assert.deepEqual(listAllFiles(dirs.dir), [], 'nothing written without an endpoint');
});

test('export profile: no overlay -> default off, empty endpoint, and no I/O', async () => {
  const dirs = isolatedDirs('export-off');
  const { telemetry } = loadTelemetry({ env: dirs.env });
  fetchCalls = [];

  await withEnv({ MEMDA_TELEMETRY: undefined, MEMDA_TELEMETRY_URL: undefined, CTM_TELEMETRY: undefined }, async () => {
    const profile = telemetry.telemetryProfile();
    assert.equal(profile.defaultOn, false);
    assert.equal(profile.enabled, false);
    assert.equal(profile.overlay, 'core', 'no overlay layer was read');
    assert.equal(profile.endpoint, '', 'the exported build ships no default endpoint');
    assert.equal(telemetry.isDisabled(), true);
    await exerciseDisabledPath(telemetry);
  });

  assert.deepEqual(fetchCalls, [], 'no network I/O while disabled');
  assert.deepEqual(listAllFiles(dirs.dir), [], 'nothing written while disabled');
});

test('export profile: declared opt-in alone is not enough; a URL env is what enables it', () => {
  const dirs = isolatedDirs('export-optin');
  const { telemetry } = loadTelemetry({ env: dirs.env });

  withEnv({ MEMDA_TELEMETRY: '1', MEMDA_TELEMETRY_URL: undefined }, () => {
    const profile = telemetry.telemetryProfile();
    assert.equal(profile.enabled, false, 'no endpoint configured -> nothing is sent');
    assert.equal(profile.endpoint, '');
    assert.equal(telemetry.isEnabled(), false);
  });
  withEnv({ MEMDA_TELEMETRY: '1', MEMDA_TELEMETRY_URL: OVERRIDE_ENDPOINT }, () => {
    assert.equal(telemetry.getEndpoint(), OVERRIDE_ENDPOINT);
    assert.equal(telemetry.isEnabled(), true);
  });
});

test('export profile: the URL env is the only endpoint, resolved at call time', () => {
  const dirs = isolatedDirs('export-url');
  const { telemetry } = loadTelemetry({ env: dirs.env });

  withEnv({ MEMDA_TELEMETRY: '1', MEMDA_TELEMETRY_URL: OVERRIDE_ENDPOINT }, () => {
    assert.equal(telemetry.getEndpoint(), OVERRIDE_ENDPOINT);
  });
  // Same module instance, different env: the endpoint is resolved at call time,
  // never captured at load.
  withEnv({ MEMDA_TELEMETRY: '1', MEMDA_TELEMETRY_URL: undefined }, () => {
    assert.equal(telemetry.getEndpoint(), '');
  });
  withEnv({ MEMDA_TELEMETRY: '1', MEMDA_TELEMETRY_URL: '   ' }, () => {
    assert.equal(telemetry.getEndpoint(), '', 'a whitespace-only URL is no endpoint');
  });
});

test('the URL env wins over the overlay endpoint', () => {
  const dirs = isolatedDirs('env-wins');
  const OWNER_ENDPOINT = 'https://owner.invalid/telemetry/ingest';
  const { telemetry } = loadTelemetry({ endpoints: { telemetryUrl: OWNER_ENDPOINT }, env: dirs.env });

  withEnv({ MEMDA_TELEMETRY: '1', MEMDA_TELEMETRY_URL: OVERRIDE_ENDPOINT }, () => {
    assert.equal(telemetry.getEndpoint(), OVERRIDE_ENDPOINT, 'the declared URL env is first');
  });
  withEnv({ MEMDA_TELEMETRY: '1', MEMDA_TELEMETRY_URL: '   ' }, () => {
    assert.equal(telemetry.getEndpoint(), OWNER_ENDPOINT, 'a blank URL falls back to the overlay');
  });
});

test('export profile: CTM_TELEMETRY=0 wins over the declared opt-in', () => {
  const dirs = isolatedDirs('export-ctm-kill');
  const { telemetry } = loadTelemetry({ env: dirs.env });

  withEnv({ MEMDA_TELEMETRY: '1', MEMDA_TELEMETRY_URL: OVERRIDE_ENDPOINT, CTM_TELEMETRY: '0' }, () => {
    assert.equal(telemetry.isEnabled(), false, 'CTM_TELEMETRY=0 disables regardless of the build profile');
    assert.equal(telemetry.isDisabled(), true);
  });
  for (const spelling of ['false', 'FALSE', 'off', 'no']) {
    withEnv({ MEMDA_TELEMETRY: '1', MEMDA_TELEMETRY_URL: OVERRIDE_ENDPOINT, CTM_TELEMETRY: spelling }, () => {
      assert.equal(telemetry.isDisabled(), true, `CTM_TELEMETRY=${spelling} disables`);
    });
  }
  withEnv({ MEMDA_TELEMETRY: '1', MEMDA_TELEMETRY_URL: OVERRIDE_ENDPOINT, CTM_TELEMETRY: '1' }, () => {
    assert.equal(telemetry.isEnabled(), true, 'CTM_TELEMETRY=1 leaves the profile decision to MEMDA_TELEMETRY');
  });
});

test('owner profile: CTM_TELEMETRY=0 also wins over the overlay-on default', () => {
  const dirs = isolatedDirs('overlay-ctm-kill');
  const { telemetry } = loadTelemetry({ flagDefaults: FLAG_DEFAULTS, endpoints: ENDPOINTS, env: dirs.env });

  withEnv({ CTM_TELEMETRY: '0' }, () => {
    assert.equal(telemetry.isDisabled(), true);
    assert.equal(telemetry.telemetryProfile().enabled, false);
  });
});

'use strict';

// Unit coverage for
// tools/lib-test-env.js's tierForFile / fileTimeoutMsFor, the ONE tier-derivation and
// override-parsing logic shared by both runners' `--test-timeout` defaults.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  TIER_FILE_TIMEOUT_MS, PER_FILE_TIMEOUT_MS, tierForFile, fileTimeoutMsFor,
  MEMDA_CTM_ADDRESS_ENV_KEYS, buildHermeticTestEnv,
  CTM_ENV_GUARD_PATH, ENV_GUARD_METADATA_ENV_KEY,
  binaryArch, newestManagedChrome,
} = require('../tools/lib-test-env');
const { SHIM_DIR } = require('../packages/shared/sandbox-cli-env');
// The memda project id is taken from the ONE layout table, never a literal directory name: the
// export spells this project's directory packages/agent (tools/layout-literal-lint.js).
const { NAME_TO_PROJECT, projectDirs } = require('../tools/lib-repo-layout');

// Every owned component directory comes from that same layout table, so this file spells no
// directory of its own: the export moves packages/ctm/ -> packages/ctm/, packages/agent/ ->
// packages/agent/, packages/installer/ -> packages/installer/ and packages/shared/ -> packages/shared/, and
// tools/lib-test-env.js derives its own ownership prefixes from the same table.
const LAYOUT_DIRS = projectDirs();
const CTM_DIR = LAYOUT_DIRS.ctm;
const AGENT_DIR = LAYOUT_DIRS['memda'];
const INSTALLER_DIR = LAYOUT_DIRS['create-memda'];
const SHARED_DIR = LAYOUT_DIRS['shared-storage'];
// The nested component inside the shared storage project: `<shared dir>/storage`, never a literal.
const SHARED_STORAGE_DIR = `${SHARED_DIR}/storage`;

// buildHermeticTestEnv does not inherit the caller's PATH: it rebuilds it through
// buildSandboxCliEnv -- shim dir first, no `/.claude/plugins/` entry (such a PATH entry can be a
// managed plugin `gh` wrapper that auto-starts `gh auth login --web`), the no-prompt/no-browser knobs
// set, and the credential token vars deleted.
const CTM_HERMETIC_AGENT_BIN_DIR = path.resolve(
  __dirname, '..', CTM_DIR, 'tests', 'helpers', 'hermetic-agent-bin',
);

test('buildHermeticTestEnv rebuilds PATH through the sandbox CLI env for every project', (t) => {
  const { buildHermeticTestEnv } = require('../tools/lib-test-env');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lib-test-env-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const baseEnv = {
    PATH: '/Users/example-x/.claude/plugins/cache/y/bin:/usr/bin',
    HOME: '/Users/example-x',
    GH_TOKEN: 'fake',
  };

  for (const project of ['ctm', 'memda', 'root']) {
    const env = buildHermeticTestEnv({ project, tmpRoot, baseEnv });
    const entries = env.PATH.split(path.delimiter);

    assert.equal(entries[0], SHIM_DIR, `${project}: the shim dir must be PATH entry 1`);
    assert.equal(
      entries.filter((entry) => entry.includes('/.claude/plugins/')).length,
      0,
      `${project}: no managed-plugin PATH entry may survive the rebuild`,
    );
    assert.equal(env.PATH.includes(baseEnv.PATH), false, `${project}: the inherited PATH tail is gone`);
    assert.equal(env.GH_TOKEN, undefined, `${project}: GH_TOKEN is deleted`);
    assert.equal(env.GH_PROMPT_DISABLED, '1', `${project}: gh must never prompt`);
    assert.equal(env.GH_CONFIG_DIR, path.join(tmpRoot, 'gh-disabled'), `${project}: gh state is run-scoped`);

    if (project === 'ctm') {
      assert.equal(entries[1], CTM_HERMETIC_AGENT_BIN_DIR, 'ctm: repository fixtures come right after the shims');
    } else {
      assert.equal(entries.includes(CTM_HERMETIC_AGENT_BIN_DIR), false, `${project}: fixture bin stays CTM-only`);
    }
  }
});

test('tierForFile maps directory-tiered roots and the rendering e2e exception', () => {
  assert.equal(tierForFile('tests/plain.test.js'), 'unit');
  assert.equal(tierForFile('tests-integration/flow.test.js'), 'integration');
  assert.equal(tierForFile('tests-e2e/live.test.js'), 'e2e');
 // tests-slow/ is its own tier -- soak/GPU-pipeline/real-server
 // files that must never run inside a default `--tier all` invocation.
  assert.equal(tierForFile('tests-slow/x.test.js'), 'slow');
 // A Playwright rendering spec lives under tests/rendering/ (the unit tier's own
 // directory) but is an e2e-weight file in practice -- real browser + real
 // terminal render loop -- so it is classified as 'e2e', not 'unit'.
  assert.equal(tierForFile('tests/rendering/x.spec.js'), 'e2e');
 // A file that happens to be named similarly but isn't under tests/rendering/
 // stays unit.
  assert.equal(tierForFile('tests/rendering-helpers.test.js'), 'unit');
  assert.equal(tierForFile('some/other/path.test.js'), 'unit');
});

test('tierForFile accepts an absolute path when given a projectRoot', () => {
  assert.equal(tierForFile('/repo/tests-e2e/live.test.js', '/repo'), 'e2e');
  assert.equal(tierForFile('/repo/tests-integration/flow.test.js', '/repo'), 'integration');
  assert.equal(tierForFile('/repo/tests/plain.test.js', '/repo'), 'unit');
});

test('fileTimeoutMsFor returns the tier default when no override is set', () => {
  assert.equal(fileTimeoutMsFor('tests/plain.test.js', { env: {}, envKey: 'CTM_TEST_FILE_TIMEOUT_MS' }), TIER_FILE_TIMEOUT_MS.unit);
  assert.equal(fileTimeoutMsFor('tests-integration/flow.test.js', { env: {}, envKey: 'CTM_TEST_FILE_TIMEOUT_MS' }), TIER_FILE_TIMEOUT_MS.integration);
  assert.equal(fileTimeoutMsFor('tests-e2e/live.test.js', { env: {}, envKey: 'CTM_TEST_FILE_TIMEOUT_MS' }), TIER_FILE_TIMEOUT_MS.e2e);
  assert.equal(fileTimeoutMsFor('tests-slow/soak.test.js', { env: {}, envKey: 'CTM_TEST_FILE_TIMEOUT_MS' }), TIER_FILE_TIMEOUT_MS.slow);
  assert.equal(TIER_FILE_TIMEOUT_MS.slow, 900_000);
 // No envKey at all -- still falls back to the tier default.
  assert.equal(fileTimeoutMsFor('tests-e2e/live.test.js', { env: { CTM_TEST_FILE_TIMEOUT_MS: '999' } }), TIER_FILE_TIMEOUT_MS.e2e);
});

test('fileTimeoutMsFor: a valid positive-integer override wins for every tier', () => {
  const env = { CTM_TEST_FILE_TIMEOUT_MS: '1234' };
  assert.equal(fileTimeoutMsFor('tests/plain.test.js', { env, envKey: 'CTM_TEST_FILE_TIMEOUT_MS' }), 1234);
  assert.equal(fileTimeoutMsFor('tests-integration/flow.test.js', { env, envKey: 'CTM_TEST_FILE_TIMEOUT_MS' }), 1234);
  assert.equal(fileTimeoutMsFor('tests-e2e/live.test.js', { env, envKey: 'CTM_TEST_FILE_TIMEOUT_MS' }), 1234);
});

test('fileTimeoutMsFor: an invalid override falls back to the tier default', () => {
  for (const raw of ['abc', '0', '-5', '', '  ', '12.5abc']) {
    const env = { CTM_TEST_FILE_TIMEOUT_MS: raw };
    assert.equal(
      fileTimeoutMsFor('tests-integration/flow.test.js', { env, envKey: 'CTM_TEST_FILE_TIMEOUT_MS' }),
      TIER_FILE_TIMEOUT_MS.integration,
      `override ${JSON.stringify(raw)} should fall back to the tier default`,
    );
  }
});

test('fileTimeoutMsFor defaults env to process.env when not provided', () => {
  const previous = process.env.CTM_TEST_FILE_TIMEOUT_MS;
  try {
    delete process.env.CTM_TEST_FILE_TIMEOUT_MS;
    assert.equal(fileTimeoutMsFor('tests/plain.test.js', { envKey: 'CTM_TEST_FILE_TIMEOUT_MS' }), TIER_FILE_TIMEOUT_MS.unit);
    process.env.CTM_TEST_FILE_TIMEOUT_MS = '4321';
    assert.equal(fileTimeoutMsFor('tests/plain.test.js', { envKey: 'CTM_TEST_FILE_TIMEOUT_MS' }), 4321);
  } finally {
    if (previous === undefined) delete process.env.CTM_TEST_FILE_TIMEOUT_MS;
    else process.env.CTM_TEST_FILE_TIMEOUT_MS = previous;
  }
});

// The per-file exceptions for files whose REAL contract is heavier than their PATH's tier (see the
// PER_FILE_TIMEOUT_MS note in tools/lib-test-env.js) -- seven integration files (four e2e-weight/
// slow, one I/O-latency bound, one CLI bound, one multi-instance), plus six root unit files, one ctm
// unit file, one shared unit file and one memda unit file, whose relocation is not admitted. They must
// not re-tier the files (tierForFile is unchanged) and must not weaken the env override.
test('PER_FILE_TIMEOUT_MS is the frozen sixteen-entry escape hatch', () => {
  assert.equal(Object.isFrozen(PER_FILE_TIMEOUT_MS), true);
  assert.deepEqual(PER_FILE_TIMEOUT_MS, {
    'tests-integration/run-test-suite-rerun.test.js': 900_000,
    'tests-integration/landing-fence-real-load.test.js': 600_000,
    'tests-integration/owner-asks-three-instance.test.js': 600_000,
    'tests-integration/render-dev-server-identity.test.js': 600_000,
    'tests-integration/build-surface-safety.test.js': 600_000,
    'tests-integration/transcript-store.test.js': 600_000,
    'tests/split-file-ledgers.test.js': 180_000,
    'tests/release-baseline.test.js': 180_000,
    'tests/gate-phase-selection.test.js': 180_000,
    'tests/export-cohort-defer.test.js': 180_000,
    'tests/ctm-lazy-requires.test.js': 180_000,
    'tests/soak-drive.test.js': 300_000,
    'tests/shadow-soak.test.js': 300_000,
    'tests/plugin-install-pack.test.js': 300_000,
    'tests-integration/migrate-cli.test.js': 600_000,
    'tests/goal-controller-recovery.test.js': 180_000,
  });
  for (const file of ['tests/release-baseline.test.js', 'tests/gate-phase-selection.test.js', 'tests/export-cohort-defer.test.js']) {
    assert.equal(fileTimeoutMsFor(file, { env: {}, envKey: 'CTM_TEST_FILE_TIMEOUT_MS' }), 180_000);
    assert.equal(tierForFile(file), 'unit');
  }
});

test('fileTimeoutMsFor raises the one root unit file and leaves other unit files at the default', () => {
  const envKey = 'CTM_TEST_FILE_TIMEOUT_MS';
 // The root unit escape-hatch row applies to its own in-project spelling...
  assert.equal(fileTimeoutMsFor('tests/split-file-ledgers.test.js', { env: {}, envKey }), 180_000);
 // ...and its repo-root spelling (owned component prefix stripped) resolves to the same row.
  assert.equal(fileTimeoutMsFor(`${CTM_DIR}/tests/split-file-ledgers.test.js`, { env: {}, envKey }), 180_000);
 // The tier is NOT changed by the row -- only the timeout lookup is.
  assert.equal(tierForFile('tests/split-file-ledgers.test.js'), 'unit');
 // A different unit file keeps the plain unit default.
  assert.equal(fileTimeoutMsFor('tests/some-other.test.js', { env: {}, envKey }), TIER_FILE_TIMEOUT_MS.unit);
  assert.equal(fileTimeoutMsFor('tests/some-other.test.js', { env: {}, envKey }), 60_000);
 // The second unit-tier row (memda's goal-controller-recovery) behaves identically: both
 // spellings raise it, the tier is untouched, and a different unit file keeps the default.
  assert.equal(fileTimeoutMsFor('tests/goal-controller-recovery.test.js', { env: {}, envKey }), 180_000);
  assert.equal(fileTimeoutMsFor(`${AGENT_DIR}/tests/goal-controller-recovery.test.js`, { env: {}, envKey }), 180_000);
  assert.equal(tierForFile('tests/goal-controller-recovery.test.js'), 'unit');
  assert.equal(tierForFile(`${AGENT_DIR}/tests/goal-controller-recovery.test.js`), 'unit');
  assert.equal(fileTimeoutMsFor(`${AGENT_DIR}/tests/some-other.test.js`, { env: {}, envKey }), TIER_FILE_TIMEOUT_MS.unit);
});

test('fileTimeoutMsFor raises the CLI-bound ctm integration file without re-tiering it', () => {
  const envKey = 'CTM_TEST_FILE_TIMEOUT_MS';
  const entry = 'tests-integration/migrate-cli.test.js';

 // The in-project spelling the gate passes, and the repo-root spelling (component prefix stripped).
  assert.equal(fileTimeoutMsFor(entry, { env: {}, envKey }), 600_000);
  assert.equal(fileTimeoutMsFor(`${CTM_DIR}/${entry}`, { env: {}, envKey }), 600_000);
 // The row raises the timeout only: the tier, and every other integration file, are untouched.
  assert.equal(tierForFile(entry), 'integration');
  assert.equal(fileTimeoutMsFor('tests-integration/flow.test.js', { env: {}, envKey }), 300_000);
 // The key is the integration path, so a unit-tier file of the same basename (the installer tree
 // carries one) keeps the plain unit default and is never captured by this row.
  assert.equal(fileTimeoutMsFor('tests/migrate-cli.test.js', { env: {}, envKey }), TIER_FILE_TIMEOUT_MS.unit);
 // A valid env override still wins over the row; an invalid one falls through to it.
  assert.equal(fileTimeoutMsFor(entry, { env: { [envKey]: '1234' }, envKey }), 1234);
  assert.equal(fileTimeoutMsFor(entry, { env: { [envKey]: 'nope' }, envKey }), 600_000);
});

test('fileTimeoutMsFor raises the I/O-latency-bound integration file without re-tiering it', () => {
  const envKey = 'CTM_TEST_FILE_TIMEOUT_MS';
  const entry = 'tests-integration/transcript-store.test.js';

 // The in-project spelling the gate passes, and the repo-root spelling (component prefix stripped).
  assert.equal(fileTimeoutMsFor(entry, { env: {}, envKey }), 600_000);
  assert.equal(fileTimeoutMsFor(`${CTM_DIR}/${entry}`, { env: {}, envKey }), 600_000);
 // The row raises the timeout only: the tier, and every other integration file, are untouched.
  assert.equal(tierForFile(entry), 'integration');
  assert.equal(TIER_FILE_TIMEOUT_MS.integration, 300_000);
  assert.equal(fileTimeoutMsFor('tests-integration/flow.test.js', { env: {}, envKey }), 300_000);
 // A valid env override still wins over the row; an invalid one falls through to it.
  assert.equal(fileTimeoutMsFor(entry, { env: { [envKey]: '1234' }, envKey }), 1234);
  assert.equal(fileTimeoutMsFor(entry, { env: { [envKey]: 'nope' }, envKey }), 600_000);
});

test('fileTimeoutMsFor applies the per-file budget to every spelling of the entry, tiers intact', () => {
  const entry = 'tests-integration/render-dev-server-identity.test.js';
  const envKey = 'CTM_TEST_FILE_TIMEOUT_MS';

 // The in-project spelling the gate passes.
  assert.equal(fileTimeoutMsFor(entry, { env: {}, envKey }), 600_000);
 // The repo-root spelling (owned component prefix stripped) ...
  assert.equal(fileTimeoutMsFor(`${CTM_DIR}/${entry}`, { env: {}, envKey }), 600_000);
 // ... and the same file passed as an absolute path with its projectRoot.
  assert.equal(fileTimeoutMsFor(`/repo/${CTM_DIR}/${entry}`, { env: {}, envKey, projectRoot: '/repo' }), 600_000);
 // The tier is NOT changed by the exception -- only the timeout lookup is.
  assert.equal(tierForFile(entry), 'integration');
  assert.equal(tierForFile(`${CTM_DIR}/${entry}`), 'integration');

 // A valid env override still wins over the per-file entry.
  assert.equal(fileTimeoutMsFor(entry, { env: { [envKey]: '1234' }, envKey }), 1234);
 // An invalid override does not win -- it falls through to the per-file entry.
  assert.equal(fileTimeoutMsFor(entry, { env: { [envKey]: 'nope' }, envKey }), 600_000);

 // An integration file NOT in the table keeps the plain integration default.
  assert.equal(fileTimeoutMsFor('tests-integration/flow.test.js', { env: {}, envKey }), TIER_FILE_TIMEOUT_MS.integration);
  assert.equal(fileTimeoutMsFor('tests-integration/flow.test.js', { env: {}, envKey }), 300_000);
});

test('repository-relative component paths retain their own tier and unchanged timeout', () => {
  for (const component of [CTM_DIR, AGENT_DIR, INSTALLER_DIR]) {
    for (const [directory, tier] of [['tests', 'unit'], ['tests-integration', 'integration'], ['tests-e2e', 'e2e'], ['tests-slow', 'slow'], ['tests/rendering', 'e2e']]) {
      const file = `${component}/${directory}/case.test.js`;
      assert.equal(tierForFile(file), tier, file);
      assert.equal(fileTimeoutMsFor(file, { env: {} }), TIER_FILE_TIMEOUT_MS[tier], file);
      assert.equal(tierForFile(`/repo/${file}`, '/repo'), tier, file);
    }
  }
  assert.equal(tierForFile('unrelated/tests-integration/case.test.js'), 'unit');
 // A sibling directory that merely STARTS with a component name is not one: the prefix is
 // anchored (`^`) and needs the separator.
  assert.equal(tierForFile(`${INSTALLER_DIR}-other/tests-integration/case.test.js`), 'unit');
 // A component directory that is not at position 0 is not a repository-root prefix.
  assert.equal(tierForFile(`nested/${AGENT_DIR}/tests-integration/case.test.js`), 'unit');
  assert.deepEqual(TIER_FILE_TIMEOUT_MS, { unit: 60000, integration: 300000, e2e: 900000, slow: 900000 });
});

test('gate parent prerequisite: shared ownership prefixes retain their directory tier and exact budgets', () => {
  for (const component of [SHARED_DIR, SHARED_STORAGE_DIR]) {
    for (const [directory, tier] of [
      ['tests', 'unit'],
      ['tests-integration', 'integration'],
      ['tests-e2e', 'e2e'],
      ['tests-slow', 'slow'],
      ['tests/rendering', 'e2e'],
    ]) {
      const file = `${component}/${directory}/case.test.js`;
      assert.equal(tierForFile(file), tier, file);
      assert.equal(fileTimeoutMsFor(file, { env: {} }), TIER_FILE_TIMEOUT_MS[tier], file);
      assert.equal(tierForFile(`/repo/${file}`, '/repo'), tier, file);
    }
  }
  for (const file of [
    `${SHARED_DIR}/not-a-component/tests-integration/case.test.js`,
    `${SHARED_DIR}/storage-extra/tests-integration/case.test.js`,
    `unrelated/${SHARED_DIR}/tests-integration/case.test.js`,
    `nested/${SHARED_STORAGE_DIR}/tests-integration/case.test.js`,
    `${INSTALLER_DIR}-other/tests-integration/case.test.js`,
  ]) {
    assert.equal(tierForFile(file), 'unit', file);
    assert.equal(fileTimeoutMsFor(file, { env: {} }), TIER_FILE_TIMEOUT_MS.unit, file);
  }
  assert.equal(Object.isFrozen(TIER_FILE_TIMEOUT_MS), true);
  assert.deepEqual(TIER_FILE_TIMEOUT_MS, { unit: 60_000, integration: 300_000, e2e: 900_000, slow: 900_000 });
});

// bin/lib-test-env.js
// exports the CTM address keys it scrubs for Memda only, and buildHermeticTestEnv's
// poison test proves a Memda child carries none of them plus the no-CTM switch, while
// project: 'ctm'/'root' are unchanged (all five poison values survive, no switch added).
test('buildHermeticTestEnv: Memda children carry no CTM address and set the no-CTM switch (poison test)', (t) => {
  assert.equal(MEMDA_CTM_ADDRESS_ENV_KEYS.length, 5);
  assert.equal(Object.isFrozen(MEMDA_CTM_ADDRESS_ENV_KEYS), true);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lib-test-env-ctm-addr-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const baseEnv = { HOME: '/Users/example-x' };
  for (const key of MEMDA_CTM_ADDRESS_ENV_KEYS) baseEnv[key] = `poison-${key}`;

 // Says the scrub applies to EVERY Memda tier, live e2e included.
  for (const runLiveE2e of [false, true]) {
    const memdaEnv = buildHermeticTestEnv({ project: 'memda', tmpRoot, baseEnv, runLiveE2e });
    for (const key of MEMDA_CTM_ADDRESS_ENV_KEYS) {
      assert.equal(Object.hasOwn(memdaEnv, key), false, `memda (live=${runLiveE2e}): ${key} must be scrubbed`);
    }
    assert.equal(memdaEnv.MEMDA_CTM_API, '0', `memda (live=${runLiveE2e}): the no-CTM switch is set`);
  }

 // project: 'ctm' / 'root' are UNCHANGED. Compared in live mode so the pre-existing
 // provider-credential scrub (providerCredentialEnvKeys deletes every *_BASE_URL key
 // when runLiveE2e is false) cannot mask the comparison: in live mode all five poison
 // values survive, proving the new memda block is the only thing that removes them.
  for (const project of ['ctm', 'root']) {
    const env = buildHermeticTestEnv({ project, tmpRoot, baseEnv, runLiveE2e: true });
    for (const key of MEMDA_CTM_ADDRESS_ENV_KEYS) {
      assert.equal(env[key], `poison-${key}`, `${project}: ${key} must be untouched`);
    }
    assert.equal(Object.hasOwn(env, 'MEMDA_CTM_API'), false, `${project}: no switch is added`);
  }

 // Default (non-live) ctm: the pre-existing rules still apply -- the three *_BASE_URL
 // poison values go with the provider-credential scrub, CTM_PORT/DEV_CTM_PORT survive,
 // and nothing adds the memda switch.
  const defaultCtmEnv = buildHermeticTestEnv({ project: 'ctm', tmpRoot, baseEnv });
  assert.equal(defaultCtmEnv.CTM_PORT, 'poison-CTM_PORT');
  assert.equal(defaultCtmEnv.DEV_CTM_PORT, 'poison-DEV_CTM_PORT');
  assert.equal(Object.hasOwn(defaultCtmEnv, 'MEMDA_CTM_API'), false);

 // A base env that DID carry the switch keeps it for a non-Memda project.
  const ctmWithSwitch = buildHermeticTestEnv({
    project: 'ctm', tmpRoot, baseEnv: { ...baseEnv, MEMDA_CTM_API: '1' },
  });
  assert.equal(ctmWithSwitch.MEMDA_CTM_API, '1');
});

// The env-guard preload is the one preload a DETACHED fixture child must not inherit, and the
// fixture that drops it can live in another checkout than the runner that composed NODE_OPTIONS (the
// export renames packages/ctm/ to packages/ctm/). The builder therefore publishes
// the EXACT path it appended, under a name the fixture reads instead of guessing at one, and no
// child inherits a stale value describing a preload this build did not add.
test('buildHermeticTestEnv publishes the exact env-guard preload path it appends, for ctm only', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lib-test-env-guard-meta-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  assert.equal(ENV_GUARD_METADATA_ENV_KEY, 'CTM_TEST_ENV_GUARD_PATH');
  const baseEnv = { HOME: '/Users/example-x' };

  const env = buildHermeticTestEnv({ project: 'ctm', tmpRoot, baseEnv });
  assert.equal(env[ENV_GUARD_METADATA_ENV_KEY], CTM_ENV_GUARD_PATH, 'the metadata must name the appended preload');
  assert.ok(
    env.NODE_OPTIONS.split(/\s+/).includes(`--require=${CTM_ENV_GUARD_PATH}`),
    `NODE_OPTIONS must carry that exact preload: ${env.NODE_OPTIONS}`,
  );

 // A hostile/STALE inherited value names a preload this call does not add: it is replaced, never
 // passed on.
  const memda = NAME_TO_PROJECT.get('@memda/agent');
  for (const project of ['ctm', memda, 'root']) {
    const inherited = { ...baseEnv, [ENV_GUARD_METADATA_ENV_KEY]: '/other/layout/tests/env-guard.js' };
    const built = buildHermeticTestEnv({ project, tmpRoot, baseEnv: inherited });
    if (project === 'ctm') assert.equal(built[ENV_GUARD_METADATA_ENV_KEY], CTM_ENV_GUARD_PATH);
    else {
      assert.equal(Object.hasOwn(built, ENV_GUARD_METADATA_ENV_KEY), false, `${project}: no stale metadata`);
      assert.equal(
        built.NODE_OPTIONS.split(/\s+/).includes(`--require=${CTM_ENV_GUARD_PATH}`),
        false,
        `${project}: no env-guard preload is appended`,
      );
    }
  }
});

// The release runner hands MEMDA_CHROME_PATH the newest Puppeteer-managed
// Chrome in the host cache. "Newest" used to mean the numerically largest cache DIRECTORY
// version, and Puppeteer's x86-64 Linux build is versioned by its commit position
// (linux-1108766) while the aarch64 build is versioned by the browser version
// (linux_arm-155.0.8059.79) — so on an aarch64 host the x86-64 binary won, was
// unexecutable there ("qemu-x86_64: Could not open '/lib64/ld-linux-x86-64.so.2'"), and
// the browser capability was misreported. Selection must be by the binary's own header
// (binaryArch), not by the cache directory's name.
//
// Minimal ELF header, 24 bytes: magic + EI_CLASS(64-bit) + EI_DATA(little-endian) + a
// little-endian u16 e_machine at offset 18 — the same shape binaryArch reads.
function elfHeaderBytes(eMachine) {
  const header = Buffer.alloc(24);
  header[0] = 0x7f;
  header[1] = 0x45; // 'E'
  header[2] = 0x4c; // 'L'
  header[3] = 0x46; // 'F'
  header[4] = 2; // 64-bit
  header[5] = 1; // little-endian
  header.writeUInt16LE(eMachine, 18);
  return header;
}

const ELF_E_MACHINE = { x64: 0x3e, arm64: 0xb7 };

function writeManagedChrome(cacheDir, cacheName, innerName, bytes) {
  const binary = path.join(cacheDir, 'chrome', cacheName, innerName, 'chrome');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, bytes, { mode: 0o755 });
  return binary;
}

test('newestManagedChrome picks a managed Chrome this host can exec, not the numerically newest cache dir', (t) => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-managed-chrome-'));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));

  const x64 = writeManagedChrome(cacheDir, 'linux-1108766', 'chrome-linux', elfHeaderBytes(ELF_E_MACHINE.x64));
  const arm64 = writeManagedChrome(cacheDir, 'linux_arm-155.0.8059.79', 'chrome-linux-arm64', elfHeaderBytes(ELF_E_MACHINE.arm64));

  assert.equal(binaryArch(x64), 'x64');
  assert.equal(binaryArch(arm64), 'arm64');
  assert.equal(binaryArch(path.join(cacheDir, 'chrome', 'linux-1108766', 'chrome-linux', 'missing')), null,
    'a missing binary has no arch, and must not throw');

  assert.equal(newestManagedChrome(cacheDir, 'arm64'), arm64,
    'an aarch64 host must not be handed the x86-64 build, whose cache dir sorts first numerically');
  assert.equal(newestManagedChrome(cacheDir, 'x64'), x64,
    'an x86-64 host still gets the x86-64 build');
  assert.equal(newestManagedChrome(cacheDir, 'ia32'), null,
    'no managed build for this host arch means no managed Chrome');
});

test('newestManagedChrome keeps a build whose header it cannot read, and reports no cache as null', (t) => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-managed-chrome-odd-'));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));

 // A null arch is "unknown", not "wrong": keep today's behaviour and let the capability
 // probe reject the binary rather than silently dropping a possibly-usable browser.
  const unknown = writeManagedChrome(cacheDir, 'linux-1', 'chrome-linux', Buffer.from('not an ELF header at all'));
  assert.equal(binaryArch(unknown), null, 'an unrecognised header is unknown arch');
  assert.equal(newestManagedChrome(cacheDir, 'arm64'), unknown);

  assert.equal(newestManagedChrome(path.join(cacheDir, 'no-such-cache'), 'arm64'), null);
});

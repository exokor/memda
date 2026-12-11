'use strict';

// Behavior-preservation parity test for the flag migration. For
// each migrated flag, asserts the env-flags-layer boolean/string for
// unset/'1'/'0' matches the semantics table recorded during migration.
// Cheap by design: exercises lib/env-flags.js directly
// with the SAME default each call site was converted to use, rather than
// booting server.js/db.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const ENV_FLAGS_PATH = path.join(__dirname, '..', 'lib', 'env-flags.js');

// Spawn a child so each case gets a clean process.env / fresh registry —
// matters here because several of these flags interact (CTM_SESSION_ROWS x
// CTM_DUAL_WRITE_SESSION_MESSAGES) and we want the exact call-site
// expression under test, not a re-derivation of it.
function childBool(name, def, envValue) {
  // NODE_OPTIONS rides tests/env-guard.js into this spawned child, and that guard's STRIP
  // list deliberately deletes several of the exact flags under test here (CTM_SESSION_ROWS,
  // CTM_DUAL_WRITE_SESSION_MESSAGES, CTM_PROCESS_ROLE) before boolFlag()/strFlag() ever sees
  // them -- this suite needs the flag it just set to survive, not a clean baseline. Strip
  // NODE_OPTIONS so env-guard.js never runs in this child at all.
  const { NODE_OPTIONS, ...env } = process.env;
  if (envValue === undefined) delete env[name];
  else env[name] = envValue;
  const result = spawnSync(process.execPath, ['-e', `
    const { boolFlag } = require(${JSON.stringify(ENV_FLAGS_PATH)});
    process.stdout.write(String(boolFlag(${JSON.stringify(name)}, ${JSON.stringify(def)})));
  `], { env, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`child failed: ${result.stderr}`);
  return result.stdout.trim() === 'true';
}

function childStr(name, def, envValue) {
  // Same NODE_OPTIONS strip as childBool above -- CTM_PROCESS_ROLE is on env-guard's STRIP list.
  const { NODE_OPTIONS, ...env } = process.env;
  if (envValue === undefined) delete env[name];
  else env[name] = envValue;
  const result = spawnSync(process.execPath, ['-e', `
    const { strFlag } = require(${JSON.stringify(ENV_FLAGS_PATH)});
    process.stdout.write(strFlag(${JSON.stringify(name)}, ${JSON.stringify(def)}));
  `], { env, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`child failed: ${result.stderr}`);
  return result.stdout;
}

// name -> { def, table: { unset, '1', '0' } } recorded from the migration census
// (per-flag semantics table). Table values are the CURRENT
// (post-migration) effective boolean/string via the registry, which the
// report cross-checks by hand against the OLD raw expression for the three
// probed values (unset/'1'/'0') at every migrated call site.
const BOOL_CASES = [
  // was: process.env.CTM_DB_DOMAIN_SPLIT !== '0' (unset=ON) — lib/domain-db-paths.js isDomainSplitEnabled()
  { name: 'CTM_DB_DOMAIN_SPLIT', def: true, table: { unset: true, '1': true, '0': false } },
  // was: process.env.CTM_SESSION_ROWS !== '0' (unset=ON) — server.js CTM_SESSION_ROWS_ENABLED, db.js backfill guards
  { name: 'CTM_SESSION_ROWS', def: true, table: { unset: true, '1': true, '0': false } },
  // was: process.env.CTM_LEGACY_SESSION_MESSAGES_READ === '1' (unset=OFF) — db.js
  { name: 'CTM_LEGACY_SESSION_MESSAGES_READ', def: false, table: { unset: false, '1': true, '0': false } },
  // was: process.env.CTM_DUAL_WRITE_SESSION_MESSAGES !== '1' negated => enabled when === '1' (unset=OFF) — db.js
  { name: 'CTM_DUAL_WRITE_SESSION_MESSAGES', def: false, table: { unset: false, '1': true, '0': false } },
  // was: process.env.CTM_ALLOW_PRIMARY_DB === '1' (unset=OFF) — db.js _assertDevDbPathIsNotPrimary
  { name: 'CTM_ALLOW_PRIMARY_DB', def: false, table: { unset: false, '1': true, '0': false } },
];

const STRING_CASES = [
  // was: process.env.CTM_DB_BACKEND || 'sqlite' — db.js, server.js
  { name: 'CTM_DB_BACKEND', def: 'sqlite', table: { unset: 'sqlite', '1': '1', '0': '0' } },
  // was: process.env.CTM_PROCESS_ROLE || 'ctm-server' — server.js
  { name: 'CTM_PROCESS_ROLE', def: 'ctm-server', table: { unset: 'ctm-server', '1': '1', '0': '0' } },
];

for (const { name, def, table } of BOOL_CASES) {
  test(`flag parity: ${name} unset/'1'/'0' matches recorded semantics table`, () => {
    assert.equal(childBool(name, def, undefined), table.unset, `${name} unset`);
    assert.equal(childBool(name, def, '1'), table['1'], `${name}=1`);
    assert.equal(childBool(name, def, '0'), table['0'], `${name}=0`);
  });
}

for (const { name, def, table } of STRING_CASES) {
  test(`flag parity: ${name} unset/'1'/'0' matches recorded semantics table`, () => {
    assert.equal(childStr(name, def, undefined), table.unset, `${name} unset`);
    assert.equal(childStr(name, def, '1'), table['1'], `${name}=1`);
    assert.equal(childStr(name, def, '0'), table['0'], `${name}=0`);
  });
}

// Documents the ONE deliberate behavior change per flag: at `!== '0'`
// (default-ON) sites, `FLAG=false` used to mean ON (anything but the literal
// '0' meant "not equal to 0" => true); it now means OFF, because 'false' is
// a canonical falsy token. This is the intended fix — this
// test pins it so a future regression that silently reverts it is caught.
test('documented behavior change: FLAG=false now means OFF at former `!== 0` sites', () => {
  assert.equal(childBool('CTM_DB_DOMAIN_SPLIT', true, 'false'), false);
  assert.equal(childBool('CTM_SESSION_ROWS', true, 'false'), false);
});

// At former `=== '1'` (default-OFF) sites, the registry additionally accepts
// 'true'/'yes'/'on' as equivalent to '1' — previously only the literal '1'
// enabled the flag. This widens what counts as "on", by design (canonical
// truthy-token set, same as every other migrated flag).
test('documented behavior change: true/yes/on now also enable former `=== 1`-only sites', () => {
  assert.equal(childBool('CTM_LEGACY_SESSION_MESSAGES_READ', false, 'true'), true);
  assert.equal(childBool('CTM_DUAL_WRITE_SESSION_MESSAGES', false, 'yes'), true);
  assert.equal(childBool('CTM_ALLOW_PRIMARY_DB', false, 'on'), true);
});

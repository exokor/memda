'use strict';

// Unit test: packages/shared/config-scope.js is the ONE declarations file that
// gives every config key a scope. These cases pin the declarations table, the precedence order, the
// family prefixes, the NOT_KEYS allow-list and the module's purity (it must stay require-free so a
// db handle or a timer can never arrive through its require graph).
//
// No process.env is touched; nothing is written outside os.tmpdir() (there is nothing to write).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const MODULE_PATH = require.resolve('@memda/shared/config-scope.js');
const {
  DECLARATIONS,
  FAMILIES,
  NOT_KEYS,
  MACHINE_FACT_RE,
  SECRET_RE,
  scopedName,
  scopeOf,
  isDeclared,
} = require('@memda/shared/config-scope.js');
// Class (b): the admin list's one source of truth (packages/shared/config-scope.js stays pure and does not
// copy it; tools/config-scope-lint.js cross-checks the two — see its check (d)).
const { ADMIN_SETTING_KEYS } = require('../lib/settings-key-policy.js');

test('scopedName maps each family exactly (ctm.setting.<raw>, ctm.ui.<raw without ui_>, memda.kv.<raw>)', () => {
  assert.equal(scopedName('ctm.setting', 'theme_mode'), 'ctm.setting.theme_mode');
  assert.equal(scopedName('ctm.ui', 'ui_theme_mode'), 'ctm.ui.theme_mode', 'the raw ui_ prefix is stripped');
  assert.equal(scopedName('ctm.ui', 'theme_mode'), 'ctm.ui.theme_mode', 'a raw key without ui_ is unchanged');
  assert.equal(scopedName('memda.kv', 'memda_model'), 'memda.kv.memda_model');
  assert.equal(scopedName('ctm.setting', ''), 'ctm.setting.');
  assert.equal(scopedName('memda.kv', null), 'memda.kv.');
  assert.throws(() => scopedName('ctm.nope', 'x'), /unknown family/);
});

test('the four documented scopeOf() answers', () => {
  assert.equal(scopeOf('ctm.ui.active_session'), 'machine');
  assert.equal(scopeOf('ctm.setting.brand_new_pref'), 'pool', 'an undeclared key with no machine-fact/credential word travels as pool');
  assert.equal(scopeOf('memda.kv.foo_cursor'), 'machine');
  assert.equal(scopeOf('memda.kv.openai_api_key'), 'secret');
});

test('Precedence: declared first — a declared machine key beats the regex pool default', () => {
  // `service_alerts`/`mcp_tool_annotations` match NO MACHINE_FACT_RE alternative, so 'machine' can
  // only come from the declaration itself.
  assert.equal(MACHINE_FACT_RE.test('memda.kv.service_alerts'), false, 'precondition: the regex alone says pool');
  assert.equal(scopeOf('memda.kv.service_alerts'), 'machine');
  assert.equal(MACHINE_FACT_RE.test('ctm.setting.mcp_tool_annotations'), false, 'precondition: the regex alone says pool');
  assert.equal(scopeOf('ctm.setting.mcp_tool_annotations'), 'machine');
});

test('Precedence: the family prefix is consulted before the regexes', () => {
  // A per-URL peer pin whose URL carries the credential word `token`: the family wins (machine),
  // even though SECRET_RE matches — the family is an explicit decision, the regex the fallback.
  assert.equal(SECRET_RE.test('ctm.setting.github_account_session:https/token'), true, 'precondition: SECRET_RE matches');
  assert.equal(scopeOf('ctm.setting.github_account_session:https/token'), 'machine');
  assert.equal(scopeOf('ctm.setting.approval_auto_paused:sess_1'), 'machine');
  assert.equal(scopeOf('memda.kv.model_facts_sync:abc'), 'machine');
  assert.equal(scopeOf('memda.kv.model_gateway_sync:abc'), 'machine');
  assert.equal(scopeOf('ctm.setting.sync.peer_pin.http://box:3456'), 'machine');
});

test('Precedence: SECRET_RE is consulted before MACHINE_FACT_RE', () => {
  // Matches `path` (machine) AND `api_key` (secret); secret wins.
  assert.equal(MACHINE_FACT_RE.test('ctm.setting.some_path_api_key'), true, 'precondition: the machine regex matches too');
  assert.equal(scopeOf('ctm.setting.some_path_api_key'), 'secret');
  assert.equal(scopeOf('memda.kv.github_token'), 'secret');
  assert.equal(scopeOf('ctm.setting.my_credential'), 'secret');
});

test('Precedence tail: an undeclared key matching neither regex travels as pool, and non-strings coerce', () => {
  assert.equal(scopeOf('ctm.setting.totally_new_preference'), 'pool');
  assert.equal(scopeOf(''), 'pool');
  assert.equal(scopeOf(null), 'pool');
  assert.equal(scopeOf(undefined), 'pool');
  assert.equal(scopeOf('ctm.setting.path_of_something'), 'machine', 'a `path` word anywhere after a . _ or : is a machine fact');
});

test('The `_at$` suffix: a timestamp-suffixed key is a machine fact', () => {
  assert.equal(MACHINE_FACT_RE.test('memda.kv.installed_at'), true);
  assert.equal(scopeOf('memda.kv.some_new_thing_at'), 'machine', 'undeclared *_at is a machine fact');
  assert.equal(scopeOf('memda.kv.first_installed_at'), 'machine');
  assert.equal(scopeOf('ctm.setting.conversation_import_last_scan_at'), 'machine');
});

test('FAMILIES carries the five family prefixes, all machine, and isDeclared honours them', () => {
  assert.deepEqual(
    FAMILIES.map((f) => [f.prefix, f.scope]),
    [
      ['ctm.setting.approval_auto_paused:', 'machine'],
      ['ctm.setting.github_account_session:', 'machine'],
      ['ctm.setting.sync.peer_pin.', 'machine'],
      ['memda.kv.model_facts_sync:', 'machine'],
      ['memda.kv.model_gateway_sync:', 'machine'],
    ],
  );
  assert.equal(isDeclared('ctm.setting.approval_auto_paused:x'), true, 'a family instance counts as declared');
  assert.equal(isDeclared('ctm.setting.approval_auto_paused_x'), false, 'the colon is part of the prefix');
  assert.equal(isDeclared('ctm.setting.brand_new_pref'), false);
  assert.equal(isDeclared('ctm.setting.trusted_repo_roots'), true);
  assert.equal(Object.isFrozen(FAMILIES), true);
});

test('NOT_KEYS lists the non-key literals and nothing else', () => {
  assert.deepEqual([...NOT_KEYS], ['ctm.ui.unknown', 'ctm.ui.action']);
  // The lint's (a) predicate is `!isDeclared && !NOT_KEYS.includes && scopeOf === 'pool'`; these two
  // are deliberately NOT declared (they are values), so NOT_KEYS is the only thing keeping them out.
  for (const name of NOT_KEYS) {
    assert.equal(isDeclared(name), false, `${name} must not be declared — it is not a key`);
    assert.equal(scopeOf(name), 'pool', `${name} resolves to the pool default, which is why NOT_KEYS must be consulted first`);
  }
});

test('DECLARATIONS: every entry is {scope, why} with a known scope and a non-empty reason', () => {
  const entries = Object.entries(DECLARATIONS);
  assert.ok(entries.length > 0);
  for (const [name, entry] of entries) {
    assert.ok(['pool', 'machine', 'secret'].includes(entry.scope), `${name} has an unknown scope ${entry.scope}`);
    assert.equal(typeof entry.why, 'string');
    assert.ok(entry.why.trim().length > 0, `${name} has no reason`);
    // No declaration may use the override escape hatch today — none is needed (checked by the lint).
    assert.equal(entry.machineFactOverride, undefined, `${name} unexpectedly carries machineFactOverride`);
  }
  assert.equal(Object.isFrozen(DECLARATIONS), true);
});

test('trusted_repo_roots is declared machine, is admin (class b), and the regex would flag a pool spelling', () => {
  assert.equal(DECLARATIONS['ctm.setting.trusted_repo_roots'].scope, 'machine');
  assert.equal(ADMIN_SETTING_KEYS.includes('trusted_repo_roots'), true);
  // This is the mechanism: a fixture that flips the scope to pool trips the lint's (c)
  // check (MACHINE_FACT_RE matches `_roots`) and (d) (an ADMIN_SETTING_KEYS key).
  assert.equal(MACHINE_FACT_RE.test('ctm.setting.trusted_repo_roots'), true);
  for (const raw of ADMIN_SETTING_KEYS) {
    assert.equal(DECLARATIONS[`ctm.setting.${raw}`].scope, 'machine', `${raw} must be machine`);
  }
});

test('the module is PURE: its source requires nothing (no db handle can arrive through its graph)', () => {
  const source = fs.readFileSync(MODULE_PATH, 'utf8');
  assert.equal(/\brequire\s*\(/.test(source.replace(/^\s*\/\/.*$/gm, '')), false, 'packages/shared/config-scope.js must not require()');
  assert.deepEqual(
    Object.keys(require('@memda/shared/config-scope.js')).sort(),
    ['DECLARATIONS', 'FAMILIES', 'MACHINE_FACT_RE', 'NOT_KEYS', 'SECRET_RE', 'isDeclared', 'scopeOf', 'scopedName'],
  );
  assert.equal(path.isAbsolute(MODULE_PATH), true);
});

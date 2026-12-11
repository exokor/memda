'use strict';

// @test-inputs: ../lib/pool-config-registry.js ../lib/notify-prefs-pool.js ../lib/conversation-discovery-lap.js ../lib/storage/population-history-seed.js ../db.js ../db/parts/14-record-sync.js ../api-prompts.js ../lib/sync-transcript-file.js ../lib/population-history.js

// The REGISTRY LINT. The registry is the ONE list that classifies a key as `pool`; everything
// unlisted is `machine`. This file is what stops a path / port / base_url / credential / cursor /
// session-scoped key from ever joining by accident.
//
// The same file carries the NODE-LOCAL discovery-cursor fence — `lib/notify-prefs-pool.js` fences
// `conversation_discovery_cursor` / `conversation_discovery_lap` / `conversation_import_last_scan_at`
// out of BOTH the live settings producer and the bootstrap seed. Those two cases drive the real db.js
// producer and the real seed reader over one cloned temp DB (the tests/notify-prefs-pool.test.js
// pattern); the rest of the file stays pure metadata.
//
// Tier: UNIT. Pure metadata for the registry cases; one cloned temp DB (tests/helpers/temp-db.js
// one initDb per file) for the two fence cases. No port is bound and no child process is spawned.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { poolKeys, isPoolKey, isPoolSettingKey, travelSet, travellingEntry, isTravellingKey, isInternalStateKey, scopedNameOfRegisterKey, isServableRegisterKey } = require('../lib/pool-config-registry');
// The ONE local-intent fence predicate, and the node-local discovery keys it must cover.
const { NODE_LOCAL_SETTING_KEYS, isLocalIntentSettingKey } = require('../lib/notify-prefs-pool');
// The ONE scope resolver, so the decline register's declared scope is proved, not assumed.
const { scopeOf } = require('@memda/shared/config-scope');
// The lap setting's OWNER module (pure, no DB) — required so its constant is pinned from the module.
const { DISCOVERY_LAP_SETTING } = require('../lib/conversation-discovery-lap');
// The bootstrap seed reader the fence is applied in.
const { readSeedPage } = require('../lib/storage/population-history-seed');
const tempDb = require('./helpers/temp-db');
const db = require(path.join(__dirname, '..', 'db.js'));

let dir = null;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pool-config-registry-'));
  tempDb.cloneDb(dir, { dbModule: db });
});

after(() => {
  try { db.closeDb(); } catch { /* expected: teardown must not mask a test failure */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: scratch-dir cleanup */ }
});

// The forbidden substrings: machine facts and secrets.
const FORBIDDEN = /api_key|token|secret|credential|auth_profile|base_url|_dir$|_path$|cursor|session:/i;

// The predicate the registry lint applies to an entry: neither its registry key nor its adapter arg
// may match a machine-fact / secret substring.
function violates(entry) {
  return FORBIDDEN.test(String(entry.key)) || FORBIDDEN.test(String(entry.arg));
}

test('the registry has exactly the 23 rows (16 local settings + the notify-prefs + the judge role + the 2 credential share switches + the expected plugin set + the per-machine declines + the harness backend selections), all scope pool', () => {
  const entries = poolKeys();
  assert.equal(entries.length, 23);
  for (const entry of entries) {
    assert.equal(entry.scope, 'pool', `${entry.key} must be scope pool`);
    assert.ok(['memdaModelDefault', 'memdaDelegateDefault', 'ctmSetting', 'ctmUiSetting', 'poolShareSwitch', 'poolPluginsExpected', 'harnessBackendSelections'].includes(entry.adapter),
      `${entry.key} has a known adapter`);
  }
});

test('the judge role joins the role defaults right after background', () => {
  const keys = poolKeys().map((entry) => entry.key);
  const judge = poolKeys().find((entry) => entry.key === 'memda.model_default.judge');
  assert.ok(judge, 'the judge role default is registered');
  assert.equal(judge.scope, 'pool');
  assert.equal(judge.adapter, 'memdaModelDefault');
  assert.equal(judge.arg, 'judge');
  // The four role defaults stay together, judge last, in registry order.
  assert.deepEqual(keys.slice(0, 5), [
    'memda.model_default.chat',
    'memda.model_default.coding',
    'memda.model_default.background',
    'memda.model_default.judge',
    'memda.delegate_default.claude',
  ]);
});

test('no key or arg matches the forbidden machine-fact / secret pattern', () => {
  for (const entry of poolKeys()) {
    assert.equal(violates(entry), false, `registry entry ${entry.key} (arg ${entry.arg}) matches the forbidden pattern`);
  }
});

test('the forbidden predicate is load-bearing — a planted api_key entry is caught', () => {
  // A planted row (the "fails on a planted api_key entry" case). The predicate must reject it, so
  // the sweep above is a real check and not a tautology.
  assert.equal(violates({ key: 'memda.api_key', arg: 'api_key' }), true);
  // A short proof the whole-suite sweep would fail if such a row were added: build the list WITH it
  // and collect the offenders — exactly the planted row is reported, and nothing else.
  const planted = [...poolKeys(), { key: 'memda.api_key', scope: 'pool', adapter: 'ctmSetting', arg: 'api_key', policyRef: 'planted:1' }];
  assert.deepEqual(planted.filter(violates).map((e) => e.key), ['memda.api_key']);
  // A representative spread of the other forbidden families, so a relaxed regex is caught too.
  for (const bad of ['ctm.base_url', 'memda.token', 'ctm.auth_profile', 'ctm.prompt_harvest_incremental_cursor_x', 'ctm.images_path']) {
    assert.equal(violates({ key: bad, arg: bad }), true, `${bad} must be rejected`);
  }
});

test('keys are unique and every entry carries a non-empty policyRef', () => {
  const entries = poolKeys();
  const keys = entries.map((entry) => entry.key);
  assert.equal(new Set(keys).size, keys.length, 'registry keys are unique');
  for (const entry of entries) {
    assert.equal(typeof entry.policyRef, 'string');
    assert.ok(entry.policyRef.trim().length > 0, `${entry.key} has a non-empty policyRef`);
    assert.match(entry.policyRef, /:\d+$/, `${entry.key} policyRef names a file:line`);
  }
});

test('isPoolKey answers on the registry spelling only', () => {
  assert.equal(isPoolKey('memda.model_default.background'), true);
  assert.equal(isPoolKey('memda.model_default.judge'), true);
  assert.equal(isPoolKey('ctm.ui_theme_mode'), true);
  // A raw settings key is NOT a registry key (the registry spells it `ctm.<key>`).
  assert.equal(isPoolKey('program_lane_suggestion'), false);
  assert.equal(isPoolKey('memda.model_default.embeddings'), false, 'embeddings is deliberately machine-scoped');
  assert.equal(isPoolKey(''), false);
});

test('isPoolSettingKey answers only for ctmSetting/ctmUiSetting args', () => {
  assert.equal(isPoolSettingKey('program_lane_suggestion'), true);
  assert.equal(isPoolSettingKey('ui_theme_mode'), true);
  // A memda.* adapter arg is not a CTM settings key.
  assert.equal(isPoolSettingKey('chat'), false);
  assert.equal(isPoolSettingKey('claude'), false);
  assert.equal(isPoolSettingKey('model_defaults'), false);
  assert.equal(isPoolSettingKey(''), false);
});

test('CTM-setting entries carry the raw settings key without the ctm. prefix', () => {
  for (const entry of poolKeys()) {
    if (entry.adapter !== 'ctmSetting' && entry.adapter !== 'ctmUiSetting') continue;
    assert.equal(entry.key, `ctm.${entry.arg}`, `${entry.key} mirrors its raw settings key arg`);
    assert.equal(entry.arg.startsWith('ctm.'), false, `${entry.key} arg has no ctm. prefix`);
  }
});

// ── Internal machine state never joins the travel set ────────────────────

// Internal machine-state keys that a discovery listing (`discovered.ctmSettings` /
// `discovered.memdaKv`) hands to travelSet(): these must never be adopted as settings. Raw keys,
// exactly as the listings hand them over.
const MACHINE_CTM_RAW = ['schema_version', 'domain_routing_flip:core', 'domain_routing_flip:telemetry'];
const MACHINE_KV_RAW = [
  'brain_instance_identity',
  'brain_sync.clock_seed',
  'conversation_subscriber:v1',
  'embedding:selection_mode',
  'helper_rules.grader_model',
  'helper_rules.grader_model_alt',
  'helper_rules.lead_burst_usd',
  'helper_rules.pv_version',
  'helper_rules.relabelled_to',
  'scheduler_crashed_mid_run',
  // DECLARATIONS calls this family machine and it resolved to pool at runtime (exact-match
  // declarations) — a latent leak this filter closes.
  'memda_model_anthropic',
];

test('internal machine-state keys never join the travel set', () => {
  const { rows } = travelSet({ discovered: { ctmSettings: MACHINE_CTM_RAW, memdaKv: MACHINE_KV_RAW } });
  const keys = new Set(rows.map((entry) => entry.key));
  for (const raw of MACHINE_CTM_RAW) assert.equal(keys.has(`ctm.${raw}`), false, `ctm.${raw} must not travel`);
  for (const raw of MACHINE_KV_RAW) assert.equal(keys.has(`memda.kv.${raw}`), false, `memda.kv.${raw} must not travel`);
  // The module-level LAST travel set agrees, so isTravellingKey / the settings fence see the same
  // ruling — a discovered internal key must not be adopted just because a peer pushed it either.
  assert.equal(isTravellingKey('memda.kv.brain_instance_identity'), false);
  assert.equal(isTravellingKey('ctm.schema_version'), false);
  assert.equal(isTravellingKey('memda.kv.helper_rules.grader_model'), false);
  // The per-provider model override family: DECLARATIONS calls `memda.kv.memda_model_` machine, but a
  // declaration is exact-match, so `memda_model_<provider>` used to resolve to 'pool' at runtime.
  assert.equal(isTravellingKey('memda.kv.memda_model_anthropic'), false);
});

test('the deliberate owner rows still travel (they stay pool scope)', () => {
  const { rows } = travelSet({
    discovered: { ctmSettings: ['backup_retention_days', 'ui_theme_mode'], memdaKv: ['memda_model', 'memda_provider'] },
  });
  const keys = new Set(rows.map((entry) => entry.key));
  for (const key of ['ctm.backup_retention_days', 'ctm.ui_theme_mode', 'memda.kv.memda_model', 'memda.kv.memda_provider']) {
    assert.equal(keys.has(key), true, `${key} is a deliberate owner row and must travel`);
  }
  assert.equal(isTravellingKey('memda.kv.memda_model'), true);
});

test('isInternalStateKey is narrow — it never swallows a pool key or a bare family name', () => {
  assert.equal(isInternalStateKey('memda.kv.brain_instance_identity'), true);
  assert.equal(isInternalStateKey('memda.kv.brain_instance_cloneDetected'), true, 'the clone lineage rides the same prefix');
  assert.equal(isInternalStateKey('ctm.setting.domain_routing_flip:telemetry'), true);
  assert.equal(isInternalStateKey('memda.kv.scheduler_crashed_mid_run'), true);
  assert.equal(isInternalStateKey('memda.kv.memda_model_anthropic'), true, 'the per-provider override is machine-declared');
  // Negatives: the pool-declared model choice, the bare family words, a look-alike suffix, empties.
  assert.equal(isInternalStateKey('memda.kv.memda_model'), false, 'the model choice is pool-declared, not internal');
  assert.equal(isInternalStateKey('memda.kv.memda_provider'), false);
  assert.equal(isInternalStateKey('memda.kv.helper_rules'), false, 'the bare family name is not a key');
  assert.equal(isInternalStateKey('ctm.setting.my_schema_version'), false, 'the marker must be the scoped-name prefix');
  // The match is a scoped-name PREFIX (the marker is itself a complete key, so it carries no trailing
  // delimiter): a key merely STARTING with the marker is refused too. That over-block is deliberate and
  // harmless — a real internal key slipping through is the failure that matters.
  assert.equal(isInternalStateKey('ctm.setting.schema_version_notes'), true);
  assert.equal(isInternalStateKey(''), false);
  assert.equal(isInternalStateKey(null), false);
  assert.equal(isInternalStateKey(undefined), false);
  assert.equal(isInternalStateKey(42), false);
});

test('travellingEntry refuses an internal key from its spelling alone; travelSet() with no discovery is the v1 set', () => {
  assert.equal(travellingEntry('memda.kv.brain_instance_identity'), null);
  assert.equal(travellingEntry('ctm.schema_version'), null);
  assert.equal(travellingEntry('memda.kv.conversation_subscriber:v1'), null);
  // The deliberate rows and the v1 rows still resolve.
  assert.equal(travellingEntry('memda.kv.memda_model').adapter, 'memdaKv');
  assert.equal(travellingEntry('ctm.backup_retention_days').adapter, 'ctmSetting');
  // Unknown spellings / empty args resolve to nothing (the failure path of the added filter).
  assert.equal(travellingEntry('ctm.'), null);
  assert.equal(travellingEntry('memda.kv.'), null);
  assert.equal(travellingEntry('nonsense'), null);
  assert.equal(travellingEntry(null), null);
  // No discovery at all (both listings empty / absent) still yields exactly the v1 rows — a discovery
  // failure must never silently drop the v1 set.
  assert.equal(travelSet({}).rows.length, poolKeys().length);
  assert.equal(travelSet().rows.length, poolKeys().length);
  assert.equal(travelSet({ discovered: { ctmSettings: [], memdaKv: [] } }).rows.length, poolKeys().length);
});

// ── The five per-session / per-record families never travel, in EITHER spelling ──────────────────────

test('isInternalStateKey claims the five internal families in BOTH the scoped and register spellings', () => {
  const A = ['ctm.setting.domain_routing_flip:core', 'ctm.domain_routing_flip:core'];
  const Q = ['ctm.setting.queue_draft_3f6b', 'ctm.queue_draft_3f6b'];
  const W = ['ctm.setting.memda_draft_3f6b', 'ctm.memda_draft_3f6b'];
  const M = ['ctm.setting.codex_mcp_launch_failures_v1', 'ctm.codex_mcp_launch_failures_v1'];
  const P = ['ctm.ui.active_prompt', 'ctm.ui_active_prompt'];
  for (const name of [...A, ...Q, ...W, ...M, ...P]) {
    assert.equal(isInternalStateKey(name), true, `${name} must be internal machine state`);
  }
  // The scopedNameOfRegisterKey mapping is what makes the register spelling answer.
  assert.equal(scopedNameOfRegisterKey('ctm.queue_draft_x'), 'ctm.setting.queue_draft_x');
  assert.equal(scopedNameOfRegisterKey('ctm.ui_active_prompt'), 'ctm.ui.active_prompt');
  assert.equal(scopedNameOfRegisterKey('memda.kv.brain_instance_identity'), 'memda.kv.brain_instance_identity');
  // Negatives: a near-miss family and the owner's model question stay pool.
  assert.equal(isInternalStateKey('ctm.setting.my_schema_version'), false);
  assert.equal(isInternalStateKey('ctm.setting.memda_draft'), false, 'the bare word is not the family prefix');
  assert.equal(isInternalStateKey('ctm.setting.queue_draft'), false, 'the bare word is not the family prefix');
});

test('the node-local records refuse to travel from their spelling alone; the owner rows still travel', () => {
  // An older build captured these INTO the registers ("the exposed keys"): the register
  // spelling must resolve to nothing now.
  assert.equal(travellingEntry('ctm.population_pool_capabilities'), null);
  assert.equal(travellingEntry('ctm.brand_window'), null);
  assert.equal(travellingEntry('ctm.queue_draft_3f6b'), null);
  assert.equal(travellingEntry('ctm.memda_draft_3f6b'), null);
  assert.equal(travellingEntry('ctm.codex_mcp_launch_failures_v1'), null);
  assert.equal(travellingEntry('ctm.ui_active_prompt'), null);
  // The deliberate owner rows still resolve (they stay pool scope).
  for (const key of [
    'ctm.backup_retention_days',
    'ctm.claude_lead_default_model',
    'ctm.usage_limit.account_label.work',
    'ctm.ui_live_status_prompt_dismissed',
  ]) {
    assert.ok(travellingEntry(key), `${key} is an owner setting and must travel`);
  }
  // isServableRegisterKey — the serve/sweep predicate — agrees with both directions.
  for (const key of ['ctm.queue_draft_x', 'ctm.setting.queue_draft_x', 'ctm.population_pool_capabilities', 'ctm.brand_window', 'ctm.ui_active_prompt']) {
    assert.equal(isServableRegisterKey(key), false, `${key} must not be served`);
  }
  for (const key of ['ctm.backup_retention_days', 'ctm.claude_lead_default_model', 'ctm.ui_live_status_prompt_dismissed', 'ctm.ui_theme_mode']) {
    assert.equal(isServableRegisterKey(key), true, `${key} must be served`);
  }
});

test('the discovery cap counts ACCEPTED rows only — 320 rejected drafts never crowd out a real key', () => {
  const drafts = [];
  for (let i = 0; i < 320; i += 1) drafts.push(`queue_draft_${i}`);
  drafts.push('ui_live_status_prompt_dismissed');
  const { rows, capped } = travelSet({ discovered: { ctmSettings: drafts, memdaKv: [] } });
  const keys = new Set(rows.map((entry) => entry.key));
  assert.equal(keys.has('ctm.ui_live_status_prompt_dismissed'), true, 'the real key sorts after 320 drafts and must still travel');
  assert.equal(keys.has('ctm.queue_draft_0'), false, 'a rejected draft never joins the travel set');
  assert.equal(capped, false, 'rejected rows do not consume the MAX_DISCOVERED_KEYS budget');
  assert.equal(isTravellingKey('ctm.ui_live_status_prompt_dismissed'), true);
});

// ── the node-local discovery cursors never enter the journal, on the producer and the SEED ──────

const REMOTE_HINT = 'ui_remote_tab_owners';
// Every key the fence predicate claims today: the three new node-local walk positions plus the
// pre-existing local-intent keys (the saved-tab hint, the notify pref, the brand-window record, and
// the pool ctm settings). A settings table holding all of them must seed NONE of them.
const KNOWN_LOCAL = [
  ...NODE_LOCAL_SETTING_KEYS,
  REMOTE_HINT,
  'ui_notify_prefs',
  'brand_window',
  'program_lane_suggestion',
  'ui_theme_mode',
];
// Ordinary settings that sort AFTER every local key (`z` > `u`), so the first bounded page is exactly
// the local block — the shape that would stall a seed which did not advance its cursor past filtered
// rows.
const ORDINARY = ['zz_seed_alpha', 'zz_seed_beta', 'zz_seed_gamma'];

test('NODE_LOCAL_SETTING_KEYS is the frozen four-key list and the predicate fences every one', () => {
  assert.equal(Object.isFrozen(NODE_LOCAL_SETTING_KEYS), true);
  assert.deepEqual([...NODE_LOCAL_SETTING_KEYS], [
    'conversation_discovery_cursor',
    'conversation_discovery_lap',
    'conversation_import_last_scan_at',
    // The EFFECTIVE pool capability set is node-local — each box computes its own from the
    // cursor answers it heard, so syncing it would let one box's view overwrite another's.
    'population_pool_capabilities',
  ]);
  for (const key of NODE_LOCAL_SETTING_KEYS) {
    assert.equal(isLocalIntentSettingKey(key), true, `${key} must be fenced`);
  }
  for (const other of ['conversation_discovery_cursor_x', 'conversation_discovery', 'conversation_import_last_scan', '', null, undefined]) {
    assert.equal(isLocalIntentSettingKey(other), false, `${String(other)} is not a node-local key`);
  }
});

// The per-machine permission-decline register is a v1 POOL register, and the generic settings sync must NOT
// also carry its store — `isLocalIntentSettingKey` fences it through `isPoolSettingKey`, the one
// definition every other CTM-settings pool key uses.
test('permissions.declined is a pool register whose store the local-intent fence excludes', () => {
  const entry = poolKeys().find((e) => e.key === 'ctm.permissions.declined');
  assert.ok(entry, 'the decline register is in POOL_KEYS');
  assert.equal(entry.scope, 'pool');
  assert.equal(entry.adapter, 'ctmSetting');
  assert.equal(entry.arg, 'permissions.declined', 'the adapter arg is the raw CTM settings key');
  assert.equal(isPoolKey('ctm.permissions.declined'), true);
  assert.equal(isPoolSettingKey('permissions.declined'), true);
  assert.equal(isLocalIntentSettingKey('permissions.declined'), true, 'hybrid sync must not carry it');
  assert.equal(scopeOf('ctm.setting.permissions.declined'), 'pool');
  assert.equal(scopeOf('ctm.permissions.declined'), 'pool');
  assert.equal(violates(entry), false, 'no machine-fact / credential substring in the key or arg');
});

test("each node-local literal equals its writer's constant (read from the writer module or its source)", () => {
  // conversation_discovery_lap — its writer is a pure module, so read the constant off it directly.
  assert.equal(DISCOVERY_LAP_SETTING, 'conversation_discovery_lap');
  assert.ok(NODE_LOCAL_SETTING_KEYS.includes(DISCOVERY_LAP_SETTING), "the fence list carries the lap writer's constant");
  // conversation_discovery_cursor and conversation_import_last_scan_at are written from the
  // api-prompts.js monolith (a `const` for the cursor, an inline literal for the watermark). Reading
  // the source keeps this a pure pin instead of booting api-prompts.js beside the fence module.
  // NOTE: api-prompts.js is a SPLIT ENTRY — under the test harness's a4 fs layer this utf8 read
  // returns its pre-split logical text (tools/lib/a4-test-fs.js), so the pin still sees the source.
  const apiPrompts = fs.readFileSync(path.join(__dirname, '..', 'api-prompts.js'), 'utf8');
  const cursor = apiPrompts.match(/const DISCOVERY_CURSOR_SETTING = '([^']+)'/);
  assert.ok(cursor, 'api-prompts.js declares DISCOVERY_CURSOR_SETTING');
  assert.ok(NODE_LOCAL_SETTING_KEYS.includes(cursor[1]), "the fence list carries the cursor writer's constant");
  assert.match(apiPrompts, /'conversation_import_last_scan_at'/, 'api-prompts.js writes the scan watermark by that literal');
  // population_pool_capabilities — the transcript producer that also wrote it was retired,
  // so the population-history driver is the ONE writer left and lib/sync-transcript-file.js keeps the
  // literal only for its single reader (the compaction gate). All three must spell the same literal
  // the fence covers; read the sources so this stays a pure pin.
  const syncTranscript = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sync-transcript-file.js'), 'utf8');
  const poolCap = syncTranscript.match(/const POOL_CAPABILITIES_SETTING = '([^']+)'/);
  assert.ok(poolCap, 'lib/sync-transcript-file.js declares POOL_CAPABILITIES_SETTING');
  assert.equal(poolCap[1], 'population_pool_capabilities');
  assert.ok(NODE_LOCAL_SETTING_KEYS.includes(poolCap[1]), "the fence list carries the capability-set writer's constant");
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'lib', 'population-history.js'), 'utf8'),
    /const POOL_CAPABILITIES_SETTING = 'population_pool_capabilities'/, 'the driver writes the same key');
  // The ONE reader — the population-history compaction gate — must import the constant from the
  // same module, or the two spellings could drift apart silently.
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '47-refresh-session.js'), 'utf8'),
    /POOL_CAPABILITIES_SETTING/, 'the compaction gate reads the constant, never a second literal');
});

// The LIVE producer. `_maybeEnqueueDomainOutbox` is the ONE gate every settings producer
// funnels through (db/parts/14-record-sync.js:157): it returns null for a fenced key BEFORE the
// outbox INSERT and the population-history capture that ride the same call (`_enqueueSyncOutboxOnHandle`
// -> `_capturePopulationHistoryOnHandle`), so a fenced key yields neither an outbox row nor a journal
// entry. Driven against the real producer with sync genuinely configured (CTM_SYNC_PEERS).
test('the settings producer fences every node-local key out of the outbox (no journal entry)', () => {
  const recordSync = require('../db/parts/14-record-sync');
  assert.equal(typeof recordSync._maybeEnqueueDomainOutbox, 'function');
  const outboxDb = db.dbFor('sync_outbox');
  const countRows = (key) => db.dbFor('sync_outbox')
    .prepare('SELECT seq FROM sync_outbox WHERE entity_type = ? AND entity_id = ?').all('setting', key).length;
  const previousPeers = process.env.CTM_SYNC_PEERS;
  process.env.CTM_SYNC_PEERS = 'ctm-fence-peer=http://127.0.0.1:9';
  try {
    assert.equal(db._syncFeatureEnabled('settings'), true, 'precondition: settings sync is configured in this window');
    for (const key of NODE_LOCAL_SETTING_KEYS) {
      const result = recordSync._maybeEnqueueDomainOutbox(outboxDb, 'settings', {
        entityType: 'setting', entityId: key, op: 'upsert', payload: { key, value: { walk: 1 } },
      });
      assert.equal(result, null, `${key} must be refused by the producer`);
      assert.equal(countRows(key), 0, `${key} left no outbox row (and therefore no journal entry)`);
    }
    // The literal shape: 1,000 discovery ticks (each is one cursor write) append 0 rows —
    // the fence is per-call, so repetition never leaks one through.
    const tickKey = NODE_LOCAL_SETTING_KEYS[0];
    for (let tick = 0; tick < 1000; tick++) {
      recordSync._maybeEnqueueDomainOutbox(outboxDb, 'settings', {
        entityType: 'setting', entityId: tickKey, op: 'upsert', payload: { key: tickKey, value: { tick } },
      });
    }
    assert.equal(countRows(tickKey), 0, '1,000 discovery ticks append 0 outbox rows');
    // Control: the SAME producer, SAME window, still enqueues an ordinary settings key — so the null
    // results above are the fence, not a producer that happened to be switched off.
    const controlKey = 'zz_fence_control';
    const control = recordSync._maybeEnqueueDomainOutbox(outboxDb, 'settings', {
      entityType: 'setting', entityId: controlKey, op: 'upsert', payload: { key: controlKey, value: 'x' },
    });
    assert.ok(control && control.seq >= 1, 'sync is configured in this window (control key produced a row)');
    assert.equal(countRows(controlKey), 1, 'the control key leaves exactly one outbox row');
  } finally {
    if (previousPeers === undefined) delete process.env.CTM_SYNC_PEERS;
    else process.env.CTM_SYNC_PEERS = previousPeers;
  }

  // Structural pin: the fence is evaluated BEFORE the enqueue/history-capture call inside the function,
  // so a refused key can never reach `_enqueueSyncOutboxOnHandle` (where the journal capture lives).
  const src = fs.readFileSync(path.join(__dirname, '..', 'db/parts/14-record-sync.js'), 'utf8');
  const start = src.indexOf('function _maybeEnqueueDomainOutbox');
  assert.ok(start >= 0, 'the producer function is present');
  const body = src.slice(start, src.indexOf('\nfunction ', start + 10));
  const fenceAt = body.indexOf('S.isLocalIntentSettingKey');
  const enqueueAt = body.indexOf('_enqueueSyncOutboxOnHandle');
  assert.ok(fenceAt >= 0, 'the producer consults the ONE fence predicate');
  assert.ok(enqueueAt >= 0, 'the producer enqueues on the unfenced path');
  assert.ok(fenceAt < enqueueAt, 'the fence runs before the enqueue/history-capture call');
});

// The BOOTSTRAP seed (lib/storage/population-history-seed.js#readSeedPage, phase 'settings').
test('a seed over a settings table holding every local-intent key journals none of them and completes', () => {
  const settingsDb = db.dbFor('settings');
  settingsDb.prepare('DELETE FROM settings').run();
  const insert = settingsDb.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))");
  for (const key of KNOWN_LOCAL) insert.run(key, JSON.stringify({ walk: key }));
  for (const key of ORDINARY) insert.run(key, JSON.stringify('plain'));

  const deps = { getTableDb: (table) => db.dbFor(table) };
  // The saved-tab hint is excluded by the page SQL itself (its pre-LIMIT exclusion is pinned by test K
  // in tests-integration/population-history-store.test), so the SQL page can hand back every OTHER
  // local key; sizing the page to exactly that block makes page 1 all local-intent.
  const sortedLocal = KNOWN_LOCAL.filter((key) => key !== REMOTE_HINT).sort();
  const pageSize = sortedLocal.length;

  // Page 1 is a WHOLE page of only local-intent keys: it must emit nothing, yet must NOT report the
  // phase exhausted — it has to advance its cursor past them so page 2 continues instead of stalling.
  const page1 = readSeedPage(deps, { phase: 'settings', cursor: '', limit: pageSize, selfInstanceId: 'self-seed' });
  assert.equal(page1.rows.length, 0, 'a page of only local-intent keys emits no entry');
  assert.equal(page1.exhausted, false, 'a full page is not the end of the phase');
  assert.equal(page1.cursor, sortedLocal[sortedLocal.length - 1], 'the cursor advanced past every filtered row');

  // Page 2 resumes AFTER the local block: the ordinary keys cross, and the phase completes.
  const page2 = readSeedPage(deps, { phase: 'settings', cursor: page1.cursor, limit: pageSize, selfInstanceId: 'self-seed' });
  const emitted = page2.rows.map((row) => row.entityId);
  assert.deepEqual([...emitted].sort(), [...ORDINARY].sort(), 'every ordinary setting is seeded');
  for (const key of KNOWN_LOCAL) {
    assert.equal(isLocalIntentSettingKey(key), true, `precondition: ${key} is local-intent`);
    assert.equal(emitted.includes(key), false, `${key} must never be journaled by the seed`);
  }
  assert.equal(page2.exhausted, true, 'the seed completes');

  // The two pages together cover the table exactly once — no local key emitted, no ordinary key lost.
  const allEmitted = [...page1.rows, ...page2.rows].map((row) => row.entityId);
  assert.equal(allEmitted.length, ORDINARY.length, 'exactly the ordinary keys crossed the seed');
});
